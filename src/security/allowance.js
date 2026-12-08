/**
 * Signed allowances. Default is deny.
 *
 * A grant authorizes one subject to use one resource until it expires or its
 * limits count down to zero. The bytes that are signed are canonical JSON with
 * the keys below, in this order, and no signature field. Both the Ed25519
 * signature and the ML-DSA-65 signature are over those exact bytes. An
 * Ed25519-only grant is rejected.
 *
 * The runner checks a grant before exec, browser, MCP stdio, dataset export,
 * or program launch. Knowledge skills and the JS fetch builtins do not.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Wallet } from '../wallet/wallet.js';

export class AllowanceError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'AllowanceError';
    this.status = status;
  }
}

const RESOURCE_KINDS = new Set(['exec', 'net', 'fs', 'browser', 'dataset', 'mcp', 'gpu', 'program']);
const SUBJECT_KINDS = new Set(['skill', 'exec', 'net', 'fs', 'browser', 'dataset', 'mcp', 'gpu', 'program']);
const MODES = new Set(['r', 'w', 'x']);

const MAX_ID = 200;
const MAX_DIGEST = 256;
const MAX_LIST = 64;
const MAX_ITEM = 512;

function asTrimmed(value, label, max) {
  if (typeof value !== 'string') throw new AllowanceError(`${label} must be a string`);
  const s = value.trim();
  if (!s || s.length > max || s.includes('\0') || /[\r\n]/.test(s)) {
    throw new AllowanceError(`${label} is empty or too long`);
  }
  return s;
}

function asInt(value, label, { min = 0, max = 1e12 } = {}) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new AllowanceError(`${label} must be an integer`);
  }
  return value;
}

function asDai(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1e12) {
    throw new AllowanceError('max DAI must be a non-negative number');
  }
  return value;
}

function asList(value, label) {
  if (!Array.isArray(value)) throw new AllowanceError(`${label} must be a list`);
  if (value.length > MAX_LIST) throw new AllowanceError(`${label} is too long`);
  const out = [];
  for (const item of value) {
    const s = asTrimmed(item, label, MAX_ITEM);
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

/** sha256 of the command and its args, joined by NUL. The grant names this exact spawn. */
export function stdioCommandDigest(command, args = []) {
  const parts = [String(command), ...(Array.isArray(args) ? args.map(a => String(a)) : [])];
  return 'sha256:' + crypto.createHash('sha256').update(parts.join('\0'), 'utf8').digest('hex');
}

/**
 * Grant body in the signed key order. Signature fields are dropped.
 * `leavesMachine` defaults to true when `net` is non-empty and the field is absent.
 */
export function normalizeGrantBody(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new AllowanceError('grant must be an object');
  }
  if (input.v !== 1) throw new AllowanceError('grant version must be 1');
  const grantor = asTrimmed(input.grantor, 'grantor', 64);
  if (!/^dai[0-9a-f]{40}$/.test(grantor)) throw new AllowanceError('grantor is not a dai address');

  const subject = input.subject || {};
  const subjectKind = asTrimmed(subject.kind, 'subject kind', 32);
  if (!SUBJECT_KINDS.has(subjectKind)) throw new AllowanceError('unknown subject kind');
  const subjectId = asTrimmed(subject.id, 'subject id', MAX_ID);

  const resource = input.resource || {};
  const resourceKind = asTrimmed(resource.kind, 'resource kind', 32);
  if (!RESOURCE_KINDS.has(resourceKind)) throw new AllowanceError('unknown resource kind');
  const digest = asTrimmed(resource.digest, 'digest', MAX_DIGEST);
  if (/\s/.test(digest)) throw new AllowanceError('digest must not contain whitespace');

  const mode = input.mode;
  if (!MODES.has(mode)) throw new AllowanceError('mode must be r, w, or x');

  const limitsIn = input.limits || {};
  const limits = {
    calls: asInt(limitsIn.calls, 'calls', { min: 1 }),
    cpuMs: asInt(limitsIn.cpuMs, 'cpuMs', { min: 0 }),
    bytesOut: asInt(limitsIn.bytesOut, 'bytesOut', { min: 0 }),
    maxDai: asDai(limitsIn.maxDai),
  };

  const net = [...new Set(asList(input.net, 'host').map(h => h.toLowerCase()))];
  const paths = asList(input.paths, 'path');
  const expires = asInt(input.expires, 'expires', { min: 1 });
  const leavesMachine = input.leavesMachine == null ? net.length > 0 : input.leavesMachine;
  if (typeof leavesMachine !== 'boolean') throw new AllowanceError('leavesMachine must be true or false');

  return {
    v: 1,
    grantor,
    subject: { kind: subjectKind, id: subjectId },
    resource: { kind: resourceKind, digest },
    mode,
    limits,
    net,
    paths,
    expires,
    leavesMachine,
  };
}

/** Canonical UTF-8 JSON of the signed body. No whitespace, fixed key order. */
export function canonicalGrantBytes(input) {
  const body = input && input.v === 1 && input.subject && input.resource && input.limits
    && typeof input.leavesMachine === 'boolean'
    ? {
      v: 1,
      grantor: input.grantor,
      subject: { kind: input.subject.kind, id: input.subject.id },
      resource: { kind: input.resource.kind, digest: input.resource.digest },
      mode: input.mode,
      limits: {
        calls: input.limits.calls,
        cpuMs: input.limits.cpuMs,
        bytesOut: input.limits.bytesOut,
        maxDai: input.limits.maxDai,
      },
      net: input.net,
      paths: input.paths,
      expires: input.expires,
      leavesMachine: input.leavesMachine,
    }
    : normalizeGrantBody(input);
  return JSON.stringify(body);
}

export function grantIdFromBytes(bytes) {
  return crypto.createHash('sha256').update(bytes, 'utf8').digest('hex');
}

/** Attach this wallet's hybrid signature. The wallet address becomes the grantor. */
export function signGrant(wallet, fields) {
  if (!wallet?.signHybrid || !wallet.signingPublicKey || !wallet.address) {
    throw new AllowanceError('wallet cannot sign a grant');
  }
  const body = normalizeGrantBody({ ...fields, grantor: wallet.address });
  const bytes = canonicalGrantBytes(body);
  const signed = wallet.signHybrid(bytes);
  if (!signed?.mldsaSignature || !signed?.mldsaPublicKey) {
    throw new AllowanceError('hybrid signature required');
  }
  return {
    ...body,
    signingPublicKey: wallet.signingPublicKey,
    signature: signed.signature,
    mldsaSignature: signed.mldsaSignature,
    mldsaPublicKey: signed.mldsaPublicKey,
  };
}

function verifyGrant(signed) {
  const body = normalizeGrantBody(signed);
  const bytes = canonicalGrantBytes(body);
  const edPub = signed.signingPublicKey;
  const edSig = signed.signature;
  const mldsaPub = signed.mldsaPublicKey;
  const mldsaSig = signed.mldsaSignature;
  if (typeof edPub !== 'string' || !edPub || typeof edSig !== 'string' || !edSig) {
    throw new AllowanceError('missing signature');
  }
  if (typeof mldsaPub !== 'string' || !mldsaPub || typeof mldsaSig !== 'string' || !mldsaSig) {
    throw new AllowanceError('hybrid signature required');
  }
  const derived = Wallet.deriveAddressFromSigningKey(edPub);
  if (!derived || derived !== body.grantor) throw new AllowanceError('grantor is not the signing key');
  // Pin to the grant's own ML-DSA key so an Ed25519-only signature cannot pass.
  const why = Wallet.authorizeSignature(edPub, bytes, edSig, mldsaPub, mldsaSig, mldsaPub);
  if (why) throw new AllowanceError(why);
  return { body, bytes, id: grantIdFromBytes(bytes) };
}

function hostAllowed(net, host) {
  const h = String(host || '').trim().toLowerCase();
  if (!h) return false;
  return net.includes(h);
}

function pathAllowed(paths, requested) {
  const req = String(requested || '');
  if (!req) return false;
  return paths.some(p => req === p || req.startsWith(p.endsWith('/') ? p : p + '/'));
}

function clampRemaining(limits, remaining) {
  const src = remaining && typeof remaining === 'object' ? remaining : limits;
  const calls = Number.isInteger(src.calls) ? src.calls : 0;
  const cpuMs = Number.isInteger(src.cpuMs) ? src.cpuMs : 0;
  const bytesOut = Number.isInteger(src.bytesOut) ? src.bytesOut : 0;
  return {
    calls: Math.min(Math.max(0, calls), limits.calls),
    cpuMs: Math.min(Math.max(0, cpuMs), limits.cpuMs),
    bytesOut: Math.min(Math.max(0, bytesOut), limits.bytesOut),
  };
}

export function publicAllowance(rec) {
  return {
    id: rec.id,
    v: rec.v,
    grantor: rec.grantor,
    subject: { ...rec.subject },
    resource: { ...rec.resource },
    mode: rec.mode,
    limits: { ...rec.limits },
    remaining: { ...rec.remaining },
    net: [...rec.net],
    paths: [...rec.paths],
    expires: rec.expires,
    leavesMachine: rec.leavesMachine,
    revoked: !!rec.revoked,
    autoSign: rec.autoSign === true,
  };
}

/**
 * The use a runner is about to perform. Subject and resource must match the
 * grant exactly. A host or path is checked only when the runner names one.
 */
function normalizeUse(use) {
  if (!use || typeof use !== 'object') throw new AllowanceError('use is required');
  const subjectKind = asTrimmed(use.subject?.kind, 'subject kind', 32);
  const subjectId = asTrimmed(use.subject?.id, 'subject id', MAX_ID);
  const resourceKind = asTrimmed(use.resource?.kind, 'resource kind', 32);
  const digest = asTrimmed(use.resource?.digest, 'digest', MAX_DIGEST);
  const out = {
    subject: { kind: subjectKind, id: subjectId },
    resource: { kind: resourceKind, digest },
  };
  if (use.mode != null) {
    if (!MODES.has(use.mode)) throw new AllowanceError('mode must be r, w, or x');
    out.mode = use.mode;
  }
  if (use.host != null) out.host = asTrimmed(use.host, 'host', MAX_ITEM).toLowerCase();
  if (use.path != null) out.path = asTrimmed(use.path, 'path', MAX_ITEM);
  if (use.cpuMs != null) out.cpuMs = asInt(use.cpuMs, 'cpuMs', { min: 0 });
  if (use.bytesOut != null) out.bytesOut = asInt(use.bytesOut, 'bytesOut', { min: 0 });
  return out;
}

export function stdioUse(serverId, spec) {
  return {
    subject: { kind: 'mcp', id: String(serverId) },
    resource: { kind: 'mcp', digest: stdioCommandDigest(spec.command, spec.args || []) },
    mode: 'x',
  };
}

/**
 * Refuse a stdio spawn when no grant covers this server and this command.
 * HTTP specs (a url) are not spawns and are ignored. Throws with a message
 * that starts with "allowance required:".
 */
export function assertStdioAllowance(store, serverId, spec) {
  if (!spec || spec.url || !spec.command) return;
  const use = stdioUse(serverId, spec);
  const reason = store && typeof store.covers === 'function'
    ? store.covers(use)
    : `no allowance for mcp "${serverId}"`;
  if (reason) throw new Error(`allowance required: ${reason}`);
}

/**
 * Spawn a stdio MCP process only after the allowance check.
 * `spawnImpl` is not called when the check fails.
 */
export function openStdioProcess(id, spec, { spawnImpl, allowances = null } = {}) {
  if (!spec?.command) throw new Error('stdio MCP server needs a "command"');
  assertStdioAllowance(allowances, id, spec);
  const spawnFn = spawnImpl;
  if (typeof spawnFn !== 'function') throw new Error('spawn is not available');
  const args = Array.isArray(spec.args) ? spec.args : [];
  const env = spec.env && typeof spec.env === 'object' ? spec.env : {};
  return spawnFn(spec.command, args, {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

export class AllowanceStore {
  /**
   * @param {string} dir  directory under the miner data dir. Created on construct.
   * @param {{ now?: () => number }} [opts]  `now` returns unix seconds.
   */
  constructor(dir, opts = {}) {
    if (!dir || typeof dir !== 'string') throw new AllowanceError('allowance directory is required');
    this.dir = dir;
    this.file = path.join(dir, 'grants.json');
    this._now = typeof opts.now === 'function' ? opts.now : () => Math.floor(Date.now() / 1000);
    this._grants = [];
    fs.mkdirSync(dir, { recursive: true });
    this._load();
  }

  _load() {
    let parsed = null;
    try {
      if (!fs.existsSync(this.file)) return;
      parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (e) {
      console.warn('[allowance] ignoring unreadable grants file:', e.message);
      return;
    }
    const rows = Array.isArray(parsed?.grants) ? parsed.grants : [];
    const kept = [];
    for (const row of rows) {
      try {
        const { body, id } = verifyGrant(row);
        if (id !== row.id) continue;
        kept.push({
          ...body,
          id,
          signingPublicKey: row.signingPublicKey,
          signature: row.signature,
          mldsaSignature: row.mldsaSignature,
          mldsaPublicKey: row.mldsaPublicKey,
          remaining: clampRemaining(body.limits, row.remaining),
          revoked: row.revoked === true,
          autoSign: row.autoSign === true,
        });
      } catch {
        // A tampered or legacy row does not become a grant.
      }
    }
    this._grants = kept;
  }

  _save() {
    const data = JSON.stringify({ v: 1, grants: this._grants });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, this.file);
  }

  add(signed) {
    const { body, id } = verifyGrant(signed);
    const now = this._now();
    if (body.expires <= now) throw new AllowanceError('grant already expired');
    if (this._grants.some(g => g.id === id)) throw new AllowanceError('allowance already stored', 409);
    const rec = {
      ...body,
      id,
      signingPublicKey: signed.signingPublicKey,
      signature: signed.signature,
      mldsaSignature: signed.mldsaSignature,
      mldsaPublicKey: signed.mldsaPublicKey,
      remaining: {
        calls: body.limits.calls,
        cpuMs: body.limits.cpuMs,
        bytesOut: body.limits.bytesOut,
      },
      revoked: false,
      autoSign: signed.autoSign === true,
    };
    this._grants.push(rec);
    this._save();
    return publicAllowance(rec);
  }

  revoke(id) {
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) return false;
    const rec = this._grants.find(g => g.id === id);
    if (!rec) return false;
    rec.revoked = true;
    this._save();
    return true;
  }

  list() {
    return this._grants.map(g => publicAllowance(g));
  }

  get(id) {
    const rec = this._grants.find(g => g.id === id);
    return rec ? publicAllowance(rec) : null;
  }

  _match(use) {
    const now = this._now();
    let expired = false;
    let exhausted = false;
    let cpu = false;
    let bytes = false;
    const hits = [];
    for (const g of this._grants) {
      if (g.revoked) continue;
      if (g.subject.kind !== use.subject.kind || g.subject.id !== use.subject.id) continue;
      if (g.resource.kind !== use.resource.kind || g.resource.digest !== use.resource.digest) continue;
      if (use.mode && g.mode !== use.mode) continue;
      if (use.host && !hostAllowed(g.net, use.host)) continue;
      if (use.path && !pathAllowed(g.paths, use.path)) continue;
      if (g.expires <= now) { expired = true; continue; }
      if (!(g.remaining.calls > 0)) { exhausted = true; continue; }
      if (use.cpuMs && g.remaining.cpuMs < use.cpuMs) { cpu = true; continue; }
      if (use.bytesOut && g.remaining.bytesOut < use.bytesOut) { bytes = true; continue; }
      hits.push(g);
    }
    if (hits.length) {
      hits.sort((a, b) => a.expires - b.expires);
      return { grant: hits[0], reason: null };
    }
    if (expired) return { grant: null, reason: 'allowance expired' };
    if (exhausted) return { grant: null, reason: 'allowance calls exhausted' };
    if (cpu) return { grant: null, reason: 'allowance cpu exhausted' };
    if (bytes) return { grant: null, reason: 'allowance bytes exhausted' };
    return { grant: null, reason: `no allowance for ${use.subject.kind} "${use.subject.id}"` };
  }

  /** Null when a live grant covers the use. Otherwise a short reason. Does not decrement. */
  covers(use) {
    return this._match(normalizeUse(use)).reason;
  }

  /**
   * Cover the use and decrement `calls` by 1. `cpuMs` and `bytesOut` decrement
   * only when the use names them. Throws when nothing covers the use.
   */
  authorize(use) {
    const normalized = normalizeUse(use);
    const { grant, reason } = this._match(normalized);
    if (!grant) throw new AllowanceError(reason);
    grant.remaining.calls -= 1;
    if (normalized.cpuMs) grant.remaining.cpuMs -= normalized.cpuMs;
    if (normalized.bytesOut) grant.remaining.bytesOut -= normalized.bytesOut;
    this._save();
    return { id: grant.id };
  }
}
