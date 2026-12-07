/**
 * OpenAPI instruction attached to a DAI transfer.
 *
 * The instruction is an OpenAPI 3.x document with exactly one path and exactly
 * one operation. That operation is the message one agent sends another. Call
 * arguments live in the operation's `x-request` extension. Any other OpenAPI
 * fields are kept.
 *
 * Canonical form, hashed by every signer:
 *   sorted object keys (UTF-16 code units), no whitespace, JSON.stringify
 *   string escaping, unicode left as characters, at most 8192 UTF-8 bytes.
 * U+2028, U+2029, and unpaired surrogates are rejected so other languages'
 * JSON encoders stay on the same bytes.
 *
 * The field joins the tx preimage only when present, after `memo` and before
 * `currency`. A transfer without it hashes exactly as before.
 */

const MAX_OPENAPI_BYTES = 8192;
const MAX_DEPTH = 32;
const HTTP_METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);
const OPENAPI_VERSION = /^3\.\d+\.\d+$/;

function rejectUnsafeString(s, what) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x2028 || c === 0x2029) {
      throw new Error(`openapi ${what} contains U+2028 or U+2029`);
    }
    if (c >= 0xD800 && c <= 0xDBFF) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xDC00 && d <= 0xDFFF) { i++; continue; }
      throw new Error(`openapi ${what} has an unpaired surrogate`);
    }
    if (c >= 0xDC00 && c <= 0xDFFF) {
      throw new Error(`openapi ${what} has an unpaired surrogate`);
    }
  }
}

/** Canonical JSON for one value. Objects have sorted keys. */
export function canonicalize(value, depth = 0) {
  if (depth > MAX_DEPTH) throw new Error('openapi document is too deep');
  if (value === null) return 'null';
  if (typeof value === 'string') {
    rejectUnsafeString(value, 'string');
    return JSON.stringify(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('openapi number must be finite');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(v => canonicalize(v, depth + 1)).join(',') + ']';
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return '{' + keys.map(k => {
      rejectUnsafeString(k, 'key');
      if (value[k] === undefined) throw new Error('openapi contains a non-JSON value');
      return JSON.stringify(k) + ':' + canonicalize(value[k], depth + 1);
    }).join(',') + '}';
  }
  throw new Error('openapi contains a non-JSON value');
}

/**
 * Validate an instruction and return it with sorted keys.
 * `null`, `undefined`, and `''` mean the field is absent.
 * A JSON string is accepted and parsed.
 */
export function normalizeOpenapiInstruction(value) {
  if (value == null || value === '') return null;
  let doc = value;
  if (typeof value === 'string') {
    try { doc = JSON.parse(value); }
    catch { throw new Error('openapi must be a JSON object'); }
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('openapi must be a JSON object');
  }
  if (typeof doc.openapi !== 'string' || !OPENAPI_VERSION.test(doc.openapi)) {
    throw new Error('openapi version must be 3.x.y');
  }
  const info = doc.info;
  if (!info || typeof info !== 'object' || Array.isArray(info)) {
    throw new Error('openapi info is required');
  }
  if (typeof info.title !== 'string' || info.title.trim() === '') {
    throw new Error('openapi info.title is required');
  }
  if (typeof info.version !== 'string' || info.version.trim() === '') {
    throw new Error('openapi info.version is required');
  }
  const paths = doc.paths;
  if (!paths || typeof paths !== 'object' || Array.isArray(paths)) {
    throw new Error('openapi paths is required');
  }
  const pathKeys = Object.keys(paths);
  if (pathKeys.length !== 1) throw new Error('openapi instruction must have exactly one path');
  const item = paths[pathKeys[0]];
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error('openapi path item must be an object');
  }
  const ops = Object.keys(item).filter(k => HTTP_METHODS.has(k));
  if (ops.length !== 1) throw new Error('openapi instruction must have exactly one operation');
  const op = item[ops[0]];
  if (!op || typeof op !== 'object' || Array.isArray(op)) {
    throw new Error('openapi operation must be an object');
  }
  if (typeof op.operationId !== 'string' || op.operationId.trim() === '') {
    throw new Error('openapi operationId is required');
  }
  if (doc.servers != null) {
    if (!Array.isArray(doc.servers)) throw new Error('openapi servers must be an array');
    for (const server of doc.servers) {
      if (!server || typeof server !== 'object' || Array.isArray(server) || typeof server.url !== 'string' || server.url === '') {
        throw new Error('openapi servers entries must include a url');
      }
    }
  }
  const canonical = canonicalize(doc);
  if (Buffer.byteLength(canonical, 'utf8') > MAX_OPENAPI_BYTES) {
    throw new Error('openapi instruction exceeds 8192 bytes');
  }
  return JSON.parse(canonical);
}

/**
 * SHA-256 preimage of a transfer. Byte-identical to the historical
 * JSON.stringify when `openapi` is absent. `currency` is last, and only when
 * it is set and not DAI.
 */
export function canonicalTxPreimage(tx) {
  const openapi = (tx.openapi == null || tx.openapi === '')
    ? null
    : normalizeOpenapiInstruction(tx.openapi);
  const currency = tx.currency && tx.currency !== 'DAI' ? tx.currency : undefined;
  let payload = JSON.stringify({
    from: tx.from,
    to: tx.to,
    amount: tx.amount,
    fee: tx.fee,
    nonce: tx.nonce,
    timestamp: tx.timestamp,
    memo: tx.memo,
  });
  if (openapi) payload = payload.slice(0, -1) + ',"openapi":' + canonicalize(openapi) + '}';
  if (currency) payload = payload.slice(0, -1) + ',"currency":' + JSON.stringify(currency) + '}';
  return payload;
}
