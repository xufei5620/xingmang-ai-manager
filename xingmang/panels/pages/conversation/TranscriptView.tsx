import { Fragment, memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ChatConversationDetail, ChatMessageRecord } from '../../../core/chat-contract'
import { Button, IconButton } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import type { ProviderLogoName } from '../../ui/ProviderLogo'
import { AssistantRow, UserBubble } from './Bubbles'
import { FileChanges, type FileChangeActions, type FileDiff } from './FileChanges'
import { findLast } from './find-last'
import { formatClock, formatDuration, iconForFile, toSkillBubble } from './format'
import { Markdown, type MarkdownActions } from './Markdown'
import { NoticeCard } from './NoticeCard'
import { canAnswerLater } from './question-draft'
import type { QuestionLogEntry } from './question-log'
import { QuestionRecord, UnansweredQuestion } from './QuestionRecord'
import { Step, StepRow, Subagents, Thinking } from './Steps'
import { describeInstalling, describeRecharged, describeStop, resumeAction, retryChargeWarning, type NoticeActionId, type StopCause, type StopNotice } from './stop-notice'
import { buildTurn, replyForReading, sameMessages, splitAtRecords, type TranscriptItem, type TurnStop } from './transcript'

export interface TranscriptActions extends MarkdownActions, FileChangeActions {
  /** turnId 是停下来的那一轮；还没有轮次的（一句话没发成）就没有。 */
  onNoticeAction(action: NoticeActionId, turnId: string | undefined): void
  /** 跳过、过期以后要补答，重新打开那张卡片。 */
  onReopenQuestion(requestId: string): void
}

/** 停下来以后又有了变化：已经充了值，或者正在装。 */
export interface StopProgress {
  rechargedBalanceLabel?: string
  installPercent?: number
}

export interface TranscriptProviderInfo extends Pick<StopCause, 'canChangeModel' | 'canCompact'> {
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
  if (rechargedBalanceLabel !== undefined && (cause.code ? cause.code === 'INSUFFICIENT_BALANCE' : cause.reason === 'insufficient-balance')) {
    const notice = describeRecharged(rechargedBalanceLabel, cause.hasProgress)
    return cause.requestSent && !cause.hasProgress ? { ...notice, detail: retryChargeWarning } : notice
  }
  if (installPercent !== undefined && cause.code === 'TOOL_NOT_INSTALLED') return describeInstalling(cause.providerName)
  return describeStop({ ...cause, inConversation: true })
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
  actions: TranscriptActions
  /** 这一轮的提问现在能不能补答。 */
  canReopen?: boolean
}

function isReopenable({ questions, settled }: QuestionLogEntry): boolean {
  return !settled && canAnswerLater(questions)
}

export function Item({ item, actions, canReopen }: ItemProps) {
  switch (item.type) {
    case 'text': return <Markdown text={item.text} streaming={item.streaming} onOpenLink={actions.onOpenLink} onCopy={actions.onCopy} />
    case 'thinking': return <Thinking item={item} />
    case 'step': return <Step step={item} />
    case 'subagents': return <Subagents agents={item.agents} />
    case 'question': {
      const { requestId, questions, result } = item.entry
      if (result.kind !== 'unanswered') return null
      return <UnansweredQuestion questions={questions} byCustomer={result.byCustomer} onAnswer={canReopen && isReopenable(item.entry) ? () => actions.onReopenQuestion(requestId) : undefined} />
    }
  }
}

function isMoving(item: TranscriptItem | undefined): boolean {
  if (item?.type === 'text') return item.streaming
  if (item?.type === 'subagents') return item.agents.some(({ status }) => status === 'running')
  return item?.type !== 'question' && item?.status === 'running'
}

export interface TurnViewProps extends TranscriptProviderInfo, StopProgress {
  turnId: string
  messages: ReadonlyArray<ChatMessageRecord>
  active: boolean
  /** 等客户确认或正在停止时，这一轮仍然活动，但不该提示回答中断。 */
  responding?: boolean
  /** 只有最后一轮给“继续”“重试”这些按钮，前面的只留文字。 */
  latest: boolean
  lastStop?: Pick<ChatConversationDetail, 'lastStopReason' | 'lastStopHasProgress' | 'lastStopRequestSent'>
  /** 正在等客户：批准一步操作、确认计划，还是回答问题。 */
  waiting?: 'approval' | 'plan' | 'question'
  /** 计划还没写进消息时，先用请求里带的那一份。 */
  planMarkdown?: string
  questions?: ReadonlyArray<QuestionLogEntry>
  /** 正在补答的那条提问，记录先收起来，免得同一题看见两遍。 */
  reopenedQuestionId?: string
  diffs: Readonly<Record<string, FileDiff>>
  isSystemOpenable(relativePath: string): boolean
  actions: TranscriptActions
}

function Stopped({ stop, latest, turnId, onAction }: { stop: TurnStop; latest: boolean; turnId: string; onAction: TranscriptActions['onNoticeAction'] }) {
  if (stop.historyMissing) return <div className="conversation-stopped" role="status"><span>已停止。未读到本轮记录，请先核对对话内容。</span></div>
  const resume = resumeAction(stop.hasProgress)
  const warn = latest && resume === 'retry' && stop.requestSent
  return (
    <div className="conversation-stopped">
      <span>{warn ? `已停止，${retryChargeWarning}` : '已停止'}</span>
      {latest && <Button onClick={() => onAction(resume, turnId)}>{resume === 'continue' ? '继续' : '重试'}</Button>}
    </div>
  )
}

/** 只看正在写的正文；客户打字或对话重读了同一份内容，都不能把这 30 秒往后推。 */
function StalledReplyHint({ text }: { text: string }) {
  const [stalled, setStalled] = useState(false)
  useLayoutEffect(() => {
    setStalled(false)
    const timer = window.setTimeout(() => setStalled(true), 30_000)
    return () => window.clearTimeout(timer)
  }, [text])
  return stalled ? <div className="conversation-step-row waiting" role="status"><Icon name="circle-alert" size={16} />还没收到新内容，网络可能断了</div> : null
}

/** 正文可能折在处理过程里，也可能在很长的步骤上面。看到它以后才能按末尾时间判已读。 */
function ObservedReply({ item, actions, onSeen }: ItemProps & { onSeen(key: string): void }) {
  const body = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = body.current
    if (!node) return
    const observer = new IntersectionObserver((entries) => {
      if (!node.isConnected || !entries.at(-1)?.isIntersecting || node.closest('[hidden], [inert]')) return
      observer.disconnect()
      onSeen(item.key)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [item.key, onSeen])
  return <div ref={body}><Item item={item} actions={actions} /></div>
}

function TurnContent(props: TurnViewProps) {
  const { turnId, messages, active, latest, lastStop, waiting, planMarkdown, questions, actions, providerName } = props
  const turn = useMemo(() => buildTurn({ turnId, messages }, { active, lastStop, questions }), [active, lastStop, messages, questions, turnId])
  const { user, items, process, stop, fileChanges } = turn
  const reply = latest ? replyForReading(messages) : undefined
  // 以只读步骤收尾时，即使文件列表已经露出，或客户的决定让过程保持展开，也得看到正文。
  const bodyKey = reply && reply !== messages.at(-1) ? reply.messageId
    : reply && !turn.answerText && !fileChanges ? findLast(process, (item) => item.type === 'text')?.key : undefined
  const [seenBody, setSeenBody] = useState<string>()
  const waitingForBody = bodyKey !== undefined && seenBody !== bodyKey
  const clock = turn.finishedAt && formatClock(turn.finishedAt)
  const showsPlan = planMarkdown !== undefined && !items.some((item) => item.type === 'text' && item.text.trim() === planMarkdown.trim())
  const waitingSubagent = items.some((item) => item.type === 'subagents' && item.agents.some(({ status }) => status === 'awaiting-approval'))
  const last = items.at(-1)
  // 帮手可能没有单独一行，工具运行中也能插入进度文字。只在本轮没有活动进行、末条原始消息仍是这段正文时计时。
  const writing = last?.type === 'text' && last.streaming && messages.at(-1)?.messageId === last.key
    && !messages.some(({ activity }) => activity?.status === 'running')
  const idle = active && !waiting && !isMoving(last)
  // 本地保存的提问不代表工具仍有这一轮，缺轮时也不能从提问卡接着发。
  const canResume = latest && !(stop?.byCustomer && stop.historyMissing)
  const unanswered = items.some((item) => item.type === 'question' && item.entry.result.kind === 'unanswered' && isReopenable(item.entry))
  // 答过的记录靠右，把 AI 的话分成前后几段。
  const parts = splitAtRecords(items)
  const rest = parts.at(-1)?.items ?? []
  const quiet = !idle && !stop && !fileChanges && !turn.finishedAt && !showsPlan && (!waiting || waiting === 'question')
  const empty = rest.length === 0 && process.length === 0 && quiet

  function drawItem(item: TranscriptItem, canReopen = false) {
    return item.type === 'text' && item.key === bodyKey
      ? <ObservedReply key={item.key} item={item} actions={actions} onSeen={setSeenBody} />
      : <Item key={item.key} item={item} actions={actions} canReopen={canReopen} />
  }

  return (
    <div className="conversation-turn" data-turn={turnId}>
      {user && <UserBubble text={user.content} attachments={[...(user.attachments ?? []).map(({ attachmentId, name }) => ({ key: attachmentId, name, icon: iconForFile(name) })), ...(user.skillIds ?? []).map(toSkillBubble)]} />}
      {parts.slice(0, -1).map(({ items: before, record }) => (
        <Fragment key={record?.requestId}>
          {before.length > 0 && <AssistantRow logo={props.providerLogo}>{before.map((item) => drawItem(item))}</AssistantRow>}
          {record && record.result.kind !== 'unanswered' && record.requestId !== props.reopenedQuestionId && <QuestionRecord entries={record.result.entries} onSupplement={canResume && record.result.kind === 'skipped' && isReopenable(record) ? () => actions.onReopenQuestion(record.requestId) : undefined} busy={active} />}
        </Fragment>
      ))}
      {!empty && (
        <AssistantRow logo={props.providerLogo}>
          {process.length > 0 && (
            <StepRow icon="list-checks" label="处理过程" note={formatDuration(turn.processDurationMs)} detailsClassName="conversation-process">
              {process.map((item) => drawItem(item))}
            </StepRow>
          )}
          {rest.filter(({ key }) => key !== props.reopenedQuestionId).map((item) => drawItem(item, canResume && !active))}
          {showsPlan && <Markdown text={planMarkdown} onOpenLink={actions.onOpenLink} onCopy={actions.onCopy} />}
          {waiting === 'approval' && !waitingSubagent && <div className="conversation-step-row waiting"><Icon name="hand" size={16} />等待批准</div>}
          {/* 这里的每一轮都已经交给工具了，等的是回答；还在打开工具时显示的是没发完的那一条。 */}
          {idle && <Shimmer>正在处理</Shimmer>}
          {props.responding && !waiting && !waitingSubagent && writing && <StalledReplyHint key={last.key} text={last.text} />}
          {fileChanges && <FileChanges changes={fileChanges} diffs={props.diffs} isSystemOpenable={props.isSystemOpenable} onRequestDiff={actions.onRequestDiff} onOpenFile={actions.onOpenFile} onRevealFile={actions.onRevealFile} onOpenFolder={actions.onOpenFolder} />}
          {/* 主动停止时提问卡已有按钮。意外中断仍需说明原因和重试风险。 */}
          {stop && !(unanswered && canResume && stop.byCustomer) && (stop.byCustomer
            ? <Stopped stop={stop} latest={latest} turnId={turnId} onAction={actions.onNoticeAction} />
            : latest
              ? <StopCard cause={{ ...stop, providerName, modelName: props.modelName, canChangeModel: props.canChangeModel, canCompact: props.canCompact }} turnId={turnId} onAction={actions.onNoticeAction} rechargedBalanceLabel={props.rechargedBalanceLabel} installPercent={props.installPercent} />
              : <div className="conversation-stopped"><span>{describeStop({ ...stop, providerName, modelName: props.modelName }).title}</span></div>)}
          {turn.finishedAt && (
            <div className="conversation-reply-footer">
              {turn.answerText && <IconButton icon="copy" iconSize={16} label="复制" onClick={() => actions.onCopy(turn.answerText, 'text')} />}
              {/* 宿主在打开对话时就开始观察终点。保持同一个节点，正文没看到前只显示普通时间。 */}
              <time dateTime={turn.finishedAt} data-reply-end={bodyKey === undefined && (turn.answerText || fileChanges) ? reply?.messageId : undefined}>
                {(bodyKey === undefined || waitingForBody) && clock}
                {bodyKey !== undefined && <span data-reply-end={reply?.messageId} hidden={waitingForBody}>{!waitingForBody && clock}</span>}
              </time>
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
