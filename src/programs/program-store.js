/**
 * A program record is the thing that was built. Peers store this JSON.
 * The artifact bytes are a separate file. Publishing a local path copies
 * them. A gossiped record still arrives without bytes until a peer fetch.
 * The caller has to pass confirmed: true from the ATTENTION card.
 * A published program is an executable (state name `exec`). Unity is built
 * into the node as the space. Older chess and document records still load.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const HEX64 = /^[0-9a-f]{64}$/;

export class ProgramError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function normalizeProgram(input, ownerDefault = null) {
  if (!input || typeof input !== 'object') throw new ProgramError('program record required');
  const id = String(input.id || '');
  if (!ID_RE.test(id)) throw new ProgramError('bad program id');
  const owner = String(input.owner || ownerDefault || '');
  if (!owner) throw new ProgramError('owner required');
  const title = String(input.title || '').trim();
  if (!title) throw new ProgramError('title required');
  const engineName = String(input.engine?.name || '');
  const engineVersion = String(input.engine?.version || '');
  if (!engineName || !engineVersion) throw new ProgramError('engine required');
  const transport = input.artifact?.transport;
  if (transport !== 'peer' && transport !== 'bittorrent-v2') throw new ProgramError('transport must be peer or bittorrent-v2');
  const digest = String(input.artifact?.sha256 || '');
  if (!HEX64.test(digest)) throw new ProgramError('artifact sha256 required');
  const infohash = input.artifact?.infohash ? String(input.artifact.infohash) : '';
  if (transport === 'peer' && infohash) throw new ProgramError('infohash is only for bittorrent-v2');
  if (transport === 'bittorrent-v2' && !HEX64.test(infohash)) throw new ProgramError('infohash required');
  const bytes = Number(input.artifact?.bytes);
  if (!Number.isInteger(bytes) || bytes < 0) throw new ProgramError('artifact bytes required');
  const stateName = input.state?.name;
  if (stateName !== 'chess' && stateName !== 'document' && stateName !== 'exec') {
    throw new ProgramError('unknown state schema');
  }
  const ops = Array.isArray(input.state?.ops) ? input.state.ops.map(String) : [];
  const snapshot = String(input.state?.snapshot || '');
  if (stateName === 'chess' && (snapshot !== 'fen' || !ops.includes('move'))) {
    throw new ProgramError('chess state must snapshot fen and allow move');
  }
  if (stateName === 'document' && (snapshot !== 'text' || !ops.includes('patch'))) {
    throw new ProgramError('document state must snapshot text and allow patch');
  }
  if (stateName === 'exec' && snapshot !== 'file') {
    throw new ProgramError('exec state must snapshot file');
  }
  let deterministic = input.deterministic === true;
  if ((engineName === 'browser-use' || engineName === 'browser') && deterministic) {
    throw new ProgramError('browser-use is not deterministic');
  }
  let profile = null;
  if (deterministic) {
    const src = input.profile || {};
    profile = {
      engine: String(src.engine || ''),
      artifact: String(src.artifact || ''),
      model: String(src.model || ''),
      brain: String(src.brain || ''),
    };
    if (!profile.engine || !profile.artifact || !profile.model || !profile.brain) {
      throw new ProgramError('deterministic requires a named profile');
    }
  }
  const entry = String(input.entry || id);
  const artifact = { sha256: digest, bytes, transport };
  if (infohash) artifact.infohash = infohash;
  return {
    v: 1,
    id,
    owner,
    title,
    engine: { name: engineName, version: engineVersion },
    artifact,
    entry,
    state: { name: stateName, ops, snapshot },
    deterministic,
    ...(profile ? { profile } : {}),
  };
}

function recordPath(root, id) {
  return path.join(root, 'programs', id, 'program.json');
}

export function artifactPath(root, id) {
  return path.join(root, 'programs', id, 'artifact.bin');
}

function writeRecord(root, record) {
  const file = recordPath(root, record.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2));
  fs.renameSync(tmp, file);
  return record;
}

/** Store the record only. Does not write artifact.bin. */
export function publishProgram(root, input, ownerDefault = null) {
  const record = normalizeProgram(input, ownerDefault);
  return writeRecord(root, record);
}

/** A gossiped program-published payload. Same bytes as publish, still no artifact. */
export function ingestProgram(root, input) {
  return publishProgram(root, input);
}

export function getProgram(root, id) {
  if (!ID_RE.test(String(id || ''))) return null;
  try {
    return JSON.parse(fs.readFileSync(recordPath(root, id), 'utf8'));
  } catch {
    return null;
  }
}

export function listPrograms(root) {
  const dir = root ? path.join(root, 'programs') : '';
  if (!dir || !fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const rec = getProgram(root, name);
    if (rec) out.push(rec);
  }
  return out;
}

/** Called only by an explicit launch fetch, after the hash matches. */
export function saveArtifact(root, id, bytes) {
  const rec = getProgram(root, id);
  if (!rec) throw new ProgramError('program not found', 404);
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (sha256Hex(buf) !== rec.artifact.sha256) throw new ProgramError('artifact hash mismatch', 409);
  const file = artifactPath(root, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  return { ok: true, bytes: buf.length, sha256: rec.artifact.sha256 };
}

export function readArtifact(root, id) {
  const rec = getProgram(root, id);
  if (!rec) return null;
  const file = artifactPath(root, id);
  if (!fs.existsSync(file)) return null;
  const bytes = fs.readFileSync(file);
  if (sha256Hex(bytes) !== rec.artifact.sha256) return null;
  return { bytes, sha256: rec.artifact.sha256 };
}

/** True when an MCP server id is the Unity instance attached to this node. */
export function unityMcpAttached(servers) {
  const list = Array.isArray(servers) ? servers : [];
  return list.some((server) => {
    const id = String(typeof server === 'string' ? server : (server?.id || server?.name || server?.server || '')).toLowerCase();
    return id === 'unity' || id.startsWith('unity-') || id.endsWith('-unity');
  });
}

function programGrant(allowances, id, now) {
  const t = now ?? Math.floor(Date.now() / 1000);
  return (allowances || []).find(g =>
    g && g.revoked !== true
    && g.subject?.kind === 'program'
    && g.subject?.id === id
    && (g.expires == null || Number(g.expires) > t)
  ) || null;
}

/**
 * Launch a stored program. Unity is the MCP server already attached to the
 * node. A missing Unity server returns `{ need: 'unity', via: 'mcp' }` and
 * does not fetch the artifact. There is no editor download and no spawned
 * binary. mode `open` is the one-shot record view and does not need a
 * channel. Playing, and any Unity session, does. Older records that still
 * say engine `unreal` use this same Unity MCP check.
 */
export function launchProgram({
  record,
  unityMcp = null,
  allowances = null,
  getAllowances = null,
  fetchArtifact = null,
  spawn = null,
  channel = null,
  mode = 'play',
  now = null,
} = {}) {
  if (!record?.id || !record.engine?.name) return { ok: false, error: 'program not found' };
  const exec = record.engine.name === 'exec' || record.state?.name === 'exec';
  if (exec) {
    if (mode === 'open') return { ok: true, opened: true };
    const grants = typeof getAllowances === 'function' ? (getAllowances() || []) : (allowances || []);
    if (!programGrant(grants, record.id, now)) return { ok: false, error: 'no allowance for program' };
    if (!channel) return { ok: false, error: 'channel required' };
    if (typeof fetchArtifact === 'function') fetchArtifact(record);
    if (typeof spawn === 'function') spawn({ id: record.id, entry: record.entry });
    return { ok: true, launched: true, engine: 'exec' };
  }
  const unity = record.engine.name === 'unity' || record.engine.name === 'unreal';
  if (unity && !unityMcpAttached(unityMcp)) {
    return { need: 'unity', via: 'mcp', ok: false };
  }
  if (mode === 'open') return { ok: true, opened: true };
  const grants = typeof getAllowances === 'function' ? (getAllowances() || []) : (allowances || []);
  if (!programGrant(grants, record.id, now)) return { ok: false, error: 'no allowance for program' };
  if ((mode === 'play' || unity) && !channel) {
    return { ok: false, error: 'channel required' };
  }
  if (typeof fetchArtifact === 'function') fetchArtifact(record);
  return { ok: true, launched: true, ...(unity ? { engine: 'unity' } : {}) };
}
