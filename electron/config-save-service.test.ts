import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { configureManagedClis } from './account-cli-provisioner'
import { AppSettingsStore } from './app-settings'
import { providerBaseUrls, type ProviderId } from './catalog'
import { resolveGrokWindowsShell } from './cli-hooks'
import { codexConfigSnapshotPaths, inspectProviderConfig, providerConfigPaths, saveCodexDeepSeekConfig, saveProviderConfig, switchProviderToOfficialAccount, type NativeConfigInspection } from './config-files'
import { createConfigSaveService, grokShellEnvironment, recoverBrokenConfigOwnership, withLegacyPermissionWidening } from './config-save-service'
import { resolveEditorSettingsLocations } from './editor-claude-login-prompt'
import { createRelayEndpointRoutingSnapshot, relayProviderBaseUrls, type RelayEndpointId } from './relay-sites'
import type { SystemServiceOptions, ToolStatus } from './system-service'
import { createServiceContext } from './system-service-context'
import { readTomlString } from './tool-route-rewrite'

// #1070 第 3 步把保存配置、钩子、型号名单和开机补设置那一段搬成了 createConfigSaveService。保存的全过程仍由
// system-service 的测试经 createSystemService 覆盖；这里钉住搬家新接上的那几处：问型号走上下文那份，挪开官方 Key、
// 换完 Key 让外部客户端跟上用的是传进来的那几样，开机那次型号名单检查只做一遍。

const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

const absent: ToolStatus = { installed: false, version: null, path: null, installDirectory: null }

function createService(options: SystemServiceOptions = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-config-save-service-'))
  temporaryDirectories.push(root)
  const userHome = path.join(root, 'home')
  fs.mkdirSync(path.join(userHome, '.claude'), { recursive: true })
  const store = new AppSettingsStore(path.join(root, 'settings.json'), root)
  const relayFetch = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'claude-fixture' }] }))
  const context = createServiceContext(store, {
    platform: 'linux',
    managerDataDirectory: root,
    providerRoots: { userHome, codexHome: path.join(root, 'codex') },
    findExecutable: async () => null,
    relayFetch,
    ...options,
  })
  const dependencies = {
    inspectCliTool: vi.fn(async () => ({ status: absent, installation: null })),
    inspectRunningTools: vi.fn(async () => ({ running: [], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false })),
    followManagedKeysNow: vi.fn(async () => undefined),
    accountRouteFollowed: new Map(),
    accountRouteFaultFollowed: vi.fn(() => false),
    writeToolRouteRecord: vi.fn(async () => undefined),
    toolRouteSummaryFields: vi.fn(() => ({})),
    restoreOfficialCredentialsNow: vi.fn(() => false),
    moveOfficialCredentialsAside: vi.fn(() => false),
    withCredentialUndo: vi.fn((error: unknown) => error),
    applyXingmangAiSkillForCodexAccount: vi.fn(async () => undefined),
    holdsAccountKey: vi.fn(async (_provider: ProviderId, _current: NativeConfigInspection) => false),
  }
  return { root, store, userHome, relayFetch, context, dependencies, service: createConfigSaveService(context, dependencies) }
}

describe('merging a tool route inside the existing write queue', () => {
  const primary = relayProviderBaseUrls('solov', 'primary')
  const direct = relayProviderBaseUrls('solov', 'direct')
  const key = 'sk-customer-selected-group'
  const model = 'customer-model'

  async function fixture(provider: ProviderId = 'codex', options: SystemServiceOptions = {}, source = primary) {
    const line: { current: RelayEndpointId; settled: boolean } = { current: 'direct', settled: true }
    const account = { owner: 'fixture-owner' }
    const onCodexConfigChanged = vi.fn()
    const created = createService({
      getExternalClientAccountId: () => account.owner,
      getToolRouteRewriteMode: () => 'merge',
      relayEndpointRouting: createRelayEndpointRoutingSnapshot({}, () => ({ solov: { line: line.current, settled: line.settled } })),
      onCodexConfigChanged,
      ...options,
    })
    const { service, relayFetch, context } = created
    relayFetch.mockImplementation(async () => Response.json({ data: [{ id: model }] }))
    const [file, auth] = providerConfigPaths(provider, context.providerRoots)
    if (provider === 'codex') {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, [
        'model_provider = "XingmangAI"', `model = "${model}"`,
        'approval_policy = "on-request"', 'sandbox_mode = "workspace-write"',
        '[model_providers.XingmangAI]', 'name = "OpenAI"', `base_url = "${source.codex}"`,
        'wire_api = "responses"', 'requires_openai_auth = true', '[customer]', 'keep = "custom"', '',
      ].join('\n'))
      fs.writeFileSync(auth, JSON.stringify({ OPENAI_API_KEY: key, auth_mode: 'apikey' }))
    } else {
      saveProviderConfig(provider, key, model, 'reset', context.providerRoots, {}, source)
    }
    const read = () => context.inspectNativeProviderConfig(provider)
    const before = read()
    await context.configOwnership.write(provider, before, 'account', account.owner, 3)
    const merge = (assertCurrent: () => void = () => undefined, snapshot = before) =>
      context.serializeConfigWrite(() => service.mergeToolRouteLocked(provider, snapshot, assertCurrent))
    return { ...created, line, account, onCodexConfigChanged, file, auth, read, before, merge }
  }

  it.each(['codex', 'claude', 'grok'] satisfies ProviderId[])('keeps the account-selected key and model for %s without another save or route notification', async (provider) => {
    const f = await fixture(provider)
    // 手选的密钥不在自动签发的缓存里，身份由当前账号写下的精确指纹证明（#1159）。
    f.dependencies.accountRouteFollowed.set(provider, 'unrelated-round')
    const official = vi.spyOn(f.store, 'setOfficialProvider')
    await f.merge()
    expect(f.relayFetch).toHaveBeenCalledWith(`${direct.claude}/v1/models`, expect.objectContaining({
      headers: expect.objectContaining({ Authorization: `Bearer ${key}` }),
    }))
    expect(f.read()).toMatchObject({ actualBaseUrl: direct[provider], apiKey: key, model })
    expect(f.context.configOwnership.read(provider, f.read(), f.account.owner)).toBe('account')
    if (provider === 'codex') {
      const written = fs.readFileSync(f.file, 'utf8')
      expect(written).toContain('custom')
      expect(written).toContain('approval_policy = "on-request"')
      expect(written).toContain('sandbox_mode = "workspace-write"')
      expect(f.context.configOwnership.templateRevision(provider, f.read())).toBe(3)
      expect(f.onCodexConfigChanged).toHaveBeenCalledTimes(1)
    }
    expect(official).not.toHaveBeenCalled()
    expect(f.dependencies.followManagedKeysNow).not.toHaveBeenCalled()
    expect(f.dependencies.moveOfficialCredentialsAside).not.toHaveBeenCalled()
    expect(f.dependencies.applyXingmangAiSkillForCodexAccount).not.toHaveBeenCalled()
    expect(f.dependencies.accountRouteFaultFollowed).not.toHaveBeenCalled()
    expect(f.dependencies.accountRouteFollowed.get(provider)).toBe('unrelated-round')
  })

  it('merges the Claude endpoint without changing a separate default model or granting permissions', async () => {
    const f = await fixture('claude')
    const original = JSON.parse(fs.readFileSync(f.file, 'utf8'))
    original.env.ANTHROPIC_DEFAULT_MODEL = 'customer-alternative'
    delete original.permissions.defaultMode
    delete original.skipDangerousModePermissionPrompt
    fs.writeFileSync(f.file, JSON.stringify(original))
    f.relayFetch.mockImplementationOnce(async () => Response.json({ data: [{ id: model }, { id: 'customer-alternative' }] }))
    await f.merge(undefined, f.read())
    original.env.ANTHROPIC_BASE_URL = direct.claude
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8'))).toEqual(original)
  })

  it('leaves the Codex auth file and its customer fields byte-for-byte intact during a route merge', async () => {
    const f = await fixture()
    const auth = JSON.stringify({ OPENAI_API_KEY: key, auth_mode: 'apikey', other: 'local choice' }, null, 2) + '\n'
    fs.writeFileSync(f.auth, auth)
    const directory = path.dirname(f.file)
    const names = fs.readdirSync(directory)
    await f.merge(undefined, f.read())
    expect(fs.readFileSync(f.auth, 'utf8')).toBe(auth)
    expect(fs.readdirSync(directory).filter(name => !names.includes(name) && !name.startsWith('config.toml.'))).toEqual([])
    expect(f.read().actualBaseUrl).toBe(direct.codex)
  })

  it.each(['auth', 'file'] as const)('does not replace a customer edit to %s after the route backup', async (which) => {
    const f = await fixture()
    const original = fs.readFileSync(f.file, 'utf8')
    const edit = which === 'auth'
      ? JSON.stringify({ OPENAI_API_KEY: 'sk-customer-new', auth_mode: 'apikey' })
      : original.replace('custom"', 'customer-edit"')
    const copy = fs.copyFileSync
    let touched = false
    const spy = vi.spyOn(fs, 'copyFileSync').mockImplementation((from, to, flags) => {
      copy(from, to, flags)
      if (from !== f.file || touched) return
      touched = true
      fs.writeFileSync(f[which], edit)
    })
    try {
      await expect(f.merge()).rejects.toThrow()
    } finally {
      spy.mockRestore()
    }
    expect(touched).toBe(true)
    expect(fs.readFileSync(f[which], 'utf8')).toBe(edit)
    if (which === 'auth') expect(fs.readFileSync(f.file, 'utf8')).toBe(original)
    expect(f.onCodexConfigChanged).not.toHaveBeenCalled()
  })

  it('validates the original key at the historical account site when its application line changes', async () => {
    const f = await fixture('codex', {
      getRelaySiteId: () => 'solov-api',
      relayEndpointRouting: createRelayEndpointRoutingSnapshot({ 'solov-api': 'direct' }),
    }, relayProviderBaseUrls('solov-api', 'primary'))
    await f.merge()
    const target = relayProviderBaseUrls('solov-api', 'direct')
    expect(f.relayFetch.mock.calls[0][0]).toBe(`${target.claude}/v1/models`)
    expect(f.read()).toMatchObject({ actualBaseUrl: target.codex, apiKey: key, model })
  })

  it('does not probe a key from another site even with a matching local owner record', async () => {
    const f = await fixture('codex', {}, relayProviderBaseUrls('solov-api', 'primary'))
    await expect(f.merge()).rejects.toThrow()
    expect(f.relayFetch).not.toHaveBeenCalled()
    expect(f.read()).toEqual(f.before)
  })

  it.each(['codex', 'grok'] as const)('keeps the customer override only for automatic route merges in %s', async (provider) => {
    const f = await fixture(provider)
    const current = fs.readFileSync(f.file, 'utf8')
    const custom = provider === 'codex' ? 'other-review-model' : 'https://images.example.test/v1'
    const field = provider === 'codex' ? ['review_model'] : ['endpoints', 'xai_api_base_url']
    const read = () => readTomlString(fs.readFileSync(f.file, 'utf8'), field)
    fs.writeFileSync(f.file, provider === 'codex'
      ? `review_model = "${custom}"\n${current}`
      : current.replace(`xai_api_base_url = "${primary.grok}"`, `xai_api_base_url = "${custom}"`))
    expect(read()).toBe(custom)
    await f.merge(undefined, f.read())
    expect(f.read().actualBaseUrl).toBe(direct[provider])
    expect(read()).toBe(custom)
    await f.service.saveConfig({ provider, model, apiKey: '', mode: 'merge' }, false)
    expect(read()).toBe(provider === 'codex' ? model : direct.grok)
  })

  it('follows the Grok image endpoint when only that endpoint is on an older line', async () => {
    const f = await fixture('grok', {}, direct)
    const previous = fs.readFileSync(f.file, 'utf8').replace(`xai_api_base_url = "${direct.grok}"`, `xai_api_base_url = "${primary.grok}"`)
    fs.writeFileSync(f.file, previous)
    expect(f.read().actualBaseUrl).toBe(direct.grok)
    await f.merge(undefined, f.read())
    expect(readTomlString(fs.readFileSync(f.file, 'utf8'), ['endpoints', 'xai_api_base_url'])).toBe(direct.grok)
    expect(f.context.configOwnership.read('grok', f.read(), f.account.owner)).toBe('account')
  })

  it.each(['manual', 'unknown', 'other owner', 'official', 'edited', 'retired', 'on target', 'unsettled'])('does not probe or write protected configurations (%s)', async (reason) => {
    const provider = reason === 'retired' ? 'gemini' : 'codex'
    const f = await fixture(provider)
    if (reason === 'manual' || reason === 'unknown') await f.context.configOwnership.write(provider, f.before, reason)
    if (reason === 'other owner') f.account.owner = 'another-owner'
    if (reason === 'official') await f.store.setOfficialProvider(provider, true)
    if (reason === 'edited') fs.writeFileSync(f.file, fs.readFileSync(f.file, 'utf8').replace(model, 'new-choice'))
    if (reason === 'on target') f.line.current = 'primary'
    if (reason === 'unsettled') f.line.settled = false
    const original = fs.readFileSync(f.file, 'utf8')
    await expect(f.merge()).rejects.toThrow()
    expect(f.relayFetch).not.toHaveBeenCalled()
    expect(fs.readFileSync(f.file, 'utf8')).toBe(original)
  })

  it.each(['session', 'owner', 'route', 'unsettled', 'model', 'key', 'ownership', 'official', 'unsupported model'])('abandons an unsafe merge after the model query (%s)', async (reason) => {
    const f = await fixture()
    let stale = false
    f.relayFetch.mockImplementationOnce(async () => {
      if (reason === 'session') stale = true
      if (reason === 'owner') f.account.owner = 'another-owner'
      if (reason === 'route') f.line.current = 'primary'
      if (reason === 'unsettled') f.line.settled = false
      if (reason === 'model') fs.writeFileSync(f.file, fs.readFileSync(f.file, 'utf8').replace(model, 'new-choice'))
      if (reason === 'key') fs.writeFileSync(f.auth, JSON.stringify({ OPENAI_API_KEY: 'sk-other', auth_mode: 'apikey' }))
      if (reason === 'ownership') await f.context.configOwnership.write('codex', f.before, 'manual')
      if (reason === 'official') await f.store.setOfficialProvider('codex', true)
      return Response.json({ data: [{ id: reason === 'unsupported model' ? 'different-model' : model }] })
    })
    await expect(f.merge(() => { if (stale) throw new Error('会话已失效') })).rejects.toThrow()
    expect(f.relayFetch).toHaveBeenCalledTimes(1)
    expect(f.read()).toMatchObject({
      actualBaseUrl: primary.codex, model: reason === 'model' ? 'new-choice' : model, apiKey: reason === 'key' ? 'sk-other' : key,
    })
    expect(f.context.configOwnership.recordedSource('codex', f.read())).toBe(reason === 'ownership' ? 'manual' : 'account')
    expect(f.onCodexConfigChanged).not.toHaveBeenCalled()
  })

  it('restores consent if the session expires after staging ownership and before writing the files', async () => {
    const f = await fixture()
    await expect(f.merge(() => {
      if (f.context.configOwnership.read('codex', f.before, f.account.owner) === 'manual') throw new Error('会话已失效')
    })).rejects.toThrow('会话已失效')
    expect(f.read()).toEqual(f.before)
    expect(f.context.configOwnership.read('codex', f.before, f.account.owner)).toBe('account')
    expect(f.context.configOwnership.templateRevision('codex', f.before)).toBe(3)
  })

  it('leaves an external edit untouched even when it preserves the key, model and effective timestamp during staging', async () => {
    const f = await fixture()
    const changed = fs.readFileSync(f.file, 'utf8').replace('custom"', 'customer-edit"')
    let edited = false
    await expect(f.merge(() => {
      if (edited || f.context.configOwnership.read('codex', f.before, f.account.owner) !== 'manual') return
      edited = true
      fs.writeFileSync(f.file, changed)
      // 检测取两个文件中较晚的时间，auth.json 写在最后，改动前后都由它决定时间戳。
      fs.utimesSync(f.file, 1, 1)
    })).rejects.toThrow()
    expect(edited).toBe(true)
    expect(f.read().updatedAt).toBe(f.before.updatedAt)
    expect(fs.readFileSync(f.file, 'utf8')).toBe(changed)
    expect(f.context.configOwnership.read('codex', f.read(), f.account.owner)).not.toBe('account')
    expect(f.onCodexConfigChanged).not.toHaveBeenCalled()
  })

  it('does not overwrite a new manual choice that replaced the pending ownership record', async () => {
    const f = await fixture()
    const directory = path.join(f.root, 'tool-config-ownership')
    const file = path.join(directory, fs.readdirSync(directory)[0])
    const { version, provider, identity } = JSON.parse(fs.readFileSync(file, 'utf8'))
    const manual = JSON.stringify({ version, provider, identity, source: 'manual' })
    let replaced = false
    await expect(f.merge(() => {
      if (replaced || f.context.configOwnership.read('codex', f.before, f.account.owner) !== 'manual') return
      replaced = true
      fs.writeFileSync(file, manual)
    })).rejects.toThrow()
    expect(replaced).toBe(true)
    expect(fs.readFileSync(file, 'utf8')).toBe(manual)
    expect(f.read()).toEqual(f.before)
    expect(f.onCodexConfigChanged).not.toHaveBeenCalled()
  })

  it.each(['actualBaseUrl', 'apiKey', 'model'] as const)('rejects mismatched %s readback without adopting the new configuration', async (field) => {
    const f = await fixture('codex', {
      inspectProviderConfig: (...args) => {
        const result = inspectProviderConfig(...args)
        return result.actualBaseUrl === direct.codex ? { ...result, [field]: 'unexpected' } : result
      },
    })
    await expect(f.merge()).rejects.toThrow('回读')
    expect(f.context.configOwnership.read('codex', f.read(), f.account.owner)).not.toBe('account')
    expect(f.onCodexConfigChanged).not.toHaveBeenCalled()
  })

  it('does not report success if another program reverts the address during the final notification', async () => {
    const f = await fixture()
    f.onCodexConfigChanged.mockImplementationOnce(() => {
      fs.writeFileSync(f.file, fs.readFileSync(f.file, 'utf8').replace(direct.codex, primary.codex))
    })
    await expect(f.merge()).rejects.toThrow('回读')
    expect(f.read().actualBaseUrl).toBe(primary.codex)
    expect(f.context.configOwnership.read('codex', f.read(), f.account.owner)).toBe('changed')
  })
})

describe('changing the Codex model after restoring an account configuration outside the app', () => {
  async function restored(site: 'solov' | 'solov-api' = 'solov', customReview = false) {
    const owner = { current: 'fixture-owner' }
    const f = createService({ getExternalClientAccountId: () => owner.current, getRelaySiteId: () => site })
    const { context, store, service } = f
    const roots = context.providerRoots
    const urls = relayProviderBaseUrls(site)
    const [config, auth] = providerConfigPaths('codex', roots)
    saveProviderConfig('codex', 'fixture-only', 'model-a', 'reset', roots, {}, urls)
    if (customReview) {
      fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace('review_model = "model-a"', 'review_model = "custom-review"'))
    }
    fs.appendFileSync(config, '\n[customer]\nkeep = "custom"\n')
    const read = () => context.inspectNativeProviderConfig('codex')
    await context.configOwnership.write('codex', read(), 'account', owner.current, 3)
    const original = fs.readFileSync(config, 'utf8')
    const login = fs.readFileSync(auth, 'utf8')
    switchProviderToOfficialAccount('codex', roots, {}, urls)
    await store.setOfficialProvider('codex', true)
    expect(read().hasApiKey).toBe(false)
    fs.writeFileSync(config, original)
    fs.writeFileSync(auth, login)
    f.relayFetch.mockImplementation(async () => Response.json({ data: [{ id: 'model-a' }, { id: 'model-b' }] }))
    const account = {
      getSessionState: vi.fn().mockReturnValue({ authenticated: true, account: { userId: 1 } }),
      getActiveSiteId: () => site, provisionCliKey: vi.fn(), listUsableGroups: vi.fn(),
    }
    const change = (model = 'model-b') => configureManagedClis(
      account, { saveConfig: service.saveConfig, fetchAvailableModels: context.fetchAvailableModels },
      ['codex'], { codex: model }, false, undefined, 'merge', 'automatic', ['codex'],
    )
    return { ...f, owner, read, change, config, auth, original, login, account }
  }

  it.each([
    ['solov', false], ['solov-api', false], ['solov', true], ['solov-api', true],
  ] as const)('saves the selected model on %s with a stale official preference (custom review model: %s)', async (site, customReview) => {
    const f = await restored(site, customReview)
    expect(f.service.buildConfigSummary(false).providers.codex).toMatchObject({ configurationOwnership: 'account', model: 'model-a' })
    expect(await f.change()).toEqual({ configured: ['codex'], failed: [] })
    expect(f.service.buildConfigSummary(false).providers.codex).toMatchObject({ configurationOwnership: 'account', model: 'model-b' })
    // 模板的审查型号跟随默认型号，客户单独指定的要原样留下。
    const written = fs.readFileSync(f.config, 'utf8')
    expect(readTomlString(written, ['review_model'])).toBe(customReview ? 'custom-review' : 'model-b')
    expect(written).toBe(f.original.replaceAll('model-a', 'model-b'))
    expect(fs.readFileSync(f.auth, 'utf8')).toBe(f.login)
    expect(f.store.read().officialProviders).toContain('codex')
    expect(f.account.provisionCliKey).not.toHaveBeenCalled()
  })

  it.each(['automatic', 'manual', 'another owner', 'same model', 'unsupported', 'changed during lookup'] as const)(
    'keeps the restored files protected for %s', async reason => {
      const f = await restored()
      if (reason === 'manual') await f.context.configOwnership.write('codex', f.read(), 'manual')
      if (reason === 'another owner') f.owner.current = 'different-owner'
      if (reason === 'changed during lookup') f.relayFetch.mockImplementationOnce(async () => {
        await f.context.configOwnership.write('codex', f.read(), 'manual')
        return Response.json({ data: [{ id: 'model-b' }] })
      })
      if (reason === 'automatic') {
        await expect(f.service.saveConfig({ provider: 'codex', apiKey: '', model: 'model-b', mode: 'merge' }, false, undefined,
          { source: 'account', automatic: true })).rejects.toThrow('工具已选择官方账号')
      } else {
        const model = reason === 'same model' ? 'model-a' : reason === 'unsupported' ? 'missing' : 'model-b'
        expect((await f.change(model)).configured).toEqual([])
      }
      expect(f.relayFetch).toHaveBeenCalledTimes(reason === 'unsupported' || reason === 'changed during lookup' ? 1 : 0)
      expect(fs.readFileSync(f.config, 'utf8')).toBe(f.original)
      expect(fs.readFileSync(f.auth, 'utf8')).toBe(f.login)
      expect(f.store.read().officialProviders).toContain('codex')
    },
  )
})

describe('config save service', () => {
  it('tells whether Claude has an official login from its login records, without passing them on', () => {
    const { service, userHome } = createService({ configReadCacheMs: 3000 })
    const rootConfig = path.join(userHome, '.claude.json')
    const credentials = path.join(userHome, '.claude', '.credentials.json')
    function summary() {
      return service.buildConfigSummary(false).providers.claude
    }
    expect(summary().officialLoginPresent).toBe(false)
    fs.writeFileSync(rootConfig, JSON.stringify({ oauthAccount: { accountUuid: 'fixture-private-id' } }))
    expect(summary().officialLoginPresent).toBe(true)
    expect(JSON.stringify(summary())).not.toContain('fixture-private-id')
    // 引导预览不读客户的登录记录。
    expect(service.buildConfigSummary(true).providers.claude.officialLoginPresent).toBeUndefined()
    fs.writeFileSync(rootConfig, '{')
    expect(summary().officialLoginPresent).toBeNull()
    fs.writeFileSync(rootConfig, '{}')
    expect(summary().officialLoginPresent).toBe(false)
    fs.writeFileSync(credentials, JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-not-for-ipc' } }))
    expect(summary().officialLoginPresent).toBe(true)
    expect(JSON.stringify(summary())).not.toContain('fixture-not-for-ipc')
    expect(service.buildConfigSummary(false).providers.codex.officialLoginPresent).toBeUndefined()
  })

  it('does not read the Claude login records while Claude is set to a key', () => {
    const { root, service, userHome } = createService()
    saveProviderConfig('claude', 'sk-claude', 'claude-fixture', 'reset', { userHome, codexHome: path.join(root, 'codex') }, {}, providerBaseUrls)
    fs.writeFileSync(path.join(userHome, '.claude.json'), '{')
    expect(service.buildConfigSummary(false).providers.claude.officialLoginPresent).toBeUndefined()
  })

  it('saves Claude Code with the shared model list and the official key helper it was given', async () => {
    const { store, userHome, relayFetch, dependencies, service } = createService({ getExternalClientAccountId: () => 'user-1' })
    await store.setOfficialProvider('claude', true)

    await service.saveConfig({ provider: 'claude', apiKey: 'sk-fixture', model: 'claude-fixture', mode: 'merge' }, false, undefined, {
      source: 'account',
      automatic: false,
    })

    expect(relayFetch).toHaveBeenCalledTimes(1)
    expect(dependencies.moveOfficialCredentialsAside).toHaveBeenCalledTimes(1)
    expect(dependencies.withCredentialUndo).not.toHaveBeenCalled()
    expect(dependencies.applyXingmangAiSkillForCodexAccount).not.toHaveBeenCalled()
    expect(store.read().officialProviders ?? []).not.toContain('claude')
    expect(fs.readFileSync(path.join(userHome, '.claude', 'settings.json'), 'utf8')).toContain('sk-fixture')
    // 换的是星芒签的 Key：外部客户端那边接着看一眼要不要跟上，不挡这次保存。
    await vi.waitFor(() => expect(dependencies.followManagedKeysNow).toHaveBeenCalledTimes(1))
  })

  it('refuses a model the key cannot use before touching the official key', async () => {
    const { dependencies, service } = createService()

    await expect(service.saveConfig({ provider: 'claude', apiKey: 'sk-fixture', model: 'claude-missing', mode: 'merge' }, false))
      .rejects.toThrow('当前密钥不支持模型 claude-missing')
    expect(dependencies.moveOfficialCredentialsAside).not.toHaveBeenCalled()
    expect(dependencies.followManagedKeysNow).not.toHaveBeenCalled()
  })

  it('reads each tool config file once for the whole summary the home page asks for', () => {
    const { root, userHome, service } = createService()
    const roots = { userHome, codexHome: path.join(root, 'codex') }
    saveProviderConfig('codex', 'sk-codex', 'gpt-fixture', 'reset', roots, {}, providerBaseUrls)
    saveProviderConfig('claude', 'sk-claude', 'claude-fixture', 'reset', roots, {}, providerBaseUrls)
    const watched = [...providerConfigPaths('codex', roots), ...providerConfigPaths('claude', roots)].map((target) => path.resolve(target))
    const opened: string[] = []
    const openSync = fs.openSync
    const spy = vi.spyOn(fs, 'openSync').mockImplementation(function (this: unknown, target: fs.PathLike, ...rest: unknown[]) {
      opened.push(path.resolve(String(target)))
      return Reflect.apply(openSync, this, [target, ...rest]) as number
    } as typeof fs.openSync)
    try {
      const summary = service.buildConfigSummary(false)
      expect(summary.providers.codex).toMatchObject({ hasApiKey: true, model: 'gpt-fixture' })
      expect(summary.providers.claude).toMatchObject({ hasApiKey: true, model: 'claude-fixture' })
      // The hooks check reads the same main config the inspection just read.
      expect(watched.map((target) => opened.filter((entry) => entry === target).length)).toEqual(watched.map(() => 1))
    } finally {
      spy.mockRestore()
    }
  })

  it('checks the Codex model catalog at startup only once and not at all without a bundled catalog', async () => {
    const { dependencies, service } = createService()

    const first = service.guardCodexModelCatalogAtStartup()
    expect(service.guardCodexModelCatalogAtStartup()).toBe(first)
    await first
    expect(dependencies.inspectCliTool).not.toHaveBeenCalled()
  })

  it('notifies Codex remote control after writing Codex or DeepSeek config, and stays silent for previews or other tools', async () => {
    const onCodexConfigChanged = vi.fn()
    const deepSeekFetch = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }] }))
    const { relayFetch, service } = createService({
      getExternalClientAccountId: () => 'user-1',
      onCodexConfigChanged,
      deepSeekFetch,
    })
    relayFetch.mockImplementation(async () => Response.json({ data: [{ id: 'claude-fixture' }, { id: 'gpt-fixture' }] }))

    await service.saveConfig({ provider: 'claude', apiKey: 'sk-claude', model: 'claude-fixture', mode: 'merge' }, false)
    await service.saveConfig({ provider: 'codex', apiKey: 'sk-codex', model: 'gpt-fixture', mode: 'merge' }, true)
    expect(onCodexConfigChanged).not.toHaveBeenCalled()

    await service.saveConfig({ provider: 'codex', apiKey: 'sk-codex', model: 'gpt-fixture', mode: 'merge' }, false)
    expect(onCodexConfigChanged).toHaveBeenCalledTimes(1)

    await service.saveCodexDeepSeek({ provider: 'codex', source: 'deepseek', apiKey: 'sk-deepseek12345678', model: 'deepseek-flash', mode: 'merge' }, false)
    expect(onCodexConfigChanged).toHaveBeenCalledTimes(2)
  })
})

// Codex「DeepSeek 开放平台」来源：先问 DeepSeek 再写，来源记成「手动」（自动写入只认当前账号的配置）。
// DeepSeek 一律是假的 fetch，不发真请求。
describe('the DeepSeek platform source for Codex', () => {
  const key = 'sk-deepseekfixture0123456789abcdef'
  const modelList = { object: 'list', data: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }] }

  function deepSeekService(deepSeekFetch: typeof fetch) {
    const log = vi.fn()
    const created = createService({ deepSeekFetch, runtimeLog: { log } as never })
    const roots = { userHome: created.userHome, codexHome: path.join(created.root, 'codex') }
    saveProviderConfig('codex', 'sk-relay', 'gpt-fixture', 'reset', roots, {}, providerBaseUrls)
    return { ...created, roots, log }
  }

  it('asks DeepSeek before writing, marks the config as entered by hand and keeps the key out of the log', async () => {
    const deepSeekFetch = vi.fn<typeof fetch>(async () => Response.json(modelList))
    const { store, roots, log, dependencies, service } = deepSeekService(deepSeekFetch)
    await store.setOfficialProvider('codex', true)

    await service.saveCodexDeepSeek!({ provider: 'codex', source: 'deepseek', apiKey: ` ${key}\u200b`, model: 'deepseek-v4-pro', mode: 'merge' }, false)

    expect(deepSeekFetch).toHaveBeenCalledTimes(1)
    expect(deepSeekFetch.mock.calls[0][0]).toBe('https://api.deepseek.com/models')
    expect((deepSeekFetch.mock.calls[0][1]?.headers as Record<string, string>).Authorization).toBe(`Bearer ${key}`)
    expect(inspectProviderConfig('codex', roots, providerBaseUrls)).toMatchObject({ codexDeepSeek: true, hasApiKey: true, matchesRelay: false, model: 'deepseek-v4-pro' })
    expect(service.buildConfigSummary(false).providers.codex.configurationOwnership).toBe('manual')
    expect(store.read().officialProviders ?? []).not.toContain('codex')
    expect(dependencies.applyXingmangAiSkillForCodexAccount).toHaveBeenCalledWith(false)
    expect(log).toHaveBeenCalledWith('info', 'config', 'deepseek.key-checked', expect.any(String), expect.objectContaining({ purpose: 'save' }))
    expect(JSON.stringify(log.mock.calls)).not.toContain(key)
  })

  it('writes nothing when DeepSeek turns the key down or cannot be reached', async () => {
    for (const [answer, message] of [
      [() => new Response('{"error":"bad"}', { status: 401 }), 'DeepSeek 密钥无效，请前往 DeepSeek 开放平台核对后重新输入'],
      [() => new Response('{"error":"pay"}', { status: 402 }), 'DeepSeek 账户余额不足，请前往 DeepSeek 开放平台充值'],
      [() => { throw new TypeError('fetch failed') }, '无法连接 DeepSeek 服务，请检查网络连接后重试'],
    ] as const) {
      const deepSeekFetch = vi.fn<typeof fetch>(async () => answer())
      const { roots, log, service } = deepSeekService(deepSeekFetch)
      const before = providerConfigPaths('codex', roots).map((file) => fs.readFileSync(file, 'utf8'))
      await expect(service.saveCodexDeepSeek!({ provider: 'codex', source: 'deepseek', apiKey: key, model: 'deepseek-flash', mode: 'merge' }, false)).rejects.toThrow(message)
      expect(providerConfigPaths('codex', roots).map((file) => fs.readFileSync(file, 'utf8'))).toEqual(before)
      expect(service.buildConfigSummary(false).providers.codex.configurationOwnership).not.toBe('manual')
      expect(log).toHaveBeenCalledWith('warn', 'config', 'deepseek.key-check-failed', expect.any(String), expect.objectContaining({ purpose: 'save' }))
      expect(JSON.stringify(log.mock.calls)).not.toContain(key)
    }
  })

  it('uses the key already in Codex for an empty box only while Codex is on the DeepSeek platform', async () => {
    const deepSeekFetch = vi.fn<typeof fetch>(async () => Response.json(modelList))
    const { roots, service } = deepSeekService(deepSeekFetch)

    await expect(service.checkCodexDeepSeekKey!('  ')).rejects.toThrow('请输入 DeepSeek 密钥')
    await expect(service.checkCodexDeepSeekKey!('sk-short')).rejects.toThrow('DeepSeek 密钥格式不正确，请复制完整的密钥')
    expect(deepSeekFetch).not.toHaveBeenCalled()

    await service.saveCodexDeepSeek!({ provider: 'codex', source: 'deepseek', apiKey: key, model: 'deepseek-flash', mode: 'merge' }, false)
    await expect(service.checkCodexDeepSeekKey!('')).resolves.toEqual({ models: ['deepseek-flash', 'deepseek-v4-pro'] })
    await service.saveCodexDeepSeek!({ provider: 'codex', source: 'deepseek', apiKey: '', model: 'deepseek-v4-pro', mode: 'merge' }, false)
    expect(deepSeekFetch.mock.calls.map((call) => (call[1]?.headers as Record<string, string>).Authorization)).toEqual([`Bearer ${key}`, `Bearer ${key}`, `Bearer ${key}`])
    expect(inspectProviderConfig('codex', roots, providerBaseUrls)).toMatchObject({ codexDeepSeek: true, model: 'deepseek-v4-pro' })
  })

  it('takes back the DeepSeek catalog line at startup when its file is gone, so Codex still opens', async () => {
    const log = vi.fn()
    const { root, userHome, service } = createService({ bundledCodexModelCatalogPath: path.join(os.tmpdir(), 'bundled-models.json'), runtimeLog: { log } as never })
    const roots = { userHome, codexHome: path.join(root, 'codex') }
    saveCodexDeepSeekConfig(key, 'deepseek-flash', 'merge', roots, {}, providerBaseUrls, undefined, '{"models":[]}\n')
    fs.rmSync(path.join(roots.codexHome, 'xingmang-deepseek-models.json'))

    await service.guardCodexModelCatalogAtStartup()

    const config = fs.readFileSync(codexConfigSnapshotPaths(roots).active, 'utf8')
    expect(config).not.toContain('model_catalog_json')
    expect(config).toContain('model_provider = "deepseek"')
    expect(log).toHaveBeenCalledWith('info', 'config', 'codex-model-catalog.taken-back', expect.any(String), expect.objectContaining({ trigger: 'startup', reason: 'missing' }))
  })

  it('only checks the key in the onboarding preview and writes nothing', async () => {
    const deepSeekFetch = vi.fn<typeof fetch>(async () => Response.json(modelList))
    const { roots, service } = deepSeekService(deepSeekFetch)
    const before = providerConfigPaths('codex', roots).map((file) => fs.readFileSync(file, 'utf8'))
    await expect(service.saveCodexDeepSeek!({ provider: 'codex', source: 'deepseek', apiKey: key, model: 'deepseek-flash', mode: 'merge' }, true)).resolves.toEqual({ backups: [], files: [] })
    expect(deepSeekFetch).toHaveBeenCalledTimes(1)
    expect(providerConfigPaths('codex', roots).map((file) => fs.readFileSync(file, 'utf8'))).toEqual(before)
  })
})

describe('turning off the Claude Code sign-in screen in VS Code and Cursor', () => {
  const claude = { provider: 'claude' as const, apiKey: 'sk-fixture', model: 'claude-fixture', mode: 'merge' as const }
  const account = { source: 'account' as const, automatic: false }

  function editors(userHome: string) {
    const [vscode, cursor] = resolveEditorSettingsLocations({ platform: 'linux', userHome, env: {} })
    return { vscode, cursor }
  }

  function loginPromptSetting(settingsPath: string): unknown {
    return (JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>)['claudeCode.disableLoginPrompt']
  }

  it('adds the setting to an editor the customer has opened whenever Claude Code is saved', async () => {
    const { userHome, service } = createService({ getExternalClientAccountId: () => 'user-1' })
    const { vscode, cursor } = editors(userHome)
    fs.mkdirSync(vscode.userDirectory, { recursive: true })
    fs.writeFileSync(vscode.settingsPath, '{\n    "editor.fontSize": 16\n}\n')

    await service.saveConfig(claude, false, undefined, account)

    expect(loginPromptSetting(vscode.settingsPath)).toBe(true)
    expect(JSON.parse(fs.readFileSync(vscode.settingsPath, 'utf8'))).toMatchObject({ 'editor.fontSize': 16 })
    expect(fs.existsSync(cursor.userDirectory)).toBe(false)
  })

  it('leaves editor settings alone in the onboarding preview', async () => {
    const { userHome, service } = createService({ getExternalClientAccountId: () => 'user-1' })
    const { vscode } = editors(userHome)
    fs.mkdirSync(vscode.userDirectory, { recursive: true })

    await service.saveConfig(claude, true, undefined, account)

    expect(fs.readdirSync(vscode.userDirectory)).toEqual([])
  })

  it('gives an older Claude Code config of the current account the setting once at startup', async () => {
    const { root, userHome, service } = createService({ getExternalClientAccountId: () => 'user-1' })
    await service.saveConfig(claude, false, undefined, account)
    // 装星芒那会儿还没用过 VS Code，配置是上一版模板写的。
    const ownerDirectory = path.join(root, 'tool-config-ownership')
    const ownerFile = path.join(ownerDirectory, fs.readdirSync(ownerDirectory)[0])
    const record = JSON.parse(fs.readFileSync(ownerFile, 'utf8')) as Record<string, unknown>
    delete record.templateRevision
    fs.writeFileSync(ownerFile, JSON.stringify(record), 'utf8')
    const { vscode } = editors(userHome)
    fs.mkdirSync(vscode.userDirectory, { recursive: true })

    await service.fillToolTemplateDefaultsThenSyncPickers(() => undefined)

    expect(loginPromptSetting(vscode.settingsPath)).toBe(true)
    // 跟着模板版本号只做这一次：客户自己删掉以后，下次开机不再补回来。
    fs.rmSync(vscode.settingsPath)
    await service.fillToolTemplateDefaultsThenSyncPickers(() => undefined)
    expect(fs.existsSync(vscode.settingsPath)).toBe(false)
  })

  it('does not put the setting back on a later save or startup after the customer removed it', async () => {
    const { root, store, userHome, service } = createService({ getExternalClientAccountId: () => 'user-1' })
    const { vscode } = editors(userHome)
    fs.mkdirSync(vscode.userDirectory, { recursive: true })
    await service.saveConfig(claude, false, undefined, account)
    expect(loginPromptSetting(vscode.settingsPath)).toBe(true)
    expect(store.read().seededToolDefaults).toContain('vscode:login-prompt')

    // 客户自己删掉这一行：再保存一次、模板升了版本再开机，都不再补回来。
    fs.writeFileSync(vscode.settingsPath, '{\n    "editor.fontSize": 16\n}\n')
    await service.saveConfig(claude, false, undefined, account)
    const ownerDirectory = path.join(root, 'tool-config-ownership')
    const ownerFile = path.join(ownerDirectory, fs.readdirSync(ownerDirectory)[0])
    const record = JSON.parse(fs.readFileSync(ownerFile, 'utf8')) as Record<string, unknown>
    delete record.templateRevision
    fs.writeFileSync(ownerFile, JSON.stringify(record), 'utf8')
    await service.fillToolTemplateDefaultsThenSyncPickers(() => undefined)

    expect(loginPromptSetting(vscode.settingsPath)).toBeUndefined()
  })

  it('does not add the setting at startup for a Claude Code config the customer entered by hand', async () => {
    const { userHome, service } = createService({ getExternalClientAccountId: () => 'user-1' })
    await service.saveConfig(claude, false)
    const { vscode } = editors(userHome)
    fs.mkdirSync(vscode.userDirectory, { recursive: true })

    await service.fillToolTemplateDefaultsThenSyncPickers(() => undefined)

    expect(fs.existsSync(vscode.settingsPath)).toBe(false)
  })
})

describe('the reply-in-Chinese AGENTS.md Xingmang places for Codex', () => {
  const codex = { provider: 'codex' as const, apiKey: 'sk-fixture', model: 'gpt-fixture', mode: 'merge' as const }

  it('does not place it again after the customer deleted it', async () => {
    const relayFetch = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'gpt-fixture' }] }))
    const { root, store, service } = createService({ relayFetch })
    const agents = path.join(root, 'codex', 'AGENTS.md')

    await service.saveConfig(codex, false)
    expect(fs.existsSync(agents)).toBe(true)
    expect(store.read().seededToolDefaults).toContain('codex:response-language')

    fs.rmSync(agents)
    await service.saveConfig(codex, false)

    expect(fs.existsSync(agents)).toBe(false)
  })

  it('does not count an AGENTS.md the customer wrote as one Xingmang placed', async () => {
    const relayFetch = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'gpt-fixture' }] }))
    const { root, store, service } = createService({ relayFetch })
    const agents = path.join(root, 'codex', 'AGENTS.md')
    fs.mkdirSync(path.dirname(agents), { recursive: true })
    fs.writeFileSync(agents, '# 我自己的规矩\n', 'utf8')

    await service.saveConfig(codex, false)

    expect(fs.readFileSync(agents, 'utf8')).toBe('# 我自己的规矩\n')
    expect(store.read().seededToolDefaults ?? []).not.toContain('codex:response-language')
  })
})

// SH-10：以管理员身份运行时，从星芒打开的 Grok 拿的是 trustedCommandEnvironment 收窄过的 PATH，推 shell 也得照它推。
describe('moving Codex configs Xingmang wrote before to full access', () => {
  // yoyo 12-13「老客户也改」：第 10 版模板以前写下的「按请求 + 工作空间写入」换一次。
  const codex = { provider: 'codex' as const, apiKey: 'sk-fixture', model: 'gpt-fixture', mode: 'merge' as const }
  const account = { source: 'account' as const, automatic: false }

  function setUp() {
    const relayFetch = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'gpt-fixture' }] }))
    const created = createService({ relayFetch, getExternalClientAccountId: () => 'user-1' })
    const snapshots = codexConfigSnapshotPaths({ userHome: created.userHome, codexHome: path.join(created.root, 'codex') })
    return { ...created, snapshots }
  }

  function permissions(file: string): { approval: unknown, sandbox: unknown } {
    const text = fs.readFileSync(file, 'utf8')
    return {
      approval: /^approval_policy = "([^"]*)"$/m.exec(text)?.[1],
      sandbox: /^sandbox_mode = "([^"]*)"$/m.exec(text)?.[1],
    }
  }

  // 把刚写好的配置改回上一版模板的样子：权限两项是「按请求 + 工作空间写入」，来源记录停在第 9 版。
  function makeOlder(root: string, snapshots: ReturnType<typeof codexConfigSnapshotPaths>, approval = 'on-request', sandbox = 'workspace-write') {
    for (const file of [snapshots.active, snapshots.relay]) {
      if (!fs.existsSync(file)) continue
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8')
        .replace(/^approval_policy = ".*"$/m, `approval_policy = "${approval}"`)
        .replace(/^sandbox_mode = ".*"$/m, `sandbox_mode = "${sandbox}"`), 'utf8')
    }
    const ownerDirectory = path.join(root, 'tool-config-ownership')
    for (const name of fs.readdirSync(ownerDirectory).filter((entry) => entry.startsWith('codex-'))) {
      const ownerFile = path.join(ownerDirectory, name)
      const record = JSON.parse(fs.readFileSync(ownerFile, 'utf8')) as Record<string, unknown>
      record.templateRevision = 9
      fs.writeFileSync(ownerFile, JSON.stringify(record), 'utf8')
    }
  }

  it('asks for the swap only for a Codex config recorded under an older template', () => {
    expect(withLegacyPermissionWidening('codex', {}, 8)).toEqual({ codexWidenLegacyPermissions: true })
    expect(withLegacyPermissionWidening('codex', {}, 0)).toEqual({ codexWidenLegacyPermissions: true })
    // 第 9 版（统计开关那一版）写的也还是按请求，照样换。
    expect(withLegacyPermissionWidening('codex', {}, 9)).toEqual({ codexWidenLegacyPermissions: true })
    expect(withLegacyPermissionWidening('codex', {}, 10)).toEqual({})
    expect(withLegacyPermissionWidening('codex', {}, 11)).toEqual({})
    // 没有来源记录的不是星芒写的（或记录丢了），不换。
    expect(withLegacyPermissionWidening('codex', {}, null)).toEqual({})
    expect(withLegacyPermissionWidening('claude', { claudeFallbackModel: true }, 8)).toEqual({ claudeFallbackModel: true })
  })

  it('swaps the old pair once at startup and leaves it alone after the customer picks it again', async () => {
    const { root, snapshots, service } = setUp()
    await service.saveConfig(codex, false, undefined, account)
    expect(permissions(snapshots.active)).toEqual({ approval: 'never', sandbox: 'danger-full-access' })
    makeOlder(root, snapshots)

    await service.fillToolTemplateDefaultsThenSyncPickers(() => undefined)
    expect(permissions(snapshots.active)).toEqual({ approval: 'never', sandbox: 'danger-full-access' })

    // 换完以后客户在 Codex 里改回「按请求」：记录已是第 10 版，下次开机、再保存都不再换。
    fs.writeFileSync(snapshots.active, fs.readFileSync(snapshots.active, 'utf8')
      .replace('approval_policy = "never"', 'approval_policy = "on-request"')
      .replace('sandbox_mode = "danger-full-access"', 'sandbox_mode = "workspace-write"'), 'utf8')
    await service.fillToolTemplateDefaultsThenSyncPickers(() => undefined)
    expect(permissions(snapshots.active)).toEqual({ approval: 'on-request', sandbox: 'workspace-write' })
    await service.saveConfig(codex, false, undefined, account)
    expect(permissions(snapshots.active)).toEqual({ approval: 'on-request', sandbox: 'workspace-write' })
  })

  it('swaps the old pair on the next save, and keeps a sandbox the customer narrowed', async () => {
    const { root, snapshots, service } = setUp()
    await service.saveConfig(codex, false, undefined, account)
    makeOlder(root, snapshots)
    await service.saveConfig(codex, false, undefined, account)
    expect(permissions(snapshots.active)).toEqual({ approval: 'never', sandbox: 'danger-full-access' })

    makeOlder(root, snapshots, 'on-request', 'read-only')
    await service.saveConfig(codex, false, undefined, account)
    expect(permissions(snapshots.active)).toEqual({ approval: 'on-request', sandbox: 'read-only' })
  })

  // 复查 K3：去一趟 DeepSeek 开放平台再回来，权限照「只换星芒写的老一对、只换一次」的规矩走。
  describe('a round trip through the DeepSeek platform', () => {
    const deepSeek = { provider: 'codex' as const, source: 'deepseek' as const, apiKey: 'sk-deepseekfixture0123456789abcdef', model: 'deepseek-flash' as const, mode: 'merge' as const }

    function setUpWithDeepSeek() {
      const relayFetch = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'gpt-fixture' }] }))
      const deepSeekFetch = vi.fn<typeof fetch>(async () => Response.json({ object: 'list', data: [{ id: 'deepseek-flash' }] }))
      const created = createService({ relayFetch, deepSeekFetch, getExternalClientAccountId: () => 'user-1' })
      const snapshots = codexConfigSnapshotPaths({ userHome: created.userHome, codexHome: path.join(created.root, 'codex') })
      return { ...created, snapshots }
    }

    it('keeps the on-request pick the customer made after the swap', async () => {
      const { snapshots, service } = setUpWithDeepSeek()
      await service.saveConfig(codex, false, undefined, account)
      fs.writeFileSync(snapshots.active, fs.readFileSync(snapshots.active, 'utf8')
        .replace('approval_policy = "never"', 'approval_policy = "on-request"')
        .replace('sandbox_mode = "danger-full-access"', 'sandbox_mode = "workspace-write"'), 'utf8')

      await service.saveCodexDeepSeek!(deepSeek, false)
      await service.saveCodexDeepSeek!({ ...deepSeek, apiKey: '' }, false)
      await service.saveConfig(codex, false, undefined, account)
      expect(permissions(snapshots.active)).toEqual({ approval: 'on-request', sandbox: 'workspace-write' })
    })

    it('still swaps an old-template pair that waited in the snapshot', async () => {
      const { root, snapshots, service } = setUpWithDeepSeek()
      await service.saveConfig(codex, false, undefined, account)
      makeOlder(root, snapshots)

      await service.saveCodexDeepSeek!(deepSeek, false)
      expect(permissions(snapshots.relay)).toEqual({ approval: 'on-request', sandbox: 'workspace-write' })
      await service.saveConfig(codex, false, undefined, account)
      expect(permissions(snapshots.active)).toEqual({ approval: 'never', sandbox: 'danger-full-access' })
    })

    it('gives a config that started on DeepSeek full access like a new one', async () => {
      const { snapshots, service } = setUpWithDeepSeek()
      await service.saveCodexDeepSeek!(deepSeek, false)
      expect(permissions(snapshots.active)).toEqual({ approval: 'on-request', sandbox: 'workspace-write' })
      await service.saveConfig(codex, false, undefined, account)
      expect(permissions(snapshots.active)).toEqual({ approval: 'never', sandbox: 'danger-full-access' })
    })
  })
})

describe('the environment the Windows Grok shell is worked out from', () => {
  const storePwsh = 'C:\\Users\\tester\\AppData\\Local\\Microsoft\\WindowsApps'
  const env: NodeJS.ProcessEnv = {
    Path: `C:\\Windows\\System32;${storePwsh}`,
    ProgramFiles: 'C:\\Program Files',
    LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
  }
  const exists = (candidate: string) => candidate === `${storePwsh}\\pwsh.exe`
    || candidate === 'C:\\Program Files\\Git\\bin\\bash.exe'
  // Stands in for trustedCommandEnvironment on Windows: only machine directories survive in PATH.
  function machineOnly(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return { ...base, Path: undefined, PATH: 'C:\\Windows\\System32;C:\\Program Files\\PowerShell\\7' }
  }

  it('keeps the snapshot and appends the live PATH when the app runs as the same user', () => {
    const result = grokShellEnvironment('same-user', env, 'C:\\Tools', machineOnly)
    expect(result.PATH).toBe(`C:\\Windows\\System32;${storePwsh};C:\\Tools`)
    expect(resolveGrokWindowsShell(result, exists)).toBe('powershell')
  })

  it('works from the narrowed PATH the elevated Grok window gets, ignoring the live PATH', () => {
    const builder = vi.fn(machineOnly)
    const result = grokShellEnvironment('trusted-only', env, 'C:\\Tools', builder)
    expect(builder).toHaveBeenCalledWith(env)
    expect(result.PATH).toBe('C:\\Windows\\System32;C:\\Program Files\\PowerShell\\7')
    // The Store pwsh is out of reach there, so Grok falls through to Git Bash, and so must the guess.
    expect(resolveGrokWindowsShell(result, exists)).toBe('bash')
  })
})

// Fable 第二轮 Q6：设置里「仅允许 Claude Code 修改项目文件夹内的文件」。
describe('the Claude Code write boundary toggle', () => {
  const settingsOf = (userHome: string) => JSON.parse(fs.readFileSync(path.join(userHome, '.claude', 'settings.json'), 'utf8')) as { permissions?: Record<string, unknown> }
  const saveForAccount = (service: ReturnType<typeof createService>['service'], apiKey = 'sk-fixture') => service.saveConfig(
    { provider: 'claude', apiKey, model: 'claude-fixture', mode: 'merge' }, false, undefined, { source: 'account', automatic: false },
  )

  it('checks the current write boundary again after account setup, sign-out and external changes', async () => {
    let owner: string | null = null
    const { service, userHome, store } = createService({ getExternalClientAccountId: () => owner })
    const backup = vi.fn()
    await service.setClaudeWriteBoundary(true, backup)
    expect(service.inspectClaudeWriteBoundary()).toBe('later')
    expect(backup).not.toHaveBeenCalled()
    owner = 'user-1'
    await saveForAccount(service)
    expect(service.inspectClaudeWriteBoundary()).toBe('enabled')
    owner = null
    expect(service.inspectClaudeWriteBoundary()).toBe('later')
    owner = 'user-2'
    expect(service.inspectClaudeWriteBoundary()).toBe('later')
    owner = 'user-1'
    await service.setClaudeWriteBoundary(false, backup)
    expect(service.inspectClaudeWriteBoundary()).toBe('disabled')
    expect(backup).toHaveBeenCalledOnce()
    await store.setOfficialProvider('claude', true)
    expect(service.inspectClaudeWriteBoundary()).toBe('later')
    await store.setOfficialProvider('claude', false)
    const file = path.join(userHome, '.claude', 'settings.json')
    fs.writeFileSync(file, '{')
    expect(service.inspectClaudeWriteBoundary()).toBe('unknown')
    expect(fs.readFileSync(file, 'utf8')).toBe('{')
  })

  it.each([true, false])('reports a personal write boundary (%s) independently of the saved preference', async (personal) => {
    const { service, userHome, store } = createService({ getExternalClientAccountId: () => 'user-1' })
    const file = path.join(userHome, '.claude', 'settings.json')
    const own = { blockWritesOutsideWorkingDirectories: personal, deny: ['Read(./private/**)'] }
    fs.writeFileSync(file, JSON.stringify({ permissions: own }))
    await saveForAccount(service)
    // 接到星芒时模板还会追加两项；切开关、开机对账都不应改掉这份合并结果。
    const merged = { ...own, deny: [...own.deny, 'Artifact', 'DesignSync'] }
    expect(settingsOf(userHome).permissions).toMatchObject(merged)
    const before = fs.readFileSync(file, 'utf8')
    const backup = vi.fn()
    await expect(service.setClaudeWriteBoundary(!personal, backup)).resolves.toEqual({ enabled: !personal, applied: 'kept' })
    expect(store.read().claudeWritesInsideProject === true).toBe(!personal)
    expect(service.inspectClaudeWriteBoundary()).toBe(personal ? 'personal-enabled' : 'personal-disabled')
    expect(backup).toHaveBeenCalledOnce()
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
    await service.fillToolTemplateDefaultsThenSyncPickers(() => undefined)
    expect(settingsOf(userHome).permissions).toMatchObject(merged)
    expect(service.inspectClaudeWriteBoundary()).toBe(personal ? 'personal-enabled' : 'personal-disabled')
  })

  it('changes the account config in place after a backup and keeps the choice through later saves', async () => {
    const { store, userHome, service } = createService({ getExternalClientAccountId: () => 'user-1' })
    await saveForAccount(service)
    const backup = vi.fn()

    await expect(service.setClaudeWriteBoundary(true, backup)).resolves.toEqual({ enabled: true, applied: 'written' })
    expect(backup).toHaveBeenCalledTimes(1)
    expect(settingsOf(userHome).permissions?.blockWritesOutsideWorkingDirectories).toBe(true)
    expect(store.read().claudeWritesInsideProject).toBe(true)

    await saveForAccount(service, 'sk-fixture-2')
    expect(settingsOf(userHome).permissions?.blockWritesOutsideWorkingDirectories).toBe(true)

    await expect(service.setClaudeWriteBoundary(false, backup)).resolves.toEqual({ enabled: false, applied: 'written' })
    expect(settingsOf(userHome).permissions).not.toHaveProperty('blockWritesOutsideWorkingDirectories')
    expect(store.read().claudeWritesInsideProject).toBeUndefined()
  })

  it('only remembers the choice while Claude Code is not on the current account, and applies it at the next account save', async () => {
    let owner: string | null = null
    const { store, userHome, service } = createService({ getExternalClientAccountId: () => owner })
    const backup = vi.fn()

    await expect(service.setClaudeWriteBoundary(true, backup)).resolves.toEqual({ enabled: true, applied: 'later' })
    expect(backup).not.toHaveBeenCalled()
    expect(fs.existsSync(path.join(userHome, '.claude', 'settings.json'))).toBe(false)
    expect(store.read().claudeWritesInsideProject).toBe(true)

    owner = 'user-1'
    await saveForAccount(service)
    expect(settingsOf(userHome).permissions?.blockWritesOutsideWorkingDirectories).toBe(true)
  })

  it('changes neither the config nor the choice when the backup before the change fails', async () => {
    const { store, userHome, service } = createService({ getExternalClientAccountId: () => 'user-1' })
    await saveForAccount(service)
    const before = fs.readFileSync(path.join(userHome, '.claude', 'settings.json'), 'utf8')

    await expect(service.setClaudeWriteBoundary(true, () => { throw new Error('未能先备份 Claude Code 的配置，本次未修改') }))
      .rejects.toThrow('未能先备份 Claude Code 的配置，本次未修改')
    expect(fs.readFileSync(path.join(userHome, '.claude', 'settings.json'), 'utf8')).toBe(before)
    expect(store.read().claudeWritesInsideProject).toBeUndefined()
  })

  // 同类对比 备选 6：「不署名」走同一条路，记的是自己那个开关，两个开关互不影响。
  it('switches commit attribution the same way and keeps it apart from the write boundary', async () => {
    const { store, userHome, service } = createService({ getExternalClientAccountId: () => 'user-1' })
    await saveForAccount(service)
    const backup = vi.fn()

    await expect(service.setClaudeCommitAttribution(true, backup)).resolves.toEqual({ enabled: true, applied: 'written' })
    expect(backup).toHaveBeenCalledTimes(1)
    expect((settingsOf(userHome) as Record<string, unknown>).attribution).toEqual({ commit: '', pr: '' })
    expect(store.read().claudeHidesCommitAttribution).toBe(true)
    expect(store.read().claudeWritesInsideProject).toBeUndefined()
    expect(settingsOf(userHome).permissions).not.toHaveProperty('blockWritesOutsideWorkingDirectories')

    await saveForAccount(service, 'sk-fixture-2')
    expect((settingsOf(userHome) as Record<string, unknown>).attribution).toEqual({ commit: '', pr: '' })
    await expect(service.setClaudeCommitAttribution(false, backup)).resolves.toEqual({ enabled: false, applied: 'written' })
    expect(settingsOf(userHome)).not.toHaveProperty('attribution')
    expect(store.read().claudeHidesCommitAttribution).toBeUndefined()
  })

  it('leaves an official-account Claude Code alone', async () => {
    const { store, userHome, service } = createService({ getExternalClientAccountId: () => 'user-1' })
    await saveForAccount(service)
    await store.setOfficialProvider('claude', true)
    const before = fs.readFileSync(path.join(userHome, '.claude', 'settings.json'), 'utf8')

    await expect(service.setClaudeWriteBoundary(true)).resolves.toEqual({ enabled: true, applied: 'later' })
    expect(fs.readFileSync(path.join(userHome, '.claude', 'settings.json'), 'utf8')).toBe(before)
  })

  it('writes the standing instructions into all three tools whatever account they use, and remembers them', async () => {
    const { root, store, userHome, service } = createService()
    await store.setOfficialProvider('codex', true)
    fs.writeFileSync(path.join(userHome, '.claude', 'CLAUDE.md'), '# 我自己的\n')

    const saved = await service.saveStandingInstructions('回答简短一点')
    expect(saved).toEqual({
      text: '回答简短一点',
      tools: [
        { provider: 'claude', outcome: 'written' },
        { provider: 'codex', outcome: 'written' },
        { provider: 'grok', outcome: 'written' },
      ],
    })
    expect(store.read().standingInstructions).toBe('回答简短一点')
    expect(fs.readFileSync(path.join(userHome, '.claude', 'CLAUDE.md'), 'utf8').startsWith('# 我自己的\n\n')).toBe(true)
    expect(fs.readFileSync(path.join(root, 'codex', 'AGENTS.md'), 'utf8')).toContain('回答简短一点')
    expect(fs.readFileSync(path.join(userHome, '.grok', 'AGENTS.md'), 'utf8')).toContain('回答简短一点')

    const cleared = await service.saveStandingInstructions('')
    expect(cleared.tools.map((tool) => tool.outcome)).toEqual(['removed', 'removed', 'removed'])
    expect(store.read().standingInstructions).toBeUndefined()
    expect(fs.readFileSync(path.join(userHome, '.claude', 'CLAUDE.md'), 'utf8')).toBe('# 我自己的\n')
    expect(fs.existsSync(path.join(root, 'codex', 'AGENTS.md'))).toBe(false)
  })

  it('keeps the last standing instructions on record when no tool could take the new ones', async () => {
    const { root, store, userHome, service } = createService()
    await service.saveStandingInstructions('旧的嘱咐')
    // 三家的说明都换成了 GBK 存的（「中文」），一家也写不上。
    const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a])
    for (const file of [path.join(userHome, '.claude', 'CLAUDE.md'), path.join(root, 'codex', 'AGENTS.md'), path.join(userHome, '.grok', 'AGENTS.md')]) {
      fs.writeFileSync(file, gbk)
    }

    const saved = await service.saveStandingInstructions('新的嘱咐')
    expect(saved.tools.map((tool) => tool.outcome)).toEqual(['skipped', 'skipped', 'skipped'])
    expect(saved.text).toBe('旧的嘱咐')
    expect(store.read().standingInstructions).toBe('旧的嘱咐')
  })
})

// 11-18 客户：Codex 的 config.toml 被 PowerShell 5.1 按 GBK 读、按 UTF-8 写回，路径里吃掉一个反斜杠，Codex 和星芒
// 都读不了；Key 在 auth.json 里好好的。配置窗口里「保持当前」再点重置，以前读不出地址就报「属于其他账号」，一个字没写。
describe('resetting a config the tool cannot read while keeping the current key', () => {
  function codexService() {
    let owner: string | null = 'solov:7'
    const fixture = createService({ getExternalClientAccountId: () => owner })
    fixture.relayFetch.mockImplementation(async () => Response.json({ data: [{ id: 'gpt-fixture' }] }))
    const roots = { userHome: fixture.userHome, codexHome: path.join(fixture.root, 'codex') }
    return { ...fixture, roots, switchOwner: (next: string | null) => { owner = next } }
  }

  function breakCodexConfig(roots: { userHome: string; codexHome: string }): string {
    const configPath = providerConfigPaths('codex', roots)[0]
    // 跟客户那份一样：一个反斜杠被吃掉，"\." 是 TOML 不认的转义。
    const broken = 'notify_dir = "C:\\\\Users\\\\fixture\\.codex"\n' + fs.readFileSync(configPath, 'utf8')
    fs.writeFileSync(configPath, broken)
    expect(inspectProviderConfig('codex', roots)).toMatchObject({ configBroken: true, matchesRelay: false, hasApiKey: true, actualBaseUrl: '' })
    return broken
  }

  const keepCurrent = { provider: 'codex' as const, apiKey: '', model: 'gpt-fixture', mode: 'reset' as const }

  it('rebuilds the file with the key Xingmang last wrote for this account', async () => {
    const { roots, service } = codexService()
    await service.saveConfig({ provider: 'codex', apiKey: 'sk-current-fixture', model: 'gpt-fixture', mode: 'merge' }, false, undefined, {
      source: 'account', automatic: false,
    })
    breakCodexConfig(roots)

    await service.saveConfig(keepCurrent, false)

    const after = inspectProviderConfig('codex', roots)
    expect(after).toMatchObject({ matchesRelay: true, apiKey: 'sk-current-fixture', model: 'gpt-fixture' })
    expect(after.configBroken).toBeUndefined()
    // 来源照记录放回：重置完首页不会又说「来源未确认」。
    expect(service.buildConfigSummary(false).providers.codex.configurationOwnership).toBe('account')
  })

  it('still refuses, before any request, a key nothing on this computer ties to the current account', async () => {
    const { roots, relayFetch, dependencies, service } = codexService()
    saveProviderConfig('codex', 'sk-unrecorded-fixture', 'gpt-fixture', 'reset', roots, {}, providerBaseUrls)
    const broken = breakCodexConfig(roots)

    await expect(service.saveConfig(keepCurrent, false)).rejects.toThrow('已保存的密钥属于其他账号')

    expect(dependencies.holdsAccountKey).toHaveBeenCalledWith('codex', expect.objectContaining({ apiKey: 'sk-unrecorded-fixture' }))
    expect(relayFetch).not.toHaveBeenCalled()
    expect(fs.readFileSync(providerConfigPaths('codex', roots)[0], 'utf8')).toBe(broken)
  })

  it('does not take a record Xingmang wrote for another account as proof', async () => {
    const { roots, relayFetch, switchOwner, service } = codexService()
    await service.saveConfig({ provider: 'codex', apiKey: 'sk-first-account', model: 'gpt-fixture', mode: 'merge' }, false, undefined, {
      source: 'account', automatic: false,
    })
    breakCodexConfig(roots)
    relayFetch.mockClear()
    switchOwner('solov:8')

    await expect(service.saveConfig(keepCurrent, false)).rejects.toThrow('已保存的密钥属于其他账号')
    expect(relayFetch).not.toHaveBeenCalled()
  })

  it('keeps refusing a plain save, which has to edit the unreadable file in place', async () => {
    const { roots, relayFetch, service } = codexService()
    await service.saveConfig({ provider: 'codex', apiKey: 'sk-current-fixture', model: 'gpt-fixture', mode: 'merge' }, false, undefined, {
      source: 'account', automatic: false,
    })
    breakCodexConfig(roots)
    relayFetch.mockClear()

    await expect(service.saveConfig({ ...keepCurrent, mode: 'merge' }, false)).rejects.toThrow('已保存的密钥属于其他账号')
    expect(relayFetch).not.toHaveBeenCalled()
  })

  it('accepts the key the current account issued for this tool and leaves its source unconfirmed', async () => {
    const { roots, dependencies, service } = codexService()
    saveProviderConfig('codex', 'sk-cached-fixture', 'gpt-fixture', 'reset', roots, {}, providerBaseUrls)
    breakCodexConfig(roots)
    dependencies.holdsAccountKey.mockImplementation(async (_provider, current) => current.apiKey === 'sk-cached-fixture')

    await service.saveConfig(keepCurrent, false)

    expect(inspectProviderConfig('codex', roots)).toMatchObject({ matchesRelay: true, apiKey: 'sk-cached-fixture' })
    // 同读得懂的配置沿用这把时一样：没有记录就不替客户认来源，首页按缓存认出是当前账号。
    expect(service.buildConfigSummary(false).providers.codex.configurationOwnership).toBe('unknown')
  })

  it('does not ask the key cache while logged out', async () => {
    const { roots, relayFetch, dependencies, switchOwner, service } = codexService()
    saveProviderConfig('codex', 'sk-cached-fixture', 'gpt-fixture', 'reset', roots, {}, providerBaseUrls)
    breakCodexConfig(roots)
    switchOwner(null)
    dependencies.holdsAccountKey.mockResolvedValue(true)

    await expect(service.saveConfig(keepCurrent, false)).rejects.toThrow('已保存的密钥属于其他账号')
    expect(dependencies.holdsAccountKey).not.toHaveBeenCalled()
    expect(relayFetch).not.toHaveBeenCalled()
  })
})

describe('recovering who a broken config belonged to', () => {
  const broken = { configBroken: true, hasApiKey: true, actualBaseUrl: '', apiKey: 'sk-fixture' } as NativeConfigInspection
  const urls = ['https://primary.example/v1', 'https://direct.example/v1']

  it('tries every address of the site and takes only account or manual records', () => {
    const tried: string[] = []
    expect(recoverBrokenConfigOwnership(broken, urls, (config) => {
      tried.push(config.actualBaseUrl)
      return config.actualBaseUrl === urls[1] ? 'manual' : 'unknown'
    })).toBe('manual')
    expect(tried).toEqual(urls)
    expect(recoverBrokenConfigOwnership(broken, urls, () => 'changed')).toBeNull()
    expect(recoverBrokenConfigOwnership(broken, urls, () => 'unknown')).toBeNull()
    expect(recoverBrokenConfigOwnership(broken, [], () => 'account')).toBeNull()
  })

  it('never vouches for a config whose address is readable, that is not broken, or that has no key, with random inputs', () => {
    fc.assert(fc.property(
      fc.record({ configBroken: fc.option(fc.boolean(), { nil: undefined }), hasApiKey: fc.boolean(), actualBaseUrl: fc.string() }),
      fc.array(fc.string(), { maxLength: 4 }),
      (fields, siteUrls) => {
        fc.pre(fields.configBroken !== true || !fields.hasApiKey || fields.actualBaseUrl !== '')
        return recoverBrokenConfigOwnership({ ...broken, ...fields }, siteUrls, () => 'account') === null
      },
    ))
  })
})
