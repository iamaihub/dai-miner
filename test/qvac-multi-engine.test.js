/**
 * Multi-engine resident pool (Phase 1: llamacpp-embedding / llamacpp-decision
 * alongside llamacpp-completion).
 *
 * typeForConstant/residentCapFor are the pure pieces of the new per-type LRU
 * scoping — they decide which pool a model belongs to and how many of that
 * type may stay resident at once. evictIfNeeded/getModelId themselves need
 * the native addon (same reason buildClusterModelConfig is the only piece of
 * the RPC-cluster code unit tested here), so they aren't covered directly.
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { typeForConstant, residentCapFor } = require('../src/checker/utils/qvac-models.js');

describe('typeForConstant', () => {
  it('maps the pilot embedding/decision constants to their SDK modelType', () => {
    expect(typeForConstant('EMBEDDINGGEMMA_300M_Q8_0')).toBe('llamacpp-embedding');
    expect(typeForConstant('LAYA_MULTILINGUAL_322M_Q8_0')).toBe('llamacpp-decision');
  });

  it('maps the 0.25 specialist constants onto their engines', () => {
    expect(typeForConstant('WHISPER_TINY')).toBe('whispercpp-transcription');
    expect(typeForConstant('whisper-tiny')).toBe('whispercpp-transcription');
    expect(typeForConstant('PARAKEET_TDT_0_6B_V3_Q8_0')).toBe('parakeet-transcription');
    expect(typeForConstant('OCR_LATIN')).toBe('ggml-ocr');
    expect(typeForConstant('TTS_MULTILINGUAL_SUPERTONIC3_Q8_0')).toBe('tts-ggml');
    expect(typeForConstant('BERGAMOT_EN_FR')).toBe('nmtcpp-translation');
    expect(typeForConstant('SD_V2_1_1B_Q8_0')).toBe('sdcpp-generation');
    expect(typeForConstant('WAN2_1_T2V_1_3B_FP16')).toBe('sdcpp-generation');
    expect(typeForConstant('REALESRGAN_X4PLUS_ANIME_6B')).toBe('sdcpp-generation');
    expect(typeForConstant('AUDIOGEN_ACESTEP_V15_TURBO_Q4_K_M')).toBe('audiogen-ggml');
    expect(typeForConstant('MOBILENETV3_3CLASS_V3_FP16')).toBe('ggml-classification');
    expect(typeForConstant('MEGALOC_F16')).toBe('ggml-image-embedding');
    expect(typeForConstant('jina-reranker')).toBe('llamacpp-rerank');
  });

  it('defaults every completion model (and anything unknown) to llm', () => {
    expect(typeForConstant('QWEN3_1_7B_INST_Q4')).toBe('llm');
    expect(typeForConstant('GPT_OSS_120B_INST_Q4_K_M_SHARD')).toBe('llm');
    // Raw custom paths resolveModel() can return aren't in the registry at all.
    expect(typeForConstant('/home/me/custom-model.gguf')).toBe('llm');
    expect(typeForConstant(undefined)).toBe('llm');
  });
});

describe('residentCapFor', () => {
  it('gives embedding/decision their own small pools, independent of QVAC_MAX_RESIDENT', () => {
    expect(residentCapFor('llamacpp-embedding')).toBeGreaterThanOrEqual(1);
    expect(residentCapFor('llamacpp-decision')).toBeGreaterThanOrEqual(1);
  });

  it('caps the heavy media engines at one resident model', () => {
    expect(residentCapFor('sdcpp-generation')).toBe(1);
    expect(residentCapFor('audiogen-ggml')).toBe(1);
    expect(residentCapFor('tts-ggml')).toBe(1);
    expect(residentCapFor('ggml-stereo-depth')).toBe(1);
  });

  it('falls back to 1 for an unrecognized type rather than throwing', () => {
    expect(residentCapFor('some-future-engine')).toBe(1);
  });
});
