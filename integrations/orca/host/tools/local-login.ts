import path from 'node:path'
import * as TOML from '@iarna/toml'
import type { ActiveProviderId } from '../../../../electron/catalog'
import { findReparseComponent, readSafeUtf8File } from '../../../../electron/safe-local-data'
import { claudePlatformSwitches } from '../../../../electron/workspace-config-overrides'
import type { LocalLogin as Login } from '../../local-cli'

type Tool = ActiveProviderId | 'antigravity'
type Fields = Record<string, unknown>
const cloudSwitches = new Set<string>(claudePlatformSwitches)

function record(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function optionalRecord(value: unknown): Fields {
  if (value === undefined) return {}
  if (!record(value)) throw new Error('Invalid local settings')
  return value
}

function present(value: unknown): boolean {
  if (value == null) return false
  if (typeof value !== 'string') throw new Error('Invalid local marker')
  return value !== ''
}

async function read(file: string): Promise<string | null> {
  if (findReparseComponent(file)) throw new Error('Redirected local settings')
  const text = await readSafeUtf8File(file, '本机登录方式', 2 * 1024 * 1024)
  if (text?.includes('\uFFFD')) throw new Error('Invalid UTF-8')
  return text
}

// Replace string values with presence bits BEFORE JSON parsing. Never decode a credential,
// inspect account details or retain arbitrary auth modes. Reject duplicate keys instead of
// letting a second declaration silently win. Public sign-in method names are the only labels.
function markers(text: string): Fields {
  const objects: Set<string>[] = []
  const colon = /\s*:/y
  let isMode = false
  let isCloudSwitch = false
  const masked = text.replace(/"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|[{}"]/g, (raw, at: number) => {
    if (raw === '{') {
      if (objects.length >= 128) throw new Error('Nested local settings')
      objects.push(new Set())
      return raw
    }
    if (raw === '}') { objects.pop(); return raw }
    if (raw === '"') throw new Error('Invalid JSON string')
    colon.lastIndex = at + raw.length
    if (colon.test(text)) {
      const key = raw.includes('\\') ? JSON.parse(raw) as string : raw.slice(1, -1)
      const seen = objects.at(-1)
      if (!seen || seen.has(key)) throw new Error('Invalid JSON property')
      seen.add(key)
      isMode = key === 'auth_mode'
      isCloudSwitch = cloudSwitches.has(key.toUpperCase())
      return raw
    }
    if (isMode && /^"(?:chatgpt|apikey|api_key|oidc)"$/.test(raw)) return raw
    if (isCloudSwitch && /^"\s*(?:0|false|off|no)\s*"$/i.test(raw)) return '""'
    return /^"\s*"$/.test(raw) ? '""' : '"+"'
  })
  const result: unknown = JSON.parse(masked)
  if (!record(result)) throw new Error('Invalid JSON root')
  return result
}

async function json(file: string, codex = false): Promise<Fields | null> {
  const text = await read(file)
  return text === null ? null : markers(codex ? text : text.replace(/^\uFEFF/, ''))
}

// The selected provider/model and credential-store policy are public. Quoted settings
// such as model.api_key / experimental_bearer_token are reduced to presence only.
// Unsupported multiline strings invalidate this hint instead of guessing their boundaries.
async function toml(file: string): Promise<Fields> {
  const text = await read(file)
  if (text === null) return {}
  const quotedKey = /[ \t]*[.=]/y
  const masked = text.replace(/#[^\r\n]*|"""|'''|"(?:[^"\\\u0000-\u0008\u000a-\u001f]|\\(?:["\\btnfr]|u[\da-fA-F]{4}|U[\da-fA-F]{8}))*"|'[^'\u0000-\u0008\u000a-\u001f]*'|["']/g, (raw, at: number) => {
    if (raw[0] === '#') return ''
    if (raw.length === 1 || raw === '"""' || raw === "'''") throw new Error('Unsupported TOML string')
    quotedKey.lastIndex = at + raw.length
    const prefix = text.slice(Math.max(0, at - 128), at)
    if (quotedKey.test(text) || /(?:^|[\r\n])\s*\[{1,2}\s*(?:[\w-]+\s*\.\s*)*$/.test(prefix)
      || /\b(?:model_provider|cli_auth_credentials_store|forced_login_method|default)["']?\s*=\s*$/.test(prefix)) return raw
    return /^["']\s*["']$/.test(raw) ? '""' : '"+"'
  })
  return TOML.parse(masked)
}

async function codex(home: string): Promise<Login> {
  const root = path.join(home, '.codex')
  const config = await toml(path.join(root, 'config.toml'))
  const provider = config.model_provider ?? 'openai'
  if (typeof provider !== 'string' || !provider || config.profile !== undefined) return 'unknown'
  const active = optionalRecord(optionalRecord(config.model_providers)[provider])
  // A saved official alias may still be selected for an old thread. Extra routing or
  // credential fields take precedence over auth.json (config-files.ts, #1083).
  const overrides = ['base_url', 'env_key', 'env_key_instructions', 'experimental_bearer_token',
    'auth', 'gateway_oauth', 'aws', 'http_headers', 'env_http_headers', 'query_params']
  if (present(config.openai_base_url) || present(config.chatgpt_base_url) || overrides.some((key) => key in active)
    || (provider !== 'openai' && active.requires_openai_auth !== true) || active.requires_openai_auth === false) return 'custom'
  if (config.cli_auth_credentials_store !== undefined && config.cli_auth_credentials_store !== 'file') return 'unknown'
  const auth = await json(path.join(root, 'auth.json'), true)
  if (!auth) return 'none'
  const mode = auth.auth_mode
  const hasKey = present(auth.OPENAI_API_KEY)
  const tokens = optionalRecord(auth.tokens ?? undefined)
  const hasAccount = present(tokens.id_token) && present(tokens.access_token)
  // Codex defaults mixed profiles to API unless ChatGPT is explicitly selected.
  if (mode != null && mode !== 'chatgpt' && mode !== 'apikey') return 'unknown'
  const selected = mode ?? (hasKey ? 'apikey' : 'chatgpt')
  const forced = config.forced_login_method
  if (forced !== undefined && forced !== (selected === 'apikey' ? 'api' : 'chatgpt')) return 'unknown'
  if (selected === 'apikey' && hasKey) return 'api'
  if (selected === 'chatgpt' && hasAccount) return 'official'
  return Object.keys(auth).length ? 'unknown' : 'none'
}

async function claude(home: string): Promise<Login> {
  const root = path.join(home, '.claude')
  const settings = await json(path.join(root, 'settings.json')) ?? {}
  const env = Object.entries(optionalRecord(settings.env)).map(([key, value]) => [key.toUpperCase(), value] as const)
  if (env.some(([key, value]) => cloudSwitches.has(key) ? !!value : key === 'ANTHROPIC_BASE_URL' && present(value))) return 'custom'
  if (present(settings.apiKeyHelper) || env.some(([key, value]) =>
    (key === 'ANTHROPIC_AUTH_TOKEN' || key === 'ANTHROPIC_API_KEY') && present(value))) return 'api'
  if (env.some(([key, value]) => key === 'CLAUDE_CODE_OAUTH_TOKEN' && present(value))) return 'unknown'
  const account = await json(path.join(home, '.claude.json'))
  if (present(account?.primaryApiKey)) return 'api'
  if (record(account?.oauthAccount)) return 'official'
  const credentials = await json(path.join(root, '.credentials.json'))
  if (record(credentials?.claudeAiOauth)) return 'official'
  return account?.oauthAccount != null || credentials?.claudeAiOauth != null ? 'unknown' : 'none'
}

async function grok(home: string): Promise<Login> {
  const root = path.join(home, '.grok')
  const config = await toml(path.join(root, 'config.toml'))
  const selected = optionalRecord(config.models).default ?? 'grok'
  if (typeof selected !== 'string' || !selected) return 'unknown'
  const active = optionalRecord(optionalRecord(config.model)[selected])
  if (present(active.base_url) || present(optionalRecord(config.endpoints).xai_api_base_url)) return 'custom'
  if (present(active.api_key)) return 'api'
  const auth = await json(path.join(root, 'auth.json'))
  if (!auth) return 'none'
  const methods = new Set<Login>()
  for (const [issuer, entry] of Object.entries(auth)) {
    if (!/^https:\/\/auth\.x\.ai::[\w-]+$/.test(issuer) || !record(entry)) return 'unknown'
    if (entry.auth_mode === 'oidc') methods.add('official')
    else if (entry.auth_mode === 'api_key') methods.add('api')
    else return 'unknown'
  }
  if (methods.size > 1) return 'unknown'
  return [...methods][0] ?? 'none'
}

/** Local markers only. No network, keychain, login validation or evidence of a paid plan.
 * The caller supplies a trusted local home. A hint never grants permission to change files. */
export async function inspectLocalLogin(home: string, tool: Tool): Promise<Login> {
  if (!path.isAbsolute(home) || /^[\\/]{2}/.test(home)) return 'unknown'
  try {
    switch (tool) {
      case 'codex': return await codex(home)
      case 'claude': return await claude(home)
      case 'grok': return await grok(home)
      case 'antigravity': {
        const config = await json(path.join(home, '.gemini', 'config', 'config.json'))
        const gateway = optionalRecord(config?.gateway)
        return (gateway.enabled === undefined || gateway.enabled === true) && present(gateway.url) ? 'custom' : 'unknown'
      }
      default: return 'unknown'
    }
  } catch {
    return 'unknown'
  }
}
