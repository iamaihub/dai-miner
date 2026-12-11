/**
 * Hybrid chain signatures — Ed25519 + ML-DSA-65.
 *
 * A spend, a block, a payment, or a checkpoint on this chain carries Ed25519
 * and ML-DSA-65 over the same bytes, plus the raw 1952-byte ML-DSA public key.
 * Ed25519 alone is not accepted, including before any key is pinned: a fresh
 * genesis has no pins, and a carried balance must not be spendable with a
 * forged Ed25519 signature. The first accepted hybrid signature pins that key.
 * After the pin, a different ML-DSA key is rejected. A later break of Ed25519
 * is then not enough to spend or to sign a block as that miner.
 * Chain replay (enforce false) records a key already stored in a block and
 * does not re-check it. Live acceptance uses enforce true.
 *
 * The ML-DSA seed is 32 bytes: HKDF-SHA256(raw Ed25519 seed, salt empty,
 * info "dai-mldsa65-v1"). Node imports it as a PKCS#8 seed (prefix below).
 * @noble/post-quantum ml_dsa65.keygen(seed) produces the same public key, and
 * the two implementations verify each other's signatures.
 *
 * Wire fields, beside the existing Ed25519 fields, omitted when absent so
 * historical transactions and blocks hash as before:
 *   mldsaPublicKey  base64 of the raw 1952-byte key
 *   mldsaSignature  base64 of the raw 3309-byte signature
 * Neither field is inside the transaction hash or the block PoW hash.
 * Both signatures are over the same message (the tx hash, or the block hash).
 */

import crypto from 'crypto';

export const MLDSA_PK_LEN = 1952;
export const MLDSA_SIG_LEN = 3309;
export const MLDSA_SEED_LEN = 32;

// id-alg-ml-dsa-65 (2.16.840.1.101.3.4.3.18). Private key is the FIPS 204
// 32-byte seed ξ inside the PKCS#8 seed CHOICE ([0] IMPLICIT OCTET STRING).
const PKCS8_MLDSA65 = Buffer.from('3034020100300b060960864801650304031204228020', 'hex');
// SPKI header for a raw 1952-byte public key, including the BIT STRING unused-bits byte.
const SPKI_MLDSA65 = Buffer.from('308207b2300b0609608648016503040312038207a100', 'hex');
const INFO = Buffer.from('dai-mldsa65-v1');

function messageBytes(data) {
  if (Buffer.isBuffer(data)) return data;
  return Buffer.from(typeof data === 'string' ? data : JSON.stringify(data));
}

/** Raw 32-byte Ed25519 seed from a PKCS#8 PEM, a DER buffer, or a raw seed. */
export function ed25519SeedFromPrivateKey(privateKey) {
  if (Buffer.isBuffer(privateKey) && privateKey.length === 32) return privateKey;
  if (privateKey instanceof Uint8Array && privateKey.length === 32) return Buffer.from(privateKey);
  if (typeof privateKey === 'string' && !privateKey.includes('BEGIN')) {
    const raw = Buffer.from(privateKey, 'base64');
    if (raw.length === 32) return raw;
  }
  const der = crypto.createPrivateKey(privateKey).export({ type: 'pkcs8', format: 'der' });
  if (der.length < 32) throw new Error('ed25519 private key has no seed');
  return der.subarray(-32);
}

export function deriveMldsaSeed(ed25519Seed) {
  const seed = Buffer.isBuffer(ed25519Seed) ? ed25519Seed : Buffer.from(ed25519Seed);
  if (seed.length !== MLDSA_SEED_LEN) throw new Error('ed25519 seed must be 32 bytes');
  return Buffer.from(crypto.hkdfSync('sha256', seed, Buffer.alloc(0), INFO, MLDSA_SEED_LEN));
}

export function mldsaSeedToPrivateKey(seed) {
  const raw = Buffer.isBuffer(seed) ? seed : Buffer.from(seed);
  if (raw.length !== MLDSA_SEED_LEN) throw new Error('ML-DSA-65 seed must be 32 bytes');
  return crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_MLDSA65, raw]),
    format: 'der',
    type: 'pkcs8',
  });
}

export function mldsaRawToPublicKey(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (buf.length !== MLDSA_PK_LEN) throw new Error('ML-DSA-65 public key must be 1952 bytes');
  return crypto.createPublicKey({
    key: Buffer.concat([SPKI_MLDSA65, buf]),
    format: 'der',
    type: 'spki',
  });
}

export function mldsaPublicKeyRaw(privateKey) {
  return Buffer.from(
    crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).subarray(-MLDSA_PK_LEN),
  );
}

/** Deterministic ML-DSA-65 keypair from an Ed25519 signing private key. */
export function deriveMldsaKeypair(signingPrivateKey) {
  const seed = deriveMldsaSeed(ed25519SeedFromPrivateKey(signingPrivateKey));
  const pub = mldsaPublicKeyRaw(mldsaSeedToPrivateKey(seed));
  return {
    seedB64: seed.toString('base64'),
    publicKeyB64: pub.toString('base64'),
  };
}

export function signMldsa(seed, data) {
  const sig = crypto.sign(null, messageBytes(data), mldsaSeedToPrivateKey(seed));
  if (sig.length !== MLDSA_SIG_LEN) throw new Error('unexpected ML-DSA-65 signature length');
  return sig.toString('base64');
}

export function verifyMldsa(publicKeyB64, data, signatureB64) {
  try {
    if (typeof publicKeyB64 !== 'string' || typeof signatureB64 !== 'string') return false;
    const pub = Buffer.from(publicKeyB64, 'base64');
    const sig = Buffer.from(signatureB64, 'base64');
    if (pub.length !== MLDSA_PK_LEN || sig.length !== MLDSA_SIG_LEN) return false;
    return crypto.verify(null, messageBytes(data), mldsaRawToPublicKey(pub), sig);
  } catch {
    return false;
  }
}

/**
 * Pin rule, after the cryptographic check has already passed.
 * `enforce` false (chain replay) records the first key and does not reject.
 * Returns { ok, reason, pin } where `pin` is a key to store, or null.
 */
export function hybridBindDecision({ mldsaPublicKey, mldsaSignature, pinned, enforce }) {
  const hasPk = typeof mldsaPublicKey === 'string' && mldsaPublicKey.length > 0;
  const hasSig = typeof mldsaSignature === 'string' && mldsaSignature.length > 0;
  if (!hasPk && !hasSig) {
    // Live acceptance requires ML-DSA even when this address has no pin yet.
    if (enforce) return { ok: false, reason: 'hybrid signature required', pin: null };
    return { ok: true, pin: null };
  }
  if (!hasPk || !hasSig) {
    if (enforce) return { ok: false, reason: 'incomplete hybrid signature', pin: null };
    return { ok: true, pin: null };
  }
  if (pinned && pinned !== mldsaPublicKey) {
    if (enforce) return { ok: false, reason: 'ml-dsa key mismatch', pin: null };
    return { ok: true, pin: null };
  }
  return { ok: true, pin: pinned ? null : mldsaPublicKey };
}
