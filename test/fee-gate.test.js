import { describe, it, expect, beforeEach } from 'vitest';
import { JobBoard } from '../src/jobs/job-board.js';
import { computeBoardJobPaymentHash } from '../src/jobs/board-payment.js';
import { Wallet } from '../src/wallet/wallet.js';

/**
 * Fee gate: compute jobs, including an identity scan, must carry a signed
 * payment proof. A cascade-task is the only unpaid board job. The same gate
 * runs on the miner's /job endpoint (unpaid → HTTP 402) and on the bootnode
 * job board (tested here).
 */
describe('fee gate — paid vs unpaid compute jobs', () => {
  let board;
  beforeEach(() => { board = new JobBoard(); });

  it('rejects an UNPAID skill/compute job', () => {
    const skill = board.submit({ type: 'skill', skillId: 'web_search', payload: { query: 'x' } });
    expect(skill.error).toMatch(/require a signed paymentTx/);
    expect(skill.code).toBe('PAYMENT_PROOF_REQUIRED');
    expect(skill.jobId).toBeUndefined();

    // a payment shape but no budget is still rejected
    const noBudget = board.submit({
      type: 'compute', model: 'qwen3', requesterAddress: 'daireq',
      paymentTx: { txHash: 'h', signature: 's', nonce: 0 }, maxBudget: 0,
    });
    expect(noBudget.error).toMatch(/maxBudget > 0/);

    const unpaidScan = board.submit({ type: 'verdict', payload: { address: '0x0000000000000000000000000000000000000001' } });
    expect(unpaidScan.code).toBe('PAYMENT_PROOF_REQUIRED');
    expect(unpaidScan.jobId).toBeUndefined();
    expect(board.submit({ type: 'verdict' }).code).toBe('BAD_IDENTITY_JOB');
    expect(board.submit({ type: 'cascade-task', payload: { cascadeTask: { kind: 'llm' } } }).jobId).toBeTruthy();
    expect(board.stats()).toMatchObject({ open: 1 });
  });

  it('accepts a PAID skill/compute job whose payment proof verifies', async () => {
    const requester = Wallet.generate();
    const jobId = 'paid-skill-1';
    const amount = 5_000_000;     // μDAI budget
    const nonce = 0;

    // Client builds the exact proof the proposer will later verify + settle.
    const txHash = computeBoardJobPaymentHash({ jobId, requesterAddress: requester.address, amount, nonce });
    const signed = requester.signHybrid(txHash);
    const signature = signed.signature;

    const r = board.submit({
      id: jobId, type: 'skill', skillId: 'web_search', payload: { query: 'x' },
      requesterAddress: requester.address, maxBudget: amount,
      signingPublicKey: requester.signingPublicKey,
      paymentTx: {
        txHash, signature, nonce, signingPublicKey: requester.signingPublicKey,
        mldsaPublicKey: signed.mldsaPublicKey, mldsaSignature: signed.mldsaSignature,
      },
    });
    expect(r.error).toBeUndefined();
    expect(r.jobId).toBe(jobId);
    expect(board.stats()).toMatchObject({ open: 1 });

    // The carried payment proof must verify against the requester's key — this is
    // exactly what the proposer's _settleBoardFeeJob checks before paying the worker.
    const expected = computeBoardJobPaymentHash({ jobId, requesterAddress: requester.address, amount, nonce });
    expect(txHash).toBe(expected);
    expect(Wallet.verifySignature(requester.signingPublicKey, expected, signature)).toBe(true);

    // A tampered amount must NOT verify (can't pay less than pledged).
    const forged = computeBoardJobPaymentHash({ jobId, requesterAddress: requester.address, amount: 1, nonce });
    expect(Wallet.verifySignature(requester.signingPublicKey, forged, signature)).toBe(false);
  });
});
