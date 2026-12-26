/**
 * On-chain rating penalty. The score is the replay of job-feedback.
 * quality.json is not an input.
 */
import { describe, it, expect } from 'vitest';
import { DAIBlock } from '../src/core/block.js';
import { ScanResult } from '../src/core/scanRequest.js';
import { Wallet } from '../src/wallet/wallet.js';
import { validateBlockExtended } from '../src/consensus/block-validator.js';
import { getNextDifficulty, MIN_BLOCK_SPACING_MS } from '../src/consensus/pow.js';
import { validateCoinbase } from '../src/consensus/coinbase-validator.js';
import { calculateBlockRewards, PROPOSER_CUT, BLOCK_REWARD_UDAI } from '../src/rewards/reward.js';
import {
  feedbackSignBytes,
  penaltyForStars,
  resolveFeedbackMiner,
  packJobFeedback,
  replayReputation,
  scaleProposerReward,
  validateBlockReputation,
  ReputationView,
  RECOVERY_BLOCKS,
} from '../src/consensus/reputation.js';

const WORKER = 'dai-worker-1';

describe('resolveFeedbackMiner', () => {
  it('keeps a delivered job on its worker', () => {
    expect(resolveFeedbackMiner({
      worker: 'dai-worker', hasJobRecord: true, localMiner: 'dai-local',
    })).toEqual({ minerAddress: 'dai-worker', chatOnly: false, pending: false });
  });

  it('waits when the job exists and the result has no worker yet', () => {
    expect(resolveFeedbackMiner({
      worker: null, hasJobRecord: true, localMiner: 'dai-local',
    })).toEqual({ minerAddress: null, chatOnly: false, pending: true });
  });

  it('rates a chat reply against this node and keeps it off the chain', () => {
    expect(resolveFeedbackMiner({
      worker: '', hasJobRecord: false, localMiner: 'dai-local',
    })).toEqual({ minerAddress: 'dai-local', chatOnly: true, pending: false });
  });

  it('has nobody to sign for when this node has no wallet', () => {
    expect(resolveFeedbackMiner({
      worker: null, hasJobRecord: false, localMiner: '',
    })).toEqual({ minerAddress: null, chatOnly: false, pending: false });
  });
});

function result(requestId, minerWallet, tokens = 1) {
  const sr = new ScanResult({
    requestId, address: 'compute-job', verdict: 'COMPUTE_RESULT', confidence: 1,
    reasoning: 'ok', minerWallet, methodsHash: 'mh', profile: { ok: true }, isValidWork: true,
  });
  sr.tokens = tokens;
  return sr;
}

function signedFeedback(wallet, { jobId, minerAddress, stars, reputationAfter }) {
  const penalty = penaltyForStars(stars);
  const requesterAddress = wallet.address;
  const bytes = feedbackSignBytes({ jobId, minerAddress, requesterAddress, stars, penalty });
  return {
    type: 'job-feedback',
    jobId,
    minerAddress,
    requesterAddress,
    stars,
    penalty,
    reputationAfter,
    rating: stars <= 2 ? 'negative' : stars >= 4 ? 'positive' : 'neutral',
    comment: '',
    timestamp: 0,
    signature: wallet.sign(bytes),
    signingPublicKey: wallet.signingPublicKey,
  };
}

function parentBlock() {
  const parent = new DAIBlock({
    height: 0,
    previousHash: '0'.repeat(64),
    timestamp: Date.now() - 60_000,
    minerWallet: 'bootnode-genesis',
    difficulty: 3,
    jobResults: [],
    transactions: [],
    stateTransitions: [],
  });
  parent.blockHash = parent.getHashSync();
  return parent;
}

function child(parent, overrides = {}) {
  const block = new DAIBlock({
    height: parent.height + 1,
    previousHash: parent.blockHash,
    timestamp: parent.timestamp + MIN_BLOCK_SPACING_MS,
    minerWallet: 'daiProposer',
    difficulty: getNextDifficulty([parent]),
    jobResults: [],
    transactions: [],
    stateTransitions: [],
    coinbaseReward: calculateBlockRewards([], parent.height + 1, []),
    ...overrides,
  });
  return block;
}

function check(block, parent, chainPrefix = null) {
  return validateBlockExtended(block, {
    parent,
    chainPrefix: chainPrefix || [parent],
    skipPoW: true,
  });
}

describe('job-feedback score', () => {
  it('moves 100 to 95 on a signed 2-star rating and leaves 100 on a 5-star rating', () => {
    const requester = Wallet.generate();
    const two = signedFeedback(requester, {
      jobId: 'job-low', minerAddress: WORKER, stars: 2, reputationAfter: 95,
    });
    const five = signedFeedback(requester, {
      jobId: 'job-high', minerAddress: WORKER, stars: 5, reputationAfter: 100,
    });
    expect(two.penalty).toBe(5);
    expect(five.penalty).toBe(0);

    const low = {
      height: 1,
      jobResults: [result('job-low', WORKER)],
      stateTransitions: [two],
    };
    const view = new ReputationView();
    view.noteResult('job-low', WORKER);
    expect(view.applyFeedback(two, 1).ok).toBe(true);
    expect(view.scoreAt(WORKER, 1)).toBe(95);

    const high = new ReputationView();
    high.noteResult('job-high', WORKER);
    expect(high.applyFeedback(five, 1).ok).toBe(true);
    expect(high.scoreAt(WORKER, 1)).toBe(100);
    expect(replayReputation([low]).scoreAt(WORKER, 1)).toBe(95);
  });

  it('rejects a rating with no signature and leaves it out of the packed block', () => {
    const requester = Wallet.generate();
    const unsigned = {
      type: 'job-feedback',
      jobId: 'job-1',
      minerAddress: WORKER,
      requesterAddress: requester.address,
      stars: 2,
      penalty: 5,
      reputationAfter: 95,
      rating: 'negative',
      comment: '',
    };
    const parent = new ReputationView();
    parent.noteResult('job-1', WORKER);
    const packed = packJobFeedback([unsigned], parent, 1, [result('job-1', WORKER)]);
    expect(packed.packed.some(t => t.type === 'job-feedback')).toBe(false);
    expect(packed.drop).toHaveLength(1);

    const block = {
      height: 1,
      jobResults: [result('job-1', WORKER)],
      stateTransitions: [{ ...unsigned, reputationAfter: 95 }],
    };
    const verdict = validateBlockReputation(block, new ReputationView(), 0);
    expect(verdict.valid).toBe(false);
    expect(verdict.reason).toMatch(/signature/);
  });

  it('rejects a rating whose minerAddress is not the job worker', () => {
    const requester = Wallet.generate();
    const wrong = signedFeedback(requester, {
      jobId: 'job-1', minerAddress: 'dai-someone-else', stars: 2, reputationAfter: 95,
    });
    const view = new ReputationView();
    view.noteResult('job-1', WORKER);
    const checkFeedback = view.checkFeedback(wrong, 1);
    expect(checkFeedback.ok).toBe(false);
    expect(checkFeedback.reason).toMatch(/worker/);
  });

  it('rejects a second block that rates the same job again', () => {
    const requester = Wallet.generate();
    const miner = Wallet.generate();
    const first = signedFeedback(requester, {
      jobId: 'job-1', minerAddress: WORKER, stars: 2, reputationAfter: 95,
    });
    const parent = parentBlock();
    const job = result('job-1', WORKER);
    job.settledFee = 1_000_000_000;
    const block = child(parent, {
      jobResults: [job],
      stateTransitions: [first],
      coinbaseReward: calculateBlockRewards([
        { nodeId: WORKER, requestId: 'job-1', proofHash: job.getResultHash(), tokens: 1, settledFee: 1_000_000_000 },
      ], 1, []),
    });
    block.minerWallet = miner.address;
    block.sign(miner);
    block.blockHash = block.getHashSync();
    expect(check(block, parent).valid).toBe(true);

    const again = signedFeedback(requester, {
      jobId: 'job-1', minerAddress: WORKER, stars: 1, reputationAfter: 90,
    });
    const second = child(block, {
      height: 2,
      timestamp: block.timestamp + MIN_BLOCK_SPACING_MS,
      stateTransitions: [again],
      coinbaseReward: calculateBlockRewards([], 2, []),
    });
    second.minerWallet = miner.address;
    second.sign(miner);
    const verdict = check(second, block, [parent, block]);
    expect(verdict.valid).toBe(false);
    expect(verdict.reason).toMatch(/duplicate/);
  });

  it('replays 95 after a fresh view, with no quality file', () => {
    const requester = Wallet.generate();
    const transition = signedFeedback(requester, {
      jobId: 'job-1', minerAddress: WORKER, stars: 2, reputationAfter: 95,
    });
    const blocks = [{
      height: 4,
      jobResults: [result('job-1', WORKER)],
      stateTransitions: [transition],
    }];
    const first = replayReputation(blocks);
    const restarted = replayReputation(blocks);
    expect(first.scoreAt(WORKER, 4)).toBe(95);
    expect(restarted.scoreAt(WORKER, 4)).toBe(95);
  });

  it('recovers one point at 120 blocks after the slash and not before', () => {
    const requester = Wallet.generate();
    const transition = signedFeedback(requester, {
      jobId: 'job-1', minerAddress: WORKER, stars: 2, reputationAfter: 95,
    });
    const view = replayReputation([{
      height: 10,
      jobResults: [result('job-1', WORKER)],
      stateTransitions: [transition],
    }]);
    expect(view.scoreAt(WORKER, 10 + RECOVERY_BLOCKS - 1)).toBe(95);
    expect(view.scoreAt(WORKER, 10 + RECOVERY_BLOCKS)).toBe(96);
    expect(view.feedbacks().some(t => t.type === 'reputation-recovery')).toBe(false);
  });

  it('rejects two job results from a score of 95 and allows them at 100 after a settled job', () => {
    const requester = Wallet.generate();
    const slash = signedFeedback(requester, {
      jobId: 'job-1', minerAddress: WORKER, stars: 2, reputationAfter: 95,
    });
    const slashed = replayReputation([{
      height: 3,
      jobResults: [result('job-1', WORKER)],
      stateTransitions: [slash],
    }]);
    const two = {
      height: 4,
      jobResults: [result('job-a', WORKER), result('job-b', WORKER)],
      stateTransitions: [],
    };
    const rejected = validateBlockReputation(two, slashed, 3);
    expect(rejected.valid).toBe(false);
    expect(rejected.reason).toMatch(/cap/);

    const settled = replayReputation([{
      height: 3,
      jobResults: [result('job-1', WORKER)],
      stateTransitions: [{ type: 'job-settled', jobId: 'job-1', minerAddress: WORKER }],
    }]);
    expect(settled.scoreAt(WORKER, 3)).toBe(100);
    expect(validateBlockReputation(two, settled, 3).valid).toBe(true);

    const fresh = new ReputationView();
    expect(validateBlockReputation(two, fresh, 3).valid).toBe(false);
  });

  it('pays the proposer 95 percent of the proposer cut at score 95', () => {
    const job = result('job-1', WORKER, 4);
    job.settledFee = 1_000_000_000;
    const subs = [{
      nodeId: WORKER, requestId: 'job-1', proofHash: job.getResultHash(), tokens: 4, settledFee: 1_000_000_000,
    }];
    const full = calculateBlockRewards(subs, 2, []);
    const cut = Math.floor(BLOCK_REWARD_UDAI * PROPOSER_CUT);
    expect(full.proposerReward).toBeGreaterThanOrEqual(cut);
    const scaled = scaleProposerReward(full.proposerReward, 95);
    expect(scaled).toBe(Math.floor(full.proposerReward * 95 / 100));

    const coinbase = {
      blockHeight: 2,
      proposerReward: scaled,
      workerRewards: full.workerRewards,
      totalNewSupply: full.totalNewSupply,
    };
    const block = { height: 2, minerWallet: 'daiProposer', jobResults: [job], coinbaseReward: coinbase };
    expect(validateCoinbase(block, { proposerScore: 95 }).valid).toBe(true);

    const unscaled = { ...coinbase, proposerReward: full.proposerReward };
    const tooMuch = validateCoinbase(
      { ...block, coinbaseReward: unscaled },
      { proposerScore: 95 },
    );
    expect(tooMuch.valid).toBe(false);
    expect(full.workerRewards[0].amount).toBe(coinbase.workerRewards[0].amount);
  });
});
