import crypto from 'crypto';
import { describe, expect, it } from 'vitest';
import { DAITransaction } from '../src/core/transaction.js';
import { canonicalize, canonicalTxPreimage, normalizeOpenapiInstruction } from '../src/core/openapi-instruction.js';
import { computeTxFieldsHash } from '../src/wallet/wallet.js';

// Locked with the SDK signers. Key order is sorted at every object.
const CANON = '{"info":{"title":"Bridge DAI","version":"1"},"openapi":"3.0.3","paths":{"/bridge":{"post":{"operationId":"bridgeTransfer","x-request":{"amount":"1.5","chain":"solana","dryRun":false,"hops":2}}}},"servers":[{"url":"https://agent.example/v1"}]}';
const HASH = '1756b59d80144cf624b07ab1f4b44361809bbdb44fa14a47a4043d1e0b194371';
const CURRENCY_HASH = '04ed3738a0c4512028971f5f308fcec10f831674b7fb228f7c426d3f595a6983';

const messy = {
  servers: [{ url: 'https://agent.example/v1' }],
  openapi: '3.0.3',
  info: { version: '1', title: 'Bridge DAI' },
  paths: {
    '/bridge': {
      post: {
        'x-request': { hops: 2, dryRun: false, chain: 'solana', amount: '1.5' },
        operationId: 'bridgeTransfer',
      },
    },
  },
};

const fields = {
  from: 'daiA', to: 'daiB', amount: 1_000_000_000, fee: 0,
  nonce: 1, timestamp: 1_700_000_000_000, memo: '',
};

describe('openapi instruction', () => {
  it('canonicalizes key order and keeps the operation extensions', () => {
    expect(canonicalize(normalizeOpenapiInstruction(messy))).toBe(CANON);
    expect(canonicalize(normalizeOpenapiInstruction(JSON.stringify(messy)))).toBe(CANON);
  });

  it('enters the hash after memo', () => {
    const tx = new DAITransaction({ ...fields, openapi: messy });
    const preimage = `{"from":"daiA","to":"daiB","amount":1000000000,"fee":0,"nonce":1,"timestamp":1700000000000,"memo":"","openapi":${CANON}}`;
    expect(canonicalTxPreimage({ ...fields, openapi: messy })).toBe(preimage);
    expect(crypto.createHash('sha256').update(preimage).digest('hex')).toBe(HASH);
    expect(tx.txHash).toBe(HASH);
    expect(computeTxFieldsHash({ ...fields, openapi: messy })).toBe(HASH);
    expect(tx.openapi.paths['/bridge'].post.operationId).toBe('bridgeTransfer');
  });

  it('absent and null leave the historical preimage unchanged', () => {
    const legacyFields = { from: 'daiA', to: 'daiB', amount: 1000, fee: 5, nonce: 1, timestamp: 1700000000000, memo: '' };
    const legacy = crypto.createHash('sha256').update(JSON.stringify(legacyFields)).digest('hex');
    expect(new DAITransaction(legacyFields).txHash).toBe(legacy);
    expect(new DAITransaction({ ...legacyFields, openapi: null }).txHash).toBe(legacy);
    expect(new DAITransaction({ ...legacyFields, openapi: '' }).txHash).toBe(legacy);
    expect(computeTxFieldsHash({ ...legacyFields, openapi: null })).toBe(legacy);
    expect('openapi' in JSON.parse(JSON.stringify(new DAITransaction(legacyFields).toJSON()))).toBe(false);
  });

  it('sits before a non-DAI currency', () => {
    const preimage = canonicalTxPreimage({ ...fields, openapi: messy, currency: 'aiBDT' });
    expect(preimage.endsWith(',"currency":"aiBDT"}')).toBe(true);
    expect(preimage.includes(`"openapi":${CANON},"currency":"aiBDT"`)).toBe(true);
    expect(new DAITransaction({ ...fields, openapi: messy, currency: 'aiBDT' }).txHash).toBe(CURRENCY_HASH);
    expect(new DAITransaction({ ...fields, openapi: messy, currency: 'DAI' }).txHash).toBe(HASH);
  });

  it('rejects a catalog, a missing operationId, and a bad version', () => {
    expect(() => normalizeOpenapiInstruction({
      ...messy,
      paths: { '/a': messy.paths['/bridge'], '/b': messy.paths['/bridge'] },
    })).toThrow(/exactly one path/);
    const twoOps = JSON.parse(JSON.stringify(messy));
    twoOps.paths['/bridge'].get = { operationId: 'read' };
    expect(() => normalizeOpenapiInstruction(twoOps)).toThrow(/exactly one operation/);
    const noId = JSON.parse(JSON.stringify(messy));
    delete noId.paths['/bridge'].post.operationId;
    expect(() => normalizeOpenapiInstruction(noId)).toThrow(/operationId/);
    expect(() => normalizeOpenapiInstruction({ ...messy, openapi: '2.0.0' })).toThrow(/3\.x\.y/);
    expect(() => normalizeOpenapiInstruction({ ...messy, info: { title: 'x', version: '  ' } })).toThrow(/info.version/);
  });

  it('keeps unicode unescaped and rejects an oversized document', () => {
    const doc = {
      openapi: '3.0.3',
      info: { title: 'мост', version: '1' },
      paths: { '/a': { post: { operationId: 'go' } } },
    };
    const canon = canonicalize(normalizeOpenapiInstruction(doc));
    expect(canon).toContain('мост');
    expect(canon).not.toContain('\\u');
    expect(() => normalizeOpenapiInstruction({
      ...doc,
      info: { title: 'x'.repeat(9000), version: '1' },
    })).toThrow(/8192/);
  });

  it('round-trips through JSON without changing the hash', () => {
    const tx = new DAITransaction({ ...fields, openapi: messy });
    const revived = DAITransaction.fromJSON(JSON.parse(JSON.stringify(tx.toJSON())));
    expect(revived.txHash).toBe(tx.txHash);
    expect(revived.openapi.paths['/bridge'].post['x-request'].hops).toBe(2);
  });

  it('treats a non-finite argument as invalid', () => {
    const bad = JSON.parse(JSON.stringify(messy));
    bad.paths['/bridge'].post['x-request'].hops = Infinity;
    // JSON.parse cannot carry Infinity; assign it on the object the signer would hash.
    expect(() => normalizeOpenapiInstruction(bad)).toThrow(/finite/);
  });
});
