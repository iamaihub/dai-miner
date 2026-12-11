/**
 * Hybrid Ed25519 + ML-DSA-65 signatures.
 * A live spend or block requires both. The first hybrid signature pins the key.
 * Replay (skipVerify) still applies a signature that is already in a stored block.
 */

import { describe, it, expect } from 'vitest';
import { Wallet } from '../src/wallet/wallet.js';
import { DAITransaction } from '../src/core/transaction.js';
import { DAIBlock } from '../src/core/block.js';
import { TxLedgerState } from '../src/consensus/tx-ledger.js';
import { deriveMldsaKeypair, MLDSA_PK_LEN, MLDSA_SIG_LEN } from '../src/security/hybrid-sig.js';

function bareBlock(height, minerWallet, transactions = []) {
  return new DAIBlock({
    height,
    previousHash: '0'.repeat(64),
    timestamp: 1_700_000_000_000 + height,
    minerWallet,
    transactions,
    difficulty: 1,
    chainWork: String(height),
  });
}

describe('hybrid signatures', () => {
  it('derives a stable ML-DSA-65 key from the ed25519 seed', () => {
    const w = Wallet.generate();
    const again = deriveMldsaKeypair(w.signingPrivateKey);
    expect(again.publicKeyB64).toBe(w.mldsaPublicKey);
    expect(Buffer.from(w.mldsaPublicKey, 'base64').length).toBe(MLDSA_PK_LEN);
  });

  it('noble ml-dsa65 verifies a node signature and the same seed', async () => {
    const { ml_dsa65 } = await import('/home/bo/Desktop/dai/dev/sdk/sdk-js/node_modules/@noble/post-quantum/ml-dsa.js');
    const w = Wallet.generate();
    const tx = new DAITransaction({
      from: w.address, to: 'dai' + 'ab'.repeat(20), amount: 1, fee: 0, nonce: 1, timestamp: 1,
    });
    tx.sign(w);
    expect(Buffer.from(tx.mldsaSignature, 'base64').length).toBe(MLDSA_SIG_LEN);
    const seed = Buffer.from(deriveMldsaKeypair(w.signingPrivateKey).seedB64, 'base64');
    const keys = ml_dsa65.keygen(seed);
    expect(Buffer.from(keys.publicKey).toString('base64')).toBe(w.mldsaPublicKey);
    expect(ml_dsa65.verify(
      Buffer.from(tx.mldsaSignature, 'base64'),
      new TextEncoder().encode(tx.txHash),
      keys.publicKey,
    )).toBe(true);
    const nobleSig = ml_dsa65.sign(new TextEncoder().encode(tx.txHash), keys.secretKey);
    expect(Wallet.verifyHybrid(
      w.signingPublicKey, tx.txHash, tx.signature,
      w.mldsaPublicKey, Buffer.from(nobleSig).toString('base64'),
    )).toBe(true);
  });

  it('rejects an ed25519-only spend before any key is pinned, then pins the hybrid key', () => {
    const alice = Wallet.generate();
    const bob = Wallet.generate();
    const ledger = new TxLedgerState();
    ledger._credit(alice.address, 1_000);

    const legacy = new DAITransaction({
      from: alice.address, to: bob.address, amount: 10, fee: 0, nonce: 1, timestamp: 1,
    });
    legacy.signature = alice.sign(legacy.txHash);
    legacy.signingPublicKey = alice.signingPublicKey;
    expect(legacy.mldsaSignature).toBeUndefined();
    expect(legacy.verify()).toBe(false);

    const first = bareBlock(1, 'miner', [legacy.toJSON()]);
    const rejectedLegacy = ledger.applyBlock(first, { strict: true });
    expect(rejectedLegacy.valid).toBe(false);
    expect(rejectedLegacy.reason).toMatch(/hybrid signature required/);
    expect(ledger.mldsaKeys.has(alice.address)).toBe(false);
    expect(ledger.getBalance(alice.address)).toBe(1_000);

    const hybrid = new DAITransaction({
      from: alice.address, to: bob.address, amount: 10, fee: 0, nonce: 1, timestamp: 2,
    });
    hybrid.sign(alice);
    const second = bareBlock(2, 'miner', [hybrid.toJSON()]);
    expect(ledger.applyBlock(second, { strict: true }).valid).toBe(true);
    expect(ledger.mldsaKeys.get(alice.address)).toBe(alice.mldsaPublicKey);

    const stripped = new DAITransaction({
      from: alice.address, to: bob.address, amount: 10, fee: 0, nonce: 2, timestamp: 3,
    });
    stripped.signature = alice.sign(stripped.txHash);
    stripped.signingPublicKey = alice.signingPublicKey;
    const third = bareBlock(3, 'miner', [stripped.toJSON()]);
    const rejected = ledger.applyBlock(third, { strict: true });
    expect(rejected.valid).toBe(false);
    expect(rejected.reason).toMatch(/hybrid signature required/);
    expect(ledger.getBalance(bob.address)).toBe(10);
  });

  it('rejects a later spend that swaps the pinned ML-DSA key', () => {
    const alice = Wallet.generate();
    const other = Wallet.generate();
    const ledger = new TxLedgerState();
    ledger._credit(alice.address, 1_000);
    const first = new DAITransaction({
      from: alice.address, to: other.address, amount: 5, fee: 0, nonce: 1, timestamp: 4,
    });
    first.sign(alice);
    expect(ledger.applyBlock(bareBlock(1, 'miner', [first.toJSON()]), { strict: true }).valid).toBe(true);

    const swapped = new DAITransaction({
      from: alice.address, to: other.address, amount: 5, fee: 0, nonce: 2, timestamp: 5,
    });
    swapped.sign(alice);
    swapped.mldsaPublicKey = other.mldsaPublicKey;
    swapped.mldsaSignature = other.signHybrid(swapped.txHash).mldsaSignature;
    expect(swapped.verify()).toBe(true);
    const rejected = ledger.applyBlock(bareBlock(2, 'miner', [swapped.toJSON()]), { strict: true });
    expect(rejected.valid).toBe(false);
    expect(rejected.reason).toMatch(/ml-dsa key mismatch/);
    expect(ledger.getBalance(other.address)).toBe(5);
  });

  it('pins a miner on the first hybrid block and rejects a later legacy block', () => {
    const miner = Wallet.generate();
    const ledger = new TxLedgerState();
    const block = bareBlock(1, miner.address);
    const hashBefore = block.getHashSync();
    block.sign(miner);
    expect(block.getHashSync()).toBe(hashBefore);
    expect(block.verifySignature()).toBe(true);
    expect(ledger.applyBlock(block, { strict: true }).valid).toBe(true);
    expect(ledger.mldsaKeys.get(miner.address)).toBe(miner.mldsaPublicKey);

    const later = bareBlock(2, miner.address);
    later.minerSignature = miner.sign(later.getHashSync());
    later.minerSigningPublicKey = miner.signingPublicKey;
    expect(later.verifySignature()).toBe(false);
    const rejected = ledger.applyBlock(later, { strict: true });
    expect(rejected.valid).toBe(false);
    expect(rejected.reason).toMatch(/hybrid signature required/);
  });

  it('records a hybrid key on skipVerify replay and still accepts legacy history', () => {
    const alice = Wallet.generate();
    const bob = Wallet.generate();
    const ledger = new TxLedgerState();
    ledger._credit(alice.address, 100);
    const legacy = new DAITransaction({
      from: alice.address, to: bob.address, amount: 1, fee: 0, nonce: 1, timestamp: 5,
    });
    legacy.signature = alice.sign(legacy.txHash);
    legacy.signingPublicKey = alice.signingPublicKey;
    const hybrid = new DAITransaction({
      from: alice.address, to: bob.address, amount: 1, fee: 0, nonce: 2, timestamp: 6,
    });
    hybrid.sign(alice);
    expect(ledger.applyBlock(bareBlock(1, 'm', [legacy]), { strict: false, skipVerify: true }).valid).toBe(true);
    expect(ledger.applyBlock(bareBlock(2, 'm', [hybrid]), { strict: false, skipVerify: true }).valid).toBe(true);
    expect(ledger.mldsaKeys.get(alice.address)).toBe(alice.mldsaPublicKey);
    expect(ledger.getBalance(bob.address)).toBe(2);

    // Replaying the ancestor (no hybrid block) drops the pin. Replaying both
    // blocks records it again. A reorg uses this to ignore a key that existed
    // only on the losing branch.
    const replay = (blocks) => {
      const fresh = new TxLedgerState();
      fresh._credit(alice.address, 100);
      for (const block of blocks) fresh.applyBlock(block, { strict: false, skipVerify: true });
      return fresh;
    };
    expect(replay([bareBlock(1, 'm', [legacy])]).mldsaKeys.has(alice.address)).toBe(false);
    expect(replay([
      bareBlock(1, 'm', [legacy]),
      bareBlock(2, 'm', [hybrid]),
    ]).mldsaKeys.get(alice.address)).toBe(alice.mldsaPublicKey);
  });
});
