/**
 * Space routes that are not part of the block hash:
 * the public say log, and the human check for a space.
 */

import { appendSay, readSay } from './say-log.js';
import { issueNonce, messageFor, checkSignedProof, recordFromScan, SpaceBook } from './verify.js';
import { unityStatus } from './unity-build.js';
import { gatherFiles } from './media-search.js';
import { buildPlan, applyReason, reasonPrompt, searchShared } from './scene-plan.js';
import { parseSceneOps, sceneOpsPrompt } from './scene-ops.js';
import { readScene, writeScene } from './scene-store.js';
import { quoteSpaceJob, verifySpacePayment, applySpacePrompt, shopPriceRaw, acceptsCurrency } from './space-job.js';

const DAI = /^dai[0-9a-f]{40}$/i;

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > limit) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); }
      catch { reject(Object.assign(new Error('invalid json'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function spaceOf(value) {
  const text = String(value || '').trim();
  if (!DAI.test(text)) return '';
  return 'dai' + text.slice(3).toLowerCase();
}

async function quoteFor(ctx, body) {
  const wallet = spaceOf(ctx.wallet);
  const scene = wallet ? readScene(ctx.dataDir, wallet) : null;
  const mode = body.mode === 'public' ? 'public' : 'private';
  const peers = mode === 'public' && typeof ctx.peers === 'function' ? await ctx.peers().catch(() => []) : [];
  return quoteSpaceJob({
    prompt: body.prompt,
    currency: body.currency,
    mode,
    payer: spaceOf(body.payer) || wallet,
    payTo: wallet,
    peers,
    accept: scene?.shop?.accept || ['DAI'],
    price: ctx.price,
  });
}

function txOf(ctx, hash) {
  if (!hash || typeof ctx.findTx !== 'function') return null;
  return ctx.findTx(hash) || null;
}

function cleanItem(row) {
  const name = String(row?.name || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 80);
  if (!name) return null;
  const currency = acceptsCurrency([row?.currency], row?.currency) ? String(row.currency) : 'DAI';
  const id = String(row?.id || name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48);
  return {
    id: id || 'item',
    name,
    price: Math.max(0, Number(row.price) || 0),
    currency,
    prompt: String(row?.prompt || '').slice(0, 200),
    mechanic: row?.mechanic === 'fly' ? 'fly' : '',
    grants: grantsOf(row),
    minutes: Math.max(0, Math.min(24 * 60, Number(row?.minutes) || 0)),
  };
}

const RENT_GRANTS = new Set(['fly', 'ride', 'use', 'sit']);

function grantsOf(row) {
  const listed = Array.isArray(row?.grants) ? row.grants : [];
  const grants = listed
    .map(grant => String(grant || '').toLowerCase())
    .filter(grant => RENT_GRANTS.has(grant))
    .slice(0, 4);
  if (grants.length) return grants;
  return row?.mechanic === 'fly' ? ['fly'] : [];
}

function sameRentName(a, b) {
  const left = String(a || '').toLowerCase();
  const right = String(b || '').toLowerCase();
  if (!left || !right) return false;
  return left === right || left.includes(right) || right.includes(left);
}

async function reasonSceneOps(ctx, prompt, scene) {
  if (typeof ctx.complete !== 'function') return null;
  try {
    const text = await Promise.race([
      Promise.resolve(ctx.complete(sceneOpsPrompt(prompt, scene))),
      new Promise(resolve => setTimeout(() => resolve(''), 8000)),
    ]);
    return parseSceneOps(text);
  } catch {
    return null;
  }
}

export function handleSpaceHttp(req, res, url, ctx) {
  const pathname = url.pathname;
  const ours = pathname === '/api/space/say'
    || pathname === '/api/space/verify'
    || pathname === '/api/space/verify-nonce'
    || pathname === '/api/space/verified'
    || pathname === '/api/space/unity'
    || pathname === '/api/space/media'
    || pathname === '/api/space/plan'
    || pathname === '/api/space/host'
    || pathname === '/api/space/scene'
    || pathname === '/api/space/quote'
    || pathname === '/api/space/apply'
    || pathname === '/api/space/receipt'
    || pathname === '/api/space/shop'
    || pathname === '/api/space/task';
  if (!ours) return false;

  const wallet = spaceOf(ctx.wallet);

  if (req.method === 'GET' && pathname === '/api/space/host') {
    const space = spaceOf(url.searchParams.get('space'));
    const hosted = !!(space && wallet && space === wallet);
    send(res, 200, {
      hosted,
      space: space || '',
      wallet: wallet || '',
      unity: hosted ? unityStatus() : null,
    });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/space/scene') {
    const space = spaceOf(url.searchParams.get('space'));
    if (!space || space !== wallet) {
      send(res, 404, { hosted: false, error: 'this node does not host that space' });
      return true;
    }
    send(res, 200, { hosted: true, scene: readScene(ctx.dataDir, space) });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/space/task') {
    readBody(req, 4096).then(body => {
      const task = String(body.task || '').trim().slice(0, 300);
      if (!task) { send(res, 400, { error: 'task is required' }); return; }
      send(res, 200, { ok: true, task, wallet: wallet || '' });
    }).catch(err => send(res, err.status || 400, { error: err.message }));
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/space/unity') {
    const space = spaceOf(url.searchParams.get('space'));
    if (space && wallet && space !== wallet) {
      send(res, 200, { hosted: false, ready: false, url: '' });
      return true;
    }
    send(res, 200, unityStatus());
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/space/media') {
    const q = String(url.searchParams.get('q') || '').slice(0, 200);
    gatherFiles({ root: ctx.root, local: ctx.isLocal, peers: ctx.peers })
      .then(files => send(res, 200, { matches: searchShared(files, q) }))
      .catch(err => send(res, 500, { error: err.message || 'search failed' }));
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/space/plan') {
    readBody(req, 8192).then(async body => {
      const prompt = String(body.prompt || '').trim().slice(0, 500);
      if (!prompt) { send(res, 400, { error: 'prompt is required' }); return; }
      const files = await gatherFiles({ root: ctx.root, local: ctx.isLocal, peers: ctx.peers });
      let plan = buildPlan({ prompt, files, unity: unityStatus() });
      const interesting = plan.models.length || plan.sounds.length || plan.textures.length;
      if (interesting && typeof ctx.complete === 'function') {
        try {
          const text = await Promise.race([
            Promise.resolve(ctx.complete(reasonPrompt(plan))),
            new Promise(resolve => setTimeout(() => resolve(''), 8000)),
          ]);
          plan = applyReason(plan, text);
        } catch { /* the file plan still stands */ }
      }
      send(res, 200, { plan });
    }).catch(err => send(res, err.status || 400, { error: err.message }));
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/space/quote') {
    readBody(req, 8192).then(async body => {
      const space = spaceOf(body.space) || wallet;
      if (!space || space !== wallet) {
        send(res, 404, { hosted: false, error: 'this node does not host that space' });
        return;
      }
      const quote = await quoteFor(ctx, body);
      if (quote.error) { send(res, quote.unavailable ? 409 : 400, quote); return; }
      send(res, 200, { quote });
    }).catch(err => send(res, err.status || 400, { error: err.message }));
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/space/apply') {
    readBody(req, 65536).then(async body => {
      const space = spaceOf(body.space) || wallet;
      if (!space || space !== wallet) {
        send(res, 404, { hosted: false, error: 'this node does not host that space' });
        return;
      }
      const prompt = String(body.prompt || '').trim().slice(0, 500);
      const payment = body.payment || {};
      const quote = await quoteFor(ctx, { ...payment, prompt, payer: payment.payer });
      if (quote.error) { send(res, 400, quote); return; }
      const tx = txOf(ctx, payment.txHash);
      const check = verifySpacePayment(tx, quote);
      if (!check.ok) { send(res, 402, { error: check.error, code: 'FEE_REQUIRED' }); return; }
      const scene = readScene(ctx.dataDir, space);
      if (scene.spent && scene.spent[check.txHash]) {
        send(res, 409, { error: 'that payment was already used' });
        return;
      }
      const payer = spaceOf(payment.payer);
      const visitor = payer && payer !== space;
      if (visitor && scene.access && scene.access.create !== true) {
        send(res, 403, { error: 'Visitors cannot create here. You can look and use what is already here.' });
        return;
      }
      const ops = await reasonSceneOps(ctx, prompt, scene);
      const applied = applySpacePrompt(scene, prompt, ops);
      const next = {
        ...scene,
        ...applied.state,
        space,
        shop: scene.shop,
        access: scene.access,
        spent: { ...(scene.spent || {}), [check.txHash]: { prompt, payer, at: Date.now() } },
      };
      writeScene(ctx.dataDir, next);
      if (quote.mode === 'public' && typeof ctx.notifyTask === 'function') {
        await Promise.all(quote.tasks.map(row => (row.peer
          ? Promise.resolve(ctx.notifyTask(row.peer, row.task)).catch(() => false)
          : false)));
      }
      send(res, 200, { ok: true, line: applied.line, scene: next, job: quote, txHash: check.txHash });
    }).catch(err => send(res, err.status || 400, { error: err.message }));
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/space/receipt') {
    readBody(req, 8192).then(async body => {
      const space = spaceOf(body.space) || wallet;
      if (!space || space !== wallet) {
        send(res, 404, { hosted: false, error: 'this node does not host that space' });
        return;
      }
      const payment = body.payment || {};
      const quote = await quoteFor(ctx, { ...payment, prompt: body.prompt, payer: payment.payer });
      if (quote.error) { send(res, 400, quote); return; }
      const check = verifySpacePayment(txOf(ctx, payment.txHash), quote);
      if (!check.ok) { send(res, 402, { error: check.error, code: 'FEE_REQUIRED' }); return; }
      const scene = readScene(ctx.dataDir, space);
      if (scene.spent && scene.spent[check.txHash]) {
        send(res, 200, { ok: true, txHash: check.txHash, duplicate: true });
        return;
      }
      scene.spent = { ...(scene.spent || {}), [check.txHash]: { prompt: body.prompt, payer: payment.payer, at: Date.now(), chat: true } };
      writeScene(ctx.dataDir, scene);
      send(res, 200, { ok: true, txHash: check.txHash, job: quote });
    }).catch(err => send(res, err.status || 400, { error: err.message }));
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/space/scene') {
    readBody(req, 65536).then(async body => {
      const space = spaceOf(body.space) || wallet;
      if (!space || space !== wallet) {
        send(res, 404, { hosted: false, error: 'this node does not host that space' });
        return;
      }
      const scene = readScene(ctx.dataDir, space);
      const ownerEdit = (body.shop && typeof body.shop === 'object') || (body.access && typeof body.access === 'object');
      const paidState = body.state && typeof body.state === 'object';
      if (ownerEdit && !ctx.isLocal) {
        send(res, 403, { error: 'the space owner edits this on the node' });
        return;
      }
      if (!ownerEdit && !paidState) {
        send(res, 400, { error: 'nothing to save' });
        return;
      }
      if (ctx.isLocal && body.shop && typeof body.shop === 'object') {
        const accept = Array.isArray(body.shop.accept) ? body.shop.accept.filter(item => acceptsCurrency(body.shop.accept, item) || item === 'DAI') : scene.shop.accept;
        const items = Array.isArray(body.shop.items)
          ? body.shop.items.slice(0, 40).map(cleanItem).filter(Boolean)
          : scene.shop.items;
        scene.shop = { accept: ['DAI', ...accept.filter(item => item !== 'DAI')], items };
      }
      if (ctx.isLocal && body.access && typeof body.access === 'object') {
        scene.access = {
          move: body.access.move !== false,
          talk: body.access.talk !== false,
          create: body.access.create === true,
          take: body.access.take !== false,
        };
      }
      if (paidState) {
        const payment = body.payment || {};
        const quote = await quoteFor(ctx, { ...payment, prompt: body.prompt || payment.prompt || 'scene', payer: payment.payer });
        const check = quote.error ? { ok: false, error: quote.error } : verifySpacePayment(txOf(ctx, payment.txHash), quote);
        if (!check.ok) { send(res, 402, { error: check.error || 'payment required', code: 'FEE_REQUIRED' }); return; }
        if (scene.spent && scene.spent[check.txHash]) {
          send(res, 409, { error: 'that payment was already used' });
          return;
        }
        const payer = spaceOf(payment.payer);
        if (payer && payer !== space && scene.access && scene.access.create !== true) {
          send(res, 403, { error: 'Visitors cannot create here. You can look and use what is already here.' });
          return;
        }
        const src = body.state;
        for (const key of ['x', 'z', 'yaw', 'pitch', 'wall', 'scene', 'sky', 'clouds', 'theme', 'mechanics', 'flyUntil', 'rentals', 'sprites', 'unlocks']) {
          if (src[key] != null) scene[key] = src[key];
        }
        scene.spent = { ...(scene.spent || {}), [check.txHash]: { prompt: body.prompt || '', payer: payment.payer, at: Date.now(), scene: true } };
      }
      writeScene(ctx.dataDir, scene);
      send(res, 200, { ok: true, scene });
    }).catch(err => send(res, err.status || 400, { error: err.message }));
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/space/shop') {
    readBody(req, 8192).then(body => {
      const space = spaceOf(body.space) || wallet;
      if (!space || space !== wallet) {
        send(res, 404, { hosted: false, error: 'this node does not host that space' });
        return;
      }
      const scene = readScene(ctx.dataDir, space);
      const item = (scene.shop.items || []).find(row => row.id === body.item);
      if (!item) { send(res, 404, { error: 'that is not in the shop' }); return; }
      const price = shopPriceRaw(item);
      const tx = txOf(ctx, body.txHash);
      const check = verifySpacePayment(tx, {
        payer: spaceOf(body.payer),
        payTo: space,
        currency: price.currency,
        fee: { raw: price.raw },
      });
      if (!check.ok) { send(res, 402, { error: check.error || 'payment required' }); return; }
      if (!acceptsCurrency(scene.shop.accept, price.currency)) {
        send(res, 400, { error: `This space does not accept ${price.currency}.` });
        return;
      }
      if (scene.spent && scene.spent[check.txHash]) {
        send(res, 409, { error: 'that payment was already used' });
        return;
      }
      scene.unlocks = { ...(scene.unlocks || {}), [item.id]: Date.now() };
      const grants = item.grants && item.grants.length ? item.grants : (item.mechanic === 'fly' ? ['fly'] : ['use']);
      if (item.minutes > 0) {
        const until = Date.now() + item.minutes * 60 * 1000;
        scene.rentals = [...(scene.rentals || []), { object: item.name, grants, until, minutes: item.minutes, id: item.id }];
        if (Array.isArray(scene.sprites)) {
          scene.sprites = scene.sprites.map(sprite => (
            sprite && sameRentName(sprite.name, item.name)
              ? { ...sprite, rent: { grants, until, minutes: item.minutes } }
              : sprite
          ));
        }
        if (grants.includes('fly')) scene.flyUntil = until;
      }
      scene.spent = { ...(scene.spent || {}), [check.txHash]: { shop: item.id, payer: body.payer, at: Date.now() } };
      writeScene(ctx.dataDir, scene);
      send(res, 200, { ok: true, txHash: check.txHash, scene, item });
    }).catch(err => send(res, err.status || 400, { error: err.message }));
    return true;
  }

  const book = ctx.book || new SpaceBook(ctx.dataDir);

  if (req.method === 'GET' && pathname === '/api/space/verify-nonce') {
    const space = spaceOf(url.searchParams.get('space'));
    if (!space) { send(res, 400, { error: 'space must be a dai address' }); return true; }
    const nonce = issueNonce(space);
    send(res, 200, { space, nonce, message: messageFor(space, nonce) });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/space/verified') {
    const space = spaceOf(url.searchParams.get('space'));
    const wallet = String(url.searchParams.get('wallet') || '').trim();
    if (space) {
      const row = book.get(space);
      send(res, 200, { space, verified: !!(row && row.verified), record: row && row.verified ? row : null });
      return true;
    }
    if (wallet) {
      send(res, 200, { spaces: book.findWallet(wallet) });
      return true;
    }
    send(res, 400, { error: 'space or wallet is required' });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/space/say') {
    if (!ctx.isLocal) { send(res, 403, { error: 'the space owner reads this log on the node' }); return true; }
    const space = spaceOf(url.searchParams.get('space'));
    if (!space) { send(res, 400, { error: 'space must be a dai address' }); return true; }
    send(res, 200, { space, messages: readSay(ctx.dataDir, space) });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/space/say') {
    readBody(req, 4096).then(body => {
      const space = spaceOf(body.space);
      if (!space) { send(res, 400, { error: 'space must be a dai address' }); return; }
      const entry = appendSay(ctx.dataDir, { ...body, space });
      send(res, 200, { ok: true, entry });
    }).catch(err => send(res, err.status || 400, { error: err.message }));
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/space/verify') {
    readBody(req, 8192).then(async body => {
      const space = spaceOf(body.space);
      const chain = body.chain === 'solana' ? 'solana' : (body.chain === 'evm' ? 'evm' : '');
      const address = String(body.address || '').trim();
      if (!space || !chain || !address) {
        send(res, 400, { error: 'space, chain, and address are required' });
        return;
      }
      const signed = checkSignedProof({
        chain,
        address,
        message: body.message,
        signature: body.signature,
        space,
      });
      if (!signed) { send(res, 400, { error: 'the signature does not match this space' }); return; }
      let result;
      try {
        result = await ctx.runIdentity(address, chain);
      } catch (err) {
        send(res, 502, { error: err.message || 'dai_identity failed' });
        return;
      }
      const record = recordFromScan(space, chain, address, result);
      if (record.verified) book.mark(space, record);
      send(res, 200, { ok: true, verified: record.verified, record });
    }).catch(err => send(res, err.status || 400, { error: err.message }));
    return true;
  }

  send(res, 405, { error: 'method not allowed' });
  return true;
}
