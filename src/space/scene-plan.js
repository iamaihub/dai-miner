/**
 * A space sentence and the shared files that match it become a scene plan.
 * The plan is a preview: it names the model, the sound, the texture, and
 * how the connected Unity scene should use them. It does not place anything.
 */

const KINDS = {
  glb: 'model',
  gltf: 'model',
  fbx: 'model',
  mp3: 'sound',
  ogg: 'sound',
  wav: 'sound',
  png: 'texture',
  jpg: 'texture',
  jpeg: 'texture',
};

const STOP = new Set([
  'make', 'turn', 'change', 'add', 'create', 'build', 'place', 'spawn', 'put', 'give',
  'please', 'could', 'can', 'you', 'the', 'and', 'this', 'that', 'into', 'from', 'with',
  'for', 'use', 'using', 'shared', 'file', 'files', 'game', 'arena', 'space', 'room',
  'scene', 'world', 'now', 'here', 'there', 'front',
]);

export const UNITY_PACKAGES = [
  'com.unity.addressables',
  'com.unity.cloud.gltfast',
  'com.moonsharp.interpreter',
];

function extOf(name) {
  const base = String(name || '').split(/[/\\]/).pop().toLowerCase();
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1) : '';
}

export function mediaKind(name) {
  const ext = extOf(name);
  const kind = KINDS[ext];
  if (!kind) return null;
  return {
    kind,
    ext,
    loader: ext === 'fbx' ? 'fbx' : (kind === 'model' ? 'gltfast' : ''),
  };
}

function tokens(text) {
  return String(text || '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter(part => part.length >= 3)
    .map(singular);
}

function singular(word) {
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

function clip(value, max) {
  return String(value || '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function readParameters(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out = {};
  if (input.scale != null && input.scale !== '') {
    const scale = Number(input.scale);
    if (Number.isFinite(scale)) out.scale = Math.min(20, Math.max(0.05, scale));
  }
  const animation = clip(input.animation, 40).replace(/[^a-z0-9 _-]/gi, '');
  if (animation) out.animation = animation;
  if ('loop' in input) out.loop = input.loop === true || input.loop === 1 || input.loop === 'true';
  if (input.volume != null && input.volume !== '') {
    const volume = Number(input.volume);
    if (Number.isFinite(volume)) out.volume = Math.min(1, Math.max(0, volume));
  }
  const tint = String(input.tint || '');
  if (/^#[0-9a-fA-F]{6}$/.test(tint)) out.tint = tint.toLowerCase();
  const mechanics = clip(input.mechanics, 160);
  if (mechanics) out.mechanics = mechanics;
  return out;
}

function fileTokens(row) {
  return tokens([row.id, row.title, row.file, row.description].filter(Boolean).join(' '));
}

export function scoreFile(row, phrase) {
  const media = mediaKind(row.file || row.title || '');
  if (!media) return 0;
  const needles = tokens(phrase);
  if (!needles.length) return 0;
  const hay = fileTokens(row);
  const fileStem = tokens(String(row.file || '').replace(/\.[^.]+$/, ''));
  let score = 0;
  for (const needle of needles) {
    if (fileStem.length === 1 && fileStem[0] === needle) score = Math.max(score, 100);
    else if (fileStem.includes(needle)) score = Math.max(score, 90);
    else if (hay.includes(needle)) score = Math.max(score, 70);
  }
  return score;
}

function cardFrom(row, media, score) {
  const peer = String(row.peer || '').replace(/\/$/, '');
  const path = '/api/datasets/' + encodeURIComponent(row.id) + '/file';
  return {
    id: row.id,
    title: row.title || row.id,
    file: row.file || '',
    description: row.description || '',
    sensitivity: row.sensitivity || '',
    kind: media.kind,
    ext: media.ext,
    loader: media.loader,
    parameters: readParameters(row.parameters),
    peer,
    url: (peer || '') + path,
    score,
  };
}

export function searchShared(rows, phrase) {
  return (rows || [])
    .map(row => ({ row, score: scoreFile(row, phrase), media: mediaKind(row.file || '') }))
    .filter(hit => hit.score > 0 && hit.media)
    .sort((a, b) => b.score - a.score)
    .map(hit => cardFrom(hit.row, hit.media, hit.score));
}

export function titleFrom(prompt) {
  const words = String(prompt || '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(word => word.length >= 3 && !STOP.has(word.toLowerCase()) && !/^\d+$/.test(word));
  if (!words.length) return '';
  return words.map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
}

/* "make the sky blue with clouds" is a sky, not the title and not an animation name. */
export function sceneTitle(prompt) {
  const stripped = String(prompt || '')
    .replace(/\bmake\s+(the\s+)?sky\b[^.]*/ig, ' ')
    .replace(/\bwith\s+clouds?\b/ig, ' ');
  return titleFrom(stripped);
}

export function scenicOf(prompt) {
  const low = String(prompt || '').toLowerCase();
  let sky = '';
  if (/\bsky\b/.test(low) && /\b(dark|night|black)\b/.test(low)) sky = 'night';
  else if (/\bsky\b/.test(low) && /\bblue\b/.test(low)) sky = 'blue';
  else if (/\bsky\b/.test(low)) sky = 'sky';
  return { sky, clouds: /\bclouds?\b/.test(low) };
}

function describe(plan) {
  const lines = [];
  lines.push(plan.title + ' · ' + plan.scene);
  lines.push('Unity: Addressables, glTFast, MoonSharp, and UPM (' + plan.upm.length + ' packages).');
  const items = [...plan.models, ...plan.sounds, ...plan.textures];
  for (const item of items) {
    const bits = [item.kind, item.file || item.title];
    const params = item.parameters || {};
    if (params.scale) bits.push('scale ' + params.scale);
    if (params.animation) bits.push('animation ' + params.animation);
    if (params.loop) bits.push('loop');
    if (params.volume != null) bits.push('volume ' + params.volume);
    if (params.tint) bits.push(params.tint);
    if (params.mechanics) bits.push(params.mechanics);
    if (item.loader === 'gltfast') bits.push('glTFast');
    if (item.loader === 'fbx') bits.push('FBX for the connected Unity scene');
    lines.push(bits.join(' · '));
  }
  if (!items.length) lines.push('No shared file matched. The connected scene and UPM packages are ready.');
  if (plan.sky === 'blue') lines.push('Sky blue.');
  else if (plan.sky === 'night') lines.push('Sky night.');
  if (plan.clouds) lines.push('Clouds.');
  lines.push('Animation ' + plan.animation + '. ' + plan.mechanics);
  return lines;
}

export function buildPlan({ prompt, files, unity }) {
  const text = String(prompt || '').trim();
  const nouns = tokens(text).filter(word => !STOP.has(word));
  const queries = nouns.length ? nouns : (text ? [text] : []);
  const hits = [];
  const seen = new Set();
  for (const query of queries) {
    for (const card of searchShared(files, query)) {
      const key = (card.peer || '') + '\n' + card.id;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push(card);
    }
  }
  const game = /\b(game|arena)\b/i.test(text);
  const scenic = scenicOf(text);
  const models = hits.filter(item => item.kind === 'model');
  const sounds = hits.filter(item => item.kind === 'sound');
  const textures = hits.filter(item => item.kind === 'texture');
  const lead = models[0] || sounds[0] || textures[0] || null;
  const params = (lead && lead.parameters) || {};
  const plan = {
    prompt: text,
    title: sceneTitle(text) || 'Space',
    sky: scenic.sky,
    clouds: scenic.clouds,
    intent: game ? 'game' : (lead ? lead.kind : 'place'),
    preview: true,
    scene: (unity && unity.scene) || 'Assets/Scenes/Space.unity',
    address: (unity && unity.address) || 'space-room',
    ready: !!(unity && unity.ready),
    packages: UNITY_PACKAGES.slice(),
    upm: (unity && unity.upm && unity.upm.length) ? unity.upm.slice() : UNITY_PACKAGES.slice(),
    models,
    sounds,
    textures,
    animation: params.animation || (game ? 'play' : 'idle'),
    mechanics: params.mechanics || (game ? 'play' : 'place'),
    reasoned: false,
    lines: [],
  };
  plan.lines = describe(plan);
  return plan;
}

function parseJson(text) {
  const raw = String(text || '');
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(raw.slice(start, end + 1));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function applyReason(plan, text) {
  const parsed = parseJson(text);
  if (!parsed) return plan;
  const next = {
    ...plan,
    models: plan.models.slice(),
    sounds: plan.sounds.slice(),
    textures: plan.textures.slice(),
    reasoned: true,
  };
  const scene = clip(parsed.scene, 60);
  if (scene) next.title = scene;
  const animation = clip(parsed.animation, 40).replace(/[^a-z0-9 _-]/gi, '');
  if (animation && !/^(clouds?|sky|blue|night)$/i.test(animation)) next.animation = animation;
  const mechanics = clip(parsed.mechanics, 160);
  if (mechanics && !/^(sky\b|clouds?\b|blue sky\b)/i.test(mechanics)) next.mechanics = mechanics;
  const wanted = String(parsed.model || '').toLowerCase();
  if (wanted) {
    const pick = next.models.find(item => {
      const file = String(item.file || '').toLowerCase();
      return file === wanted || file.includes(wanted) || wanted.includes(file);
    });
    if (pick) next.models = [pick, ...next.models.filter(item => item !== pick)];
  }
  next.lines = describe(next);
  return next;
}

export function reasonPrompt(plan) {
  const files = [...plan.models, ...plan.sounds, ...plan.textures]
    .map(item => '- ' + (item.file || item.title) + ' ' + item.kind + ' ' + JSON.stringify(item.parameters || {}))
    .join('\n');
  return [
    'Choose how shared files are used in the connected Unity scene.',
    'The project already has Addressables, glTFast, MoonSharp, and the UPM manifest.',
    'Files:',
    files || '- none',
    'Request: ' + plan.prompt,
    'Reply with one JSON object only: {"scene":"","model":"","animation":"","mechanics":""}',
  ].join('\n');
}

export function wantsModel(plan) {
  if (!plan) return false;
  if ((plan.models && plan.models.length) || (plan.sounds && plan.sounds.length) || (plan.textures && plan.textures.length)) return true;
  return plan.intent === 'game';
}
