import { QuestionRecord } from '../conversation/QuestionRecord'
import type { ReactNode } from 'react'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { Icon, type IconName } from '../../ui/Icon'
import { ProviderBadge } from '../../ui/ProviderLogo'
import { countReturns, describeUndone, findProvider, hasPassedReview } from './task-state'
import { hasTextResult } from './TextResult'
import type { Teamwork, TeamworkEntry, TeamworkProvider, TeamworkRequest } from './types'

export interface LogActions {
  onOpenTask(taskId: string): void
  onRespond(requestId: string, actionId: string): void
  onOpenFolder(): void
  onSaveAsBot?(): void
  onUndo?(): void
  onRestore?(): void
}

type CoordinatorEntry = Exclude<TeamworkEntry, { kind: 'customer-message' | 'question-answered' }>

type LogBlock =
  | { kind: 'customer'; entry: Extract<TeamworkEntry, { kind: 'customer-message' | 'question-answered' }> }
  | { kind: 'coordinator'; entries: ReadonlyArray<CoordinatorEntry> }

/** 主 AI 连着的几条合在一起画，只出现一次头像。 */
export function groupEntries(entries: ReadonlyArray<TeamworkEntry>): ReadonlyArray<LogBlock> {
  const blocks: LogBlock[] = []
  for (const entry of entries) {
    const last = blocks.at(-1)
    if (entry.kind === 'customer-message' || entry.kind === 'question-answered') blocks.push({ kind: 'customer', entry })
    else if (last?.kind === 'coordinator') blocks[blocks.length - 1] = { kind: 'coordinator', entries: [...last.entries, entry] }
    else blocks.push({ kind: 'coordinator', entries: [entry] })
  }
  return blocks
}

export function CoordinatorRow({ provider, children }: { provider?: TeamworkProvider; children: ReactNode }) {
  return <div className="teamwork-coordinator-row">{provider && <ProviderBadge name={provider.logo} />}<div>{children}</div></div>
}

export function CustomerBubble({ children }: { children: ReactNode }) {
  return <div className="teamwork-bubble">{children}</div>
}

export function TraceRow({ icon, text, detail, wrap, onOpen }: { icon: IconName; text: string; detail?: string; wrap?: boolean; onOpen?(): void }) {
  const content = <><Icon name={icon} size={16} /><span>{text}</span>{detail && <small>{detail}</small>}{onOpen && <Icon name="chevron-right" size={15} />}</>
  return onOpen
    ? <button type="button" className="teamwork-trace" onClick={onOpen}>{content}</button>
    : <div className={classNames('teamwork-trace', wrap && 'returned')}>{content}</div>
}

function CoordinatorEntryRow({ entry, teamwork, onOpenTask }: { entry: CoordinatorEntry; teamwork: Teamwork; onOpenTask(taskId: string): void }) {
  if (entry.kind === 'coordinator-message') return <div className="teamwork-text">{entry.text}</div>
  if (entry.kind === 'notice') return <TraceRow icon={entry.icon} text={entry.text} />
  const task = teamwork.tasks.find(({ id }) => id === entry.taskId)
  const provider = findProvider(teamwork.providers, task?.providerId)
  if (!task) return null
  if (entry.kind === 'task-returned') return <TraceRow wrap icon="undo-2" text={`${task.title}已退回${provider ? ` ${provider.name}` : ''}：${entry.reason}`} />
  const undone = task.artifact?.undone
  const textDelivery = hasTextResult(task) && Boolean(task.resultText?.trim())
  const summary = textDelivery && task.resultSummary === task.resultText ? undefined : task.resultSummary
  return (
    <button type="button" className={classNames('teamwork-card', 'teamwork-delivery', undone && 'undone')} onClick={() => onOpenTask(task.id)}>
      {provider && <ProviderBadge name={provider.logo} />}
      <span className="teamwork-fill"><b>{task.artifact?.name ?? task.title}</b><small>{undone ? '已撤销' : task.executionNotice ?? summary}</small></span>
      {textDelivery && <small>查看原文</small>}
      <Icon name="chevron-right" size={16} />
    </button>
  )
}

export function TeamworkEntries({ teamwork, onOpenTask }: { teamwork: Teamwork; onOpenTask(taskId: string): void }) {
  const coordinator = findProvider(teamwork.providers, teamwork.coordinatorId)
  return groupEntries(teamwork.entries).map((block) => {
    if (block.kind === 'coordinator') {
      return <CoordinatorRow key={block.entries[0]?.id} provider={coordinator}>{block.entries.map((entry) => <CoordinatorEntryRow key={entry.id} entry={entry} teamwork={teamwork} onOpenTask={onOpenTask} />)}</CoordinatorRow>
    }
    return block.entry.kind === 'customer-message'
      ? <CustomerBubble key={block.entry.id}>{block.entry.text}</CustomerBubble>
      : <QuestionRecord key={block.entry.id} entries={block.entry.answers.map((answer) => answer.secret && answer.answer ? { ...answer, answer: '已填写' } : answer)} />
  })
}

export function RequestCard({ request, provider, onRespond }: { request: TeamworkRequest; provider?: TeamworkProvider; onRespond(requestId: string, actionId: string): void }) {
  return (
    <section className={classNames('teamwork-request', request.tone)} role="group" aria-label={request.title}>
      <header>
        {provider && <ProviderBadge name={provider.logo} />}
        <div className="teamwork-fill"><b>{request.title}</b><p>{request.detail}</p></div>
      </header>
      {request.files && request.files.length > 0 && (
        <ul>{request.files.map(({ name, icon }, index) => <li key={`${index}-${name}`}><Icon name={icon} size={15} /><span title={name}>{name}</span></li>)}</ul>
      )}
      {request.command !== undefined && <pre>{request.command}</pre>}
      <footer>
        {request.actions.map(({ id, label, variant }) => <Button key={id} variant={variant} onClick={() => onRespond(request.id, id)}>{label}</Button>)}
      </footer>
    </section>
  )
}

export function ChangeActions({ teamwork, onUndo, onRestore, onSaveAsBot }: Pick<LogActions, 'onUndo' | 'onRestore' | 'onSaveAsBot'> & { teamwork: Teamwork }) {
  const undone = onRestore ? describeUndone(teamwork.changes, teamwork.restoreCount) : null
  const restoreFailures = teamwork.restoreFailures ?? []
  const pending = teamwork.pendingRestores ?? []
  const retryCount = restoreFailures.filter((file) => file.retryable).length
  const save = undone === null ? onSaveAsBot : undefined
  const remaining = teamwork.changes.filter((change) => !change.undone)
  // 点开也没有一处能选的，不给按钮，直接写明白。
  const irreversible = remaining.length > 0 && remaining.every((change) => change.irreversible)
  const undo = remaining.length > 0 && !irreversible ? onUndo : undefined
  return (
    <>
      {teamwork.undoFailures && teamwork.undoFailures.length > 0 && (
        <section className="teamwork-request error teamwork-undo-failures" role="status">
          <b>以下文件未能撤销</b>
          <ul>{teamwork.undoFailures.map(({ id, name, reason }) => <li key={id}><bdi>{name}</bdi>　{reason}</li>)}</ul>
        </section>
      )}
      {restoreFailures.length > 0 || pending.length > 0 ? (
        <section className={`teamwork-request teamwork-undo-failures${restoreFailures.length ? ' error' : ''}`} role="status">
          {restoreFailures.length > 0 && <>
            <b>以下文件未能恢复</b>
            <ul>{restoreFailures.map(({ id, name, reason, retryable }) => <li key={id}><bdi>{name}</bdi>　{reason}{retryable && onRestore && '（可重试）'}</li>)}</ul>
          </>}
          {pending.length > 0 && <>
            <b>以下文件尚未尝试恢复</b>
            <ul>{pending.map(({ id, name }) => <li key={id}><bdi>{name}</bdi></li>)}</ul>
          </>}
          {onRestore && pending.length + retryCount > 0 && <footer><Button onClick={onRestore}>{pending.length ? '继续恢复' : '重试恢复'} {pending.length + retryCount} 项</Button></footer>}
        </section>
      ) : undone !== null && <div className="teamwork-undone"><Icon name="undo-2" size={17} /><span className="teamwork-fill">{undone}</span><Button onClick={onRestore}>恢复</Button></div>}
      {irreversible && onUndo && <div className="teamwork-text loose">{remaining.length} 个文件由命令改动，未能先保存原文件，无法撤销。</div>}
      {(save || undo) && (
        <div className="teamwork-summary-actions">
          {save && <Button variant="primary" onClick={save}><Icon name="calendar-sync" size={16} />设为 Bot</Button>}
          {undo && <Button onClick={undo}><Icon name="undo-2" size={16} />撤销本次修改</Button>}
        </div>
      )}
    </>
  )
}

export function CompletedSummary({ teamwork, onOpenFolder, textResult, onSaveAsBot, onUndo, onRestore }: LogActions & { teamwork: Teamwork; textResult?: { text?: string; missing?: string; onOpen(): void } }) {
  const tasks = teamwork.tasks.filter(({ status }) => status !== 'skipped')
  const passed = tasks.filter(hasPassedReview).length
  const hasDenial = tasks.some((task) => task.executionNotice)
  const checks = passed === tasks.length ? `${passed} 项检查全部通过`
    : hasDenial ? `${passed} 项检查通过，其他任务请查看记录` : `${passed} 项检查通过，${tasks.length - passed} 项未检查`
  const returns = countReturns(tasks)
  const undoable = teamwork.changes.length > 0
  const summary = teamwork.summary.filter((text) => text !== textResult?.text
    && !(textResult?.missing && tasks.some((task) => task.resultText === text)))
  return (
    <>
      {summary.map((text) => <div key={text} className="teamwork-text loose">{text}</div>)}
      {textResult && <TraceRow icon="file-text" text={textResult.missing ?? '查看结果'} onOpen={textResult.onOpen} />}
      {(undoable || tasks.some((task) => task.artifact?.exists)) && (
        <TraceRow icon="folder-check" text={`${hasDenial ? '查看文件夹' : '已保存到'} ${teamwork.folderLabel}`} onOpen={onOpenFolder} />
      )}
      {teamwork.reviewEnabled && passed > 0 && <TraceRow icon="shield-check" text={checks} detail={returns > 0 ? `退回修改 ${returns} 次` : undefined} />}
      <ChangeActions teamwork={teamwork} onUndo={onUndo} onRestore={onRestore} onSaveAsBot={onSaveAsBot} />
    </>
  )
}
