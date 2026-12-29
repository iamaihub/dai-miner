/**
 * One scene file per space address. A node writes only the address it hosts.
 */

import fs from 'fs';
import path from 'path';

const DAI = /^dai[0-9a-f]{40}$/;

export function emptyScene(space) {
  return {
    space,
    x: 2.5,
    z: 2.5,
    yaw: 0,
    pitch: 0,
    wall: 'stone',
    scene: '',
    sky: '',
    clouds: false,
    theme: '',
    mechanics: '',
    flyUntil: 0,
    rentals: [],
    sprites: [
      { kind: 'chest', name: 'chest', x: 3.8, z: 2.95, audience: 'all' },
      { kind: 'token', name: 'token', x: 5.7, z: 1.57, audience: 'all' },
    ],
    shop: { accept: ['DAI'], items: [] },
    unlocks: {},
    access: { move: true, talk: true, create: false, take: true },
    spent: {},
  };
}

function fileFor(dir, space) {
  const safe = String(space || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return path.join(dir, 'space-scenes', safe + '.json');
}

export function readScene(dir, space) {
  const id = String(space || '').toLowerCase();
  if (!DAI.test(id)) return emptyScene('');
  const file = fileFor(dir, id);
  if (!fs.existsSync(file)) return emptyScene(id);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ...emptyScene(id), ...parsed, space: id };
  } catch {
    return emptyScene(id);
  }
}

export function writeScene(dir, scene) {
  const id = String(scene?.space || '').toLowerCase();
  if (!DAI.test(id)) throw new Error('space must be a dai address');
  const file = fileFor(dir, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const next = { ...emptyScene(id), ...scene, space: id };
  fs.writeFileSync(file, JSON.stringify(next));
  return next;
}
