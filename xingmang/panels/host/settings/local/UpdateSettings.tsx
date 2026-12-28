import { useCallback, useEffect, useState } from 'react'
import type { UiResult } from '../../../../core/common'
import type { UiUpdateSnapshot, UiUpdateState } from '../../../../core/updates-contract'
import { UpdatePage, type UpdateState } from '../../../pages/settings/UpdatePage'
import { useLeaveGuard } from '../../../pages/shared/unsaved-text'
import { defineSettingsPage, type HostSettingsProps } from '../define'
import { settle, type Loaded } from '../use-loaded'
import { SettingsState } from './SettingsState'
import { useSettings } from './use-settings'

function formatMegabytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(bytes < 100 * 1024 * 1024 ? 1 : 0)} MB`
}

export function describeDownload({ transferredBytes, totalBytes, bytesPerSecond }: Extract<UiUpdateState, { status: 'downloading' }>): string {
  if (totalBytes <= 0) return '正在准备下载'
  const progress = `${formatMegabytes(transferredBytes)} / ${formatMegabytes(totalBytes)}`
  return bytesPerSecond ? `${progress} · ${formatMegabytes(bytesPerSecond)}/秒` : progress
}

export function toUpdateState(state: UiUpdateState): UpdateState {
  return state.status === 'downloading' ? { status: 'downloading', version: state.version, percent: Math.round(state.percent), progressLabel: describeDownload(state) } : state
}

function UpdateSettings({ domains, dark, runningTaskCount, showToast }: HostSettingsProps<'updates' | 'settings'>) {
  const { updates } = domains
  const [update, setUpdate] = useState<Loaded<UiUpdateSnapshot>>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const leave = useLeaveGuard()
  const { data: settings, retry: retrySettings, change } = useSettings(domains.settings, showToast)

  useEffect(() => {
    let current = true
    let updated = false
    const unsubscribe = updates.subscribe(({ snapshot }) => {
      updated = true
      setUpdate({ status: 'ready', value: snapshot })
    })
    void settle<UiUpdateSnapshot, string>(() => updates.getState()).then((result) => {
      if (!current || updated) return
      setUpdate(result.ok ? { status: 'ready', value: result.data } : { status: 'failed', message: result.error.customerMessage })
    })
    return () => {
      current = false
      unsubscribe()
    }
  }, [updates, attempt])

  const start = useCallback(async (call: () => Promise<UiResult<unknown, string>>) => {
    const result = await settle(call)
    if (!result.ok) showToast({ text: result.error.customerMessage })
  }, [showToast])

  if (update.status !== 'ready' || settings.status !== 'ready') {
    const failed = update.status === 'failed' ? update : settings.status === 'failed' ? settings : null
    return <SettingsState section="updates" failure={failed?.message} onRetry={() => {
      if (update.status === 'failed') {
        setUpdate({ status: 'loading' })
        setAttempt((count) => count + 1)
      }
      if (settings.status === 'failed') retrySettings()
    }} />
  }
  return (
    <UpdatePage
      state={toUpdateState(update.value.state)}
      currentVersion={update.value.currentVersion}
      pausedAfterRollback={update.value.pausedAfterRollback}
      rollbackRecordUnreadable={update.value.rollbackRecordUnreadable}
      needsSystemInstaller={update.value.needsSystemInstaller}
      dark={dark}
      releases={update.value.releases}
      checkOnStart={settings.value.settings.checkUpdatesOnStart}
      downloadAutomatically={settings.value.settings.downloadUpdatesAutomatically}
      runningTaskCount={runningTaskCount}
      installNote={update.value.installNote}
      onCheck={() => void start(() => updates.check())}
      onDownload={() => void start(() => updates.download())}
      onRestart={() => leave(() => void start(() => updates.install()))}
      onPreferencesChange={({ checkOnStart, downloadAutomatically }) => change({
        ...(checkOnStart !== undefined ? { checkUpdatesOnStart: checkOnStart } : {}),
        ...(downloadAutomatically !== undefined ? { downloadUpdatesAutomatically: downloadAutomatically } : {}),
      })}
    />
  )
}

export const updateSettings = defineSettingsPage({ section: 'updates', requires: ['updates', 'settings'], worksSignedOut: true, Page: UpdateSettings })
