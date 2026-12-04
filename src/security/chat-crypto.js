/**
 * chat-crypto — portable public-job chat encryption.
 *
 * Public compute jobs are raced by miners the requester doesn't control, so the
 * on-chain record of the prompt and reply must be unreadable to everyone except
 * the requester. Two envelope versions share AES-256-GCM:
 *
 *   v1  X25519 → HKDF-SHA256 → AES-256-GCM
 *   v2  X25519 + ML-KEM-768 → HKDF-SHA256 → AES-256-GCM
 *
 * v2 is used only when the recipient has published an ML-KEM-768 public key.
 * A peer that still has just the X25519 key stays on v1, and every v1 envelope
 * still opens. See CHAT-CRYPTO.md for the byte layout other clients copy.
 */

import crypto from 'crypto';

// RFC 8410 DER prefixes that wrap a raw 32-byte X25519 key so Node's KeyObject API
// can import it. Mobile/SDK clients that use raw-key libs (noble, tweetnacl) skip these.
const PKCS8_X25519 = Buffer.from('302e020100300506032b656e04220420', 'hex'); // + 32-byte scalar
const SPKI_X25519  = Buffer.from('302a300506032b656e032100', 'hex');         // + 32-byte point
const HKDF_INFO    = Buffer.from('dai-chat-seal-v1');
const HKDF_INFO_V2 = Buffer.from('dai-chat-seal-v2');
const SCALAR_INFO  = Buffer.from('dai-x25519-v1');
const MLKEM_INFO   = Buffer.from('dai-mlkem768-v1');

const MLKEM_EK_LEN = 1184;
const MLKEM_CT_LEN = 1088;
const MLKEM_SEED_LEN = 64;

// id-alg-ml-kem-768 (2.16.840.1.101.3.4.4.2). The private key is the FIPS 203
// 64-byte seed d||z inside the PKCS#8 seed CHOICE ([0] IMPLICIT OCTET STRING).
// Node's generateKeyPairSync({ seed }) is not deterministic on OpenSSL 3.5, so
// every client imports this encoding (or expands the same 64 bytes itself).
const MLKEM768_OID = Buffer.from('0609608648016503040402', 'hex');
// SPKI header for a raw 1184-byte encapsulation key, including the BIT STRING's
// unused-bits byte. 22 bytes + 1184 = 1206.
const SPKI_MLKEM768 = Buffer.from('308204b2300b0609608648016503040402038204a100', 'hex');

export function scalarToPrivateKey(raw32) {
  return crypto.createPrivateKey({ key: Buffer.concat([PKCS8_X25519, raw32]), format: 'der', type: 'pkcs8' });
}
export function rawToPublicKey(raw32) {
  return crypto.createPublicKey({ key: Buffer.concat([SPKI_X25519, raw32]), format: 'der', type: 'spki' });
}
function rawPublicOf(keyObj) {
  const pub = keyObj.type === 'private' ? crypto.createPublicKey(keyObj) : keyObj;
  return pub.export({ type: 'spki', format: 'der' }).subarray(-32);
}

function mlkemSeedToPrivateKey(seed64) {
  const alg = Buffer.concat([Buffer.from([0x30, MLKEM768_OID.length]), MLKEM768_OID]);
  const seedWrap = Buffer.concat([Buffer.from([0x80, MLKEM_SEED_LEN]), seed64]);
  const oct = Buffer.concat([Buffer.from([0x04, seedWrap.length]), seedWrap]);
  const inner = Buffer.concat([Buffer.from([0x02, 0x01, 0x00]), alg, oct]);
  const pkcs8 = Buffer.concat([Buffer.from([0x30, inner.length]), inner]);
  return crypto.createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
}
function mlkemRawToPublicKey(raw) {
  return crypto.createPublicKey({ key: Buffer.concat([SPKI_MLKEM768, raw]), format: 'der', type: 'spki' });
}
function mlkemRawPublicOf(privateKey) {
  return crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).subarray(-MLKEM_EK_LEN);
}

function aesSeal(key, plaintext) {
  const iv = crypto.randomBytes(12);
  const pt = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), 'utf8');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(pt), cipher.final(), cipher.getAuthTag()]);
  return { iv, ct };
}
function aesOpen(key, ivB64, ctB64) {
  const iv = Buffer.from(ivB64, 'base64');
  const blob = Buffer.from(ctB64, 'base64');
  if (iv.length !== 12 || blob.length < 16) throw new Error('bad chat-crypto ciphertext');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(blob.subarray(-16));
  return Buffer.concat([decipher.update(blob.subarray(0, -16)), decipher.final()]).toString('utf8');
}

/**
 * Deterministically derive a wallet's chat keypair from a stable secret (the
 * wallet's ed25519 signing private key). The X25519 half is unchanged from v1.
 * The ML-KEM-768 half is an extra 64-byte FIPS 203 seed; it is never stored on
 * its own. Returns raw keys, base64.
 */
export function deriveEncryptionKeypair(stableSecret) {
  const ikm = Buffer.isBuffer(stableSecret) ? stableSecret : Buffer.from(String(stableSecret));
  const scalar = Buffer.from(crypto.hkdfSync('sha256', ikm, Buffer.alloc(0), SCALAR_INFO, 32));
  const publicKey = rawPublicOf(scalarToPrivateKey(scalar));
  const mlkemSeed = Buffer.from(crypto.hkdfSync('sha256', ikm, Buffer.alloc(0), MLKEM_INFO, MLKEM_SEED_LEN));
  const mlkemPub = mlkemRawPublicOf(mlkemSeedToPrivateKey(mlkemSeed));
  return {
    publicKeyB64: publicKey.toString('base64'),
    privateKeyB64: scalar.toString('base64'),
    mlkemPublicKeyB64: Buffer.from(mlkemPub).toString('base64'),
    mlkemSeedB64: mlkemSeed.toString('base64'),
  };
}

/**
 * Seal a plaintext (string or Buffer) to a recipient.
 * With only the raw X25519 public key, the envelope is v1.
 * Pass the recipient's raw ML-KEM-768 public key (1184 bytes, base64) to seal v2.
 */
export function seal(recipientPubB64, plaintext, mlkemPubB64 = null) {
  const recipientPub = Buffer.from(recipientPubB64, 'base64');
  if (recipientPub.length !== 32) throw new Error('recipient X25519 pubkey must be 32 bytes');
  if (mlkemPubB64) return sealV2(recipientPub, mlkemPubB64, plaintext);
  return sealV1(recipientPub, plaintext);
}

function sealV1(recipientPub, plaintext) {
  const eph = crypto.generateKeyPairSync('x25519');
  const ephPub = rawPublicOf(eph.publicKey);
  const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: rawToPublicKey(recipientPub) });
  // Salt binds the derived key to both endpoints (recipient + ephemeral pubkey).
  const key = Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.concat([recipientPub, ephPub]), HKDF_INFO, 32));
  const { iv, ct } = aesSeal(key, plaintext);
  return {
    v: 1,
    alg: 'x25519-hkdf-sha256-aes256gcm',
    epk: ephPub.toString('base64'),
    iv: iv.toString('base64'),
    ct: ct.toString('base64'),
  };
}

function sealV2(recipientPub, mlkemPubB64, plaintext) {
  const mlkemPub = Buffer.from(mlkemPubB64, 'base64');
  if (mlkemPub.length !== MLKEM_EK_LEN) throw new Error('recipient ML-KEM-768 pubkey must be 1184 bytes');

  const eph = crypto.generateKeyPairSync('x25519');
  const ephPub = rawPublicOf(eph.publicKey);
  const xShared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: rawToPublicKey(recipientPub) });
  const { sharedKey, ciphertext } = crypto.encapsulate(mlkemRawToPublicKey(mlkemPub));
  const kemCt = Buffer.from(ciphertext);
  const kemSs = Buffer.from(sharedKey);
  if (kemCt.length !== MLKEM_CT_LEN || kemSs.length !== 32) throw new Error('ML-KEM-768 encapsulation failed');

  const key = v2Key(xShared, kemSs, recipientPub, ephPub, mlkemPub, kemCt);
  const { iv, ct } = aesSeal(key, plaintext);
  return {
    v: 2,
    alg: 'x25519-mlkem768-hkdf-sha256-aes256gcm',
    epk: ephPub.toString('base64'),
    kem: kemCt.toString('base64'),
    iv: iv.toString('base64'),
    ct: ct.toString('base64'),
  };
}

function v2Key(xShared, kemSs, recipientPub, ephPub, mlkemPub, kemCt) {
  // Both shared secrets go in. Salt binds the key to both public keys and to
  // this encapsulation, the same way v1 binds recipientPub ‖ epk.
  const ikm = Buffer.concat([Buffer.from(xShared), Buffer.from(kemSs)]);
  const salt = Buffer.concat([recipientPub, ephPub, mlkemPub, kemCt]);
  return Buffer.from(crypto.hkdfSync('sha256', ikm, salt, HKDF_INFO_V2, 32));
}

function readOpenKey(privateKeyB64, mlkemSeedB64) {
  if (privateKeyB64 && typeof privateKeyB64 === 'object') {
    return {
      x25519: privateKeyB64.privateKeyB64 || null,
      mlkem: privateKeyB64.mlkemSeedB64 || mlkemSeedB64 || null,
    };
  }
  return { x25519: privateKeyB64, mlkem: mlkemSeedB64 || null };
}

/**
 * Open an envelope. `privateKeyB64` is the raw X25519 scalar, or
 * `{ privateKeyB64, mlkemSeedB64 }` from the wallet. v2 also needs the
 * ML-KEM seed (the third argument, or the object's mlkemSeedB64).
 */
export function open(envelope, privateKeyB64, mlkemSeedB64 = null) {
  if (!envelope || (envelope.v !== 1 && envelope.v !== 2)) throw new Error('unsupported chat-crypto envelope');
  const key = readOpenKey(privateKeyB64, mlkemSeedB64);
  if (envelope.v === 1) return openV1(envelope, key.x25519);
  return openV2(envelope, key.x25519, key.mlkem);
}

function openV1(envelope, privateKeyB64) {
  const scalar = Buffer.from(privateKeyB64, 'base64');
  if (scalar.length !== 32) throw new Error('X25519 private scalar must be 32 bytes');
  const priv = scalarToPrivateKey(scalar);
  const recipientPub = rawPublicOf(priv);
  const ephPub = Buffer.from(envelope.epk, 'base64');
  if (ephPub.length !== 32) throw new Error('bad chat-crypto envelope');
  const shared = crypto.diffieHellman({ privateKey: priv, publicKey: rawToPublicKey(ephPub) });
  const aesKey = Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.concat([recipientPub, ephPub]), HKDF_INFO, 32));
  return aesOpen(aesKey, envelope.iv, envelope.ct);
}

function openV2(envelope, privateKeyB64, mlkemSeedB64) {
  if (!mlkemSeedB64) throw new Error('v2 envelope needs the ML-KEM-768 seed');
  const scalar = Buffer.from(privateKeyB64, 'base64');
  const seed = Buffer.from(mlkemSeedB64, 'base64');
  if (scalar.length !== 32) throw new Error('X25519 private scalar must be 32 bytes');
  if (seed.length !== MLKEM_SEED_LEN) throw new Error('ML-KEM-768 seed must be 64 bytes');
  const ephPub = Buffer.from(envelope.epk, 'base64');
  const kemCt = Buffer.from(envelope.kem || '', 'base64');
  if (ephPub.length !== 32 || kemCt.length !== MLKEM_CT_LEN) throw new Error('bad chat-crypto envelope');

  const priv = scalarToPrivateKey(scalar);
  const recipientPub = rawPublicOf(priv);
  const xShared = crypto.diffieHellman({ privateKey: priv, publicKey: rawToPublicKey(ephPub) });
  const mlkemPriv = mlkemSeedToPrivateKey(seed);
  const mlkemPub = mlkemRawPublicOf(mlkemPriv);
  const kemSs = Buffer.from(crypto.decapsulate(mlkemPriv, kemCt));
  const aesKey = v2Key(xShared, kemSs, recipientPub, ephPub, mlkemPub, kemCt);
  return aesOpen(aesKey, envelope.iv, envelope.ct);
}

export function sealJSON(recipientPubB64, obj, mlkemPubB64 = null) {
  return seal(recipientPubB64, JSON.stringify(obj), mlkemPubB64);
}
export function openJSON(envelope, privateKeyB64, mlkemSeedB64 = null) {
  return JSON.parse(open(envelope, privateKeyB64, mlkemSeedB64));
}

/** True if `x` looks like a chat-crypto envelope (vs cleartext). */
export function isEnvelope(x) {
  if (!x || typeof x !== 'object' || typeof x.epk !== 'string' || typeof x.ct !== 'string') return false;
  if (x.v === 1) return true;
  return x.v === 2 && typeof x.kem === 'string';
}
