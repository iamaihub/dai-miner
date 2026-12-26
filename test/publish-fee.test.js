import test from 'node:test';
import assert from 'node:assert/strict';
import { SKILL_PROPOSE_FEE_DAI, SKILL_PROPOSE_FEE_UDAI } from '../src/rewards/reward.js';

test('publishing a skill, file, or program costs 0.01 DAI', () => {
  assert.equal(SKILL_PROPOSE_FEE_DAI, 0.01);
  assert.equal(SKILL_PROPOSE_FEE_UDAI, 10_000_000);
});
