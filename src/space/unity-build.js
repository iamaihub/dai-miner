/**
 * The explorer room is the Unity player in unity/DaiSpace.
 * A WebGL build is served into #exp-space. Android and iOS players
 * are built from the same project (DAI menu in the Unity editor).
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../unity/DaiSpace');
const WEBGL = path.join(ROOT, 'Builds/WebGL');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.wasm': 'application/wasm',
  '.data': 'application/octet-stream',
  '.symbols': 'application/octet-stream',
};

export function unityRoot() {
  return ROOT;
}

function upmNames() {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'Packages/manifest.json'), 'utf8'));
    return Object.keys(manifest.dependencies || {});
  } catch {
    return ['com.unity.addressables', 'com.unity.cloud.gltfast', 'com.moonsharp.interpreter'];
  }
}

export function unityStatus() {
  const index = path.join(WEBGL, 'index.html');
  const ready = fs.existsSync(index);
  return {
    ready,
    url: ready ? '/explorer/unity/index.html' : '',
    project: ROOT,
    scene: 'Assets/Scenes/Space.unity',
    address: 'space-room',
    packages: ['com.unity.addressables', 'com.unity.cloud.gltfast', 'com.moonsharp.interpreter'],
    upm: upmNames(),
    players: {
      android: path.join(ROOT, 'Builds/Android/DaiSpace.apk'),
      ios: path.join(ROOT, 'Builds/iOS'),
      webgl: WEBGL,
    },
  };
}

export function serveUnity(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (pathname !== '/explorer/unity' && !pathname.startsWith('/explorer/unity/')) return false;
  let rel = pathname.slice('/explorer/unity'.length).replace(/^\/+/, '');
  if (!rel) rel = 'index.html';
  const file = path.resolve(WEBGL, rel);
  if (file !== WEBGL && !file.startsWith(WEBGL + path.sep)) return false;
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
  const body = fs.readFileSync(file);
  res.statusCode = 200;
  res.setHeader('Content-Type', TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream');
  res.setHeader('Cache-Control', 'no-cache');
  if (req.method === 'HEAD') res.end();
  else res.end(body);
  return true;
}
