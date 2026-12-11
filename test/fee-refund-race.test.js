import { describe, it, expect } from 'vitest';
import { JobBoard } from '../src/jobs/job-board.js';
import { settleFee, estimateChatTokens, outputTokenCap, GAS } from '../src/jobs/gas-estimator.js';
import { Wallet } from '../src/wallet/wallet.js';
import { computeBoardJobPaymentHash } from '../src/jobs/board-payment.js';

const paidJob = (id, maxBudget) => {
  const w = Wallet.generate();
  const nonce = 0;
  const txHash = computeBoardJobPaymentHash({ jobId: id, requesterAddress: w.address, amount: maxBudget, nonce });
  const signed = w.signHybrid(txHash);
  return {
    id, type: 'compute', model: 'm',
    requesterAddress: w.address, maxBudget, signingPublicKey: w.signingPublicKey,
    paymentTx: {
      txHash, signature: signed.signature, nonce, signingPublicKey: w.signingPublicKey,
      mldsaPublicKey: signed.mldsaPublicKey, mldsaSignature: signed.mldsaSignature,
    },
  };
};

describe('metered settlement', () => {
  it('charges the actual token cost, refunding the unused part of the bid', () => {
    // Used far fewer tokens than budgeted — gets the difference back.
    const { fee, refund, cost } = settleFee(300, 1, 5000);
    expect(fee).toBe(300);
    expect(refund).toBe(4700);
    expect(cost).toBe(300);
  });

  it('caps the fee at the bid and flags underfunded when consumed cost exceeds it (should not happen post-cap)', () => {
    const { fee, refund, underfunded } = settleFee(6000, 1, 5000);
    expect(fee).toBe(5000);   // capped — never over-charges
    expect(refund).toBe(0);
    expect(underfunded).toBe(true);
  });
});

describe('chat estimate + budget hard cap', () => {
  it('estimateChatTokens = prompt + reserved output (capped)', () => {
    expect(estimateChatTokens(100, 200)).toBe(300);
    expect(estimateChatTokens(100, 999999)).toBe(100 + GAS.OUTPUT_CAP); // output clamped
  });

  it('outputTokenCap = floor(budget/price) - prompt tokens', () => {
    expect(outputTokenCap(1000, 1, 400)).toBe(600);
    expect(outputTokenCap(300, 1, 400)).toBe(0);   // prompt alone exhausts the bid
  });

  it('outputTokenCap: spare budget stretches output only up to the quality ceiling', () => {
    // A huge budget does NOT buy unbounded output — capped at OUTPUT_HARD_MAX so
    // small models stay coherent (extra uDAI buys queue priority, not tokens).
    expect(outputTokenCap(1_000_000, 1, 0)).toBe(GAS.OUTPUT_HARD_MAX);
  });

  it('outputTokenCap: context window binds before budget/quality when prompt is large', () => {
    // prompt=6000 → ctx headroom = 8192 - 256 - 6000 = 1936, which is < both the
    // budget-derived cap and OUTPUT_HARD_MAX, so it wins.
    expect(outputTokenCap(1_000_000, 1, 6000)).toBe(GAS.CONTEXT_TOKENS - GAS.CONTEXT_MARGIN - 6000);
  });
});

describe('fee-race board (change 2)', () => {
  it('surfaces higher-bid jobs first', () => {
    const board = new JobBoard();
    board.submit(paidJob('low', 100));
    board.submit(paidJob('high', 9000));
    board.submit(paidJob('mid', 3000));
    expect(board.listOpen().map(j => j.id)).toEqual(['high', 'mid', 'low']);
  });

  it('lets up to raceReplicas workers hold a paid job at once', () => {
    const board = new JobBoard({ raceReplicas: 2 });
    board.submit(paidJob('r1', 1000));
    expect(board.claim('r1', 'A').job.id).toBe('r1');
    expect(board.claim('r1', 'B').job.id).toBe('r1');   // second racer allowed
    expect(board.claim('r1', 'C').code).toBe('RACE_FULL'); // bounded
  });

  it('first valid result wins the whole fee; the rest are rejected', () => {
    const board = new JobBoard({ raceReplicas: 3 });
    board.submit(paidJob('r1', 1000));
    board.claim('r1', 'A');
    board.claim('r1', 'B');
    expect(board.postResult('r1', 'A', { out: 1 })).toEqual({ ok: true });
    expect(board.postResult('r1', 'B', { out: 2 }).error).toMatch(/already submitted/);
    expect(board.get('r1').worker).toBe('A'); // winner recorded for settlement
  });

  it('a non-racer cannot post a result to a paid job', () => {
    const board = new JobBoard();
    board.submit(paidJob('r1', 1000));
    board.claim('r1', 'A');
    expect(board.postResult('r1', 'stranger', {}).code).toBe('NOT_RACING');
  });

  it('free jobs keep exclusive-claim work-sharing (not a race)', () => {
    const board = new JobBoard({ claimCooldownMs: 0 });
    board.submit({ id: 'free', type: 'cascade-task', payload: { cascadeTask: { kind: 'llm', segment: 'x' } } });
    expect(board.claim('free', 'A').job.id).toBe('free');
    expect(board.claim('free', 'B').error).toMatch(/already claimed/);
  });
});
