import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { inspectLocalLogin } from './local-login'

let home: string
beforeEach(() => { home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orca-login-'))) })
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(home, { recursive: true, force: true })
})

function write(name: string, content: string | object) {
  const file = path.join(home, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content))
  return file
}

const tokens = { id_token: 'dummy-id', access_token: 'dummy-access' }
const issuer = 'https://auth.x.ai::fixture'
const grok = { [issuer]: { auth_mode: 'oidc' } }

describe('read-only local login markers', () => {
  it('keeps a missing Google login opaque, and never creates files when checking empty profiles', async () => {
    for (const tool of ['codex', 'claude', 'grok'] as const) expect(await inspectLocalLogin(home, tool)).toBe('none')
    expect(await inspectLocalLogin(home, 'antigravity')).toBe('unknown')
    expect(fs.readdirSync(home)).toEqual([])
  })

  it.each([
    [{ tokens }, 'official'],
    [{ tokens, OPENAI_API_KEY: null, auth_mode: 'chatgpt' }, 'official'],
    [{ OPENAI_API_KEY: 'dummy' }, 'api'],
    [{ tokens, OPENAI_API_KEY: 'dummy' }, 'api'],
    [{ tokens, OPENAI_API_KEY: 'dummy', auth_mode: 'apikey' }, 'api'],
    [{ tokens, OPENAI_API_KEY: 'dummy', auth_mode: 'chatgpt' }, 'official'],
    [{ auth_mode: 'chatgpt', tokens: {} }, 'unknown'],
    [{ auth_mode: 'other', tokens }, 'unknown'],
    [{ tokens: { id_token: 'dummy' } }, 'unknown'],
  ] as const)('checks the active Codex file and honors mixed login precedence %#', async (auth, result) => {
    write('.codex/auth.json', auth)
    expect(await inspectLocalLogin(home, 'codex')).toBe(result)
  })

  it.each([
    ['model_provider = "other"\n[model_providers.other]\nbase_url = "https://other.invalid"', 'custom'],
    ['model_provider = "openai"\n[model_providers.openai]\nbase_url = "https://other.invalid"', 'custom'],
    ['model_provider = "openai"\n[model_providers.openai.http_headers]\nAuthorization = "dummy"', 'custom'],
    ['model_provider = "old"\n[model_providers.old]\nrequires_openai_auth = true', 'official'],
    ['openai_base_url = "https://other.invalid"', 'custom'],
    ['model_provider = "openai"\n[model_providers.old]\nbase_url = "https://other.invalid"', 'official'],
    ['cli_auth_credentials_store = "keyring"', 'unknown'],
    ['cli_auth_credentials_store = "auto"', 'unknown'],
    ['forced_login_method = "api"', 'unknown'],
    ['model_provider = "', 'unknown'],
  ] as const)('checks Codex route and credential store before claiming ChatGPT %#', async (config, result) => {
    write('.codex/config.toml', config)
    write('.codex/auth.json', { tokens })
    expect(await inspectLocalLogin(home, 'codex')).toBe(result)
  })

  it('does not infer active authentication from an inactive Codex snapshot', async () => {
    write('.codex/xingmang-auth-chatgpt.json', { tokens })
    expect(await inspectLocalLogin(home, 'codex')).toBe('none')
  })

  it('distinguishes Claude OAuth records, other service logins and Console keys', async () => {
    write('.claude/.credentials.json', { mcpOAuth: { other: {} } })
    expect(await inspectLocalLogin(home, 'claude')).toBe('none')
    write('.claude/.credentials.json', { claudeAiOauth: {} })
    expect(await inspectLocalLogin(home, 'claude')).toBe('official')
    write('.claude.json', { oauthAccount: {}, primaryApiKey: 'console-dummy' })
    expect(await inspectLocalLogin(home, 'claude')).toBe('api')
  })

  it.each([
    [{}, 'official'],
    [{ env: { ANTHROPIC_AUTH_TOKEN: 'dummy' } }, 'api'],
    [{ env: { anthropic_api_key: 'dummy' } }, 'api'],
    [{ env: { ANTHROPIC_BASE_URL: 'https://other.invalid', ANTHROPIC_API_KEY: 'dummy' } }, 'custom'],
    [{ env: { ANTHROPIC_BASE_URL: 'https://other.invalid', anthropic_base_url: '' } }, 'custom'],
    [{ env: { CLAUDE_CODE_USE_BEDROCK: '1' } }, 'custom'],
    [{ env: { CLAUDE_CODE_USE_BEDROCK: 'false' } }, 'official'],
    [{ env: [] }, 'unknown'],
  ] as const)('considers a Claude settings override before a saved OAuth account %#', async (settings, result) => {
    write('.claude.json', { oauthAccount: {} })
    write('.claude/settings.json', settings)
    expect(await inspectLocalLogin(home, 'claude')).toBe(result)
  })

  it('separates Grok OIDC from key and unrecognized or conflicting issuer records', async () => {
    write('.grok/auth.json', grok)
    expect(await inspectLocalLogin(home, 'grok')).toBe('official')
    write('.grok/auth.json', { [issuer]: { auth_mode: 'api_key' } })
    expect(await inspectLocalLogin(home, 'grok')).toBe('api')
    write('.grok/auth.json', { 'https://other.invalid::fixture': { auth_mode: 'oidc' } })
    expect(await inspectLocalLogin(home, 'grok')).toBe('unknown')
    write('.grok/auth.json', { ...grok, 'https://auth.x.ai::other': { auth_mode: 'api_key' } })
    expect(await inspectLocalLogin(home, 'grok')).toBe('unknown')
  })

  it.each([
    ['[models]\ndefault = "work"\n[model."work"]\napi_key = "dummy"', 'api'],
    ['[models]\ndefault = "work"\n[model.work]\nbase_url = "https://other.invalid"\napi_key = "dummy"', 'custom'],
    ['[models]\ndefault = "work"\n[model.old]\napi_key = "dummy"', 'official'],
    ['[endpoints]\nxai_api_base_url = "https://other.invalid"', 'custom'],
    ["[cli]\ninstaller = 'npm' # api_key = 'old'", 'official'],
  ] as const)('respects Grok model configuration before browser login %#', async (config, result) => {
    write('.grok/auth.json', grok)
    write('.grok/config.toml', config)
    expect(await inspectLocalLogin(home, 'grok')).toBe(result)
  })

  it.each([
    [{ gateway: { url: 'https://other.invalid' } }, 'custom'],
    [{ gateway: { enabled: false, url: 'https://other.invalid' } }, 'unknown'],
    [{ gateway: { apiKey: 'dummy' } }, 'unknown'],
    [{ models: { list: [] } }, 'unknown'],
    [{}, 'unknown'],
  ] as const)('only recognizes an enabled Antigravity gateway %#', async (config, result) => {
    write('.gemini/config/config.json', config)
    expect(await inspectLocalLogin(home, 'antigravity')).toBe(result)
  })

  it.each([
    ['.codex/auth.json', 'codex', '{"tokens":'],
    ['.codex/auth.json', 'codex', '{"auth_mode":"apikey","auth_mode":"chatgpt"}'],
    ['.codex/auth.json', 'codex', '\uFEFF' + JSON.stringify({ tokens })],
    ['.claude.json', 'claude', '{"oauthAccount":{},"bad":"\\q"}'],
    ['.claude/.credentials.json', 'claude', '[]'],
    ['.grok/auth.json', 'grok', '{'],
    ['.gemini/config/config.json', 'antigravity', 'not json'],
  ] as const)('returns unknown for broken records without editing them %#', async (name, tool, data) => {
    const file = write(name, data)
    expect(await inspectLocalLogin(home, tool)).toBe('unknown')
    expect(fs.readFileSync(file, 'utf8')).toBe(data)
  })

  it('rejects oversized and invalid UTF-8 files', async () => {
    write('.codex/auth.json', JSON.stringify({ tokens }) + ' '.repeat(2 * 1024 * 1024))
    expect(await inspectLocalLogin(home, 'codex')).toBe('unknown')
    write('.codex/auth.json', Buffer.concat([Buffer.from('{"extra":"'), Buffer.from([0xff]), Buffer.from('","tokens":' + JSON.stringify(tokens) + '}')]))
    expect(await inspectLocalLogin(home, 'codex')).toBe('unknown')
  })

  it('keeps opaque token and account strings out of the JSON parser and the result', async () => {
    const sentinel = 'fixture-private-value'
    write('.codex/auth.json', {
      auth_mode: 'chatgpt',
      tokens: { id_token: sentinel, access_token: sentinel, refresh_token: sentinel, account_id: sentinel },
      email: sentinel, plan: sentinel,
    })
    const parse = vi.spyOn(JSON, 'parse')
    expect(await inspectLocalLogin(home, 'codex')).toBe('official')
    expect(parse.mock.calls.some(([text]) => text.includes(sentinel))).toBe(false)
  })

  it('declines network and relative roots without opening anything', async () => {
    const open = vi.spyOn(fs.promises, 'open')
    for (const root of ['.', '//invalid.invalid/home']) expect(await inspectLocalLogin(root, 'codex')).toBe('unknown')
    expect(open).not.toHaveBeenCalled()
  })

  it('refuses a multi-link file before opening it, even where the sandbox forbids creating real links', async () => {
    const file = write('.codex/auth.json', { tokens })
    const lstat = fs.lstatSync
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
      const info = lstat(target, options)
      return info && String(target) === file ? Object.assign(info, { nlink: 2 }) : info
    }) as typeof fs.lstatSync)
    const open = vi.spyOn(fs.promises, 'open')
    expect(await inspectLocalLogin(home, 'codex')).toBe('unknown')
    expect(open).not.toHaveBeenCalled()
  })
})
