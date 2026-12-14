import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import { Wallet } from '../src/wallet/wallet.js';
import { applyChessMove, START_FEN } from '../src/programs/rules/chess.js';
import {
  GENESIS_PREV, canonicalOpBytes, openStateLog, sha256Hex,
} from '../src/programs/state-log.js';
import {
  publishProgram, ingestProgram, listPrograms, artifactPath, launchProgram, ProgramError,
} from '../src/programs/program-store.js';
import { handleProgramHttp } from '../src/programs/program-http.js';
import { planTaskCascade } from '../src/ai/task-cascade.js';
import { withProgramId } from '../src/jobs/job-kind.js';

const nodeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AFTER_E2E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1';

function verifyOp(signed, bytes) {
  const player = Wallet.deriveAddressFromSigningKey(signed.signingPublicKey);
  if (!player || player !== signed.player) return { ok: false, error: 'player mismatch' };
  const reason = Wallet.authorizeSignature(
    signed.signingPublicKey,
    bytes,
    signed.signature,
    signed.mldsaPublicKey,
    signed.mldsaSignature,
    signed.mldsaPublicKey,
  );
  return reason ? { ok: false, error: reason } : { ok: true };
}

function deriveAddress(pub) {
  return Wallet.deriveAddressFromSigningKey(pub);
}

function signOp(wallet, op) {
  const body = { ...op, player: wallet.address };
  const signed = wallet.signHybrid(canonicalOpBytes(body));
  return {
    ...body,
    signingPublicKey: wallet.signingPublicKey,
    signature: signed.signature,
    mldsaSignature: signed.mldsaSignature,
    mldsaPublicKey: signed.mldsaPublicKey,
  };
}

function pair(schema) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dai-program-'));
  const open = (name) => openStateLog(path.join(root, `${name}.sqlite`), {
    verify: verifyOp,
    deriveAddress,
    schema,
  });
  const host = open('host');
  const follow = open('follow');
  return { root, host, follow };
}

function chessRecord(owner) {
  return {
    v: 1,
    id: 'chess-1',
    owner,
    title: 'Chess',
    engine: { name: 'unity', version: 'mcp' },
    artifact: { sha256: 'ab'.repeat(32), bytes: 12, transport: 'peer' },
    entry: 'chess',
    state: { name: 'chess', ops: ['move'], snapshot: 'fen' },
    deterministic: false,
  };
}

describe('chess rules', () => {
  it('accepts e2e4 and rejects a pawn that jumps three squares', () => {
    const legal = applyChessMove(START_FEN, 'e2e4');
    expect(legal.ok).toBe(true);
    expect(legal.fen).toBe(AFTER_E2E4);
    expect(applyChessMove(START_FEN, 'e2e5').ok).toBe(false);
    expect(applyChessMove(START_FEN, 'a1a3').ok).toBe(false);
    expect(applyChessMove(START_FEN, 'g1f3').ok).toBe(true);
  });

  it('rejects a king move that stays in check', () => {
    const fen = '4k3/8/8/8/8/4r3/8/4K3 w - - 0 1';
    expect(applyChessMove(fen, 'e1e2').ok).toBe(false);
    expect(applyChessMove(fen, 'e1d1').ok).toBe(true);
  });
});

describe('program state log', () => {
  it('shares a legal chess move and drops an illegal one', () => {
    const wallet = Wallet.generate();
    const { host, follow } = pair('chess');
    host.ensureRoom({ programId: 'chess-1', roomId: 'r1', host: wallet.address });
    follow.ensureRoom({ programId: 'chess-1', roomId: 'r1', host: wallet.address });

    const illegal = signOp(wallet, {
      v: 1, programId: 'chess-1', roomId: 'r1', seq: 1, prevHash: GENESIS_PREV, kind: 'move', uci: 'e2e5',
    });
    expect(host.append(illegal).ok).toBe(false);
    expect(follow.applyRemote(illegal).ok).toBe(false);
    expect(host.ops('chess-1', 'r1')).toHaveLength(0);
    expect(follow.ops('chess-1', 'r1')).toHaveLength(0);

    const legal = signOp(wallet, {
      v: 1, programId: 'chess-1', roomId: 'r1', seq: 1, prevHash: GENESIS_PREV, kind: 'move', uci: 'e2e4',
    });
    const applied = host.append(legal);
    expect(applied.ok).toBe(true);
    expect(applied.snapshot).toBe(AFTER_E2E4);
    const remote = follow.applyRemote(legal);
    expect(remote.ok).toBe(true);
    expect(remote.snapshot).toBe(applied.snapshot);
    expect(remote.snapshotHash).toBe(applied.snapshotHash);
    expect(follow.applyRemote(legal).duplicate).toBe(true);
    expect(follow.ops('chess-1', 'r1')).toHaveLength(1);
    host.close();
    follow.close();
  });

  it('rejects a tampered prevHash and a bad hybrid signature', () => {
    const wallet = Wallet.generate();
    const { host, follow } = pair('chess');
    host.ensureRoom({ programId: 'chess-1', roomId: 'r1', host: 'host' });
    follow.ensureRoom({ programId: 'chess-1', roomId: 'r1', host: 'host' });
    const badPrev = signOp(wallet, {
      v: 1, programId: 'chess-1', roomId: 'r1', seq: 1, prevHash: 'ab'.repeat(32), kind: 'move', uci: 'e2e4',
    });
    const remote = follow.applyRemote(badPrev);
    expect(remote.ok).toBe(false);
    expect(remote.desync).toBe(true);
    expect(host.append(badPrev).ok).toBe(false);
    expect(host.ops('chess-1', 'r1')).toHaveLength(0);
    expect(follow.ops('chess-1', 'r1')).toHaveLength(0);

    const legal = signOp(wallet, {
      v: 1, programId: 'chess-1', roomId: 'r1', seq: 1, prevHash: GENESIS_PREV, kind: 'move', uci: 'e2e4',
    });
    const flipped = { ...legal, mldsaSignature: `${legal.mldsaSignature.slice(0, -2)}aa` };
    expect(host.append(flipped).ok).toBe(false);
    const { mldsaSignature, mldsaPublicKey, ...edOnly } = legal;
    expect(host.append(edOnly).error).toBe('hybrid signature required');
    expect(host.ops('chess-1', 'r1')).toHaveLength(0);
    host.close();
    follow.close();
  });

  it('rejects a stale document parent and shares an accepted patch', () => {
    const wallet = Wallet.generate();
    const { host, follow } = pair('document');
    host.ensureRoom({ programId: 'doc-1', roomId: 'r1', host: 'host' });
    follow.ensureRoom({ programId: 'doc-1', roomId: 'r1', host: 'host' });
    const empty = sha256Hex('');
    expect(host.snapshot('doc-1', 'r1').snapshotHash).toBe(empty);

    const stale = signOp(wallet, {
      v: 1, programId: 'doc-1', roomId: 'r1', seq: 1, prevHash: GENESIS_PREV,
      kind: 'patch', parent: sha256Hex('nope'), text: 'hello',
    });
    expect(host.append(stale).error).toBe('stale parent');
    expect(host.ops('doc-1', 'r1')).toHaveLength(0);

    const patch = signOp(wallet, {
      v: 1, programId: 'doc-1', roomId: 'r1', seq: 1, prevHash: GENESIS_PREV,
      kind: 'patch', parent: empty, text: 'hello',
    });
    const applied = host.append(patch);
    expect(applied.ok).toBe(true);
    expect(applied.snapshotHash).toBe(sha256Hex('hello'));
    const remote = follow.applyRemote(patch);
    expect(remote.snapshotHash).toBe(applied.snapshotHash);
    expect(remote.snapshot).toBe('hello');

    const nextTip = host.tipHash('doc-1', 'r1');
    const again = signOp(wallet, {
      v: 1, programId: 'doc-1', roomId: 'r1', seq: 2, prevHash: nextTip,
      kind: 'patch', parent: empty, text: 'stale again',
    });
    expect(host.append(again).error).toBe('stale parent');
    expect(follow.ops('doc-1', 'r1')).toHaveLength(1);
    host.close();
    follow.close();
  });
});

describe('program record', () => {
  it('gossips the record and not the artifact bytes', () => {
    const wallet = Wallet.generate();
    const a = fs.mkdtempSync(path.join(os.tmpdir(), 'dai-prog-a-'));
    const b = fs.mkdtempSync(path.join(os.tmpdir(), 'dai-prog-b-'));
    const record = publishProgram(a, chessRecord(wallet.address));
    ingestProgram(b, JSON.parse(JSON.stringify(record)));
    expect(listPrograms(b).map(p => p.id)).toEqual(['chess-1']);
    expect(fs.existsSync(artifactPath(a, 'chess-1'))).toBe(false);
    expect(fs.existsSync(artifactPath(b, 'chess-1'))).toBe(false);
  });

  it('does not fetch the artifact when Unity MCP is missing', () => {
    let fetched = false;
    const missing = launchProgram({
      record: chessRecord('daiowner'),
      unityMcp: [],
      fetchArtifact: () => { fetched = true; },
      allowances: [{ subject: { kind: 'program', id: 'chess-1' }, revoked: false }],
      channel: { id: 'c1' },
      mode: 'play',
    });
    expect(missing).toEqual({ need: 'unity', via: 'mcp', ok: false });
    expect(fetched).toBe(false);

    const present = launchProgram({
      record: chessRecord('daiowner'),
      unityMcp: ['unity'],
      fetchArtifact: () => { fetched = true; },
      allowances: [{ subject: { kind: 'program', id: 'chess-1' }, revoked: false, expires: 4_000_000_000 }],
      channel: { id: 'c1' },
      mode: 'play',
      now: 1_700_000_000,
    });
    expect(present.launched).toBe(true);
    expect(present.engine).toBe('unity');
    expect(fetched).toBe(true);

    fetched = false;
    const opened = launchProgram({
      record: chessRecord('daiowner'),
      unityMcp: [{ id: 'unity-editor' }],
      fetchArtifact: () => { fetched = true; },
      mode: 'open',
    });
    expect(opened.opened).toBe(true);
    expect(fetched).toBe(false);
  });

  it('refuses a deterministic browser and a profile-less flag', () => {
    const base = chessRecord('daiowner');
    expect(() => publishProgram(fs.mkdtempSync(path.join(os.tmpdir(), 'dai-prog-d-')), {
      ...base,
      deterministic: true,
    })).toThrow(ProgramError);
    expect(() => publishProgram(fs.mkdtempSync(path.join(os.tmpdir(), 'dai-prog-e-')), {
      ...base,
      id: 'browse-1',
      engine: { name: 'browser-use', version: '0' },
      deterministic: true,
      profile: { engine: 'browser-use', artifact: 'ab'.repeat(32), model: 'm', brain: 'b' },
    })).toThrow(/browser-use is not deterministic/);
  });

  it('requires the ATTENTION confirmation and a launch token', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dai-prog-http-'));
    const wallet = Wallet.generate();
    let published = 0;
    const tokens = new Set();
    const ctx = {
      root,
      isLocal: true,
      tokens,
      owner: wallet.address,
      verify: verifyOp,
      deriveAddress,
      onPublish: () => { published += 1; },
    };
    const res = () => {
      const out = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(body) { this.body = body; } };
      return out;
    };
    const post = (pathname, body, headers = {}) => {
      const req = {
        method: 'POST',
        headers,
        on(ev, cb) {
          if (ev === 'data') cb(JSON.stringify(body));
          if (ev === 'end') cb();
        },
      };
      const response = res();
      handleProgramHttp(req, response, { ...ctx, url: new URL(`http://127.0.0.1${pathname}`) });
      return response;
    };

    const denied = post('/api/programs/publish', { ...chessRecord(wallet.address), confirmed: false });
    expect(denied.statusCode).toBe(403);
    expect(JSON.parse(denied.body).attention).toBe(true);
    expect(published).toBe(0);
    expect(listPrograms(root)).toEqual([]);

    const allowed = post('/api/programs/publish', { ...chessRecord(wallet.address), confirmed: true });
    expect(allowed.statusCode).toBe(200);
    expect(published).toBe(1);
    expect(fs.existsSync(artifactPath(root, 'chess-1'))).toBe(false);

    const noToken = post('/state/append', { programId: 'chess-1', roomId: 'r1' });
    expect(noToken.statusCode).toBe(403);
  });

  it('plans a named program as the first step and keeps state routes private', () => {
    const plan = planTaskCascade('open chess-1', { programIds: ['chess-1'], skills: [], mcpTools: [] });
    expect(plan.stages[0][0]).toMatchObject({ kind: 'program-launch', programId: 'chess-1' });

    expect(withProgramId('open the record', 'chess-1')).toBe('open the record\nchess-1');
    expect(withProgramId('open chess-1', 'chess-1')).toBe('open chess-1');
    expect(withProgramId('my-chess-1-backup', 'chess-1')).toBe('my-chess-1-backup\nchess-1');
    expect(withProgramId('hello', 'Chess-1')).toBe('hello');
    expect(withProgramId('hello', '../etc')).toBe('hello');
    const named = planTaskCascade(withProgramId('hello', 'chess-1'), { programIds: ['chess-1'], skills: [], mcpTools: [] });
    expect(named.stages[0][0]).toMatchObject({ kind: 'program-launch', programId: 'chess-1' });

    const security = fs.readFileSync(path.join(nodeRoot, 'src/security/api-security.js'), 'utf8');
    expect(security.includes('/state/')).toBe(false);

    const miner = fs.readFileSync(path.join(nodeRoot, 'src/miner-node.js'), 'utf8');
    const programRoutes = miner.split('withProgramId(prompt, job.programId || job.payload?.programId)').length - 1;
    expect(programRoutes).toBe(2);
    expect(miner).toContain("subscribe('program-published'");
    expect(miner).toContain('ingestProgram');
    expect(miner).toContain("subscribe('program-op'");
    expect(miner).toContain('applyRemote');
    expect(miner).toContain('isTrulyLocalRequest(req)');

    const http = fs.readFileSync(path.join(nodeRoot, 'src/programs/program-http.js'), 'utf8');
    expect(http).toContain('confirmation required');
    expect(http).toContain('launch token required');

    const html = fs.readFileSync(path.join(nodeRoot, 'electron/renderer/index.html'), 'utf8');
    expect(html).toContain('id="program-publish-card"');
    expect(html).toContain('>ATTENTION<');
    const js = fs.readFileSync(path.join(nodeRoot, 'electron/renderer/renderer.js'), 'utf8');
    const offer = js.slice(js.indexOf('function offerProgramPublish'), js.indexOf('async function confirmProgramPublish'));
    expect(offer).not.toContain('fetch(');
    expect(js).toContain('confirmed: true');
    const cascade = fs.readFileSync(path.join(nodeRoot, 'src/ai/task-cascade.js'), 'utf8');
    expect(cascade).toContain("case 'program-launch'");
  });

  it('hashes a local file and charges only when debitPublish is set', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dai-prog-fee-'));
    const file = path.join(root, 'board.bin');
    const bytes = Buffer.from('hello-program');
    fs.writeFileSync(file, bytes);
    const digest = crypto.createHash('sha256').update(bytes).digest('hex');
    let debits = 0;
    let refunds = 0;
    const record = {
      ...chessRecord('daiowner'),
      artifact: { transport: 'peer' },
      path: file,
    };
    const ctx = {
      root,
      isLocal: true,
      owner: 'daiowner',
      debitPublish: () => { debits += 1; return { ok: true }; },
      refundPublish: () => { refunds += 1; },
    };
    const post = (body, extra = {}) => {
      const req = {
        method: 'POST',
        headers: {},
        on(ev, cb) {
          if (ev === 'data') cb(JSON.stringify(body));
          if (ev === 'end') cb();
        },
      };
      const response = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(payload) { this.body = payload; } };
      handleProgramHttp(req, response, { ...ctx, ...extra, url: new URL('http://127.0.0.1/api/programs/publish') });
      return response;
    };

    const ok = post({ ...record, confirmed: true });
    expect(ok.statusCode).toBe(200);
    expect(debits).toBe(1);
    expect(refunds).toBe(0);
    const program = JSON.parse(ok.body).program;
    expect(program.artifact.sha256).toBe(digest);
    expect(program.artifact.bytes).toBe(bytes.length);
    expect(fs.existsSync(artifactPath(root, 'chess-1'))).toBe(true);
    expect(fs.readFileSync(artifactPath(root, 'chess-1')).equals(bytes)).toBe(true);

    const missing = post({ ...record, confirmed: true, id: 'chess-2', path: path.join(root, 'missing.bin') });
    expect(missing.statusCode).toBe(400);
    expect(debits).toBe(1);
    expect(listPrograms(root).some((p) => p.id === 'chess-2')).toBe(false);

    const emptyPath = path.join(root, 'empty.bin');
    fs.writeFileSync(emptyPath, Buffer.alloc(0));
    const empty = post({ ...record, confirmed: true, id: 'chess-4', path: emptyPath });
    expect(empty.statusCode).toBe(400);
    expect(debits).toBe(1);

    const bad = post({ ...record, confirmed: true, id: 'Bad', path: file });
    expect(bad.statusCode).toBe(400);
    expect(debits).toBe(2);
    expect(refunds).toBe(1);
    expect(listPrograms(root).some((p) => p.id === 'Bad')).toBe(false);

    const poor = post({ ...record, confirmed: true, id: 'chess-3', path: file }, {
      debitPublish: () => ({ ok: false, status: 402, error: 'Insufficient balance', balance: 0, required: 1000000000 }),
    });
    expect(poor.statusCode).toBe(402);
    expect(JSON.parse(poor.body).error).toBe('Insufficient balance');
    expect(listPrograms(root).some((p) => p.id === 'chess-3')).toBe(false);
    expect(debits).toBe(2);
  });
});
