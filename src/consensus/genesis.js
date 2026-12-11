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
import { fileURLToPath } from 'url';
import { DAIBlock } from '../core/block.js';
import { computeChainWork } from './chain-selection.js';

const BUNDLED_SNAPSHOT = fileURLToPath(new URL('./genesis-snapshot.json', import.meta.url));

// ── Active network genesis ───────────────────────────────────────────────────
// This release starts a new genesis. The block field is jobResults. Pre-fork
// blocks are not replayed. The bundled snapshot is minted once, as
// genesisAllocations, so balances, nonces, and stablecoins carry. A node whose
// on-disk genesis differs from this hash wipes chain state and rebuilds.
// Wallets and keys are kept. Set to null to disable the pin.
// Hash of the bundled snapshot at the legacy timestamp. Difficulty is not in
// the hash. Allocations and the timestamp are the identity. The snapshot is
// the canonical hk miner chain at height 58387 (2026-12-11): every non-zero
// balance, nonce, and stable, including the escrow pool.
export const EXPECTED_GENESIS_HASH = '6976a1e1f21b70e4c3706a64ef605549db603022e7798565d0596ba9beefe279';

/** Bundled balance, nonce, and stablecoin snapshot. Same bytes on every node. */
export function defaultMigrationSnapshot() {
  return JSON.parse(fs.readFileSync(BUNDLED_SNAPSHOT, 'utf8'));
}

/**
 * The snapshot a node will actually mint. An operator path is used only when
 * it builds this exact genesis. Anything else is ignored so a stray file
 * cannot fork the node off the network.
 */
export function networkGenesisSnapshot(override = null) {
  const bundled = defaultMigrationSnapshot();
  if (!override) return bundled;
  try {
    const snap = loadSnapshot(override);
    const hash = createGenesisBlock({ snapshot: snap, difficulty: 3 }).genesis.getHashSync();
    if (hash === EXPECTED_GENESIS_HASH) return snap;
  } catch { /* bundled */ }
  return bundled;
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
 * passes one. The network passes networkGenesisSnapshot(). Calling this with
 * no snapshot still builds the empty jobResults block, which is not the pin.
 * Do not point this builder at a pre-fork chain/ directory. Block history is
 * not loaded. Only the bundled balance snapshot is.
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
