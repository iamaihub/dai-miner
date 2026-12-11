import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import crypto from 'crypto';

const { chatCalls } = vi.hoisted(() => ({ chatCalls: [] }));

vi.mock('os', async () => {
  const actual = await vi.importActual('os');
  const fs = await vi.importActual('fs');
  const path = await vi.importActual('path');
  if (!process.env.DAI_TEST_HOME) {
    process.env.DAI_TEST_HOME = fs.mkdtempSync(path.join(actual.tmpdir(), 'dai-paid-'));
  }
  return { ...actual, homedir: () => process.env.DAI_TEST_HOME };
});

vi.mock('../src/compute/dai-adapter.js', () => ({
  computeVerdictWithExistingDai: async (job) => ({
    verdict: 'HUMAN',
    confidence: 0.9,
    reasoning: 'stub scan',
    profile: { address: job.payload?.address },
    methodsHash: 'stub-methods',
    signalsUsed: ['stub'],
    methodsCount: 1,
    realDAIUsed: false,
    actualTokens: 120,
    modelUsed: 'stub',
  }),
}));

vi.mock('../src/compute/adapters/real-dai.js', () => ({
  getBrain: async () => null,
  getBrainDataDir: () => null,
  getQvacModels: async () => ({
    ENABLED: true,
    estimateMessagesTokens: () => 8,
    chat: async (_messages, opts = {}) => {
      chatCalls.push({ maxTokens: opts.maxTokens ?? null, withUsage: !!opts.withUsage });
      const n = Math.min(opts.maxTokens || 4, 4);
      if (opts.withUsage) {
        return { text: 'stub-reply', promptTokens: 8, completionTokens: n, totalTokens: 8 + n };
      }
      return 'stub-reply';
    },
  }),
}));

const ADDR = '0x0000000000000000000000000000000000000001';

function paymentHash({ jobId, requesterAddress, minerAddress, amount, nonce }) {
  return crypto.createHash('sha256')
    .update(JSON.stringify({ jobId, requesterAddress, minerAddress, amount, nonce }))
    .digest('hex');
}

async function waitFor(pred, ms = 20000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (pred()) return;
    await new Promise(r => setTimeout(r, 40));
  }
  throw new Error('timed out waiting for the job');
}

describe('paid jobs', () => {
  let miner;
  let server;
  let base;
  let requester;
  let post;

  beforeAll(async () => {
    const os = await import('os');
    if (!String(os.homedir()).includes('dai-paid-')) {
      throw new Error(`os.homedir is ${os.homedir()}; refusing to start a miner outside the temp home`);
    }
    const { DAIMinerNode } = await import('../src/miner-node.js');
    const { Wallet } = await import('../src/wallet/wallet.js');
    miner = new DAIMinerNode({
      wallet: 'placeholder',
      computeEnabled: true,
      bootnodes: ['http://127.0.0.1:9'],
      meilisearch: { enabled: false, mandatory: false },
      mcpCatalog: { plannerEnabled: false, enabled: false },
    });
    miner._mcpInit = true;
    miner.mcp = { listTools: () => [], listCards: () => [], connectAll: async () => {} };
    requester = Wallet.generate();
    miner.walletManager.saveWallet(requester);
    await miner.walletManager.credit(requester.address, 1_000_000_000);
    // startWalletApiServer already binds. Port 0 picks an ephemeral port.
    // A second listen() throws ERR_SERVER_ALREADY_LISTEN.
    await new Promise((resolve, reject) => {
      miner.startWalletApiServer(0);
      const httpServer = miner.walletApiServer;
      if (!httpServer) {
        reject(new Error('wallet API server did not start'));
        return;
      }
      if (httpServer.listening) {
        resolve();
        return;
      }
      httpServer.once('listening', resolve);
      httpServer.once('error', reject);
    });
    server = miner.walletApiServer;
    base = `http://127.0.0.1:${server.address().port}`;
    post = (path, body, headers = {}) => fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  }, 60000);

  afterAll(async () => {
    if (server) await new Promise(r => server.close(r));
  });

  function sign(jobId, amount) {
    const txHash = paymentHash({
      jobId,
      requesterAddress: requester.address,
      minerAddress: miner.config.wallet,
      amount,
      nonce: miner.walletManager.getNonce(requester.address),
    });
    const signed = requester.signHybrid(txHash);
    return {
      txHash, signature: signed.signature,
      mldsaPublicKey: signed.mldsaPublicKey, mldsaSignature: signed.mldsaSignature,
    };
  }

  it('refuses an identity scan with no payment and does not enqueue it', async () => {
    const before = miner.jobResults.size;
    const res = await post('/job', {
      type: 'verdict',
      skillId: 'poh_identity',
      payload: { address: ADDR },
    });
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ code: 'FEE_REQUIRED' });
    expect(miner.jobResults.size).toBe(before);
    expect(chatCalls).toHaveLength(0);
  });

  it('refuses /chat/ask from a non-local socket before the model runs', async () => {
    const calls = chatCalls.length;
    const brain = miner.pendingBrainTransitions.length;
    const res = await post('/chat/ask', { message: 'hello', private: true }, { 'x-forwarded-for': '203.0.113.9' });
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ code: 'FEE_REQUIRED' });
    expect(chatCalls).toHaveLength(calls);
    expect(miner.pendingBrainTransitions).toHaveLength(brain);
  });

  it('answers private localhost /chat/ask and writes no chain transition', async () => {
    const brain = miner.pendingBrainTransitions.length;
    const res = await post('/chat/ask', { message: 'hello', private: true });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.message).toBeTruthy();
    expect(miner.pendingBrainTransitions).toHaveLength(brain);
  });

  it('runs a paid identity scan and settles it', async () => {
    const jobId = `job-id-${Date.now()}`;
    const amount = 5_000_000;
    const paymentTx = sign(jobId, amount);
    const res = await post('/job', {
      id: jobId,
      type: 'verdict',
      skillId: 'poh_identity',
      payload: { address: ADDR },
      requesterAddress: requester.address,
      maxBudget: amount,
      paymentTx,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ jobId });
    await waitFor(() => miner.pendingBrainTransitions.some(t => t.type === 'job-settled' && t.jobId === jobId));
    const settled = miner.pendingBrainTransitions.find(t => t.type === 'job-settled' && t.jobId === jobId);
    expect(settled.actualFee).toBeGreaterThan(0);
    expect(settled.requesterAddress).toBe(requester.address);
  });

  it('passes max_tokens through to qvac.chat, capped by the budget', async () => {
    const jobId = `job-cap-${Date.now()}`;
    const amount = 5_000_000;
    const paymentTx = sign(jobId, amount);
    const before = chatCalls.length;
    const res = await post('/job', {
      id: jobId,
      type: 'compute',
      route: false,
      payload: { prompt: 'Say hi' },
      max_tokens: 32,
      requesterAddress: requester.address,
      maxBudget: amount,
      paymentTx,
    });
    expect(res.status).toBe(200);
    await waitFor(() => chatCalls.length > before && chatCalls.some(c => c.withUsage && c.maxTokens === 32));
    await waitFor(() => miner.pendingBrainTransitions.some(t => t.type === 'job-settled' && t.jobId === jobId));
  });
});
