import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { appendSay, readSay } from '../src/space/say-log.js';

test('a space log keeps who spoke, the line, and the time', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dai-say-'));
  const space = 'dai' + 'ab'.repeat(20);
  const row = appendSay(dir, {
    space,
    from: 'dai' + 'cd'.repeat(20),
    text: 'hello there',
    role: 'player',
    private: false,
  });
  assert.equal(row.role, 'player');
  assert.equal(row.text, 'hello there');
  assert.equal(typeof row.at, 'number');
  const reply = appendSay(dir, { space, from: 'space', text: 'x'.repeat(800), role: 'space', private: true });
  assert.equal(reply.text.length, 500);
  assert.equal(reply.private, true);
  const rows = readSay(dir, space);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].from.startsWith('dai'), true);
  assert.equal(rows[1].role, 'space');
});
