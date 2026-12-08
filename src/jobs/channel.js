/**
 * Unidirectional session channel.
 *
 * The requester locks a cap, then signs each tick. The chain stores the state
 * hash and receiptHash, never the receipt text. Short jobs do not use this.
 * Both signatures are over the SHA-256 hex of the canonical state bytes.
 * ML-DSA fields are not inside that hash. An Ed25519-only state is rejected.
 */

import crypto from 'crypto';
import { Wallet } from '../wallet/wallet.js';
import { CHANNEL_CHALLENGE_BLOCKS } from '../consensus/channel.js';
import { DAI_DECIMALS } from '../rewards/reward.js';
import { seal } from '../security/chat-crypto.js';
import { ESCROW_ADDRESS } from '../p2p/escrow.js';

export { CHANNEL_CHALLENGE_BLOCKS, ESCROW_ADDRESS };

export const EMPTY_RECEIPT_HASH = crypto.createHash('sha256').update('').digest('hex');

const CHANNEL_TYPES = new Set([
  'channel-open', 'channel-topup', 'channel-state', 'channel-close', 'channel-settle',
]);

export function isChannelTransition(t) {
  return !!t && CHANNEL_TYPES.has(t.type);
}

export function channelTransitionKey(t) {
  if (!isChannelTransition(t)) return null;
  const id = t.channelId;
  if (!id) return null;
  if (t.type === 'channel-open' || t.type === 'channel-settle' || t.type === 'channel-close') {
    return `${t.type}:${id}`;
  }
  if (t.type === 'channel-state') return `channel-state:${id}:${t.seq}`;
  if (t.type === 'channel-topup') return `channel-topup:${id}:${t.cap}`;
  return null;
}

function asDaiAddress(value, label) {
  if (typeof value !== 'string' || !/^dai[0-9a-f]{40}$/.test(value)) {
    throw new Error(`${label} is not a dai address`);
  }
  return value;
}

function asHex64(value, label) {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    throw new Error(`${label} must be 64 hex characters`);
  }
  return value;
}

function asInt(value, label, min = 0) {
  if (!Number.isInteger(value) || value < min) throw new Error(`${label} must be an integer`);
  return value;
}

/** Canonical state JSON. Fixed key order, no whitespace, no signature fields. */
export function canonicalStateBytes(state) {
  const body = {
    v: 1,
    channelId: state.channelId,
    seq: state.seq,
    cap: state.cap,
    spent: state.spent,
    receiptHash: state.receiptHash,
    provider: state.provider,
    requester: state.requester,
    subject: { kind: state.subject.kind, id: state.subject.id },
    expires: state.expires,
  };
  return JSON.stringify(body);
}

export function stateHash(state) {
  return crypto.createHash('sha256').update(canonicalStateBytes(state), 'utf8').digest('hex');
}

export function chainReceiptHash(prevHash, line) {
  return crypto.createHash('sha256').update(`${prevHash}\n${line}`, 'utf8').digest('hex');
}

export function normalizeState(input) {
  if (!input || typeof input !== 'object') throw new Error('state is required');
  if (input.v !== 1) throw new Error('channel version must be 1');
  const subject = input.subject || {};
  if (typeof subject.kind !== 'string' || !subject.kind || typeof subject.id !== 'string' || !subject.id) {
    throw new Error('subject is required');
  }
  const state = {
    v: 1,
    channelId: asHex64(input.channelId, 'channelId'),
    seq: asInt(input.seq, 'seq'),
    cap: asInt(input.cap, 'cap', 1),
    spent: asInt(input.spent, 'spent'),
    receiptHash: asHex64(input.receiptHash, 'receiptHash'),
    provider: asDaiAddress(input.provider, 'provider'),
    requester: asDaiAddress(input.requester, 'requester'),
    subject: { kind: subject.kind, id: subject.id },
    expires: asInt(input.expires, 'expires', 1),
  };
  if (state.spent > state.cap) throw new Error('spent above cap');
  if (state.provider === state.requester) throw new Error('provider and requester are the same');
  return state;
}

export function signChannelState(wallet, state) {
  const body = normalizeState(state);
  const hash = stateHash(body);
  const signed = wallet.signHybrid(hash);
  return {
    ...body,
    signingPublicKey: wallet.signingPublicKey,
    signature: signed.signature,
    mldsaSignature: signed.mldsaSignature,
    mldsaPublicKey: signed.mldsaPublicKey,
  };
}

function canonicalCloseBytes(channelId, hash) {
  return JSON.stringify({ v: 1, type: 'channel-close', channelId, stateHash: hash });
}

function canonicalSettleBytes(state) {
  return JSON.stringify({
    v: 1,
    type: 'channel-settle',
    channelId: state.channelId,
    seq: state.seq,
    cap: state.cap,
    spent: state.spent,
    receiptHash: state.receiptHash,
  });
}

/**
 * Why the wallet must refuse to auto-sign. Null when the tick is inside the
 * rule the operator accepted on the ATTENTION card.
 */
export function channelAutoSignReason(prev, next, { quotedTick, allowance, now, accepted, line } = {}) {
  if (accepted !== true && allowance?.autoSign !== true) return 'auto-sign not accepted';
  if (!allowance || allowance.revoked) return 'no allowance';
  let body;
  let previous;
  try {
    previous = normalizeState(prev);
    body = normalizeState(next);
  } catch (e) {
    return e.message;
  }
  if (body.subject.kind !== allowance.subject?.kind || body.subject.id !== allowance.subject?.id) {
    return 'subject does not match the allowance';
  }
  const maxDai = Number(allowance.limits?.maxDai);
  const maxU = Number.isFinite(maxDai) ? Math.round(maxDai * DAI_DECIMALS) : 0;
  if (body.cap > maxU || body.spent > maxU) return 'above the allowance DAI limit';
  if (!Number.isInteger(now) || body.expires <= now || (allowance.expires && allowance.expires <= now)) {
    return 'allowance expired';
  }
  if (body.channelId !== previous.channelId || body.provider !== previous.provider
    || body.requester !== previous.requester || body.expires !== previous.expires
    || body.subject.kind !== previous.subject.kind || body.subject.id !== previous.subject.id) {
    return 'state identity changed';
  }
  if (body.cap !== previous.cap) return 'cap changed';
  if (body.seq !== previous.seq + 1) return 'seq is not the next tick';
  const delta = body.spent - previous.spent;
  if (!Number.isInteger(quotedTick) || quotedTick < 1) return 'quote is not a tick';
  if (delta < 1 || delta > quotedTick) return 'spent jumps by more than the quoted tick';
  if (typeof line !== 'string') return 'receipt line is required';
  if (body.receiptHash !== chainReceiptHash(previous.receiptHash, line)) return 'receipt hash does not chain';
  return null;
}

/** Sign the next tick, or throw the refusal reason. Does not sign a blank state. */
export function autoSignChannelState(wallet, input) {
  const reason = channelAutoSignReason(input.prev, input.next, input);
  if (reason) throw new Error(reason);
  return signChannelState(wallet, input.next);
}

export function nextTickState(prev, { tick, line }) {
  const previous = normalizeState(prev);
  return normalizeState({
    ...previous,
    seq: previous.seq + 1,
    spent: previous.spent + tick,
    receiptHash: chainReceiptHash(previous.receiptHash, line),
  });
}

/**
 * Quote, auto-sign, gossip, then run the call. A refusal returns the receipt
 * lines so far and does not run the call.
 */
export async function runSessionStep({
  channel, quotedTick, line, allowance, accepted, now, sign, gossip, call, receiptLines = [],
}) {
  const lines = receiptLines.slice();
  let next;
  try {
    next = nextTickState(channel, { tick: quotedTick, line });
  } catch (e) {
    return { ok: false, error: e.message, receiptLines: lines, channel };
  }
  let signed;
  try {
    signed = await sign({ prev: channel, next, quotedTick, allowance, now, accepted, line });
  } catch (e) {
    return { ok: false, error: e.message || String(e), receiptLines: lines, channel };
  }
  const transition = { type: 'channel-state', ...signed };
  if (gossip) await gossip(transition);
  const output = call ? await call() : null;
  lines.push(line);
  return { ok: true, channel: signed, output, receiptLines: lines, transition };
}

/** Seal a receipt body that leaves the machine. v1 (X25519 alone) is refused. */
export function sealReceiptForPeer(x25519PubB64, mlkemPubB64, plaintext) {
  if (!mlkemPubB64) throw new Error('receipt seal requires ML-KEM-768');
  const env = seal(x25519PubB64, plaintext, mlkemPubB64);
  if (!env || env.v !== 2) throw new Error('receipt seal must be chat seal v2');
  return env;
}

function verifyHybrid(stateOrBytes, sig, pinned, verify) {
  const data = typeof stateOrBytes === 'string' ? stateOrBytes : stateHash(stateOrBytes);
  const edPub = sig.signingPublicKey;
  const edSig = sig.signature;
  const mldsaPub = sig.mldsaPublicKey;
  const mldsaSig = sig.mldsaSignature;
  if (typeof mldsaPub !== 'string' || !mldsaPub || typeof mldsaSig !== 'string' || !mldsaSig) {
    return 'hybrid signature required';
  }
  const derived = Wallet.deriveAddressFromSigningKey(edPub);
  if (!derived) return 'grantor is not the signing key';
  const why = verify(edPub, data, edSig, mldsaPub, mldsaSig, pinned || mldsaPub);
  if (why) return why;
  return { address: derived, pin: mldsaPub };
}

function rememberPin(ledger, address, pin) {
  const current = ledger.mldsaKeys.get(address) || null;
  if (current && current !== pin) return 'ml-dsa key mismatch';
  if (!current) ledger.mldsaKeys.set(address, pin);
  return null;
}

function storeFrom(state, extra = {}) {
  return {
    ...normalizeState(state),
    status: extra.status || 'open',
    closeHeight: extra.closeHeight ?? null,
  };
}

function applyOpen(ledger, t, verify) {
  let state;
  try { state = normalizeState(t); } catch { return false; }
  if (state.seq !== 0 || state.spent !== 0 || state.receiptHash !== EMPTY_RECEIPT_HASH) return false;
  const existing = ledger.channels.get(state.channelId);
  if (existing) return existing.seq === 0 && existing.cap === state.cap;
  const pinned = ledger.mldsaKeys.get(state.requester) || null;
  const checked = verifyHybrid(state, t, pinned, verify);
  if (typeof checked === 'string') return false;
  if (checked.address !== state.requester) return false;
  const pinnedNow = ledger.mldsaKeys.get(state.requester) || null;
  if (pinnedNow && pinnedNow !== checked.pin) return false;
  if (!ledger._debit(state.requester, state.cap)) return false;
  ledger._credit(ESCROW_ADDRESS, state.cap);
  if (!pinnedNow) ledger.mldsaKeys.set(state.requester, checked.pin);
  ledger.channels.set(state.channelId, storeFrom(state, { status: 'open' }));
  return true;
}

function applyTopup(ledger, t, verify) {
  let state;
  try { state = normalizeState(t); } catch { return false; }
  const prev = ledger.channels.get(state.channelId);
  if (!prev || prev.status === 'settled') return false;
  if (state.seq !== prev.seq || state.spent !== prev.spent || state.receiptHash !== prev.receiptHash) return false;
  if (state.cap <= prev.cap) return false;
  if (state.provider !== prev.provider || state.requester !== prev.requester || state.expires !== prev.expires) return false;
  if (state.subject.kind !== prev.subject.kind || state.subject.id !== prev.subject.id) return false;
  const pinned = ledger.mldsaKeys.get(state.requester) || null;
  const checked = verifyHybrid(state, t, pinned, verify);
  if (typeof checked === 'string' || checked.address !== state.requester) return false;
  const amount = state.cap - prev.cap;
  if (!ledger._debit(state.requester, amount)) return false;
  ledger._credit(ESCROW_ADDRESS, amount);
  prev.cap = state.cap;
  return true;
}

function applyState(ledger, t, verify) {
  let state;
  try { state = normalizeState(t); } catch { return false; }
  const prev = ledger.channels.get(state.channelId);
  if (!prev || prev.status === 'settled') return false;
  if (state.seq <= prev.seq) return false;
  if (state.spent < prev.spent || state.spent > state.cap || state.cap !== prev.cap) return false;
  if (state.provider !== prev.provider || state.requester !== prev.requester || state.expires !== prev.expires) return false;
  if (state.subject.kind !== prev.subject.kind || state.subject.id !== prev.subject.id) return false;
  // The receipt line is not in the block, so the ledger cannot recompute the
  // chain. It only requires a new hash. Auto-sign checks the preimage.
  if (state.receiptHash === prev.receiptHash) return false;
  const pinned = ledger.mldsaKeys.get(state.requester) || null;
  const checked = verifyHybrid(state, t, pinned, verify);
  if (typeof checked === 'string' || checked.address !== state.requester) return false;
  prev.seq = state.seq;
  prev.spent = state.spent;
  prev.receiptHash = state.receiptHash;
  return true;
}

function applyClose(ledger, t, height, verify) {
  if (!Number.isInteger(height) || height < 0) return false;
  let state;
  try { state = normalizeState(t); } catch { return false; }
  const prev = ledger.channels.get(state.channelId);
  if (!prev || prev.status === 'settled') return false;
  if (state.provider !== prev.provider || state.requester !== prev.requester) return false;
  if (state.seq < prev.seq || state.spent < prev.spent || state.cap !== prev.cap) return false;
  const pinned = ledger.mldsaKeys.get(state.requester) || null;
  const stateSig = {
    signingPublicKey: t.stateSigningPublicKey || t.signingPublicKey,
    signature: t.stateSignature || t.signature,
    mldsaPublicKey: t.stateMldsaPublicKey || t.mldsaPublicKey,
    mldsaSignature: t.stateMldsaSignature || t.mldsaSignature,
  };
  const stateOk = verifyHybrid(state, stateSig, pinned, verify);
  if (typeof stateOk === 'string' || stateOk.address !== state.requester) return false;
  const hash = stateHash(state);
  const closeBytes = canonicalCloseBytes(state.channelId, hash);
  const closerPinned = ledger.mldsaKeys.get(t.closer) || null;
  const closeOk = verifyHybrid(closeBytes, t, closerPinned, verify);
  if (typeof closeOk === 'string') return false;
  if (closeOk.address !== t.closer) return false;
  if (t.closer !== state.requester && t.closer !== state.provider) return false;
  if (rememberPin(ledger, t.closer, closeOk.pin)) return false;
  if (state.seq > prev.seq) {
    prev.seq = state.seq;
    prev.spent = state.spent;
    prev.receiptHash = state.receiptHash;
  }
  if (prev.status !== 'closing') {
    prev.status = 'closing';
    prev.closeHeight = height;
  }
  return true;
}

function applySettle(ledger, t, height, miner, verify) {
  const prev = ledger.channels.get(t.channelId);
  if (!prev) return false;
  if (prev.status === 'settled') return true;
  if (prev.status !== 'closing' || !Number.isInteger(prev.closeHeight)) return false;
  if (!Number.isInteger(height) || height < prev.closeHeight + CHANNEL_CHALLENGE_BLOCKS) return false;
  let claimed;
  try {
    claimed = normalizeState({ ...prev, ...t, v: 1 });
  } catch { return false; }
  if (claimed.seq !== prev.seq || claimed.spent !== prev.spent || claimed.cap !== prev.cap) return false;
  if (claimed.receiptHash !== prev.receiptHash) return false;
  const bytes = canonicalSettleBytes(prev);
  const pinned = ledger.mldsaKeys.get(miner) || null;
  const checked = verifyHybrid(bytes, t, pinned, verify);
  if (typeof checked === 'string') return false;
  if (!miner || checked.address !== miner) return false;
  const pinnedNow = ledger.mldsaKeys.get(miner) || null;
  if (pinnedNow && pinnedNow !== checked.pin) return false;
  if (ledger.getBalance(ESCROW_ADDRESS) < prev.cap) return false;
  if (!ledger._debit(ESCROW_ADDRESS, prev.cap)) return false;
  if (prev.spent > 0) ledger._credit(prev.provider, prev.spent);
  const refund = prev.cap - prev.spent;
  if (refund > 0) ledger._credit(prev.requester, refund);
  prev.status = 'settled';
  if (!pinnedNow) ledger.mldsaKeys.set(miner, checked.pin);
  return true;
}

export function signClose(wallet, state) {
  const body = normalizeState(state);
  const hash = stateHash(body);
  const signed = wallet.signHybrid(canonicalCloseBytes(body.channelId, hash));
  return {
    type: 'channel-close',
    ...body,
    stateSigningPublicKey: state.signingPublicKey,
    stateSignature: state.signature,
    stateMldsaPublicKey: state.mldsaPublicKey,
    stateMldsaSignature: state.mldsaSignature,
    closer: wallet.address,
    signingPublicKey: wallet.signingPublicKey,
    signature: signed.signature,
    mldsaSignature: signed.mldsaSignature,
    mldsaPublicKey: signed.mldsaPublicKey,
  };
}

export function signSettle(wallet, state) {
  const body = normalizeState(state);
  const signed = wallet.signHybrid(canonicalSettleBytes(body));
  return {
    type: 'channel-settle',
    ...body,
    signingPublicKey: wallet.signingPublicKey,
    signature: signed.signature,
    mldsaSignature: signed.mldsaSignature,
    mldsaPublicKey: signed.mldsaPublicKey,
  };
}

/**
 * Apply one channel transition to a ledger. Returns false when it is rejected.
 * A rejected open does not debit. A second settle is a no-op.
 */
export function applyChannelTransition(ledger, t, ctx = {}) {
  if (!isChannelTransition(t) || !ledger?.channels) return false;
  const verify = ctx.verify || Wallet.authorizeSignature;
  const height = Number.isInteger(ctx.height) ? ctx.height : null;
  try {
    if (t.type === 'channel-open') return applyOpen(ledger, t, verify);
    if (t.type === 'channel-topup') return applyTopup(ledger, t, verify);
    if (t.type === 'channel-state') return applyState(ledger, t, verify);
    if (t.type === 'channel-close') return applyClose(ledger, t, height, verify);
    if (t.type === 'channel-settle') return applySettle(ledger, t, height, ctx.miner || null, verify);
  } catch {
    return false;
  }
  return false;
}

/** Crypto check used before a gossiped transition is queued. Does not move a balance. */
export function verifyChannelTransition(t, pinnedFor) {
  if (!isChannelTransition(t)) return false;
  const verify = Wallet.authorizeSignature;
  try {
    if (t.type === 'channel-settle') {
      const bytes = canonicalSettleBytes(t);
      const pin = pinnedFor?.(t.signingPublicKey && Wallet.deriveAddressFromSigningKey(t.signingPublicKey)) || null;
      return typeof verifyHybrid(bytes, t, pin, verify) !== 'string';
    }
    if (t.type === 'channel-close') {
      const state = normalizeState(t);
      const hash = stateHash(state);
      const pin = pinnedFor?.(t.closer) || null;
      return typeof verifyHybrid(canonicalCloseBytes(state.channelId, hash), t, pin, verify) !== 'string';
    }
    const state = normalizeState(t);
    const pin = pinnedFor?.(state.requester) || null;
    const checked = verifyHybrid(state, t, pin, verify);
    return typeof checked !== 'string' && checked.address === state.requester;
  } catch {
    return false;
  }
}
