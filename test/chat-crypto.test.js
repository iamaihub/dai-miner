import { describe, it, expect } from 'vitest';
import { deriveEncryptionKeypair, seal, open, sealJSON, openJSON, isEnvelope } from '../src/security/chat-crypto.js';

describe('chat-crypto (public-job encryption)', () => {
  const kp = deriveEncryptionKeypair('wallet-signing-private-key-pem');

  it('derives a deterministic 32-byte X25519 keypair from a stable secret', () => {
    const again = deriveEncryptionKeypair('wallet-signing-private-key-pem');
    expect(kp.publicKeyB64).toBe(again.publicKeyB64);
    expect(Buffer.from(kp.publicKeyB64, 'base64')).toHaveLength(32);
    expect(Buffer.from(kp.privateKeyB64, 'base64')).toHaveLength(32);
    // A different secret yields a different key.
    expect(deriveEncryptionKeypair('other').publicKeyB64).not.toBe(kp.publicKeyB64);
  });

  it('seals and opens a round-trip', () => {
    const env = seal(kp.publicKeyB64, 'what is the capital of Georgia?');
    expect(isEnvelope(env)).toBe(true);
    expect(env.alg).toBe('x25519-hkdf-sha256-aes256gcm');
    expect(open(env, kp.privateKeyB64)).toBe('what is the capital of Georgia?');
  });

  it('produces a fresh ephemeral key each time (nondeterministic ciphertext)', () => {
    const a = seal(kp.publicKeyB64, 'same message');
    const b = seal(kp.publicKeyB64, 'same message');
    expect(a.ct).not.toBe(b.ct);
    expect(a.epk).not.toBe(b.epk);
    expect(open(a, kp.privateKeyB64)).toBe(open(b, kp.privateKeyB64));
  });

  it('the wrong private key cannot open (GCM tag fails)', () => {
    const other = deriveEncryptionKeypair('someone-else');
    const env = seal(kp.publicKeyB64, 'secret');
    expect(() => open(env, other.privateKeyB64)).toThrow();
  });

  it('rejects a tampered ciphertext', () => {
    const env = seal(kp.publicKeyB64, 'secret');
    const bytes = Buffer.from(env.ct, 'base64'); bytes[0] ^= 0xff;
    expect(() => open({ ...env, ct: bytes.toString('base64') }, kp.privateKeyB64)).toThrow();
  });

  it('sealJSON/openJSON round-trips structured content', () => {
    const env = sealJSON(kp.publicKeyB64, { prompt: 'hi', reply: 'hello', model: 'qwen3-1.7b' });
    expect(openJSON(env, kp.privateKeyB64)).toEqual({ prompt: 'hi', reply: 'hello', model: 'qwen3-1.7b' });
  });

  it('rejects a malformed recipient key', () => {
    expect(() => seal(Buffer.alloc(10).toString('base64'), 'x')).toThrow(/32 bytes/);
  });

  it('keeps the X25519 half pinned and adds a deterministic ML-KEM-768 key', () => {
    const pinned = deriveEncryptionKeypair('rust-interop');
    expect(pinned.publicKeyB64).toBe('KEuWmZUz5CWxn2QsMVq2ViPk6AQw5ZpFP7KYwiraiRs=');
    expect(Buffer.from(pinned.mlkemSeedB64, 'base64')).toHaveLength(64);
    expect(Buffer.from(pinned.mlkemPublicKeyB64, 'base64')).toHaveLength(1184);
    expect(pinned.mlkemPublicKeyB64).toBe(RUST_INTEROP_MLKEM);
    expect(deriveEncryptionKeypair('other').mlkemPublicKeyB64).not.toBe(pinned.mlkemPublicKeyB64);
  });

  it('seals v2 when the ML-KEM public key is passed, and v1 when it is not', () => {
    const v1 = seal(kp.publicKeyB64, 'still v1');
    expect(v1.v).toBe(1);
    expect(v1.kem).toBeUndefined();
    expect(open(v1, kp.privateKeyB64)).toBe('still v1');

    const env = seal(kp.publicKeyB64, 'hybrid question', kp.mlkemPublicKeyB64);
    expect(isEnvelope(env)).toBe(true);
    expect(env.v).toBe(2);
    expect(env.alg).toBe('x25519-mlkem768-hkdf-sha256-aes256gcm');
    expect(Buffer.from(env.kem, 'base64')).toHaveLength(1088);
    const material = { privateKeyB64: kp.privateKeyB64, mlkemSeedB64: kp.mlkemSeedB64 };
    expect(open(env, material)).toBe('hybrid question');
    expect(open(env, kp.privateKeyB64, kp.mlkemSeedB64)).toBe('hybrid question');
  });

  it('v2 fails closed on the wrong seed, a missing seed, or a tampered ciphertext', () => {
    const env = seal(kp.publicKeyB64, 'secret', kp.mlkemPublicKeyB64);
    const other = deriveEncryptionKeypair('someone-else');
    expect(() => open(env, kp.privateKeyB64)).toThrow(/ML-KEM/);
    expect(() => open(env, { privateKeyB64: kp.privateKeyB64, mlkemSeedB64: other.mlkemSeedB64 })).toThrow();
    const bytes = Buffer.from(env.ct, 'base64'); bytes[0] ^= 0xff;
    expect(() => open({ ...env, ct: bytes.toString('base64') }, kp.privateKeyB64, kp.mlkemSeedB64)).toThrow();
    const kem = Buffer.from(env.kem, 'base64'); kem[0] ^= 0xff;
    expect(() => open({ ...env, kem: kem.toString('base64') }, kp.privateKeyB64, kp.mlkemSeedB64)).toThrow();
  });

  it('rejects a malformed ML-KEM public key instead of falling back to v1', () => {
    expect(() => seal(kp.publicKeyB64, 'x', Buffer.alloc(32).toString('base64'))).toThrow(/1184/);
  });
});

// Frozen ML-KEM-768 encapsulation key for deriveEncryptionKeypair('rust-interop').
// Other clients must reproduce this before they seal v2.
const RUST_INTEROP_MLKEM = 't1Z+1RN3WqRkXdZq/Qo5qsl4DBwpR6wDaEE8x5ckiqcdhtFl+HjG1NR0h1kaNSKimpplBceOy2NVfROxD+RUPliUlWc2SwRKwwpjH2hHdFyJZRJ26rwIS8KWaow/dIS+3xaVKgWrKOB97fYksqK+xqYZLMmnN+IqfYO3YGVGvoR5U3WUPayim5lerCi6eCx+/bTAFJTOyAxCHypYGUsckVGc5Ltuk2g5sniAF6sCPmVZx2Aftlqv5zeCC+BcXNaqclI8O/vPngB+kdxwnvfHSXbFoglzGTFd1kO1V5Z+6kZZbHSvxSUIIpy/6LMCf3eZJSqEdLFdf4qIBjSuXOu5laFdcQETSEV3o4UZ/RfDX9micGmOiiVa6EksPlqqxfjNnoYZ5BMP6WGXSopHL6ItEDoSO5VIq2ZVZceDN5Rhehxx3VC99LoFpulrNBC3BAZEUGBKh2Vpz5JQnawEV6qiTxS90soB/ABoiqMSDnMUB0rHkcE5xFRL9ADPQuk1T/yxyLZ/J8wHcCaN7yKpIUSHGtxXxLuBhqsl0UIlMBlUauKe56EIdiO82aVt/xGPTzuKeMqAJHKnIhISMMgcEpMWVcqg9wZ9MOSW7riugIWBzEMP/Mh5dcRQ9qdO2IdJLLAQwfZWFCBgFhAcoMmCMAamecQBqPdZCJw7K9MtckMKOOIrj1x7WEVwRHeGT7YiiLNyuzIBxbANG/NbEzUqttq5cdZjUbmRvTGP0igAA0S1n1ITeIdzSeZAAjfPHwvErLpjsQqqc7u0RZRoCJTN6ROXzvFoAqIOMQcxgsFTapd+gfo8NBpjKwCy3NCaySfGlaK1q6FCq9dZ2tc3kdBAtIu4Kja8ixBBB/JJrTeb+SIJ4maThGUZHvssx7QTFUEmcgGUMEAwTGUY9XtoRjytQXaatXIaDVqA8TfA7fvHL6J0pDJ8LiEEEjVN72mnpZaWk5mp9PITGhcV9+McsJLO+LA4TbSjNhMre0CgVYyPLEaOz6iQFql89IShotpGPWB/xKp9tTPI2Dy1smuOHCDE0pmzZ9MtWolf0SAmOIVKxQBDiNFKTTC5ZyaF4YR7XSN5SNc2TcwStZAgRTcGzfwUOnZbsXgp6ICPmOI2zLqeqMhl6pQqHDlIjlgXSzacpvM5dHyDdLq6ReeECNZmOyBnQovOpDs+GCVVdnOHwLwtzmO8Ibc0R4vO+2t0nzx4HUI1NhkfPaGKN9kgJ2EHY/wi+hxEnRK9uzU7hhaZPmx23HlDV5R7sFSoIIIPXvKak4ET6CMEEfWjwTIejgYymOgZ8WWZQatiGLM/wRw+1oqd6qBA1rpTn8IW4mmnXhMO+sJCAZvKuvNzGhBL0yMSvBd50vRztlK/7/F5Ide1VTSjjEqg8YF77QEnHxxPoLd3WSV2xFZzAeahk/I0nnRxZ8KN/bBpe7RxT0etehIki1lm+5qPsaw1DYWjiTwxaGdkr3JabyrGsnZUissOG1RLrwJ+CMSMESi4txcOyBMJpkUKz5cGnqyGo9JRMYuha4Q9UOUQIgCu2fOf3gXWb6kyidRUCQVm3s+oTG4AqR3btu5RrjIXwr8=';
