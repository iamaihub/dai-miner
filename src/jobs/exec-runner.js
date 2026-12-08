/**
 * One exec runner for many languages.
 *
 * node, python, c, c++, csharp, rust, and go run inside the rootless image
 * in node/exec. wasmtime runs wasm on the host. Nothing in this module
 * invokes a host python, node, or compiler. If Docker and Podman are both
 * absent, wasm still runs and the other languages return the receipt line
 * "runtime unavailable".
 *
 * A one-shot job is killed at EXEC_WALL_CLOCK_MS. That constant is not a
 * user field. Native compiles require a session channel.
 */

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, execFileSync } from 'child_process';

/** Hard wall clock for a one-shot paymentTx exec. Not taken from the job. */
export const EXEC_WALL_CLOCK_MS = 30_000;
/** A declared limit above this, with no channel, is rejected. */
export const EXEC_ONESHOT_CLASS_MS = 15_000;
/** Per-tick wall clock when a session channel is paying for the run. */
export const EXEC_CHANNEL_TICK_MS = 120_000;
/** Fuel for one wasmtime invoke. Not a user field. */
export const WASM_FUEL = 1_000_000;

export const EXEC_LANGS = Object.freeze(['node', 'python', 'csharp', 'c', 'cpp', 'rust', 'go', 'wasm']);
const COMPILE_LANGS = new Set(['c', 'cpp', 'rust', 'go', 'csharp']);
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

const DEFAULT_ENTRY = {
  node: 'main.js',
  python: 'main.py',
  csharp: 'main.cs',
  c: 'main.c',
  cpp: 'main.cpp',
  rust: 'main.rs',
  go: 'main.go',
  wasm: 'main.wasm',
};

export function detectContainerRuntime() {
  for (const bin of ['podman', 'docker']) {
    try {
      execFileSync(bin, ['version'], { stdio: 'ignore', timeout: 4000 });
      return bin;
    } catch {
      /* missing binary, or the daemon is not running */
    }
  }
  return null;
}

function refuse(line) {
  return {
    ok: false,
    output: '',
    error: line,
    receiptLines: [line],
    steps: [{ ok: false, kind: 'exec', error: line, output: '' }],
  };
}

function safeName(name) {
  const base = path.basename(String(name || ''));
  if (!base || base === '.' || base === '..') throw new Error('bad file name');
  return base;
}

function writeFiles(dir, files, entry) {
  fs.mkdirSync(dir, { recursive: true });
  const written = [];
  for (const file of files || []) {
    const name = safeName(file.name || entry);
    const target = path.join(dir, name);
    if (file.contentBase64) fs.writeFileSync(target, Buffer.from(file.contentBase64, 'base64'));
    else fs.writeFileSync(target, String(file.content ?? ''), 'utf8');
    written.push(name);
  }
  return written;
}

function moduleDigest(dir, entry) {
  const file = path.join(dir, safeName(entry));
  const bytes = fs.readFileSync(file);
  return 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex');
}

function matchingGrant(digest, allowance, allowances) {
  const rows = allowance ? [allowance] : (Array.isArray(allowances) ? allowances : []);
  return rows.find(g => g && !g.revoked && g.resource?.digest === digest) || null;
}

function containerCommand(lang, entry) {
  const work = `/work/${safeName(entry)}`;
  switch (lang) {
    case 'node': return [['node', work]];
    case 'python': return [['python3', work]];
    case 'csharp': return [['dotnet', 'run', '--project', '/work']];
    case 'c': return [['cc', '-O2', '-o', '/work/a.out', work], ['/work/a.out']];
    case 'cpp': return [['c++', '-O2', '-o', '/work/a.out', work], ['/work/a.out']];
    case 'rust': return [['rustc', '-O', '-o', '/work/a.out', work], ['/work/a.out']];
    case 'go': return [['go', 'build', '-o', '/work/a.out', work], ['/work/a.out']];
    default: return [];
  }
}

export function containerArgs({ runtime, digest, workDir, command, net }) {
  const args = [
    'run', '--rm',
    '--read-only',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--pids-limit', '64',
    '--memory', '512m',
    '--cpus', '1',
    '--user', '65534:65534',
    '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
    '-e', 'HOME=/tmp',
    '-v', `${workDir}:/work:rw`,
    '--workdir', '/work',
  ];
  const hosts = Array.isArray(net) ? net.map(h => String(h).trim().toLowerCase()).filter(Boolean) : [];
  if (hosts.length === 0) {
    args.push('--network', 'none');
  } else {
    // The grant names the only hosts. Rootless mode has no per-host firewall
    // we can point at those names, so the launch stays off the host network
    // and records the allow-list as extra hosts. It never uses --network host.
    args.push('--network', 'bridge');
    for (const host of hosts) args.push('--add-host', `${host}:127.0.0.1`);
  }
  args.push(`dai-exec@${digest}`, ...command);
  return [runtime, args];
}

function defaultRunCommand(bin, args, { timeoutMs, cwd } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawn(bin, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: 127, signal: null, stdout: '', stderr: e.message });
      return;
    }
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } }, timeoutMs);
    child.stdout.on('data', (d) => { stdout = (stdout + d).slice(0, 100_000); });
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(0, 100_000); });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: 127, signal: null, stdout, stderr: stderr || e.message });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function stepLine(stdout, stderr, code) {
  if (code === 0) return (stdout || '').trim();
  const err = (stderr || stdout || 'exec failed').trim();
  return err.slice(0, 500);
}

/**
 * Run one exec job. `runtime: null` forces the unavailable receipt without
 * probing the machine. `runCommand` replaces the spawn for tests.
 */
export async function runExec(input = {}) {
  const exec = input.exec;
  if (!exec || typeof exec !== 'object') return refuse('exec is required');
  const lang = exec.lang;
  if (!EXEC_LANGS.includes(lang)) return refuse('unknown exec lang');
  const entry = exec.entry || DEFAULT_ENTRY[lang];
  const channelId = input.channelId || exec.channelId || null;
  const hasChannel = !!(input.channel || channelId);
  if (COMPILE_LANGS.has(lang) && !hasChannel) return refuse('channel required');
  if (!hasChannel && exec.limitMs != null && Number(exec.limitMs) > EXEC_ONESHOT_CLASS_MS) {
    return refuse('declared limit exceeds the 15-second class');
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dai-exec-'));
  const receiptLines = [];
  const steps = [];
  try {
    writeFiles(workDir, exec.files || [], entry);
    const run = input.runCommand || defaultRunCommand;
    const wall = hasChannel ? EXEC_CHANNEL_TICK_MS : EXEC_WALL_CLOCK_MS;

    if (lang === 'wasm') {
      const digest = moduleDigest(workDir, entry);
      const grant = matchingGrant(digest, input.allowance, input.allowances);
      if (!grant) return refuse('no allowance');
      const wasi = (grant.paths?.length || 0) > 0 || (grant.net?.length || 0) > 0;
      const bin = input.wasmtimeBin || process.env.WASMTIME || 'wasmtime';
      const args = ['run', '-W', `fuel=${WASM_FUEL}`, '--invoke', exec.invoke || 'add', path.join(workDir, safeName(entry))];
      if (wasi) {
        for (const p of grant.paths || []) args.splice(1, 0, '--dir', String(p));
      }
      for (const a of exec.args || []) args.push(String(a));
      const ran = await runOne(input, run, {
        bin, args, wall, line: 'run wasm', grant, hasChannel, cwd: workDir,
      });
      if (ran.refused) return { ...refuse(ran.error), receiptLines: ran.receiptLines || [ran.error] };
      const text = stepLine(ran.stdout, ran.stderr, ran.code);
      receiptLines.push(text);
      const fuelFailed = ran.code !== 0 && /fuel/i.test(ran.stderr || '');
      steps.push({ ok: ran.code === 0, kind: 'exec', output: ran.code === 0 ? text : '', error: ran.code === 0 ? '' : text, ms: ran.ms || 0 });
      return {
        ok: ran.code === 0,
        output: ran.code === 0 ? text : '',
        error: ran.code === 0 ? '' : text,
        receiptLines,
        steps,
        fuelFailed,
      };
    }

    if (!DIGEST_RE.test(exec.imageDigest || '')) return refuse('image digest required');
    const grant = matchingGrant(exec.imageDigest, input.allowance, input.allowances);
    if (!grant) return refuse('no allowance');
    const runtime = input.runtime === undefined ? detectContainerRuntime() : input.runtime;
    if (!runtime) return refuse('runtime unavailable');

    const commands = containerCommand(lang, entry);
    let last = { code: 0, stdout: '', stderr: '' };
    for (let i = 0; i < commands.length; i++) {
      const command = commands[i];
      const line = commands.length > 1 && i === 0 ? `compile ${lang}` : `run ${lang}`;
      const [bin, args] = containerArgs({
        runtime, digest: exec.imageDigest, workDir, command, net: grant.net,
      });
      const ran = await runOne(input, run, { bin, args, wall, line, grant, hasChannel, cwd: workDir });
      if (ran.refused) return { ...refuse(ran.error), receiptLines: [...receiptLines, ran.error] };
      last = ran;
      const text = stepLine(ran.stdout, ran.stderr, ran.code);
      receiptLines.push(text || line);
      steps.push({ ok: ran.code === 0, kind: 'exec', output: ran.code === 0 ? (ran.stdout || '').trim() : '', error: ran.code === 0 ? '' : text, ms: ran.ms || 0 });
      if (ran.code !== 0) {
        return { ok: false, output: '', error: text, receiptLines, steps };
      }
    }
    const output = (last.stdout || '').trim();
    return { ok: true, output, error: '', receiptLines, steps };
  } catch (e) {
    return refuse(e.message || 'exec failed');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

async function runOne(input, run, { bin, args, wall, line, grant, hasChannel, cwd }) {
  const started = Date.now();
  const call = () => run(bin, args, { timeoutMs: wall, cwd });
  if (!hasChannel) {
    const ran = await call();
    return { ...ran, ms: Date.now() - started, receiptLines: [] };
  }
  if (typeof input.step !== 'function') return { refused: true, error: 'channel signer is not available' };
  let ran = null;
  const stepped = await input.step({
    line,
    allowance: grant,
    receiptLines: input.receiptLines || [],
    call: async () => { ran = await call(); return ran; },
  });
  if (!stepped?.ok) return { refused: true, error: stepped?.error || 'auto-sign not accepted' };
  if (!ran) return { refused: true, error: 'session step did not run the call' };
  return { ...ran, ms: Date.now() - started };
}
