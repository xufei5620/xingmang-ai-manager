import { describe, expect, it, vi } from 'vitest'
import { macKeychainUpdateHint } from '../../mac-keychain-update-copy'
import type { UpdateSnapshot } from '../../updater'
import type { UiDomainEnvironment } from './types'
import { buildUiUpdateSnapshot, createUpdatesRuntime } from './updates'

function updateSnapshot(change: Partial<UpdateSnapshot> = {}): UpdateSnapshot {
  return {
    phase: 'idle', currentVersion: '1.0.0', availableVersion: null, releaseName: null, releaseNotesText: null,
    checkedAt: null, progress: null, error: null, development: false, ...change,
  }
}

function createFixture(initial: Partial<UpdateSnapshot> = {}, confirmed = true) {
  let current = updateSnapshot(initial)
  const listeners = new Set<(snapshot: UpdateSnapshot) => void>()
  const updater = {
    getState: () => current,
    startup: vi.fn(async () => current),
    check: vi.fn(async () => current),
    download: vi.fn(async () => current),
    install: vi.fn(() => ({ accepted: true as const })),
    subscribe(listener: (snapshot: UpdateSnapshot) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const confirm = vi.fn(async () => confirmed)
  const broadcastUpdate = vi.fn()
  const runtimeLog = { log: vi.fn(), exception: vi.fn() }
  const environment = {
    hostOptions: { updaterService: updater, broadcastUpdate, confirmUpdateInstall: confirm },
    runtimeLog,
    accountSessionReady: Promise.resolve(),
  } as unknown as UiDomainEnvironment
  const runtime = createUpdatesRuntime(environment)
  const events = vi.fn()
  runtime.service.subscribe(events)
  function push(change: Partial<UpdateSnapshot>) {
    current = updateSnapshot(change)
    for (const listener of listeners) listener(current)
  }
  return { ...runtime, updater, confirm, events, push, listeners, broadcastUpdate, runtimeLog }
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('updates domain', () => {
  it('publishes a confirmed result even when the first check finishes without a checking event', async () => {
    const f = createFixture()
    await expect(f.service.getState()).resolves.toMatchObject({ ok: true, data: { state: { status: 'idle' } } })
    f.push({ phase: 'not-available', checkedAt: '2026-12-29T00:00:00.000Z' })
    expect(f.events).toHaveBeenCalledExactlyOnceWith({
      type: 'update-changed', snapshot: expect.objectContaining({ state: { status: 'current' } }),
    })
    f.dispose?.()
  })

  it('publishes a rollback pause and its removal even without a change of phase', async () => {
    const f = createFixture({ phase: 'not-available' })
    f.push({ phase: 'not-available', pausedAfterRollback: true })
    expect(f.events).toHaveBeenCalledExactlyOnceWith({
      type: 'update-changed', snapshot: expect.objectContaining({ pausedAfterRollback: true, state: { status: 'current' } }),
    })
    await expect(f.service.getState()).resolves.toMatchObject({ ok: true, data: { pausedAfterRollback: true } })
    f.push({ phase: 'not-available', pausedAfterRollback: false })
    expect(f.events).toHaveBeenCalledTimes(2)
    expect(f.events.mock.lastCall?.[0].snapshot.pausedAfterRollback).toBeFalsy()
    f.dispose?.()
  })

  it('waits for a new click if retrying a paused download finds a different version', async () => {
    const f = createFixture({ phase: 'error', availableVersion: '1.0.1', failedStep: 'download', pausedAfterRollback: true })
    f.updater.check.mockResolvedValue(updateSnapshot({ phase: 'available', availableVersion: '1.0.2', pausedAfterRollback: true }))
    await f.service.download()
    await settled()
    expect(f.updater.check).toHaveBeenCalledExactlyOnceWith({ manual: true })
    expect(f.updater.download).not.toHaveBeenCalled()
    f.push({ phase: 'available', availableVersion: '1.0.2', pausedAfterRollback: true })
    await f.service.download()
    expect(f.updater.download).toHaveBeenCalledExactlyOnceWith({ ignoreDiskSpace: false })
    f.dispose?.()
  })

  it('starts the first check itself, since the 1.0 interface does not ask for it', async () => {
    const f = createFixture()
    await settled()
    expect(f.updater.startup).toHaveBeenCalledOnce()
    const closed = createFixture()
    closed.dispose?.()
    await settled()
    expect(closed.updater.startup).not.toHaveBeenCalled()
    expect(closed.listeners.size).toBe(0)
  })

  it('answers at once and tells the result through events', async () => {
    const f = createFixture()
    f.updater.check.mockReturnValue(new Promise(() => undefined))
    await expect(f.service.check()).resolves.toEqual({ ok: true, data: { started: true } })
    expect(f.updater.check).toHaveBeenCalledExactlyOnceWith({ manual: true })
    f.push({ phase: 'available', availableVersion: '1.0.1' })
    f.push({ phase: 'available', availableVersion: '1.0.1', checkedAt: 'later' })
    expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'update-changed', snapshot: expect.objectContaining({ state: { status: 'available', version: '1.0.1' } }) })
    expect(f.broadcastUpdate).toHaveBeenCalledTimes(2)
  })

  it('logs a failed request instead of leaving it unhandled', async () => {
    const f = createFixture()
    f.updater.check.mockRejectedValue(new Error('offline'))
    await expect(f.service.check()).resolves.toMatchObject({ ok: true })
    await settled()
    expect(f.runtimeLog.exception).toHaveBeenCalledWith('updater', 'ui.check.failed', expect.any(Error))
  })

  it('installs only a finished download, and only after the unfinished work was confirmed', async () => {
    const early = createFixture({ phase: 'available', availableVersion: '1.0.1' })
    await expect(early.service.install()).resolves.toMatchObject({ ok: false, error: { code: 'NOT_READY' } })
    const refused = createFixture({ phase: 'downloaded', availableVersion: '1.0.1' }, false)
    await refused.service.install()
    await settled()
    expect(refused.updater.install).not.toHaveBeenCalled()
    const ready = createFixture({ phase: 'downloaded', availableVersion: '1.0.1' })
    await ready.service.install()
    await settled()
    expect(ready.updater.install).toHaveBeenCalledOnce()
  })

  it('asks once however often the restart is pressed, and asks again next time', async () => {
    const f = createFixture({ phase: 'downloaded', availableVersion: '1.0.1' })
    let answer: (confirmed: boolean) => void = () => undefined
    f.confirm.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    for (let press = 0; press < 12; press += 1) await expect(f.service.install()).resolves.toMatchObject({ ok: true })
    expect(f.confirm).toHaveBeenCalledOnce()
    answer(false)
    await settled()
    expect(f.updater.install).not.toHaveBeenCalled()
    await f.service.install()
    expect(f.confirm).toHaveBeenCalledTimes(2)
    answer(true)
    await settled()
    expect(f.updater.install).toHaveBeenCalledOnce()
  })

  it('does not install a version that replaced the one the customer was asked about', async () => {
    const f = createFixture({ phase: 'downloaded', availableVersion: '1.0.1' })
    let answer: (confirmed: boolean) => void = () => undefined
    f.confirm.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    await f.service.install()
    f.push({ phase: 'not-available' })
    f.push({ phase: 'downloaded', availableVersion: '1.0.2' })
    answer(true)
    await settled()
    expect(f.updater.install).not.toHaveBeenCalled()
  })

  it('checks again before it downloads what has failed or was cancelled, and stops there when nothing newer is left', async () => {
    for (const phase of ['error', 'cancelled'] as const) {
      const f = createFixture({ phase, availableVersion: '1.0.1', failedStep: 'download' })
      f.updater.check.mockResolvedValue(updateSnapshot({ phase: 'available', availableVersion: '1.0.1' }))
      await expect(f.service.download()).resolves.toMatchObject({ ok: true })
      await settled()
      expect(f.updater.check).toHaveBeenCalledExactlyOnceWith({ manual: true })
      expect(f.updater.download).toHaveBeenCalledExactlyOnceWith({ ignoreDiskSpace: false })
    }
    const gone = createFixture({ phase: 'error', availableVersion: '1.0.1', failedStep: 'download' })
    await gone.service.download()
    await settled()
    expect(gone.updater.download).not.toHaveBeenCalled()
  })

  it('downloads past the space warning only after it was shown', async () => {
    const nothing = createFixture()
    await expect(nothing.service.download()).resolves.toMatchObject({ ok: false, error: { code: 'NOT_READY' } })
    const f = createFixture({ phase: 'available', availableVersion: '1.0.1' })
    await f.service.download()
    expect(f.updater.download).toHaveBeenLastCalledWith({ ignoreDiskSpace: false })
    f.push({ phase: 'available', availableVersion: '1.0.1', diskShortfall: { neededBytes: 2, freeBytes: 1 } })
    await f.service.download()
    expect(f.updater.download).toHaveBeenLastCalledWith({ ignoreDiskSpace: true })
  })
})

describe('update snapshot', () => {
  it('only attributes a pause to an unreadable version record while it is in force', () => {
    const paused = buildUiUpdateSnapshot(updateSnapshot({ pausedAfterRollback: true, rollbackRecordUnreadable: true }))
    expect(paused).toMatchObject({ pausedAfterRollback: true, rollbackRecordUnreadable: true })
    const required = buildUiUpdateSnapshot(updateSnapshot({ requiredVersion: '1.0.1', rollbackRecordUnreadable: true }))
    expect(required.pausedAfterRollback).toBeFalsy()
    expect(required.rollbackRecordUnreadable).toBeFalsy()
  })

  it.each([
    ['downloaded', 'install', 'UPDATE_HANDOFF_BLOCKED'],
    ['downloaded', 'install', 'UPDATE_SIGNATURE_REJECTED'],
    ['error', 'download', 'UPDATE_SIGNATURE_REJECTED'],
    ['error', 'download', 'UPDATE_SIGNATURE_UNCONFIGURED'],
  ] as const)('marks %s/%s with %s as manual installation only', (phase, failedStep, code) => {
    const message = '请联系客服获取新版本安装包。'
    const { state } = buildUiUpdateSnapshot(updateSnapshot({
      phase, failedStep, availableVersion: '1.0.1', error: { code, message },
    }))
    expect(state).toMatchObject({ status: 'failed', version: '1.0.1', message, manualInstallOnly: true })
  })

  it.each([
    [{ phase: 'idle', checkedAt: '2026-12-29T00:00:00.000Z' }, { status: 'idle' }],
    [{ phase: 'available', availableVersion: null }, { status: 'idle' }],
    [{ phase: 'cancelled', availableVersion: null }, { status: 'idle' }],
    [{ phase: 'checking' }, { status: 'checking' }],
    [{ phase: 'not-available' }, { status: 'current' }],
    [{ phase: 'error', failedStep: 'check', error: { code: 'x', message: '网络异常' } }, { status: 'check-failed', message: '网络异常' }],
    [{ phase: 'error', failedStep: 'download', availableVersion: '1.0.1', error: { code: 'x', message: '网络异常' } }, { status: 'failed', version: '1.0.1', message: '网络异常' }],
    [{ phase: 'downloaded', failedStep: 'install', availableVersion: '1.0.1', error: { code: 'x', message: '安装未完成' } }, { status: 'failed', version: '1.0.1', message: '安装未完成', failedStep: 'install' }],
    [{ phase: 'downloaded', availableVersion: '1.0.1' }, { status: 'ready', version: '1.0.1' }],
    [{ phase: 'downloading', availableVersion: '1.0.1', progress: { percent: 41.7, bytesPerSecond: 9, transferred: 4, total: 10 } }, { status: 'downloading', version: '1.0.1', percent: 41, transferredBytes: 4, totalBytes: 10, bytesPerSecond: null }],
  ] as ReadonlyArray<[Partial<UpdateSnapshot>, object]>)('reads %o', (change, state) => {
    expect(buildUiUpdateSnapshot(updateSnapshot(change)).state).toEqual(state)
  })

  it('says before installing on a Mac that the system will ask for a password, and nothing elsewhere', () => {
    expect(buildUiUpdateSnapshot(updateSnapshot(), 'darwin').installNote).toBe(macKeychainUpdateHint)
    expect(buildUiUpdateSnapshot(updateSnapshot(), 'win32').installNote).toBeNull()
    expect(buildUiUpdateSnapshot(updateSnapshot(), 'linux').installNote).toBeNull()
  })

  it('lists the coming version before the installed one', () => {
    const snapshot = buildUiUpdateSnapshot(updateSnapshot({
      phase: 'available', availableVersion: '1.0.1', releaseNotesText: '## 1.0.1\n- 修复登录\n\n- 更快', requiredVersion: '1.0.1',
      installedRelease: { justUpdated: false, previousVersion: null, notes: ['全新界面'] },
    }))
    expect(snapshot.releases).toEqual([{ version: '1.0.1', changes: ['修复登录', '更快'] }, { version: '1.0.0', changes: ['全新界面'] }])
    expect(snapshot.required).toBe(true)
  })
})
