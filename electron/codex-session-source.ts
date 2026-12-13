import path from 'node:path'
import { parseCodexToml } from './codex-config-syntax'
import { isJsonRecord, MAX_NATIVE_CONFIG_BYTES, withoutByteOrderMark } from './config-files-context'
import { isDeepSeekPlatformBaseUrl } from './deepseek-platform'
import { relaySiteEndpointIdForBaseUrl, relaySites } from './relay-sites'
import { readSafeUtf8FileSync } from './safe-local-data'

// thread/list、thread/resume 用 modelProvider，配置和原生记录用 model_provider。
// 不按模型、显示名或相似的 provider 名猜服务商。两种字段同时出现时必须一致。
export function codexThreadProvider(record: Record<string, unknown>): string | null {
  const value = record.modelProvider ?? record.model_provider
  if (record.modelProvider != null && record.model_provider != null && record.modelProvider !== record.model_provider) return null
  return typeof value === 'string' && value && value.trim() === value ? value : null
}

function usesOwnCredentials(entry: Record<string, unknown>): boolean {
  // 与 config-files 的 carriesCodexProviderCredentials 一致，兼容引擎序列化后的字段名。
  return ['env_key', 'env_key_instructions', 'experimental_bearer_token', 'auth', 'gateway_oauth', 'aws',
    'http_headers', 'env_http_headers', 'query_params'].some((key) =>
    entry[key] != null || entry[key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())] != null)
}

function route(providers: Record<string, unknown>, name: string, site?: string): string | null {
  if (name === 'openai') return Object.hasOwn(providers, name) ? null : 'official'
  if (name === 'ollama' || name === 'lmstudio' || !Object.hasOwn(providers, name)) return null
  const entry = providers[name]
  if (!isJsonRecord(entry) || usesOwnCredentials(entry)) return null
  const auth = entry.requires_openai_auth ?? entry.requiresOpenaiAuth
  if (auth !== true || entry.requiresOpenaiAuth === false) return null
  const url = entry.base_url ?? entry.baseUrl
  if (url == null) return 'official'
  if (typeof url !== 'string' || (entry.base_url != null && entry.baseUrl != null && entry.base_url !== entry.baseUrl)) return null
  if (isDeepSeekPlatformBaseUrl(url)) return 'deepseek'
  const owner = relaySites.find((candidate) => relaySiteEndpointIdForBaseUrl(candidate.id, 'codex', url) !== null)
  return owner && (!site || owner.id === site) ? owner.id : null
}

/** 原生引擎会保留历史连接名。以它现在实际通往的服务为准，官方别名和同站线路可以相同。 */
export function codexConversationSource(config: unknown, recorded: string, site?: string): string | null {
  if (!isJsonRecord(config) || !recorded || config.profile != null || config.openai_base_url != null || config.openaiBaseUrl != null
    || config.chatgpt_base_url != null || config.chatgptBaseUrl != null) return null
  const active = config.model_provider == null && config.modelProvider == null ? 'openai' : codexThreadProvider(config)
  const providers = config.model_providers ?? config.modelProviders ?? {}
  if (!active || !isJsonRecord(providers) || (config.model_providers != null && config.modelProviders != null)) return null
  const current = route(providers, active, site)
  return current && current === route(providers, recorded, site) ? current : null
}

// Codex 0.171 的 config/read 会补上这个默认地址，原文件里没有。
// 只认引擎自己补的值。显式设置（包括同值）、层信息不全或字段冲突仍按原规则拒绝。
export function codexConversationConfigFromRead(result: unknown): Record<string, unknown> | null {
  if (!isJsonRecord(result) || !isJsonRecord(result.config)) return null
  const { config, origins, layers } = result
  if (config.chatgpt_base_url !== 'https://chatgpt.com/backend-api/') return config
  if (!isJsonRecord(origins) || 'chatgpt_base_url' in origins || 'chatgptBaseUrl' in origins
    || !Array.isArray(layers) || !layers.length || !layers.every((layer) => isJsonRecord(layer) && isJsonRecord(layer.config)
      && !('chatgpt_base_url' in layer.config) && !('chatgptBaseUrl' in layer.config))) return null
  const normalized = { ...config }
  delete normalized.chatgpt_base_url
  return normalized
}

// 只在主进程核对，不把配置内容、凭据或来源表交给界面。读不了就不续接。
export function readCodexConversationSource(home: string, recorded: string, site?: string): string | null {
  try {
    const text = readSafeUtf8FileSync(path.join(home, 'config.toml'), 'Codex 配置', MAX_NATIVE_CONFIG_BYTES)
    if (text === null) return null
    const config = parseCodexToml(withoutByteOrderMark(text))
    return codexConversationSource(config, recorded, site)
  } catch {
    return null
  }
}
