# Public-job chat encryption — wire format

Public compute jobs are raced by miners the requester doesn't control, so the
**on-chain** record of the prompt and reply must be unreadable to everyone except the
requester. This document specifies the byte format so the **node, SDK, Electron app and
mobile wallet** all interoperate.

Reference implementation: [`src/security/chat-crypto.js`](src/security/chat-crypto.js).

## Model (recap)

| Job mode | On-chain | Who can read |
|----------|----------|--------------|
| `local` / `private` (own node) | cleartext | owner (searchable) |
| `public` (raced by the network) | **sealed** | owner only; racing miners see the prompt transiently in-flight |

Metadata (requester, miner, timing, tokens, fee, model) is public by design.

## Keys

Each wallet has an **X25519 encryption subkey** alongside its Ed25519 signing key.

- **X25519 derivation (deterministic, unchanged):** `scalar = HKDF-SHA256(ikm = <wallet signing secret>, salt = "", info = "dai-x25519-v1", len = 32)`. The node derives `ikm` from the wallet's Ed25519 signing private key; a mnemonic-based wallet may derive it from its seed instead — interop on this half depends only on the *published public key*.
- **X25519 public key:** the raw 32-byte point, base64. Published via `POST /api/wallet/register-key` as `encryptionPublicKey`.
- **ML-KEM-768 derivation (deterministic):** `seed = HKDF-SHA256(ikm = <same secret>, salt = "", info = "dai-mlkem768-v1", len = 64)`. That 64-byte string is the FIPS 203 `d || z` seed. Expand it with a FIPS 203 keygen (Node imports it as the PKCS#8 seed form of `id-alg-ml-kem-768`). The X25519 scalar does not change.
- **ML-KEM-768 public key:** the raw 1184-byte encapsulation key, base64. Published as `mlkemPublicKey` on the same register call, and sent on a job as `payload.requesterMlkemPublicKey`. A wallet that has not published it still receives v1 envelopes.

## Envelope (ECIES: X25519 → HKDF-SHA256 → AES-256-GCM)

`seal(recipientPubB64, plaintext) → envelope`:

1. Generate an ephemeral X25519 keypair `(esk, epk)`.
2. `shared = X25519(esk, recipientPub)` (32 bytes).
3. `key = HKDF-SHA256(ikm = shared, salt = recipientPub ‖ epk, info = "dai-chat-seal-v1", len = 32)`.
4. `iv = random(12)`.
5. `ct ‖ tag = AES-256-GCM(key, iv, plaintext)` (tag is the trailing 16 bytes).
6. Output:

```json
{
  "v": 1,
  "alg": "x25519-hkdf-sha256-aes256gcm",
  "epk": "<base64 raw 32-byte ephemeral public key>",
  "iv":  "<base64 12-byte IV>",
  "ct":  "<base64 (ciphertext ‖ 16-byte GCM tag)>"
}
```

`open(envelope, privateScalarB64) → plaintext` reverses it: recompute `shared = X25519(scalar, epk)`, the same HKDF, then AES-GCM decrypt (authentication via the tag).

## Envelope v2 (hybrid: X25519 + ML-KEM-768 → HKDF-SHA256 → AES-256-GCM)

`seal(recipientX25519B64, plaintext, recipientMlkemB64) → envelope` when the third argument is the raw 1184-byte key. Omit it and the result is v1 above. Already-sealed v1 records stay v1; they cannot be upgraded.

1. Generate an ephemeral X25519 keypair `(esk, epk)`.
2. `xShared = X25519(esk, recipientX25519)` (32 bytes).
3. `(kemCt, kemShared) = ML-KEM-768.Encaps(recipientMlkem)` — ciphertext is 1088 bytes, shared secret is 32 bytes.
4. `key = HKDF-SHA256(ikm = xShared ‖ kemShared, salt = recipientX25519 ‖ epk ‖ recipientMlkem ‖ kemCt, info = "dai-chat-seal-v2", len = 32)`.
5. `iv = random(12)`, then `ct ‖ tag = AES-256-GCM(key, iv, plaintext)` (tag is the trailing 16 bytes, no AAD).
6. Output:

```json
{
  "v": 2,
  "alg": "x25519-mlkem768-hkdf-sha256-aes256gcm",
  "epk": "<base64 raw 32-byte ephemeral X25519 public key>",
  "kem": "<base64 1088-byte ML-KEM-768 ciphertext>",
  "iv":  "<base64 12-byte IV>",
  "ct":  "<base64 (ciphertext ‖ 16-byte GCM tag)>"
}
```

`open` recomputes both shared secrets (X25519 against `epk`, ML-KEM-768.Decaps of `kem` with the 64-byte seed), the same HKDF, then AES-GCM. The ML-KEM public key in the salt is re-derived from the seed, not taken from the envelope. A missing or wrong seed fails. Implicit-rejection decapsulation of a tampered `kem` also fails the GCM tag.

`open` accepts the X25519 scalar plus the seed as a third argument, or as `{ privateKeyB64, mlkemSeedB64 }`.

Ed25519 addresses, block signatures, and gossip are not part of this. A chain signature stays 64 bytes.

All salts/info strings are ASCII. Base64 is standard (`+/=`).

Frozen check: `derive` of the ASCII secret `rust-interop` still yields the X25519 public key `KEuWmZUz5CWxn2QsMVq2ViPk6AQw5ZpFP7KYwiraiRs=`. The ML-KEM-768 public key for that same secret is pinned in `test/chat-crypto.test.js` (`RUST_INTEROP_MLKEM`). Copy that string before shipping another client.

## Where ciphers appear on-chain

- **`job-submitted` transition:** `{ promptPreview: null, promptCipher: <envelope>, encrypted: true }`.
- **Result `profile`:** `{ computeOutput: null, replyCipher: <envelope>, encrypted: true }`.

A public index that lacks the key skips these entirely (no plaintext leaks); the owner's
own node passes its chat private key to decrypt its history for local search/context.
v2 needs the ML-KEM seed as well as the X25519 scalar. The scalar alone still opens v1.

## Client responsibilities

| Client | Must do |
|--------|---------|
| **Node** | derives both keys, registers them, seals v2 when the ML-KEM key is known, decrypts owner history. Before a public job is gossiped or relayed, the node copies its X25519 and ML-KEM public keys onto the job payload when the client did not send them. Private and local jobs stay cleartext and are not stamped |
| **SDK** | register `encryptionPublicKey` and `mlkemPublicKey`; `open()` v1 and v2 replies. The iOS SDK still opens v1 only (its minimum OS has no ML-KEM in CryptoKit) and rejects a v2 envelope |
| **Electron** | uses local node (server-side decrypt); `window.daiMinerAPI.crypto.{seal,open}` for remote nodes. `seal` takes the ML-KEM public key as an optional third argument |
| **Mobile wallet** | the phone talks to a node. The node seals when it holds the wallet or the job carries both public keys |

Recommended libs for the raw-key form (skip the DER wrapping the node uses):
`@noble/curves/ed25519` (x25519) + `@noble/hashes/hkdf` + `@noble/post-quantum` (`ml_kem768`) + WebCrypto/`@noble/ciphers` AES-GCM.
The same 64-byte seed matches Node, `@noble/post-quantum`, BouncyCastle `MLKEMPrivateKeyParameters(ml_kem_768, seed)`, and `cryptography` `MLKEM768PrivateKey.from_seed_bytes` (cryptography ≥ 46).
