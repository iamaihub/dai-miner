import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { JobBoard, RACE_REPLICAS } from '../src/jobs/job-board.js';
import { Wallet } from '../src/wallet/wallet.js';
import { computeBoardJobPaymentHash } from '../src/jobs/board-payment.js';
import { selectHardwareRow } from '../src/compute/hardware-row.js';
import { slotCapFor, reputationHundredths } from '../src/consensus/reputation.js';

const { chatCalls } = vi.hoisted(() => ({ chatCalls: [] }));

vi.mock('os', async () => {
  const actual = await vi.importActual('os');
  const fs = await vi.importActual('fs');
  const path = await vi.importActual('path');
  if (!process.env.DAI_HW_TEST_HOME) {
    process.env.DAI_HW_TEST_HOME = fs.mkdtempSync(path.join(actual.tmpdir(), 'dai-hw-'));
  }
  return { ...actual, homedir: () => process.env.DAI_HW_TEST_HOME };
});

vi.mock('../src/compute/dai-adapter.js', () => ({
  computeVerdictWithExistingDai: async () => ({ verdict: 'HUMAN', methodsHash: 'stub-methods', actualTokens: 1, signalsUsed: ['stub'] }),
}));

vi.mock('../src/compute/adapters/real-dai.js', () => ({
  getBrain: async () => null,
  getBrainDataDir: () => null,
  getQvacModels: async () => ({
    ENABLED: true,
    estimateMessagesTokens: () => 8,
    chat: async (_m, opts = {}) => {
      chatCalls.push(opts.maxTokens ?? null);
      return 'stub-reply';
    },
    status: () => ({ ctx_size: '16384', parallel: '4' }),
  }),
}));

function paidJob(id, maxBudget = 5000) {
  const w = Wallet.generate();
  const nonce = 0;
  const txHash = computeBoardJobPaymentHash({ jobId: id, requesterAddress: w.address, amount: maxBudget, nonce });
  return {
    id, type: 'compute', model: 'm',
    requesterAddress: w.address, maxBudget, signingPublicKey: w.signingPublicKey,
    paymentTx: (() => {
      const signed = w.signHybrid(txHash);
      return {
        txHash, signature: signed.signature, nonce, signingPublicKey: w.signingPublicKey,
        mldsaPublicKey: signed.mldsaPublicKey, mldsaSignature: signed.mldsaSignature,
      };
    })(),
  };
}

describe('hardware row', () => {
  it('selects the 16k parallel-4 GPU row from 24 GB of VRAM', () => {
    expect(selectHardwareRow({ vramMb: 24576 })).toEqual({
      device: 'gpu', gpu_layers: '99', ctx_size: '16384', parallel: '4',
    });
  });

  it('selects the 2048 parallel-1 CPU row when the machine has 4 GB and no GPU', () => {
    expect(selectHardwareRow({ totalMemMb: 4096 })).toEqual({
      device: 'cpu', gpu_layers: '0', ctx_size: '2048', parallel: '1',
    });
  });

  it('keeps a reputation stub of 100 from shrinking the hardware parallel', () => {
    expect(reputationHundredths('anyone')).toBe(100);
    expect(slotCapFor('anyone', 4, true, () => 100)).toBe(4);
    expect(slotCapFor('anyone', 4, false, () => 100)).toBe(1);
  });
});

describe('job race slots', () => {
  it('rejects a worker that already holds parallel claims with WORKER_BUSY', () => {
    const parallel = 4;
    const board = new JobBoard({
      claimCooldownMs: 0,
      maxInflightPerWorker: parallel,
      hasSettledJob: () => true,
      reputationOf: () => 100,
    });
    for (let i = 0; i < parallel; i++) {
      board.submit(paidJob(`slot-${i}`, 1000 + i));
      expect(board.claim(`slot-${i}`, 'veteran').job.id).toBe(`slot-${i}`);
    }
    board.submit(paidJob('overflow', 9000));
    expect(board.claim('overflow', 'veteran').code).toBe('WORKER_BUSY');
  });

  it('accepts the second claimant and rejects the third as RACE_FULL', () => {
    expect(RACE_REPLICAS).toBe(2);
    const board = new JobBoard({ claimCooldownMs: 0, maxInflightPerWorker: 4, hasSettledJob: () => true });
    board.submit(paidJob('race', 5000));
    expect(board.claim('race', 'primary').job.id).toBe('race');
    expect(board.claim('race', 'spare').job.id).toBe('race');
    expect(board.claim('race', 'third').code).toBe('RACE_FULL');
  });

  it('settles the first result and does not add a second job-settled for the spare', () => {
    const board = new JobBoard({ claimCooldownMs: 0, raceReplicas: 2, hasSettledJob: () => true });
    board.submit(paidJob('once', 5000));
    board.claim('once', 'primary');
    board.claim('once', 'spare');
    expect(board.postResult('once', 'primary', { tokensUsed: 100 })).toEqual({ ok: true });
    const settled = board.transitions.filter(t => t.type === 'job-settled' && t.jobId === 'once');
    expect(settled).toHaveLength(1);
    expect(settled[0].minerAddress).toBe('primary');
    expect(settled[0].actualFee).toBeGreaterThan(0);
    expect(board.postResult('once', 'spare', { tokensUsed: 80 }).error).toMatch(/already submitted/);
    expect(board.transitions.filter(t => t.type === 'job-settled' && t.jobId === 'once')).toHaveLength(1);
  });

  it('lets a new address hold one claim', () => {
    const board = new JobBoard({ claimCooldownMs: 0, maxInflightPerWorker: 4 });
    board.submit(paidJob('first', 1000));
    board.submit(paidJob('second', 1000));
    expect(board.claim('first', 'new').job.id).toBe('first');
    expect(board.claim('second', 'new').code).toBe('WORKER_BUSY');
  });
});

describe('status JSON', () => {
  let miner;

  beforeAll(async () => {
    const os = await import('os');
    if (!String(os.homedir()).includes('dai-hw-')) {
      throw new Error(`os.homedir is ${os.homedir()}; refusing to start a miner outside the temp home`);
    }
    const { DAIMinerNode } = await import('../src/miner-node.js');
    miner = new DAIMinerNode({
      wallet: 'placeholder',
      computeEnabled: false,
      bootnodes: ['http://127.0.0.1:9'],
      meilisearch: { enabled: false, mandatory: false },
      hardwareReport: { vramMb: 24576 },
    });
  }, 60000);

  afterAll(() => {
    chatCalls.length = 0;
  });

  it('shows the chosen ctx_size and parallel', () => {
    expect(miner.getStatus()).toMatchObject({ ctx_size: '16384', parallel: '4' });
  });
});
