/**
 * Shared models, sounds, and textures on this node and on peers.
 * A local caller also sees files that stay on this machine.
 */

import { listDatasets } from '../datasets/local-dataset.js';
import { mediaKind } from './scene-plan.js';

async function peerRows(base, fetchImpl) {
  const root = String(base || '').replace(/\/$/, '');
  if (!/^https?:\/\//i.test(root)) return [];
  const fetchFn = fetchImpl || fetch;
  try {
    const listed = await fetchFn(root + '/api/datasets', { signal: AbortSignal.timeout(4000) });
    if (listed && listed.ok) {
      const data = await listed.json();
      if (Array.isArray(data.datasets)) {
        return data.datasets
          .filter(row => row && row.sensitivity !== 'local' && mediaKind(row.file))
          .map(row => ({ ...row, peer: root }));
      }
    }
  } catch { /* try the status catalog */ }
  try {
    const status = await fetchFn(root + '/status', { signal: AbortSignal.timeout(4000) });
    if (!status || !status.ok) return [];
    const data = await status.json();
    return (data.servedDatasets || [])
      .filter(row => row && row.sensitivity !== 'local' && mediaKind(row.file))
      .map(row => ({ ...row, title: row.title || row.id, peer: root }));
  } catch {
    return [];
  }
}

export async function gatherFiles({ root, local = false, peers = [], fetchImpl } = {}) {
  const rows = [];
  if (root) {
    for (const row of listDatasets(root)) {
      if (!row || !row.enabled || !mediaKind(row.file)) continue;
      if (!local && row.sensitivity === 'local') continue;
      rows.push({ ...row, peer: '' });
    }
  }
  let bases = [];
  try {
    bases = typeof peers === 'function' ? await peers() : (peers || []);
  } catch {
    bases = [];
  }
  const found = await Promise.all((bases || []).map(base => peerRows(base, fetchImpl)));
  for (const list of found) rows.push(...list);
  return rows;
}
