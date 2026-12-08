import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { rejectNonLocalStateChange, isPublicPostPath } from '../src/security/api-security.js';
import { openStdioProcess } from '../src/ai/mcp-client.js';
import { executeTaskCascade } from '../src/ai/task-cascade.js';
import {
  AllowanceStore,
  signGrant,
  normalizeGrantBody,
  canonicalGrantBytes,
  stdioCommandDigest,
  assertStdioAllowance,
} from '../src/security/allowance.js';
import { Wallet } from '../src/wallet/wallet.js';

const dirs = [];

function tempStore(now) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dai-allow-'));
  dirs.push(dir);
  return { dir, store: new AllowanceStore(dir, now ? { now } : {}) };
}

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

let wallet;
beforeAll(() => { wallet = Wallet.generate(); });

function fields(over = {}) {
  return {
    v: 1,
    subject: { kind: 'skill', id: 'table_sort' },
    resource: { kind: 'exec', digest: 'sha256:' + 'ab'.repeat(32) },
    mode: 'x',
    limits: { calls: 3, cpuMs: 2000, bytesOut: 1000, maxDai: 1 },
    net: [],
    paths: ['/work'],
    expires: Math.floor(Date.now() / 1000) + 3600,
    leavesMachine: false,
    ...over,
  };
}

function useOf(grant, over = {}) {
  return {
    subject: grant.subject,
    resource: grant.resource,
    mode: grant.mode,
    ...over,
  };
}

describe('allowances', () => {
  it('signs a canonical body and rejects an Ed25519-only grant', () => {
    const body = normalizeGrantBody({ ...fields(), grantor: wallet.address, net: ['Example.COM'] });
    expect(body.net).toEqual(['example.com']);
    expect(body.leavesMachine).toBe(false);
    const signed = signGrant(wallet, fields({ net: ['Example.COM'], leavesMachine: false }));
    const bytes = canonicalGrantBytes(signed);
    expect(bytes.startsWith('{"v":1,"grantor":"')).toBe(true);
    expect(bytes).not.toContain('mldsa');
    expect(bytes).not.toContain('signature');
    expect(bytes).toContain('"leavesMachine":false');
    expect(Wallet.authorizeSignature(
      signed.signingPublicKey, bytes, signed.signature,
      signed.mldsaPublicKey, signed.mldsaSignature, signed.mldsaPublicKey,
    )).toBeNull();

    const onlyEd = {
      ...normalizeGrantBody({ ...fields(), grantor: wallet.address }),
      signingPublicKey: wallet.signingPublicKey,
      signature: wallet.sign(canonicalGrantBytes({ ...fields(), grantor: wallet.address })),
    };
    const { store } = tempStore();
    expect(() => store.add(onlyEd)).toThrow(/hybrid signature required/);
    expect(store.list()).toEqual([]);
  });

  it('rejects an expired grant and a grant for a different subject', () => {
    const clock = { t: 1_700_000_000 };
    const { store } = tempStore(() => clock.t);
    expect(() => store.add(signGrant(wallet, fields({ expires: clock.t })))).toThrow(/expired/);

    const live = signGrant(wallet, fields({
      subject: { kind: 'skill', id: 'A' },
      expires: clock.t + 10,
    }));
    store.add(live);
    expect(() => store.authorize(useOf(live, { subject: { kind: 'skill', id: 'B' } }))).toThrow(/no allowance for skill "B"/);
    expect(store.list()[0].remaining.calls).toBe(3);

    clock.t += 10;
    expect(() => store.authorize(useOf(live))).toThrow(/allowance expired/);
    expect(store.list()[0].remaining.calls).toBe(3);
  });

  it('decrements calls to 0 and fails the next call, including after reload', () => {
    const { dir, store } = tempStore();
    const signed = signGrant(wallet, fields({ limits: { calls: 1, cpuMs: 500, bytesOut: 80, maxDai: 2 } }));
    store.add(signed);
    const use = useOf(signed, { cpuMs: 40, bytesOut: 30 });
    const first = store.authorize(use);
    expect(first.id).toMatch(/^[a-f0-9]{64}$/);
    expect(store.get(first.id).remaining).toEqual({ calls: 0, cpuMs: 460, bytesOut: 50 });
    expect(() => store.authorize(useOf(signed))).toThrow(/allowance calls exhausted/);

    const again = new AllowanceStore(dir);
    expect(again.get(first.id).remaining.calls).toBe(0);
    expect(() => again.authorize(useOf(signed))).toThrow(/allowance calls exhausted/);
  });

  it('drops a tampered grant on load and will not raise remaining above the signed ceiling', () => {
    const { dir, store } = tempStore();
    const signed = signGrant(wallet, fields());
    const saved = store.add(signed);
    const file = path.join(dir, 'grants.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.grants[0].remaining.calls = 999999;
    fs.writeFileSync(file, JSON.stringify(raw));
    const clamped = new AllowanceStore(dir);
    expect(clamped.get(saved.id).remaining.calls).toBe(saved.limits.calls);

    raw.grants[0].subject.id = 'other';
    raw.grants[0].remaining.calls = 1;
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(new AllowanceStore(dir).list()).toEqual([]);
  });

  it('stores auto-sign beside the grant and keeps it out of the signed bytes', () => {
    const signed = signGrant(wallet, { ...fields(), autoSign: true });
    const bytes = canonicalGrantBytes(signed);
    expect(bytes).not.toContain('autoSign');
    const { dir, store } = tempStore();
    const saved = store.add({ ...signed, autoSign: true });
    expect(saved.autoSign).toBe(true);
    const again = new AllowanceStore(dir);
    expect(again.get(saved.id).autoSign).toBe(true);
    const off = store.add(signGrant(wallet, fields({ subject: { kind: 'skill', id: 'other-skill' } })));
    expect(off.autoSign).toBe(false);
  });

  it('refuses a remote POST to /api/allowances', () => {
    expect(isPublicPostPath('/api/allowances')).toBe(false);
    expect(isPublicPostPath('/api/allowances/abcd/revoke')).toBe(false);
    const res = { statusCode: 200, body: '', end(b) { this.body = b; } };
    const remote = { method: 'POST', socket: { remoteAddress: '8.8.8.8' }, headers: {} };
    expect(rejectNonLocalStateChange(remote, res, '/api/allowances')).toBe(true);
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatch(/localhost/);
    // GET is not a state change, so this gate does not answer it. The route
    // itself returns 403 unless the request is truly local.
    res.statusCode = 200;
    expect(rejectNonLocalStateChange(
      { method: 'GET', socket: { remoteAddress: '8.8.8.8' }, headers: {} },
      res,
      '/api/allowances',
    )).toBe(false);
  });

  it('does not spawn an MCP stdio process without a covering allowance', () => {
    let spawned = 0;
    const spawnImpl = () => { spawned += 1; return { pid: 1 }; };
    const spec = { command: 'npx', args: ['-y', 'server'] };
    expect(() => openStdioProcess('files', spec, { spawnImpl })).toThrow(/allowance required:/);
    expect(spawned).toBe(0);

    const { store } = tempStore();
    store.add(signGrant(wallet, fields({
      subject: { kind: 'mcp', id: 'other' },
      resource: { kind: 'mcp', digest: stdioCommandDigest(spec.command, spec.args) },
    })));
    expect(() => openStdioProcess('files', spec, { spawnImpl, allowances: store })).toThrow(/allowance required:/);
    expect(spawned).toBe(0);

    store.add(signGrant(wallet, fields({
      subject: { kind: 'mcp', id: 'files' },
      resource: { kind: 'mcp', digest: stdioCommandDigest('npx', ['different']) },
    })));
    expect(() => openStdioProcess('files', spec, { spawnImpl, allowances: store })).toThrow(/allowance required:/);
    expect(spawned).toBe(0);

    store.add(signGrant(wallet, fields({
      subject: { kind: 'mcp', id: 'files' },
      resource: { kind: 'mcp', digest: stdioCommandDigest(spec.command, spec.args) },
    })));
    expect(openStdioProcess('files', spec, { spawnImpl, allowances: store })).toEqual({ pid: 1 });
    expect(spawned).toBe(1);
    // The spawn checks. It does not itself spend a call.
    const digest = stdioCommandDigest(spec.command, spec.args);
    const covering = store.list().find(g => g.subject.id === 'files' && g.resource.digest === digest);
    expect(covering.remaining.calls).toBe(3);

    expect(() => assertStdioAllowance(null, 'web', { url: 'https://example/mcp', command: 'node' })).not.toThrow();
  });

  it('fails a gossiped MCP task with a clear error and leaves that string out of the reply', async () => {
    const plan = {
      type: 'tasks',
      stages: [[{ id: 'm1', kind: 'mcp', tool: 'files__list', arguments: { query: 'list' } }]],
    };
    const out = await executeTaskCascade(plan, {
      callMcp: async () => {
        assertStdioAllowance(null, 'files', { command: 'npx', args: ['server'] });
      },
      llm: async () => 'synthesized answer',
    }, 'list the files');
    expect(out.results).toHaveLength(1);
    expect(out.results[0].ok).toBe(false);
    expect(out.results[0].error).toMatch(/^allowance required:/);
    expect(out.reply).toBe('synthesized answer');
    expect(out.reply).not.toMatch(/allowance required/);
  });

  it('shows the ATTENTION card before the allowance is posted', () => {
    const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
    const html = fs.readFileSync(path.join(root, 'electron/renderer/index.html'), 'utf8');
    const js = fs.readFileSync(path.join(root, 'electron/renderer/renderer.js'), 'utf8');
    expect(html).toContain('>ATTENTION<');
    expect(html).toContain('id="mcp-allowance-digest"');
    expect(html).toContain('id="mcp-allowance-paths"');
    expect(html).toContain('id="mcp-allowance-hosts"');
    expect(html).toContain('Maximum DAI');
    expect(html).toContain('Output leaves this machine');
    expect(html).toContain('id="mcp-allowance-autosign"');
    expect(html).toContain('Auto-sign session ticks up to this maximum DAI');
    expect(js).toContain('autoSign: card.autoSign === true');
    const addAt = js.indexOf("addBtn.addEventListener('click'");
    const importAt = js.indexOf('importBtn?.addEventListener', addAt);
    const addBody = js.slice(addAt, importAt);
    expect(addBody).toContain("allowanceCard.style.display = 'block'");
    expect(addBody).not.toContain("'/api/allowances'");
    expect(js).toContain("minerApiBase() + '/api/allowances'");
  });
});
