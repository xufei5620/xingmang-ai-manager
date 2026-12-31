import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { UpdateInfo } from 'builder-util-runtime'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLastRunVersionStore, rememberManualUpgrade } from './installed-release'
import { updateNetworkFailureMessages } from './network-failure'
import { parseServiceStatus, type ServiceStatus } from './service-status'
import { setPageNamesUi } from './ui-page-names'
import { verifyUpdatePackageDigest } from './update-package-digest'
import { createWindowLifecycle } from './window-lifecycle'
import { UPDATE_SITE_SIGNATURE_FIELD, buildUpdateSiteSignaturePayload, shouldVerifyUpdateSignature, verifyUpdateEntrySignature } from './update-package-signature'
import { buildMacUpdateInfo, createSharedDirectRetry, createUpdaterService, decideUpdateOffer, resolveDownloadedPackageBytes, resolveGatedRequiredVersion, downloadRateWindowMs, recordDownloadProgressSample, resolveAverageDownloadRate, resolveDownloadRateAt, resolveDownloadSecondsRemaining, describeUnrecognizedUpdateFailure, isMacUpdateSignatureRejection, isOlderVersion, isTransientDownloadFailure, requiredUpdateDiskBytes, resolveDownloadRetryDelay, rollbackFloorVersion, resolveRequiredVersion, resolveUpdateDiskShortfall, resolveUpdatePackageBytes, updateDiskFallbackBytes, updateDiskMinimumBytes, updateCheckStallMs, updateDownloadCancelWaitMs, updateDownloadRetryStallMs, updateDownloadSettleMs, updateDownloadStallMs, updateDownloadRetryDelaysMs, updateDownloadWatchMs, updateHandoffBlockedCode, updateHandoffBlockedMessage, updateHandoffQuitTimeoutCode, updateInstallCancelledMessage, updateInstallNotQuitMessage, updatePackageChangedMessage, updatePreviousInstallFailedMessage, systemInstallerNotQuitMessage, updateSignatureRejectedCode, type UpdateClient, type UpdateDownloadCancellation, type UpdateDownloadMeasure, type UpdateDownloadRetry, type UpdateDownloadStall, type UpdaterRuntime, type UpdaterService } from './updater'

// What electron-updater's Provider.resolveFiles hands MacUpdater.filterFilesForArch.
interface ResolvedUpdateFile {
  url: URL
  info: { url: string }
}

class FakeUpdater extends EventEmitter implements UpdateClient {
  autoDownload = true
  autoInstallOnAppQuit = true
  autoRunAppAfterInstall = false
  allowPrerelease = true
  allowDowngrade = true
  disableWebInstaller = false
  forceDevUpdateConfig = false
  disableDifferentialDownload = false
  logger: unknown = console
  // Typed to match UpdateClient's `Promise<unknown>` return so mockImplementationOnce
  // can be swapped for any Promise-returning implementation used in the tests below,
  // not just ones resolving with `undefined`.
  checkForUpdates = vi.fn<() => Promise<unknown>>(async () => undefined)
  downloadUpdate = vi.fn<UpdateClient['downloadUpdate']>(async () => undefined)
  quitAndInstall = vi.fn()
  isUserWithinRollout?: UpdateClient['isUserWithinRollout']
}

if (false) {
  const client: UpdateClient = new FakeUpdater()
  const readVersion = (info: UpdateInfo) => info.version
  client.on('update-available', readVersion).off('update-available', readVersion)
  // @ts-expect-error Download progress does not include release metadata.
  client.on('download-progress', readVersion)
  // @ts-expect-error Checking has no payload, even when removing the listener.
  client.off('checking-for-update', readVersion)
}

class FakeMacUpdater extends FakeUpdater {
  readonly nativeUpdater = new EventEmitter()
  readonly nativeCheckForUpdates = vi.fn()
  readonly nativeQuitAndInstall = vi.fn()
  private squirrelDownloadedUpdate = false

  constructor() {
    super()
    this.nativeUpdater.on('error', (error) => this.emit('error', error))
    this.nativeUpdater.on('update-downloaded', () => {
      this.squirrelDownloadedUpdate = true
    })
    this.quitAndInstall.mockImplementation(() => {
      if (this.squirrelDownloadedUpdate) {
        this.nativeQuitAndInstall()
        return
      }
      this.nativeUpdater.on('update-downloaded', () => this.nativeQuitAndInstall())
      this.nativeCheckForUpdates()
    })
  }
}

const macInstallHandoffFor = (client: FakeMacUpdater) => ({
  nativeUpdateDownloadedListenerCount: () => (
    client.nativeUpdater.listenerCount('update-downloaded')
  ),
  retryNativeCheck: () => client.nativeCheckForUpdates(),
})

// What electron-updater actually rejects with when the proxy is not listening:
// Electron's net module builds `new Error(netErrorString)` and nothing else
// (captured from Electron 45.1.0 + electron-updater 6.8.9 against a closed
// proxy port, for both checkForUpdates and downloadUpdate: a plain Error whose
// only own keys are `stack` and `message`, no `code`, no `cause`).
const proxyConnectionError = () => new Error('net::ERR_PROXY_CONNECTION_FAILED')

// 下载好之后要用户点「重启安装」才会装（全面检测 Q42），这里替用户点这一下。
// 安装没能启动时 install() 会抛错，各用例断言的是之后的快照。
function clickInstall(service: UpdaterService): void {
  try {
    service.install()
  } catch {
    // asserted through the snapshot
  }
}

const updateInfo = (version = '1.1.0') => ({
  version,
  files: [],
  path: '',
  sha512: '',
  releaseDate: '2026-07-24T00:00:00.000Z',
  releaseName: `Version ${version}`,
  releaseNotes: 'Changes',
})

describe('updater service', () => {
  it('is disabled while unpackaged and configures conservative updater options', async () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: false })

    expect(service.getState().phase).toBe('disabled')
    expect(client).toMatchObject({
      autoDownload: false,
      autoInstallOnAppQuit: false,
      autoRunAppAfterInstall: true,
      allowPrerelease: false,
      allowDowngrade: false,
      disableWebInstaller: true,
      forceDevUpdateConfig: false,
      logger: null,
    })
    await expect(service.check()).rejects.toThrow('开发环境未启用')
  })

  it('is disabled for an explicitly marked local packaged build', async () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      localBuild: true,
      enableDevelopmentUpdates: true,
    })

    await expect(service.startup()).resolves.toMatchObject({
      phase: 'disabled',
      development: true,
    })
    await expect(service.check()).rejects.toThrow('开发环境未启用')
    expect(client.checkForUpdates).not.toHaveBeenCalled()
    expect(client.forceDevUpdateConfig).toBe(false)
  })

  it('normalizes check, available, progress and downloaded events', async () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true })
    const changes: string[] = []
    service.subscribe((state) => changes.push(state.phase))

    const checking = service.check()
    client.emit('update-available', updateInfo())
    await checking
    expect(service.getState()).toMatchObject({
      phase: 'available',
      availableVersion: '1.1.0',
      releaseName: 'Version 1.1.0',
      releaseNotesText: 'Changes',
    })

    const downloading = service.download()
    client.emit('download-progress', {
      percent: 47.5,
      bytesPerSecond: 1024,
      transferred: 475,
      total: 1000,
      delta: 10,
    })
    client.emit('update-downloaded', updateInfo())
    await downloading
    expect(service.getState().phase).toBe('downloaded')
    expect(changes).toContain('downloading')
  })

  it('checks and downloads during startup but waits for the user before restarting', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockImplementationOnce(async () => {
      client.emit('update-available', updateInfo())
    })
    client.downloadUpdate.mockImplementationOnce(async () => {
      client.emit('update-downloaded', updateInfo())
    })
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true })

    await expect(service.startup()).resolves.toMatchObject({
      phase: 'downloaded',
      availableVersion: '1.1.0',
    })
    await new Promise((resolve) => setTimeout(resolve, 350))
    expect(client.checkForUpdates).toHaveBeenCalledTimes(1)
    expect(client.downloadUpdate).toHaveBeenCalledTimes(1)
    expect(client.quitAndInstall).not.toHaveBeenCalled()
  })

  it('continues startup when the update check exceeds its deadline', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockImplementationOnce(() => new Promise(() => undefined))
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      startupCheckTimeoutMs: 10,
    })

    await expect(service.startup()).resolves.toMatchObject({
      phase: 'error',
      error: {
        code: 'STARTUP_UPDATE_TIMEOUT',
        message: '网络较慢，本次未能完成新版本检查。星芒将在后台继续检查，不影响当前使用。',
        automatic: true,
      },
    })
    expect(client.downloadUpdate).not.toHaveBeenCalled()
  })

  it('continues a timed-out check and downloads a release discovered late', async () => {
    const client = new FakeUpdater()
    const check: { resolve: (() => void) | null } = { resolve: null }
    client.checkForUpdates.mockImplementationOnce(() => new Promise<void>((resolve) => {
      check.resolve = resolve
    }))
    client.downloadUpdate.mockImplementationOnce(async () => {
      client.emit('update-downloaded', updateInfo('1.2.0'))
    })
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      startupCheckTimeoutMs: 10,
    })

    await expect(service.startup()).resolves.toMatchObject({
      phase: 'error',
      error: { code: 'STARTUP_UPDATE_TIMEOUT' },
    })
    client.emit('update-available', updateInfo('1.2.0'))
    check.resolve?.()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(client.downloadUpdate).toHaveBeenCalledTimes(1)
    expect(service.getState().phase).toBe('downloaded')
  })

  // D23：超时那一刻自动更新还开着，查完前客户把它关了，迟到的结果不能再替客户下。
  it('does not download a late-discovered release after the user turned auto-update off', async () => {
    const client = new FakeUpdater()
    const check: { resolve: (() => void) | null } = { resolve: null }
    client.checkForUpdates.mockImplementationOnce(() => new Promise<void>((resolve) => {
      check.resolve = resolve
    }))
    let autoUpdate = true
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      startupCheckTimeoutMs: 10,
      readAutoUpdate: () => autoUpdate,
    })

    await expect(service.startup()).resolves.toMatchObject({ error: { code: 'STARTUP_UPDATE_TIMEOUT' } })
    autoUpdate = false
    await service.autoUpdateChanged()
    client.emit('update-available', updateInfo('1.2.0'))
    check.resolve?.()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(client.downloadUpdate).not.toHaveBeenCalled()
    expect(service.getState()).toMatchObject({ phase: 'available', availableVersion: '1.2.0' })
    service.dispose()
  })

  // 反过来：超时那一刻关着、查完前刚打开。打开那一下还没有可下的版本，迟到的结果按打开后的设置接着下。
  it('downloads a late-discovered release when auto-update was turned on before the check finished', async () => {
    const client = new FakeUpdater()
    const check: { resolve: (() => void) | null } = { resolve: null }
    client.checkForUpdates.mockImplementationOnce(() => new Promise<void>((resolve) => {
      check.resolve = resolve
    }))
    client.downloadUpdate.mockImplementationOnce(async () => {
      client.emit('update-downloaded', updateInfo('1.2.0'))
    })
    let autoUpdate = false
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      startupCheckTimeoutMs: 10,
      readAutoUpdate: () => autoUpdate,
    })

    await expect(service.startup()).resolves.toMatchObject({ error: { code: 'STARTUP_UPDATE_TIMEOUT' } })
    autoUpdate = true
    await service.autoUpdateChanged()
    expect(client.downloadUpdate).not.toHaveBeenCalled()
    client.emit('update-available', updateInfo('1.2.0'))
    check.resolve?.()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(client.downloadUpdate).toHaveBeenCalledTimes(1)
    expect(service.getState().phase).toBe('downloaded')
    service.dispose()
  })

  it('hands a late background download failure to the host instead of leaving it unhandled', async () => {
    const client = new FakeUpdater()
    const check: { resolve: (() => void) | null } = { resolve: null }
    client.checkForUpdates.mockImplementationOnce(() => new Promise<void>((resolve) => {
      check.resolve = resolve
    }))
    const reportBackgroundError = vi.fn()
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      startupCheckTimeoutMs: 10,
      reportBackgroundError,
    })
    const listenerFailure = new Error('listener failed')
    service.subscribe((snapshot) => {
      if (snapshot.phase === 'downloading') throw listenerFailure
    })
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      await expect(service.startup()).resolves.toMatchObject({ error: { code: 'STARTUP_UPDATE_TIMEOUT' } })
      client.emit('update-available', updateInfo('1.2.0'))
      check.resolve?.()
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(reportBackgroundError).toHaveBeenCalledWith(listenerFailure)
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
      service.dispose()
    }
  })

  it('hands a development-mode background download failure to the host', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockImplementationOnce(async () => {
      client.emit('update-available', updateInfo('1.2.0'))
    })
    const reportBackgroundError = vi.fn()
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: false,
      enableDevelopmentUpdates: true,
      reportBackgroundError,
    })
    const listenerFailure = new Error('listener failed')
    service.subscribe((snapshot) => {
      if (snapshot.phase === 'downloading') throw listenerFailure
    })
    await expect(service.startup()).resolves.toMatchObject({ phase: 'available' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(reportBackgroundError).toHaveBeenCalledWith(listenerFailure)
    service.dispose()
  })

  it('preserves an available event that arrives before the check promise settles', async () => {
    vi.useFakeTimers()
    try {
      const client = new FakeUpdater()
      const check: { resolve: (() => void) | null } = { resolve: null }
      client.checkForUpdates.mockImplementationOnce(() => new Promise<void>((resolve) => {
        check.resolve = resolve
      }))
      client.downloadUpdate.mockImplementationOnce(async () => {
        client.emit('update-downloaded', updateInfo('1.3.0'))
      })
      const service = createUpdaterService(client, {
        currentVersion: '1.0.0',
        isPackaged: true,
        startupCheckTimeoutMs: 10,
      })

      const startup = service.startup()
      client.emit('update-available', updateInfo('1.3.0'))
      await vi.advanceTimersByTimeAsync(10)

      await expect(startup).resolves.toMatchObject({
        phase: 'downloaded',
        availableVersion: '1.3.0',
        error: null,
      })
      expect(client.downloadUpdate).toHaveBeenCalledTimes(1)
      check.resolve?.()
      await vi.advanceTimersByTimeAsync(0)
      expect(client.downloadUpdate).toHaveBeenCalledTimes(1)
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  // Q42：签名通道（Mac）以前下载完 0.3 秒就自己退出重装，不管用户手上在做什么。
  it('never restarts on its own after a verified download, on any platform', async () => {
    for (const platform of ['darwin', 'win32'] as const) {
      const client = new FakeUpdater()
      const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, platform })
      expect(() => service.install()).toThrow('尚未下载')
      client.emit('update-downloaded', updateInfo())
      await new Promise((resolve) => setTimeout(resolve, 350))
      expect(service.getState()).toMatchObject({ phase: 'downloaded', error: null })
      expect(client.quitAndInstall).not.toHaveBeenCalled()
      expect(service.install()).toEqual({ accepted: true })
      expect(service.install()).toEqual({ accepted: true })
      expect(client.quitAndInstall).toHaveBeenCalledTimes(1)
      expect(client.quitAndInstall).toHaveBeenCalledWith(true, true)
      service.dispose()
    }
  })

  it('launches the verified installer inside the configured environment guard', async () => {
    const client = new FakeUpdater()
    const guardedLaunch = vi.fn((launch: () => void) => launch())
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      installEnvironmentGuard: guardedLaunch,
    })

    client.emit('update-downloaded', updateInfo())
    service.install()

    expect(guardedLaunch).toHaveBeenCalledOnce()
    expect(client.quitAndInstall).toHaveBeenCalledWith(true, true)
    service.dispose()
  })

  it('lets the host finish its quit cleanup before launching the installer', async () => {
    const client = new FakeUpdater()
    let release!: () => void
    const prepareInstallQuit = vi.fn(() => new Promise<void>((resolve) => { release = resolve }))
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      unsignedChannel: true,
      prepareInstallQuit,
    })
    client.emit('update-downloaded', updateInfo())
    expect(service.install()).toEqual({ accepted: true })
    expect(prepareInstallQuit).toHaveBeenCalledOnce()
    await Promise.resolve()
    expect(client.quitAndInstall).not.toHaveBeenCalled()
    release()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(client.quitAndInstall).toHaveBeenCalledWith(true, true)
    service.dispose()
  })

  it('launches synchronously when the host is already quitting', () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      unsignedChannel: true,
      prepareInstallQuit: () => undefined,
    })
    client.emit('update-downloaded', updateInfo())
    service.install()
    expect(client.quitAndInstall).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('reports a failed quit preparation as an install failure and lets the host stand back up', async () => {
    const client = new FakeUpdater()
    const installQuitAborted = vi.fn()
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      unsignedChannel: true,
      prepareInstallQuit: () => Promise.reject(new Error('窗口已关闭，无法安装更新')),
      installQuitAborted,
    })
    client.emit('update-downloaded', updateInfo())
    service.install()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(client.quitAndInstall).not.toHaveBeenCalled()
    expect(installQuitAborted).toHaveBeenCalledOnce()
    expect(service.getState()).toMatchObject({ phase: 'downloaded', failedStep: 'install' })
    service.dispose()
  })

  it('lets the host stand back up when the installer never starts', async () => {
    const client = new FakeUpdater()
    const installQuitAborted = vi.fn()
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      unsignedChannel: true,
      installLaunchTimeoutMs: 20,
      prepareInstallQuit: () => Promise.resolve(),
      installQuitAborted,
    })
    client.emit('update-downloaded', updateInfo())
    service.install()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(client.quitAndInstall).toHaveBeenCalledOnce()
    expect(installQuitAborted).toHaveBeenCalledOnce()
    expect(service.getState()).toMatchObject({ phase: 'downloaded', failedStep: 'install' })
    service.dispose()
  })

  it('keeps a downloaded update ready instead of replacing it during a scheduled check', async () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true })
    client.emit('update-downloaded', updateInfo())

    await expect(service.check()).resolves.toMatchObject({ phase: 'downloaded' })
    expect(client.checkForUpdates).not.toHaveBeenCalled()
  })

  it('redacts updater errors and detaches listeners', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockRejectedValueOnce(new Error(
      'https://user:password@example.test/latest.yml?token=secret sk-private-value',
    ))
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true })
    await service.check()
    const state = service.getState()
    expect(state.phase).toBe('error')
    expect(JSON.stringify(state)).not.toContain('password')
    expect(JSON.stringify(state)).not.toContain('secret')
    expect(JSON.stringify(state)).not.toContain('sk-private-value')
    service.dispose()
    expect(client.listenerCount('error')).toBe(0)
  })

  it('retries a proxy connection failure through the updater session in direct mode', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockRejectedValueOnce(proxyConnectionError())
    const order: string[] = []
    const retryWithoutProxy = vi.fn(async () => {
      order.push('direct')
      client.checkForUpdates.mockImplementationOnce(async () => {
        order.push('request')
        client.emit('update-not-available', updateInfo('1.0.0'))
      })
    })
    const restoreProxy = vi.fn(async () => { order.push('restore') })
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      retryWithoutProxy,
      restoreProxy,
    })

    await expect(service.check()).resolves.toMatchObject({
      phase: 'not-available',
      availableVersion: null,
      error: null,
    })
    expect(retryWithoutProxy).toHaveBeenCalledOnce()
    expect(client.checkForUpdates).toHaveBeenCalledTimes(2)
    expect(order).toEqual(['direct', 'request', 'restore'])
    service.dispose()
  })

  it('treats the real Electron proxy failure as one even though it carries no code', async () => {
    const client = new FakeUpdater()
    const real = proxyConnectionError()
    expect(Object.getOwnPropertyNames(real).sort()).toEqual(['message', 'stack'])
    client.checkForUpdates.mockRejectedValueOnce(real)
    const retryWithoutProxy = vi.fn(async () => {
      client.checkForUpdates.mockImplementationOnce(async () => {
        client.emit('update-not-available', updateInfo('1.0.0'))
      })
    })
    const restoreProxy = vi.fn(async () => {})
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      retryWithoutProxy,
      restoreProxy,
    })

    await expect(service.check()).resolves.toMatchObject({ phase: 'not-available', error: null })
    expect(retryWithoutProxy).toHaveBeenCalledOnce()
    expect(restoreProxy).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('still accepts the proxy failure when an error carries it as a structured code', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockRejectedValueOnce(
      Object.assign(new Error('proxy connection failed'), { code: 'ERR_PROXY_CONNECTION_FAILED' }),
    )
    const retryWithoutProxy = vi.fn(async () => {
      client.checkForUpdates.mockImplementationOnce(async () => {
        client.emit('update-not-available', updateInfo('1.0.0'))
      })
    })
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      retryWithoutProxy,
    })

    await expect(service.check()).resolves.toMatchObject({ phase: 'not-available' })
    expect(retryWithoutProxy).toHaveBeenCalledOnce()
    service.dispose()
  })

  it.each([
    ['a longer message that ends with the code', new Error('请求失败 net::ERR_PROXY_CONNECTION_FAILED')],
    ['the code without the net:: prefix', new Error('ERR_PROXY_CONNECTION_FAILED')],
    ['different letter case', new Error('net::err_proxy_connection_failed')],
    ['surrounding whitespace', new Error(' net::ERR_PROXY_CONNECTION_FAILED\n')],
    ['a different Chromium proxy error', new Error('net::ERR_TUNNEL_CONNECTION_FAILED')],
    [
      'an HTTP error whose body quotes the code',
      Object.assign(new Error('HttpError: 502 Bad Gateway\n"net::ERR_PROXY_CONNECTION_FAILED"'), { statusCode: 502 }),
    ],
    ['a plain object shaped like the Electron error', { message: 'net::ERR_PROXY_CONNECTION_FAILED' }],
    ['a bare string', 'net::ERR_PROXY_CONNECTION_FAILED'],
  ])('does not switch to direct mode for %s', async (_label, rejection) => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockRejectedValueOnce(rejection)
    const retryWithoutProxy = vi.fn(async () => {})
    const restoreProxy = vi.fn(async () => {})
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      retryWithoutProxy,
      restoreProxy,
    })

    await expect(service.check()).resolves.toMatchObject({ phase: 'error' })
    expect(retryWithoutProxy).not.toHaveBeenCalled()
    expect(restoreProxy).not.toHaveBeenCalled()
    expect(client.checkForUpdates).toHaveBeenCalledTimes(1)
    service.dispose()
  })

  it('unwraps a proxy connection failure reported through an error cause', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockRejectedValueOnce(
      new Error('无法获取更新信息', { cause: proxyConnectionError() }),
    )
    const retryWithoutProxy = vi.fn(async () => {
      client.checkForUpdates.mockImplementationOnce(async () => {
        client.emit('update-not-available', updateInfo('1.0.0'))
      })
    })
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      retryWithoutProxy,
    })

    await expect(service.check()).resolves.toMatchObject({ phase: 'not-available' })
    expect(retryWithoutProxy).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('does not leave the updater session off-proxy when the retry also fails', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockRejectedValueOnce(proxyConnectionError())
    client.checkForUpdates.mockRejectedValueOnce(new Error('依旧连不上'))
    const retryWithoutProxy = vi.fn(async () => {})
    const restoreProxy = vi.fn(async () => {})
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      retryWithoutProxy,
      restoreProxy,
    })

    await expect(service.check()).resolves.toMatchObject({ phase: 'error' })
    expect(restoreProxy).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('keeps reporting the update error when restoring the proxy throws', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockRejectedValueOnce(proxyConnectionError())
    client.checkForUpdates.mockRejectedValueOnce(new Error('依旧连不上'))
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      retryWithoutProxy: async () => {},
      restoreProxy: async () => { throw new Error('恢复代理失败') },
    })

    const state = await service.check()
    expect(state.phase).toBe('error')
    expect(state.error?.message).toContain('依旧连不上')
    service.dispose()
  })

  it('never switches to direct mode for text that merely mentions the proxy error', async () => {
    const client = new FakeUpdater()
    // A mirror's HTML error body or a release note is attacker- or
    // operator-controlled text; it must not be able to drop the user's proxy.
    client.checkForUpdates.mockRejectedValueOnce(
      new Error('更新源返回异常: net::ERR_PROXY_CONNECTION_FAILED / proxy connection failed'),
    )
    const retryWithoutProxy = vi.fn(async () => {})
    const restoreProxy = vi.fn(async () => {})
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      retryWithoutProxy,
      restoreProxy,
    })

    await expect(service.check()).resolves.toMatchObject({ phase: 'error' })
    expect(retryWithoutProxy).not.toHaveBeenCalled()
    expect(restoreProxy).not.toHaveBeenCalled()
    expect(client.checkForUpdates).toHaveBeenCalledTimes(1)
    service.dispose()
  })

  it('restores the proxy after a direct-mode download retry', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockImplementationOnce(async () => {
      client.emit('update-available', updateInfo())
    })
    client.downloadUpdate.mockRejectedValueOnce(proxyConnectionError())
    const restoreProxy = vi.fn(async () => {})
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      unsignedChannel: true,
      retryWithoutProxy: async () => {
        client.downloadUpdate.mockImplementationOnce(async () => {
          client.emit('update-downloaded', updateInfo())
        })
      },
      restoreProxy,
    })

    await service.check()
    await expect(service.download()).resolves.toMatchObject({ phase: 'downloaded' })
    expect(restoreProxy).toHaveBeenCalledOnce()
    service.dispose()
  })

  it.each([
    ['a wrapped proxy challenge', new Error('check failed', { cause: { statusCode: 407 } })],
    ['a proxy challenge without a status field', new Error('HttpError: 407 Proxy Authentication Required')],
    ['proxy authentication rejected by Chromium', new Error('net::ERR_PROXY_AUTH_UNSUPPORTED')],
    ['an unexpected redirect', new Error('unexpected redirect')],
    ['the redirect limit', new Error('Too many redirects (> 10)')],
    ['a rejected login redirect', Object.assign(new Error('Found'), { statusCode: 302 })],
    ['a forbidden page', Object.assign(new Error('403 Forbidden'), {
      statusCode: 403, description: 'method: GET url: https://example.test/latest.yml\n\nData:\n<html>portal-private</html>',
    })],
    ['an authentication page header', Object.assign(new Error('401 Unauthorized\nHeaders: {"content-type":["text/html"]}'), { statusCode: 401 })],
  ])('explains network authentication during an update check for %s without retrying directly', async (_label, error) => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockImplementationOnce(async () => {
      client.emit('error', error)
      throw error
    })
    const retryWithoutProxy = vi.fn(async () => {})
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, retryWithoutProxy })
    const messages: string[] = []
    service.subscribe((snapshot) => {
      if (snapshot.error) messages.push(snapshot.error.message)
    })
    const state = await service.check({ manual: true })
    expect(state).toMatchObject({ phase: 'error', failedStep: 'check' })
    expect(state.error?.message).toMatch(/当前网络需要先登录认证，或请求被网络拦截.*网络设置/)
    expect(messages.length).toBeGreaterThan(0)
    expect(messages.every((message) => message === state.error?.message)).toBe(true)
    expect(JSON.stringify(state.error)).not.toMatch(/portal-private|并非本机问题/)
    expect(client.checkForUpdates).toHaveBeenCalledOnce()
    expect(retryWithoutProxy).not.toHaveBeenCalled()
    service.dispose()
  })

  it.each([403, 503])('does not diagnose network authentication for an ordinary HTTP %i error', async (statusCode) => {
    const client = new FakeUpdater()
    const body = statusCode === 503 ? '<html>service unavailable</html>' : '{"message":"Forbidden","request":407}'
    client.checkForUpdates.mockRejectedValueOnce(Object.assign(new Error(body), { statusCode }))
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true })
    const state = await service.check({ manual: true })
    expect(state.phase).toBe('error')
    expect(state.error?.message).not.toMatch(/网络设置|登录认证/)
    service.dispose()
  })

  it('limits the HTML signal to the check that received it when the updater loses the response body', async () => {
    const client = new FakeUpdater()
    const check = { authentication: false, stop: vi.fn() }
    const observeCheck = vi.fn(() => ({ ...check }))
    client.checkForUpdates.mockImplementation(async () => {
      client.emit('checking-for-update')
      const error = Object.assign(new Error('does not have a valid semver version: "undefined"'), { code: 'ERR_UPDATER_INVALID_VERSION' })
      client.emit('error', error)
      throw error
    })
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, observeCheck })
    check.authentication = true
    const first = await service.check({ manual: true })
    check.authentication = false
    client.checkForUpdates.mockRejectedValueOnce(new Error('net::ERR_NAME_NOT_RESOLVED'))
    const earlyFailure = await service.check({ manual: true })
    const second = await service.check({ manual: true })
    expect(first.error?.message).toMatch(/当前网络需要先登录认证，或请求被网络拦截.*网络设置/)
    expect(earlyFailure.error?.message).toBe(updateNetworkFailureMessages.dns)
    expect(second.error?.code).toBe('ERR_UPDATER_INVALID_VERSION')
    expect(second.error?.message).not.toContain('网络设置')
    expect(check.stop).toHaveBeenCalledTimes(2)
    expect(client.checkForUpdates).toHaveBeenCalledTimes(3)
    service.dispose()
  })

  it('explains network authentication when latest.yml is replaced by an HTML page', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockRejectedValueOnce(new Error(
      'YAMLException: unexpected token "<" while parsing <!doctype html>',
    ))
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      platform: 'win32',
    })

    await service.check()

    expect(service.getState()).toMatchObject({
      phase: 'error',
      error: {
        code: 'UPDATE_ERROR',
        message: expect.stringMatching(/当前网络需要先登录认证，或请求被网络拦截.*网络设置/),
        detail: '更新服务器返回了网页而不是 latest.yml',
      },
    })
  })

  it('names the macOS channel file for support when the update route returns HTML', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockRejectedValueOnce(new Error(
      'YAMLException: unexpected token "<" while parsing <!doctype html>',
    ))
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      platform: 'darwin',
    })

    await service.check()

    expect(service.getState().error?.detail).toBe('更新服务器返回了网页而不是 latest-mac.yml')
    // 文件名、「静态更新目录」是给发布那头看的，客户在三处失败提示里都只看到人话。
    expect(service.getState().error?.message).not.toMatch(/[A-Za-z]/)
  })

  it('turns a missing macOS channel manifest into actionable publisher guidance', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockRejectedValueOnce({
      code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND',
      message: 'Cannot find latest-mac.yml in the latest release artifacts',
    })
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      platform: 'darwin',
    })

    await service.check()

    expect(service.getState()).toMatchObject({
      phase: 'error',
      error: {
        code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND',
        message: '更新服务器上该版本的更新文件尚未就绪，并非本机问题。请稍后重试；如急需使用，请联系客服。',
        detail: '更新服务器缺少更新清单 latest-mac.yml',
      },
    })
  })

  it('turns a plain HTTP 404 for the macOS channel manifest into publisher guidance', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockRejectedValueOnce(new Error(
      'HttpError: 404 Not Found for https://updates.example.test/xingmang-manager/latest-mac.yml',
    ))
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      platform: 'darwin',
    })

    await service.check()

    expect(service.getState()).toMatchObject({
      phase: 'error',
      error: {
        code: 'UPDATE_ERROR',
        message: '更新服务器上该版本的更新文件尚未就绪，并非本机问题。请稍后重试；如急需使用，请联系客服。',
        detail: '更新服务器缺少更新清单 latest-mac.yml',
      },
    })
  })

  it('keeps a 404 for another resource generic when prose names the macOS channel manifest', async () => {
    const client = new FakeUpdater()
    const error = 'HttpError: 404 method: GET url: https://updates.example.test/xingmang-manager/release-notes.txt; expected latest-mac.yml'
    client.checkForUpdates.mockRejectedValueOnce(new Error(error))
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      platform: 'darwin',
    })

    await service.check()

    expect(service.getState()).toMatchObject({
      phase: 'error',
      error: { code: 'UPDATE_ERROR', detail: error },
    })
  })

  it('keeps a 404 generic when a later URL names the macOS channel manifest', async () => {
    const client = new FakeUpdater()
    const error = 'HttpError: 404 method: GET url: https://updates.example.test/release-notes.txt; manifest URL: https://updates.example.test/latest-mac.yml'
    client.checkForUpdates.mockRejectedValueOnce(new Error(error))
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      platform: 'darwin',
    })

    await service.check()

    expect(service.getState()).toMatchObject({
      phase: 'error',
      error: { code: 'UPDATE_ERROR', detail: error },
    })
  })

  it('enables dev config for explicit testing but blocks installation', () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: false,
      enableDevelopmentUpdates: true,
    })
    expect(client.forceDevUpdateConfig).toBe(true)
    client.emit('update-downloaded', updateInfo())
    expect(() => service.install()).toThrow('开发环境禁止')
  })

  it('does not hold the development startup screen while a test update downloads', async () => {
    const client = new FakeUpdater()
    const download: { finish: (() => void) | null } = { finish: null }
    client.checkForUpdates.mockImplementationOnce(async () => {
      client.emit('update-available', updateInfo())
    })
    client.downloadUpdate.mockImplementationOnce(() => new Promise<void>((resolve) => {
      download.finish = resolve
    }))
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: false,
      enableDevelopmentUpdates: true,
    })

    await expect(service.startup()).resolves.toMatchObject({
      phase: 'available',
      development: true,
    })
    expect(client.downloadUpdate).toHaveBeenCalledTimes(1)
    expect(service.getState().phase).toBe('downloading')
    download.finish?.()
  })

  it('keeps a verified package retryable when launching the installer fails', async () => {
    vi.useFakeTimers()
    try {
      const client = new FakeUpdater()
      client.quitAndInstall
        .mockImplementationOnce(() => {
          throw new Error('installer spawn failed')
        })
        .mockImplementationOnce(() => undefined)
      const service = createUpdaterService(client, {
        currentVersion: '1.0.0',
        isPackaged: true,
        platform: 'win32',
      })

      client.emit('update-downloaded', updateInfo())
      clickInstall(service)
      expect(service.getState()).toMatchObject({
        phase: 'downloaded',
        error: { detail: 'installer spawn failed' },
      })
      expect(service.install()).toEqual({ accepted: true })
      expect(client.quitAndInstall).toHaveBeenCalledTimes(2)
      expect(service.getState().error).toBeNull()
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('allows a manual check to re-enter checking after an install failure', async () => {
    vi.useFakeTimers()
    try {
      const client = new FakeUpdater()
      client.quitAndInstall.mockImplementationOnce(() => {
        throw new Error('installer spawn failed')
      })
      const service = createUpdaterService(client, {
        currentVersion: '1.0.0',
        isPackaged: true,
        platform: 'win32',
      })

      client.emit('update-downloaded', updateInfo())
      clickInstall(service)
      expect(service.getState()).toMatchObject({
        phase: 'downloaded',
        error: { detail: 'installer spawn failed' },
      })

      await expect(service.check()).resolves.toMatchObject({ phase: 'checking', error: null })
      expect(client.checkForUpdates).toHaveBeenCalledTimes(1)
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports a launch timeout, permits retry, and cancels duplicate install timers on dispose', async () => {
    vi.useFakeTimers()
    try {
      const client = new FakeUpdater()
      const service = createUpdaterService(client, {
        currentVersion: '1.0.0',
        isPackaged: true,
        platform: 'win32',
        installLaunchTimeoutMs: 25,
      })

      client.emit('update-downloaded', updateInfo())
      client.emit('update-downloaded', updateInfo())
      clickInstall(service)
      clickInstall(service)
      await vi.advanceTimersByTimeAsync(25)
      expect(client.quitAndInstall).toHaveBeenCalledTimes(1)
      expect(service.getState()).toMatchObject({
        phase: 'downloaded',
        error: { code: 'UPDATE_INSTALL_LAUNCH_TIMEOUT', message: expect.stringContaining('点击「重新安装」') },
      })
      // 强制更新那道门里软件用不了、也没有更新页，这句不许再把人往那儿指。
      expect(service.getState().error?.message).not.toMatch(/照常能用|「更新」页/)
      expect(service.install()).toEqual({ accepted: true })
      expect(client.quitAndInstall).toHaveBeenCalledTimes(2)
      service.dispose()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(client.quitAndInstall).toHaveBeenCalledTimes(2)

      const disposedClient = new FakeUpdater()
      const disposedService = createUpdaterService(disposedClient, {
        currentVersion: '1.0.0',
        isPackaged: true,
        platform: 'win32',
      })
      disposedClient.emit('update-downloaded', updateInfo())
      disposedClient.emit('update-downloaded', updateInfo())
      disposedService.dispose()
      clickInstall(disposedService)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(disposedClient.quitAndInstall).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports a macOS handoff timeout and reuses its listener when retrying', async () => {
    vi.useFakeTimers()
    try {
      const client = new FakeMacUpdater()
      const service = createUpdaterService(client, {
        currentVersion: '1.0.0',
        isPackaged: true,
        platform: 'darwin',
        installLaunchTimeoutMs: 25,
        macInstallHandoff: macInstallHandoffFor(client),
      })
      const updateDownloadedListenerCount = client.listenerCount('update-downloaded')
      const errorListenerCount = client.listenerCount('error')
      expect(updateDownloadedListenerCount).toBe(1)
      expect(errorListenerCount).toBe(1)

      client.emit('update-downloaded', updateInfo())
      clickInstall(service)
      expect(client.quitAndInstall).toHaveBeenCalledTimes(1)
      expect(client.nativeCheckForUpdates).toHaveBeenCalledTimes(1)
      expect(service.getState()).toMatchObject({ phase: 'downloaded', error: null })

      await vi.advanceTimersByTimeAsync(25)
      expect(service.getState()).toMatchObject({
        phase: 'downloaded',
        error: { code: 'UPDATE_INSTALL_LAUNCH_TIMEOUT' },
      })
      expect(service.install()).toEqual({ accepted: true })
      expect(client.quitAndInstall).toHaveBeenCalledTimes(1)
      expect(client.nativeCheckForUpdates).toHaveBeenCalledTimes(2)
      expect(service.getState()).toMatchObject({ phase: 'downloaded', error: null })
      expect(client.listenerCount('update-downloaded')).toBe(updateDownloadedListenerCount)
      expect(client.listenerCount('error')).toBe(errorListenerCount)

      service.dispose()
      expect(client.listenerCount('update-downloaded')).toBe(0)
      expect(client.listenerCount('error')).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reuses one native macOS install handoff when retrying after an updater error', async () => {
    vi.useFakeTimers()
    try {
      const client = new FakeMacUpdater()
      const baselineNativeDownloadedListeners = client.nativeUpdater.listenerCount('update-downloaded')
      const service = createUpdaterService(client, {
        currentVersion: '1.0.0',
        isPackaged: true,
        platform: 'darwin',
        macInstallHandoff: macInstallHandoffFor(client),
      })

      client.emit('update-downloaded', updateInfo())
      clickInstall(service)
      expect(client.quitAndInstall).toHaveBeenCalledTimes(1)
      expect(client.nativeCheckForUpdates).toHaveBeenCalledTimes(1)
      expect(client.nativeUpdater.listenerCount('update-downloaded')).toBe(
        baselineNativeDownloadedListeners + 1,
      )

      client.nativeUpdater.emit('error', {
        code: 'SQUIRREL_INSTALL_FAILED',
        message: 'native install failed',
      })
      expect(service.getState()).toMatchObject({
        phase: 'downloaded',
        error: { code: 'SQUIRREL_INSTALL_FAILED' },
      })

      expect(service.install()).toEqual({ accepted: true })
      expect(client.quitAndInstall).toHaveBeenCalledTimes(1)
      expect(client.nativeCheckForUpdates).toHaveBeenCalledTimes(2)
      expect(client.nativeUpdater.listenerCount('update-downloaded')).toBe(
        baselineNativeDownloadedListeners + 1,
      )

      client.nativeUpdater.emit('update-downloaded')
      expect(client.nativeQuitAndInstall).toHaveBeenCalledTimes(1)
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reuses a macOS handoff whose native check throws after registering its listener', async () => {
    vi.useFakeTimers()
    try {
      const client = new FakeMacUpdater()
      const baselineNativeDownloadedListeners = client.nativeUpdater.listenerCount('update-downloaded')
      client.nativeCheckForUpdates
        .mockImplementationOnce(() => {
          throw new Error('native check failed')
        })
        .mockImplementationOnce(() => undefined)
      const service = createUpdaterService(client, {
        currentVersion: '1.0.0',
        isPackaged: true,
        platform: 'darwin',
        macInstallHandoff: macInstallHandoffFor(client),
      })

      client.emit('update-downloaded', updateInfo())
      clickInstall(service)
      expect(service.getState()).toMatchObject({
        phase: 'downloaded',
        error: { detail: 'native check failed' },
      })
      expect(client.nativeUpdater.listenerCount('update-downloaded')).toBe(
        baselineNativeDownloadedListeners + 1,
      )

      expect(service.install()).toEqual({ accepted: true })
      expect(client.quitAndInstall).toHaveBeenCalledTimes(1)
      expect(client.nativeCheckForUpdates).toHaveBeenCalledTimes(2)
      expect(client.nativeUpdater.listenerCount('update-downloaded')).toBe(
        baselineNativeDownloadedListeners + 1,
      )

      client.nativeUpdater.emit('update-downloaded')
      expect(client.nativeQuitAndInstall).toHaveBeenCalledTimes(1)
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries the upstream macOS handoff when it throws before registering a listener', async () => {
    vi.useFakeTimers()
    try {
      const client = new FakeMacUpdater()
      const baselineNativeDownloadedListeners = client.nativeUpdater.listenerCount('update-downloaded')
      client.quitAndInstall
        .mockImplementationOnce(() => {
          throw new Error('pre-registration failure')
        })
        .mockImplementationOnce(() => {
          client.nativeUpdater.on('update-downloaded', () => client.nativeQuitAndInstall())
          client.nativeCheckForUpdates()
        })
      const service = createUpdaterService(client, {
        currentVersion: '1.0.0',
        isPackaged: true,
        platform: 'darwin',
        macInstallHandoff: macInstallHandoffFor(client),
      })

      client.emit('update-downloaded', updateInfo())
      clickInstall(service)
      expect(service.getState()).toMatchObject({
        phase: 'downloaded',
        error: { detail: 'pre-registration failure' },
      })
      expect(client.nativeUpdater.listenerCount('update-downloaded')).toBe(
        baselineNativeDownloadedListeners,
      )

      expect(service.install()).toEqual({ accepted: true })
      expect(client.quitAndInstall).toHaveBeenCalledTimes(2)
      expect(client.nativeCheckForUpdates).toHaveBeenCalledTimes(1)
      expect(client.nativeUpdater.listenerCount('update-downloaded')).toBe(
        baselineNativeDownloadedListeners + 1,
      )
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps duplicate native macOS errors retryable after the handoff starts', async () => {
    vi.useFakeTimers()
    try {
      const client = new FakeMacUpdater()
      const service = createUpdaterService(client, {
        currentVersion: '1.0.0',
        isPackaged: true,
        platform: 'darwin',
        macInstallHandoff: macInstallHandoffFor(client),
      })

      client.emit('update-downloaded', updateInfo())
      clickInstall(service)
      client.nativeUpdater.emit('error', {
        code: 'SQUIRREL_INSTALL_FAILED',
        message: 'native install failed',
      })
      client.nativeUpdater.emit('error', {
        code: 'SQUIRREL_INSTALL_FAILED_AGAIN',
        message: 'duplicate native install failure',
      })

      expect(service.getState()).toMatchObject({
        phase: 'downloaded',
        error: {
          code: 'SQUIRREL_INSTALL_FAILED_AGAIN',
          detail: 'duplicate native install failure',
        },
      })
      expect(service.install()).toEqual({ accepted: true })
      expect(client.quitAndInstall).toHaveBeenCalledTimes(1)
      expect(client.nativeCheckForUpdates).toHaveBeenCalledTimes(2)
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the Windows error transition after an installer launch failure', async () => {
    vi.useFakeTimers()
    try {
      const client = new FakeUpdater()
      client.quitAndInstall.mockImplementationOnce(() => {
        throw new Error('installer spawn failed')
      })
      const service = createUpdaterService(client, {
        currentVersion: '1.0.0',
        isPackaged: true,
        platform: 'win32',
      })

      client.emit('update-downloaded', updateInfo())
      clickInstall(service)
      expect(service.getState()).toMatchObject({
        phase: 'downloaded',
        error: { detail: 'installer spawn failed' },
      })

      client.emit('error', { code: 'UPDATE_ERROR', message: 'updater failed again' })
      expect(service.getState()).toMatchObject({
        phase: 'error',
        error: { code: 'UPDATE_ERROR', detail: 'updater failed again' },
      })
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('service status from the update feed', () => {
  it('carries a maintenance notice into every snapshot and announces only changes', () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true })
    const seen: unknown[] = []
    service.subscribe((state) => seen.push(state.serviceMaintenance))
    expect(service.getState().serviceMaintenance).toBeNull()

    service.setServiceStatus({ maintenance: { message: '升级中' } })
    service.setServiceStatus({ maintenance: { message: '升级中' } })
    expect(service.getState()).toMatchObject({ phase: 'idle', serviceMaintenance: { message: '升级中' } })
    service.setServiceStatus(null)
    expect(service.getState().serviceMaintenance).toBeNull()
    expect(seen).toEqual([{ message: '升级中' }, null])
    service.dispose()
  })

  it('never reopens a feature from a stale, incomplete or conflicting snapshot after restart', () => {
    const service = createUpdaterService(new FakeUpdater(), { currentVersion: '1.0.0', isPackaged: true })
    const switchesUpdatedAt = '2026-09-23T06:00:00.000Z'
    const off = {
      switchesUpdatedAt, featuresOff: [{ feature: 'canvas-runtime' as const }],
      knownIssues: [{ page: 'home' as const, message: '请稍后再试。' }], paymentMethodsOff: [],
    }
    service.restoreServiceSwitches(off)
    const clear = { maintenance: null, knownIssues: [], featuresOff: [], paymentMethodsOff: [] }
    const next = '2026-09-23T06:00:00.001Z'
    for (const status of [
      { ...clear, switchesUpdatedAt: '2026-09-23T05:59:59.999Z', updatedAt: next },
      { ...clear, switchesUpdatedAt },
      clear,
      { maintenance: null, switchesUpdatedAt: next, featuresOff: [] },
    ]) {
      service.setServiceStatus(status)
      expect(service.getState().featuresOff).toEqual(['canvas-runtime'])
      expect(service.getState().knownIssues).toEqual(off.knownIssues)
    }
    service.setServiceStatus({ ...clear, switchesUpdatedAt: next, releaseGuardRejected: 'signature' })
    expect(service.getState().featuresOff).toEqual([])
    expect(service.getState().knownIssues).toEqual([])
    service.setServiceStatus({ ...off, maintenance: null })
    expect(service.getState().featuresOff).toEqual([])
    service.dispose()
  })

  // The updater receives complete, persisted snapshots from the host. An
  // explicit release is a later snapshot with empty lists, never an omission.
  const storedSwitches = { switchesUpdatedAt: '2026-09-23T06:00:00.000Z', featuresOff: [], paymentMethodsOff: [], knownIssues: [] }
  const releasedSwitches = { ...storedSwitches, switchesUpdatedAt: '2026-09-23T06:00:00.001Z' }

  it('carries only the known issues for this version and package, and keeps them across a failed read', () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, { currentVersion: '0.2.23', isPackaged: true, platform: 'win32', arch: 'x64' })
    const seen: unknown[] = []
    service.subscribe((state) => seen.push(state.knownIssues))
    expect(service.getState()).not.toHaveProperty('knownIssues')

    const status = {
      maintenance: null,
      ...storedSwitches,
      knownIssues: [
        { page: 'recharge' as const, message: '支付宝暂时打不开，请先用微信付款。', action: 'support' as const, versions: ['0.2.23'], platforms: ['windows'] },
        { page: 'home' as const, message: '只给 Mac', platforms: ['mac'] },
        { page: 'all' as const, message: '只给 0.2.24', versions: ['0.2.24'] },
      ],
    }
    service.setServiceStatus(status)
    service.setServiceStatus(status)
    const shown = [{ page: 'recharge', message: '支付宝暂时打不开，请先用微信付款。', action: 'support' }]
    expect(service.getState().knownIssues).toEqual(shown)
    // 一次没读到状态文件：先这样绕过去的那句话不收起来，免得客户当成已经修好了。
    service.setServiceStatus(null)
    expect(service.getState().knownIssues).toEqual(shown)
    // 读到了、发布者撤掉了，才收起来。
    service.setServiceStatus({ maintenance: null, ...releasedSwitches })
    expect(service.getState().knownIssues).toEqual([])
    expect(seen).toEqual([shown, []])
    service.dispose()
  })

  it('carries only the features switched off for this version and package, and keeps them across a failed read', () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, { currentVersion: '0.2.23', isPackaged: true, platform: 'darwin', arch: 'arm64' })
    const seen: unknown[] = []
    service.subscribe((state) => seen.push(state.featuresOff))
    expect(service.getState()).not.toHaveProperty('featuresOff')

    const status = {
      maintenance: null,
      ...storedSwitches,
      featuresOff: [
        { feature: 'launch:codex' as const, platforms: ['mac'] },
        { feature: 'video-studio' as const, versions: ['0.2.23'] },
        { feature: 'install:codex' as const, platforms: ['windows'] },
        { feature: 'codex-remote' as const, versions: ['0.2.24'] },
      ],
    }
    service.setServiceStatus(status)
    service.setServiceStatus(status)
    expect(service.getState().featuresOff).toEqual(['video-studio', 'launch:codex'])
    // 一次没读到状态文件：关掉的照样关着，坏掉的那条路不能因为这一次又开了。
    service.setServiceStatus(null)
    expect(service.getState().featuresOff).toEqual(['video-studio', 'launch:codex'])
    service.setServiceStatus({ maintenance: null, ...releasedSwitches })
    expect(service.getState().featuresOff).toEqual([])
    expect(seen).toEqual([['video-studio', 'launch:codex'], []])
    service.dispose()
  })

  it('puts back the switches remembered from the last launch until the status file is read', () => {
    // D83：读不到更新目录的电脑重开一次，关掉的功能不能又放出来，「先这样绕过去」那句也不能收起来。
    const client = new FakeUpdater()
    const service = createUpdaterService(client, { currentVersion: '0.2.24', isPackaged: true, platform: 'win32', arch: 'x64' })
    const seen: unknown[] = []
    service.subscribe((state) => seen.push([state.featuresOff, state.knownIssues]))
    service.restoreServiceSwitches({
      ...storedSwitches,
      knownIssues: [
        { page: 'chat', message: '聊天先换个型号用。' },
        { page: 'home', message: '只给 0.2.23', versions: ['0.2.23'] },
      ],
      featuresOff: [
        { feature: 'launch:codex' },
        { feature: 'video-studio', platforms: ['windows'] },
        { feature: 'codex-remote', platforms: ['mac'] },
      ],
    })
    expect(service.getState().featuresOff).toEqual(['video-studio', 'launch:codex'])
    expect(service.getState().knownIssues).toEqual([{ page: 'chat', message: '聊天先换个型号用。' }])
    // 这次还是没读到：照记下的那份办。
    service.setServiceStatus(null)
    expect(service.getState().featuresOff).toEqual(['video-studio', 'launch:codex'])
    // 读到了，以读到的为准；之后再交记下的那份也不理。
    service.setServiceStatus({ maintenance: null, ...releasedSwitches, featuresOff: [{ feature: 'codex-remote' }] })
    expect(service.getState().featuresOff).toEqual(['codex-remote'])
    expect(service.getState().knownIssues).toEqual([])
    service.restoreServiceSwitches({ ...storedSwitches, featuresOff: [{ feature: 'launch:codex' }] })
    expect(service.getState().featuresOff).toEqual(['codex-remote'])
    expect(seen).toEqual([
      [['video-studio', 'launch:codex'], [{ page: 'chat', message: '聊天先换个型号用。' }]],
      [['codex-remote'], []],
    ])
    service.dispose()
  })

  it('leaves the snapshot untouched when nothing remembered applies to this version and package', () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, { currentVersion: '0.2.24', isPackaged: true, platform: 'darwin', arch: 'arm64' })
    const listener = vi.fn()
    service.subscribe(listener)
    service.restoreServiceSwitches({})
    service.restoreServiceSwitches({ ...storedSwitches, featuresOff: [{ feature: 'video-studio', versions: ['0.2.23'] }], knownIssues: [{ page: 'all', message: '只给 Windows', platforms: ['windows'] }] })
    expect(listener).not.toHaveBeenCalled()
    expect(service.getState()).not.toHaveProperty('featuresOff')
    expect(service.getState()).not.toHaveProperty('knownIssues')
    service.dispose()
  })

  it('does not disturb an update failure the user is looking at', () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true })
    client.emit('error', { code: 'UPDATE_ERROR', message: 'broken' })
    service.setServiceStatus({ maintenance: { message: null } })
    expect(service.getState()).toMatchObject({
      phase: 'error',
      failedStep: 'check',
      error: { code: 'UPDATE_ERROR' },
      serviceMaintenance: { message: null },
    })
    service.dispose()
  })
})

// 直连适配第二步：「自动」会在运行中换线路，更新地址每次检查前按这会儿的线路选；直连那份没查通时
// 宿主换回包里那份，这里当场再查一次。
describe('update feed line', () => {
  it('asks the host which feed to use before reading the service status and before every check', async () => {
    const client = new FakeUpdater()
    const order: string[] = []
    client.checkForUpdates.mockImplementation(async () => {
      order.push('check')
      client.emit('update-not-available', updateInfo('1.0.0'))
    })
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      refreshServiceStatus: async () => {
        order.push('status')
        return null
      },
      feedRoute: { prepare: () => { order.push('prepare') }, fallBack: () => false },
    })

    await service.check()
    await service.check()

    expect(order).toEqual(['prepare', 'status', 'check', 'prepare', 'status', 'check'])
    service.dispose()
  })

  it('waits for an asynchronous feed choice before it reads the status file of that feed', async () => {
    // 宿主异步选好目录以后，状态文件要读选好的那个目录里的。
    const client = new FakeUpdater()
    const order: string[] = []
    client.checkForUpdates.mockImplementation(async () => {
      order.push('check')
      client.emit('update-not-available', updateInfo('1.0.0'))
    })
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      refreshServiceStatus: async () => {
        order.push('status')
        return null
      },
      feedRoute: {
        prepare: async () => {
          order.push('prepare')
          await new Promise((resolve) => setTimeout(resolve, 5))
          order.push('chosen')
        },
        fallBack: () => false,
      },
    })

    await service.check()

    expect(order).toEqual(['prepare', 'chosen', 'status', 'check'])
    service.dispose()
  })

  it('re-arms the downgrade guard after every feed switch, including the retry on the default feed', async () => {
    // 换地址那一步（不管是 prepare 选目录，还是没查通退回默认目录）哪怕顺手打开了降级（electron-updater 设 channel
    // 就会），真去查的那一刻也要按撤回名单重设：换过去的目录版本可能比本机旧，不能被当成「新版本」装回去。
    const client = new FakeUpdater()
    const seen: boolean[] = []
    client.checkForUpdates.mockImplementationOnce(async () => {
      seen.push(client.allowDowngrade)
      throw Object.assign(new Error('Cannot find channel "latest.yml" update info'), { code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' })
    })
    client.checkForUpdates.mockImplementationOnce(async () => {
      seen.push(client.allowDowngrade)
      client.emit('update-not-available', updateInfo('1.0.0'))
    })
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      feedRoute: {
        prepare: async () => { client.allowDowngrade = true },
        fallBack: () => {
          client.allowDowngrade = true
          return true
        },
      },
    })

    await expect(service.check()).resolves.toMatchObject({ phase: 'not-available', error: null })
    expect(seen).toEqual([false, false])
    service.dispose()
  })

  it('still allows the downgrade off a withdrawn version on both feeds', async () => {
    const client = new FakeUpdater()
    const seen: boolean[] = []
    client.checkForUpdates.mockImplementationOnce(async () => {
      seen.push(client.allowDowngrade)
      throw Object.assign(new Error('HttpError: 404'), { statusCode: 404 })
    })
    client.checkForUpdates.mockImplementationOnce(async () => {
      seen.push(client.allowDowngrade)
      client.emit('update-available', updateInfo('0.9.0'))
    })
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      refreshServiceStatus: async () => ({ maintenance: null, badVersions: ['1.0.0'], rollout: null }),
      feedRoute: {
        prepare: async () => { client.allowDowngrade = false },
        fallBack: () => {
          client.allowDowngrade = false
          return true
        },
      },
    })

    await expect(service.check()).resolves.toMatchObject({ phase: 'available', availableVersion: '0.9.0', rollback: true })
    expect(seen).toEqual([true, true])
    service.dispose()
  })

  it('re-arms the downgrade guard when it checks again before comparing what it already downloaded', async () => {
    const client = new FakeUpdater()
    const seen: boolean[] = []
    client.checkForUpdates.mockImplementation(async () => {
      seen.push(client.allowDowngrade)
      client.emit('update-not-available', updateInfo('1.1.0'))
    })
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      feedRoute: { prepare: async () => { client.allowDowngrade = true }, fallBack: () => false },
    })
    client.emit('update-available', updateInfo('1.1.0'))
    client.emit('update-downloaded', updateInfo('1.1.0'))

    await service.scheduledCheck()

    expect(seen).toEqual([false])
    expect(service.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0' })
    service.dispose()
  })

  it('checks once more on the default feed when the host takes the failure as the direct line\'s', async () => {
    const client = new FakeUpdater()
    const failure = new Error('net::ERR_CONNECTION_REFUSED')
    client.checkForUpdates.mockRejectedValueOnce(failure)
    client.checkForUpdates.mockImplementationOnce(async () => {
      client.emit('update-not-available', updateInfo('1.0.0'))
    })
    const fallBack = vi.fn(() => true)
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      feedRoute: { prepare: () => undefined, fallBack },
    })

    await expect(service.check()).resolves.toMatchObject({ phase: 'not-available', error: null })
    expect(fallBack).toHaveBeenCalledWith(failure)
    expect(client.checkForUpdates).toHaveBeenCalledTimes(2)
    service.dispose()
  })

  it('reports the failure without another try when the host keeps the feed', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockRejectedValueOnce(new Error('依旧连不上'))
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      feedRoute: { prepare: () => undefined, fallBack: () => false },
    })

    const state = await service.check()
    expect(state).toMatchObject({ phase: 'error', failedStep: 'check' })
    expect(state.error?.message).toContain('依旧连不上')
    expect(client.checkForUpdates).toHaveBeenCalledTimes(1)
    service.dispose()
  })

  it('reports what the second try ran into when the default feed fails as well', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockRejectedValueOnce(new Error('net::ERR_CONNECTION_REFUSED'))
    client.checkForUpdates.mockRejectedValueOnce(new Error('默认线路也没连上'))
    const fallBack = vi.fn(() => true)
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      feedRoute: { prepare: () => undefined, fallBack },
    })

    const state = await service.check()
    expect(state.phase).toBe('error')
    expect(state.error?.message).toContain('默认线路也没连上')
    expect(fallBack).toHaveBeenCalledOnce()
    expect(client.checkForUpdates).toHaveBeenCalledTimes(2)
    service.dispose()
  })

  it('still checks when choosing the feed throws, and treats a throwing fallback as no fallback', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockRejectedValueOnce(new Error('依旧连不上'))
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      feedRoute: {
        prepare: () => { throw new Error('setFeedURL failed') },
        fallBack: () => { throw new Error('controller gone') },
      },
    })

    await expect(service.check()).resolves.toMatchObject({ phase: 'error' })
    expect(client.checkForUpdates).toHaveBeenCalledTimes(1)
    service.dispose()
  })

  it('leaves a proxy failure to the proxy retry', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockRejectedValueOnce(proxyConnectionError())
    client.checkForUpdates.mockImplementationOnce(async () => {
      client.emit('update-not-available', updateInfo('1.0.0'))
    })
    const fallBack = vi.fn(() => true)
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      retryWithoutProxy: async () => undefined,
      restoreProxy: async () => undefined,
      feedRoute: { prepare: () => undefined, fallBack },
    })

    await expect(service.check()).resolves.toMatchObject({ phase: 'not-available' })
    expect(fallBack).not.toHaveBeenCalled()
    service.dispose()
  })
})

// D84：「自动」线路时安装包在直连那份上没下成，宿主换回包里那份，这里在那份上重查一次再下一次。
describe('update package on the default feed after the direct feed fails', () => {
  // electron-updater 下载失败时先发 error 再让那次下载失败（AppUpdater.downloadUpdate 的 errorHandler）。
  function failingDownload(client: FakeUpdater, error: Error) {
    return async () => {
      client.emit('error', error)
      throw error
    }
  }

  function finishedDownload(client: FakeUpdater, version = '1.1.0') {
    return async () => {
      client.emit('download-progress', { percent: 100, bytesPerSecond: 1, transferred: 10, total: 10, delta: 0 })
      client.emit('update-downloaded', updateInfo(version))
    }
  }

  function feedService(client: FakeUpdater, fallBackDownload: (error: unknown, stalled: boolean) => boolean, runtime: Partial<UpdaterRuntime> = {}) {
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      feedRoute: { prepare: () => undefined, fallBack: () => false, fallBackDownload },
      ...runtime,
    })
    client.emit('update-available', updateInfo())
    const phases: string[] = []
    service.subscribe((state) => phases.push(state.phase))
    return { service, phases }
  }

  it('checks again and downloads on the default feed when the host switches feeds', async () => {
    const client = new FakeUpdater()
    const failure = new Error('net::ERR_CONNECTION_RESET')
    client.downloadUpdate.mockImplementationOnce(failingDownload(client, failure))
    client.downloadUpdate.mockImplementationOnce(finishedDownload(client))
    client.checkForUpdates.mockImplementationOnce(async () => {
      client.emit('checking-for-update')
      client.emit('update-available', updateInfo())
    })
    const fallBackDownload = vi.fn(() => true)
    const { service, phases } = feedService(client, fallBackDownload)

    await expect(service.download()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0', error: null })
    expect(fallBackDownload).toHaveBeenCalledOnce()
    expect(fallBackDownload).toHaveBeenCalledWith(failure, false)
    expect(client.checkForUpdates).toHaveBeenCalledOnce()
    expect(client.downloadUpdate).toHaveBeenCalledTimes(2)
    // 重查的那一下不闪回「正在检查」「有新版本」：「必须更新」那道门和自动更新会当成还没开始下，再起一次下载。
    expect(phases).not.toContain('checking')
    expect(phases).not.toContain('available')
    expect(phases.at(-1)).toBe('downloaded')
    service.dispose()
  })

  it('does not start a second download when only the fallback offer is below the minimum', async () => {
    const client = new FakeUpdater()
    client.downloadUpdate.mockImplementationOnce(failingDownload(client, new Error('net::ERR_CONNECTION_RESET')))
    client.checkForUpdates.mockImplementationOnce(async () => {
      client.emit('update-available', updateInfo('1.0.1'))
    })
    const { service } = feedService(client, () => true)
    try {
      service.setServiceStatus({ maintenance: null, minimumVersion: '1.1.0' })
      await service.download()
      expect(client.downloadUpdate).toHaveBeenCalledOnce()
      expect(service.getState()).toMatchObject({ phase: 'available', availableBelowMinimum: true, availableVersion: '1.0.1' })
    } finally {
      service.dispose()
    }
  })

  it('rechecks the minimum after switching off a proxy for a download retry', async () => {
    const client = new FakeUpdater()
    client.downloadUpdate.mockRejectedValueOnce(proxyConnectionError())
    const restoreProxy = vi.fn(async () => {})
    const { service } = feedService(client, () => false, {
      retryWithoutProxy: async () => { service.setServiceStatus({ maintenance: null, minimumVersion: '1.2.0' }) },
      restoreProxy,
    })
    try {
      await service.download()
      expect(restoreProxy).toHaveBeenCalledOnce()
      expect(client.downloadUpdate).toHaveBeenCalledOnce()
      expect(service.getState()).toMatchObject({ phase: 'available', availableBelowMinimum: true, availableVersion: '1.1.0' })
    } finally {
      service.dispose()
    }
  })

  it('reports the download failure as before when the host keeps the feed', async () => {
    const client = new FakeUpdater()
    const failure = new Error('net::ERR_CONNECTION_RESET')
    client.downloadUpdate.mockImplementationOnce(failingDownload(client, failure))
    const fallBackDownload = vi.fn(() => false)
    const { service } = feedService(client, fallBackDownload)

    const state = await service.download()
    expect(state).toMatchObject({ phase: 'error', failedStep: 'download' })
    expect(fallBackDownload).toHaveBeenCalledWith(failure, false)
    expect(client.checkForUpdates).not.toHaveBeenCalled()
    expect(client.downloadUpdate).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('treats a throwing host as keeping the feed', async () => {
    const client = new FakeUpdater()
    client.downloadUpdate.mockImplementationOnce(failingDownload(client, new Error('net::ERR_CONNECTION_RESET')))
    const { service } = feedService(client, () => { throw new Error('controller gone') })

    await expect(service.download()).resolves.toMatchObject({ phase: 'error', failedStep: 'download' })
    expect(client.checkForUpdates).not.toHaveBeenCalled()
    service.dispose()
  })

  it('reports what the default feed ran into when the package fails there too, and asks only once', async () => {
    const client = new FakeUpdater()
    client.downloadUpdate.mockImplementationOnce(failingDownload(client, new Error('net::ERR_CONNECTION_RESET')))
    client.downloadUpdate.mockImplementationOnce(failingDownload(client, new Error('net::ERR_NAME_NOT_RESOLVED')))
    client.checkForUpdates.mockImplementationOnce(async () => {
      client.emit('update-available', updateInfo())
    })
    const fallBackDownload = vi.fn(() => true)
    const { service } = feedService(client, fallBackDownload)

    const state = await service.download()
    expect(state).toMatchObject({ phase: 'error', failedStep: 'download' })
    expect(state.error?.message).toBe(updateNetworkFailureMessages.dns)
    expect(fallBackDownload).toHaveBeenCalledOnce()
    expect(client.downloadUpdate).toHaveBeenCalledTimes(2)
    service.dispose()
  })

  it('reports a failed recheck on the default feed as the download failure', async () => {
    const client = new FakeUpdater()
    client.downloadUpdate.mockImplementationOnce(failingDownload(client, new Error('net::ERR_CONNECTION_RESET')))
    client.checkForUpdates.mockImplementationOnce(async () => {
      const error = new Error('net::ERR_INTERNET_DISCONNECTED')
      client.emit('error', error)
      throw error
    })
    const { service } = feedService(client, () => true)

    const state = await service.download()
    expect(state).toMatchObject({ phase: 'error', failedStep: 'download' })
    expect(state.error?.message).toBe(updateNetworkFailureMessages.offline)
    expect(client.downloadUpdate).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('stops at what the default feed says when it no longer offers a version', async () => {
    const client = new FakeUpdater()
    client.downloadUpdate.mockImplementationOnce(failingDownload(client, new Error('net::ERR_CONNECTION_RESET')))
    client.checkForUpdates.mockImplementationOnce(async () => {
      client.emit('update-not-available', updateInfo('1.0.0'))
    })
    const { service } = feedService(client, () => true)

    await expect(service.download()).resolves.toMatchObject({ phase: 'not-available', availableVersion: null, error: null })
    expect(client.downloadUpdate).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('goes around a proxy already found down when it switches feeds', async () => {
    const client = new FakeUpdater()
    const order: string[] = []
    client.downloadUpdate.mockImplementationOnce(async () => {
      order.push('download')
      throw proxyConnectionError()
    })
    client.downloadUpdate.mockImplementationOnce(async () => {
      order.push('download')
      throw new Error('net::ERR_CONNECTION_RESET')
    })
    client.downloadUpdate.mockImplementationOnce(async () => {
      order.push('download')
      await finishedDownload(client)()
    })
    client.checkForUpdates.mockImplementationOnce(async () => {
      order.push('check')
      client.emit('update-available', updateInfo())
    })
    const fallBackDownload = vi.fn(() => true)
    const { service } = feedService(client, fallBackDownload, {
      retryWithoutProxy: async () => { order.push('direct') },
      restoreProxy: async () => { order.push('restore') },
    })

    await expect(service.download()).resolves.toMatchObject({ phase: 'downloaded', error: null })
    expect(order).toEqual(['download', 'direct', 'download', 'restore', 'direct', 'check', 'download', 'restore'])
    expect(fallBackDownload).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('keeps a version found by a manual check offered on the recheck despite the staged rollout', async () => {
    const client = new FakeUpdater()
    client.isUserWithinRollout = vi.fn(async (info: { stagingPercentage?: number }) => (info.stagingPercentage ?? 100) >= 50)
    const status: ServiceStatus = { maintenance: null, badVersions: [], rollout: { version: '1.1.0', percent: 20 } }
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      refreshServiceStatus: async () => status,
      feedRoute: { prepare: () => undefined, fallBack: () => false, fallBackDownload: () => true },
    })
    const hook = client.isUserWithinRollout
    const offered: boolean[] = []
    client.checkForUpdates.mockImplementation(async () => {
      const offer = await hook!(updateInfo('1.1.0'))
      offered.push(offer)
      client.emit(offer ? 'update-available' : 'update-not-available', offer ? updateInfo() : updateInfo('1.0.0'))
    })
    client.downloadUpdate.mockImplementationOnce(failingDownload(client, new Error('net::ERR_CONNECTION_RESET')))
    client.downloadUpdate.mockImplementationOnce(finishedDownload(client))

    await expect(service.check({ manual: true })).resolves.toMatchObject({ phase: 'available' })
    await expect(service.download()).resolves.toMatchObject({ phase: 'downloaded', error: null })
    // 分批放量没轮到的自动检查照旧不给这一版。
    await service.check()
    expect(offered).toEqual([true, true])
    service.dispose()
  })
})

describe('minimum version from the update feed', () => {
  it('requires an update only when this version is readably older than the minimum', () => {
    expect(resolveRequiredVersion('0.2.12', '0.2.13')).toBe('0.2.13')
    expect(resolveRequiredVersion('0.2.13', '0.2.13')).toBeNull()
    expect(resolveRequiredVersion('0.3.0', '0.2.13')).toBeNull()
    expect(resolveRequiredVersion('0.2.12', null)).toBeNull()
    expect(resolveRequiredVersion('0.2.12', 'latest')).toBeNull()
    expect(resolveRequiredVersion('dev', '0.2.13')).toBeNull()
  })

  it.each(['idle', 'not-available', 'error'] as const)('downloads once when a new minimum prompts a recheck from %s', async (phase) => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true })
    if (phase === 'not-available') {
      client.checkForUpdates.mockImplementationOnce(async () => {
        client.emit('update-not-available', updateInfo('1.0.0'))
      })
    } else if (phase === 'error') {
      client.checkForUpdates.mockResolvedValueOnce(null)
    }
    if (phase !== 'idle') await service.check()
    expect(service.getState().phase).toBe(phase)

    client.checkForUpdates.mockImplementationOnce(async () => {
      client.emit('update-available', updateInfo('1.1.0'))
    })
    client.downloadUpdate.mockImplementationOnce(async () => {
      client.emit('update-downloaded', updateInfo('1.1.0'))
    })
    const status = { maintenance: null, minimumVersion: '1.1.0' }
    service.setServiceStatus(status)
    service.setServiceStatus(status)
    await vi.waitFor(() => expect(service.getState()).toMatchObject({
      phase: 'downloaded', availableVersion: '1.1.0', requiredVersion: '1.1.0',
    }))
    expect(client.checkForUpdates).toHaveBeenCalledTimes(phase === 'idle' ? 1 : 2)
    expect(client.downloadUpdate).toHaveBeenCalledOnce()
    expect(client.quitAndInstall).not.toHaveBeenCalled()
    service.dispose()
  })

  it('marks the snapshot and checks at once when the minimum appears after a quiet check', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockImplementation(async () => {
      client.emit('update-not-available', updateInfo('1.0.0'))
    })
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, readAutoUpdate: () => false })
    await service.check()
    expect(client.checkForUpdates).toHaveBeenCalledTimes(1)
    expect(service.getState().requiredVersion).toBeNull()

    client.checkForUpdates.mockImplementationOnce(async () => {
      client.emit('update-available', updateInfo('1.1.0'))
    })
    service.setServiceStatus({ maintenance: null, minimumVersion: '1.1.0' })
    service.setServiceStatus({ maintenance: null, minimumVersion: '1.1.0' })
    await vi.waitFor(() => expect(service.getState().phase).toBe('available'))
    expect(client.checkForUpdates).toHaveBeenCalledTimes(2)
    expect(service.getState()).toMatchObject({ requiredVersion: '1.1.0', availableVersion: '1.1.0' })
    expect(client.downloadUpdate).not.toHaveBeenCalled()

    // 一次没读到不放人（RC-01）；读到了、文件里撤掉了才放。
    service.setServiceStatus(null)
    expect(service.getState().requiredVersion).toBe('1.1.0')
    service.setServiceStatus({ maintenance: null, minimumVersion: null })
    expect(service.getState().requiredVersion).toBeNull()
    service.dispose()
  })

  it('respects auto-update being switched off while the minimum recheck is running', async () => {
    const client = new FakeUpdater()
    let autoUpdate = true
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, readAutoUpdate: () => autoUpdate })
    client.checkForUpdates.mockImplementationOnce(async () => {
      autoUpdate = false
      client.emit('update-available', updateInfo('1.1.0'))
    })
    service.setServiceStatus({ maintenance: null, minimumVersion: '1.1.0' })
    await vi.waitFor(() => expect(service.getState()).toMatchObject({ phase: 'available', requiredVersion: '1.1.0' }))
    expect(client.downloadUpdate).not.toHaveBeenCalled()
    service.dispose()
  })

  it('keeps the required-update gate up when a status read times out during the download', async () => {
    const client = new FakeUpdater()
    let status: ServiceStatus | null = { maintenance: null, minimumVersion: '1.1.0' }
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, refreshServiceStatus: async () => status })
    client.checkForUpdates.mockImplementation(async () => {
      client.emit('update-available', updateInfo('1.1.0'))
    })
    const download: { finish: (() => void) | null } = { finish: null }
    client.downloadUpdate.mockImplementationOnce(() => new Promise<void>((resolve) => {
      download.finish = resolve
    }))
    await service.check()
    expect(service.getState()).toMatchObject({ phase: 'available', requiredVersion: '1.1.0' })
    const seen: Array<string | null | undefined> = []
    service.subscribe((state) => seen.push(state.requiredVersion))
    const downloading = service.download()
    await vi.waitFor(() => expect(client.downloadUpdate).toHaveBeenCalledTimes(1))
    client.emit('download-progress', { percent: 10, bytesPerSecond: 1, transferred: 10, total: 100, delta: 10 })
    expect(service.getState().phase).toBe('downloading')

    // 下载中后台那一次读状态文件超时。
    status = null
    service.setServiceStatus(null)
    expect(service.getState()).toMatchObject({ phase: 'downloading', requiredVersion: '1.1.0' })
    client.emit('update-downloaded', updateInfo('1.1.0'))
    download.finish?.()
    await downloading
    expect(service.getState()).toMatchObject({ phase: 'downloaded', requiredVersion: '1.1.0' })
    expect(seen).not.toContain(null)
    service.dispose()
  })

  it('does not carry the minimum over to the next launch when the first read there fails', () => {
    const client = new FakeUpdater()
    const first = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true })
    first.setServiceStatus({ maintenance: null, minimumVersion: '1.1.0' })
    expect(first.getState().requiredVersion).toBe('1.1.0')
    first.dispose()
    // 重开软件：撤掉强制更新以后读不到文件的电脑不能一直被拦着，所以这份不记到本地。
    const next = createUpdaterService(new FakeUpdater(), { currentVersion: '1.0.0', isPackaged: true })
    next.setServiceStatus(null)
    expect(next.getState().requiredVersion).toBeNull()
    next.dispose()
  })

  it('lets a machine below the minimum past a staged rollout', async () => {
    const client = new FakeUpdater()
    client.isUserWithinRollout = async (info: { stagingPercentage?: number }) => (info.stagingPercentage ?? 100) >= 50
    const offered: boolean[] = []
    let status = { maintenance: null, rollout: { version: '1.1.0', percent: 0 }, minimumVersion: null as string | null }
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, refreshServiceStatus: async () => status })
    client.checkForUpdates.mockImplementation(async () => {
      offered.push(await client.isUserWithinRollout!(updateInfo('1.1.0')))
      client.emit('update-not-available', updateInfo('1.0.0'))
    })
    await service.check()
    status = { ...status, minimumVersion: '1.1.0' }
    await service.check()
    expect(offered).toEqual([false, true])
    service.dispose()
  })

  it('never requires an update where none can be installed', () => {
    const development = createUpdaterService(new FakeUpdater(), { currentVersion: '1.0.0', isPackaged: false, enableDevelopmentUpdates: true })
    development.setServiceStatus({ maintenance: null, minimumVersion: '1.1.0' })
    expect(development.getState().requiredVersion).toBeNull()
    development.dispose()
    const local = createUpdaterService(new FakeUpdater(), { currentVersion: '1.0.0', isPackaged: true, localBuild: true })
    local.setServiceStatus({ maintenance: null, minimumVersion: '1.1.0' })
    expect(local.getState().requiredVersion).toBeNull()
    local.dispose()
  })
})

describe('withdrawn versions and staged rollout', () => {
  it('never offers a withdrawn version and only gates automatic checks on the rollout', () => {
    const base = { currentVersion: '0.2.9', badVersions: ['0.2.10'], rollout: { version: '0.2.11', percent: 20 }, manual: false }
    expect(decideUpdateOffer({ ...base, version: '0.2.10' })).toEqual({ offer: false })
    expect(decideUpdateOffer({ ...base, version: 'v0.2.10', manual: true })).toEqual({ offer: false })
    expect(decideUpdateOffer({ ...base, version: '0.2.11' })).toEqual({ offer: true, stagingPercentage: 20 })
    expect(decideUpdateOffer({ ...base, version: '0.2.11', manual: true })).toEqual({ offer: true })
    expect(decideUpdateOffer({ ...base, version: '0.2.12' })).toEqual({ offer: true })
    // 本机就在撤回名单上：放量不拦，它得尽快离开这个版本。
    expect(decideUpdateOffer({ ...base, currentVersion: '0.2.10', version: '0.2.11' })).toEqual({ offer: true })
  })

  it('never rolls back below the floor, whatever the feed says', () => {
    const base = { currentVersion: '0.3.0', badVersions: ['0.3.0'], rollout: null, manual: true }
    expect(rollbackFloorVersion).toBe('0.2.22')
    expect(decideUpdateOffer({ ...base, version: '0.2.22' })).toEqual({ offer: true })
    expect(decideUpdateOffer({ ...base, version: '0.2.23' })).toEqual({ offer: true })
    // 已撤回的 0.2.20、0.2.21 和红队修复之前的老版本，状态文件写什么都退不回去。
    expect(decideUpdateOffer({ ...base, version: '0.2.21' })).toEqual({ offer: false })
    expect(decideUpdateOffer({ ...base, version: '0.2.20' })).toEqual({ offer: false })
    expect(decideUpdateOffer({ ...base, version: '0.2.9' })).toEqual({ offer: false })
    expect(decideUpdateOffer({ ...base, version: '0.2.8' })).toEqual({ offer: false })
    expect(decideUpdateOffer({ ...base, version: '0.2.12', rollbackFloor: '0.2.12' })).toEqual({ offer: true })
    expect(decideUpdateOffer({ ...base, version: '0.2.11', rollbackFloor: '0.2.12' })).toEqual({ offer: false })
  })

  it.each(['1.0.0', '1.7.0', '2.0.0'])('requires the recovery-aware rollback build from %s even on manual checks', (currentVersion) => {
    const base = { currentVersion, badVersions: [currentVersion], rollout: null }
    for (const manual of [false, true]) {
      const check = { ...base, manual }
      for (const version of ['0.2.22', '0.2.27', 'v0.2.27']) {
        expect(decideUpdateOffer({ ...check, version })).toEqual({ offer: false })
      }
      expect(decideUpdateOffer({ ...check, version: '0.2.27', rollbackFloor: '0.2.22' })).toEqual({ offer: false })
      expect(decideUpdateOffer({ ...check, version: '0.2.28' })).toEqual({ offer: true })
      expect(decideUpdateOffer({ ...check, version: '0.2.28', rollbackFloor: '0.2.29' })).toEqual({ offer: false })
      expect(decideUpdateOffer({ ...check, version: '0.2.28', badVersions: [currentVersion, '0.2.28'] })).toEqual({ offer: false })
    }
  })

  it('keeps the existing rollback floor on a withdrawn classic client', () => {
    const base = { currentVersion: '0.2.28', badVersions: ['0.2.28'], rollout: null, manual: false }
    expect(decideUpdateOffer({ ...base, version: '0.2.21' })).toEqual({ offer: false })
    expect(decideUpdateOffer({ ...base, version: '0.2.22' })).toEqual({ offer: true })
    expect(decideUpdateOffer({ ...base, version: '0.2.27' })).toEqual({ offer: true })
  })

  it('compares plain release versions', () => {
    expect(isOlderVersion('0.2.9', '0.2.10')).toBe(true)
    expect(isOlderVersion('0.2.10', '0.2.9')).toBe(false)
    expect(isOlderVersion('1.0.0', '1.0.0')).toBe(false)
    expect(isOlderVersion('garbage', '1.0.0')).toBe(false)
  })

  it('reads only the leading x.y.z of a release version and ignores prerelease tags or anything after it', () => {
    expect(isOlderVersion('0.3.0-beta.1', '0.3.0')).toBe(false)
    expect(isOlderVersion('0.3.0', '0.3.0-beta.1')).toBe(false)
    expect(isOlderVersion('v0.2.9', '0.2.10')).toBe(true)
    expect(isOlderVersion('0.2.9', 'v0.2.10')).toBe(true)
    expect(isOlderVersion(' 0.2.9\n', '0.2.10')).toBe(true)
    expect(isOlderVersion('V0.2.9', '0.2.10')).toBe(false)
    expect(isOlderVersion('0.2.9abc', '0.2.10')).toBe(true)
    expect(isOlderVersion('1.2.3.9', '1.2.4')).toBe(true)
    expect(isOlderVersion('1.2.3.9', '1.2.3.1')).toBe(false)
    expect(isOlderVersion('00.02.09', '0.2.10')).toBe(true)
    expect(isOlderVersion('0.2.010', '0.2.9')).toBe(false)
    expect(isOlderVersion('release 0.2.9', '0.2.10')).toBe(false)
    expect(isOlderVersion('0.2', '0.3.0')).toBe(false)
    expect(isOlderVersion('', '1.0.0')).toBe(false)
    expect(isOlderVersion('1.0.0', '99999999999999999999.0.0')).toBe(true)
    expect(resolveRequiredVersion('0.3.0-beta.1', '0.3.0')).toBeNull()
    expect(resolveRequiredVersion('v0.2.12', '0.2.13')).toBe('0.2.13')
    expect(resolveRequiredVersion('0.2.12', 'v0.2.13')).toBe('v0.2.13')
    expect(resolveGatedRequiredVersion({ minimumRequired: '1.2.0', installMethod: 'system-installer', availableVersion: '1.2.0-beta.1', rollback: false })).toBe('1.2.0')
    const offer = { currentVersion: '0.2.11', badVersions: [], rollout: null, manual: false }
    expect(decideUpdateOffer({ ...offer, version: 'V0.2.8' })).toEqual({ offer: false })
    expect(decideUpdateOffer({ ...offer, version: 'nightly' })).toEqual({ offer: true })
    expect(decideUpdateOffer({ ...offer, version: '0.2.11-beta.1' })).toEqual({ offer: true })
  })

  it('reads the status file before every check and allows a downgrade only off a withdrawn version', async () => {
    const client = new FakeUpdater()
    const statuses = [
      { maintenance: null, badVersions: [], rollout: null },
      { maintenance: null, badVersions: ['1.0.0'], rollout: null },
    ]
    const refreshServiceStatus = vi.fn(async () => statuses.shift() ?? null)
    const allowDowngradeSeen: boolean[] = []
    client.checkForUpdates.mockImplementation(async () => {
      allowDowngradeSeen.push(client.allowDowngrade)
      client.emit('update-not-available', updateInfo('1.0.0'))
    })
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, refreshServiceStatus })

    await service.check()
    expect(service.getState().currentVersionWithdrawn).toBe(false)
    client.checkForUpdates.mockImplementationOnce(async () => {
      allowDowngradeSeen.push(client.allowDowngrade)
      client.emit('update-available', updateInfo('0.9.0'))
    })
    await service.check()
    expect(refreshServiceStatus).toHaveBeenCalledTimes(2)
    expect(allowDowngradeSeen).toEqual([false, true])
    expect(service.getState()).toMatchObject({
      phase: 'available',
      availableVersion: '0.9.0',
      rollback: true,
      currentVersionWithdrawn: true,
    })
    service.dispose()
  })

  it('keeps checking when the status file cannot be read', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockImplementationOnce(async () => {
      client.emit('update-available', updateInfo('1.1.0'))
    })
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      refreshServiceStatus: async () => { throw new Error('offline') },
    })
    await expect(service.check()).resolves.toMatchObject({ phase: 'available', availableVersion: '1.1.0', rollback: false })
    expect(client.allowDowngrade).toBe(false)
    service.dispose()
  })

  it('routes electron-updater rollout checks through the status file and back to its own staging logic', async () => {
    const client = new FakeUpdater()
    const defaultRollout = vi.fn(async (info: { stagingPercentage?: number }) => (info.stagingPercentage ?? 100) >= 50)
    client.isUserWithinRollout = defaultRollout
    let status = { maintenance: null, badVersions: ['1.2.0'], rollout: { version: '1.1.0', percent: 20 } }
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, refreshServiceStatus: async () => status })
    const hook = client.isUserWithinRollout
    expect(hook).not.toBe(defaultRollout)
    const offered: boolean[] = []
    client.checkForUpdates.mockImplementation(async () => {
      offered.push(await hook!(updateInfo('1.1.0')))
      offered.push(await hook!(updateInfo('1.2.0')))
      client.emit('update-not-available', updateInfo('1.0.0'))
    })

    await service.check()
    await service.check({ manual: true })
    status = { ...status, rollout: { version: '1.1.0', percent: 80 } }
    await service.check()
    expect(offered).toEqual([false, false, true, false, true, false])
    expect(defaultRollout).toHaveBeenCalledWith(expect.objectContaining({ version: '1.1.0', stagingPercentage: 20 }))
    service.dispose()
  })

  it('keeps the last withdrawn list and rollout it read when a later read fails', async () => {
    const client = new FakeUpdater()
    client.isUserWithinRollout = vi.fn(async (info: { stagingPercentage?: number }) => (info.stagingPercentage ?? 100) >= 50)
    let status: ServiceStatus | null = null
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, refreshServiceStatus: async () => status })
    const hook = client.isUserWithinRollout
    const offered: boolean[] = []
    client.checkForUpdates.mockImplementation(async () => {
      offered.push(await hook!(updateInfo('1.1.0')))
      offered.push(await hook!(updateInfo('1.2.0')))
      client.emit('update-not-available', updateInfo('1.0.0'))
    })

    // 打开软件后一次都没读到过：仍按不撤回、不限量算。
    await service.check()
    status = { maintenance: { message: '升级中' }, badVersions: ['1.2.0'], rollout: { version: '1.1.0', percent: 20 } }
    await service.check()
    // 这一次没读到：维护提示跟着这一次走，撤回名单和放量沿用上一次读成功的那份。
    status = null
    await service.check()
    expect(service.getState().serviceMaintenance).toBeNull()
    service.setServiceStatus(null)
    await service.check()
    // 读到了放开的那份才放开。
    status = { maintenance: null, badVersions: [], rollout: null }
    await service.check()
    expect(offered).toEqual([true, true, false, false, false, false, false, false, true, true])
    service.dispose()
  })

  it('still offers the way back off a withdrawn version when a later read fails', async () => {
    const client = new FakeUpdater()
    const statuses: Array<ServiceStatus | null> = [{ maintenance: null, badVersions: ['1.0.0'], rollout: null }]
    const allowDowngradeSeen: boolean[] = []
    client.checkForUpdates.mockImplementation(async () => {
      allowDowngradeSeen.push(client.allowDowngrade)
      client.emit('update-not-available', updateInfo('1.0.0'))
    })
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, refreshServiceStatus: async () => statuses.shift() ?? null })

    await service.check()
    service.setServiceStatus(null)
    expect(service.getState().currentVersionWithdrawn).toBe(true)
    await service.check()
    expect(allowDowngradeSeen).toEqual([true, true])
    expect(service.getState().currentVersionWithdrawn).toBe(true)
    service.dispose()
  })

  it('starts from the withdrawn list and rollout remembered from an earlier run until a read succeeds', async () => {
    const client = new FakeUpdater()
    client.isUserWithinRollout = vi.fn(async (info: { stagingPercentage?: number }) => (info.stagingPercentage ?? 100) >= 50)
    let status: ServiceStatus | null = null
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      refreshServiceStatus: async () => status,
      releaseGuardAtLaunch: { badVersions: ['1.2.0'], rollout: { version: '1.1.0', percent: 20 } },
    })
    const hook = client.isUserWithinRollout
    const offered: boolean[] = []
    client.checkForUpdates.mockImplementation(async () => {
      offered.push(await hook!(updateInfo('1.1.0')))
      offered.push(await hook!(updateInfo('1.2.0')))
      client.emit('update-not-available', updateInfo('1.0.0'))
    })

    // 这次打开软件后一次都没读到：按上次记下的那份算。
    await service.check()
    service.setServiceStatus(null)
    await service.check()
    // 读到了放开的那份才放开。
    status = { maintenance: null, badVersions: [], rollout: null }
    await service.check()
    expect(offered).toEqual([false, false, false, false, true, true])
    service.dispose()
  })

  it('reports a remembered withdrawal of the running version at launch and still offers the way back', async () => {
    const client = new FakeUpdater()
    const allowDowngradeSeen: boolean[] = []
    client.checkForUpdates.mockImplementation(async () => {
      allowDowngradeSeen.push(client.allowDowngrade)
      client.emit('update-not-available', updateInfo('1.0.0'))
    })
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      refreshServiceStatus: async () => null,
      releaseGuardAtLaunch: { badVersions: ['1.0.0'], rollout: null },
    })

    expect(service.getState().currentVersionWithdrawn).toBe(true)
    await service.check()
    expect(allowDowngradeSeen).toEqual([true])
    expect(service.getState().currentVersionWithdrawn).toBe(true)
    service.dispose()
  })

  it('hands a read withdrawn list and rollout over to be remembered only when they change', async () => {
    const client = new FakeUpdater()
    const remembered: unknown[] = []
    let failNext = false
    const rememberReleaseGuard = vi.fn(async (guard: unknown) => {
      if (failNext) {
        failNext = false
        throw new Error('disk full')
      }
      remembered.push(guard)
    })
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      releaseGuardAtLaunch: { badVersions: ['0.9.0'], rollout: null },
      rememberReleaseGuard,
    })
    const flush = () => new Promise((resolve) => { setTimeout(resolve, 0) })

    // 读不到、读到的跟记着的一样：都不写。
    service.setServiceStatus(null)
    service.setServiceStatus({ maintenance: { message: '升级中' }, badVersions: ['0.9.0'], rollout: null })
    await flush()
    expect(rememberReleaseGuard).not.toHaveBeenCalled()
    // 变了才写；维护提示变了不算。
    service.setServiceStatus({ maintenance: null, badVersions: ['0.9.0', '1.1.0'], rollout: { version: '1.2.0', percent: 20 } })
    service.setServiceStatus({ maintenance: { message: '升级中' }, badVersions: ['0.9.0', '1.1.0'], rollout: { version: '1.2.0', percent: 20 } })
    await flush()
    expect(remembered).toEqual([{ badVersions: ['0.9.0', '1.1.0'], rollout: { version: '1.2.0', percent: 20 } }])
    // 没记下来：下次读成功时再交一次。
    failNext = true
    service.setServiceStatus({ maintenance: null, badVersions: [], rollout: null })
    await flush()
    service.setServiceStatus(null)
    service.setServiceStatus({ maintenance: null, badVersions: [], rollout: null })
    await flush()
    expect(rememberReleaseGuard).toHaveBeenCalledTimes(3)
    expect(remembered).toEqual([
      { badVersions: ['0.9.0', '1.1.0'], rollout: { version: '1.2.0', percent: 20 } },
      { badVersions: [], rollout: null },
    ])
    service.dispose()
  })

  it('withdraws and requires an update only on the packages the status file names (#1155 item 5)', async () => {
    const status: ServiceStatus = {
      maintenance: null,
      badVersions: ['1.0.0', '1.2.0'],
      badVersionPlatforms: { '1.0.0': ['mac-x64'], '1.2.0': ['mac-x64'] },
      rollout: null,
      minimumVersion: '1.1.0',
      minimumVersionPlatforms: ['mac-x64'],
    }
    const check = async (runtime: Partial<UpdaterRuntime>) => {
      const client = new FakeUpdater()
      client.isUserWithinRollout = vi.fn(async () => true)
      const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, refreshServiceStatus: async () => status, ...runtime })
      const hook = client.isUserWithinRollout
      const seen: { offered: boolean[]; allowDowngrade: boolean[] } = { offered: [], allowDowngrade: [] }
      client.checkForUpdates.mockImplementation(async () => {
        seen.allowDowngrade.push(client.allowDowngrade)
        seen.offered.push(await hook!(updateInfo('1.1.0')), await hook!(updateInfo('1.2.0')))
        client.emit('update-not-available', updateInfo('1.0.0'))
      })
      await service.check()
      const { currentVersionWithdrawn, requiredVersion } = service.getState()
      service.dispose()
      return { ...seen, currentVersionWithdrawn, requiredVersion }
    }

    // Intel Mac：本机 1.0.0 被撤回、可以退回；1.2.0 不装；低于最低版本要先更新。
    expect(await check({ platform: 'darwin', arch: 'x64', macRunsArm64: false })).toEqual({
      offered: [true, false], allowDowngrade: [true], currentVersionWithdrawn: true, requiredVersion: '1.1.0',
    })
    // Apple 芯片上经 Rosetta 跑着 Intel 版：装着的就是 Intel 包，一样算。
    expect(await check({ platform: 'darwin', arch: 'x64', macRunsArm64: true })).toMatchObject({ currentVersionWithdrawn: true, requiredVersion: '1.1.0' })
    // M 系列芯片版和 Windows 都不受影响。
    for (const runtime of [{ platform: 'darwin' as const, arch: 'arm64', macRunsArm64: true }, { platform: 'win32' as const, arch: 'x64' }]) {
      expect(await check(runtime)).toEqual({ offered: [true, true], allowDowngrade: [false], currentVersionWithdrawn: false, requiredVersion: null })
    }
  })

  it('holds a staged rollout back only on the packages the status file names (#1155 item 5)', async () => {
    const status: ServiceStatus = { maintenance: null, badVersions: [], rollout: { version: '1.1.0', percent: 0, platforms: ['mac-x64'] } }
    const offeredOn = async (runtime: Partial<UpdaterRuntime>) => {
      const client = new FakeUpdater()
      client.isUserWithinRollout = vi.fn(async (info: { stagingPercentage?: number }) => (info.stagingPercentage ?? 100) >= 50)
      const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, refreshServiceStatus: async () => status, ...runtime })
      const hook = client.isUserWithinRollout
      const offered: boolean[] = []
      client.checkForUpdates.mockImplementation(async () => {
        offered.push(await hook!(updateInfo('1.1.0')))
        client.emit('update-not-available', updateInfo('1.0.0'))
      })
      await service.check()
      await service.check({ manual: true })
      service.dispose()
      return offered
    }
    expect(await offeredOn({ platform: 'darwin', arch: 'x64', macRunsArm64: false })).toEqual([false, true])
    expect(await offeredOn({ platform: 'darwin', arch: 'arm64', macRunsArm64: true })).toEqual([true, true])
    expect(await offeredOn({ platform: 'linux', arch: 'x64' })).toEqual([true, true])
  })

  it('does not let an older copy of the status file roll the withdrawn list and rollout back (#1157 item 10)', async () => {
    const client = new FakeUpdater()
    const rememberReleaseGuard = vi.fn(async () => undefined)
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      releaseGuardAtLaunch: { badVersions: ['1.1.0'], rollout: null, updatedAt: '2026-10-18T02:00:00.000Z' },
      rememberReleaseGuard,
    })
    const flush = () => new Promise((resolve) => { setTimeout(resolve, 0) })
    client.emit('update-downloaded', updateInfo('1.1.0'))

    // 某条线路给的旧副本：撤回还没写进去。不跟着它放开，也不拿它盖掉记着的那份。
    service.setServiceStatus({ maintenance: null, badVersions: [], rollout: null, updatedAt: '2026-10-17T02:00:00.000Z' })
    await flush()
    expect(rememberReleaseGuard).not.toHaveBeenCalled()
    expect(service.getState()).toMatchObject({ phase: 'idle', availableVersion: null })
    client.emit('update-downloaded', updateInfo('1.1.0'))
    expect(service.getState()).toMatchObject({ phase: 'idle', availableVersion: null })

    // 同一时间或更新的照常换上；没写时间的照旧以新读到的为准。
    service.setServiceStatus({ maintenance: null, badVersions: ['1.1.0', '1.2.0'], rollout: null, updatedAt: '2026-10-18T03:00:00.000Z' })
    service.setServiceStatus({ maintenance: null, badVersions: ['1.1.0'], rollout: null, updatedAt: '2026-10-18T02:30:00.000Z' })
    await flush()
    expect(rememberReleaseGuard.mock.calls).toEqual([[{ badVersions: ['1.1.0', '1.2.0'], rollout: null, updatedAt: '2026-10-18T03:00:00.000Z' }]])
    service.setServiceStatus({ maintenance: null, badVersions: [], rollout: null })
    await flush()
    expect(rememberReleaseGuard).toHaveBeenLastCalledWith({ badVersions: [], rollout: null })
    service.dispose()
  })

  it('uses the same status revision for the minimum and withdrawals without persisting the minimum', () => {
    const client = new FakeUpdater()
    const updatedAt = '2026-12-02T00:00:00Z'
    const older = '2026-12-01T00:00:00Z'
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0', isPackaged: true, platform: 'win32',
      releaseGuardAtLaunch: { badVersions: [], rollout: null, updatedAt },
    })
    try {
      client.emit('update-downloaded', updateInfo('1.3.0'))
      service.setServiceStatus({ maintenance: null, minimumVersion: '1.2.0', updatedAt: older })
      expect(service.getState().requiredVersion).toBeNull()
      // The first live copy can have the same revision as the guard restored at launch.
      service.setServiceStatus({ maintenance: null, minimumVersion: '1.2.0', updatedAt })
      expect(service.getState().requiredVersion).toBe('1.2.0')
      service.setServiceStatus({ maintenance: { message: '维护中' }, minimumVersion: null, updatedAt: older })
      expect(service.getState()).toMatchObject({ requiredVersion: '1.2.0', serviceMaintenance: { message: '维护中' } })
      service.setServiceStatus({ maintenance: null, minimumVersion: '1.1.0', updatedAt: '2026-12-03T00:00:00Z' })
      expect(service.getState().requiredVersion).toBe('1.1.0')
      service.setServiceStatus({ maintenance: null, updatedAt: '2026-12-04T00:00:00Z' })
      expect(service.getState().requiredVersion).toBeNull()
    } finally {
      service.dispose()
    }
  })

  it('keeps the minimum from the newest accepted status with random inputs', () => {
    const statuses = fc.array(fc.record({
      revision: fc.integer({ min: 1, max: 20 }),
      minimumVersion: fc.constantFrom(null, '1.1.0', '1.2.0'),
      rejected: fc.boolean(),
    }), { minLength: 3, maxLength: 20 })
    fc.assert(fc.property(statuses, (updates) => {
      const client = new FakeUpdater()
      const service = createUpdaterService(client, { currentVersion: '1.0.0', platform: 'win32', isPackaged: true })
      try {
        client.emit('update-downloaded', updateInfo('1.3.0'))
        let latest = 0
        let expected: string | null = null
        for (const { revision, minimumVersion, rejected } of updates) {
          service.setServiceStatus({
            maintenance: null, minimumVersion,
            updatedAt: new Date(Date.UTC(2026, 11, revision)).toISOString(),
            releaseGuardRejected: rejected ? 'signature' : undefined,
          })
          if (!rejected && revision >= latest) {
            latest = revision
            expected = minimumVersion
          }
          expect(service.getState().requiredVersion).toBe(expected)
        }
      } finally {
        service.dispose()
      }
    }))
  })

  it('keeps the remembered withdrawals and the minimum when the status file guard is unsigned or tampered (D85)', async () => {
    const client = new FakeUpdater()
    const rememberReleaseGuard = vi.fn(async () => undefined)
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      releaseGuardAtLaunch: { badVersions: ['1.1.0'], rollout: null },
      rememberReleaseGuard,
    })
    const flush = () => new Promise((resolve) => { setTimeout(resolve, 0) })
    // 这次运行读成功（签名验过）过一份，里面有最低版本。
    service.setServiceStatus({ maintenance: null, badVersions: ['1.1.0'], rollout: null, minimumVersion: '1.1.0' })
    expect(service.getState().requiredVersion).toBe('1.1.0')

    // 深查 Z-4：没有私钥的人把正在跑的版本写进撤回名单、撤掉最低版本。不管这一份里写着什么，这几项照「没读到」办；
    // 维护提示照常跟着它走。
    for (const releaseGuardRejected of ['unsigned', 'signature'] as const) {
      service.setServiceStatus({ maintenance: { message: '升级中' }, badVersions: ['1.0.0'], rollout: { version: '1.2.0', percent: 0 }, minimumVersion: null, releaseGuardRejected })
      await flush()
      expect(rememberReleaseGuard).not.toHaveBeenCalled()
      expect(service.getState()).toMatchObject({ requiredVersion: '1.1.0', currentVersionWithdrawn: false, serviceMaintenance: { message: '升级中' } })
    }
    // 真的解析一份没签名的文件也是这样（内置的是发版那把公钥，这份谁也没签）。
    service.setServiceStatus(parseServiceStatus(JSON.stringify({ badVersions: ['1.0.0'], minimumVersion: null }), new Date()))
    await flush()
    expect(rememberReleaseGuard).not.toHaveBeenCalled()
    expect(service.getState()).toMatchObject({ requiredVersion: '1.1.0', currentVersionWithdrawn: false })
    // 记着的撤回名单照旧挡着 1.1.0。
    client.emit('update-downloaded', updateInfo('1.1.0'))
    expect(service.getState()).toMatchObject({ phase: 'idle', availableVersion: null })
    service.dispose()
  })

  it('takes back an offer that is withdrawn after it was found or downloaded', async () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, platform: 'darwin' })
    client.emit('update-downloaded', updateInfo('1.1.0'))
    expect(service.getState().phase).toBe('downloaded')
    service.setServiceStatus({ maintenance: null, badVersions: ['1.1.0'], rollout: null })
    expect(service.getState()).toMatchObject({ phase: 'idle', availableVersion: null, error: null })
    expect(() => service.install()).toThrow('尚未下载')

    client.emit('update-downloaded', updateInfo('1.1.0'))
    expect(service.getState()).toMatchObject({ phase: 'idle', availableVersion: null })
    expect(client.quitAndInstall).not.toHaveBeenCalled()
    service.dispose()
  })
})

describe('unsigned release channel', () => {
  it('reports the unsigned channel in every snapshot it hands the renderer', () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      unsignedChannel: true,
    })

    expect(service.getState().unsignedChannel).toBe(true)
    expect(createUpdaterService(new FakeUpdater(), { currentVersion: '1.0.0', isPackaged: true })
      .getState().unsignedChannel).toBe(false)
    service.dispose()
  })

  it('stops startup at the discovered version instead of downloading it unattended', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockImplementationOnce(async () => {
      client.emit('update-available', updateInfo())
    })
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      unsignedChannel: true,
    })

    await expect(service.startup()).resolves.toMatchObject({
      phase: 'available',
      availableVersion: '1.1.0',
    })
    expect(client.downloadUpdate).not.toHaveBeenCalled()
    service.dispose()
  })

  it('downloads only when the user asks and still waits before installing', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockImplementationOnce(async () => {
      client.emit('update-available', updateInfo())
    })
    client.downloadUpdate.mockImplementationOnce(async () => {
      client.emit('update-downloaded', updateInfo())
    })
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      unsignedChannel: true,
    })

    await service.check()
    await expect(service.download()).resolves.toMatchObject({ phase: 'downloaded' })
    await new Promise((resolve) => setTimeout(resolve, 350))
    expect(client.quitAndInstall).not.toHaveBeenCalled()

    expect(service.install()).toEqual({ accepted: true })
    expect(client.quitAndInstall).toHaveBeenCalledWith(true, true)
    service.dispose()
  })

  it('does not release a startup download the slow-check path would otherwise begin', async () => {
    const client = new FakeUpdater()
    let releaseCheck = () => {}
    client.checkForUpdates.mockImplementationOnce(() => new Promise((resolve) => {
      releaseCheck = () => {
        client.emit('update-available', updateInfo())
        resolve(undefined)
      }
    }))
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      unsignedChannel: true,
      startupCheckTimeoutMs: 5,
    })

    await expect(service.startup()).resolves.toMatchObject({ phase: 'error' })
    releaseCheck()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(client.downloadUpdate).not.toHaveBeenCalled()
    service.dispose()
  })
})

describe('downloaded package digest verification', () => {
  const downloadedFile = 'C:\\Users\\tester\\AppData\\Local\\xingmang-updater\\XingMang-AI-Manager-1.1.0-Setup.exe'
  const downloadedInfo = (overrides: Record<string, unknown> = {}) => ({
    ...updateInfo(),
    files: [{ url: 'XingMang-AI-Manager-1.1.0-Setup.exe', sha512: 'manifest-digest', size: 42 }],
    downloadedFile,
    ...overrides,
  })

  it('accepts the package once the recomputed digest matches the manifest', async () => {
    const client = new FakeUpdater()
    const verifyPackageDigest = vi.fn(async () => true)
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      verifyPackageDigest,
    })

    client.emit('update-downloaded', downloadedInfo())
    await vi.waitFor(() => expect(service.getState().phase).toBe('downloaded'))
    expect(verifyPackageDigest).toHaveBeenCalledWith(downloadedFile, 'manifest-digest')
    service.dispose()
  })

  it('picks the manifest entry belonging to the file that was downloaded', async () => {
    const client = new FakeUpdater()
    const verifyPackageDigest = vi.fn(async () => true)
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      verifyPackageDigest,
    })

    client.emit('update-downloaded', downloadedInfo({
      files: [
        { url: 'XingMang-AI-Manager-1.1.0-arm64.zip', sha512: 'other-digest', size: 7 },
        { url: 'XingMang%2DAI%2DManager-1.1.0-Setup.exe', sha512: 'wanted-digest', size: 42 },
      ],
    }))
    await vi.waitFor(() => expect(service.getState().phase).toBe('downloaded'))
    expect(verifyPackageDigest).toHaveBeenCalledWith(downloadedFile, 'wanted-digest')
    service.dispose()
  })

  it('refuses to install a package whose digest differs from the manifest', async () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      verifyPackageDigest: async () => false,
    })

    client.emit('update-downloaded', downloadedInfo())
    await vi.waitFor(() => expect(service.getState().phase).toBe('error'))
    expect(service.getState().error).toMatchObject({ code: 'UPDATE_PACKAGE_DIGEST_MISMATCH', detail: expect.stringContaining('SHA-512') })
    expect(service.getState().error?.message).not.toMatch(/[A-Za-z]/)
    await new Promise((resolve) => setTimeout(resolve, 350))
    expect(client.quitAndInstall).not.toHaveBeenCalled()
    expect(() => service.install()).toThrow('尚未下载')
    service.dispose()
  })

  it('refuses a manifest that carries no digest for the downloaded package', async () => {
    const client = new FakeUpdater()
    const verifyPackageDigest = vi.fn(async () => true)
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      verifyPackageDigest,
    })

    client.emit('update-downloaded', downloadedInfo({
      files: [
        { url: 'XingMang-AI-Manager-1.1.0-arm64.zip', sha512: 'other-digest', size: 7 },
        { url: 'XingMang-AI-Manager-1.1.0-Setup.exe', sha512: '   ', size: 42 },
      ],
      sha512: '',
    }))
    await vi.waitFor(() => expect(service.getState().phase).toBe('error'))
    expect(service.getState().error).toMatchObject({ code: 'UPDATE_PACKAGE_DIGEST_MISSING', detail: expect.stringContaining('SHA-512') })
    expect(service.getState().error?.message).not.toMatch(/[A-Za-z]/)
    expect(verifyPackageDigest).not.toHaveBeenCalled()
    service.dispose()
  })

  it('refuses an update whose package location the updater never reported', async () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      verifyPackageDigest: async () => true,
    })

    client.emit('update-downloaded', downloadedInfo({ downloadedFile: '  ' }))
    await vi.waitFor(() => expect(service.getState().phase).toBe('error'))
    expect(service.getState().error).toMatchObject({ code: 'UPDATE_PACKAGE_PATH_MISSING' })
    service.dispose()
  })

  it('treats a verification that cannot be completed as a rejection', async () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      verifyPackageDigest: async () => { throw new Error('更新安装包存在多个硬链接') },
    })

    client.emit('update-downloaded', downloadedInfo())
    await vi.waitFor(() => expect(service.getState().phase).toBe('error'))
    expect(service.getState().error).toMatchObject({
      code: 'UPDATE_PACKAGE_DIGEST_FAILED',
      message: expect.stringContaining('重新下载'),
      detail: expect.stringContaining('更新安装包存在多个硬链接'),
    })
    service.dispose()
  })

  it('keeps the unverified digest path out of builds that configure no verifier', async () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true })

    client.emit('update-downloaded', downloadedInfo({ files: [] }))
    expect(service.getState().phase).toBe('downloaded')
    service.dispose()
  })

  // 断网点一次「检查更新」，原来会被告知「更新没有装上」还给一个「重新下载」按钮——
  // 更新其实根本没开始下。失败步骤和中文原因一起，是这套文案的唯一来源。
  it('reports a failed check as the check step with a Chinese network reason', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockRejectedValueOnce(
      Object.assign(new Error('net::ERR_INTERNET_DISCONNECTED'), { code: 'ERR_INTERNET_DISCONNECTED' }),
    )
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true })

    const state = await service.check()
    expect(state).toMatchObject({
      phase: 'error',
      failedStep: 'check',
      // 原始 code 留给 runtime.jsonl，界面上一个英文都不剩。
      error: { code: 'ERR_INTERNET_DISCONNECTED', message: updateNetworkFailureMessages.offline },
    })
    expect(state.error?.message).not.toMatch(/net::/)
    service.dispose()
  })

  it('marks a check nobody asked for so the home bubble can stay quiet', async () => {
    const offline = () => Object.assign(new Error('net::ERR_INTERNET_DISCONNECTED'), { code: 'ERR_INTERNET_DISCONNECTED' })
    const client = new FakeUpdater()
    client.checkForUpdates.mockRejectedValueOnce(offline()).mockRejectedValueOnce(offline()).mockRejectedValueOnce(offline())
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true })

    // 每 3 小时那次和开机那次都不是客户点的。
    await expect(service.scheduledCheck()).resolves.toMatchObject({ failedStep: 'check', error: { code: 'ERR_INTERNET_DISCONNECTED', automatic: true } })
    await expect(service.check()).resolves.toMatchObject({ error: { automatic: true } })
    // 客户自己点「检查更新」的照旧报给首页。
    const manual = await service.check({ manual: true })
    expect(manual).toMatchObject({ failedStep: 'check', error: { code: 'ERR_INTERNET_DISCONNECTED' } })
    expect(manual.error?.automatic).toBeUndefined()
    service.dispose()
  })

  it('reports a failed download as the download step', async () => {
    const client = new FakeUpdater()
    client.downloadUpdate.mockRejectedValueOnce(
      Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' }),
    )
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true })

    client.emit('update-available', updateInfo())
    const state = await service.download()
    expect(state).toMatchObject({
      phase: 'error',
      failedStep: 'download',
      error: { code: 'ETIMEDOUT', message: updateNetworkFailureMessages.timeout },
    })
    service.dispose()
  })

  it('reports a failed install as the install step and keeps the verified package', async () => {
    vi.useFakeTimers()
    try {
      const client = new FakeUpdater()
      client.quitAndInstall.mockImplementationOnce(() => {
        throw new Error('installer spawn failed')
      })
      const service = createUpdaterService(client, {
        currentVersion: '1.0.0',
        isPackaged: true,
        platform: 'win32',
      })

      client.emit('update-downloaded', updateInfo())
      clickInstall(service)
      expect(service.getState()).toMatchObject({ phase: 'downloaded', failedStep: 'install' })
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  // 安装包校验不过时本地那一份已经不可信，要重来的是下载而不是安装。
  it('sends a rejected package back to the download step', async () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      verifyPackageDigest: async () => false,
    })

    client.emit('update-downloaded', downloadedInfo())
    await vi.waitFor(() => expect(service.getState().phase).toBe('error'))
    expect(service.getState().failedStep).toBe('download')
    service.dispose()
  })

  // 界面按 failedStep 给按钮，所以「安装失败」这个说法只能出现在安装包还在的时候，
  // 否则「重新安装」会被主进程以「更新尚未下载并校验完成」当场顶回来。
  it('never claims an install failure once the package is gone', async () => {
    vi.useFakeTimers()
    try {
      const client = new FakeUpdater()
      const service = createUpdaterService(client, {
        currentVersion: '1.0.0',
        isPackaged: true,
        platform: 'win32',
      })

      client.emit('update-downloaded', updateInfo())
      client.emit('error', new Error('update file was removed'))
      expect(service.getState()).toMatchObject({ phase: 'error', failedStep: 'download' })
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops the failed step as soon as a later check succeeds', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockRejectedValueOnce(new Error('net::ERR_NAME_NOT_RESOLVED'))
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true })

    expect(await service.check()).toMatchObject({
      failedStep: 'check',
      error: { message: updateNetworkFailureMessages.dns },
    })
    client.emit('update-not-available', updateInfo())
    expect(service.getState()).toMatchObject({ phase: 'not-available', error: null, failedStep: null })
    service.dispose()
  })

  // 更新清单缺失、服务器回网页这两条早就有中文说法了，网络归类不许把它们吃掉。
  it('leaves the manifest diagnoses alone when the failure is not a network one', async () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      platform: 'win32',
    })

    client.emit('error', Object.assign(new Error('not found'), {
      code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND',
    }))
    expect(service.getState()).toMatchObject({
      failedStep: 'check',
      error: { message: expect.stringContaining('更新文件尚未就绪'), detail: '更新服务器缺少更新清单 latest.yml' },
    })
    service.dispose()
  })

  it('carries the installed release through every snapshot without letting listeners mutate it', async () => {
    const client = new FakeUpdater()
    const installedRelease = { justUpdated: true, previousVersion: '0.9.0', notes: ['一条改动。'] }
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, installedRelease })
    const seen: unknown[] = []
    service.subscribe((snapshot) => {
      seen.push(structuredClone(snapshot.installedRelease))
      snapshot.installedRelease?.notes?.push('被改动')
    })

    const first = service.getState()
    expect(first.installedRelease).toEqual(installedRelease)
    first.installedRelease?.notes?.push('被改动')
    client.emit('update-not-available', updateInfo('1.0.0'))

    expect(seen).toEqual([installedRelease])
    expect(service.getState().installedRelease).toEqual({ justUpdated: true, previousVersion: '0.9.0', notes: ['一条改动。'] })
    // 旧调用方不传时快照里是 null，界面照旧只显示待下载版本的说明。
    expect(createUpdaterService(new FakeUpdater(), { currentVersion: '1.0.0', isPackaged: true }).getState().installedRelease).toBeNull()
    service.dispose()
  })
})

describe('Mac system requirements when leaving the classic app', () => {
  function setup(readMacSystemVersion: () => string | null, overrides: Partial<UpdaterRuntime> = {}) {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, {
      currentVersion: '0.2.28', isPackaged: true, platform: 'darwin', readMacSystemVersion, ...overrides,
    })
    client.checkForUpdates.mockImplementation(async () => { client.emit('update-available', updateInfo('1.0.0')) })
    return { client, service }
  }

  it.each([
    ['startup', 'update-available', '13.0', 'arm64'],
    ['scheduled', 'update-not-available', '13.2.1', 'x64'],
    ['manual', 'update-available', '13.3.9', 'x64'],
    ['manual', 'update-not-available', '13.3', 'arm64'],
  ])('explains why %s checks cannot download %s on macOS %s (%s)', async (mode, event, systemVersion, arch) => {
    const { client, service } = setup(() => systemVersion, { arch })
    client.checkForUpdates.mockImplementation(async () => {
      // The native updater may have already declined the feed's minimumSystemVersion.
      client.emit(event, { ...updateInfo('1.0.0'), ...(event === 'update-not-available' ? { minimumSystemVersion: '22.5.0' } : {}) })
    })
    const phases: string[] = []
    service.subscribe((state) => phases.push(state.phase))
    const result = await (mode === 'startup' ? service.startup() : mode === 'scheduled' ? service.scheduledCheck() : service.check({ manual: true }))
    expect(result).toMatchObject({
      phase: 'error', failedStep: 'check', availableVersion: null, requiredVersion: null,
      error: { code: 'UPDATE_MACOS_TOO_OLD', message: expect.stringMatching(/macOS 13\.4.*继续使用.*0\.2\.28/) },
    })
    expect(result.error?.message).toContain(systemVersion)
    expect(result.error?.automatic).toBe(mode === 'manual' ? undefined : true)
    expect(phases).not.toContain('available')
    await service.autoUpdateChanged()
    await expect(service.download({ ignoreDiskSpace: true })).rejects.toThrow()
    expect(client.downloadUpdate).not.toHaveBeenCalled()
    service.dispose()
  })

  it.each([
    { version: '13.3.1', code: 'UPDATE_MACOS_TOO_OLD' },
    { version: null, code: 'UPDATE_MACOS_VERSION_UNKNOWN' },
  ])('keeps the classic app usable when a required Mac upgrade fails with $code', async ({ version, code }) => {
    let systemVersion = version
    const status = { maintenance: null, minimumVersion: '1.0.0' }
    const { client, service } = setup(() => systemVersion, {
      refreshServiceStatus: vi.fn(async (): Promise<ServiceStatus | null> => null).mockResolvedValueOnce(status),
    })
    await expect(service.startup()).resolves.toMatchObject({
      phase: 'error', failedStep: 'check', error: { code }, availableVersion: null, requiredVersion: null,
    })
    expect(client.downloadUpdate).not.toHaveBeenCalled()
    service.setServiceStatus({ ...status, maintenance: { message: '维护中' } })
    expect(service.getState()).toMatchObject({ phase: 'error', error: { code }, requiredVersion: null })

    const manual = await service.check({ manual: true })
    expect(manual).toMatchObject({ phase: 'error', requiredVersion: null, error: { code, message: expect.stringContaining('macOS 13.4') } })
    expect(manual.error?.automatic).toBeUndefined()

    client.checkForUpdates.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'ERR_INTERNET_DISCONNECTED' }))
    const offlineCheck = service.scheduledCheck()
    expect(service.getState()).toMatchObject({ phase: 'checking', requiredVersion: null })
    await expect(offlineCheck).resolves.toMatchObject({
      phase: 'error', requiredVersion: null, error: { code: 'ERR_INTERNET_DISCONNECTED', automatic: true },
    })

    // 重新检查时状态文件没读到，兼容性恢复后仍应沿用上次读到的最低版本。
    systemVersion = '13.4'
    const retry = service.check({ manual: true })
    expect(service.getState()).toMatchObject({ phase: 'checking', requiredVersion: '1.0.0' })
    await expect(retry).resolves.toMatchObject({
      phase: 'available', error: null, availableVersion: '1.0.0', requiredVersion: '1.0.0',
    })
    service.dispose()
  })

  it.each(['13.3.1', null])('never gates macOS %s before a manifest arrives, including during a feed retry', async (version) => {
    const { client, service } = setup(() => version, {
      feedRoute: { prepare: () => undefined, fallBack: () => true },
    })
    const manifestError = Object.assign(new Error('not found'), { code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' })
    client.checkForUpdates.mockImplementation(async () => {
      // electron-updater 先发 error 再拒绝检查，换线路之前那次也会把快照送到首页。
      client.emit('error', manifestError)
      throw manifestError
    })
    const seen: Array<[string, string | null | undefined]> = []
    const quiet: Array<boolean | undefined> = []
    service.subscribe(({ phase, requiredVersion, error }) => {
      seen.push([phase, requiredVersion])
      if (error) quiet.push(error.automatic)
    })

    // 先到的是状态文件。这次检查连清单都没拿到，不能等见过一次兼容性错误才收起强制更新。
    service.setServiceStatus({ maintenance: null, minimumVersion: '2.0.0' })
    await vi.waitFor(() => expect(service.getState().phase).toBe('error'))
    expect(client.checkForUpdates).toHaveBeenCalledTimes(2)
    expect(service.getState().error?.code).toBe('ERR_UPDATER_CHANNEL_FILE_NOT_FOUND')
    expect(seen).toEqual([['idle', null], ['checking', null], ['error', null], ['checking', null], ['error', null], ['error', null]])
    expect(quiet).toEqual([true, true, true])

    quiet.length = 0
    await service.check({ manual: true })
    expect(quiet).toEqual([undefined, undefined, undefined])
    service.dispose()
  })

  it('still requires a classic patch without consulting the Mac system version', async () => {
    const read = vi.fn(() => null)
    const { client, service } = setup(read, {
      refreshServiceStatus: async () => ({ maintenance: null, minimumVersion: '0.2.29' }),
    })
    client.checkForUpdates.mockImplementationOnce(async () => { client.emit('update-available', updateInfo('0.2.29')) })
    await expect(service.check()).resolves.toMatchObject({ phase: 'available', requiredVersion: '0.2.29' })
    expect(read).not.toHaveBeenCalled()
    service.dispose()
  })

  it.each(['darwin', 'win32'] as const)('still requires the major upgrade on a compatible %s host', async (platform) => {
    const { service } = setup(() => '13.4', {
      platform, refreshServiceStatus: async () => ({ maintenance: null, minimumVersion: '1.0.0' }),
    })
    await expect(service.check()).resolves.toMatchObject({
      phase: 'available', error: null, availableVersion: '1.0.0', requiredVersion: '1.0.0',
    })
    service.dispose()
  })

  it.each(['13.4', '13.4.0', '13.5', '13.10.1', '14.0', '26.0'])('keeps automatic updates on macOS %s', async (systemVersion) => {
    const { client, service } = setup(() => systemVersion)
    client.downloadUpdate.mockImplementation(async () => { client.emit('update-downloaded', updateInfo('1.0.0')) })
    await expect(service.startup()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.0.0', error: null })
    expect(client.downloadUpdate).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('does not mistake an unavailable release for an unsupported Mac on a compatible system', async () => {
    const { client, service } = setup(() => '13.4')
    client.emit('update-not-available', { ...updateInfo('1.0.0'), minimumSystemVersion: '22.5.0' })
    expect(service.getState()).toMatchObject({ phase: 'not-available', error: null })
    service.dispose()
  })

  it.each([null, '', '13', '13.4oops', 'Darwin 22.5.0'])('does not guess from an invalid product version (%s)', async (version) => {
    const { client, service } = setup(() => version)
    await expect(service.scheduledCheck()).resolves.toMatchObject({
      phase: 'error', availableVersion: null, requiredVersion: null,
      error: { code: 'UPDATE_MACOS_VERSION_UNKNOWN', message: expect.stringMatching(/无法确认.*macOS 13\.4.*0\.2\.28/), automatic: true },
    })
    expect(client.downloadUpdate).not.toHaveBeenCalled()
    service.dispose()
  })

  it('allows a manual retry after the native product version becomes readable', async () => {
    const { client, service } = setup(vi.fn(() => '13.4.1').mockImplementationOnce(() => { throw new Error('private details') }))
    const result = await service.startup()
    expect(result.error?.code).toBe('UPDATE_MACOS_VERSION_UNKNOWN')
    expect(result.error?.message).not.toContain('private details')
    expect(client.downloadUpdate).not.toHaveBeenCalled()
    await expect(service.check({ manual: true })).resolves.toMatchObject({ phase: 'available', error: null })
    await service.download()
    expect(client.downloadUpdate).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('keeps an already downloaded classic patch when a new major release cannot run', async () => {
    const { client, service } = setup(() => '13.3')
    client.emit('update-downloaded', updateInfo('0.2.29'))
    await expect(service.scheduledCheck()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '0.2.29', error: null })
    expect(client.downloadUpdate).not.toHaveBeenCalled()
    service.dispose()
  })

  it('rechecks the target when switching download feeds and rejects a late incompatible cache event', async () => {
    const { client, service } = setup(() => '13.3', {
      feedRoute: { prepare: () => undefined, fallBack: () => false, fallBackDownload: () => true },
    })
    client.emit('update-available', updateInfo('0.2.29'))
    client.downloadUpdate.mockRejectedValueOnce(new Error('feed unavailable'))
    await expect(service.download()).resolves.toMatchObject({ phase: 'error', error: { code: 'UPDATE_MACOS_TOO_OLD' } })
    expect(service.getState().error?.automatic).toBeUndefined()
    expect(client.downloadUpdate).toHaveBeenCalledOnce()
    client.emit('update-downloaded', updateInfo('v1.0.1'))
    expect(() => service.install()).toThrow()
    expect(client.quitAndInstall).not.toHaveBeenCalled()
    service.dispose()
  })

  it('does not query the Mac version for classic releases or on other platforms', async () => {
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const read = vi.fn(() => '13.3')
      const { client, service } = setup(read, { platform })
      const version = platform === 'darwin' ? '0.2.29' : '1.0.0'
      client.emit('update-available', updateInfo(version))
      await service.download()
      expect(client.downloadUpdate).toHaveBeenCalledOnce()
      expect(read).not.toHaveBeenCalled()
      service.dispose()
    }
  })
})

describe('Mac update package architecture', () => {
  const arm64Zip = 'XingMang-AI-Manager-1.1.0-Apple-Silicon-arm64.zip'
  const x64Zip = 'XingMang-AI-Manager-1.1.0-Intel-x64.zip'
  // The shape rename-macos-chip-artifacts.cjs publishes: both chips in files[],
  // the legacy path/sha512 pointing at the arm64 package.
  const macManifest = () => ({
    ...updateInfo(),
    files: [
      { url: arm64Zip, sha512: 'arm64-digest', size: 120 },
      { url: x64Zip, sha512: 'x64-digest', size: 110 },
    ],
    path: arm64Zip,
    sha512: 'arm64-digest',
  })
  const load = createRequire(__filename)
  const { MacUpdater } = load('electron-updater/out/MacUpdater') as {
    MacUpdater: { filterFilesForArch: (files: ResolvedUpdateFile[], isArm64Mac: boolean) => ResolvedUpdateFile[] }
  }
  const { resolveFiles } = load('electron-updater/out/providers/Provider') as {
    resolveFiles: (info: UpdateInfo, baseUrl: URL) => ResolvedUpdateFile[]
  }
  const feed = new URL('https://updates.example.test/xingmang-manager/')
  const pickedBy = (info: UpdateInfo, isArm64Mac: boolean) => (
    MacUpdater.filterFilesForArch(resolveFiles(info, feed), isArm64Mac).map((file) => file.info.url)
  )

  it('leaves electron-updater nothing but the Intel package to pick', () => {
    // A computer name containing "ARM" makes electron-updater believe an Intel Mac is arm64.
    expect(pickedBy(macManifest(), true)).toEqual([arm64Zip])
    const narrowed = buildMacUpdateInfo(macManifest(), false)
    expect(pickedBy(narrowed, true)).toEqual([x64Zip])
    expect(pickedBy(narrowed, false)).toEqual([x64Zip])
    expect(narrowed).toMatchObject({ path: x64Zip, sha512: 'x64-digest' })
  })

  it('does not fall back to the legacy arm64 path when the manifest has no Intel package', () => {
    const narrowed = buildMacUpdateInfo({ ...macManifest(), files: [macManifest().files[0]] }, false)
    expect(narrowed).toMatchObject({ files: [], path: '', sha512: '' })
    expect(pickedBy(narrowed, true).some((url) => url.includes('arm64'))).toBe(false)
  })

  it('returns a manifest without arm64 packages unchanged', () => {
    const manifest = { ...updateInfo(), files: [{ url: x64Zip, sha512: 'x64-digest', size: 110 }], path: x64Zip, sha512: 'x64-digest' }
    expect(buildMacUpdateInfo(manifest, false)).toBe(manifest)
  })

  it('strips arm64 packages from the offer electron-updater will download on an Intel Mac', () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, platform: 'darwin', macRunsArm64: false })
    const info = macManifest()

    client.emit('update-available', info)
    expect(info.files.map((entry) => entry.url)).toEqual([x64Zip])
    expect(info).toMatchObject({ path: x64Zip, sha512: 'x64-digest' })
    expect(service.getState()).toMatchObject({ phase: 'available', availableVersion: '1.1.0' })
    service.dispose()
  })

  it('offers only arm64 to Apple Silicon even under Rosetta', () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, platform: 'darwin', arch: 'x64', macRunsArm64: true })
    const info = macManifest()
    client.emit('update-available', info)
    expect(info.files.map((entry) => entry.url)).toEqual([arm64Zip])
    expect(pickedBy(info, true)).toEqual([arm64Zip])
    service.dispose()
  })

  it('leaves the offer intact without a known Mac chip or off the Mac', () => {
    for (const runtime of [
      { platform: 'darwin' as const },
      { platform: 'win32' as const, macRunsArm64: false },
    ]) {
      const client = new FakeUpdater()
      const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, ...runtime })
      const info = macManifest()
      client.emit('update-available', info)
      expect(info.files.map((entry) => entry.url)).toEqual([arm64Zip, x64Zip])
      expect(info.path).toBe(arm64Zip)
      service.dispose()
    }
  })

  it('refuses an arm64 package that still reached an Intel Mac', async () => {
    const client = new FakeUpdater()
    const verifyPackageDigest = vi.fn(async (file: string, expected: string) => (
      (file.includes('arm64') ? 'arm64-digest' : 'x64-digest') === expected
    ))
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      platform: 'darwin',
      macRunsArm64: false,
      verifyPackageDigest,
    })

    client.emit('update-downloaded', { ...macManifest(), downloadedFile: `/Users/tester/Library/Caches/xingmang-updater/pending/${arm64Zip}` })
    await vi.waitFor(() => expect(service.getState().phase).toBe('error'))
    expect(verifyPackageDigest).not.toHaveBeenCalledWith(expect.any(String), 'arm64-digest')
    expect(service.getState().error?.code).toBe('UPDATE_PACKAGE_DIGEST_MISMATCH')
    expect(() => service.install()).toThrow('尚未下载')

    client.emit('update-downloaded', { ...macManifest(), downloadedFile: `/Users/tester/Library/Caches/xingmang-updater/pending/${x64Zip}` })
    await vi.waitFor(() => expect(service.getState().phase).toBe('downloaded'))
    expect(verifyPackageDigest).toHaveBeenLastCalledWith(expect.stringContaining(x64Zip), 'x64-digest')
    service.dispose()
  })
})

describe('auto-update preference', () => {
  function availableOnCheck(client: FakeUpdater) {
    client.checkForUpdates.mockImplementation(async () => {
      client.emit('update-available', updateInfo())
    })
  }

  it('lets the unsigned channel download at startup once the publisher opted it in', async () => {
    const client = new FakeUpdater()
    availableOnCheck(client)
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      unsignedChannel: true,
      unsignedAutoUpdate: true,
    })
    expect(service.getState().autoUpdateSupported).toBe(true)
    await service.startup()
    expect(client.downloadUpdate).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('reports the unsigned channel as unsupported until it is opted in', () => {
    const service = createUpdaterService(new FakeUpdater(), {
      currentVersion: '1.0.0',
      isPackaged: true,
      unsignedChannel: true,
      readAutoUpdate: () => true,
    })
    expect(service.getState().autoUpdateSupported).toBe(false)
    expect(service.autoUpdateEnabled()).toBe(false)
    service.dispose()
  })

  it('only reports the new version at startup when the user turned auto-update off', async () => {
    const client = new FakeUpdater()
    availableOnCheck(client)
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      readAutoUpdate: () => false,
    })
    await expect(service.startup()).resolves.toMatchObject({ phase: 'available' })
    expect(client.downloadUpdate).not.toHaveBeenCalled()
    expect(service.autoUpdateEnabled()).toBe(false)
    service.dispose()
  })

  it('downloads after a scheduled check only while auto-update is on', async () => {
    const client = new FakeUpdater()
    availableOnCheck(client)
    let autoUpdate = false
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      readAutoUpdate: () => autoUpdate,
    })
    await expect(service.scheduledCheck()).resolves.toMatchObject({ phase: 'available' })
    expect(client.downloadUpdate).not.toHaveBeenCalled()
    autoUpdate = true
    await service.scheduledCheck()
    expect(client.downloadUpdate).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('starts the pending download as soon as the user turns auto-update on', async () => {
    const client = new FakeUpdater()
    availableOnCheck(client)
    let autoUpdate = false
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      readAutoUpdate: () => autoUpdate,
    })
    await service.check()
    await service.autoUpdateChanged()
    expect(client.downloadUpdate).not.toHaveBeenCalled()
    autoUpdate = true
    await service.autoUpdateChanged()
    expect(client.downloadUpdate).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('never installs on its own even with auto-update on; the host picks the moment', async () => {
    const client = new FakeUpdater()
    availableOnCheck(client)
    client.downloadUpdate.mockImplementation(async () => {
      client.emit('update-downloaded', updateInfo())
    })
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, readAutoUpdate: () => true })
    await service.startup()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(service.getState().phase).toBe('downloaded')
    expect(client.quitAndInstall).not.toHaveBeenCalled()
    expect(service.autoUpdateEnabled()).toBe(true)
    service.dispose()
  })

  it('skips a scheduled download for a version the publisher has withdrawn', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockImplementation(async () => {
      const info = updateInfo()
      if (await client.isUserWithinRollout?.(info) === false) {
        client.emit('update-not-available', info)
        return
      }
      client.emit('update-available', info)
    })
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      readAutoUpdate: () => true,
      refreshServiceStatus: async () => ({ maintenance: null, badVersions: ['1.1.0'], rollout: null }),
    })
    await expect(service.scheduledCheck()).resolves.toMatchObject({ phase: 'not-available' })
    expect(client.downloadUpdate).not.toHaveBeenCalled()
    service.dispose()
  })
})

describe('plain-language install failures', () => {
  it('says the Windows installer did not start and points at the retry button', async () => {
    vi.useFakeTimers()
    try {
      const client = new FakeUpdater()
      const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, platform: 'win32', installLaunchTimeoutMs: 25 })
      client.emit('update-downloaded', updateInfo())
      clickInstall(service)
      await vi.advanceTimersByTimeAsync(25)
      const message = service.getState().error?.message ?? ''
      expect(message).toContain('授权窗口')
      // 这句在强制更新门里也会出现，门里没有更新页：只点三处都有的「重新安装」。
      expect(message).not.toContain('「更新」页')
      expect(message).toContain('「重新安装」')
      expect(message).not.toContain('检查更新')
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('leaves the consent window out of the macOS wording', async () => {
    vi.useFakeTimers()
    try {
      const client = new FakeUpdater()
      const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, platform: 'linux', installLaunchTimeoutMs: 25 })
      client.emit('update-downloaded', updateInfo())
      clickInstall(service)
      await vi.advanceTimersByTimeAsync(25)
      expect(service.getState().error?.message).not.toContain('授权窗口')
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops a version that failed to auto-install last time at the install step', () => {
    const client = new FakeUpdater()
    const asked: [string, boolean][] = []
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      platform: 'win32',
      previousAutoInstallFailure: (version, rollback) => { asked.push([version, rollback]); return '新版本上次没装上' },
    })
    client.emit('update-downloaded', updateInfo())
    expect(asked).toEqual([['1.1.0', false]])
    expect(service.getState()).toMatchObject({
      phase: 'downloaded',
      failedStep: 'install',
      error: { code: 'UPDATE_PREVIOUS_AUTO_INSTALL_FAILED', message: '新版本上次没装上' },
    })
    // 「重新安装」照样能用：点一下就清掉错误、拉起安装器。
    expect(service.install()).toEqual({ accepted: true })
    expect(client.quitAndInstall).toHaveBeenCalledTimes(1)
    service.dispose()
  })

  it('tells the previous-failure check when the version that failed is the older one the publisher rolled back to', () => {
    // D11：退回旧版时那句要说「建议回退的 X 版上次没装上」，跟快照的 rollback 同一个算法。
    const client = new FakeUpdater()
    const asked: [string, boolean][] = []
    const service = createUpdaterService(client, {
      currentVersion: '1.2.0',
      isPackaged: true,
      platform: 'win32',
      previousAutoInstallFailure: (version, rollback) => { asked.push([version, rollback]); return '建议回退的 1.1.0 版上次没装上' },
    })
    client.emit('update-downloaded', updateInfo('1.1.0'))
    expect(asked).toEqual([['1.1.0', true]])
    expect(service.getState()).toMatchObject({ phase: 'downloaded', rollback: true, failedStep: 'install' })
    service.dispose()
  })

  it('downloads normally when the previous-failure check says nothing or throws', () => {
    for (const previousAutoInstallFailure of [() => null, () => { throw new Error('boom') }]) {
      const client = new FakeUpdater()
      const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, platform: 'win32', previousAutoInstallFailure })
      client.emit('update-downloaded', updateInfo())
      expect(service.getState()).toMatchObject({ phase: 'downloaded', error: null, failedStep: null })
      service.dispose()
    }
  })

  it('keeps the raw English error for the log and shows plain words instead', async () => {
    const client = new FakeUpdater()
    const raw = "ENOENT: no such file or directory, open 'C:\\\\pending\\\\setup.exe'"
    client.checkForUpdates.mockRejectedValueOnce(Object.assign(new Error(raw), { code: 'ENOENT' }))
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, platform: 'win32' })
    // 客户点的那次，error 上不带 automatic，下面才能整个对上。
    await service.check({ manual: true })
    expect(service.getState().error).toEqual({
      code: 'ENOENT',
      message: '已下载的安装包不完整或已被删除，通常是被安全软件拦截。请重新下载。',
      detail: raw,
    })
  })
})

describe('describeUnrecognizedUpdateFailure', () => {
  it('sorts common English failures into plain words', () => {
    expect(describeUnrecognizedUpdateFailure('ENOSPC: no space left on device, write')).toContain('磁盘空间不足')
    expect(describeUnrecognizedUpdateFailure('EPERM: operation not permitted, rename', 'win32')).toContain('安全软件')
    expect(describeUnrecognizedUpdateFailure('EBUSY: resource busy or locked')).toContain('被占用')
    expect(describeUnrecognizedUpdateFailure('sha512 checksum mismatch')).toContain('重新下载')
    // 更新页、首页气泡、强制更新门三处都会显示这句；门和气泡里没有「查看日志」按钮。
    expect(describeUnrecognizedUpdateFailure('Something odd happened')).toContain('联系客服')
    expect(describeUnrecognizedUpdateFailure('Something odd happened')).not.toContain('查看日志')
  })

  it('keeps messages that are already Chinese and empty input as they are', () => {
    expect(describeUnrecognizedUpdateFailure('更新尚未下载并校验完成')).toBe('更新尚未下载并校验完成')
    expect(describeUnrecognizedUpdateFailure('')).toBe('')
  })

  it('does not take an English failure for Chinese because of a Chinese name in its path', () => {
    // Windows 的中文用户名、Mac 上的「星芒AI管理工具」都在路径里。以前这几句被当成中文整句交给界面，
    // 脱敏后客户看到的是「EPERM: operation not permitted, open '本机路径」（第三十批跟进项）。
    expect(describeUnrecognizedUpdateFailure("EPERM: operation not permitted, open 'C:\\Users\\张三\\AppData\\Local\\xingmang-ai-manager-updater\\pending\\temp-XingMang-AI-Manager-0.2.15-Setup.exe'", 'win32'))
      .toBe('新版本安装包无法写入或已被占用，通常是被安全软件拦截。请重新打开软件后重试；如仍无法解决，请联系客服。')
    expect(describeUnrecognizedUpdateFailure('EBUSY: resource busy or locked, unlink C:\\Users\\张 三\\AppData\\Local\\xingmang-ai-manager-updater\\pending\\update.exe', 'win32'))
      .toBe('新版本安装包无法写入或已被占用，通常是被安全软件拦截。请重新打开软件后重试；如仍无法解决，请联系客服。')
    expect(describeUnrecognizedUpdateFailure("ENOENT: no such file or directory, open '/Users/张三/Library/Caches/xingmang-ai-manager-updater/pending/星芒AI管理工具-0.2.15-mac.zip'", 'darwin'))
      .toBe('未找到已下载的安装包。请重新下载。')
    expect(describeUnrecognizedUpdateFailure("ENOENT: no such file or directory, open '/home/张三/.cache/星芒.deb'", 'linux'))
      .toBe('已下载的安装包不完整或已被删除，通常是被安全软件拦截。请重新下载。')
  })

  it.each([
    ['EPERM: operation not permitted', '读写权限'],
    ['permission denied', '读写权限'],
    ['EBUSY: resource busy or locked', '被占用'],
    ['no such file or directory', '未找到'],
    ['sha512 mismatch', '未通过校验'],
    ['checksum mismatch', '未通过校验'],
  ])('explains %s on a Mac without speculating about security software', (source, reason) => {
    const message = describeUnrecognizedUpdateFailure(source, 'darwin')
    expect(message).toContain(reason)
    expect(message).not.toMatch(/杀毒|安全软件|清理软件/)
    if (reason === '未通过校验' || reason === '未找到') expect(message).toContain('重新下载')
  })

  it('uses the Mac service platform and keeps the original file error in the detail', async () => {
    const client = new FakeUpdater()
    const raw = "EACCES: permission denied, open '/Users/张三/Library/Caches/星芒AI管理工具.zip'"
    client.checkForUpdates.mockRejectedValueOnce(Object.assign(new Error(raw), { code: 'EACCES' }))
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, platform: 'darwin' })
    try {
      await service.check({ manual: true })
      expect(service.getState().error).toEqual({ code: 'EACCES', message: expect.stringContaining('读写权限'), detail: raw })
    } finally {
      service.dispose()
    }
  })

  it('still keeps a Chinese sentence that names a path', () => {
    expect(describeUnrecognizedUpdateFailure("安装包 'C:\\Users\\张三\\update.exe' 校验没通过"))
      .toBe("安装包 'C:\\Users\\张三\\update.exe' 校验没通过")
  })

  it('never puts English letters on screen', () => {
    for (const source of ['ENOSPC', 'EACCES: permission denied', 'ENOENT', 'weird']) {
      expect(describeUnrecognizedUpdateFailure(source)).not.toMatch(/[A-Za-z]/)
    }
  })
})

describe('Mac update signing channels', () => {
  const developerId = { kind: 'developer-id' as const, certificateSha1: 'AB'.repeat(20) }
  const free = { kind: 'free' as const }

  function offer(channel: typeof developerId | typeof free, version = '1.1.0') {
    const prefix = `XingMang-AI-Manager-${version}-${channel.kind === 'developer-id' ? 'Developer-ID-' : ''}`
    const files = ['Apple-Silicon-arm64', 'Intel-x64'].map((chip) => ({ url: `${prefix}${chip}.zip`, sha512: 'digest' }))
    return {
      ...updateInfo(version), files, path: files[0].url, sha512: 'digest',
      ...(channel.kind === 'developer-id' ? { xingmangDeveloperIdSha1: channel.certificateSha1 } : {}),
    }
  }

  function host(channel: typeof developerId | typeof free | null, arm64 = true) {
    const client = new FakeMacUpdater()
    const verifyPackageSignature = vi.fn(() => ({ ok: true as const }))
    const prepareMacUpdateChannel = vi.fn(async () => channel)
    const service = createUpdaterService(client, {
      platform: 'darwin', currentVersion: '1.0.0', isPackaged: true, macRunsArm64: arm64,
      prepareMacUpdateChannel, readAutoUpdate: () => false, verifyPackageDigest: async () => true, verifyPackageSignature,
      macInstallHandoff: macInstallHandoffFor(client),
    })
    function check(info: ReturnType<typeof offer>) {
      client.checkForUpdates.mockImplementationOnce(async () => { client.emit('update-available', info) })
      return service.check({ manual: true })
    }
    return { client, service, verifyPackageSignature, prepareMacUpdateChannel, check }
  }

  it.each([free, developerId])('refuses both a foreign offer and a late foreign download on $kind', async (channel) => {
    const { client, service, check } = host(channel)
    const other = offer(channel.kind === 'free' ? developerId : free)
    expect(await check(other)).toMatchObject({
      phase: 'error', failedStep: 'check', error: { code: 'UPDATE_MAC_CHANNEL_MISMATCH' },
    })
    await expect(service.download()).rejects.toThrow('没有可下载')
    expect(client.downloadUpdate).not.toHaveBeenCalled()
    expect(await check(offer(channel))).toMatchObject({ phase: 'available' })
    client.emit('update-downloaded', { ...other, downloadedFile: '/cache/update.zip' })
    expect(service.getState()).toMatchObject({ phase: 'error', error: { code: 'UPDATE_MAC_CHANNEL_MISMATCH' } })
    expect(() => service.install()).toThrow('尚未下载')
    expect(client.nativeCheckForUpdates).not.toHaveBeenCalled()
    service.dispose()
  })

  it.each([free, developerId])('keeps the $kind channel through both chip selections and site checks', async (channel) => {
    for (const arm64 of [true, false]) {
      const { client, service, check, verifyPackageSignature } = host(channel, arm64)
      const info = offer(channel)
      const own = info.files[arm64 ? 0 : 1]
      expect(await check(info)).toMatchObject({ phase: 'available' })
      expect(info.files).toEqual([own])
      client.emit('update-downloaded', { ...info, downloadedFile: '/cache/update.zip' })
      await vi.waitFor(() => expect(service.getState().phase).toBe('downloaded'))
      expect(verifyPackageSignature).toHaveBeenCalledWith(info.version, own)
      service.dispose()
    }
  })

  it('never checks the default feed if signature identification or feed selection fails', async () => {
    const { client, service, prepareMacUpdateChannel } = host(null)
    prepareMacUpdateChannel.mockRejectedValueOnce(new Error('private diagnostics'))
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await service.check({ manual: true })).toMatchObject({
        phase: 'error', failedStep: 'check', error: { code: 'UPDATE_MAC_CHANNEL_UNKNOWN' },
      })
      expect(service.getState().error?.message).not.toContain('private diagnostics')
    }
    expect(client.checkForUpdates).not.toHaveBeenCalled()
    client.emit('update-downloaded', { ...offer(free), downloadedFile: '/cache/update.zip' })
    expect(() => service.install()).toThrow('尚未下载')
    service.dispose()
  })

  it('shares an unfinished signature check with a manual retry after startup times out', async () => {
    const { service, prepareMacUpdateChannel, check } = host(developerId)
    let resolve!: (value: typeof developerId) => void
    prepareMacUpdateChannel.mockImplementationOnce(() => new Promise((finish) => { resolve = finish }))
    vi.useFakeTimers()
    try {
      const startup = service.startup()
      await vi.advanceTimersByTimeAsync(8_001)
      expect((await startup).error?.code).toBe('STARTUP_UPDATE_TIMEOUT')
      const retry = check(offer(developerId))
      await vi.advanceTimersByTimeAsync(0)
      resolve(developerId)
      expect((await retry).phase).toBe('available')
      expect(prepareMacUpdateChannel).toHaveBeenCalledOnce()
    } finally {
      service.dispose()
      vi.useRealTimers()
    }
  })

  it('refuses a mixed feed, another certificate and all non-canonical package URLs', async () => {
    const { service, check } = host(developerId)
    const valid = offer(developerId)
    for (const url of [offer(free).files[0].url, '../' + valid.path, 'https://example.test/' + valid.path,
      valid.path.replace('1.1.0', '1.0.9'), valid.path.replace('Developer-ID-', 'Developer-ID-copy-')]) {
      const info = offer(developerId)
      info.files[0].url = url
      expect((await check(info)).error?.code).toBe('UPDATE_MAC_CHANNEL_MISMATCH')
    }
    const mixed = offer(developerId)
    mixed.files[1] = offer(free).files[1]
    expect((await check(mixed)).error?.code).toBe('UPDATE_MAC_CHANNEL_MISMATCH')
    for (const sha1 of ['CD'.repeat(20), '', undefined]) {
      expect((await check({ ...offer(developerId), xingmangDeveloperIdSha1: sha1 })).error?.code).toBe('UPDATE_MAC_CHANNEL_MISMATCH')
    }
    service.dispose()
  })

  it('accepts only the exact 0.2.28 Developer ID rollback with the running certificate', async () => {
    const { service, check } = host(developerId)
    service.setServiceStatus({ maintenance: null, badVersions: ['1.0.0'] })
    for (const version of ['0.2.27', '0.2.29', '0.2.28-rc.1', '0.2.28+local', '0.9.9']) {
      expect((await check(offer(developerId, version))).error?.code).toBe('UPDATE_MAC_CHANNEL_MISMATCH')
    }
    const wrong = { ...developerId, certificateSha1: 'EF'.repeat(20) }
    expect((await check(offer(wrong, '0.2.28'))).error?.code).toBe('UPDATE_MAC_CHANNEL_MISMATCH')
    expect((await check(offer(free, '0.2.28'))).error?.code).toBe('UPDATE_MAC_CHANNEL_MISMATCH')
    expect(await check(offer(developerId, '0.2.28'))).toMatchObject({ phase: 'available', rollback: true })
    service.dispose()
  })

  it.each([free, developerId])('matches pre-release artifact names on $kind without opting into pre-release updates', async (channel) => {
    const { service, check, client } = host(channel)
    expect(client.allowPrerelease).toBe(false)
    for (const version of ['1.0.1-rc.1', '1.0.1-rc.1+build.2', '1.0.1+build.2']) {
      expect((await check(offer(channel, version))).phase).toBe('available')
    }
    service.dispose()
  })
})

describe('Mac update signature rejection', () => {
  // 10-2 一台 Mac 的反馈报告原话：装的是测试包，正式版的签名比不上它钉住的那张证书。
  const rejection = 'Code signature at URL file:///Users/alex/Library/Caches/com.xingmang.ai.manager.ShipIt/update.LokvtZX/%E6%98%9F%E8%8A%92AI%E7%AE%A1%E7%90%86%E5%B7%A5%E5%85%B7.app/ did not pass validation: 代码未能满足指定的代码要求'

  it('uses the code the renderer swaps the reinstall button on', () => {
    // 渲染层 features/app/update-retry.test.ts 钉住同一个字面量。
    expect(updateSignatureRejectedCode).toBe('UPDATE_SIGNATURE_REJECTED')
  })

  it('recognizes the Squirrel.Mac wording in either system language', () => {
    expect(isMacUpdateSignatureRejection(rejection)).toBe(true)
    expect(isMacUpdateSignatureRejection('Code signature at URL file:///x.app/ did not pass validation: code failed to satisfy specified code requirement(s)')).toBe(true)
    expect(isMacUpdateSignatureRejection('ENOSPC: no space left on device, write')).toBe(false)
    expect(isMacUpdateSignatureRejection('更新尚未下载并校验完成')).toBe(false)
  })

  it('tells the user to reinstall from the download page and keeps the original only in the detail', () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, platform: 'darwin' })
    client.emit('update-downloaded', updateInfo())
    service.install()
    client.emit('error', new Error(rejection))
    const state = service.getState()
    expect(state).toMatchObject({ phase: 'downloaded', failedStep: 'install', error: { code: updateSignatureRejectedCode } })
    expect(state.error?.message).toBe('新版本已下载，但未通过本机系统校验，无法自动安装，重试也无法解决。请点击「打开下载页」下载新版本安装包，安装后打开即可。')
    expect(state.error?.detail).toContain('did not pass validation')
    service.dispose()
  })

  it('leaves the same wording alone on other platforms', () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, platform: 'win32' })
    client.emit('update-downloaded', updateInfo())
    service.install()
    client.emit('error', new Error(rejection))
    expect(service.getState().error?.code).not.toBe(updateSignatureRejectedCode)
    service.dispose()
  })
})

describe('disk space before downloading an update', () => {
  const MB = 1024 ** 2
  const sizedInfo = (size: number) => ({ ...updateInfo(), files: [{ url: 'setup.exe', sha512: 'x', size }] })

  it('estimates the space from the largest package in the manifest', () => {
    expect(resolveUpdatePackageBytes(sizedInfo(150 * MB))).toBe(150 * MB)
    expect(resolveUpdatePackageBytes({ files: [{ url: 'a.zip', sha512: 'x', size: 90 * MB }, { url: 'a.dmg', sha512: 'y', size: 120 * MB }] })).toBe(120 * MB)
    expect(resolveUpdatePackageBytes({ files: [{ url: 'a.exe', sha512: 'x' }] })).toBeNull()
    expect(resolveUpdatePackageBytes(null)).toBeNull()
    expect(requiredUpdateDiskBytes(200 * MB)).toBe(600 * MB)
    expect(requiredUpdateDiskBytes(50 * MB)).toBe(updateDiskMinimumBytes)
    expect(requiredUpdateDiskBytes(null)).toBe(updateDiskFallbackBytes)
  })

  it('lets the download through when the free space cannot be read', () => {
    expect(resolveUpdateDiskShortfall(null, 600 * MB)).toBeNull()
    expect(resolveUpdateDiskShortfall(Number.NaN, 600 * MB)).toBeNull()
    expect(resolveUpdateDiskShortfall(600 * MB, 600 * MB)).toBeNull()
    expect(resolveUpdateDiskShortfall(380 * MB, 600 * MB)).toEqual({ neededBytes: 600 * MB, freeBytes: 380 * MB })
  })

  it('keeps the release offered and skips the scheduled download while the disk is too full', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockImplementation(async () => { client.emit('update-available', sizedInfo(200 * MB)) })
    let freeBytes = 380 * MB
    const skipped = vi.fn()
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      readAutoUpdate: () => true,
      readFreeDiskBytes: async () => freeBytes,
      diskShortfallSkipped: skipped,
    })
    const blocked = await service.scheduledCheck()
    expect(blocked).toMatchObject({ phase: 'available', error: null, failedStep: null, diskShortfall: { neededBytes: 600 * MB, freeBytes: 380 * MB } })
    expect(client.downloadUpdate).not.toHaveBeenCalled()
    expect(skipped).toHaveBeenCalledWith({ neededBytes: 600 * MB, freeBytes: 380 * MB }, '1.1.0')

    // 下一轮定时检查：空间清出来了，照常自己下，不用用户再点。
    freeBytes = 2048 * MB
    const resumed = await service.scheduledCheck()
    expect(client.downloadUpdate).toHaveBeenCalledOnce()
    expect(resumed.diskShortfall).toBeNull()
    service.dispose()
  })

  it('downloads anyway when the user insists', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockImplementation(async () => { client.emit('update-available', sizedInfo(200 * MB)) })
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      readAutoUpdate: () => false,
      readFreeDiskBytes: async () => 100 * MB,
    })
    await service.check()
    await expect(service.download()).resolves.toMatchObject({ phase: 'available', diskShortfall: { freeBytes: 100 * MB } })
    expect(client.downloadUpdate).not.toHaveBeenCalled()
    await service.download({ ignoreDiskSpace: true })
    expect(client.downloadUpdate).toHaveBeenCalledOnce()
    expect(service.getState().diskShortfall).toBeNull()
    service.dispose()
  })

  it('downloads as before when reading the disk throws', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockImplementation(async () => { client.emit('update-available', sizedInfo(200 * MB)) })
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      readAutoUpdate: () => true,
      readFreeDiskBytes: async () => { throw new Error('statfs failed') },
    })
    await service.scheduledCheck()
    expect(client.downloadUpdate).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('clears the shortfall once the phase moves on', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockImplementation(async () => { client.emit('update-available', sizedInfo(200 * MB)) })
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      readAutoUpdate: () => false,
      readFreeDiskBytes: async () => 100 * MB,
    })
    await service.check()
    await service.download()
    expect(service.getState().diskShortfall).not.toBeNull()
    client.emit('error', new Error('boom'))
    expect(service.getState()).toMatchObject({ phase: 'error', diskShortfall: null })
    service.dispose()
  })
})

describe('how much one update download actually received', () => {
  const MB = 1024 ** 2
  const manifest = (files: Array<{ url: string; size?: number }>) => ({
    ...updateInfo(),
    files: files.map((file) => ({ sha512: 'x', ...file })),
  })

  function measuredService(runtime: Partial<UpdaterRuntime> = {}) {
    const client = new FakeUpdater()
    // 宿主那份计数从开机就在涨：检查那一下已经收过几 KB，下载只算开始以后的。
    let received = 5_000
    const measures: UpdateDownloadMeasure[] = []
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      downloadReceivedBytes: () => received,
      downloadMeasured: (measure) => { measures.push(measure) },
      ...runtime,
    })
    client.emit('update-available', manifest([{ url: 'setup.exe', size: 116 * MB }]))
    const receive = (bytes: number) => { received += bytes }
    const finish = () => client.emit('update-downloaded', { ...manifest([{ url: 'setup.exe', size: 116 * MB }]), downloadedFile: '/cache/setup.exe' })
    return { client, service, measures, receive, finish }
  }

  it('reads the size of the package that was actually downloaded from the manifest', () => {
    const mac = manifest([{ url: 'Xingmang-1.1.0-arm64-mac.zip', size: 90 * MB }, { url: 'Xingmang-1.1.0-arm64.dmg', size: 120 * MB }])
    expect(resolveDownloadedPackageBytes(mac, '/cache/Xingmang-1.1.0-arm64-mac.zip')).toBe(90 * MB)
    expect(resolveDownloadedPackageBytes(manifest([{ url: 'setup.exe', size: 116 * MB }]), 'C:\\cache\\installer.exe')).toBe(116 * MB)
    expect(resolveDownloadedPackageBytes(mac, '/cache/other.zip')).toBeNull()
    expect(resolveDownloadedPackageBytes(manifest([{ url: 'setup.exe' }]), '/cache/setup.exe')).toBeNull()
    expect(resolveDownloadedPackageBytes(manifest([{ url: 'setup.exe', size: 116 * MB }]), '')).toBeNull()
    expect(resolveDownloadedPackageBytes(manifest([{ url: 'setup.exe', size: 116 * MB }]), undefined)).toBeNull()
  })

  it('reports the bytes received since the download started next to the package size', async () => {
    const { client, service, measures, receive, finish } = measuredService()
    client.downloadUpdate.mockImplementationOnce(async () => {
      receive(12 * MB)
      finish()
    })
    await expect(service.download()).resolves.toMatchObject({ phase: 'downloaded' })
    expect(measures).toEqual([{
      version: '1.1.0',
      packageBytes: 116 * MB,
      receivedBytes: 12 * MB,
      retried: false,
      elapsedMs: expect.any(Number),
    }])
    service.dispose()
  })

  it('counts the retry off the proxy into the same download', async () => {
    const { client, service, measures, receive, finish } = measuredService({
      retryWithoutProxy: async () => {},
      restoreProxy: async () => {},
    })
    client.downloadUpdate.mockImplementationOnce(async () => {
      receive(3 * MB)
      throw proxyConnectionError()
    })
    client.downloadUpdate.mockImplementationOnce(async () => {
      receive(116 * MB)
      finish()
    })
    await expect(service.download()).resolves.toMatchObject({ phase: 'downloaded' })
    expect(measures).toEqual([expect.objectContaining({ receivedBytes: 119 * MB, packageBytes: 116 * MB, retried: true })])
    service.dispose()
  })

  it('still reports a finished download when the host cannot count the bytes', async () => {
    for (const downloadReceivedBytes of [undefined, () => null, () => { throw new Error('guard gone') }]) {
      const { client, service, measures, finish } = measuredService({ downloadReceivedBytes })
      client.downloadUpdate.mockImplementationOnce(async () => { finish() })
      await expect(service.download()).resolves.toMatchObject({ phase: 'downloaded' })
      expect(measures).toEqual([expect.objectContaining({ packageBytes: 116 * MB, receivedBytes: null })])
      service.dispose()
    }
  })

  it('reports nothing for a download that failed and keeps going when the report throws', async () => {
    const failed = measuredService()
    failed.client.downloadUpdate.mockImplementationOnce(async () => {
      failed.receive(40 * MB)
      throw new Error('net::ERR_CONNECTION_RESET')
    })
    await expect(failed.service.download()).resolves.toMatchObject({ phase: 'error', failedStep: 'download' })
    expect(failed.measures).toEqual([])
    failed.service.dispose()

    const throwing = measuredService({ downloadMeasured: () => { throw new Error('log store closed') } })
    throwing.client.downloadUpdate.mockImplementationOnce(async () => { throwing.finish() })
    await expect(throwing.service.download()).resolves.toMatchObject({ phase: 'downloaded', error: null })
    throwing.service.dispose()
  })
})

describe('download progress smoothing', () => {
  it('waits for a few seconds of samples before reporting a speed', () => {
    let samples = recordDownloadProgressSample([], { at: 0, transferred: 0 })
    samples = recordDownloadProgressSample(samples, { at: 1_000, transferred: 2_000_000 })
    expect(resolveAverageDownloadRate(samples)).toBeNull()
    samples = recordDownloadProgressSample(samples, { at: 3_000, transferred: 3_000_000 })
    expect(resolveAverageDownloadRate(samples)).toBe(1_000_000)
  })

  it('averages over the recent window instead of jumping with each burst', () => {
    let samples: ReturnType<typeof recordDownloadProgressSample> = []
    for (let second = 0; second <= 20; second += 1) {
      // 一秒快一秒慢，平均每秒 1 MB。
      const transferred = second * 1_000_000 + (second % 2 ? 400_000 : 0)
      samples = recordDownloadProgressSample(samples, { at: second * 1_000, transferred })
    }
    expect(samples[0].at).toBe(20_000 - downloadRateWindowMs)
    expect(resolveAverageDownloadRate(samples)).toBe(1_000_000)
  })

  it('starts over when the download restarts from a smaller amount', () => {
    let samples = recordDownloadProgressSample([], { at: 0, transferred: 0 })
    samples = recordDownloadProgressSample(samples, { at: 5_000, transferred: 5_000_000 })
    samples = recordDownloadProgressSample(samples, { at: 6_000, transferred: 100 })
    expect(samples).toEqual([{ at: 6_000, transferred: 100 }])
    expect(resolveAverageDownloadRate(samples)).toBeNull()
  })

  it('reports no speed while nothing is moving', () => {
    let samples = recordDownloadProgressSample([], { at: 0, transferred: 500 })
    samples = recordDownloadProgressSample(samples, { at: 5_000, transferred: 500 })
    expect(resolveAverageDownloadRate(samples)).toBeNull()
  })

  it('estimates the remaining seconds only when it knows the total and the speed', () => {
    expect(resolveDownloadSecondsRemaining(1_000, 1_000, 41_500)).toBe(41)
    expect(resolveDownloadSecondsRemaining(null, 1_000, 41_000)).toBeNull()
    expect(resolveDownloadSecondsRemaining(1_000, 1_000, 0)).toBeNull()
    expect(resolveDownloadSecondsRemaining(1_000, 41_000, 41_000)).toBeNull()
  })

  it('publishes the smoothed speed and remaining time on the update snapshot', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(0)
      const client = new FakeUpdater()
      const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true })
      const checking = service.check()
      client.emit('update-available', updateInfo())
      await checking
      let finish: () => void = () => undefined
      client.downloadUpdate.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve }))
      const downloading = service.download()
      const total = 100_000_000
      client.emit('download-progress', { percent: 0, bytesPerSecond: 0, transferred: 0, total, delta: 0 })
      expect(service.getState().progress).toMatchObject({ transferred: 0, total, averageBytesPerSecond: null, secondsRemaining: null })
      for (let second = 1; second <= 4; second += 1) {
        vi.setSystemTime(second * 1_000)
        client.emit('download-progress', { percent: second * 2, bytesPerSecond: 9_999_999, transferred: second * 2_000_000, total, delta: 2_000_000 })
      }
      expect(service.getState().progress).toMatchObject({
        transferred: 8_000_000,
        bytesPerSecond: 9_999_999,
        averageBytesPerSecond: 2_000_000,
        secondsRemaining: 46,
      })
      finish()
      await downloading
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('stalled update downloads', () => {
  // electron-updater 的 CancellationToken 这里只用到 cancel()；另记下取消后要做的事，好让
  // 假下载照它的样子收场。
  class FakeCancellation implements UpdateDownloadCancellation {
    cancelled = false
    private readonly handlers: Array<() => void> = []

    onCancel(handler: () => void): void {
      this.handlers.push(handler)
    }

    cancel(): void {
      this.cancelled = true
      for (const handler of this.handlers) handler()
    }
  }

  const total = 100_000_000

  function progress(percent: number) {
    return { percent, bytesPerSecond: 1, transferred: total * percent / 100, total, delta: 0 }
  }

  // 下整个安装包时 electron-updater 的样子：令牌一取消，先发 update-cancelled，再以「已取消」
  // 收场（AppUpdater.executeDownload 的 catch 就是这个顺序）；不取消就一直挂着。
  function stalledFullDownload(client: FakeUpdater, token: UpdateDownloadCancellation | undefined): Promise<unknown> {
    return new Promise((_resolve, reject) => {
      if (!(token instanceof FakeCancellation)) return
      token.onCancel(() => {
        client.emit('update-cancelled', updateInfo())
        reject(new Error('cancelled'))
      })
    })
  }

  // 不认令牌的下载（electron-updater 的增量下载就是这样），只有用例自己能让它收场。
  function heldDownload() {
    let resolve: () => void = () => undefined
    let reject: (error: unknown) => void = () => undefined
    const promise = new Promise<void>((settle, fail) => {
      resolve = settle
      reject = fail
    })
    return { promise, resolve: () => resolve(), reject: (error: unknown) => reject(error) }
  }

  function watchedService(runtime: Partial<UpdaterRuntime> = {}) {
    const client = new FakeUpdater()
    const tokens: FakeCancellation[] = []
    const stalls: UpdateDownloadStall[] = []
    const aborts: Error[] = []
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      createDownloadCancellation: () => {
        const token = new FakeCancellation()
        tokens.push(token)
        return token
      },
      abortDownloadRequests: (reason) => { aborts.push(reason) },
      downloadStalled: (stall) => { stalls.push(stall) },
      ...runtime,
    })
    const phases: string[] = []
    service.subscribe((state) => phases.push(state.phase))
    client.emit('update-available', updateInfo())
    return { client, service, tokens, stalls, aborts, phases }
  }

  it('counts the time since the last sample as time without data', () => {
    const samples = [{ at: 0, transferred: 0 }, { at: 4_000, transferred: 8_000_000 }]
    expect(resolveDownloadRateAt(samples, 4_000)).toBe(2_000_000)
    expect(resolveDownloadRateAt(samples, 8_000)).toBe(1_000_000)
    expect(resolveDownloadRateAt(samples, 4_000 + downloadRateWindowMs)).toBeNull()
    expect(resolveDownloadRateAt([], 1_000)).toBeNull()
  })

  it('restarts a download that stops receiving data off the proxy and as a full package', async () => {
    vi.useFakeTimers()
    try {
      const order: string[] = []
      const retryWithoutProxy = vi.fn(async () => { order.push('direct') })
      const restoreProxy = vi.fn(async () => { order.push('restore') })
      const { client, service, tokens, stalls, aborts, phases } = watchedService({ retryWithoutProxy, restoreProxy })
      let differentialDisabled: boolean | undefined
      client.downloadUpdate.mockImplementationOnce((token) => {
        client.emit('download-progress', progress(30))
        return stalledFullDownload(client, token)
      })
      client.downloadUpdate.mockImplementationOnce(async () => {
        order.push('request')
        differentialDisabled = client.disableDifferentialDownload
        client.emit('download-progress', progress(100))
        client.emit('update-downloaded', updateInfo())
      })

      const downloading = service.download()
      await vi.advanceTimersByTimeAsync(updateDownloadStallMs - updateDownloadWatchMs)
      expect(service.getState().phase).toBe('downloading')
      expect(tokens[0]?.cancelled).toBe(false)
      expect(aborts).toEqual([])

      await vi.advanceTimersByTimeAsync(2 * updateDownloadWatchMs)
      await expect(downloading).resolves.toMatchObject({ phase: 'downloaded', error: null })
      expect(tokens.map((token) => token.cancelled)).toEqual([true, false])
      expect(aborts.map((reason) => reason.message)).toEqual(['update download stalled'])
      expect(client.downloadUpdate).toHaveBeenCalledTimes(2)
      expect(order).toEqual(['direct', 'request', 'restore'])
      expect(differentialDisabled).toBe(true)
      expect(client.disableDifferentialDownload).toBe(false)
      expect(stalls).toEqual([{
        retrying: true,
        unsettled: false,
        fullPackage: false,
        transferEnded: false,
        transferred: 30_000_000,
        total,
      }])
      expect(phases).not.toContain('cancelled')
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports a timeout on the download step when the retried download stops as well', async () => {
    vi.useFakeTimers()
    try {
      const { client, service, tokens, stalls, phases } = watchedService({
        retryWithoutProxy: async () => {},
        restoreProxy: async () => {},
      })
      client.downloadUpdate.mockImplementation((token) => stalledFullDownload(client, token))

      const downloading = service.download()
      await vi.advanceTimersByTimeAsync(updateDownloadStallMs + updateDownloadWatchMs)
      expect(tokens.map((token) => token.cancelled)).toEqual([true, false])
      // 重下的那一次多等一会儿：过了第一次的门槛还在等。
      await vi.advanceTimersByTimeAsync(updateDownloadStallMs + updateDownloadWatchMs)
      expect(service.getState().phase).toBe('downloading')
      expect(tokens.map((token) => token.cancelled)).toEqual([true, false])

      await vi.advanceTimersByTimeAsync(updateDownloadRetryStallMs - updateDownloadStallMs)
      await expect(downloading).resolves.toMatchObject({
        phase: 'error',
        failedStep: 'download',
        progress: null,
        error: { code: 'UPDATE_DOWNLOAD_STALLED', message: updateNetworkFailureMessages.timeout },
      })
      expect(tokens.map((token) => token.cancelled)).toEqual([true, true])
      expect(client.downloadUpdate).toHaveBeenCalledTimes(2)
      expect(client.disableDifferentialDownload).toBe(false)
      expect(stalls.map(({ retrying, unsettled, fullPackage }) => ({ retrying, unsettled, fullPackage }))).toEqual([
        { retrying: true, unsettled: false, fullPackage: false },
        { retrying: false, unsettled: false, fullPackage: true },
      ])
      expect(phases).not.toContain('cancelled')
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('gets the package on the retry from a network that holds it back longer than the first wait', async () => {
    vi.useFakeTimers()
    try {
      const { client, service, tokens, stalls } = watchedService({
        retryWithoutProxy: async () => {},
        restoreProxy: async () => {},
      })
      let finish: () => void = () => undefined
      client.downloadUpdate.mockImplementationOnce((token) => stalledFullDownload(client, token))
      client.downloadUpdate.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve }))

      const downloading = service.download()
      await vi.advanceTimersByTimeAsync(updateDownloadStallMs + updateDownloadWatchMs)
      expect(client.downloadUpdate).toHaveBeenCalledTimes(2)
      // 公司网关、带下载查毒的代理先把整个安装包收完、查完才放行：重下的那一次过了
      // 第一次的门槛还是一个字节也没收到，再晚一些才一下子全到。
      await vi.advanceTimersByTimeAsync(updateDownloadRetryStallMs - 2 * updateDownloadWatchMs)
      expect(tokens.map((token) => token.cancelled)).toEqual([true, false])
      client.emit('download-progress', progress(100))
      client.emit('update-downloaded', updateInfo())
      finish()
      await expect(downloading).resolves.toMatchObject({ phase: 'downloaded', error: null })
      expect(stalls.map(({ retrying, fullPackage }) => ({ retrying, fullPackage }))).toEqual([
        { retrying: true, fullPackage: false },
      ])
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('gives the retry after a proxy failure the same longer wait', async () => {
    vi.useFakeTimers()
    try {
      const { client, service, tokens, stalls } = watchedService({
        retryWithoutProxy: async () => {},
        restoreProxy: async () => {},
      })
      client.downloadUpdate.mockRejectedValueOnce(proxyConnectionError())
      client.downloadUpdate.mockImplementationOnce((token) => stalledFullDownload(client, token))

      const downloading = service.download()
      await vi.advanceTimersByTimeAsync(updateDownloadRetryStallMs - updateDownloadWatchMs)
      expect(service.getState().phase).toBe('downloading')
      expect(tokens.map((token) => token.cancelled)).toEqual([false, false])

      await vi.advanceTimersByTimeAsync(2 * updateDownloadWatchMs)
      await expect(downloading).resolves.toMatchObject({
        phase: 'error',
        failedStep: 'download',
        error: { code: 'UPDATE_DOWNLOAD_STALLED' },
      })
      expect(tokens.map((token) => token.cancelled)).toEqual([false, true])
      expect(client.downloadUpdate).toHaveBeenCalledTimes(2)
      expect(stalls.map(({ retrying, fullPackage }) => ({ retrying, fullPackage }))).toEqual([
        { retrying: false, fullPackage: false },
      ])
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  // D84：「自动」线路走直连那份更新地址时，换直连重下的那一次也停住了，换回包里那份重查一次、再下一次。
  it('switches to the default feed once the retried download stops receiving data as well', async () => {
    vi.useFakeTimers()
    try {
      const fallBackDownload = vi.fn((_error: unknown, _stalled: boolean) => true)
      const { client, service, tokens, stalls, phases } = watchedService({
        feedRoute: { prepare: () => undefined, fallBack: () => false, fallBackDownload },
      })
      let differentialDisabled: boolean | undefined
      client.downloadUpdate.mockImplementationOnce((token) => stalledFullDownload(client, token))
      client.downloadUpdate.mockImplementationOnce((token) => stalledFullDownload(client, token))
      client.downloadUpdate.mockImplementationOnce(async () => {
        differentialDisabled = client.disableDifferentialDownload
        client.emit('download-progress', progress(100))
        client.emit('update-downloaded', updateInfo())
      })
      client.checkForUpdates.mockImplementationOnce(async () => {
        client.emit('checking-for-update')
        client.emit('update-available', updateInfo())
      })

      const downloading = service.download()
      await vi.advanceTimersByTimeAsync(updateDownloadStallMs + updateDownloadWatchMs)
      expect(fallBackDownload).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(updateDownloadRetryStallMs + updateDownloadWatchMs)
      await expect(downloading).resolves.toMatchObject({ phase: 'downloaded', error: null })
      expect(fallBackDownload).toHaveBeenCalledOnce()
      expect(fallBackDownload.mock.calls[0]?.[1]).toBe(true)
      expect(tokens.map((token) => token.cancelled)).toEqual([true, true, false])
      expect(client.checkForUpdates).toHaveBeenCalledOnce()
      expect(differentialDisabled).toBe(true)
      expect(client.disableDifferentialDownload).toBe(false)
      expect(stalls.map(({ retrying, fullPackage, switchingFeed }) => ({ retrying, fullPackage, switchingFeed }))).toEqual([
        { retrying: true, fullPackage: false, switchingFeed: undefined },
        { retrying: true, fullPackage: true, switchingFeed: true },
      ])
      // 第一个是 watchedService 摆出来的「有新版本」；开始下以后不再闪回去。
      const afterStart = phases.slice(phases.indexOf('downloading'))
      expect(afterStart).not.toContain('available')
      expect(afterStart).not.toContain('checking')
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports a stalled recheck on the default feed with the timeout wording', async () => {
    vi.useFakeTimers()
    try {
      const { client, service } = watchedService({
        feedRoute: { prepare: () => undefined, fallBack: () => false, fallBackDownload: () => true },
      })
      client.downloadUpdate.mockImplementation((token) => stalledFullDownload(client, token))
      // 换地址以后的那次重查一个字节也收不到，宿主也掐不到它：看门狗等过 updateDownloadCancelWaitMs 就不再等。
      let abortCheck: (reason: unknown) => void = () => undefined
      client.checkForUpdates.mockImplementationOnce(() => new Promise((_resolve, reject) => {
        abortCheck = reject
      }))

      const downloading = service.download()
      await vi.advanceTimersByTimeAsync(updateDownloadStallMs + updateDownloadWatchMs)
      await vi.advanceTimersByTimeAsync(updateDownloadRetryStallMs + updateDownloadWatchMs)
      expect(client.checkForUpdates).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(updateCheckStallMs + updateDownloadWatchMs + updateDownloadCancelWaitMs)
      await expect(downloading).resolves.toMatchObject({
        phase: 'error',
        failedStep: 'download',
        error: { code: 'UPDATE_CHECK_STALLED', message: updateNetworkFailureMessages.timeout },
      })
      expect(client.downloadUpdate).toHaveBeenCalledTimes(2)
      abortCheck(new Error('late'))
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not switch feeds for a download electron-updater never settles', async () => {
    vi.useFakeTimers()
    try {
      const fallBackDownload = vi.fn(() => true)
      const { client, service } = watchedService({
        feedRoute: { prepare: () => undefined, fallBack: () => false, fallBackDownload },
      })
      client.downloadUpdate.mockImplementationOnce(() => new Promise<void>(() => undefined))

      const downloading = service.download()
      await vi.advanceTimersByTimeAsync(updateDownloadStallMs + updateDownloadWatchMs + updateDownloadCancelWaitMs)
      await expect(downloading).resolves.toMatchObject({ phase: 'error', error: { code: 'UPDATE_DOWNLOAD_STALLED' } })
      expect(fallBackDownload).not.toHaveBeenCalled()
      expect(client.checkForUpdates).not.toHaveBeenCalled()
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the differential download when it retries a proxy failure', async () => {
    const { client, service, stalls } = watchedService({
      retryWithoutProxy: async () => {},
      restoreProxy: async () => {},
    })
    let differentialDisabled: boolean | undefined
    client.downloadUpdate.mockRejectedValueOnce(proxyConnectionError())
    client.downloadUpdate.mockImplementationOnce(async () => {
      differentialDisabled = client.disableDifferentialDownload
      client.emit('update-downloaded', updateInfo())
    })

    await expect(service.download()).resolves.toMatchObject({ phase: 'downloaded', error: null })
    expect(differentialDisabled).toBe(false)
    expect(stalls).toEqual([])
    service.dispose()
  })

  it('keeps waiting on a slow download while data keeps arriving', async () => {
    vi.useFakeTimers()
    try {
      const { client, service, tokens } = watchedService()
      let finish: () => void = () => undefined
      client.downloadUpdate.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve }))

      const downloading = service.download()
      for (let percent = 1; percent <= 9; percent += 1) {
        await vi.advanceTimersByTimeAsync(updateDownloadStallMs - 1_000)
        client.emit('download-progress', progress(percent))
      }
      expect(service.getState().phase).toBe('downloading')
      expect(tokens[0]?.cancelled).toBe(false)

      client.emit('update-downloaded', updateInfo())
      finish()
      await expect(downloading).resolves.toMatchObject({ phase: 'downloaded' })
      expect(client.downloadUpdate).toHaveBeenCalledOnce()
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('counts bytes the host saw as activity when electron-updater reports no progress', async () => {
    vi.useFakeTimers()
    try {
      let receivedAt: number | null = null
      const { client, service, tokens } = watchedService({ downloadReceivedAt: () => receivedAt })
      client.downloadUpdate.mockImplementationOnce((token) => stalledFullDownload(client, token))
      client.downloadUpdate.mockImplementationOnce(async () => {
        client.emit('update-downloaded', updateInfo())
      })

      const downloading = service.download()
      // 增量下载只剩一段要下、或者响应不带长度时，electron-updater 一次进度也不报。
      for (let round = 0; round < 3; round += 1) {
        await vi.advanceTimersByTimeAsync(updateDownloadStallMs - updateDownloadWatchMs)
        receivedAt = Date.now()
      }
      expect(tokens[0]?.cancelled).toBe(false)

      await vi.advanceTimersByTimeAsync(updateDownloadStallMs + updateDownloadWatchMs)
      expect(tokens[0]?.cancelled).toBe(true)
      await expect(downloading).resolves.toMatchObject({ phase: 'downloaded' })
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('gives the steps after 100% a longer wait, then stops a download that hangs there', async () => {
    vi.useFakeTimers()
    try {
      const { client, service, tokens, stalls } = watchedService()
      client.downloadUpdate.mockImplementationOnce((token) => {
        client.emit('download-progress', progress(100))
        return stalledFullDownload(client, token)
      })
      client.downloadUpdate.mockImplementationOnce(async () => {
        client.emit('update-downloaded', updateInfo())
      })

      const downloading = service.download()
      // 下完以后核对签名、改名，这些都不报进度。
      await vi.advanceTimersByTimeAsync(updateDownloadSettleMs - updateDownloadWatchMs)
      expect(tokens[0]?.cancelled).toBe(false)

      await vi.advanceTimersByTimeAsync(2 * updateDownloadWatchMs)
      expect(tokens[0]?.cancelled).toBe(true)
      await expect(downloading).resolves.toMatchObject({ phase: 'downloaded' })
      expect(stalls).toEqual([{
        retrying: true,
        unsettled: false,
        fullPackage: false,
        transferEnded: true,
        transferred: total,
        total,
      }])
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('goes back to the shorter wait when another batch reports progress after 100%', async () => {
    vi.useFakeTimers()
    try {
      const { client, service, tokens } = watchedService()
      client.downloadUpdate.mockImplementationOnce((token) => {
        client.emit('download-progress', progress(100))
        return stalledFullDownload(client, token)
      })
      client.downloadUpdate.mockImplementationOnce(async () => {
        client.emit('update-downloaded', updateInfo())
      })

      const downloading = service.download()
      await vi.advanceTimersByTimeAsync(3 * updateDownloadStallMs)
      expect(tokens[0]?.cancelled).toBe(false)

      // 增量下载的下一批又从头报进度，之后停住照样 45 秒算停住。
      client.emit('download-progress', progress(10))
      await vi.advanceTimersByTimeAsync(updateDownloadStallMs - updateDownloadWatchMs)
      expect(tokens[0]?.cancelled).toBe(false)
      await vi.advanceTimersByTimeAsync(2 * updateDownloadWatchMs)
      expect(tokens[0]?.cancelled).toBe(true)
      await expect(downloading).resolves.toMatchObject({ phase: 'downloaded' })
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('fails the requests electron-updater still has open, which settles a differential download', async () => {
    vi.useFakeTimers()
    try {
      const differential = heldDownload()
      let onAbort: (reason: Error) => void = () => undefined
      const { client, service, tokens, stalls, phases } = watchedService({
        abortDownloadRequests: (reason) => onAbort(reason),
      })
      const reasons: Error[] = []
      // electron-updater：失败的请求结束了增量下载，它改下整个安装包，又被已经取消的令牌当场结束。
      onAbort = (reason) => {
        reasons.push(reason)
        client.emit('update-cancelled', updateInfo())
        differential.reject(new Error('cancelled'))
      }
      client.downloadUpdate.mockImplementationOnce(() => {
        client.emit('download-progress', progress(20))
        return differential.promise
      })
      client.downloadUpdate.mockImplementationOnce(async () => {
        client.emit('update-downloaded', updateInfo())
      })

      const downloading = service.download()
      await vi.advanceTimersByTimeAsync(updateDownloadStallMs + updateDownloadWatchMs)
      await expect(downloading).resolves.toMatchObject({ phase: 'downloaded', error: null })
      expect(tokens[0]?.cancelled).toBe(true)
      expect(reasons.map((reason) => reason.message)).toEqual(['update download stalled'])
      expect(stalls).toEqual([{
        retrying: true,
        unsettled: false,
        fullPackage: false,
        transferEnded: false,
        transferred: 20_000_000,
        total,
      }])
      expect(phases).not.toContain('cancelled')
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops waiting on a download that ignores the cancellation and lets it finish on its own', async () => {
    vi.useFakeTimers()
    try {
      const retryWithoutProxy = vi.fn(async () => {})
      const { client, service, tokens, stalls, aborts, phases } = watchedService({ retryWithoutProxy })
      let finish: () => void = () => undefined
      // 宿主没掐到它的请求、它又不认令牌时，停住以后就一直挂着。
      client.downloadUpdate.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve }))

      const downloading = service.download()
      await vi.advanceTimersByTimeAsync(0)
      client.emit('download-progress', progress(40))
      await vi.advanceTimersByTimeAsync(updateDownloadStallMs + updateDownloadWatchMs + updateDownloadCancelWaitMs)
      await expect(downloading).resolves.toMatchObject({
        phase: 'error',
        failedStep: 'download',
        error: { code: 'UPDATE_DOWNLOAD_STALLED', message: updateNetworkFailureMessages.timeout },
      })
      expect(tokens[0]?.cancelled).toBe(true)
      expect(aborts).toHaveLength(1)
      expect(client.downloadUpdate).toHaveBeenCalledOnce()
      expect(retryWithoutProxy).not.toHaveBeenCalled()
      expect(stalls).toEqual([{
        retrying: false,
        unsettled: true,
        fullPackage: false,
        transferEnded: false,
        transferred: 40_000_000,
        total,
      }])

      // 放弃的那次后来又动了：界面停在失败上，不悄悄翻回「正在下载」。
      client.emit('download-progress', progress(60))
      expect(service.getState()).toMatchObject({ phase: 'error', progress: null })
      // 它真下完了，照常落到「已下载」。
      client.emit('update-downloaded', updateInfo())
      finish()
      await vi.advanceTimersByTimeAsync(0)
      expect(service.getState()).toMatchObject({ phase: 'downloaded', error: null })
      expect(phases).not.toContain('cancelled')
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps waiting on a download it cancelled while data still arrives', async () => {
    vi.useFakeTimers()
    try {
      const download = heldDownload()
      const { client, service, tokens, stalls } = watchedService()
      client.downloadUpdate.mockImplementationOnce(() => download.promise)

      const downloading = service.download()
      await vi.advanceTimersByTimeAsync(0)
      client.emit('download-progress', progress(40))
      await vi.advanceTimersByTimeAsync(updateDownloadStallMs + 1_000)
      expect(tokens[0]?.cancelled).toBe(true)

      // 掐不到它，它却又动了：接着等，不报失败。
      for (let percent = 50; percent <= 90; percent += 10) {
        await vi.advanceTimersByTimeAsync(4_000)
        client.emit('download-progress', progress(percent))
      }
      await vi.advanceTimersByTimeAsync(updateDownloadCancelWaitMs - 1_000)
      expect(service.getState()).toMatchObject({ phase: 'downloading', error: null, progress: { percent: 90 } })

      client.emit('update-downloaded', updateInfo())
      download.resolve()
      await expect(downloading).resolves.toMatchObject({ phase: 'downloaded', error: null })
      expect(client.downloadUpdate).toHaveBeenCalledOnce()
      expect(stalls).toEqual([])
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('takes a download that finishes while it waits on the cancellation as done', async () => {
    vi.useFakeTimers()
    try {
      const download = heldDownload()
      const { client, service, stalls } = watchedService()
      client.downloadUpdate.mockImplementationOnce(() => download.promise)

      const downloading = service.download()
      await vi.advanceTimersByTimeAsync(updateDownloadStallMs + updateDownloadWatchMs)
      client.emit('update-downloaded', updateInfo())
      download.resolve()
      await expect(downloading).resolves.toMatchObject({ phase: 'downloaded', error: null })
      expect(client.downloadUpdate).toHaveBeenCalledOnce()
      expect(stalls).toEqual([])
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('treats the end of an abandoned download it is handed back as a stall and starts afresh', async () => {
    vi.useFakeTimers()
    try {
      const { client, service, stalls, phases } = watchedService({
        retryWithoutProxy: async () => {},
        restoreProxy: async () => {},
      })
      let fail: (error: Error) => void = () => undefined
      const abandoned = new Promise<unknown>((_resolve, reject) => { fail = reject })
      client.downloadUpdate.mockReturnValueOnce(abandoned)
      const first = service.download()
      await vi.advanceTimersByTimeAsync(updateDownloadStallMs + updateDownloadWatchMs + updateDownloadCancelWaitMs)
      await expect(first).resolves.toMatchObject({ phase: 'error' })

      // 客户点「重新下载」：界面先检查一次再下载，electron-updater 交回的还是挂着的那一次。
      client.emit('update-available', updateInfo())
      client.downloadUpdate.mockReturnValueOnce(abandoned)
      client.downloadUpdate.mockImplementationOnce(async () => {
        client.emit('update-downloaded', updateInfo())
      })
      const again = service.download()
      await vi.advanceTimersByTimeAsync(updateDownloadWatchMs)
      // 那一次终于以当初那个令牌的「已取消」收场。
      client.emit('update-cancelled', updateInfo())
      fail(new Error('cancelled'))
      await expect(again).resolves.toMatchObject({ phase: 'downloaded', error: null })
      expect(client.downloadUpdate).toHaveBeenCalledTimes(3)
      expect(stalls.map(({ retrying, unsettled }) => ({ retrying, unsettled }))).toEqual([
        { retrying: false, unsettled: true },
        { retrying: true, unsettled: false },
      ])
      expect(phases).not.toContain('cancelled')
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports what an abandoned download it is handed back really failed on', async () => {
    vi.useFakeTimers()
    try {
      const { client, service, stalls } = watchedService({
        retryWithoutProxy: async () => {},
        restoreProxy: async () => {},
      })
      let fail: (error: Error) => void = () => undefined
      const abandoned = new Promise<unknown>((_resolve, reject) => { fail = reject })
      client.downloadUpdate.mockReturnValueOnce(abandoned)
      const first = service.download()
      await vi.advanceTimersByTimeAsync(updateDownloadStallMs + updateDownloadWatchMs + updateDownloadCancelWaitMs)
      await expect(first).resolves.toMatchObject({ phase: 'error' })

      client.emit('update-available', updateInfo())
      client.downloadUpdate.mockReturnValueOnce(abandoned)
      const again = service.download()
      await vi.advanceTimersByTimeAsync(updateDownloadWatchMs)
      // 它自己下完了，签名却对不上：照实报，不当成停住再下一遍。
      const failure = new Error('New version 1.1.0 is not signed by the application owner')
      client.emit('error', failure)
      fail(failure)
      await expect(again).resolves.toMatchObject({ phase: 'error', failedStep: 'download' })
      expect(client.downloadUpdate).toHaveBeenCalledTimes(2)
      expect(stalls.map(({ retrying, unsettled }) => ({ retrying, unsettled }))).toEqual([
        { retrying: false, unsettled: true },
      ])
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('puts a late failure of an abandoned download on the download step', async () => {
    vi.useFakeTimers()
    try {
      const { client, service } = watchedService()
      let fail: (error: Error) => void = () => undefined
      client.downloadUpdate.mockReturnValueOnce(new Promise<unknown>((_resolve, reject) => { fail = reject }))
      const first = service.download()
      await vi.advanceTimersByTimeAsync(updateDownloadStallMs + updateDownloadWatchMs + updateDownloadCancelWaitMs)
      await expect(first).resolves.toMatchObject({ phase: 'error', failedStep: 'download' })

      // 客户又检查了一次，放弃的那次这时才以出错收场：失败的是下载，不是检查。
      client.emit('update-available', updateInfo())
      const failure = new Error('sha512 checksum mismatch')
      client.emit('error', failure)
      fail(failure)
      await vi.advanceTimersByTimeAsync(0)
      expect(service.getState()).toMatchObject({ phase: 'error', failedStep: 'download' })
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a check that fails while an abandoned download is still out on the check step', async () => {
    vi.useFakeTimers()
    try {
      const { client, service } = watchedService()
      client.downloadUpdate.mockReturnValueOnce(new Promise<unknown>(() => undefined))
      const first = service.download()
      await vi.advanceTimersByTimeAsync(updateDownloadStallMs + updateDownloadWatchMs + updateDownloadCancelWaitMs)
      await expect(first).resolves.toMatchObject({ phase: 'error', failedStep: 'download' })

      // 「重新下载」先检查一次，网还断着：electron-updater 先发 error，再让检查失败。界面上
      // 不能先闪一下「下载更新失败」。
      const offline = new Error('net::ERR_INTERNET_DISCONNECTED')
      client.checkForUpdates.mockImplementationOnce(async () => {
        client.emit('error', offline)
        throw offline
      })
      const failedSteps: Array<string | null | undefined> = []
      service.subscribe((state) => {
        if (state.phase === 'error') failedSteps.push(state.failedStep)
      })
      await expect(service.check()).resolves.toMatchObject({ phase: 'error', failedStep: 'check' })
      expect(failedSteps).toEqual(['check', 'check'])
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('still lands on cancelled when nothing was abandoned', () => {
    const { client, service } = watchedService()
    client.emit('update-cancelled', updateInfo())
    expect(service.getState().phase).toBe('cancelled')
    service.dispose()
  })

  it('starts the wait over after the machine sleeps', async () => {
    vi.useFakeTimers()
    try {
      const { client, service, tokens } = watchedService()
      client.downloadUpdate.mockImplementationOnce((token) => {
        client.emit('download-progress', progress(10))
        return stalledFullDownload(client, token)
      })
      client.downloadUpdate.mockImplementationOnce(async () => {
        client.emit('update-downloaded', updateInfo())
      })

      const downloading = service.download()
      await vi.advanceTimersByTimeAsync(4 * updateDownloadWatchMs)
      // 睡了一小时：醒来那一拍不算已经停了一小时。
      vi.setSystemTime(Date.now() + 60 * 60_000)
      await vi.advanceTimersByTimeAsync(updateDownloadStallMs - updateDownloadWatchMs)
      expect(tokens[0]?.cancelled).toBe(false)

      await vi.advanceTimersByTimeAsync(2 * updateDownloadWatchMs)
      expect(tokens[0]?.cancelled).toBe(true)
      await expect(downloading).resolves.toMatchObject({ phase: 'downloaded' })
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('starts the wait over after the clock is set back', async () => {
    vi.useFakeTimers()
    try {
      let receivedAt: number | null = null
      const { client, service, tokens } = watchedService({ downloadReceivedAt: () => receivedAt })
      client.downloadUpdate.mockImplementationOnce((token) => {
        client.emit('download-progress', progress(10))
        return stalledFullDownload(client, token)
      })
      client.downloadUpdate.mockImplementationOnce(async () => {
        client.emit('update-downloaded', updateInfo())
      })

      const downloading = service.download()
      await vi.advanceTimersByTimeAsync(4 * updateDownloadWatchMs)
      receivedAt = Date.now()
      // 对时把时钟往回拨了一小时：拨之前记下的时间都比现在晚，不能让它一小时里都不算停住。
      vi.setSystemTime(Date.now() - 60 * 60_000)
      await vi.advanceTimersByTimeAsync(updateDownloadStallMs - updateDownloadWatchMs)
      expect(tokens[0]?.cancelled).toBe(false)

      await vi.advanceTimersByTimeAsync(2 * updateDownloadWatchMs)
      expect(tokens[0]?.cancelled).toBe(true)
      await expect(downloading).resolves.toMatchObject({ phase: 'downloaded' })
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops watching once an error ends the download', async () => {
    vi.useFakeTimers()
    try {
      const { client, service, tokens, stalls } = watchedService()
      client.downloadUpdate.mockImplementationOnce(async () => {
        const failure = new Error('Cannot download "https://example.invalid/app.exe", status 404: Not Found')
        client.emit('error', failure)
        throw failure
      })

      await expect(service.download()).resolves.toMatchObject({ phase: 'error', failedStep: 'download' })
      await vi.advanceTimersByTimeAsync(2 * updateDownloadStallMs)
      expect(tokens[0]?.cancelled).toBe(false)
      expect(stalls).toEqual([])
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('gives up on a stalled download it has no way to stop', async () => {
    vi.useFakeTimers()
    try {
      const { client, service, stalls } = watchedService({
        createDownloadCancellation: undefined,
        abortDownloadRequests: undefined,
      })
      client.downloadUpdate.mockImplementationOnce(() => new Promise<void>(() => undefined))

      const downloading = service.download()
      await vi.advanceTimersByTimeAsync(updateDownloadStallMs + updateDownloadWatchMs + updateDownloadCancelWaitMs)
      await expect(downloading).resolves.toMatchObject({
        phase: 'error',
        failedStep: 'download',
        error: { code: 'UPDATE_DOWNLOAD_STALLED' },
      })
      expect(client.downloadUpdate).toHaveBeenCalledWith()
      expect(stalls.map(({ retrying, unsettled }) => ({ retrying, unsettled }))).toEqual([
        { retrying: false, unsettled: true },
      ])
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not flash the error electron-updater raises for a request the watchdog failed', async () => {
    vi.useFakeTimers()
    try {
      const download = heldDownload()
      let onAbort: (reason: Error) => void = () => undefined
      const { client, service, stalls, phases } = watchedService({
        createDownloadCancellation: undefined,
        abortDownloadRequests: (reason) => onAbort(reason),
      })
      // 没有令牌时，electron-updater 把掐断请求的那个错误当成下载出错发出来。
      onAbort = (reason) => {
        client.emit('error', reason)
        download.reject(reason)
      }
      client.downloadUpdate.mockImplementationOnce(() => download.promise)
      client.downloadUpdate.mockImplementationOnce(async () => {
        client.emit('update-downloaded', updateInfo())
      })

      const downloading = service.download()
      await vi.advanceTimersByTimeAsync(updateDownloadStallMs + updateDownloadWatchMs)
      await expect(downloading).resolves.toMatchObject({ phase: 'downloaded', error: null })
      expect(phases).not.toContain('error')
      expect(stalls.map(({ retrying, unsettled }) => ({ retrying, unsettled }))).toEqual([
        { retrying: true, unsettled: false },
      ])
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops the speed and remaining time of a download that stopped receiving data', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(0)
      const { client, service } = watchedService()
      let finish: () => void = () => undefined
      client.downloadUpdate.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve }))

      const downloading = service.download()
      await vi.advanceTimersByTimeAsync(0)
      client.emit('download-progress', progress(0))
      for (let second = 1; second <= 4; second += 1) {
        await vi.advanceTimersByTimeAsync(1_000)
        client.emit('download-progress', progress(second * 2))
      }
      expect(service.getState().progress).toMatchObject({ averageBytesPerSecond: 2_000_000, secondsRemaining: 46 })

      await vi.advanceTimersByTimeAsync(6_000)
      expect(service.getState().progress).toMatchObject({ transferred: 8_000_000, averageBytesPerSecond: 800_000, secondsRemaining: 115 })
      await vi.advanceTimersByTimeAsync(updateDownloadWatchMs)
      expect(service.getState()).toMatchObject({
        phase: 'downloading',
        progress: { transferred: 8_000_000, total, averageBytesPerSecond: null, secondsRemaining: null },
      })

      client.emit('update-downloaded', updateInfo())
      finish()
      await expect(downloading).resolves.toMatchObject({ phase: 'downloaded' })
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops watching once the service is disposed', async () => {
    vi.useFakeTimers()
    try {
      const { client, service, tokens } = watchedService()
      client.downloadUpdate.mockImplementationOnce((token) => stalledFullDownload(client, token))
      void service.download()
      await vi.advanceTimersByTimeAsync(updateDownloadWatchMs)
      service.dispose()
      await vi.advanceTimersByTimeAsync(2 * updateDownloadStallMs)
      expect(tokens[0]?.cancelled).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('stalled update checks', () => {
  // electron-updater 6.8.9 的 checkForUpdates（AppUpdater.js）：上一次检查没收场时再调，交回来的
  // 是同一个 Promise；出错时先丢掉记着的那一次、发 error 事件，再让检查失败。宿主掐断请求时，
  // 那次检查以掐断用的那个错误失败。这里的检查默认一直等不到回话。
  function hangingCheckService(runtime: Partial<UpdaterRuntime> = {}) {
    const client = new FakeUpdater()
    let requests = 0
    let inFlight: { promise: Promise<unknown>; resolve(): void; reject(error: unknown): void } | null = null
    client.checkForUpdates.mockImplementation(() => {
      if (inFlight) return inFlight.promise
      requests += 1
      let resolve: () => void = () => undefined
      let reject: (error: unknown) => void = () => undefined
      const promise = new Promise<void>((settle, fail) => {
        resolve = settle
        reject = fail
      }).then(() => {
        inFlight = null
      }, (error: unknown) => {
        inFlight = null
        client.emit('error', error)
        throw error
      })
      inFlight = { promise, resolve: () => resolve(), reject: (error) => reject(error) }
      return promise
    })
    const aborts: Error[] = []
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      abortDownloadRequests: (reason) => {
        aborts.push(reason)
        inFlight?.reject(reason)
      },
      ...runtime,
    })
    const errors: Array<string | undefined> = []
    service.subscribe((state) => {
      if (state.phase === 'error') errors.push(state.error?.code)
    })
    // 那头终于回话了：electron-updater 先发结果事件，再让检查收场。
    function answer(version = '1.0.0') {
      client.emit(version === '1.0.0' ? 'update-not-available' : 'update-available', updateInfo(version))
      inFlight?.resolve()
    }
    return { client, service, aborts, errors, answer, requests: () => requests }
  }

  it('stops a check that hears nothing back and reports a timeout instead of checking forever', async () => {
    vi.useFakeTimers()
    try {
      const f = hangingCheckService()
      const checking = f.service.check({ manual: true })
      await vi.advanceTimersByTimeAsync(updateCheckStallMs - updateDownloadWatchMs)
      expect(f.service.getState().phase).toBe('checking')
      expect(f.aborts).toEqual([])

      await vi.advanceTimersByTimeAsync(2 * updateDownloadWatchMs)
      await expect(checking).resolves.toMatchObject({
        phase: 'error',
        failedStep: 'check',
        progress: null,
        error: { code: 'UPDATE_CHECK_STALLED', message: updateNetworkFailureMessages.timeout },
      })
      expect(f.aborts.map((reason) => reason.message)).toEqual(['update check stalled'])
      // electron-updater 为掐断的请求发的 error 不能先闪一下别的话。
      expect(f.errors).toEqual(['UPDATE_CHECK_STALLED'])

      // electron-updater 不再记着挂住的那一次：再查就重新发请求。
      const again = f.service.check({ manual: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(f.requests()).toBe(2)
      f.answer()
      await expect(again).resolves.toMatchObject({ phase: 'not-available', error: null })
      f.service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps waiting on a slow check while the host still sees bytes arriving', async () => {
    vi.useFakeTimers()
    try {
      let receivedAt: number | null = null
      const f = hangingCheckService({ downloadReceivedAt: () => receivedAt })
      const checking = f.service.check()
      for (let elapsed = 0; elapsed < 3 * updateCheckStallMs; elapsed += 20_000) {
        await vi.advanceTimersByTimeAsync(20_000)
        receivedAt = Date.now()
      }
      expect(f.service.getState().phase).toBe('checking')
      expect(f.aborts).toEqual([])

      f.answer('1.1.0')
      await expect(checking).resolves.toMatchObject({ phase: 'available', availableVersion: '1.1.0' })
      f.service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the startup message when it stops the startup check, and the scheduled check asks again', async () => {
    vi.useFakeTimers()
    try {
      const f = hangingCheckService({ startupCheckTimeoutMs: 8_000 })
      const startup = f.service.startup()
      await vi.advanceTimersByTimeAsync(8_000)
      await expect(startup).resolves.toMatchObject({ phase: 'error', error: { code: 'STARTUP_UPDATE_TIMEOUT' } })

      await vi.advanceTimersByTimeAsync(updateCheckStallMs)
      expect(f.aborts).toHaveLength(1)
      expect(f.service.getState()).toMatchObject({
        phase: 'error',
        failedStep: 'check',
        error: {
          code: 'STARTUP_UPDATE_TIMEOUT',
          message: '网络较慢，本次未能完成新版本检查。星芒将在后台继续检查，不影响当前使用。',
        },
      })
      expect(f.errors).toEqual(['STARTUP_UPDATE_TIMEOUT'])

      // 「在后台接着查」：三小时那次真的重新发请求，找到了就下载。
      f.client.downloadUpdate.mockImplementationOnce(async () => {
        f.client.emit('update-downloaded', updateInfo('1.1.0'))
      })
      const scheduled = f.service.scheduledCheck()
      await vi.advanceTimersByTimeAsync(0)
      expect(f.requests()).toBe(2)
      f.answer('1.1.0')
      await expect(scheduled).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0', error: null })
      f.service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('fails a retry that joined the hung startup check together with it, then asks afresh', async () => {
    vi.useFakeTimers()
    try {
      const f = hangingCheckService({ startupCheckTimeoutMs: 8_000 })
      void f.service.startup()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(f.service.getState().error?.code).toBe('STARTUP_UPDATE_TIMEOUT')

      // 「必须更新」那道门里点「重试」：electron-updater 交回来的还是挂住的那一次。
      const retry = f.service.check({ manual: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(f.service.getState().phase).toBe('checking')
      expect(f.client.checkForUpdates).toHaveBeenCalledTimes(2)
      expect(f.requests()).toBe(1)

      await vi.advanceTimersByTimeAsync(updateCheckStallMs - 20_000 + updateDownloadWatchMs)
      await expect(retry).resolves.toMatchObject({
        phase: 'error',
        failedStep: 'check',
        error: { code: 'UPDATE_CHECK_STALLED', message: updateNetworkFailureMessages.timeout },
      })
      expect(f.aborts).toHaveLength(1)

      const again = f.service.check({ manual: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(f.requests()).toBe(2)
      f.answer()
      await expect(again).resolves.toMatchObject({ phase: 'not-available', error: null })
      f.service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('lets a retry that joined the hung startup check end on the same watchdog', async () => {
    vi.useFakeTimers()
    try {
      // 宿主掐不到请求时看门狗还要再等 updateDownloadCancelWaitMs。接回同一次的「重试」跟着开机那次
      // 的看门狗一起收场，不另起一个从头再等 45 秒。
      const f = hangingCheckService({ startupCheckTimeoutMs: 8_000, abortDownloadRequests: undefined })
      void f.service.startup()
      await vi.advanceTimersByTimeAsync(20_000)
      let settled = false
      const retry = f.service.check({ manual: true })
      void retry.then(() => { settled = true })

      await vi.advanceTimersByTimeAsync(updateCheckStallMs - 20_000 + updateDownloadWatchMs + updateDownloadCancelWaitMs)
      expect(settled).toBe(true)
      await expect(retry).resolves.toMatchObject({
        phase: 'error',
        error: { code: 'UPDATE_CHECK_STALLED', message: updateNetworkFailureMessages.timeout },
      })
      f.service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('leaves the stopped startup check silent while a later check is still on its way', async () => {
    vi.useFakeTimers()
    try {
      let statusReads = 0
      let releaseStatus: () => void = () => undefined
      const f = hangingCheckService({
        startupCheckTimeoutMs: 8_000,
        // 开机那次照常读完服务状态文件；后来那次读的时候网络还卡着。
        refreshServiceStatus: () => {
          statusReads += 1
          if (statusReads === 1) return Promise.resolve(null)
          return new Promise<null>((resolve) => { releaseStatus = () => resolve(null) })
        },
      })
      void f.service.startup()
      await vi.advanceTimersByTimeAsync(updateCheckStallMs - 3_000)
      expect(f.service.getState().error?.code).toBe('STARTUP_UPDATE_TIMEOUT')

      const retry = f.service.check({ manual: true })
      await vi.advanceTimersByTimeAsync(updateDownloadWatchMs)
      // 开机那次在这时被掐断：后来那次还没发请求，等它自己的结果，不先闪一句「检查更新失败」。
      expect(f.aborts).toHaveLength(1)
      expect(f.service.getState().phase).toBe('checking')
      expect(f.errors).toEqual(['STARTUP_UPDATE_TIMEOUT'])

      releaseStatus()
      await vi.advanceTimersByTimeAsync(0)
      expect(f.requests()).toBe(2)
      f.answer()
      await expect(retry).resolves.toMatchObject({ phase: 'not-available', error: null })
      expect(f.errors).toEqual(['STARTUP_UPDATE_TIMEOUT'])
      f.service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('watches the check it retries off the proxy as well', async () => {
    vi.useFakeTimers()
    try {
      const order: string[] = []
      const f = hangingCheckService({
        retryWithoutProxy: async () => { order.push('direct') },
        restoreProxy: async () => { order.push('restore') },
      })
      f.client.checkForUpdates.mockImplementationOnce(async () => { throw proxyConnectionError() })
      const checking = f.service.check()
      await vi.advanceTimersByTimeAsync(updateCheckStallMs + updateDownloadWatchMs)
      await expect(checking).resolves.toMatchObject({
        phase: 'error',
        failedStep: 'check',
        error: { code: 'UPDATE_CHECK_STALLED', message: updateNetworkFailureMessages.timeout },
      })
      expect(order).toEqual(['direct', 'restore'])
      expect(f.aborts).toHaveLength(1)
      f.service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('gives up on a stalled check it has no way to stop', async () => {
    vi.useFakeTimers()
    try {
      const f = hangingCheckService({ abortDownloadRequests: undefined })
      const checking = f.service.check()
      await vi.advanceTimersByTimeAsync(updateCheckStallMs + updateDownloadWatchMs)
      expect(f.service.getState().phase).toBe('checking')

      await vi.advanceTimersByTimeAsync(updateDownloadCancelWaitMs)
      await expect(checking).resolves.toMatchObject({
        phase: 'error',
        failedStep: 'check',
        error: { code: 'UPDATE_CHECK_STALLED', message: updateNetworkFailureMessages.timeout },
      })
      f.service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('takes the answer of a check that finishes just as it is stopped', async () => {
    vi.useFakeTimers()
    try {
      let onAbort: () => void = () => undefined
      const f = hangingCheckService({ abortDownloadRequests: () => onAbort() })
      onAbort = () => f.answer('1.1.0')
      const checking = f.service.check()
      await vi.advanceTimersByTimeAsync(updateCheckStallMs + updateDownloadWatchMs)
      await expect(checking).resolves.toMatchObject({ phase: 'available', availableVersion: '1.1.0', error: null })
      expect(f.errors).toEqual([])
      f.service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('starts the wait over after the machine sleeps', async () => {
    vi.useFakeTimers()
    try {
      const f = hangingCheckService()
      void f.service.check()
      await vi.advanceTimersByTimeAsync(4 * updateDownloadWatchMs)
      // 睡了一小时：醒来那一拍不算已经挂了一小时。
      vi.setSystemTime(Date.now() + 60 * 60_000)
      await vi.advanceTimersByTimeAsync(updateCheckStallMs - updateDownloadWatchMs)
      expect(f.aborts).toEqual([])

      await vi.advanceTimersByTimeAsync(2 * updateDownloadWatchMs)
      expect(f.aborts).toHaveLength(1)
      expect(f.service.getState().error?.code).toBe('UPDATE_CHECK_STALLED')
      f.service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops watching a check once the service is disposed', async () => {
    vi.useFakeTimers()
    try {
      const f = hangingCheckService()
      void f.service.check()
      await vi.advanceTimersByTimeAsync(updateDownloadWatchMs)
      f.service.dispose()
      await vi.advanceTimersByTimeAsync(2 * updateCheckStallMs)
      expect(f.aborts).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('launch install notice', () => {
  const notice = { version: '1.1.0', title: '星芒AI即将更新', body: '几秒后开始安装', installAt: 5_000 }

  it('carries the notice only while that version waits downloaded', () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true })
    service.setLaunchInstallNotice(notice)
    expect(service.getState().launchInstallNotice).toBeNull()

    client.emit('update-downloaded', updateInfo('1.1.0'))
    service.setLaunchInstallNotice({ ...notice, version: '1.2.0' })
    expect(service.getState().launchInstallNotice).toBeNull()
    service.setLaunchInstallNotice(notice)
    expect(service.getState().launchInstallNotice).toEqual(notice)
    service.setLaunchInstallNotice(null)
    expect(service.getState().launchInstallNotice).toBeNull()
    service.dispose()
  })

  it('drops the notice when the installer fails to start', async () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      unsignedChannel: true,
      prepareInstallQuit: () => Promise.reject(new Error('窗口已关闭，无法安装更新')),
      installQuitAborted: vi.fn(),
    })
    client.emit('update-downloaded', updateInfo('1.1.0'))
    service.setLaunchInstallNotice(notice)
    service.install()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(service.getState()).toMatchObject({ phase: 'downloaded', failedStep: 'install', launchInstallNotice: null })
    service.dispose()
  })

  it('drops the notice when a new check moves the phase away from downloaded', () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true })
    client.emit('update-downloaded', updateInfo('1.1.0'))
    service.setLaunchInstallNotice(notice)
    client.emit('checking-for-update')
    expect(service.getState().launchInstallNotice).toBeNull()
    service.dispose()
  })
})

describe('Windows account outside the administrators group', () => {
  it('leaves the field out until the host finds a standard account, then keeps it across checks', () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true })
    const seen: Array<boolean | undefined> = []
    service.subscribe((state) => { seen.push(state.installNeedsAdminPassword) })
    expect('installNeedsAdminPassword' in service.getState()).toBe(false)
    service.setInstallNeedsAdminPassword(false)
    expect(seen).toEqual([])

    service.setInstallNeedsAdminPassword(true)
    service.setInstallNeedsAdminPassword(true)
    expect(seen).toEqual([true])
    client.emit('checking-for-update')
    client.emit('update-downloaded', updateInfo('1.1.0'))
    expect(service.getState()).toMatchObject({ phase: 'downloaded', installNeedsAdminPassword: true })
    service.dispose()
  })
})

describe('Mac that installs while idle', () => {
  it('leaves the field out until the host says so, then keeps it across checks', () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true })
    const seen: Array<boolean | undefined> = []
    service.subscribe((state) => { seen.push(state.idleInstall) })
    expect('idleInstall' in service.getState()).toBe(false)
    service.setIdleInstall(false)
    expect(seen).toEqual([])

    service.setIdleInstall(true)
    service.setIdleInstall(true)
    expect(seen).toEqual([true])
    client.emit('checking-for-update')
    client.emit('update-downloaded', updateInfo('1.1.0'))
    expect(service.getState()).toMatchObject({ phase: 'downloaded', idleInstall: true })
    service.dispose()
  })
})

describe('system installer channel (Linux .deb)', () => {
  const debFile = '/home/tester/.cache/xingmang-ai-manager-updater/pending/XingMang-AI-Manager-1.1.0-linux-amd64.deb'
  const debInfo = (version = '1.1.0') => ({
    ...updateInfo(version),
    files: [{ url: `XingMang-AI-Manager-${version}-linux-amd64.deb`, sha512: 'deb-digest', size: 42 }],
    downloadedFile: debFile,
  })
  const linuxRuntime = (overrides: Record<string, unknown> = {}) => ({
    currentVersion: '1.0.0',
    isPackaged: true,
    platform: 'linux' as NodeJS.Platform,
    installMethod: 'system-installer' as const,
    verifyPackageDigest: vi.fn(async () => true),
    ...overrides,
  })

  it('keeps the Windows and macOS snapshot free of the install method', () => {
    const service = createUpdaterService(new FakeUpdater(), { currentVersion: '1.0.0', isPackaged: true })
    expect(Object.keys(service.getState())).not.toContain('installMethod')
    service.dispose()
  })

  it('disables an install electron-updater cannot update instead of checking forever', async () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, platform: 'linux', installMethod: 'manual' })
    expect(service.getState()).toMatchObject({ phase: 'disabled', installMethod: 'manual', development: false })
    await expect(service.startup()).resolves.toMatchObject({ phase: 'disabled' })
    await expect(service.check()).rejects.toThrow()
    expect(client.checkForUpdates).not.toHaveBeenCalled()
    service.setServiceStatus({ maintenance: { message: '维护中' }, minimumVersion: '9.9.9' })
    expect(service.getState()).toMatchObject({ requiredVersion: null, serviceMaintenance: { message: '维护中' } })
    service.dispose()
  })

  it('leaves checking when electron-updater resolves null without a single event', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockImplementation(async () => null)
    const service = createUpdaterService(client, linuxRuntime())
    await service.check()
    expect(service.getState()).toMatchObject({ phase: 'error', failedStep: 'check', error: { code: 'UPDATE_INACTIVE' } })
    expect(service.getState().error?.message).toBe('本机的星芒无法自动更新。请前往下载页下载新版本安装包，安装后打开即可；如需协助，请联系客服。')
    // 1.0 没有下载页可去，跟别的更新话一样联系客服。
    setPageNamesUi('1.0')
    try {
      await service.check()
      expect(service.getState().error?.message).toBe('本机的星芒无法自动更新。请联系客服获取新版本安装包，安装后打开即可。')
    } finally {
      setPageNamesUi('classic')
    }
    // The next check is not swallowed by a stuck 'checking' phase.
    await service.check()
    expect(client.checkForUpdates).toHaveBeenCalledTimes(3)
    service.dispose()
  })

  it('gates a Linux machine only once an install that satisfies the minimum is on offer', () => {
    const gate = (availableVersion: string | null, rollback = false, installMethod: 'system-installer' | null = 'system-installer') =>
      resolveGatedRequiredVersion({ minimumRequired: '1.2.0', installMethod, availableVersion, rollback })
    expect(gate(null)).toBeNull()
    expect(gate('1.1.0')).toBeNull()
    expect(gate('1.2.0')).toBe('1.2.0')
    expect(gate('1.3.0')).toBe('1.2.0')
    expect(gate('1.3.0', true)).toBeNull()
    expect(gate('nightly')).toBeNull()
    // Windows and macOS keep gating on the minimum alone.
    expect(gate(null, false, null)).toBe('1.2.0')
    expect(resolveGatedRequiredVersion({ minimumRequired: null, installMethod: 'system-installer', availableVersion: '1.3.0', rollback: false })).toBeNull()
  })

  it('does not lock Linux customers out while the feed has no Linux package', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockImplementation(async () => {
      const error = Object.assign(new Error('Cannot find latest-linux.yml in the latest release artifacts'), { code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' })
      client.emit('error', error)
      throw error
    })
    const service = createUpdaterService(client, linuxRuntime())
    service.setServiceStatus({ maintenance: null, minimumVersion: '1.2.0' })
    await vi.waitFor(() => expect(client.checkForUpdates).toHaveBeenCalled())
    await vi.waitFor(() => expect(service.getState().phase).toBe('error'))
    expect(service.getState().requiredVersion).toBeNull()

    client.checkForUpdates.mockImplementationOnce(async () => {
      client.emit('update-available', debInfo('1.2.0'))
    })
    await service.check()
    expect(service.getState()).toMatchObject({ phase: 'available', availableVersion: '1.2.0', requiredVersion: '1.2.0' })
    service.dispose()
  })

  it('keeps the Windows gate up even before any package is offered', async () => {
    const client = new FakeUpdater()
    client.checkForUpdates.mockImplementation(() => new Promise(() => undefined))
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, platform: 'win32' })
    service.setServiceStatus({ maintenance: null, minimumVersion: '1.2.0' })
    expect(service.getState()).toMatchObject({ phase: 'checking', requiredVersion: '1.2.0' })
    service.dispose()
  })

  it('still lets a Linux machine below the minimum past a staged rollout before its gate is up', async () => {
    const client = new FakeUpdater()
    client.isUserWithinRollout = async (info: { stagingPercentage?: number }) => (info.stagingPercentage ?? 100) >= 50
    const status = { maintenance: null, rollout: { version: '1.2.0', percent: 0 }, minimumVersion: '1.2.0' }
    const service = createUpdaterService(client, linuxRuntime({ refreshServiceStatus: async () => status }))
    const offered: boolean[] = []
    client.checkForUpdates.mockImplementation(async () => {
      offered.push(await client.isUserWithinRollout!(updateInfo('1.2.0')))
      client.emit('update-not-available', updateInfo('1.0.0'))
    })
    await service.check()
    expect(offered).toEqual([true])
    expect(service.getState().requiredVersion).toBeNull()
    service.dispose()
  })

  it('hands the verified package to the system installer, then quits, and never runs electron-updater install', async () => {
    const client = new FakeUpdater()
    const openSystemInstaller = vi.fn(async (_updatePackage: { path: string; sha512: string; version: string }) => undefined)
    const quitAfterSystemInstaller = vi.fn()
    const prepareInstallQuit = vi.fn(async () => undefined)
    const runtime = linuxRuntime({ openSystemInstaller, quitAfterSystemInstaller, prepareInstallQuit })
    const service = createUpdaterService(client, runtime)
    client.emit('update-downloaded', debInfo())
    await vi.waitFor(() => expect(service.getState().phase).toBe('downloaded'))
    expect(runtime.verifyPackageDigest).toHaveBeenCalledWith(debFile, 'deb-digest')

    expect(service.install()).toEqual({ accepted: true })
    await vi.waitFor(() => expect(quitAfterSystemInstaller).toHaveBeenCalledOnce())
    expect(prepareInstallQuit).toHaveBeenCalledOnce()
    // The host re-verifies whatever copy it hands over against the digest the
    // publisher signed, so it gets that digest along with the path (S1).
    expect(openSystemInstaller).toHaveBeenCalledWith({ path: debFile, sha512: 'deb-digest', version: '1.1.0', canLaunch: expect.any(Function) })
    expect(client.quitAndInstall).not.toHaveBeenCalled()
    expect(client.autoInstallOnAppQuit).toBe(false)
    service.dispose()
  })

  it('ignores a late system installer callback from the previous attempt', async () => {
    const client = new FakeUpdater()
    const quitAfterSystemInstaller = vi.fn()
    const installQuitAborted = vi.fn()
    const finish: Array<() => void> = []
    const openSystemInstaller = () => new Promise<void>((resolve) => { finish.push(resolve) })
    const service = createUpdaterService(client, linuxRuntime({ openSystemInstaller, quitAfterSystemInstaller, installQuitAborted }))
    try {
      client.emit('update-downloaded', debInfo())
      await vi.waitFor(() => expect(service.getState().phase).toBe('downloaded'))
      service.install()
      client.emit('error', new Error('first install failed'))
      service.install()

      finish[0]()
      await Promise.resolve()
      expect(quitAfterSystemInstaller).not.toHaveBeenCalled()
      expect(installQuitAborted).toHaveBeenCalledOnce()
      finish[1]()
      await vi.waitFor(() => expect(quitAfterSystemInstaller).toHaveBeenCalledOnce())
    } finally {
      service.dispose()
    }
  })

  it('opens the installer before returning when the host is already quitting', () => {
    const client = new FakeUpdater()
    const openSystemInstaller = vi.fn(() => new Promise<void>(() => undefined))
    const service = createUpdaterService(client, linuxRuntime({ openSystemInstaller, prepareInstallQuit: () => undefined }))
    client.emit('update-downloaded', debInfo())
    return vi.waitFor(() => expect(service.getState().phase).toBe('downloaded')).then(() => {
      service.install()
      expect(openSystemInstaller).toHaveBeenCalledOnce()
      service.dispose()
    })
  })

  it('stays open and keeps the package for a retry when the installer cannot be opened', async () => {
    const client = new FakeUpdater()
    const quitAfterSystemInstaller = vi.fn()
    const installQuitAborted = vi.fn()
    const openSystemInstaller = vi.fn(async (_updatePackage: { path: string }): Promise<void> => {
      throw Object.assign(new Error('无法打开本机的安装程序。请点击「重新安装」重试；如仍无法解决，请联系客服。'), { code: 'UPDATE_SYSTEM_INSTALLER_FAILED' })
    })
    const service = createUpdaterService(client, linuxRuntime({ openSystemInstaller, quitAfterSystemInstaller, installQuitAborted, prepareInstallQuit: async () => undefined }))
    client.emit('update-downloaded', debInfo())
    await vi.waitFor(() => expect(service.getState().phase).toBe('downloaded'))
    service.install()
    await vi.waitFor(() => expect(service.getState().failedStep).toBe('install'))
    expect(service.getState()).toMatchObject({
      phase: 'downloaded',
      error: { code: 'UPDATE_SYSTEM_INSTALLER_FAILED', message: '无法打开本机的安装程序。请点击「重新安装」重试；如仍无法解决，请联系客服。' },
    })
    expect(installQuitAborted).toHaveBeenCalledOnce()
    expect(quitAfterSystemInstaller).not.toHaveBeenCalled()

    openSystemInstaller.mockImplementationOnce(async () => undefined)
    service.install()
    await vi.waitFor(() => expect(quitAfterSystemInstaller).toHaveBeenCalledOnce())
    service.dispose()
  })

  it('sends a vanished package back to the download step', async () => {
    const client = new FakeUpdater()
    const installQuitAborted = vi.fn()
    const openSystemInstaller = vi.fn(async () => {
      throw Object.assign(new Error('gone'), { code: 'UPDATE_PACKAGE_PATH_MISSING' })
    })
    const service = createUpdaterService(client, linuxRuntime({ openSystemInstaller, installQuitAborted }))
    client.emit('update-downloaded', debInfo())
    await vi.waitFor(() => expect(service.getState().phase).toBe('downloaded'))
    service.install()
    await vi.waitFor(() => expect(service.getState().phase).toBe('error'))
    expect(service.getState()).toMatchObject({ failedStep: 'download', error: { code: 'UPDATE_PACKAGE_PATH_MISSING' } })
    expect(installQuitAborted).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('sends a package that changed before the handoff back to the download step', async () => {
    const client = new FakeUpdater()
    const installQuitAborted = vi.fn()
    const quitAfterSystemInstaller = vi.fn()
    const openSystemInstaller = vi.fn(async () => {
      throw Object.assign(new Error('changed'), { code: 'UPDATE_PACKAGE_CHANGED', detail: '交出去之前复核时安装包与签过名的 SHA-512 不一致' })
    })
    const service = createUpdaterService(client, linuxRuntime({ openSystemInstaller, installQuitAborted, quitAfterSystemInstaller }))
    client.emit('update-downloaded', debInfo())
    await vi.waitFor(() => expect(service.getState().phase).toBe('downloaded'))
    service.install()
    await vi.waitFor(() => expect(service.getState().phase).toBe('error'))
    expect(service.getState()).toMatchObject({
      failedStep: 'download',
      error: { code: 'UPDATE_PACKAGE_CHANGED', message: updatePackageChangedMessage, detail: '交出去之前复核时安装包与签过名的 SHA-512 不一致' },
    })
    expect(installQuitAborted).toHaveBeenCalledOnce()
    expect(quitAfterSystemInstaller).not.toHaveBeenCalled()
    // The package that failed the check is gone from the updater's hands: no retry installs it.
    expect(() => service.install()).toThrow()
    expect(openSystemInstaller).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('never hands over a package that was not verified', async () => {
    const client = new FakeUpdater()
    const openSystemInstaller = vi.fn(async () => undefined)
    const service = createUpdaterService(client, linuxRuntime({ verifyPackageDigest: undefined, openSystemInstaller }))
    client.emit('update-downloaded', debInfo())
    expect(service.getState().phase).toBe('downloaded')
    expect(() => service.install()).toThrow()
    expect(openSystemInstaller).not.toHaveBeenCalled()
    expect(service.getState()).toMatchObject({ phase: 'error', failedStep: 'download' })
    service.dispose()
  })

  it('reports a quit that never happens after the installer window opened', async () => {
    vi.useFakeTimers()
    try {
      const client = new FakeUpdater()
      const service = createUpdaterService(client, linuxRuntime({
        openSystemInstaller: async () => undefined,
        quitAfterSystemInstaller: () => undefined,
        installLaunchTimeoutMs: 1_000,
      }))
      client.emit('update-downloaded', debInfo())
      await vi.waitFor(() => expect(service.getState().phase).toBe('downloaded'))
      service.install()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(service.getState()).toMatchObject({
        phase: 'downloaded',
        failedStep: 'install',
        error: { code: 'UPDATE_INSTALL_LAUNCH_TIMEOUT' },
      })
      expect(service.getState().error?.message).toBe(systemInstallerNotQuitMessage)
      // It may be the system installer or the terminal fallback (S1): the
      // wording must not name a button only one of them has.
      expect(systemInstallerNotQuitMessage).not.toContain('点击「安装」')
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('downloaded package publisher signature', () => {
  const downloadedFile = 'C:\\Users\\tester\\AppData\\Local\\xingmang-updater\\XingMang-AI-Manager-1.1.0-Setup.exe'
  const entry = { url: 'XingMang-AI-Manager-1.1.0-Setup.exe', sha512: 'manifest-digest', size: 42 }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const pinned = [publicKey.export({ format: 'der', type: 'spki' }).toString('base64')]
  const verifyPackageSignature = (version: string, target: Readonly<Record<string, unknown>>) =>
    verifyUpdateEntrySignature(version, target, 'xm', pinned)

  function signedEntry(version = '1.1.0', target: { url: string, sha512: string } = entry, site: 'xm' | 'api' = 'xm'): Record<string, unknown> {
    const payload = buildUpdateSiteSignaturePayload(site, version, target) ?? ''
    return { ...entry, ...target, [UPDATE_SITE_SIGNATURE_FIELD]: sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64') }
  }

  function downloaded(files: Record<string, unknown>[]) {
    return { ...updateInfo(), files, downloadedFile }
  }

  function service(client: FakeUpdater, digestMatches = true) {
    return createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      platform: 'win32',
      verifyPackageDigest: async () => digestMatches,
      verifyPackageSignature,
    })
  }

  it('accepts a package whose manifest entry the publisher signed', async () => {
    const client = new FakeUpdater()
    const updater = service(client)
    client.emit('update-downloaded', downloaded([signedEntry()]))
    await vi.waitFor(() => expect(updater.getState().phase).toBe('downloaded'))
    updater.dispose()
  })

  it('refuses an unsigned manifest instead of letting it through', async () => {
    const client = new FakeUpdater()
    const updater = service(client)
    client.emit('update-downloaded', downloaded([{ ...entry }]))
    await vi.waitFor(() => expect(updater.getState().phase).toBe('error'))
    expect(updater.getState()).toMatchObject({ failedStep: 'download', error: { code: 'UPDATE_SIGNATURE_MISSING' } })
    expect(() => updater.install()).toThrow('尚未下载')
    updater.dispose()
  })

  it('refuses a signature made for another package or version', async () => {
    const client = new FakeUpdater()
    const updater = service(client)
    client.emit('update-downloaded', downloaded([signedEntry('1.0.5')]))
    await vi.waitFor(() => expect(updater.getState().phase).toBe('error'))
    expect(updater.getState().error).toMatchObject({ code: 'UPDATE_SIGNATURE_INVALID' })
    updater.dispose()
  })

  it('refuses the other site\'s package even though the publisher signed it', async () => {
    const client = new FakeUpdater()
    const updater = service(client)
    client.emit('update-downloaded', downloaded([signedEntry('1.1.0', entry, 'api')]))
    await vi.waitFor(() => expect(updater.getState().phase).toBe('error'))
    expect(updater.getState()).toMatchObject({ failedStep: 'download', error: { code: 'UPDATE_SIGNATURE_OTHER_SITE' } })
    expect(() => updater.install()).toThrow('尚未下载')
    updater.dispose()
  })

  it('refuses a manifest with no entry for the downloaded file', async () => {
    const client = new FakeUpdater()
    const updater = service(client)
    client.emit('update-downloaded', { ...updateInfo(), files: [], sha512: 'manifest-digest', downloadedFile })
    await vi.waitFor(() => expect(updater.getState().phase).toBe('error'))
    expect(updater.getState().error).toMatchObject({ code: 'UPDATE_SIGNATURE_MISSING' })
    updater.dispose()
  })

  it('never lets a valid signature stand in for a digest mismatch', async () => {
    const client = new FakeUpdater()
    const updater = service(client, false)
    client.emit('update-downloaded', downloaded([signedEntry()]))
    await vi.waitFor(() => expect(updater.getState().phase).toBe('error'))
    expect(updater.getState().error).toMatchObject({ code: 'UPDATE_PACKAGE_DIGEST_MISMATCH' })
    updater.dispose()
  })

  it('refuses a signature check that has no digest check under it', async () => {
    const client = new FakeUpdater()
    const updater = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, verifyPackageSignature })
    client.emit('update-downloaded', downloaded([signedEntry()]))
    await vi.waitFor(() => expect(updater.getState().phase).toBe('error'))
    updater.dispose()
  })

  it.each(['free', 'developer-id'] as const)('keeps signed upgrades and rollbacks on the %s channel for the issuing site', async (kind) => {
    const names = createRequire(path.join(process.cwd(), 'package.json'))('./scripts/macos-artifact-names.cjs')
    const channel = kind === 'free' ? { kind } : { kind, certificateSha1: 'AB'.repeat(20) }
    for (const [currentVersion, version, site] of [
      ['1.0.1', '1.0.2', 'xm'], ['1.0.1', '1.0.0', 'xm'], ['1.0.1', '1.0.2', 'api'],
      ['1.0.0', '0.2.28', 'xm'], ['0.2.28', '1.0.1', 'xm'], ['0.2.28', '1.0.0-rc.1', 'xm'],
    ] as const) {
      const client = new FakeMacUpdater()
      const updater = createUpdaterService(client, {
        currentVersion, isPackaged: true, platform: 'darwin', macRunsArm64: true, readMacSystemVersion: () => '13.4',
        prepareMacUpdateChannel: async () => channel,
        verifyPackageDigest: async () => true, verifyPackageSignature, macInstallHandoff: macInstallHandoffFor(client),
      })
      try {
        const rollback = isOlderVersion(version, currentVersion)
        if (rollback) updater.setServiceStatus({ maintenance: null, badVersions: [currentVersion] })
        const artifactNames = channel.kind === 'free' ? names.releaseArtifactNames : names.developerIdArtifactNames
        const url = artifactNames(version, 'arm64').zip
        const file = signedEntry(version, { url, sha512: 'fixture-digest' }, site)
        const info = {
          ...updateInfo(version), files: [file], path: url, sha512: file.sha512,
          ...(channel.kind === 'developer-id' ? { xingmangDeveloperIdSha1: channel.certificateSha1 } : {}),
        }
        client.checkForUpdates.mockImplementationOnce(async () => { client.emit('update-available', info) })
        expect((await updater.check({ manual: true })).phase).toBe('available')
        client.emit('update-downloaded', { ...info, downloadedFile: '/cache/update.zip' })
        await vi.waitFor(() => expect(updater.getState()).toMatchObject(site === 'xm'
          ? { phase: 'downloaded', rollback }
          : { phase: 'error', error: { code: 'UPDATE_SIGNATURE_OTHER_SITE' } }))
        expect(client.nativeCheckForUpdates).not.toHaveBeenCalled()
      } finally {
        updater.dispose()
      }
    }
  })

  describe('Mac publisher checks before Squirrel', () => {
    let root: string
    let updater: UpdaterService

    afterEach(async () => {
      updater?.dispose()
      if (root) await rm(root, { recursive: true, force: true })
    })

    async function macDownload(arm64: boolean, version = '1.1.0', site: 'xm' | 'api' = 'xm') {
      root = await mkdtemp(path.join(tmpdir(), 'xingmang-mac-update-'))
      const client = new FakeMacUpdater()
      const installQuitAborted = vi.fn()
      const prepareInstallQuit = vi.fn<() => Promise<void> | void>()
      const verifyPackageDigest = vi.fn(verifyUpdatePackageDigest)
      updater = createUpdaterService(client, {
        currentVersion: '1.0.0', isPackaged: true, platform: 'darwin', macRunsArm64: arm64,
        verifyPackageDigest,
        verifyPackageSignature: shouldVerifyUpdateSignature('darwin', false) ? verifyPackageSignature : undefined,
        macInstallHandoff: macInstallHandoffFor(client),
        prepareInstallQuit,
        installQuitAborted,
      })
      function zip(chip: string) {
        const url = `XingMang-AI-Manager-${version}-${chip}.zip`
        const target = { url, sha512: createHash('sha512').update(url).digest('base64') }
        return { ...target, ...signedEntry(version, target, site) }
      }
      const intel = zip('Intel-x64')
      const apple = zip('Apple-Silicon-arm64')
      const [own, other] = arm64 ? [apple, intel] : [intel, apple]
      const file = path.join(root, own.url)
      await writeFile(file, own.url)
      // The other chip is first and owns both legacy fields. Neither determines the file we install.
      const info = { ...updateInfo(version), files: [other, own], path: other.url, sha512: other.sha512 }
      // Listen before the event so even an immediate rejection is observed. Disk I/O has no fixed latency.
      function finishDownload(downloadedFile = file, files = info.files) {
        return new Promise<void>((resolve) => {
          const stop = updater.subscribe(({ phase }) => {
            if (phase !== 'error' && phase !== 'downloaded') return
            stop()
            resolve()
          })
          client.emit('update-downloaded', { ...info, files, downloadedFile })
        })
      }
      function requestInstall() {
        return new Promise<void>((resolve) => {
          client.nativeCheckForUpdates.mockImplementationOnce(() => resolve())
          const stop = updater.subscribe(({ error }) => {
            if (!error) return
            stop()
            resolve()
          })
          updater.install()
        })
      }
      return { client, own, other, info, file, prepareInstallQuit, installQuitAborted, verifyPackageDigest, finishDownload, requestInstall }
    }

    it.each([
      ['missing v2', 'UPDATE_SIGNATURE_MISSING'],
      ['invalid v2', 'UPDATE_SIGNATURE_INVALID'],
      ['other site', 'UPDATE_SIGNATURE_OTHER_SITE'],
      ['changed bytes', 'UPDATE_PACKAGE_DIGEST_MISMATCH'],
    ])('rejects %s without starting the native check', async (reason, code) => {
      const { client, own, file, finishDownload } = await macDownload(true, '1.1.0', reason === 'other site' ? 'api' : 'xm')
      if (reason === 'missing v2') Object.assign(own, { xingmangSignature: 'legacy', [UPDATE_SITE_SIGNATURE_FIELD]: undefined })
      if (reason === 'invalid v2') Object.assign(own, signedEntry('1.2.0', own))
      if (reason === 'changed bytes') await writeFile(file, 'different content')
      await finishDownload()
      expect(updater.getState()).toMatchObject({
        phase: 'error', currentVersion: '1.0.0', failedStep: 'download', error: { code, message: expect.stringMatching(/阻止安装|停止安装/) },
      })
      expect(() => updater.install()).toThrow('尚未下载')
      expect(client.autoInstallOnAppQuit).toBe(false)
      expect(client.nativeCheckForUpdates).not.toHaveBeenCalled()
    })

    it.each([false, true])('keeps only the matching signed zip and still requires native approval (arm64=%s)', async (arm64) => {
      const { client, own, info, finishDownload, requestInstall } = await macDownload(arm64)
      client.emit('update-available', info)
      expect(info).toMatchObject({ files: [own], path: own.url, sha512: own.sha512 })
      await finishDownload()
      expect(updater.getState().phase).toBe('downloaded')
      expect(client.nativeCheckForUpdates).not.toHaveBeenCalled()
      await requestInstall()
      expect(client.nativeCheckForUpdates).toHaveBeenCalledOnce()
      client.nativeUpdater.emit('error', new Error('Code signature at URL file:///app did not pass validation'))
      expect(updater.getState().error?.code).toBe(updateSignatureRejectedCode)
      expect(client.nativeQuitAndInstall).not.toHaveBeenCalled()
    })

    it.each([false, true])('rejects a signed zip for the other chip (arm64=%s)', async (arm64) => {
      const { client, other, finishDownload } = await macDownload(arm64)
      const file = path.join(root, other.url)
      await writeFile(file, other.url)
      await finishDownload(file, [other])
      expect(updater.getState().phase).toBe('error')
      expect(() => updater.install()).toThrow('尚未下载')
      expect(client.nativeCheckForUpdates).not.toHaveBeenCalled()
    })

    it.each(['missing', 'ambiguous'])('stops the download when the Mac zip is %s despite a legacy path', async (reason) => {
      const { client, info, own, other } = await macDownload(true)
      info.files = reason === 'missing' ? [other] : [own, other, own]
      client.emit('update-available', info)
      expect(updater.getState()).toMatchObject({
        phase: 'error', failedStep: 'check', error: { code: 'UPDATE_MAC_PACKAGE_UNAVAILABLE', message: expect.stringContaining('芯片') },
      })
      await expect(updater.download()).rejects.toThrow('没有可下载')
      expect(client.downloadUpdate).not.toHaveBeenCalled()
    })

    it('uses the same manifest entry throughout the asynchronous file check', async () => {
      const { own, finishDownload } = await macDownload(true)
      const checked = finishDownload()
      Object.assign(own, { sha512: 'changed after the event' })
      await checked
      expect(updater.getState().phase).toBe('downloaded')
    })

    it('checks the signed digest again if the zip changes while waiting to restart', async () => {
      const { client, file, installQuitAborted, finishDownload, requestInstall } = await macDownload(false)
      await finishDownload()
      expect(updater.getState().phase).toBe('downloaded')
      await writeFile(file, 'changed after verification')
      await requestInstall()
      expect(updater.getState()).toMatchObject({
        phase: 'error', failedStep: 'download', error: { code: 'UPDATE_PACKAGE_CHANGED' },
      })
      expect(installQuitAborted).toHaveBeenCalledOnce()
      expect(client.nativeCheckForUpdates).not.toHaveBeenCalled()
    })

    it.each([
      { stage: 'prepare', version: '1.1.0', withdrawn: ['1.1.0'] },
      { stage: 'digest', version: '1.1.0', withdrawn: ['1.1.0'] },
      { stage: 'digest', version: '0.2.28', withdrawn: ['1.0.0', '0.2.28'] },
      { stage: 'digest', version: '0.2.28', withdrawn: [] },
    ])('respects the latest Mac release guard for $version at $stage ($withdrawn)', async ({ stage, version, withdrawn }) => {
      const { client, finishDownload, prepareInstallQuit, installQuitAborted, verifyPackageDigest } = await macDownload(true, version)
      if (version === '0.2.28') updater.setServiceStatus({ maintenance: null, badVersions: ['1.0.0'] })
      await finishDownload()
      let resume!: () => void
      const pending = new Promise<void>((resolve) => { resume = resolve })
      if (stage === 'prepare') prepareInstallQuit.mockReturnValueOnce(pending)
      verifyPackageDigest.mockReturnValueOnce(pending.then(() => true))
      expect(updater.install()).toEqual({ accepted: true })
      expect(updater.getState().installHandoffLocked).toBe(true)
      expect(verifyPackageDigest).toHaveBeenCalledTimes(stage === 'prepare' ? 1 : 2)
      updater.setServiceStatus({ maintenance: null, badVersions: withdrawn, updatedAt: '2026-12-02T00:00:00Z' })
      updater.setServiceStatus({ maintenance: null, badVersions: [], updatedAt: '2026-12-01T00:00:00Z' })
      resume()
      await new Promise((resolve) => setImmediate(resolve))
      expect(client.quitAndInstall).not.toHaveBeenCalled()
      expect(client.nativeCheckForUpdates).not.toHaveBeenCalled()
      expect(installQuitAborted).toHaveBeenCalledOnce()
      expect(updater.getState()).toMatchObject({ phase: 'idle', availableVersion: null, rollback: false })
      expect(updater.getState().installHandoffLocked).toBeUndefined()
      expect(() => updater.install()).toThrow('尚未下载')
    })

    it('retires a pending Mac rollback when it no longer applies to this platform', async () => {
      const { client, finishDownload } = await macDownload(false, '0.2.28')
      updater.setServiceStatus({ maintenance: null, badVersions: ['1.0.0'] })
      await finishDownload()
      expect(updater.getState()).toMatchObject({ phase: 'downloaded', rollback: true })
      updater.setServiceStatus({ maintenance: null, badVersions: ['1.0.0'], badVersionPlatforms: { '1.0.0': ['windows'] } })
      expect(updater.getState()).toMatchObject({ phase: 'idle', availableVersion: null, rollback: false })
      expect(() => updater.install()).toThrow('尚未下载')
      expect(client.quitAndInstall).not.toHaveBeenCalled()
    })

    it('keeps the Mac handoff for unrelated or rejected status changes', async () => {
      const { client, finishDownload, verifyPackageDigest, installQuitAborted } = await macDownload(false)
      await finishDownload()
      verifyPackageDigest.mockImplementationOnce(async () => {
        updater.setServiceStatus({ maintenance: null, badVersions: ['1.1.0'], badVersionPlatforms: { '1.1.0': ['windows'] } })
        updater.setServiceStatus({ maintenance: null, badVersions: ['1.1.0'], releaseGuardRejected: 'signature' })
        return true
      })
      updater.install()
      await new Promise((resolve) => setImmediate(resolve))
      expect(client.nativeCheckForUpdates).toHaveBeenCalledOnce()
      expect(installQuitAborted).not.toHaveBeenCalled()
    })

    it('hands a site-signed classic zip to Squirrel when 1.0 is withdrawn', async () => {
      const { client, info, finishDownload, requestInstall } = await macDownload(true, '0.2.28')
      updater.setServiceStatus({ maintenance: null, badVersions: ['1.0.0'], rollout: null })
      client.checkForUpdates.mockImplementationOnce(async () => { client.emit('update-available', info) })
      await expect(updater.check()).resolves.toMatchObject({ phase: 'available', rollback: true })
      expect(client.allowDowngrade).toBe(true)
      await finishDownload()
      expect(updater.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '0.2.28', rollback: true })
      await requestInstall()
      expect(client.nativeCheckForUpdates).toHaveBeenCalledOnce()
      expect(client.nativeQuitAndInstall).not.toHaveBeenCalled()
      client.nativeUpdater.emit('update-downloaded')
      expect(client.nativeQuitAndInstall).toHaveBeenCalledOnce()
    })
  })
})

describe('update approval before system handoff', () => {
  const platforms = ['darwin', 'win32', 'linux'] as const
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
  let service: UpdaterService
  afterEach(() => service.dispose())

  function pause() {
    let resume!: () => void
    const pending = new Promise<void>((resolve) => { resume = resolve })
    return { pending, resume }
  }

  async function setup(platform: typeof platforms[number], version = '1.1.0') {
    const client = new FakeUpdater()
    const prepare = vi.fn<NonNullable<UpdaterRuntime['prepareInstallQuit']>>()
    const abort = vi.fn()
    const quit = vi.fn()
    const digest = vi.fn(async () => true)
    const windows = vi.fn<NonNullable<UpdaterRuntime['windowsInstallHandoff']>>(async () => ({ kind: 'verified' }))
    const linux = vi.fn<NonNullable<UpdaterRuntime['openSystemInstaller']>>(async () => undefined)
    service = createUpdaterService(client, {
      currentVersion: '1.0.0', isPackaged: true, platform,
      verifyPackageSignature: () => ({ ok: true }),
      verifyPackageDigest: digest,
      prepareInstallQuit: prepare,
      installQuitAborted: abort,
      windowsInstallHandoff: windows, quitForInstall: quit,
      installMethod: platform === 'linux' ? 'system-installer' : undefined,
      openSystemInstaller: linux, quitAfterSystemInstaller: quit,
    })
    function download(target: string, sha512 = 'first') {
      client.emit('update-downloaded', {
        ...updateInfo(target), downloadedFile: 'package.zip', files: [{ url: 'package.zip', sha512, size: 42 }],
      })
    }
    if (version === '0.2.28') service.setServiceStatus({ maintenance: null, badVersions: ['1.0.0'] })
    download(version)
    await flush()
    expect(service.getState()).toMatchObject({ phase: 'downloaded', availableVersion: version })
    function expectStopped() {
      expect(client.quitAndInstall).not.toHaveBeenCalled()
      expect(windows).not.toHaveBeenCalled()
      expect(linux).not.toHaveBeenCalled()
      expect(quit).not.toHaveBeenCalled()
      expect(abort).toHaveBeenCalledOnce()
      expect(service.getState().installHandoffLocked).toBeUndefined()
    }
    const handoff = platform === 'darwin' ? client.quitAndInstall : platform === 'win32' ? windows : linux
    return { client, prepare, digest, download, expectStopped, handoff, windows, linux, abort, quit }
  }

  it.each([
    ['ENOENT', 'UPDATE_PACKAGE_PATH_MISSING', '未找到'],
    ['EACCES', 'UPDATE_PACKAGE_CHANGED', '读写权限'],
    ['EBUSY', 'UPDATE_PACKAGE_CHANGED', '被占用'],
  ])('keeps the Mac install blocked and explains %s when rechecking the download', async (code, expectedCode, reason) => {
    const { digest, expectStopped } = await setup('darwin')
    digest.mockRejectedValueOnce(Object.assign(new Error('read failed'), { code }))
    service.install()
    await flush()
    expectStopped()
    const state = service.getState()
    expect(state).toMatchObject({ phase: 'error', failedStep: 'download', error: { code: expectedCode } })
    expect(state.error?.message).toContain(reason)
    expect(state.error?.message).toContain('重新下载')
    expect(state.error?.message).not.toMatch(/清理软件|安全软件|发生变化/)
  })

  it('explains a Mac permission error during the first package check without allowing an install', async () => {
    const { digest, download, handoff } = await setup('darwin')
    digest.mockRejectedValueOnce(Object.assign(new Error('read failed'), { code: 'EPERM' }))
    download('1.2.0')
    await flush()
    expect(service.getState()).toMatchObject({
      phase: 'error', failedStep: 'download', error: { code: 'UPDATE_PACKAGE_DIGEST_FAILED', message: expect.stringContaining('读写权限') },
    })
    expect(() => service.install()).toThrow('尚未下载')
    expect(handoff).not.toHaveBeenCalled()
  })

  it.each(platforms)('identifies the selected download independently of its version and unrelated status on %s', async (platform) => {
    const { download } = await setup(platform)
    const selected = service.getState().downloadId
    expect(selected).toBeDefined()
    service.setServiceStatus({ maintenance: { message: '正在维护' } })
    expect(service.getState().downloadId).toBe(selected)
    download('1.1.0', 'second')
    expect(service.getState().downloadId).toBeUndefined()
    await flush()
    expect(service.getState().downloadId).toBeDefined()
    expect(service.getState().downloadId).not.toBe(selected)
  })

  it.each(platforms)('restores the window after preparation when the download is cancelled on %s', async (platform) => {
    const { client, prepare, expectStopped, abort } = await setup(platform)
    const { pending, resume } = pause()
    prepare.mockReturnValueOnce(pending)
    service.install()
    client.emit('update-cancelled', updateInfo('1.1.0'))
    expect(abort).not.toHaveBeenCalled()
    resume()
    await flush()
    expectStopped()
    expect(service.getState().phase).toBe('cancelled')
  })

  it.each(platforms)('waits for quit preparation before recovering from an updater error on %s', async (platform) => {
    const { client, prepare, abort, expectStopped } = await setup(platform)
    const { pending, resume } = pause()
    const confirmQuit = vi.fn(() => 'cancel' as const)
    const restored = vi.fn()
    const window = createWindowLifecycle({
      readPreference: () => 'quit', trayAvailable: () => false, requestCloseDecision: async () => 'cancel',
      prepareToQuit: () => pending, flushWindowState: async () => {}, onUpdateQuitAborted: restored,
      confirmQuit, show: vi.fn(), hide: vi.fn(), quit: vi.fn(), onError: vi.fn(),
    })
    prepare.mockImplementation(() => window.prepareUpdateQuit())
    abort.mockImplementation(() => window.abortUpdateQuit())
    service.install()
    client.emit('error', new Error('interrupted before launch'))
    const callsBeforeCleanup = abort.mock.calls.length
    resume()
    await flush()
    expect(restored).toHaveBeenCalledOnce()
    expect(callsBeforeCleanup).toBe(0)
    expectStopped()
    expect(window.isQuitting).toBe(false)
    expect(await window.requestClose()).toBe('cancelled')
    expect(confirmQuit).toHaveBeenCalledOnce()
    window.dispose()
  })

  it('restores the window once when a replacement download reports an error during preparation', async () => {
    const { client, prepare, expectStopped, abort } = await setup('win32')
    const { pending, resume } = pause()
    prepare.mockReturnValueOnce(pending)
    service.install()
    client.emit('update-available', updateInfo('1.2.0'))
    client.emit('error', new Error('download failed'))
    expect(abort).not.toHaveBeenCalled()
    resume()
    await flush()
    expectStopped()
    expect(service.getState()).toMatchObject({ phase: 'error', availableVersion: '1.2.0' })
  })

  it.each(['win32', 'linux'] as const)('checks the selection at actual dispatch and restores the window only once on %s', async (platform) => {
    for (const change of ['minimum', 'withdrawal', 'replacement'] as const) {
      const { windows, linux, download, abort, quit } = await setup(platform)
      const ready = pause()
      const dispatch = vi.fn()
      async function launch(update: { canLaunch?: () => boolean }) {
        await ready.pending
        if (update.canLaunch && !update.canLaunch()) return false
        dispatch()
        return true
      }
      windows.mockImplementationOnce(async (update) => await launch(update) ? { kind: 'verified' } : { kind: 'cancelled' })
      linux.mockImplementationOnce(async (update) => {
        if (!await launch(update)) throw new Error('安装已取消')
      })
      service.install()
      await flush()
      expect(platform === 'win32' ? windows : linux).toHaveBeenCalledOnce()
      if (change === 'minimum') service.setServiceStatus({ maintenance: null, minimumVersion: '1.2.0' })
      if (change === 'withdrawal') service.setServiceStatus({ maintenance: null, badVersions: ['1.1.0'] })
      if (change === 'replacement') download('1.1.0', 'second')
      await flush()
      ready.resume()
      await flush()
      expect(dispatch).not.toHaveBeenCalled()
      expect(abort).toHaveBeenCalledOnce()
      expect(quit).not.toHaveBeenCalled()
      expect(service.getState().installHandoffLocked).toBeUndefined()
      if (change === 'minimum') {
        expect(service.getState()).toMatchObject({ downloadedBelowMinimum: true, error: { code: 'UPDATE_BELOW_MINIMUM' } })
        service.setServiceStatus({ maintenance: null })
        expect(service.getState().downloadedBelowMinimum).toBeUndefined()
        expect(service.getState().error).toBeNull()
      }
      if (change === 'withdrawal') expect(service.getState().phase).toBe('idle')
      if (change === 'replacement') expect(service.getState()).toMatchObject({ phase: 'downloaded', error: null })
      service.dispose()
    }
  })

  it.each(platforms)('keeps the latest minimum through quit preparation on %s', async (platform) => {
    const { prepare, expectStopped, handoff } = await setup(platform)
    const { pending, resume } = pause()
    prepare.mockReturnValueOnce(pending)
    service.install()
    service.setServiceStatus({ maintenance: null, updatedAt: '2026-12-02T00:00:00Z', minimumVersion: '1.2.0' })
    service.setServiceStatus({ maintenance: null, updatedAt: '2026-12-01T00:00:00Z', minimumVersion: null })
    resume()
    await flush()
    expectStopped()
    expect(service.getState()).toMatchObject({ phase: 'downloaded', error: { code: 'UPDATE_BELOW_MINIMUM' } })
    expect(() => service.install()).toThrow(/最低版本/)
    service.setServiceStatus({ maintenance: null, updatedAt: '2026-12-03T00:00:00Z' })
    service.install()
    await flush()
    expect(handoff).toHaveBeenCalledOnce()
  })

  it.each(platforms)('requires fresh approval for a replacement during quit preparation on %s', async (platform) => {
    const { prepare, download, expectStopped, handoff } = await setup(platform)
    const { pending, resume } = pause()
    prepare.mockReturnValueOnce(pending)
    service.install()
    download('1.1.0', 'second')
    await flush()
    resume()
    await flush()
    expectStopped()
    expect(service.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0', error: null })
    service.install()
    await flush()
    expect(handoff).toHaveBeenCalledOnce()
  })

  it.each(['darwin', 'win32'] as const)('unlocks a replacement after a late final check on %s', async (platform) => {
    const { digest, download, expectStopped, handoff } = await setup(platform)
    const { pending, resume } = pause()
    digest.mockReturnValueOnce(pending.then(() => false))
    service.install()
    download('1.2.0', 'new')
    await flush()
    resume()
    await flush()
    expectStopped()
    expect(service.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '1.2.0', error: null })
    service.install()
    await flush()
    expect(handoff).toHaveBeenCalledOnce()
  })

  it('waits for a replacement to be checked and ignores an earlier download result', async () => {
    const { prepare, digest, download, expectStopped, handoff } = await setup('darwin')
    const preparation = pause()
    prepare.mockReturnValueOnce(preparation.pending)
    service.install()
    const first = pause()
    const last = pause()
    digest.mockReturnValueOnce(first.pending.then(() => false)).mockReturnValueOnce(last.pending.then(() => true))
    download('1.2.0', 'second')
    download('1.3.0', 'third')
    preparation.resume()
    await flush()
    expectStopped()
    expect(() => service.install()).toThrow(/尚未下载/)
    last.resume()
    await flush()
    first.resume()
    await flush()
    expect(service.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '1.3.0', error: null })
    service.install()
    await flush()
    expect(handoff).toHaveBeenCalledOnce()
  })

  it('keeps a replacement verification failure and restores the window once', async () => {
    const { prepare, download, digest, expectStopped } = await setup('win32')
    const { pending, resume } = pause()
    prepare.mockReturnValueOnce(pending)
    service.install()
    digest.mockResolvedValueOnce(false)
    download('1.2.0')
    await flush()
    resume()
    await flush()
    expectStopped()
    expect(service.getState()).toMatchObject({ phase: 'error', failedStep: 'download', error: { code: 'UPDATE_PACKAGE_DIGEST_MISMATCH' } })
  })

  it.each(['win32', 'darwin'] as const)('discards a failed integrity check even when the minimum also changed on %s', async (platform) => {
    const { digest, expectStopped } = await setup(platform)
    digest.mockImplementationOnce(async () => {
      service.setServiceStatus({ maintenance: null, minimumVersion: '1.2.0' })
      return false
    })
    service.install()
    await flush()
    expectStopped()
    expect(service.getState()).toMatchObject({ phase: 'error', failedStep: 'download', error: { code: 'UPDATE_PACKAGE_CHANGED' } })
    service.setServiceStatus({ maintenance: null })
    expect(() => service.install()).toThrow(/尚未下载/)
  })

  it.each(['win32', 'darwin'] as const)('keeps the latest minimum during the final check on %s', async (platform) => {
    const { digest, expectStopped } = await setup(platform)
    digest.mockImplementationOnce(async () => {
      service.setServiceStatus({ maintenance: null, minimumVersion: '1.2.0', updatedAt: '2026-12-02T00:00:00Z' })
      service.setServiceStatus({ maintenance: null, updatedAt: '2026-12-01T00:00:00Z' })
      return true
    })
    service.install()
    await flush()
    expectStopped()
    expect(service.getState().error?.code).toBe('UPDATE_BELOW_MINIMUM')
  })

  it.each(['win32', 'linux'] as const)('does not quit for an obsolete handoff result on %s', async (platform) => {
    const { windows, linux, quit, abort, download } = await setup(platform)
    const { pending, resume } = pause()
    windows.mockReturnValueOnce(pending.then(() => ({ kind: 'verified' as const })))
    linux.mockReturnValueOnce(pending)
    service.install()
    await flush()
    expect(platform === 'win32' ? windows : linux).toHaveBeenCalledOnce()
    download('1.2.0')
    await flush()
    resume()
    await flush()
    expect(quit).not.toHaveBeenCalled()
    expect(abort).toHaveBeenCalledOnce()
    expect(service.getState().installHandoffLocked).toBeUndefined()
    expect(service.getState().availableVersion).toBe('1.2.0')
  })

  it('preserves the committed install while waiting for the app to exit', async () => {
    const { quit, download, digest } = await setup('win32')
    service.install()
    await flush()
    expect(quit).toHaveBeenCalledOnce()
    digest.mockResolvedValueOnce(false)
    download('1.2.0')
    await flush()
    expect(service.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0', installHandoffLocked: true })
  })

  it.each(platforms)('honours a withdrawal while preparing to quit on %s', async (platform) => {
    const { prepare, expectStopped } = await setup(platform)
    const { pending, resume } = pause()
    prepare.mockReturnValueOnce(pending)
    service.install()
    service.setServiceStatus({ maintenance: null, badVersions: ['1.1.0'] })
    resume()
    await flush()
    expectStopped()
    expect(service.getState()).toMatchObject({ phase: 'idle', availableVersion: null })
  })

  it.each(platforms)('refuses a late rollback below the recovery build on %s', async (platform) => {
    const { client, download, handoff, prepare } = await setup(platform, '0.2.28')
    expect(await client.isUserWithinRollout?.(updateInfo('0.2.28'))).toBe(true)
    download('0.2.27')
    await flush()
    expect(service.getState()).toMatchObject({ phase: 'idle', availableVersion: null, rollback: false })
    expect(await client.isUserWithinRollout?.(updateInfo('0.2.27'))).toBe(false)
    expect(() => service.install()).toThrow(/尚未下载/)
    expect(prepare).not.toHaveBeenCalled()
    expect(handoff).not.toHaveBeenCalled()
  })

  it.each(platforms)('only hands off a rollback while it is still authorised on %s', async (platform) => {
    const { prepare, download, expectStopped, handoff } = await setup(platform, '0.2.28')
    const { pending, resume } = pause()
    prepare.mockReturnValueOnce(pending)
    service.install()
    service.setServiceStatus({ maintenance: null, badVersions: [] })
    resume()
    await flush()
    expectStopped()
    expect(service.getState()).toMatchObject({ phase: 'idle', availableVersion: null })
    service.setServiceStatus({ maintenance: null, badVersions: ['1.0.0'] })
    download('0.2.28')
    await flush()
    service.install()
    await flush()
    expect(handoff).toHaveBeenCalledOnce()
  })
})

// What electron-updater's doCheckForUpdates does against a feed that lists `feed.version`: it says it is
// checking, runs the version through the rollout hook, then reports it available or not. A download lands
// the version the feed lists at that moment.
function serveFeed(client: FakeUpdater, feed: { version: string; error?: Error }): void {
  client.checkForUpdates.mockImplementation(async () => {
    client.emit('checking-for-update')
    if (feed.error) {
      client.emit('error', feed.error)
      throw feed.error
    }
    const info = updateInfo(feed.version)
    if (await client.isUserWithinRollout?.(info) === false) {
      client.emit('update-not-available', info)
      return { isUpdateAvailable: false }
    }
    client.emit('update-available', info)
    return { isUpdateAvailable: true }
  })
  client.downloadUpdate.mockImplementation(async () => {
    client.emit('update-downloaded', updateInfo(feed.version))
  })
}

describe('automatic updates after returning to the classic app', () => {
  const classic = {
    isPackaged: true, currentVersion: '0.2.28', rollbackFromVersion: '1.0.0',
    platform: 'win32', unsignedChannel: true, unsignedAutoUpdate: true,
  } as const

  it('does not let stale status clear a raised minimum during a manual install after rollback', async () => {
    const client = new FakeUpdater()
    serveFeed(client, { version: '1.0.0' })
    let release!: () => void
    const installQuitAborted = vi.fn()
    const service = createUpdaterService(client, {
      ...classic, installQuitAborted,
      prepareInstallQuit: () => new Promise<void>((resolve) => { release = resolve }),
    })
    try {
      await service.startup()
      expect(service.autoUpdateEnabled()).toBe(false)
      expect(client.downloadUpdate).not.toHaveBeenCalled()
      await service.check({ manual: true })
      await expect(service.download()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.0.0' })
      expect(service.install()).toEqual({ accepted: true })
      service.setServiceStatus({ maintenance: null, updatedAt: '2026-12-02T00:00:00Z', minimumVersion: '1.0.1' })
      service.setServiceStatus({ maintenance: null, updatedAt: '2026-12-01T00:00:00Z', minimumVersion: null })
      release()
      await new Promise((resolve) => setImmediate(resolve))
      expect(client.quitAndInstall).not.toHaveBeenCalled()
      expect(installQuitAborted).toHaveBeenCalledOnce()
      expect(service.getState()).toMatchObject({ requiredVersion: '1.0.1', error: { code: 'UPDATE_BELOW_MINIMUM' } })
      service.setServiceStatus({ maintenance: null, updatedAt: '2026-12-03T00:00:00Z', minimumVersion: null })
      expect(service.getState()).toMatchObject({ pausedAfterRollback: true, requiredVersion: null })
      expect(service.autoUpdateEnabled()).toBe(false)
      expect(client.downloadUpdate).toHaveBeenCalledOnce()
    } finally {
      service.dispose()
    }
  })

  it('holds automatic updates when the previous version cannot be established, but permits manual installation', async () => {
    const client = new FakeUpdater()
    serveFeed(client, { version: '1.0.0' })
    const service = createUpdaterService(client, { ...classic, rollbackFromVersion: null, rollbackRecordUnreadable: true })
    try {
      await service.startup()
      await service.scheduledCheck()
      expect(client.downloadUpdate).not.toHaveBeenCalled()
      expect(service.getState()).toMatchObject({ pausedAfterRollback: true, rollbackRecordUnreadable: true, autoUpdateSupported: false, availableVersion: null })
      await expect(service.check({ manual: true })).resolves.toMatchObject({ phase: 'available', availableVersion: '1.0.0' })
      await expect(service.download()).resolves.toMatchObject({ phase: 'downloaded' })
      expect(service.autoUpdateEnabled()).toBe(false)
      expect(client.quitAndInstall).not.toHaveBeenCalled()
      expect(service.install()).toEqual({ accepted: true })
    } finally {
      service.dispose()
    }
  })

  it.each([{ minimumVersion: '1.0.0' }, { badVersions: ['0.2.28'] }])('asks again when a manual emergency download finds a different version on fallback (%j)', async (policy) => {
    const client = new FakeUpdater()
    const feed = { version: '1.0.0' }
    serveFeed(client, feed)
    const service = createUpdaterService(client, {
      ...classic, readAutoUpdate: () => false,
      refreshServiceStatus: async () => ({ maintenance: null, ...policy }),
      feedRoute: { prepare: () => undefined, fallBack: () => false, fallBackDownload: () => true },
    })
    try {
      await expect(service.startup()).resolves.toMatchObject({ phase: 'available', availableVersion: '1.0.0' })
      const displayed: string[] = []
      service.subscribe(({ phase, availableVersion }) => {
        if (availableVersion === '1.0.1') displayed.push(phase)
      })
      client.downloadUpdate.mockImplementationOnce(async () => {
        const error = new Error('HTTP 404')
        client.emit('error', error)
        feed.version = '1.0.1'
        throw error
      })
      await expect(service.download()).resolves.toMatchObject({
        phase: 'available', availableVersion: '1.0.1', error: null, progress: null, needsDownloadConfirmation: true,
        ...('minimumVersion' in policy ? { requiredVersion: '1.0.0' } : { currentVersionWithdrawn: true }),
      })
      expect(displayed).not.toContain('downloading')
      await service.scheduledCheck()
      expect(service.getState().needsDownloadConfirmation).toBe(true)
      expect(client.downloadUpdate).toHaveBeenCalledOnce()
      await expect(service.download()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.0.1' })
      expect(service.getState().needsDownloadConfirmation).toBeUndefined()
      expect(client.downloadUpdate).toHaveBeenCalledTimes(2)
    } finally {
      service.dispose()
    }
  })

  it('does not reuse the failed feed when the fallback check returns no result', async () => {
    const client = new FakeUpdater()
    serveFeed(client, { version: '1.0.0' })
    const service = createUpdaterService(client, {
      ...classic, readAutoUpdate: () => false,
      refreshServiceStatus: async () => ({ maintenance: null, minimumVersion: '1.0.0' }),
      feedRoute: { prepare: () => undefined, fallBack: () => false, fallBackDownload: () => true },
    })
    try {
      await service.startup()
      client.downloadUpdate.mockRejectedValueOnce(new Error('net::ERR_CONNECTION_RESET'))
      client.checkForUpdates.mockResolvedValueOnce(null)
      await expect(service.download()).resolves.toMatchObject({
        phase: 'error', failedStep: 'download', error: { message: '备用线路未能查到更新信息，请重试。' },
      })
      expect(client.downloadUpdate).toHaveBeenCalledOnce()
      await expect(service.check({ manual: true })).resolves.toMatchObject({ phase: 'available' })
      await expect(service.download()).resolves.toMatchObject({ phase: 'downloaded' })
    } finally {
      service.dispose()
    }
  })

  it.each(['offline', 'current', 'withdrawn', 'withdrawn on tick', 'withdrawn after failure'])('resumes scheduled notices when no manual choice survives (%s)', async (reason) => {
    const client = new FakeUpdater()
    const feed = { version: '1.0.0' }
    serveFeed(client, feed)
    const status: ServiceStatus = { maintenance: null }
    const service = createUpdaterService(client, { ...classic, refreshServiceStatus: async () => status })
    try {
      if (reason === 'offline') client.checkForUpdates.mockRejectedValueOnce(new Error('offline'))
      if (reason === 'current') client.checkForUpdates.mockImplementationOnce(async () => {
        client.emit('update-not-available', updateInfo(classic.currentVersion))
      })
      const manual = await service.check({ manual: true })
      expect(manual.phase).toBe(reason === 'offline' ? 'error' : reason === 'current' ? 'not-available' : 'available')
      if (reason.startsWith('withdrawn')) {
        if (reason === 'withdrawn after failure') {
          client.downloadUpdate.mockRejectedValueOnce(new Error('offline'))
          await expect(service.download()).resolves.toMatchObject({ phase: 'error', failedStep: 'download' })
          client.downloadUpdate.mockClear()
        }
        status.badVersions = [feed.version]
        if (reason !== 'withdrawn on tick') service.setServiceStatus(status)
        else await service.scheduledCheck()
        expect(service.getState().availableVersion).toBeNull()
      }
      for (const version of ['1.0.1', '1.0.2', '1.0.3']) {
        feed.version = version
        await expect(service.scheduledCheck()).resolves.toMatchObject({
          phase: 'available', availableVersion: version, pausedAfterRollback: true, error: null,
        })
      }
      expect(client.downloadUpdate).not.toHaveBeenCalled()
    } finally {
      service.dispose()
    }
  })

  it('checks for a replacement on the tick that withdraws a manual offer', async () => {
    const client = new FakeUpdater()
    const feed = { version: '1.0.0' }
    serveFeed(client, feed)
    const status: ServiceStatus = { maintenance: null }
    const service = createUpdaterService(client, { ...classic, refreshServiceStatus: async () => status })
    try {
      await service.check({ manual: true })
      status.badVersions = ['1.0.0']
      feed.version = '1.0.1'
      await expect(service.scheduledCheck()).resolves.toMatchObject({
        phase: 'available', availableVersion: '1.0.1', pausedAfterRollback: true,
      })
      expect(client.downloadUpdate).not.toHaveBeenCalled()
    } finally {
      service.dispose()
    }
  })

  it.each(['automatic', 'manual'])('only records a manual upgrade after an emergency %s download with unknown history', async (mode) => {
    const client = new FakeUpdater()
    serveFeed(client, { version: '1.0.1' })
    const prepareInstallQuit = vi.fn()
    const service = createUpdaterService(client, {
      ...classic, rollbackRecordUnreadable: true, prepareInstallQuit,
      refreshServiceStatus: async () => ({ maintenance: null, minimumVersion: '1.0.0' }),
    })
    try {
      if (mode === 'manual') {
        await service.check({ manual: true })
        await service.download()
      } else {
        await service.startup()
      }
      expect(service.getState().phase).toBe('downloaded')
      service.install()
      expect(prepareInstallQuit.mock.calls[0][0]).toBe(mode === 'manual' ? '1.0.1' : undefined)
    } finally {
      service.dispose()
    }
  })

  it.each(['last-run-version.json', 'rollback-from-version.json'])('recovers %s only on the first launch of the manually installed version', async (damaged) => {
    const directory = fs.mkdtempSync(path.join(tmpdir(), 'xingmang-upgrade-'))
    const filePath = path.join(directory, 'last-run-version.json')
    const store = () => createLastRunVersionStore({ filePath })
    const original = Buffer.from([0xff, 0xfe, 0x7b])
    fs.writeFileSync(path.join(directory, damaged), original)
    const client = new FakeUpdater()
    serveFeed(client, { version: '1.0.1' })
    const prepareInstallQuit = vi.fn(async (target?: string) => {
      if (target) await rememberManualUpgrade(directory, classic.currentVersion, target)
    })
    const service = createUpdaterService(client, {
      ...classic, rollbackFromVersion: null, prepareInstallQuit,
      rollbackRecordUnreadable: store().readForLaunch(classic.currentVersion).rollbackRecordUnreadable,
    })
    try {
      await service.check({ manual: true })
      await expect(service.download()).resolves.toMatchObject({ phase: 'downloaded', pausedAfterRollback: true })
      expect(prepareInstallQuit).not.toHaveBeenCalled()
      expect(store().readForLaunch('1.0.1').rollbackRecordUnreadable).toBe(true)
      service.install()
      await prepareInstallQuit.mock.results[0].value
      expect(client.quitAndInstall).toHaveBeenCalledOnce()
      expect(fs.readFileSync(path.join(directory, damaged))).toEqual(original)
      const upgraded = store().readForLaunch('1.0.1')
      expect(upgraded).toMatchObject({ rollbackRecordUnreadable: false, rollbackFromVersion: null })
      await upgraded.persist()
      const backups = fs.readdirSync(directory).filter((name) => name.startsWith(damaged + '.corrupt-'))
      expect(backups).toHaveLength(1)
      expect(fs.readFileSync(path.join(directory, backups[0]))).toEqual(original)
      expect(store().readForLaunch('1.0.1')).toMatchObject({
        recordedVersion: '1.0.1', rollbackRecordUnreadable: false, rollbackFromVersion: null,
      })
      const next = createUpdaterService(new FakeUpdater(), {
        ...classic, currentVersion: '1.0.1', rollbackFromVersion: upgraded.rollbackFromVersion,
        rollbackRecordUnreadable: upgraded.rollbackRecordUnreadable,
      })
      expect(next.autoUpdateEnabled()).toBe(true)
      next.dispose()
    } finally {
      service.dispose()
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it('retains the manual offer even if the first check failed before switching feeds', async () => {
    const client = new FakeUpdater()
    const feed = { version: '1.0.0' }
    serveFeed(client, feed)
    client.checkForUpdates.mockImplementationOnce(async () => {
      const error = new Error('offline')
      client.emit('error', error)
      throw error
    })
    const service = createUpdaterService(client, { ...classic, feedRoute: { prepare: () => undefined, fallBack: () => true } })
    try {
      await expect(service.check({ manual: true })).resolves.toMatchObject({ phase: 'available', availableVersion: '1.0.0' })
      feed.version = '1.0.2'
      await expect(service.scheduledCheck()).resolves.toMatchObject({ phase: 'available', availableVersion: '1.0.0' })
      expect(client.checkForUpdates).toHaveBeenCalledTimes(2)
    } finally {
      service.dispose()
    }
  })

  it('keeps a manual offer until the customer checks again, but still refreshes withdrawals', async () => {
    const client = new FakeUpdater()
    const feed = { version: '1.0.0' }
    serveFeed(client, feed)
    const status: ServiceStatus = { maintenance: null }
    const service = createUpdaterService(client, { ...classic, refreshServiceStatus: async () => status })
    try {
      await expect(service.startup()).resolves.toMatchObject({ phase: 'not-available', pausedAfterRollback: true })
      const offer = await service.check({ manual: true })
      const changes = vi.fn()
      service.subscribe(changes)
      feed.version = '1.0.1'
      await expect(service.scheduledCheck()).resolves.toEqual(offer)
      expect(changes).not.toHaveBeenCalled()
      await expect(service.check({ manual: true })).resolves.toMatchObject({ availableVersion: '1.0.1' })
      await service.download()
      status.badVersions = ['1.0.1']
      await expect(service.scheduledCheck()).resolves.toMatchObject({ phase: 'idle', availableVersion: null })
      expect(() => service.install()).toThrow()
    } finally {
      service.dispose()
    }
  })

  it.each(['resume', 'reject'])('ignores an obsolete startup proxy switch after a manual download (%s)', async (result) => {
    const client = new FakeUpdater()
    serveFeed(client, { version: '1.0.0' })
    client.checkForUpdates.mockImplementationOnce(async () => {
      const error = proxyConnectionError()
      client.emit('error', error)
      throw error
    })
    let release!: () => void
    const switching = new Promise<void>((resolve) => { release = resolve })
    const retryWithoutProxy = vi.fn(async () => {
      await switching
      if (result === 'reject') throw proxyConnectionError()
    })
    const restoreProxy = vi.fn(async () => undefined)
    const service = createUpdaterService(client, { ...classic, retryWithoutProxy, restoreProxy })
    try {
      const startup = service.startup()
      await vi.waitFor(() => expect(retryWithoutProxy).toHaveBeenCalledOnce())
      await service.check({ manual: true })
      await expect(service.download()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.0.0' })
      release()
      await startup
      expect(restoreProxy).toHaveBeenCalledOnce()
      expect(client.checkForUpdates).toHaveBeenCalledTimes(2)
      expect(service.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '1.0.0', error: null })
      expect(service.install()).toEqual({ accepted: true })
    } finally {
      release()
      service.dispose()
    }
  })

  it.each([{ minimumVersion: '1.0.1' }, { badVersions: ['0.2.28'] }])('still follows an emergency policy after a manual check (%j)', async (policy) => {
    const client = new FakeUpdater()
    const feed = { version: '1.0.0' }
    serveFeed(client, feed)
    let status: ServiceStatus = { maintenance: null }
    const service = createUpdaterService(client, { ...classic, refreshServiceStatus: async () => status })
    try {
      await service.check({ manual: true })
      status = { maintenance: null, ...policy }
      feed.version = '1.0.1'
      await service.scheduledCheck()
      expect(service.getState()).toMatchObject({ phase: 'downloaded', pausedAfterRollback: false, availableVersion: '1.0.1' })
      expect(client.downloadUpdate).toHaveBeenCalledOnce()
    } finally {
      service.dispose()
    }
  })

  it('leaves the manual offer usable when a temporary minimum is lifted before the follow-up check', async () => {
    const client = new FakeUpdater()
    serveFeed(client, { version: '1.0.0' })
    const service = createUpdaterService(client, {
      ...classic,
      refreshServiceStatus: async () => ({ maintenance: null }),
    })
    try {
      await service.check({ manual: true })
      service.setServiceStatus({ maintenance: null, minimumVersion: '1.0.1' })
      await service.scheduledCheck()
      expect(service.getState()).toMatchObject({ phase: 'available', availableVersion: '1.0.0', requiredVersion: null })
      await expect(service.download()).resolves.toMatchObject({ phase: 'downloaded' })
    } finally {
      service.dispose()
    }
  })

  it.each(['update-not-available', 'update-available', 'error'])('discards a late %s from a timed-out startup check after a manual download', async (event) => {
    vi.useFakeTimers()
    const client = new FakeUpdater()
    serveFeed(client, { version: '1.0.0' })
    let finish!: () => void
    client.checkForUpdates.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve }))
    const service = createUpdaterService(client, { ...classic, startupCheckTimeoutMs: 10 })
    try {
      const startup = service.startup()
      await vi.advanceTimersByTimeAsync(10)
      await expect(startup).resolves.toMatchObject({ error: { code: 'STARTUP_UPDATE_TIMEOUT' } })
      await service.check({ manual: true })
      const ready = await service.download()
      client.emit(event, event === 'error' ? proxyConnectionError() : updateInfo('1.0.0'))
      finish()
      await vi.advanceTimersByTimeAsync(0)
      expect(service.getState()).toEqual(ready)
      expect(client.checkForUpdates).toHaveBeenCalledTimes(2)
      expect(client.downloadUpdate).toHaveBeenCalledOnce()
      expect(client.quitAndInstall).not.toHaveBeenCalled()
      expect(service.install()).toEqual({ accepted: true })
      expect(client.quitAndInstall).toHaveBeenCalledOnce()
    } finally {
      service.dispose()
      vi.useRealTimers()
    }
  })

  it('keeps a failed manual transfer retryable after a scheduled check', async () => {
    const client = new FakeUpdater()
    serveFeed(client, { version: '1.0.0' })
    client.downloadUpdate.mockRejectedValueOnce(proxyConnectionError()).mockRejectedValueOnce(new Error('offline'))
    const service = createUpdaterService(client, { ...classic, retryWithoutProxy: async () => undefined })
    try {
      await service.check({ manual: true })
      await expect(service.download()).resolves.toMatchObject({ phase: 'error', failedStep: 'download' })
      await expect(service.scheduledCheck()).resolves.toMatchObject({ phase: 'error', failedStep: 'download' })
      await service.check({ manual: true })
      await expect(service.download()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.0.0' })
      expect(service.install()).toEqual({ accepted: true })
    } finally {
      service.dispose()
    }
  })

  it('does not retry a withdrawn manual download after switching off a failed proxy', async () => {
    const client = new FakeUpdater()
    serveFeed(client, { version: '1.0.0' })
    client.downloadUpdate.mockImplementationOnce(async () => {
      const error = proxyConnectionError()
      client.emit('error', error)
      throw error
    })
    const service = createUpdaterService(client, {
      ...classic,
      retryWithoutProxy: async () => { service.setServiceStatus({ maintenance: null, badVersions: ['1.0.0'] }) },
    })
    try {
      await service.check({ manual: true })
      await service.download()
      expect(client.downloadUpdate).toHaveBeenCalledOnce()
      expect(service.getState().availableVersion).toBeNull()
      expect(() => service.install()).toThrow()
    } finally {
      service.dispose()
    }
  })

  it.each([
    { unreadable: false, automatic: true, next: '1.0.3' },
    { unreadable: true, automatic: true, next: '1.0.3' },
    { unreadable: false, automatic: false, next: '1.0.3' },
    { unreadable: false, automatic: true, next: '1.0.1' },
  ])('rechecks a minimum raised during a manual disk check after rollback (%j)', async ({ unreadable, automatic, next }) => {
    const client = new FakeUpdater()
    let offered = '1.0.1'
    let selected = ''
    const downloads: string[] = []
    client.checkForUpdates.mockImplementation(async () => {
      selected = offered
      client.emit('update-available', updateInfo(selected))
    })
    client.downloadUpdate.mockImplementation(async () => {
      downloads.push(selected)
      client.emit('update-downloaded', updateInfo(selected))
    })
    let releaseDisk!: (bytes: number) => void
    const disk = new Promise<number>((resolve) => { releaseDisk = resolve })
    const readFreeDiskBytes = vi.fn(() => disk)
    const service = createUpdaterService(client, {
      ...classic, currentVersion: '1.0.0', readFreeDiskBytes, readAutoUpdate: () => automatic,
      rollbackFromVersion: unreadable ? null : '1.0.1', rollbackRecordUnreadable: unreadable,
    })
    try {
      await expect(service.check({ manual: true })).resolves.toMatchObject({
        phase: 'available', availableVersion: '1.0.1', pausedAfterRollback: true,
      })
      const pending = Promise.all([service.download(), service.download()])
      expect(readFreeDiskBytes).toHaveBeenCalledOnce()
      offered = next
      service.setServiceStatus({ maintenance: null, minimumVersion: '1.0.2' })
      expect(service.getState()).toMatchObject({ availableBelowMinimum: true, requiredVersion: '1.0.2' })
      expect(client.checkForUpdates).toHaveBeenCalledOnce()
      expect(client.downloadUpdate).not.toHaveBeenCalled()
      releaseDisk(2_000_000_000)
      const [result, repeated] = await pending
      expect(downloads).not.toContain('1.0.1')
      expect(client.checkForUpdates).toHaveBeenCalledTimes(2)
      const downloaded = automatic && next === '1.0.3'
      expect(downloads).toEqual(downloaded ? ['1.0.3'] : [])
      expect(result).toMatchObject({ phase: downloaded ? 'downloaded' : 'available', availableVersion: next, requiredVersion: '1.0.2' })
      expect(result.availableBelowMinimum).toBe(next === '1.0.1' ? true : undefined)
      expect(repeated).toEqual(result)
      expect(service.getState()).toEqual(result)
      expect(client.quitAndInstall).not.toHaveBeenCalled()
    } finally {
      service.dispose()
    }
  })

  it('keeps a manual download selected from a background offer while measuring free disk space', async () => {
    const client = new FakeUpdater()
    const feed = { version: '1.0.1' }
    serveFeed(client, feed)
    const service = createUpdaterService(client, {
      ...classic,
      readFreeDiskBytes: async () => {
        feed.version = '1.0.0'
        await service.scheduledCheck()
        feed.version = '1.0.1'
        return null
      },
    })
    try {
      await service.startup()
      await expect(service.download()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.0.1' })
      expect(client.checkForUpdates).toHaveBeenCalledOnce()
      expect(client.downloadUpdate).toHaveBeenCalledOnce()
    } finally {
      service.dispose()
    }
  })

  it.each(['1.0.0', '1.0.1'])('keeps the selected provider through a scheduled tick during a proxy retry (feed %s)', async (version) => {
    const client = new FakeUpdater()
    let current = '1.0.0'
    let selected = ''
    client.checkForUpdates.mockImplementation(async () => {
      selected = current
      client.emit('update-available', updateInfo(selected))
    })
    client.downloadUpdate.mockImplementationOnce(async () => {
      const error = proxyConnectionError()
      client.emit('error', error)
      throw error
    }).mockImplementation(async () => {
      client.emit('download-progress', { percent: 100, transferred: 100, total: 100 })
      client.emit('update-downloaded', updateInfo(selected))
    })
    const service = createUpdaterService(client, {
      ...classic,
      retryWithoutProxy: async () => {
        current = version
        await service.scheduledCheck()
      },
    })
    try {
      await service.check({ manual: true })
      await expect(service.download()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.0.0', error: null })
      expect(client.checkForUpdates).toHaveBeenCalledOnce()
      expect(client.downloadUpdate).toHaveBeenCalledTimes(2)
      expect(service.install()).toEqual({ accepted: true })
    } finally {
      service.dispose()
    }
  })

  it.each([
    { currentVersion: '0.2.27', rollbackFromVersion: null, version: '1.0.0' },
    { currentVersion: '1.0.0', rollbackFromVersion: '1.0.0', version: '1.0.1' },
  ])('leaves automatic updates available on $currentVersion without a higher rollback source', async ({ currentVersion, rollbackFromVersion, version }) => {
    const client = new FakeUpdater()
    serveFeed(client, { version })
    const service = createUpdaterService(client, { ...classic, currentVersion, rollbackFromVersion })
    await expect(service.startup()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: version, autoUpdateSupported: true })
    expect(client.downloadUpdate).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('stays quiet through two restarts and a three-hour check, then only announces the next release', async () => {
    const directory = fs.mkdtempSync(path.join(tmpdir(), 'xingmang-rollback-'))
    const filePath = path.join(directory, 'last-run-version.json')
    const feed = { version: '1.0.0' }
    const currentVersion = '0.2.28'
    const clients: FakeUpdater[] = []
    const now = new Date('2026-12-26T00:00:00.000Z')
    try {
      fs.writeFileSync(filePath, JSON.stringify({ version: 1, lastRunVersion: '1.0.0' }))
      for (let launch = 0; launch < 3; launch++) {
        // 模拟旧版每次只写 lastRunVersion，覆盖整份文件。
        if (launch > 0) fs.writeFileSync(filePath, JSON.stringify({ version: 1, lastRunVersion: currentVersion }))
        const store = createLastRunVersionStore({ filePath })
        const { rollbackFromVersion, persist } = store.readForLaunch(currentVersion)
        await persist()
        const client = new FakeUpdater()
        clients.push(client)
        serveFeed(client, feed)
        const service = createUpdaterService(client, { ...classic, currentVersion, rollbackFromVersion, now: () => now })
        try {
          const phases: string[] = []
          service.subscribe((state) => phases.push(state.phase))
          await service.startup()
          now.setTime(now.getTime() + 3 * 60 * 60 * 1_000)
          await expect(service.scheduledCheck()).resolves.toMatchObject({
            phase: 'not-available', availableVersion: null, releaseName: null, releaseNotesText: null, error: null, checkedAt: now.toISOString(),
          })
          expect(client.checkForUpdates).toHaveBeenCalledTimes(2)
          expect(phases).not.toContain('available')
          if (launch < 2) continue
          feed.version = '1.0.1'
          await expect(service.scheduledCheck()).resolves.toMatchObject({
            phase: 'available', availableVersion: '1.0.1', autoUpdateSupported: false, error: null,
          })
          expect(service.autoUpdateEnabled()).toBe(false)
          await service.autoUpdateChanged()
        } finally {
          service.dispose()
        }
      }
      for (const client of clients) {
        expect(client.downloadUpdate).not.toHaveBeenCalled()
        expect(client.quitAndInstall).not.toHaveBeenCalled()
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.each(['0.2.29', '1.0.0', 'v1.0.0', '1.0.1'])('requires an explicit download and install for %s even with auto-update on', async (version) => {
    const client = new FakeUpdater()
    serveFeed(client, { version })
    let autoUpdate = true
    const service = createUpdaterService(client, { ...classic, readAutoUpdate: () => autoUpdate })
    try {
      const automatic = await service.startup()
      expect(client.downloadUpdate).not.toHaveBeenCalled()
      expect(automatic.phase).toBe(version === '1.0.1' ? 'available' : 'not-available')
      const manual = service.check({ manual: true })
      const scheduled = service.scheduledCheck()
      await expect(manual).resolves.toMatchObject({ phase: 'available', availableVersion: version })
      await scheduled
      autoUpdate = false
      await service.autoUpdateChanged()
      autoUpdate = true
      await service.autoUpdateChanged()
      expect(client.downloadUpdate).not.toHaveBeenCalled()
      await expect(service.download()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: version })
      expect(service.autoUpdateEnabled()).toBe(false)
      expect(client.quitAndInstall).not.toHaveBeenCalled()
      expect(service.install()).toEqual({ accepted: true })
      expect(client.quitAndInstall).toHaveBeenCalledOnce()
    } finally {
      service.dispose()
    }
  })

  it('keeps mandatory upgrades and withdrawal rescue ahead of the hold, without reviving withdrawn offers', async () => {
    for (const status of [{ minimumVersion: '1.0.0' }, { badVersions: ['0.2.28'] }]) {
      const client = new FakeUpdater()
      serveFeed(client, { version: '1.0.0' })
      const service = createUpdaterService(client, { ...classic, refreshServiceStatus: async () => ({ maintenance: null, ...status }) })
      try {
        await expect(service.startup()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.0.0' })
        expect(service.autoUpdateEnabled()).toBe(true)
        service.setServiceStatus({ maintenance: null, badVersions: ['1.0.0'] })
        expect(service.getState()).toMatchObject({ phase: 'idle', availableVersion: null, autoUpdateSupported: false })
        expect(() => service.install()).toThrow()
      } finally {
        service.dispose()
      }
    }
    const client = new FakeUpdater()
    serveFeed(client, { version: '1.0.0' })
    const service = createUpdaterService(client, { ...classic, releaseGuardAtLaunch: { badVersions: ['1.0.0'], rollout: null } })
    await expect(service.check({ manual: true })).resolves.toMatchObject({ phase: 'not-available', availableVersion: null })
    expect(client.downloadUpdate).not.toHaveBeenCalled()
    service.dispose()
  })

  it('ignores an unverified minimum and withdrawal while still respecting staging for newer releases', async () => {
    const client = new FakeUpdater()
    client.isUserWithinRollout = (info) => info.stagingPercentage !== 0
    const feed = { version: '1.0.0' }
    serveFeed(client, feed)
    const service = createUpdaterService(client, classic)
    service.setServiceStatus({ maintenance: null, badVersions: ['0.2.28'], minimumVersion: '1.0.0', releaseGuardRejected: 'signature' })
    await expect(service.startup()).resolves.toMatchObject({ phase: 'not-available', requiredVersion: null, currentVersionWithdrawn: false })
    feed.version = '1.0.1'
    service.setServiceStatus({ maintenance: null, rollout: { version: feed.version, percent: 0 } })
    await expect(service.scheduledCheck()).resolves.toMatchObject({ phase: 'not-available' })
    await expect(service.check({ manual: true })).resolves.toMatchObject({ phase: 'available', availableVersion: '1.0.1' })
    expect(client.downloadUpdate).not.toHaveBeenCalled()
    service.dispose()
  })

  it('hides an old offer even if the Mac reports incompatibility before the rollout hook, but still checks manual attempts', async () => {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, { ...classic, platform: 'darwin', readMacSystemVersion: () => '13.3' })
    client.checkForUpdates.mockImplementation(async () => { client.emit('update-not-available', updateInfo('1.0.0')) })
    await expect(service.startup()).resolves.toMatchObject({ phase: 'not-available', availableVersion: null, error: null })
    await expect(service.check({ manual: true })).resolves.toMatchObject({ phase: 'error', error: { code: 'UPDATE_MACOS_TOO_OLD' } })
    expect(client.downloadUpdate).not.toHaveBeenCalled()
    service.dispose()
  })

  it('honours a manual check made while a quiet automatic check is still in flight', async () => {
    const client = new FakeUpdater()
    serveFeed(client, { version: '1.0.0' })
    const service = createUpdaterService(client, classic)
    try {
      const automatic = service.startup()
      const manual = service.check({ manual: true })
      await expect(automatic).resolves.toMatchObject({ phase: 'not-available' })
      await expect(manual).resolves.toMatchObject({ phase: 'available', availableVersion: '1.0.0' })
      expect(client.downloadUpdate).not.toHaveBeenCalled()
    } finally {
      service.dispose()
    }
  })

  it('keeps the manual result when the timed-out startup check finishes reading service status late', async () => {
    vi.useFakeTimers()
    const client = new FakeUpdater()
    serveFeed(client, { version: '1.0.0' })
    const refreshServiceStatus = vi.fn(async (): Promise<ServiceStatus | null> => null)
      .mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => resolve(null), 30)))
    const service = createUpdaterService(client, {
      ...classic, startupCheckTimeoutMs: 10, refreshServiceStatus,
    })
    try {
      const startup = service.startup()
      await vi.advanceTimersByTimeAsync(10)
      await expect(startup).resolves.toMatchObject({ error: { code: 'STARTUP_UPDATE_TIMEOUT' } })
      const manual = service.check({ manual: true })
      await vi.advanceTimersByTimeAsync(20)
      await expect(manual).resolves.toMatchObject({ phase: 'available', availableVersion: '1.0.0' })
      expect(service.getState()).toMatchObject({ phase: 'available', availableVersion: '1.0.0' })
      expect(client.downloadUpdate).not.toHaveBeenCalled()
      await expect(service.download()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.0.0' })
      expect(service.install()).toEqual({ accepted: true })
      expect(client.quitAndInstall).toHaveBeenCalledOnce()
    } finally {
      service.dispose()
      vi.useRealTimers()
    }
  })

  it.each([
    { version: '1.0.0', phase: 'not-available', availableVersion: null },
    { version: '1.0.1', phase: 'available', availableVersion: '1.0.1' },
  ])('rechecks the rollback hold if the minimum is lifted during the disk check for $version', async ({ version, phase, availableVersion }) => {
    const client = new FakeUpdater()
    serveFeed(client, { version })
    const service = createUpdaterService(client, {
      ...classic,
      refreshServiceStatus: async () => ({ maintenance: null, minimumVersion: '1.0.0' }),
      readFreeDiskBytes: async () => {
        service.setServiceStatus({ maintenance: null })
        return null
      },
    })
    try {
      await service.startup()
      expect(client.downloadUpdate).not.toHaveBeenCalled()
      expect(service.getState()).toMatchObject({ phase, availableVersion, autoUpdateSupported: false, requiredVersion: null })
      await service.check({ manual: true })
      await expect(service.download()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: version })
      expect(client.downloadUpdate).toHaveBeenCalledOnce()
    } finally {
      service.dispose()
    }
  })

  it.each([
    { route: 'proxy', version: '1.0.0' },
    { route: 'proxy', version: '1.0.1' },
    { route: 'feed', version: '1.0.0' },
    { route: 'feed', version: '1.0.1' },
  ])('does not restart an automatic download of $version after the minimum is lifted during a $route switch', async ({ route, version }) => {
    const client = new FakeUpdater()
    serveFeed(client, { version })
    const service = createUpdaterService(client, {
      ...classic,
      refreshServiceStatus: async () => ({ maintenance: null, minimumVersion: '1.0.0' }),
      retryWithoutProxy: async () => { service.setServiceStatus({ maintenance: null }) },
      feedRoute: {
        prepare: () => undefined,
        fallBack: () => false,
        fallBackDownload: () => {
          service.setServiceStatus({ maintenance: null })
          return true
        },
      },
    })
    try {
      client.downloadUpdate.mockImplementationOnce(async () => {
        const failure = route === 'proxy' ? proxyConnectionError() : new Error('feed offline')
        client.emit('error', failure)
        throw failure
      })
      await service.startup()
      expect(client.downloadUpdate).toHaveBeenCalledOnce()
      expect(service.getState()).toMatchObject({
        phase: version === '1.0.0' ? 'not-available' : 'available',
        availableVersion: version === '1.0.0' ? null : version,
        autoUpdateSupported: false, error: null,
      })
      expect(client.quitAndInstall).not.toHaveBeenCalled()
    } finally {
      service.dispose()
    }
  })

  it.each(['arm64', 'x64'] as const)('keeps the Mac %s package checks when a paused update is requested manually', async (chip) => {
    const client = new FakeMacUpdater()
    const version = '1.1.0'
    const zip = { url: `manager-${version}-${chip}.zip`, sha512: 'matching-digest' }
    const other = { url: `manager-${version}-${chip === 'arm64' ? 'x64' : 'arm64'}.zip`, sha512: 'other-digest' }
    const info = { ...updateInfo(version), files: [other, zip], path: other.url, sha512: other.sha512 }
    client.checkForUpdates.mockImplementation(async () => { client.emit('update-available', info) })
    client.downloadUpdate.mockImplementation(async () => { client.emit('update-downloaded', { ...info, downloadedFile: zip.url }) })
    const verifyPackageDigest = vi.fn(async () => true)
    const verifyPackageSignature = vi.fn(() => ({ ok: true as const }))
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0', rollbackFromVersion: version, isPackaged: true,
      platform: 'darwin', macRunsArm64: chip === 'arm64', macInstallHandoff: macInstallHandoffFor(client),
      verifyPackageDigest, verifyPackageSignature,
    })
    try {
      await expect(service.startup()).resolves.toMatchObject({ phase: 'not-available', pausedAfterRollback: true })
      await expect(service.check({ manual: true })).resolves.toMatchObject({ phase: 'available', availableVersion: version })
      expect(info.files).toEqual([zip])
      expect(client.downloadUpdate).not.toHaveBeenCalled()
      await service.download()
      await vi.waitFor(() => expect(service.getState().phase).toBe('downloaded'))
      expect(verifyPackageDigest).toHaveBeenCalledExactlyOnceWith(zip.url, zip.sha512)
      expect(verifyPackageSignature).toHaveBeenCalledExactlyOnceWith(version, zip)
      expect(client.nativeCheckForUpdates).not.toHaveBeenCalled()
      verifyPackageDigest.mockResolvedValueOnce(false)
      service.install()
      await vi.waitFor(() => expect(service.getState().error?.code).toBe('UPDATE_PACKAGE_CHANGED'))
      expect(verifyPackageDigest).toHaveBeenCalledTimes(2)
      expect(client.nativeCheckForUpdates).not.toHaveBeenCalled()
    } finally {
      service.dispose()
    }
  })

  it('drops the Mac rescue package when permission to downgrade ends during a proxy retry', async () => {
    const client = new FakeMacUpdater()
    const zip = { url: 'XingMang-AI-Manager-0.2.28-Intel-x64.zip', sha512: 'manifest-digest' }
    client.checkForUpdates.mockImplementationOnce(async () => {
      client.emit('update-available', { ...updateInfo('0.2.28'), files: [zip] })
    })
    client.downloadUpdate.mockRejectedValueOnce(proxyConnectionError())
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0', rollbackFromVersion: '1.0.1', isPackaged: true,
      platform: 'darwin', macRunsArm64: false, macInstallHandoff: macInstallHandoffFor(client),
      verifyPackageDigest: async () => true,
      verifyPackageSignature: () => ({ ok: true }),
      retryWithoutProxy: async () => { service.setServiceStatus({ maintenance: null, badVersions: [] }) },
    })
    try {
      service.setServiceStatus({ maintenance: null, badVersions: ['1.0.0'] })
      await expect(service.check({ manual: true })).resolves.toMatchObject({ phase: 'available', rollback: true })
      await service.download()
      expect(client.downloadUpdate).toHaveBeenCalledOnce()
      expect(service.getState()).toMatchObject({ phase: 'idle', availableVersion: null, pausedAfterRollback: true })
      expect(client.nativeCheckForUpdates).not.toHaveBeenCalled()
    } finally {
      service.dispose()
    }
  })

  it('still rolls a withdrawn 1.0 back to the rescue build with zero rollout even after an earlier downgrade', async () => {
    const client = new FakeUpdater()
    client.isUserWithinRollout = (info) => info.stagingPercentage !== 0
    serveFeed(client, { version: '0.2.28' })
    const service = createUpdaterService(client, {
      ...classic, currentVersion: '1.0.0', rollbackFromVersion: '1.0.1',
      refreshServiceStatus: async () => ({
        maintenance: null, badVersions: ['1.0.0'], rollout: { version: '0.2.28', percent: 0 },
      }),
    })
    try {
      await expect(service.startup()).resolves.toMatchObject({
        phase: 'downloaded', availableVersion: '0.2.28', currentVersionWithdrawn: true, rollback: true,
      })
      expect(client.allowDowngrade).toBe(true)
      expect(client.downloadUpdate).toHaveBeenCalledOnce()
    } finally {
      service.dispose()
    }
  })

  it('keeps a late startup result and an unsolicited cache event from offering the same version again', async () => {
    const client = new FakeUpdater()
    let finish!: () => void
    client.checkForUpdates.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve }))
    const service = createUpdaterService(client, { ...classic, startupCheckTimeoutMs: 10 })
    try {
      await expect(service.startup()).resolves.toMatchObject({ error: { code: 'STARTUP_UPDATE_TIMEOUT' } })
      client.emit('update-available', updateInfo('1.0.0'))
      finish()
      client.emit('update-downloaded', updateInfo('1.0.0'))
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(service.getState()).toMatchObject({ phase: 'not-available', error: null, availableVersion: null })
      expect(client.downloadUpdate).not.toHaveBeenCalled()
      expect(() => service.install()).toThrow()
    } finally {
      service.dispose()
    }
  })

  it.each([
    { version: '1.0.0', phase: 'downloaded', calls: 2 },
    { version: '1.0.1', phase: 'available', calls: 1 },
    { version: '0.2.29', phase: 'not-available', calls: 1 },
  ])('resumes an explicit download on a fallback feed only for the chosen version ($version)', async ({ version, phase, calls }) => {
    const client = new FakeUpdater()
    const feed = { version: '1.0.0' }
    serveFeed(client, feed)
    const service = createUpdaterService(client, {
      ...classic,
      feedRoute: { prepare: () => undefined, fallBack: () => false, fallBackDownload: () => true },
    })
    try {
      await service.check({ manual: true })
      client.downloadUpdate.mockRejectedValueOnce(new Error('direct feed unavailable'))
      feed.version = version
      await expect(service.download()).resolves.toMatchObject({ phase })
      expect(client.downloadUpdate).toHaveBeenCalledTimes(calls)
      expect(service.autoUpdateEnabled()).toBe(false)
    } finally {
      service.dispose()
    }
  })
})

describe('a downloaded version the feed has moved past', () => {
  it('swaps it for the newer version at the next scheduled check without flashing a check on screen', async () => {
    const client = new FakeUpdater()
    const feed = { version: '1.1.0' }
    serveFeed(client, feed)
    const superseded = vi.fn()
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, readAutoUpdate: () => true, downloadedSuperseded: superseded })
    await expect(service.scheduledCheck()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0' })

    feed.version = '1.2.0'
    const phases: string[] = []
    service.subscribe((state) => phases.push(`${state.phase} ${state.availableVersion}`))
    await expect(service.scheduledCheck()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.2.0', error: null })
    expect(phases).toEqual(['available 1.2.0', 'downloading 1.2.0', 'downloaded 1.2.0'])
    expect(superseded).toHaveBeenCalledWith('1.1.0', '1.2.0')
    expect(client.downloadUpdate).toHaveBeenCalledTimes(2)
    service.dispose()
  })

  it('keeps a failed background probe separate from a pending install and restores only after cleanup', async () => {
    const client = new FakeUpdater()
    let disconnect!: () => void
    let finishCleanup!: () => void
    const abort = vi.fn()
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0', isPackaged: true, readAutoUpdate: () => true,
      prepareInstallQuit: () => new Promise<void>((resolve) => { finishCleanup = resolve }),
      installQuitAborted: abort,
    })
    try {
      client.emit('update-downloaded', updateInfo())
      const offline = new Error('feed offline')
      let checking!: () => void
      const started = new Promise<void>((resolve) => { checking = resolve })
      client.checkForUpdates.mockImplementationOnce(() => new Promise((_, reject) => {
        client.emit('checking-for-update')
        disconnect = () => {
          client.emit('error', offline)
          reject(offline)
        }
        checking()
      }))
      const probe = service.scheduledCheck()
      await started
      service.install()
      disconnect()
      await expect(probe).rejects.toThrow('feed offline')
      expect(abort).not.toHaveBeenCalled()
      expect(service.getState()).toMatchObject({ phase: 'downloaded', error: null, installHandoffLocked: true })
      client.emit('update-cancelled', updateInfo())
      finishCleanup()
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(client.quitAndInstall).not.toHaveBeenCalled()
      expect(abort).toHaveBeenCalledOnce()
    } finally {
      service.dispose()
    }
  })

  it.each(['win32', 'darwin', 'linux'] as const)('refuses a newer but still insufficient offer before downloading on %s', async (platform) => {
    const client = new FakeUpdater()
    const feed = { version: '1.2.0' }
    serveFeed(client, feed)
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0', isPackaged: true, platform, readAutoUpdate: () => false,
      installMethod: platform === 'linux' ? 'system-installer' : undefined,
    })
    try {
      client.emit('update-downloaded', updateInfo('1.1.0'))
      service.setServiceStatus({ maintenance: null, minimumVersion: '1.3.0' })
      await service.scheduledCheck()
      expect(service.getState()).toMatchObject({ phase: 'available', availableVersion: '1.2.0' })
      await service.download({ ignoreDiskSpace: true })
      expect(client.downloadUpdate).not.toHaveBeenCalled()
      expect(service.getState()).toMatchObject({ availableBelowMinimum: true, requiredVersion: platform === 'linux' ? null : '1.3.0' })
      feed.version = '1.3.0'
      await service.check({ manual: true })
      expect(service.getState().availableBelowMinimum).toBeUndefined()
      await service.download()
      expect(client.downloadUpdate).toHaveBeenCalledOnce()
    } finally {
      service.dispose()
    }
  })

  it('does not auto-download a Linux offer below the minimum even with the usage gate open', async () => {
    const client = new FakeUpdater()
    const feed = { version: '1.2.0' }
    serveFeed(client, feed)
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0', isPackaged: true, platform: 'linux', installMethod: 'system-installer',
      readAutoUpdate: () => true, refreshServiceStatus: async () => ({ maintenance: null, minimumVersion: '1.3.0' }),
    })
    try {
      await service.scheduledCheck()
      expect(client.downloadUpdate).not.toHaveBeenCalled()
      expect(service.getState()).toMatchObject({ phase: 'available', availableBelowMinimum: true, requiredVersion: null })
      feed.version = '1.3.0'
      await service.scheduledCheck()
      expect(client.downloadUpdate).toHaveBeenCalledOnce()
    } finally {
      service.dispose()
    }
  })

  it('leaves it and its install button alone when the feed has nothing newer or cannot be reached', async () => {
    const client = new FakeUpdater()
    const feed: { version: string; error?: Error } = { version: '1.1.0' }
    serveFeed(client, feed)
    const superseded = vi.fn()
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, readAutoUpdate: () => true, downloadedSuperseded: superseded })
    await service.scheduledCheck()
    const phases: string[] = []
    service.subscribe((state) => phases.push(state.phase))

    await expect(service.scheduledCheck()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0', error: null })
    expect(client.checkForUpdates).toHaveBeenCalledTimes(2)

    feed.error = Object.assign(new Error('net::ERR_INTERNET_DISCONNECTED'), { code: 'ERR_INTERNET_DISCONNECTED' })
    await expect(service.scheduledCheck()).rejects.toThrow('ERR_INTERNET_DISCONNECTED')
    expect(phases).toEqual([])
    expect(superseded).not.toHaveBeenCalled()
    expect(client.downloadUpdate).toHaveBeenCalledOnce()
    expect(service.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0', error: null, failedStep: null })
    expect(service.install()).toEqual({ accepted: true })
    service.dispose()
  })

  it('keeps a failed install on screen until a newer version replaces it', async () => {
    const client = new FakeUpdater()
    const feed = { version: '1.1.0' }
    serveFeed(client, feed)
    client.quitAndInstall.mockImplementation(() => { throw new Error('授权窗口被关掉了') })
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, platform: 'win32', readAutoUpdate: () => true })
    await service.scheduledCheck()
    clickInstall(service)
    expect(service.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0', failedStep: 'install' })

    await service.scheduledCheck()
    expect(service.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0', failedStep: 'install' })

    feed.version = '1.2.0'
    await expect(service.scheduledCheck()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.2.0', error: null, failedStep: null })
    service.dispose()
  })

  it('keeps to the withdrawn list and the staged rollout, and replaces a downloaded version that is itself withdrawn', async () => {
    const client = new FakeUpdater()
    client.isUserWithinRollout = async (info: { stagingPercentage?: number }) => (info.stagingPercentage ?? 100) >= 50
    const feed = { version: '1.1.0' }
    serveFeed(client, feed)
    let status: ServiceStatus = { maintenance: null, badVersions: [], rollout: null }
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, readAutoUpdate: () => true, refreshServiceStatus: async () => status })
    await service.scheduledCheck()
    expect(service.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0' })

    feed.version = '1.2.0'
    status = { maintenance: null, badVersions: [], rollout: { version: '1.2.0', percent: 20 } }
    await expect(service.scheduledCheck()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0' })
    status = { maintenance: null, badVersions: ['1.2.0'], rollout: null }
    await expect(service.scheduledCheck()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0' })
    expect(client.downloadUpdate).toHaveBeenCalledOnce()

    // 手里的 1.1.0 自己被撤回了：收回它，照平常那样查一次，换下替它的那一版。
    status = { maintenance: null, badVersions: ['1.1.0'], rollout: null }
    await expect(service.scheduledCheck()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.2.0' })
    service.dispose()
  })

  it('does not look past it while auto-update is off, unless it falls short of a newly set minimum', async () => {
    const client = new FakeUpdater()
    const feed = { version: '1.1.0' }
    serveFeed(client, feed)
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, readAutoUpdate: () => false })
    await service.check()
    await service.download()
    expect(service.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0' })

    feed.version = '1.2.0'
    await expect(service.scheduledCheck()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0' })
    expect(client.checkForUpdates).toHaveBeenCalledOnce()

    // 装上手里的 1.1.0 也过不了「必须更新」那道门：马上对一次，摆出要客户点「立即更新」下的 1.2.0。
    service.setServiceStatus({ maintenance: null, minimumVersion: '1.2.0' })
    await vi.waitFor(() => expect(service.getState()).toMatchObject({ phase: 'available', availableVersion: '1.2.0', requiredVersion: '1.2.0' }))
    expect(client.downloadUpdate).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('replaces it as soon as a minimum above it is set, without waiting for the scheduled check', async () => {
    const client = new FakeUpdater()
    const feed = { version: '1.1.0' }
    serveFeed(client, feed)
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, readAutoUpdate: () => true })
    await service.scheduledCheck()

    feed.version = '1.2.0'
    // 手里这份够得上的最低版本不用急着对。
    service.setServiceStatus({ maintenance: null, minimumVersion: '1.1.0' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(client.checkForUpdates).toHaveBeenCalledOnce()

    service.setServiceStatus({ maintenance: null, minimumVersion: '1.2.0' })
    await vi.waitFor(() => expect(service.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '1.2.0', requiredVersion: '1.2.0' }))
    expect(client.checkForUpdates).toHaveBeenCalledTimes(2)
    service.dispose()
  })

  it.each(['win32', 'darwin'] as const)('refuses a download left below the new minimum and lets the user recheck on %s', async (platform) => {
    const client = new FakeUpdater()
    const feed = { version: '1.0.2' }
    serveFeed(client, feed)
    const service = createUpdaterService(client, { currentVersion: '1.0.0', platform, isPackaged: true })
    client.downloadUpdate.mockImplementationOnce(async () => {
      service.setServiceStatus({ maintenance: null, minimumVersion: '1.0.3' })
      client.emit('update-downloaded', updateInfo(feed.version))
    })
    await service.scheduledCheck()
    expect(service.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '1.0.2', requiredVersion: '1.0.3' })
    expect(() => service.install()).toThrow(/最低版本/)
    expect(client.quitAndInstall).not.toHaveBeenCalled()

    await expect(service.check({ manual: true })).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.0.2' })
    feed.version = '1.0.3'
    await expect(service.check({ manual: true })).resolves.toMatchObject({ phase: 'available', availableVersion: '1.0.3' })
    await service.download()
    expect(service.install()).toEqual({ accepted: true })
    expect(client.quitAndInstall).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('rechecks the minimum after quit preparation and before handing off the installer', async () => {
    const client = new FakeUpdater()
    let release!: () => void
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0', isPackaged: true, platform: 'win32',
      prepareInstallQuit: () => new Promise<void>((resolve) => { release = resolve }),
    })
    client.emit('update-downloaded', updateInfo('1.0.2'))
    expect(service.install()).toEqual({ accepted: true })
    service.setServiceStatus({ maintenance: null, minimumVersion: '1.0.3' })
    release()
    await Promise.resolve()
    expect(client.quitAndInstall).not.toHaveBeenCalled()
    expect(service.getState()).toMatchObject({ phase: 'downloaded', failedStep: 'install', requiredVersion: '1.0.3' })
    service.dispose()
  })

  it('exposes a stale Linux download without locking the app and finds a replacement on manual recheck', async () => {
    const client = new FakeUpdater()
    const feed = { version: '1.0.2' }
    serveFeed(client, feed)
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0', isPackaged: true, platform: 'linux', installMethod: 'system-installer',
      readAutoUpdate: () => false,
    })
    try {
      client.emit('update-downloaded', updateInfo(feed.version))
      service.setServiceStatus({ maintenance: null, minimumVersion: '1.0.3' })
      expect(service.getState()).toMatchObject({ requiredVersion: null, checkingMinimumVersion: true })
      await vi.waitFor(() => expect(service.getState().checkingMinimumVersion).not.toBe(true))
      expect(service.getState()).toMatchObject({ downloadedBelowMinimum: true, requiredVersion: null })
      expect(() => service.install()).toThrow(/最低版本/)
      feed.version = '1.0.3'
      await expect(service.check({ manual: true })).resolves.toMatchObject({ phase: 'available', availableVersion: '1.0.3' })
      expect(service.getState().downloadedBelowMinimum).toBeUndefined()
      expect(service.getState().downloadId).toBeUndefined()
      expect(client.downloadUpdate).not.toHaveBeenCalled()
    } finally {
      service.dispose()
    }
  })

  it('checks once for a replacement before allowing use and reopens the gate when the feed catches up', async () => {
    const client = new FakeUpdater()
    const feed = { version: '1.0.2' }
    serveFeed(client, feed)
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, readAutoUpdate: () => true })
    const status = { maintenance: null, minimumVersion: '1.0.3' }
    client.emit('update-downloaded', updateInfo('1.0.2'))
    service.setServiceStatus(status)
    expect(service.getState()).toMatchObject({ phase: 'downloaded', checkingMinimumVersion: true })
    expect(() => service.install()).toThrow(/最低版本/)
    service.setServiceStatus(status)
    await vi.waitFor(() => expect(service.getState().checkingMinimumVersion).not.toBe(true))
    expect(service.getState()).toMatchObject({ phase: 'downloaded', requiredVersion: '1.0.3', availableVersion: '1.0.2' })
    service.setServiceStatus(status)
    expect(client.checkForUpdates).toHaveBeenCalledOnce()
    expect(client.downloadUpdate).not.toHaveBeenCalled()
    expect(client.quitAndInstall).not.toHaveBeenCalled()

    feed.version = '1.0.3'
    await expect(service.scheduledCheck()).resolves.toMatchObject({
      phase: 'downloaded', availableVersion: '1.0.3', requiredVersion: '1.0.3',
    })
    expect(service.getState().checkingMinimumVersion).not.toBe(true)
    expect(client.checkForUpdates).toHaveBeenCalledTimes(2)
    expect(client.downloadUpdate).toHaveBeenCalledOnce()
    expect(client.quitAndInstall).not.toHaveBeenCalled()
    service.dispose()
  })

  it('ends the minimum recheck when the feed cannot be reached without handing off the stale package', async () => {
    const client = new FakeUpdater()
    serveFeed(client, { version: '1.0.2', error: new Error('test feed unavailable') })
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true })
    client.emit('update-downloaded', updateInfo('1.0.2'))
    service.setServiceStatus({ maintenance: null, minimumVersion: '1.0.3' })
    expect(service.getState().checkingMinimumVersion).toBe(true)
    await vi.waitFor(() => expect(service.getState().checkingMinimumVersion).not.toBe(true))
    expect(client.checkForUpdates).toHaveBeenCalledOnce()
    expect(() => service.install()).toThrow(/最低版本/)
    expect(client.quitAndInstall).not.toHaveBeenCalled()
    service.dispose()
  })

  it('never swaps a version that is being installed, counting down to install, or already handed to Squirrel', async () => {
    const installing = new FakeUpdater()
    const installingFeed = { version: '1.1.0' }
    serveFeed(installing, installingFeed)
    const installingService = createUpdaterService(installing, { currentVersion: '1.0.0', isPackaged: true, readAutoUpdate: () => true })
    await installingService.scheduledCheck()
    installingFeed.version = '1.2.0'
    clickInstall(installingService)
    await expect(installingService.scheduledCheck()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0' })
    expect(installing.checkForUpdates).toHaveBeenCalledOnce()
    installingService.dispose()

    const counting = new FakeUpdater()
    const countingFeed = { version: '1.1.0' }
    serveFeed(counting, countingFeed)
    const countingService = createUpdaterService(counting, { currentVersion: '1.0.0', isPackaged: true, readAutoUpdate: () => true })
    await countingService.scheduledCheck()
    countingFeed.version = '1.2.0'
    countingService.setLaunchInstallNotice({ version: '1.1.0', title: '星芒AI即将更新', body: '几秒后开始安装', installAt: 5_000 })
    await expect(countingService.scheduledCheck()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0' })
    expect(counting.checkForUpdates).toHaveBeenCalledOnce()
    countingService.dispose()

    const mac = new FakeMacUpdater()
    const macFeed = { version: '1.1.0' }
    serveFeed(mac, macFeed)
    const macService = createUpdaterService(mac, {
      currentVersion: '1.0.0',
      isPackaged: true,
      platform: 'darwin',
      readAutoUpdate: () => true,
      macInstallHandoff: macInstallHandoffFor(mac),
    })
    await macService.scheduledCheck()
    clickInstall(macService)
    mac.nativeUpdater.emit('error', new Error('Squirrel could not stage the update'))
    expect(macService.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0', failedStep: 'install' })
    macFeed.version = '1.2.0'
    await expect(macService.scheduledCheck()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0', failedStep: 'install' })
    expect(mac.checkForUpdates).toHaveBeenCalledOnce()
    macService.setServiceStatus({ maintenance: null, minimumVersion: '1.2.0' })
    await expect(macService.check()).resolves.toMatchObject({
      phase: 'downloaded', requiredVersion: '1.2.0', availableVersion: '1.1.0',
    })
    expect(macService.getState().checkingMinimumVersion).not.toBe(true)
    expect(mac.checkForUpdates).toHaveBeenCalledOnce()
    macService.dispose()
  })

  it('keeps the version it holds when an install starts while it is looking', async () => {
    const client = new FakeUpdater()
    const feed = { version: '1.1.0' }
    serveFeed(client, feed)
    const service = createUpdaterService(client, { currentVersion: '1.0.0', isPackaged: true, readAutoUpdate: () => true })
    await service.scheduledCheck()

    feed.version = '1.2.0'
    let answer: () => void = () => undefined
    client.checkForUpdates.mockImplementationOnce(() => new Promise((resolve) => {
      answer = () => {
        client.emit('update-available', updateInfo('1.2.0'))
        resolve({ isUpdateAvailable: true })
      }
    }))
    const scheduled = service.scheduledCheck()
    await vi.waitFor(() => expect(client.checkForUpdates).toHaveBeenCalledTimes(2))
    clickInstall(service)
    answer()
    await expect(scheduled).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0' })
    expect(client.quitAndInstall).toHaveBeenCalledOnce()
    expect(client.downloadUpdate).toHaveBeenCalledOnce()
    service.dispose()
  })
})

describe('retrying a background download that did not finish', () => {
  const MINUTE = 60_000
  const connectionReset = () => Object.assign(new Error('net::ERR_CONNECTION_RESET'), { code: 'ERR_CONNECTION_RESET' })
  const disconnected = () => Object.assign(new Error('net::ERR_INTERNET_DISCONNECTED'), { code: 'ERR_INTERNET_DISCONNECTED' })
  // builder-util-runtime 的 HttpError 长这样：状态码在 statusCode 上。
  const httpError = (statusCode: number) => Object.assign(new Error(`HTTP error: ${statusCode}`), { name: 'HttpError', statusCode, code: `HTTP_ERROR_${statusCode}` })

  // 更新目录一直列着 1.1.0：feed.checkError 在时检查没查成；下载按 feed.downloads 依次失败，排完了就下好。
  function serveFlakyFeed(client: FakeUpdater, feed: { checkError?: Error; downloads: Error[] }): void {
    client.checkForUpdates.mockImplementation(async () => {
      client.emit('checking-for-update')
      if (feed.checkError) {
        client.emit('error', feed.checkError)
        throw feed.checkError
      }
      client.emit('update-available', updateInfo('1.1.0'))
      return { isUpdateAvailable: true }
    })
    client.downloadUpdate.mockImplementation(async () => {
      const failure = feed.downloads.shift()
      if (failure) throw failure
      client.emit('update-downloaded', updateInfo('1.1.0'))
    })
  }

  function flakyService(feed: { checkError?: Error; downloads: Error[] }, runtime: Partial<UpdaterRuntime> = {}) {
    const client = new FakeUpdater()
    serveFlakyFeed(client, feed)
    const retries: UpdateDownloadRetry[] = []
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      readAutoUpdate: () => true,
      downloadRetryScheduled: (retry) => { retries.push(retry) },
      ...runtime,
    })
    return { client, service, retries }
  }

  it('waits longer before each retry and runs out after a few', () => {
    expect(updateDownloadRetryDelaysMs).toEqual([5 * MINUTE, 15 * MINUTE, 45 * MINUTE])
    expect(resolveDownloadRetryDelay(0)).toBe(5 * MINUTE)
    expect(resolveDownloadRetryDelay(1)).toBe(15 * MINUTE)
    expect(resolveDownloadRetryDelay(2)).toBe(45 * MINUTE)
    expect(resolveDownloadRetryDelay(3)).toBeNull()
    expect(resolveDownloadRetryDelay(-1)).toBeNull()
    expect(resolveDownloadRetryDelay(0.5)).toBeNull()
  })

  it('only retries failures that waiting a while can fix', () => {
    expect(isTransientDownloadFailure(connectionReset())).toBe(true)
    expect(isTransientDownloadFailure(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).toBe(true)
    expect(isTransientDownloadFailure(new Error('net::ERR_NETWORK_CHANGED'))).toBe(true)
    expect(isTransientDownloadFailure(new Error('net::ERR_TIMED_OUT'))).toBe(true)
    expect(isTransientDownloadFailure(disconnected())).toBe(true)
    expect(isTransientDownloadFailure(httpError(502))).toBe(true)
    expect(isTransientDownloadFailure(httpError(500))).toBe(true)
    expect(isTransientDownloadFailure(Object.assign(new Error('download failed'), { cause: httpError(503) }))).toBe(true)
    // 门户认证、证书、磁盘、权限、更新目录里没有这个包：过几分钟还是一样，留给三小时那次。
    expect(isTransientDownloadFailure(httpError(404))).toBe(false)
    expect(isTransientDownloadFailure(httpError(403))).toBe(false)
    expect(isTransientDownloadFailure(new Error('net::ERR_CERT_AUTHORITY_INVALID'))).toBe(false)
    expect(isTransientDownloadFailure(new Error('net::ERR_CERT_DATE_INVALID'))).toBe(false)
    expect(isTransientDownloadFailure(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }))).toBe(false)
    expect(isTransientDownloadFailure(Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' }))).toBe(false)
    expect(isTransientDownloadFailure(new Error('sha512 checksum mismatch, expected a, got b'))).toBe(false)
    expect(isTransientDownloadFailure(null)).toBe(false)
    expect(isTransientDownloadFailure('boom')).toBe(false)
  })

  it('downloads again a few minutes after the connection drops instead of waiting for the three-hour check', async () => {
    vi.useFakeTimers()
    try {
      const { client, service, retries } = flakyService({ downloads: [connectionReset()] })
      await expect(service.scheduledCheck()).resolves.toMatchObject({ phase: 'error', failedStep: 'download', availableVersion: '1.1.0' })
      expect(retries).toEqual([{ version: '1.1.0', attempt: 1, delayMs: 5 * MINUTE, failedStep: 'download' }])

      await vi.advanceTimersByTimeAsync(5 * MINUTE - 1)
      expect(client.checkForUpdates).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(1)
      await vi.waitFor(() => expect(service.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0', error: null }))
      expect(client.checkForUpdates).toHaveBeenCalledTimes(2)
      expect(client.downloadUpdate).toHaveBeenCalledTimes(2)
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('backs off between retries and leaves the version to the three-hour check once they run out', async () => {
    vi.useFakeTimers()
    try {
      const feed = { downloads: [connectionReset(), httpError(502), connectionReset(), connectionReset(), connectionReset()] }
      const { client, service, retries } = flakyService(feed)
      await service.scheduledCheck()
      await vi.advanceTimersByTimeAsync(5 * MINUTE)
      await vi.advanceTimersByTimeAsync(15 * MINUTE)
      await vi.advanceTimersByTimeAsync(45 * MINUTE)
      expect(client.downloadUpdate).toHaveBeenCalledTimes(4)
      expect(retries.map((retry) => [retry.attempt, retry.delayMs])).toEqual([[1, 5 * MINUTE], [2, 15 * MINUTE], [3, 45 * MINUTE]])

      await vi.advanceTimersByTimeAsync(3 * 60 * MINUTE)
      expect(client.downloadUpdate).toHaveBeenCalledTimes(4)
      expect(service.getState()).toMatchObject({ phase: 'error', failedStep: 'download', availableVersion: '1.1.0' })
      // 三小时那次还是没下成：这一版的补试已经用完，不再排。
      await service.scheduledCheck()
      expect(client.downloadUpdate).toHaveBeenCalledTimes(5)
      expect(retries).toHaveLength(3)
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not retry while auto-update is off or when waiting would not help', async () => {
    vi.useFakeTimers()
    try {
      const cases: Array<{ autoUpdate: boolean; failure: Error }> = [
        { autoUpdate: false, failure: connectionReset() },
        { autoUpdate: true, failure: httpError(404) },
        { autoUpdate: true, failure: Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }) },
        { autoUpdate: true, failure: new Error('net::ERR_CERT_AUTHORITY_INVALID') },
      ]
      for (const { autoUpdate, failure } of cases) {
        const { client, service, retries } = flakyService({ downloads: [failure] }, { readAutoUpdate: () => autoUpdate })
        await service.check()
        await expect(service.download()).resolves.toMatchObject({ phase: 'error', failedStep: 'download' })
        await vi.advanceTimersByTimeAsync(60 * MINUTE)
        expect(client.checkForUpdates).toHaveBeenCalledOnce()
        expect(retries).toEqual([])
        service.dispose()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps retrying when the retry cannot reach the update feed either', async () => {
    vi.useFakeTimers()
    try {
      const feed: { checkError?: Error; downloads: Error[] } = { downloads: [connectionReset()] }
      const { client, service, retries } = flakyService(feed)
      await service.scheduledCheck()
      feed.checkError = disconnected()
      await vi.advanceTimersByTimeAsync(5 * MINUTE)
      expect(service.getState()).toMatchObject({ phase: 'error', failedStep: 'check', availableVersion: '1.1.0' })
      expect(retries.at(-1)).toEqual({ version: '1.1.0', attempt: 2, delayMs: 15 * MINUTE, failedStep: 'check' })

      // 网回来了：下一次补试照常查到、下好。
      delete feed.checkError
      await vi.advanceTimersByTimeAsync(15 * MINUTE)
      await vi.waitFor(() => expect(service.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0' }))
      expect(client.checkForUpdates).toHaveBeenCalledTimes(3)
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not start retrying over a failed check alone, and a download the user starts meanwhile does not use one up', async () => {
    vi.useFakeTimers()
    try {
      const feed: { checkError?: Error; downloads: Error[] } = { checkError: disconnected(), downloads: [connectionReset(), connectionReset()] }
      const { client, service, retries } = flakyService(feed)
      // 只是三小时那次没查成：照旧等下一轮。
      await expect(service.scheduledCheck()).resolves.toMatchObject({ phase: 'error', failedStep: 'check' })
      await vi.advanceTimersByTimeAsync(60 * MINUTE)
      expect(client.checkForUpdates).toHaveBeenCalledOnce()
      expect(retries).toEqual([])

      delete feed.checkError
      await expect(service.scheduledCheck()).resolves.toMatchObject({ phase: 'error', failedStep: 'download' })
      expect(retries).toHaveLength(1)
      // 排着补试时客户自己点了「重新下载」，又没下成：还是排着的那一次，不另排、不多算。
      await vi.advanceTimersByTimeAsync(MINUTE)
      await service.check()
      await expect(service.download()).resolves.toMatchObject({ phase: 'error', failedStep: 'download' })
      expect(retries).toHaveLength(1)

      await vi.advanceTimersByTimeAsync(4 * MINUTE)
      await vi.waitFor(() => expect(service.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0' }))
      expect(client.downloadUpdate).toHaveBeenCalledTimes(3)
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops a pending retry once the user got the version down, the package failed its check, or the updater shut down', async () => {
    vi.useFakeTimers()
    try {
      // 客户自己下好了：到点时已经不是那次失败的局面，不再查。
      const fixed = flakyService({ downloads: [connectionReset()] })
      await fixed.service.scheduledCheck()
      await fixed.service.check()
      await expect(fixed.service.download()).resolves.toMatchObject({ phase: 'downloaded' })
      await vi.advanceTimersByTimeAsync(60 * MINUTE)
      expect(fixed.client.checkForUpdates).toHaveBeenCalledTimes(2)
      fixed.service.dispose()

      // 下好了却核对不过：不是网络的事，排着的那次也取消。
      const downloadedFile = '/cache/XingMang-AI-Manager-1.1.0-Setup.exe'
      const rejected = flakyService({ downloads: [connectionReset()] }, { verifyPackageDigest: async () => false })
      await rejected.service.scheduledCheck()
      rejected.client.downloadUpdate.mockImplementationOnce(async () => {
        rejected.client.emit('update-downloaded', {
          ...updateInfo('1.1.0'),
          files: [{ url: 'XingMang-AI-Manager-1.1.0-Setup.exe', sha512: 'manifest-digest', size: 42 }],
          downloadedFile,
        })
      })
      await rejected.service.check()
      await rejected.service.download()
      await vi.waitFor(() => expect(rejected.service.getState()).toMatchObject({ phase: 'error', error: { code: 'UPDATE_PACKAGE_DIGEST_MISMATCH' } }))
      await vi.advanceTimersByTimeAsync(60 * MINUTE)
      expect(rejected.client.checkForUpdates).toHaveBeenCalledTimes(2)
      rejected.service.dispose()

      const closed = flakyService({ downloads: [connectionReset()] })
      await closed.service.scheduledCheck()
      closed.service.dispose()
      await vi.advanceTimersByTimeAsync(60 * MINUTE)
      expect(closed.client.checkForUpdates).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the updater session direct retry shared with the service status file (PX-1)', () => {
  function recordingSession() {
    const modes: string[] = []
    const setProxy = vi.fn(async (mode: 'direct' | 'system') => { modes.push(mode) })
    return { modes, setProxy }
  }

  it('switches to direct for a retry and back to the system proxy once it is over', async () => {
    const session = recordingSession()
    const shared = createSharedDirectRetry(session.setProxy)
    await shared.retryWithoutProxy()
    await shared.restoreProxy()
    expect(session.modes).toEqual(['direct', 'system'])
  })

  it('stays direct until the last of two overlapping retries is over', async () => {
    const session = recordingSession()
    const shared = createSharedDirectRetry(session.setProxy)
    // 下载在直连上重下时，定时读状态文件也撞上代理连不上、也改直连再读一次：先读完的不能把正在直连的下载甩回代理。
    await shared.retryWithoutProxy()
    await shared.retryWithoutProxy()
    await shared.restoreProxy()
    expect(session.modes).toEqual(['direct', 'direct'])
    await shared.restoreProxy()
    expect(session.modes).toEqual(['direct', 'direct', 'system'])
  })

  it('still counts a retry whose switch to direct failed, so its restore keeps the pair balanced', async () => {
    const session = recordingSession()
    session.setProxy.mockRejectedValueOnce(new Error('setProxy failed'))
    const shared = createSharedDirectRetry(session.setProxy)
    await expect(shared.retryWithoutProxy()).rejects.toThrow('setProxy failed')
    await shared.retryWithoutProxy()
    await shared.restoreProxy()
    expect(session.modes).toEqual(['direct'])
    await shared.restoreProxy()
    expect(session.modes).toEqual(['direct', 'system'])
  })

  it('puts the session back on the system proxy when restore is called without a retry', async () => {
    const session = recordingSession()
    const shared = createSharedDirectRetry(session.setProxy)
    await shared.restoreProxy()
    await shared.retryWithoutProxy()
    await shared.restoreProxy()
    expect(session.modes).toEqual(['system', 'direct', 'system'])
  })

  it('lets the updater service retry its check off the proxy through the shared switch', async () => {
    const session = recordingSession()
    const shared = createSharedDirectRetry(session.setProxy)
    const client = new FakeUpdater()
    client.checkForUpdates.mockRejectedValueOnce(new Error('net::ERR_PROXY_CONNECTION_FAILED'))
    client.checkForUpdates.mockImplementationOnce(async () => {
      expect(session.modes).toEqual(['direct'])
      client.emit('update-not-available', updateInfo('1.0.0'))
    })
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      retryWithoutProxy: shared.retryWithoutProxy,
      restoreProxy: shared.restoreProxy,
    })

    await expect(service.check()).resolves.toMatchObject({ phase: 'not-available', error: null })
    expect(session.modes).toEqual(['direct', 'system'])
    service.dispose()
  })
})

describe('a newer version that would not fit on the disk while one is downloaded', () => {
  const MB = 1024 ** 2
  const sizedInfo = (version: string) => ({ ...updateInfo(version), files: [{ url: `XingMang-AI-Manager-${version}-Setup.exe`, sha512: 'x', size: 200 * MB }] })

  // 更新目录列着 feed.version，每个版本的安装包 200 MB（下载前要空出 600 MB）。下载落下的是这会儿列着的那一版。
  function serveSizedFeed(client: FakeUpdater, feed: { version: string }): void {
    client.checkForUpdates.mockImplementation(async () => {
      client.emit('checking-for-update')
      client.emit('update-available', sizedInfo(feed.version))
      return { isUpdateAvailable: true }
    })
    client.downloadUpdate.mockImplementation(async () => {
      client.emit('update-downloaded', sizedInfo(feed.version))
    })
  }

  it('keeps the downloaded version installable instead of swapping it for one there is no room to download', async () => {
    const client = new FakeUpdater()
    const feed = { version: '1.1.0' }
    serveSizedFeed(client, feed)
    let freeBytes: number | null = 2048 * MB
    const skipped = vi.fn()
    const superseded = vi.fn()
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      readAutoUpdate: () => true,
      readFreeDiskBytes: async () => freeBytes,
      diskShortfallSkipped: skipped,
      downloadedSuperseded: superseded,
    })
    await expect(service.scheduledCheck()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0' })

    feed.version = '1.2.0'
    freeBytes = 380 * MB
    const phases: string[] = []
    service.subscribe((state) => phases.push(`${state.phase} ${state.availableVersion}`))
    await expect(service.scheduledCheck()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0', error: null, diskShortfall: null })
    expect(phases).toEqual([])
    expect(skipped).toHaveBeenCalledWith({ neededBytes: 600 * MB, freeBytes: 380 * MB }, '1.2.0')
    expect(superseded).not.toHaveBeenCalled()
    expect(client.downloadUpdate).toHaveBeenCalledOnce()
    expect(service.install()).toEqual({ accepted: true })
    service.dispose()
  })

  it('swaps it at the next scheduled check once there is room again, or when the free space cannot be read', async () => {
    for (const readable of [true, false]) {
      const client = new FakeUpdater()
      const feed = { version: '1.1.0' }
      serveSizedFeed(client, feed)
      let freeBytes = 380 * MB
      const service = createUpdaterService(client, {
        currentVersion: '1.0.0',
        isPackaged: true,
        readAutoUpdate: () => true,
        readFreeDiskBytes: async () => {
          if (!readable && feed.version === '1.2.0') throw new Error('statfs failed')
          return freeBytes
        },
      })
      freeBytes = 2048 * MB
      await service.scheduledCheck()
      feed.version = '1.2.0'
      freeBytes = 380 * MB
      if (readable) {
        await expect(service.scheduledCheck()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0' })
        freeBytes = 2048 * MB
      }
      // 量不出来照旧当够，跟下载前量盘一样，不能自己变成更新换不上新版本的原因。
      await expect(service.scheduledCheck()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.2.0', error: null })
      expect(client.downloadUpdate).toHaveBeenCalledTimes(2)
      service.dispose()
    }
  })

  it('still swaps one that falls short of the minimum, showing how much room the required version needs', async () => {
    const client = new FakeUpdater()
    const feed = { version: '1.1.0' }
    serveSizedFeed(client, feed)
    let freeBytes = 2048 * MB
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      readAutoUpdate: () => true,
      readFreeDiskBytes: async () => freeBytes,
    })
    await service.scheduledCheck()

    feed.version = '1.2.0'
    freeBytes = 380 * MB
    service.setServiceStatus({ maintenance: null, minimumVersion: '1.2.0' })
    await vi.waitFor(() => expect(service.getState()).toMatchObject({
      phase: 'available',
      availableVersion: '1.2.0',
      requiredVersion: '1.2.0',
      diskShortfall: { neededBytes: 600 * MB, freeBytes: 380 * MB },
    }))
    expect(client.downloadUpdate).toHaveBeenCalledOnce()
    service.dispose()
  })
})

describe('Windows install handoff (S01)', () => {
  const setupFile = 'C:\\Users\\测试 用户\\下载 目录\\XingMang-AI-Manager-1.1.0-Setup.exe'
  const digest = Buffer.alloc(64, 7).toString('base64')
  const setupInfo = (version = '1.1.0') => ({
    ...updateInfo(version),
    files: [{ url: `XingMang-AI-Manager-${version}-Setup.exe`, sha512: digest, size: 4242 }],
    downloadedFile: setupFile,
  })
  type Handoff = NonNullable<UpdaterRuntime['windowsInstallHandoff']>
  const windowsRuntime = (overrides: Partial<UpdaterRuntime> = {}) => ({
    currentVersion: '1.0.0',
    isPackaged: true,
    platform: 'win32' as NodeJS.Platform,
    windowsInstallHandoff: vi.fn<Handoff>(async () => ({ kind: 'verified' })),
    quitForInstall: vi.fn(),
    prepareInstallQuit: vi.fn(() => undefined),
    installQuitAborted: vi.fn(),
    ...overrides,
    verifyPackageDigest: vi.fn(async (_filePath: string, _expected: string) => true),
  })

  async function downloaded(runtime: ReturnType<typeof windowsRuntime>) {
    const client = new FakeUpdater()
    const service = createUpdaterService(client, runtime)
    client.emit('update-downloaded', setupInfo())
    await vi.waitFor(() => expect(service.getState().phase).toBe('downloaded'))
    return { client, service }
  }

  it('hands the package and the digest it was verified with to the handoff, then quits once, never through electron-updater', async () => {
    const runtime = windowsRuntime()
    const { client, service } = await downloaded(runtime)
    expect(service.install()).toEqual({ accepted: true })
    await vi.waitFor(() => expect(runtime.quitForInstall).toHaveBeenCalledOnce())
    expect(runtime.verifyPackageDigest).toHaveBeenNthCalledWith(2, setupFile, digest)
    expect(runtime.windowsInstallHandoff).toHaveBeenCalledWith(
      { path: setupFile, sha512: digest, size: 4242, version: '1.1.0', canLaunch: expect.any(Function) },
      expect.any(AbortSignal),
    )
    expect(client.quitAndInstall).not.toHaveBeenCalled()
    expect(runtime.installQuitAborted).not.toHaveBeenCalled()
    expect(service.getState()).toMatchObject({ phase: 'downloaded', error: null })
    service.dispose()
  })

  it('does not hand Windows a package that fell below the minimum during the final digest check', async () => {
    const runtime = windowsRuntime()
    const { service } = await downloaded(runtime)
    try {
      runtime.verifyPackageDigest.mockImplementationOnce(async () => {
        service.setServiceStatus({ maintenance: null, minimumVersion: '1.2.0' })
        return true
      })
      clickInstall(service)
      await new Promise((resolve) => setImmediate(resolve))
      expect(runtime.windowsInstallHandoff).not.toHaveBeenCalled()
      expect(runtime.quitForInstall).not.toHaveBeenCalled()
      expect(runtime.installQuitAborted).toHaveBeenCalledOnce()
      expect(service.getState()).toMatchObject({
        phase: 'downloaded', failedStep: 'install', error: { code: 'UPDATE_BELOW_MINIMUM' },
      })
    } finally {
      service.dispose()
    }
  })

  it.each(['EBUSY', 'EPERM', 'EACCES'])('waits for a Windows package locked with %s at both digest checks', async (code) => {
    const client = new FakeUpdater()
    const verifyPackageSignature = vi.fn(() => ({ ok: true as const }))
    const runtime = windowsRuntime({ verifyPackageSignature })
    const service = createUpdaterService(client, runtime)
    const locked = Object.assign(new Error('locked'), { code })
    vi.useFakeTimers()
    try {
      runtime.verifyPackageDigest.mockRejectedValueOnce(locked)
      client.emit('update-downloaded', setupInfo())
      await vi.advanceTimersByTimeAsync(0)
      expect(runtime.verifyPackageDigest).toHaveBeenCalledOnce()
      expect(verifyPackageSignature).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(service.getState().phase).toBe('downloaded')
      expect(verifyPackageSignature).toHaveBeenCalledOnce()

      runtime.verifyPackageDigest.mockRejectedValueOnce(locked)
      service.install()
      await vi.advanceTimersByTimeAsync(0)
      expect(runtime.windowsInstallHandoff).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(runtime.verifyPackageDigest).toHaveBeenCalledTimes(4)
      expect(runtime.windowsInstallHandoff).toHaveBeenCalledOnce()
      expect(client.downloadUpdate).not.toHaveBeenCalled()
    } finally {
      service.dispose()
      vi.useRealTimers()
    }
  })

  it('keeps a locked, unverified download for local verification against the next matching offer', async () => {
    const client = new FakeUpdater()
    const verifyPackageSignature = vi.fn(() => ({ ok: true as const }))
    const runtime = windowsRuntime({ verifyPackageSignature })
    const service = createUpdaterService(client, runtime)
    vi.useFakeTimers()
    try {
      runtime.verifyPackageDigest.mockRejectedValue(Object.assign(new Error(setupFile), { code: 'EBUSY' }))
      client.emit('update-available', setupInfo())
      client.emit('update-downloaded', setupInfo())
      await vi.advanceTimersByTimeAsync(2_000)
      expect(service.getState()).toMatchObject({
        phase: 'error', failedStep: 'download', error: { message: expect.stringContaining('文件正被别的程序占用') },
      })
      expect(service.getState().error?.message).not.toMatch(/重新下载|测试 用户/)
      expect(verifyPackageSignature).not.toHaveBeenCalled()
      expect(() => service.install()).toThrow('更新尚未下载并校验完成')

      const offer = setupInfo()
      const entry = { ...offer.files[0], signature: 'fresh' }
      client.checkForUpdates.mockImplementation(async () => {
        client.emit('update-available', { ...updateInfo(), files: [entry] })
      })
      runtime.verifyPackageDigest.mockResolvedValue(true)
      await service.check({ manual: true })
      await service.download()
      expect(client.downloadUpdate).not.toHaveBeenCalled()
      expect(runtime.verifyPackageDigest).toHaveBeenLastCalledWith(setupFile, digest)
      expect(verifyPackageSignature).toHaveBeenCalledWith('1.1.0', entry)
      expect(service.getState().phase).toBe('downloaded')
    } finally {
      service.dispose()
      vi.useRealTimers()
    }
  })

  it.each(['new digest', 'bad signature'] as const)('does not carry trust across a locked download and a %s', async (change) => {
    const client = new FakeUpdater()
    const verifyPackageSignature = vi.fn(() => ({
      ok: false as const, code: 'UPDATE_SIGNATURE_INVALID' as const, message: '签名无效',
    }))
    const runtime = windowsRuntime({ verifyPackageSignature })
    const service = createUpdaterService(client, runtime)
    vi.useFakeTimers()
    try {
      runtime.verifyPackageDigest.mockRejectedValue(Object.assign(new Error('locked'), { code: 'EPERM' }))
      client.emit('update-downloaded', setupInfo())
      await vi.advanceTimersByTimeAsync(2_000)
      expect(service.getState().error?.code).toBe('UPDATE_PACKAGE_BUSY')
      runtime.verifyPackageDigest.mockResolvedValue(true)
      runtime.verifyPackageDigest.mockClear()
      const offer = setupInfo()
      if (change === 'new digest') offer.files[0].sha512 = 'replacement'
      client.emit('update-available', offer)
      await service.download()
      if (change === 'new digest') {
        expect(client.downloadUpdate).toHaveBeenCalledOnce()
        expect(runtime.verifyPackageDigest).not.toHaveBeenCalled()
      } else {
        expect(client.downloadUpdate).not.toHaveBeenCalled()
        expect(verifyPackageSignature).toHaveBeenCalledOnce()
        expect(service.getState().error?.code).toBe('UPDATE_SIGNATURE_INVALID')
      }
      expect(() => service.install()).toThrow('更新尚未下载并校验完成')
      expect(runtime.windowsInstallHandoff).not.toHaveBeenCalled()
    } finally {
      service.dispose()
      vi.useRealTimers()
    }
  })

  it('stops retrying a locked package superseded during download or withdrawn during installation', async () => {
    const client = new FakeUpdater()
    const runtime = windowsRuntime()
    const service = createUpdaterService(client, runtime)
    const locked = Object.assign(new Error('locked'), { code: 'EBUSY' })
    vi.useFakeTimers()
    try {
      runtime.verifyPackageDigest.mockRejectedValueOnce(locked)
      client.emit('update-downloaded', setupInfo())
      await vi.advanceTimersByTimeAsync(0)
      client.emit('update-downloaded', setupInfo('1.2.0'))
      await vi.advanceTimersByTimeAsync(1_000)
      expect(service.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '1.2.0', error: null })
      expect(runtime.verifyPackageDigest).toHaveBeenCalledTimes(2)

      runtime.verifyPackageDigest.mockRejectedValueOnce(locked)
      service.install()
      await vi.advanceTimersByTimeAsync(0)
      service.setServiceStatus({ maintenance: null, badVersions: ['1.2.0'], rollout: null })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(runtime.verifyPackageDigest).toHaveBeenCalledTimes(3)
      expect(service.getState()).toMatchObject({ phase: 'idle', availableVersion: null })
      expect(runtime.installQuitAborted).toHaveBeenCalledOnce()
      expect(runtime.windowsInstallHandoff).not.toHaveBeenCalled()
    } finally {
      service.dispose()
      vi.useRealTimers()
    }
  })

  it('keeps the verified package when the final read stays locked but refuses changed bytes on retry', async () => {
    const runtime = windowsRuntime()
    const { service } = await downloaded(runtime)
    vi.useFakeTimers()
    try {
      runtime.verifyPackageDigest.mockRejectedValue(Object.assign(new Error('locked'), { code: 'EACCES' }))
      service.install()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(service.getState()).toMatchObject({
        phase: 'downloaded', failedStep: 'install', error: { message: expect.stringContaining('文件正被别的程序占用') },
      })
      expect(service.getState().installHandoffLocked).toBeUndefined()
      expect(runtime.installQuitAborted).toHaveBeenCalledOnce()
      runtime.verifyPackageDigest.mockResolvedValueOnce(false)
      service.install()
      await vi.advanceTimersByTimeAsync(0)
      expect(service.getState()).toMatchObject({ phase: 'error', error: { code: 'UPDATE_PACKAGE_CHANGED' } })
      expect(runtime.windowsInstallHandoff).not.toHaveBeenCalled()
      expect(runtime.quitForInstall).not.toHaveBeenCalled()
    } finally {
      service.dispose()
      vi.useRealTimers()
    }
  })

  it('stops before any elevation prompt when the package no longer matches what was verified, and goes back to downloading', async () => {
    const runtime = windowsRuntime()
    const { client, service } = await downloaded(runtime)
    runtime.verifyPackageDigest.mockResolvedValueOnce(false)
    clickInstall(service)
    await vi.waitFor(() => expect(service.getState().phase).toBe('error'))
    expect(service.getState()).toMatchObject({ failedStep: 'download', error: { code: 'UPDATE_PACKAGE_CHANGED', message: updatePackageChangedMessage } })
    expect(runtime.windowsInstallHandoff).not.toHaveBeenCalled()
    expect(client.quitAndInstall).not.toHaveBeenCalled()
    expect(runtime.quitForInstall).not.toHaveBeenCalled()
    expect(runtime.installQuitAborted).toHaveBeenCalledOnce()
    // The package is gone for good: installing again is refused until it is downloaded again.
    expect(() => service.install()).toThrow('更新尚未下载并校验完成')
    service.dispose()
  })

  it('treats a package that could not be re-read as changed, and a deleted one as missing', async () => {
    for (const [failure, code] of [
      [new Error('更新安装包存在多个硬链接'), 'UPDATE_PACKAGE_CHANGED'],
      [Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' }), 'UPDATE_PACKAGE_PATH_MISSING'],
    ] as const) {
      const runtime = windowsRuntime()
      const { service } = await downloaded(runtime)
      runtime.verifyPackageDigest.mockRejectedValueOnce(failure)
      clickInstall(service)
      await vi.waitFor(() => expect(service.getState().phase).toBe('error'))
      expect(service.getState()).toMatchObject({ failedStep: 'download', error: { code } })
      expect(runtime.windowsInstallHandoff).not.toHaveBeenCalled()
      expect(runtime.installQuitAborted).toHaveBeenCalledOnce()
      service.dispose()
    }
  })

  it('goes back to downloading without quitting when the elevated check finds a different package', async () => {
    const runtime = windowsRuntime({ windowsInstallHandoff: vi.fn<Handoff>(async () => ({ kind: 'mismatch' })) })
    const { service } = await downloaded(runtime)
    clickInstall(service)
    await vi.waitFor(() => expect(service.getState().phase).toBe('error'))
    expect(service.getState()).toMatchObject({ failedStep: 'download', error: { code: 'UPDATE_PACKAGE_CHANGED', message: updatePackageChangedMessage } })
    expect(runtime.quitForInstall).not.toHaveBeenCalled()
    expect(runtime.installQuitAborted).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('keeps the verified package after a cancelled prompt and runs the whole handoff again on the next click', async () => {
    const handoff = vi.fn<Handoff>()
      .mockResolvedValueOnce({ kind: 'cancelled' })
      .mockResolvedValueOnce({ kind: 'verified' })
    const runtime = windowsRuntime({ windowsInstallHandoff: handoff })
    const { service } = await downloaded(runtime)
    clickInstall(service)
    await vi.waitFor(() => expect(service.getState().error?.code).toBe('UPDATE_INSTALL_CANCELLED'))
    expect(service.getState()).toMatchObject({ phase: 'downloaded', failedStep: 'install', error: { message: updateInstallCancelledMessage } })
    expect(runtime.installQuitAborted).toHaveBeenCalledOnce()
    expect(runtime.quitForInstall).not.toHaveBeenCalled()

    expect(service.install()).toEqual({ accepted: true })
    await vi.waitFor(() => expect(runtime.quitForInstall).toHaveBeenCalledOnce())
    expect(handoff).toHaveBeenCalledTimes(2)
    // Checked once when downloaded and once again before each handoff.
    expect(runtime.verifyPackageDigest).toHaveBeenCalledTimes(3)
    expect(runtime.prepareInstallQuit).toHaveBeenCalledTimes(2)
    service.dispose()
  })

  it.each(['安装脚本没有启动', '提权请求退出码 5', '安装脚本停在 failed'])('reports a failed handoff without assuming a cancelled prompt (%s)', async (reason) => {
    const runtime = windowsRuntime({ windowsInstallHandoff: vi.fn<Handoff>(async () => ({ kind: 'failed', reason })) })
    const { service } = await downloaded(runtime)
    clickInstall(service)
    await vi.waitFor(() => expect(service.getState().error?.code).toBe('UPDATE_HANDOFF_FAILED'))
    expect(service.getState()).toMatchObject({
      phase: 'downloaded',
      failedStep: 'install',
      error: { message: expect.stringContaining('重新安装'), detail: reason },
    })
    expect(service.getState().error?.message).not.toMatch(/授权窗口|「是」|取消|退出码/)
    expect(runtime.quitForInstall).not.toHaveBeenCalled()
    expect(runtime.installQuitAborted).toHaveBeenCalledOnce()
    expect(service.install()).toEqual({ accepted: true })
    service.dispose()
  })

  it('sends a machine whose PowerShell refused the handoff script to the download page instead of the consent prompt', async () => {
    const runtime = windowsRuntime({ windowsInstallHandoff: vi.fn<Handoff>(async () => ({ kind: 'blocked', reason: 'PowerShell 未运行安装脚本（退出码 1）' })) })
    const { client, service } = await downloaded(runtime)
    clickInstall(service)
    await vi.waitFor(() => expect(service.getState().error?.code).toBe(updateHandoffBlockedCode))
    expect(service.getState()).toMatchObject({
      phase: 'downloaded',
      failedStep: 'install',
      error: { code: 'UPDATE_HANDOFF_BLOCKED', message: updateHandoffBlockedMessage, detail: 'PowerShell 未运行安装脚本（退出码 1）' },
    })
    expect(updateHandoffBlockedMessage).toContain('「打开下载页」')
    expect(updateHandoffBlockedMessage).not.toMatch(/授权窗口|重新安装/)
    // No fallback to another way of installing: the checks the handoff adds stay in force.
    expect(client.quitAndInstall).not.toHaveBeenCalled()
    expect(runtime.quitForInstall).not.toHaveBeenCalled()
    expect(runtime.installQuitAborted).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('says the app did not close once the script has stopped waiting for it', async () => {
    const runtime = windowsRuntime({ windowsHandoffQuitTimeoutMs: 20 })
    const { service } = await downloaded(runtime)
    clickInstall(service)
    // A real 20 ms timer: a loaded Windows runner can hold it well past waitFor's default second.
    await vi.waitFor(() => expect(service.getState().error?.code).toBe(updateHandoffQuitTimeoutCode), { timeout: 10_000 })
    expect(service.getState()).toMatchObject({ phase: 'downloaded', failedStep: 'install', error: { message: updateInstallNotQuitMessage } })
    expect(runtime.quitForInstall).toHaveBeenCalledOnce()
    expect(runtime.installQuitAborted).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('stops the active Windows handoff on disposal without resuming the closing app', async () => {
    let finish: () => void = () => undefined
    const handoff = vi.fn<Handoff>(() => new Promise((resolve) => { finish = () => resolve({ kind: 'verified' }) }))
    const runtime = windowsRuntime({ windowsInstallHandoff: handoff })
    const { service } = await downloaded(runtime)
    clickInstall(service)
    await vi.waitFor(() => expect(handoff).toHaveBeenCalledOnce())
    const signal = handoff.mock.calls[0][1]
    service.dispose()
    finish()
    await Promise.resolve()

    expect(signal?.aborted).toBe(true)
    expect(runtime.quitForInstall).not.toHaveBeenCalled()
    expect(runtime.installQuitAborted).not.toHaveBeenCalled()
  })

  it('ignores an obsolete install preparation that resolves after a retry', async () => {
    let finish: () => void = () => undefined
    const prepare = vi.fn<NonNullable<UpdaterRuntime['prepareInstallQuit']>>()
      .mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve }))
      .mockResolvedValueOnce(undefined)
    const runtime = windowsRuntime({ prepareInstallQuit: prepare })
    const { client, service } = await downloaded(runtime)
    try {
      clickInstall(service)
      client.emit('error', new Error('first install failed'))
      clickInstall(service)
      await vi.waitFor(() => expect(runtime.quitForInstall).toHaveBeenCalledOnce())
      finish()
      await new Promise((resolve) => setImmediate(resolve))

      expect(runtime.installQuitAborted).toHaveBeenCalledOnce()
      expect(runtime.windowsInstallHandoff).toHaveBeenCalledOnce()
      expect(runtime.quitForInstall).toHaveBeenCalledOnce()
    } finally {
      service.dispose()
    }
  })

  it('ignores an obsolete digest result without undoing the new install', async () => {
    let finish: (unchanged: boolean) => void = () => undefined
    const runtime = windowsRuntime()
    const { client, service } = await downloaded(runtime)
    runtime.verifyPackageDigest.mockImplementationOnce(() => new Promise<boolean>((resolve) => { finish = resolve }))
    try {
      clickInstall(service)
      client.emit('error', new Error('first install failed'))
      clickInstall(service)
      await vi.waitFor(() => expect(runtime.quitForInstall).toHaveBeenCalledOnce())
      finish(false)
      await new Promise((resolve) => setImmediate(resolve))

      expect(service.getState()).toMatchObject({ phase: 'downloaded', error: null })
      expect(runtime.installQuitAborted).toHaveBeenCalledOnce()
      expect(runtime.windowsInstallHandoff).toHaveBeenCalledOnce()
    } finally {
      service.dispose()
    }
  })

  it('ignores a late Windows handoff result after an install failure and retry', async () => {
    const finish: Array<() => void> = []
    const handoff = vi.fn<Handoff>(() => new Promise((resolve) => {
      finish.push(() => resolve({ kind: 'verified' }))
    }))
    const runtime = windowsRuntime({ windowsInstallHandoff: handoff })
    const { client, service } = await downloaded(runtime)
    try {
      clickInstall(service)
      await vi.waitFor(() => expect(handoff).toHaveBeenCalledOnce())
      client.emit('error', new Error('first install failed'))
      expect(runtime.installQuitAborted).toHaveBeenCalledOnce()
      clickInstall(service)
      await vi.waitFor(() => expect(handoff).toHaveBeenCalledTimes(2))

      finish[0]()
      await Promise.resolve()
      expect(runtime.quitForInstall).not.toHaveBeenCalled()
      expect(runtime.installQuitAborted).toHaveBeenCalledOnce()
      expect(handoff.mock.calls[0][1].aborted).toBe(true)
      expect(handoff.mock.calls[1][1].aborted).toBe(false)
      finish[1]()
      await vi.waitFor(() => expect(runtime.quitForInstall).toHaveBeenCalledOnce())
    } finally {
      service.dispose()
    }
  })

  it('hands nothing over once the app is shutting down while the package is being checked', async () => {
    let finishCheck: (value: boolean) => void = () => undefined
    const runtime = windowsRuntime()
    const { service } = await downloaded(runtime)
    runtime.verifyPackageDigest.mockImplementationOnce(() => new Promise<boolean>((resolve) => { finishCheck = resolve }))
    clickInstall(service)
    service.dispose()
    finishCheck(true)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(runtime.windowsInstallHandoff).not.toHaveBeenCalled()
    expect(runtime.quitForInstall).not.toHaveBeenCalled()
  })

  it('shows last run\'s installer failure for that version and still installs it on request', async () => {
    const runtime = windowsRuntime({ previousAutoInstallFailure: () => updatePreviousInstallFailedMessage })
    const { service } = await downloaded(runtime)
    expect(service.getState()).toMatchObject({ phase: 'downloaded', failedStep: 'install', error: { message: updatePreviousInstallFailedMessage } })
    expect(service.install()).toEqual({ accepted: true })
    await vi.waitFor(() => expect(runtime.quitForInstall).toHaveBeenCalledOnce())
    service.dispose()
  })

  it('shows last run\'s blocked handoff with its own code, so the download page is offered right away', async () => {
    const runtime = windowsRuntime({ previousAutoInstallFailure: () => ({ code: updateHandoffBlockedCode, message: updateHandoffBlockedMessage }) })
    const { service } = await downloaded(runtime)
    expect(service.getState()).toMatchObject({ phase: 'downloaded', failedStep: 'install', error: { code: 'UPDATE_HANDOFF_BLOCKED', message: updateHandoffBlockedMessage } })
    service.dispose()
  })

  it('leaves the macOS and the no-handoff Windows install on electron-updater', async () => {
    const runtime = windowsRuntime({ windowsInstallHandoff: undefined })
    const { client, service } = await downloaded(runtime)
    clickInstall(service)
    expect(client.quitAndInstall).toHaveBeenCalledWith(true, true)
    service.dispose()
    const macRuntime = windowsRuntime({ platform: 'darwin' })
    const mac = await downloaded(macRuntime)
    clickInstall(mac.service)
    expect(mac.client.quitAndInstall).toHaveBeenCalledWith(true, true)
    expect(macRuntime.windowsInstallHandoff).not.toHaveBeenCalled()
    mac.service.dispose()
  })
})

describe('minimum version follow-up, concurrency, and installHandoffLocked', () => {
  function serveVersionFeed(client: FakeUpdater, feed: { version: string; error?: Error }): void {
    client.checkForUpdates.mockImplementation(async () => {
      client.emit('checking-for-update')
      if (feed.error) {
        client.emit('error', feed.error)
        throw feed.error
      }
      const info = updateInfo(feed.version)
      if (await client.isUserWithinRollout?.(info) === false) {
        client.emit('update-not-available', info)
        return { isUpdateAvailable: false }
      }
      client.emit('update-available', info)
      return { isUpdateAvailable: true }
    })
    client.downloadUpdate.mockImplementation(async () => {
      client.emit('update-downloaded', updateInfo(feed.version))
    })
  }

  it('tracks installHandoffLocked only when downloaded handoff is active and omits it otherwise', async () => {
    let finishHandoff!: (outcome: { kind: 'cancelled' }) => void
    const runtime = {
      currentVersion: '1.0.0',
      isPackaged: true,
      platform: 'win32' as const,
      verifyPackageDigest: vi.fn(async () => true),
      prepareInstallQuit: vi.fn(async () => undefined),
      installQuitAborted: vi.fn(),
      windowsInstallHandoff: vi.fn(() => new Promise<{ kind: 'cancelled' }>((resolve) => {
        finishHandoff = resolve
      })),
    }
    const client = new FakeUpdater()
    const service = createUpdaterService(client, runtime)
    try {
      expect('installHandoffLocked' in service.getState()).toBe(false)
      client.emit('update-downloaded', {
        ...updateInfo('1.1.0'),
        downloadedFile: 'C:\\temp\\XingMang-Setup-1.1.0.exe',
        files: [{ url: 'XingMang-Setup-1.1.0.exe', sha512: 'win-digest', size: 100 }],
      })
      await vi.waitFor(() => expect(service.getState().phase).toBe('downloaded'))
      expect('installHandoffLocked' in service.getState()).toBe(false)

      service.setLaunchInstallNotice({ version: '1.1.0', title: '即将安装', body: '倒数', installAt: 3_000 })
      expect(service.getState().installHandoffLocked).toBe(true)
      service.setLaunchInstallNotice(null)
      expect('installHandoffLocked' in service.getState()).toBe(false)

      expect(service.install()).toEqual({ accepted: true })
      expect(service.getState().installHandoffLocked).toBe(true)
      await vi.waitFor(() => expect(runtime.windowsInstallHandoff).toHaveBeenCalledOnce())
      finishHandoff({ kind: 'cancelled' })
      await vi.waitFor(() => expect(service.getState().failedStep).toBe('install'))
      expect('installHandoffLocked' in service.getState()).toBe(false)
    } finally {
      service.dispose()
    }

    const macClient = new FakeMacUpdater()
    const macService = createUpdaterService(macClient, {
      currentVersion: '1.0.0',
      isPackaged: true,
      platform: 'darwin',
      macInstallHandoff: macInstallHandoffFor(macClient),
    })
    try {
      macClient.emit('update-downloaded', updateInfo('1.1.0'))
      macClient.nativeCheckForUpdates.mockImplementationOnce(() => {
        macClient.emit('error', new Error('squirrel handoff busy'))
      })
      clickInstall(macService)
      expect(macService.getState()).toMatchObject({ phase: 'downloaded', failedStep: 'install', installHandoffLocked: true })
    } finally {
      macService.dispose()
    }
  })

  it('avoids auto-downloading below-required candidates while bounding follow-up rechecks and resuming when minimum catches up or lowers', async () => {
    const client = new FakeUpdater()
    const feed = { version: '1.0.2' }
    let status: ServiceStatus | null = { maintenance: null, minimumVersion: '1.0.3' }
    serveVersionFeed(client, feed)
    const service = createUpdaterService(client, {
      currentVersion: '1.0.0',
      isPackaged: true,
      readAutoUpdate: () => true,
      refreshServiceStatus: async () => status,
    })
    try {
      const result = await service.scheduledCheck()
      expect(result).toMatchObject({ phase: 'available', availableVersion: '1.0.2', requiredVersion: '1.0.3' })
      expect(client.checkForUpdates).toHaveBeenCalledTimes(2)
      expect(client.downloadUpdate).not.toHaveBeenCalled()

      // Lowering or withdrawing minimum allows the candidate to download cleanly.
      status = { maintenance: null, minimumVersion: '1.0.2' }
      service.setServiceStatus(status)
      await expect(service.autoUpdateChanged()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.0.2', requiredVersion: '1.0.2' })
      expect(client.downloadUpdate).toHaveBeenCalledOnce()
    } finally {
      service.dispose()
    }

    // Catches up automatically when the follow-up finds the compliant release.
    const catchUpClient = new FakeUpdater()
    let calls = 0
    catchUpClient.checkForUpdates.mockImplementation(async () => {
      calls += 1
      catchUpClient.emit('update-available', updateInfo(calls === 1 ? '1.0.2' : '1.0.3'))
    })
    catchUpClient.downloadUpdate.mockImplementation(async () => {
      catchUpClient.emit('update-downloaded', updateInfo('1.0.3'))
    })
    const catchUpService = createUpdaterService(catchUpClient, {
      currentVersion: '1.0.0',
      isPackaged: true,
      readAutoUpdate: () => true,
      refreshServiceStatus: async () => ({ maintenance: null, minimumVersion: '1.0.3' }),
    })
    try {
      await expect(catchUpService.startup()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.0.3', requiredVersion: '1.0.3' })
      expect(catchUpClient.checkForUpdates).toHaveBeenCalledTimes(2)
      expect(catchUpClient.downloadUpdate).toHaveBeenCalledOnce()
    } finally {
      catchUpService.dispose()
    }

    // Preserves autoUpdate=false without background follow-up loops.
    const manualClient = new FakeUpdater()
    serveVersionFeed(manualClient, { version: '1.0.2' })
    const manualService = createUpdaterService(manualClient, {
      currentVersion: '1.0.0',
      isPackaged: true,
      readAutoUpdate: () => false,
      refreshServiceStatus: async () => ({ maintenance: null, minimumVersion: '1.0.3' }),
    })
    try {
      await expect(manualService.scheduledCheck()).resolves.toMatchObject({ phase: 'available', availableVersion: '1.0.2', requiredVersion: '1.0.3' })
      expect(manualClient.checkForUpdates).toHaveBeenCalledOnce()
      expect(manualClient.downloadUpdate).not.toHaveBeenCalled()
    } finally {
      manualService.dispose()
    }
  })

  it('triggers bounded rechecks on applyServiceStatus (available/cancelled & Linux), post-download below minimum, and mid-check minimum rises', async () => {
    // 1. available -> minimumVersion rises -> catches up and downloads 1.0.3
    const availClient = new FakeUpdater()
    const availFeed = { version: '1.0.2' }
    serveVersionFeed(availClient, availFeed)
    const availService = createUpdaterService(availClient, { currentVersion: '1.0.0', isPackaged: true, readAutoUpdate: () => true })
    await availService.check()
    availFeed.version = '1.0.3'
    availService.setServiceStatus({ maintenance: null, minimumVersion: '1.0.3' })
    await vi.waitFor(() => expect(availService.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '1.0.3', requiredVersion: '1.0.3' }))
    availService.dispose()

    // 2. cancelled -> minimumVersion rises -> rechecks and downloads 1.0.3
    const cancelledClient = new FakeUpdater()
    const cancelledFeed = { version: '1.0.2' }
    serveVersionFeed(cancelledClient, cancelledFeed)
    const cancelledService = createUpdaterService(cancelledClient, { currentVersion: '1.0.0', isPackaged: true, readAutoUpdate: () => true })
    await cancelledService.check()
    cancelledClient.emit('update-cancelled', updateInfo('1.0.2'))
    expect(cancelledService.getState().phase).toBe('cancelled')
    cancelledFeed.version = '1.0.3'
    cancelledService.setServiceStatus({ maintenance: null, minimumVersion: '1.0.3' })
    await vi.waitFor(() => expect(cancelledService.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '1.0.3' }))
    cancelledService.dispose()

    // 3. Linux system-installer keeps check entry even when downloaded/available/cancelled 1.0.2 gives requiredVersion: null
    const linuxClient = new FakeUpdater()
    const linuxFeed = { version: '1.0.2' }
    serveVersionFeed(linuxClient, linuxFeed)
    const linuxService = createUpdaterService(linuxClient, {
      currentVersion: '1.0.0',
      isPackaged: true,
      platform: 'linux',
      installMethod: 'system-installer',
      readAutoUpdate: () => true,
      verifyPackageDigest: vi.fn(async () => true),
    })
    linuxClient.emit('update-downloaded', {
      ...updateInfo('1.0.2'),
      downloadedFile: '/home/tester/.cache/xingmang-ai-manager-updater/pending/XingMang-1.0.2.deb',
      files: [{ url: 'XingMang-1.0.2.deb', sha512: 'deb-digest', size: 42 }],
    })
    await vi.waitFor(() => expect(linuxService.getState().phase).toBe('downloaded'))
    linuxService.setServiceStatus({ maintenance: null, minimumVersion: '1.0.3' })
    await vi.waitFor(() => expect(linuxClient.checkForUpdates).toHaveBeenCalledOnce())
    expect(linuxService.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '1.0.2', requiredVersion: null })
    linuxFeed.version = '1.0.3'
    await expect(linuxService.check({ manual: true })).resolves.toMatchObject({ phase: 'available', availableVersion: '1.0.3', requiredVersion: '1.0.3' })
    linuxService.dispose()

    // Linux system-installer on available/cancelled 1.0.2 still triggers bounded recheck when minimum rises to 1.0.3
    for (const phase of ['available', 'cancelled'] as const) {
      const lc = new FakeUpdater()
      const lf = { version: '1.0.2' }
      serveVersionFeed(lc, lf)
      const ls = createUpdaterService(lc, {
        currentVersion: '1.0.0',
        isPackaged: true,
        platform: 'linux',
        installMethod: 'system-installer',
        readAutoUpdate: () => true,
        verifyPackageDigest: vi.fn(async () => true),
      })
      await ls.check()
      if (phase === 'cancelled') lc.emit('update-cancelled', updateInfo('1.0.2'))
      expect(ls.getState().phase).toBe(phase)
      lf.version = '1.0.3'
      lc.downloadUpdate.mockImplementationOnce(async () => {
        lc.emit('update-downloaded', {
          ...updateInfo('1.0.3'),
          downloadedFile: '/home/tester/.cache/xingmang-ai-manager-updater/pending/XingMang-1.0.3.deb',
          files: [{ url: 'XingMang-1.0.3.deb', sha512: 'deb-digest', size: 42 }],
        })
      })
      ls.setServiceStatus({ maintenance: null, minimumVersion: '1.0.3' })
      await vi.waitFor(() => expect(lc.checkForUpdates).toHaveBeenCalledTimes(2))
      await vi.waitFor(() => expect(ls.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '1.0.3', requiredVersion: '1.0.3' }))
      ls.dispose()
    }

    // Downloading 1.0.2 when minimum rises to 1.0.3 but feed still lags at 1.0.2 stops after 1 recheck without looping
    const dlLagClient = new FakeUpdater()
    serveVersionFeed(dlLagClient, { version: '1.0.2' })
    const dlLagService = createUpdaterService(dlLagClient, { currentVersion: '1.0.0', isPackaged: true, readAutoUpdate: () => true })
    await dlLagService.check()
    dlLagClient.downloadUpdate.mockImplementationOnce(async () => {
      dlLagService.setServiceStatus({ maintenance: null, minimumVersion: '1.0.3' })
      dlLagClient.emit('update-downloaded', updateInfo('1.0.2'))
    })
    await expect(dlLagService.download()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.0.2', requiredVersion: '1.0.3' })
    expect(dlLagClient.checkForUpdates).toHaveBeenCalledTimes(2)
    expect(dlLagClient.downloadUpdate).toHaveBeenCalledOnce()
    dlLagService.dispose()

    // Preserves rollback auto-download even when minimumRequired is set
    const rollbackClient = new FakeUpdater()
    serveVersionFeed(rollbackClient, { version: '1.0.1' })
    rollbackClient.isUserWithinRollout = async () => true
    const rollbackService = createUpdaterService(rollbackClient, {
      currentVersion: '1.0.2',
      isPackaged: true,
      readAutoUpdate: () => true,
      refreshServiceStatus: async () => ({ maintenance: null, badVersions: ['1.0.2'], rollout: null, minimumVersion: '1.0.3' }),
    })
    await expect(rollbackService.scheduledCheck()).resolves.toMatchObject({
      phase: 'downloaded',
      availableVersion: '1.0.1',
      rollback: true,
    })
    expect(rollbackClient.downloadUpdate).toHaveBeenCalledOnce()
    rollbackService.dispose()

    // 4. Downloading 1.0.2 while minimum rises to 1.0.3 rechecks after acceptDownloadedUpdate and auto-downloads 1.0.3
    const dlClient = new FakeUpdater()
    const dlFeed = { version: '1.0.2' }
    serveVersionFeed(dlClient, dlFeed)
    const dlService = createUpdaterService(dlClient, { currentVersion: '1.0.0', isPackaged: true, readAutoUpdate: () => true })
    await dlService.check()
    dlClient.downloadUpdate.mockImplementationOnce(async () => {
      dlFeed.version = '1.0.3'
      dlService.setServiceStatus({ maintenance: null, minimumVersion: '1.0.3' })
      dlClient.emit('update-downloaded', updateInfo('1.0.2'))
    })
    await expect(dlService.download()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.0.3', requiredVersion: '1.0.3' })
    expect(dlClient.checkForUpdates).toHaveBeenCalledTimes(2)
    expect(dlClient.downloadUpdate).toHaveBeenCalledTimes(2)
    dlService.dispose()

    // 5. Mid-check minimumVersion rise rechecks after stale result and downloads 1.0.3 cleanly (no loop when lagging)
    const midClient = new FakeUpdater()
    let midStatus: ServiceStatus = { maintenance: null, rollout: { version: '1.0.3', percent: 0 }, minimumVersion: null }
    const midService = createUpdaterService(midClient, {
      currentVersion: '1.0.0',
      isPackaged: true,
      readAutoUpdate: () => true,
      refreshServiceStatus: async () => midStatus,
    })
    midClient.isUserWithinRollout = async (info: { stagingPercentage?: number }) => (info.stagingPercentage ?? 100) >= 50
    let midCall = 0
    midClient.checkForUpdates.mockImplementation(async () => {
      midCall += 1
      if (midCall === 1) {
        midStatus = { maintenance: null, rollout: { version: '1.0.3', percent: 0 }, minimumVersion: '1.0.3' }
        midService.setServiceStatus(midStatus)
        midClient.emit('update-not-available', updateInfo('1.0.0'))
        return
      }
      const allowed = await midClient.isUserWithinRollout!(updateInfo('1.0.3'))
      expect(allowed).toBe(true)
      midClient.emit('update-available', updateInfo('1.0.3'))
    })
    midClient.downloadUpdate.mockImplementationOnce(async () => {
      midClient.emit('update-downloaded', updateInfo('1.0.3'))
    })
    await expect(midService.check()).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.0.3', requiredVersion: '1.0.3' })
    expect(midClient.checkForUpdates).toHaveBeenCalledTimes(2)
    midService.dispose()
  })

  it('reports applyServiceStatus refresh failures via reportBackgroundError, respects rollout when scheduledCheck meets manual check, and deduplicates download disk measurement', async () => {
    // 1. applyServiceStatus background refresh failure reports once and preserves downloaded package
    const errClient = new FakeUpdater()
    const networkError = new Error('refresh offline')
    serveVersionFeed(errClient, { version: '1.0.2', error: networkError })
    const reportBackgroundError = vi.fn()
    const errService = createUpdaterService(errClient, { currentVersion: '1.0.0', isPackaged: true, reportBackgroundError })
    errClient.emit('update-downloaded', updateInfo('1.0.2'))
    errService.setServiceStatus({ maintenance: null, minimumVersion: '1.0.3' })
    await vi.waitFor(() => expect(reportBackgroundError).toHaveBeenCalledOnce())
    expect(reportBackgroundError).toHaveBeenCalledWith(networkError)
    expect(errService.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '1.0.2', requiredVersion: '1.0.3' })
    errService.dispose()

    // 2. scheduledCheck colliding with in-flight manual check keeps rollout evaluation
    const rolloutClient = new FakeUpdater()
    rolloutClient.isUserWithinRollout = async (info: { stagingPercentage?: number }) => (info.stagingPercentage ?? 100) >= 50
    const rolloutService = createUpdaterService(rolloutClient, {
      currentVersion: '1.0.0',
      isPackaged: true,
      readAutoUpdate: () => true,
      refreshServiceStatus: async () => ({ maintenance: null, rollout: { version: '1.1.0', percent: 0 }, minimumVersion: null }),
    })
    let releaseManualCheck!: () => void
    rolloutClient.checkForUpdates.mockImplementationOnce(() => new Promise<void>((resolve) => {
      releaseManualCheck = () => {
        rolloutClient.emit('update-available', updateInfo('1.1.0'))
        resolve()
      }
    }))
    const manualPromise = rolloutService.check({ manual: true })
    await vi.waitFor(() => expect(rolloutClient.checkForUpdates).toHaveBeenCalledOnce())
    const scheduledRollout = rolloutService.scheduledCheck()
    releaseManualCheck()
    await expect(manualPromise).resolves.toMatchObject({ phase: 'available', availableVersion: '1.1.0' })
    await expect(scheduledRollout).resolves.toMatchObject({ phase: 'available', availableVersion: '1.1.0' })
    expect(rolloutClient.downloadUpdate).not.toHaveBeenCalled()
    rolloutService.dispose()

    // Within rollout -> scheduledCheck downloads without losing follow-up
    const passClient = new FakeUpdater()
    const passService = createUpdaterService(passClient, { currentVersion: '1.0.0', isPackaged: true, readAutoUpdate: () => true })
    let releasePass!: () => void
    passClient.checkForUpdates.mockImplementationOnce(() => new Promise<void>((resolve) => {
      releasePass = () => {
        passClient.emit('update-available', updateInfo('1.1.0'))
        resolve()
      }
    }))
    passClient.downloadUpdate.mockImplementationOnce(async () => {
      passClient.emit('update-downloaded', updateInfo('1.1.0'))
    })
    const mPromise = passService.check({ manual: true })
    await vi.waitFor(() => expect(passClient.checkForUpdates).toHaveBeenCalledOnce())
    const sPromise = passService.scheduledCheck()
    releasePass()
    await mPromise
    await expect(sPromise).resolves.toMatchObject({ phase: 'downloaded', availableVersion: '1.1.0' })
    expect(passClient.checkForUpdates).toHaveBeenCalledOnce()
    expect(passClient.downloadUpdate).toHaveBeenCalledOnce()
    passService.dispose()

    // 3. Concurrent download() during await measureShortfall() measures once, logs once on shortfall, and downloads once when sufficient
    const shortClient = new FakeUpdater()
    let releaseDisk!: (bytes: number) => void
    const readFreeDiskBytes = vi.fn(() => new Promise<number>((resolve) => { releaseDisk = resolve }))
    const diskShortfallSkipped = vi.fn()
    const shortService = createUpdaterService(shortClient, {
      currentVersion: '1.0.0',
      isPackaged: true,
      readFreeDiskBytes,
      diskShortfallSkipped,
    })
    shortClient.emit('update-available', { ...updateInfo('1.1.0'), files: [{ url: 'setup.exe', sha512: 'x', size: 200_000_000 }] })
    const d1 = shortService.download()
    const d2 = shortService.download()
    await vi.waitFor(() => expect(readFreeDiskBytes).toHaveBeenCalledOnce())
    releaseDisk(100_000)
    const [r1, r2] = await Promise.all([d1, d2])
    expect(readFreeDiskBytes).toHaveBeenCalledOnce()
    expect(diskShortfallSkipped).toHaveBeenCalledOnce()
    expect(shortClient.downloadUpdate).not.toHaveBeenCalled()
    expect(r1.diskShortfall).toBeTruthy()
    expect(r2.diskShortfall).toBeTruthy()
    shortService.dispose()

    const okClient = new FakeUpdater()
    let releaseOkDisk!: (bytes: number) => void
    const okDisk = vi.fn(() => new Promise<number>((resolve) => { releaseOkDisk = resolve }))
    const okService = createUpdaterService(okClient, {
      currentVersion: '1.0.0',
      isPackaged: true,
      readFreeDiskBytes: okDisk,
    })
    okClient.emit('update-available', { ...updateInfo('1.1.0'), files: [{ url: 'setup.exe', sha512: 'x', size: 200_000_000 }] })
    okClient.downloadUpdate.mockImplementation(async () => {
      okClient.emit('update-downloaded', updateInfo('1.1.0'))
    })
    const o1 = okService.download()
    const o2 = okService.download()
    await vi.waitFor(() => expect(okDisk).toHaveBeenCalledOnce())
    releaseOkDisk(2_000_000_000)
    await expect(Promise.all([o1, o2])).resolves.toMatchObject([
      { phase: 'downloaded', availableVersion: '1.1.0' },
      { phase: 'downloaded', availableVersion: '1.1.0' },
    ])
    expect(okDisk).toHaveBeenCalledOnce()
    expect(okClient.downloadUpdate).toHaveBeenCalledOnce()
    okService.dispose()
  })
})
