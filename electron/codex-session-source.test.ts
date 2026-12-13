import { describe, expect, it } from 'vitest'
import { codexConversationConfigFromRead, codexConversationSource, codexThreadProvider } from './codex-session-source'
import { relaySites } from './relay-sites'

describe('Codex conversation provider identity', () => {
  const relay = { requires_openai_auth: true, base_url: relaySites[0].providerBaseUrls.codex }
  const config = { model_provider: 'active', model_providers: { active: relay, old: relay } }

  it('compares the actual route, not the label, across engine field spellings', () => {
    expect(codexThreadProvider({ model_provider: 'a', modelProvider: 'b' })).toBeNull()
    expect(codexConversationSource(config, 'old', 'solov')).toBe('solov')
    expect(codexConversationSource(config, 'old', 'solov-api')).toBeNull()
    expect(codexConversationSource(config, 'openai')).toBeNull()
    expect(codexConversationSource({ modelProvider: 'alias', modelProviders: { alias: { requiresOpenaiAuth: true } } }, 'openai')).toBe('official')
    expect(codexConversationSource({ modelProvider: 'active', modelProviders: { active: { requiresOpenaiAuth: true, baseUrl: relay.base_url } } }, 'active', 'solov')).toBe('solov')
  })

  it.each(['env_key', 'envKey', 'envHttpHeaders', 'http_headers', 'experimentalBearerToken', 'auth', 'query_params'])('does not classify %s as a managed connection', (key) => {
    const external = { ...relay, [key]: 'MOCK_ENV' }
    expect(codexConversationSource({ ...config, model_providers: { active: relay, old: external } }, 'old')).toBeNull()
    expect(codexConversationSource({ ...config, model_providers: { active: external, old: relay } }, 'old')).toBeNull()
  })

  it('recognizes only the backend synthesized by config/read without changing the raw config or the source checks', () => {
    const backend = 'https://chatgpt.com/backend-api/'
    const raw = { ...config, chatgpt_base_url: backend }
    const result = { config: raw, origins: {}, layers: [{ config }, { config: {} }] }
    const source = (read: unknown) => codexConversationSource(codexConversationConfigFromRead(read), 'old', 'solov')
    expect(source(result)).toBe('solov')
    expect(codexConversationSource(raw, 'old')).toBeNull()
    expect(codexConversationSource(codexConversationConfigFromRead(result), 'old', 'solov-api')).toBeNull()
    for (const changed of [
      { origins: undefined }, { origins: { chatgpt_base_url: {} } }, { layers: [] }, { layers: [null] },
      { layers: [{ config: raw }] }, { layers: [{ config: { chatgptBaseUrl: backend } }] },
      { config: { ...raw, chatgpt_base_url: backend + 'other' } },
      { config: { ...raw, chatgptBaseUrl: backend } },
      { config: { ...raw, openai_base_url: backend } },
      { config: { ...raw, model_providers: { active: relay, old: { ...relay, env_key: 'MOCK_ENV' } } } },
    ]) expect(source({ ...result, ...changed })).toBeNull()
  })

  it('does not trust an ambiguous effective configuration or a shadowed built-in', () => {
    expect(codexConversationSource({ model_provider: 'openai', model_providers: { openai: { env_key: 'MOCK_ENV' } } }, 'openai')).toBeNull()
    expect(codexConversationSource({ ...config, modelProvider: 'other' }, 'old')).toBeNull()
    expect(codexConversationSource({ ...config, profile: 'external' }, 'old')).toBeNull()
    expect(codexConversationSource({ ...config, openai_base_url: 'https://fixture.invalid' }, 'old')).toBeNull()
  })
})
