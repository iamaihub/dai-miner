import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';

function loadSky() {
  const context = { window: {} };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(new URL('../landing/explorer/constellation.js', import.meta.url), 'utf8'), context);
  return context.window.DaiConstellation;
}

const ADDR = 'dai3d459b3bc9c48a6695cae6b2ea4bc8f454bf00da';

test('an address is forty symbol choices after dai', () => {
  const sky = loadSky();
  const slots = sky.nibbles(ADDR);
  assert.equal(slots.length, 40);
  assert.ok(slots.every(n => n >= 0 && n <= 15));
  assert.equal(sky.nibbles('dai' + '0'.repeat(39)), null);
  assert.equal(sky.nibbles('not-an-address'), null);
});

test('the constellation is a graph of those forty symbols', () => {
  const sky = loadSky();
  const pts = sky.points(ADDR);
  assert.equal(pts.length, 40);
  assert.equal(pts[0].value, 3);
  assert.notDeepEqual(sky.points(ADDR), sky.points('dai' + 'a'.repeat(40)));
});

test('a balance paints the edges, an empty address stays dim', () => {
  const sky = loadSky();
  assert.equal(sky.edgeColor(ADDR, 0, 0), 'rgba(255,255,255,0.14)');
  assert.notEqual(sky.edgeColor(ADDR, 2_000_000_000, 1), 'rgba(255,255,255,0.14)');
});
