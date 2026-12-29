/**
 * The space model answers with operations, not a fixed command list.
 * Terrain, layout, mechanics, added elements, modifiers, and rentals
 * are all the same shape. An empty template falls back to the local reader.
 */

const THEMES = new Set(['minecraft', 'game', 'night', 'stone']);
const STYLES = new Set(['realistic', 'block']);
const GRANTS = new Set(['fly', 'ride', 'use', 'sit']);

function clip(value, max) {
  return String(value || '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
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

function modifiersOf(src) {
  const row = src && typeof src === 'object' ? src : {};
  let scale = Number(row.scale);
  if (!Number.isFinite(scale) || scale <= 0) scale = 1;
  scale = Math.max(0.25, Math.min(3, scale));
  const style = STYLES.has(row.style) ? row.style : '';
  const audience = row.audience === 'owner' ? 'owner' : 'all';
  const adjectives = Array.isArray(row.adjectives)
    ? row.adjectives.map(word => clip(word, 24)).filter(Boolean).slice(0, 8)
    : [];
  return { audience, scale, style, adjectives };
}

function nameOf(value) {
  const name = clip(value, 48).toLowerCase();
  if (!name || name.length > 48) return '';
  return name;
}

export function sceneOpsPrompt(prompt, scene) {
  const names = (scene?.sprites || [])
    .filter(sprite => sprite && sprite.kind !== 'player' && sprite.name)
    .map(sprite => sprite.name)
    .slice(0, 40);
  return [
    'You design a 3D space from one request.',
    'Read the request and decide what it changes: terrain, layout, game mechanics, elements to add, modifiers on elements that are already there, removals, and rentals.',
    'A game name is an example of a terrain and the elements that belong in it. Apply the same reading to any other game or scene.',
    'Adjectives such as bigger, smaller, taller, realistic, and blocky modify an element. They are not new elements.',
    'Visible only to the owner is a modifier on that element.',
    'A rental attaches grants (fly, ride, use, sit) to one named object for a number of minutes. Fly is one grant, not a property of the whole room.',
    'Objects already in the room: ' + (names.join(', ') || 'none'),
    'Scene title: ' + (scene?.scene || ''),
    'Request: ' + clip(prompt, 500),
    'Reply with one JSON object only, omitting empty lists:',
    '{"terrain":{"sky":"blue|night|","clouds":false,"theme":"minecraft|game|night|stone|"},"layout":{"scene":""},"mechanics":"","add":[{"name":"","count":1,"modifiers":{"audience":"all","scale":1,"style":"","adjectives":[]}}],"modify":[{"name":"","modifiers":{"audience":"all","scale":1,"style":"","adjectives":[]}}],"remove":[""],"rent":[{"object":"","grants":["fly"],"minutes":10}]}',
  ].join('\n');
}

export function parseSceneOps(text) {
  const parsed = parseJson(text);
  if (!parsed) return null;
  // The shared-file planner answers with scene/model/animation/mechanics.
  // That object is not a room operation list.
  if ((parsed.model || parsed.animation) && !parsed.terrain && !parsed.layout && !parsed.add && !parsed.modify && !parsed.rent) {
    return null;
  }
  const ops = [];

  if (parsed.terrain && typeof parsed.terrain === 'object') {
    const sky = clip(parsed.terrain.sky, 16).toLowerCase();
    const theme = clip(parsed.terrain.theme, 16).toLowerCase();
    const terrain = {
      op: 'terrain',
      sky: sky === 'blue' || sky === 'night' || sky === 'dark' ? (sky === 'dark' ? 'night' : sky) : '',
      clouds: parsed.terrain.clouds === true,
      theme: THEMES.has(theme) ? theme : '',
    };
    if (terrain.sky || terrain.clouds || terrain.theme) ops.push(terrain);
  }

  if (parsed.layout && typeof parsed.layout === 'object') {
    const scene = clip(parsed.layout.scene, 60);
    if (scene) ops.push({ op: 'layout', scene });
  }

  const mechanics = clip(parsed.mechanics, 240);
  if (mechanics) ops.push({ op: 'mechanics', text: mechanics });

  const add = Array.isArray(parsed.add) ? parsed.add : [];
  for (const row of add.slice(0, 12)) {
    const name = nameOf(row?.name);
    if (!name) continue;
    const count = Math.max(1, Math.min(8, Number(row.count) || 1));
    ops.push({ op: 'add', name, count, modifiers: modifiersOf(row.modifiers) });
  }

  const modify = Array.isArray(parsed.modify) ? parsed.modify : [];
  for (const row of modify.slice(0, 12)) {
    const name = nameOf(row?.name);
    if (!name) continue;
    ops.push({ op: 'modify', name, modifiers: modifiersOf(row.modifiers) });
  }

  const remove = Array.isArray(parsed.remove) ? parsed.remove : [];
  for (const row of remove.slice(0, 8)) {
    const name = nameOf(typeof row === 'string' ? row : row?.name);
    if (!name) continue;
    ops.push({ op: 'remove', name, all: !!(row && row.all) });
  }

  const rent = Array.isArray(parsed.rent) ? parsed.rent : [];
  for (const row of rent.slice(0, 8)) {
    const object = nameOf(row?.object || row?.name);
    if (!object) continue;
    const grants = (Array.isArray(row.grants) ? row.grants : [])
      .map(grant => clip(grant, 12).toLowerCase())
      .filter(grant => GRANTS.has(grant))
      .slice(0, 4);
    const minutes = Math.max(1, Math.min(24 * 60, Number(row.minutes) || 10));
    ops.push({ op: 'rent', object, grants: grants.length ? grants : ['use'], minutes });
  }

  return ops.length ? ops : null;
}
