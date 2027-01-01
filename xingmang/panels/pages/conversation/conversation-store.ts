import type { ChatConversationDetail, ChatDomainEvent, ChatMessageRecord } from '../../../core/chat-contract'
import { findLastIndex } from './find-last'

function upsertMessage(messages: ReadonlyArray<ChatMessageRecord>, message: ChatMessageRecord): ReadonlyArray<ChatMessageRecord> {
  const index = messages.findIndex(({ messageId }) => messageId === message.messageId)
  if (index < 0) return [...messages, message]
  return messages.map((current, position) => position === index ? message : current)
}

interface Delta {
  turnId: string
  messageId: string
  role: 'assistant' | 'reasoning'
  text: string
  at: string
}

function appendDelta(messages: ReadonlyArray<ChatMessageRecord>, { turnId, messageId, role, text, at }: Delta): ReadonlyArray<ChatMessageRecord> {
  const index = findLastIndex(messages, (message) => message.messageId === messageId)
  if (index < 0) return [...messages, { messageId, turnId, role, content: text, createdAt: at, status: 'streaming' }]
  // 完整的那一份已经到了，迟到的这一小段再接上去就重复了。
  if (messages[index]?.status !== 'streaming') return messages
  return messages.map((message, position) => position === index ? { ...message, content: message.content + text } : message)
}

type EndedTurn = Extract<ChatDomainEvent, { type: 'turn-stopped' | 'turn-failed' }>

/** 停下来的原因记在这一轮最后一条回复上；一个字都没回时补一条空的来记，不然界面只剩客户那句话。 */
function endTurn(messages: ReadonlyArray<ChatMessageRecord>, event: EndedTurn, at: string): ReadonlyArray<ChatMessageRecord> {
  const failed = event.type === 'turn-failed'
  const status = failed ? 'failed' : 'stopped'
  const reason = failed ? event.stopReason : event.reason
  const mark = {
    status,
    hasProgress: event.hasProgress,
    ...(event.requestSent === undefined ? {} : { requestSent: event.requestSent }),
    ...(reason ? { stopReason: reason } : {}),
    ...(failed ? { failure: event.error } : {}),
    ...(event.fileChanges ? { fileChanges: event.fileChanges } : {}),
  } as const
  const last = findLastIndex(messages, ({ turnId, role }) => turnId === event.turnId && role !== 'user')
  if (last < 0) return [...messages, { messageId: `${event.turnId}:end`, turnId: event.turnId, role: 'system', content: '', createdAt: at, ...mark }]
  return messages.map((message, index) => {
    if (message.turnId !== event.turnId) return message
    if (index === last) return { ...message, ...mark }
    return message.status === 'streaming' ? { ...message, status } : message
  })
}

function applyEvent(detail: ChatConversationDetail, event: ChatDomainEvent, now: () => Date): ChatConversationDetail {
  if (event.type === 'conversation-updated') return event.conversation.conversationId === detail.conversationId ? { ...detail, ...event.conversation } : detail
  if (!('conversationId' in event) || event.conversationId !== detail.conversationId) return detail
  switch (event.type) {
    case 'turn-started':
      return { ...detail, runState: 'running', activeTurnId: event.turnId, lastStopReason: null, messages: upsertMessage(detail.messages, event.message) }
    case 'message-delta':
    case 'reasoning-delta': {
      const role = event.type === 'message-delta' ? 'assistant' : 'reasoning'
      const messages = appendDelta(detail.messages, { turnId: event.turnId, messageId: event.messageId, role, text: event.delta, at: now().toISOString() })
      return messages === detail.messages ? detail : { ...detail, messages }
    }
    case 'question-recorded':
    case 'tool-activity':
      return { ...detail, messages: upsertMessage(detail.messages, event.message) }
    case 'turn-preparing':
      return detail.activeTurnId === event.turnId ? { ...detail, preparing: event.kind } : detail
    case 'context-usage-updated':
      return { ...detail, contextUsage: event.contextUsage }
    case 'interactive-request-opened':
      return { ...detail, pendingRequest: event.request, hasPendingRequest: true, runState: 'awaiting-answer' }
    case 'interactive-request-resolved':
      // 几个子智能体一起等的时候，下一条可能先到；关的不是现在这一条就别动。
      if (detail.pendingRequest?.requestId !== event.requestId) return detail
      return { ...detail, pendingRequest: null, hasPendingRequest: false, runState: detail.runState === 'awaiting-answer' ? 'running' : detail.runState }
    case 'turn-completed': {
      const message = event.fileChanges ? { ...event.message, fileChanges: event.fileChanges } : event.message
      const settled = detail.messages.map((current) => current.turnId === event.turnId && current.status === 'streaming' ? { ...current, status: 'completed' as const } : current)
      return { ...detail, runState: 'idle', activeTurnId: null, pendingRequest: null, hasPendingRequest: false, contextUsage: event.contextUsage, messages: upsertMessage(settled, message) }
    }
    case 'turn-stopped':
    case 'turn-failed':
      return {
        ...detail,
        runState: event.type === 'turn-failed' ? 'failed' : 'idle',
        activeTurnId: null,
        pendingRequest: null,
        hasPendingRequest: false,
        lastStopReason: (event.type === 'turn-failed' ? event.stopReason : event.reason) ?? null,
        lastStopHasProgress: event.hasProgress,
        lastStopRequestSent: event.requestSent,
        messages: endTurn(detail.messages, event, now().toISOString()),
      }
    default:
      return detail
  }
}

/** 又有了新内容、新步骤，或者这一轮完了，刚才在写的那一份就写完了。 */
const endsPreparing: ReadonlySet<ChatDomainEvent['type']> = new Set(['turn-started', 'message-delta', 'reasoning-delta', 'tool-activity', 'interactive-request-opened', 'turn-completed', 'turn-stopped', 'turn-failed'])

/** 一条事件改出新的一份对话。没变的消息还是原来那个对象，界面靠这一点只重画正在变的那一轮。 */
export function applyChatEvent(detail: ChatConversationDetail, event: ChatDomainEvent, now: () => Date): ChatConversationDetail {
  const next = applyEvent(detail, event, now)
  return next !== detail && next.preparing && endsPreparing.has(event.type) ? { ...next, preparing: undefined } : next
}

/** 把较早的一页接在前面。两页有重的，以现在界面上的为准。 */
export function prependEarlier(detail: ChatConversationDetail, earlier: ChatConversationDetail): ChatConversationDetail {
  const known = new Set(detail.messages.map(({ messageId }) => messageId))
  return { ...detail, historyPagination: earlier.historyPagination, messages: [...earlier.messages.filter(({ messageId }) => !known.has(messageId)), ...detail.messages] }
}

const flushMilliseconds = 50

/**
 * 出字时一秒会来几百小段，每段都重画会卡。攒 50 毫秒一起交；别的事件马上交，连同前面攒着的，次序不乱。
 */
export function createEventBuffer(deliver: (events: ReadonlyArray<ChatDomainEvent>) => void) {
  let waiting: ChatDomainEvent[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  function flush() {
    clearTimeout(timer)
    timer = undefined
    if (waiting.length === 0) return
    const events = waiting
    waiting = []
    deliver(events)
  }
  return {
    push(event: ChatDomainEvent) {
      waiting.push(event)
      if (event.type !== 'message-delta' && event.type !== 'reasoning-delta') flush()
      else timer ??= setTimeout(flush, flushMilliseconds)
    },
    /** 不等那 50 毫秒，攒着的现在就交。 */
    flush,
    /** 换账号、关掉对话时用：攒着的不要了。 */
    clear() {
      clearTimeout(timer)
      timer = undefined
      waiting = []
    },
  }
}
