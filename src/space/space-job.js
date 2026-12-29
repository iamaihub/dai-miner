/**
 * A sentence spoken in a space is an AI job.
 * The fee is quoted before anything changes. A forest is several tasks,
 * one per peer when peers are connected. Private mode stays on this node.
 */

import fs from 'fs';
import vm from 'node:vm';
import { GAS, feeFor } from '../jobs/gas-estimator.js';
import { normalizeCurrency, isKnownAsset, fromRaw, toRaw, TREASURY_ADDRESS } from '../assets.js';

const DAI = /^dai[0-9a-f]{40}$/i;

export function splitSpaceTasks(prompt) {
  const text = String(prompt || '').trim();
  if (!text) return [];
  if (/\b(forest|woods)\b/i.test(text)) {
    return ['add trees', 'add bushes', 'add grass', 'add birds'];
  }
  const parts = text.split(/\s+and\s+|,\s*/i).map(part => part.trim()).filter(Boolean);
  if (parts.length > 1 && parts.length <= 8) return parts;
  return [text];
}

export function disperseTasks(tasks, peers) {
  const list = (peers || []).map(peer => {
    if (typeof peer === 'string') return { peer, wallet: '' };
    return { peer: String(peer?.url || peer?.peer || ''), wallet: String(peer?.wallet || '') };
  }).filter(row => row.peer || row.wallet);
  return (tasks || []).map((task, index) => {
    const row = list.length ? list[index % list.length] : null;
    return {
      task,
      peer: row ? row.peer : '',
      wallet: row ? row.wallet : '',
    };
  });
}

export function shareFee(raw, assignments, hostWallet) {
  const host = String(hostWallet || '');
  const payees = [];
  if (host) payees.push(host);
  for (const row of assignments || []) {
    if (row.wallet && !payees.includes(row.wallet)) payees.push(row.wallet);
  }
  const n = payees.length || 1;
  const each = Math.floor(Number(raw) / n);
  let left = Number(raw) - each * n;
  return payees.map((wallet, index) => {
    const extra = index === 0 ? left : 0;
    left = index === 0 ? 0 : left;
    return { wallet, raw: each + extra };
  });
}

export function acceptsCurrency(accept, currency) {
  const cur = normalizeCurrency(currency || 'DAI');
  if (!isKnownAsset(cur)) return false;
  if (cur === 'DAI') return true;
  return (accept || []).includes(cur);
}

function priceTokens(tokens, currency, price) {
  if (typeof price === 'function') {
    const quoted = price(tokens, currency);
    if (quoted && quoted.unavailable) return quoted;
    if (quoted && quoted.raw > 0) {
      return {
        raw: quoted.raw,
        display: quoted.display != null ? quoted.display : fromRaw(currency, quoted.raw),
      };
    }
  }
  const raw = feeFor(tokens, currency);
  return { raw, display: fromRaw(currency, raw) };
}

export function quoteSpaceJob({ prompt, currency, mode, payer, payTo, peers, accept, price }) {
  const text = String(prompt || '').trim();
  if (!text) return { error: 'prompt is required' };
  const cur = normalizeCurrency(currency || 'DAI');
  if (!isKnownAsset(cur)) return { error: `Unknown currency "${currency}".` };
  if (!acceptsCurrency(accept, cur)) return { error: `This space does not accept ${cur}.` };
  const tasks = splitSpaceTasks(text);
  const publicMode = mode === 'public';
  const assignments = disperseTasks(tasks, publicMode ? peers : []);
  const tokens = GAS.BASE_TOKENS + tasks.length * GAS.TOKENS_PER_SIGNAL;
  const fee = priceTokens(tokens, cur, price);
  if (fee.unavailable) return { error: fee.message || `No price for ${cur}.`, unavailable: true };
  const whoPays = String(payer || '').toLowerCase();
  const host = String(payTo || '').toLowerCase();
  const sink = whoPays && host && whoPays === host ? TREASURY_ADDRESS : host;
  return {
    prompt: text,
    currency: cur,
    mode: publicMode ? 'public' : 'private',
    tokens,
    fee: { raw: fee.raw, display: fee.display },
    tasks: assignments,
    shares: shareFee(fee.raw, publicMode ? assignments : [], sink),
    payer: whoPays,
    payTo: sink,
    host,
  };
}

export function verifySpacePayment(tx, quote) {
  if (!quote || quote.error) return { ok: false, error: quote?.error || 'no quote' };
  if (!tx) return { ok: false, error: 'payment not found' };
  const hash = tx.txHash || tx.id || '';
  if (!hash) return { ok: false, error: 'payment has no hash' };
  const from = String(tx.from || '').toLowerCase();
  const to = String(tx.to || '').toLowerCase();
  const cur = normalizeCurrency(tx.currency || 'DAI');
  if (!DAI.test(from) || from !== quote.payer) return { ok: false, error: 'payment is from a different wallet' };
  if (to !== quote.payTo) return { ok: false, error: 'payment was sent to a different address' };
  if (cur !== quote.currency) return { ok: false, error: 'payment currency does not match the quote' };
  if (!(Number(tx.amount) >= quote.fee.raw)) return { ok: false, error: 'payment is short' };
  return { ok: true, txHash: hash };
}

let spaceApi = null;

function spaceRuntime() {
  if (spaceApi) return spaceApi;
  const context = {
    window: {},
    localStorage: { getItem: () => null, setItem: () => {} },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    performance: { now: () => 0 },
    document: { getElementById: () => null },
    Date,
  };
  vm.createContext(context);
  const file = new URL('../../landing/explorer/space.js', import.meta.url);
  vm.runInContext(fs.readFileSync(file, 'utf8'), context);
  spaceApi = context.window.DaiSpace;
  return spaceApi;
}

export function applySpacePrompt(state, prompt, ops) {
  const api = spaceRuntime();
  api.importState(state || {});
  api.setGate({ move: true, talk: true, create: true, take: true, owner: true });
  const reasoned = Array.isArray(ops) && ops.length ? api.applyOps(ops) : null;
  const line = reasoned || api.interpret(prompt);
  return { line: line || '', state: api.exportState() };
}

export function shopPriceRaw(item) {
  const cur = normalizeCurrency(item?.currency || 'DAI');
  return { currency: cur, raw: toRaw(cur, item?.price) };
}
