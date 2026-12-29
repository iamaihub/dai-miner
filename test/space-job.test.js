import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { TREASURY_ADDRESS, toRaw } from '../src/assets.js';
import { emptyScene, readScene, writeScene } from '../src/space/scene-store.js';
import { handleSpaceHttp } from '../src/space/space-http.js';
import {
  applySpacePrompt,
  disperseTasks,
  quoteSpaceJob,
  splitSpaceTasks,
  verifySpacePayment,
} from '../src/space/space-job.js';

const HOST = 'dai' + 'a'.repeat(40);
const VISITOR = 'dai' + 'b'.repeat(40);
const OTHER = 'dai' + 'c'.repeat(40);
const dirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dai-space-job-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function call(server, method, reqPath, body) {
  const { port } = server.address();
  const payload = body == null ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { json = null; }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    if (payload) req.end(payload);
    else req.end();
  });
}

describe('a space sentence is a paid job on the hosted address', () => {
  it('splits a forest across peers and keeps DAI always accepted', () => {
    expect(splitSpaceTasks('add a forest')).toEqual(['add trees', 'add bushes', 'add grass', 'add birds']);
    const tasks = disperseTasks(splitSpaceTasks('add a forest'), [
      'http://peer-a',
      { url: 'http://peer-b', wallet: VISITOR },
    ]);
    expect(tasks.map(row => row.peer)).toEqual([
      'http://peer-a', 'http://peer-b', 'http://peer-a', 'http://peer-b',
    ]);
    expect(tasks[1].wallet).toBe(VISITOR);
    const refused = quoteSpaceJob({
      prompt: 'add a tree', currency: 'aiUSD', payer: VISITOR, payTo: HOST, accept: ['DAI'],
    });
    expect(refused.error).toMatch(/does not accept aiUSD/);
    const unknown = quoteSpaceJob({
      prompt: 'add a tree', currency: 'NOPE', payer: VISITOR, payTo: HOST, accept: ['DAI'],
    });
    expect(unknown.error).toMatch(/Unknown currency/);
    const dai = quoteSpaceJob({
      prompt: 'add a tree', currency: 'DAI', payer: VISITOR, payTo: HOST, accept: [],
    });
    expect(dai.currency).toBe('DAI');
    expect(dai.payTo).toBe(HOST);
    expect(dai.fee.raw).toBeGreaterThan(0);
    const owner = quoteSpaceJob({
      prompt: 'add a forest', currency: 'DAI', mode: 'public', payer: HOST, payTo: HOST,
      peers: ['http://peer-a', { url: 'http://peer-b', wallet: VISITOR }],
      accept: ['DAI', 'aiUSD'],
    });
    expect(owner.payTo).toBe(TREASURY_ADDRESS);
    expect(owner.tasks).toHaveLength(4);
    expect(owner.shares.map(row => row.wallet).sort()).toEqual([TREASURY_ADDRESS, VISITOR].sort());
    expect(owner.shares.reduce((sum, row) => sum + row.raw, 0)).toBe(owner.fee.raw);
    const priv = quoteSpaceJob({
      prompt: 'add a forest', currency: 'DAI', mode: 'private', payer: VISITOR, payTo: HOST,
      peers: ['http://peer-a'], accept: ['DAI'],
    });
    expect(priv.tasks.every(row => row.peer === '')).toBe(true);
    const tx = { txHash: 'abc', from: VISITOR, to: HOST, currency: 'DAI', amount: dai.fee.raw };
    expect(verifySpacePayment(tx, dai).ok).toBe(true);
    expect(verifySpacePayment({ ...tx, amount: dai.fee.raw - 1 }, dai).ok).toBe(false);
  });

  it('keeps one scene file per address', () => {
    const dir = tempDir();
    writeScene(dir, { ...emptyScene(HOST), scene: 'Only the host' });
    expect(readScene(dir, OTHER).scene).toBe('');
    expect(readScene(dir, HOST).scene).toBe('Only the host');
    expect(readScene(dir, 'not-an-address').space).toBe('');
  });

  it('builds the minecraft room from the prompt text', () => {
    const applied = applySpacePrompt(emptyScene(HOST), 'build a minecraft game. make sky blue with clouds');
    expect(applied.line).toMatch(/Minecraft/);
    expect(applied.state.scene).toBe('Minecraft');
    expect(applied.state.sky).toBe('#3d8fd4');
    expect(applied.state.clouds).toBe(true);
    expect(applied.state.sprites.some(sprite => sprite.name === 'tree')).toBe(true);
    expect(applied.state.sprites.some(sprite => /minecraft/i.test(sprite.name))).toBe(false);
  });

  it('serves a space only for the wallet this node holds', async () => {
    const dir = tempDir();
    const txs = new Map();
    const noticed = [];
    const server = await listen((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const handled = handleSpaceHttp(req, res, url, {
        dataDir: dir,
        isLocal: true,
        wallet: HOST,
        peers: async () => ['http://peer-a', 'http://peer-b'],
        findTx: hash => txs.get(hash) || null,
        notifyTask: (peer, task) => { noticed.push({ peer, task }); return true; },
      });
      if (!handled) {
        res.statusCode = 404;
        res.end('no');
      }
    });

    async function quoted(prompt, payer, extra = {}) {
      const res = await call(server, 'POST', '/api/space/quote', {
        space: HOST, prompt, payer, currency: 'DAI', mode: 'private', ...extra,
      });
      expect(res.status).toBe(200);
      const tx = {
        txHash: 'h' + txs.size + 'd'.repeat(16),
        from: res.json.quote.payer,
        to: res.json.quote.payTo,
        currency: res.json.quote.currency,
        amount: res.json.quote.fee.raw,
      };
      txs.set(tx.txHash, tx);
      return { quote: res.json.quote, tx };
    }

    try {
      const foreign = await call(server, 'GET', '/api/space/host?space=' + OTHER);
      expect(foreign.json.hosted).toBe(false);
      const missing = await call(server, 'GET', '/api/space/scene?space=' + OTHER);
      expect(missing.status).toBe(404);
      const unity = await call(server, 'GET', '/api/space/unity?space=' + OTHER);
      expect(unity.json.url).toBe('');
      const rejected = await call(server, 'POST', '/api/space/apply', {
        space: OTHER, prompt: 'add a tree', payment: { txHash: 'none', payer: HOST },
      });
      expect(rejected.status).toBe(404);

      const owner = await quoted('add a tree', HOST);
      expect(owner.quote.payTo).toBe(TREASURY_ADDRESS);
      const first = await call(server, 'POST', '/api/space/apply', {
        space: HOST, prompt: 'add a tree', payment: { ...owner.tx, payer: HOST, mode: 'private' },
      });
      expect(first.status).toBe(200);
      expect(first.json.scene.sprites.some(sprite => sprite.name === 'tree')).toBe(true);
      expect(readScene(dir, HOST).access.create).toBe(false);
      const again = await call(server, 'POST', '/api/space/apply', {
        space: HOST, prompt: 'add a tree', payment: { ...owner.tx, payer: HOST, mode: 'private' },
      });
      expect(again.status).toBe(409);

      const visitorPay = await quoted('add a house', VISITOR);
      expect(visitorPay.quote.payTo).toBe(HOST);
      const denied = await call(server, 'POST', '/api/space/apply', {
        space: HOST, prompt: 'add a house', payment: { ...visitorPay.tx, payer: VISITOR, mode: 'private' },
      });
      expect(denied.status).toBe(403);
      expect(readScene(dir, HOST).sprites.some(sprite => sprite.name === 'house')).toBe(false);

      const opened = await call(server, 'POST', '/api/space/scene', {
        space: HOST,
        access: { move: true, talk: true, create: true, take: true },
      });
      expect(opened.status).toBe(200);
      const allowed = await quoted('add a house', VISITOR);
      const placed = await call(server, 'POST', '/api/space/apply', {
        space: HOST, prompt: 'add a house', payment: { ...allowed.tx, payer: VISITOR, mode: 'private' },
      });
      expect(placed.status).toBe(200);
      expect(placed.json.scene.sprites.some(sprite => sprite.name === 'house')).toBe(true);

      const forest = await quoted('add a forest', HOST, { mode: 'public' });
      expect(forest.quote.tasks.map(row => row.task)).toEqual(['add trees', 'add bushes', 'add grass', 'add birds']);
      expect(forest.quote.tasks.filter(row => row.peer).length).toBeGreaterThan(0);
      const grown = await call(server, 'POST', '/api/space/apply', {
        space: HOST,
        prompt: 'add a forest',
        payment: { ...forest.tx, payer: HOST, mode: 'public' },
      });
      expect(grown.status).toBe(200);
      expect(noticed.map(row => row.task)).toEqual(['add trees', 'add bushes', 'add grass', 'add birds']);
      const names = grown.json.scene.sprites.map(sprite => sprite.name).join(' ');
      expect(names).toMatch(/tree/);
      expect(names).toMatch(/bird/);

      const beforeTask = readScene(dir, HOST).sprites.length;
      const ack = await call(server, 'POST', '/api/space/task', { task: 'add trees' });
      expect(ack.status).toBe(200);
      expect(ack.json.ok).toBe(true);
      expect(readScene(dir, HOST).sprites.length).toBe(beforeTask);

      const shop = await call(server, 'POST', '/api/space/scene', {
        space: HOST,
        shop: {
          accept: ['aiUSD'],
          items: [{ name: 'dragon', price: 10000, currency: 'aiUSD', prompt: 'fly', mechanic: 'fly', minutes: 10 }],
        },
      });
      expect(shop.status).toBe(200);
      expect(shop.json.scene.shop.accept).toEqual(['DAI', 'aiUSD']);
      const item = shop.json.scene.shop.items[0];
      expect(item.id).toBe('dragon');
      const short = {
        txHash: 'shop-short',
        from: VISITOR,
        to: HOST,
        currency: 'DAI',
        amount: 1,
      };
      txs.set(short.txHash, short);
      const wrongCoin = await call(server, 'POST', '/api/space/shop', {
        space: HOST, item: item.id, payer: VISITOR, txHash: short.txHash,
      });
      expect(wrongCoin.status).toBe(402);
      const paid = {
        txHash: 'shop-dragon',
        from: VISITOR,
        to: HOST,
        currency: 'aiUSD',
        amount: toRaw('aiUSD', 10000),
      };
      txs.set(paid.txHash, paid);
      const bought = await call(server, 'POST', '/api/space/shop', {
        space: HOST, item: item.id, payer: VISITOR, txHash: paid.txHash,
      });
      expect(bought.status).toBe(200);
      expect(bought.json.scene.unlocks.dragon).toBeGreaterThan(0);
      expect(bought.json.scene.flyUntil).toBeGreaterThan(Date.now());
      const reused = await call(server, 'POST', '/api/space/shop', {
        space: HOST, item: item.id, payer: VISITOR, txHash: paid.txHash,
      });
      expect(reused.status).toBe(409);

      const remote = await listen((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        handleSpaceHttp(req, res, url, {
          dataDir: dir,
          isLocal: false,
          wallet: HOST,
          findTx: hash => txs.get(hash) || null,
        });
      });
      const blockedShop = await call(remote, 'POST', '/api/space/scene', {
        space: HOST, shop: { accept: ['aiEUR'], items: [] },
      });
      expect(blockedShop.status).toBe(403);
      remote.close();
    } finally {
      server.close();
    }
  });
});
