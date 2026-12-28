import { useState, type ReactNode } from 'react'
import { LoginLegalDialog } from '../login/LoginLegalDialog'
import type { LoginLegalDocument } from '../login/types'
import { Button, Switch } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { BackupDialog, type BackupHandlers, type ToolBackup } from './BackupDialog'
import { LicensesDialog, type LicensesResult } from './LicensesDialog'
import { SettingsCard, SettingsHeading, SettingsPage, SettingsRow } from './SettingsLayout'
import { FailureLine } from './SettingsParts'
import { ExportDialog, ImportDialog, type ExportHandlers, type ExportPart, type ExportState, type ImportHandlers, type ImportState } from './TransferDialogs'
import { useSettingsAction, type SettingsActionResult } from './use-settings-action'

export interface StorageSegment {
  id: 'tools' | 'works' | 'conversations' | 'reclaimable'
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

export type DataDialog = 'backups' | 'export' | 'import' | 'legal' | 'licenses'

export interface DataTransfer {
  exportParts: ReadonlyArray<ExportPart>
  exportState: ExportState
  importState: ImportState
  exportHandlers: ExportHandlers
  importHandlers: ImportHandlers
}

interface DataPageProps {
  /** 还没算出来是 null。 */
  storage: StorageUsage | null
  storageFailure?: string
  onRetryStorage?(): void
  /** 素材存在哪那一段，自带小标题。 */
  storageFolder?: ReactNode
  backups: ReadonlyArray<ToolBackup>
  /** 备份没读到时写在这一行，不能说成“尚未备份”。 */
  backupFailure?: string
  readingBackups?: boolean
  onRetryBackups?(): void
  lastBackupLabel?: string
  backupLimit: number
  /** 导出、导入没接通就不给，那一行也不显示。 */
  transfer?: DataTransfer
  sendErrorReports: boolean
  shareUsageStatistics: boolean
  /** 没读到就不给，不显示一个点了没内容的按钮。 */
  legalDocuments?: ReadonlyArray<LoginLegalDocument>
  /** 点开“开源许可”时读随包的清单。没接通就不给，那一行也不显示。 */
  onReadLicenses?(): Promise<LicensesResult>
  /** 一进来就开着的弹窗，例如从别处点“查看备份”过来。 */
  initialDialog?: DataDialog
  onCleanUp(): Promise<SettingsActionResult>
  onPrivacyChange(change: { sendErrorReports?: boolean; shareUsageStatistics?: boolean }): void
  onOpenLogs(): void
  backupHandlers: BackupHandlers
}

function StorageCard({ storage, storageFailure, onRetryStorage, onCleanUp }: Pick<DataPageProps, 'storage' | 'storageFailure' | 'onRetryStorage' | 'onCleanUp'>) {
  const [failure, setFailure] = useState<string>()
  const { pending, run } = useSettingsAction()

  async function cleanUp() {
    setFailure(undefined)
    const result = await run(onCleanUp)
    if (result && !result.ok) setFailure(result.message)
  }

  if (storageFailure) return (
    <SettingsCard className="settings-storage">
      <SettingsRow title={<span role="alert">{storageFailure}</span>} className="wraps">
        {onRetryStorage && <Button onClick={onRetryStorage}>重试</Button>}
      </SettingsRow>
    </SettingsCard>
  )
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
  const { transfer, legalDocuments, onReadLicenses } = props
  const [dialog, setDialog] = useState(props.initialDialog)
  const closeDialog = () => setDialog(undefined)
  return (
    <SettingsPage section="privacy">
      <SettingsHeading>占用空间</SettingsHeading>
      <StorageCard storage={props.storage} storageFailure={props.storageFailure} onRetryStorage={props.onRetryStorage} onCleanUp={props.onCleanUp} />
      {props.storageFolder}
      <SettingsHeading>备份与迁移</SettingsHeading>
      <SettingsCard>
        <SettingsRow title="工具配置备份" description={props.backupFailure ?? (props.readingBackups ? '正在读取' : props.lastBackupLabel ? `最近备份：${props.lastBackupLabel}` : '尚未备份')}>
          {props.backupFailure && props.onRetryBackups
            ? <Button onClick={props.onRetryBackups}>重试</Button>
            : <Button disabled={props.readingBackups} onClick={() => setDialog('backups')}>查看备份</Button>}
        </SettingsRow>
        {transfer && <SettingsRow title="导出设置和对话记录"><Button onClick={() => setDialog('export')}><Icon name="download" size={16} />导出</Button></SettingsRow>}
        {transfer && <SettingsRow title="从其他电脑导入"><Button onClick={() => setDialog('import')}><Icon name="upload" size={16} />导入</Button></SettingsRow>}
      </SettingsCard>
      <SettingsHeading>隐私</SettingsHeading>
      <SettingsCard>
        <SettingsRow title="自动发送错误报告" description="不包含文件内容和 API Key"><Switch label="自动发送错误报告" checked={props.sendErrorReports} onChange={(sendErrorReports) => props.onPrivacyChange({ sendErrorReports })} /></SettingsRow>
        <SettingsRow title="匿名使用统计"><Switch label="匿名使用统计" checked={props.shareUsageStatistics} onChange={(shareUsageStatistics) => props.onPrivacyChange({ shareUsageStatistics })} /></SettingsRow>
        <SettingsRow title="运行日志"><Button aria-label="查看运行日志" onClick={props.onOpenLogs}>查看</Button></SettingsRow>
        {legalDocuments && <SettingsRow title="用户协议和隐私政策"><Button aria-label="查看用户协议和隐私政策" onClick={() => setDialog('legal')}>查看</Button></SettingsRow>}
        {onReadLicenses && <SettingsRow title="开源许可"><Button aria-label="查看开源许可" onClick={() => setDialog('licenses')}>查看</Button></SettingsRow>}
      </SettingsCard>
      {dialog === 'backups' && <BackupDialog backups={props.backups} limit={props.backupLimit} {...props.backupHandlers} onClose={closeDialog} />}
      {transfer && dialog === 'export' && <ExportDialog parts={transfer.exportParts} state={transfer.exportState} {...transfer.exportHandlers} onClose={closeDialog} />}
      {transfer && dialog === 'import' && <ImportDialog state={transfer.importState} {...transfer.importHandlers} onClose={closeDialog} />}
      {legalDocuments && dialog === 'legal' && <LegalDialog documents={legalDocuments} onClose={closeDialog} />}
      {onReadLicenses && dialog === 'licenses' && <LicensesDialog onRead={onReadLicenses} onClose={closeDialog} />}
    </SettingsPage>
  )
}
