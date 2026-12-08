/**
 * Phase 5 feedback checks in a fresh process.
 * The parent sets HOME to a temp directory before this file starts, so the
 * miner module binds that home on first import. Vitest workers reuse a module
 * cache, and a mocked os in the test file does not rebind an already loaded miner.
 */
import assert from 'node:assert/strict';
import os from 'node:os';
import crypto from 'node:crypto';

const home = process.env.HOME || '';
if (!home || home.startsWith('/home/bo') || os.homedir() !== home) {
  console.error(`refusing to start: HOME=${home} homedir=${os.homedir()}`);
  process.exit(2);
}
if (!process.env.BRAIN_DATA_DIR || process.env.BRAIN_DATA_DIR.startsWith('/home/bo')) {
  console.error(`refusing to start: BRAIN_DATA_DIR=${process.env.BRAIN_DATA_DIR}`);
  process.exit(2);
}

const { feedbackSignBytes, penaltyForStars } = await import('../src/consensus/reputation.js');
const { DAIMinerNode } = await import('../src/miner-node.js');
const { Wallet } = await import('../src/wallet/wallet.js');

let miner;
let code = 0;
try {
miner = new DAIMinerNode({
  wallet: 'placeholder',
  computeEnabled: false,
  bootnodes: ['http://127.0.0.1:9'],
  meilisearch: { enabled: false, mandatory: false },
  mcpCatalog: { plannerEnabled: false, enabled: false },
});

if (!miner._pendingTransitionsPath.startsWith(`${home}/`)) {
  console.error(`pending path escaped the temp home: ${miner._pendingTransitionsPath}`);
  process.exit(3);
}

const requester = Wallet.generate();
await new Promise((resolve, reject) => {
  miner.startWalletApiServer(0);
  const httpServer = miner.walletApiServer;
  if (!httpServer) {
    reject(new Error('wallet API server did not start'));
    return;
  }
  if (httpServer.listening) { resolve(); return; }
  httpServer.once('listening', resolve);
  httpServer.once('error', reject);
});
const base = `http://127.0.0.1:${miner.walletApiServer.address().port}`;

function putJob(jobId, { stepId = 'skill:web_search' } = {}) {
  miner.jobResults.set(jobId, {
    id: jobId,
    status: 'done',
    job: { id: jobId, payload: { prompt: 'search' }, requesterAddress: requester.address },
    result: {
      minerWallet: 'dai-worker',
      verdict: 'COMPUTE_RESULT',
      profile: { computeOutput: 'the answer' },
    },
    receipt: {
      v: 1,
      lines: [{ id: stepId, kind: 'skill', ref: 'web_search', ok: true, ms: 10, tokensUsed: 4 }],
      contributions: [],
      tokensUsed: 4,
      fee: { spent: 0, cap: 0, currency: 'DAI' },
    },
  });
}

function signBody(jobId, stars, extra = {}) {
  const penalty = penaltyForStars(stars);
  const bytes = feedbackSignBytes({
    jobId,
    minerAddress: 'dai-worker',
    requesterAddress: requester.address,
    stars,
    penalty,
  });
  return {
    stars,
    comment: 'late',
    requesterAddress: requester.address,
    minerAddress: 'dai-worker',
    penalty,
    signature: requester.sign(bytes),
    signingPublicKey: requester.signingPublicKey,
    ...extra,
  };
}

async function post(jobId, body) {
  const res = await fetch(`${base}/api/jobs/${jobId}/feedback`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  return { status: res.status, json };
}

  const badId = `job-bad-step-${crypto.randomBytes(4).toString('hex')}`;
  putJob(badId);
  const before = miner.pendingBrainTransitions.length;
  const bad = await post(badId, signBody(badId, 2, { stepId: 'skill:missing' }));
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /stepId/);
  assert.equal(miner.pendingBrainTransitions.length, before);

  const plainId = `job-no-step-${crypto.randomBytes(4).toString('hex')}`;
  putJob(plainId);
  const plain = await post(plainId, signBody(plainId, 2));
  assert.equal(plain.status, 200);
  assert.equal(plain.json.penalty, 5);
  assert.equal(plain.json.reputationAfter, 95);
  assert.equal(plain.json.stepId, null);
  const plainSaved = miner.pendingBrainTransitions.find(t => t.type === 'job-feedback' && t.jobId === plainId);
  assert.equal(plainSaved.penalty, 5);
  assert.equal(plainSaved.reputationAfter, 95);
  assert.equal(plainSaved.stepId, undefined);

  const stepId = `job-step-${crypto.randomBytes(4).toString('hex')}`;
  putJob(stepId);
  const named = await post(stepId, signBody(stepId, 1, { stepId: 'skill:web_search' }));
  assert.equal(named.status, 200);
  assert.equal(named.json.penalty, 5);
  assert.equal(named.json.reputationAfter, 95);
  assert.equal(named.json.stepId, 'skill:web_search');
  const namedSaved = miner.pendingBrainTransitions.find(t => t.type === 'job-feedback' && t.jobId === stepId);
  assert.equal(namedSaved.stepId, 'skill:web_search');
  assert.equal(namedSaved.penalty, 5);

  console.log(`PASS receipt-feedback home=${os.homedir()} pending=${miner._pendingTransitionsPath}`);
} catch (err) {
  console.error(err && err.stack ? err.stack : err);
  code = 1;
} finally {
  if (miner?.walletApiServer) {
    await new Promise(r => miner.walletApiServer.close(r));
  }
  process.exit(code);
}
