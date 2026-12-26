/**
 * Public log of what people said in a space.
 * The chain does not store these lines. The owner of the node reads them.
 */

import fs from 'fs';
import path from 'path';

const MAX_TEXT = 500;
const MAX_LINES = 2000;

function fileFor(dir, space) {
  const safe = String(space || '').replace(/[^a-z0-9]/gi, '').slice(0, 64);
  return path.join(dir, 'space-logs', safe + '.jsonl');
}

export function appendSay(dir, row) {
  const space = String(row?.space || '').trim();
  const text = String(row?.text || '').trim().slice(0, MAX_TEXT);
  if (!space || !text) throw new Error('space and text are required');
  const file = fileFor(dir, space);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const entry = {
    space,
    from: String(row.from || '').slice(0, 128),
    text,
    role: row.role === 'space' ? 'space' : 'player',
    private: row.private === true,
    at: Date.now(),
  };
  fs.appendFileSync(file, JSON.stringify(entry) + '\n');
  return entry;
}

export function readSay(dir, space, limit = 200) {
  const file = fileFor(dir, space);
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const cap = Math.max(1, Math.min(MAX_LINES, Number(limit) || 200));
  return lines.slice(-cap).map(line => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
}
