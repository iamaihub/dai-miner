/**
 * Shared program state. One SQLite file per room. The host appends. A follower
 * applies the same op only when prevHash is its tip. A mismatch stops the
 * follower. This file does not import the wallet, so opening a log does not
 * touch the miner home. The caller passes signature checks.
 *
 * Ops are not PoW block bodies. The chain is the prevHash column.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { applyChessMove, START_FEN } from './rules/chess.js';

export const GENESIS_PREV = crypto.createHash('sha256').update('').digest('hex');

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function loadSqlite() {
  try {
    if (typeof process.getBuiltinModule !== 'function') return null;
    const mod = process.getBuiltinModule('node:sqlite');
    return mod?.DatabaseSync ? mod : null;
  } catch {
    return null;
  }
}

/** Canonical UTF-8 JSON of one op. Signatures stay outside these bytes. */
export function canonicalOpBytes(op) {
  const base = {
    v: 1,
    programId: String(op.programId || ''),
    roomId: String(op.roomId || ''),
    seq: Number(op.seq),
    prevHash: String(op.prevHash || ''),
    player: String(op.player || ''),
    kind: op.kind,
  };
  if (op.kind === 'move') return JSON.stringify({ ...base, uci: String(op.uci || '') });
  if (op.kind === 'patch') {
    return JSON.stringify({
      ...base,
      parent: String(op.parent || ''),
      text: typeof op.text === 'string' ? op.text : '',
    });
  }
  return JSON.stringify(base);
}

export function opHashOf(bytes) {
  return crypto.createHash('sha256').update(bytes, 'utf8').digest('hex');
}

function initialSnapshot(schema) {
  if (schema === 'chess') return { snapshot: START_FEN, snapshotHash: sha256Hex(START_FEN) };
  if (schema === 'document') return { snapshot: '', snapshotHash: sha256Hex('') };
  throw new Error('unknown schema');
}

function reduceOp(schema, snapshot, op) {
  if (schema === 'chess') {
    if (op.kind !== 'move') return { ok: false, error: 'op not allowed' };
    const next = applyChessMove(snapshot, op.uci);
    if (!next.ok) return { ok: false, error: 'illegal move' };
    return { ok: true, snapshot: next.fen, snapshotHash: sha256Hex(next.fen) };
  }
  if (schema === 'document') {
    if (op.kind !== 'patch') return { ok: false, error: 'op not allowed' };
    if (op.parent !== sha256Hex(snapshot)) return { ok: false, error: 'stale parent' };
    if (typeof op.text !== 'string') return { ok: false, error: 'text required' };
    return { ok: true, snapshot: op.text, snapshotHash: sha256Hex(op.text) };
  }
  return { ok: false, error: 'unknown schema' };
}

function sigJson(op) {
  return JSON.stringify({
    signature: op.signature,
    signingPublicKey: op.signingPublicKey,
    mldsaSignature: op.mldsaSignature,
    mldsaPublicKey: op.mldsaPublicKey,
  });
}

/**
 * Open one room file. `verify(signed, bytes)` returns `{ ok }` or `{ ok:false, error }`.
 * `deriveAddress(signingPublicKey)` must equal the op's player. Both ML-DSA fields
 * are required here, before verify runs.
 */
export function openStateLog(file, { verify, deriveAddress, schema } = {}) {
  if (typeof verify !== 'function') throw new Error('verifier required');
  if (typeof deriveAddress !== 'function') throw new Error('address derivation required');
  if (schema !== 'chess' && schema !== 'document') throw new Error('unknown schema');
  const { DatabaseSync } = loadSqlite() || {};
  if (!DatabaseSync) throw new Error('sqlite unavailable');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE IF NOT EXISTS rooms (
      programId TEXT NOT NULL,
      roomId TEXT NOT NULL,
      host TEXT,
      snapshotHash TEXT NOT NULL,
      snapshot TEXT NOT NULL,
      schemaName TEXT NOT NULL,
      seq INTEGER NOT NULL,
      PRIMARY KEY (programId, roomId)
    );
    CREATE TABLE IF NOT EXISTS ops (
      programId TEXT NOT NULL,
      roomId TEXT NOT NULL,
      seq INTEGER NOT NULL,
      prevHash TEXT NOT NULL,
      opHash TEXT NOT NULL,
      player TEXT NOT NULL,
      opJson TEXT NOT NULL,
      sig TEXT NOT NULL,
      PRIMARY KEY (programId, roomId, seq)
    );
  `);

  function roomOf(programId, roomId) {
    return db.prepare(
      'SELECT programId, roomId, host, snapshotHash, snapshot, schemaName, seq FROM rooms WHERE programId = ? AND roomId = ?'
    ).get(programId, roomId) || null;
  }

  function tipHash(programId, roomId) {
    const room = roomOf(programId, roomId);
    if (!room || room.seq === 0) return GENESIS_PREV;
    const last = db.prepare(
      'SELECT opHash FROM ops WHERE programId = ? AND roomId = ? AND seq = ?'
    ).get(programId, roomId, room.seq);
    return last?.opHash || GENESIS_PREV;
  }

  function listOps(programId, roomId) {
    return db.prepare(
      'SELECT seq, prevHash, opHash, player, opJson, sig FROM ops WHERE programId = ? AND roomId = ? ORDER BY seq'
    ).all(programId, roomId);
  }

  function checkSig(op) {
    if (!op?.signature || !op?.signingPublicKey || !op?.mldsaSignature || !op?.mldsaPublicKey) {
      return { ok: false, error: 'hybrid signature required' };
    }
    const player = deriveAddress(op.signingPublicKey);
    if (!player || player !== op.player) return { ok: false, error: 'player mismatch' };
    const bytes = canonicalOpBytes(op);
    const verdict = verify(op, bytes);
    if (!verdict || verdict.ok !== true) return { ok: false, error: verdict?.error || 'invalid signature' };
    return { ok: true, bytes };
  }

  function accept(op, { remote }) {
    const sig = checkSig(op);
    if (!sig.ok) return sig;
    const room = roomOf(op.programId, op.roomId);
    if (!room) return { ok: false, error: 'no room' };
    const hash = opHashOf(sig.bytes);
    const have = db.prepare(
      'SELECT seq FROM ops WHERE programId = ? AND roomId = ? AND opHash = ?'
    ).get(op.programId, op.roomId, hash);
    if (have) {
      return { ok: true, duplicate: true, snapshot: room.snapshot, snapshotHash: room.snapshotHash, seq: room.seq };
    }
    const tip = tipHash(op.programId, op.roomId);
    if (op.prevHash !== tip || Number(op.seq) !== room.seq + 1) {
      return remote
        ? { ok: false, desync: true, error: 'desync', receiptLine: 'desync' }
        : { ok: false, error: 'prevHash mismatch' };
    }
    const reduced = reduceOp(room.schemaName, room.snapshot, op);
    if (!reduced.ok) return reduced;
    db.exec('BEGIN');
    try {
      db.prepare(
        `INSERT INTO ops (programId, roomId, seq, prevHash, opHash, player, opJson, sig)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(op.programId, op.roomId, Number(op.seq), op.prevHash, hash, op.player, sig.bytes, sigJson(op));
      db.prepare(
        'UPDATE rooms SET snapshot = ?, snapshotHash = ?, seq = ? WHERE programId = ? AND roomId = ?'
      ).run(reduced.snapshot, reduced.snapshotHash, Number(op.seq), op.programId, op.roomId);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* already closed */ }
      return { ok: false, error: err.message };
    }
    return {
      ok: true,
      snapshot: reduced.snapshot,
      snapshotHash: reduced.snapshotHash,
      seq: Number(op.seq),
      opHash: hash,
    };
  }

  return {
    schema,
    ensureRoom({ programId, roomId, host = '', schema: roomSchema = schema }) {
      if (!ID_RE.test(programId) || !ID_RE.test(roomId)) throw new Error('bad room id');
      if (roomSchema !== 'chess' && roomSchema !== 'document') throw new Error('unknown schema');
      const existing = roomOf(programId, roomId);
      if (existing) return existing;
      const init = initialSnapshot(roomSchema);
      db.prepare(
        `INSERT INTO rooms (programId, roomId, host, snapshotHash, snapshot, schemaName, seq)
         VALUES (?, ?, ?, ?, ?, ?, 0)`
      ).run(programId, roomId, host, init.snapshotHash, init.snapshot, roomSchema);
      return roomOf(programId, roomId);
    },
    tipHash,
    snapshot(programId, roomId) {
      return roomOf(programId, roomId);
    },
    ops(programId, roomId) {
      return listOps(programId, roomId);
    },
    append(op) {
      return accept(op, { remote: false });
    },
    applyRemote(op) {
      return accept(op, { remote: true });
    },
    close() {
      try { db.close(); } catch { /* already closed */ }
    },
  };
}

export function roomFile(root, programId, roomId) {
  if (!ID_RE.test(String(programId || '')) || !ID_RE.test(String(roomId || ''))) return null;
  return path.join(root, 'programs', programId, 'rooms', `${roomId}.sqlite`);
}
