import { useContext, useId, useMemo, useState, type ReactNode } from 'react'
import type { ChatApprovalDetails, ChatApprovalFileItem } from '../../../core/chat-contract'
import { DesktopPlatformContext } from '../../app/ShellOverlayRoot'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { Icon, type IconName } from '../../ui/Icon'
import type { ProviderLogoName } from '../../ui/ProviderLogo'
import { describeApproval } from './approval'
import { countDiffLines } from './diff'
import { FileRow } from './FileChanges'
import { flattenStatement, formatFileSize, revealHidden } from './format'
import { PromptOwner, usePromptGuard } from './prompt'

interface PromptActions {
  /** 正在把客户的回答交上去，再点不算。 */
  busy?: boolean
  stopping?: boolean
  onStop(): void
}

interface PromptCardProps extends PromptActions {
  icon: IconName
  title: string
  statement?: ReactNode
  statementTitle?: string
  danger?: boolean
  incomplete?: boolean
  heading?: ReactNode
  folder?: { name: string; hint?: string; onOpen?(): void }
  denyLabel: string
  allowLabel: string
  /** 不能批准时不画这个按钮，不是画成灰的。 */
  canAllow: boolean
  leading?: ReactNode
  children?: ReactNode
  onDeny(): void
  onAllow(): void
}

/**
 * 装在输入框的位置、等客户决定的那张卡片。换一条请求时要换 key，半秒的保护才会重新算。
 * 光标落在卡片本身：客户正在打字时按的回车、空格都不会变成批准。
 */
export function PromptCard({ icon, title, statement, statementTitle, danger, incomplete, heading, folder, denyLabel, allowLabel, canAllow, busy, stopping, leading, children, onStop, onDeny, onAllow }: PromptCardProps) {
  const { card, isReady } = usePromptGuard()
  const titleId = useId()

  // 卡片换上来的地方原来是“停止”，客户想点停止时会正好点在“允许一次”上。
  function decide(action: () => void) {
    if (!busy && !stopping && isReady()) action()
  }

  return (
    <div ref={card} className={classNames('conversation-prompt', danger && 'danger')} role="group" aria-labelledby={titleId} tabIndex={-1}>
      {heading}
      <div className="conversation-prompt-title">
        <span className="conversation-prompt-icon"><Icon name={icon} size={19} /></span>
        <div className="xm-spacer"><b id={titleId}>{title}</b>{statement && <span className={classNames(incomplete && 'incomplete')} title={statementTitle}>{statement}</span>}</div>
        {folder && (folder.onOpen
          ? <button type="button" className="conversation-prompt-folder" title={folder.hint ?? '打开文件夹'} onClick={folder.onOpen}><Icon name="folder" size={15} />{folder.name}</button>
          : <span className="conversation-prompt-folder" title={folder.hint}><Icon name="folder" size={15} />{folder.name}</span>)}
      </div>
      {children}
      <div className="conversation-prompt-actions">
        <Button variant="quiet" disabled={stopping} onClick={onStop}><i className="conversation-stop-mark" />{stopping ? '正在停止' : '停止'}</Button>
        {leading}
        <span className="xm-spacer" />
        <Button disabled={stopping} aria-disabled={busy || undefined} onClick={() => decide(onDeny)}>{denyLabel}</Button>
        {canAllow && <Button variant="primary" disabled={stopping} aria-disabled={busy || undefined} onClick={() => decide(onAllow)}>{allowLabel}</Button>}
      </div>
    </div>
  )
}

interface ApprovalCardProps extends PromptActions {
  approval: ChatApprovalDetails
  providerName: string
  providerLogo: ProviderLogoName
  onOpenFolder?(): void
  onDeny(): void
  onAllow(): void
}

function fileName({ displayName, movedToName }: ChatApprovalFileItem): string {
  return movedToName === undefined ? displayName : `${displayName} → ${movedToName}`
}

function ApprovalFile({ file, deleting }: { file: ChatApprovalFileItem; deleting: boolean }) {
  const { previewDiff } = file
  const counts = useMemo(() => previewDiff && (!deleting || file.change) ? countDiffLines(previewDiff) : undefined, [deleting, previewDiff])
  if (file.change === 'delete') return <FileRow name={file.displayName} sizeLabel="删除" />
  if (deleting && !file.change) return <FileRow name={file.displayName} sizeLabel={formatFileSize(file.sizeBytes)} />
  return (
    <FileRow
      name={fileName(file)}
      kind={counts ? counts.isNewFile ? 'added' : 'modified' : undefined}
      linesAdded={file.previewDiffTruncated ? undefined : counts?.added}
      linesRemoved={file.previewDiffTruncated ? undefined : counts?.removed}
      expandable={counts !== undefined}
      diff={previewDiff ? { status: 'ready', text: previewDiff, truncated: Boolean(file.previewDiffTruncated) } : undefined}
    />
  )
}

export function ApprovalCard({ approval, providerName, providerLogo, busy, stopping, onOpenFolder, onStop, onDeny, onAllow }: ApprovalCardProps) {
  const [commandOpen, setCommandOpen] = useState(false)
  const platform = useContext(DesktopPlatformContext)
  const view = useMemo(() => describeApproval(approval, platform), [approval, platform])
  const { command, statement } = view
  const showCommand = command !== undefined && (view.commandForced || commandOpen)
  const incomplete = statement?.from === 'incomplete'
  return (
    <PromptCard
      icon={view.icon}
      title={view.title}
      statement={statement && <>{statement.from === 'ai' && <i>AI 说明：</i>}{statement.text}</>}
      statementTitle={statement?.text}
      danger={view.danger}
      incomplete={incomplete}
      heading={approval.subagent && <PromptOwner name={`${providerName} 子智能体`} logo={providerLogo} task={flattenStatement(approval.subagent.taskSummary || approval.subagent.displayName)} position={approval.queuePosition} total={approval.queueTotal} />}
      folder={approval.folderName ? { name: flattenStatement(approval.folderName), hint: approval.folderHoverLabel, onOpen: onOpenFolder } : undefined}
      denyLabel="拒绝"
      allowLabel="允许一次"
      canAllow={view.canAllow}
      busy={busy}
      stopping={stopping}
      leading={command !== undefined && !view.commandForced && <Button variant="quiet" aria-expanded={commandOpen} onClick={() => setCommandOpen(!commandOpen)}>{commandOpen ? '收起命令' : '查看命令'}</Button>}
      onStop={onStop}
      onDeny={onDeny}
      onAllow={onAllow}
    >
      {view.tags.length > 0 && <div className="conversation-prompt-tags">{view.tags.map(({ label, warning }) => <span key={label} className={classNames(warning && 'warning')}>{warning && <Icon name="triangle-alert" size={14} />}{label}</span>)}</div>}
      {view.files.length > 0 && <div className="conversation-prompt-files" tabIndex={view.files.length > 7 ? 0 : undefined}>
        {view.files.map((file, index) => approval.kind === 'edit-file' && file.outsideProjectFolder
          ? <FileRow key={index} name={file.displayName} sizeLabel="不能修改" />
          : <ApprovalFile key={index} file={file} deleting={view.danger} />)}
      </div>}
      {showCommand && <div className={classNames('conversation-prompt-command', incomplete && 'incomplete')} tabIndex={0} role="group" aria-label="命令">{revealHidden(command)}{incomplete && ' …'}</div>}
    </PromptCard>
  )
}

interface PlanCardProps extends PromptActions {
  folder?: { name: string; onOpen?(): void }
  onRefine(): void
  onExecute(): void
}

export function PlanCard({ folder, onRefine, onExecute, ...actions }: PlanCardProps) {
  return <PromptCard icon="list-checks" title="计划已制定" statement="确认后开始执行" folder={folder} denyLabel="继续完善" allowLabel="开始执行" canAllow {...actions} onDeny={onRefine} onAllow={onExecute} />
}
