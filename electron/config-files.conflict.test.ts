import fs from 'node:fs'
import path from 'node:path'
import * as TOML from '@iarna/toml'
import { afterEach, describe, expect, it } from 'vitest'
import { providerBaseUrls, type ProviderId } from './catalog'
import { describeConfigurationConflict } from './configuration-conflict'
import { readsAsNewerCodexToml } from './codex-config-syntax'
import {
  claudeCloudBackendSwitchedOn,
  codexLegacyProfileSelected,
  grokModelListLeavesOutDefault,
  inspectProviderConfig,
  providerConfigPaths,
  saveProviderConfig,
  switchProviderToOfficialAccount,
} from './config-files'
import { directoryFileSnapshot, providerRoots, removeTemporaryHomes, temporaryHome, testModels } from './config-files.test-support'

afterEach(() => {
  removeTemporaryHomes()
})

// #2375 C3、G1（yoyo 12-15「设置冲突提示」）：客户自己改过的设置跟当前账号冲突时，星芒不改他的、也不写，
// 首页和引导显示「设置冲突」。
function toolFile(provider: ProviderId, content: string) {
  const roots = providerRoots(temporaryHome())
  const [file] = providerConfigPaths(provider, roots)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  return {
    roots,
    file,
    all: () => directoryFileSnapshot(path.dirname(file)),
    inspect: () => inspectProviderConfig(provider, roots, providerBaseUrls),
    merge: () => saveProviderConfig(provider, 'sk-relay', testModels[provider], 'merge', roots, {}, providerBaseUrls),
    reset: () => saveProviderConfig(provider, 'sk-relay', testModels[provider], 'reset', roots, {}, providerBaseUrls),
  }
}

describe('settings of the user that conflict with the current account', () => {
  it.each([
    ['CLAUDE_CODE_USE_BEDROCK', '1'],
    ['CLAUDE_CODE_USE_VERTEX', 'true'],
    ['CLAUDE_CODE_USE_FOUNDRY', true],
    ['claude_code_use_bedrock', 'yes'],
  ] as const)('does not take over Claude Code while %s is on and reports it on a settings file that names the account', (name, value) => {
    const env = { ANTHROPIC_BASE_URL: providerBaseUrls.claude, ANTHROPIC_AUTH_TOKEN: 'sk-relay', [name]: value }
    const config = toolFile('claude', JSON.stringify({ env, theme: 'dark' }, null, 2))
    const before = config.all()

    expect(config.inspect()).toMatchObject({ matchesRelay: true, configurationConflict: 'claudeCloudBackend' })
    expect(() => config.merge()).toThrow(describeConfigurationConflict('Claude Code'))
    expect(config.all()).toEqual(before)
  })

  it('refuses a Claude Code takeover from a cloud backend without writing, and leaves the report to the account it would name', () => {
    const config = toolFile('claude', JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'us-east-1' } }))
    const before = config.all()

    // 还没接当前账号的配置不归星芒做主：不在首页说冲突，点「改用当前账号」时才拦。
    expect(config.inspect().configurationConflict).toBeUndefined()
    expect(() => config.merge()).toThrow(describeConfigurationConflict('Claude Code'))
    expect(config.all()).toEqual(before)
  })

  it('takes over Claude Code once the switch is off and keeps the switch the user wrote', () => {
    const config = toolFile('claude', JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: '0', CLAUDE_CODE_USE_VERTEX: 'false' } }))
    config.merge()

    const written = JSON.parse(fs.readFileSync(config.file, 'utf8')) as { env: Record<string, unknown> }
    expect(written.env).toMatchObject({ CLAUDE_CODE_USE_BEDROCK: '0', CLAUDE_CODE_USE_VERTEX: 'false', ANTHROPIC_AUTH_TOKEN: 'sk-relay' })
    expect(config.inspect()).toMatchObject({ matchesRelay: true })
    expect(config.inspect().configurationConflict).toBeUndefined()
  })

  it('still lets the user rebuild Claude Code from the template and switch back to the official account', () => {
    const config = toolFile('claude', JSON.stringify({ env: { ANTHROPIC_BASE_URL: providerBaseUrls.claude, ANTHROPIC_AUTH_TOKEN: 'sk-relay', CLAUDE_CODE_USE_BEDROCK: '1' } }))
    switchProviderToOfficialAccount('claude', config.roots, {}, providerBaseUrls)
    const official = JSON.parse(fs.readFileSync(config.file, 'utf8')) as { env: Record<string, unknown> }
    expect(official.env.CLAUDE_CODE_USE_BEDROCK).toBe('1')

    config.reset()
    expect(config.inspect()).toMatchObject({ matchesRelay: true })
    expect(config.inspect().configurationConflict).toBeUndefined()
  })

  it.each([
    'allowed_models = ["personal"]',
    'allowed_models = []',
    'allowed_models = "grok"',
  ])('does not take over Grok while its model list (%s) leaves out the default', (policy) => {
    const config = toolFile('grok', ['[models]', policy, '', '[model.personal]', 'model = "grok-4.5"', 'base_url = "https://personal.invalid"', 'api_key = "personal-key"', ''].join('\n'))
    const before = config.all()

    expect(() => config.merge()).toThrow(describeConfigurationConflict('Grok CLI'))
    expect(config.all()).toEqual(before)
  })

  it('takes over Grok when its model list already lets the account model in', () => {
    const config = toolFile('grok', ['[models]', 'allowed_models = ["personal", "grok"]', '', '[model.personal]', 'model = "grok-4.5"', ''].join('\n'))
    config.merge()

    const written = TOML.parse(fs.readFileSync(config.file, 'utf8')) as { models: Record<string, unknown> }
    expect(written.models).toMatchObject({ default: 'grok', allowed_models: ['personal', 'grok'] })
    expect(config.inspect()).toMatchObject({ matchesRelay: true })
    expect(config.inspect().configurationConflict).toBeUndefined()
  })

  it('reports a Grok model list the user narrows after the takeover', () => {
    const config = toolFile('grok', '')
    config.merge()
    expect(config.inspect().configurationConflict).toBeUndefined()

    const written = TOML.parse(fs.readFileSync(config.file, 'utf8')) as { models: Record<string, unknown> }
    written.models.allowed_models = ['personal']
    fs.writeFileSync(config.file, TOML.stringify(written as Parameters<typeof TOML.stringify>[0]))

    expect(config.inspect()).toMatchObject({ matchesRelay: true, configurationConflict: 'grokModelList' })
    const before = config.all()
    expect(() => config.merge()).toThrow(describeConfigurationConflict('Grok CLI'))
    expect(config.all()).toEqual(before)
  })

  it('reads the switches and model lists that conflict, and nothing else', () => {
    expect(claudeCloudBackendSwitchedOn(null)).toBe(false)
    expect(claudeCloudBackendSwitchedOn({ env: [] })).toBe(false)
    expect(claudeCloudBackendSwitchedOn({ env: { CLAUDE_CODE_USE_BEDROCK: '' } })).toBe(false)
    expect(claudeCloudBackendSwitchedOn({ env: { CLAUDE_CODE_USE_BEDROCK: 'off' } })).toBe(false)
    expect(claudeCloudBackendSwitchedOn({ env: { CLAUDE_CODE_USE_ANTHROPIC_AWS: 'on' } })).toBe(true)
    expect(claudeCloudBackendSwitchedOn({ env: { CLAUDE_CODE_SOMETHING_ELSE: '1' } })).toBe(false)

    expect(grokModelListLeavesOutDefault(null)).toBe(false)
    expect(grokModelListLeavesOutDefault({ models: { default: 'personal' } })).toBe(false)
    expect(grokModelListLeavesOutDefault({ models: { default: 'personal', allowed_models: ['personal'] } })).toBe(false)
    expect(grokModelListLeavesOutDefault({ models: { default: 'personal', allowed_models: ['grok'] } })).toBe(true)
    expect(grokModelListLeavesOutDefault({ models: { allowed_models: ['grok'] } })).toBe(false)
  })
})

// #2375 CX2～CX4：Codex 那三种客户自己写的、星芒不改、Codex 照这样也走不了当前账号的写法。
describe('Codex settings of the user that conflict with the current account', () => {
  // 先按当前账号整份写一遍，再把客户那一行放在最前面（顶层键要在第一张表之前）。
  function codexWithAccount(prefix: string) {
    const config = toolFile('codex', '')
    config.reset()
    fs.writeFileSync(config.file, `${prefix}\n${fs.readFileSync(config.file, 'utf8')}`)
    return config
  }

  it('does not take over Codex while a legacy profile selector stops it from starting', () => {
    const config = codexWithAccount('profile = "daily"')
    const before = config.all()

    expect(config.inspect()).toMatchObject({ matchesRelay: true, configurationConflict: 'codexLegacyProfile' })
    expect(() => config.merge()).toThrow(describeConfigurationConflict('Codex'))
    expect(config.all()).toEqual(before)
  })

  it('leaves profile tables nobody selects alone', () => {
    const config = codexWithAccount('')
    fs.appendFileSync(config.file, '\n[profiles.daily]\nmodel = "mine"\n')

    expect(config.inspect().configurationConflict).toBeUndefined()
    config.merge()
    expect((TOML.parse(fs.readFileSync(config.file, 'utf8')) as { profiles: unknown }).profiles).toEqual({ daily: { model: 'mine' } })
  })

  it.each([
    ['is missing', null],
    ['is not JSON', '{"models": ['],
    ['lists no model', '{"models": []}'],
    ['has no model list', '{"data": []}'],
    ['starts with a byte order mark Codex does not strip', '\uFEFF{"models": [{"slug": "gpt-5.5"}]}'],
  ])('does not take over Codex while the model catalog the user pointed it at %s', (_case, content) => {
    const config = codexWithAccount('model_catalog_json = "my-models.json"')
    if (content !== null) fs.writeFileSync(path.join(config.roots.codexHome, 'my-models.json'), content)
    const before = config.all()

    expect(config.inspect()).toMatchObject({ matchesRelay: true, configurationConflict: 'codexModelCatalog' })
    expect(() => config.merge()).toThrow(describeConfigurationConflict('Codex'))
    expect(config.all()).toEqual(before)
  })

  it('keeps a model catalog of the user that Codex can read and says nothing about catalogs it cannot judge', () => {
    const readable = codexWithAccount('model_catalog_json = "my-models.json"')
    fs.writeFileSync(path.join(readable.roots.codexHome, 'my-models.json'), '{"models": [{"slug": "gpt-5.5"}]}')
    expect(readable.inspect().configurationConflict).toBeUndefined()
    readable.merge()
    expect((TOML.parse(fs.readFileSync(readable.file, 'utf8')) as { model_catalog_json: unknown }).model_catalog_json).toBe('my-models.json')

    // ~ 怎么展开说不准、用户文件夹以外的可能是网络盘，都不看。
    for (const setting of ['~/my-models.json', path.join(path.parse(readable.roots.userHome).root, 'xingmang-nowhere', 'models.json')]) {
      const unjudged = codexWithAccount(`model_catalog_json = ${JSON.stringify(setting)}`)
      expect(unjudged.inspect().configurationConflict).toBeUndefined()
    }
  })

  it.each([
    ['an inline table across lines', 'tui = {\n  theme = "dark" # mine\n}'],
    ['an escape only newer TOML knows', 'notify_prefix = "\\e[1m"'],
  ])('reports %s that Codex reads and Xingmang cannot merge, instead of advising a reset', (_case, prefix) => {
    const config = codexWithAccount(prefix)
    const before = config.all()

    expect(config.inspect()).toMatchObject({ matchesRelay: false, configurationConflict: 'codexUnmergeable' })
    expect(config.inspect().configBroken).toBeUndefined()
    expect(() => config.merge()).toThrow(describeConfigurationConflict('Codex'))
    expect(config.all()).toEqual(before)
  })

  it('says nothing about newer TOML while Codex is signed in to ChatGPT, which reads it fine', () => {
    const config = toolFile('codex', 'tui = {\n  theme = "dark"\n}\n')
    fs.writeFileSync(providerConfigPaths('codex', config.roots)[1], JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: 'x', access_token: 'y', refresh_token: 'z' } }))
    expect(config.inspect().configurationConflict).toBeUndefined()
    // 点「改用当前账号」照样拦下，不叫人重置。
    expect(() => config.merge()).toThrow(describeConfigurationConflict('Codex'))
  })

  it('still calls a config.toml that is simply broken broken', () => {
    const config = codexWithAccount('tui = {')
    expect(config.inspect().configurationConflict).toBeUndefined()
    expect(() => config.merge()).toThrow(/^Codex 的配置文件内容有误/)
  })

  it('recognises only the newer TOML that reads once written the older way', () => {
    expect(readsAsNewerCodexToml('a = {\n  b = 1\n}\n')).toBe(true)
    expect(readsAsNewerCodexToml('a = "\\x41\\e"\n')).toBe(true)
    expect(readsAsNewerCodexToml('a = 1\n')).toBe(false)
    expect(readsAsNewerCodexToml('a = {\n')).toBe(false)
    expect(readsAsNewerCodexToml("a = '\\e'\nb = \"\\q\"\n")).toBe(false)
    expect(readsAsNewerCodexToml('a = "\\e\u0001"\n')).toBe(false)
    expect(codexLegacyProfileSelected({ profile: 'daily' })).toBe(true)
    expect(codexLegacyProfileSelected({ profiles: { daily: {} } })).toBe(false)
    expect(codexLegacyProfileSelected(null)).toBe(false)
  })
})
