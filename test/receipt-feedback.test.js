/**
 * Phase 5. A step id that is not on the receipt is 400.
 * Feedback without a step id still records the penalty fields.
 *
 * The miner is started in a child process whose HOME is a temp directory.
 * A vitest os mock does not rebind miner-node when another file already imported it.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeRoot = path.resolve(here, '..');

describe('feedback step id', () => {
  it('rejects an unknown step, and records the penalty with or without a step that is on the receipt', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dai-receipt-'));
    const brain = fs.mkdtempSync(path.join(os.tmpdir(), 'dai-brain-feedback-'));
    const env = { ...process.env, HOME: home, USERPROFILE: home, QVAC_DISABLED: '1', BRAIN_DATA_DIR: brain };
    delete env.NODE_OPTIONS;
    const res = spawnSync(process.execPath, [path.join(here, 'receipt-feedback.child.mjs')], {
      cwd: nodeRoot,
      env,
      encoding: 'utf8',
      timeout: 60000,
    });
    const out = `${res.stdout || ''}\n${res.stderr || ''}`;
    if (res.status !== 0) {
      throw new Error(`child exit ${res.status} signal ${res.signal}\n${out}`);
    }
    expect(out).toContain(`PASS receipt-feedback home=${home}`);
    expect(out).toContain(`pending=${home}/.dai-miner/chain/pending-transitions.json`);
    expect(out).not.toContain('/home/bo/.dai-miner');
  }, 60000);
});
