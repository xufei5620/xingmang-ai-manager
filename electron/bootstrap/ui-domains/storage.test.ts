import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import type { StorageDomainEvent } from '../../ui-bridge/core/storage-contract'
import { storageDomain } from '../../ui-bridge/domains/storage'
import { createStorageRuntime } from './storage'
import type { UiDomainEnvironment } from './types'

const electron = vi.hoisted(() => ({ showOpenDialog: vi.fn(), openPath: vi.fn() }))
vi.mock('electron', () => ({ dialog: { showOpenDialog: electron.showOpenDialog } }))

const report = { mediaRoot: 'ready', waiting: 1, needsReview: 0 }

function fixture(options: { takeOver?: () => Promise<unknown>; ready?: Promise<void> } = {}) {
  let lease: UiAccountLease | null = { siteId: 'xm', userId: 7, sessionRevision: 1 }
  const business = {
    recoveryMedia: {},
    recovery: {
      takeOver: vi.fn(options.takeOver ?? (async () => report)),
      chooseFirstRoot: vi.fn(),
      mediaRoots: { describe: vi.fn(async () => ({ directory: '/data/甲', name: '甲' })) },
    },
    videoService: { resumeUser: vi.fn(async () => []) },
    chatVideoService: { resumeUser: vi.fn(async () => { throw new Error('offline') }) },
    generationDesk: { countUnsavedResults: vi.fn(() => 0) },
    unsavedImages: { flush: vi.fn(async () => 1) },
  }
  const runtimeLog = { log: vi.fn(), exception: vi.fn() }
  const runtime = createStorageRuntime({
    platform: 'linux', runtimeLog, externalShell: { openPath: electron.openPath },
    accountSessionReady: options.ready ?? Promise.resolve(),
    mainWindow: () => null,
    currentBusiness: () => business,
    captureAccount: () => (lease ? { lease, isCurrent: () => true } : null),
  } as unknown as UiDomainEnvironment)
  const events: StorageDomainEvent[] = []
  runtime.service.subscribe((event) => events.push(event))
  return { runtime, business, runtimeLog, events, setLease: (next: UiAccountLease | null) => { lease = next } }
}

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe('storage domain', () => {
  it('refuses missing, extra and malformed fields', () => {
    const { chooseFolder, useExistingFolder } = storageDomain.methods
    const placeId = '00000000-0000-4000-8000-000000000000'
    expect(chooseFolder.input({ placeId })).toEqual({ placeId, syncedConfirmed: undefined })
    expect(useExistingFolder.input({ foundId: placeId })).toEqual({ foundId: placeId })
    for (const value of [undefined, null, {}, { placeId: '' }, { placeId: '../x' }, { placeId, directory: '/x' }, { placeId, syncedConfirmed: 'yes' }]) {
      expect(() => chooseFolder.input(value)).toThrow()
    }
    for (const value of [undefined, {}, { foundId: 7 }, { foundId: placeId, path: '/x' }]) expect(() => useExistingFolder.input(value)).toThrow()
  })

  it('waits for the saved login, then takes over and only fetches what was already paid for', async () => {
    let finish!: () => void
    const f = fixture({ ready: new Promise<void>((resolve) => { finish = resolve }) })
    f.runtime.transitionSettled?.()
    await new Promise((resolve) => setImmediate(resolve))
    expect(f.business.recovery.takeOver).not.toHaveBeenCalled()
    finish()
    await vi.waitFor(() => expect(f.business.unsavedImages.flush).toHaveBeenCalledExactlyOnceWith(7))
    expect(f.business.recovery.takeOver).toHaveBeenCalledTimes(1)
    expect(f.business.videoService.resumeUser).toHaveBeenCalledExactlyOnceWith(7)
    await vi.waitFor(() => expect(f.runtimeLog.exception).toHaveBeenCalledWith('main', 'storage.fetch-waiting.failed', expect.any(Error)))
    f.runtime.online?.()
    expect(f.business.chatVideoService.resumeUser).toHaveBeenCalledTimes(2)
    expect(f.runtime.activeWork?.().filter(({ count }) => count > 0)).toEqual([])
    // Paid for, but the disk is full or gone: quitting now would lose it.
    f.business.generationDesk.countUnsavedResults.mockReturnValue(2)
    expect(f.runtime.activeWork?.()).toContainEqual({ label: '作品保存', count: 2, mayCost: true })
    f.runtime.dispose?.()
  })

  it('sends nothing and fetches nothing for an account that changed halfway', async () => {
    let finish!: (value: unknown) => void
    const f = fixture({ takeOver: () => new Promise((resolve) => { finish = resolve }) })
    await vi.waitFor(() => expect(f.business.recovery.takeOver).toHaveBeenCalled())
    f.setLease({ siteId: 'xm', userId: 8, sessionRevision: 2 })
    finish(report)
    await new Promise((resolve) => setImmediate(resolve))
    expect(f.business.videoService.resumeUser).not.toHaveBeenCalled()
    expect(f.events.filter(({ type }) => type === 'storage-changed')).toEqual([])
    f.runtime.dispose?.()
  })

  it('leaves no timer and no listener behind', async () => {
    vi.useFakeTimers()
    const f = fixture({ takeOver: async () => { throw new Error('disk') } })
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(1)
    const seen = f.events.length
    f.runtime.dispose?.()
    f.runtime.transitionSettled?.()
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(vi.getTimerCount()).toBe(0)
    expect(f.business.recovery.takeOver).toHaveBeenCalledTimes(1)
    expect(f.events).toHaveLength(seen)
  })

  it('opens the system folder window and says so in Chinese when the folder cannot be opened', async () => {
    const directory = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xm-pick-'))
    const f = fixture()
    await vi.waitFor(() => expect(f.business.unsavedImages.flush).toHaveBeenCalled())
    electron.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    expect(await f.runtime.service.browseForPlace()).toEqual({ ok: true, data: null })
    electron.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [directory] })
    const picked = await f.runtime.service.browseForPlace()
    expect(JSON.stringify(picked)).not.toContain(directory)
    electron.openPath.mockRejectedValueOnce(new Error('Failed to open path'))
    expect(await f.runtime.service.openFolder()).toMatchObject({ ok: false, error: { customerMessage: '素材文件夹没有打开，请稍后重试。' } })
    f.runtime.dispose?.()
    fs.rmSync(directory, { recursive: true, force: true })
  })
})
