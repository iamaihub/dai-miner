/**
 * Reward model v2 — token-weighted worker split, small proposer cut, keepalive-only
 * idle blocks, and the flag-day height boundary that keeps legacy history valid.
 */
import { describe, it, expect } from 'vitest';
import {
  calculateBlockRewards,
  workTokens,
  PROPOSER_CUT,
  KEEPALIVE_UDAI,
  BLOCK_REWARD_UDAI,
} from '../src/rewards/reward.js';
import { validateCoinbase } from '../src/consensus/coinbase-validator.js';
import { ScanResult } from '../src/core/scanRequest.js';

const HEIGHT = 1;

function mkResult({ wallet, req, tokens = 1, address = 'dai-addr' }) {
  const sr = new ScanResult({
    requestId: req, address, verdict: 'human', confidence: 90, reasoning: 'ok',
    signalsUsed: [], minerWallet: wallet, methodsHash: 'mh', profile: { ok: true },
  });
  sr.tokens = tokens;
  return sr;
}
function pay(results, udai = BLOCK_REWARD_UDAI) {
  if (results[0]) results[0].settledFee = udai;
  return results;
}
function subsFrom(results) {
  return results.map(r => ({
    nodeId: r.minerWallet, requestId: r.requestId,
    proofHash: r.getResultHash(), tokens: workTokens(r),
    settledFee: Math.floor(Number(r.settledFee)) || 0,
    currency: r.currency || 'DAI',
  }));
}
function mkBlock({ height, minerWallet = 'daiProposer', results = [], coinbase }) {
  return { height, minerWallet, jobResults: results, coinbaseReward: coinbase };
}
const sum = cb => (cb.proposerReward || 0) + (cb.workerRewards || []).reduce((s, w) => s + w.amount, 0);

describe('reward v2 — calculateBlockRewards', () => {
  it('work block: full 1 DAI, ~10% proposer, rest token-weighted, sums exactly', () => {
    const results = pay([mkResult({ wallet: 'w1', req: 'r1', tokens: 1 }),
                     mkResult({ wallet: 'w2', req: 'r2', tokens: 3 })]);
    const cb = calculateBlockRewards(subsFrom(results), HEIGHT, []);
    expect(cb.totalNewSupply).toBe(BLOCK_REWARD_UDAI);
    expect(sum(cb)).toBe(BLOCK_REWARD_UDAI);            // no leakage (dust → proposer)
    expect(cb.proposerReward).toBeGreaterThanOrEqual(Math.floor(BLOCK_REWARD_UDAI * PROPOSER_CUT));
    // w2 metered 3x the tokens → strictly more than w1, in that ratio.
    const a1 = cb.workerRewards.find(w => w.workerId === 'w1').amount;
    const a2 = cb.workerRewards.find(w => w.workerId === 'w2').amount;
    expect(a2).toBeGreaterThan(a1);
    expect(a2 / a1).toBeGreaterThan(2.9);
  });

  it('equal work → equal split (identity-splitting earns nothing extra)', () => {
    const one = subsFrom(pay([mkResult({ wallet: 'solo', req: 'r1', tokens: 4 })]));
    const solo = calculateBlockRewards(one, HEIGHT, []);
    const soloWorker = solo.workerRewards[0].amount;
    // same wallet split into two identities doing half the (equal) work each
    const two = subsFrom(pay([mkResult({ wallet: 'x', req: 'r1', tokens: 2 }),
                          mkResult({ wallet: 'y', req: 'r2', tokens: 2 })]));
    const split = calculateBlockRewards(two, HEIGHT, []);
    const totalToWorkers = split.workerRewards.reduce((s, w) => s + w.amount, 0);
    expect(totalToWorkers).toBe(soloWorker);            // two identities share the same pool
  });

  it('idle block with no peers mints only the keepalive to the proposer', () => {
    const cb = calculateBlockRewards([], HEIGHT, []);
    expect(cb.totalNewSupply).toBe(KEEPALIVE_UDAI);
    expect(cb.proposerReward).toBe(KEEPALIVE_UDAI);
    expect(cb.workerRewards.length).toBe(0);
  });

  it('idle block with peers splits the keepalive (small proposer + peers)', () => {
    const cb = calculateBlockRewards([], HEIGHT, [{ wallet: 'p1' }, { wallet: 'p2' }]);
    expect(cb.totalNewSupply).toBe(KEEPALIVE_UDAI);
    expect(sum(cb)).toBe(KEEPALIVE_UDAI);
    expect(cb.workerRewards.length).toBe(2);
  });

  it('workTokens reads the result tokens field and ignores signal counts', () => {
    const result = mkResult({ wallet: 'w', req: 'r', tokens: 7 });
    result.signalsUsed = ['a', 'b', 'c'];
    expect(workTokens(result)).toBe(7);
    expect(workTokens({ signalsUsed: ['a', 'b'] })).toBe(0);
  });

  it('work mints 1 DAI regardless of paid fees', () => {
    const cheap = [mkResult({ wallet: 'w1', req: 'r1', tokens: 9 })];
    cheap[0].settledFee = Math.floor(BLOCK_REWARD_UDAI / 2);
    const cheapCb = calculateBlockRewards(subsFrom(cheap), HEIGHT, []);
    expect(cheapCb.totalNewSupply).toBe(BLOCK_REWARD_UDAI);
    expect(sum(cheapCb)).toBe(BLOCK_REWARD_UDAI);
    expect(validateCoinbase(mkBlock({ height: HEIGHT, results: cheap, coinbase: cheapCb })).valid).toBe(true);

    const unpaid = [mkResult({ wallet: 'w2', req: 'r2', tokens: 4 })];
    unpaid[0].settledFee = 0;
    const unpaidCb = calculateBlockRewards(subsFrom(unpaid), HEIGHT, []);
    expect(unpaidCb.totalNewSupply).toBe(BLOCK_REWARD_UDAI);
    expect(validateCoinbase(mkBlock({ height: HEIGHT, results: unpaid, coinbase: unpaidCb })).valid).toBe(true);

    const withheld = { totalNewSupply: 0, proposerReward: 0, workerRewards: [] };
    expect(validateCoinbase(mkBlock({ height: HEIGHT, results: cheap, coinbase: withheld })).valid).toBe(false);
  });
});

describe('reward v2 — validateCoinbase', () => {
  const results = pay([mkResult({ wallet: 'w1', req: 'r1', tokens: 1 }),
                   mkResult({ wallet: 'w2', req: 'r2', tokens: 3 })]);

  it('accepts a coinbase whose worker amounts match the tokens fields', () => {
    const cb = calculateBlockRewards(subsFrom(results), HEIGHT, []);
    expect(validateCoinbase(mkBlock({ height: HEIGHT, results, coinbase: cb })).valid).toBe(true);
    const a1 = cb.workerRewards.find(w => w.workerId === 'w1').amount;
    const a2 = cb.workerRewards.find(w => w.workerId === 'w2').amount;
    expect(a2).toBeGreaterThan(a1);
  });

  it('rejects a tampered worker amount', () => {
    const cb = calculateBlockRewards(subsFrom(results), HEIGHT, []);
    cb.workerRewards[0].amount += 1000;
    expect(validateCoinbase(mkBlock({ height: HEIGHT, results, coinbase: cb })).valid).toBe(false);
  });

  it('rejects a proposer that inflates its share above expected', () => {
    const cb = calculateBlockRewards(subsFrom(results), HEIGHT, []);
    cb.proposerReward += 1000;
    expect(validateCoinbase(mkBlock({ height: HEIGHT, results, coinbase: cb })).valid).toBe(false);
  });

  it('rejects an arbitrary proposer reduction when the score is 100', () => {
    const cb = calculateBlockRewards(subsFrom(results), HEIGHT, []);
    cb.proposerReward = Math.floor(cb.proposerReward * 0.5);
    const check = validateCoinbase(mkBlock({ height: HEIGHT, results, coinbase: cb }));
    expect(check.valid).toBe(false);
    expect(check.reason).toMatch(/reputation/);
  });

  it('rejects an idle block that tries to mint a full DAI', () => {
    const bad = { totalNewSupply: BLOCK_REWARD_UDAI, proposerReward: BLOCK_REWARD_UDAI, workerRewards: [] };
    expect(validateCoinbase(mkBlock({ height: HEIGHT, results: [], coinbase: bad })).valid).toBe(false);
  });

  it('accepts a keepalive-only idle block', () => {
    const cb = calculateBlockRewards([], HEIGHT, []);
    expect(validateCoinbase(mkBlock({ height: HEIGHT, results: [], coinbase: cb })).valid).toBe(true);
  });

  it('genesis coinbase is not checked', () => {
    const bad = { totalNewSupply: BLOCK_REWARD_UDAI, proposerReward: BLOCK_REWARD_UDAI, workerRewards: [] };
    expect(validateCoinbase(mkBlock({ height: 0, results, coinbase: bad })).valid).toBe(true);
  });
});
