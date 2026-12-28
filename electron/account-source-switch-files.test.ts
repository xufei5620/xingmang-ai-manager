import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { configureManagedClis } from './account-cli-provisioner'
import { AppSettingsStore } from './app-settings'
import { ConfigBackupStore } from './backups'
import { providerBaseUrls } from './catalog'
import { fillRelayTemplateDefaults, providerConfigPaths, saveProviderConfig } from './config-files'
import { providerRoots, removeTemporaryHomes, temporaryHome, testModels } from './config-files.test-support'
import { registerConfigHandlers } from './ipc/handlers/config'
import type { IpcHandlerContext, TrustedIpcHandler } from './ipc/handlers/context'
import { createSystemService } from './system-service'

vi.mock('electron', () => ({}))
vi.mock('./account-cli-provisioner', async (importOriginal) => ({
  ...await importOriginal<typeof import('./account-cli-provisioner')>(),
  configureManagedClis: vi.fn(),
}))

afterEach(() => {
  vi.restoreAllMocks()
  removeTemporaryHomes()
})

const original = '[preferences]\ncolor = "blue"\n'
const edited = '[preferences]\ncolor = "green"\n'

function fixture(provider: 'claude' | 'grok' = 'grok') {
  const root = temporaryHome()
  const roots = providerRoots(path.join(root, 'home'))
  const [file] = providerConfigPaths(provider, roots)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, provider === 'grok' ? original : '{')
  const duringSave = vi.fn()
  const service = createSystemService(new AppSettingsStore(path.join(root, 'settings.json'), root), {
    providerRoots: roots,
    managerDataDirectory: root,
    getExternalClientAccountId: () => 'fixture-owner',
    relayFetch: async () => {
      duringSave()
      return Response.json({ data: [{ id: testModels[provider] }] })
    },
  })
  const beforeBackupFile = vi.fn()
  const backupStore = new ConfigBackupStore({ userDataDirectory: root, providerRoots: roots, hooks: { beforeBackupFile } })
  const restore = vi.spyOn(backupStore, 'restore')
  const preference = vi.spyOn(service, 'setOfficialSourcePreference')
  const credentials = vi.spyOn(service, 'restoreOfficialCredentials')
  const checkConnection = vi.fn(async () => ({ ok: true, layer: 'network', summary: '通过' }))
  const handlers = new Map<string, TrustedIpcHandler>()
  registerConfigHandlers({
    options: {
      backupStore, providerRoots: roots, previewOnboarding: false,
      diagnosticsService: { checkConnection }, runtimeLog: { log: vi.fn() },
    },
    service,
    registerTrustedHandler: (name: string, handler: TrustedIpcHandler) => { handlers.set(name, handler) },
    accountService: { getSessionState: () => ({ authenticated: true, account: { userId: 1 } }) },
    currentBackupAccountId: () => 'fixture-owner',
    readBackupAccountContext: async () => null,
    logManagedCliFailures: vi.fn(),
  } as unknown as IpcHandlerContext)
  // Only issuance and its first model lookup are simulated. Run the real save, queue, backup and restore.
  const beforeSave = vi.fn()
  vi.mocked(configureManagedClis).mockImplementation(async (_account, writer, _providers, _models, preview, _store, mode = 'merge') => {
    beforeSave()
    try {
      await writer.saveConfig({ provider, apiKey: 'fixture', model: testModels[provider], mode }, preview,
        () => undefined, { source: 'account', automatic: false })
      return { configured: [provider], failed: [] }
    } catch (error) {
      return { configured: [], failed: [{ provider, message: (error as Error).message }] }
    }
  })
  const run = async () => handlers.get('config:switch-account-source')!({} as never, provider, 'account')
  return { service, roots, file, beforeSave, duringSave, beforeBackupFile, checkConnection, restore, preference, credentials, run }
}

describe('account source switch with concurrent local edits', () => {
  it('does not restore the old backup over a change detected during model verification', async () => {
    const f = fixture()
    f.duringSave.mockImplementation(() => fs.writeFileSync(f.file, edited))
    await expect(f.run()).rejects.toThrow(/变化.*重新检测.*原配置未改动/)
    expect(fs.readFileSync(f.file, 'utf8')).toBe(edited)
    expect(f.restore).not.toHaveBeenCalled()
    expect(f.credentials).not.toHaveBeenCalled()
    expect(f.preference).not.toHaveBeenCalled()
  })

  it('leaves edits made during the connection check in place even when that check fails', async () => {
    const f = fixture()
    f.checkConnection.mockImplementation(async () => {
      fs.writeFileSync(f.file, edited)
      return { ok: false, layer: 'model', summary: '测试失败' }
    })
    await expect(f.run()).rejects.toThrow(/变化.*保留|保留.*变化/)
    expect(fs.readFileSync(f.file, 'utf8')).toBe(edited)
    expect(f.credentials).not.toHaveBeenCalled()
    expect(f.preference).not.toHaveBeenCalled()
  })

  it('checks again when the backup store is about to save the pre-restore snapshot', async () => {
    const f = fixture()
    f.beforeBackupFile.mockImplementationOnce(() => undefined).mockImplementationOnce(() => fs.writeFileSync(f.file, edited))
    f.checkConnection.mockResolvedValue({ ok: false, layer: 'model', summary: '测试失败' })
    await expect(f.run()).rejects.toThrow(/变化.*保留/)
    expect(f.restore).toHaveBeenCalledOnce()
    expect(fs.readFileSync(f.file, 'utf8')).toBe(edited)
    expect(f.credentials).not.toHaveBeenCalled()
    expect(f.preference).not.toHaveBeenCalled()
  })

  it('restores all three steps when the second file fails after the first replacement', async () => {
    const f = fixture()
    const rename = fs.renameSync
    let replaced = false
    const next = path.join(path.dirname(f.file), 'AGENTS.md')
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (replaced && String(to) === next) throw new Error('second replacement failed')
      rename(from, to)
      if (String(to) === f.file) replaced = true
    })
    await expect(f.run()).rejects.toThrow(/已恢复到切换前的配置/)
    expect(replaced).toBe(true)
    expect(fs.readFileSync(f.file, 'utf8')).toBe(original)
    expect(fs.existsSync(next)).toBe(false)
    expect(f.restore).toHaveBeenCalledOnce()
    expect(f.credentials).toHaveBeenCalledOnce()
    expect(f.preference).toHaveBeenCalledOnce()
    expect(f.checkConnection).not.toHaveBeenCalled()
  })

  it('still restores the entire switch after an actual write and failed connection check', async () => {
    const f = fixture()
    f.checkConnection.mockResolvedValue({ ok: false, layer: 'model', summary: '测试失败' })
    await expect(f.run()).rejects.toThrow(/已恢复到切换前的配置/)
    expect(fs.readFileSync(f.file, 'utf8')).toBe(original)
    expect(f.restore).toHaveBeenCalledOnce()
    expect(f.credentials).toHaveBeenCalledOnce()
    expect(f.preference).toHaveBeenCalledOnce()
  })

  it('does not rebuild Claude settings fixed between choosing repair and starting the save', async () => {
    const f = fixture('claude')
    const repaired = { language: 'French', custom_title: 'keep this setting' }
    f.beforeSave.mockImplementation(() => fs.writeFileSync(f.file, JSON.stringify(repaired)))
    await f.run().catch((error: Error) => expect(error.message).toMatch(/变化.*重新检测/))
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8'))).toMatchObject(repaired)
    expect(f.restore).not.toHaveBeenCalled()
  })

  it('also keeps custom Claude settings when a stale repair goes directly to the writer', () => {
    const f = fixture('claude')
    fs.writeFileSync(f.file, '{"custom_title":"keep"}')
    saveProviderConfig('claude', 'fixture', testModels.claude, 'repair', f.roots, {}, providerBaseUrls)
    fillRelayTemplateDefaults('claude', f.roots, providerBaseUrls)
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8'))).toMatchObject({ custom_title: 'keep' })
  })
})

function blockReadback(target: string, once: boolean) {
  let busy = false
  let failures = 0
  const rename = fs.renameSync
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    rename(from, to)
    if (String(to) === target) busy = true
  })
  const open = fs.openSync
  vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
    if (String(file) === target && busy) {
      if (once) busy = false
      failures += 1
      throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    }
    return open(file, flags, mode)
  })
  return { release() { busy = false }, failures: () => failures }
}

describe('Grok configuration ownership after saving', () => {
  it.each(['account', 'manual'] as const)('reports a blocked confirmation and recognizes only the %s write when readable again', async (source) => {
    const f = fixture()
    const lock = blockReadback(f.file, false)
    const save = source === 'account' ? f.run() : f.service.saveConfig({
      provider: 'grok', apiKey: 'fixture', model: testModels.grok, mode: 'merge',
    }, false)
    await expect(save).rejects.toThrow(/已写入.*重新检测/)
    expect(f.restore).not.toHaveBeenCalled()
    expect(f.service.getConfig(false).providers.grok).toMatchObject({ configReadFailed: true, configurationOwnership: 'unknown' })
    lock.release()
    expect(f.service.getConfig(false).providers.grok.configurationOwnership).toBe(source)
    fs.writeFileSync(f.file, fs.readFileSync(f.file, 'utf8').replace('fixture', 'other'))
    expect(f.service.getConfig(false).providers.grok.configurationOwnership).not.toBe(source)
  })

  it.each(['account', 'manual'] as const)('recognizes %s after a busy first readback', async (source) => {
    const f = fixture()
    const lock = blockReadback(f.file, true)
    await f.service.saveConfig({ provider: 'grok', apiKey: 'fixture', model: testModels.grok, mode: 'merge' },
      false, undefined, source === 'account' ? { source, automatic: false } : undefined)
    expect(lock.failures()).toBe(1)
    expect(f.service.getConfig(false).providers.grok.configurationOwnership).toBe(source)
  })
})
