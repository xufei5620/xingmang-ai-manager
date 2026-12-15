import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as TOML from '@iarna/toml'
import {
  canLaunchManagedProvider,
  classifyCodexConfigProfile,
  codexAuthSnapshotPaths,
  codexConfigSnapshotPaths,
  codexDeepSeekReasoningEfforts,
  inspectCodexModelCatalogOnDisk,
  inspectProviderConfig,
  providerAccountMode,
  providerConfigPaths,
  saveCodexDeepSeekConfig,
  saveProviderConfig,
  switchProviderToOfficialAccount,
  takeBackCodexModelCatalog,
  toNativeConfigSummary,
} from './config-files'
import { codexDeepSeekModelCatalogFileName } from './codex-model-catalog'
import { providerBaseUrls } from './catalog'
import { deepSeekKeyMessages } from './deepseek-platform'
import { chatGptTokens, providerRoots, removeTemporaryHomes, seedCodexRelayConfigWithChatGptLogin, temporaryHome, testModels } from './config-files.test-support'

afterEach(() => {
  vi.restoreAllMocks()
  removeTemporaryHomes()
})

const deepSeekKey = 'sk-deepseekfixture0123456789abcdef'

function readConfig(home: string): Record<string, unknown> {
  return TOML.parse(fs.readFileSync(codexConfigSnapshotPaths(providerRoots(home)).active, 'utf8'))
}

function readAuth(home: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(codexAuthSnapshotPaths(providerRoots(home)).active, 'utf8')) as Record<string, unknown>
}

function providers(config: Record<string, unknown>): Record<string, Record<string, unknown>> {
  return (config.model_providers ?? {}) as Record<string, Record<string, unknown>>
}

function seedRelay(home: string, extra = ''): void {
  saveProviderConfig('codex', 'sk-relay', testModels.codex, 'reset', providerRoots(home), {}, providerBaseUrls)
  if (extra) fs.appendFileSync(codexConfigSnapshotPaths(providerRoots(home)).active, extra)
}

// Codex 第四种来源「DeepSeek 开放平台」（客户自带 DeepSeek 密钥，2026-12-01）。写法照 DeepSeek「接入 Codex」文档，
// 来源这一层照 ChatGPT 账号那套快照：离开哪个来源存哪份，回来先拿快照；DeepSeek 的密钥只在 auth.json，不另存。
describe('the DeepSeek platform source for Codex', () => {
  it('points Codex at DeepSeek over Responses with the key in auth.json and keeps the account config aside', () => {
    const home = temporaryHome()
    const roots = providerRoots(home)
    seedRelay(home, '\n[profiles.mine]\nmodel = "gpt-5.5"\n')
    const relayBefore = fs.readFileSync(codexConfigSnapshotPaths(roots).active, 'utf8')

    saveCodexDeepSeekConfig(` ${deepSeekKey} `, 'deepseek-flash', 'merge', roots, {}, providerBaseUrls)

    const config = readConfig(home)
    expect(config.model_provider).toBe('deepseek')
    expect(config.model).toBe('deepseek-flash')
    expect(config.review_model).toBe('deepseek-flash')
    expect(providers(config).deepseek).toMatchObject({
      name: 'DeepSeek', base_url: 'https://api.deepseek.com', wire_api: 'responses', requires_openai_auth: true, supports_websockets: false,
    })
    // 密钥不写进 config.toml（DeepSeek 一键脚本那样写的不照抄），只在 auth.json。
    expect(fs.readFileSync(codexConfigSnapshotPaths(roots).active, 'utf8')).not.toContain(deepSeekKey)
    expect(readAuth(home)).toEqual({ OPENAI_API_KEY: deepSeekKey })
    // 当前账号那份原样存成它的快照；客户自己加的那一行跟着带过来。
    expect(fs.readFileSync(codexConfigSnapshotPaths(roots).relay, 'utf8')).toBe(relayBefore)
    expect(config.profiles).toEqual({ mine: { model: 'gpt-5.5' } })
    // 当前账号那张表不留：auth.json 已经是 DeepSeek 的密钥，留着就会被旧对话发给当前账号的站。
    expect(Object.values(providers(config)).some((entry) => String(entry.base_url).includes('solov.cc'))).toBe(false)

    const inspection = inspectProviderConfig('codex', roots, providerBaseUrls)
    expect(inspection.codexDeepSeek).toBe(true)
    expect(inspection.matchesRelay).toBe(false)
    expect(inspection.hasApiKey).toBe(true)
    expect(providerAccountMode(inspection)).toBe('deepseek')
    expect(canLaunchManagedProvider(inspection)).toBe(true)
    expect(JSON.stringify(toNativeConfigSummary(inspection))).not.toContain(deepSeekKey)
  })

  it('restores the account config and drops its own DeepSeek table when switching back, then brings the DeepSeek settings back', () => {
    const home = temporaryHome()
    const roots = providerRoots(home)
    seedRelay(home, '\n[profiles.mine]\nmodel = "gpt-5.5"\n')
    const relayBefore = readConfig(home)

    saveCodexDeepSeekConfig(deepSeekKey, 'deepseek-v4-pro', 'merge', roots, {}, providerBaseUrls)
    // 客户在 DeepSeek 来源下自己改的设置，下次切回 DeepSeek 时还在。
    fs.appendFileSync(codexConfigSnapshotPaths(roots).active, '\n[profiles.deep]\nmodel = "deepseek-flash"\n')

    saveProviderConfig('codex', 'sk-relay', testModels.codex, 'merge', roots, {}, providerBaseUrls)
    const relayAgain = readConfig(home)
    expect(relayAgain.model_provider).toBe(relayBefore.model_provider)
    expect(relayAgain.model).toBe(testModels.codex)
    expect(relayAgain.profiles).toEqual({ mine: { model: 'gpt-5.5' } })
    expect((relayAgain.profiles as Record<string, unknown>).deep).toBeUndefined()
    expect(Object.values(providers(relayAgain)).some((entry) => entry.base_url === 'https://api.deepseek.com')).toBe(false)
    expect(readAuth(home)).toEqual({ OPENAI_API_KEY: 'sk-relay' })
    const relayInspection = inspectProviderConfig('codex', roots, providerBaseUrls)
    expect(relayInspection.matchesRelay).toBe(true)
    expect(relayInspection.codexDeepSeek).toBeUndefined()
    // DeepSeek 那份存成了它的快照，密钥不在里面。
    const stored = fs.readFileSync(codexConfigSnapshotPaths(roots).deepseek, 'utf8')
    expect(stored).toContain('[profiles.deep]')
    expect(stored).not.toContain(deepSeekKey)

    saveCodexDeepSeekConfig(deepSeekKey, 'deepseek-flash', 'merge', roots, {}, providerBaseUrls)
    const deepSeekAgain = readConfig(home)
    expect(deepSeekAgain.profiles).toEqual({ mine: { model: 'gpt-5.5' }, deep: { model: 'deepseek-flash' } })
    expect(deepSeekAgain.model).toBe('deepseek-flash')
    expect(deepSeekAgain.model_provider).toBe('deepseek')
  })

  it('takes an older DeepSeek config’s analytics switch back once and keeps one the user writes afterwards', () => {
    const home = temporaryHome()
    const roots = providerRoots(home)
    const configPath = codexConfigSnapshotPaths(roots).active
    saveCodexDeepSeekConfig(deepSeekKey, 'deepseek-flash', 'reset', roots, {}, providerBaseUrls)
    // What 0.2.25/0.2.26 left: the analytics switch and no metrics setting.
    const older = readConfig(home)
    delete older.otel
    older.analytics = { enabled: false }
    fs.writeFileSync(configPath, TOML.stringify(older as Parameters<typeof TOML.stringify>[0]))

    saveCodexDeepSeekConfig(deepSeekKey, 'deepseek-flash', 'merge', roots, {}, providerBaseUrls)
    const migrated = readConfig(home)
    expect(migrated).not.toHaveProperty('analytics')
    expect(migrated.otel).toEqual({ metrics_exporter: 'none' })

    fs.appendFileSync(configPath, '\n[analytics]\nenabled = false\n')
    saveCodexDeepSeekConfig(deepSeekKey, 'deepseek-v4-pro', 'merge', roots, {}, providerBaseUrls)
    expect(readConfig(home).analytics).toEqual({ enabled: false })
  })

  it('keeps a DeepSeek-supported reasoning level and maps the account ones both ways', () => {
    const home = temporaryHome()
    const roots = providerRoots(home)
    seedRelay(home)
    const configPath = codexConfigSnapshotPaths(roots).active
    const relay = readConfig(home)
    relay.model_reasoning_effort = 'xhigh'
    fs.writeFileSync(configPath, TOML.stringify(relay as Parameters<typeof TOML.stringify>[0]))

    saveCodexDeepSeekConfig(deepSeekKey, 'deepseek-flash', 'merge', roots, {}, providerBaseUrls)
    expect(readConfig(home).model_reasoning_effort).toBe('high')

    // 存着当前账号的快照：切回去照快照，xhigh 原样回来。
    saveProviderConfig('codex', 'sk-relay', testModels.codex, 'merge', roots, {}, providerBaseUrls)
    expect(readConfig(home).model_reasoning_effort).toBe('xhigh')

    // 没有快照时 DeepSeek 的 max 换成当前账号那边的 xhigh。
    fs.rmSync(codexConfigSnapshotPaths(roots).relay)
    saveCodexDeepSeekConfig(deepSeekKey, 'deepseek-flash', 'reset', roots, {}, providerBaseUrls)
    const deepSeek = readConfig(home)
    deepSeek.model_reasoning_effort = 'max'
    fs.writeFileSync(configPath, TOML.stringify(deepSeek as Parameters<typeof TOML.stringify>[0]))
    fs.rmSync(codexConfigSnapshotPaths(roots).relay, { force: true })
    saveProviderConfig('codex', 'sk-relay', testModels.codex, 'merge', roots, {}, providerBaseUrls)
    expect(readConfig(home).model_reasoning_effort).toBe('xhigh')
  })

  it('pins the reasoning levels it keeps to the bundled DeepSeek model catalog', () => {
    const catalog = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'bundled-catalog', 'deepseek-codex-models', 'models.json'), 'utf8')) as {
      models: Array<{ slug: string; default_reasoning_level: string; supported_reasoning_levels: Array<{ effort: string }> }>
    }
    expect(catalog.models.map((model) => model.slug)).toEqual(['deepseek-flash', 'deepseek-v4-pro'])
    for (const model of catalog.models) {
      expect(model.supported_reasoning_levels.map((level) => level.effort)).toEqual([...codexDeepSeekReasoningEfforts])
      expect(model.default_reasoning_level).toBe('high')
    }
  })

  it('sets the ChatGPT login aside, removes the official alias and gives it back when switching to the official account', () => {
    const home = temporaryHome()
    const roots = providerRoots(home)
    seedCodexRelayConfigWithChatGptLogin(home)
    switchProviderToOfficialAccount('codex', roots, {}, providerBaseUrls)
    const officialConfig = readConfig(home)
    const aliasNames = Object.keys(providers(officialConfig))
    expect(aliasNames.length).toBeGreaterThan(0)

    saveCodexDeepSeekConfig(deepSeekKey, 'deepseek-flash', 'merge', roots, {}, providerBaseUrls)
    // ChatGPT 的登录挪进快照，auth.json 只剩 DeepSeek 的密钥：Codex 不会把 ChatGPT 令牌发给 DeepSeek。
    expect(readAuth(home)).toEqual({ OPENAI_API_KEY: deepSeekKey })
    expect(JSON.parse(fs.readFileSync(codexAuthSnapshotPaths(roots).chatgpt, 'utf8'))).toMatchObject({ tokens: chatGptTokens() })
    // 星芒给官方旧对话留的那张表按 auth.json 连 OpenAI，DeepSeek 来源下会把 DeepSeek 的密钥发给 OpenAI，拿掉。
    const deepSeekConfig = readConfig(home)
    expect(Object.entries(providers(deepSeekConfig)).filter(([name]) => name !== 'deepseek')).toEqual([])
    expect(fs.readFileSync(codexConfigSnapshotPaths(roots).chatgpt, 'utf8')).not.toContain('api.deepseek.com')

    switchProviderToOfficialAccount('codex', roots, {}, providerBaseUrls)
    const auth = readAuth(home)
    expect(auth.tokens).toEqual(chatGptTokens())
    expect(auth.OPENAI_API_KEY).toBeUndefined()
    expect(JSON.stringify(auth)).not.toContain(deepSeekKey)
    // 存当前账号密钥的快照也不收 DeepSeek 的密钥。
    const apiKeySnapshot = codexAuthSnapshotPaths(roots).apikey
    if (fs.existsSync(apiKeySnapshot)) expect(fs.readFileSync(apiKeySnapshot, 'utf8')).not.toContain(deepSeekKey)
    const backToOfficial = readConfig(home)
    expect(classifyCodexConfigProfile(backToOfficial, providerBaseUrls.codex)).toBe('official')
    expect(Object.values(providers(backToOfficial)).some((entry) => entry.base_url === 'https://api.deepseek.com')).toBe(false)
    expect(inspectProviderConfig('codex', roots, providerBaseUrls).codexDeepSeek).toBeUndefined()
  })

  it('leaves a DeepSeek table the customer wrote with its own credentials alone, both ways', () => {
    const home = temporaryHome()
    const roots = providerRoots(home)
    seedRelay(home, '\n[model_providers.deepseek]\nname = "Mine"\nbase_url = "https://api.deepseek.com/v1"\nenv_key = "MY_DEEPSEEK_KEY"\n')

    saveCodexDeepSeekConfig(deepSeekKey, 'deepseek-flash', 'merge', roots, {}, providerBaseUrls)
    const config = readConfig(home)
    expect(config.model_provider).toBe('deepseek-2')
    expect(providers(config).deepseek).toEqual({ name: 'Mine', base_url: 'https://api.deepseek.com/v1', env_key: 'MY_DEEPSEEK_KEY' })
    expect(providers(config)['deepseek-2']).toMatchObject({ base_url: 'https://api.deepseek.com', requires_openai_auth: true })

    saveProviderConfig('codex', 'sk-relay', testModels.codex, 'merge', roots, {}, providerBaseUrls)
    const relay = readConfig(home)
    expect(providers(relay).deepseek).toEqual({ name: 'Mine', base_url: 'https://api.deepseek.com/v1', env_key: 'MY_DEEPSEEK_KEY' })
    expect(providers(relay)['deepseek-2']).toBeUndefined()
  })

  it('writes the bundled DeepSeek model catalog beside the config and takes it back for the account', () => {
    const home = temporaryHome()
    const roots = providerRoots(home)
    seedRelay(home)
    const catalog = '{"models":[]}\n'
    const catalogPath = path.join(roots.codexHome, codexDeepSeekModelCatalogFileName)

    saveCodexDeepSeekConfig(deepSeekKey, 'deepseek-flash', 'merge', roots, {}, providerBaseUrls, undefined, catalog)
    expect(readConfig(home).model_catalog_json).toBe(codexDeepSeekModelCatalogFileName)
    expect(fs.readFileSync(catalogPath, 'utf8')).toBe(catalog)

    saveProviderConfig('codex', 'sk-relay', testModels.codex, 'merge', roots, {}, providerBaseUrls)
    expect(readConfig(home).model_catalog_json).not.toBe(codexDeepSeekModelCatalogFileName)

    // 客户自己设的名单只更新时不动；重置是整份重建，换回本软件那份。
    saveCodexDeepSeekConfig(deepSeekKey, 'deepseek-flash', 'merge', roots, {}, providerBaseUrls, undefined, catalog)
    const configPath = codexConfigSnapshotPaths(roots).active
    // 写在最前面：接在文件末尾就落进最后那张表里了，不算顶层设置。
    fs.writeFileSync(configPath, `model_catalog_json = "mine.json"\n${fs.readFileSync(configPath, 'utf8').replace(/^model_catalog_json = .*\n/m, '')}`)
    saveCodexDeepSeekConfig(deepSeekKey, 'deepseek-v4-pro', 'merge', roots, {}, providerBaseUrls, undefined, catalog)
    expect(readConfig(home).model_catalog_json).toBe('mine.json')
    saveCodexDeepSeekConfig(deepSeekKey, 'deepseek-flash', 'reset', roots, {}, providerBaseUrls, undefined, catalog)
    expect(readConfig(home).model_catalog_json).toBe(codexDeepSeekModelCatalogFileName)
  })

  it('lets the local guard see the DeepSeek catalog and take back only that line and the DeepSeek snapshot', () => {
    const home = temporaryHome()
    const roots = providerRoots(home)
    const paths = codexConfigSnapshotPaths(roots)
    const relayCatalog = '{"models":[{"slug":"relay"}]}\n'
    const catalog = '{"models":[{"slug":"deepseek-flash"}]}\n'
    const catalogPath = path.join(roots.codexHome, codexDeepSeekModelCatalogFileName)
    saveProviderConfig('codex', 'sk-relay', testModels.codex, 'reset', roots, {}, providerBaseUrls, undefined, undefined, undefined, relayCatalog)
    saveCodexDeepSeekConfig(deepSeekKey, 'deepseek-flash', 'merge', roots, {}, providerBaseUrls, undefined, catalog)
    saveProviderConfig('codex', 'sk-relay', testModels.codex, 'merge', roots, {}, providerBaseUrls, undefined, undefined, undefined, relayCatalog)
    saveCodexDeepSeekConfig(deepSeekKey, 'deepseek-flash', 'merge', roots, {}, providerBaseUrls, undefined, catalog)
    const relaySnapshot = fs.readFileSync(paths.relay, 'utf8')
    expect(TOML.parse(relaySnapshot).model_catalog_json).toBe('xingmang-models.json')
    expect(TOML.parse(fs.readFileSync(paths.deepseek, 'utf8')).model_catalog_json).toBe(codexDeepSeekModelCatalogFileName)

    expect(inspectCodexModelCatalogOnDisk(roots)).toEqual({ managed: true, content: catalog })
    // 文件丢了 Codex 就起不来：开机、装完、打开前那次本机检查要看得见，收回时只收 DeepSeek 那一行。
    fs.rmSync(catalogPath)
    expect(inspectCodexModelCatalogOnDisk(roots)).toEqual({ managed: true, content: null })

    expect(takeBackCodexModelCatalog(roots)?.files).toEqual([paths.deepseek, paths.active])

    expect('model_catalog_json' in readConfig(home)).toBe(false)
    expect('model_catalog_json' in TOML.parse(fs.readFileSync(paths.deepseek, 'utf8'))).toBe(false)
    expect(readConfig(home).model_provider).toBe('deepseek')
    // 当前账号那份快照指着它自己的名单，一个字不动。
    expect(fs.readFileSync(paths.relay, 'utf8')).toBe(relaySnapshot)
    // 收回以后本机检查不再报它，不会接着去动别的。
    expect(inspectCodexModelCatalogOnDisk(roots)).toEqual({ managed: false, content: null })
  })

  it('builds a fresh DeepSeek config when there is none and refuses a key or model it cannot use', () => {
    const home = temporaryHome()
    const roots = providerRoots(home)
    saveCodexDeepSeekConfig(deepSeekKey, 'deepseek-flash', 'merge', roots, {}, providerBaseUrls)
    expect(readConfig(home)).toMatchObject({ model_provider: 'deepseek', model: 'deepseek-flash', model_reasoning_effort: 'high', approval_policy: 'on-request' })
    expect(readAuth(home)).toEqual({ OPENAI_API_KEY: deepSeekKey })

    const before = providerConfigPaths('codex', roots).map((file) => fs.readFileSync(file, 'utf8'))
    expect(() => saveCodexDeepSeekConfig('  ', 'deepseek-flash', 'merge', roots, {}, providerBaseUrls)).toThrow(deepSeekKeyMessages.format)
    expect(() => saveCodexDeepSeekConfig(`${deepSeekKey}\nother`, 'deepseek-flash', 'merge', roots, {}, providerBaseUrls)).toThrow(deepSeekKeyMessages.format)
    expect(() => saveCodexDeepSeekConfig(deepSeekKey, 'gpt-5.5', 'merge', roots, {}, providerBaseUrls)).toThrow('请选择默认模型。')
    expect(providerConfigPaths('codex', roots).map((file) => fs.readFileSync(file, 'utf8'))).toEqual(before)
  })

  it('gives a config that started on DeepSeek the current-account permissions when switching over, keeping a narrower pick', () => {
    // 复查 K3：没有当前账号的快照可拿时，DeepSeek 写的「按请求 + 工作空间写入」换成当前账号的完整访问，
    // 调用方没要求换老模板也一样；客户在 DeepSeek 下挑过的别的值不动。
    const home = temporaryHome()
    const roots = providerRoots(home)
    saveCodexDeepSeekConfig(deepSeekKey, 'deepseek-flash', 'merge', roots, {}, providerBaseUrls)
    expect(fs.existsSync(codexConfigSnapshotPaths(roots).relay)).toBe(false)
    saveProviderConfig('codex', 'sk-relay', testModels.codex, 'merge', roots, {}, providerBaseUrls)
    expect(readConfig(home)).toMatchObject({ approval_policy: 'never', sandbox_mode: 'danger-full-access' })

    const narrowed = temporaryHome()
    const narrowedRoots = providerRoots(narrowed)
    saveCodexDeepSeekConfig(deepSeekKey, 'deepseek-flash', 'merge', narrowedRoots, {}, providerBaseUrls)
    const configPath = codexConfigSnapshotPaths(narrowedRoots).active
    fs.writeFileSync(configPath, fs.readFileSync(configPath, 'utf8').replace('sandbox_mode = "workspace-write"', 'sandbox_mode = "read-only"'))
    saveProviderConfig('codex', 'sk-relay', testModels.codex, 'merge', narrowedRoots, {}, providerBaseUrls)
    expect(readConfig(narrowed)).toMatchObject({ approval_policy: 'on-request', sandbox_mode: 'read-only' })
  })

  it('recognizes a config DeepSeek setup scripts wrote as the DeepSeek platform, never a look-alike host', () => {
    const table = (baseUrl: string) => ({ model_provider: 'ds', model_providers: { ds: { base_url: baseUrl } } })
    for (const url of ['https://api.deepseek.com', 'https://api.deepseek.com/', 'https://api.deepseek.com/v1']) {
      expect(classifyCodexConfigProfile(table(url), providerBaseUrls.codex)).toBe('deepseek')
    }
    for (const url of ['https://api.deepseek.com.evil.example', 'http://api.deepseek.com', 'https://api.deepseek.com:8443', 'https://x.api.deepseek.com']) {
      expect(classifyCodexConfigProfile(table(url), providerBaseUrls.codex)).toBe('official')
    }
    expect(providerAccountMode({ hasApiKey: true, matchesRelay: false, codexDeepSeek: true })).toBe('deepseek')
    expect(providerAccountMode({ hasApiKey: true, matchesRelay: false })).toBe('unknown')
  })
})
