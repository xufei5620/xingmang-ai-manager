import { describe, expect, it } from 'vitest'
import type { AppSettingsV2, UpdateSnapshot } from '../../../../electron/ipc-contract'
import { updateBubbleTitle } from '../../registry/business'
import { updateHidesRetryAction, updateRetryButtonLabel } from './update-retry'
import { resolveUpdateBubbleState } from './useUpdateBubble'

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
    autoUpdateSupported: true,
    ...patch,
  }
}

const manualSettings: AppSettingsV2 = {
  version: 2,
  workspace: 'C:\\workspace',
  theme: 'dark',
  checkUpdatesOnStartup: true,
  runDiagnosticsOnStartup: true,
  autoUpdate: false,
}

describe('resolveUpdateBubbleState', () => {
  it('names the replacement version and offers a manual download despite a saved automatic preference', () => {
    for (const offer of [
      snapshot({ phase: 'available', requiredVersion: null, pausedAfterRollback: true, autoUpdateSupported: false }),
      snapshot({ phase: 'available', requiredVersion: null, needsDownloadConfirmation: true }),
    ]) {
      const bubble = resolveUpdateBubbleState({
        update: offer,
        settings: { ...manualSettings, autoUpdate: true },
        page: 'home',
        settingsGroup: null,
        dismissedFor: 0,
      })
      expect(updateBubbleTitle(offer)).toContain('1.0.2')
      expect(bubble).toMatchObject({ showUpdate: true, autoUpdateOn: false, offerDownload: true, offerInstall: false })
    }
  })

  it('hides ordinary update bubble and blocks offerInstall/offerDownload when below requiredVersion', () => {
    const staleDownloaded = resolveUpdateBubbleState({
      update: snapshot(),
      settings: manualSettings,
      page: 'home',
      settingsGroup: null,
      dismissedFor: 0,
    })
    expect(staleDownloaded.belowRequired).toBe(true)
    expect(staleDownloaded.showUpdate).toBe(false)
    expect(staleDownloaded.offerInstall).toBe(false)
    expect(staleDownloaded.offerDownload).toBe(false)

    const staleAvailable = resolveUpdateBubbleState({
      update: snapshot({
        phase: 'available',
        diskShortfall: { neededBytes: 1000, freeBytes: 100 },
      }),
      settings: manualSettings,
      page: 'home',
      settingsGroup: null,
      dismissedFor: 0,
    })
    expect(staleAvailable.showUpdate).toBe(false)
    expect(staleAvailable.offerInstall).toBe(false)
    expect(staleAvailable.offerDownload).toBe(false)
    expect(staleAvailable.updateDiskText).toBeNull()
  })

  it('still allows error or withdrawn alerts while strictly suppressing offerInstall/offerDownload', () => {
    const staleWithError = resolveUpdateBubbleState({
      update: snapshot({ failedStep: 'install', error: { code: 'UPDATE_BELOW_MINIMUM', message: '低于最低版本' } }),
      settings: manualSettings,
      page: 'home',
      settingsGroup: null,
      dismissedFor: 0,
    })
    expect(staleWithError.showUpdate).toBe(true)
    expect(staleWithError.offerInstall).toBe(false)
    expect(staleWithError.offerDownload).toBe(false)

    const staleWithdrawn = resolveUpdateBubbleState({
      update: snapshot({ phase: 'available', currentVersionWithdrawn: true }),
      settings: manualSettings,
      page: 'home',
      settingsGroup: null,
      dismissedFor: 0,
    })
    expect(staleWithdrawn.showUpdate).toBe(true)
    expect(staleWithdrawn.offerInstall).toBe(false)
    expect(staleWithdrawn.offerDownload).toBe(false)
  })

  it('restores install and download bubbles for compliant or un-gated updates (controls)', () => {
    const compliant = resolveUpdateBubbleState({
      update: snapshot({ availableVersion: '1.0.3', requiredVersion: '1.0.3' }),
      settings: manualSettings,
      page: 'home',
      settingsGroup: null,
      dismissedFor: 0,
    })
    expect(compliant.belowRequired).toBe(false)
    expect(compliant.showUpdate).toBe(true)
    expect(compliant.offerInstall).toBe(true)

    const lowered = resolveUpdateBubbleState({
      update: snapshot({ phase: 'available', requiredVersion: '1.0.2' }),
      settings: manualSettings,
      page: 'home',
      settingsGroup: null,
      dismissedFor: 0,
    })
    expect(lowered.belowRequired).toBe(false)
    expect(lowered.showUpdate).toBe(true)
    expect(lowered.offerDownload).toBe(true)
  })

  it('keeps downloading bubble neutral and shares retry hide/label rules across download/install failures', () => {
    const downloading = resolveUpdateBubbleState({
      update: snapshot({ phase: 'downloading', progress: { percent: 60, bytesPerSecond: 1024, transferred: 60, total: 100 } }),
      settings: manualSettings,
      page: 'home',
      settingsGroup: null,
      dismissedFor: 0,
    })
    expect(downloading.belowRequired).toBe(true)
    expect(downloading.offerInstall).toBe(false)
    expect(downloading.offerDownload).toBe(false)

    const failedDownload = snapshot({ phase: 'error', failedStep: 'download', error: { code: 'ERR_NET', message: '下载失败' } })
    expect(updateHidesRetryAction(failedDownload)).toBe(false)
    expect(updateRetryButtonLabel(failedDownload)).toBe('检查更新')

    const lockedError = snapshot({ phase: 'downloaded', failedStep: 'install', installHandoffLocked: true, error: { code: 'ERR_INSTALL', message: '安装失败' } })
    expect(updateHidesRetryAction(lockedError)).toBe(true)
  })
})
