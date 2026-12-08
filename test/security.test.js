import { describe, it, expect, vi, beforeEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLocalRequest, isTrulyLocalRequest, rejectNonLocalStateChange, isPublicPostPath, applyCorsHeaders } from '../src/security/api-security.js';
import { normalizeSkillId } from '../src/security/skill-id.js';
import { validateCoinbase } from '../src/consensus/coinbase-validator.js';
import { BLOCK_REWARD_UDAI, calculateBlockRewards } from '../src/rewards/reward.js';
import {
  verifyBrainEvent,
  verifyIpfsUpdate,
  verifyPeerRegistration,
  buildPeerRegistrationMessage,
  isPublicPeerHost,
} from '../src/security/bootnode-auth.js';
import { Wallet } from '../src/wallet/wallet.js';
import { sealWalletData, unsealWalletData } from '../src/security/wallet-crypto.js';
import { validateBlockChain } from '../src/consensus/block-validator.js';
import { DAIBlock } from '../src/core/block.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeRoot = path.resolve(here, '..');

describe('API security', () => {
  it('treats loopback addresses as local', () => {
    expect(isLocalRequest({ socket: { remoteAddress: '127.0.0.1' } })).toBe(true);
    expect(isLocalRequest({ socket: { remoteAddress: '10.0.0.5' } })).toBe(false);
  });

  it('allows /gossip from remote but blocks wallet mutations', () => {
    expect(isPublicPostPath('/gossip')).toBe(true);
    expect(isPublicPostPath('/api/mcp/execute')).toBe(false);
    const res = { statusCode: 200, end: () => {} };
    const remotePost = { method: 'POST', socket: { remoteAddress: '8.8.8.8' } };
    const blocked = rejectNonLocalStateChange(remotePost, res, '/api/tx/submit');
    expect(blocked).toBe(true);
    expect(res.statusCode).toBe(403);
    res.statusCode = 200;
    const gossipAllowed = rejectNonLocalStateChange(remotePost, res, '/gossip');
    expect(gossipAllowed).toBe(false);
  });

  it('treats nginx-proxied loopback as NOT truly local', () => {
    const proxied = { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '8.8.8.8' } };
    expect(isTrulyLocalRequest(proxied)).toBe(false);
    expect(isTrulyLocalRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: {} })).toBe(true);
  });

  it('does not reflect an untrusted browser origin on loopback (CSRF)', () => {
    const headers = {};
    const res = { setHeader: (k, v) => { headers[k] = v; } };
    applyCorsHeaders(
      { method: 'POST', socket: { remoteAddress: '127.0.0.1' }, headers: { origin: 'https://evil.example' } },
      res,
    );
    expect(headers['Access-Control-Allow-Origin']).toBeUndefined();
  });
});

describe('Skill ID validation', () => {
  it('accepts safe ids and rejects traversal attempts', () => {
    expect(normalizeSkillId('web_search')).toBe('web_search');
    expect(normalizeSkillId('../evil')).toBeNull();
    expect(normalizeSkillId('a/b')).toBeNull();
  });
});

describe('Network skill execution guard', () => {
  it('does not run network code while the skill is disabled, and runs it in the worker after enable', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dai-skill-gate-'));
    const brain = fs.mkdtempSync(path.join(os.tmpdir(), 'dai-brain-skill-gate-'));
    const env = { ...process.env, HOME: home, USERPROFILE: home, QVAC_DISABLED: '1', BRAIN_DATA_DIR: brain };
    delete env.NODE_OPTIONS;
    const res = spawnSync(process.execPath, [path.join(here, 'skill-network-gate.child.mjs')], {
      cwd: nodeRoot,
      env,
      encoding: 'utf8',
      timeout: 60000,
    });
    const out = `${res.stdout || ''}\n${res.stderr || ''}`;
    if (res.status !== 0) {
      throw new Error(`child exit ${res.status} signal ${res.signal}\n${out}`);
    }
    expect(out).toContain(`PASS network-skill-gate home=${home}`);
    expect(out).not.toContain('/home/bo/.dai-miner');
  }, 60000);
});

describe('Coinbase validation', () => {
  it('rejects inflated proposer reward', () => {
    const block = new DAIBlock({
      height: 1,
      previousHash: '0'.repeat(64),
      timestamp: Date.now(),
      minerWallet: 'daiabc',
      coinbaseReward: {
        totalNewSupply: BLOCK_REWARD_UDAI,
        proposerReward: BLOCK_REWARD_UDAI * 2,
        workerRewards: [],
      },
    });
    const check = validateCoinbase(block);
    expect(check.valid).toBe(false);
  });

  it('accepts valid empty-block coinbase', () => {
    // Under reward-v2 (active from height 1) an idle block is keepalive-only: it
    // mints KEEPALIVE_UDAI to the proposer, not a full block reward. Build the
    // canonical idle coinbase the same way the miner does, so it validates.
    const block = new DAIBlock({
      height: 1,
      previousHash: '0'.repeat(64),
      timestamp: Date.now(),
      minerWallet: 'daiabc',
      coinbaseReward: calculateBlockRewards([], 1, []),
    });
    expect(validateCoinbase(block).valid).toBe(true);
  });
});

describe('Bootnode auth', () => {
  it('rejects unsigned IPFS update', () => {
    const result = verifyIpfsUpdate({ minerWallet: 'daiabc', chain: 'QmTest', ts: Date.now() });
    expect(result.ok).toBe(false);
  });

  it('accepts signed IPFS update with valid miner signature', () => {
    const wallet = Wallet.generate();
    const ts = Date.now();
    const payload = { chain: 'QmTest', minerWallet: wallet.address, ts };
    const signature = wallet.sign(JSON.stringify(payload));
    const result = verifyIpfsUpdate({
      ...payload,
      signature,
      signingPublicKey: wallet.signingPublicKey,
    });
    expect(result.ok).toBe(true);
  });

  it('rejects IPFS update when wallet does not match signing key', () => {
    const wallet = Wallet.generate();
    const ts = Date.now();
    const payload = { chain: 'QmTest', minerWallet: 'daideadbeef', ts };
    const signature = wallet.sign(JSON.stringify(payload));
    const result = verifyIpfsUpdate({
      ...payload,
      signature,
      signingPublicKey: wallet.signingPublicKey,
    });
    expect(result.ok).toBe(false);
  });

  it('rejects peer registration with mismatched wallet', () => {
    const wallet = Wallet.generate();
    const ts = Date.now();
    const peerInfo = {
      wallet: 'dainotreal',
      host: 'miner.example.com',
      timestamp: ts,
      walletApiPort: 3456,
      p2pPort: null,
      methodsHash: 'abc',
      signingPublicKey: wallet.signingPublicKey,
      signature: wallet.sign(buildPeerRegistrationMessage({
        wallet: 'dainotreal',
        host: 'miner.example.com',
        timestamp: ts,
        walletApiPort: 3456,
        p2pPort: null,
        methodsHash: 'abc',
      })),
    };
    expect(verifyPeerRegistration(peerInfo).ok).toBe(false);
  });

  it('rejects peer registration when ports are tampered after signing', () => {
    const wallet = Wallet.generate();
    const ts = Date.now();
    const signed = {
      wallet: wallet.address,
      host: 'miner.example.com',
      timestamp: ts,
      walletApiPort: 3456,
      p2pPort: null,
      methodsHash: 'abc',
    };
    const peerInfo = {
      ...signed,
      walletApiPort: 9999,
      signingPublicKey: wallet.signingPublicKey,
      signature: wallet.sign(buildPeerRegistrationMessage(signed)),
    };
    expect(verifyPeerRegistration(peerInfo).ok).toBe(false);
  });

  it('accepts valid peer registration with bound wallet and signed ports', () => {
    const wallet = Wallet.generate();
    const ts = Date.now();
    const peerInfo = {
      wallet: wallet.address,
      host: 'miner.example.com',
      timestamp: ts,
      walletApiPort: 3456,
      p2pPort: 4001,
      methodsHash: 'abc',
      signingPublicKey: wallet.signingPublicKey,
      signature: wallet.sign(buildPeerRegistrationMessage({
        wallet: wallet.address,
        host: 'miner.example.com',
        timestamp: ts,
        walletApiPort: 3456,
        p2pPort: 4001,
        methodsHash: 'abc',
      })),
    };
    expect(verifyPeerRegistration(peerInfo).ok).toBe(true);
  });

  it('rejects private hosts unless explicitly allowed', () => {
    expect(isPublicPeerHost('192.168.1.5')).toBe(false);
    expect(isPublicPeerHost('192.168.1.5', { allowLocal: true })).toBe(true);
    expect(isPublicPeerHost('miner.iamai.kg')).toBe(true);
  });

  it('accepts a NAT follower registration (reachable:false) without a public host', () => {
    const wallet = Wallet.generate();
    const ts = Date.now();
    const signed = {
      wallet: wallet.address,
      host: 'localhost',        // not publicly reachable — allowed for a follower
      timestamp: ts,
      walletApiPort: 3456,
      p2pPort: null,
      methodsHash: 'abc',
      reachable: false,
    };
    const peerInfo = {
      ...signed,
      signingPublicKey: wallet.signingPublicKey,
      signature: wallet.sign(buildPeerRegistrationMessage(signed)),
    };
    const res = verifyPeerRegistration(peerInfo);
    expect(res.ok).toBe(true);
    expect(res.reachable).toBe(false);
  });

  it('still rejects a non-public host when the node claims to be reachable', () => {
    const wallet = Wallet.generate();
    const ts = Date.now();
    const signed = {
      wallet: wallet.address,
      host: 'localhost',
      timestamp: ts,
      walletApiPort: 3456,
      p2pPort: null,
      methodsHash: 'abc',
      // reachable omitted → defaults to true (legacy public-peer path)
    };
    const peerInfo = {
      ...signed,
      signingPublicKey: wallet.signingPublicKey,
      signature: wallet.sign(buildPeerRegistrationMessage(signed)),
    };
    const res = verifyPeerRegistration(peerInfo);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/publicly reachable/);
  });

  it('cannot forge reachable:false — signature is bound to the flag', () => {
    const wallet = Wallet.generate();
    const ts = Date.now();
    // Sign as a PUBLIC peer (legacy message, no reachable field)...
    const signedPublic = {
      wallet: wallet.address,
      host: 'localhost',
      timestamp: ts,
      walletApiPort: 3456,
      p2pPort: null,
      methodsHash: 'abc',
    };
    // ...then tamper the payload to claim follower status. The bootnode rebuilds
    // the message WITH reachable:false, so the signature no longer verifies.
    const peerInfo = {
      ...signedPublic,
      reachable: false,
      signingPublicKey: wallet.signingPublicKey,
      signature: wallet.sign(buildPeerRegistrationMessage(signedPublic)),
    };
    expect(verifyPeerRegistration(peerInfo).ok).toBe(false);
  });
});

describe('Wallet encryption', () => {
  it('auto-creates a machine-local key file', async () => {
    const { default: fs } = await import('fs');
    const { default: os } = await import('os');
    const { default: path } = await import('path');
    const keyPath = path.join(os.homedir(), '.dai-miner', '.wallet-key');
    const wallet = Wallet.generate();
    const { sealWalletData } = await import('../src/security/wallet-crypto.js');
    sealWalletData(wallet.toJSON());
    expect(fs.existsSync(keyPath)).toBe(true);
  });

  it('round-trips sealed wallet secrets', () => {
    const wallet = Wallet.generate();
    const sealed = sealWalletData(wallet.toJSON());
    expect(sealed.encrypted).toBe(true);
    expect(sealed.privateKey).toBeUndefined();
    const restored = unsealWalletData(sealed);
    expect(restored.privateKey).toBe(wallet.privateKey);
    expect(restored.signingPrivateKey).toBe(wallet.signingPrivateKey);
  });

  it('loads legacy plaintext wallet files', () => {
    const wallet = Wallet.generate();
    const plain = wallet.toJSON();
    const restored = unsealWalletData(plain);
    expect(restored.privateKey).toBe(wallet.privateKey);
  });
});

describe('IPFS chain validation', () => {
  it('rejects chain segment without valid PoW', () => {
    const genesis = new DAIBlock({
      height: 0,
      previousHash: '0'.repeat(64),
      timestamp: Date.now(),
      minerWallet: 'genesis',
      difficulty: 5,
      chainWork: '20',
    });
    genesis.blockHash = genesis.getHashSync();
    const fake = new DAIBlock({
      height: 1,
      previousHash: genesis.blockHash,
      timestamp: Date.now() + 1000,
      minerWallet: 'attacker',
      difficulty: 5,
      nonce: 0,
      coinbaseReward: {
        totalNewSupply: BLOCK_REWARD_UDAI,
        proposerReward: BLOCK_REWARD_UDAI,
        workerRewards: [],
      },
    });
    fake.meetsDifficultySync = () => true;
    const check = validateBlockChain([fake], [genesis]);
    expect(check.valid).toBe(false);
  });
});