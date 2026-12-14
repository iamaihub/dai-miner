/**
 * The hardfork genesis mints the bundled balances, nonces, and stables.
 * The same private key spends. Ed25519 alone does not. A different key does not.
 */

import { describe, it, expect } from 'vitest';
import { Wallet } from '../src/wallet/wallet.js';
import { DAITransaction } from '../src/core/transaction.js';
import { DAIBlock } from '../src/core/block.js';
import { TxLedgerState } from '../src/consensus/tx-ledger.js';
import {
  createGenesisBlock,
  defaultMigrationSnapshot,
  EXPECTED_GENESIS_HASH,
} from '../src/consensus/genesis.js';
import { isKnownAsset, TREASURY_ADDRESS } from '../src/assets.js';

function spendBlock(height, miner, txs) {
  const block = new DAIBlock({
    height,
    previousHash: '0'.repeat(64),
    timestamp: 1_700_000_000_000 + height,
    minerWallet: miner.address,
    transactions: txs,
    difficulty: 1,
    chainWork: String(height),
  });
  block.sign(miner);
  return block;
}

describe('carried genesis', () => {
  it('mints the bundled DAI, nonces, and stables under the pinned hash', () => {
    const snap = defaultMigrationSnapshot();
    const { genesis, migration, total } = createGenesisBlock({ snapshot: snap, difficulty: 3 });
    expect(EXPECTED_GENESIS_HASH).toBe(genesis.getHashSync());
    expect(migration).toBe(true);
    expect(total).toBe(snap.sumBalances);

    const ledger = new TxLedgerState();
    expect(ledger.applyBlock(genesis, { strict: true }).valid).toBe(true);
    expect(ledger.checkSupplyInvariant().ok).toBe(true);
    expect(ledger.totalMinted).toBe(snap.sumBalances);

    const treasury = snap.balances[TREASURY_ADDRESS];
    expect(ledger.getBalance(TREASURY_ADDRESS)).toBe(treasury.balance);
    expect(ledger.getNonce(TREASURY_ADDRESS)).toBe(treasury.nonce);
    expect(ledger.getBalance(TREASURY_ADDRESS, 'KGST')).toBe(treasury.assets.KGST);

    for (const row of genesis.genesisAllocations) {
      expect(ledger.getBalance(row.address)).toBe(row.balance);
      expect(ledger.getNonce(row.address)).toBe(row.nonce || 0);
      for (const [ticker, raw] of Object.entries(row.assets || {})) {
        expect(isKnownAsset(ticker)).toBe(true);
        expect(ledger.getBalance(row.address, ticker)).toBe(raw);
      }
    }
  });

  it('lets the same key spend DAI and a stable, and rejects Ed25519-only and a different key', () => {
    const alice = Wallet.generate();
    const bob = Wallet.generate();
    const thief = Wallet.generate();
    const miner = Wallet.generate();
    const snap = {
      balances: {
        [alice.address]: { balance: 1_000_000_000, nonce: 4, assets: { KGST: 500 } },
        [bob.address]: { balance: 1, nonce: 0 },
      },
    };
    const { genesis } = createGenesisBlock({ snapshot: snap, difficulty: 3 });
    const ledger = new TxLedgerState();
    expect(ledger.applyBlock(genesis, { strict: true }).valid).toBe(true);
    expect(ledger.getNonce(alice.address)).toBe(4);

    const legacy = new DAITransaction({
      from: alice.address, to: bob.address, amount: 10, fee: 0, nonce: 5, timestamp: 1,
    });
    legacy.signature = alice.sign(legacy.txHash);
    legacy.signingPublicKey = alice.signingPublicKey;
    const legacyBlock = spendBlock(1, miner, [legacy.toJSON()]);
    const rejected = ledger.applyBlock(legacyBlock, { strict: true });
    expect(rejected.valid).toBe(false);
    expect(rejected.reason).toMatch(/hybrid signature required/);
    expect(ledger.getBalance(alice.address)).toBe(1_000_000_000);

    const stolen = new DAITransaction({
      from: alice.address, to: thief.address, amount: 10, fee: 0, nonce: 5, timestamp: 2,
    });
    stolen.sign(thief);
    const stealBlock = spendBlock(2, miner, [stolen.toJSON()]);
    const steal = ledger.applyBlock(stealBlock, { strict: true });
    expect(steal.valid).toBe(false);
    expect(steal.reason).toMatch(/address does not match/);
    expect(ledger.getBalance(alice.address)).toBe(1_000_000_000);

    const dai = new DAITransaction({
      from: alice.address, to: bob.address, amount: 10, fee: 0, nonce: 5, timestamp: 3,
    });
    dai.sign(alice);
    expect(ledger.applyBlock(spendBlock(3, miner, [dai.toJSON()]), { strict: true }).valid).toBe(true);
    expect(ledger.getBalance(bob.address)).toBe(11);
    expect(ledger.mldsaKeys.get(alice.address)).toBe(alice.mldsaPublicKey);

    const stable = new DAITransaction({
      from: alice.address, to: bob.address, amount: 20, fee: 0, nonce: 6, timestamp: 4, currency: 'KGST',
    });
    stable.sign(alice);
    expect(stable.currency).toBe('KGST');
    expect(ledger.applyBlock(spendBlock(4, miner, [stable.toJSON()]), { strict: true }).valid).toBe(true);
    expect(ledger.getBalance(bob.address, 'KGST')).toBe(20);
    expect(ledger.getBalance(alice.address, 'KGST')).toBe(480);
    expect(ledger.checkSupplyInvariant().ok).toBe(true);
  });
});
