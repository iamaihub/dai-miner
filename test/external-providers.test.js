import { describe, it, expect } from 'vitest';
import { buildProviderRequest } from '../src/ai/external-providers.js';

const messages = [{ role: 'user', content: 'hello' }];

describe('buildProviderRequest', () => {
  it('calls Gemini on the OpenAI-compatible root with a bearer key', () => {
    const req = buildProviderRequest('gemini', { apiKey: 'g-key', model: '' }, messages);
    expect(req.url).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
    expect(req.headers.Authorization).toBe('Bearer g-key');
    expect(req.body.model).toBe('gemini-2.5-flash');
  });

  it('calls DeepSeek chat completions with a bearer key', () => {
    const req = buildProviderRequest('deepseek', { apiKey: 'd-key' }, messages);
    expect(req.url).toBe('https://api.deepseek.com/v1/chat/completions');
    expect(req.headers.Authorization).toBe('Bearer d-key');
    expect(req.body.model).toBe('deepseek-chat');
  });

  it('calls Alisa with an Api-Key, the folder, and an aliceai model uri', () => {
    const req = buildProviderRequest('alisa', { apiKey: 'y-key', folderId: 'b1gfolder', model: '' }, messages);
    expect(req.url).toBe('https://ai.api.cloud.yandex.net/v1/chat/completions');
    expect(req.headers.Authorization).toBe('Api-Key y-key');
    expect(req.headers['OpenAI-Project']).toBe('b1gfolder');
    expect(req.body.model).toBe('gpt://b1gfolder/aliceai-llm');
  });

  it('refuses Alisa when the folder id is missing', () => {
    expect(() => buildProviderRequest('alisa', { apiKey: 'y-key', model: 'aliceai-llm' }, messages))
      .toThrow(/folder id/);
  });

  it('keeps a caller-supplied gpt:// model for Alisa', () => {
    const req = buildProviderRequest('alisa', {
      apiKey: 'y-key',
      folderId: 'b1gfolder',
      model: 'gpt://b1gfolder/yandexgpt-5.1',
    }, messages);
    expect(req.body.model).toBe('gpt://b1gfolder/yandexgpt-5.1');
  });
});
