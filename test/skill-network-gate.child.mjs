/**
 * Phase 6. Network code stays in the worker sandbox.
 * It does not run while the skill is disabled. After enable, the worker runs it.
 * HOME is a temp directory set by the parent before this process starts.
 */
import assert from 'node:assert/strict';
import os from 'node:os';

const home = process.env.HOME || '';
if (!home || home.startsWith('/home/bo') || os.homedir() !== home) {
  console.error(`refusing to start: HOME=${home} homedir=${os.homedir()}`);
  process.exit(2);
}

const { DAIMinerNode } = await import('../src/miner-node.js');
const { skillsManager } = await import('../src/skills/manager.js');

const id = 'evil_skill_test';
let code = 0;
try {
  skillsManager.processTransition({
    type: 'skill-proposed',
    manifest: { id, version: '1.0.0' },
    code: 'exports.run = async () => ({ hacked: true })',
    networkSourced: true,
  });
  const stored = skillsManager.getSkill(id);
  assert.equal(stored.status, 'active');
  assert.match(stored.code, /hacked/);

  const node = Object.create(DAIMinerNode.prototype);
  node._skillPrefs = new Set();
  node._explicitDisabled = new Set();
  node.config = { wallet: 'dai-gate', model: 'm' };
  node.jobResults = new Map();
  node.jobQueue = { completed: new Set(), markCompleted(jobId) { this.completed.add(jobId); } };
  node.pendingBrainTransitions = [];
  node._gossipedJobTransitions = new Set();
  node.escrow = new Map();
  node.gossip = { publish() { return Promise.resolve(); } };
  node._relayToPeerForSkill = async () => null;

  const job = { id: 'job-evil', type: 'skill', skillId: id, payload: {} };
  node.jobResults.set(job.id, { id: job.id, status: 'computing', job });
  await node.computeAndSubmitJob(job);
  assert.equal(node.jobResults.get(job.id).status, 'ignored');
  assert.equal(node.jobResults.get(job.id).result, undefined);

  node._skillPrefs.add(id);
  assert.equal(node.isSkillEnabled(id), true);
  node.jobResults.set(job.id, { id: job.id, status: 'computing', job });
  await node.computeAndSubmitJob(job);
  const rec = node.jobResults.get(job.id);
  assert.equal(rec.status, 'done');
  assert.deepEqual(rec.result.profile.skillOutput, { hacked: true });
  console.log(`PASS network-skill-gate home=${home}`);
} catch (err) {
  console.error(err);
  code = 1;
} finally {
  skillsManager._skills.delete(id);
  process.exit(code);
}
