/**
 * What kind of work a job is.
 *
 * An identity scan is paid compute with skillId dai_identity. The target has
 * to be an address or a web3 domain. Anything else that claims to be an
 * identity scan is a bad identity job: it is not rewritten into a free scan
 * and it is not run as ordinary chat.
 *
 * Every other job is compute. A skill is a subprocess of compute, not a
 * peer job type — skillId stays on the job, type is compute.
 *
 * Session jobs and program jobs are not compute. When those types exist,
 * return them before the assignment at the bottom of prepareJob, or they
 * will be executed as ordinary LLM jobs.
 */

// Wallet addresses the identity checker accepts (EVM, Solana, Bitcoin, Tron, TON, Stellar).
const ADDRESS_RE = /^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44}|(bc1|[13])[a-zA-HJ-NP-Z0-9]{25,87}|T[1-9A-HJ-NP-Za-km-z]{33}|(EQ|UQ|kQ|0Q)[a-zA-Z0-9_-]{46}|G[A-Z2-7]{55})$/;

// name.eth, assetux.bnb, foo.bar.eth. A single label is not a domain.
const DOMAIN_RE = /^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/i;

// poh_identity is the name of this scan. The builtin skill id is dai_identity.
const IDENTITY_SKILL_IDS = new Set(['dai_identity', 'poh_identity']);

export function canonicalSkillId(skillId) {
  if (skillId === 'poh_identity') return 'dai_identity';
  return skillId || null;
}

export function isIdentitySkill(skillId) {
  return IDENTITY_SKILL_IDS.has(skillId);
}

/** Address or web3 domain the identity scan can actually run on. */
export function scanTarget(job) {
  const raw = job?.payload?.address ?? job?.address ?? job?.payload?.domain ?? job?.payload?.name;
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  return s || null;
}

export function isAddressOrWeb3Domain(value) {
  if (typeof value !== 'string') return false;
  const s = value.trim();
  if (!s || s.length > 253) return false;
  return ADDRESS_RE.test(s) || DOMAIN_RE.test(s);
}

/** The caller asked for an identity scan (skill id or the old verdict type). */
export function isIdentityIntent(job) {
  if (!job || typeof job !== 'object') return false;
  if (job.type === 'cascade-task') return false;
  const skillId = job.skillId || job.payload?.skillId;
  if (isIdentitySkill(skillId)) return true;
  return job.type === 'verdict';
}

/**
 * True when this job is a dai_identity scan of an address or web3 domain.
 * The job type is compute. A prompt, a missing target, or any other skill
 * is not an identity scan.
 */
export function isIdentityScanJob(job) {
  if (!job || typeof job !== 'object') return false;
  if (job.type === 'cascade-task') return false;
  if (!isAddressOrWeb3Domain(scanTarget(job))) return false;
  const skillId = job.skillId || job.payload?.skillId;
  if (isIdentitySkill(skillId)) return true;
  return job.type === 'verdict';
}

export class BadIdentityJob extends Error {
  constructor(message = 'identity scan requires an address or a web3 domain') {
    super(message);
    this.name = 'BadIdentityJob';
    this.code = 'BAD_IDENTITY_JOB';
  }
}

/**
 * Canonical job for the board and the worker.
 * A valid identity scan becomes type 'compute' with skillId dai_identity.
 * An identity intent with no address or web3 domain throws BadIdentityJob.
 * Everything else that is not an internal cascade task becomes type 'compute'.
 * poh_identity is stored as dai_identity.
 */
export function prepareJob(job) {
  if (!job || typeof job !== 'object') return job;
  const next = { ...job };
  const skillId = canonicalSkillId(next.skillId || next.payload?.skillId || null);
  if (skillId) next.skillId = skillId;
  if (next.type === 'cascade-task') return next;
  // exec stays on the job. The worker runs it and does not send it through
  // the JS skill sandbox.
  if (next.exec && typeof next.exec === 'object') next.exec = { ...next.exec };

  if (isIdentityIntent(next)) {
    if (!isAddressOrWeb3Domain(scanTarget(next))) throw new BadIdentityJob();
    next.type = 'compute';
    next.skillId = 'dai_identity';
    return next;
  }

  if (next.type !== 'compute') next.type = 'compute';
  return next;
}

const PROGRAM_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Name a stored program on the prompt the cascade already matches.
 * An id that is not the program-id shape is ignored.
 * An id already present on a token boundary is left as the caller wrote it.
 */
export function withProgramId(prompt, programId) {
  const id = typeof programId === 'string' ? programId : '';
  if (!PROGRAM_ID_RE.test(id)) return prompt;
  const text = prompt == null ? '' : String(prompt);
  const boundary = new RegExp(`(?:^|[^a-z0-9-])${id}(?:[^a-z0-9-]|$)`);
  if (boundary.test(text.toLowerCase())) return prompt == null ? '' : prompt;
  if (!text) return id;
  return `${text}\n${id}`;
}
