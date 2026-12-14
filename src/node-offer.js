/**
 * What this node can put in front of a job: shared files and programs.
 * A file is read like a page. A program that is not a document runs on
 * this computer. The caller includes file text only when the job names it.
 */

import { listDatasets, queryDataset } from './datasets/local-dataset.js';
import { listPrograms, readArtifact } from './programs/program-store.js';

const SLICE = 6000;

export function isDocumentProgram(program) {
  const state = program?.state?.name;
  const engine = program?.engine?.name;
  return state === 'document' || engine === 'document';
}

function listed(root) {
  const files = [];
  const programs = [];
  if (!root) return { files, programs };
  for (const row of listDatasets(root)) {
    if (!row.enabled) continue;
    files.push({
      source: 'dataset',
      id: row.id,
      title: row.title || row.id,
      file: row.file || '',
      description: row.description || '',
    });
  }
  for (const program of listPrograms(root)) {
    if (isDocumentProgram(program)) {
      files.push({
        source: 'program',
        id: program.id,
        title: program.title || program.id,
        file: program.entry || program.id,
        description: 'shared file',
      });
    } else {
      programs.push({
        id: program.id,
        title: program.title || program.id,
        description: 'runs on this computer',
      });
    }
  }
  return { files, programs };
}

function named(prompt, item) {
  const hay = String(prompt || '').toLowerCase();
  return [item.id, item.title, item.file].some((part) => {
    const needle = String(part || '').trim().toLowerCase();
    return needle.length >= 2 && hay.includes(needle);
  });
}

function catalogLines(files, programs) {
  const lines = [];
  for (const file of files) {
    lines.push(`file ${file.id} "${file.title}" ${file.file} ${file.description}`.trim());
  }
  for (const program of programs) {
    lines.push(`program ${program.id} "${program.title}" ${program.description}`.trim());
  }
  return lines.join('\n');
}

/** Catalog plus the text of files the job actually names. */
export async function offerForJob(root, prompt) {
  const { files, programs } = listed(root);
  const catalog = catalogLines(files, programs);
  const chunks = [];
  let used = 0;
  for (const file of files) {
    if (!named(prompt, file) || used >= SLICE) continue;
    let text = '';
    if (file.source === 'dataset') {
      const hit = await queryDataset(root, file.id, { query: prompt, local: true });
      if (hit && !hit.notLocal && hit.enabled !== false) text = hit.slice || '';
    } else {
      const stored = readArtifact(root, file.id);
      if (stored?.bytes) text = stored.bytes.toString('utf8').slice(0, SLICE);
    }
    if (!text) continue;
    const piece = `${file.id}:\n${text}`.slice(0, SLICE - used);
    chunks.push(piece);
    used += piece.length;
  }
  return { catalog, text: chunks.join('\n\n') };
}
