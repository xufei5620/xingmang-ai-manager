import { memo, useMemo, type ReactNode } from 'react'
import type { ChatConversationDetail, ChatMessageRecord } from '../../../core/chat-contract'
import { Button, IconButton } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import type { ProviderLogoName } from '../../ui/ProviderLogo'
import { AssistantRow, UserBubble } from './Bubbles'
import { FileChanges, type FileChangeActions, type FileDiff } from './FileChanges'
import { formatClock, formatDuration, iconForFile } from './format'
import { Markdown, type MarkdownActions } from './Markdown'
import { NoticeCard } from './NoticeCard'
import { Step, StepRow, Subagents, Thinking } from './Steps'
import { describeInstalling, describeRecharged, describeStop, resumeAction, type NoticeActionId, type StopCause, type StopNotice } from './stop-notice'
import { buildTurn, sameMessages, type TranscriptItem, type TurnStop } from './transcript'

export interface TranscriptActions extends MarkdownActions, FileChangeActions {
  /** turnId 是停下来的那一轮；还没有轮次的（一句话没发成）就没有。 */
  onNoticeAction(action: NoticeActionId, turnId: string | undefined): void
}

/** 停下来以后又有了变化：已经充了值，或者正在装。 */
export interface StopProgress {
  rechargedBalanceLabel?: string
  installPercent?: number
}

interface TranscriptProviderInfo {
  providerName: string
  providerLogo: ProviderLogoName
  modelName?: string
}

interface StopCardProps extends StopProgress {
  cause: StopCause
  turnId?: string
  onAction: TranscriptActions['onNoticeAction']
}

function noticeFor(cause: StopCause, { rechargedBalanceLabel, installPercent }: StopProgress): StopNotice {
  if (rechargedBalanceLabel !== undefined && (cause.code === 'INSUFFICIENT_BALANCE' || cause.reason === 'insufficient-balance')) return describeRecharged(rechargedBalanceLabel, cause.hasProgress)
  if (installPercent !== undefined && cause.code === 'TOOL_NOT_INSTALLED') return describeInstalling(cause.providerName)
  return describeStop(cause)
}

export function StopCard({ cause, turnId, onAction, rechargedBalanceLabel, installPercent }: StopCardProps) {
  const { actions, ...notice } = noticeFor(cause, { rechargedBalanceLabel, installPercent })
  return <NoticeCard {...notice} progressPercent={notice.tone === 'busy' ? installPercent : undefined} actions={actions.map(({ id, label, primary }) => ({ label, primary, onSelect: () => onAction(id, turnId) }))} />
}

export function Shimmer({ children }: { children: ReactNode }) {
  return <span className="conversation-shimmer" role="status">{children}</span>
}

interface ItemProps {
  item: TranscriptItem
  actions: MarkdownActions
}

function Item({ item, actions }: ItemProps) {
  switch (item.type) {
    case 'text': return <Markdown text={item.text} streaming={item.streaming} onOpenLink={actions.onOpenLink} onCopy={actions.onCopy} />
    case 'thinking': return <Thinking item={item} />
    case 'step': return <Step step={item} />
    case 'subagents': return <Subagents agents={item.agents} />
  }
}

function isMoving(item: TranscriptItem | undefined): boolean {
  if (item?.type === 'text') return item.streaming
  if (item?.type === 'subagents') return item.agents.some(({ status }) => status === 'running')
  return item?.status === 'running'
}

export interface TurnViewProps extends TranscriptProviderInfo, StopProgress {
  turnId: string
  messages: ReadonlyArray<ChatMessageRecord>
  active: boolean
  /** 只有最后一轮给“继续”“重试”这些按钮，前面的只留文字。 */
  latest: boolean
  lastStop?: Pick<ChatConversationDetail, 'lastStopReason' | 'lastStopHasProgress'>
  /** 正在等客户：批准一步操作，还是确认计划。 */
  waiting?: 'approval' | 'plan'
  /** 计划还没写进消息时，先用请求里带的那一份。 */
  planMarkdown?: string
  diffs: Readonly<Record<string, FileDiff>>
  isSystemOpenable(relativePath: string): boolean
  actions: TranscriptActions
}

function Stopped({ stop, latest, turnId, onAction }: { stop: TurnStop; latest: boolean; turnId: string; onAction: TranscriptActions['onNoticeAction'] }) {
  const resume = resumeAction(stop.hasProgress)
  return <div className="conversation-stopped"><span>已停止</span>{latest && <Button onClick={() => onAction(resume, turnId)}>{resume === 'continue' ? '继续' : '重试'}</Button>}</div>
}

function TurnContent(props: TurnViewProps) {
  const { turnId, messages, active, latest, lastStop, waiting, planMarkdown, actions, providerName } = props
  const turn = useMemo(() => buildTurn({ turnId, messages }, { active, lastStop }), [active, lastStop, messages, turnId])
  const { user, items, process, stop, fileChanges } = turn
  const showsPlan = planMarkdown !== undefined && !items.some((item) => item.type === 'text' && item.text.trim() === planMarkdown.trim())
  const waitingSubagent = items.some((item) => item.type === 'subagents' && item.agents.some(({ status }) => status === 'awaiting-approval'))
  const idle = active && !waiting && !isMoving(items.at(-1))
  const empty = items.length === 0 && process.length === 0 && !stop && !fileChanges && !active
  return (
    <div className="conversation-turn" data-turn={turnId}>
      {user && <UserBubble text={user.content} attachments={user.attachments?.map(({ attachmentId, name }) => ({ key: attachmentId, name, icon: iconForFile(name) }))} />}
      {!empty && (
        <AssistantRow logo={props.providerLogo}>
          {process.length > 0 && (
            <StepRow icon="list-checks" label="处理过程" note={formatDuration(turn.processDurationMs)} detailsClassName="conversation-process">
              {process.map((item) => <Item key={item.key} item={item} actions={actions} />)}
            </StepRow>
          )}
          {items.map((item) => <Item key={item.key} item={item} actions={actions} />)}
          {showsPlan && <Markdown text={planMarkdown} onOpenLink={actions.onOpenLink} onCopy={actions.onCopy} />}
          {waiting === 'approval' && !waitingSubagent && <div className="conversation-step-row waiting"><Icon name="hand" size={16} />等待批准</div>}
          {idle && <Shimmer>{items.length === 0 ? `正在启动 ${providerName}` : '正在处理'}</Shimmer>}
          {fileChanges && <FileChanges changes={fileChanges} diffs={props.diffs} isSystemOpenable={props.isSystemOpenable} onRequestDiff={actions.onRequestDiff} onOpenFile={actions.onOpenFile} onRevealFile={actions.onRevealFile} onOpenFolder={actions.onOpenFolder} />}
          {stop && (stop.byCustomer
            ? <Stopped stop={stop} latest={latest} turnId={turnId} onAction={actions.onNoticeAction} />
            : latest
              ? <StopCard cause={{ ...stop, providerName, modelName: props.modelName }} turnId={turnId} onAction={actions.onNoticeAction} rechargedBalanceLabel={props.rechargedBalanceLabel} installPercent={props.installPercent} />
              : <div className="conversation-stopped"><span>{describeStop({ ...stop, providerName, modelName: props.modelName }).title}</span></div>)}
          {turn.finishedAt && (
            <div className="conversation-reply-footer">
              {turn.answerText && <IconButton icon="copy" iconSize={16} label="复制" onClick={() => actions.onCopy(turn.answerText, 'text')} />}
              <time dateTime={turn.finishedAt}>{formatClock(turn.finishedAt)}</time>
            </div>
          )}
        </AssistantRow>
      )}
    </div>
  )
}

function sameTurn(previous: TurnViewProps, next: TurnViewProps): boolean {
  const { messages: before, ...left } = previous
  const { messages: after, ...right } = next
  const keys = Object.keys({ ...left, ...right }) as ReadonlyArray<keyof typeof left>
  return keys.every((key) => Object.is(left[key], right[key])) && sameMessages(before, after)
}

/** 出字时前面几十轮都没变，只重画最后这一轮。 */
export const TurnView = memo(TurnContent, sameTurn)
