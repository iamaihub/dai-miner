/**
 * The explorer page, served by the node so Home is this computer.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const LANDING = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../landing');

const FILES = {
  '/explorer': 'explorer/index.html',
  '/explorer/': 'explorer/index.html',
  '/explorer/index.html': 'explorer/index.html',
  '/explorer/explorer.js': 'explorer/explorer.js',
  '/explorer/space.js': 'explorer/space.js',
  '/explorer/constellation.js': 'explorer/constellation.js',
  '/explorer/vendor/wc.js': 'explorer/vendor/wc.js',
  '/i18n.js': 'i18n.js',
  '/dai-miner-on-light.svg': 'dai-miner-on-light.svg',
  '/favicon-32.png': 'favicon-32.png',
  '/favicon.ico': 'favicon.ico',
  '/.well-known/assetlinks.json': '.well-known/assetlinks.json',
};

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

export function serveLanding(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const rel = FILES[pathname];
  if (!rel) return false;
  const file = path.join(LANDING, rel);
  if (!file.startsWith(LANDING + path.sep) && file !== LANDING) return false;
  try {
    const body = fs.readFileSync(file);
    const ext = path.extname(file);
    res.statusCode = 200;
    res.setHeader('Content-Type', TYPES[ext] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-cache');
    if (req.method === 'HEAD') res.end();
    else res.end(body);
    return true;
  } catch {
    return false;
  }
}
