import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppSettingsStore } from './app-settings'
import { providerIds, type ProviderId } from './catalog'
import { inspectOfficialLogin, inspectProviderConfig, providerConfigPaths, saveProviderConfig, switchProviderToOfficialAccount } from './config-files'
import { relayProviderBaseUrls } from './relay-sites'
import { createSystemService, type SystemServiceOptions } from './system-service'
import { ToolConfigOwnershipStore } from './tool-config-ownership'
import { createToolRouteFollowStore } from './tool-route-follow-state'

const primary = relayProviderBaseUrls('solov', 'primary')
const temporaryDirectories: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function fixture(options: SystemServiceOptions = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-config-read-cache-service-'))
  temporaryDirectories.push(root)
  const roots = { userHome: path.join(root, 'home'), codexHome: path.join(root, 'home', '.codex') }
  fs.mkdirSync(roots.userHome)
  const service = createSystemService(new AppSettingsStore(path.join(root, 'settings.json'), root), {
    providerRoots: roots,
    managerDataDirectory: root,
    configReadCacheMs: 60_000,
    ...options,
  })
  return { root, roots, service }
}

describe('config:get disk reads', () => {
  it.each(['config.toml', 'auth.json'])('isolates a rejected Grok %s path without treating it as empty or broken', (name) => {
    const { roots, service } = fixture()
    saveProviderConfig('claude', 'claude-fixture', 'claude-model', 'reset', roots, {}, primary)
    saveProviderConfig('codex', 'codex-fixture', 'codex-model', 'reset', roots, {}, primary)
    const grokRoot = path.dirname(providerConfigPaths('grok', roots)[0])
    fs.mkdirSync(path.join(grokRoot, name), { recursive: true })
    expect(() => inspectProviderConfig('grok', roots)).toThrow(/普通文件/)
    for (const preview of [false, true]) {
      const { providers } = service.getConfig(preview)
      expect(providers.claude.model).toBe('claude-model')
      if (!preview) expect(providers.codex.model).toBe('codex-model')
      expect(providers.grok).toMatchObject({
        configReadFailed: true, configurationOwnership: 'unknown', hasApiKey: false,
        matchesRelay: false, apiKeyPreview: null,
      })
      expect(providers.grok).not.toHaveProperty('configBroken')
      expect(providers.grok).not.toHaveProperty('grokInstallerOnly')
      expect(providers.grok).not.toHaveProperty('apiKey')
    }
    expect(() => service.revealApiKey('grok', false)).toThrow()
    expect(fs.readdirSync(grokRoot)).toEqual([name])
  })

  it.each(['config.toml', 'auth.json'])('retries a blocked Grok %s without a stamp change and protects both sources', async (name) => {
    const relayFetch = vi.fn(async () => Response.json({ data: [{ id: 'test-model' }] }))
    const { roots, service } = fixture({ relayFetch, getExternalClientAccountId: () => 'fixture-owner' })
    const [file] = providerConfigPaths('grok', roots)
    const directory = path.dirname(file)
    saveProviderConfig('grok', 'grok-sensitive-fixture', 'test-model', 'reset', roots, {}, primary)
    fs.writeFileSync(path.join(directory, 'auth.json'), JSON.stringify({ issuer: { auth_mode: 'oidc' } }))
    const original = fs.readFileSync(file, 'utf8')
    const open = fs.openSync
    const blocked = vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
      if (String(target) === path.join(directory, name)) throw Object.assign(new Error('grok-sensitive-error'), { code: 'EBUSY' })
      return open(target, flags, mode)
    })
    const summary = service.getConfig(false).providers.grok
    expect(summary).toMatchObject({ configReadFailed: true, configurationOwnership: 'unknown', apiKeyPreview: null })
    expect(JSON.stringify(summary)).not.toContain('grok-sensitive')
    expect(inspectProviderConfig('grok', roots)).toMatchObject({ configReadFailed: true, apiKey: '', hasApiKey: false })
    expect(service.revealApiKey('grok', false)).toBe('')
    await expect(service.saveConfig({ provider: 'grok', apiKey: 'other', model: 'test-model', mode: 'repair' }, false,
      undefined, { source: 'account', automatic: true })).rejects.toThrow(/读取/)
    expect(relayFetch).not.toHaveBeenCalled()
    for (const mode of ['merge', 'repair', 'reset'] as const) {
      expect(() => saveProviderConfig('grok', 'other', 'test-model', mode, roots, {}, primary)).toThrow()
      expect(() => switchProviderToOfficialAccount('grok', roots, {}, primary, mode)).toThrow()
    }
    blocked.mockRestore()
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
    const recovered = service.getConfig(false).providers.grok
    expect(recovered).toMatchObject({ hasApiKey: true, model: 'test-model', grokLoginMode: 'oidc' })
    expect(recovered).not.toHaveProperty('configReadFailed')
  })

  it('stops first-time Grok setup if its login record becomes unreadable while checking models', async () => {
    let blocked = false
    const relayFetch = vi.fn(async () => {
      blocked = true
      return Response.json({ data: [{ id: 'test-model' }] })
    })
    const { roots, service } = fixture({ relayFetch, getExternalClientAccountId: () => 'fixture-owner' })
    const [file] = providerConfigPaths('grok', roots)
    const auth = path.join(path.dirname(file), 'auth.json')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(auth, '{}')
    const open = fs.openSync
    vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
      if (blocked && String(target) === auth) throw Object.assign(new Error('unavailable'), { code: 'EACCES' })
      return open(target, flags, mode)
    })
    const setup = () => service.saveConfig({ provider: 'grok', apiKey: 'fixture', model: 'test-model', mode: 'merge' },
      false, undefined, { source: 'account', automatic: true })
    await expect(setup()).rejects.toThrow(/变化/)
    expect(service.getConfig(false).providers.grok).toMatchObject({ configReadFailed: true, configurationOwnership: 'unknown' })
    await expect(setup()).rejects.toThrow(/读取/)
    expect(relayFetch).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(file)).toBe(false)
    expect(inspectOfficialLogin('grok', roots)).toBeNull()
  })

  it('does not cache a failed Grok inspection that never reached a file and retries genuine missing files', () => {
    let blocked = true
    const { service } = fixture({
      inspectProviderConfig: (provider, ...args) => {
        if (provider === 'grok' && blocked) throw new Error('private-error')
        return inspectProviderConfig(provider, ...args)
      },
    })
    const failed = service.getConfig(false).providers.grok
    expect(failed.configReadFailed).toBe(true)
    expect(JSON.stringify(failed)).not.toContain('private-error')
    blocked = false
    const missing = service.getConfig(false).providers.grok
    expect(missing).toMatchObject({ exists: false, configurationOwnership: 'missing' })
    expect(missing).not.toHaveProperty('configReadFailed')
  })

  it('reuses the disk reads of the last summary within the window', () => {
    const inspect = vi.fn(inspectProviderConfig)
    const { service } = fixture({ inspectProviderConfig: inspect })
    service.getConfig(false)
    // 一遍读几次跟平台有关（Windows 上 Grok 的钩子状态会再查一次配置），只比第二遍有没有多读。
    const firstSummary = inspect.mock.calls.length
    expect(firstSummary).toBeGreaterThanOrEqual(providerIds.length)
    service.getConfig(false)
    expect(inspect).toHaveBeenCalledTimes(firstSummary)
  })

  it('still reads every time when no window is configured', () => {
    const inspect = vi.fn(inspectProviderConfig)
    const { service } = fixture({ inspectProviderConfig: inspect, configReadCacheMs: undefined })
    service.getConfig(false)
    const firstSummary = inspect.mock.calls.length
    expect(firstSummary).toBeGreaterThanOrEqual(providerIds.length)
    service.getConfig(false)
    expect(inspect).toHaveBeenCalledTimes(firstSummary * 2)
  })

  it('reads again after Xingmang writes a tool config', () => {
    const { roots, service } = fixture()
    saveProviderConfig('codex', 'sk-first', 'model-a', 'reset', roots, {}, primary)
    expect(service.getConfig(false).providers.codex.model).toBe('model-a')
    saveProviderConfig('codex', 'sk-first', 'model-b', 'reset', roots, {}, primary)
    expect(service.getConfig(false).providers.codex.model).toBe('model-b')
  })

  it('reads again when a config file was changed outside Xingmang', () => {
    const { roots, service } = fixture()
    saveProviderConfig('codex', 'sk-first', 'model-a', 'reset', roots, {}, primary)
    expect(service.getConfig(false).providers.codex.model).toBe('model-a')
    const configPath = providerConfigPaths('codex', roots)[0]
    fs.writeFileSync(configPath, fs.readFileSync(configPath, 'utf8').replace('model = "model-a"', 'model = "model-edited-by-hand"'))
    expect(service.getConfig(false).providers.codex.model).toBe('model-edited-by-hand')
  })

  it('reads again when a tool signs in by writing a new file into its folder', () => {
    const { roots, service } = fixture()
    expect(service.getConfig(false).providers.grok.grokLoginMode).toBeNull()
    const grokRoot = path.dirname(providerConfigPaths('grok', roots)[0])
    fs.mkdirSync(grokRoot, { recursive: true })
    expect(service.getConfig(false).providers.grok.grokLoginMode).toBeNull()
    fs.writeFileSync(path.join(grokRoot, 'auth.json'), JSON.stringify({ 'https://accounts.x.ai': { auth_mode: 'oauth', email: 'member@example.com' } }))
    expect(service.getConfig(false).providers.grok.grokLoginMode).toBe('oauth')
  })

  it('reads again after the ownership record is written', async () => {
    const { root, roots, service } = fixture()
    saveProviderConfig('codex', 'sk-first', 'model-a', 'reset', roots, {}, primary)
    expect(service.getConfig(false).providers.codex.configurationOwnership).toBe('unknown')
    await new ToolConfigOwnershipStore(path.join(root, 'tool-config-ownership'))
      .write('codex', inspectProviderConfig('codex', roots, primary), 'manual')
    expect(service.getConfig(false).providers.codex.configurationOwnership).toBe('manual')
  })

  it('reads again after the route follow record is written', async () => {
    const { root, roots, service } = fixture()
    saveProviderConfig('codex', 'sk-first', 'model-a', 'reset', roots, {}, primary)
    expect(service.getConfig(false).providers.codex.relayRouteState).toBeUndefined()
    await createToolRouteFollowStore(path.join(root, 'tool-route-follow'))
      .write({ version: 1, providers: { codex: { managedElsewhere: true } } })
    expect(service.getConfig(false).providers.codex.relayRouteState).toBe('managed-elsewhere')
  })

  it('reads again for another account or another site', async () => {
    const account = { current: JSON.stringify(['solov', 9]) }
    const site = { current: 'solov' as 'solov' | 'solov-api' }
    const { root, roots, service } = fixture({
      getExternalClientAccountId: () => account.current,
      getRelaySiteId: () => site.current,
    })
    saveProviderConfig('codex', 'sk-first', 'model-a', 'reset', roots, {}, primary)
    await new ToolConfigOwnershipStore(path.join(root, 'tool-config-ownership'))
      .write('codex', inspectProviderConfig('codex', roots, primary), 'account', account.current, 2)
    expect(service.getConfig(false).providers.codex.configurationOwnership).toBe('account')
    account.current = JSON.stringify(['solov', 10])
    expect(service.getConfig(false).providers.codex.configurationOwnership).toBe('unknown')
    account.current = JSON.stringify(['solov', 9])
    expect(service.getConfig(false).providers.codex.matchesRelay).toBe(true)
    site.current = 'solov-api'
    expect(service.getConfig(false).providers.codex.matchesRelay).toBe(false)
  })

  it('keeps the parts that are not read from disk current', () => {
    const { roots, service } = fixture({ getExternalClientAccountId: () => JSON.stringify(['solov', 9]) })
    saveProviderConfig('claude', 'sk-claude', 'claude-model', 'reset', roots, {}, primary)
    const provider: ProviderId = 'claude'
    expect(service.getConfig(false).providers.claude.configurationAccountMatched).toBe(false)
    const matched = service.getConfig(false, [{ id: 1, provider, group: 'default', name: 'claude', key: 'sk-claude' }])
    expect(matched.providers.claude.configurationAccountMatched).toBe(true)
  })
})
