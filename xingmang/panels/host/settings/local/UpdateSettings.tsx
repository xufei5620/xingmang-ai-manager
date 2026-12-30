import { useCallback, useEffect, useRef, useState } from 'react'
import type { UiResult } from '../../../../core/common'
import type { UiUpdateSnapshot, UiUpdateState } from '../../../../core/updates-contract'
import { UpdatePage, type UpdateState } from '../../../pages/settings/UpdatePage'
import type { SettingsActionResult } from '../../../pages/settings/use-settings-action'
import { useLeaveGuard } from '../../../pages/shared/unsaved-text'
import { useOpenActions } from '../../open-actions'
import { describeChangedUpdate } from '../../updates/use-app-update'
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

function UpdateSettings({ domains, platform, dark, runningTaskCount, showToast, openSupport }: HostSettingsProps<'updates' | 'settings'>) {
  const { updates } = domains
  const open = useOpenActions(updates)
  const [update, setUpdate] = useState<Loaded<UiUpdateSnapshot>>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  /** 最近一次听到的，离开前那几问答完时拿它核对还是不是客户点的那一版。 */
  const heardLast = useRef<UiUpdateSnapshot | null>(null)
  const leave = useLeaveGuard()
  const { data: settings, retry: retrySettings, change } = useSettings(domains.settings, showToast)

  useEffect(() => {
    let current = true
    let updated = false
    const unsubscribe = updates.subscribe(({ snapshot }) => {
      updated = true
      heardLast.current = snapshot
      setUpdate({ status: 'ready', value: snapshot })
    })
    void settle<UiUpdateSnapshot, string>(() => updates.getState()).then((result) => {
      if (!current || updated) return
      if (result.ok) heardLast.current = result.data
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

  function restart(asked: UiUpdateState): void {
    const retry = asked.status === 'failed' && asked.failedStep === 'install' && !asked.manualInstallOnly
    if (asked.status !== 'ready' && !retry) return
    const changed = describeChangedUpdate(asked.version, heardLast.current, retry)
    if (changed) return showToast({ text: changed })
    void start(() => updates.install({ version: asked.version }))
  }

  async function removeCliHooks(): Promise<SettingsActionResult> {
    const result = await updates.removeCliHooks()
    if (!result.ok) return { ok: false, message: result.error.customerMessage }
    return result.data?.removed === true ? { ok: true } : { ok: false, message: '无法确认移除结果，请重试。' }
  }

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
      dark={dark}
      releases={update.value.releases}
      checkUpdatesOnStart={settings.value.settings.checkUpdatesOnStart}
      downloadAutomatically={settings.value.settings.downloadUpdatesAutomatically}
      runningTaskCount={runningTaskCount}
      isMac={platform === 'macos'}
      installNote={update.value.installNote}
      onSupport={openSupport}
      onCheck={() => void start(() => updates.check())}
      onDownload={() => void start(() => updates.download())}
      onOpenDownloadPage={() => void open('download-page', () => updates.openDownloadPage(), (text) => showToast({ text }), '下载页未能打开，请重试')}
      onRestart={() => leave(() => restart(update.value.state))}
      onRemoveCliHooks={platform === 'macos' && update.value.canRemoveCliHooks === true && typeof updates.removeCliHooks === 'function' ? removeCliHooks : undefined}
      onPreferencesChange={(input) => change('checkUpdatesOnStart' in input ? input : { downloadUpdatesAutomatically: input.downloadAutomatically })}
    />
  )
}

export const updateSettings = defineSettingsPage({ section: 'updates', requires: ['updates', 'settings'], worksSignedOut: true, Page: UpdateSettings })
