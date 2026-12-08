/**
 * Phase 6. A published skill is stored on the node that receives it.
 * That node runs it only when its switch is on. Stake does not turn it on.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeRoot = path.resolve(here, '..');

describe('skill publish', () => {
  it('syncs a knowledge skill, holds a coded skill until audit, and does not mint a stake', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dai-skill-publish-'));
    const brain = fs.mkdtempSync(path.join(os.tmpdir(), 'dai-brain-skill-publish-'));
    const env = { ...process.env, HOME: home, USERPROFILE: home, QVAC_DISABLED: '1', BRAIN_DATA_DIR: brain };
    delete env.NODE_OPTIONS;
    const res = spawnSync(process.execPath, [path.join(here, 'skill-publish.child.mjs')], {
      cwd: nodeRoot,
      env,
      encoding: 'utf8',
      timeout: 90000,
    });
    const out = `${res.stdout || ''}\n${res.stderr || ''}`;
    if (res.status !== 0) {
      throw new Error(`child exit ${res.status} signal ${res.signal}\n${out}`);
    }
    expect(out).toContain(`PASS skill-publish home=${home}`);
    expect(out).not.toContain('/home/bo/.dai-miner');
  }, 90000);
});
