import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { apiKeyDigest, ConfigBackupStore } from '../../backups'
import { providerBaseUrls } from '../../catalog'
import { codexDeepSeekConfigSnapshotName, providerConfigPaths, saveProviderConfig } from '../../config-files'
import * as localData from '../../safe-local-data'
import { deviceDataDomain } from '../../ui-bridge/domains/device-data'
import { createDeviceDataRuntime } from './device-data'
import type { UiDomainEnvironment } from './types'

vi.mock('electron', () => ({ shell: {} }))

function backup(id: string, change: Record<string, unknown> = {}) {
  return { id, provider: 'codex', reason: 'pre-save', createdAt: '2026-12-26T10:00:00.000Z', valid: true, existingFileCount: 2, ...change }
}

function createFixture({ backups = [backup('b1')], sizes = {} as Record<string, number | null>, installing = false, kept = 0, existingFileCount = 1, licensesPath = undefined as string | undefined } = {}) {
  const storageUsage = {
    inspect: vi.fn(async (part: string) => ({ bytes: part in sizes ? sizes[part] : 10, ...(part === 'downloads' ? { installing } : {}) })),
    clean: vi.fn(async (_target: string) => ({ freedBytes: kept ? 0 : 5, kept })),
  }
  const backupStore = {
    list: vi.fn(() => backups),
    hasConfig: vi.fn((provider: string) => provider === 'codex' && existingFileCount > 0),
    create: vi.fn((provider: string) => backup(`new-${provider}`, { provider, existingFileCount: provider === 'codex' ? existingFileCount : 0 })),
    restore: vi.fn(() => ({ provider: 'codex' })),
    delete: vi.fn(async () => undefined),
  }
  const openPath = vi.fn(async (_path: string) => undefined)
  const exception = vi.fn()
  const environment = {
    runtimeLog: { log: vi.fn(), exception },
    systemService: { restoreConfigBackup: vi.fn(async ({ restore }: { restore(): unknown }) => restore()) },
    hostOptions: {
      storageUsage, backupStore, previewOnboarding: false, externalShell: { openPath }, runtimeLog: { directory: '/home/demo/logs' },
      accountService: { getSessionState: () => ({ authenticated: false }) },
    },
  } as unknown as UiDomainEnvironment
  const runtime = createDeviceDataRuntime(environment, licensesPath)!
  const events = vi.fn()
  runtime.service.subscribe(events)
  return { ...runtime, storageUsage, backupStore, openPath, exception, events }
}

async function deepSeekFixture(providerSettings: string, withAuth: boolean) {
  const userHome = await mkdtemp(path.join(await realpath(tmpdir()), 'xingmang-device-backup-'))
  const roots = { userHome, codexHome: path.join(userHome, '.codex') }
  const [config, auth] = providerConfigPaths('codex', roots)
  const snapshot = path.join(roots.codexHome, codexDeepSeekConfigSnapshotName)
  await mkdir(roots.codexHome)
  await writeFile(config, `model_provider = "ds"\n[model_providers.ds]\nbase_url = "https://api.deepseek.com"\n${providerSettings}\n`)
  const key = 'fixture-managed'
  if (withAuth) await writeFile(auth, JSON.stringify({ OPENAI_API_KEY: key }))
  const store = new ConfigBackupStore({ userDataDirectory: userHome, providerRoots: roots })
  const { id } = store.create('codex', 'pre-save', undefined, null, true)
  const read = () => Promise.all([config, auth, snapshot].map(async file => {
    try { return await readFile(file) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }))
  const original = await read()
  saveProviderConfig('codex', key, 'fixture-model', 'merge', roots, {}, providerBaseUrls)
  const switched = await read()
  const beforeWrite = vi.fn()
  let revision = 1
  const runtime = createDeviceDataRuntime({
    userDataDirectory: userHome,
    runtimeLog: { log: vi.fn(), exception: vi.fn() },
    hostOptions: {
      storageUsage: {}, backupStore: store, externalShell: {}, previewOnboarding: false,
      accountService: {
        getSessionState: () => ({ authenticated: true, account: { userId: 1, username: 'fixture' } }),
        getSessionRevision: () => revision,
      },
      managedCliKeys: { read: async () => [{ key }] },
    },
    systemService: {
      restoreConfigBackup: async ({ restore }: { restore(): unknown }) => {
        await beforeWrite()
        return restore()
      },
    },
  } as unknown as UiDomainEnvironment)!
  return {
    service: runtime.service, id, store, read, original, switched, key, beforeWrite,
    changeSession: () => { revision += 1 },
    async dispose() {
      runtime.dispose?.()
      await rm(userHome, { recursive: true, force: true })
    },
  }
}

describe('device data domain', () => {
  it('adds up the folders behind each part and admits when one could not be measured', async () => {
    await expect(createFixture().service.getStorageUsage()).resolves.toEqual({ ok: true, data: { parts: [{ part: 'works', bytes: 10 }, { part: 'conversations', bytes: 30 }, { part: 'reclaimable', bytes: 20 }] } })
    await expect(createFixture({ sizes: { logs: null } }).service.getStorageUsage()).resolves.toMatchObject({ data: { parts: [{ bytes: 10 }, { bytes: null }, { bytes: 20 }] } })
  })

  it('cleans only what can be made again, never conversations, works or backups', async () => {
    const f = createFixture()
    await expect(f.service.cleanUp()).resolves.toEqual({ ok: true, data: { freedBytes: 10 } })
    expect(f.storageUsage.clean.mock.calls).toEqual([['thumbnails'], ['downloads']])
  })

  it('counts everything kept across both targets even when some space was freed', async () => {
    const f = createFixture()
    f.storageUsage.clean.mockResolvedValueOnce({ freedBytes: 5, kept: 2 }).mockResolvedValueOnce({ freedBytes: 0, kept: 3 })
    await expect(f.service.cleanUp()).resolves.toEqual({ ok: true, data: { freedBytes: 5, kept: 5 } })
    const blocked = await createFixture({ kept: 2 }).service.cleanUp()
    expect(blocked).toMatchObject({ ok: false, error: { code: 'BUSY', customerMessage: expect.stringContaining('4 项') } })
  })

  it('does not clean while a tool is installing and says so when files are in use', async () => {
    const busy = createFixture({ installing: true })
    await expect(busy.service.cleanUp()).resolves.toMatchObject({ ok: false, error: { code: 'BUSY' } })
    expect(busy.storageUsage.clean).not.toHaveBeenCalled()
    await expect(createFixture({ kept: 2 }).service.cleanUp()).resolves.toMatchObject({ ok: false, error: { code: 'BUSY' } })
  })

  it('lists only backups that can be restored', async () => {
    const f = createFixture({ backups: [backup('ok'), backup('damaged', { valid: false }), backup('retired', { provider: 'gemini' })] })
    await expect(f.service.listBackups()).resolves.toEqual({ ok: true, data: { limit: 200, backups: [{ backupId: 'ok', providerId: 'codex', reason: 'before-change', createdAt: '2026-12-26T10:00:00.000Z', owner: 'unknown', ownerName: null }] } })
  })

  it('backs up the tools that have a configuration and leaves no empty backups behind', async () => {
    const f = createFixture()
    await expect(f.service.createBackup()).resolves.toEqual({ ok: true, data: { created: 1 } })
    // 连空的都不先建：存满时建一份就会挤掉一份最旧的。
    expect(f.backupStore.create.mock.calls.map(([provider]) => provider)).toEqual(['codex'])
    expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'backups-changed' })
    await expect(createFixture({ existingFileCount: 0 }).service.createBackup()).resolves.toMatchObject({ ok: false, error: { code: 'NOTHING_TO_BACK_UP' } })
  })

  it('restores through the configuration queue and never shows a local path', async () => {
    const f = createFixture({ backups: [backup('b1', { keyOwnership: 'current' })] })
    await expect(f.service.restoreBackup({ backupId: 'b1', acceptOtherOwner: false })).resolves.toEqual({ ok: true, data: { providerId: 'codex' } })
    f.backupStore.restore.mockImplementation(() => { throw new Error('EPERM C:\\Users\\demo\\.codex') })
    const failed = await f.service.restoreBackup({ backupId: 'b1', acceptOtherOwner: false })
    expect(failed).toMatchObject({ ok: false, error: { code: 'RESTORE_FAILED' } })
    expect(JSON.stringify(failed)).not.toContain('Users')
    expect(f.exception).toHaveBeenCalledOnce()
  })

  it('restores a backup of somebody else, or of nobody known, only after the customer was told', async () => {
    for (const backups of [[backup('b1', { keyOwnership: 'other', keyAccountName: 'lin' })], [backup('b1')], []]) {
      const f = createFixture({ backups })
      await expect(f.service.restoreBackup({ backupId: 'b1', acceptOtherOwner: false })).resolves.toMatchObject({ ok: false, error: { code: 'OTHER_OWNER' } })
      expect(f.backupStore.restore).not.toHaveBeenCalled()
      await expect(f.service.restoreBackup({ backupId: 'b1', acceptOtherOwner: true })).resolves.toMatchObject({ ok: true })
    }
    const named = createFixture({ backups: [backup('b1', { keyOwnership: 'other', keyAccountName: 'lin' })] })
    await expect(named.service.listBackups()).resolves.toMatchObject({ data: { backups: [{ owner: 'other', ownerName: 'lin' }] } })
  })

  it.each([
    ['env_key = "FIXTURE_ENV"', false],
    ['experimental_bearer_token = "fixture-inline"', true],
  ] as const)('requires consent for a real DeepSeek backup with %s and preserves undo', async (settings, withAuth) => {
    const f = await deepSeekFixture(settings, withAuth)
    try {
      const listed = await f.service.listBackups()
      const blocked = await f.service.restoreBackup({ backupId: f.id, acceptOtherOwner: false })
      expect(blocked).toMatchObject({ ok: false, error: { code: 'OTHER_OWNER' } })
      expect(listed).toMatchObject({ data: { backups: [{ backupId: f.id, owner: 'unknown', ownerName: null }] } })
      expect(await f.read()).toEqual(f.switched)
      expect(f.store.list()).toHaveLength(1)
      const restored = await f.service.restoreBackup({ backupId: f.id, acceptOtherOwner: true })
      expect(restored).toEqual({ ok: true, data: { providerId: 'codex' } })
      expect(await f.read()).toEqual(f.original)
      const undo = f.store.list().find(entry => entry.reason === 'pre-restore')!
      const undone = await f.service.restoreBackup({ backupId: undo.id, acceptOtherOwner: false })
      expect(undone).toEqual({ ok: true, data: { providerId: 'codex' } })
      expect(await f.read()).toEqual(f.switched)
      for (const value of [f.key, apiKeyDigest(f.key), 'fixture-inline', 'FIXTURE_ENV']) {
        expect(JSON.stringify([listed, blocked, restored, undone])).not.toContain(value)
      }
    } finally {
      await f.dispose()
    }
  })

  it.each(['login', 'owner record'])('rejects a changed %s while a DeepSeek restore waits for the write queue', async change => {
    const f = await deepSeekFixture('requires_openai_auth = true', true)
    try {
      await expect(f.service.listBackups()).resolves.toMatchObject({ data: { backups: [{ owner: 'current' }] } })
      f.beforeWrite.mockImplementationOnce(async () => {
        if (change === 'login') return f.changeSession()
        const file = path.join(f.store.rootDirectory(), f.id, 'manifest.json')
        const manifest = JSON.parse(await readFile(file, 'utf8'))
        delete manifest.key
        await writeFile(file, JSON.stringify(manifest))
      })
      await expect(f.service.restoreBackup({ backupId: f.id, acceptOtherOwner: false }))
        .resolves.toMatchObject({ ok: false, error: { code: 'OTHER_OWNER' } })
      expect(await f.read()).toEqual(f.switched)
      expect(f.store.list()).toHaveLength(1)
    } finally {
      await f.dispose()
    }
  })

  it('opens the log folder without being told where it is', async () => {
    const ensure = vi.spyOn(localData, 'ensureSafeDataDirectory').mockImplementationOnce(() => {})
    try {
      const f = createFixture()
      await expect(f.service.openLogs()).resolves.toEqual({ ok: true, data: { opened: true } })
      expect(f.openPath).toHaveBeenCalledExactlyOnceWith('/home/demo/logs')
    } finally {
      ensure.mockRestore()
    }
  })

  it('hands over the licences that came with the app, and never a local path when they are missing', async () => {
    const folder = await mkdtemp(path.join(await realpath(tmpdir()), 'xingmang-licenses-'))
    try {
      const licensesPath = path.join(folder, 'THIRD-PARTY-NOTICES.txt')
      const missing = await createFixture({ licensesPath }).service.readLicenses()
      expect(missing).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE', customerMessage: '许可清单读取失败' } })
      expect(JSON.stringify(missing)).not.toContain(folder)
      await writeFile(licensesPath, 'react\nMIT\n')
      await expect(createFixture({ licensesPath }).service.readLicenses()).resolves.toEqual({ ok: true, data: { text: 'react\nMIT\n' } })
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('refuses a backup id that is not a plain name', () => {
    const { input } = deviceDataDomain.methods.restoreBackup
    for (const backupId of ['../b1', 'a/b', 'a\\b', '.', '', 1, null]) expect(() => input({ backupId, acceptOtherOwner: false })).toThrow()
    expect(() => input({ backupId: '20261226-abc' })).toThrow()
    expect(input({ backupId: '20261226-abc', acceptOtherOwner: true })).toEqual({ backupId: '20261226-abc', acceptOtherOwner: true })
  })
})
