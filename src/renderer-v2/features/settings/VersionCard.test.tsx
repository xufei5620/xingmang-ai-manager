import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { UpdateSnapshot } from '../../../../electron/ipc-contract'
import { VersionCardView, resolveVersionCardActionKind, resolveVersionCardRetry } from './VersionCard'

function snapshot(patch: Partial<UpdateSnapshot> = {}): UpdateSnapshot {
  return {
    phase: 'downloaded',
    currentVersion: '1.0.0',
    availableVersion: '1.0.2',
    requiredVersion: '1.0.3',
    releaseName: null,
    releaseNotesText: null,
    checkedAt: null,
    progress: null,
    error: null,
    development: false,
    rollback: false,
    autoUpdateSupported: true,
    ...patch,
  }
}

describe('VersionCard after returning to an older version', () => {
  const paused = snapshot({
    phase: 'not-available',
    currentVersion: '0.2.28',
    availableVersion: null,
    requiredVersion: null,
    autoUpdateSupported: false,
    pausedAfterRollback: true,
  })

  it('shows the pause instead of claiming a hidden version is current and keeps manual checks enabled', () => {
    const html = renderToStaticMarkup(<VersionCardView update={paused} autoUpdateOn={false} />)
    expect(html).toContain('当前版本 v0.2.28')
    expect(html).toContain('已暂停自动更新')
    expect(html).toContain('装回旧版')
    expect(html).not.toContain('最新版本')
    expect(html).toContain('检查更新')
    expect(resolveVersionCardActionKind(paused, null)).toEqual({ kind: 'check', label: '检查更新', loading: false, disabled: false })
  })

  it('does not claim a rollback if version records could not be read', () => {
    const html = renderToStaticMarkup(<VersionCardView update={{ ...paused, rollbackRecordUnreadable: true }} autoUpdateOn={false} />)
    expect(html).toContain('无法确认上次运行的版本')
    expect(html).not.toContain('装回旧版')
  })

  it('keeps a real offer and manual installation visible without promising installation on restart', () => {
    const offer = { ...paused, phase: 'available', availableVersion: '1.0.0' } as const
    const found = renderToStaticMarkup(<VersionCardView update={offer} autoUpdateOn={false} />)
    expect(found).toContain('有新版本 v1.0.0')
    expect(found).toContain('下载更新')
    const ready = renderToStaticMarkup(<VersionCardView update={{ ...offer, phase: 'downloaded' }} autoUpdateOn={false} />)
    expect(ready).toContain('更新已下载')
    expect(ready).toContain('重启并安装')
    expect(ready).not.toContain('重启后生效')
  })

  it('does not infer a rollback from an unsigned channel without automatic updates', () => {
    const unsigned = snapshot({ phase: 'not-available', availableVersion: null, requiredVersion: null, unsignedChannel: true, autoUpdateSupported: false })
    const html = renderToStaticMarkup(<VersionCardView update={unsigned} autoUpdateOn={false} />)
    expect(html).toContain('已是最新版本')
    expect(html).toContain('updates-channel-unsigned')
    expect(html).not.toContain('已暂停自动更新')
  })
})

describe('VersionCard (2617-1 required version consistency)', () => {
  it('hides old package install/download entry when downloaded 1.0.2 is below requiredVersion 1.0.3 and offers check-for-updates', () => {
    const staleDownloaded = snapshot()
    expect(resolveVersionCardActionKind(staleDownloaded, null)).toEqual({
      kind: 'check',
      label: '检查更新',
      loading: false,
      disabled: false,
    })
    const html = renderToStaticMarkup(<VersionCardView update={staleDownloaded} autoUpdateOn />)
    expect(html).toContain('需要更新版本')
    expect(html).toContain('检查更新')
    expect(html).not.toContain('重启并安装')
    expect(html).not.toContain('安装新版本')
    expect(html).not.toContain('下载更新')
    expect(html).not.toContain('已下载，重启后生效')

    const staleAvailable = snapshot({
      phase: 'available',
      installNeedsAdminPassword: true,
      diskShortfall: { neededBytes: 1000, freeBytes: 100 },
    })
    const availHtml = renderToStaticMarkup(<VersionCardView update={staleAvailable} autoUpdateOn />)
    expect(availHtml).toContain('需要更新版本')
    expect(availHtml).toContain('检查更新')
    expect(availHtml).not.toContain('下载更新')
    expect(availHtml).not.toContain('仍要下载')

    const staleCancelled = snapshot({ phase: 'cancelled' })
    expect(resolveVersionCardActionKind(staleCancelled, null)).toEqual({
      kind: 'check',
      label: '检查更新',
      loading: false,
      disabled: false,
    })
  })

  it('shows checking state while refreshing and transitions cleanly when feed catches up to 1.0.3', () => {
    const checking = snapshot({ checkingMinimumVersion: true })
    expect(resolveVersionCardActionKind(checking, null)).toEqual({
      kind: 'check',
      label: '正在检查更新',
      loading: true,
      disabled: false,
    })
    const checkingHtml = renderToStaticMarkup(<VersionCardView update={checking} autoUpdateOn />)
    expect(checkingHtml).toContain('正在检查更新')
    expect(checkingHtml).not.toContain('重启并安装')

    // Simulated transition: user clicks check -> catalog catches up to 1.0.3 -> download -> install
    const onCheck = vi.fn()
    const onOpenInstallConfirm = vi.fn()
    const checkBtnHtml = renderToStaticMarkup(<VersionCardView update={snapshot()} autoUpdateOn onCheck={onCheck} />)
    expect(checkBtnHtml).toContain('检查更新')
    const found = snapshot({ phase: 'available', availableVersion: '1.0.3', requiredVersion: '1.0.3' })
    const foundHtml = renderToStaticMarkup(<VersionCardView update={found} autoUpdateOn />)
    expect(foundHtml).toContain('有新版本 v1.0.3')
    expect(foundHtml).toContain('下载更新')
    const downloaded103 = snapshot({ phase: 'downloaded', availableVersion: '1.0.3', requiredVersion: '1.0.3' })
    const readyHtml = renderToStaticMarkup(<VersionCardView update={downloaded103} autoUpdateOn onOpenInstallConfirm={onOpenInstallConfirm} />)
    expect(readyHtml).toContain('已下载，重启后生效')
    expect(readyHtml).toContain('重启并安装')
  })

  it('preserves installHandoffLocked and manual-reinstall protections without fake check buttons or confirm retry modal', () => {
    const locked = snapshot({ installHandoffLocked: true, failedStep: 'install', error: { code: 'ERR_INSTALL', message: '正在交接' } })
    expect(resolveVersionCardActionKind(locked, null)).toEqual({ kind: 'none' })
    const lockedHtml = renderToStaticMarkup(<VersionCardView update={locked} autoUpdateOn />)
    expect(lockedHtml).not.toContain('检查更新')
    expect(lockedHtml).not.toContain('重启并安装')
    expect(lockedHtml).not.toContain('重新安装')

    const failedBelow = snapshot({ failedStep: 'install', error: { code: 'UPDATE_BELOW_MINIMUM', message: '包低于最低版本' } })
    const failedHtml = renderToStaticMarkup(<VersionCardView update={failedBelow} autoUpdateOn />)
    expect(failedHtml).not.toContain('重新安装')
    expect(failedHtml).toContain('检查更新')

    const check = vi.fn()
    const redownload = vi.fn()
    const openConfirm = vi.fn()
    resolveVersionCardRetry({ failedStep: 'install', belowRequired: true, check, redownload, openConfirm })
    expect(check).toHaveBeenCalledOnce()
    expect(openConfirm).not.toHaveBeenCalled()
    resolveVersionCardRetry({ failedStep: 'install', belowRequired: false, check, redownload, openConfirm })
    expect(openConfirm).toHaveBeenCalledOnce()

    const manualReinstall = snapshot({ failedStep: 'install', error: { code: 'UPDATE_SIGNATURE_REJECTED', message: '签名未通过' } })
    expect(resolveVersionCardActionKind(manualReinstall, null)).toEqual({ kind: 'none' })
  })

  it('restores normal install UI for compliant package and when requiredVersion lowers or withdraws (controls)', () => {
    const compliant = snapshot({ availableVersion: '1.0.3', requiredVersion: '1.0.3' })
    expect(resolveVersionCardActionKind(compliant, null)).toEqual({ kind: 'install', label: '重启并安装' })

    const withdrawnRequired = snapshot({ requiredVersion: null })
    expect(resolveVersionCardActionKind(withdrawnRequired, null)).toEqual({ kind: 'install', label: '重启并安装' })
    const withdrawnHtml = renderToStaticMarkup(<VersionCardView update={withdrawnRequired} autoUpdateOn />)
    expect(withdrawnHtml).toContain('已下载，重启后生效')
    expect(withdrawnHtml).toContain('重启并安装')

    const loweredRequired = snapshot({ requiredVersion: '1.0.2' })
    expect(resolveVersionCardActionKind(loweredRequired, null)).toEqual({ kind: 'install', label: '重启并安装' })
  })

  it('keeps showing 正在下载 and progress detail when phase is downloading below requiredVersion', () => {
    const staleDownloading = snapshot({
      phase: 'downloading',
      progress: { percent: 45, bytesPerSecond: 2048, transferred: 450_000, total: 1_000_000 },
    })
    expect(resolveVersionCardActionKind(staleDownloading, null)).toEqual({ kind: 'downloading' })
    const html = renderToStaticMarkup(<VersionCardView update={staleDownloading} autoUpdateOn />)
    expect(html).toContain('正在下载')
    expect(html).toContain('updates-progress-detail')
    expect(html).not.toContain('updates-below-required')
    expect(html).not.toContain('需要更新版本')
  })

  it('shows non-blocking notice after check finishes below requiredVersion and hides it when checking, downloading, errored, or locked', () => {
    const readyToUse = snapshot()
    const html = renderToStaticMarkup(<VersionCardView update={readyToUse} autoUpdateOn />)
    expect(html).toContain('data-testid="updates-below-required"')
    expect(html).toContain('新版本尚未就绪，可继续使用，稍后再检查。')

    const availHtml = renderToStaticMarkup(<VersionCardView update={snapshot({ phase: 'available' })} autoUpdateOn />)
    expect(availHtml).toContain('data-testid="updates-below-required"')
    expect(availHtml).toContain('新版本尚未就绪，可继续使用，稍后再检查。')

    for (const hiddenState of [
      snapshot({ checkingMinimumVersion: true }),
      snapshot({ phase: 'downloading' }),
      snapshot({ failedStep: 'download', error: { code: 'ERR_NET', message: '下载出错' } }),
      snapshot({ installHandoffLocked: true }),
      snapshot({ failedStep: 'install', error: { code: 'UPDATE_SIGNATURE_REJECTED', message: '签名未通过' } }),
      snapshot({ availableVersion: '1.0.3', requiredVersion: '1.0.3' }),
      snapshot({ requiredVersion: null }),
    ]) {
      const hiddenHtml = renderToStaticMarkup(<VersionCardView update={hiddenState} autoUpdateOn />)
      expect(hiddenHtml).not.toContain('updates-below-required')
    }

    const downloadErrBelow = snapshot({ phase: 'error', failedStep: 'download', error: { code: 'ERR_NET', message: '下载失败' } })
    const downloadErrHtml = renderToStaticMarkup(<VersionCardView update={downloadErrBelow} autoUpdateOn />)
    expect(downloadErrHtml).toContain('检查更新')
    expect(downloadErrHtml).not.toContain('重新下载')
  })
})
