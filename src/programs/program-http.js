/**
 * Local program routes and the per-launch state API.
 *
 * POST /state/append, GET /state/log, and GET /state/snapshot are not public.
 * The container presents the launch token. Publishing requires confirmed: true
 * from the ATTENTION card. A container run does not publish by itself.
 */

import crypto from 'crypto';
import {
  publishProgram, ingestProgram, listPrograms, getProgram, readArtifact,
  launchProgram, ProgramError, artifactPath,
} from './program-store.js';
import { openStateLog, roomFile } from './state-log.js';

export { ingestProgram, artifactPath };

function sendJson(res, code, obj) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(obj));
}

function withBody(req, cb) {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    try { cb(chunks.join('')); }
    catch (err) { sendJson(req._res, 400, { error: err.message || 'bad request' }); }
  });
}

function tokenOk(req, tokens) {
  const header = String(req.headers?.['x-dai-launch-token'] || '');
  return !!header && tokens instanceof Set && tokens.has(header);
}

function logFor(ctx, programId, roomId, schema) {
  const file = roomFile(ctx.root, programId, roomId);
  if (!file) return null;
  if (!ctx.logs) ctx.logs = new Map();
  let log = ctx.logs.get(file);
  if (!log) {
    log = openStateLog(file, {
      verify: ctx.verify,
      deriveAddress: ctx.deriveAddress,
      schema,
    });
    log.ensureRoom({ programId, roomId, host: ctx.host || 'local', schema });
    ctx.logs.set(file, log);
  }
  return log;
}

function schemaFor(ctx, programId, requested) {
  const rec = getProgram(ctx.root, programId);
  if (rec?.state?.name === 'chess' || rec?.state?.name === 'document') return rec.state.name;
  if (requested === 'chess' || requested === 'document') return requested;
  return null;
}

/**
 * Returns false when the path is not a program or state route.
 * Otherwise it answers and returns true.
 */
export function handleProgramHttp(req, res, ctx) {
  const pathname = ctx.url?.pathname || '';
  const launchMatch = pathname.match(/^\/api\/programs\/([^/]+)\/launch$/);
  const artifactMatch = pathname.match(/^\/api\/programs\/([^/]+)\/artifact$/);
  const isState = pathname === '/state/append' || pathname === '/state/log' || pathname === '/state/snapshot';
  const isProgram = pathname === '/api/programs' || pathname === '/api/programs/publish' || launchMatch || artifactMatch;
  if (!isState && !isProgram) return false;

  if (isState) {
    if (!tokenOk(req, ctx.tokens)) {
      sendJson(res, 403, { error: 'launch token required' });
      return true;
    }
    const params = ctx.url.searchParams;
    if (req.method === 'GET' && (pathname === '/state/log' || pathname === '/state/snapshot')) {
      try {
        const programId = params.get('programId') || '';
        const roomId = params.get('roomId') || '';
        const schema = schemaFor(ctx, programId, params.get('schema'));
        if (!schema) { sendJson(res, 404, { error: 'program not found' }); return true; }
        const log = logFor(ctx, programId, roomId, schema);
        if (!log) { sendJson(res, 400, { error: 'bad room id' }); return true; }
        const room = log.snapshot(programId, roomId);
        if (pathname === '/state/snapshot') {
          sendJson(res, 200, {
            snapshot: room.snapshot,
            snapshotHash: room.snapshotHash,
            seq: room.seq,
            schema: room.schemaName,
          });
          return true;
        }
        const since = Number(params.get('since') || 0);
        const ops = log.ops(programId, roomId)
          .filter(row => row.seq > since)
          .map(row => ({ seq: row.seq, prevHash: row.prevHash, opHash: row.opHash, op: JSON.parse(row.opJson) }));
        sendJson(res, 200, { ops });
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return true;
    }
    if (req.method === 'POST' && pathname === '/state/append') {
      req._res = res;
      withBody(req, raw => {
        let body;
        try { body = raw ? JSON.parse(raw) : {}; }
        catch { sendJson(res, 400, { error: 'invalid json' }); return; }
        try {
          const schema = schemaFor(ctx, body.programId, body.schema);
          if (!schema) { sendJson(res, 404, { error: 'program not found' }); return; }
          const log = logFor(ctx, body.programId, body.roomId, schema);
          if (!log) { sendJson(res, 400, { error: 'bad room id' }); return; }
          const result = log.append(body);
          if (!result.ok) {
            sendJson(res, 400, result);
            return;
          }
          if (!result.duplicate && typeof ctx.onOp === 'function') ctx.onOp(body);
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 400, { error: err.message });
        }
      });
      return true;
    }
    sendJson(res, 404, { error: 'not found' });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/programs') {
    sendJson(res, 200, { programs: listPrograms(ctx.root) });
    return true;
  }

  if (req.method === 'GET' && artifactMatch) {
    const file = readArtifact(ctx.root, decodeURIComponent(artifactMatch[1]));
    if (!file) { sendJson(res, 404, { error: 'artifact not stored' }); return true; }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('X-Content-Sha256', file.sha256);
    res.end(file.bytes);
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/programs/publish') {
    if (!ctx.isLocal) { sendJson(res, 403, { error: 'This endpoint is restricted to localhost.' }); return true; }
    req._res = res;
    withBody(req, raw => {
      let body;
      try { body = raw ? JSON.parse(raw) : {}; }
      catch { sendJson(res, 400, { error: 'invalid json' }); return; }
      if (body.confirmed !== true) {
        sendJson(res, 403, { attention: true, error: 'confirmation required' });
        return;
      }
      try {
        const record = publishProgram(ctx.root, body, ctx.owner || null);
        if (typeof ctx.onPublish === 'function') ctx.onPublish(record);
        sendJson(res, 200, { ok: true, program: record });
      } catch (err) {
        const status = err instanceof ProgramError ? err.status : 400;
        sendJson(res, status, { error: err.message });
      }
    });
    return true;
  }

  if (req.method === 'POST' && launchMatch) {
    if (!ctx.isLocal) { sendJson(res, 403, { error: 'This endpoint is restricted to localhost.' }); return true; }
    req._res = res;
    withBody(req, raw => {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; }
      catch { sendJson(res, 400, { error: 'invalid json' }); return; }
      const id = decodeURIComponent(launchMatch[1]);
      const record = getProgram(ctx.root, id);
      if (!record) { sendJson(res, 404, { error: 'program not found' }); return; }
      const result = launchProgram({
        record,
        unrealPath: ctx.unrealPath || null,
        mode: body.mode || 'play',
        channel: body.channel || null,
        allowances: ctx.allowances || [],
        getAllowances: ctx.getAllowances || null,
        spawn: ctx.spawn || null,
        fetchArtifact: ctx.fetchArtifact || null,
      });
      if (result.launched && ctx.tokens instanceof Set) {
        const token = crypto.randomBytes(16).toString('hex');
        ctx.tokens.add(token);
        sendJson(res, 200, { ...result, token });
        return;
      }
      sendJson(res, result.ok || result.need ? 200 : 403, result);
    });
    return true;
  }

  sendJson(res, 404, { error: 'not found' });
  return true;
}
