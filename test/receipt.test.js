/**
 * Phase 5. A cascade stores a receipt beside the reply. The estimate quote
 * named breakdown is a different object and is not overwritten.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect, vi } from 'vitest';
import { buildReceipt, RECEIPT_MAX_LINES, RECEIPT_PREVIEW_CHARS } from '../src/jobs/receipt.js';

process.env.QVAC_DISABLED = '1';
if (!process.env.BRAIN_DATA_DIR) {
  process.env.BRAIN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dai-brain-receipt-'));
}

const { DAIMinerNode } = await import('../src/miner-node.js');

const WALLET = 'dai' + 'a'.repeat(40);

function nodeWith(job) {
  const node = Object.create(DAIMinerNode.prototype);
  node.config = { wallet: WALLET };
  node.jobResults = new Map();
  if (job) node.jobResults.set(job.id, { id: job.id, status: 'done', job, result: null });
  node._cascadeFanOutActive = () => false;
  node._runSkillForCascade = vi.fn(async (skillId) => ({
    output: `out-${skillId}`,
    tokensUsed: skillId === 'web_search' ? 60 : 40,
    computeMs: skillId === 'web_search' ? 840 : 120,
  }));
  node._llmChat = vi.fn(async () => 'two steps, one answer');
  return node;
}

describe('job receipt', () => {
  it('stores two cascade lines and the contributions beside the reply', async () => {
    const job = { id: 'job-cascade', maxBudget: 1000, currency: 'DAI', type: 'compute' };
    const node = nodeWith(job);
    const plan = {
      type: 'tasks',
      stages: [[
        { kind: 'skill', id: 'skill:web_search', skillId: 'web_search', input: {}, segment: 'a' },
        { kind: 'skill', id: 'skill:eth_docs', skillId: 'eth_docs', input: {}, segment: 'b' },
      ]],
    };
    const routed = await node._runTaskCascade(plan, { message: 'two steps', model: 'm' });
    expect(routed.results).toHaveLength(2);
    const reply = routed.reply;
    node.jobResults.get(job.id).result = { profile: { computeOutput: reply } };

    const receipt = node._attachRoutedReceipt(job, routed, 0);
    const stored = node.jobResults.get(job.id);

    expect(receipt.lines).toHaveLength(2);
    expect(receipt.lines.map(line => line.id)).toEqual(['skill:web_search', 'skill:eth_docs']);
    expect(receipt.lines[0]).toMatchObject({ kind: 'skill', ref: 'web_search', ok: true, tokensUsed: 60 });
    expect(receipt.lines[1].tokensUsed).toBe(40);
    expect(receipt.contributions).toEqual([
      expect.objectContaining({ address: WALLET }),
    ]);
    expect(receipt.contributions[0].tokensUsed).toBeGreaterThan(0);
    expect(stored.receipt).toBe(receipt);
    expect(stored.result.profile.computeOutput).toBe(reply);
    expect(stored.result.profile.receipt).toBeUndefined();
    expect(stored.breakdown).toBeUndefined();
    expect(receipt.fee).toEqual({ spent: 0, cap: 1000, currency: 'DAI' });
  });

  it('builds one line from a skill that did not go through the cascade', () => {
    const job = { id: 'job-skill', maxBudget: 50, currency: 'DAI' };
    const node = nodeWith(job);
    const receipt = node._attachRoutedReceipt(job, {
      reply: 'sorted',
      skillId: 'table_sort',
      skillOutput: { rows: 2 },
      tokensUsed: 12,
      computeMs: 40,
    }, 7);
    expect(receipt.lines).toHaveLength(1);
    expect(receipt.lines[0]).toMatchObject({
      id: 'skill:table_sort', kind: 'skill', ref: 'table_sort', ok: true, ms: 40, tokensUsed: 12,
    });
    expect(receipt.fee).toEqual({ spent: 7, cap: 50, currency: 'DAI' });
    expect(node.jobResults.get(job.id).result).toBeNull();
  });

  it('caps each output preview and the receipt at 50 lines', () => {
    const long = 'x'.repeat(RECEIPT_PREVIEW_CHARS + 250);
    const results = Array.from({ length: RECEIPT_MAX_LINES + 10 }, (_, i) => ({
      id: `skill:s${i}`, kind: 'skill', skillId: `s${i}`, ok: true, ms: i, tokensUsed: 1, output: long,
    }));
    const receipt = buildReceipt({ results, tokensUsed: 99, contributions: [{ address: 'dai1', tokensUsed: 99 }] });
    expect(receipt.lines).toHaveLength(RECEIPT_MAX_LINES);
    expect(receipt.lines[0].output.length).toBe(RECEIPT_PREVIEW_CHARS);
    expect(receipt.lines[0].id).toBe('skill:s0');
    expect(receipt.tokensUsed).toBe(99);
  });
});
