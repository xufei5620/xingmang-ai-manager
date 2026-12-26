import { redactSecretPatterns } from '../redaction-patterns'
import type {
  ChatContextUsage,
  ChatDomainEvent,
  ChatErrorCode,
  ChatMessageRecord,
  ChatTurnStopReason,
  UiAccountLease,
  UiDomainError,
} from './service-contract'
import type { ServiceProviderId } from './service-model'
import { buildActivityMessage, buildStreamUsage, buildStreamUserMessage } from './service-stream-records'
import { missingFinalText, takeStreamDelta } from './service-stream-text'
import type { NativeChatGuardEvent, NativeChatTokenUsage } from './types'

export interface NativeChatStreamOptions {
  lease: UiAccountLease
  conversationId: string
  turnId: string
  providerId: ServiceProviderId
  contextWindowTokens?: number | null
  userMessage: ChatMessageRecord
  now: () => string
  isCurrent: () => boolean
  emit: (event: ChatDomainEvent) => void
}

export type NativeChatStreamResult =
  | { status: 'completed' }
  | { status: 'stopped'; reason: ChatTurnStopReason }
  | { status: 'failed'; reason: ChatTurnStopReason; error: UiDomainError<ChatErrorCode> }

export interface NativeChatStream {
  start(): void
  accept(event: NativeChatGuardEvent): void
  finish(result: NativeChatStreamResult): void
  dispose(): void
  messages(): readonly ChatMessageRecord[]
  usage(): ChatContextUsage
  hasProgress(): boolean
}

type Lane = 'assistant' | 'reasoning'
const FLUSH_MS = 50
const MAX_LANE_CHARS = 4 * 1024 * 1024
const MAX_ACTIONS = 1024

// The service matches native sessions and request/turn IDs. They need not
// equal the public turn ID. Only the local IDs below may reach the UI.
export function createNativeChatStream(options: NativeChatStreamOptions): NativeChatStream {
  const { conversationId, turnId, providerId, now } = options
  const sessionRevision = options.lease.sessionRevision
  const scope = { sessionRevision, conversationId, turnId }
  const messages = new Map<string, ChatMessageRecord>()
  const actions = new Map<string, number>()
  const pending = new Map<Lane, string>()
  const truncated = new Set<Lane>()
  // An adapter may finish before acknowledging send. Capture the selected
  // model's actual window now so even a synchronous usage sample can use it.
  const windowTokens = options.contextWindowTokens
  let contextUsage: ChatContextUsage = windowTokens && Number.isSafeInteger(windowTokens) && windowTokens > 0
    ? { status: 'window-only', windowTokens, reason: 'before-first-reply' }
    : { status: 'unknown', reason: 'before-first-reply' }
  let timer: ReturnType<typeof setTimeout> | undefined
  let started = false
  let closed = false
  let disposed = false
  let progress = false
  let receivedFinal = false

  function cancelTimer(): void {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }

  function dispose(): void {
    disposed = true
    cancelTimer()
    pending.clear()
    messages.clear()
    actions.clear()
  }

  function current(): boolean {
    if (!disposed && !options.isCurrent()) dispose()
    return !disposed
  }

  function start(): void {
    if (started || closed || !current()) return
    started = true
    const message = buildStreamUserMessage(options.userMessage, turnId)
    messages.set(message.messageId, message)
    options.emit({ type: 'turn-started', ...scope, message })
  }

  function flush(): void {
    cancelTimer()
    // Publish before notifying. A listener can synchronously stop this turn,
    // dispose it, or take a snapshot and resubscribe on a different page.
    for (const lane of [...pending.keys()]) {
      if (!current()) return
      const buffered = pending.get(lane)
      if (!buffered) continue
      const messageId = `${turnId}-${lane}`
      const previous = messages.get(messageId)
      const { delta, remaining } = takeStreamDelta(previous?.content ?? '', buffered, closed)
      if (remaining) pending.set(lane, remaining)
      else pending.delete(lane)
      if (!delta) continue
      const message: ChatMessageRecord = {
        messageId, turnId, role: lane, content: (previous?.content ?? '') + delta,
        createdAt: previous?.createdAt ?? now(), status: 'streaming',
      }
      messages.set(messageId, message)
      options.emit({ type: lane === 'assistant' ? 'message-delta' : 'reasoning-delta', ...scope, messageId, delta })
    }
  }

  function append(lane: Lane, delta: string): void {
    if (!delta || truncated.has(lane)) return
    progress = true
    const buffered = pending.get(lane) ?? ''
    const room = MAX_LANE_CHARS - buffered.length - (messages.get(`${turnId}-${lane}`)?.content.length ?? 0)
    if (delta.length > room) {
      truncated.add(lane)
      pending.set(lane, buffered + delta.slice(0, Math.max(0, room)) + '\n（内容过长，已截短）')
    } else {
      pending.set(lane, buffered + delta)
    }
    timer ??= setTimeout(flush, FLUSH_MS)
  }

  function updateUsage(sample: NativeChatTokenUsage): void {
    const next = buildStreamUsage(providerId, sample, contextUsage)
    if (next === contextUsage || JSON.stringify(next) === JSON.stringify(contextUsage)) return
    contextUsage = next
    options.emit({ type: 'context-usage-updated', sessionRevision, conversationId, contextUsage })
  }

  function accept(event: NativeChatGuardEvent): void {
    if (!started || closed || receivedFinal || !current()) return
    switch (event.type) {
      case 'text-delta':
        append(event.channel === 'reasoning' ? 'reasoning' : 'assistant', event.delta)
        return
      case 'action-started':
      case 'action-completed': {
        progress = true
        const prior = actions.get(event.actionId)
        if (event.actionId.length > 1024 || (!prior && actions.size >= MAX_ACTIONS)) return
        const sequence = prior ?? actions.size + 1
        const previous = messages.get(`${turnId}-activity-${sequence}`)
        if (previous && (event.type === 'action-started' || previous.status !== 'streaming')) return
        actions.set(event.actionId, sequence)
        const message = buildActivityMessage(event, providerId, turnId, sequence, previous?.createdAt ?? now(), previous)
        messages.set(message.messageId, message)
        options.emit({ type: 'tool-activity', ...scope, message })
        return
      }
      case 'usage':
        updateUsage(event.usage)
        return
      case 'turn-completed': {
        receivedFinal = true
        if (event.text && !truncated.has('assistant')) {
          // Claude may echo the entire answer, Codex just the last message,
          // and a non-streaming provider may only send text here.
          const shown = messages.get(`${turnId}-assistant`)?.content ?? ''
          const soFar = shown + takeStreamDelta(shown, pending.get('assistant') ?? '', true).delta
          const final = redactSecretPatterns(event.text.slice(0, MAX_LANE_CHARS + 1))
          append('assistant', missingFinalText(soFar, final))
        }
        if (event.usage) updateUsage(event.usage)
        return
      }
      case 'turn-started':
      case 'turn-failed':
      case 'disconnected':
      case 'approval-requested':
      case 'question-requested':
        return
      default:
        // An unfamiliar event cannot prove that retrying the input is safe.
        progress = true
    }
  }

  function finish(result: NativeChatStreamResult): void {
    if (!started || closed || !current()) return
    closed = true
    if (result.status !== 'completed' && result.reason === 'app-restarted') progress = true
    flush()
    if (!current()) return
    for (const [id, previous] of messages) {
      if (previous.status !== 'streaming' || previous.role === 'user') continue
      const activity = previous.activity
      const message: ChatMessageRecord = {
        ...previous, status: activity ? 'stopped' : result.status,
        ...(activity ? { activity: { ...activity, status: 'stopped' as const } } : {}),
        ...(result.status !== 'completed' ? { stopReason: result.reason, hasProgress: progress } : {}),
      }
      messages.set(id, message)
      if (activity) {
        options.emit({ type: 'tool-activity', ...scope, message })
        if (!current()) return
      }
    }
    if (contextUsage.status !== 'known' && contextUsage.reason === 'before-first-reply') {
      updateUsage({})
      if (!current()) return
    }
    const messageId = `${turnId}-assistant`
    const assistant = messages.get(messageId)
    if (result.status === 'completed') {
      const message: ChatMessageRecord = assistant ?? {
        messageId, turnId, role: 'assistant', content: '', createdAt: now(), status: 'completed',
      }
      messages.set(messageId, message)
      options.emit({ type: 'turn-completed', ...scope, message, contextUsage })
    } else if (result.status === 'stopped') {
      options.emit({
        type: 'turn-stopped', ...scope, reason: result.reason, hasProgress: progress,
        ...(assistant ? { partialMessageId: messageId } : {}),
      })
    } else {
      const { code, customerMessage, retryable, actionHint } = result.error
      const error = { code, customerMessage: redactSecretPatterns(customerMessage), retryable, ...(actionHint ? { actionHint } : {}) }
      const failureId = `${turnId}-failure`
      messages.set(failureId, {
        messageId: failureId, turnId, role: 'system', content: error.customerMessage, createdAt: now(),
        status: 'failed', failure: error, stopReason: result.reason, hasProgress: progress,
      })
      options.emit({ type: 'turn-failed', ...scope, error, stopReason: result.reason, hasProgress: progress })
    }
  }

  return {
    start, accept, finish, dispose, messages: () => [...messages.values()],
    usage: () => contextUsage, hasProgress: () => progress,
  }
}
