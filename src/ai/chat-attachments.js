/**
 * Chat / job file attachments.
 *
 * Text files are inlined into the prompt. Images are written to a temp path and
 * passed to QVAC as ordered media content parts. Audio is written to a temp
 * path for transcription (it is not sent to the vision model).
 * Cap is 1 MB per file — matches the product requirement for chat + jobs API.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';

export const MAX_ATTACHMENT_BYTES = 1 * 1024 * 1024; // 1 MB
export const MAX_ATTACHMENTS = 4;
export const MAX_TEXT_INLINE_CHARS = 200_000; // after decode, ~1 MB of text is plenty

const TEXT_MIME = new Set([
  'text/plain', 'text/markdown', 'text/csv', 'text/html', 'text/css', 'text/xml',
  'application/json', 'application/xml', 'application/javascript', 'application/x-javascript',
  'application/yaml', 'application/x-yaml', 'application/toml',
]);

const TEXT_EXT = new Set([
  '.txt', '.md', '.markdown', '.json', '.csv', '.log', '.js', '.jsx', '.ts', '.tsx',
  '.py', '.html', '.htm', '.css', '.yaml', '.yml', '.xml', '.sh', '.bash', '.zsh',
  '.env', '.toml', '.ini', '.cfg', '.conf', '.sql', '.rs', '.go', '.java', '.c',
  '.cpp', '.h', '.hpp', '.rb', '.php', '.swift', '.kt', '.r', '.R',
]);

const IMAGE_MIME = new Set([
  'image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif', 'image/bmp',
]);

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);

const AUDIO_MIME = new Set([
  'audio/wav', 'audio/x-wav', 'audio/wave', 'audio/mpeg', 'audio/mp3',
  'audio/flac', 'audio/ogg', 'audio/webm', 'audio/mp4', 'audio/aac', 'audio/x-m4a',
]);

const AUDIO_EXT = new Set(['.wav', '.mp3', '.flac', '.ogg', '.webm', '.m4a', '.aac']);

function extOf(name = '') {
  const i = name.lastIndexOf('.');
  return i >= 0 ? name.slice(i).toLowerCase() : '';
}

export function classifyAttachment(name, mime) {
  const m = (mime || '').toLowerCase().split(';')[0].trim();
  const ext = extOf(name);
  if (IMAGE_MIME.has(m) || IMAGE_EXT.has(ext)) return 'image';
  if (AUDIO_MIME.has(m) || AUDIO_EXT.has(ext) || m.startsWith('audio/')) return 'audio';
  if (TEXT_MIME.has(m) || TEXT_EXT.has(ext) || m.startsWith('text/')) return 'text';
  // Unknown mime with no extension → treat as binary text attempt only if small text-like
  if (!m || m === 'application/octet-stream') {
    if (TEXT_EXT.has(ext)) return 'text';
    if (IMAGE_EXT.has(ext)) return 'image';
    if (AUDIO_EXT.has(ext)) return 'audio';
  }
  return 'unsupported';
}

/** Directory for staged attachment files (images need real paths for QVAC). */
export function attachmentsDir() {
  const dir = path.join(os.homedir(), '.dai-miner', 'chat-attachments');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function decodeAttachment(raw, { maxBytes = MAX_ATTACHMENT_BYTES } = {}) {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid attachment');
  const name = String(raw.name || 'file').replace(/[^\w.\- ()[\]]+/g, '_').slice(0, 180) || 'file';
  let mime = raw.mime || raw.type || '';
  let buf = null;
  let text = null;

  if (typeof raw.dataUrl === 'string' && raw.dataUrl.startsWith('data:')) {
    // MediaRecorder emits data:audio/webm;codecs=opus;base64,... — parameters sit
    // between the mime type and the base64 marker, so a single ;base64 group misses them.
    const comma = raw.dataUrl.indexOf(',');
    if (comma < 5) throw new Error(`Invalid data URL for "${name}"`);
    const header = raw.dataUrl.slice(5, comma);
    const payload = raw.dataUrl.slice(comma + 1);
    const base64 = /;base64$/i.test(header);
    const mimePart = (base64 ? header.slice(0, -';base64'.length) : header).split(';')[0].trim();
    mime = String(mime || mimePart || 'application/octet-stream').split(';')[0].trim() || 'application/octet-stream';
    try {
      buf = base64 ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload), 'utf8');
    } catch {
      throw new Error(`Invalid data URL for "${name}"`);
    }
  } else if (typeof raw.contentBase64 === 'string') {
    buf = Buffer.from(raw.contentBase64, 'base64');
  } else if (typeof raw.content === 'string' || typeof raw.text === 'string') {
    text = String(raw.content ?? raw.text);
    buf = Buffer.from(text, 'utf8');
  } else if (Buffer.isBuffer(raw.buffer)) {
    buf = raw.buffer;
  } else {
    throw new Error(`Attachment "${name}" has no content`);
  }

  if (!buf || buf.length === 0) throw new Error(`Attachment "${name}" is empty`);
  if (buf.length > maxBytes) {
    throw new Error(`Attachment "${name}" is too large (${(buf.length / 1024).toFixed(0)} KB). Max is ${Math.round(maxBytes / 1024)} KB.`);
  }

  const kind = classifyAttachment(name, mime);
  if (kind === 'unsupported') {
    throw new Error(`Unsupported file type for "${name}". Attach text (txt/md/json/csv/code), images (png/jpg/webp/gif), or audio (wav/mp3/flac/ogg/m4a).`);
  }

  if (kind === 'text') {
    if (text == null) text = buf.toString('utf8');
    if (text.length > MAX_TEXT_INLINE_CHARS) text = text.slice(0, MAX_TEXT_INLINE_CHARS);
    return { kind: 'text', name, mime: mime || 'text/plain', text, buf };
  }
  return { kind, name, mime, buf };
}

/**
 * Normalize one client attachment into a server-side form.
 *
 * Accepted shapes:
 *   { name, content }                    — plain text (legacy)
 *   { name, mime?, text }                — plain text
 *   { name, mime?, contentBase64 }       — binary (image or text-as-bytes)
 *   { name, mime?, dataUrl }             — data:<mime>;base64,...
 *
 * Returns { kind, name, mime, text?, path?, bytes } or throws.
 */
export function materializeAttachment(raw, { maxBytes = MAX_ATTACHMENT_BYTES } = {}) {
  const d = decodeAttachment(raw, { maxBytes });
  if (d.kind === 'text') return { kind: 'text', name: d.name, mime: d.mime, text: d.text, bytes: d.buf.length };

  // Image or audio → real file path. Images become multimodal media parts.
  // Audio is transcribed; it is not handed to the vision model.
  const { name, mime, buf, kind } = d;
  const id = crypto.randomBytes(8).toString('hex');
  const table = kind === 'audio' ? AUDIO_EXT : IMAGE_EXT;
  const fallback = kind === 'audio' ? '.wav' : '.png';
  const safeExt = table.has(extOf(name)) ? extOf(name) : fallback;
  const filePath = path.join(attachmentsDir(), `${Date.now()}-${id}${safeExt}`);
  fs.writeFileSync(filePath, buf);
  // Best-effort cleanup after 1 hour.
  setTimeout(() => { try { fs.unlinkSync(filePath); } catch { /* */ } }, 60 * 60 * 1000).unref?.();

  return {
    kind,
    name,
    mime: mime || (kind === 'audio' ? 'audio/wav' : 'image/png'),
    path: filePath,
    bytes: buf.length,
  };
}

/**
 * Decode + validate one attachment exactly as materializeAttachment does, but
 * without touching the disk: images come back with `path: null`. Used by the fee
 * estimator, which must size a prompt without staging files for a request that
 * may never be paid for.
 */
export function measureAttachment(raw, { maxBytes = MAX_ATTACHMENT_BYTES } = {}) {
  const d = decodeAttachment(raw, { maxBytes });
  if (d.kind === 'text') return { kind: 'text', name: d.name, mime: d.mime, text: d.text, bytes: d.buf.length };
  return { kind: d.kind, name: d.name, mime: d.mime || (d.kind === 'audio' ? 'audio/wav' : 'image/png'), path: null, bytes: d.buf.length };
}

/** measureAttachment over a list; same soft-fail contract as materializeAttachments. */
export function measureAttachments(list, opts = {}) {
  const arr = Array.isArray(list) ? list.slice(0, MAX_ATTACHMENTS) : [];
  const files = [];
  const errors = [];
  for (const raw of arr) {
    try { files.push(measureAttachment(raw, opts)); } catch (e) { errors.push(e.message); }
  }
  return { files, errors };
}

/**
 * Materialize a list of client attachments. Returns { files, errors }.
 * Soft-fails individual bad files so one bad attachment doesn't kill the request.
 */
export function materializeAttachments(list, opts = {}) {
  const arr = Array.isArray(list) ? list.slice(0, MAX_ATTACHMENTS) : [];
  const files = [];
  const errors = [];
  for (const raw of arr) {
    try {
      files.push(materializeAttachment(raw, opts));
    } catch (e) {
      errors.push(e.message);
    }
  }
  return { files, errors };
}

/**
 * Fold attachments into chat messages for QVAC.
 * - Text → append fenced block to last user message content
 * - Image → set `attachments: [{ path }]` on last user message (multimodal)
 * - Audio → `mediaFiles` on that message (transcription). Not a vision attachment.
 *
 * Returns { messages, hasImages, hasAudio, notes }.
 */
export function applyAttachmentsToMessages(messages, files) {
  const notes = [];
  if (!files?.length) return { messages, hasImages: false, hasAudio: false, notes };

  let out = (messages || []).map(m => ({ ...m, content: m.content != null ? String(m.content) : '' }));
  // Ensure there is a user message to attach to.
  let userIdx = -1;
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i].role === 'user') { userIdx = i; break; }
  }
  if (userIdx < 0) {
    out.push({ role: 'user', content: '' });
    userIdx = out.length - 1;
  }

  const textBlocks = [];
  const imagePaths = [];
  const audioFiles = [];
  for (const f of files) {
    if (f.kind === 'text') {
      textBlocks.push(`[Attached file: ${f.name}]\n\`\`\`\n${f.text}\n\`\`\``);
      notes.push(`text:${f.name}(${f.bytes}B)`);
    } else if (f.kind === 'image') {
      imagePaths.push({ path: f.path });
      notes.push(`image:${f.name}(${f.bytes}B)`);
    } else if (f.kind === 'audio' && f.path) {
      audioFiles.push({ kind: 'audio', path: f.path, name: f.name, mime: f.mime });
      notes.push(`audio:${f.name}(${f.bytes}B)`);
    }
  }

  // The desktop brief used to tell the model an image was a named file with
  // "No description yet." That sentence is not the picture. Drop it whenever
  // a real image or audio file is attached. A text preview stays: it continues
  // with "Preview:" and is the file.
  if (imagePaths.length || audioFiles.length) {
    out = stripUnseenFileNotesFromMessages(out);
  }

  if (textBlocks.length) {
    const prefix = out[userIdx].content ? `${out[userIdx].content}\n\n` : '';
    out[userIdx] = { ...out[userIdx], content: prefix + textBlocks.join('\n\n') };
  }
  if (imagePaths.length) {
    const existing = Array.isArray(out[userIdx].attachments) ? out[userIdx].attachments : [];
    out[userIdx] = {
      ...out[userIdx],
      // If the user only attached an image, give the model a minimal prompt.
      content: out[userIdx].content || 'Please describe and analyze the attached image(s).',
      attachments: [...existing, ...imagePaths],
    };
  }
  if (audioFiles.length) {
    const existing = Array.isArray(out[userIdx].mediaFiles) ? out[userIdx].mediaFiles : [];
    out[userIdx] = { ...out[userIdx], mediaFiles: [...existing, ...audioFiles] };
  }

  return { messages: out, hasImages: imagePaths.length > 0, hasAudio: audioFiles.length > 0, notes };
}

/** Friendly model id for image understanding when the active model is text-only. */
export const DEFAULT_VISION_MODEL = 'qwen3vl-2b';

export function isVisionModelName(name = '') {
  const s = String(name);
  // Trailing -mm is the friendly id (qwen3.5-2b-mm, gemma4-2b-mm). The big
  // qwen3-27b / qwen3-35b ids do not match, so an image still switches to
  // qwen3vl-2b instead of loading a model whose projector is huge.
  return /vl|vision|multimodal|smolvlm|mmproj/i.test(s) || /(?:^|[-_])mm$/i.test(s);
}

/**
 * Image and audio must not be classified by the text router. Text files are
 * inlined into the prompt, and that prompt still routes.
 */
export function attachmentBypassesRouter(files) {
  return (files || []).some(f => f && (f.kind === 'image' || f.kind === 'audio'));
}

// Exact desktop stub for an image or audio chip with no user description.
// A text brief uses the same two lines and then "Preview:", so that one stays.
const UNSEEN_FILE_NOTE = /(?:^|\n{1,2})\[Attached file: [^\]]+\]\nWhat it is: No description yet\.(?=\n\n|\n\[Attached file:|\s*$)/g;

export function stripUnseenFileNote(text) {
  if (typeof text !== 'string' || !text.includes('No description yet.')) return text;
  return text.replace(UNSEEN_FILE_NOTE, '').replace(/\n{3,}/g, '\n\n').trim();
}

export function stripUnseenFileNotesFromMessages(messages) {
  if (!Array.isArray(messages)) return messages;
  return messages.map((m) => {
    if (!m || m.role !== 'user' || typeof m.content !== 'string') return m;
    const content = stripUnseenFileNote(m.content);
    return content === m.content ? m : { ...m, content };
  });
}
