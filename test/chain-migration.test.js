import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DAIMinerNode } from '../src/miner-node.js';
import { ChainStore } from '../src/storage/chain-store.js';
import { createGenesisBlock, defaultMigrationSnapshot, EXPECTED_GENESIS_HASH } from '../src/consensus/genesis.js';

// Minimal node harness exercising only the migration methods (no heavy start()).
function makeNode(minerBase, chain) {
  const n = Object.create(DAIMinerNode.prototype);
  n.config = {};
  n.currentDifficulty = 5;
  n.chainStore = new ChainStore(path.join(minerBase, 'chain'));
  n.chain = chain;
  return n;
}

describe('chain auto-migration', () => {
  let base;
  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'dai-mig-'));
    // Seed chain-derived caches + a wallets dir that must be preserved.
    fs.mkdirSync(path.join(base, 'chain'), { recursive: true });
    for (const d of ['meilisearch-data', 'rewards', 'p2p', 'data', 'wallets']) fs.mkdirSync(path.join(base, d), { recursive: true });
    fs.writeFileSync(path.join(base, 'ipfs_cid_cache.json'), '{"old":true}');
    fs.writeFileSync(path.join(base, 'wallets', 'w1.json'), 'WALLET');
    fs.writeFileSync(path.join(base, '.wallet-key'), 'KEY');
  });
  afterEach(() => { try { fs.rmSync(base, { recursive: true, force: true }); } catch {} });

  it('builds a migration genesis from a snapshot and leaves the pin unset', () => {
    expect(EXPECTED_GENESIS_HASH).toBeNull();
    const { genesis, migration } = createGenesisBlock({
      snapshot: defaultMigrationSnapshot(),
      difficulty: 3,
    });
    expect(migration).toBe(true);
    expect(genesis.jobResults).toEqual([]);
    expect(genesis.scanResults).toBeUndefined();
    expect(genesis.genesisAllocations.length).toBeGreaterThan(0);
    const empty = createGenesisBlock({ difficulty: 3 });
    expect(empty.migration).toBe(false);
    expect(empty.genesis.getHashSync()).not.toBe(genesis.getHashSync());
  });

  it('leaves a pre-fork chain in place while the pin is unset', () => {
    const legacy = createGenesisBlock({ timestamp: 1, difficulty: 3 }).genesis;
    const n = makeNode(base, [legacy]);
    fs.writeFileSync(path.join(base, 'chain', 'chain.ndjson'), JSON.stringify(legacy.toJSON()) + '\n');

    n._migrateChainIfStale();

    expect(n.chain).toHaveLength(1);
    expect(fs.existsSync(path.join(base, 'chain', 'chain.ndjson'))).toBe(true);
    expect(fs.existsSync(path.join(base, 'ipfs_cid_cache.json'))).toBe(true);
    expect(fs.readFileSync(path.join(base, 'wallets', 'w1.json'), 'utf8')).toBe('WALLET');
    expect(fs.readFileSync(path.join(base, '.wallet-key'), 'utf8')).toBe('KEY');
  });

  it('leaves a migration chain in place while the pin is unset', () => {
    const current = createGenesisBlock({ snapshot: defaultMigrationSnapshot(), difficulty: 3 }).genesis;
    const n = makeNode(base, [current]);
    fs.writeFileSync(path.join(base, 'chain', 'chain.ndjson'), JSON.stringify(current.toJSON()) + '\n');

    n._migrateChainIfStale();

    expect(n.chain).toHaveLength(1);
    expect(fs.existsSync(path.join(base, 'chain', 'chain.ndjson'))).toBe(true);
    expect(fs.existsSync(path.join(base, 'ipfs_cid_cache.json'))).toBe(true);
  });

  it('leaves a pre-fork chain in place when an operator snapshot is configured', () => {
    const legacy = createGenesisBlock({ timestamp: 1, difficulty: 3 }).genesis;
    const n = makeNode(base, [legacy]);
    fs.writeFileSync(path.join(base, 'chain', 'chain.ndjson'), JSON.stringify(legacy.toJSON()) + '\n');
    const wrong = path.join(base, 'wrong-snap.json');
    fs.writeFileSync(wrong, JSON.stringify({ balances: { daideadbeef: { balance: 1, nonce: 0 } } }));
    n.config.genesisSnapshot = wrong;

    n._migrateChainIfStale();

    expect(n.chain).toHaveLength(1);
    expect(fs.existsSync(path.join(base, 'chain', 'chain.ndjson'))).toBe(true);
  });
});
