import { useCallback, useEffect, useState } from 'react'
import type { UiResult } from '../../../../core/common'
import type { UiStorageCleanup, UiStorageUsage, UiToolBackup, UiToolBackupList } from '../../../../core/device-data-contract'
import type { ToolBackup } from '../../../pages/settings/BackupDialog'
import { DataPage, PrivacyPage, type PrivacyProps, type StorageSegment, type StorageUsage } from '../../../pages/settings/DataPage'
import { useConfirmProblemNotice } from '../../../app/ProblemReportingNotice'
import { settingsSections } from '../../../app/settings'
import { StorageFolderSection } from '../../../pages/storage/StorageFolderSection'
import { readResult } from '../../../pages/shared/read-result'
import type { SettingsActionResult } from '../../../pages/settings/use-settings-action'
import { Dialog } from '../../../ui/Dialog'
import { readXingmangUiBridge } from '../../bridge'
import { resolveProviderLogo } from '../../chat/provider-options'
import { useLatestRequest } from '../../latest-request'
import { useOpenActions } from '../../open-actions'
import { HostLogsPage } from '../../pages/HelpHostPage'
import { defineSettingsPage, type HostSettingsProps } from '../define'
import { settle, useLoaded } from '../use-loaded'
import { useDeviceTransfer } from './DeviceTransferPanel'
import { SettingsState } from './SettingsState'
import { useSettings } from './use-settings'

const megabyte = 1024 * 1024
/** 比这还少就不给「清理」，点了也看不出变化。 */
const minimumReclaimable = megabyte
const partLabels: Readonly<Record<UiStorageUsage['parts'][number]['part'], string>> = { works: '作品', conversations: '对话、备份与日志', reclaimable: '可清理' }
const reasonLabels: Readonly<Record<UiToolBackup['reason'], string>> = { manual: '手动备份', 'before-change': '更新配置前', 'before-restore': '还原前' }
const toolNames: Readonly<Record<string, string>> = { claude: 'Claude Code', codex: 'Codex', grok: 'Grok' }

export function formatSize(bytes: number): string {
  if (bytes >= 1024 * megabyte) return `${(bytes / 1024 / megabyte).toFixed(1)} GB`
  if (bytes >= megabyte) return `${Math.round(bytes / megabyte)} MB`
  return bytes > 0 ? '不到 1 MB' : '0 MB'
}

export function describeCleanup({ freedBytes, kept = 0 }: UiStorageCleanup): string {
  if (!freedBytes && !kept) return '暂无可清理文件'
  const cleared = freedBytes < megabyte ? '已清理不到 1 MB' : `已清理 ${formatSize(freedBytes)}`
  if (!kept) return cleared
  return `${freedBytes ? cleared + '，另' : ''}有 ${kept} 项未能清理，请稍后重试`
}

/** 有一样没算出来，那一样写“未知”，总数也不给，免得少算了还写成准数。 */
export function toStorageUsage({ parts }: UiStorageUsage): StorageUsage {
  const known = parts.every(({ bytes }) => bytes !== null)
  const reclaimable = parts.find(({ part }) => part === 'reclaimable')?.bytes ?? 0
  return {
    totalLabel: known ? formatSize(parts.reduce((total, { bytes }) => total + (bytes ?? 0), 0)) : '部分未能计算',
    segments: parts.map(({ part, bytes }): StorageSegment => ({ id: part, label: partLabels[part], bytes: bytes ?? 0, sizeLabel: bytes === null ? '未知' : formatSize(bytes) })),
    reclaimableLabel: reclaimable >= minimumReclaimable ? formatSize(reclaimable) : undefined,
  }
}

export function describeMoment(iso: string, now: Date): string {
  const at = new Date(iso)
  const time = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  if (at >= midnight) return `今天 ${time}`
  if (at >= yesterday) return `昨天 ${time}`
  const date = `${at.getMonth() + 1} 月 ${at.getDate()} 日 ${time}`
  return at.getFullYear() === now.getFullYear() ? date : `${at.getFullYear()} 年 ${date}`
}

function describeOwner({ owner, ownerName }: UiToolBackup): string | undefined {
  if (owner === 'other') return `此备份使用${ownerName ? `账号 ${ownerName} ` : '其他账号'}的 API Key，还原后用量不计入当前账号`
  if (owner === 'unknown') return '无法确认此备份的 API Key 属于哪个账号，还原后用量可能不计入当前账号'
  return undefined
}

export function toToolBackup(backup: UiToolBackup, now: Date): ToolBackup {
  const { backupId, providerId, reason, createdAt } = backup
  return { id: backupId, warning: describeOwner(backup), tool: { name: toolNames[providerId] ?? providerId, logo: resolveProviderLogo(providerId) }, reason: reasonLabels[reason], timeLabel: describeMoment(createdAt, now) }
}

function toActionResult(result: UiResult<unknown, string>): SettingsActionResult {
  return result.ok ? { ok: true } : { ok: false, message: result.error.customerMessage }
}

type DataDomains = 'deviceData' | 'settings' | 'storage' | 'diagnostics'
type DataSettingsProps = HostSettingsProps<DataDomains>

function DataSettings(props: DataSettingsProps) {
  const { data, retry, change, savingPrivacy, adopt } = useSettings(props.domains.settings, props.showToast)
  const hasDeviceData = props.readyDomains.includes('deviceData')
  const diagnostics = props.readyDomains.includes('diagnostics') ? props.domains.diagnostics : undefined
  // 帮助页启动失败时入口仍在，沿用登录页的固定链接，不让搜索指向空行。
  const windowLinks = !diagnostics && props.openFeatures.has('help') ? readXingmangUiBridge()?.window : undefined
  const openWebsite = useOpenActions(diagnostics ?? props.domains.settings)
  // 没接上设备数据也可能已经登录。只在两种页面需要区分时读本机登录快照。
  const readSession = useCallback(() => props.account.getSession(), [props.account])
  const checkSession = !hasDeviceData && !!(diagnostics || windowLinks)
  const { data: session } = useLoaded(readSession, { enabled: checkSession })
  const snapshot = data.status === 'ready' && !(checkSession && session.status === 'loading') ? data.value : null
  const reportsUnavailable = snapshot?.unavailable.includes('sendErrorReports')
  const usageUnavailable = snapshot?.unavailable.includes('shareUsageStatistics')
  useConfirmProblemNotice(props.intent?.kind === 'reporting-notice' && !!snapshot && !reportsUnavailable && !usageUnavailable && savingPrivacy.length === 0)
  if (!snapshot) return <SettingsState section="privacy" failure={data.status === 'failed' ? data.message : undefined} onRetry={retry} />
  const signedIn = hasDeviceData || (session.status === 'ready' && session.value.authenticated)
  function openDocument(link: 'terms' | 'privacy') {
    const notify = (text: string) => props.showToast({ text })
    if (diagnostics) void openWebsite(link, () => diagnostics.openLink({ link }), notify, '网页未能打开，请重试')
    else if (windowLinks) void openWebsite(link, () => windowLinks.openLink({ target: link }), notify, '网页未能打开，请重试')
  }

  const { sendErrorReports, shareUsageStatistics } = snapshot.settings
  const canOpenDocuments = signedIn && (diagnostics || windowLinks)
  const privacy: PrivacyProps = {
    sendErrorReports, shareUsageStatistics, savingPrivacy, reportsUnavailable, usageUnavailable, onPrivacyChange: change,
    onOpenTerms: canOpenDocuments ? () => openDocument('terms') : undefined,
    onOpenPolicy: canOpenDocuments ? () => openDocument('privacy') : props.openPrivacyPolicy,
  }
  // 登录前连读取、订阅备份的组件也不挂载。
  if (!hasDeviceData) return <PrivacyPage {...privacy} />
  return <DeviceDataSettings {...props} privacy={privacy} adoptSettings={adopt} />
}

function DeviceDataSettings({ domains, readyDomains, platform, openFeatures, openSection, showToast, privacy, adoptSettings }: DataSettingsProps & { privacy: PrivacyProps; adoptSettings: ReturnType<typeof useSettings>['adopt'] }) {
  const { deviceData } = domains
  const [showingLogs, setShowingLogs] = useState(false)
  const diagnostics = readyDomains.includes('diagnostics') ? domains.diagnostics : undefined
  const logsReady = diagnostics && openFeatures.has('help')
  const loadUsage = useCallback(() => deviceData.getStorageUsage(), [deviceData])
  const loadBackups = useCallback(() => deviceData.listBackups(), [deviceData])
  const usage = useLoaded<UiStorageUsage, string>(loadUsage)
  const backups = useLoaded<UiToolBackupList, string>(loadBackups)
  const { refresh: refreshBackups } = backups
  const refreshSettings = useLatestRequest()
  const transfer = useDeviceTransfer(deviceData, () => {
    usage.refresh()
    // 重读不卸载完成弹窗。平台有更新的快照时，沿用 useSettings 接到的那份。
    const current = refreshSettings.begin()
    void readResult(() => domains.settings.getSettings()).then((result) => {
      if (!current()) return
      if (result.ok) adoptSettings(result.data)
      else showToast({ text: '导入已完成，请重新打开设置核对结果。' })
    })
  })

  useEffect(() => deviceData.subscribe(() => refreshBackups()), [deviceData, refreshBackups])
  useEffect(() => {
    const unsubscribe = domains.settings.subscribe(refreshSettings.invalidate)
    return () => {
      refreshSettings.invalidate()
      unsubscribe()
    }
  }, [domains.settings, refreshSettings])

  const now = new Date()
  const listed = backups.data.status === 'ready' ? backups.data.value : null
  const shown = (listed?.backups ?? []).map((entry) => toToolBackup(entry, now))

  async function cleanUp(): Promise<SettingsActionResult> {
    const result = await settle(() => deviceData.cleanUp())
    if (result.ok) {
      showToast({ text: describeCleanup(result.data) })
      // 释放量不能推算剩余量。重新计算前收起旧按钮，读不到时只重试计算。
      usage.retry()
    } else {
      usage.refresh()
    }
    return toActionResult(result)
  }

  async function restore(backupId: string, warned: boolean): Promise<SettingsActionResult> {
    const result = await settle(() => deviceData.restoreBackup({ backupId, acceptOtherOwner: warned }))
    if (result.ok) showToast({ text: `${toolNames[result.data.providerId] ?? '工具'} 的配置已还原，重新打开后生效` })
    return toActionResult(result)
  }

  function openLogs() {
    if (!logsReady) return showToast({ text: '运行日志暂时无法查看，请重新打开星芒后再试' })
    setShowingLogs(true)
  }

  function closeLogs() {
    setShowingLogs(false)
  }

  const page = (
    <DataPage
      transfer={transfer}
      storage={usage.data.status === 'ready' ? toStorageUsage(usage.data.value) : null}
      storageFailure={usage.data.status === 'failed' ? usage.data.message : undefined}
      onRetryStorage={usage.retry}
      storageFolder={readyDomains.includes('storage') && (
        <StorageFolderSection
          service={domains.storage}
          isWindows={platform === 'windows'}
          onViewUsage={openFeatures.has(settingsSections.usage.feature) ? () => openSection('usage') : undefined}
        />
      )}
      backups={shown}
      backupFailure={backups.data.status === 'failed' ? backups.data.message : undefined}
      readingBackups={backups.data.status === 'loading'}
      onRetryBackups={backups.retry}
      lastBackupLabel={shown[0]?.timeLabel}
      backupLimit={listed?.limit ?? 0}
      {...privacy}
      onCleanUp={cleanUp}
      onOpenLogs={openLogs}
      backupHandlers={{ onRestore: restore, onBackUpNow: async () => toActionResult(await settle(() => deviceData.createBackup())) }}
    />
  )

  // 保留设置里的草稿和搜索位置，不必为了查看日志先离开当前页面。
  return (
    <>
      {page}
      {showingLogs && logsReady && (
        <Dialog label="运行日志" width={1040} onClose={closeLogs}>
          <div style={{ position: 'relative', container: 'xm-main / size', height: 'min(720px, 100cqb - 64px)' }}>
            <HostLogsPage domains={domains} back={{ label: settingsSections.privacy.label, onBack: closeLogs }} showToast={showToast} />
          </div>
        </Dialog>
      )}
    </>
  )
}

export const dataSettings = defineSettingsPage<DataDomains>({ section: 'privacy', requires: ['settings'], worksSignedOut: true, Page: DataSettings })
