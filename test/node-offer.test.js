import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { addDataset, setDatasetEnabled } from '../src/datasets/local-dataset.js';
import { publishProgram, saveArtifact } from '../src/programs/program-store.js';
import { offerForJob } from '../src/node-offer.js';

describe('offerForJob', () => {
  it('includes a named file and lists a program that runs here', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dai-offer-'));
    const html = path.join(root, 'cv.html');
    fs.writeFileSync(html, '<h1>Curriculum</h1><p>Bogdan builds DAI.</p>');
    await addDataset(root, {
      title: 'CV page',
      id: 'cv-page',
      path: html,
      sensitivity: 'local',
      description: 'an html resume',
    });
    setDatasetEnabled(root, 'cv-page', true);
    const bytes = Buffer.from('<p>rpc</p>');
    const { createHash } = await import('crypto');
    const sha = createHash('sha256').update(bytes).digest('hex');
    publishProgram(root, {
      id: 'eth-rpc',
      owner: 'dai5ad01caf3cff882dcf0fab40c767d776b2699c51',
      title: 'Ethereum RPC',
      engine: { name: 'unity', version: 'mcp' },
      artifact: { sha256: sha, bytes: bytes.length, transport: 'peer' },
      entry: 'eth-rpc',
      state: { name: 'chess', ops: ['move'], snapshot: 'fen' },
    });
    publishProgram(root, {
      id: 'cv',
      owner: 'dai5ad01caf3cff882dcf0fab40c767d776b2699c51',
      title: 'CV',
      engine: { name: 'document', version: '1' },
      artifact: { sha256: sha, bytes: bytes.length, transport: 'peer' },
      entry: 'cv.html',
      state: { name: 'document', ops: ['patch'], snapshot: 'text' },
    });
    saveArtifact(root, 'cv', bytes);

    const offer = await offerForJob(root, 'read the cv file');
    expect(offer.catalog).toContain('file cv-page');
    expect(offer.catalog).toContain('file cv');
    expect(offer.catalog).toContain('program eth-rpc');
    expect(offer.catalog).toContain('runs on this computer');
    expect(offer.text).toContain('rpc');
    expect(offer.text).not.toContain('Curriculum');
  });
});
