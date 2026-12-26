import test from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { ed25519 } from '@noble/curves/ed25519';
import bs58 from 'bs58';
import {
  issueNonce,
  messageFor,
  checkSignedProof,
  humanScore,
  recordFromScan,
  pickAlias,
} from '../src/space/verify.js';

const SPACE = 'dai' + '9c6d42a6445ee775de7496c22bb591e3f7f3a46c';

test('a real HUMAN score is required, and a simulation is not one', () => {
  assert.equal(humanScore({ verdict: 'HUMAN', realDAIUsed: true, profile: {} }), true);
  assert.equal(humanScore({ verdict: 'human', realDAIUsed: true }), true);
  assert.equal(humanScore({ verdict: 'HUMAN', realDAIUsed: false }), false);
  assert.equal(humanScore({ verdict: 'HUMAN', realDAIUsed: true, profile: { simulated: true } }), false);
  assert.equal(humanScore({ verdict: 'AI', realDAIUsed: true }), false);
  const stored = recordFromScan(SPACE, 'evm', '0x' + '11'.repeat(20), {
    verdict: 'HUMAN',
    realDAIUsed: false,
    profile: { simulated: true, displayName: 'nope' },
  });
  assert.equal(stored.verified, false);
  assert.equal(stored.alias, 'nope');
});

test('the alias is the first social, domain, farcaster, or passport name', () => {
  const human = { verdict: 'HUMAN', realDAIUsed: true };
  const social = recordFromScan(SPACE, 'evm', '0x' + 'ab'.repeat(20), {
    ...human,
    profile: {
      links: [{ platform: 'twitter', identity: '@bob' }],
      domains: ['bob.eth'],
      displayName: 'Bob',
    },
    farcasterData: { username: 'fcbob' },
  });
  assert.equal(social.alias, 'bob');
  assert.equal(social.verified, true);
  assert.equal(pickAlias({
    profile: { links: [], domains: ['bob.eth'], displayName: 'Bob' },
  }), 'bob.eth');
  assert.equal(pickAlias({
    profile: { displayName: 'Bob' },
    farcasterData: { username: 'fcbob' },
  }), 'fcbob');
  assert.equal(pickAlias({
    profile: { displayName: 'Bob', humanPassport: { handle: 'passport-bob' } },
  }), 'passport-bob');
  assert.equal(pickAlias({ profile: { displayName: 'Bob' } }), 'Bob');
});

test('an EVM signature of the space message is accepted once', async () => {
  const wallet = ethers.Wallet.createRandom();
  const nonce = issueNonce(SPACE);
  const message = messageFor(SPACE, nonce);
  const signature = await wallet.signMessage(message);
  assert.equal(checkSignedProof({
    chain: 'evm', address: wallet.address, message, signature, space: SPACE,
  }), true);
  assert.equal(checkSignedProof({
    chain: 'evm', address: wallet.address, message, signature, space: SPACE,
  }), false);
});

test('a Solana signature of the space message is accepted once', () => {
  const space = 'dai' + '3d459b3bc9c48a6695cae6b2ea4bc8f454bf00da';
  const secret = ed25519.utils.randomPrivateKey();
  const pub = ed25519.getPublicKey(secret);
  const address = bs58.encode(pub);
  const nonce = issueNonce(space);
  const message = messageFor(space, nonce);
  const signature = bs58.encode(ed25519.sign(new TextEncoder().encode(message), secret));
  assert.equal(checkSignedProof({
    chain: 'solana', address, message, signature, space,
  }), true);
  assert.equal(checkSignedProof({
    chain: 'solana', address, message, signature, space,
  }), false);
});
