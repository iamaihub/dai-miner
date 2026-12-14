'use strict';

/**
 * Load-time QVAC row. device, gpu_layers, ctx_size, and parallel stay
 * strings on the status surface. The SDK load schema wants numbers for
 * the last three; qvac-models coerces them at loadModel. A request does
 * not reload the model. There is no n_threads field.
 */

const { execFileSync } = require('child_process');
const os = require('os');

const MB = 1024;

function row(device, gpuLayers, ctx, parallel) {
  return {
    device: String(device),
    gpu_layers: String(gpuLayers),
    ctx_size: String(ctx),
    parallel: String(parallel),
  };
}

/**
 * @param {{ vramMb?: number, totalMemMb?: number, appleSilicon?: boolean }} report
 */
function selectHardwareRow(report = {}) {
  const vram = Number(report.vramMb) || 0;
  const mem = Number(report.totalMemMb) || 0;
  const apple = report.appleSilicon === true;
  if (vram >= 24 * MB) return row('gpu', 99, 16384, 4);
  if (vram >= 12 * MB) return row('gpu', 99, 8192, 2);
  if (vram >= 6 * MB) return row('gpu', 99, 4096, 1);
  if (apple && mem >= 32 * MB) return row('gpu', 99, 16384, 4);
  if (apple && mem >= 16 * MB) return row('gpu', 99, 8192, 2);
  if (mem >= 8 * MB) return row('cpu', 0, 4096, 1);
  return row('cpu', 0, 2048, 1);
}

function nvidiaVramMb() {
  const bins = ['nvidia-smi', '/usr/bin/nvidia-smi', '/usr/local/bin/nvidia-smi', '/opt/cuda/bin/nvidia-smi'];
  for (const bin of bins) {
    try {
      const out = execFileSync(bin, ['--query-gpu=memory.total', '--format=csv,noheader,nounits'], {
        encoding: 'utf8',
        timeout: 4000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const n = parseInt(String(out).trim().split(/\r?\n/)[0], 10);
      if (n > 0) return n;
    } catch { /* this path is not an NVIDIA driver */ }
  }
  return 0;
}

/** os.cpus(), os.totalmem(), nvidia-smi memory.total, and the Apple Silicon check. */
function readHardwareReport() {
  return {
    cpuCount: os.cpus()?.length || 1,
    totalMemMb: Math.floor(os.totalmem() / (1024 * 1024)),
    vramMb: nvidiaVramMb(),
    appleSilicon: process.platform === 'darwin' && process.arch === 'arm64',
  };
}

module.exports = { selectHardwareRow, readHardwareReport };
