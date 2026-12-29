/**
 * File-picker datasets. The original bytes stay beside a sidecar. Nothing
 * here is uploaded to Hugging Face, and nothing is rewritten into rows.jsonl.
 *
 * Layout, under the brain data dir:
 *   dataset_prefs.json          enabled ids (the on/off switch, next to skill prefs)
 *   datasets/<id>/dataset.json  sidecar
 *   datasets/<id>/<file>        original bytes
 *   datasets/<id>/index.sqlite  column index, when node:sqlite can build it
 *
 * A leased query returns only sidecar.columns. Email headers are left out of
 * that list unless the operator named them. sensitivity "local" answers only
 * a truly local caller. The raw file route answers a local caller for any stored file, and everyone else only for a public file.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { execFileSync } from 'child_process';
import { readParameters } from '../space/scene-plan.js';

export const QUERY_LIMIT_MAX = 50;
export const TEXT_SLICE_CHARS = 6000;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const EMAIL_HEADER_RE = /email|e-mail/i;
const EMAIL_VALUE_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const INFOHASH_RE = /\b[0-9a-f]{64}\b/i;

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function datasetsDir(root) {
  return path.join(root, 'datasets');
}

function datasetDir(root, id) {
  return path.join(datasetsDir(root), id);
}

function prefsPath(root) {
  return path.join(root, 'dataset_prefs.json');
}

function readEnabled(root) {
  try {
    const data = JSON.parse(fs.readFileSync(prefsPath(root), 'utf8'));
    return new Set(Array.isArray(data.enabled) ? data.enabled : []);
  } catch {
    return new Set();
  }
}

function writeEnabled(root, set) {
  const file = prefsPath(root);
  const tmp = `${file}.tmp`;
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify({ enabled: [...set] }, null, 2));
  fs.renameSync(tmp, file);
}

export function isDatasetEnabled(root, id) {
  return readEnabled(root).has(id);
}

export function setDatasetEnabled(root, id, on) {
  if (!readSidecar(root, id)) {
    const err = new Error('dataset not found');
    err.status = 404;
    throw err;
  }
  const set = readEnabled(root);
  if (on) set.add(id);
  else set.delete(id);
  writeEnabled(root, set);
  return on;
}

function safeId(id) {
  const s = String(id || '').trim().toLowerCase();
  if (!ID_RE.test(s)) {
    const err = new Error('dataset id must be lowercase letters, digits, and hyphens');
    err.status = 400;
    throw err;
  }
  return s;
}

function slugId(title) {
  const s = String(title || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return ID_RE.test(s) ? s : '';
}

function isEmailHeader(name) {
  return EMAIL_HEADER_RE.test(String(name || ''));
}

function defaultColumns(headers, explicit) {
  const known = new Set(headers);
  if (Array.isArray(explicit) && explicit.length) {
    const picked = [];
    for (const name of explicit) {
      const col = String(name);
      if (!known.has(col)) {
        const err = new Error(`unknown column "${col}"`);
        err.status = 400;
        throw err;
      }
      if (!picked.includes(col)) picked.push(col);
    }
    return picked;
  }
  return headers.filter(name => !isEmailHeader(name));
}

function uniqueHeaders(headers) {
  const seen = new Map();
  return headers.map((raw, i) => {
    let name = String(raw ?? '').trim() || `column_${i + 1}`;
    const n = (seen.get(name) || 0) + 1;
    seen.set(name, n);
    if (n > 1) name = `${name}_${n}`;
    return name;
  });
}

function parseDelimited(text, delim) {
  const rows = [];
  let row = [];
  let cur = '';
  let quoted = false;
  const src = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') { cur += '"'; i++; }
        else quoted = false;
      } else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === delim) { row.push(cur); cur = ''; }
    else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
    else if (c !== '\r') cur += c;
  }
  if (cur.length || row.length) { row.push(cur); rows.push(row); }
  return rows.filter(r => r.some(cell => String(cell).trim() !== ''));
}

function tableFromMatrix(matrix) {
  if (!matrix.length) return { columns: [], rows: [] };
  const columns = uniqueHeaders(matrix[0].map(c => String(c ?? '').trim()));
  const rows = [];
  for (const line of matrix.slice(1)) {
    const row = {};
    columns.forEach((col, i) => { row[col] = String(line[i] ?? '').trim(); });
    rows.push(row);
  }
  return { columns, rows };
}

function xmlDecode(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

function unzip(buf) {
  let eocd = -1;
  const min = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let n = 0; n < count; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.slice(off + 46, off + 46 + nameLen).toString('utf8');
    const localNameLen = buf.readUInt16LE(localOff + 26);
    const localExtraLen = buf.readUInt16LE(localOff + 28);
    const dataOff = localOff + 30 + localNameLen + localExtraLen;
    const comp = buf.slice(dataOff, dataOff + compSize);
    let data;
    if (method === 0) data = comp;
    else if (method === 8) data = zlib.inflateRawSync(comp);
    else throw new Error(`zip method ${method}`);
    files.set(name, data);
    off += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

function parseXlsx(buf) {
  const files = unzip(buf);
  let shared = [];
  const sst = files.get('xl/sharedStrings.xml');
  if (sst) {
    const xml = sst.toString('utf8');
    shared = [...xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map(m => {
      const parts = [...m[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(t => xmlDecode(t[1]));
      return parts.join('');
    });
  }
  const sheetName = [...files.keys()].find(n => /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
  if (!sheetName) return { columns: [], rows: [] };
  const sheet = files.get(sheetName).toString('utf8');
  const byRow = new Map();
  for (const cell of sheet.matchAll(/<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
    const attrs = cell[1] || '';
    const inner = cell[2] || '';
    const ref = (attrs.match(/\br="([^"]+)"/) || [])[1] || '';
    const kind = (attrs.match(/\bt="([^"]+)"/) || [])[1] || '';
    let value = '';
    if (kind === 'inlineStr') {
      value = [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(t => xmlDecode(t[1])).join('');
    } else {
      const v = (inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
      if (v == null) continue;
      value = kind === 's' ? (shared[Number(v)] ?? '') : xmlDecode(v);
    }
    const letters = ref.replace(/[0-9]/g, '');
    let col = 0;
    for (const ch of letters) col = col * 26 + (ch.toUpperCase().charCodeAt(0) - 64);
    col = Math.max(0, col - 1);
    const rowN = Number((ref.match(/(\d+)/) || [])[1] || 0);
    if (!byRow.has(rowN)) byRow.set(rowN, []);
    byRow.get(rowN)[col] = value;
  }
  const ordered = [...byRow.keys()].filter(n => n > 0).sort((a, b) => a - b);
  const matrix = ordered.map(n => byRow.get(n).map(c => c ?? ''));
  return tableFromMatrix(matrix);
}

function parseJsonTable(text) {
  const data = JSON.parse(text);
  if (Array.isArray(data)) {
    if (!data.length) return { columns: [], rows: [] };
    if (Array.isArray(data[0])) return tableFromMatrix(data.map(r => r.map(c => c == null ? '' : String(c))));
    if (data[0] && typeof data[0] === 'object') {
      const columns = uniqueHeaders([...new Set(data.flatMap(row => Object.keys(row || {})))]);
      const rows = data.map(row => {
        const out = {};
        for (const col of columns) out[col] = row?.[col] == null ? '' : String(row[col]);
        return out;
      });
      return { columns, rows };
    }
    return { columns: ['value'], rows: data.map(v => ({ value: String(v) })) };
  }
  if (data && typeof data === 'object') {
    for (const key of ['rows', 'data', 'records']) {
      if (Array.isArray(data[key])) return parseJsonTable(JSON.stringify(data[key]));
    }
    const columns = uniqueHeaders(Object.keys(data));
    const row = {};
    for (const col of columns) row[col] = data[col] == null ? '' : String(data[col]);
    return { columns, rows: [row] };
  }
  return { columns: [], rows: [] };
}

function parseJsonl(text) {
  const objects = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const row = JSON.parse(trimmed);
    if (row && typeof row === 'object' && !Array.isArray(row)) objects.push(row);
  }
  return parseJsonTable(JSON.stringify(objects));
}

export function parseTable(buf, filename) {
  const name = String(filename || '').toLowerCase();
  const text = () => buf.toString('utf8');
  try {
    if (name.endsWith('.xlsx')) return { ...parseXlsx(buf), format: 'xlsx' };
    if (name.endsWith('.tsv')) return { ...tableFromMatrix(parseDelimited(text(), '\t')), format: 'tsv' };
    if (name.endsWith('.csv')) return { ...tableFromMatrix(parseDelimited(text(), ',')), format: 'csv' };
    if (name.endsWith('.jsonl')) return { ...parseJsonl(text()), format: 'jsonl' };
    if (name.endsWith('.json')) return { ...parseJsonTable(text()), format: 'json' };
    return { columns: [], rows: [], format: 'text' };
  } catch (err) {
    return { columns: [], rows: [], format: 'text', parseError: err.message };
  }
}

function project(row, columns) {
  const out = {};
  for (const col of columns) out[col] = row?.[col] == null ? '' : String(row[col]);
  return out;
}

function clampLimit(n) {
  const x = Number(n);
  if (!Number.isFinite(x) || x < 1) return QUERY_LIMIT_MAX;
  return Math.min(QUERY_LIMIT_MAX, Math.floor(x));
}

function jsonPath(key) {
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return `$.${key}`;
  return `$."${String(key).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function keywordRank(rows, query, limit) {
  const terms = String(query || '').toLowerCase().split(/\W+/).filter(w => w.length >= 3);
  if (!terms.length) return rows.slice(0, limit);
  const scored = rows.map(row => {
    const blob = Object.values(row).join(' ').toLowerCase();
    const score = terms.reduce((s, t) => s + (blob.includes(t) ? 1 : 0), 0);
    return { row, score };
  });
  scored.sort((a, b) => b.score - a.score);
  const picked = scored.some(s => s.score > 0) ? scored.filter(s => s.score > 0) : scored;
  return picked.slice(0, limit).map(s => s.row);
}

function textSlice(buf) {
  return buf.toString('utf8').replace(EMAIL_VALUE_RE, '[email]').slice(0, TEXT_SLICE_CHARS);
}

function loadSqlite() {
  // A dynamic import is rewritten by the test bundler and then cannot see the
  // builtin. getBuiltinModule reads it from Node itself. Older nodes, and any
  // process where the builtin is absent, leave the file registered and answer
  // from a parse of the original bytes.
  try {
    if (typeof process.getBuiltinModule !== 'function') return null;
    const mod = process.getBuiltinModule('node:sqlite');
    return mod?.DatabaseSync ? mod : null;
  } catch {
    return null;
  }
}

function openSqlite(dbPath) {
  const { DatabaseSync } = loadSqlite() || {};
  if (!DatabaseSync) {
    const err = new Error('node:sqlite is unavailable');
    throw err;
  }
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE IF NOT EXISTS rows (n INTEGER PRIMARY KEY, data TEXT NOT NULL)');
  return db;
}

function buildIndex(dir, rows, columns) {
  const dbPath = path.join(dir, 'index.sqlite');
  try { fs.rmSync(dbPath, { force: true }); } catch { /* fresh */ }
  const db = openSqlite(dbPath);
  try {
    const ins = db.prepare('INSERT INTO rows (n, data) VALUES (?, ?)');
    db.exec('BEGIN');
    rows.forEach((row, i) => ins.run(i + 1, JSON.stringify(project(row, columns))));
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

function readIndexed(dir, columns, { filters, query, limit }) {
  const dbPath = path.join(dir, 'index.sqlite');
  if (!fs.existsSync(dbPath)) return null;
  const sqlite = loadSqlite();
  if (!sqlite) return null;
  const db = new sqlite.DatabaseSync(dbPath);
  try {
    const clauses = [];
    const params = [];
    for (const [key, value] of Object.entries(filters || {})) {
      clauses.push('json_extract(data, ?) = ?');
      params.push(jsonPath(key), String(value));
    }
    const sql = `SELECT data FROM rows${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''} ORDER BY n`;
    const all = db.prepare(sql).all(...params).map(r => JSON.parse(r.data));
    const ranked = Object.keys(filters || {}).length ? all : keywordRank(all, query, all.length);
    return ranked.slice(0, limit).map(row => project(row, columns));
  } catch {
    return null;
  } finally {
    db.close();
  }
}

function storedFile(dir, fileName) {
  const base = path.basename(String(fileName || ''));
  const full = path.resolve(dir, base);
  const root = path.resolve(dir);
  if (base !== fileName || !full.startsWith(root + path.sep)) {
    const err = new Error('bad dataset file');
    err.status = 500;
    throw err;
  }
  return full;
}

export function readSidecar(root, id) {
  try {
    const dir = datasetDir(root, id);
    const sidecar = JSON.parse(fs.readFileSync(path.join(dir, 'dataset.json'), 'utf8'));
    if (!sidecar || sidecar.id !== id) return null;
    return { dir, sidecar };
  } catch {
    return null;
  }
}

function loadVerified(root, id) {
  const found = readSidecar(root, id);
  if (!found) return null;
  const file = storedFile(found.dir, found.sidecar.file);
  const bytes = fs.readFileSync(file);
  const hash = sha256Hex(bytes);
  if (hash !== found.sidecar.sha256) {
    const err = new Error('sha256 mismatch');
    err.status = 409;
    throw err;
  }
  return { ...found, bytes, file };
}

function denyColumn(name) {
  const err = new Error(`column not allowed: ${name}`);
  err.status = 403;
  err.column = name;
  return err;
}

function rowsFromBytes(bytes, sidecar, opts) {
  const parsed = parseTable(bytes, sidecar.file);
  const allowed = sidecar.columns || [];
  let rows = (parsed.rows || []).map(row => project(row, allowed));
  const filters = opts.filters || {};
  if (Object.keys(filters).length) {
    rows = rows.filter(row => Object.entries(filters).every(([k, v]) => String(row[k] ?? '') === String(v)));
  } else {
    rows = keywordRank(rows, opts.query, rows.length);
  }
  return rows.slice(0, opts.limit).map(row => project(row, opts.view));
}

export async function queryDataset(root, id, opts = {}) {
  let loaded;
  try {
    loaded = loadVerified(root, safeId(id));
  } catch (err) {
    if (err.status === 400) return { notLocal: true };
    throw err;
  }
  if (!loaded) return { notLocal: true };
  const { sidecar, dir, bytes } = loaded;
  if (!isDatasetEnabled(root, sidecar.id)) {
    return { notLocal: false, enabled: false, id: sidecar.id, error: 'dataset disabled' };
  }
  if (sidecar.sensitivity === 'local' && opts.local === false) {
    return { notLocal: false, enabled: true, hidden: true, id: sidecar.id, error: 'dataset is local' };
  }
  const allowed = Array.isArray(sidecar.columns) ? sidecar.columns : [];
  const requested = Array.isArray(opts.columns) ? opts.columns.map(c => String(c)) : allowed;
  for (const col of requested) {
    if (!allowed.includes(col)) throw denyColumn(col);
  }
  for (const col of Object.keys(opts.filters || {})) {
    if (!allowed.includes(col)) throw denyColumn(col);
  }
  const view = requested.length ? requested : allowed;
  const limit = clampLimit(opts.limit);
  let rows = null;
  if (sidecar.indexed !== false && allowed.length) {
    rows = readIndexed(dir, view, { filters: opts.filters, query: opts.query, limit });
  }
  if (!rows) rows = rowsFromBytes(bytes, sidecar, { filters: opts.filters, query: opts.query, limit, view });
  const slice = rows.length
    ? JSON.stringify(rows).slice(0, TEXT_SLICE_CHARS)
    : (allowed.length ? '[]' : textSlice(bytes));
  return {
    notLocal: false,
    enabled: true,
    id: sidecar.id,
    sensitivity: sidecar.sensitivity,
    columns: allowed,
    rows,
    slice,
    limit,
  };
}

function torrentInfohash(bin, filePath) {
  if (!bin) return null;
  try {
    const out = execFileSync(bin, [filePath], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = String(out || '').match(INFOHASH_RE);
    return m ? m[0].toLowerCase() : null;
  } catch {
    return null;
  }
}

export async function addDataset(root, input) {
  const title = String(input.title || '').trim();
  if (!title) {
    const err = new Error('title is required');
    err.status = 400;
    throw err;
  }
  const sensitivity = String(input.sensitivity || '');
  if (!['local', 'leased', 'public'].includes(sensitivity)) {
    const err = new Error('sensitivity must be local, leased, or public');
    err.status = 400;
    throw err;
  }
  const id = safeId(input.id || slugId(title));
  if (readSidecar(root, id)) {
    const err = new Error('dataset already stored');
    err.status = 409;
    throw err;
  }
  const source = path.resolve(String(input.path || ''));
  if (!path.isAbsolute(source) || !fs.existsSync(source) || !fs.statSync(source).isFile()) {
    const err = new Error('path must be an existing file');
    err.status = 400;
    throw err;
  }
  const stat = fs.statSync(source);
  if (stat.size > MAX_FILE_BYTES) {
    const err = new Error('file exceeds 50 MB');
    err.status = 413;
    throw err;
  }
  const fileName = path.basename(source);
  const dir = datasetDir(root, id);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, fileName);
  fs.copyFileSync(source, dest);
  const bytes = fs.readFileSync(dest);
  const parsed = parseTable(bytes, fileName);
  let columns = [];
  let indexed = false;
  try {
    columns = defaultColumns(parsed.columns || [], input.columns);
    if (columns.length && parsed.rows) {
      buildIndex(dir, parsed.rows, columns);
      indexed = true;
    }
  } catch (err) {
    if (err.status) throw err;
    indexed = false;
    try { fs.rmSync(path.join(dir, 'index.sqlite'), { force: true }); } catch { /* keep the file */ }
  }
  const sidecar = {
    v: 1,
    id,
    title,
    description: String(input.description || ''),
    file: fileName,
    sha256: sha256Hex(bytes),
    sensitivity,
    bytes: bytes.length,
    columns,
    indexed,
    subject: { kind: 'dataset', id },
  };
  if (sensitivity === 'public') {
    const infohash = input.infohash && INFOHASH_RE.test(String(input.infohash))
      ? String(input.infohash).match(INFOHASH_RE)[0].toLowerCase()
      : torrentInfohash(input.torrentBin, dest);
    if (infohash) sidecar.infohash = infohash;
  }
  const parameters = readParameters(input.parameters);
  if (Object.keys(parameters).length) sidecar.parameters = parameters;
  fs.writeFileSync(path.join(dir, 'dataset.json'), JSON.stringify(sidecar, null, 2));
  return { ...sidecar, enabled: false };
}

export function listDatasets(root) {
  const dir = datasetsDir(root);
  if (!root || !fs.existsSync(dir)) return [];
  const enabled = readEnabled(root);
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const found = readSidecar(root, name);
    if (!found) continue;
    out.push({ ...found.sidecar, enabled: enabled.has(found.sidecar.id) });
  }
  return out;
}

export function enabledDatasetIds(root) {
  return listDatasets(root).filter(d => d.enabled).map(d => d.id);
}

export function servedDatasets(root) {
  return listDatasets(root)
    .filter(d => d.enabled && d.sensitivity !== 'local')
    .map(d => ({
      id: d.id,
      sensitivity: d.sensitivity,
      file: d.file || '',
      title: d.title || d.id,
    }));
}

const FILE_TYPES = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  markdown: 'text/markdown; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  json: 'application/json; charset=utf-8',
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  glb: 'model/gltf-binary',
  gltf: 'model/gltf+json',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
};

export function fileContentType(name, bytes) {
  const ext = String(name || '').toLowerCase().split('.').pop();
  if (FILE_TYPES[ext]) return FILE_TYPES[ext];
  const head = Buffer.isBuffer(bytes) ? bytes.subarray(0, 15).toString('utf8').trim().toLowerCase() : '';
  if (head.startsWith('<')) return 'text/html; charset=utf-8';
  if (head.startsWith('%pdf-')) return 'application/pdf';
  return 'application/octet-stream';
}

/** Local callers can read a stored file. Everyone else gets a public file only. */
export function readDatasetBytes(root, id, { local = false } = {}) {
  if (!local) return readPublicFile(root, id);
  const loaded = loadVerified(root, safeId(id));
  if (!loaded) {
    const err = new Error('dataset not found');
    err.status = 404;
    throw err;
  }
  return { bytes: loaded.bytes, sha256: loaded.sidecar.sha256, file: loaded.sidecar.file };
}

/** Bytes of a dataset file whose sidecar sha256 matches. Used when a program
 *  record names the same file but artifact.bin was never written. */
export function findDatasetFileByHash(root, digest) {
  const want = String(digest || '');
  if (!root || !/^[0-9a-f]{64}$/.test(want)) return null;
  const dir = path.join(root, 'datasets');
  if (!fs.existsSync(dir)) return null;
  for (const name of fs.readdirSync(dir)) {
    let sidecar;
    try { sidecar = JSON.parse(fs.readFileSync(path.join(dir, name, 'dataset.json'), 'utf8')); }
    catch { continue; }
    if (sidecar?.sha256 !== want || !sidecar.file) continue;
    const file = path.join(dir, name, path.basename(String(sidecar.file)));
    if (!fs.existsSync(file)) continue;
    const bytes = fs.readFileSync(file);
    if (sha256Hex(bytes) === want) return bytes;
  }
  return null;
}

export function readPublicFile(root, id) {
  const loaded = loadVerified(root, safeId(id));
  if (!loaded) {
    const err = new Error('dataset not found');
    err.status = 404;
    throw err;
  }
  if (loaded.sidecar.sensitivity !== 'public' || !isDatasetEnabled(root, loaded.sidecar.id)) {
    const err = new Error('file is not public');
    err.status = 404;
    throw err;
  }
  return { bytes: loaded.bytes, sha256: loaded.sidecar.sha256, file: loaded.sidecar.file };
}

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function readBody(req, max = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > max) {
        reject(Object.assign(new Error('request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function fail(res, err) {
  if (res.writableEnded) return;
  sendJson(res, err.status || 400, { error: err.message, ...(err.column ? { column: err.column } : {}) });
}

/**
 * HTTP routes for the file dataset. Returns false when the path is not ours.
 * Add, enable, and disable are truly-local. Query is public so a peer can ask
 * a leased dataset. The file route is public and still 404 unless sensitivity
 * is public and the dataset is enabled.
 */
export function handleLocalDataset(req, res, ctx) {
  const url = ctx?.url || new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = url.pathname;
  if (pathname !== '/api/datasets' && !pathname.startsWith('/api/datasets/')) return false;
  const root = ctx.root;
  const local = ctx.isLocal === true;

  if (req.method === 'GET' && pathname === '/api/datasets') {
    const rows = listDatasets(root).filter(d => local || (d.enabled && d.sensitivity !== 'local'));
    sendJson(res, 200, { datasets: rows });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/datasets') {
    if (!local) { sendJson(res, 403, { error: 'This endpoint is restricted to localhost.' }); return true; }
    (async () => {
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) : {};
      let paid = null;
      if (typeof ctx.debitPublish === 'function') {
        paid = ctx.debitPublish(body);
        if (!paid?.ok) {
          sendJson(res, paid?.status || 402, {
            error: paid?.error || 'payment failed',
            balance: paid?.balance,
            required: paid?.required,
          });
          return;
        }
      }
      try {
        const dataset = await addDataset(root, { ...body, torrentBin: ctx.torrentBin || null });
        sendJson(res, 200, { ok: true, dataset });
      } catch (err) {
        if (paid?.ok && typeof ctx.refundPublish === 'function') ctx.refundPublish(body);
        throw err;
      }
    })().catch(err => fail(res, err));
    return true;
  }

  const parts = pathname.split('/').filter(Boolean); // api, datasets, id, ...
  const id = parts[2] ? decodeURIComponent(parts[2]) : '';
  const action = parts[3] || '';
  if (parts[0] !== 'api' || parts[1] !== 'datasets' || !id || parts.length > 4) {
    sendJson(res, 404, { error: 'not found' });
    return true;
  }

  if (req.method === 'GET' && !action) {
    const found = readSidecar(root, id);
    if (!found) { sendJson(res, 404, { error: 'dataset not found' }); return true; }
    if (!local && (found.sidecar.sensitivity === 'local' || !isDatasetEnabled(root, id))) {
      sendJson(res, 404, { error: 'dataset not found' });
      return true;
    }
    sendJson(res, 200, { ...found.sidecar, enabled: isDatasetEnabled(root, id) });
    return true;
  }

  if (req.method === 'GET' && action === 'file') {
    try {
      const file = readDatasetBytes(root, id, { local });
      res.statusCode = 200;
      res.setHeader('Content-Type', fileContentType(file.file, file.bytes));
      res.setHeader('Content-Disposition', `inline; filename="${String(file.file).replace(/"/g, '')}"`);
      res.setHeader('X-Content-Sha256', file.sha256);
      res.end(file.bytes);
    } catch (err) {
      fail(res, err);
    }
    return true;
  }

  if (req.method === 'POST' && (action === 'enable' || action === 'disable')) {
    if (!local) { sendJson(res, 403, { error: 'This endpoint is restricted to localhost.' }); return true; }
    try {
      const enabled = setDatasetEnabled(root, safeId(id), action === 'enable');
      sendJson(res, 200, { ok: true, id, enabled });
    } catch (err) {
      fail(res, err);
    }
    return true;
  }

  if (req.method === 'POST' && action === 'query') {
    (async () => {
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) : {};
      const result = await queryDataset(root, id, {
        filters: body.filters && typeof body.filters === 'object' ? body.filters : {},
        columns: body.columns,
        limit: body.limit,
        query: body.query,
        local,
      });
      if (result.notLocal) { sendJson(res, 404, { error: 'dataset not found' }); return; }
      if (result.enabled === false) { sendJson(res, 403, { error: 'dataset disabled' }); return; }
      if (result.hidden) { sendJson(res, 404, { error: 'dataset is local' }); return; }
      sendJson(res, 200, { id: result.id, rows: result.rows, limit: result.limit });
    })().catch(err => fail(res, err));
    return true;
  }

  sendJson(res, 404, { error: 'not found' });
  return true;
}
