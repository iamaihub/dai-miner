/**
 * Chain reputation in integer hundredths. 100 means 1.00.
 *
 * The score is the replay of job-feedback. Recovery is a pure function of
 * height: at lastSlash + 120 * k, with no newer slash, the score is
 * min(100, scoreAtSlash + k). quality.json is not an input.
 */

import { Wallet } from '../wallet/wallet.js';

export const REPUTATION_START = 100;
export const REPUTATION_FLOOR = 5;
export const REPUTATION_PENALTY = 5;
export const RECOVERY_BLOCKS = 120;

export function penaltyForStars(stars) {
  const n = Number(stars);
  return (n === 1 || n === 2) ? REPUTATION_PENALTY : 0;
}

/** Canonical UTF-8 JSON the requester signs. Key order is fixed. */
export function feedbackSignBytes({ jobId, minerAddress, requesterAddress, stars, penalty }) {
  return JSON.stringify({ jobId, minerAddress, requesterAddress, stars, penalty });
}

/**
 * Who a rating is about.
 * A delivered job result names its worker. A job that exists but has no
 * result yet stays pending. A chat reply never becomes a job, so the rating
 * is about this node and must not enter the chain.
 */
export function resolveFeedbackMiner({ worker, hasJobRecord, localMiner }) {
  if (worker) return { minerAddress: String(worker), chatOnly: false, pending: false };
  if (hasJobRecord) return { minerAddress: null, chatOnly: false, pending: true };
  if (localMiner) return { minerAddress: String(localMiner), chatOnly: true, pending: false };
  return { minerAddress: null, chatOnly: false, pending: false };
}

export function scaleProposerReward(proposerReward, scoreHundredths = REPUTATION_START) {
  const score = Math.floor(Number(scoreHundredths));
  const s = Number.isFinite(score) ? Math.max(0, Math.min(REPUTATION_START, score)) : REPUTATION_START;
  const base = Math.floor(Number(proposerReward)) || 0;
  if (base <= 0) return 0;
  return Math.floor((base * s) / 100);
}

/**
 * Score used when the caller has no chain view. An address with no replayed
 * slash scores 100, so a hardware parallel is not shrunk by a missing ledger.
 */
export function reputationHundredths(_address) {
  return REPUTATION_START;
}

/**
 * How many unfinished claims one worker may hold.
 * A worker with no settled job, or a score below 100, holds one.
 */
export function slotCapFor(address, parallel, hasSettledJob, reputationOf = reputationHundredths) {
  const slots = Math.max(1, Math.floor(Number(parallel)) || 1);
  if (!hasSettledJob) return 1;
  const score = Number(reputationOf(address));
  if (!(score >= 100)) return 1;
  return slots;
}

/** Signature, key binding, stars, and penalty. Does not consult the chain. */
export function verifyFeedbackSignature(transition) {
  if (!transition || transition.type !== 'job-feedback') {
    return { ok: false, reason: 'not job-feedback' };
  }
  const { jobId, minerAddress, requesterAddress, stars, signature, signingPublicKey } = transition;
  if (!jobId || !minerAddress || !requesterAddress) {
    return { ok: false, reason: 'job-feedback missing fields' };
  }
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
    return { ok: false, reason: 'job-feedback stars must be 1-5' };
  }
  if (!signature || !signingPublicKey) {
    return { ok: false, reason: 'job-feedback signature required' };
  }
  const penalty = penaltyForStars(stars);
  if (Number(transition.penalty) !== penalty) {
    return { ok: false, reason: 'job-feedback penalty mismatch', penalty };
  }
  if (!Wallet.isAddressBoundToSigningKey(requesterAddress, signingPublicKey)) {
    return { ok: false, reason: 'job-feedback key is not the requester' };
  }
  const bytes = feedbackSignBytes({ jobId, minerAddress, requesterAddress, stars, penalty });
  if (!Wallet.verifySignature(signingPublicKey, bytes, signature)) {
    return { ok: false, reason: 'job-feedback signature invalid' };
  }
  return { ok: true, penalty };
}

export class ReputationView {
  constructor() {
    this._slash = new Map(); // address -> { scoreAtSlash, slashHeight }
    this._rated = new Set();
    this._settled = new Set();
    this._workers = new Map(); // jobId -> minerWallet
    this._byJob = new Map();
  }

  scoreAt(address, height) {
    if (!address) return REPUTATION_START;
    const rec = this._slash.get(address);
    if (!rec) return REPUTATION_START;
    const h = Number(height);
    if (!Number.isFinite(h)) return rec.scoreAtSlash;
    const k = Math.floor((h - rec.slashHeight) / RECOVERY_BLOCKS);
    const steps = k > 0 ? k : 0;
    return Math.min(REPUTATION_START, rec.scoreAtSlash + steps);
  }

  hasSettled(address) { return this._settled.has(address); }
  workerOf(jobId) { return this._workers.get(jobId) || null; }
  hasRating(jobId) { return this._rated.has(jobId); }
  feedbackFor(jobId) { return this._byJob.get(jobId) || null; }
  feedbacks() { return [...this._byJob.values()]; }

  noteResult(jobId, minerWallet) {
    if (!jobId || !minerWallet) return;
    if (!this._workers.has(jobId)) this._workers.set(jobId, minerWallet);
  }

  noteSettled(address) {
    if (address) this._settled.add(address);
  }

  /**
   * Validate one feedback at `height`. Does not mutate.
   * `reputationAfter` must be max(5, score-at-height - penalty).
   */
  checkFeedback(transition, height) {
    const sig = verifyFeedbackSignature(transition);
    if (!sig.ok) return sig;
    if (this._rated.has(transition.jobId)) {
      return { ok: false, reason: 'duplicate job-feedback' };
    }
    const worker = this._workers.get(transition.jobId);
    if (!worker) return { ok: false, reason: 'job-feedback worker unknown' };
    if (worker !== transition.minerAddress) {
      return { ok: false, reason: 'job-feedback miner is not the worker' };
    }
    const previous = this.scoreAt(transition.minerAddress, height);
    const reputationAfter = Math.max(REPUTATION_FLOOR, previous - sig.penalty);
    if (Number(transition.reputationAfter) !== reputationAfter) {
      return { ok: false, reason: 'job-feedback reputationAfter mismatch', penalty: sig.penalty, reputationAfter };
    }
    return { ok: true, penalty: sig.penalty, reputationAfter };
  }

  applyFeedback(transition, height) {
    const check = this.checkFeedback(transition, height);
    if (!check.ok) return check;
    this._rated.add(transition.jobId);
    this._byJob.set(transition.jobId, transition);
    if (check.penalty > 0) {
      this._slash.set(transition.minerAddress, {
        scoreAtSlash: check.reputationAfter,
        slashHeight: height,
      });
    }
    return check;
  }

  clone() {
    const next = new ReputationView();
    for (const [k, v] of this._slash) next._slash.set(k, { ...v });
    next._rated = new Set(this._rated);
    next._settled = new Set(this._settled);
    next._workers = new Map(this._workers);
    next._byJob = new Map(this._byJob);
    return next;
  }
}

export function applyBlockReputation(view, block) {
  if (!block) return;
  for (const r of block.jobResults || []) view.noteResult(r?.requestId, r?.minerWallet);
  for (const t of block.stateTransitions || []) {
    if (t?.type === 'job-settled' && t.minerAddress) view.noteSettled(t.minerAddress);
  }
  for (const t of block.stateTransitions || []) {
    if (t?.type === 'job-feedback') view.applyFeedback(t, block.height);
  }
}

export function replayReputation(blocks) {
  const view = new ReputationView();
  for (const block of blocks || []) applyBlockReputation(view, block);
  return view;
}

/**
 * Drop a second result from an address that is below 100 or has no settled job.
 * `results` should already be in proposer order. The extras stay unmined.
 */
export function limitJobResultsByReputation(results, view, parentHeight) {
  const seen = new Map();
  const kept = [];
  for (const r of results || []) {
    const addr = String(r?.minerWallet || '');
    const n = (seen.get(addr) || 0) + 1;
    seen.set(addr, n);
    const limited = !addr
      || view.scoreAt(addr, parentHeight) < REPUTATION_START
      || !view.hasSettled(addr);
    if (limited && n > 1) continue;
    kept.push(r);
  }
  return kept;
}

/**
 * A block is invalid when a feedback breaks the rating rules, or when an
 * address below 100 (or with no prior job-settled) contributes two job results.
 * The result cap uses the parent height. Feedback is applied at this height.
 */
export function validateBlockReputation(block, parentView, parentHeight = null) {
  if (!block || block.height === 0) return { valid: true };
  const parent = parentView instanceof ReputationView ? parentView : replayReputation(parentView || []);
  const height = parentHeight == null ? block.height - 1 : parentHeight;

  const counts = new Map();
  for (const r of block.jobResults || []) {
    const addr = r?.minerWallet;
    if (!addr) continue;
    counts.set(addr, (counts.get(addr) || 0) + 1);
  }
  for (const [addr, n] of counts) {
    if (n <= 1) continue;
    if (parent.scoreAt(addr, height) < REPUTATION_START || !parent.hasSettled(addr)) {
      return { valid: false, reason: 'worker job result cap exceeded' };
    }
  }

  const view = parent.clone();
  for (const r of block.jobResults || []) view.noteResult(r?.requestId, r?.minerWallet);
  for (const t of block.stateTransitions || []) {
    if (t?.type === 'job-settled' && t.minerAddress) view.noteSettled(t.minerAddress);
  }
  for (const t of block.stateTransitions || []) {
    if (t?.type !== 'job-feedback') continue;
    const check = view.applyFeedback(t, block.height);
    if (!check.ok) return { valid: false, reason: check.reason };
  }
  return { valid: true };
}

/**
 * Stamp reputationAfter at inclusion height. Unsigned feedback is dropped.
 * A rating whose worker is not in this block or an earlier one is held.
 */
export function packJobFeedback(transitions, view, height, resultsInBlock = []) {
  const working = (view instanceof ReputationView ? view : new ReputationView()).clone();
  for (const r of resultsInBlock) working.noteResult(r?.requestId, r?.minerWallet);
  for (const t of transitions || []) {
    if (t?.type === 'job-settled' && t.minerAddress) working.noteSettled(t.minerAddress);
  }
  const packed = [];
  const drop = [];
  const hold = [];
  for (const t of transitions || []) {
    if (t?.type !== 'job-feedback') {
      packed.push(t);
      continue;
    }
    if (!t.signature || !t.signingPublicKey) {
      drop.push(t);
      continue;
    }
    const penalty = penaltyForStars(t.stars);
    const previous = working.scoreAt(t.minerAddress, height);
    const reputationAfter = Math.max(REPUTATION_FLOOR, previous - penalty);
    const stamped = { ...t, penalty, reputationAfter };
    const check = working.applyFeedback(stamped, height);
    if (!check.ok) {
      if (check.reason === 'job-feedback worker unknown') hold.push(t);
      else drop.push(t);
      continue;
    }
    packed.push(stamped);
  }
  return { packed, drop, hold };
}
