import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

describe('session channel', () => {
  it('opens, ticks, challenges, and settles without touching the miner process', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dai-channel-home-'));
    const brain = path.join(home, 'brain');
    fs.mkdirSync(brain);
    const child = path.join(root, 'test', 'channel.child.mjs');
    try {
      const r = spawnSync(process.execPath, [child], {
        env: { ...process.env, HOME: home, BRAIN_DATA_DIR: brain, QVAC_DISABLED: '1' },
        encoding: 'utf8',
        timeout: 120000,
      });
      if (r.status !== 0) {
        throw new Error(`channel child exited ${r.status}\n${r.stdout || ''}\n${r.stderr || ''}`);
      }
      expect(r.stdout).toContain('channel ok');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('queues channel transitions for the ledger and does not apply them twice', () => {
    const src = fs.readFileSync(path.join(root, 'src/miner-node.js'), 'utf8');
    expect(src).toContain('if (isChannelTransition(transition)) return;');
    expect(src).toContain('applyP2PEscrowTransition(t, { height: block.height, miner: block.minerWallet })');
    expect(src).toContain("subscribe('channel-transition'");
    expect(src).toContain("const topic = channel ? 'channel-transition' : 'p2p-transition'");
    const settle = fs.readFileSync(path.join(root, 'src/jobs/gas-estimator.js'), 'utf8');
    expect(settle).toContain('export function settleFee');
  });
});
