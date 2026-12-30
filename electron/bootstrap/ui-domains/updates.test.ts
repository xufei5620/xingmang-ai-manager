import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apiSiteAppReleaseDownloadUrl, appReleaseDownloadUrl } from '../../app-download-page'
import { applyClaudeCliHooks, cliHookEventsDirectory } from '../../cli-hooks'
import { providerConfigPaths } from '../../config-files'
import { cliHook, providerRoots, removeTemporaryHomes, temporaryHome } from '../../config-files.test-support'
import { macKeychainUpdateHint } from '../../mac-keychain-update-copy'
import { updatesDomain } from '../../ui-bridge/domains/updates'
import type { UpdateSnapshot } from '../../updater'
import type { UiDomainEnvironment } from './types'
import { buildUiUpdateSnapshot, createUpdatesRuntime } from './updates'

function updateSnapshot(change: Partial<UpdateSnapshot> = {}): UpdateSnapshot {
  return {
    phase: 'idle', currentVersion: '1.0.0', availableVersion: null, releaseName: null, releaseNotesText: null,
    checkedAt: null, progress: null, error: null, development: false, ...change,
  }
}

function createFixture(initial: Partial<UpdateSnapshot> = {}, confirmed = true, options: {
  platform?: NodeJS.Platform
  packageSite?: 'xm' | 'api'
  allowlist?: readonly string[]
  cleanup?: ReturnType<typeof cleanupFixture>
  settings?: { checkUpdatesOnStartup?: boolean; autoUpdate?: boolean }
  startupQuiet?: Promise<void>
} = {}) {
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
  const openExternal = vi.fn(async (_url: string) => undefined)
  const environment = {
    platform: options.platform ?? options.cleanup?.platform ?? 'win32',
    externalShell: { openExternal },
    hostOptions: {
      updaterService: updater, broadcastUpdate, confirmUpdateInstall: confirm, packageSite: options.packageSite,
      startupQuiet: options.startupQuiet && { whenOver: () => options.startupQuiet },
      providerRoots: options.cleanup?.roots,
      externalUrlAllowlist: options.allowlist ?? [appReleaseDownloadUrl, apiSiteAppReleaseDownloadUrl],
    },
    userDataDirectory: options.cleanup?.directory,
    systemService: { ...options.cleanup?.system, readStoredConfig: () => options.settings ?? {} },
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
  return { ...runtime, updater, confirm, events, push, listeners, broadcastUpdate, runtimeLog, openExternal }
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0))

const macRejection = {
  phase: 'downloaded', availableVersion: '1.0.1', failedStep: 'install',
  error: { code: 'UPDATE_SIGNATURE_REJECTED', message: '请联系客服获取新版本安装包。' },
} as const

const blockedHandoff = {
  phase: 'downloaded', availableVersion: '1.0.1', requiredVersion: '1.0.1', failedStep: 'install',
  error: { code: 'UPDATE_HANDOFF_BLOCKED', message: '本机的安全设置不允许自动安装。' },
} as const

function cleanupFixture(platform: NodeJS.Platform = 'darwin') {
  const directory = temporaryHome()
  const roots = providerRoots(directory)
  const file = providerConfigPaths('claude', roots)[0]
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const settings = { language: '中文' }
  applyClaudeCliHooks(settings, { ...cliHook, platform: 'darwin', eventsDirectory: cliHookEventsDirectory(directory) })
  fs.writeFileSync(file, JSON.stringify(settings))
  const system = {
    inspectInstallationQueue: vi.fn(() => ({ activeKeys: [] as string[], pendingKeys: [] as string[] })),
    serializeToolConfigWrite: vi.fn((write: () => Promise<unknown>) => Promise.resolve().then(write)),
  }
  return { platform, directory, roots, file, system }
}

describe('Mac settings cleanup before manual removal', () => {
  afterEach(removeTemporaryHomes)

  it('advertises the action on the Mac page and on later events, then removes only CLI integration settings', async () => {
    const mac = cleanupFixture()
    const f = createFixture({}, true, { cleanup: mac })
    await expect(f.service.getState()).resolves.toMatchObject({ data: { canRemoveCliHooks: true } })
    f.push({ phase: 'checking' })
    expect(f.events).toHaveBeenCalledWith(expect.objectContaining({ snapshot: expect.objectContaining({ canRemoveCliHooks: true }) }))
    expect(updatesDomain.methods.removeCliHooks.input).toBe('none')
    const first = f.service.removeCliHooks()
    expect(f.service.removeCliHooks()).toBe(first)
    await expect(first).resolves.toEqual({ ok: true, data: { removed: true } })
    expect(JSON.parse(fs.readFileSync(mac.file, 'utf8'))).toEqual({ language: '中文' })
    expect(mac.system.serializeToolConfigWrite).toHaveBeenCalledOnce()
    expect(f.updater.install).not.toHaveBeenCalled()
    expect(fs.existsSync(path.join(mac.directory, 'cli-hooks-removed-by-uninstall.json'))).toBe(false)
  })

  it.each(['win32', 'linux'] as const)('rejects direct calls on %s without touching tool settings', async (platform) => {
    const machine = cleanupFixture(platform)
    const f = createFixture({}, true, { cleanup: machine })
    const state = await f.service.getState()
    expect(state.ok && state.data.canRemoveCliHooks).toBeFalsy()
    await expect(f.service.removeCliHooks()).resolves.toMatchObject({ ok: false, error: { retryable: false } })
    expect(machine.system.serializeToolConfigWrite).not.toHaveBeenCalled()
  })

  it('rechecks pending and running installs at write time, and rejects a disposed page', async () => {
    const mac = cleanupFixture()
    const f = createFixture({}, true, { cleanup: mac })
    const before = fs.readFileSync(mac.file, 'utf8')
    const clearing = f.service.removeCliHooks()
    mac.system.inspectInstallationQueue.mockReturnValue({ pendingKeys: ['cli'], activeKeys: [] })
    await expect(clearing).resolves.toMatchObject({ ok: false, error: { retryable: true } })
    mac.system.inspectInstallationQueue.mockReturnValue({ pendingKeys: [], activeKeys: ['cli'] })
    await expect(f.service.removeCliHooks()).resolves.toMatchObject({ ok: false, error: { retryable: true } })
    mac.system.inspectInstallationQueue.mockReturnValue({ pendingKeys: [], activeKeys: [] })
    const pending = f.service.removeCliHooks()
    f.dispose?.()
    await expect(pending).resolves.toMatchObject({ ok: false })
    expect(fs.readFileSync(mac.file, 'utf8')).toBe(before)
  })

  it('reports an unreadable configuration without exposing its contents, then allows a retry', async () => {
    const mac = cleanupFixture()
    const f = createFixture({}, true, { cleanup: mac })
    fs.writeFileSync(mac.file, '{"private-setting":')
    const failed = await f.service.removeCliHooks()
    expect(failed).toMatchObject({ ok: false, error: { code: 'FAILED', retryable: true, customerMessage: expect.stringContaining('Claude Code') } })
    expect(JSON.stringify(failed)).not.toContain('private-setting')
    expect(JSON.stringify(failed)).not.toContain(path.basename(mac.directory))
    expect(fs.readFileSync(mac.file, 'utf8')).toBe('{"private-setting":')
    fs.writeFileSync(mac.file, '{}')
    await expect(f.service.removeCliHooks()).resolves.toMatchObject({ ok: true })
  })
})

describe('updates domain', () => {
  it.each([
    ['xm', appReleaseDownloadUrl], ['api', apiSiteAppReleaseDownloadUrl],
  ] as const)('offers the %s installer page on demand after Windows blocks the handoff', async (packageSite, url) => {
    const f = createFixture({ phase: 'downloaded', availableVersion: '1.0.1', requiredVersion: '1.0.1' }, true, { platform: 'win32', packageSite })
    f.push(blockedHandoff)
    const expected = {
      required: true, installNote: null,
      state: { status: 'failed', version: '1.0.1', failedStep: 'install', manualInstallOnly: true, canOpenDownloadPage: true, message: blockedHandoff.error.message },
    }
    expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'update-changed', snapshot: expect.objectContaining(expected) })
    await expect(f.service.getState()).resolves.toMatchObject({ data: expected })
    expect(f.openExternal).not.toHaveBeenCalled()
    await expect(f.service.openDownloadPage()).resolves.toEqual({ ok: true, data: { opened: true } })
    expect(f.openExternal).toHaveBeenCalledExactlyOnceWith(url)
    await expect(f.service.install({ version: '1.0.1' })).resolves.toMatchObject({ ok: false, error: { retryable: false } })
    await expect(f.service.download()).resolves.toMatchObject({ ok: false, error: { retryable: false } })
    expect(f.confirm).not.toHaveBeenCalled()
    expect(f.updater.install).not.toHaveBeenCalled()
    expect(f.updater.download).not.toHaveBeenCalled()
    f.push({ phase: 'downloaded', availableVersion: '1.0.2' })
    await expect(f.service.openDownloadPage()).resolves.toMatchObject({ ok: false })
    expect(f.openExternal).toHaveBeenCalledTimes(1)
  })

  it('keeps Windows installer links tied to the package allowlist and a current blocked handoff', async () => {
    const denied = createFixture(blockedHandoff, true, { platform: 'win32', packageSite: 'api', allowlist: [appReleaseDownloadUrl, apiSiteAppReleaseDownloadUrl + '-other'] })
    await expect(denied.service.openDownloadPage()).resolves.toMatchObject({ ok: false })
    expect(denied.openExternal).not.toHaveBeenCalled()
    for (const change of [{ downloadedBelowMinimum: true }, { failedStep: 'download' }, { phase: 'error' }] as const) {
      const f = createFixture({ ...blockedHandoff, ...change }, true, { platform: 'win32' })
      await expect(f.service.openDownloadPage()).resolves.toMatchObject({ ok: false })
      expect(f.openExternal).not.toHaveBeenCalled()
    }
  })

  it.each([
    [undefined, appReleaseDownloadUrl], ['xm', appReleaseDownloadUrl], ['api', apiSiteAppReleaseDownloadUrl],
  ] as const)('opens only the allowed installer page for the %s package after a Mac signature rejection', async (packageSite, url) => {
    const f = createFixture(macRejection, true, { platform: 'darwin', packageSite })
    expect(updatesDomain.methods.openDownloadPage).toMatchObject({ login: 'optional', input: 'none' })
    const message = '请下载新的安装包，退出星芒后盖上去，登录和作品都在。'
    await expect(f.service.getState()).resolves.toMatchObject({
      data: { state: { status: 'failed', failedStep: 'install', manualInstallOnly: true, canOpenDownloadPage: true, message } },
    })
    expect(f.openExternal).not.toHaveBeenCalled()
    await expect(f.service.openDownloadPage()).resolves.toEqual({ ok: true, data: { opened: true } })
    expect(f.openExternal).toHaveBeenCalledExactlyOnceWith(url)
    expect(f.updater.download).not.toHaveBeenCalled()
    expect(f.updater.install).not.toHaveBeenCalled()
    expect(f.confirm).not.toHaveBeenCalled()
  })

  it('offers the manual route if the signed channel mismatch is detected before downloading', async () => {
    const f = createFixture({
      phase: 'error', failedStep: 'check', availableVersion: null,
      error: { code: 'UPDATE_MAC_CHANNEL_MISMATCH', message: '更新包与本机签名不匹配' },
    }, true, { platform: 'darwin' })
    await expect(f.service.getState()).resolves.toMatchObject({
      data: { state: { status: 'failed', manualInstallOnly: true, canOpenDownloadPage: true } },
    })
    await expect(f.service.download()).resolves.toMatchObject({ ok: false, error: { retryable: false } })
    await expect(f.service.openDownloadPage()).resolves.toMatchObject({ ok: true })
    expect(f.openExternal).toHaveBeenCalledExactlyOnceWith(appReleaseDownloadUrl)
    expect(f.updater.check).not.toHaveBeenCalled()
    expect(f.updater.download).not.toHaveBeenCalled()
  })

  it('publishes the same manual route on the event and refuses stale installation and download calls', async () => {
    const f = createFixture({}, true, { platform: 'darwin' })
    f.push(macRejection)
    expect(f.events).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      snapshot: expect.objectContaining({ state: expect.objectContaining({ canOpenDownloadPage: true, message: expect.stringContaining('退出星芒后盖上去') }) }),
    }))
    for (const run of [f.service.download, () => f.service.install({ version: '1.0.1' })]) {
      await expect(run()).resolves.toMatchObject({ ok: false, error: { retryable: false } })
    }
    expect(f.updater.check).not.toHaveBeenCalled()
    expect(f.updater.install).not.toHaveBeenCalled()
    expect(f.confirm).not.toHaveBeenCalled()
    f.push({ phase: 'downloaded', availableVersion: '1.0.2' })
    await expect(f.service.openDownloadPage()).resolves.toMatchObject({ ok: false })
    expect(f.openExternal).not.toHaveBeenCalled()
  })

  it('rejects a missing exact allowlist entry and keeps shell failures private', async () => {
    const denied = createFixture(macRejection, true, {
      platform: 'darwin', packageSite: 'api', allowlist: [appReleaseDownloadUrl, apiSiteAppReleaseDownloadUrl + '-other'],
    })
    await expect(denied.service.openDownloadPage()).resolves.toMatchObject({ ok: false })
    expect(denied.openExternal).not.toHaveBeenCalled()
    const f = createFixture(macRejection, true, { platform: 'darwin' })
    f.openExternal.mockRejectedValueOnce(new Error('/Users/example/private'))
    const result = await f.service.openDownloadPage()
    expect(result).toMatchObject({ ok: false, error: { code: 'FAILED', customerMessage: expect.stringContaining('下载页') } })
    expect(JSON.stringify(result)).not.toContain('/Users/')
    await expect(f.service.openDownloadPage()).resolves.toMatchObject({ ok: true })
  })

  it('keeps the Mac instructions out of normal updates, transient errors and other platforms', async () => {
    for (const [platform, initial] of [
      ['darwin', { phase: 'downloaded', availableVersion: '1.0.1' }],
      ['darwin', { ...macRejection, error: { code: 'OTHER', message: '安装未完成' } }],
      ['win32', macRejection], ['linux', macRejection],
    ] as const) {
      const f = createFixture(initial, true, { platform })
      const result = await f.service.getState()
      expect(JSON.stringify(result)).not.toMatch(/盖上去|canOpenDownloadPage/)
      await expect(f.service.openDownloadPage()).resolves.toMatchObject({ ok: false })
      expect(f.openExternal).not.toHaveBeenCalled()
    }
  })

  it('does not claim an update check succeeded when a rollback pause ends before the first check', () => {
    const f = createFixture({ pausedAfterRollback: true })
    f.push({ phase: 'idle', pausedAfterRollback: false })
    expect(f.events).toHaveBeenCalledExactlyOnceWith({
      type: 'update-changed', snapshot: expect.objectContaining({ state: { status: 'idle' } }),
    })
    f.dispose?.()
  })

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

  it('respects a saved startup opt-out even with automatic downloads enabled, while allowing manual checks', async () => {
    const f = createFixture({}, true, { settings: { checkUpdatesOnStartup: false, autoUpdate: true } })
    await settled()
    expect(f.updater.startup).not.toHaveBeenCalled()
    expect(f.updater.check).not.toHaveBeenCalled()
    expect(f.updater.download).not.toHaveBeenCalled()
    await expect(f.service.check()).resolves.toMatchObject({ ok: true })
    expect(f.updater.check).toHaveBeenCalledExactlyOnceWith({ manual: true })
  })

  it.each([true, false])('uses the latest startup preference after the quiet period (enabled: %s)', async (enabled) => {
    let release!: () => void
    const startupQuiet = new Promise<void>((resolve) => { release = resolve })
    const settings = { checkUpdatesOnStartup: !enabled, autoUpdate: false }
    const f = createFixture({}, true, { settings, startupQuiet })
    await settled()
    expect(f.updater.startup).not.toHaveBeenCalled()
    settings.checkUpdatesOnStartup = enabled
    release()
    await settled()
    expect(f.updater.startup).toHaveBeenCalledTimes(enabled ? 1 : 0)
    expect(f.runtimeLog.exception).not.toHaveBeenCalled()
  })

  it('keeps a known required update active when startup checks are off', async () => {
    const f = createFixture({}, true, { settings: { checkUpdatesOnStartup: false } })
    f.push({ requiredVersion: '1.0.2' })
    await settled()
    expect(f.updater.startup).toHaveBeenCalledOnce()
    await expect(f.service.getState()).resolves.toMatchObject({ data: { required: true } })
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

  it('requires only a bounded version from the install button', () => {
    const parse = updatesDomain.methods.install.input
    expect(parse({ version: '1.0.1' })).toEqual({ version: '1.0.1' })
    for (const input of [undefined, {}, { version: '' }, { version: 1 }, { version: 'a'.repeat(129) }, { version: '1.0.1', path: 'other' }]) {
      expect(() => parse(input)).toThrow()
    }
  })

  it('refuses a retry already replaced before the install request arrived', async () => {
    const f = createFixture({ phase: 'downloaded', availableVersion: '1.0.2', downloadId: 2 })
    await expect(f.service.install({ version: '1.0.1' })).resolves.toMatchObject({
      ok: false, error: { code: 'NOT_READY', customerMessage: expect.stringMatching(/1\.0\.2.*重新点击/) },
    })
    expect(f.confirm).not.toHaveBeenCalled()
    expect(f.updater.install).not.toHaveBeenCalled()
  })

  it('allows a fresh click to retry the same installation', async () => {
    const f = createFixture({ phase: 'downloaded', availableVersion: '1.0.1', downloadId: 1,
      failedStep: 'install', error: { code: 'x', message: '安装未完成' } })
    await f.service.install({ version: '1.0.1' })
    await settled()
    expect(f.confirm).toHaveBeenCalledOnce()
    expect(f.updater.install).toHaveBeenCalledOnce()
    expect(f.events).not.toHaveBeenCalled()
  })

  it('installs only a finished download, and only after the unfinished work was confirmed', async () => {
    const early = createFixture({ phase: 'available', availableVersion: '1.0.1' })
    await expect(early.service.install({ version: '1.0.1' })).resolves.toMatchObject({ ok: false, error: { code: 'NOT_READY' } })
    const refused = createFixture({ phase: 'downloaded', availableVersion: '1.0.1', downloadId: 1 }, false)
    await refused.service.install({ version: '1.0.1' })
    await settled()
    expect(refused.confirm).toHaveBeenCalledOnce()
    expect(refused.updater.install).not.toHaveBeenCalled()
    const ready = createFixture({ phase: 'downloaded', availableVersion: '1.0.1', downloadId: 1 })
    await ready.service.install({ version: '1.0.1' })
    await settled()
    expect(ready.updater.install).toHaveBeenCalledOnce()
  })

  it('asks once however often the restart is pressed, and asks again next time', async () => {
    const f = createFixture({ phase: 'downloaded', availableVersion: '1.0.1', downloadId: 1 })
    let answer: (confirmed: boolean) => void = () => undefined
    f.confirm.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    for (let press = 0; press < 12; press += 1) await expect(f.service.install({ version: '1.0.1' })).resolves.toMatchObject({ ok: true })
    expect(f.confirm).toHaveBeenCalledOnce()
    answer(false)
    await settled()
    expect(f.updater.install).not.toHaveBeenCalled()
    await f.service.install({ version: '1.0.1' })
    expect(f.confirm).toHaveBeenCalledTimes(2)
    answer(true)
    await settled()
    expect(f.updater.install).toHaveBeenCalledOnce()
  })

  it('does not install a version that replaced the one the customer was asked about', async () => {
    const f = createFixture({ phase: 'downloaded', availableVersion: '1.0.1', downloadId: 1 })
    let answer: (confirmed: boolean) => void = () => undefined
    f.confirm.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    await f.service.install({ version: '1.0.1' })
    f.push({ phase: 'not-available' })
    f.push({ phase: 'downloaded', availableVersion: '1.0.2', downloadId: 2 })
    expect(f.events).toHaveBeenCalledTimes(2)
    answer(true)
    await settled()
    expect(f.updater.install).not.toHaveBeenCalled()
    expect(f.events).toHaveBeenCalledTimes(3)
    expect(f.events).toHaveBeenLastCalledWith({
      type: 'update-changed', installChangedFrom: '1.0.1',
      snapshot: expect.objectContaining({ state: { status: 'ready', version: '1.0.2' } }),
    })
  })

  it('does not prompt for a new click when the customer declined the original install', async () => {
    const f = createFixture({ phase: 'downloaded', availableVersion: '1.0.1', downloadId: 1 })
    f.confirm.mockImplementationOnce(async () => {
      f.push({ phase: 'downloaded', availableVersion: '1.0.2', downloadId: 2 })
      return false
    })
    await f.service.install({ version: '1.0.1' })
    await settled()
    expect(f.updater.install).not.toHaveBeenCalled()
    expect(f.events).toHaveBeenCalledOnce()
    expect(f.events.mock.calls[0][0]).not.toHaveProperty('installChangedFrom')
  })

  it('never installs after the settings domain was disposed during confirmation', async () => {
    const f = createFixture({ phase: 'downloaded', availableVersion: '1.0.1', downloadId: 1 })
    f.confirm.mockImplementationOnce(async () => {
      f.dispose?.()
      return true
    })
    await f.service.install({ version: '1.0.1' })
    await settled()
    expect(f.confirm).toHaveBeenCalledOnce()
    expect(f.updater.install).not.toHaveBeenCalled()
  })

  it.each(['1.0.1', '1.0.2'])('does not transfer a pending confirmation to another download of %s', async (version) => {
    const f = createFixture({ phase: 'downloaded', availableVersion: '1.0.1', downloadId: 1 })
    f.confirm.mockImplementationOnce(async () => {
      f.push({ phase: 'downloaded', availableVersion: version, downloadId: 2 })
      return true
    })
    await f.service.install({ version: '1.0.1' })
    await settled()
    expect(f.updater.install).not.toHaveBeenCalled()
    expect(f.events).toHaveBeenLastCalledWith(expect.objectContaining({ installChangedFrom: '1.0.1' }))
    await f.service.install({ version })
    await settled()
    expect(f.confirm).toHaveBeenCalledTimes(2)
    expect(f.updater.install).toHaveBeenCalledOnce()
  })

  it('keeps a confirmation across an unrelated status change, but not a new minimum', async () => {
    const selected = { phase: 'downloaded' as const, availableVersion: '1.0.1', downloadId: 1 }
    const f = createFixture(selected)
    f.confirm.mockImplementationOnce(async () => {
      f.push({ ...selected, checkedAt: 'later' })
      return true
    })
    await f.service.install({ version: '1.0.1' })
    await settled()
    expect(f.updater.install).toHaveBeenCalledOnce()
    f.confirm.mockImplementationOnce(async () => {
      f.push({ ...selected, requiredVersion: '1.0.2' })
      return true
    })
    await f.service.install({ version: '1.0.1' })
    await settled()
    expect(f.updater.install).toHaveBeenCalledOnce()
    expect(f.events).toHaveBeenLastCalledWith(expect.objectContaining({
      snapshot: expect.objectContaining({ state: { status: 'outdated', version: '1.0.1' } }),
    }))
    await expect(f.service.install({ version: '1.0.1' })).resolves.toMatchObject({ ok: false, error: { code: 'NOT_READY' } })
    expect(f.confirm).toHaveBeenCalledTimes(2)
    await f.service.check()
    expect(f.updater.check).toHaveBeenCalledExactlyOnceWith({ manual: true })
    f.push({ phase: 'downloaded', availableVersion: '1.0.2', downloadId: 2, requiredVersion: '1.0.2' })
    await f.service.install({ version: '1.0.2' })
    await settled()
    expect(f.updater.install).toHaveBeenCalledTimes(2)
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

  it.each([
    { phase: 'available' },
    { phase: 'available', diskShortfall: { neededBytes: 2, freeBytes: 1 } },
    { phase: 'cancelled' },
    { phase: 'error', failedStep: 'download', error: { code: 'x', message: '下载中断' } },
    { phase: 'available', installMethod: 'system-installer', requiredVersion: null, availableBelowMinimum: true },
  ] as const)('offers only a fresh check for a candidate below the minimum (%o)', async change => {
    const outdated = { currentVersion: '1.1.0', availableVersion: '1.2.0', requiredVersion: '1.3.0', ...change }
    const f = createFixture(outdated)
    await expect(f.service.getState()).resolves.toMatchObject({
      data: { state: { status: 'outdated', version: '1.2.0' }, required: Boolean(outdated.requiredVersion) },
    })
    await expect(f.service.download()).resolves.toMatchObject({ ok: false, error: { code: 'NOT_READY' } })
    expect(f.updater.check).not.toHaveBeenCalled()
    expect(f.updater.download).not.toHaveBeenCalled()
    await expect(f.service.check()).resolves.toMatchObject({ ok: true })
    expect(f.updater.check).toHaveBeenCalledExactlyOnceWith({ manual: true })
    f.push({ phase: 'available', availableVersion: '1.3.0', requiredVersion: '1.3.0' })
    expect(f.events).toHaveBeenLastCalledWith(expect.objectContaining({
      snapshot: expect.objectContaining({ state: { status: 'available', version: '1.3.0' } }),
    }))
    await expect(f.service.download()).resolves.toMatchObject({ ok: true })
    expect(f.updater.download).toHaveBeenCalledExactlyOnceWith({ ignoreDiskSpace: false })
  })

  it('stops a retry if the check finds only an outdated system installer', async () => {
    const f = createFixture({ phase: 'cancelled', availableVersion: '1.2.0' })
    f.updater.check.mockResolvedValue(updateSnapshot({
      phase: 'available', availableVersion: '1.2.0', requiredVersion: null, installMethod: 'system-installer', availableBelowMinimum: true,
    }))
    await f.service.download()
    await settled()
    expect(f.updater.check).toHaveBeenCalledExactlyOnceWith({ manual: true })
    expect(f.updater.download).not.toHaveBeenCalled()
  })

  it('does not block a suggested rollback or replace a failed check with a stale offer', async () => {
    const older = { availableVersion: '1.2.0', requiredVersion: '1.3.0' }
    const f = createFixture({ ...older, phase: 'available', rollback: true })
    await expect(f.service.getState()).resolves.toMatchObject({ data: { state: { status: 'available' } } })
    await f.service.download()
    expect(f.updater.download).toHaveBeenCalledOnce()
    f.push({ ...older, phase: 'error', failedStep: 'check', error: { code: 'x', message: '检查失败' } })
    await expect(f.service.getState()).resolves.toMatchObject({ data: { state: { status: 'check-failed' } } })
  })

  it('refuses a download when checking a saved update finds a newer but still insufficient version', async () => {
    const f = createFixture({ phase: 'downloaded', availableVersion: '1.1.0', requiredVersion: '1.3.0' })
    await f.service.check()
    f.push({ phase: 'available', availableVersion: '1.2.0', requiredVersion: '1.3.0' })
    await expect(f.service.download()).resolves.toMatchObject({ ok: false, error: { code: 'NOT_READY' } })
    expect(f.updater.download).not.toHaveBeenCalled()
    expect(f.events).toHaveBeenLastCalledWith(expect.objectContaining({
      snapshot: expect.objectContaining({ state: { status: 'outdated', version: '1.2.0' } }),
    }))
  })

  it('does not claim that a check started after the system failed to prepare an outdated update', async () => {
    const f = createFixture({
      phase: 'downloaded', availableVersion: '1.2.0', requiredVersion: '1.3.0', installHandoffLocked: true,
      failedStep: 'install', error: { code: 'x', message: '准备失败，请重新安装' },
    })
    await expect(f.service.check()).resolves.toMatchObject({
      ok: false, error: { code: 'NOT_READY', customerMessage: expect.stringMatching(/完全退出星芒.*重新打开/) },
    })
    expect(f.updater.check).not.toHaveBeenCalled()
  })

  it('waits during handoff and explains how to recover after a failed handoff blocks a fresh check', async () => {
    const saved = { phase: 'downloaded' as const, availableVersion: '1.2.0', requiredVersion: '1.3.0', downloadId: 1 }
    const f = createFixture({ ...saved, installHandoffLocked: true })
    await expect(f.service.getState()).resolves.toMatchObject({ data: {
      state: { status: 'outdated', blockedMessage: expect.stringMatching(/等待/) },
    } })
    await expect(f.service.check()).resolves.toMatchObject({
      ok: false, error: { code: 'NOT_READY', customerMessage: expect.not.stringMatching(/退出|重新打开/) },
    })
    f.push({ ...saved, installHandoffLocked: true, failedStep: 'install', error: { code: 'x', message: '准备失败，请重新安装' } })
    const recovery = expect.stringMatching(/完全退出星芒.*重新打开/)
    expect(f.events).toHaveBeenLastCalledWith(expect.objectContaining({
      snapshot: expect.objectContaining({ state: { status: 'outdated', version: '1.2.0', blockedMessage: recovery } }),
    }))
    for (const run of [f.service.check, f.service.download, () => f.service.install({ version: '1.2.0' })]) {
      await expect(run()).resolves.toMatchObject({ ok: false, error: { code: 'NOT_READY', customerMessage: recovery } })
    }
    expect(f.updater.check).not.toHaveBeenCalled()
    expect(f.updater.download).not.toHaveBeenCalled()
    expect(f.confirm).not.toHaveBeenCalled()
    expect(f.updater.install).not.toHaveBeenCalled()
    f.push(saved)
    expect(f.events).toHaveBeenLastCalledWith(expect.objectContaining({
      snapshot: expect.objectContaining({ state: { status: 'outdated', version: '1.2.0' } }),
    }))
    await expect(f.service.check()).resolves.toMatchObject({ ok: true })
    expect(f.updater.check).toHaveBeenCalledExactlyOnceWith({ manual: true })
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

  it.each(['win32', 'darwin', 'linux'] as const)('offers a recheck for a download below the minimum on %s', (platform) => {
    const saved = updateSnapshot({
      phase: 'downloaded', availableVersion: '1.1.0', downloadedBelowMinimum: true,
      requiredVersion: platform === 'linux' ? null : '1.2.0',
      installMethod: platform === 'linux' ? 'system-installer' : null,
    })
    const blocked = buildUiUpdateSnapshot(saved, platform)
    expect(blocked.required).toBe(platform !== 'linux')
    expect(blocked.state).toEqual({ status: 'outdated', version: '1.1.0' })
    expect(buildUiUpdateSnapshot({ ...saved, checkingMinimumVersion: true }, platform).state.status).toBe('checking')
    expect(buildUiUpdateSnapshot({
      ...saved, failedStep: 'install', error: { code: 'UPDATE_BELOW_MINIMUM', message: '请重新检查更新。' },
    }, platform).state).toEqual(blocked.state)
  })

  it.each([
    ['downloaded', 'install', 'UPDATE_HANDOFF_BLOCKED'],
    ['downloaded', 'install', 'UPDATE_SIGNATURE_REJECTED'],
    ['error', 'download', 'UPDATE_SIGNATURE_REJECTED'],
    ['error', 'download', 'UPDATE_SIGNATURE_UNCONFIGURED'],
  ] as const)('marks %s/%s with %s as manual installation only', (phase, failedStep, code) => {
    const message = '请联系客服获取新版本安装包。'
    const saved = updateSnapshot({ phase, failedStep, availableVersion: '1.0.1', error: { code, message } })
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      const { state } = buildUiUpdateSnapshot(saved, platform)
      const rejected = platform === 'darwin' && code === 'UPDATE_SIGNATURE_REJECTED'
      expect(state).toMatchObject({
        status: 'failed', version: '1.0.1', manualInstallOnly: true,
        message: rejected ? '请下载新的安装包，退出星芒后盖上去，登录和作品都在。' : message,
      })
      if (rejected || (platform === 'win32' && code === 'UPDATE_HANDOFF_BLOCKED')) expect(state).toMatchObject({ canOpenDownloadPage: true })
      else expect(state).not.toHaveProperty('canOpenDownloadPage')
    }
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
