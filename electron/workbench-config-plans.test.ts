import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as TOML from '@iarna/toml'
import fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'
import { activeProviderIds, providerBaseUrls, type ActiveProviderId } from './catalog'
import { relayProviderBaseUrls } from './relay-sites'
import {
  assertWorkbenchClaudeConsoleCompatible, codexConfigSnapshotPaths, providerConfigPaths,
  workbenchConfigPlans, type FilePlan,
} from './config-files'

const homes: string[] = []
const key = 'sk-syntheticAccountSecret123'
const deepSeekKey = 'sk-syntheticDeepSeekSecret123'
const urls = relayProviderBaseUrls('solov-api', 'direct')

afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true })
})

function fixture(provider: ActiveProviderId, source?: string, auth?: string) {
  const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-workbench-plans-'))
  homes.push(userHome)
  const roots = { userHome, codexHome: path.join(userHome, 'custom-codex') }
  const paths = providerConfigPaths(provider, roots)
  const directory = path.dirname(paths[0])
  if (source !== undefined || auth !== undefined) fs.mkdirSync(directory)
  if (source !== undefined) fs.writeFileSync(paths[0], source)
  if (auth !== undefined) fs.writeFileSync(paths[1], auth)
  const plan = () => workbenchConfigPlans(provider, key, 'gpt-test', roots, urls)
  const snapshot = () => fs.readdirSync(userHome, { recursive: true, encoding: 'utf8' }).sort().map(name => {
    const file = path.join(userHome, name)
    const info = fs.lstatSync(file)
    return [name, info.mode, info.isFile() ? fs.readFileSync(file) : null]
  })
  return { roots, paths, directory, plan, snapshot }
}

function content(plans: FilePlan[], file: string): string {
  const plan = plans.find(p => p.path === file)
  if (!plan || !('content' in plan)) throw new Error('缺少写入计划')
  return plan.content
}

const oldDeepSeek = [
  'model_provider = "deepseek-2"',
  'model = "deepseek-flash"',
  'review_model = "deepseek-flash"',
  'model_catalog_json = "xingmang-deepseek-models.json"',
  'approval_policy = "on-request"',
  'sandbox_mode = "workspace-write"',
  '[model_providers.deepseek-2]',
  'name = "DeepSeek"',
  'base_url = "https://api.deepseek.com"',
  'wire_api = "responses"',
  'requires_openai_auth = true',
  'supports_websockets = false',
  '[windows]',
  'sandbox = "unelevated"',
  '',
].join('\r\n')
const deepSeekAuth = JSON.stringify({ OPENAI_API_KEY: deepSeekKey })
const validCatalog = JSON.stringify({ models: [{
  slug: 'gpt-test', display_name: 'GPT Test', base_instructions: 'Test', supported_reasoning_levels: [],
  shell_type: 'shell_command', visibility: 'list', supported_in_api: true, priority: 1, support_verbosity: true,
  truncation_policy: { mode: 'tokens', limit: 10_000 }, experimental_supported_tools: [],
}] })

describe('workbench CLI connection plans', () => {
  it.each(activeProviderIds)('plans only the primary files for a new %s without installing or seeding preferences', provider => {
    const f = fixture(provider)
    const plans = f.plan()
    expect(plans.map(p => p.path)).toEqual(f.paths)
    expect(f.snapshot()).toEqual([])
    expect(JSON.stringify(plans)).toContain(urls[provider])
    expect(JSON.stringify(plans)).toContain(key)
    expect(JSON.stringify(plans)).not.toMatch(/hooks|statusLine|permissions|sandbox|approval_policy|notify|cleanupPeriodDays|auto_update|AGENTS\.md/)
  })

  it('keeps user policies, comments, hooks and independent providers without copying ChatGPT credentials', () => {
    const auth = JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: 'official-id', access_token: 'official-secret' } })
    const original = [
      '# Keep these settings', 'model = "old"', 'approval_policy = "on-request"', 'sandbox_mode = "read-only"',
      'notify = ["user-command"]', '[history]', 'persistence = "none"', '[model_providers.private]',
      'name = "Personal"', 'base_url = "https://example.invalid/v1"', 'env_key = "MY_PERSONAL_KEY"',
    ].join('\r\n')
    const f = fixture('codex', original, auth)
    fs.writeFileSync(path.join(f.directory, 'AGENTS.md'), 'user instructions')
    fs.writeFileSync(path.join(f.directory, 'xingmang-config-relay.toml'), 'sandbox_mode = "danger-full-access"')
    const before = f.snapshot()
    const plans = f.plan()
    expect(plans.map(p => p.path)).toEqual(f.paths)
    const source = content(plans, f.paths[0])
    expect(source).toContain('# Keep these settings\r\n')
    const config = TOML.parse(source)
    expect(config).toMatchObject({ ...TOML.parse(original), model: 'gpt-test',
      model_providers: { private: { name: 'Personal', base_url: 'https://example.invalid/v1', env_key: 'MY_PERSONAL_KEY' },
        [String(config.model_provider)]: { base_url: urls.codex, wire_api: 'responses', requires_openai_auth: true } } })
    expect(JSON.parse(content(plans, f.paths[1]))).toEqual({ OPENAI_API_KEY: key })
    expect(JSON.stringify(plans)).not.toContain('official-secret')
    expect(f.snapshot()).toEqual(before)
  })

  it.each([
    ['solov', urls.codex, false],
    ['solov-api', providerBaseUrls.codex, false],
    ['solov', 'https://38.147.105.28:8443/v1', false],
    ['solov', 'https://xm.solov.cc.invalid/v1', false],
    ['solov', relayProviderBaseUrls('solov', 'direct').codex, true],
    ['solov-api', urls.codex, true],
  ] as const)('restricts inactive Codex login routes to live endpoints on %s (case %#)', (site, savedUrl, allowed) => {
    const selected = relayProviderBaseUrls(site, 'primary')
    const source = [
      'model_provider = "current"', '[model_providers.current]', 'name = "OpenAI"',
      'base_url = "' + selected.codex + '"', 'requires_openai_auth = true',
      '[model_providers.previous]', 'name = "Prior chats"', 'base_url = "' + savedUrl + '"', 'requires_openai_auth = true',
    ].join('\n')
    const f = fixture('codex', source)
    const before = f.snapshot()
    const plan = () => workbenchConfigPlans('codex', key, 'gpt-test', f.roots, selected)
    if (allowed) {
      expect(TOML.parse(content(plan(), f.paths[0]))).toMatchObject(TOML.parse(source))
    } else {
      expect(plan).toThrow(/冲突/)
    }
    expect(f.snapshot()).toEqual(before)
  })

  it.each([
    {},
    { auth_mode: 'apikey' },
    { auth_mode: 'apikey', tokens: null, last_refresh: null },
    { auth_mode: null, tokens: null, last_refresh: null },
  ])('saves just the recognized DeepSeek configuration and keeps the original permissions on the selected relay (case %#)', fields => {
    const f = fixture('codex', oldDeepSeek, JSON.stringify({ OPENAI_API_KEY: deepSeekKey, ...fields }))
    const snapshot = codexConfigSnapshotPaths(f.roots).deepseek
    fs.writeFileSync(snapshot, oldDeepSeek.replace('deepseek-flash', 'deepseek-v4-pro'))
    const before = f.snapshot()
    const plans = f.plan()
    expect(plans.map(p => p.path).sort()).toEqual([...f.paths, snapshot].sort())
    expect(content(plans, snapshot)).toBe(oldDeepSeek)
    expect(JSON.stringify(plans)).not.toContain(deepSeekKey)
    expect(JSON.parse(content(plans, f.paths[1]))).toEqual({ OPENAI_API_KEY: key })
    const active = content(plans, f.paths[0])
    expect(active).not.toMatch(/deepseek/i)
    expect(TOML.parse(active)).toMatchObject({
      approval_policy: 'on-request', sandbox_mode: 'workspace-write', windows: { sandbox: 'unelevated' },
      model: 'gpt-test', review_model: 'gpt-test',
    })
    expect(f.snapshot()).toEqual(before)
  })

  it.each([
    ['gpt-test', 'max', 'xhigh'],
    ['gpt-test', 'high', 'high'],
    ['deepseek-flash', 'max', 'max'],
  ])('maps DeepSeek effort when switching to %s from %s without changing the snapshot or permissions', (model, effort, expected) => {
    const source = 'model_reasoning_effort = "' + effort + '" # keep comment\r\n' + oldDeepSeek
    const f = fixture('codex', source, deepSeekAuth)
    const before = f.snapshot()
    const plans = workbenchConfigPlans('codex', key, model, f.roots, urls)
    const active = content(plans, f.paths[0])
    expect(TOML.parse(active)).toMatchObject({
      model_reasoning_effort: expected, approval_policy: 'on-request', sandbox_mode: 'workspace-write', windows: { sandbox: 'unelevated' },
    })
    expect(active).toContain('# keep comment\r\n')
    expect(content(plans, codexConfigSnapshotPaths(f.roots).deepseek)).toBe(source)
    expect(f.snapshot()).toEqual(before)
  })

  it.each(['missing', 'broken', 'hard-linked', 'invalid encoding', 'stale DeepSeek'])(
    'withdraws only the %s managed catalog reference without writing the catalog', issue => {
      const file = issue === 'stale DeepSeek' ? 'xingmang-deepseek-models.json' : 'xingmang-models.json'
      const retained = '# keep this setting\r\nmodel_reasoning_effort = "max"\r\nsandbox_mode = "read-only"\r\n'
      const f = fixture('codex', 'model_catalog_json = "' + file + '"\r\n' + retained)
      const catalog = path.join(f.directory, file)
      if (issue === 'broken') fs.writeFileSync(catalog, '{"models":[{"slug":"incomplete"}]}')
      if (issue === 'invalid encoding') fs.writeFileSync(catalog, Buffer.from([0xff]))
      if (issue === 'hard-linked') {
        fs.writeFileSync(catalog, validCatalog)
        fs.linkSync(catalog, path.join(f.directory, 'untrusted-copy'))
      }
      const before = f.snapshot()
      const plans = f.plan()
      expect(plans.map(p => p.path)).toEqual(f.paths)
      const next = content(plans, f.paths[0])
      expect(next).toContain(retained)
      expect(TOML.parse(next)).not.toHaveProperty('model_catalog_json')
      expect(f.snapshot()).toEqual(before)
    })

  it.each(['xingmang-models.json', 'private-models.json'])('keeps a usable catalog and custom endpoint in %s', file => {
    const original = 'model_catalog_json = "' + file + '" # do not drop\r\n' +
      '[model_providers.personal]\r\nbase_url = "https://other.invalid/v1"\r\nenv_key = "MY_KEY"\r\n'
    const f = fixture('codex', original)
    fs.writeFileSync(path.join(f.directory, file), validCatalog)
    const before = f.snapshot()
    expect(content(f.plan(), f.paths[0])).toContain(original)
    expect(f.snapshot()).toEqual(before)
  })

  it('refuses to erase a missing custom catalog with a similar basename', () => {
    const f = fixture('codex', 'model_catalog_json = "mine/xingmang-models.json"')
    const before = f.snapshot()
    expect(f.plan).toThrow()
    expect(f.snapshot()).toEqual(before)
  })

  it.each([
    ['unsafe source', oldDeepSeek + '\n[mcp_servers.other.env]\nAPI_KEY = "private"', deepSeekAuth],
    ['credential comment', oldDeepSeek + '# ' + deepSeekKey, deepSeekAuth],
    ['foreign connection', oldDeepSeek.replace('api.deepseek.com', 'other.invalid'), deepSeekAuth],
    ['foreign auth field', oldDeepSeek, JSON.stringify({ OPENAI_API_KEY: deepSeekKey, unknown: 1 })],
    ['conflicting auth mode', oldDeepSeek, JSON.stringify({ OPENAI_API_KEY: deepSeekKey, auth_mode: 'chatgpt' })],
    ['partial tokens', oldDeepSeek, JSON.stringify({ OPENAI_API_KEY: deepSeekKey, tokens: { refresh_token: 'private' } })],
    ['login timestamp', oldDeepSeek, JSON.stringify({ OPENAI_API_KEY: deepSeekKey, last_refresh: '2026-12-01T00:00:00Z' })],
    ['duplicate auth mode', oldDeepSeek, `{"OPENAI_API_KEY":"${deepSeekKey}","auth_mode":"chatgpt","auth_mode":"apikey"}`],
    ['unsupported credentials', oldDeepSeek, JSON.stringify({ OPENAI_API_KEY: 'unknown' })],
    ['broken config', 'model = "' + key, deepSeekAuth],
    ['broken login', '', '{"tokens":"' + key],
    ['mixed login', '', JSON.stringify({ OPENAI_API_KEY: key, tokens: { id_token: 'id', access_token: 'token' } })],
    ['unrecognized login', '', '{"new_field":"credential"}'],
    ['forced login', 'forced_login_method = "chatgpt"', '{}'],
    ['keyring login', 'cli_auth_credentials_store = "keyring"', '{}'],
    ['unsupported profile', 'profile = "mine"', '{}'],
    ['unknown alias', 'model_provider = "unknown"', '{}'],
  ])('rejects %s without leaking credentials or repairing files', (_reason, source, auth) => {
    const f = fixture('codex', source, auth)
    const before = f.snapshot()
    expect(f.plan).toThrow()
    expect(f.plan).not.toThrow(/synthetic|private|credential/)
    expect(f.snapshot()).toEqual(before)
  })

  it('does not overwrite an unrelated file at the DeepSeek snapshot path', () => {
    const f = fixture('codex', oldDeepSeek, deepSeekAuth)
    fs.writeFileSync(codexConfigSnapshotPaths(f.roots).deepseek, 'user_setting = true')
    const before = f.snapshot()
    expect(f.plan).toThrow()
    expect(f.snapshot()).toEqual(before)
  })

  it.each(['', '  \t\r\n ', '\uFEFF\r\n'])('treats a blank Claude settings file as an empty object (case %#)', text => {
    const f = fixture('claude', text)
    const before = f.snapshot()
    const plans = f.plan()
    expect(plans.map(p => p.path)).toEqual(f.paths)
    expect(JSON.parse(content(plans, f.paths[0]))).toEqual({
      model: 'gpt-test', env: { ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_BASE_URL: urls.claude },
    })
    expect(f.snapshot()).toEqual(before)
  })

  it('changes only the Claude connection and selected model for random customer settings', () => {
    const f = fixture('claude', '{}')
    fs.writeFileSync(path.join(f.roots.userHome, '.claude.json'), '{"oauthAccount":{"name":"official"}}')
    fs.writeFileSync(path.join(f.directory, '.credentials.json'), '{"token":"official-secret"}')
    fc.assert(fc.property(fc.string(), fc.integer({ min: 1 }), (command, retention) => {
      const settings = {
        env: { PERSONAL: command }, model: 'opus', cleanupPeriodDays: retention, permissions: { defaultMode: 'plan' },
        hooks: { Stop: [{ command }] }, statusLine: { command },
      }
      fs.writeFileSync(f.paths[0], JSON.stringify(settings))
      const before = f.snapshot()
      const plans = f.plan()
      expect(plans.map(p => p.path)).toEqual(f.paths)
      expect(JSON.parse(content(plans, f.paths[0]))).toEqual({
        ...settings, model: 'gpt-test', env: { PERSONAL: command, ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_BASE_URL: urls.claude },
      })
      expect(f.snapshot()).toEqual(before)
    }), { numRuns: 20 })
  })

  it.each(['{"primaryApiKey":"private"}', '{"primaryApiKey":null}', '{"primaryApiKey":'])(
    'does not move or ignore Console credentials in the root file (case %#)', rootConfig => {
      const f = fixture('claude', '{}')
      fs.writeFileSync(path.join(f.roots.userHome, '.claude.json'), rootConfig)
      const before = f.snapshot()
      expect(() => assertWorkbenchClaudeConsoleCompatible(f.roots)).toThrow()
      expect(f.plan).toThrow()
      expect(f.snapshot()).toEqual(before)
    })

  it('leaves the Grok login, history, installer, commands and custom models in place', () => {
    const source = [
      'installer = "npm"', '[cli]', 'auto_update = true', '[hooks]', 'command = "user-command"',
      '[model.private]', 'name = "Private"', 'base_url = "https://example.invalid/v1"',
    ].join('\n')
    const f = fixture('grok', source)
    fs.writeFileSync(path.join(f.directory, 'auth.json'), '{"auth_mode":"oidc","token":"official-secret"}')
    const before = f.snapshot()
    const plans = f.plan()
    expect(plans.map(p => p.path)).toEqual(f.paths)
    const config = TOML.parse(content(plans, f.paths[0]))
    expect(config).toMatchObject(TOML.parse(source))
    expect(config).toMatchObject({
      models: { default: 'grok' }, model: { grok: { api_key: key, model: 'gpt-test', base_url: urls.grok } },
      endpoints: { xai_api_base_url: urls.grok },
    })
    expect(JSON.stringify(plans)).not.toContain('official-secret')
    expect(f.snapshot()).toEqual(before)
  })

  it.each([
    ['claude', '{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}'],
    ['claude', '{"env":{"anthropic_api_key":"private"}}'],
    ['claude', '{"env":{"ANTHROPIC_AUTH_TOKEN":"private"}}'],
    ['claude', '{"env":{"ANTHROPIC_BASE_URL":"https://example.invalid"}}'],
    ['claude', '{"apiKeyHelper":"custom-command"}'],
    ['claude', '{"env":{},"env":{"X":"keep"}}'],
    ['claude', '{"permissions":false}'],
    ['grok', '[models]\nallowed_models = ["private"]'],
    ['grok', '[models]\ndefault = "private"\n[model.private]\napi_key = "private"'],
    ['grok', '[endpoints]\nxai_api_base_url = "https://example.invalid"'],
    ['grok', 'models = 123'],
  ] as const)('blocks conflicting %s configuration (case %#)', (provider, text) => {
    const f = fixture(provider, text)
    const before = f.snapshot()
    expect(f.plan).toThrow()
    expect(f.snapshot()).toEqual(before)
  })

  it.each(activeProviderIds)('rejects invalid encodings, linked files and invalid inputs for %s', provider => {
    const f = fixture(provider, '')
    fs.writeFileSync(f.paths[0], Buffer.from([0xff]))
    expect(f.plan).toThrow()
    fs.writeFileSync(f.paths[0], provider === 'claude' ? '{}' : '')
    expect(() => workbenchConfigPlans(provider, key + '\ninvalid', 'model', f.roots, urls)).toThrow()
    expect(() => workbenchConfigPlans(provider, key, '', f.roots, urls)).toThrow()
    const bad = { ...providerBaseUrls, [provider]: 'https://example.invalid/v1' }
    expect(() => workbenchConfigPlans(provider, key, 'model', f.roots, bad)).toThrow()
    fs.linkSync(f.paths[0], path.join(f.directory, 'second-link'))
    expect(f.plan).toThrow()
  })
})
