/**
 * DAI Miner Network - Core Block Structure
 */

import crypto from 'crypto';
import { Wallet } from '../wallet/wallet.js';
import { blockHashOf } from '../consensus/block-hash.js';

export class DAIBlock {
  constructor({
    height,
    previousHash,
    timestamp,
    minerWallet,
    jobResults = [],
    // Retired. Present only so a pre-fork block fails validation. Not job data.
    scanResults,
    skillResults,
    stateTransitions = [],
    transactions = [],     // formal DAITransaction objects (Fix 4)
    coinbaseReward = null,
    nonce = 0,
    difficulty = 0,
    chainWork = '0',       // cumulative difficulty as hex bigint string (Fix 3)
    minerSignature = null, // ed25519 signature over block hash (Fix 2)
    minerSigningPublicKey = null,
    minerMldsaPublicKey = null,  // raw ML-DSA-65 public key, base64; absent on legacy blocks
    minerMldsaSignature = null,  // ML-DSA-65 signature over the same block hash
    stateRoot = null,      // SHA-256 of sorted {address,balance,nonce} at this height
    brainStateRoot = null, // SHA-256 of weights.json + pools.json at this height
    genesisAllocations,    // migration genesis only: [{address, balance, nonce}] minted at height 0
  }) {
    this.height = height;
    this.previousHash = previousHash;
    this.timestamp = timestamp;
    this.minerWallet = minerWallet;
    this.jobResults = Array.isArray(jobResults) ? jobResults : [];
    if (scanResults !== undefined) this.scanResults = scanResults;
    if (skillResults !== undefined) this.skillResults = skillResults;
    this.stateTransitions = stateTransitions;
    this.transactions = transactions;
    this.coinbaseReward = coinbaseReward;
    this.nonce = nonce;
    this.difficulty = difficulty;
    this.chainWork = chainWork;
    this.minerSignature = minerSignature;
    this.minerSigningPublicKey = minerSigningPublicKey;
    // Only set when present so a legacy block serializes without these keys.
    if (minerMldsaPublicKey) this.minerMldsaPublicKey = minerMldsaPublicKey;
    if (minerMldsaSignature) this.minerMldsaSignature = minerMldsaSignature;
    this.stateRoot = stateRoot;
    this.brainStateRoot = brainStateRoot;
    // Only set when present so normal blocks serialize/hash byte-identically to before.
    if (genesisAllocations !== undefined) this.genesisAllocations = genesisAllocations;
  }

  // Synchronous SHA-256 (Node.js crypto) — used in the hot PoW loop.
  // Serialization lives in consensus/block-hash.js so the mining worker thread
  // hashes over byte-identical input.
  getHashSync() {
    return blockHashOf(this);
  }

  // Async alias kept for external callers that await it
  async getHash() {
    return this.getHashSync();
  }

  meetsDifficultySync() {
    const hash = this.getHashSync();
    return hash.startsWith('0'.repeat(this.difficulty));
  }

  async meetsDifficulty() {
    return this.meetsDifficultySync();
  }

  // Sign the block with the proposer's identity wallet.
  // Called after the block hash is stable (PoW solved, nonce fixed).
  sign(identityWallet) {
    const hash = this.getHashSync();
    const signed = identityWallet.signHybrid(hash);
    this.minerSignature = signed.signature;
    this.minerSigningPublicKey = identityWallet.signingPublicKey;
    this.minerMldsaSignature = signed.mldsaSignature;
    this.minerMldsaPublicKey = signed.mldsaPublicKey;
    return this;
  }

  // Verify the proposer's hybrid signature over the block hash.
  // Ed25519 alone does not verify. Genesis (height 0) is unsigned.
  verifySignature() {
    if (!this.minerSignature || !this.minerSigningPublicKey) return false;
    return Wallet.verifyHybrid(
      this.minerSigningPublicKey,
      this.getHashSync(),
      this.minerSignature,
      this.minerMldsaPublicKey,
      this.minerMldsaSignature,
    );
  }

  toJSON() {
    return { ...this };
  }

  static fromJSON(json) {
    return new DAIBlock(json);
  }
}
