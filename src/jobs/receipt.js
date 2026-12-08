/**
 * What a job actually ran. This is not the /api/estimate quote (`breakdown`).
 * It lives on the job record beside the profile and is returned by the result
 * API. It is not part of the block hash. The chain does not store the text.
 */

import { AGGREGATOR_BLOCK_MAX_CHARS } from '../ai/task-cascade.js';

export const RECEIPT_MAX_LINES = 50;
/** Same order of magnitude as the aggregator block cap. */
export const RECEIPT_PREVIEW_CHARS = AGGREGATOR_BLOCK_MAX_CHARS;

export function previewText(value) {
  if (value == null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return String(text).slice(0, RECEIPT_PREVIEW_CHARS);
}

function browserActions(result) {
  let output = result?.output;
  if (typeof output === 'string') {
    try { output = JSON.parse(output); } catch { return null; }
  }
  if (!output || !Array.isArray(output.actions) || output.actions.length === 0) return null;
  const tool = result.tool || output.tool;
  const server = result.server || output.server;
  if (tool !== 'browse' && server !== 'browser-use' && result.kind !== 'browser') return null;
  return output.actions;
}

function lineFromResult(result, index) {
  const skillId = result?.skillId || null;
  const id = result?.id || (skillId ? `skill:${skillId}` : `step:${index}`);
  const kind = result?.kind || (skillId ? 'skill' : 'step');
  const ref = skillId || result?.tool || result?.ref || result?.server || id;
  const line = {
    id: String(id),
    kind: String(kind),
    ref: String(ref),
    ok: result?.ok !== false,
    ms: Math.max(0, Math.floor(Number(result?.ms) || 0)),
  };
  if (result?.tokensUsed != null && Number.isFinite(Number(result.tokensUsed))) {
    line.tokensUsed = Math.max(0, Math.floor(Number(result.tokensUsed)));
  }
  if (line.ok) {
    const output = previewText(result?.output);
    if (output) line.output = output;
  } else if (result?.error) {
    line.error = previewText(result.error);
  }
  return line;
}

function feeOf(fee) {
  return {
    spent: Math.max(0, Math.floor(Number(fee?.spent) || 0)),
    cap: Math.max(0, Math.floor(Number(fee?.cap) || 0)),
    currency: fee?.currency || 'DAI',
  };
}

function contributionList(contributions) {
  const seen = new Map();
  for (const c of contributions || []) {
    if (!c?.address) continue;
    seen.set(c.address, (seen.get(c.address) || 0) + (Number(c.tokensUsed) || 0));
  }
  return [...seen].map(([address, tokensUsed]) => ({
    address,
    tokensUsed: Math.max(0, Math.floor(tokensUsed)),
  }));
}

/**
 * @param {object} [opts]
 * @param {Array} [opts.results] cascade step results
 * @param {object} [opts.skill] one skill that did not go through the cascade
 * @param {Array} [opts.contributions]
 * @param {number} [opts.tokensUsed]
 * @param {{spent?: number, cap?: number, currency?: string}} [opts.fee]
 */
export function buildReceipt({ results = [], skill = null, contributions = [], tokensUsed = 0, fee = null } = {}) {
  const lines = [];
  if (skill && (skill.id || skill.skillId)) {
    const id = skill.id || skill.skillId;
    lines.push(lineFromResult({
      id: `skill:${id}`,
      kind: 'skill',
      skillId: id,
      ok: skill.ok !== false,
      ms: skill.computeMs ?? skill.ms ?? 0,
      tokensUsed: skill.tokensUsed,
      output: skill.output,
      error: skill.error,
    }, 0));
  }
  for (const result of results || []) {
    if (!result) continue;
    const actions = browserActions(result);
    if (actions) {
      actions.forEach((action, i) => {
        lines.push(lineFromResult({
          id: `${result.id || 'browse'}:${i}`,
          kind: 'browser',
          ref: action.type || 'action',
          ok: action.ok !== false,
          ms: action.ms || 0,
          output: action.title || action.output || action.url || '',
          error: action.error,
        }, lines.length));
      });
      continue;
    }
    lines.push(lineFromResult(result, lines.length));
  }
  const kept = lines.slice(0, RECEIPT_MAX_LINES);
  const fromLines = kept.reduce((n, line) => n + (line.tokensUsed || 0), 0);
  const total = Number(tokensUsed);
  return {
    v: 1,
    lines: kept,
    contributions: contributionList(contributions),
    tokensUsed: Math.max(0, Math.floor(Number.isFinite(total) && total > 0 ? total : fromLines)),
    fee: feeOf(fee),
  };
}

/** A missing step id is allowed. Any other id must be one of the receipt lines. */
export function receiptStepError(receipt, stepId) {
  if (stepId == null || stepId === '') return null;
  if (typeof stepId !== 'string' && typeof stepId !== 'number') return 'stepId must be a string';
  const id = String(stepId).trim();
  if (!id) return null;
  if (id.length > 200) return 'stepId is too long';
  const lines = receipt?.lines || [];
  if (!lines.some(line => line && line.id === id)) return 'stepId is not in the receipt';
  return null;
}
