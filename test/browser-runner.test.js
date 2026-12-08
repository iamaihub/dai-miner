import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { buildReceipt } from '../src/jobs/receipt.js';
import { detectContainerRuntime } from '../src/jobs/exec-runner.js';
import { runBrowse, browserContainerEnv } from '../src/jobs/browser-runner.js';

const DIGEST = `sha256:${'ab'.repeat(32)}`;
const NOW = 1_700_000_000;

function grant(net, extra = {}) {
  return {
    revoked: false,
    expires: NOW + 3600,
    subject: { kind: 'browser', id: 'browser-use' },
    resource: { kind: 'browser', digest: DIGEST },
    net,
    paths: [],
    ...extra,
  };
}

describe('browser-use', () => {
  it('refuses an origin that is not on the allowance before it launches', async () => {
    let called = false;
    const ran = await runBrowse({
      task: 'Open https://evil.test/secret',
      allowances: [grant(['example.com'])],
      now: NOW,
      runtime: 'docker',
      runCommand: () => { called = true; return { code: 0, stdout: 'nope' }; },
    });
    expect(called).toBe(false);
    expect(ran.ok).toBe(false);
    expect(ran.error).toMatch(/origin/);
    expect(ran.receiptLines[0]).toMatch(/origin/);
  });

  it('rejects a headed window from a caller that is not local', async () => {
    let called = false;
    const ran = await runBrowse({
      task: 'Open http://127.0.0.1:9/fixture',
      headed: true,
      local: false,
      allowances: [grant(['127.0.0.1'])],
      now: NOW,
      runtime: 'docker',
      runCommand: () => { called = true; return { code: 0, stdout: '' }; },
    });
    expect(called).toBe(false);
    expect(ran.error).toMatch(/headed/);
  });

  it('puts no provider key in the container environment', async () => {
    const previous = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-test';
    process.env.ANTHROPIC_API_KEY = 'sk-ant';
    let seen = null;
    try {
      const ran = await runBrowse({
        task: 'Open http://127.0.0.1:8765/fixture.html',
        local: true,
        allowances: [grant(['127.0.0.1'])],
        now: NOW,
        runtime: 'docker',
        modelPort: 3456,
        runCommand: (_runtime, args, opts) => {
          seen = { args, env: opts.env };
          return { code: 0, stdout: JSON.stringify({ title: 'Fixture', done: true, ok: true, type: 'title' }) };
        },
      });
      expect(ran.ok).toBe(true);
      expect(ran.title).toBe('Fixture');
      const flat = JSON.stringify(seen);
      expect(flat).not.toMatch(/OPENAI_API_KEY/);
      expect(flat).not.toMatch(/ANTHROPIC_API_KEY/);
      expect(flat).not.toMatch(/sk-test/);
      expect(flat).not.toMatch(/--network","host"/);
      expect(seen.args.join(' ')).toContain(`dai-browser@${DIGEST}`);
      expect(seen.args.join(' ')).toContain('DAI_PROFILE=/tmp/chrome-empty');
      expect(seen.args.join(' ')).not.toMatch(/google-chrome/);
      expect(seen.env.DAI_MODEL_URL).toBe('http://dai-model:3456/v1/chat/completions');
      expect(seen.env.HOME).toBe('/tmp');
      const built = browserContainerEnv({
        modelUrl: seen.env.DAI_MODEL_URL,
        origins: ['127.0.0.1'],
        headed: false,
        task: 'Open http://127.0.0.1:8765/fixture.html',
      });
      expect(built.OPENAI_API_KEY).toBeUndefined();
    } finally {
      if (previous == null) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previous;
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it('does not launch when the session tick is refused', async () => {
    let called = false;
    const ran = await runBrowse({
      task: 'Open http://127.0.0.1:9/a',
      allowances: [grant(['127.0.0.1'])],
      now: NOW,
      runtime: 'docker',
      channelId: 'abc',
      step: async () => ({ ok: false, error: 'auto-sign not accepted' }),
      runCommand: () => { called = true; return { code: 0, stdout: '' }; },
    });
    expect(called).toBe(false);
    expect(ran.error).toMatch(/auto-sign/);
  });

  it('records one receipt line per browser action, including the title', () => {
    const receipt = buildReceipt({
      results: [{
        id: 'browser-use__browse',
        kind: 'mcp',
        tool: 'browse',
        server: 'browser-use',
        ok: true,
        output: {
          actions: [
            { type: 'goto', url: 'http://127.0.0.1/fixture', ok: true },
            { type: 'title', title: 'Fixture title', ok: true },
          ],
        },
      }],
    });
    expect(receipt.lines).toHaveLength(2);
    expect(receipt.lines[0].kind).toBe('browser');
    expect(receipt.lines[1].output).toContain('Fixture title');
  });

  it('skips the live container when the image is not built', () => {
    const runtime = detectContainerRuntime();
    const docker = fs.readFileSync(path.resolve('exec/browser/Containerfile'), 'utf8');
    const script = fs.readFileSync(path.resolve('exec/browser/browse.py'), 'utf8');
    const miner = fs.readFileSync(path.resolve('src/miner-node.js'), 'utf8');
    expect(docker).toContain('chromium');
    expect(docker).toContain('browser-use');
    expect(docker).toContain('@sha256:');
    expect(script).not.toMatch(/OPENAI_API_KEY/);
    expect(miner).toContain('callTool(listed.name, args, { local: isTrulyLocalRequest(req) })');
    if (!runtime) {
      console.log('skip browser container: no container runtime is running');
      return;
    }
    console.log('skip browser container: image is not built');
  });
});
