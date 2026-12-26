import { describe, it, expect } from 'vitest';

describe('public chat jobs carry hybrid encryption keys', () => {
  async function nodeWith(wallet) {
    const { DAIMinerNode } = await import('../src/miner-node.js');
    const node = Object.create(DAIMinerNode.prototype);
    node.walletManager = {
      loadWallet(address) {
        if (wallet && wallet.throwOn === address) throw new Error('missing');
        return wallet;
      },
    };
    return node;
  }

  it('stamps a public job and seals the reply as envelope v2', async () => {
    const { deriveEncryptionKeypair, seal, open } = await import('../src/security/chat-crypto.js');
    const kp = deriveEncryptionKeypair('wallet-signing-private-key-pem');
    let ensured = 0;
    const wallet = {
      encryptionPublicKey: null,
      mlkemPublicKey: null,
      ensureEncryptionKeys() {
        ensured += 1;
        this.encryptionPublicKey = kp.publicKeyB64;
        this.mlkemPublicKey = kp.mlkemPublicKeyB64;
      },
    };
    const node = await nodeWith(wallet);
    const job = { requesterAddress: 'dai' + 'ab'.repeat(20), payload: { prompt: 'hello' } };
    const vis = node._chatVisibility(job);
    expect(ensured).toBe(1);
    expect(vis.encrypt).toBe(true);
    expect(vis.encPub).toBe(kp.publicKeyB64);
    expect(vis.mlkemPub).toBe(kp.mlkemPublicKeyB64);
    expect(job.payload.requesterEncryptionPublicKey).toBe(kp.publicKeyB64);
    expect(job.payload.requesterMlkemPublicKey).toBe(kp.mlkemPublicKeyB64);
    const env = seal(vis.encPub, 'hello', vis.mlkemPub);
    expect(env.v).toBe(2);
    expect(open(env, { privateKeyB64: kp.privateKeyB64, mlkemSeedB64: kp.mlkemSeedB64 })).toBe('hello');
  });

  it('leaves a private job cleartext and unstamped', async () => {
    const { deriveEncryptionKeypair } = await import('../src/security/chat-crypto.js');
    const kp = deriveEncryptionKeypair('wallet-signing-private-key-pem');
    const wallet = {
      encryptionPublicKey: kp.publicKeyB64,
      mlkemPublicKey: kp.mlkemPublicKeyB64,
      ensureEncryptionKeys() { throw new Error('should not run'); },
    };
    const node = await nodeWith(wallet);
    const job = {
      visibility: 'private',
      requesterAddress: 'dai' + 'ab'.repeat(20),
      payload: { prompt: 'local only' },
    };
    const vis = node._chatVisibility(job);
    expect(vis).toEqual({ encrypt: false, encPub: null, mlkemPub: null });
    expect(job.payload.requesterEncryptionPublicKey).toBeUndefined();
    expect(job.payload.requesterMlkemPublicKey).toBeUndefined();
  });

  it('does not replace keys the client already sent', async () => {
    const { deriveEncryptionKeypair } = await import('../src/security/chat-crypto.js');
    const kp = deriveEncryptionKeypair('wallet-signing-private-key-pem');
    const wallet = {
      encryptionPublicKey: kp.publicKeyB64,
      mlkemPublicKey: kp.mlkemPublicKeyB64,
      ensureEncryptionKeys() {},
    };
    const node = await nodeWith(wallet);
    const job = {
      requesterAddress: 'dai' + 'cd'.repeat(20),
      payload: {
        prompt: 'hello',
        requesterEncryptionPublicKey: 'client-x',
        requesterMlkemPublicKey: 'client-m',
      },
    };
    const vis = node._chatVisibility(job);
    expect(job.payload.requesterEncryptionPublicKey).toBe('client-x');
    expect(job.payload.requesterMlkemPublicKey).toBe('client-m');
    expect(vis.encPub).toBe(kp.publicKeyB64);
    expect(vis.mlkemPub).toBe(kp.mlkemPublicKeyB64);
  });

  it('stays cleartext when nobody has a key', async () => {
    const node = await nodeWith(null);
    const job = { requesterAddress: 'dai' + 'ef'.repeat(20), payload: { prompt: 'hello' } };
    const vis = node._chatVisibility(job);
    expect(vis).toEqual({ encrypt: false, encPub: null, mlkemPub: null });
    expect(job.payload.requesterEncryptionPublicKey).toBeUndefined();
  });
});
