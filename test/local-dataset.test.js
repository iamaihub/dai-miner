import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { describe, expect, it, afterEach } from 'vitest';
import { planTaskCascade } from '../src/ai/task-cascade.js';
import { addDataset, handleLocalDataset, queryDataset } from '../src/datasets/local-dataset.js';

const dirs = [];

function tempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dai-dataset-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

function zipFiles(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const raw = Buffer.from(entry.data);
    const data = zlib.deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    const chunk = Buffer.concat([local, name, data]);
    const localOff = offset;
    locals.push(chunk);
    offset += chunk.length;
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(localOff, 42);
    centrals.push(Buffer.concat([central, name]));
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

function serve(root, isLocal) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const handled = handleLocalDataset(req, res, { root, url, isLocal, torrentBin: null });
    if (!handled) {
      res.statusCode = 404;
      res.end('not handled');
    }
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function call(server, method, reqPath, body) {
  const { port } = server.address();
  const payload = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch { /* file bytes */ }
        resolve({ status: res.statusCode, json, buf, sha: res.headers['x-content-sha256'] });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('file-picker datasets', () => {
  it('stores the original CSV, filters a column, and hides email and the raw file', async () => {
    const root = tempRoot();
    const csv = path.join(root, 'Contacts.csv');
    const original = 'name,email,city\nAda,ada@example.com,Paris\nBea,bea@example.com,Lyon\n';
    fs.writeFileSync(csv, original);
    const local = await serve(root, true);
    const remote = await serve(root, false);
    try {
      const added = await call(local, 'POST', '/api/datasets', {
        path: csv, title: 'LinkedIn export', description: 'People I know', sensitivity: 'leased', id: 'contacts-2026',
      });
      expect(added.status).toBe(200);
      expect(added.json.dataset.enabled).toBe(false);
      expect(added.json.dataset.columns).toEqual(['name', 'city']);
      expect(added.json.dataset.subject).toEqual({ kind: 'dataset', id: 'contacts-2026' });
      const stored = fs.readFileSync(path.join(root, 'datasets', 'contacts-2026', added.json.dataset.file));
      expect(stored.equals(Buffer.from(original))).toBe(true);
      expect(crypto.createHash('sha256').update(stored).digest('hex')).toBe(added.json.dataset.sha256);
      expect(fs.existsSync(path.join(root, 'dataset_prefs.json'))).toBe(false);

      const before = await call(local, 'POST', '/api/datasets/contacts-2026/query', { filters: { city: 'Paris' } });
      expect(before.status).toBe(403);
      expect(before.json.error).toBe('dataset disabled');

      const enabled = await call(local, 'POST', '/api/datasets/contacts-2026/enable');
      expect(enabled.json.enabled).toBe(true);
      const prefs = JSON.parse(fs.readFileSync(path.join(root, 'dataset_prefs.json'), 'utf8'));
      expect(prefs.enabled).toEqual(['contacts-2026']);

      const hit = await call(local, 'POST', '/api/datasets/contacts-2026/query', {
        filters: { city: 'Paris' }, columns: ['name', 'city'],
      });
      expect(hit.status).toBe(200);
      expect(hit.json.rows).toEqual([{ name: 'Ada', city: 'Paris' }]);
      expect(hit.json.rows[0].email).toBeUndefined();

      const email = await call(local, 'POST', '/api/datasets/contacts-2026/query', { columns: ['email'] });
      expect(email.status).toBe(403);
      expect(email.json.column).toBe('email');

      const file = await call(local, 'GET', '/api/datasets/contacts-2026/file');
      expect(file.status).toBe(404);
      const remoteFile = await call(remote, 'GET', '/api/datasets/contacts-2026/file');
      expect(remoteFile.status).toBe(404);

      const remoteRows = await call(remote, 'POST', '/api/datasets/contacts-2026/query', { filters: { city: 'Lyon' } });
      expect(remoteRows.status).toBe(200);
      expect(remoteRows.json.rows[0].name).toBe('Bea');
      expect(remoteRows.json.rows[0].email).toBeUndefined();

      const remoteAdd = await call(remote, 'POST', '/api/datasets', {
        path: csv, title: 'nope', description: '', sensitivity: 'public', id: 'nope',
      });
      expect(remoteAdd.status).toBe(403);
    } finally {
      local.close();
      remote.close();
    }
  });

  it('caps a query at 50 rows and serves a public file only while enabled', async () => {
    const root = tempRoot();
    const lines = ['name,city'];
    for (let i = 0; i < 60; i++) lines.push(`P${i},Town`);
    const csv = path.join(root, 'people.csv');
    fs.writeFileSync(csv, lines.join('\n'));
    const server = await serve(root, true);
    try {
      const added = await call(server, 'POST', '/api/datasets', {
        path: csv, title: 'People', description: 'many', sensitivity: 'public', id: 'people',
      });
      expect(added.status).toBe(200);
      expect(added.json.dataset.infohash).toBeUndefined();
      await call(server, 'POST', '/api/datasets/people/enable');
      const q = await call(server, 'POST', '/api/datasets/people/query', { limit: 1000 });
      expect(q.json.rows).toHaveLength(50);
      const file = await call(server, 'GET', '/api/datasets/people/file');
      expect(file.status).toBe(200);
      expect(file.sha).toBe(added.json.dataset.sha256);
      expect(crypto.createHash('sha256').update(file.buf).digest('hex')).toBe(file.sha);
      const onDisk = path.join(root, 'datasets', 'people', 'people.csv');
      fs.writeFileSync(onDisk, Buffer.from('tampered'));
      const bad = await call(server, 'GET', '/api/datasets/people/file');
      expect(bad.status).toBe(409);
    } finally {
      server.close();
    }
  });

  it('keeps an email column only when the sidecar lists it, and indexes xlsx', async () => {
    const root = tempRoot();
    const csv = path.join(root, 'with-email.csv');
    fs.writeFileSync(csv, 'name,email\nAda,ada@example.com\n');
    const listed = await addDataset(root, {
      path: csv, title: 'With email', description: '', sensitivity: 'local', id: 'with-email', columns: ['name', 'email'],
    });
    expect(listed.columns).toEqual(['name', 'email']);
    const { setDatasetEnabled } = await import('../src/datasets/local-dataset.js');
    setDatasetEnabled(root, 'with-email', true);
    const rows = await queryDataset(root, 'with-email', { local: true, columns: ['email'] });
    expect(rows.rows).toEqual([{ email: 'ada@example.com' }]);
    const hidden = await queryDataset(root, 'with-email', { local: false });
    expect(hidden.hidden).toBe(true);

    const sheet = zipFiles([
      { name: 'xl/sharedStrings.xml', data: '<sst><si><t>name</t></si><si><t>city</t></si><si><t>Ada</t></si><si><t>Paris</t></si></sst>' },
      { name: 'xl/worksheets/sheet1.xml', data: '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="s"><v>3</v></c></row></sheetData></worksheet>' },
    ]);
    const xlsx = path.join(root, 'people.xlsx');
    fs.writeFileSync(xlsx, sheet);
    const added = await addDataset(root, {
      path: xlsx, title: 'Sheet', description: '', sensitivity: 'leased', id: 'sheet-1',
    });
    expect(added.columns).toEqual(['name', 'city']);
    expect(added.indexed).toBe(true);
    setDatasetEnabled(root, 'sheet-1', true);
    const found = await queryDataset(root, 'sheet-1', { local: true, filters: { city: 'Paris' } });
    expect(found.rows).toEqual([{ name: 'Ada', city: 'Paris' }]);
  });

  it('records a bittorrent v2 infohash when a local client prints one', async () => {
    const root = tempRoot();
    const csv = path.join(root, 'pub.csv');
    fs.writeFileSync(csv, 'name,city\nAda,Paris\n');
    const bin = path.join(root, 'torrent-bin');
    const hash = 'ab'.repeat(32);
    fs.writeFileSync(bin, `#!/bin/sh\necho bittorrent-v2 ${hash}\n`);
    fs.chmodSync(bin, 0o755);
    const added = await addDataset(root, {
      path: csv, title: 'Public', description: '', sensitivity: 'public', id: 'pub-1', torrentBin: bin,
    });
    expect(added.infohash).toBe(hash);
    const missed = await addDataset(root, {
      path: csv, title: 'Quiet', description: '', sensitivity: 'public', id: 'pub-2', torrentBin: path.join(root, 'missing-bin'),
    });
    expect(missed.infohash).toBeUndefined();
    expect(missed.sha256).toBe(crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'datasets', 'pub-2', 'pub.csv'))).digest('hex'));
  });

  it('plans a local dataset id without turning it into a Hugging Face lookup', () => {
    const plan = planTaskCascade('rows in contacts-2026 who live in Paris', {
      skills: [], mcpTools: [], localDatasetIds: ['contacts-2026'],
    });
    expect(plan.type).toBe('tasks');
    const task = plan.stages.flat().find(t => t.kind === 'dataset');
    expect(task.datasetId).toBe('contacts-2026');
  });

  it('wires the loopback file dialog and the peer query', () => {
    const miner = fs.readFileSync(path.join(path.resolve('src/miner-node.js')), 'utf8');
    const security = fs.readFileSync(path.resolve('src/security/api-security.js'), 'utf8');
    const html = fs.readFileSync(path.resolve('electron/renderer/index.html'), 'utf8');
    const renderer = fs.readFileSync(path.resolve('electron/renderer/renderer.js'), 'utf8');
    const preload = fs.readFileSync(path.resolve('electron/preload.js'), 'utf8');
    const main = fs.readFileSync(path.resolve('electron/main.cjs'), 'utf8');
    const cascade = fs.readFileSync(path.resolve('src/ai/task-cascade.js'), 'utf8');
    expect(miner).toContain('handleLocalDataset');
    expect(miner).toContain('servedDatasets');
    expect(miner).toContain('/api/datasets/${encodeURIComponent(datasetId)}/query');
    expect(security).toContain('PUBLIC_POST_PATTERNS');
    expect(security).toContain('datasets\\/[^/]+\\/query');
    expect(html).toContain('local-dataset-add-btn');
    expect(html).toContain('local-dataset-sensitivity');
    expect(renderer).toContain('datasets.pickFile');
    expect(renderer).toContain("sensitivity: sensEl?.value || 'local'");
    expect(preload).toContain("datasets:pick-file");
    expect(main).toContain("datasets:pick-file");
    expect(main).toContain('showOpenDialog');
    expect(cascade).toContain('task.datasetId');
  });
});
