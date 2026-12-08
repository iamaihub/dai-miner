/**
 * browser-use, as one container and one receipt line per action.
 *
 * Chromium stays headless unless the caller is on this machine and asked
 * for a window. The profile is an empty directory inside the container.
 * The model URL is this node's own chat API. No outside provider key is
 * placed in the container environment.
 */

import { spawn } from 'child_process';
import { detectContainerRuntime } from './exec-runner.js';

export const BROWSER_MAX_ACTIONS = 8;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const CHROME_PROFILE_RE = /google-chrome|chromium|User Data|\.config\/google/i;

function refuse(line, receiptLines = []) {
  return {
    ok: false,
    title: '',
    actions: [],
    error: line,
    receiptLines: [...receiptLines, line],
  };
}

export function taskHosts(task) {
  const hosts = [];
  const re = /https?:\/\/[^\s"'<>]+/gi;
  for (const match of String(task || '').match(re) || []) {
    try {
      const host = new URL(match).hostname.toLowerCase();
      if (host && !hosts.includes(host)) hosts.push(host);
    } catch { /* skip a broken token */ }
  }
  return hosts;
}

function isBrowserGrant(grant) {
  if (!grant || grant.revoked) return false;
  const subject = grant.subject || {};
  const subjectOk = subject.kind === 'browser'
    || (subject.kind === 'mcp' && subject.id === 'browser-use');
  const digest = grant.resource?.digest || '';
  return subjectOk && DIGEST_RE.test(digest);
}

function pickGrant(allowances, hosts, now) {
  const rows = (Array.isArray(allowances) ? allowances : []).filter(grant => {
    if (!isBrowserGrant(grant)) return false;
    if (Number(grant.expires) <= now) return false;
    const net = (grant.net || []).map(host => String(host).trim().toLowerCase()).filter(Boolean);
    return hosts.every(host => net.includes(host));
  });
  rows.sort((a, b) => Number(a.expires) - Number(b.expires));
  return rows[0] || null;
}

export function browserContainerEnv({ modelUrl, origins, headed, task }) {
  return {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: '/tmp',
    DAI_MODEL_URL: modelUrl,
    DAI_ALLOWED_ORIGINS: origins.join(','),
    DAI_HEADED: headed ? '1' : '0',
    DAI_TASK: String(task || ''),
    DAI_PROFILE: '/tmp/chrome-empty',
  };
}

export function browserContainerArgs({ digest, env }) {
  const args = [
    'run', '--rm',
    '--read-only',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--pids-limit', '128',
    '--memory', '1g',
    '--cpus', '1',
    '--user', '65534:65534',
    '--tmpfs', '/tmp:rw,nosuid,size=256m',
    '--network', 'bridge',
    '--add-host', 'dai-model:host-gateway',
  ];
  for (const [key, value] of Object.entries(env)) {
    if (key === 'PATH') continue;
    args.push('-e', `${key}=${value}`);
  }
  args.push(`dai-browser@${digest}`);
  return args;
}

function parseAction(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return { type: 'browse', title: '', done: true, ok: true };
  try {
    const obj = JSON.parse(text);
    if (obj && typeof obj === 'object') return obj;
  } catch { /* plain title */ }
  return { type: 'title', title: text, done: true, ok: true };
}

function defaultRunCommand(runtime, args, { env, timeoutMs }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(runtime, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: 127, stdout: '', stderr: err.message });
      return;
    }
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, timeoutMs);
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

/**
 * Run a browse task. `runtime: null` forces "runtime unavailable" and does
 * not look for Docker. A headed window requires `local: true`.
 */
export async function runBrowse(input = {}) {
  const task = String(input.task || '');
  const local = input.local === true;
  const headed = input.headed === true;
  if (headed && !local) return refuse('headed is local only');

  const hosts = taskHosts(task);
  if (!hosts.length) return refuse('origin required');

  const now = Number.isInteger(input.now) ? input.now : Math.floor(Date.now() / 1000);
  const allowances = input.allowance ? [input.allowance] : (input.allowances || []);
  const anyBrowser = (Array.isArray(allowances) ? allowances : []).some(isBrowserGrant);
  const grant = pickGrant(allowances, hosts, now);
  if (!grant) return refuse(anyBrowser ? 'origin not allowed' : 'no allowance for browser');
  if (CHROME_PROFILE_RE.test((grant.paths || []).join('\n'))) return refuse('empty profile required');

  let runtime = input.runtime;
  if (runtime === undefined) runtime = detectContainerRuntime();
  if (!runtime) return refuse('runtime unavailable');

  if ((input.channel || input.channelId) && typeof input.step !== 'function') {
    return refuse('channel signer is not available');
  }

  const port = Number(input.modelPort) > 0 ? Number(input.modelPort) : 3456;
  const modelUrl = input.modelUrl || `http://dai-model:${port}/v1/chat/completions`;
  const env = browserContainerEnv({ modelUrl, origins: hosts, headed, task });
  const args = browserContainerArgs({ digest: grant.resource.digest, env });
  const runCommand = input.runCommand || defaultRunCommand;
  const session = typeof input.step === 'function';
  const limit = session ? BROWSER_MAX_ACTIONS : 1;
  const actions = [];
  const receiptLines = [];
  let title = '';

  for (let i = 0; i < limit; i++) {
    if (session) {
      const signed = await input.step({
        line: `browse:${i}`,
        allowance: grant,
        receiptLines: [...receiptLines],
      });
      if (!signed || signed.ok === false) {
        return refuse(signed?.error || 'auto-sign not accepted', receiptLines);
      }
    }
    const ran = await runCommand(runtime, args, { env, timeoutMs: 30_000 });
    const parsed = parseAction(ran?.stdout);
    const action = {
      type: parsed.type || 'browse',
      url: parsed.url || '',
      ok: ran?.code === 0 && parsed.ok !== false,
      title: parsed.title || '',
      output: parsed.title || parsed.output || '',
      error: parsed.ok === false ? (parsed.error || 'browse failed') : (ran?.code === 0 ? '' : (ran?.stderr || 'browse failed')),
      ms: 0,
    };
    actions.push(action);
    receiptLines.push(action.output || action.error || action.type);
    if (action.title) title = action.title;
    if (!action.ok || parsed.done !== false) break;
  }

  return {
    ok: actions.length > 0 && actions.every(action => action.ok),
    title,
    actions,
    error: actions.find(action => !action.ok)?.error || '',
    receiptLines,
    tool: 'browse',
    server: 'browser-use',
  };
}
