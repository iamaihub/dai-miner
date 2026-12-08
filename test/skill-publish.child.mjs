/**
 * Phase 6. Publish stores a skill on the receiving node.
 * The receiving node runs it only after its own switch is on.
 * A coded skill is not gossiped until the audit verdict is safe.
 * A skill-staked fixture does not mint a balance.
 */
import assert from 'node:assert/strict';
import os from 'node:os';

const home = process.env.HOME || '';
if (!home || home.startsWith('/home/bo') || os.homedir() !== home) {
  console.error(`refusing to start: HOME=${home} homedir=${os.homedir()}`);
  process.exit(2);
}
if (!process.env.BRAIN_DATA_DIR || process.env.BRAIN_DATA_DIR.startsWith('/home/bo')) {
  console.error(`refusing to start: BRAIN_DATA_DIR=${process.env.BRAIN_DATA_DIR}`);
  process.exit(2);
}

const { DAIMinerNode } = await import('../src/miner-node.js');
const { skillsManager } = await import('../src/skills/manager.js');
const { Wallet } = await import('../src/wallet/wallet.js');
const { SKILL_PROPOSE_FEE_UDAI, SKILL_PROPOSE_FEE_DAI } = await import('../src/rewards/reward.js');

let miner;
let code = 0;
try {
  miner = new DAIMinerNode({
    wallet: 'placeholder',
    computeEnabled: false,
    inferenceMode: 'cpu',
    bootnodes: ['http://127.0.0.1:9'],
    meilisearch: { enabled: false, mandatory: false },
    mcpCatalog: { plannerEnabled: false, enabled: false },
  });
  if (!miner._pendingTransitionsPath.startsWith(`${home}/`)) {
    console.error(`pending path escaped the temp home: ${miner._pendingTransitionsPath}`);
    process.exit(3);
  }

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

  const published = [];
  miner.gossip.publish = (type, payload) => {
    published.push({ type, payload });
    return Promise.resolve();
  };
  miner._processJobInBackground = async () => {};

  const requester = Wallet.generate();
  miner.walletManager.credit(requester.address, SKILL_PROPOSE_FEE_UDAI * 5);

  async function post(pathname, body) {
    const res = await fetch(base + pathname, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    return { status: res.status, data };
  }

  const knowledge = await post('/api/skills/propose', {
    manifest: { id: 'phase6_widgets', version: '1.0.0', description: 'widget prices' },
    context: 'Widgets cost 3 doubloons.',
    requesterAddress: requester.address,
  });
  assert.equal(knowledge.status, 200);
  assert.equal(knowledge.data.ok, true);
  assert.equal(knowledge.data.private, false);

  const gossiped = published.find(p => p.type === 'skill-proposed' && p.payload?.manifest?.id === 'phase6_widgets');
  assert.ok(gossiped, 'knowledge skill is gossiped immediately');
  assert.equal(published.some(p => p.type === 'skill-graduated'), false);

  const peer = Object.create(DAIMinerNode.prototype);
  peer._skillPrefs = new Set();
  peer._explicitDisabled = new Set();
  peer.config = { wallet: 'dai-peer', model: 'm' };
  peer.jobResults = new Map();
  peer.jobQueue = { completed: new Set(), markCompleted(id) { this.completed.add(id); } };
  peer.pendingBrainTransitions = [];
  peer._gossipedJobTransitions = new Set();
  peer.escrow = new Map();
  peer.gossip = { publish() { return Promise.resolve(); } };
  peer._relayToPeerForSkill = async () => null;
  let chats = 0;
  peer._llmChat = async (messages) => {
    chats += 1;
    assert.match(messages[0].content, /doubloons/);
    return 'Widgets cost 3 doubloons.';
  };

  await peer.processStateTransition({ ...gossiped.payload, type: 'skill-proposed' });
  const listed = skillsManager.getAllSkills().find(s => s.id === 'phase6_widgets');
  assert.equal(listed.status, 'active');
  assert.match(skillsManager.getSkill('phase6_widgets').context, /doubloons/);
  assert.equal(peer.isSkillEnabled('phase6_widgets'), false);
  assert.equal(miner.isSkillEnabled('phase6_widgets'), false);

  const job = {
    id: 'job-widgets',
    type: 'skill',
    skillId: 'phase6_widgets',
    payload: { message: 'how much do widgets cost?' },
  };
  peer.jobResults.set(job.id, { id: job.id, status: 'computing', job });
  await peer.computeAndSubmitJob(job);
  assert.equal(peer.jobResults.get(job.id).status, 'ignored');
  assert.equal(chats, 0);

  peer._skillPrefs.add('phase6_widgets');
  assert.equal(peer.isSkillEnabled('phase6_widgets'), true);
  peer.jobResults.set(job.id, { id: job.id, status: 'computing', job });
  await peer.computeAndSubmitJob(job);
  const ran = peer.jobResults.get(job.id);
  assert.equal(ran.status, 'done');
  assert.equal(chats, 1);
  assert.match(String(ran.result.profile.skillOutput), /doubloons/);

  published.length = 0;
  const coded = await post('/api/skills/propose', {
    manifest: { id: 'phase6_coded', version: '1.0.0', description: 'returns ok' },
    code: 'exports.run = async () => ({ ok: true })',
    requesterAddress: requester.address,
  });
  assert.equal(coded.data.pending, true);
  assert.ok(published.some(p => p.type === 'new-job' && p.payload?.skillId === 'code_audit'));
  assert.equal(published.some(p => p.type === 'skill-proposed'), false);
  assert.equal(skillsManager.getSkill('phase6_coded'), null);

  await miner._applySkillAuditResult({
    jobId: coded.data.jobId,
    skillId: 'phase6_coded',
    safe: false,
    reason: 'stub reject',
    issues: ['stub'],
  }, null);
  assert.equal(skillsManager.getSkill('phase6_coded'), null);
  assert.equal(published.some(p => p.type === 'skill-proposed'), false);

  const codedPass = await post('/api/skills/propose', {
    manifest: { id: 'phase6_coded', version: '1.0.0', description: 'returns ok' },
    code: 'exports.run = async () => ({ ok: true })',
    requesterAddress: requester.address,
  });
  await miner._applySkillAuditResult({
    jobId: codedPass.data.jobId,
    skillId: 'phase6_coded',
    safe: true,
    reason: 'stub pass',
    issues: [],
  }, null);
  assert.equal(skillsManager.getSkill('phase6_coded').status, 'active');
  assert.ok(published.some(p => p.type === 'skill-proposed' && p.payload?.manifest?.id === 'phase6_coded'));
  assert.equal(miner.pendingBrainTransitions.some(t => t.type === 'skill-graduated'), false);

  const audit = await skillsManager.runSkill('code_audit', {
    manifest: { id: 'phase6_coded', description: 'returns ok', allowedEndpoints: ['*'] },
    code: 'exports.run = async () => { eval("1"); return { ok: true }; }',
    context: '',
  }, { walletApiPort: 1, model: 'none' });
  assert.equal(audit.output.safe, false);
  assert.match(audit.output.issues.join(' '), /eval/i);

  const walletBal = miner.walletManager.getBalance(miner.config.wallet);
  const vault = miner.SKILL_STAKE_VAULT;
  const vaultBal = vault ? miner.walletManager.getBalance(vault) : 0;
  const reqBal = miner.walletManager.getBalance(requester.address);
  for (const action of ['stake', 'unstake']) {
    const res = await fetch(`${base}/api/skills/phase6_widgets/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount: 10 }),
    });
    const data = await res.json();
    assert.equal(res.status, 410);
    assert.match(data.error, /graduation/i);
  }
  assert.equal(miner.walletManager.getBalance(miner.config.wallet), walletBal);
  if (vault) assert.equal(miner.walletManager.getBalance(vault), vaultBal);

  const amount = 10 * SKILL_PROPOSE_FEE_UDAI;
  const txHash = 'fixture-stake-phase6';
  const stakeMsg = JSON.stringify({ skillId: 'phase6_widgets', stakerAddress: requester.address, amount, txHash });
  await miner.processStateTransition({
    type: 'skill-staked',
    skillId: 'phase6_widgets',
    staker: requester.address,
    amount,
    txHash,
    signature: requester.sign(stakeMsg),
    signingPublicKey: requester.signingPublicKey,
  });
  await miner.processStateTransition({ type: 'skill-graduated', skillId: 'phase6_widgets' });
  assert.equal(miner.walletManager.getBalance(requester.address), reqBal);
  if (vault) assert.equal(miner.walletManager.getBalance(vault), vaultBal);
  assert.equal(miner.pendingBrainTransitions.some(t => t.type === 'skill-graduated'), false);

  const list = await (await fetch(`${base}/api/skills`)).json();
  assert.equal(list.economics.proposeFeeDai, SKILL_PROPOSE_FEE_DAI);
  assert.equal(list.economics.graduationThresholdDai, undefined);
  assert.equal(list.skills.find(s => s.id === 'phase6_widgets').enabled, false);

  console.log(`PASS skill-publish home=${home}`);
} catch (err) {
  console.error(err);
  code = 1;
} finally {
  try { miner?.walletApiServer?.close(); } catch { /* already closed */ }
  skillsManager._skills.delete('phase6_widgets');
  skillsManager._skills.delete('phase6_coded');
  process.exit(code);
}
