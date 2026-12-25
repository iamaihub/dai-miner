import test from 'node:test';
import assert from 'node:assert/strict';
import { joinSpace, resetPresence } from '../src/space/presence.js';

test('several devices can stand in one space and see each other', () => {
  resetPresence();
  const now = 1_000_000;
  const a = joinSpace({ space: 'dai' + 'a'.repeat(40), id: 'phone', x: 2, z: 3, name: 'phone' }, now);
  assert.deepEqual(a, []);
  const b = joinSpace({ space: 'dai' + 'a'.repeat(40), id: 'laptop', x: 4, z: 5, name: 'laptop' }, now + 10);
  assert.equal(b.length, 1);
  assert.equal(b[0].id, 'phone');
  const c = joinSpace({ space: 'dai' + 'a'.repeat(40), id: 'tablet', x: 1, z: 1 }, now + 20);
  assert.equal(c.length, 2);
  const stale = joinSpace({ space: 'dai' + 'a'.repeat(40), id: 'phone', x: 2, z: 3 }, now + 20_000);
  assert.equal(stale.some(p => p.id === 'laptop'), false);
  resetPresence();
});
