/**
 * Genesis construction — the original empty genesis, and a "migration genesis"
 * that carries a balance/nonce snapshot forward from a prior chain.
 *
 * The migration genesis mints exactly sum(balances) via block.genesisAllocations,
 * which replayChainLedger credits as canonical ledger state. Because the
 * allocations are part of blockHashInput, the genesis hash is distinct from any
 * chain without them — giving the reset chain a clean identity so old-chain peers
 * are genesis-mismatch-rejected instead of out-competing it on chainWork.
 */

import fs from 'fs';
import { DAIBlock } from '../core/block.js';
import { computeChainWork } from './chain-selection.js';

// ── Active network genesis ───────────────────────────────────────────────────
// This release starts a new genesis. The block field is jobResults. A pre-fork
// chain (scanResults, the bundled balance snapshot) is not loaded. A node whose
// on-disk genesis differs from this hash wipes chain state and rebuilds.
// Wallets and keys are kept. Set to null to disable the pin.
// Hash of createGenesisBlock() with no snapshot (jobResults: [], legacy timestamp).
export const EXPECTED_GENESIS_HASH = '837a4e50a910c41daf9b45fa67b072ba116fc3ddb7fe9f878a7996538637f478';

/** The bundled pre-fork snapshot is not the genesis of this chain. */
export function defaultMigrationSnapshot() {
  return null;
}

// The original mainnet genesis parameters (kept so an un-migrated chain is
// byte-identical to today's).
export const LEGACY_GENESIS_TIMESTAMP = 1780700000000;
export const GENESIS_MINER = 'bootnode-genesis';

/** Canonical, deterministic allocation array from a snapshot's balances map.
 *  Entry values may be a raw μDAI number or { balance, nonce, assets? } where
 *  `assets` is { ticker: rawInt } (stablecoin genesis supply — normally only the
 *  treasury row). The assets key is emitted ONLY when non-empty, with sorted
 *  tickers, so DAI-only allocations serialize exactly as before. */
export function buildAllocations(balances) {
  return Object.entries(balances)
    .map(([address, v]) => {
      const isObj = typeof v === 'object' && v !== null;
      const entry = {
        address,
        balance: isObj ? Number(v.balance) || 0 : Number(v) || 0,
        nonce: isObj ? Number(v.nonce) || 0 : 0,
      };
      if (isObj && v.assets && typeof v.assets === 'object') {
        const tickers = Object.keys(v.assets).filter(t => (Number(v.assets[t]) || 0) > 0).sort();
        if (tickers.length) {
          entry.assets = Object.fromEntries(tickers.map(t => [t, Number(v.assets[t])]));
        }
      }
      return entry;
    })
    .filter(a => a.balance > 0 || a.nonce > 0 || a.assets)
    .sort((x, y) => (x.address < y.address ? -1 : x.address > y.address ? 1 : 0));
}

/**
 * Build the migration genesis block.
 * @param snapshot  { balances: { addr: {balance,nonce} | rawBalance } , snapshotHash? }
 * @param opts      { timestamp, difficulty }
 */
export function buildMigrationGenesis(snapshot, { timestamp, difficulty = 4 } = {}) {
  if (!snapshot || !snapshot.balances) throw new Error('snapshot.balances required');
  const genesisAllocations = buildAllocations(snapshot.balances);
  const total = genesisAllocations.reduce((s, a) => s + a.balance, 0);
  // Per-asset genesis supply totals (stablecoins) — reported for the reset log/audit.
  const assetTotals = {};
  for (const a of genesisAllocations) {
    if (!a.assets) continue;
    for (const [t, v] of Object.entries(a.assets)) assetTotals[t] = (assetTotals[t] || 0) + v;
  }

  const genesis = new DAIBlock({
    height: 0,
    previousHash: '0'.repeat(64),
    // Timestamp order of precedence: explicit opt → the value stamped into the
    // snapshot (so every node derives the identical genesis from one file) →
    // the legacy timestamp. A distinct timestamp isn't strictly required (the
    // allocations already change the hash) but makes the reset epoch explicit.
    // NOTE: difficulty is NOT part of the block hash, so it can differ per node
    // without changing the genesis hash — the allocations + timestamp fully
    // determine identity.
    timestamp: timestamp ?? snapshot.genesisTimestamp ?? LEGACY_GENESIS_TIMESTAMP,
    minerWallet: GENESIS_MINER,
    difficulty,
    chainWork: computeChainWork('0', difficulty),
    genesisAllocations,
  });
  return { genesis, total, assetTotals, count: genesisAllocations.length };
}

/** Load a snapshot from a path (or pass through an object). Returns null when falsy. */
export function loadSnapshot(pathOrObj) {
  if (!pathOrObj) return null;
  if (typeof pathOrObj === 'object') return pathOrObj;
  try {
    return JSON.parse(fs.readFileSync(pathOrObj, 'utf8'));
  } catch (e) {
    throw new Error(`genesis snapshot unreadable at ${pathOrObj}: ${e.message}`);
  }
}

/**
 * Create the height-0 block. A snapshot mints allocations only when the caller
 * passes one. The default is an empty jobResults genesis.
 * Do not point this builder at a pre-fork chain/ directory or at
 * genesis-snapshot.json — that history is not loaded.
 */
export function createGenesisBlock({ snapshot = null, timestamp, difficulty = 4 } = {}) {
  const snap = loadSnapshot(snapshot);
  if (snap) {
    const { genesis, total, count } = buildMigrationGenesis(snap, { timestamp, difficulty });
    return { genesis, migration: true, total, count, snapshotHash: snap.snapshotHash || null };
  }
  const genesis = new DAIBlock({
    height: 0,
    previousHash: '0'.repeat(64),
    timestamp: timestamp ?? LEGACY_GENESIS_TIMESTAMP,
    minerWallet: GENESIS_MINER,
    difficulty,
    chainWork: computeChainWork('0', difficulty),
    jobResults: [],
  });
  return { genesis, migration: false };
}
