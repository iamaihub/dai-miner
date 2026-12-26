import { test } from 'vitest';
import vm from 'node:vm';
import fs from 'node:fs';
import assert from 'node:assert/strict';

test('space frame: forward is +x, right is -z, and that right is on the right of the view', () => {
  const store = {};
  const context = {
    window: {},
    localStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
    },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    performance: { now: () => 0 },
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(new URL('../landing/explorer/space.js', import.meta.url), 'utf8'), context);
  const result = context.window.DaiSpace.selfTest();
  assert.equal(result.forward, true);
  assert.equal(result.right, true);
  assert.equal(result.ahead, true);
  assert.equal(result.rightOnRight, true);
  assert.ok(result.x > 3);
  assert.ok(result.z < 2.5);
  assert.equal(result.lookedUp, true);
  assert.equal(result.skyGrows, true);
  assert.equal(result.players, 2);
});
