#!/usr/bin/env node
/**
 * patch-qvac-electron.cjs — patch node_modules so QVAC's bare worker can start
 * inside a packaged Electron app instead of crashing the main process.
 *
 * One upstream defect. As of @qvac/sdk 0.28 the worker is spawned by
 * `bare-sidecar` 1.0.1 (bare-runtime is gone). That release already listens
 * for spawn errors and destroys the sidecar, so an ENOENT no longer kills
 * Electron by itself.
 *
 * `bare-sidecar/lib/bare.js` resolves the bare binary via require.asset.
 * In a packaged app that is the VIRTUAL `app.asar` path. Electron's fs
 * shim redirects *reads* to the `app.asar.unpacked` copy (which
 * asarUnpack ships), so the pre-flight `fs.accessSync` passes — but
 * `child_process.spawn` is not asar-aware, so the spawn fails with an
 * async ENOENT:
 *   "Error: spawn …\app.asar\node_modules\…\bare.exe ENOENT"
 * Fix: rewrite `app.asar` → `app.asar.unpacked` in the binary path
 * before spawning.
 *
 * Idempotent. Run with --strict (the build:electron:* scripts do) to fail the
 * build when an anchor can't be found — e.g. after an SDK upgrade changed the
 * file — so we never ship an installer that crashes on start. Without
 * --strict (postinstall) missing anchors only warn.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const NM = path.join(__dirname, '..', 'node_modules');
const strict = process.argv.includes('--strict');

let failed = false;

function fail(msg) {
  failed = true;
  const tag = strict ? 'ERROR' : 'warning';
  console[strict ? 'error' : 'warn'](`[patch-qvac-electron] ${tag}: ${msg}`);
}

function patchFile(relPath, { applied, anchor, replacement }) {
  const file = path.join(NM, relPath);
  if (!fs.existsSync(file)) {
    fail(`${relPath} not found — is the package installed?`);
    return;
  }
  const src = fs.readFileSync(file, 'utf8');
  if (applied(src)) {
    console.log(`[patch-qvac-electron] ${relPath} already patched`);
    return;
  }
  if (!src.includes(anchor)) {
    fail(`anchor not found in ${relPath} — upstream changed, re-check the patch`);
    return;
  }
  fs.writeFileSync(file, src.replace(anchor, replacement));
  console.log(`[patch-qvac-electron] patched ${relPath}`);
}

// bare-sidecar 1.0.1 spawns into a local `subprocess`, then assigns
// this._process. Rewrite that spawn so Electron uses the unpacked binary.
patchFile('bare-sidecar/index.js', {
  applied: (src) => src.includes('app.asar.unpacked'),
  anchor:
    '    const subprocess = spawn(bare, [entry, ...args], {\n' +
    '      detached: opts.detached,\n' +
    "      stdio: [...stdio, 'overlapped']\n" +
    '    })\n',
  replacement:
    '    // DAI patch: Electron cannot spawn a binary at an app.asar virtual path\n' +
    '    // (only execFile is asar-aware); asarUnpack ships the real file under\n' +
    '    // app.asar.unpacked, so point the spawn there.\n' +
    "    const bareBin = String(bare).replace(/\\bapp\\.asar(?=[\\\\/])/, 'app.asar.unpacked')\n" +
    '    const subprocess = spawn(bareBin, [entry, ...args], {\n' +
    '      detached: opts.detached,\n' +
    "      stdio: [...stdio, 'overlapped']\n" +
    '    })\n',
});

if (failed && strict) {
  console.error('[patch-qvac-electron] aborting build: shipping unpatched would crash packaged apps on QVAC start');
  process.exit(1);
}
