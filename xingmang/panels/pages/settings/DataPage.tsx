import { useState, type ReactNode } from 'react'
import { problemReportingExplanation, problemReportingUnavailable } from '../../app/problem-reporting-copy'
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

export type DataDialog = 'backups' | 'export' | 'import' | 'transferred' | 'legal'

export interface DataTransfer {
  exportParts: ReadonlyArray<ExportPart>
  exportState: ExportState
  importState: ImportState
  exportHandlers: ExportHandlers
  importHandlers: ImportHandlers
  onDismiss?(): void
  renderTransferred?(onClose: () => void): ReactNode
}

export interface PrivacyProps {
  sendErrorReports: boolean
  shareUsageStatistics: boolean
  savingPrivacy?: readonly ('sendErrorReports' | 'shareUsageStatistics')[]
  reportsUnavailable?: boolean
  usageUnavailable?: boolean
  onOpenTerms?(): void
  onOpenPolicy?(): void
  onPrivacyChange(change: { sendErrorReports?: boolean; shareUsageStatistics?: boolean }): void
}

interface DataPageProps extends PrivacyProps {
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
  /** 预览有本地正文，正式版沿用帮助页的两个固定链接。 */
  legalDocuments?: ReadonlyArray<LoginLegalDocument>
  /** 一进来就开着的弹窗，例如从别处点“查看备份”过来。 */
  initialDialog?: DataDialog
  onCleanUp(): Promise<SettingsActionResult>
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
      <p className="settings-faint" style={{ marginTop: 12 }}>统计和清理都涵盖这台电脑上所有账号。群聊和分工记录计入对话。点「清理」只删除缩略图缓存和安装残留。</p>
      <FailureLine message={failure} />
    </SettingsCard>
  )
}

function LegalDialog({ documents, onClose }: { documents: ReadonlyArray<LoginLegalDocument>; onClose(): void }) {
  const [activeId, setActiveId] = useState<LoginLegalDocument['id']>(documents[0]?.id ?? 'terms')
  return <LoginLegalDialog documents={documents} activeId={activeId} onSelect={setActiveId} onClose={onClose} />
}

function privacyStatus(sendErrorReports: boolean, shareUsageStatistics: boolean): string {
  if (sendErrorReports && shareUsageStatistics) return '两项均已开启'
  if (sendErrorReports) return '仅开启了自动发送错误报告'
  if (shareUsageStatistics) return '仅开启了匿名使用统计'
  return '两项均已关闭'
}

function PrivacyRows(props: PrivacyProps) {
  const { sendErrorReports, shareUsageStatistics, savingPrivacy = [], reportsUnavailable, usageUnavailable, onPrivacyChange } = props
  const unavailable = [reportsUnavailable && '自动发送错误报告', usageUnavailable && '匿名使用统计'].filter(Boolean).join('和')
  const notices = [unavailable && `暂时读不到${unavailable}设置`, savingPrivacy.length > 0 && '正在保存隐私设置'].filter(Boolean)
  const status = notices.join('，') || privacyStatus(sendErrorReports, shareUsageStatistics)
  return (
    <>
      {!reportsUnavailable && (
        <SettingsRow title="自动发送错误报告" description="星芒崩溃或卡顿时发送错误报告。关闭后不再发送这类报告。">
          <fieldset style={{ display: 'contents' }} disabled={savingPrivacy.includes('sendErrorReports')}>
            <Switch label="自动发送错误报告" checked={sendErrorReports} onChange={(sendErrorReports) => onPrivacyChange({ sendErrorReports })} />
          </fieldset>
        </SettingsRow>
      )}
      {!usageUnavailable && (
        <SettingsRow title="匿名使用统计" description="每天发送匿名统计，包括星芒版本、系统、已安装的工具、安装和更新结果、卡顿次数等。关闭后不再发送这些统计。">
          <fieldset style={{ display: 'contents' }} disabled={savingPrivacy.includes('shareUsageStatistics')}>
            <Switch label="匿名使用统计" checked={shareUsageStatistics} onChange={(shareUsageStatistics) => onPrivacyChange({ shareUsageStatistics })} />
          </fieldset>
        </SettingsRow>
      )}
      <SettingsRow
        title={<span role="status">{status}</span>}
        description={unavailable ? problemReportingUnavailable : `要停止发送所有错误报告和匿名使用统计，请同时关闭以上两项。${problemReportingExplanation}`}
      />
      <SettingsRow
        title="登录后的版本报告"
        description="星芒通常每天向管理后台发送一次报告，包含账号所属服务、账号编号、星芒版本、操作系统和芯片架构。切换账号或升级后，当天可能再次发送。版本报告不受这两个开关影响。"
      />
    </>
  )
}

function PolicyRow({ onOpenTerms, onOpenPolicy }: Pick<PrivacyProps, 'onOpenTerms' | 'onOpenPolicy'>) {
  if (!onOpenPolicy) return null
  return (
    <SettingsRow title={onOpenTerms ? '用户协议和隐私政策' : '隐私政策'} className="settings-policy wraps">
      {onOpenTerms && <Button onClick={onOpenTerms}>查看用户协议</Button>}
      <Button aria-label="查看隐私政策" onClick={onOpenPolicy}>{onOpenTerms ? '查看隐私政策' : '查看'}</Button>
    </SettingsRow>
  )
}

export function PrivacyPage(privacy: PrivacyProps) {
  return (
    <SettingsPage section="privacy">
      <SettingsHeading>隐私</SettingsHeading>
      <SettingsCard>
        <PrivacyRows {...privacy} />
        <PolicyRow {...privacy} />
      </SettingsCard>
    </SettingsPage>
  )
}

export function DataPage(props: DataPageProps) {
  const { transfer, legalDocuments } = props
  const [dialog, setDialog] = useState(props.initialDialog)
  const closeDialog = () => setDialog(undefined)
  function leaveTransfer(next?: 'transferred') {
    transfer?.onDismiss?.()
    setDialog(next)
  }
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
        {transfer?.renderTransferred && (
          <SettingsRow title="导入的对话" description="仅当前账号可在本机查看文字副本">
            <Button aria-label="查看导入的对话" onClick={() => setDialog('transferred')}>查看</Button>
          </SettingsRow>
        )}
      </SettingsCard>
      <SettingsHeading>隐私</SettingsHeading>
      <SettingsCard>
        <PrivacyRows {...props} />
        <SettingsRow title="运行日志"><Button aria-label="查看运行日志" onClick={props.onOpenLogs}>查看</Button></SettingsRow>
        {legalDocuments?.length ? (
          <SettingsRow title="用户协议和隐私政策" className="settings-policy"><Button aria-label="查看用户协议和隐私政策" onClick={() => setDialog('legal')}>查看</Button></SettingsRow>
        ) : <PolicyRow {...props} />}
      </SettingsCard>
      {dialog === 'backups' && <BackupDialog backups={props.backups} limit={props.backupLimit} {...props.backupHandlers} onClose={closeDialog} />}
      {transfer && dialog === 'export' && <ExportDialog parts={transfer.exportParts} state={transfer.exportState} {...transfer.exportHandlers} onClose={() => leaveTransfer()} />}
      {transfer && dialog === 'import' && (
        <ImportDialog
          state={transfer.importState}
          {...transfer.importHandlers}
          onViewConversations={transfer.renderTransferred ? () => leaveTransfer('transferred') : transfer.importHandlers.onViewConversations}
          onClose={() => leaveTransfer()}
        />
      )}
      {dialog === 'transferred' && transfer?.renderTransferred?.(closeDialog)}
      {legalDocuments && dialog === 'legal' && <LegalDialog documents={legalDocuments} onClose={closeDialog} />}
    </SettingsPage>
  )
}
