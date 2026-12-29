/**
 * Space routes that are not part of the block hash:
 * the public say log, and the human check for a space.
 */

import { appendSay, readSay } from './say-log.js';
import { issueNonce, messageFor, checkSignedProof, recordFromScan, SpaceBook } from './verify.js';
import { unityStatus } from './unity-build.js';
import { gatherFiles } from './media-search.js';
import { buildPlan, applyReason, reasonPrompt, searchShared } from './scene-plan.js';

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

export function handleSpaceHttp(req, res, url, ctx) {
  const pathname = url.pathname;
  const ours = pathname === '/api/space/say'
    || pathname === '/api/space/verify'
    || pathname === '/api/space/verify-nonce'
    || pathname === '/api/space/verified'
    || pathname === '/api/space/unity'
    || pathname === '/api/space/media'
    || pathname === '/api/space/plan';
  if (!ours) return false;

  if (req.method === 'GET' && pathname === '/api/space/unity') {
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
      const interesting = plan.intent === 'game' || plan.models.length || plan.sounds.length || plan.textures.length;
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
