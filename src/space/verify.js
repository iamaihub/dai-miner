/**
 * A space is verified when a Solana or EVM wallet signs a fresh message
 * and dai_identity returns verdict HUMAN from a real scan.
 * A simulated fallback is not a human score.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { ethers } from 'ethers';
import { ed25519 } from '@noble/curves/ed25519';
import bs58 from 'bs58';

const nonces = new Map();
const NONCE_MS = 10 * 60 * 1000;

export function issueNonce(space) {
  const nonce = crypto.randomBytes(16).toString('hex');
  nonces.set(space, { nonce, at: Date.now() });
  return nonce;
}

export function messageFor(space, nonce) {
  return `DAI space verification\n${space}\n${nonce}`;
}

function takeNonce(space, nonce) {
  const row = nonces.get(space);
  nonces.delete(space);
  if (!row || row.nonce !== nonce) return false;
  return Date.now() - row.at < NONCE_MS;
}

function decodeBytes(value) {
  const text = String(value || '').trim();
  if (!text) return new Uint8Array();
  try { return bs58.decode(text); } catch { /* not base58 */ }
  try { return Buffer.from(text, 'base64'); } catch { return new Uint8Array(); }
}

export function verifySignature({ chain, address, message, signature }) {
  if (chain === 'evm') {
    let recovered = '';
    try { recovered = ethers.verifyMessage(message, signature); } catch { return false; }
    return recovered.toLowerCase() === String(address || '').toLowerCase();
  }
  if (chain === 'solana') {
    try {
      const msg = new TextEncoder().encode(message);
      const sig = decodeBytes(signature);
      const pub = bs58.decode(String(address || '').trim());
      if (sig.length !== 64 || pub.length !== 32) return false;
      return ed25519.verify(sig, msg, pub);
    } catch {
      return false;
    }
  }
  return false;
}

function textOf(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'object') {
    return textOf(value.identity || value.handle || value.username || value.name || value.domain || '');
  }
  return '';
}

/** First name a person would recognize: social, web3 domain, Farcaster, Human Passport, then display name. */
export function pickAlias(result) {
  const profile = result?.profile && typeof result.profile === 'object' ? result.profile : {};
  const links = Array.isArray(profile.links) ? profile.links : [];
  for (const link of links) {
    const handle = textOf(link).replace(/^@/, '');
    if (handle) return handle.slice(0, 64);
  }
  const domains = Array.isArray(profile.domains) ? profile.domains : [];
  for (const domain of domains) {
    const name = textOf(domain);
    if (name) return name.slice(0, 80);
  }
  const fc = result?.farcasterData || profile.farcasterData;
  const fcName = textOf(fc && (fc.username || fc.displayName)).replace(/^@/, '');
  if (fcName) return fcName.slice(0, 64);
  const hub = profile.identityHub || {};
  const hubName = textOf(hub.identityHubUsername || hub.username).replace(/^@/, '');
  if (hubName) return hubName.slice(0, 64);
  const passport = profile.humanPassport || profile.passport || result?.humanPassport;
  const passportName = (typeof passport === 'string' ? passport : textOf(passport)).replace(/^@/, '');
  if (passportName) return passportName.slice(0, 64);
  const display = textOf(profile.displayName);
  if (display) return display.slice(0, 64);
  return '';
}

function slimProfile(profile) {
  if (!profile || typeof profile !== 'object') return null;
  const links = Array.isArray(profile.links) ? profile.links.slice(0, 20) : [];
  return {
    address: profile.address || profile.resolvedAddress || '',
    displayName: profile.displayName || '',
    bio: typeof profile.bio === 'string' ? profile.bio.slice(0, 400) : '',
    avatar: profile.avatar || '',
    links,
    domains: Array.isArray(profile.domains) ? profile.domains.slice(0, 12) : [],
  };
}

export function humanScore(result) {
  if (!result || result.realDAIUsed !== true) return false;
  if (result.profile && result.profile.simulated) return false;
  return String(result.verdict || '').toUpperCase() === 'HUMAN';
}

export class SpaceBook {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'space-verified.json');
    this.rows = {};
    try { this.rows = JSON.parse(fs.readFileSync(this.file, 'utf8')); }
    catch { this.rows = {}; }
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.rows));
  }

  get(space) {
    return this.rows[space] || null;
  }

  findWallet(wallet) {
    const want = String(wallet || '').trim().toLowerCase();
    if (!want) return [];
    return Object.values(this.rows).filter(row => row.verified && String(row.address || '').toLowerCase() === want);
  }

  mark(space, record) {
    this.rows[space] = record;
    this.save();
  }
}

export function checkSignedProof({ chain, address, message, signature, space }) {
  const lines = String(message || '').split('\n');
  if (lines[0] !== 'DAI space verification' || lines[1] !== space || !lines[2]) return false;
  if (!takeNonce(space, lines[2])) return false;
  if (chain !== 'evm' && chain !== 'solana') return false;
  return verifySignature({ chain, address, message, signature });
}

export function recordFromScan(space, chain, address, result) {
  const verified = humanScore(result);
  return {
    space,
    chain,
    address,
    verdict: String(result?.verdict || 'UNCERTAIN'),
    confidence: Number(result?.confidence) || 0,
    reasoning: String(result?.reasoning || '').slice(0, 800),
    verified,
    alias: pickAlias(result),
    at: Date.now(),
    profile: slimProfile(result?.profile),
    signalsUsed: (Array.isArray(result?.signalsUsed) ? result.signalsUsed : [])
      .slice(0, 40)
      .map(row => row && (row.methodId || row.id || row.name))
      .filter(Boolean),
  };
}
