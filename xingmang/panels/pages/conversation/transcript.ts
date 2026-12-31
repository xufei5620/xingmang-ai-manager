import type { ChatActivityKind, ChatActivityRecord, ChatActivityStatus, ChatConversationDetail, ChatErrorCode, ChatMessageRecord, ChatTurnFileChanges, ChatTurnStopReason } from '../../../core/chat-contract'
import { findLast, findLastIndex } from './find-last'
import type { QuestionLogEntry } from './question-log'

export interface TextItem {
  type: 'text'
  key: string
  text: string
  streaming: boolean
}

export interface ThinkingItem {
  type: 'thinking'
  key: string
  text: string
  status: ChatActivityStatus
  startedAt: string
  durationMs?: number
}

export interface StepItem {
  type: 'step'
  key: string
  kind: Exclude<ChatActivityKind, 'thinking' | 'subagent'>
  status: ChatActivityStatus
  startedAt: string
  durationMs?: number
  /** 同一类连着做完的合成一行，点开再一条条看。 */
  activities: ReadonlyArray<ChatActivityRecord>
}

export interface SubagentRow {
  id: string
  name: string
  task: string
  status: ChatActivityStatus | 'awaiting-approval'
}

export interface SubagentsItem {
  type: 'subagents'
  key: string
  agents: ReadonlyArray<SubagentRow>
}

export interface QuestionItem {
  type: 'question'
  key: string
  entry: QuestionLogEntry
}

export type TranscriptItem = TextItem | ThinkingItem | StepItem | SubagentsItem | QuestionItem

export interface TurnStop {
  byCustomer: boolean
  historyMissing?: true
  reason?: ChatTurnStopReason
  code?: ChatErrorCode
  customerMessage?: string
  /** 老记录里没有这一项时当作做过，避免把同一句话从头再来一遍、再扣一次钱。 */
  hasProgress: boolean
  /** 停之前已经发出过请求，再来一次可能又扣一次钱。 */
  requestSent?: boolean
}

export interface TranscriptTurn {
  turnId: string
  user?: ChatMessageRecord
  /** 收进“处理过程”里的步骤。空的就没有那一行。 */
  process: ReadonlyArray<TranscriptItem>
  processDurationMs?: number
  items: ReadonlyArray<TranscriptItem>
  fileChanges?: ChatTurnFileChanges
  stop?: TurnStop
  /** 做完了才有：右下角的时间，和“复制”拿到的文字。 */
  finishedAt?: string
  answerText: string
}

export interface TurnGroup {
  turnId: string
  messages: ReadonlyArray<ChatMessageRecord>
}

/** 按轮次分组。次序照消息来，同一轮的不管隔多远都归到一起。 */
export function groupTurns(messages: ReadonlyArray<ChatMessageRecord>): ReadonlyArray<TurnGroup> {
  const groups = new Map<string, ChatMessageRecord[]>()
  for (const message of messages) {
    const group = groups.get(message.turnId)
    if (group) group.push(message)
    else groups.set(message.turnId, [message])
  }
  return [...groups].map(([turnId, grouped]) => ({ turnId, messages: grouped }))
}

export function sameMessages(left: ReadonlyArray<ChatMessageRecord>, right: ReadonlyArray<ChatMessageRecord>): boolean {
  return left.length === right.length && left.every((message, index) => message === right[index])
}

/** 只读步骤后可能没有新的回答记录。页面和已读观察器要认同一段正文，不能借用上一轮。 */
export function replyForReading(messages: ReadonlyArray<ChatMessageRecord>): ChatMessageRecord | undefined {
  const last = messages.at(-1)
  if (!last || last.role === 'assistant') return last
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.turnId !== last.turnId || message.status !== 'completed' || message.stopReason || message.failure || message.question) return
    if (message.role === 'assistant') {
      if (message.content.trim()) return message
      continue
    }
    const { activity } = message
    if (message.role !== 'tool' || activity?.status !== 'completed' || activity.awaitingApproval
      || !['read-file', 'list-directory', 'search', 'web'].includes(activity.kind)) return
  }
}

function sumDurations(activities: ReadonlyArray<ChatActivityRecord>): number | undefined {
  const known = activities.flatMap(({ durationMs }) => durationMs === undefined ? [] : [durationMs])
  return known.length > 0 ? known.reduce((total, value) => total + value, 0) : undefined
}

function appendStep(items: TranscriptItem[], message: ChatMessageRecord, activity: ChatActivityRecord): void {
  const kind = activity.kind
  if (kind === 'thinking' || kind === 'subagent') return
  const previous = items.at(-1)
  // 只合并做完的：失败、被拒绝的那一条要单独看得见。
  if (previous?.type === 'step' && previous.kind === kind && previous.status === 'completed' && activity.status === 'completed' && (kind !== 'connector' || previous.activities[0]?.connectorName === activity.connectorName)) {
    const activities = [...previous.activities, activity]
    items[items.length - 1] = { ...previous, activities, durationMs: sumDurations(activities) }
    return
  }
  items.push({ type: 'step', key: activity.activityId, kind, status: activity.status, startedAt: message.createdAt, durationMs: activity.durationMs, activities: [activity] })
}

function subagentStatus(activity: ChatActivityRecord): SubagentRow['status'] {
  if (activity.awaitingApproval) return 'awaiting-approval'
  return activity.subagent?.status ?? activity.status
}

function appendSubagent(items: TranscriptItem[], agents: Map<string, SubagentRow>, activity: ChatActivityRecord): void {
  const { subagent } = activity
  if (!subagent) return
  const own = activity.kind === 'subagent'
  const existing = agents.get(subagent.subagentId)
  // 帮手自己做的某一步不改它的状态，只有等批准时要让客户看见是谁在等。
  const status = own || activity.awaitingApproval ? subagentStatus(activity) : existing?.status ?? subagent.status ?? 'running'
  agents.set(subagent.subagentId, { id: subagent.subagentId, name: subagent.displayName, task: subagent.taskSummary || subagent.displayName, status })
  if (!items.some(({ type }) => type === 'subagents')) items.push({ type: 'subagents', key: 'subagents', agents: [] })
}

function toQuestionItem(entry: QuestionLogEntry): QuestionItem {
  return { type: 'question', key: entry.requestId, entry }
}

function appendMessage(items: TranscriptItem[], agents: Map<string, SubagentRow>, message: ChatMessageRecord, active: boolean): void {
  const { activity } = message
  if (message.role === 'assistant') {
    if (message.content.trim()) items.push({ type: 'text', key: message.messageId, text: message.content, streaming: active && message.status === 'streaming' })
  } else if (message.role === 'reasoning' || activity?.kind === 'thinking') {
    const status = activity?.status ?? (message.status === 'streaming' ? 'running' : 'completed')
    if (!message.content.trim() && status !== 'running') return
    items.push({ type: 'thinking', key: message.messageId, text: message.content, status: active || status !== 'running' ? status : 'stopped', startedAt: message.createdAt, durationMs: activity?.durationMs })
  } else if (message.role === 'tool' && activity) {
    if (activity.subagent) appendSubagent(items, agents, activity)
    const ownedBySubagent = activity.kind !== 'subagent' && activity.subagent !== undefined
    // 等批准的那一条由“等待批准”代替；帮手做的步骤只在它那一行看状态，被拒绝的要让客户知道。
    if (activity.kind === 'subagent' || activity.awaitingApproval || (ownedBySubagent && activity.status !== 'denied')) return
    appendStep(items, message, !active && activity.status === 'running' ? { ...activity, status: 'stopped' } : activity)
  }
}

function readItems(messages: ReadonlyArray<ChatMessageRecord>, active: boolean, questions: ReadonlyArray<QuestionLogEntry>): ReadonlyArray<TranscriptItem> {
  const known = new Set(messages.map(({ messageId }) => messageId))
  // 找不到排在谁后面的放最前面，问过客户的事不能悄悄不见。
  const items: TranscriptItem[] = questions.filter(({ afterMessageId }) => afterMessageId === undefined || !known.has(afterMessageId)).map(toQuestionItem)
  const agents = new Map<string, SubagentRow>()
  for (const message of messages) {
    appendMessage(items, agents, message, active)
    items.push(...questions.filter(({ afterMessageId }) => afterMessageId === message.messageId).map(toQuestionItem))
  }
  return items.map((item) => item.type !== 'subagents' ? item : {
    ...item,
    agents: [...agents.values()].map((agent) => !active && (agent.status === 'running' || agent.status === 'awaiting-approval') ? { ...agent, status: 'stopped' } : agent),
  })
}

/** 一个步骤自己没做成、被取消，AI 可以换个办法接着做完，不算这一轮停在半路。 */
function isTurnEnd({ role, status, stopReason, activity }: ChatMessageRecord): boolean {
  if (role === 'user') return false
  return stopReason !== undefined || (activity === undefined && role !== 'tool' && (status === 'stopped' || status === 'failed'))
}

function readStop(messages: ReadonlyArray<ChatMessageRecord>, fallback: Pick<ChatConversationDetail, 'lastStopReason' | 'lastStopHasProgress' | 'lastStopRequestSent'> | undefined): TurnStop | undefined {
  const marked = findLast(messages, ({ failure }) => failure !== undefined) ?? findLast(messages, isTurnEnd)
  if (marked) {
    const reason = marked.stopReason ?? findLast(messages, ({ stopReason }) => stopReason !== undefined)?.stopReason
    return {
      byCustomer: !marked.failure && (reason === 'user-stopped' || (reason === undefined && marked.status === 'stopped')),
      reason,
      ...(marked.historyMissing && { historyMissing: marked.historyMissing }),
      code: marked.failure?.code,
      customerMessage: marked.failure?.customerMessage,
      hasProgress: marked.hasProgress ?? findLast(messages, ({ hasProgress }) => hasProgress !== undefined)?.hasProgress ?? true,
      requestSent: fallback?.lastStopRequestSent || findLast(messages, ({ requestSent }) => requestSent !== undefined)?.requestSent,
    }
  }
  // 对话上这一份在下一轮开始时就清掉，有它就是这一轮停在半路。前面有没有说完的话都不影响。
  if (!fallback?.lastStopReason) return undefined
  return { byCustomer: fallback.lastStopReason === 'user-stopped', reason: fallback.lastStopReason, hasProgress: fallback.lastStopHasProgress ?? true, requestSent: fallback.lastStopRequestSent }
}

interface BuildTurnOptions {
  active: boolean
  /** 只给最后一轮：消息上没标原因时，用对话上记的那一份。 */
  lastStop?: Pick<ChatConversationDetail, 'lastStopReason' | 'lastStopHasProgress' | 'lastStopRequestSent'>
  /** 这一轮问过客户什么。 */
  questions?: ReadonlyArray<QuestionLogEntry>
}

/** 客户拒绝过、回答过的要一直看得见。 */
function hasCustomerDecision(items: ReadonlyArray<TranscriptItem>): boolean {
  return items.some((item) => item.type === 'question' || (item.type === 'step' && item.status === 'denied'))
}

export function buildTurn({ turnId, messages }: TurnGroup, { active, lastStop, questions = [] }: BuildTurnOptions): TranscriptTurn {
  const user = messages.find(({ role }) => role === 'user')
  const replies = messages.filter((message) => message !== user && !message.question)
  const items = readItems(replies, active, questions)
  const stop = active ? undefined : readStop(replies, lastStop)
  const fileChanges = findLast(messages, (message) => message.fileChanges !== undefined)?.fileChanges
  const lastWork = findLastIndex(items, ({ type }) => type !== 'text')
  const answer = items.slice(lastWork + 1)
  const base = {
    turnId,
    user,
    fileChanges: fileChanges && (fileChanges.totalCount > 0 || !fileChanges.complete) && !active ? fileChanges : undefined,
    stop,
    answerText: answer.flatMap((item) => item.type === 'text' ? [item.text] : []).join('\n\n'),
  }
  const last = replies.at(-1)
  const finished = !active && !stop && last !== undefined
  // 做完了才把前面的步骤收成一行。里面有客户自己定过的事就不收。
  if (!finished || lastWork < 0 || hasCustomerDecision(items)) return { ...base, process: [], items, finishedAt: finished ? last.createdAt : undefined }
  const started = user ? Date.parse(user.createdAt) : Number.NaN
  const answered = Date.parse(replies.find(({ messageId }) => messageId === answer[0]?.key)?.createdAt ?? last.createdAt)
  return {
    ...base,
    process: items.slice(0, lastWork + 1),
    processDurationMs: answered > started ? answered - started : undefined,
    items: answer,
    finishedAt: last.createdAt,
  }
}

export interface TranscriptPart {
  items: ReadonlyArray<TranscriptItem>
  /** 这一段后面跟着的那条回答记录。最后一段没有。 */
  record?: QuestionLogEntry
}

/** 答过、跳过的记录靠右显示，把 AI 的话断开；没等到回答的那种留在 AI 这边，不断开。 */
export function splitAtRecords(items: ReadonlyArray<TranscriptItem>): ReadonlyArray<TranscriptPart> {
  const parts: TranscriptPart[] = []
  let current: TranscriptItem[] = []
  for (const item of items) {
    if (item.type === 'question' && item.entry.result.kind !== 'unanswered') {
      parts.push({ items: current, record: item.entry })
      current = []
    } else {
      current.push(item)
    }
  }
  return [...parts, { items: current }]
}
