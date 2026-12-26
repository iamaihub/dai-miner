/**
 * Coinbase validation — never trust gossiped reward amounts.
 *
 * The block subsidy goes to AI workers weighted by the `tokens` field on each
 * job result, with a small proposer cut. A block with no AI work mints only
 * the keepalive. Paid job fees do not gate the mint. See src/rewards/reward.js.
 */

import {
  calculateBlockRewards,
  workTokens,
  BLOCK_REWARD_UDAI,
  KEEPALIVE_UDAI,
  PROPOSER_CUT,
} from '../rewards/reward.js';
import { ScanResult } from '../core/scanRequest.js';
import { scaleProposerReward } from './reputation.js';

function totals(coinbase) {
  const workerTotal = (coinbase.workerRewards || []).reduce((s, w) => s + (w.amount || 0), 0);
  const proposer = coinbase.proposerReward || 0;
  return { workerTotal, proposer, sum: proposer + workerTotal };
}

function proofHashFromResult(r) {
  try {
    const sr = r instanceof ScanResult ? r : new ScanResult(r);
    return sr.getResultHash();
  } catch {
    return r.requestId || 'work-unknown';
  }
}

function workSubmissionsFromBlock(block) {
  return (block.jobResults || []).map((r, i) => ({
    nodeId: r.minerWallet || r.nodeId,
    requestId: r.requestId,
    proofHash: proofHashFromResult(r) || r.requestId || `work-${i}`,
    // Deterministic compute weight — recomputed from the same hashed block fields
    // the proposer used, so no self-reported token count is ever trusted.
    tokens: workTokens(r),
  })).filter(w => w.nodeId && w.requestId);
}

// Compare actual vs expected worker rewards as a multiset keyed by the (unique per
// job) work proof hash. Handles the same wallet appearing in multiple jobs.
function compareWorkers(actual, expected) {
  if (actual.length !== expected.length) return 'worker reward count mismatch';
  const byHash = new Map();
  for (const e of expected) byHash.set(e.workProofHash, e);
  for (const a of actual) {
    const e = byHash.get(a.workProofHash);
    if (!e) return 'unexpected worker proof hash';
    if (a.workerId !== e.workerId) return 'worker id mismatch';
    if (a.amount !== e.amount) return 'worker reward amount mismatch';
    byHash.delete(a.workProofHash);
  }
  return null;
}

function validateCoinbaseAmounts(block, coinbase, workSubmissions, proposer, sum, proposerScore) {
  // Real AI work present → full block reward, split by delivered compute.
  // Paid job fees do not gate this mint. The proposer's share is the
  // parent-height score over 100. Worker amounts are not scaled. The unscaled
  // remainder is not minted.
  if (workSubmissions.length > 0) {
    if (coinbase.totalNewSupply !== BLOCK_REWARD_UDAI) {
      return { valid: false, reason: `v2 work-block totalNewSupply must be ${BLOCK_REWARD_UDAI}` };
    }
    if (sum > BLOCK_REWARD_UDAI) {
      return { valid: false, reason: 'coinbase exceeds block reward' };
    }
    const expected = calculateBlockRewards(workSubmissions, block.height, []);
    const scaledProposer = scaleProposerReward(expected.proposerReward, proposerScore);
    if (proposer !== scaledProposer) {
      return { valid: false, reason: 'proposer reward does not match reputation' };
    }
    const mismatch = compareWorkers(coinbase.workerRewards || [], expected.workerRewards || []);
    if (mismatch) return { valid: false, reason: mismatch };
    return { valid: true };
  }

  // No real work → only a small keepalive is minted (emission tracks demand).
  if (coinbase.totalNewSupply !== KEEPALIVE_UDAI) {
    return { valid: false, reason: `v2 idle-block totalNewSupply must be ${KEEPALIVE_UDAI}` };
  }
  if (sum > KEEPALIVE_UDAI) {
    return { valid: false, reason: 'keepalive exceeds cap' };
  }
  const workers = coinbase.workerRewards || [];
  if (workers.length === 0) {
    const expected = scaleProposerReward(KEEPALIVE_UDAI, proposerScore);
    if (proposer !== expected) {
      return { valid: false, reason: 'idle proposer reward does not match reputation' };
    }
    return { valid: true };
  }
  const expectedProposer = Math.floor(KEEPALIVE_UDAI * PROPOSER_CUT);
  const pool = KEEPALIVE_UDAI - expectedProposer;
  const perWorker = Math.floor(pool / workers.length);
  const scaledProposer = scaleProposerReward(expectedProposer, proposerScore);
  if (proposer > scaledProposer) {
    return { valid: false, reason: 'keepalive proposer share invalid' };
  }
  for (const w of workers) {
    if (w.amount !== perWorker) {
      return { valid: false, reason: 'keepalive worker share invalid' };
    }
    if (!String(w.workProofHash || '').startsWith(`keepalive:${block.height}:`)) {
      return { valid: false, reason: 'invalid keepalive work proof' };
    }
    if (w.workerId === block.minerWallet) {
      return { valid: false, reason: 'proposer cannot be keepalive worker' };
    }
  }
  return { valid: true };
}

export function validateCoinbase(block, { proposerScore = 100 } = {}) {
  if (block.height === 0) return { valid: true };

  const coinbase = block.coinbaseReward;
  if (!coinbase) return { valid: false, reason: 'missing coinbase' };

  const { proposer, sum } = totals(coinbase);
  const workSubmissions = workSubmissionsFromBlock(block);
  return validateCoinbaseAmounts(block, coinbase, workSubmissions, proposer, sum, proposerScore);
}
