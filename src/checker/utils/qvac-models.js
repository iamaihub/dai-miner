'use strict';

/**
 * qvac-models.js — QVAC SDK model manager (single source of truth for inference).
 *
 * Replaces Ollama entirely. One process-wide singleton owns:
 *   - the @qvac/sdk instance (lazy dynamic import — the SDK is ESM-only)
 *   - a map of loaded models (friendly name → { modelId, lastUsed })
 *   - load-on-demand + LRU unload (QVAC keeps models resident in RAM, unlike
 *     Ollama which swaps them on disk, so we cap how many stay loaded)
 *   - a serialized completion queue (llama.cpp is single-threaded)
 *   - a circuit breaker so repeated failures don't stall every caller
 *
 * Both the CommonJS brain (require) and the ESM miner node (via real-dai's
 * createRequire bridge) resolve to THIS cached module, so they share one
 * SDK instance and one set of loaded weights.
 */

// ── Config (env-overridable) ────────────────────────────────────────────────
const DEFAULT_MODEL = process.env.QVAC_DEFAULT_MODEL || 'QWEN3_1_7B_INST_Q4';
const MAX_RESIDENT  = Math.max(1, parseInt(process.env.QVAC_MAX_RESIDENT || '2', 10));
const ENABLED       = process.env.QVAC_DISABLED !== '1';

// The hardware row replaces the old QVAC_CTX_SIZE pin. Status keeps the
// row's strings. loadModel gets numbers (see llmHardwareNumbers). A
// request does not change the row.
const { selectHardwareRow, readHardwareReport } = require('../../compute/hardware-row.cjs');
function chosenHardwareRow() {
  const injected = globalThis.__DAI_HARDWARE_ROW;
  if (injected && injected.ctx_size && injected.parallel && injected.device != null && injected.gpu_layers != null) {
    return injected;
  }
  const row = selectHardwareRow(readHardwareReport());
  console.log(`[qvac] Hardware row device=${row.device} gpu_layers=${row.gpu_layers} ctx_size=${row.ctx_size} parallel=${row.parallel}`);
  return row;
}
let HARDWARE_ROW = chosenHardwareRow();
let _chatSlots = Math.max(1, parseInt(HARDWARE_ROW.parallel, 10) || 1);

// Tell the fee estimator the window this process will actually run. The
// estimator is ESM; this file is CJS, so the publish is a dynamic import.
function publishLoadedContext(ctx, parallel) {
  const v = parseInt(ctx, 10);
  const p = parseInt(parallel, 10);
  if (!(v > 0)) return;
  import('../../jobs/gas-estimator.js')
    .then((m) => {
      if (typeof m.setLoadedContextTokens === 'function') m.setLoadedContextTokens(v, p > 0 ? p : undefined);
    })
    .catch(() => {});
}
publishLoadedContext(HARDWARE_ROW.ctx_size, HARDWARE_ROW.parallel);

// Per-engine resident caps. Every loaded model used to compete for the same
// MAX_RESIDENT slots regardless of what it actually was, so a resident chat
// LLM and a resident embedding model would evict each other on a 2-slot pool.
// Embedding/decision models are tiny (300-450M) and nearly always wanted
// alongside a chat model, not instead of one, so they get their own small
// pools by default. Keyed by the SDK's canonical modelType string (see
// @qvac/inference's ModelType enum); 'llm' covers llamacpp-completion.
const RESIDENT_CAPS = {
  'llm':                Math.max(1, MAX_RESIDENT),
  'llamacpp-embedding': Math.max(1, parseInt(process.env.QVAC_MAX_RESIDENT_EMBEDDING || '1', 10)),
  'llamacpp-decision':  Math.max(1, parseInt(process.env.QVAC_MAX_RESIDENT_DECISION || '1', 10)),
  'llamacpp-rerank':    1,
  'whispercpp-transcription': 1,
  'parakeet-transcription': 1,
  'nmtcpp-translation': 1,
  'tts-ggml':           1,
  'ggml-ocr':           1,
  'sdcpp-generation':   1,
  'audiogen-ggml':      1,
  'ggml-classification': 1,
  'ggml-image-embedding': 1,
  'ggml-stereo-depth': 1,
  'ggml-object-pose': 1,
  'ggml-instance-segmentation': 1,
  'ggml-vla': 1,
};
// These engines are large. Loading one drops the others so a chat model can
// stay resident while image, video, speech, and music take turns.
const HEAVY_TYPES = new Set([
  'sdcpp-generation', 'audiogen-ggml', 'tts-ggml',
  'whispercpp-transcription', 'parakeet-transcription',
  'ggml-vla', 'ggml-object-pose',
]);
function residentCapFor(type) {
  return RESIDENT_CAPS[type] ?? 1;
}

// RPC cluster pooling (QVAC clustered inference over RPC) — split one model's
// layers across a person's OWN devices so a model too big for any single one
// of them can load. Off unless a topic is set: the RPC channel is
// unauthenticated by design, so this is a private group, never the open miner
// network. Device admission is the SDK's: discovery returns every worker, and
// getRpcDeviceMap names every accelerator on those workers. These are defaults
// for standalone use; startClusterWorker()/discoverClusterPeers() also take an
// explicit cfg object (config.json `qvacCluster`) that overrides them.
const RPC_TOPIC        = process.env.QVAC_RPC_TOPIC || '';
const RPC_ALLOW_REMOTE = process.env.QVAC_RPC_ALLOW_REMOTE === '1';
const RPC_WORKER_ONLY  = process.env.QVAC_RPC_WORKER_ONLY === '1';
const RPC_MIN_PEERS    = Math.max(1, parseInt(process.env.QVAC_RPC_MIN_PEERS || '1', 10));
const RPC_DISCOVER_MS  = Math.max(500, parseInt(process.env.QVAC_RPC_DISCOVER_MS || '4000', 10));
const RPC_HOST         = process.env.QVAC_RPC_HOST || undefined;

// QVAC advertises only on a concrete private IPv4 (10/8, 172.16/12, 192.168/16).
// Prefer a typical LAN address so a bridge or VPN iface does not win the announce.
function privateIpv4() {
  let nets;
  try { nets = require('os').networkInterfaces(); } catch { return ''; }
  const found = [];
  for (const list of Object.values(nets || {})) {
    for (const net of list || []) {
      const family = net.family;
      if (net.internal || (family !== 'IPv4' && family !== 4)) continue;
      const parts = String(net.address || '').split('.');
      if (parts.length !== 4) continue;
      const octets = parts.map(Number);
      if (octets.some((n, i) => String(n) !== parts[i] || n > 255)) continue;
      const [a, b] = octets;
      const priv = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
      if (priv) found.push(net.address);
    }
  }
  return found.find((ip) => ip.startsWith('192.168.'))
    || found.find((ip) => ip.startsWith('10.'))
    || found[0]
    || '';
}

// Live settings. Env vars are the defaults; configureCluster() overlays
// config.json, and the Devices tab updates this without a restart.
// Model loads read it, so a phone that joined is picked up on the next load.
const _clusterRuntime = {
  topic: RPC_TOPIC,
  allowRemote: RPC_ALLOW_REMOTE,
  workerOnly: RPC_WORKER_ONLY,
  minPeers: RPC_MIN_PEERS,
  discoverTimeoutMs: RPC_DISCOVER_MS,
  host: RPC_HOST,
  autoStart: false,
  spaceTopic: '',
};

function configureCluster(cfg = {}) {
  if (!cfg || typeof cfg !== 'object') return clusterView();
  if (typeof cfg.topic === 'string') _clusterRuntime.topic = cfg.topic.trim();
  if (typeof cfg.allowRemote === 'boolean') _clusterRuntime.allowRemote = cfg.allowRemote;
  if (typeof cfg.workerOnly === 'boolean') _clusterRuntime.workerOnly = cfg.workerOnly;
  if (typeof cfg.autoStart === 'boolean') _clusterRuntime.autoStart = cfg.autoStart;
  if (Number.isFinite(cfg.minPeers)) _clusterRuntime.minPeers = Math.max(1, cfg.minPeers);
  if (Number.isFinite(cfg.discoverTimeoutMs)) _clusterRuntime.discoverTimeoutMs = Math.max(500, cfg.discoverTimeoutMs);
  if (typeof cfg.host === 'string' && cfg.host) _clusterRuntime.host = cfg.host;
  if (typeof cfg.spaceTopic === 'string') _clusterRuntime.spaceTopic = cfg.spaceTopic.trim();
  return clusterView();
}

function clusterView() {
  return {
    topic: _clusterRuntime.topic || null,
    allowRemote: _clusterRuntime.allowRemote,
    workerOnly: _clusterRuntime.workerOnly,
    autoStart: _clusterRuntime.autoStart,
    spaceTopic: _clusterRuntime.spaceTopic || null,
    workerRunning: !!_clusterServer,
    serverId: _clusterServer?.serverId || null,
    url: _clusterServer?.url || null,
  };
}

// Friendly aliases → SDK constant names. Also maps legacy Ollama model ids
// (e.g. from an old config.json) onto the default so nothing 404s.
const ALIASES = {
  'qwen3-0.6b': 'QWEN3_600M_INST_Q4',
  'qwen3-600m': 'QWEN3_600M_INST_Q4',
  'qwen3-1.7b': 'QWEN3_1_7B_INST_Q4',
  'qwen3':      'QWEN3_1_7B_INST_Q4',
  'qwen3-4b':   'QWEN3_4B_INST_Q4_K_M',
  'qwen3-8b':   'QWEN3_8B_INST_Q4_K_M',
  'smollm2-360m': 'SMOLLM2_360M_INST_Q8',
  'llama3.2-1b':  'LLAMA_3_2_1B_INST_Q4_0',
  'llama-tool-1b': 'LLAMA_TOOL_CALLING_1B_INST_Q4_K_M',
  'gpt-oss-20b':  'GPT_OSS_20B_INST_Q4_K_M',
  'qwen3-27b':    'QWEN3_6_27B_MULTIMODAL_Q4_K_XL',
  'qwen3-35b':    'QWEN3_6_35B_A3B_MULTIMODAL_Q4_K_M',
  'gpt-oss-120b': 'GPT_OSS_120B_INST_Q4_K_M_SHARD',
  // Vision / multimodal (image attachments)
  'smolvlm2-500m': 'SMOLVLM2_500M_MULTIMODAL_Q8_0',
  'qwen3vl-2b':    'QWEN3VL_2B_MULTIMODAL_Q4_K',
  'qwen3.5-2b-mm': 'QWEN3_5_2B_MULTIMODAL_Q4_K_M',
  'qwen3.5-4b-mm': 'QWEN3_5_4B_MULTIMODAL_Q4_K_M',
  'gemma4-2b-mm':  'GEMMA4_2B_MULTIMODAL_Q4_K_M',
  // BotPsy is not an SDK constant. QVAC loads the GGUF directly.
  'botpsy-0.8b':    'https://huggingface.co/qvac/BotPsy-0.8B-GGUFs/resolve/main/botpsy-0.8b-q8_0.gguf',
  'botpsy-0.8b-q8': 'https://huggingface.co/qvac/BotPsy-0.8B-GGUFs/resolve/main/botpsy-0.8b-q8_0.gguf',
  'botpsy-0.8b-q4': 'https://huggingface.co/qvac/BotPsy-0.8B-GGUFs/resolve/main/botpsy-0.8b-q4_k_m-imat.gguf',
  // Narrow-AI specialists. MedPsy, TranslatePsy, and KAT-Coder are SDK
  // constants. Math and the small coder are GGUF URLs, same path as BotPsy.
  'medpsy-1.7b':    'HEALTHCARE_1_7B_MEDICAL_Q4_K_M',
  'medpsy-4b':      'HEALTHCARE_4B_MEDICAL_Q4_K_M',
  'medpsy-4b-q8':   'HEALTHCARE_4B_MEDICAL_Q8_0',
  'translatepsy-0.8b': 'TRANSLATEPSY_AFRISLM_0_8B_TRANSLATION_Q4_K_M',
  'translatepsy-2b':   'TRANSLATEPSY_AFRISLM_2B_TRANSLATION_Q4_K_M',
  'kat-coder-35b':     'MOE_35B_INST_IQ2_XXS',
  'kat-coder-35b-q4':  'MOE_35B_INST_Q4_K_M',
  'qwen-math-1.5b':    'https://huggingface.co/bartowski/Qwen2.5-Math-1.5B-Instruct-GGUF/resolve/main/Qwen2.5-Math-1.5B-Instruct-Q4_K_M.gguf',
  'qwen-math-1.5b-q8': 'https://huggingface.co/bartowski/Qwen2.5-Math-1.5B-Instruct-GGUF/resolve/main/Qwen2.5-Math-1.5B-Instruct-Q8_0.gguf',
  'qwen-math-7b':      'https://huggingface.co/bartowski/Qwen2.5-Math-7B-Instruct-GGUF/resolve/main/Qwen2.5-Math-7B-Instruct-Q4_K_M.gguf',
  'qwen-coder-1.5b':    'https://huggingface.co/bartowski/Qwen2.5-Coder-1.5B-Instruct-GGUF/resolve/main/Qwen2.5-Coder-1.5B-Instruct-Q4_K_M.gguf',
  'qwen-coder-1.5b-q8': 'https://huggingface.co/bartowski/Qwen2.5-Coder-1.5B-Instruct-GGUF/resolve/main/Qwen2.5-Coder-1.5B-Instruct-Q8_0.gguf',
  'qwen-coder-7b':      'https://huggingface.co/bartowski/Qwen2.5-Coder-7B-Instruct-GGUF/resolve/main/Qwen2.5-Coder-7B-Instruct-Q4_K_M.gguf',
  // Non-completion engines (llamacpp-embedding / llamacpp-decision plugins)
  'embeddinggemma-300m': 'EMBEDDINGGEMMA_300M_Q8_0',
  'laya-decision-322m':  'LAYA_MULTILINGUAL_322M_Q8_0',
  'whisper-tiny':        'WHISPER_TINY',
  'parakeet-tdt':        'PARAKEET_TDT_0_6B_V3_Q8_0',
  'transcribepsy2':      'PARAKEET_TRANSCRIBEPSY2_0_6B_Q5_0',
  'transcribepsy2-clean': 'PARAKEET_TRANSCRIBEPSY2_0_6B_CLEAN_MODE_Q5_0',
  'ocr-latin':           'OCR_LATIN',
  'tts-supertonic':      'TTS_MULTILINGUAL_SUPERTONIC3_Q8_0',
  'qwen3-tts':           'TTS_QWEN3_TTS_12HZ_1_7B_BASE_TALKER_Q4_K_M',
  'bergamot-en-fr':      'BERGAMOT_EN_FR',
  'sd-2.1':              'SD_V2_1_1B_Q8_0',
  'flux-klein-4b':       'FLUX_2_KLEIN_4B_Q4_0',
  'wan-t2v-1.3b':        'WAN2_1_T2V_1_3B_FP16',
  'realesrgan-x4':       'REALESRGAN_X4PLUS_ANIME_6B',
  'mobilenet-3class':    'MOBILENETV3_3CLASS_V3_FP16',
  'megaloc':             'MEGALOC_F16',
  'rtmdet-ins':          'RTMDET_INS_M_COCO_F16',
  'smolvla':             'SMOLVLA_LIBERO_VISION_Q8',
  'abot-world':          'ABOT_WORLD_0_5B_Q8_0',
  'music-acestep':       'AUDIOGEN_ACESTEP_V15_TURBO_Q4_K_M',
  'jina-reranker':       'https://huggingface.co/ggml-org/models/resolve/499bc8821c6b12b4e53c5bffcb21ec206f212d81/jina-reranker-v1-tiny-en/ggml-model-f16.gguf',
  // legacy Ollama names → default so old configs keep working
  'qwen2.5:1.5b': DEFAULT_MODEL,
  'qwen2.5':      DEFAULT_MODEL,
  'phi3:mini':    DEFAULT_MODEL,
  // Guard against UI bugs that send field names as the model id
  'model_used':   DEFAULT_MODEL,
  'modelused':    DEFAULT_MODEL,
};

// Curated list surfaced to the model picker (in addition to loaded + registry).
const BUILTIN_MODELS = [
  { name: 'smollm2-360m',  label: 'SmolLM2 360M (ultra-tiny)', constant: 'SMOLLM2_360M_INST_Q8' },
  { name: 'qwen3-0.6b',    label: 'Qwen3 0.6B (tiny)',         constant: 'QWEN3_600M_INST_Q4' },
  { name: 'llama3.2-1b',   label: 'Llama 3.2 1B',              constant: 'LLAMA_3_2_1B_INST_Q4_0' },
  { name: 'llama-tool-1b', label: 'Llama Tool-Calling 1B',     constant: 'LLAMA_TOOL_CALLING_1B_INST_Q4_K_M' },
  { name: 'qwen3-1.7b',    label: 'Qwen3 1.7B (default)',      constant: 'QWEN3_1_7B_INST_Q4' },
  { name: 'qwen3-4b',      label: 'Qwen3 4B',                  constant: 'QWEN3_4B_INST_Q4_K_M' },
  { name: 'qwen3-8b',      label: 'Qwen3 8B',                  constant: 'QWEN3_8B_INST_Q4_K_M' },
  { name: 'smolvlm2-500m', label: 'SmolVLM2 500M (vision)',    constant: 'SMOLVLM2_500M_MULTIMODAL_Q8_0' },
  { name: 'qwen3vl-2b',    label: 'Qwen3-VL 2B (vision)',      constant: 'QWEN3VL_2B_MULTIMODAL_Q4_K' },
  { name: 'qwen3.5-2b-mm', label: 'Qwen3.5 2B Multimodal',     constant: 'QWEN3_5_2B_MULTIMODAL_Q4_K_M' },
  { name: 'qwen3.5-4b-mm', label: 'Qwen3.5 4B Multimodal',     constant: 'QWEN3_5_4B_MULTIMODAL_Q4_K_M' },
  { name: 'gemma4-2b-mm',  label: 'Gemma4 2B Multimodal',      constant: 'GEMMA4_2B_MULTIMODAL_Q4_K_M' },
  { name: 'botpsy-0.8b-q4', label: 'BotPsy 0.8B Q4 (agents)', constant: 'botpsy-0.8b-q4' },
  { name: 'botpsy-0.8b',    label: 'BotPsy 0.8B Q8 (agents)', constant: 'botpsy-0.8b' },
  { name: 'medpsy-1.7b',    label: 'MedPsy 1.7B (medicine)', constant: 'HEALTHCARE_1_7B_MEDICAL_Q4_K_M' },
  { name: 'medpsy-4b',      label: 'MedPsy 4B (medicine)',   constant: 'HEALTHCARE_4B_MEDICAL_Q4_K_M' },
  { name: 'medpsy-4b-q8',   label: 'MedPsy 4B Q8 (medicine)', constant: 'HEALTHCARE_4B_MEDICAL_Q8_0' },
  { name: 'qwen-math-1.5b',    label: 'Qwen2.5-Math 1.5B Q4', constant: 'qwen-math-1.5b' },
  { name: 'qwen-math-1.5b-q8', label: 'Qwen2.5-Math 1.5B Q8', constant: 'qwen-math-1.5b-q8' },
  { name: 'qwen-math-7b',      label: 'Qwen2.5-Math 7B',      constant: 'qwen-math-7b' },
  { name: 'qwen-coder-1.5b',    label: 'Qwen2.5-Coder 1.5B Q4', constant: 'qwen-coder-1.5b' },
  { name: 'qwen-coder-1.5b-q8', label: 'Qwen2.5-Coder 1.5B Q8', constant: 'qwen-coder-1.5b-q8' },
  { name: 'qwen-coder-7b',      label: 'Qwen2.5-Coder 7B',      constant: 'qwen-coder-7b' },
  { name: 'kat-coder-35b',    label: 'KAT-Coder 35B (coding)',    constant: 'MOE_35B_INST_IQ2_XXS' },
  { name: 'kat-coder-35b-q4', label: 'KAT-Coder 35B Q4 (coding)', constant: 'MOE_35B_INST_Q4_K_M' },
  { name: 'translatepsy-0.8b', label: 'TranslatePsy 0.8B', constant: 'TRANSLATEPSY_AFRISLM_0_8B_TRANSLATION_Q4_K_M' },
  { name: 'translatepsy-2b',   label: 'TranslatePsy 2B',   constant: 'TRANSLATEPSY_AFRISLM_2B_TRANSLATION_Q4_K_M' },
  { name: 'gpt-oss-20b',   label: 'GPT-OSS 20B',               constant: 'GPT_OSS_20B_INST_Q4_K_M' },
  { name: 'qwen3-27b',     label: 'Qwen3.6 27B',               constant: 'QWEN3_6_27B_MULTIMODAL_Q4_K_XL' },
  { name: 'qwen3-35b',     label: 'Qwen3.6 35B-A3B (MoE)',     constant: 'QWEN3_6_35B_A3B_MULTIMODAL_Q4_K_M' },
  { name: 'gpt-oss-120b',  label: 'GPT-OSS 120B',              constant: 'GPT_OSS_120B_INST_Q4_K_M_SHARD' },
  // Non-completion engines — type picks the SDK's modelType and resident pool
  // (see RESIDENT_CAPS); omitted type defaults to 'llm' (llamacpp-completion).
  { name: 'embeddinggemma-300m', label: 'EmbeddingGemma 300M (embeddings)', constant: 'EMBEDDINGGEMMA_300M_Q8_0', type: 'llamacpp-embedding' },
  { name: 'laya-decision-322m',  label: 'LAYA 322M (decisions)',           constant: 'LAYA_MULTILINGUAL_322M_Q8_0', type: 'llamacpp-decision' },
  { name: 'jina-reranker',    label: 'Jina reranker tiny',        constant: 'jina-reranker', type: 'llamacpp-rerank' },
  { name: 'whisper-tiny',     label: 'Whisper Tiny (speech)',     constant: 'WHISPER_TINY', type: 'whispercpp-transcription' },
  { name: 'parakeet-tdt',     label: 'Parakeet TDT (speech)',     constant: 'PARAKEET_TDT_0_6B_V3_Q8_0', type: 'parakeet-transcription' },
  { name: 'transcribepsy2',   label: 'TranscribePsy 2 0.6B',      constant: 'PARAKEET_TRANSCRIBEPSY2_0_6B_Q5_0', type: 'parakeet-transcription' },
  { name: 'transcribepsy2-clean', label: 'TranscribePsy 2 clean', constant: 'PARAKEET_TRANSCRIBEPSY2_0_6B_CLEAN_MODE_Q5_0', type: 'parakeet-transcription' },
  { name: 'ocr-latin',        label: 'OCR Latin',                 constant: 'OCR_LATIN', type: 'ggml-ocr' },
  { name: 'tts-supertonic',   label: 'Supertonic TTS',            constant: 'TTS_MULTILINGUAL_SUPERTONIC3_Q8_0', type: 'tts-ggml' },
  { name: 'qwen3-tts',        label: 'Qwen3-TTS 1.7B',            constant: 'TTS_QWEN3_TTS_12HZ_1_7B_BASE_TALKER_Q4_K_M', type: 'tts-ggml' },
  { name: 'bergamot-en-fr',   label: 'Bergamot EN→FR',            constant: 'BERGAMOT_EN_FR', type: 'nmtcpp-translation' },
  { name: 'sd-2.1',           label: 'Stable Diffusion 2.1',      constant: 'SD_V2_1_1B_Q8_0', type: 'sdcpp-generation' },
  { name: 'flux-klein-4b',    label: 'FLUX.2 Klein 4B',           constant: 'FLUX_2_KLEIN_4B_Q4_0', type: 'sdcpp-generation' },
  { name: 'wan-t2v-1.3b',     label: 'Wan 2.1 text-to-video',     constant: 'WAN2_1_T2V_1_3B_FP16', type: 'sdcpp-generation' },
  { name: 'realesrgan-x4',    label: 'Real-ESRGAN x4 (upscale)',  constant: 'REALESRGAN_X4PLUS_ANIME_6B', type: 'sdcpp-generation' },
  { name: 'mobilenet-3class', label: 'MobileNet classifier',      constant: 'MOBILENETV3_3CLASS_V3_FP16', type: 'ggml-classification' },
  { name: 'megaloc',          label: 'MegaLoc (image embeddings)', constant: 'MEGALOC_F16', type: 'ggml-image-embedding' },
  { name: 'music-acestep',    label: 'ACE-Step music',            constant: 'AUDIOGEN_ACESTEP_V15_TURBO_Q4_K_M', type: 'audiogen-ggml' },
  { name: 'rtmdet-ins',       label: 'RTMDet instance masks',     constant: 'RTMDET_INS_M_COCO_F16', type: 'ggml-instance-segmentation' },
  { name: 'smolvla',          label: 'SmolVLA (actions)',         constant: 'SMOLVLA_LIBERO_VISION_Q8', type: 'ggml-vla' },
  { name: 'abot-world',       label: 'ABot World 0.5B',           constant: 'ABOT_WORLD_0_5B_Q8_0', type: 'sdcpp-generation' },
];

// Extra loadModel config for engines that need a companion file or a mode.
// Values are SDK export names, resolved when the SDK is loaded.
const LOAD_CONFIG = {
  'tts-supertonic': () => ({ ttsEngine: 'supertonic', language: 'en', voice: 'F1', ttsSpeed: 1.05 }),
  'TTS_MULTILINGUAL_SUPERTONIC3_Q8_0': () => ({ ttsEngine: 'supertonic', language: 'en', voice: 'F1', ttsSpeed: 1.05 }),
  'qwen3-tts': (sdk) => ({
    ttsEngine: 'qwen3-tts',
    language: 'en',
    qwen3TtsCodecModelSrc: sdk.TTS_QWEN3_TTS_12HZ_1_7B_BASE_MMPROJ_Q8_0,
  }),
  'TTS_QWEN3_TTS_12HZ_1_7B_BASE_TALKER_Q4_K_M': (sdk) => ({
    ttsEngine: 'qwen3-tts',
    language: 'en',
    qwen3TtsCodecModelSrc: sdk.TTS_QWEN3_TTS_12HZ_1_7B_BASE_MMPROJ_Q8_0,
  }),
  'transcribepsy2-clean': () => ({ cleanMode: true }),
  'PARAKEET_TRANSCRIBEPSY2_0_6B_CLEAN_MODE_Q5_0': () => ({ cleanMode: true }),
  'bergamot-en-fr': () => ({ engine: 'Bergamot', from: 'en', to: 'fr', beamsize: 1 }),
  'BERGAMOT_EN_FR': () => ({ engine: 'Bergamot', from: 'en', to: 'fr', beamsize: 1 }),
  'sd-2.1': () => ({ prediction: 'v' }),
  'SD_V2_1_1B_Q8_0': () => ({ prediction: 'v' }),
  'flux-klein-4b': (sdk) => ({
    device: 'gpu',
    llmModelSrc: sdk.QWEN3_4B_Q4_K_M,
    vaeModelSrc: sdk.FLUX_2_KLEIN_4B_VAE,
  }),
  'FLUX_2_KLEIN_4B_Q4_0': (sdk) => ({
    device: 'gpu',
    llmModelSrc: sdk.QWEN3_4B_Q4_K_M,
    vaeModelSrc: sdk.FLUX_2_KLEIN_4B_VAE,
  }),
  'wan-t2v-1.3b': (sdk) => ({
    mode: 'video',
    device: 'gpu',
    t5XxlModelSrc: sdk.UMT5_XXL_FP16,
    vaeModelSrc: sdk.WAN_2_1_COMFYUI_REPACKAGED_VAE,
    offloadToCpu: true,
    vaeTiling: true,
  }),
  'WAN2_1_T2V_1_3B_FP16': (sdk) => ({
    mode: 'video',
    device: 'gpu',
    t5XxlModelSrc: sdk.UMT5_XXL_FP16,
    vaeModelSrc: sdk.WAN_2_1_COMFYUI_REPACKAGED_VAE,
    offloadToCpu: true,
    vaeTiling: true,
  }),
  'abot-world': (sdk) => ({
    mode: 'world',
    device: 'gpu',
    taehvModelSrc: sdk.ABOT_WORLD_0_5B_LF_TAEHV_VAE,
    t5XxlModelSrc: sdk.UMT5_XXL_ENC_Q8_0,
    vaeModelSrc: sdk.ABOT_WORLD_0_5B_LF_WAN_VAE,
    world: { kvCache: true },
  }),
  'ABOT_WORLD_0_5B_Q8_0': (sdk) => ({
    mode: 'world',
    device: 'gpu',
    taehvModelSrc: sdk.ABOT_WORLD_0_5B_LF_TAEHV_VAE,
    t5XxlModelSrc: sdk.UMT5_XXL_ENC_Q8_0,
    vaeModelSrc: sdk.ABOT_WORLD_0_5B_LF_WAN_VAE,
    world: { kvCache: true },
  }),
  'realesrgan-x4': () => ({ mode: 'upscale' }),
  'REALESRGAN_X4PLUS_ANIME_6B': () => ({ mode: 'upscale' }),
  'music-acestep': (sdk) => ({
    textEncModelSrc: sdk.AUDIOGEN_QWEN3_EMBEDDING_0_6B_Q8_0,
    lmModelSrc: sdk.AUDIOGEN_ACESTEP_5HZ_LM_0_6B_Q8_0,
    ditModelSrc: sdk.AUDIOGEN_ACESTEP_V15_TURBO_Q4_K_M,
    vaeModelSrc: sdk.AUDIOGEN_VAE_BF16,
    useGPU: true,
    inferenceSteps: 8,
  }),
  'AUDIOGEN_ACESTEP_V15_TURBO_Q4_K_M': (sdk) => ({
    textEncModelSrc: sdk.AUDIOGEN_QWEN3_EMBEDDING_0_6B_Q8_0,
    lmModelSrc: sdk.AUDIOGEN_ACESTEP_5HZ_LM_0_6B_Q8_0,
    ditModelSrc: sdk.AUDIOGEN_ACESTEP_V15_TURBO_Q4_K_M,
    vaeModelSrc: sdk.AUDIOGEN_VAE_BF16,
    useGPU: true,
    inferenceSteps: 8,
  }),
};
// Small vision models and the mmproj the SDK ships beside them. The 27B and
// 35B multimodal weights only have huge F16/BF16 projectors, so they are
// absent here: an image turn switches to qwen3vl-2b instead of loading those.
const VISION_PROJECTORS = {
  'qwen3vl-2b': 'MMPROJ_QWEN3VL_2B_MULTIMODAL_Q4_K',
  'QWEN3VL_2B_MULTIMODAL_Q4_K': 'MMPROJ_QWEN3VL_2B_MULTIMODAL_Q4_K',
  'smolvlm2-500m': 'MMPROJ_SMOLVLM2_500M_MULTIMODAL_Q8_0',
  'SMOLVLM2_500M_MULTIMODAL_Q8_0': 'MMPROJ_SMOLVLM2_500M_MULTIMODAL_Q8_0',
  'qwen3.5-2b-mm': 'MMPROJ_QWEN3_5_2B_MULTIMODAL_Q8_0',
  'QWEN3_5_2B_MULTIMODAL_Q4_K_M': 'MMPROJ_QWEN3_5_2B_MULTIMODAL_Q8_0',
  'qwen3.5-4b-mm': 'MMPROJ_QWEN3_5_4B_MULTIMODAL_Q8_0',
  'QWEN3_5_4B_MULTIMODAL_Q4_K_M': 'MMPROJ_QWEN3_5_4B_MULTIMODAL_Q8_0',
  'gemma4-2b-mm': 'MMPROJ_GEMMA4_2B_MULTIMODAL_Q8_0',
  'GEMMA4_2B_MULTIMODAL_Q4_K_M': 'MMPROJ_GEMMA4_2B_MULTIMODAL_Q8_0',
};
const _missingProjectorWarned = new Set();

function projectionFor(name, sdk) {
  const key = VISION_PROJECTORS[name];
  if (!key) return null;
  const src = sdk && sdk[key];
  if (!src) {
    if (!_missingProjectorWarned.has(key)) {
      _missingProjectorWarned.add(key);
      console.warn(`[qvac] ${name} has no ${key} export; loading without a vision projector`);
    }
    return null;
  }
  return src;
}

function loadConfigFor(name, sdk, overlay) {
  const fn = LOAD_CONFIG[name];
  const base = fn ? (fn(sdk) || {}) : {};
  const projectionModelSrc = projectionFor(name, sdk);
  const withProj = projectionModelSrc ? { projectionModelSrc, ...base } : base;
  return { ...withProj, ...(overlay || {}) };
}

// Each image costs hundreds of context tokens. The hardware row stays the
// ceiling for a text model. A vision load floors at 8192 on first load only.
function visionContextSize(rowCtx, hasProjector) {
  const ctx = Number(rowCtx) || 0;
  return hasProjector ? Math.max(ctx, 8192) : ctx;
}

// constant → type, derived from BUILTIN_MODELS so there's one place to add a
// new model instead of two. Anything not listed here (including raw custom
// paths resolveModel() can also return) defaults to 'llm'.
const CONSTANT_TYPE = Object.fromEntries(
  BUILTIN_MODELS.filter(m => m.type).flatMap(m => [[m.constant, m.type], [m.name, m.type]])
);
function typeForConstant(name) {
  return CONSTANT_TYPE[name] || 'llm';
}

// ── Singleton state ─────────────────────────────────────────────────────────
let _sdk = null;
const _loaded = new Map();        // canonicalName → { modelId, lastUsed }
const _loadPromises = new Map();  // canonicalName → Promise<modelId>

let _clusterServer = null;   // { serverId, topic } once this device is an RPC worker
let _clusterStarting = null; // in-flight start, so concurrent callers don't double-start

let _queue = Promise.resolve();
function enqueue(fn) {
  _queue = _queue.then(fn, fn);
  return _queue;
}

// Chat completions share the model's parallel slots. parallel 1 stays on the
// serial queue. parallel >= 2 runs that many chats at once and no more.
const _chatWaiters = [];
let _chatActive = 0;
function enqueueChat(fn) {
  if (_chatSlots <= 1) return enqueue(fn);
  return new Promise((resolve, reject) => {
    _chatWaiters.push({ fn, resolve, reject });
    pumpChat();
  });
}
function pumpChat() {
  while (_chatActive < _chatSlots && _chatWaiters.length) {
    const job = _chatWaiters.shift();
    _chatActive++;
    Promise.resolve()
      .then(job.fn)
      .then(job.resolve, job.reject)
      .finally(() => {
        _chatActive--;
        pumpChat();
      });
  }
}

// Download/warm-up tracker — canonicalName → { model, requested, state, pct,
// error, startedAt, finishedAt }. state: 'downloading' | 'ready' | 'error'.
// Queried by /api/models/status and the Electron setup screen so a failed
// first-start download can be seen and retried manually from the UI.
const _downloads = new Map();

function _trackDownload(name, patch) {
  const cur = _downloads.get(name) || { model: name, state: 'downloading', pct: null, error: null, startedAt: Date.now(), finishedAt: null };
  _downloads.set(name, Object.assign(cur, patch));
}

// Status for one model (alias-resolved) or all tracked downloads.
function downloadStatus(name) {
  if (name) {
    const canonical = ALIASES[(name || '').toLowerCase()] || name;
    return _downloads.get(canonical) || _downloads.get(name) || null;
  }
  return [..._downloads.values()];
}

// Circuit breaker
let _failures = 0;
const CIRCUIT_OPEN_AFTER = 3;
const RETRY_AFTER_MS = 5 * 60 * 1000;
let _circuitOpenAt = 0;

// ── Backend fault classification ────────────────────────────────────────────
// Inference runs in a separate process (bare.exe on Windows, bare elsewhere).
// When that worker dies before the RPC handshake the SDK reports a generic
// RPCInitTimeoutError, so a machine that physically cannot run the shipped
// inference addon looks identical to a slow start — and users go hunting for
// network problems. The real diagnosis is already there, buried in the error's
// `cause` chain as "Worker process exited with code N, signal S". Decode it.
//
// Some faults are permanent: no amount of retrying makes a CPU grow AVX2, so
// those latch the breaker open instead of re-spawning a doomed worker every
// five minutes.
const WORKER_EXIT_RE = /exited with code (-?\d+|null), signal (\w+|null)/i;

// Windows surfaces NTSTATUS values as unsigned exit codes.
const BACKEND_FAULTS = {
  // 0xC000001D STATUS_ILLEGAL_INSTRUCTION. The win32 llama.cpp addon is a single
  // monolith built at an AVX2/FMA baseline with no runtime CPU dispatch, unlike
  // linux-x64 which ships per-microarch backends (…-ivybridge.so, …-haswell.so)
  // and dlopens whichever the host scores highest. So on Windows anything older
  // than Haswell — Xeon E5 v1/v2, pre-Zen AMD, the Atom-line Celeron/Pentium —
  // dies on the first quantized dot product. Vulkan does not save it: ggml
  // registers and initializes the CPU backend unconditionally, long before any
  // GPU is consulted.
  3221225501: {
    code: 'cpu-unsupported',
    permanent: true,
    message: 'this CPU has no AVX2/FMA support, which the bundled inference engine requires',
    hint: 'Local inference is unavailable on this machine. The Linux build ships an AVX-only fallback and runs on this hardware.',
  },
  // 0xC0000135 STATUS_DLL_NOT_FOUND — the MSVC runtime or the Vulkan loader.
  3221225781: {
    code: 'runtime-missing',
    permanent: false,
    message: 'a system library the inference engine needs is missing',
    hint: 'Install the Microsoft Visual C++ Redistributable (x64) and current GPU drivers, then restart.',
  },
};

let _backendFault = null;   // { code, message, hint, permanent, detail } once diagnosed

// Walk the `cause` chain — the exit status is nested a couple of levels down.
function classifyBackendError(err) {
  let text = '';
  for (let e = err, depth = 0; e && depth < 6; e = e.cause, depth++) {
    text += ' ' + (e.message || '');
  }
  const m = WORKER_EXIT_RE.exec(text);
  if (!m) return null;

  // POSIX reports the same fault as a signal rather than an exit status.
  if (m[2] === 'SIGILL') return { ...BACKEND_FAULTS[3221225501], detail: m[0] };

  // Node may hand back the NTSTATUS as a negative int32; >>> 0 normalizes both.
  const fault = BACKEND_FAULTS[Number(m[1]) >>> 0];
  return fault ? { ...fault, detail: m[0] } : null;
}

// Diagnose once, loudly. Called from every path that can surface a dead worker.
function noteBackendError(err) {
  const fault = classifyBackendError(err);
  if (!fault) return null;
  if (!_backendFault) {
    console.error(`[qvac] Inference backend cannot start on this machine: ${fault.message}.`);
    console.error(`[qvac] ${fault.hint}`);
    console.error(`[qvac] (worker ${fault.detail})`);
  }
  _backendFault = fault;
  if (fault.permanent) _circuitOpenAt = Date.now();   // latched by circuitOpen()
  return fault;
}

function backendFault() {
  return _backendFault;
}

function circuitOpen() {
  // A permanent hardware fault never heals — don't burn a worker spawn retrying.
  if (_backendFault && _backendFault.permanent) return true;
  if (!_circuitOpenAt) return false;
  if (Date.now() - _circuitOpenAt < RETRY_AFTER_MS) return true;
  _circuitOpenAt = 0;
  _failures = 0;
  return false;
}

let _hfTokenApplied = null;

async function getSdk() {
  if (_sdk) return _sdk;
  _sdk = await import('@qvac/sdk');
  const token = process.env.HF_TOKEN || process.env.HUGGING_FACE_HUB_TOKEN || '';
  if (token && token !== _hfTokenApplied && typeof _sdk.setHuggingFaceToken === 'function') {
    try {
      await _sdk.setHuggingFaceToken(token);
      _hfTokenApplied = token;
    } catch { /* the runtime owner is the only caller; a refused token stays unset */ }
  }
  return _sdk;
}

// ── RPC cluster pooling ─────────────────────────────────────────────────────

// Pure — takes already-discovered peer URLs and their device aliases (from
// sdk.getRpcDeviceMap) and returns the modelConfig fields loadModel expects.
// No SDK import needed, so this is unit-testable without the native addon.
// Mirrors @qvac/sdk's own "clustered inference over RPC" example: one alias
// per peer, equal tensor-split weight, split by layer (not within a layer).
function buildClusterModelConfig(peerUrls, deviceAliases) {
  if (!peerUrls?.length || peerUrls.length !== deviceAliases?.length) return null;
  return {
    device: 'gpu',
    rpcServers: peerUrls.join(','),
    devices: deviceAliases.join(','),
    splitMode: 'layer',
    tensorSplit: deviceAliases.map(() => '1').join(','),
  };
}

// The hardware row stores gpu_layers, ctx_size, and parallel as strings.
// @qvac/sdk 0.28's llm modelConfig schema is z.number() for gpuLayers,
// ctxSize, and parallel, and it no longer accepts the snake_case names.
// device stays a string. The row itself keeps its own field names.
// whisper, parakeet, tts, nmt, ocr, and the other non-llama load schemas are
// .strict() and do not list verbosity. Putting verbosity: 0 on those loads
// is rejected as Unrecognized key "verbosity" at modelConfig, which is what
// the space voice log shows. Only the llama-family, diffusion, and VLA
// schemas accept the key. LLM loads already set it inside llmConfig.
const VERBOSITY_MODEL_TYPES = new Set([
  'llm',
  'llamacpp-completion',
  'llamacpp-embedding',
  'llamacpp-decision',
  'llamacpp-rerank',
  'sdcpp-generation',
  'ggml-vla',
]);

function modelConfigForLoad(type, extra) {
  const config = { ...(extra || {}) };
  if (VERBOSITY_MODEL_TYPES.has(type)) {
    if (config.verbosity == null) config.verbosity = 0;
  } else {
    delete config.verbosity;
  }
  return config;
}

function llmHardwareNumbers(row = {}) {
  const num = (value, fallback) => {
    const n = typeof value === 'number' ? value : Number.parseInt(value, 10);
    return Number.isFinite(n) ? Math.trunc(n) : fallback;
  };
  const parallel = num(row.parallel, 1);
  return {
    device: row.device != null && String(row.device) !== '' ? String(row.device) : 'cpu',
    gpuLayers: num(row.gpu_layers, 0),
    ctxSize: num(row.ctx_size, 2048),
    parallel: parallel >= 1 ? parallel : 1,
  };
}

// Find other RPC workers on the same private topic. Never throws and never
// hangs past discoverTimeoutMs — an empty result just means "load solo",
// clustering must never be a hard dependency for inference to work at all.
async function discoverClusterPeers(cfg = {}) {
  const topics = [];
  const primary = cfg.topic ?? _clusterRuntime.topic;
  const spaceTopic = cfg.spaceTopic ?? _clusterRuntime.spaceTopic;
  if (primary) topics.push(primary);
  if (spaceTopic && !topics.includes(spaceTopic)) topics.push(spaceTopic);
  if (!ENABLED || !topics.length) return [];
  const timeoutMs = cfg.discoverTimeoutMs ?? _clusterRuntime.discoverTimeoutMs;
  try {
    const sdk = await getSdk();
    const found = [];
    const seen = new Set();
    for (const topic of topics) {
      const batch = await sdk.discoverRpcServers({ topic, timeoutMs });
      for (const peer of batch || []) {
        const key = peer && (peer.url || peer.serverId) || '';
        if (key && seen.has(key)) continue;
        if (key) seen.add(key);
        found.push(peer);
      }
    }
    // Same order as the SDK example: RDMA offers first, then URL. No DAI cap.
    return found.sort((a, b) =>
      Number(b.rdmaAvailable) - Number(a.rdmaAvailable) || String(a.url).localeCompare(String(b.url)));
  } catch (err) {
    console.warn(`[qvac] Cluster peer discovery failed: ${err.message}`);
    return [];
  }
}

// Make this device an RPC worker others on the topic can split a model
// across. Best-effort and idempotent: a failed/skipped start just leaves the
// device running solo, same as today. The channel is unauthenticated, so
// allowRemote defaults off (loopback-only) unless the caller opts in.
async function startClusterWorker(cfg = {}) {
  if (cfg && typeof cfg === 'object') configureCluster(cfg);
  const topic = _clusterRuntime.topic;
  if (!ENABLED || !topic) return null;
  if (_clusterServer && _clusterServer.topic === topic) return _clusterServer;
  if (_clusterStarting) return _clusterStarting;

  const allowRemote = _clusterRuntime.allowRemote;
  // Advertising requires the private IPv4. Without a topic the SDK stays local.
  const host = _clusterRuntime.host || (allowRemote ? privateIpv4() : '');

  _clusterStarting = (async () => {
    try {
      if (_clusterServer) await stopClusterWorker();
      const sdk = await getSdk();
      const server = await sdk.startRpcServer({
        ...(host ? { host } : {}),
        allowNonLoopbackHost: !!allowRemote,
        ...(allowRemote ? { discoveryTopic: topic } : {}),
      });
      _clusterServer = { serverId: server.serverId, topic, url: server.url || null };
      console.log(`[qvac] RPC cluster worker up on topic "${topic}"${allowRemote ? ` at ${server.url}` : ' (loopback only)'}`);
      return _clusterServer;
    } catch (err) {
      console.warn(`[qvac] Cluster worker failed to start: ${err.message}`);
      throw err;
    } finally {
      _clusterStarting = null;
    }
  })();
  return _clusterStarting;
}

async function stopClusterWorker() {
  if (!_clusterServer) return;
  const { serverId } = _clusterServer;
  _clusterServer = null;
  try {
    const sdk = await getSdk();
    await sdk.stopRpcServer({ serverId });
    console.log('[qvac] RPC cluster worker stopped');
  } catch (err) {
    console.warn(`[qvac] Cluster worker stop failed: ${err.message}`);
  }
}

// ── Model name resolution ───────────────────────────────────────────────────
// Returns { name, modelSrc, fallbackSrc? } where modelSrc is either an SDK
// descriptor (constant value), a raw string (path / URL / HuggingFace GGUF),
// or — when the blob is already fully cached on disk — the local file path.

// Look up an already-downloaded blob for an SDK model constant. loadModel with
// a registry:// descriptor re-resolves through the P2P registry even when the
// blob is cached, which hangs indefinitely on flaky networks; a plain local
// path skips the network entirely. Returns null when not cached.
function localBlobPath(descriptor) {
  const modelId = descriptor && descriptor.modelId;
  if (!modelId) return null;
  try {
    const fs = require('fs');
    const path = require('path');
    const os = require('os');
    const dir = path.join(os.homedir(), '.qvac', 'models');
    const hit = fs.readdirSync(dir).find(f => f.endsWith(`_${modelId}`) || f === modelId);
    if (!hit) return null;
    const full = path.join(dir, hit);
    if (fs.statSync(full).size < 1024 * 1024) return null; // ignore stubs
    return full;
  } catch {
    return null;
  }
}

// Model descriptors read straight from the SDK's static registry data file
// (dist/models/registry/models.js) — pure `export const` data with NO native
// imports. This lets us map a constant → { modelId } for on-disk detection even
// when the full SDK (native inference addon) fails to load, which is exactly the
// case on a Windows box missing Vulkan/MSVC runtime: inference is dead, but a
// model may still be downloaded from an earlier run and should be detectable.
let _registryDescriptors = null;   // null = not tried; {} = tried, unavailable
async function getRegistryDescriptors() {
  if (_registryDescriptors) return _registryDescriptors;
  try {
    const fs = require('fs');
    const path = require('path');
    const url = require('url');
    // Find node_modules/@qvac/sdk by walking up from this file (the package's
    // `exports` map blocks subpath imports, so we import the file by absolute
    // URL, which bypasses the map entirely).
    let dir = __dirname, root = null;
    for (let i = 0; i < 8 && !root; i++) {
      const cand = path.join(dir, 'node_modules', '@qvac', 'sdk');
      if (fs.existsSync(path.join(cand, 'package.json'))) root = cand;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    if (!root) { _registryDescriptors = {}; return _registryDescriptors; }
    // 0.25 moved the static registry into @qvac/inference. The SDK path is the
    // old location; either file is plain `export const` data with no native code.
    const file = [
      path.join(root, 'dist', 'models', 'registry', 'models.js'),
      path.join(root, 'node_modules', '@qvac', 'inference', 'dist', 'models', 'registry', 'models.js'),
    ].find(candidate => fs.existsSync(candidate));
    if (!file) { _registryDescriptors = {}; return _registryDescriptors; }
    const mod = await import(url.pathToFileURL(file).href);
    // Named exports are the constants (QWEN3_… = { modelId, … }); drop the
    // aggregate `models` array so it doesn't masquerade as a descriptor.
    const out = {};
    for (const [k, v] of Object.entries(mod)) {
      if (v && typeof v === 'object' && v.modelId) out[k] = v;
    }
    _registryDescriptors = out;
  } catch {
    _registryDescriptors = {};
  }
  return _registryDescriptors;
}

// Resolve a model constant to a { modelId } descriptor for on-disk detection.
// Order matters: an already-resident SDK first (free), then the static registry
// data (fast, no native), and only as a last resort a fresh getSdk() — which can
// hang or throw when the native addon is broken. Detection must never hang, so
// the registry path is what carries Windows-without-inference.
async function descriptorFor(constant) {
  if (!constant) return null;
  if (_sdk && _sdk[constant]) return _sdk[constant];
  const reg = await getRegistryDescriptors();
  if (reg[constant]) return reg[constant];
  try { const sdk = await getSdk(); if (sdk && sdk[constant]) return sdk[constant]; } catch { /* addon dead */ }
  return null;
}

function resolveModel(sdk, requested) {
  const raw = (requested || '').trim() || DEFAULT_MODEL;

  // Raw path / URL / HuggingFace GGUF — passed straight to loadModel.
  if (/^(https?:|pear:|registry:|\/|\.\/|~\/)/.test(raw) || /\.(gguf|bin)$/i.test(raw)) {
    return { name: raw, modelSrc: raw };
  }

  // Alias (case-insensitive) → SDK constant name, or a GGUF URL for models
  // the SDK registry does not ship (BotPsy).
  const aliased = ALIASES[raw.toLowerCase()] || raw;
  if (/^(https?:|pear:|registry:|\/|\.\/|~\/)/.test(aliased) || /\.(gguf|bin)$/i.test(aliased)) {
    return { name: raw, modelSrc: aliased };
  }

  // Exact SDK exported constant — prefer the cached local blob when present,
  // keeping the registry descriptor as fallback (e.g. truncated cache file).
  if (sdk[aliased]) {
    const local = localBlobPath(sdk[aliased]);
    if (local) return { name: aliased, modelSrc: local, fallbackSrc: sdk[aliased] };
    return { name: aliased, modelSrc: sdk[aliased] };
  }

  // Fall back to the default constant.
  if (sdk[DEFAULT_MODEL]) {
    const local = localBlobPath(sdk[DEFAULT_MODEL]);
    if (local) return { name: DEFAULT_MODEL, modelSrc: local, fallbackSrc: sdk[DEFAULT_MODEL] };
    return { name: DEFAULT_MODEL, modelSrc: sdk[DEFAULT_MODEL] };
  }

  throw new Error(`Unknown model "${requested}" and default ${DEFAULT_MODEL} is not exported by @qvac/sdk`);
}

// ── Load-on-demand + LRU unload ─────────────────────────────────────────────
// Eviction is scoped to models of the SAME type as the one being loaded, so a
// resident chat LLM is never evicted to make room for an embedding/decision
// model and vice versa — each type has its own small pool (RESIDENT_CAPS).
async function dropHeavyExcept(keepType) {
  if (!HEAVY_TYPES.has(keepType)) return;
  for (const [name, entry] of [..._loaded.entries()]) {
    if (entry.type === keepType || !HEAVY_TYPES.has(entry.type)) continue;
    _loaded.delete(name);
    _loadPromises.delete(name);
    try {
      const sdk = await getSdk();
      await sdk.unloadModel({ modelId: entry.modelId });
      console.log(`[qvac] Unloaded ${name} to make room for ${keepType}`);
    } catch (e) {
      console.warn(`[qvac] Unload of ${name} failed: ${e.message}`);
    }
  }
}

async function evictIfNeeded(keepName, keepType) {
  const cap = residentCapFor(keepType);
  while ([..._loaded.values()].filter(e => e.type === keepType).length >= cap) {
    // pick least-recently-used of the SAME type, excluding the model we're about to (re)use
    let lruName = null, lruTime = Infinity;
    for (const [name, e] of _loaded) {
      if (name === keepName || e.type !== keepType) continue;
      if (e.lastUsed < lruTime) { lruTime = e.lastUsed; lruName = name; }
    }
    if (!lruName) break;
    const entry = _loaded.get(lruName);
    _loaded.delete(lruName);
    try {
      const sdk = await getSdk();
      await sdk.unloadModel({ modelId: entry.modelId });
      console.log(`[qvac] Unloaded LRU ${keepType} model ${lruName} to free memory`);
    } catch (e) {
      console.warn(`[qvac] Unload of ${lruName} failed: ${e.message}`);
    }
  }
}

async function getModelId(requested, loadOpts = {}) {
  const sdk = await getSdk();
  const { name, modelSrc, fallbackSrc } = resolveModel(sdk, requested);
  const type = loadOpts.type || typeForConstant(name);

  const existing = _loaded.get(name);
  if (existing) { existing.lastUsed = Date.now(); return existing.modelId; }

  if (_loadPromises.has(name)) return _loadPromises.get(name);

  // ctx_size/clustering are a completion-model concept (context window, RPC
  // layer-splitting) — only apply them for 'llm'; other engines get just the
  // bare essentials, matching the SDK's own non-completion examples.
  const loadOnce = async (src, label, clusterModelConfig) => {
    console.log(`[qvac] Loading model ${name}${label ? ` (${label})` : ''}...`);
    const extra = loadConfigFor(name, sdk, loadOpts.modelConfig);
    const row = llmHardwareNumbers(HARDWARE_ROW);
    // Cluster may name its own device list. ctx_size and parallel stay on
    // the hardware row, so one request cannot reload a larger context.
    // A vision model is the exception: the first load floors ctx_size at
    // 8192 when a projector is present. Those three fields are numbers:
    // the SDK schema rejects strings.
    const llmConfig = {
      verbosity: 0,
      ...(clusterModelConfig || {}),
      ...extra,
      device: clusterModelConfig?.device || row.device,
      gpuLayers: row.gpuLayers,
      ctxSize: visionContextSize(row.ctxSize, !!extra.projectionModelSrc),
      parallel: row.parallel,
    };
    const modelId = await sdk.loadModel({
      modelSrc: src,
      modelType: type,
      modelConfig: type === 'llm' ? llmConfig : modelConfigForLoad(type, extra),
      onProgress: (pr) => {
        const pct = pr && pr.percentage;
        if (pct == null) return;
        _trackDownload(name, { state: 'downloading', pct: Math.min(100, Math.round(pct)), requested });
        if (pct > 0 && Math.round(pct) % 25 === 0) {
          console.log(`[qvac] ${name} download: ${pct.toFixed(0)}%`);
        }
      },
    });
    if (type === 'llm') publishLoadedContext(llmConfig.ctxSize);
    return modelId;
  };

  // Opt-in multi-device pooling: if an RPC topic is configured and peers
  // already answer on it, split this model's layers across them instead of
  // loading solo. A worker-only device (lending memory, not initiating loads
  // itself) and a device with no peers up both fall straight through to a
  // normal single-device load — clustering is never a hard dependency.
  // Layer-splitting is a completion-model concept, so skip discovery entirely
  // for the small embedding/decision engines.
  let clusterModelConfig = null;
  if (type === 'llm' && !_clusterRuntime.workerOnly && _clusterRuntime.topic) {
    const peers = await discoverClusterPeers();
    if (peers.length >= _clusterRuntime.minPeers) {
      try {
        const deviceMap = sdk.getRpcDeviceMap(peers);
        clusterModelConfig = buildClusterModelConfig(peers.map((pr) => pr.url), deviceMap.map((d) => d.alias));
        if (clusterModelConfig) console.log(`[qvac] Loading ${name} clustered across ${peers.length} RPC peer(s)`);
      } catch (err) {
        console.warn(`[qvac] Cluster device map failed, loading solo: ${err.message}`);
      }
    }
  }

  const p = (async () => {
    _trackDownload(name, { state: 'downloading', pct: null, error: null, startedAt: Date.now(), finishedAt: null, requested });
    await dropHeavyExcept(type);
    await evictIfNeeded(name, type);
    let modelId;
    try {
      modelId = await loadOnce(modelSrc, fallbackSrc ? 'local blob' : '', clusterModelConfig);
    } catch (err) {
      // Local blob unusable (truncated/corrupt) — re-fetch via the registry.
      if (!fallbackSrc) throw err;
      console.warn(`[qvac] Local blob load failed (${err.message}) — retrying via registry`);
      modelId = await loadOnce(fallbackSrc, 'registry', clusterModelConfig);
    }
    _loaded.set(name, { modelId, lastUsed: Date.now(), type });
    _loadPromises.delete(name);
    _trackDownload(name, { state: 'ready', pct: 100, error: null, finishedAt: Date.now() });
    console.log(`[qvac] Model ready: ${name} (id=${modelId})`);
    return modelId;
  })();

  _loadPromises.set(name, p);
  try {
    return await p;
  } catch (err) {
    noteBackendError(err);
    _loadPromises.delete(name);
    _trackDownload(name, { state: 'error', error: err.message || String(err), finishedAt: Date.now() });
    throw err;
  }
}

// Explicit, manually-triggered download + load of a model (POST /api/models/download,
// Electron "Download"/"Retry" buttons). Unlike a lazy first-job load there is no
// race timeout here — a multi-GB fetch is allowed to take as long as it takes —
// and a success clears the circuit breaker so chat recovers immediately.
async function downloadModel(requested) {
  if (!ENABLED) throw new Error('QVAC is disabled (QVAC_DISABLED=1)');
  const modelId = await getModelId(requested);
  _failures = 0;
  _circuitOpenAt = 0;
  return modelId;
}

// Rough prompt-token count for metering. QVAC's completion addon does not expose
// a tokenizer, so we approximate at ~4 chars/token (ceil) plus a small per-message
// role overhead. Conservative for billing: it never undercounts a real prompt by
// much, and the output side is metered exactly from the stream.
function contentChars(content) {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const part of content) n += part?.text?.length || 0;
  return n;
}

function estimatePromptTokens(history) {
  let chars = 0;
  for (const m of (history || [])) chars += contentChars(m?.content) + 4;
  return Math.ceil(chars / 4);
}

// Same approximation over a raw messages[] payload (before history assembly) —
// used by the fee pre-flight, where we only have the request body.
function estimateMessagesTokens(messages, systemPrompt) {
  const rows = [...(messages || [])];
  if (systemPrompt) rows.push({ content: systemPrompt });
  return estimatePromptTokens(rows);
}

/**
 * Does this model treat `/no_think` as a control token rather than as text?
 * True for the Qwen3 instruct line only -- deliberately not qwen3.5-* or
 * qwen3vl-*, which share the prefix but not the behaviour.
 */
/**
 * Remove chain-of-thought from a completion.
 *
 * The dangling case is the one that bit us: when generation is cut off
 * mid-thought there is no </think>, the non-greedy match fails, and the raw
 * reasoning gets handed to the user as if it were the answer.
 */
function stripThinking(text) {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/i, '')
    .trim();
}

function supportsNoThink(model) {
  return /^qwen3-/i.test(String(model || ''));
}

// QVAC 0.25 takes ordered content parts. Attachments-before-text cannot say
// "this image" next to the picture, and the attachments field is going away.
function historyEntry(m) {
  const paths = (Array.isArray(m.attachments) ? m.attachments : [])
    .filter(a => a && typeof a.path === 'string' && a.path.length)
    .map(a => a.path);
  const text = m.content == null ? '' : String(m.content);
  const reasoning = m.role === 'assistant' && typeof m.reasoning === 'string' && m.reasoning
    ? m.reasoning
    : '';
  if (!paths.length) {
    const entry = { role: m.role, content: text };
    if (reasoning) entry.reasoning = reasoning;
    return entry;
  }
  const content = [];
  if (text) content.push({ type: 'text', text });
  for (const p of paths) content.push({ type: 'media', path: p });
  const entry = { role: m.role, content };
  if (reasoning) entry.reasoning = reasoning;
  return entry;
}

function appendNoThink(content) {
  if (typeof content === 'string') return content + '\n/no_think';
  if (!Array.isArray(content)) return '/no_think';
  const parts = content.map(p => ({ ...p }));
  const text = parts.find(p => p.type === 'text');
  if (text) text.text += '\n/no_think';
  else parts.unshift({ type: 'text', text: '/no_think' });
  return parts;
}

// ── Chat completion (generic messages[] interface) ──────────────────────────
// messages: [{ role: 'system'|'user'|'assistant', content: string }, ...]
// Returns the assistant text, or null when QVAC is disabled/unavailable so
// callers can decide their own fallback.
async function chat(messages, opts = {}) {
  if (!ENABLED) return null;
  if (circuitOpen()) return null;

  const {
    model,
    maxTokens = 512,          // hard ceiling on OUTPUT tokens for this call
    timeLimit = 120000,
    jsonMode = false,
    jsonSchema = null,        // { name, schema } — grammar-constrained to this exact shape
    responseFormat = null,    // full override: { type: 'text'|'json_object'|'json_schema', json_schema? }
    noThink = true,           // suppress chain-of-thought, where the model supports it
    systemPrompt,
    withUsage = false,        // when true, return { text, promptTokens, completionTokens, totalTokens }
    hardTokenCap = 0,         // stop generation after this many OUTPUT tokens (0 = uncapped)
    onToken = null,           // optional callback(token) for live streaming to a client
    shouldStop = null,        // optional () => bool, checked per token: true → cancel early
    topLogprobs = 0,          // QVAC 0.28: per-token log-probabilities on contentDelta
    continueFinalMessage = false, // continue the last assistant turn instead of a new one
  } = opts;

  // Grammar-constrained output (QVAC SDK 0.21+): the engine itself refuses to
  // emit a token that would violate the format, so callers no longer need the
  // "ask nicely + regex-repair the result" dance jsonMode used to require.
  // jsonSchema pins the exact keys/types; jsonMode alone only guarantees *some*
  // valid JSON (the SDK's own docs note a small model will often shortcut to
  // `{}` under that weaker grammar — pass jsonSchema whenever the shape is
  // known ahead of time).
  const effectiveResponseFormat = responseFormat
    || (jsonSchema ? { type: 'json_schema', json_schema: jsonSchema }
      : (jsonMode ? { type: 'json_object' } : null));

  return enqueueChat(async () => {
    try {
      const modelId = await Promise.race([
        getModelId(model),
        new Promise((_, rej) => setTimeout(() => rej(new Error('QVAC model load timeout')), timeLimit)),
      ]);

      const sdk = await getSdk();

      // Build history; inject/override a system prompt when provided.
      const history = [];
      const sys = systemPrompt || (jsonMode
        ? 'You are a JSON-only responder. Output only valid JSON. No explanations, no markdown.'
        : null);
      if (sys) history.push({ role: 'system', content: sys });

      for (const m of (messages || [])) {
        if (m && m.role && (m.content != null || (Array.isArray(m.attachments) && m.attachments.length)) && ['system', 'user', 'assistant'].includes(m.role)) {
          history.push(historyEntry(m));
        }
      }
      // Append /no_think to the last user turn for Qwen3 fast responses.
      //
      // Only where it is an actual control token. Qwen3 recognises it; qwen3.5
      // and qwen3vl do not, and there it arrives as literal text in the user's
      // message -- the model then reasons ABOUT the string ("Constraint:
      // '/no_think' suggests the user wants a direct answer...") and burns the
      // context deliberating over a switch that was meant to save tokens.
      if (noThink && supportsNoThink(model)) {
        for (let i = history.length - 1; i >= 0; i--) {
          if (history[i].role !== 'user') continue;
          history[i] = { ...history[i], content: appendNoThink(history[i].content) };
          break;
        }
      }

      // Both caps are ceilings; the tighter one wins. 0 means "not set".
      const caps = [maxTokens, hardTokenCap].filter(n => Number(n) > 0);
      const effectiveCap = caps.length ? Math.min(...caps) : 0;

      const generationParams = {};
      const topN = Number(topLogprobs);
      const wantLogprobs = Number.isFinite(topN) && topN > 0;
      if (wantLogprobs) generationParams.topLogprobs = Math.min(20, Math.trunc(topN));
      if (continueFinalMessage) generationParams.continueFinalMessage = true;
      const run = sdk.completion({
        modelId, history, stream: true,
        ...(effectiveResponseFormat ? { responseFormat: effectiveResponseFormat } : {}),
        ...(Object.keys(generationParams).length ? { generationParams } : {}),
      });
      let text = '';
      let truncated = false;
      let completionTokens = 0;           // exact: one stream chunk == one output token
      const logprobs = [];
      // Log-probabilities live on contentDelta events. The token stream only
      // yields the text, so a request that asked for them reads events.
      const pull = async function* () {
        if (wantLogprobs) {
          for await (const event of run.events) {
            if (!event || event.type !== 'contentDelta') continue;
            yield { token: event.text || '', logprobs: event.logprobs };
          }
          return;
        }
        for await (const token of run.tokenStream) yield { token };
      };
      for await (const piece of pull()) {
        text += piece.token;
        completionTokens++;
        if (piece.logprobs) logprobs.push(piece.logprobs);
        if (onToken) { try { onToken(piece.token); } catch { /* client hung up — keep counting */ } }
        // Cooperative cancel: a peer already published the winning result, so stop
        // burning compute on a job we've lost (see miner-node first-result-wins).
        if (shouldStop) { let stop = false; try { stop = !!shouldStop(); } catch { /* ignore */ } if (stop) { try { run.cancel?.(); } catch { /* */ } break; } }
        // Stop at the tightest cap that applies.
        //
        // hardTokenCap is the no-refund budget bound: stop once we've generated
        // every token the requester paid for (see gas-estimator.outputTokenCap).
        // maxTokens is the unconditional ceiling, and it matters most when
        // hardTokenCap is 0 (free chat) -- without it a model that degenerates
        // into a repetition loop generates until the runtime falls over, which
        // surfaces to the user as "produced no output" after a long stall.
        if (effectiveCap > 0 && completionTokens >= effectiveCap) {
          truncated = true;
          try { run.cancel?.(); } catch { /* best-effort — loop break is enough */ }
          break;
        }
      }
      let assistantReasoning = '';
      if (!truncated && withUsage) {
        try {
          const final = await run.final;
          if (typeof final?.assistantReasoning === 'string') assistantReasoning = final.assistantReasoning;
        } catch { /* a cancel rejects final; the text already collected still stands */ }
      }

      // A closed block first, then a dangling one: if generation was cut off
      // mid-thought there is no </think>, the non-greedy match fails, and the
      // raw reasoning would otherwise be handed to the user as the answer.
      text = stripThinking(text);
      _failures = 0;
      _backendFault = null;
      if (withUsage) {
        const promptTokens = estimatePromptTokens(history);
        const usage = { text, promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
        if (logprobs.length) usage.logprobs = logprobs;
        if (assistantReasoning) usage.assistantReasoning = assistantReasoning;
        return usage;
      }
      return text;
    } catch (err) {
      noteBackendError(err);
      _failures++;
      if (_failures >= CIRCUIT_OPEN_AFTER) {
        _circuitOpenAt = Date.now();
        console.warn(`[qvac] Circuit open after ${_failures} failures — retry in 5 min`);
      } else {
        console.error('[qvac] completion failed:', err.message);
      }
      return null;
    }
  });
}

// Convenience: single-prompt chat (matches the old brain.qvacChat shape).
async function complete(prompt, opts = {}) {
  return chat([{ role: 'user', content: String(prompt) }], opts);
}

// ── Embeddings (llamacpp-embedding) ─────────────────────────────────────────
// Returns a float embedding vector for `text`, or null when QVAC is disabled/
// unavailable — same degrade-gracefully contract as chat(). model defaults to
// the EmbeddingGemma pilot entry; pass a name from BUILTIN_MODELS to override.
async function embed(text, opts = {}) {
  if (!ENABLED) return null;
  if (circuitOpen()) return null;
  const { model = 'embeddinggemma-300m', timeLimit = 60000 } = opts;
  return enqueue(async () => {
    try {
      const modelId = await Promise.race([
        getModelId(model),
        new Promise((_, rej) => setTimeout(() => rej(new Error('QVAC model load timeout')), timeLimit)),
      ]);
      const sdk = await getSdk();
      const { embedding } = await sdk.embed({ modelId, text: String(text) });
      _failures = 0;
      _backendFault = null;
      return embedding;
    } catch (err) {
      noteBackendError(err);
      _failures++;
      if (_failures >= CIRCUIT_OPEN_AFTER) _circuitOpenAt = Date.now();
      console.error('[qvac] embed failed:', err.message);
      return null;
    }
  });
}

// ── Decisions (llamacpp-decision) ───────────────────────────────────────────
// `state` is the free-text situation to judge; `questions` maps a field name to
// { type: 'choice'|'score'|'noul', instructions, criteria }, matching the SDK's
// own decide() example. Returns the parsed decision object, or null when
// unavailable. model defaults to the LAYA pilot entry.
async function decide(state, questions, opts = {}) {
  if (!ENABLED) return null;
  if (circuitOpen()) return null;
  const { model = 'laya-decision-322m', timeLimit = 60000 } = opts;
  return enqueue(async () => {
    try {
      const modelId = await Promise.race([
        getModelId(model),
        new Promise((_, rej) => setTimeout(() => rej(new Error('QVAC model load timeout')), timeLimit)),
      ]);
      const sdk = await getSdk();
      const result = await sdk.decide({ modelId, state: String(state), questions });
      _failures = 0;
      _backendFault = null;
      return result;
    } catch (err) {
      noteBackendError(err);
      _failures++;
      if (_failures >= CIRCUIT_OPEN_AFTER) _circuitOpenAt = Date.now();
      console.error('[qvac] decide failed:', err.message);
      return null;
    }
  });
}

// True when the model's weights are actually downloaded on this machine (≥1 MB
// blob under ~/.qvac/models). Needs the SDK to map the friendly/constant name to
// a modelId descriptor; returns false when the backend can't be loaded so the
// private-mode picker never advertises a model that can't run here. A currently
// loaded model is installed by definition (it came off disk).
async function isInstalled(name) {
  if (!ENABLED) return false;              // explicitly disabled (QVAC_DISABLED=1)
  if (_loaded.has(name)) return true;
  const aliased = ALIASES[(name || '').toLowerCase()] || name;
  if (_loaded.has(aliased)) return true;
  // Detect the on-disk blob via a descriptor sourced from the static registry
  // when needed — so a model downloaded by an earlier run is still found even if
  // the native inference addon can't load on this machine (Windows w/o Vulkan).
  const descriptor = (await descriptorFor(aliased)) || (await descriptorFor(name));
  return descriptor ? !!localBlobPath(descriptor) : false;
}

// ── Model listing (for the picker / /api/models) ────────────────────────────
// Returns [{ name, label, loaded, installed }] — built-ins + currently loaded +
// registry. `loaded` = resident in RAM right now; `installed` = weights are on
// disk. Private/local mode must filter on `installed`, not `loaded`.
async function listModels() {
  const out = new Map();
  let sdk = null;
  if (ENABLED) { try { sdk = await getSdk(); } catch { /* backend unavailable — fall back to registry data */ } }
  // Descriptor source that survives a dead native addon: live SDK if present,
  // else the static registry data file (see getRegistryDescriptors).
  const reg = (sdk && Object.keys(sdk).length) ? null : await getRegistryDescriptors();
  const installedFor = (constant) => {
    const descriptor = (sdk && sdk[constant]) || (reg && reg[constant]);
    return descriptor ? !!localBlobPath(descriptor) : false;
  };
  for (const m of BUILTIN_MODELS) {
    out.set(m.name, {
      name: m.name, label: m.label, type: m.type || 'llm',
      loaded: _loaded.has(m.constant),
      installed: _loaded.has(m.constant) || installedFor(m.constant),
    });
  }
  for (const name of _loaded.keys()) {
    if (!out.has(name)) out.set(name, { name, label: name, loaded: true, installed: true });
  }
  // Best-effort: enrich with the distributed registry (non-fatal if offline).
  try {
    if (sdk && typeof sdk.modelRegistrySearch === 'function') {
      const entries = await sdk.modelRegistrySearch({ addon: 'llamacpp-completion' });
      for (const e of (entries || [])) {
        const name = e.id || e.name;
        if (name && !out.has(name)) out.set(name, { name, label: e.label || name, loaded: false, installed: false });
      }
    }
  } catch { /* registry offline — built-ins are enough */ }
  return [...out.values()];
}

function status() {
  return {
    enabled: ENABLED,
    defaultModel: DEFAULT_MODEL,
    maxResident: MAX_RESIDENT,
    residentCaps: RESIDENT_CAPS,
    ctx_size: HARDWARE_ROW.ctx_size,
    parallel: HARDWARE_ROW.parallel,
    device: HARDWARE_ROW.device,
    gpu_layers: HARDWARE_ROW.gpu_layers,
    loaded: [..._loaded.entries()].map(([name, e]) => ({ name, type: e.type })),
    circuitOpen: circuitOpen(),
    fault: _backendFault,
    cluster: clusterView(),
  };
}

// Drop resident models so the next request loads again and discovers phones
// that joined after the weights were already in memory.
async function unloadResident(type) {
  const dropped = [];
  if (!ENABLED) return dropped;
  let sdk = null;
  try { sdk = await getSdk(); } catch { return dropped; }
  for (const [name, entry] of [..._loaded.entries()]) {
    if (type && entry.type !== type) continue;
    _loaded.delete(name);
    _loadPromises.delete(name);
    try {
      await sdk.unloadModel({ modelId: entry.modelId });
      dropped.push(name);
      console.log(`[qvac] Unloaded ${name} so the next load can use cluster peers`);
    } catch (e) {
      console.warn(`[qvac] Unload of ${name} failed: ${e.message}`);
    }
  }
  return dropped;
}

const TASK_MODELS = {
  embed: 'embeddinggemma-300m',
  'embed-image': 'megaloc',
  decide: 'laya-decision-322m',
  rerank: 'jina-reranker',
  transcribe: 'whisper-tiny',
  translate: 'translatepsy-0.8b',
  tts: 'tts-supertonic',
  ocr: 'ocr-latin',
  image: 'sd-2.1',
  video: 'wan-t2v-1.3b',
  upscale: 'realesrgan-x4',
  music: 'music-acestep',
  classify: 'mobilenet-3class',
  // No SDK constant. The caller must pass a BridgeDepth GGUF path.
  stereo: '',
  // No SDK constant. The caller must pass a CleanPose GGUF path.
  pose: '',
  segment: 'rtmdet-ins',
  vla: 'smolvla',
  world: 'abot-world',
};

const TASK_TYPES = {
  embed: 'llamacpp-embedding',
  'embed-image': 'ggml-image-embedding',
  decide: 'llamacpp-decision',
  rerank: 'llamacpp-rerank',
  transcribe: 'whispercpp-transcription',
  tts: 'tts-ggml',
  ocr: 'ggml-ocr',
  image: 'sdcpp-generation',
  video: 'sdcpp-generation',
  upscale: 'sdcpp-generation',
  music: 'audiogen-ggml',
  classify: 'ggml-classification',
  stereo: 'ggml-stereo-depth',
  pose: 'ggml-object-pose',
  segment: 'ggml-instance-segmentation',
  vla: 'ggml-vla',
  world: 'sdcpp-generation',
};

const LONG_TASKS = new Set(['image', 'video', 'music', 'upscale', 'world']);

function taskFile(files, kind) {
  return (files || []).find(f => f && f.kind === kind && typeof f.path === 'string' && f.path) || null;
}

// The audio decoder accepts mp3, m4a, ogg, wav, flac, aac, and raw. A browser
// MediaRecorder clip is webm/opus, which the decoder rejects after the model
// has already loaded. Convert that with ffmpeg when it is installed. The
// explorer mic records wav so this path is the fallback for an older client.
function whisperAudioPath(filePath) {
  const path = require('path');
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext !== '.webm' && ext !== '.weba' && ext !== '.opus') return Promise.resolve(filePath);
  return new Promise((resolve, reject) => {
    const { spawn } = require('child_process');
    const fs = require('fs');
    const os = require('os');
    const out = path.join(os.tmpdir(), `dai-voice-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.wav`);
    const bin = process.env.FFMPEG_PATH || 'ffmpeg';
    let child;
    try {
      child = spawn(bin, ['-y', '-i', filePath, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', out], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (err) {
      reject(new Error('This recording is webm. The speech model reads wav, and ffmpeg is not available to convert it.'));
      return;
    }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* already gone */ } }, 20000);
    child.on('error', () => {
      clearTimeout(timer);
      reject(new Error('This recording is webm. The speech model reads wav, and ffmpeg is not available to convert it.'));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && fs.existsSync(out) && fs.statSync(out).size > 44) resolve(out);
      else reject(new Error('This recording is webm. The speech model reads wav, and ffmpeg could not convert it.'));
    });
  });
}

function readBytes(filePath) {
  return require('fs').readFileSync(filePath);
}

function wavFromPcm(pcm, sampleRate, channels = 1, bitsPerSample = 16) {
  const data = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm.buffer || pcm, pcm.byteOffset || 0, pcm.byteLength || pcm.length);
  const header = Buffer.alloc(44);
  const blockAlign = channels * (bitsPerSample / 8);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * blockAlign, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function saveMedia(kind, mime, buf, caption) {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const crypto = require('crypto');
  const ext = mime.includes('png') ? '.png'
    : mime.includes('wav') ? '.wav'
    : mime.includes('avi') ? '.avi'
    : '.bin';
  const dir = path.join(os.homedir(), '.dai-miner', 'chat-attachments');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`);
  const body = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  fs.writeFileSync(filePath, body);
  const cap = 900_000;
  const dataUrl = body.length <= cap ? `data:${mime};base64,${body.toString('base64')}` : null;
  let text = caption || '';
  if (kind === 'image' && dataUrl) text += `\n\n![image](${dataUrl})`;
  else if (kind === 'audio' && dataUrl) text += `\n\n[audio](${dataUrl})`;
  else text += `\n\nSaved to ${filePath}`;
  return {
    text: text.trim(),
    model: null,
    media: [{ kind, mime, path: filePath, dataUrl }],
    tokensUsed: Math.max(64, Math.ceil(body.length / 1024)),
  };
}

function asFloat32(value, label) {
  if (value instanceof Float32Array) return value;
  if (!Array.isArray(value)) throw new Error(`${label} must be a list of numbers`);
  if (value.length && Array.isArray(value[0])) return Float32Array.from(value.flat());
  return Float32Array.from(value);
}

function asInt32(value, label) {
  if (value instanceof Int32Array) return value;
  if (!Array.isArray(value)) throw new Error(`${label} must be a list of numbers`);
  return Int32Array.from(value);
}

function asUint8(value, label) {
  if (value instanceof Uint8Array) return value;
  if (!Array.isArray(value)) throw new Error(`${label} must be a list of numbers`);
  return Uint8Array.from(value);
}

function vectorText(label, vec) {
  const arr = Array.from(vec || []);
  return `${label} (${arr.length} dimensions)\n${JSON.stringify(arr)}`;
}

async function dispatchTask(sdk, modelId, spec, model) {
  const task = spec.task;
  const text = String(spec.text || '').trim();
  const type = typeForConstant(model);

  if (task === 'embed') {
    if (!text) throw new Error('/embed needs text');
    const { embedding } = await sdk.embed({ modelId, text });
    return { text: vectorText('Embedding', embedding), model, tokensUsed: Math.ceil(text.length / 4) };
  }

  if (task === 'embed-image') {
    const image = taskFile(spec.files, 'image');
    if (!image) throw new Error('/embed-image needs an image attachment');
    const { embedding } = await sdk.embedBatch({ modelId, inputs: [{ image: readBytes(image.path) }] });
    const vec = Array.isArray(embedding?.[0]) ? embedding[0] : embedding;
    return { text: vectorText('Image embedding', vec), model, tokensUsed: 64 };
  }

  if (task === 'decide') {
    const state = String(spec.state || text || '').trim();
    if (!state) throw new Error('/decide needs a question');
    const questions = spec.questions || {
      answer: { type: 'choice', instructions: state, criteria: ['yes', 'no'] },
    };
    const result = await sdk.decide({ modelId, state, questions });
    const body = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
    return { text: `Decision\n${body}`, model, tokensUsed: Math.ceil(state.length / 4) + 32 };
  }

  if (task === 'rerank') {
    const query = String(spec.query || text || '').trim();
    const documents = (spec.documents || []).map(d => String(d));
    if (!query || documents.length < 2) throw new Error('/rerank needs a query and at least two documents, separated by ||');
    const scores = await sdk.rerank({ modelId, query, documents });
    const ranked = documents
      .map((document, index) => ({ score: scores[index], document }))
      .sort((a, b) => b.score - a.score);
    const lines = ranked.map(r => `${Number(r.score).toFixed(3)}  ${r.document}`);
    return { text: lines.join('\n'), model, tokensUsed: Math.ceil((query.length + documents.join('').length) / 4) };
  }

  if (task === 'transcribe') {
    const audio = taskFile(spec.files, 'audio');
    if (!audio) throw new Error('/transcribe needs an audio attachment (wav, mp3, flac, ogg, or m4a, up to 1 MB)');
    const audioPath = await whisperAudioPath(audio.path);
    const heard = await sdk.transcribe({ modelId, audioChunk: audioPath });
    const transcript = typeof heard === 'string' ? heard : (heard?.text || '');
    return { text: transcript || '(no speech detected)', model, tokensUsed: Math.max(32, Math.ceil(String(transcript).length / 4)) };
  }

  if (task === 'translate') {
    if (!text) throw new Error('/translate needs text. Example: /translate es Hello');
    const to = spec.to || 'en';
    const modelType = type === 'nmtcpp-translation' ? 'nmtcpp-translation' : 'llamacpp-completion';
    const result = sdk.translate({
      modelId,
      text,
      ...(spec.from ? { from: spec.from } : {}),
      to,
      modelType,
      stream: false,
    });
    const translated = await result.text;
    return { text: translated, model, tokensUsed: Math.ceil((text.length + String(translated || '').length) / 4) };
  }

  if (task === 'tts') {
    if (!text) throw new Error('/tts needs text to speak');
    const result = sdk.textToSpeech({ modelId, text, inputType: 'text', stream: false });
    const samples = await result.buffer;
    const sampleRate = (await result.sampleRate) || 44100;
    const saved = saveMedia('audio', 'audio/wav', wavFromPcm(Int16Array.from(samples), sampleRate), 'Speech');
    saved.model = model;
    return saved;
  }

  if (task === 'ocr') {
    const image = taskFile(spec.files, 'image');
    if (!image) throw new Error('/ocr needs an image attachment');
    const { blocks } = sdk.ocr({ modelId, image: readBytes(image.path), stream: false });
    const list = await blocks;
    const found = (list || []).map(b => b?.text).filter(Boolean).join('\n');
    return { text: found || '(no text found)', model, tokensUsed: Math.max(32, Math.ceil(found.length / 4)) };
  }

  if (task === 'image') {
    if (!text) throw new Error('/image needs a prompt');
    const { outputs } = sdk.diffusion({
      modelId,
      prompt: text,
      width: spec.width || 512,
      height: spec.height || 512,
      steps: 20,
      seed: -1,
    });
    const buffers = await outputs;
    if (!buffers?.[0]) throw new Error('Image generation produced no output');
    const saved = saveMedia('image', 'image/png', buffers[0], 'Generated image.');
    saved.model = model;
    return saved;
  }

  if (task === 'video') {
    if (!text) throw new Error('/video needs a prompt');
    const { outputs } = sdk.video({
      modelId,
      mode: 'txt2vid',
      prompt: text,
      width: spec.width || 480,
      height: spec.height || 832,
      videoFrames: 17,
      fps: 16,
      steps: 20,
      cfgScale: 6,
      flowShift: 3,
      seed: -1,
      vaeTiling: true,
    });
    const buffers = await outputs;
    if (!buffers?.[0]) throw new Error('Video generation produced no output');
    const saved = saveMedia('video', 'video/x-msvideo', buffers[0], 'Generated video.');
    saved.model = model;
    return saved;
  }

  if (task === 'upscale') {
    const image = taskFile(spec.files, 'image');
    if (!image) throw new Error('/upscale needs an image attachment');
    const { outputs } = sdk.upscale({ modelId, image: readBytes(image.path) });
    const buffers = await outputs;
    if (!buffers?.[0]) throw new Error('Upscale produced no output');
    const saved = saveMedia('image', 'image/png', buffers[0], 'Upscaled image.');
    saved.model = model;
    return saved;
  }

  if (task === 'music') {
    if (!text) throw new Error('/music needs a description');
    const run = sdk.audioGen({ modelId, caption: text, lyrics: '[Instrumental]', duration: 8 });
    const audio = await run.audio;
    if (!audio?.pcm) throw new Error('Music generation produced no audio');
    const wav = wavFromPcm(audio.pcm, audio.sampleRate || 44100, audio.channels || 2, audio.bitsPerSample || 16);
    const saved = saveMedia('audio', 'audio/wav', wav, 'Generated music.');
    saved.model = model;
    return saved;
  }

  if (task === 'classify') {
    const image = taskFile(spec.files, 'image');
    if (!image) throw new Error('/classify needs an image attachment');
    const results = await sdk.classify({ modelId, image: readBytes(image.path) });
    const lines = (results || []).map(r => `${r.label}  ${(Number(r.confidence) * 100).toFixed(1)}%`);
    return { text: lines.join('\n') || '(no labels)', model, tokensUsed: 32 };
  }

  if (task === 'stereo') {
    const images = (spec.files || []).filter(f => f && f.kind === 'image' && f.path);
    if (images.length < 2) throw new Error('/stereo needs two images: the left view, then the right view');
    const map = await sdk.estimateDisparity({
      modelId,
      left: readBytes(images[0].path),
      right: readBytes(images[1].path),
    });
    const values = map?.disparity;
    const n = values?.length || 0;
    if (!n) throw new Error('Stereo depth produced no disparity map');
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const v = values[i];
      if (v < min) min = v;
      if (v > max) max = v;
      sum += v;
    }
    const centre = values[((map.height >> 1) * map.width) + (map.width >> 1)] || 0;
    const saved = saveMedia(
      'bin',
      'application/octet-stream',
      Buffer.from(values.buffer, values.byteOffset, values.byteLength),
      `Disparity map ${map.width}×${map.height}. Centre ${Number(centre).toFixed(2)} px, min ${min.toFixed(2)}, max ${max.toFixed(2)}, mean ${(sum / n).toFixed(2)}. Depth is focalPx * baseline / disparity.`,
    );
    saved.model = model;
    return saved;
  }

  if (task === 'pose') {
    const image = taskFile(spec.files, 'image');
    if (!image) throw new Error('/pose needs a 224×224 RGB crop');
    const points = asFloat32(spec.points, '/pose points');
    const pixels = asInt32(spec.pixels, '/pose pixels');
    if (!points.length || !pixels.length) throw new Error('/pose needs points (camera-space XYZ) and pixels (crop indices)');
    const pose = await sdk.estimateObjectPose({
      modelId,
      image: readBytes(image.path),
      points,
      pixels,
      category: Number.isFinite(Number(spec.category)) ? Number(spec.category) : 0,
    });
    const pack = (arr) => Array.from(arr || []);
    return {
      text: JSON.stringify({
        rotation: pack(pose?.rotation),
        translation: pack(pose?.translation),
        size: pack(pose?.size),
      }),
      model,
      tokensUsed: 64,
    };
  }

  if (task === 'segment') {
    const image = taskFile(spec.files, 'image');
    if (!image) throw new Error('/segment needs an image attachment');
    const args = { modelId, image: readBytes(image.path) };
    const threshold = Number(spec.scoreThreshold);
    if (Number.isFinite(threshold)) args.scoreThreshold = threshold;
    const cap = Number(spec.maxInstances);
    if (Number.isFinite(cap) && cap > 0) args.maxInstances = Math.min(100, Math.trunc(cap));
    const { instances, width, height } = await sdk.segmentImage(args);
    const lines = (instances || []).map((inst) => {
      const score = Number(inst?.score);
      const pct = Number.isFinite(score) ? `${(score * 100).toFixed(1)}%` : '';
      const maskBytes = inst?.mask?.byteLength || 0;
      return `#${inst?.classId} ${pct} box ${JSON.stringify(inst?.box || null)} mask ${maskBytes} bytes`.trim();
    });
    const head = `Instances ${width || '?'}×${height || '?'} (${lines.length})`;
    return { text: lines.length ? `${head}\n${lines.join('\n')}` : `${head}\n(no instances)`, model, tokensUsed: 32 };
  }

  if (task === 'vla') {
    const frames = spec.images;
    if (!Array.isArray(frames) || !frames.length) {
      throw new Error('/vla needs images: one preprocessed float list per camera');
    }
    const images = frames.map((frame, i) => asFloat32(frame, `/vla images[${i}]`));
    const robot = spec.robotState != null ? spec.robotState : (Array.isArray(spec.state) ? spec.state : []);
    const state = asFloat32(robot, '/vla state');
    const tokens = asInt32(spec.tokens || [], '/vla tokens');
    const mask = asUint8(spec.mask || [], '/vla mask');
    if (spec.embodiment != null && typeof sdk.vlaSetEmbodiment === 'function') {
      await sdk.vlaSetEmbodiment({ modelId, embodiment: spec.embodiment });
    }
    const { hparams } = await sdk.vlaHparams({ modelId });
    const size = Number(spec.imgWidth) || hparams?.visionImageSize;
    const noise = spec.noise != null ? asFloat32(spec.noise, '/vla noise') : undefined;
    const run = await sdk.vla({
      modelId,
      images,
      imgWidth: size,
      imgHeight: Number(spec.imgHeight) || size,
      state,
      tokens,
      mask,
      ...(noise ? { noise } : {}),
      ...(spec.adaptiveDepth === false ? { adaptiveDepth: false } : {}),
    });
    const actions = Array.from(run?.actions || []);
    return {
      text: JSON.stringify({
        actionDim: run?.actionDim,
        chunkSize: run?.chunkSize,
        actions,
      }),
      model,
      tokensUsed: Math.max(32, actions.length),
    };
  }

  if (task === 'world') {
    const image = taskFile(spec.files, 'image');
    if (!image) throw new Error('/world needs a first-frame image');
    if (!text) throw new Error('/world needs a scene prompt');
    const created = sdk.worldCreateScene({ modelId, prompt: text, image: readBytes(image.path) });
    await created.stats;
    const keys = spec.keys;
    if (keys == null || keys === '') {
      return { text: 'World scene is ready.', model, tokensUsed: 64 };
    }
    const stepped = sdk.worldStep({ modelId, keys });
    const frames = await stepped.frames;
    if (!frames?.[0]) throw new Error('World step produced no frames');
    const saved = saveMedia('image', 'image/png', frames[0], 'World frame.');
    saved.model = model;
    return saved;
  }

  throw new Error(`QVAC task "${task}" is not available`);
}

// Non-chat QVAC capabilities. Throws on a bad request or an engine failure
// so the job API can show the reason. Returns null only when QVAC is disabled.
async function runTask(spec, opts = {}) {
  if (!ENABLED) return null;
  if (circuitOpen()) throw new Error('QVAC is temporarily unavailable');
  const task = spec?.task;
  if (!task || !Object.prototype.hasOwnProperty.call(TASK_MODELS, task)) {
    throw new Error(`Unknown QVAC task "${task}"`);
  }
  const model = spec?.model || TASK_MODELS[task];
  if (!model) {
    const need = {
      stereo: 'Stereo depth has no bundled model. Set model to a bridgedepth-vits-f32.gguf path.',
      pose: 'Object pose has no bundled model. Set model to a CleanPose GGUF path.',
    };
    throw new Error(need[task] || `QVAC task "${task}" needs a model.`);
  }
  const timeLimit = Math.max(opts.timeLimit || 0, LONG_TASKS.has(task) ? 600_000 : 180_000);
  const loadOpts = {};
  if (TASK_TYPES[task]) loadOpts.type = TASK_TYPES[task];
  if (task === 'tts') {
    const cfg = {};
    if (spec.language) cfg.language = spec.language;
    if (spec.referenceAudio) cfg.referenceAudioSrc = spec.referenceAudio;
    const clip = taskFile(spec.files, 'audio');
    if (clip && /qwen3/i.test(String(model))) cfg.referenceAudioSrc = clip.path;
    if (Object.keys(cfg).length) loadOpts.modelConfig = cfg;
  }
  if (task === 'transcribe' && /parakeet|transcribepsy/i.test(String(model))) loadOpts.type = 'parakeet-transcription';
  if (task === 'transcribe' && /parakeet|transcribepsy/i.test(String(model)) && (spec.cleanMode || /clean[_-]?mode/i.test(String(model)))) {
    loadOpts.modelConfig = { ...(loadOpts.modelConfig || {}), cleanMode: true };
  }
  if (task === 'vla') {
    const cfg = {};
    if (spec.centerCrop === false) cfg.centerCrop = false;
    if (spec.embodiment != null) cfg.embodiment = spec.embodiment;
    if (Object.keys(cfg).length) loadOpts.modelConfig = cfg;
  }

  return enqueue(async () => {
    try {
      const modelId = await Promise.race([
        getModelId(model, loadOpts),
        new Promise((_, rej) => setTimeout(() => rej(new Error('QVAC model load timeout')), timeLimit)),
      ]);
      const sdk = await getSdk();
      const out = await dispatchTask(sdk, modelId, spec, model);
      _failures = 0;
      _backendFault = null;
      return out;
    } catch (err) {
      noteBackendError(err);
      _failures++;
      if (_failures >= CIRCUIT_OPEN_AFTER) {
        _circuitOpenAt = Date.now();
        console.warn(`[qvac] Circuit open after ${_failures} failures — retry in 5 min`);
      } else {
        console.error(`[qvac] ${task} failed:`, err.message);
      }
      throw err;
    }
  });
}

module.exports = {
  chat,
  supportsNoThink,
  stripThinking,
  historyEntry,
  loadConfigFor,
  visionContextSize,
  complete,
  embed,
  decide,
  runTask,
  TASK_MODELS,
  backendFault,
  listModels,
  isInstalled,
  getModelId,
  downloadModel,
  downloadStatus,
  status,
  typeForConstant,
  residentCapFor,
  buildClusterModelConfig,
  llmHardwareNumbers,
  modelConfigForLoad,
  configureCluster,
  clusterView,
  discoverClusterPeers,
  startClusterWorker,
  stopClusterWorker,
  unloadResident,
  estimatePromptTokens,
  estimateMessagesTokens,
  DEFAULT_MODEL,
  ENABLED,
};
