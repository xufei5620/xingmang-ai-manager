import { describe, expect, it, vi } from 'vitest'
import type { UpdateSnapshot } from '../../../../electron/ipc-contract'
import { redownloadUpdate, retryFailedUpdateStep, updateFailureBubbleQuiet, updateFailureTone, updateHidesRetryAction, updateNeedsManualReinstall, updateOffersDownloadPage, updateRetryButtonLabel } from './update-retry'

function snapshot(patch: Partial<UpdateSnapshot> = {}): UpdateSnapshot {
  return {
    phase: 'idle',
    currentVersion: '0.2.12',
    availableVersion: null,
    releaseName: null,
    releaseNotesText: null,
    checkedAt: null,
    progress: null,
    error: null,
    development: false,
    ...patch,
  }
}

function actions() {
  return { check: vi.fn(), redownload: vi.fn(), confirmInstall: vi.fn() }
}

describe('retryFailedUpdateStep', () => {
  it('retries the step that failed', () => {
    const check = actions()
    retryFailedUpdateStep('check', check)
    expect(check.check).toHaveBeenCalledOnce()
    expect(check.redownload).not.toHaveBeenCalled()

    const download = actions()
    retryFailedUpdateStep('download', download)
    expect(download.redownload).toHaveBeenCalledOnce()

    const install = actions()
    retryFailedUpdateStep('install', install)
    expect(install.confirmInstall).toHaveBeenCalledOnce()
    expect(install.redownload).not.toHaveBeenCalled()
  })

  it('falls back to downloading again when an old snapshot does not name the step', () => {
    const legacy = actions()
    retryFailedUpdateStep(undefined, legacy)
    retryFailedUpdateStep(null, legacy)
    expect(legacy.redownload).toHaveBeenCalledTimes(2)
  })
})

describe('redownloadUpdate', () => {
  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ])('returns a different offer for confirmation (pause before %s, after %s)', async (before, after) => {
    const failed = snapshot({ phase: 'error', failedStep: 'download', availableVersion: '1.0.1', pausedAfterRollback: before })
    const offered = snapshot({ phase: 'available', availableVersion: '1.0.2', pausedAfterRollback: after })
    const api = { checkForUpdates: vi.fn(async () => offered), downloadUpdate: vi.fn(async () => snapshot({ phase: 'downloading' })) }
    const next = await redownloadUpdate(api, failed)
    expect(api.checkForUpdates).toHaveBeenCalledOnce()
    expect(api.downloadUpdate).not.toHaveBeenCalled()
    expect(next).toEqual({ ...offered, needsDownloadConfirmation: true })
  })

  it('keeps the replacement actionable when automatic updates are supported', async () => {
    const failed = snapshot({ phase: 'error', availableVersion: '1.0.1' })
    const offered = snapshot({ phase: 'available', availableVersion: '1.0.2', autoUpdateSupported: true })
    const api = { checkForUpdates: vi.fn(async () => offered), downloadUpdate: vi.fn(async () => snapshot()) }
    await expect(redownloadUpdate(api, failed)).resolves.toMatchObject({ availableVersion: '1.0.2', needsDownloadConfirmation: true })
    expect(api.downloadUpdate).not.toHaveBeenCalled()
  })

  it('retries the same version directly even when automatic updates are paused', async () => {
    const failed = snapshot({ phase: 'error', failedStep: 'download', availableVersion: '1.0.1', pausedAfterRollback: true })
    const offered = snapshot({ phase: 'available', availableVersion: '1.0.1', pausedAfterRollback: true })
    const downloading = snapshot({ ...offered, phase: 'downloading' })
    const api = { checkForUpdates: vi.fn(async () => offered), downloadUpdate: vi.fn(async () => downloading) }
    await expect(redownloadUpdate(api, failed)).resolves.toBe(downloading)
    expect(api.checkForUpdates).toHaveBeenCalledOnce()
    expect(api.downloadUpdate).toHaveBeenCalledOnce()
  })

  it('respects an explicit confirmation request even if the version matches', async () => {
    const failed = snapshot({ phase: 'error', failedStep: 'download', availableVersion: '1.0.1' })
    const offered = snapshot({ phase: 'available', availableVersion: '1.0.1', needsDownloadConfirmation: true })
    const api = { checkForUpdates: vi.fn(async () => offered), downloadUpdate: vi.fn(async () => snapshot()) }
    await expect(redownloadUpdate(api, failed)).resolves.toBe(offered)
    expect(api.downloadUpdate).not.toHaveBeenCalled()
  })

  it('re-checks before downloading so a rejected package has something to fetch', async () => {
    const downloading = snapshot({ phase: 'downloading', availableVersion: '0.2.13' })
    const api = {
      checkForUpdates: vi.fn(async () => snapshot({ phase: 'available', availableVersion: '0.2.13' })),
      downloadUpdate: vi.fn(async () => downloading),
    }
    await expect(redownloadUpdate(api, snapshot({ phase: 'error', availableVersion: '0.2.13' }))).resolves.toBe(downloading)
    expect(api.checkForUpdates).toHaveBeenCalledOnce()
    expect(api.downloadUpdate).toHaveBeenCalledOnce()
  })

  it('stops at the check when nothing is offered any more', async () => {
    const failed = snapshot({ phase: 'error', error: { code: 'ENOTFOUND', message: '连不上' }, failedStep: 'check' })
    const api = { checkForUpdates: vi.fn(async () => failed), downloadUpdate: vi.fn(async () => snapshot()) }
    await expect(redownloadUpdate(api, snapshot({ phase: 'error' }))).resolves.toBe(failed)
    expect(api.downloadUpdate).not.toHaveBeenCalled()
  })

  it('never downloads an available candidate that is below requiredVersion', async () => {
    const below = snapshot({ phase: 'available', availableVersion: '1.0.2', requiredVersion: '1.0.3' })
    const api = { checkForUpdates: vi.fn(async () => below), downloadUpdate: vi.fn(async () => snapshot()) }
    await expect(redownloadUpdate(api, snapshot({ phase: 'error', availableVersion: '1.0.2' }))).resolves.toBe(below)
    expect(api.downloadUpdate).not.toHaveBeenCalled()
  })
})

describe('updateFailureBubbleQuiet', () => {
  it('keeps the home bubble quiet only for checks nobody asked for', () => {
    expect(updateFailureBubbleQuiet(snapshot({ phase: 'error', failedStep: 'check', error: { code: 'ENOTFOUND', message: '连不上', automatic: true } }))).toBe(true)
    expect(updateFailureBubbleQuiet(snapshot({ phase: 'error', failedStep: 'check', error: { code: 'ENOTFOUND', message: '连不上' } }))).toBe(false)
    expect(updateFailureBubbleQuiet(snapshot())).toBe(false)
    expect(updateFailureBubbleQuiet(null)).toBe(false)
  })
})

describe('updateFailureTone', () => {
  it('uses the warning tone for a startup check that only ran out of time', () => {
    expect(updateFailureTone(snapshot({ error: { code: 'STARTUP_UPDATE_TIMEOUT', message: '网络有点慢' } }))).toBe('warn')
    expect(updateFailureTone(snapshot({ error: { code: 'ENOTFOUND', message: '连不上' } }))).toBe('bad')
  })
})

describe('updateNeedsManualReinstall', () => {
  // 主进程 updater.test.ts 钉住同一个字面量，两边改一边就会红。
  it('sends only a Mac signature rejection and a Windows handoff PowerShell refused to run to the download page', () => {
    expect(updateNeedsManualReinstall(snapshot({ phase: 'downloaded', failedStep: 'install', error: { code: 'UPDATE_SIGNATURE_REJECTED', message: '校验没通过' } }))).toBe(true)
    expect(updateNeedsManualReinstall(snapshot({ phase: 'downloaded', failedStep: 'install', error: { code: 'UPDATE_HANDOFF_BLOCKED', message: '本机的安全设置不允许自动安装' } }))).toBe(true)
    // A declined prompt or a handoff that failed some other way can still be retried.
    expect(updateNeedsManualReinstall(snapshot({ phase: 'downloaded', failedStep: 'install', error: { code: 'UPDATE_INSTALL_CANCELLED', message: '已取消安装' } }))).toBe(false)
    expect(updateNeedsManualReinstall(snapshot({ phase: 'downloaded', failedStep: 'install', error: { code: 'UPDATE_HANDOFF_FAILED', message: '安装程序未能启动' } }))).toBe(false)
    expect(updateNeedsManualReinstall(snapshot({ phase: 'downloaded', failedStep: 'install', error: { code: 'UPDATE_ERROR', message: '更新程序未能启动' } }))).toBe(false)
    expect(updateNeedsManualReinstall(snapshot())).toBe(false)
    expect(updateNeedsManualReinstall(null)).toBe(false)
  })
})

describe('updateOffersDownloadPage', () => {
  // 主进程 updater.test.ts 同样按字面量钉住停住时报的错误代码。
  it('offers the download page for a stalled download and a Mac signature rejection', () => {
    const stalled = snapshot({ phase: 'error', failedStep: 'download', error: { code: 'UPDATE_DOWNLOAD_STALLED', message: '连接更新服务器超时，请检查网络后重试。' } })
    expect(updateOffersDownloadPage(stalled)).toBe(true)
    // 停住了照样能「重新下载」：换个网络、过一会儿再点也可能就好了。
    expect(updateNeedsManualReinstall(stalled)).toBe(false)
    expect(updateOffersDownloadPage(snapshot({ phase: 'downloaded', failedStep: 'install', error: { code: 'UPDATE_SIGNATURE_REJECTED', message: '校验没通过' } }))).toBe(true)
    expect(updateOffersDownloadPage(snapshot({ phase: 'downloaded', failedStep: 'install', error: { code: 'UPDATE_HANDOFF_BLOCKED', message: '本机的安全设置不允许自动安装' } }))).toBe(true)
  })

  it('offers the download page when the update check itself stalls', () => {
    // 主进程 updater.test.ts 钉住检查被看门狗掐断时报的这个代码。
    const stalled = snapshot({ phase: 'error', failedStep: 'check', error: { code: 'UPDATE_CHECK_STALLED', message: '连接更新服务器超时，请检查网络后重试。' } })
    expect(updateOffersDownloadPage(stalled)).toBe(true)
    expect(updateNeedsManualReinstall(stalled)).toBe(false)
  })

  it('keeps other failures to the retry button alone', () => {
    // 同一句「超时」，没经过看门狗的不算停住。
    expect(updateOffersDownloadPage(snapshot({ phase: 'error', failedStep: 'download', error: { code: 'ETIMEDOUT', message: '连接更新服务器超时，请检查网络后重试。' } }))).toBe(false)
    expect(updateOffersDownloadPage(snapshot({ phase: 'error', failedStep: 'check', error: { code: 'ENOTFOUND', message: '连不上' } }))).toBe(false)
    expect(updateOffersDownloadPage(snapshot())).toBe(false)
    expect(updateOffersDownloadPage(null)).toBe(false)
  })
})

describe('updateHidesRetryAction and updateRetryButtonLabel', () => {
  it('hides retry for manual reinstall or locked below-required downloads, and keeps it otherwise', () => {
    expect(updateHidesRetryAction(snapshot({ phase: 'downloaded', error: { code: 'UPDATE_SIGNATURE_REJECTED', message: '签名未通过' } }))).toBe(true)
    expect(updateHidesRetryAction(snapshot({ phase: 'downloaded', availableVersion: '1.0.2', requiredVersion: '1.0.3', installHandoffLocked: true, error: { code: 'ERR', message: '交接中' } }))).toBe(true)
    expect(updateHidesRetryAction(snapshot({ phase: 'downloaded', availableVersion: '1.0.2', requiredVersion: '1.0.3', installHandoffLocked: false, error: { code: 'ERR', message: '低于要求' } }))).toBe(false)
    expect(updateHidesRetryAction(snapshot({ phase: 'available', availableVersion: '1.0.2', requiredVersion: '1.0.3', installHandoffLocked: true, error: { code: 'ERR', message: '出错' } }))).toBe(false)
    expect(updateHidesRetryAction(snapshot({ phase: 'downloaded', availableVersion: '1.0.3', requiredVersion: '1.0.3', installHandoffLocked: true, error: { code: 'ERR', message: '安装失败' } }))).toBe(false)
    expect(updateHidesRetryAction(null)).toBe(false)
  })

  it('uses 检查更新 for non-check failures below requiredVersion and standard labels otherwise', () => {
    expect(updateRetryButtonLabel(snapshot({ phase: 'error', availableVersion: '1.0.2', requiredVersion: '1.0.3', failedStep: 'download' }))).toBe('检查更新')
    expect(updateRetryButtonLabel(snapshot({ phase: 'downloaded', availableVersion: '1.0.2', requiredVersion: '1.0.3', failedStep: 'install' }))).toBe('检查更新')
    expect(updateRetryButtonLabel(snapshot({ phase: 'error', availableVersion: '1.0.2', requiredVersion: '1.0.3', failedStep: undefined }))).toBe('检查更新')
    expect(updateRetryButtonLabel(snapshot({ phase: 'error', availableVersion: '1.0.2', requiredVersion: '1.0.3', failedStep: 'check' }))).toBe('重试')

    expect(updateRetryButtonLabel(snapshot({ phase: 'error', availableVersion: '1.0.3', requiredVersion: '1.0.3', failedStep: 'download' }))).toBe('重新下载')
    expect(updateRetryButtonLabel(snapshot({ phase: 'downloaded', availableVersion: '1.0.3', requiredVersion: '1.0.3', failedStep: 'install' }))).toBe('重新安装')
    expect(updateRetryButtonLabel(snapshot({ phase: 'error', availableVersion: '1.0.3', requiredVersion: '1.0.3', failedStep: 'check' }))).toBe('重试')
  })
})
