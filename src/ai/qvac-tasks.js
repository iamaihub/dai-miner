/**
 * QVAC tasks the job API and chat can ask for.
 *
 * A compute job stays type "compute". The task is payload.task, or a slash
 * command at the start of the prompt (/image, /translate, /ocr, …). "chat"
 * is the default and keeps the existing completion path.
 *
 * Slash commands are parsed here so the desktop chat, the wallet, and a raw
 * POST /job all reach the same engines.
 */

export const QVAC_TASKS = [
  { id: 'chat', chat: true, slash: null, hint: 'Ordinary conversation. The default when no task is set.' },
  { id: 'embed', chat: true, slash: '/embed', hint: '/embed <text> — text vector (EmbeddingGemma).' },
  { id: 'embed-image', chat: true, slash: '/embed-image', hint: '/embed-image with an image attached — image vector (MegaLoc).' },
  { id: 'decide', chat: true, slash: '/decide', hint: '/decide <question> — yes/no (LAYA). Or payload.questions.' },
  { id: 'rerank', chat: true, slash: '/rerank', hint: '/rerank <query> || <doc> || <doc> — relevance scores.' },
  { id: 'transcribe', chat: true, slash: '/transcribe', hint: '/transcribe with an audio file attached. An audio file alone does this too.' },
  { id: 'translate', chat: true, slash: '/translate', hint: '/translate <to> <text> or /translate <from> <to> <text>.' },
  { id: 'tts', chat: true, slash: '/tts', hint: '/tts <text> — speech audio. /speak is the same.' },
  { id: 'ocr', chat: true, slash: '/ocr', hint: '/ocr with an image attached — text from the picture.' },
  { id: 'image', chat: true, slash: '/image', hint: '/image <prompt> — text-to-image (Stable Diffusion).' },
  { id: 'video', chat: true, slash: '/video', hint: '/video <prompt> — short text-to-video.' },
  { id: 'upscale', chat: true, slash: '/upscale', hint: '/upscale with an image attached.' },
  { id: 'music', chat: true, slash: '/music', hint: '/music <description> — generated music.' },
  { id: 'classify', chat: true, slash: '/classify', hint: '/classify with an image attached.' },
  { id: 'stereo', chat: true, slash: '/stereo', hint: '/stereo with two images (left view, then right). /depth is the same. Pass model as a BridgeDepth GGUF path — 0.25 ships no weights.' },
  { id: 'pose', chat: true, slash: '/pose', hint: '/pose with a 224×224 RGB crop. Also send points (1024 XYZ) and pixels. Model is a CleanPose GGUF path.' },
  { id: 'segment', chat: true, slash: '/segment', hint: '/segment with an image — instance masks (RTMDet-Ins).' },
  { id: 'vla', chat: true, slash: '/vla', hint: '/vla with images, tokens, and noise. SmolVLA by default. MolmoAct2 or a Diffusion Policy GGUF path also works.' },
  { id: 'world', chat: true, slash: '/world', hint: '/world <prompt> with a first-frame image. Optional payload.keys walks one block (WASD, IJKL).' },
];

const TASK_IDS = new Set(QVAC_TASKS.map(t => t.id));

const TASK_ALIASES = {
  speak: 'tts',
  speech: 'tts',
  say: 'tts',
  stt: 'transcribe',
  asr: 'transcribe',
  whisper: 'transcribe',
  txt2img: 'image',
  'text-to-image': 'image',
  'text-to-speech': 'tts',
  'speech-to-text': 'transcribe',
  audiogen: 'music',
  audio: 'music',
  'embed-image': 'embed-image',
  embedimage: 'embed-image',
  imageembed: 'embed-image',
  'image-embed': 'embed-image',
  depth: 'stereo',
  disparity: 'stereo',
  'stereo-depth': 'stereo',
  'object-pose': 'pose',
  objectpose: 'pose',
  cleanpose: 'pose',
  'instance-segmentation': 'segment',
  instances: 'segment',
  masks: 'segment',
  molmo: 'vla',
  'diffusion-policy': 'vla',
  world: 'world',
  'abot-world': 'world',
};

// Spoken names and the codes the translate engine already accepts.
// A bare 2-letter token is a code. Longer words count only when they are listed,
// so "translate to the point" stays a chat message.
const LANG_WORDS = {
  english: 'en', en: 'en',
  spanish: 'es', es: 'es', espanol: 'es', español: 'es',
  french: 'fr', fr: 'fr', francais: 'fr', français: 'fr',
  german: 'de', de: 'de', deutsch: 'de',
  italian: 'it', it: 'it',
  portuguese: 'pt', pt: 'pt',
  dutch: 'nl', nl: 'nl',
  greek: 'el', el: 'el',
  russian: 'ru', ru: 'ru',
  ukrainian: 'uk', uk: 'uk',
  polish: 'pl', pl: 'pl',
  turkish: 'tr', tr: 'tr',
  arabic: 'ar', ar: 'ar',
  hebrew: 'he', he: 'he',
  hindi: 'hi', hi: 'hi',
  bengali: 'bn', bn: 'bn',
  urdu: 'ur', ur: 'ur',
  chinese: 'zh', zh: 'zh', mandarin: 'zh',
  cantonese: 'yue', yue: 'yue',
  japanese: 'ja', ja: 'ja', jp: 'ja',
  korean: 'ko', ko: 'ko',
  thai: 'th', th: 'th',
  vietnamese: 'vi', vi: 'vi',
  indonesian: 'id', id: 'id',
  malay: 'ms', ms: 'ms',
  // Thai names, with or without the leading ภาษา.
  อังกฤษ: 'en', สเปน: 'es', ฝรั่งเศส: 'fr', เยอรมัน: 'de',
  อิตาลี: 'it', โปรตุเกส: 'pt', ดัตช์: 'nl', กรีก: 'el',
  รัสเซีย: 'ru', ยูเครน: 'uk', โปแลนด์: 'pl', ตุรกี: 'tr',
  อาหรับ: 'ar', ฮินดี: 'hi', จีน: 'zh', ญี่ปุ่น: 'ja',
  เกาหลี: 'ko', ไทย: 'th', เวียดนาม: 'vi', อินโดนีเซีย: 'id',
};

function resolveLangToken(raw) {
  if (!raw) return null;
  const w = String(raw).trim().toLowerCase().replace(/[:：,，.!?]+$/g, '').replace(/^ภาษา/, '');
  if (LANG_WORDS[w]) return LANG_WORDS[w];
  if (/^[a-z]{2}$/.test(w)) return w;
  return null;
}

const DEFAULT_PROMPTS = new Set([
  '',
  'please analyze the attached file(s).',
  'please describe and analyze the attached image.',
  'please describe and analyze the attached image(s).',
  'please analyze the attached file.',
]);

export function normalizeTask(raw) {
  if (raw == null || raw === '') return null;
  const id = String(raw).trim().toLowerCase().replace(/^\//, '');
  const name = TASK_ALIASES[id] || id;
  return TASK_IDS.has(name) ? name : null;
}

function splitSlash(prompt) {
  const text = String(prompt || '').trim();
  const m = text.match(/^\/([a-z][\w-]*)\s*([\s\S]*)$/i);
  if (!m) return null;
  const task = normalizeTask(m[1]);
  if (!task || task === 'chat') return null;
  return { task, rest: m[2].trim() };
}

function parseTranslate(rest) {
  const parts = rest.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    const a = resolveLangToken(parts[0]);
    const b = resolveLangToken(parts[1]);
    if (a && b) return { from: a, to: b, text: parts.slice(2).join(' ') };
    if (a) return { from: null, to: a, text: parts.slice(1).join(' ') };
  }
  if (parts.length === 1) {
    const a = resolveLangToken(parts[0]);
    if (a) return { from: null, to: a, text: '' };
  }
  return { from: null, to: null, text: rest };
}

// Plain sentences the desktop chat and the phone wallet both send.
// A slash command still wins. These run only when the prompt was not one.
const TRANSCRIBE_RE = /^(?:please\s+)?(?:transcribe(?:\s+this(?:\s+audio)?)?|speech to text|write down what (?:they|i|he|she) said|ถอดเสียง|แปลงเสียงเป็นข้อความ)\b/i;
const OCR_RE = /^(?:please\s+)?(?:what(?:'s| is) written(?:\s+here)?|what does this say|read(?:\s+(?:the|this))?\s+text|extract(?:\s+the)?\s+text|ocr(?:\s+this)?|อ่านข้อความ(?:ในรูป|ในภาพ)?|ข้อความใน(?:รูป|ภาพ))\b/i;

function matchTranslate(text) {
  const t = String(text || '').trim();
  let m = t.match(/^(?:(?:please|can you|could you)\s+)?translate(?:\s+this)?(?:\s+(?:text|the following))?\s+(?:in)?to\s+([^\s:：]+)\s*[:：\-]?\s+(.+)$/i);
  if (m) {
    const to = resolveLangToken(m[1]);
    if (to && m[2].trim()) return { task: 'translate', to, from: null, text: m[2].trim() };
  }
  m = t.match(/^(?:(?:please|can you|could you)\s+)?translate\s+["“]?(.+?)["”]?\s+(?:in)?to\s+(\S+)\s*[.!?]?$/i);
  if (m) {
    const to = resolveLangToken(m[2]);
    if (to && m[1].trim()) return { task: 'translate', to, from: null, text: m[1].trim() };
  }
  m = t.match(/^how do you say\s+["“]?(.+?)["”]?\s+in\s+(\S+)\s*\??$/i);
  if (m) {
    const to = resolveLangToken(m[2]);
    if (to && m[1].trim()) return { task: 'translate', to, from: null, text: m[1].trim() };
  }
  m = t.match(/^แปล\s+(.+?)\s+เป็น(?:ภาษา)?(\S+)\s*$/);
  if (m) {
    const to = resolveLangToken(m[2]);
    if (to && m[1].trim()) return { task: 'translate', to, from: null, text: m[1].trim() };
  }
  m = t.match(/^แปล(?:ข้อความ)?(?:นี้)?เป็น(?:ภาษา)?(\S+)\s*[:：]\s*(.+)$/);
  if (m) {
    const to = resolveLangToken(m[1]);
    if (to && m[2].trim()) return { task: 'translate', to, from: null, text: m[2].trim() };
  }
  return null;
}

function matchTts(text) {
  const t = String(text || '').trim();
  let m = t.match(/^(?:(?:please|can you|could you)\s+)?(?:read(?:\s+this)?\s+(?:aloud|out loud)|say(?:\s+this)?\s+out loud|speak(?:\s+this)\s+aloud|text to speech|read this to me)\s*[:：]?\s+(.+)$/i);
  if (m && m[1].trim()) return { task: 'tts', text: m[1].trim() };
  m = t.match(/^(?:อ่านออกเสียง|พูดว่า|อ่านให้ฟัง)\s*[:：]?\s*(.+)$/);
  if (m && m[1].trim()) return { task: 'tts', text: m[1].trim() };
  return null;
}

function matchImage(text) {
  const t = String(text || '').trim();
  let m = t.match(/^(?:(?:please|can you|could you)\s+)?(?:draw|paint|illustrate|generate|create|make)(?:\s+me)?\s+(?:an?\s+)?(?:image|picture|photo|illustration|drawing)(?:\s+of)?\s+(.+)$/i);
  if (m && m[1].trim()) return { task: 'image', text: m[1].trim() };
  m = t.match(/^(?:(?:please|can you|could you)\s+)?(?:image|picture|photo)\s+of\s+(.+)$/i);
  if (m && m[1].trim()) return { task: 'image', text: m[1].trim() };
  m = t.match(/^(?:(?:please|can you|could you)\s+)?draw(?:\s+me)?\s+(.+)$/i);
  if (m && m[1].trim() && !/^(?:conclusions?|attention)\b/i.test(m[1])) {
    return { task: 'image', text: m[1].trim() };
  }
  m = t.match(/^(?:วาด(?:รูป|ภาพ)?|สร้างรูป(?:ภาพ)?)(?:ของ)?\s*(.+)$/);
  if (m && m[1].trim()) return { task: 'image', text: m[1].trim() };
  return null;
}

function inferPlainIntent(text, { audioCount = 0, imageCount = 0 } = {}) {
  const t = String(text || '').trim();
  if (audioCount && !imageCount && TRANSCRIBE_RE.test(t)) return { task: 'transcribe', text: '' };
  if (!audioCount && TRANSCRIBE_RE.test(t) && /^(?:please\s+)?transcribe\b/i.test(t)) {
    return { task: 'transcribe', text: '' };
  }
  if (imageCount && !audioCount && (t === '' || OCR_RE.test(t))) {
    // An attached photo with no words stays a description. OCR only when asked.
    if (t && OCR_RE.test(t)) return { task: 'ocr', text: '' };
  }
  const translated = matchTranslate(t);
  if (translated) return translated;
  const spoken = matchTts(t);
  if (spoken) return spoken;
  const picture = matchImage(t);
  if (picture) return picture;
  return null;
}

function parseRerank(rest) {
  const bits = rest.split(/\s*\|\|\s*/).map(s => s.trim()).filter(Boolean);
  return { query: bits[0] || '', documents: bits.slice(1) };
}

/**
 * What to run. `task: 'chat'` means the normal completion path.
 * `injectTranscript` means: transcribe the audio, then chat with that text.
 */
export function resolveQvacTask({ task, prompt, payload, files } = {}) {
  const list = Array.isArray(files) ? files : [];
  const audio = list.filter(f => f && f.kind === 'audio' && f.path);
  const images = list.filter(f => f && f.kind === 'image' && (f.path || f.bytes));
  const explicit = normalizeTask(task || payload?.task);
  const slash = explicit ? null : splitSlash(prompt);
  const chosen = explicit && explicit !== 'chat' ? explicit : (slash ? slash.task : 'chat');
  const rest = slash ? slash.rest : String(prompt || '').trim();
  const body = payload && typeof payload === 'object' ? payload : {};

  const base = {
    task: chosen,
    text: rest,
    files: list,
    model: body.model || null,
    from: body.from || body.sourceLang || null,
    to: body.to || body.targetLang || null,
    query: body.query || null,
    documents: Array.isArray(body.documents) ? body.documents : null,
    questions: body.questions || null,
    state: body.state || null,
    width: Number(body.width) || null,
    height: Number(body.height) || null,
    language: body.language || null,
    points: body.points || null,
    pixels: body.pixels || null,
    category: Number.isFinite(Number(body.category)) ? Number(body.category) : null,
    scoreThreshold: body.scoreThreshold ?? null,
    maxInstances: body.maxInstances ?? null,
    images: Array.isArray(body.images) ? body.images : null,
    robotState: body.robotState ?? body.vlaState ?? null,
    tokens: body.tokens || null,
    mask: body.mask || null,
    noise: body.noise || null,
    keys: body.keys ?? null,
    centerCrop: body.centerCrop,
    embodiment: body.embodiment ?? null,
    cleanMode: body.cleanMode === true,
    referenceAudio: body.referenceAudio || body.referenceAudioSrc || null,
    adaptiveDepth: body.adaptiveDepth,
    imgWidth: Number(body.imgWidth) || null,
    imgHeight: Number(body.imgHeight) || null,
    injectTranscript: false,
  };

  if (chosen === 'chat' && !explicit) {
    const inferred = inferPlainIntent(rest, { audioCount: audio.length, imageCount: images.length });
    if (inferred) {
      return {
        ...base,
        task: inferred.task,
        text: inferred.text != null ? inferred.text : rest,
        from: inferred.from || null,
        to: inferred.to || null,
      };
    }
  }

  if (chosen === 'translate') {
    const parsed = slash ? parseTranslate(rest) : { from: base.from, to: base.to, text: rest };
    return { ...base, from: parsed.from || base.from, to: parsed.to || base.to, text: parsed.text };
  }
  if (chosen === 'rerank') {
    const parsed = slash ? parseRerank(rest) : { query: base.query || rest, documents: base.documents || [] };
    return { ...base, query: parsed.query, documents: parsed.documents, text: parsed.query };
  }
  if (chosen === 'chat' && audio.length) {
    // Audio alone with no question is a transcription. A question, or an
    // image sitting next to the clip, still needs the transcript in the chat.
    if (!images.length && DEFAULT_PROMPTS.has(rest.toLowerCase())) {
      return { ...base, task: 'transcribe', text: '' };
    }
    return { ...base, injectTranscript: true };
  }
  return base;
}

export function taskCatalog() {
  return QVAC_TASKS.map(t => ({ id: t.id, slash: t.slash, hint: t.hint }));
}
