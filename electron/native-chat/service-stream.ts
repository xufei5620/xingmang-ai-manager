import { redactSecretPatterns } from '../redaction-patterns'
import type {
  ChatContextUsage,
  ChatDomainEvent,
  ChatErrorCode,
  ChatMessageRecord,
  ChatTurnStopReason,
} from '../ui-bridge/core/chat-contract'
import type { UiAccountLease, UiDomainError } from '../ui-bridge/core/common'
import { createLiveFileChanges } from './service-files'
import type { ServiceProviderId } from './service-model'
import { activityKind, buildActivityMessage, buildStreamUsage, buildStreamUserMessage } from './service-stream-records'
import { missingFinalText, takeStreamDelta } from './service-stream-text'
import type { NativeChatGuardEvent, NativeChatTokenUsage } from './types'

export interface NativeChatStreamOptions {
  lease: UiAccountLease
  conversationId: string
  turnId: string
  providerId: ServiceProviderId
  projectPath?: string
  contextWindowTokens?: number | null
  userMessage: ChatMessageRecord
  now: () => string
  isCurrent: () => boolean
  emit: (event: ChatDomainEvent) => void
}

export type NativeChatStreamResult =
  | { status: 'completed' }
  | { status: 'stopped'; reason: ChatTurnStopReason }
  | { status: 'failed'; reason?: ChatTurnStopReason; error: UiDomainError<ChatErrorCode> }

export interface NativeChatStream {
  start(): void
  accept(event: NativeChatGuardEvent): void
  /** Marks the step the card on screen is about; undefined when no card is left. */
  awaitApproval(actionId: string | undefined): void
  /** `unconfirmed`: nobody can tell whether the site has started on this turn. */
  finish(result: NativeChatStreamResult, unconfirmed?: boolean, requestSent?: boolean): void
  /** Something this app adds, like what the customer answered. It takes its place in time. */
  note(message: ChatMessageRecord): void
  dispose(): void
  messages(): readonly ChatMessageRecord[]
  usage(): ChatContextUsage
  /** The last thing the AI said, without what it said between the steps before. */
  answer(): string
  hasProgress(): boolean
}

type Lane = 'assistant' | 'reasoning'

// What the AI says before and after using a tool are separate messages, so
// that a finished answer does not run together with the steps leading to it.
interface LaneState {
  segment: number
  open: boolean
  /** Characters accepted in this turn, over all segments. */
  accepted: number
  /** Everything published in this lane, and in its current segment. */
  text: string
}

function newLane(): LaneState {
  return { segment: 0, open: false, accepted: 0, text: '' }
}

const FLUSH_MS = 50
const MAX_LANE_CHARS = 4 * 1024 * 1024
const MAX_ACTIONS = 1024

function markAwaiting(message: ChatMessageRecord, awaiting: boolean): ChatMessageRecord {
  if (!message.activity) return message
  const { awaitingApproval: _previous, ...activity } = message.activity
  const waits = awaiting && activity.status === 'running'
  return { ...message, activity: { ...activity, ...(waits ? { awaitingApproval: true as const } : {}) } }
}

// The service matches native sessions and request/turn IDs. They need not
// equal the public turn ID. Only the local IDs below may reach the UI.
// A provider that joins the messages of a turn puts line breaks between them.
function withoutSpaces(text: string): string {
  return text.replace(/\s+/g, '')
}

export function createNativeChatStream(options: NativeChatStreamOptions): NativeChatStream {
  const { conversationId, turnId, providerId, now } = options
  const sessionRevision = options.lease.sessionRevision
  const scope = { sessionRevision, conversationId, turnId }
  const messages = new Map<string, ChatMessageRecord>()
  const lanes: Record<Lane, LaneState> = { assistant: newLane(), reasoning: newLane() }
  const actions = new Map<string, number>()
  const changes = options.projectPath ? createLiveFileChanges(options.projectPath, turnId) : undefined
  const pending = new Map<Lane, string>()
  const truncated = new Set<Lane>()
  // An adapter may finish before acknowledging send. Capture the selected
  // model's actual window now so even a synchronous usage sample can use it.
  const windowTokens = options.contextWindowTokens
  let contextUsage: ChatContextUsage = windowTokens && Number.isSafeInteger(windowTokens) && windowTokens > 0
    ? { status: 'window-only', windowTokens, reason: 'before-first-reply' }
    : { status: 'unknown', reason: 'before-first-reply' }
  let timer: ReturnType<typeof setTimeout> | undefined
  let awaitingId: string | undefined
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

  function flush(final = closed): void {
    cancelTimer()
    // Publish before notifying. A listener can synchronously stop this turn,
    // dispose it, or take a snapshot and resubscribe on a different page.
    for (const lane of [...pending.keys()]) {
      if (!current()) return
      const buffered = pending.get(lane)
      if (!buffered) continue
      const state = lanes[lane]
      // Earlier segments still count as context: a credential can be split
      // by a tool action just like by a 50 ms boundary.
      const { delta, remaining } = takeStreamDelta(state.text, buffered, final)
      if (remaining) pending.set(lane, remaining)
      else pending.delete(lane)
      if (!delta) continue
      if (!state.open) {
        state.open = true
        state.segment++
      }
      state.text += delta
      const messageId = segmentId(lane)
      const previous = messages.get(messageId)
      const message: ChatMessageRecord = {
        messageId, turnId, role: lane, content: (previous?.content ?? '') + delta,
        createdAt: previous?.createdAt ?? now(), status: 'streaming',
      }
      messages.set(messageId, message)
      options.emit({ type: lane === 'assistant' ? 'message-delta' : 'reasoning-delta', ...scope, messageId, delta })
    }
  }

  function segmentId(lane: Lane): string {
    const { segment } = lanes[lane]
    return `${turnId}-${lane}` + (segment > 1 ? `-${segment}` : '')
  }

  // Publishing can re-enter and end this turn, so callers must check again.
  function closeSegments(): void {
    flush(true)
    for (const lane of ['assistant', 'reasoning'] as const) {
      const state = lanes[lane]
      if (!state.open) continue
      state.open = false
      const message = messages.get(segmentId(lane))
      if (message?.status === 'streaming') messages.set(message.messageId, { ...message, status: 'completed' })
    }
  }

  function append(lane: Lane, delta: string): void {
    // 换行和缩进要原样拼回正文，但单独一个换行不能把网关拒绝变成“已有进度”。
    progress ||= /\S/.test(delta)
    if (!delta || truncated.has(lane)) return
    const state = lanes[lane]
    const buffered = pending.get(lane) ?? ''
    const room = MAX_LANE_CHARS - state.accepted
    if (delta.length > room) {
      truncated.add(lane)
      state.accepted = MAX_LANE_CHARS
      pending.set(lane, buffered + delta.slice(0, Math.max(0, room)) + '\n（内容过长，已截短）')
    } else {
      state.accepted += delta.length
      pending.set(lane, buffered + delta)
    }
    timer ??= setTimeout(() => flush(), FLUSH_MS)
  }

  // Claude echoes the entire turn, Codex just the last message, and a
  // non-streaming provider may only send text here.
  function completeText(text: string, lastMessageOnly: boolean): void {
    if (truncated.has('assistant')) return
    const state = lanes.assistant
    const buffered = pending.get('assistant') ?? ''
    const unseen = takeStreamDelta(state.text, buffered, true).delta
    const shown = state.text + unseen
    const last = messages.get(segmentId('assistant'))?.content ?? ''
    const final = redactSecretPatterns(text.slice(0, MAX_LANE_CHARS + 1))
    // The last message may happen to begin with the words said before a tool.
    if (!lastMessageOnly && final.startsWith(shown)) {
      const missing = final.slice(shown.length)
      append('assistant', state.open || unseen ? missing : missing.trimStart())
    } else if (state.open || unseen) {
      const segment = (state.open ? last : '') + unseen
      if (final.startsWith(segment)) append('assistant', final.slice(segment.length))
      else if (final.endsWith(segment)) return
      else if (!lastMessageOnly) append('assistant', missingFinalText(segment, final))
      else if (!segment.trimEnd().endsWith(final.trimEnd())) replaceSegment(final)
    } else if (final !== last && !shown.endsWith(final) && withoutSpaces(final) !== withoutSpaces(shown)) {
      // Ending with the words shown before the last tool proves nothing: a new
      // answer may simply finish with them.
      append('assistant', final)
    }
  }

  // The tool rewrote its last message after streaming it. The finished text
  // wins; appending it would show the same answer twice.
  function replaceSegment(final: string): void {
    flush(true)
    if (closed || !current()) return
    const message = messages.get(segmentId('assistant'))
    if (message) messages.set(message.messageId, { ...message, content: final })
  }

  function updateUsage(sample: NativeChatTokenUsage): void {
    const next = buildStreamUsage(providerId, sample, contextUsage)
    if (next === contextUsage || JSON.stringify(next) === JSON.stringify(contextUsage)) return
    contextUsage = next
    options.emit({ type: 'context-usage-updated', sessionRevision, conversationId, contextUsage })
  }

  // Only a running step can wait for the customer. A tool may also ask first
  // and announce the step afterwards, so remember which one it was about.
  function awaitApproval(actionId: string | undefined): void {
    if (actionId === awaitingId) return
    const changed = [awaitingId, actionId]
    awaitingId = actionId
    for (const id of changed) {
      const previous = id === undefined ? undefined : messages.get(`${turnId}-activity-${actions.get(id)}`)
      if (!previous || previous.status !== 'streaming' || closed || !current()) continue
      const message = markAwaiting(previous, id === awaitingId)
      messages.set(message.messageId, message)
      options.emit({ type: 'tool-activity', ...scope, message })
    }
  }

  function accept(event: NativeChatGuardEvent): void {
    if (!started || closed || receivedFinal || !current()) return
    switch (event.type) {
      case 'text-delta':
        append(event.channel === 'reasoning' ? 'reasoning' : 'assistant', event.delta)
        return
      case 'message-ended':
        closeSegments()
        return
      case 'action-preparing': {
        const kind = activityKind({ actionType: event.toolName, toolName: event.toolName })
        // The line must not overtake the words written before it.
        flush()
        if (!closed && current()) options.emit({ type: 'turn-preparing', ...scope, kind })
        return
      }
      case 'action-started':
      case 'action-completed': {
        progress = true
        const prior = actions.get(event.actionId)
        if (event.actionId.length > 1024 || (!prior && actions.size >= MAX_ACTIONS)) {
          changes?.markIncomplete()
          return
        }
        const sequence = prior ?? actions.size + 1
        const previous = messages.get(`${turnId}-activity-${sequence}`)
        if (previous && (event.type === 'action-started' || previous.status !== 'streaming')) return
        if (!prior) {
          closeSegments()
          if (closed || !current()) return
        }
        actions.set(event.actionId, sequence)
        changes?.accept(event)
        const message = markAwaiting(
          buildActivityMessage(event, providerId, turnId, sequence, previous?.createdAt ?? now(), previous),
          event.actionId === awaitingId,
        )
        messages.set(message.messageId, message)
        options.emit({ type: 'tool-activity', ...scope, message })
        return
      }
      case 'usage':
        updateUsage(event.usage)
        return
      case 'turn-completed': {
        receivedFinal = true
        if (event.text && event.alreadyStreamed !== true) completeText(event.text, event.lastMessageOnly === true)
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

  function note(message: ChatMessageRecord): void {
    if (!started || closed || !current()) return
    closeSegments()
    if (closed || !current()) return
    messages.set(message.messageId, message)
    options.emit({ type: 'question-recorded', ...scope, message })
  }

  // Between two steps nothing is being written, so nothing got marked above. The
  // turn would look finished as soon as the next one starts.
  function markStopped(reason: ChatTurnStopReason, requestSent: boolean): void {
    const said = [...messages.values()].filter(message => message.role !== 'user')
    if (said.some(message => message.stopReason)) return
    const messageId = `${turnId}-end`
    const last = said.at(-1) ?? { messageId, turnId, role: 'system' as const, content: '', createdAt: now() }
    messages.set(last.messageId, { ...last, status: 'stopped', stopReason: reason, hasProgress: progress, requestSent })
  }

  function finish(result: NativeChatStreamResult, unconfirmed = false, requestSent = unconfirmed): void {
    if (!started || closed || !current()) return
    closed = true
    if (unconfirmed || (result.status !== 'completed' && result.reason === 'app-restarted')) progress = true
    flush()
    if (!current()) return
    for (const [id, open] of messages) {
      const previous = markAwaiting(open, false)
      if (previous.status !== 'streaming' || previous.role === 'user') continue
      const activity = previous.activity
      const message: ChatMessageRecord = {
        ...previous, status: activity ? 'stopped' : result.status,
        ...(activity ? { activity: { ...activity, status: 'stopped' as const } } : {}),
        ...(result.status !== 'completed' ? { stopReason: result.reason, hasProgress: progress, requestSent } : {}),
      }
      messages.set(id, message)
      if (activity) {
        options.emit({ type: 'tool-activity', ...scope, message })
        if (!current()) return
      }
    }
    if (result.status === 'stopped') markStopped(result.reason, requestSent)
    if (contextUsage.status !== 'known' && contextUsage.reason === 'before-first-reply') {
      updateUsage({})
      if (!current()) return
    }
    const messageId = segmentId('assistant')
    const assistant = messages.get(messageId)
    const fileChanges = changes?.finish()
    if (result.status === 'completed') {
      const last: ChatMessageRecord = assistant ?? {
        messageId, turnId, role: 'assistant', content: '', createdAt: now(), status: 'completed',
      }
      const message = fileChanges ? { ...last, fileChanges } : last
      messages.set(messageId, message)
      options.emit({ type: 'turn-completed', ...scope, message, contextUsage, ...(fileChanges ? { fileChanges } : {}) })
    } else if (result.status === 'stopped') {
      if (fileChanges) {
        const last = [...messages.values()].at(-1)!
        messages.set(last.messageId, { ...last, fileChanges })
      }
      options.emit({
        type: 'turn-stopped', ...scope, reason: result.reason, hasProgress: progress, requestSent,
        ...(fileChanges ? { fileChanges } : {}),
        ...(assistant ? { partialMessageId: messageId } : {}),
      })
    } else {
      const { code, customerMessage, retryable, actionHint } = result.error
      const error = { code, customerMessage: redactSecretPatterns(customerMessage), retryable, ...(actionHint ? { actionHint } : {}) }
      const failureId = `${turnId}-failure`
      messages.set(failureId, {
        messageId: failureId, turnId, role: 'system', content: error.customerMessage, createdAt: now(),
        status: 'failed', failure: error, stopReason: result.reason, hasProgress: progress, requestSent, ...(fileChanges ? { fileChanges } : {}),
      })
      options.emit({ type: 'turn-failed', ...scope, error, stopReason: result.reason, hasProgress: progress, requestSent, ...(fileChanges ? { fileChanges } : {}) })
    }
  }

  return {
    start, accept, awaitApproval, note, finish, dispose, messages: () => [...messages.values()],
    usage: () => contextUsage, answer: () => messages.get(segmentId('assistant'))?.content ?? '', hasProgress: () => progress,
  }
}
