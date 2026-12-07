import { describe, it, expect } from 'vitest';
import { prepareJob, isIdentityScanJob, BadIdentityJob } from '../src/jobs/job-kind.js';

const ADDR = '0x0000000000000000000000000000000000000001';

describe('job kind', () => {
  it('turns an address scan into paid compute on dai_identity', () => {
    const job = prepareJob({ type: 'verdict', payload: { address: ADDR } });
    expect(job.type).toBe('compute');
    expect(job.skillId).toBe('dai_identity');
    expect(isIdentityScanJob(job)).toBe(true);
  });

  it('turns a web3 domain scan into paid compute', () => {
    const job = prepareJob({ type: 'verdict', payload: { address: 'vitalik.eth' } });
    expect(job.type).toBe('compute');
    expect(job.skillId).toBe('dai_identity');
    expect(isIdentityScanJob(job)).toBe(true);
  });

  it('treats poh_identity with an address as the identity scan', () => {
    const job = prepareJob({ skillId: 'poh_identity', payload: { address: 'assetux.bnb' } });
    expect(job.type).toBe('compute');
    expect(job.skillId).toBe('dai_identity');
    expect(isIdentityScanJob(job)).toBe(true);
  });

  it('rejects a handle, a prompt-only verdict, or a missing target', () => {
    expect(() => prepareJob({ type: 'verdict', payload: { address: 'KsaRedFx' } })).toThrow(BadIdentityJob);
    expect(() => prepareJob({ type: 'verdict', payload: { prompt: 'hello' } })).toThrow(BadIdentityJob);
    expect(() => prepareJob({ type: 'verdict' })).toThrow(BadIdentityJob);
    const plain = prepareJob({ payload: { address: ADDR } });
    expect(plain.type).toBe('compute');
    expect(isIdentityScanJob(plain)).toBe(false);
  });

  it('runs any other skill as compute and keeps the skill id', () => {
    const job = prepareJob({ type: 'skill', skillId: 'web_search', payload: { query: 'x' } });
    expect(job.type).toBe('compute');
    expect(job.skillId).toBe('web_search');
    expect(isIdentityScanJob(job)).toBe(false);
  });

  it('leaves an internal cascade task unchanged', () => {
    const job = prepareJob({ type: 'cascade-task', payload: { cascadeTask: { kind: 'llm' } } });
    expect(job.type).toBe('cascade-task');
    expect(isIdentityScanJob(job)).toBe(false);
  });
});
