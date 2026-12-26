import { useState, type ReactNode } from 'react'
import { LoginLegalDialog } from '../login/LoginLegalDialog'
import type { LoginLegalDocument } from '../login/types'
import { Button, Switch } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { BackupDialog, type BackupHandlers, type ToolBackup } from './BackupDialog'
import { SettingsCard, SettingsHeading, SettingsPage, SettingsRow } from './SettingsLayout'
import { FailureLine } from './SettingsParts'
import { ExportDialog, ImportDialog, type ExportHandlers, type ExportPart, type ExportState, type ImportHandlers, type ImportState } from './TransferDialogs'
import { useSettingsAction, type SettingsActionResult } from './use-settings-action'

export interface StorageSegment {
  id: 'tools' | 'conversations' | 'reclaimable'
  label: string
  bytes: number
  sizeLabel: string
}

export interface StorageUsage {
  totalLabel: string
  segments: ReadonlyArray<StorageSegment>
  /** 没有可清理的就不给，按钮也不显示。 */
  reclaimableLabel?: string
}

export type DataDialog = 'backups' | 'export' | 'import' | 'legal'

interface DataPageProps {
  /** 还没算出来是 null。 */
  storage: StorageUsage | null
  /** 素材存在哪那一段，自带小标题。 */
  storageFolder?: ReactNode
  backups: ReadonlyArray<ToolBackup>
  lastBackupLabel?: string
  backupLimit: number
  exportParts: ReadonlyArray<ExportPart>
  exportState: ExportState
  importState: ImportState
  sendErrorReports: boolean
  shareUsageStatistics: boolean
  legalDocuments: ReadonlyArray<LoginLegalDocument>
  /** 一进来就开着的弹窗，例如从别处点“查看备份”过来。 */
  initialDialog?: DataDialog
  onCleanUp(): Promise<SettingsActionResult>
  onPrivacyChange(change: { sendErrorReports?: boolean; shareUsageStatistics?: boolean }): void
  onOpenLogs(): void
  backupHandlers: BackupHandlers
  exportHandlers: ExportHandlers
  importHandlers: ImportHandlers
}

function StorageCard({ storage, onCleanUp }: Pick<DataPageProps, 'storage' | 'onCleanUp'>) {
  const [failure, setFailure] = useState<string>()
  const { pending, run } = useSettingsAction()

  async function cleanUp() {
    setFailure(undefined)
    const result = await run(onCleanUp)
    if (result && !result.ok) setFailure(result.message)
  }

  if (!storage) return <SettingsCard className="settings-storage"><b className="settings-storage-reading">正在计算</b></SettingsCard>
  return (
    <SettingsCard className="settings-storage">
      <div className="settings-storage-total"><b>{storage.totalLabel}</b>{storage.reclaimableLabel && <Button disabled={pending} onClick={() => void cleanUp()}>{pending ? '正在清理' : `清理 ${storage.reclaimableLabel}`}</Button>}</div>
      <div className="settings-storage-bar" aria-hidden="true">{storage.segments.filter(({ bytes }) => bytes > 0).map(({ id, bytes }) => <i key={id} className={id} style={{ flexGrow: bytes }} />)}</div>
      <div className="settings-storage-legend">{storage.segments.map(({ id, label, sizeLabel }) => <span key={id}><i className={id} />{label}<small>{sizeLabel}</small></span>)}</div>
      <FailureLine message={failure} />
    </SettingsCard>
  )
}

function LegalDialog({ documents, onClose }: { documents: ReadonlyArray<LoginLegalDocument>; onClose(): void }) {
  const [activeId, setActiveId] = useState<LoginLegalDocument['id']>(documents[0]?.id ?? 'terms')
  return <LoginLegalDialog documents={documents} activeId={activeId} onSelect={setActiveId} onClose={onClose} />
}

export function DataPage(props: DataPageProps) {
  const [dialog, setDialog] = useState(props.initialDialog)
  const closeDialog = () => setDialog(undefined)
  return (
    <SettingsPage section="privacy">
      <SettingsHeading>占用空间</SettingsHeading>
      <StorageCard storage={props.storage} onCleanUp={props.onCleanUp} />
      {props.storageFolder}
      <SettingsHeading>备份与迁移</SettingsHeading>
      <SettingsCard>
        <SettingsRow title="工具配置备份" description={props.lastBackupLabel ? `最近备份：${props.lastBackupLabel}` : '尚未备份'}><Button onClick={() => setDialog('backups')}>查看备份</Button></SettingsRow>
        <SettingsRow title="导出设置和对话记录"><Button onClick={() => setDialog('export')}><Icon name="download" size={16} />导出</Button></SettingsRow>
        <SettingsRow title="从其他电脑导入"><Button onClick={() => setDialog('import')}><Icon name="upload" size={16} />导入</Button></SettingsRow>
      </SettingsCard>
      <SettingsHeading>隐私</SettingsHeading>
      <SettingsCard>
        <SettingsRow title="自动发送错误报告" description="不包含文件内容和 API Key"><Switch label="自动发送错误报告" checked={props.sendErrorReports} onChange={(sendErrorReports) => props.onPrivacyChange({ sendErrorReports })} /></SettingsRow>
        <SettingsRow title="匿名使用统计"><Switch label="匿名使用统计" checked={props.shareUsageStatistics} onChange={(shareUsageStatistics) => props.onPrivacyChange({ shareUsageStatistics })} /></SettingsRow>
        <SettingsRow title="运行日志"><Button aria-label="查看运行日志" onClick={props.onOpenLogs}>查看</Button></SettingsRow>
        <SettingsRow title="用户协议和隐私政策"><Button aria-label="查看用户协议和隐私政策" onClick={() => setDialog('legal')}>查看</Button></SettingsRow>
      </SettingsCard>
      {dialog === 'backups' && <BackupDialog backups={props.backups} limit={props.backupLimit} {...props.backupHandlers} onClose={closeDialog} />}
      {dialog === 'export' && <ExportDialog parts={props.exportParts} state={props.exportState} {...props.exportHandlers} onClose={closeDialog} />}
      {dialog === 'import' && <ImportDialog state={props.importState} {...props.importHandlers} onClose={closeDialog} />}
      {dialog === 'legal' && <LegalDialog documents={props.legalDocuments} onClose={closeDialog} />}
    </SettingsPage>
  )
}
