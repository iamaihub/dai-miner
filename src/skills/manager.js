/**
 * SkillsManager — stores a skill's bytes once it is published.
 *   skill-proposed → active (the bytes are on this node)
 *   skill-deprecated → deprecated
 *
 * Whether this node runs the skill is DAIMinerNode.isSkillEnabled, not a
 * field on the gossip. A skill-graduated transition is ignored.
 */

import crypto from 'crypto';
import { Worker } from 'worker_threads';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SKILL_RUNNER = path.join(__dirname, 'sandbox', 'skill-runner.js');
const SKILL_TIMEOUT_MS  = 15_000;
const TOKENS_PER_FETCH  = 50;   // per outbound API call
const TOKENS_PER_100MS  = 5;    // compute time cost
const TOKENS_BASE       = 10;   // minimum per skill execution

/** The metering constants above, for the fee estimator (which must not re-derive them). */
export const SKILL_TOKEN_COSTS = Object.freeze({
  BASE: TOKENS_BASE, PER_FETCH: TOKENS_PER_FETCH, PER_100MS: TOKENS_PER_100MS, TIMEOUT_MS: SKILL_TIMEOUT_MS,
});

export class SkillsManager {
  constructor() {
    // skillId → { manifest, code, context, status, proposedAt, txHash }
    this._skills = new Map();
  }

  // ── Block processing ──────────────────────────────────────────────────────

  // Called from processStateTransition for skill-related transitions
  processTransition(transition) {
    if (transition.type === 'skill-proposed') {
      const { manifest, code, context, authorSignature, proposerAddress, txHash } = transition;
      if (!manifest?.id) return;
      const networkSourced = !!transition.networkSourced;
      const codeHash    = code    ? crypto.createHash('sha256').update(code).digest('hex')    : null;
      const contextHash = context ? crypto.createHash('sha256').update(context).digest('hex') : null;
      this._skills.set(manifest.id, {
        manifest: { ...manifest, codeHash, contextHash },
        code: code || null,
        context: context || null,
        status: 'active',
        private: false,
        networkSourced,
        proposedAt: Date.now(),
        proposerAddress: proposerAddress || null,
        txHash,
        authorSignature,
      });
      console.log(`[SkillsManager] Skill proposed: ${manifest.id} v${manifest.version}`);
    } else if (transition.type === 'skill-graduated') {
      // No stake can turn a skill on. A fixture that still carries this type is ignored.
    } else if (transition.type === 'skill-deprecated') {
      const skill = this._skills.get(transition.skillId);
      if (skill) { skill.status = 'deprecated'; console.log(`[SkillsManager] Skill deprecated: ${transition.skillId}`); }
    }
  }

  // ── Private skill helpers ─────────────────────────────────────────────────

  addPrivateSkill(manifest, code, context) {
    if (!manifest?.id) return;
    const codeHash    = code    ? crypto.createHash('sha256').update(code).digest('hex')    : null;
    const contextHash = context ? crypto.createHash('sha256').update(context).digest('hex') : null;
    this._skills.set(manifest.id, {
      manifest: { ...manifest, codeHash, contextHash },
      code: code || null,
      context: context || null,
      status: 'proposed',
      private: true,
      networkSourced: false,
      trusted: true,
      executable: true,
      proposedAt: Date.now(),
      txHash: null,
      authorSignature: null,
    });
    console.log(`[SkillsManager] Private skill stored: ${manifest.id}`);
  }

  // Marks a private skill as public and returns the transition to broadcast.
  publishSkill(skillId) {
    const skill = this._skills.get(skillId);
    if (!skill) throw new Error(`Skill ${skillId} not found`);
    if (!skill.private) throw new Error(`Skill ${skillId} is already public`);
    const txHash = `skill-${skillId}-${Date.now()}`;
    skill.private = false;
    skill.txHash = txHash;
    return {
      type: 'skill-proposed',
      manifest: skill.manifest,
      code: skill.code,
      context: skill.context,
      authorSignature: skill.authorSignature,
      txHash,
    };
  }

  // ── Queries ───────────────────────────────────────────────────────────────

  getActiveSkills() {
    return [...this._skills.values()].filter(s => s.status === 'active').map(s => s.manifest);
  }

  getProposedSkills() {
    return [...this._skills.values()].filter(s => s.status === 'proposed').map(s => s.manifest);
  }

  getAllSkills() {
    return [...this._skills.values()].map(s => ({ ...s.manifest, status: s.status, private: s.private || false, context: s.context || null, hasCode: !!s.code }));
  }

  getSkill(skillId) {
    if (skillId === 'poh_identity') skillId = 'dai_identity';
    return this._skills.get(skillId) || null;
  }

  // ── Sandboxed execution ───────────────────────────────────────────────────

  async runSkill(skillId, input, config, maxBudget = 0) {
    if (skillId === 'poh_identity') skillId = 'dai_identity';
    const skill = this._skills.get(skillId);
    if (!skill || !skill.code) throw new Error(`Skill ${skillId} not found or has no run.js`);

    const lang = String(skill.manifest.language || 'javascript').toLowerCase();
    if (lang !== 'javascript' && lang !== 'js') {
      const { runExec, EXEC_LANGS } = await import('../jobs/exec-runner.js');
      if (!EXEC_LANGS.includes(lang)) throw new Error(`Skill ${skillId} language ${lang} is not supported`);
      const entries = {
        node: 'main.js', python: 'main.py', csharp: 'main.cs', c: 'main.c',
        cpp: 'main.cpp', rust: 'main.rs', go: 'main.go', wasm: 'main.wasm',
      };
      const entry = entries[lang];
      const ran = await runExec({
        exec: {
          lang,
          entry,
          files: [{ name: entry, content: skill.code }],
          ...(skill.manifest.imageDigest ? { imageDigest: skill.manifest.imageDigest } : {}),
        },
        channel: config?.channel || null,
        channelId: config?.channelId || null,
        allowances: config?.allowances,
        allowance: config?.allowance,
      });
      if (!ran.ok) throw new Error(ran.error || 'exec failed');
      return { output: ran.output, tokensUsed: TOKENS_BASE, computeMs: ran.steps?.reduce((s, step) => s + (step.ms || 0), 0) || 0 };
    }

    if (maxBudget > 0) {
      const estimatedCost = (skill.manifest.allowedEndpoints?.length || 1) * 10;
      if (estimatedCost > maxBudget) {
        throw new Error(`Skill cost estimate (${estimatedCost}) exceeds job budget (${maxBudget})`);
      }
    }

    return new Promise((resolve, reject) => {
      const worker = new Worker(SKILL_RUNNER, {
        workerData: {
          code: skill.code,
          input,
          config,
          maxBudget,
          allowedEndpoints: skill.manifest.allowedEndpoints || [],
        },
      });
      const timer = setTimeout(() => {
        worker.terminate();
        reject(new Error(`Skill ${skillId} timed out after ${SKILL_TIMEOUT_MS}ms`));
      }, SKILL_TIMEOUT_MS);
      worker.on('message', msg => {
        clearTimeout(timer);
        if (msg?.__error) {
          reject(new Error(msg.__error));
        } else if (msg?.meta !== undefined) {
          // New format: { result, meta: { fetchCalls, computeMs } }
          const { fetchCalls = 0, computeMs = 0 } = msg.meta;
          const tokensUsed = Math.max(
            TOKENS_BASE,
            fetchCalls * TOKENS_PER_FETCH + Math.ceil(computeMs / 100) * TOKENS_PER_100MS,
          );
          resolve({ output: msg.result, tokensUsed, computeMs });
        } else {
          // Legacy format (plain result, no meta)
          resolve({ output: msg, tokensUsed: TOKENS_BASE, computeMs: 0 });
        }
      });
      worker.on('error', err => { clearTimeout(timer); reject(err); });
    });
  }
}

// Singleton
export const skillsManager = new SkillsManager();
