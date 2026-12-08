import { describe, it, expect } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { prepareJob } from '../src/jobs/job-kind.js';
import {
  runExec,
  containerArgs,
  detectContainerRuntime,
  EXEC_WALL_CLOCK_MS,
  EXEC_ONESHOT_CLASS_MS,
  WASM_FUEL,
} from '../src/jobs/exec-runner.js';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const DIGEST = 'sha256:' + 'ab'.repeat(32);
const wasmtimeBin = '/tmp/wasmtime/wasmtime-v29.0.1-x86_64-linux/wasmtime';

function addWasm() {
  return Buffer.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
    0x03, 0x02, 0x01, 0x00,
    0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00,
    0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
  ]);
}

function spinWasm() {
  const body = Buffer.from([0x00, 0x03, 0x40, 0x0c, 0x00, 0x0b, 0x0b]);
  return Buffer.concat([
    Buffer.from([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
      0x03, 0x02, 0x01, 0x00,
      0x07, 0x08, 0x01, 0x04, 0x73, 0x70, 0x69, 0x6e, 0x00, 0x00,
      0x0a, 1 + 1 + body.length, 0x01, body.length,
    ]),
    body,
  ]);
}

function grant(digest, extra = {}) {
  return {
    revoked: false,
    subject: { kind: 'exec', id: 'job' },
    resource: { kind: 'exec', digest },
    net: [],
    paths: [],
    ...extra,
  };
}

describe('exec runner', () => {
  it('keeps exec on the job and does not turn it into a skill', () => {
    const job = prepareJob({
      type: 'chat',
      exec: { lang: 'python', entry: 'main.py', imageDigest: DIGEST },
    });
    expect(job.type).toBe('compute');
    expect(job.exec.lang).toBe('python');
    expect(job.exec.imageDigest).toBe(DIGEST);
    expect(job.skillId).toBeUndefined();
  });

  it('launches python in the image with the network off and the miner dir unmounted', async () => {
    const calls = [];
    const ran = await runExec({
      runtime: 'docker',
      allowance: grant(DIGEST),
      exec: {
        lang: 'python',
        entry: 'main.py',
        imageDigest: DIGEST,
        files: [{ name: 'main.py', content: 'print(1+1)' }],
      },
      runCommand: async (bin, args, opts) => {
        calls.push({ bin, args, opts });
        return { code: 0, stdout: '2\n', stderr: '' };
      },
    });
    expect(ran.ok).toBe(true);
    expect(ran.output).toBe('2');
    expect(ran.receiptLines).toContain('2');
    expect(calls).toHaveLength(1);
    expect(calls[0].bin).toBe('docker');
    expect(calls[0].bin).not.toBe('python3');
    expect(calls[0].args).toContain('python3');
    expect(calls[0].args).toContain('/work/main.py');
    expect(calls[0].args).toContain('--network');
    expect(calls[0].args[calls[0].args.indexOf('--network') + 1]).toBe('none');
    expect(calls[0].args).toContain('--read-only');
    expect(calls[0].args.some(a => String(a).endsWith(':/work:rw'))).toBe(true);
    expect(calls[0].args.join(' ')).not.toContain('/.dai-miner');
    expect(calls[0].args).toContain(`dai-exec@${DIGEST}`);
    expect(calls[0].opts.timeoutMs).toBe(EXEC_WALL_CLOCK_MS);
    expect(EXEC_WALL_CLOCK_MS).toBe(30_000);
    expect(EXEC_ONESHOT_CLASS_MS).toBe(15_000);
  });

  it('returns runtime unavailable and does not spawn when no container runtime exists', async () => {
    let spawned = false;
    const ran = await runExec({
      runtime: null,
      allowance: grant(DIGEST),
      exec: { lang: 'python', entry: 'main.py', imageDigest: DIGEST, files: [{ name: 'main.py', content: 'print(1)' }] },
      runCommand: async () => { spawned = true; return { code: 0, stdout: 'nope', stderr: '' }; },
    });
    expect(ran.ok).toBe(false);
    expect(ran.receiptLines).toEqual(['runtime unavailable']);
    expect(spawned).toBe(false);
  });

  it('refuses a tag, a digest the allowance did not name, a long one-shot, and a compile without a channel', async () => {
    const boom = async () => { throw new Error('should not spawn'); };
    const tag = await runExec({
      runtime: 'docker', allowance: grant(DIGEST), runCommand: boom,
      exec: { lang: 'python', entry: 'main.py', imageDigest: 'dai-exec:latest' },
    });
    expect(tag.receiptLines[0]).toMatch(/image digest/);
    const wrong = await runExec({
      runtime: 'docker', allowance: grant('sha256:' + 'cd'.repeat(32)), runCommand: boom,
      exec: { lang: 'python', entry: 'main.py', imageDigest: DIGEST },
    });
    expect(wrong.error).toBe('no allowance');
    const long = await runExec({
      runtime: 'docker', allowance: grant(DIGEST), runCommand: boom,
      exec: { lang: 'python', entry: 'main.py', imageDigest: DIGEST, limitMs: 60_000 },
    });
    expect(long.error).toMatch(/15-second/);
    const compile = await runExec({
      runtime: 'docker', allowance: grant(DIGEST), runCommand: boom,
      exec: { lang: 'rust', entry: 'main.rs', imageDigest: DIGEST },
    });
    expect(compile.error).toBe('channel required');
  });

  it('does not run the tool when the session step refuses, and ticks compile then run when it accepts', async () => {
    let spawned = 0;
    const refused = await runExec({
      runtime: 'docker',
      allowance: grant(DIGEST),
      channelId: 'abc',
      exec: { lang: 'c', entry: 'main.c', imageDigest: DIGEST, files: [{ name: 'main.c', content: 'int main(){return 0;}' }] },
      step: async () => ({ ok: false, error: 'auto-sign not accepted' }),
      runCommand: async () => { spawned += 1; return { code: 0, stdout: '', stderr: '' }; },
    });
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/auto-sign/);
    expect(spawned).toBe(0);

    const calls = [];
    const accepted = await runExec({
      runtime: 'docker',
      allowance: grant(DIGEST),
      channelId: 'abc',
      exec: { lang: 'c', entry: 'main.c', imageDigest: DIGEST, files: [{ name: 'main.c', content: 'int main(){return 0;}' }] },
      step: async (info) => ({ ok: true, output: await info.call() }),
      runCommand: async (bin, args) => {
        calls.push(args);
        return { code: 0, stdout: calls.length === 1 ? '' : 'ran\n', stderr: '' };
      },
    });
    expect(accepted.ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('cc');
    expect(calls[1]).toContain('/work/a.out');
  });

  it('keeps a hostile entry inside /work', async () => {
    const calls = [];
    await runExec({
      runtime: 'docker',
      allowance: grant(DIGEST),
      exec: {
        lang: 'python',
        entry: '../../etc/passwd',
        imageDigest: DIGEST,
        files: [{ name: '../../etc/passwd', content: 'print(1)' }],
      },
      runCommand: async (bin, args) => {
        calls.push(args);
        return { code: 0, stdout: '1\n', stderr: '' };
      },
    });
    expect(calls[0]).toContain('/work/passwd');
    expect(calls[0]).not.toContain('/etc/passwd');
  });

  it('runs wasm add(2,3) on the host and does not start a container', async () => {
    const wasm = addWasm();
    const digest = 'sha256:' + crypto.createHash('sha256').update(wasm).digest('hex');
    const calls = [];
    const stub = await runExec({
      runtime: 'docker',
      allowance: grant(digest, { paths: [], net: [] }),
      wasmtimeBin: 'wasmtime',
      exec: {
        lang: 'wasm',
        entry: 'add.wasm',
        invoke: 'add',
        args: ['2', '3'],
        files: [{ name: 'add.wasm', contentBase64: wasm.toString('base64') }],
      },
      runCommand: async (bin, args) => {
        calls.push({ bin, args });
        return { code: 0, stdout: '5\n', stderr: '' };
      },
    });
    expect(stub.output).toBe('5');
    expect(calls[0].bin).toBe('wasmtime');
    expect(calls[0].args).toContain(`fuel=${WASM_FUEL}`);
    expect(calls[0].args).not.toContain('--dir');
    expect(calls[0].args.join(' ')).not.toContain('docker');

    if (!fs.existsSync(wasmtimeBin)) {
      console.log('skip live wasmtime: binary is not installed');
      return;
    }
    const live = await runExec({
      runtime: null,
      allowance: grant(digest),
      wasmtimeBin,
      exec: {
        lang: 'wasm',
        entry: 'add.wasm',
        invoke: 'add',
        args: ['2', '3'],
        files: [{ name: 'add.wasm', contentBase64: wasm.toString('base64') }],
      },
    });
    expect(live.ok).toBe(true);
    expect(live.output).toBe('5');
    expect(live.receiptLines).toContain('5');

    const spin = spinWasm();
    const spinDigest = 'sha256:' + crypto.createHash('sha256').update(spin).digest('hex');
    const trapped = await runExec({
      runtime: null,
      allowance: grant(spinDigest),
      wasmtimeBin,
      exec: {
        lang: 'wasm',
        entry: 'spin.wasm',
        invoke: 'spin',
        files: [{ name: 'spin.wasm', contentBase64: spin.toString('base64') }],
      },
    });
    expect(trapped.ok).toBe(false);
    expect(trapped.receiptLines.join('\n')).toMatch(/fuel/i);
  });

  it('uses the network only when the allowance names hosts', () => {
    const off = containerArgs({ runtime: 'podman', digest: DIGEST, workDir: '/tmp/work', command: ['python3', '/work/main.py'], net: [] });
    expect(off[1][off[1].indexOf('--network') + 1]).toBe('none');
    const on = containerArgs({ runtime: 'podman', digest: DIGEST, workDir: '/tmp/work', command: ['python3', '/work/main.py'], net: ['Example.COM'] });
    expect(on[1]).not.toContain('none');
    expect(on[1]).toContain('--add-host');
    expect(on[1]).toContain('example.com:127.0.0.1');
    expect(on[1]).not.toContain('--network host');
  });

  it('wires exec beside the skill runner and leaves shipped skills as JavaScript', () => {
    const miner = fs.readFileSync(path.join(root, 'src/miner-node.js'), 'utf8');
    const cascade = fs.readFileSync(path.join(root, 'src/ai/task-cascade.js'), 'utf8');
    const note = fs.readFileSync(path.join(root, 'test/skill-portability.test.js'), 'utf8');
    const image = fs.readFileSync(path.join(root, 'exec/Containerfile'), 'utf8');
    expect(cascade).toContain("case 'exec'");
    expect(miner).toContain('if (job.exec && !isIdentityScanJob(job))');
    expect(miner).toContain('if (job.skillId && !job.exec && !isIdentityScanJob(job))');
    expect(note).toContain('sandboxed JS');
    expect(image).toContain('python3');
    expect(image).toContain('dotnet-sdk-8.0');
    expect(image).toContain('@sha256:');
    const runtime = detectContainerRuntime();
    if (!runtime) console.log('skip container python: no container runtime is running');
    expect(runtime === null || runtime === 'docker' || runtime === 'podman').toBe(true);
  });
});
