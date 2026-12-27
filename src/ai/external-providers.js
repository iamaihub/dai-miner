/**
 * External AI provider clients (Anthropic / OpenAI / xAI / Gemini / DeepSeek / Alisa / custom).
 * Used as an optional fallback when local Ollama and peer miners are unavailable,
 * and as a target for explicit "public/cloud" chat requests once a user configures a key.
 */

const PROVIDER_DEFAULTS = {
  anthropic: { baseUrl: 'https://api.anthropic.com', model: 'claude-opus-4-8', label: 'Anthropic' },
  openai:    { baseUrl: 'https://api.openai.com',    model: 'gpt-4o-mini', label: 'OpenAI' },
  xai:       { baseUrl: 'https://api.x.ai',           model: 'grok-2-latest', label: 'xAI' },
  // Gemini's OpenAI-compatible root already ends in /openai, so the path is
  // /chat/completions and not another /v1.
  gemini:    {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-2.5-flash',
    label: 'Gemini',
    completionsPath: '/chat/completions',
  },
  deepseek:  { baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', label: 'DeepSeek' },
  // Alice AI LLM on Yandex AI Studio. Auth is Api-Key plus the folder id,
  // not Bearer. seyka.ru and alice.yandex.ru/plugins are the key and plugin
  // pages linked from the settings card; they are not this chat endpoint.
  alisa:     {
    baseUrl: 'https://ai.api.cloud.yandex.net/v1',
    model: 'aliceai-llm',
    label: 'Alisa',
    auth: 'api-key',
    completionsPath: '/chat/completions',
  },
};

export function getConfiguredProviders(config) {
  const providers = config?.aiProviders || {};
  return Object.entries(providers)
    .filter(([, p]) => p && p.enabled && p.apiKey)
    .map(([id, p]) => ({ id, ...p }));
}

async function callAnthropic(provider, messages) {
  const baseUrl = provider.baseUrl || PROVIDER_DEFAULTS.anthropic.baseUrl;
  const model   = provider.model   || PROVIDER_DEFAULTS.anthropic.model;
  const system  = messages.find(m => m.role === 'system')?.content;
  const turns   = messages.filter(m => m.role !== 'system').map(m => ({ role: m.role, content: m.content }));

  const r = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': provider.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({ model, system, messages: turns, max_tokens: 2048 }),
    signal: AbortSignal.timeout(45_000),
  });
  if (!r.ok) throw new Error(`Anthropic API error ${r.status}`);
  const data = await r.json();
  return data.content?.map(c => c.text).filter(Boolean).join('') || '';
}

function alisaModel(provider, defaults) {
  const folder = String(provider.folderId || '').trim();
  const named = String(provider.model || defaults.model || 'aliceai-llm').trim();
  if (named.startsWith('gpt://')) return named;
  if (!folder) throw new Error('Alisa needs a Yandex Cloud folder id');
  return `gpt://${folder}/${named}`;
}

/**
 * Shape one provider call. Pure, so the URL and auth can be tested without
 * sending a request. Throws for an unknown id or an Alisa card with no folder.
 */
export function buildProviderRequest(providerId, provider, messages) {
  const defaults = providerId === 'custom'
    ? { baseUrl: provider?.baseUrl, model: provider?.model, label: 'Custom' }
    : PROVIDER_DEFAULTS[providerId];
  if (!defaults) throw new Error(`Unknown AI provider: ${providerId}`);
  if (providerId === 'anthropic') {
    const baseUrl = provider.baseUrl || defaults.baseUrl;
    const model = provider.model || defaults.model;
    const system = (messages || []).find(m => m.role === 'system')?.content;
    const turns = (messages || []).filter(m => m.role !== 'system').map(m => ({ role: m.role, content: m.content }));
    return {
      url: `${baseUrl}/v1/messages`,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': provider.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: { model, system, messages: turns, max_tokens: 2048 },
      label: defaults.label,
    };
  }
  const baseUrl = String(provider.baseUrl || defaults.baseUrl || '').replace(/\/$/, '');
  const path = defaults.completionsPath || '/v1/chat/completions';
  const headers = { 'Content-Type': 'application/json' };
  let model = provider.model || defaults.model;
  if (defaults.auth === 'api-key') {
    headers.Authorization = `Api-Key ${provider.apiKey}`;
    const folder = String(provider.folderId || '').trim();
    if (folder) headers['OpenAI-Project'] = folder;
    model = alisaModel(provider, defaults);
  } else {
    headers.Authorization = `Bearer ${provider.apiKey}`;
  }
  return {
    url: `${baseUrl}${path}`,
    headers,
    body: { model, messages, temperature: 0.7 },
    label: defaults.label || 'OpenAI',
  };
}

async function callOpenAiCompatible(providerId, provider, messages) {
  const req = buildProviderRequest(providerId, provider, messages);
  const r = await fetch(req.url, {
    method: 'POST',
    headers: req.headers,
    body: JSON.stringify(req.body),
    signal: AbortSignal.timeout(45_000),
  });
  if (!r.ok) throw new Error(`${req.label} API error ${r.status}`);
  const data = await r.json();
  return data.choices?.[0]?.message?.content || '';
}

/**
 * Call a single configured provider by id. Throws on failure.
 */
export async function callExternalProvider(providerId, provider, messages) {
  if (providerId === 'anthropic') return callAnthropic(provider, messages);
  if (PROVIDER_DEFAULTS[providerId] || providerId === 'custom') {
    return callOpenAiCompatible(providerId, provider, messages);
  }
  throw new Error(`Unknown AI provider: ${providerId}`);
}

/**
 * Try every enabled+keyed provider in order until one responds successfully.
 * Returns { reply, providerId } or null if none configured/available.
 */
export async function tryExternalProviders(config, messages) {
  const providers = getConfiguredProviders(config);
  for (const provider of providers) {
    try {
      const reply = await callExternalProvider(provider.id, provider, messages);
      if (reply) return { reply, providerId: provider.id };
    } catch { /* try next provider */ }
  }
  return null;
}
