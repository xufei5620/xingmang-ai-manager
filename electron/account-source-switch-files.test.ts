import fs from 'node:fs'
import path from 'node:path'
import * as TOML from '@iarna/toml'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { configureManagedClis } from './account-cli-provisioner'
import { AppSettingsStore } from './app-settings'
import { ConfigBackupStore } from './backups'
import { createDeviceDataRuntime } from './bootstrap/ui-domains/device-data'
import type { UiDomainEnvironment } from './bootstrap/ui-domains/types'
import { providerBaseUrls } from './catalog'
import { codexImagegenSkillPath } from './codex-builtin-imagegen'
import { codexDeepSeekConfigSnapshotName, fillRelayTemplateDefaults, inspectProviderConfig, providerConfigPaths, saveCodexDeepSeekConfig, saveProviderConfig } from './config-files'
import { providerRoots, removeTemporaryHomes, temporaryHome, testModels } from './config-files.test-support'
import { registerConfigHandlers } from './ipc/handlers/config'
import type { IpcHandlerContext, TrustedIpcHandler } from './ipc/handlers/context'
import { relayProviderBaseUrls } from './relay-sites'
import { emptyRunningToolsReport } from './running-tools'
import { createSystemService } from './system-service'
import { ToolConfigOwnershipStore } from './tool-config-ownership'
import { resolveXingmangAiCodexSkillPath, XINGMANG_AI_LEGACY_SKILL_DIRECTORY } from './xingmang-ai-skill'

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

/** `agents`：从「AI 智能体」页来。true 是「换成当前账号」，给函数的是切换 DeepSeek 来源前的确认框。 */
function fixture(provider: 'claude' | 'grok' | 'codex' = 'grok', site = 'solov', agents?: true | (() => Promise<boolean>)) {
  const root = temporaryHome()
  const roots = providerRoots(path.join(root, 'home'))
  const [file] = providerConfigPaths(provider, roots)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, provider === 'claude' ? '{' : original)
  const duringSave = vi.fn()
  const store = new AppSettingsStore(path.join(root, 'settings.json'), root)
  const service = createSystemService(store, {
    providerRoots: roots,
    managerDataDirectory: root,
    getRelaySiteId: () => site,
    getExternalClientAccountId: () => agents === true ? JSON.stringify([site, 1]) : 'fixture-owner',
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
  const beforeContext = vi.fn()
  const accountService = { getSessionState: () => ({ authenticated: true, account: { userId: 1 } }) }
  const currentBackupAccountId = vi.fn(() => 'fixture-owner')
  registerConfigHandlers({
    options: {
      backupStore, providerRoots: roots, previewOnboarding: false,
      diagnosticsService: { checkConnection }, runtimeLog: { log: vi.fn() },
    },
    service,
    registerTrustedHandler: (name: string, handler: TrustedIpcHandler) => { handlers.set(name, handler) },
    accountService,
    currentBackupAccountId,
    readBackupAccountContext: async () => { beforeContext(); return null },
    logManagedCliFailures: vi.fn(),
  } as unknown as IpcHandlerContext, agents ? 'agents' : 'main', agents === true ? undefined : agents)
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
  const run = async (target: 'account' | 'official' = 'account') =>
    handlers.get('config:switch-account-source')!({} as never, provider, target, ...(agents === true ? [true] : []))
  return { service, store, root, roots, file, beforeSave, duringSave, beforeContext, beforeBackupFile, checkConnection, restore, preference, credentials, run, backupStore, accountService, currentBackupAccountId }
}

describe('switching a tool from a previous account', () => {
  async function formerConfig() {
    const f = fixture('codex', 'solov', true)
    saveProviderConfig('codex', 'former-fixture', testModels.codex, 'merge', f.roots, {}, providerBaseUrls)
    const inspect = () => inspectProviderConfig('codex', f.roots, providerBaseUrls)
    const owner = new ToolConfigOwnershipStore(path.join(f.root, 'tool-config-ownership'))
    await owner.write('codex', inspect(), 'account', JSON.stringify(['solov', 2]))
    expect(f.service.getConfig(false).providers.codex.usesAnotherAccount).toBe(true)
    return { ...f, inspect }
  }

  it('stops before provisioning if the customer changes the credential while reading the backup context', async () => {
    const f = await formerConfig()
    f.beforeContext.mockImplementationOnce(() => {
      saveProviderConfig('codex', 'customer-edited', testModels.codex, 'merge', f.roots, {}, providerBaseUrls)
    })
    await expect(f.run()).rejects.toThrow('重新检测')
    expect(f.beforeSave).not.toHaveBeenCalled()
    expect(f.inspect().apiKey).toBe('customer-edited')
  })

  it('keeps customer preferences through a confirmed switch and startup reconciliation', async () => {
    const f = await formerConfig()
    await expect(f.run()).resolves.toMatchObject({ target: 'account', verified: true })
    expect(f.beforeBackupFile).toHaveBeenCalled()
    expect(f.inspect().apiKey).toBe('fixture')
    expect(f.service.getConfig(false).providers.codex).toMatchObject({ configurationOwnership: 'account' })
    expect(f.service.getConfig(false).providers.codex).not.toHaveProperty('usesAnotherAccount')
    fillRelayTemplateDefaults('codex', f.roots, providerBaseUrls)
    expect(TOML.parse(fs.readFileSync(f.file, 'utf8'))).toMatchObject({ preferences: { color: 'blue' } })
  })

  it('still recognizes the previous account after a failed check restores its settings', async () => {
    const f = await formerConfig()
    f.checkConnection.mockResolvedValue({ ok: false, layer: 'model', summary: '测试失败' })
    await expect(f.run()).rejects.toThrow('已恢复到切换前的配置')
    expect(f.inspect().apiKey).toBe('former-fixture')
    expect(f.service.getConfig(false).providers.codex).toMatchObject({ configurationOwnership: 'unknown', usesAnotherAccount: true })
  })
})

function deepSeekFixture() {
  const confirm = vi.fn(async () => false)
  const f = fixture('codex', 'solov', confirm)
  vi.spyOn(f.service, 'inspectRunningTools').mockResolvedValue(emptyRunningToolsReport)
  saveCodexDeepSeekConfig('personal-fixture', 'deepseek-flash', 'merge', f.roots)
  const snapshot = path.join(f.roots.codexHome, codexDeepSeekConfigSnapshotName)
  const auth = providerConfigPaths('codex', f.roots)[1]
  const read = () => [f.file, auth, snapshot].map(file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null)
  const settings = createDeviceDataRuntime({
    systemService: f.service,
    hostOptions: { backupStore: f.backupStore, accountService: f.accountService, providerRoots: f.roots, storageUsage: {}, externalShell: {} },
    runtimeLog: { log: vi.fn(), exception: vi.fn() },
  } as unknown as UiDomainEnvironment)!.service
  return { ...f, confirm, read, snapshot, settings }
}

describe('switching an existing DeepSeek Codex configuration in the agents panel', () => {
  it('restores an existing full DeepSeek backup only over the known switch snapshot', async () => {
    const f = deepSeekFixture()
    // A Windows editor may have saved with a BOM and no final newline.
    fs.writeFileSync(f.file, '\uFEFF' + fs.readFileSync(f.file, 'utf8').trimEnd())
    fs.writeFileSync(f.snapshot, original)
    const before = f.read()
    const { id: backupId } = f.backupStore.create('codex', 'pre-save', undefined, null, true)
    saveProviderConfig('codex', 'fixture', testModels.codex, 'merge', f.roots, {}, providerBaseUrls)
    const written = fs.readFileSync(f.snapshot)
    fs.writeFileSync(f.snapshot, edited)
    const restore = () => f.settings.restoreBackup({ backupId, acceptOtherOwner: true })
    const changed = f.read()
    await expect(restore()).resolves.toMatchObject({ error: { code: 'RESTORE_FAILED', retryable: false, customerMessage: expect.stringContaining('后来又改过') } })
    expect(f.read()).toEqual(changed)
    fs.writeFileSync(f.snapshot, written)
    await expect(restore()).resolves.toMatchObject({ ok: true })
    expect(f.read()).toEqual(before)
  })

  it('asks once before backup or provisioning and leaves all files alone on cancellation', async () => {
    const f = deepSeekFixture()
    const before = f.read()
    const results = await Promise.all([f.run(), f.run()])
    expect(f.confirm).toHaveBeenCalledOnce()
    expect(results).toEqual([null, null])
    expect(f.backupStore.list()).toEqual([])
    expect(f.beforeSave).not.toHaveBeenCalled()
    expect(f.checkConnection).not.toHaveBeenCalled()
    expect(f.read()).toEqual(before)
  })

  it.each([true, false])('restores the pre-switch files from settings with a prior snapshot: %s', async exists => {
    const f = deepSeekFixture()
    if (exists) fs.writeFileSync(f.snapshot, original)
    else fs.unlinkSync(f.snapshot)
    const before = f.read()
    f.confirm.mockResolvedValue(true)
    await expect(f.run()).resolves.toMatchObject({ verified: true })
    expect(f.confirm).toHaveBeenCalledOnce()
    expect(f.beforeSave).toHaveBeenCalledOnce()
    expect(inspectProviderConfig('codex', f.roots).matchesRelay).toBe(true)
    const [{ id: backupId, fileCount }] = f.backupStore.list()
    expect(fileCount).toBe(3)
    expect(() => f.backupStore.restore(backupId)).toThrow('未授权的配置目标')
    const listing = await f.settings.listBackups()
    expect(listing).toMatchObject({ data: { backups: [{ backupId, reason: 'before-change' }] } })
    expect(JSON.stringify(listing)).not.toContain('personal-fixture')
    await expect(f.settings.restoreBackup({ backupId, acceptOtherOwner: false })).resolves.toMatchObject({ error: { code: 'OTHER_OWNER' } })
    await expect(f.settings.restoreBackup({ backupId, acceptOtherOwner: true })).resolves.toEqual({ ok: true, data: { providerId: 'codex' } })
    expect(f.read()).toEqual(before)
    expect(f.backupStore.list().find(entry => entry.reason === 'pre-restore')).toMatchObject({ fileCount: 3, valid: true })
    expect(f.service.getConfig(false).providers.codex.codexDeepSeek).toBe(true)
  })

  it.each([true, false])('undoes that restore, and can go back once more, with a prior snapshot: %s', async exists => {
    const f = deepSeekFixture()
    if (exists) fs.writeFileSync(f.snapshot, original)
    else fs.unlinkSync(f.snapshot)
    const own = f.read()
    f.confirm.mockResolvedValue(true)
    await f.run()
    const account = f.read()
    const restore = (backupId: string) => f.settings.restoreBackup({ backupId, acceptOtherOwner: true })
    const newest = () => f.backupStore.list()[0].id
    await expect(restore(newest())).resolves.toMatchObject({ ok: true })
    expect(f.read()).toEqual(own)
    const beforeRestore = f.backupStore.list().find(entry => entry.reason === 'pre-restore')!.id
    expect(() => f.backupStore.restore(beforeRestore)).toThrow('未授权的配置目标')
    await expect(restore(beforeRestore)).resolves.toEqual({ ok: true, data: { providerId: 'codex' } })
    expect(f.read()).toEqual(account)
    expect(TOML.parse(fs.readFileSync(f.file, 'utf8'))).toMatchObject({ preferences: { color: 'blue' } })
    const [again] = f.backupStore.list().filter(entry => entry.reason === 'pre-restore' && entry.id !== beforeRestore)
    await expect(restore(again.id)).resolves.toMatchObject({ ok: true })
    expect(f.read()).toEqual(own)
  })

  it('undoes the restore after Codex saved its own settings, and says why once DeepSeek is no longer in use', async () => {
    const f = deepSeekFixture()
    f.confirm.mockResolvedValue(true)
    await f.run()
    const account = f.read()
    await f.settings.restoreBackup({ backupId: f.backupStore.list()[0].id, acceptOtherOwner: true })
    const backupId = f.backupStore.list().find(entry => entry.reason === 'pre-restore')!.id
    fs.appendFileSync(f.file, '\n[projects."D:/work"]\ntrust_level = "trusted"\n')
    const own = f.read()
    await expect(f.settings.restoreBackup({ backupId, acceptOtherOwner: true })).resolves.toMatchObject({ ok: true })
    expect(f.read()).toEqual(account)
    // 换掉的那份连同 Codex 自己存的设置都留在新的「还原前」里。
    const kept = f.backupStore.list().find(entry => entry.reason === 'pre-restore' && entry.id !== backupId)!
    const files = path.join(f.root, 'backups', kept.id, 'files')
    expect(fs.readdirSync(files).map(name => fs.readFileSync(path.join(files, name), 'utf8'))).toContain(own[0])
    const count = f.backupStore.list().length
    await expect(f.settings.restoreBackup({ backupId, acceptOtherOwner: true })).resolves.toEqual({ ok: false, error: {
      code: 'RESTORE_FAILED', retryable: false, customerMessage: 'Codex 的来源或 DeepSeek 设置后来又改过，无法还原这份备份。当前设置没有改动。',
    } })
    expect(f.read()).toEqual(account)
    expect(f.backupStore.list()).toHaveLength(count)
  })

  it('rolls the snapshot back together with the live files on a failed connection check', async () => {
    const f = deepSeekFixture()
    fs.writeFileSync(f.snapshot, original)
    const before = f.read()
    f.confirm.mockResolvedValue(true)
    f.checkConnection.mockResolvedValue({ ok: false, layer: 'model', summary: '测试失败' })
    await expect(f.run()).rejects.toThrow(/已恢复到切换前的配置/)
    expect(f.read()).toEqual(before)
  })

  it('stops if a local edit lands while waiting for confirmation', async () => {
    const f = deepSeekFixture()
    f.confirm.mockImplementation(async () => {
      fs.writeFileSync(f.snapshot, edited)
      return true
    })
    await expect(f.run()).rejects.toThrow(/变化/)
    expect(f.beforeSave).not.toHaveBeenCalled()
    expect(fs.readFileSync(f.snapshot, 'utf8')).toBe(edited)
  })

  it('discards the decision when the login changes while the dialog is open', async () => {
    const f = deepSeekFixture()
    const before = f.read()
    f.confirm.mockImplementation(async () => {
      f.currentBackupAccountId.mockReturnValue('different-session')
      return true
    })
    await expect(f.run()).rejects.toThrow(/账号已更换/)
    expect(f.backupStore.list()).toEqual([])
    expect(f.beforeSave).not.toHaveBeenCalled()
    expect(f.read()).toEqual(before)
  })

  it('keeps a two-file pre-save from an older client restorable without touching the snapshot', async () => {
    const f = deepSeekFixture()
    const before = f.read()
    const { id: backupId } = f.backupStore.create('codex', 'pre-save')
    saveProviderConfig('codex', 'fixture', testModels.codex, 'merge', f.roots, {}, providerBaseUrls)
    fs.writeFileSync(f.snapshot, edited)
    await expect(f.settings.restoreBackup({ backupId, acceptOtherOwner: true })).resolves.toMatchObject({ ok: true })
    expect(f.read()).toEqual([before[0], before[1], edited])
  })
})

describe.each(['solov', 'solov-api'])('source switch file versions on %s', (site) => {
  it.each(['imagegen', 'skill', 'both', 'migration'])('rolls back Codex after automatic edits (%s) and a failed connection check', async (change) => {
    const f = fixture('codex', site)
    const skill = resolveXingmangAiCodexSkillPath(f.roots.userHome)
    const imagegen = codexImagegenSkillPath(f.roots.codexHome)
    const explicitImagegen = change === 'skill' || change === 'migration'
    if (explicitImagegen) fs.appendFileSync(f.file, '[[skills.config]]\nname = "imagegen"\nenabled = true\n')
    if (change === 'migration') {
      const old = path.join(path.dirname(path.dirname(skill)), XINGMANG_AI_LEGACY_SKILL_DIRECTORY, 'SKILL.md')
      fs.appendFileSync(f.file, `[[skills.config]]\npath = ${JSON.stringify(old)}\nenabled = true\n`)
    }
    if (change === 'imagegen' || change === 'migration') await f.store.setOfficialProvider('codex', true)
    else await f.service.setOfficialSourcePreference!('codex', true)
    const before = fs.readFileSync(f.file, 'utf8')
    let atCheck = ''
    f.checkConnection.mockImplementation(async () => {
      atCheck = fs.readFileSync(f.file, 'utf8')
      return { ok: false, layer: 'model', summary: '测试失败' }
    })
    const outcome = await f.run().catch((error: Error) => error.message)
    const entries = [explicitImagegen ? { name: 'imagegen', enabled: true } : { path: imagegen, enabled: false }]
    if (change !== 'imagegen') entries.push({ path: skill, enabled: true })
    expect(TOML.parse(atCheck)).toMatchObject({ skills: { config: expect.arrayContaining(entries) } })
    expect(outcome).toMatch(/已恢复到切换前的配置/)
    expect(f.restore).toHaveBeenCalledOnce()
    expect(f.store.read().officialProviders).toContain('codex')
    expect(fs.existsSync(providerConfigPaths('codex', f.roots)[1])).toBe(false)
    expect(fs.readFileSync(f.file, 'utf8')).toBe(before)
  })

  it.each(['replace', 'create'])('keeps both external Codex edits after the first %s in a batch', async (operation) => {
    const f = fixture('codex', site)
    if (operation === 'create') fs.unlinkSync(f.file)
    const auth = providerConfigPaths('codex', f.roots)[1]
    const otherAuth = '{"preference":"new"}'
    const rename = fs.renameSync
    let editedBoth = false
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      rename(from, to)
      if (String(to) !== f.file || editedBoth) return
      editedBoth = true
      fs.writeFileSync(f.file, edited)
      fs.writeFileSync(auth, otherAuth)
    })
    await expect(f.run()).rejects.toThrow(/变化.*保留/)
    expect(editedBoth).toBe(true)
    expect(fs.readFileSync(auth, 'utf8')).toBe(otherAuth)
    expect(fs.readFileSync(f.file, 'utf8')).toBe(edited)
    expect(f.checkConnection).not.toHaveBeenCalled()
    expect(f.preference).not.toHaveBeenCalled()
  })

  it('keeps Claude settings repaired while the switch to official is queued', async () => {
    const f = fixture('claude', site)
    const repaired = '{"language":"French","custom_title":"keep"}'
    // Queue the real writer first. The pending operation saves the customer's
    // changes before the switch can take its turn, without polling a timer.
    let queued!: () => void
    const entered = new Promise<void>((resolve) => { queued = resolve })
    const pending = f.service.serializeToolConfigWrite!(async () => {
      await entered
      fs.writeFileSync(f.file, repaired)
    })
    const switchToOfficial = f.service.switchToOfficialAccount
    vi.spyOn(f.service, 'switchToOfficialAccount').mockImplementationOnce((...args) => {
      const result = switchToOfficial(...args)
      queued()
      return result
    })
    const message = await f.run('official').catch((error: Error) => error.message).finally(queued)
    await pending
    expect(fs.readFileSync(f.file, 'utf8')).toBe(repaired)
    expect(message).toMatch(/变化.*重新检测.*原配置未改动/)
    expect(f.restore).not.toHaveBeenCalled()
    expect(f.preference).not.toHaveBeenCalled()
  })

  it('merges an empty Claude file when switching to the current account', async () => {
    const f = fixture('claude', site)
    fs.writeFileSync(f.file, '')
    await expect(f.run()).resolves.toMatchObject({ target: 'account', verified: true })
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8'))).toMatchObject({ model: testModels.claude })
  })

  it('confirms the saved Grok source when reusing a padded credential', async () => {
    const f = fixture('grok', site)
    const urls = relayProviderBaseUrls(site)
    saveProviderConfig('grok', 'fixture', testModels.grok, 'merge', f.roots, {}, urls)
    fs.writeFileSync(f.file, fs.readFileSync(f.file, 'utf8').replace('fixture', '  fixture  '))
    const inspect = () => inspectProviderConfig('grok', f.roots, urls)
    const ownership = new ToolConfigOwnershipStore(path.join(f.root, 'tool-config-ownership'))
    await ownership.write('grok', inspect(), 'manual')
    await f.service.saveConfig({ provider: 'grok', apiKey: '', model: testModels.grok, mode: 'merge' }, false)
    expect(inspect().apiKey).toBe('fixture')
    expect(f.service.getConfig(false).providers.grok.configurationOwnership).toBe('manual')
    expect(TOML.parse(fs.readFileSync(f.file, 'utf8'))).toMatchObject({ preferences: { color: 'blue' } })
  })
})

describe('account source switch with concurrent local edits', () => {
  it('restores an actual official write if recording the new source fails', async () => {
    const f = fixture('claude')
    const setOfficial = vi.spyOn(f.store, 'setOfficialProvider').mockRejectedValueOnce(new Error('record failed'))
    await expect(f.run('official')).rejects.toThrow(/record failed.*已恢复到切换前的配置/)
    expect(setOfficial).toHaveBeenCalledWith('claude', true)
    expect(f.restore).toHaveBeenCalledOnce()
    expect(setOfficial).toHaveBeenLastCalledWith('claude', false)
    expect(f.store.read().officialProviders ?? []).not.toContain('claude')
    expect(fs.readFileSync(f.file, 'utf8')).toBe('{')
  })

  it('keeps a customer edit made while the automatic Codex toggle is waiting to retry', async () => {
    const f = fixture('codex')
    const rename = fs.renameSync
    let busy = false
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (!busy && String(to) === f.file && path.basename(String(from)).startsWith('.config.toml.')) {
        busy = true
        fs.writeFileSync(f.file, edited)
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      rename(from, to)
    })
    f.checkConnection.mockResolvedValue({ ok: false, layer: 'model', summary: '测试失败' })
    await expect(f.run()).rejects.toThrow(/变化.*保留/)
    expect(busy).toBe(true)
    expect(fs.readFileSync(f.file, 'utf8')).toBe(edited)
    expect(f.preference).not.toHaveBeenCalled()
  })

  it('does not adopt a later Codex edit after automatically updating imagegen', async () => {
    const f = fixture('codex')
    const rename = fs.renameSync
    const note = '\n# just saved by the customer\n'
    let changed = false
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      rename(from, to)
      if (String(to) === f.file && !changed && fs.readFileSync(f.file, 'utf8').includes('imagegen')) {
        fs.appendFileSync(f.file, note)
        changed = true
      }
    })
    f.checkConnection.mockResolvedValue({ ok: false, layer: 'model', summary: '测试失败' })
    await expect(f.run()).rejects.toThrow(/变化.*保留/)
    expect(changed).toBe(true)
    expect(fs.readFileSync(f.file, 'utf8').endsWith(note)).toBe(true)
    expect(f.preference).not.toHaveBeenCalled()
  })

  it('checks the previous Grok replacement again on every rollback retry', async () => {
    const f = fixture()
    const rename = fs.renameSync
    let busy = false
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === path.join(path.dirname(f.file), 'AGENTS.md')) throw new Error('second replacement failed')
      if (!busy && String(to) === f.file && String(from).includes('.xingmang-rollback-')) {
        busy = true
        fs.writeFileSync(f.file, edited)
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      rename(from, to)
    })
    const result = await f.run().catch((error: Error) => error.message)
    expect(busy).toBe(true)
    expect(fs.readFileSync(f.file, 'utf8')).toBe(edited)
    expect(result).toMatch(/变化.*保留/)
    expect(f.preference).not.toHaveBeenCalled()
  })

  it('does not restore a backup when the first official replacement never succeeded', async () => {
    const f = fixture('claude')
    const rename = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === f.file) throw new Error('first replacement failed')
      rename(from, to)
    })
    await expect(f.run('official')).rejects.toThrow(/first replacement failed.*原配置未改动/)
    expect(f.restore).not.toHaveBeenCalled()
    expect(f.preference).not.toHaveBeenCalled()
    expect(fs.readFileSync(f.file, 'utf8')).toBe('{')
  })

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
    await expect(f.run()).rejects.toThrow(/变化.*重新检测/)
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

  it.each(['merge', 'repair'] as const)('treats whitespace-only Claude settings as empty during %s and backs up the original', (mode) => {
    for (const text of ['', ' \t\r\n ', '\uFEFF\r\n']) {
      const f = fixture('claude')
      fs.writeFileSync(f.file, text)
      expect(inspectProviderConfig('claude', f.roots).configBroken).toBeUndefined()
      const result = saveProviderConfig('claude', 'fixture', testModels.claude, mode, f.roots, {}, providerBaseUrls)
      const backup = result.backups.find(file => file.startsWith(f.file))
      expect(backup).toBeDefined()
      expect(fs.readFileSync(backup!, 'utf8')).toBe(text)
      expect(JSON.parse(fs.readFileSync(f.file, 'utf8'))).toMatchObject({ model: testModels.claude })
    }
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
  it('rejects a blank saved Grok credential before looking up models or changing the file', async () => {
    const f = fixture()
    saveProviderConfig('grok', 'fixture', testModels.grok, 'merge', f.roots, {}, providerBaseUrls)
    const text = fs.readFileSync(f.file, 'utf8').replace('fixture', '   ')
    fs.writeFileSync(f.file, text)
    await expect(f.service.saveConfig({ provider: 'grok', apiKey: '', model: testModels.grok, mode: 'merge' }, false))
      .rejects.toThrow('请先填写密钥')
    expect(f.duringSave).not.toHaveBeenCalled()
    expect(fs.readFileSync(f.file, 'utf8')).toBe(text)
  })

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
