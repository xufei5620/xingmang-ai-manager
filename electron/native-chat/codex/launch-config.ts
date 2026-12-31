import path from 'node:path'
import * as TOML from '@iarna/toml'
import { readBoundedUtf8FileSync } from '../../bounded-file'
import { resolveCodexHomeContext } from '../../codex-home'
import {
  commandEnvironment,
  trustedCommandEnvironment,
  type TrustedCommandEnvironmentDependencies,
} from '../../command-runner'
import { resolveCliCommand, type ResolveCliCommandOptions, type ResolvedCliCommand } from '../../tool-installation'
import type { WindowsMachinePaths } from '../../windows-machine-paths'

export { resolveCodexHomeContext }

export const DEFAULT_CODEX_MODEL_PROVIDER = 'XingmangAI'
export const CODEX_LOOPBACK_ENV_KEY = 'XINGMANG_CODEX_LOOPBACK_TOKEN'
const MAX_CODEX_CONFIG_BYTES = 2 * 1024 * 1024
const MAX_MODEL_PROVIDER_LENGTH = 128
const BARE_TOML_KEY_RE = /^[A-Za-z0-9_-]+$/
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const RESERVED_CODEX_MODEL_PROVIDERS = new Set(['openai', 'ollama', 'lmstudio'])

export function isReservedCodexModelProvider(name: string): boolean {
  return RESERVED_CODEX_MODEL_PROVIDERS.has(name.trim())
}

const DANGEROUS_CODEX_ENV_EXACT = new Set([
  'codex_api_key',
  'codex_auth_token',
  'codex_access_token',
  'codex_refresh_token',
  'codex_base_url',
  'codex_api_base',
  'codex_url',
  'codex_model_provider',
  'codex_provider',
  'codex_profile',
  'codex_model',
  'codex_config',
  'codex_config_overrides',
  'codex_ci',
  'codex_sqlite_home',
  'codex_thread_id',
])

const DANGEROUS_CODEX_ENV_PREFIXES = [
  'codex_api_',
  'codex_auth_',
  'codex_token_',
  'codex_key_',
  'codex_secret_',
  'codex_base_',
  'codex_openai_',
  'codex_model_',
  'codex_provider_',
  'codex_config_',
  'codex_sandbox',
  'codex_approval',
  'codex_permission',
  'codex_oss_',
  'codex_proxy_',
  'codex_feature_',
  'codex_disable_',
  'codex_enable_',
  'codex_override_',
  'codex_internal_',
]

const THIRD_PARTY_KEY_EXACT = new Set([
  'google_api_key',
  'google_generative_ai_api_key',
  'hf_token',
  'aws_secret_access_key',
  'aws_session_token',
  'xingmang_codex_loopback_token',
  'deepseek_api_key',
  'moonshot_api_key',
  'zhipu_api_key',
  'siliconflow_api_key',
  'dashscope_api_key',
  'mistral_api_key',
  'cohere_api_key',
  'together_api_key',
  'groq_api_key',
  'perplexity_api_key',
])

const THIRD_PARTY_KEY_PREFIXES = [
  'openai_',
  'anthropic_',
  'claude_',
  'deepseek_',
  'gemini_',
  'vertex_',
  'openrouter_',
  'grok_',
  'xai_',
  'azure_openai_',
  'dashscope_',
  'moonshot_',
  'zhipu_',
  'siliconflow_',
  'huggingface_',
]

export interface CodexLaunchHomeOptions {
  isPackaged?: boolean
  env?: NodeJS.ProcessEnv
  userHome?: string
}

export interface CodexLaunchPrefixArgsOptions {
  baseUrl: string
  modelProviderName?: string
}

export interface CodexLaunchEnvOptions {
  baseEnv?: NodeJS.ProcessEnv
  codexHome: string
  loopbackToken: string
  platform?: NodeJS.Platform
  trustedOnly?: boolean
  machinePaths?: WindowsMachinePaths
  trustedEnvDeps?: TrustedCommandEnvironmentDependencies
}

export interface CodexCliCommandOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  resolveCommand?: () => Promise<ResolvedCliCommand>
  resolveCliCommandFn?: typeof resolveCliCommand
  resolveCliOptions?: ResolveCliCommandOptions
}

export function validateModelProviderName(name: string): string {
  const trimmed = name.trim()
  if (!trimmed || trimmed.length > MAX_MODEL_PROVIDER_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error('Codex provider identifier is invalid')
  }
  return trimmed
}

export function escapeTomlBasicString(value: string): string {
  if (value.includes('\0')) {
    throw new Error('Codex launch option cannot contain NUL')
  }
  let escaped = '"'
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]
    const code = ch.charCodeAt(0)
    if (ch === '\\') escaped += '\\\\'
    else if (ch === '"') escaped += '\\"'
    else if (ch === '\b') escaped += '\\b'
    else if (ch === '\t') escaped += '\\t'
    else if (ch === '\n') escaped += '\\n'
    else if (ch === '\f') escaped += '\\f'
    else if (ch === '\r') escaped += '\\r'
    else if (code < 0x20 || code === 0x7f) {
      escaped += `\\u${code.toString(16).padStart(4, '0')}`
    } else {
      escaped += ch
    }
  }
  escaped += '"'
  return escaped
}

export function formatTomlKeySegment(segment: string): string {
  return BARE_TOML_KEY_RE.test(segment) ? segment : escapeTomlBasicString(segment)
}

function assertLoopbackGatewayBaseUrl(rawUrl: string): string {
  if (!rawUrl || CONTROL_CHAR_RE.test(rawUrl)) {
    throw new Error('Invalid loopback gateway URL')
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('Invalid loopback gateway URL')
  }
  if (
    parsed.protocol !== 'http:'
    || parsed.hostname !== '127.0.0.1'
    || !parsed.port
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
    || parsed.pathname !== '/v1'
  ) {
    throw new Error('Loopback gateway URL must target http://127.0.0.1:<port>/v1')
  }
  return `http://127.0.0.1:${parsed.port}/v1`
}

function unescapeTomlDoubleQuoted(body: string): string {
  let out = ''
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]
    if (ch !== '\\') {
      out += ch
      continue
    }
    const next = body[i + 1]
    if (next === undefined) break
    i += 1
    if (next === 'b') out += '\b'
    else if (next === 't') out += '\t'
    else if (next === 'n') out += '\n'
    else if (next === 'f') out += '\f'
    else if (next === 'r') out += '\r'
    else if (next === '"') out += '"'
    else if (next === '\\') out += '\\'
    else if (next === 'u' && /^[0-9a-fA-F]{4}/.test(body.slice(i + 1, i + 5))) {
      out += String.fromCodePoint(Number.parseInt(body.slice(i + 1, i + 5), 16))
      i += 4
    } else if (next === 'U' && /^[0-9a-fA-F]{8}/.test(body.slice(i + 1, i + 9))) {
      out += String.fromCodePoint(Number.parseInt(body.slice(i + 1, i + 9), 16))
      i += 8
    } else {
      out += next
    }
  }
  return out
}

function scanTopLevelModelProviderFallback(raw: string): string | null {
  const lines = raw.split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (trimmed.startsWith('[')) break
    const doubleMatch = /^model_provider\s*=\s*"((?:[^"\\]|\\.)*)"(?:\s*(?:#.*)?)?$/.exec(trimmed)
    if (doubleMatch) {
      return unescapeTomlDoubleQuoted(doubleMatch[1])
    }
    const singleMatch = /^model_provider\s*=\s*'([^']*)'(?:\s*(?:#.*)?)?$/.exec(trimmed)
    if (singleMatch) {
      return singleMatch[1]
    }
  }
  return null
}

/**
 * 只读读取现有配置目录中的当前默认供应方名称；缺失、超限、不可读或语法不兼容时安全回退默认值，绝不写磁盘。
 */
export function detectCodexModelProviderFromConfig(codexHome: string): string {
  const configPath = path.join(codexHome, 'config.toml')
  let raw: string
  try {
    raw = readBoundedUtf8FileSync(configPath, MAX_CODEX_CONFIG_BYTES, 'Codex config')
  } catch {
    return DEFAULT_CODEX_MODEL_PROVIDER
  }
  if (raw.charCodeAt(0) === 0xfeff) {
    raw = raw.slice(1)
  }
  let candidate: string | null = null
  try {
    const parsed = TOML.parse(raw) as Record<string, unknown>
    if (typeof parsed.model_provider === 'string') {
      candidate = parsed.model_provider
    }
  } catch {
    candidate = scanTopLevelModelProviderFallback(raw)
  }
  if (!candidate) return DEFAULT_CODEX_MODEL_PROVIDER
  try {
    const validated = validateModelProviderName(candidate)
    return isReservedCodexModelProvider(validated) ? DEFAULT_CODEX_MODEL_PROVIDER : validated
  } catch {
    return DEFAULT_CODEX_MODEL_PROVIDER
  }
}

export function resolveCodexModelProviderName(options: {
  codexHome: string
  resumeModelProviderName?: string | null
}): string {
  if (typeof options.resumeModelProviderName === 'string' && options.resumeModelProviderName.trim()) {
    const validated = validateModelProviderName(options.resumeModelProviderName)
    if (!isReservedCodexModelProvider(validated)) {
      return validated
    }
  }
  return detectCodexModelProviderFromConfig(options.codexHome)
}

export function buildCodexLaunchPrefixArgs(options: CodexLaunchPrefixArgsOptions): string[] {
  const validatedName = validateModelProviderName(options.modelProviderName ?? DEFAULT_CODEX_MODEL_PROVIDER)
  const providerName = isReservedCodexModelProvider(validatedName)
    ? DEFAULT_CODEX_MODEL_PROVIDER
    : validatedName
  const providerSegment = formatTomlKeySegment(providerName)
  const safeBaseUrl = assertLoopbackGatewayBaseUrl(options.baseUrl)

  const overrides: ReadonlyArray<readonly [string, string]> = [
    ['model_provider', escapeTomlBasicString(providerName)],
    [`model_providers.${providerSegment}.name`, '"OpenAI"'],
    [`model_providers.${providerSegment}.base_url`, escapeTomlBasicString(safeBaseUrl)],
    [`model_providers.${providerSegment}.wire_api`, '"responses"'],
    [`model_providers.${providerSegment}.supports_websockets`, 'false'],
    [`model_providers.${providerSegment}.requires_openai_auth`, 'false'],
    [`model_providers.${providerSegment}.env_key`, escapeTomlBasicString(CODEX_LOOPBACK_ENV_KEY)],
    [`model_providers.${providerSegment}.request_max_retries`, '0'],
    [`model_providers.${providerSegment}.stream_max_retries`, '0'],
    ['cli_auth_credentials_store', '"file"'],
    ['check_for_update_on_startup', 'false'],
    ['otel.metrics_exporter', '"none"'],
    ['features.daemon_auto_start', 'false'],
    ['features.goals', 'false'],
    // A conversation here starts only from what the signed-in account puts in it.
    ['features.memories', 'false'],
    ['sandbox_workspace_write.network_access', 'false'],
    ['sandbox_workspace_write.writable_roots', '[]'],
  ]

  const args: string[] = []
  for (const [key, value] of overrides) {
    args.push('-c', `${key}=${value}`)
  }
  return args
}

function isStrippedCodexEnvKey(normalizedKey: string): boolean {
  if (normalizedKey === 'no_proxy') return false
  if (normalizedKey === 'codex_home') return false
  if (THIRD_PARTY_KEY_EXACT.has(normalizedKey)) return true
  if (THIRD_PARTY_KEY_PREFIXES.some((prefix) => normalizedKey.startsWith(prefix))) return true
  if (DANGEROUS_CODEX_ENV_EXACT.has(normalizedKey)) return true
  if (DANGEROUS_CODEX_ENV_PREFIXES.some((prefix) => normalizedKey.startsWith(prefix))) return true
  return false
}

function mergeLoopbackNoProxy(env: NodeJS.ProcessEnv): string {
  const entries: string[] = []
  const seen = new Set<string>()
  const pushEntry = (rawEntry: string) => {
    const trimmed = rawEntry.trim()
    if (!trimmed) return
    const lower = trimmed.toLowerCase()
    if (seen.has(lower)) return
    seen.add(lower)
    entries.push(trimmed)
  }

  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() !== 'no_proxy' || typeof value !== 'string') continue
    for (const part of value.split(',')) {
      pushEntry(part)
    }
  }
  pushEntry('127.0.0.1')
  pushEntry('localhost')
  return entries.join(',')
}

export function buildCodexLaunchEnv(options: CodexLaunchEnvOptions): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform
  const sourceEnv = options.baseEnv ?? process.env
  const baseSanitized = options.trustedOnly
    ? trustedCommandEnvironment(sourceEnv, options.machinePaths, platform, options.trustedEnvDeps)
    : commandEnvironment(sourceEnv)

  const sanitized: NodeJS.ProcessEnv = {}
  const mergedNoProxy = mergeLoopbackNoProxy(baseSanitized)

  for (const [key, value] of Object.entries(baseSanitized)) {
    if (value === undefined) continue
    const normalizedKey = key.toLowerCase()
    if (normalizedKey === 'no_proxy' || normalizedKey === 'codex_home') continue
    if (isStrippedCodexEnvKey(normalizedKey)) continue
    sanitized[key] = value
  }

  if (!options.loopbackToken || CONTROL_CHAR_RE.test(options.loopbackToken)) {
    throw new Error('Loopback session token is invalid')
  }

  sanitized.CODEX_HOME = path.resolve(options.codexHome)
  sanitized[CODEX_LOOPBACK_ENV_KEY] = options.loopbackToken
  sanitized.NO_PROXY = mergedNoProxy
  sanitized.no_proxy = mergedNoProxy
  return sanitized
}

export async function resolveCodexCliCommand(
  options: CodexCliCommandOptions = {},
): Promise<ResolvedCliCommand> {
  if (options.resolveCommand) {
    return await options.resolveCommand()
  }
  const resolver = options.resolveCliCommandFn ?? resolveCliCommand
  return await resolver(
    'codex',
    options.env ?? process.env,
    'same-user',
    options.resolveCliOptions,
  )
}

export function resolveCodexLaunchHome(options: CodexLaunchHomeOptions = {}) {
  return resolveCodexHomeContext({
    isPackaged: options.isPackaged ?? true,
    env: options.env,
    userHome: options.userHome,
  })
}
