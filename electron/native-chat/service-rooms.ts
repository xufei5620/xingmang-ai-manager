import type {
  ChatContextUsage, ChatConversationDetail, ChatInteractiveRequest, ChatMessageRecord,
} from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import type { NativeChatHistoryPage, NativeChatHistoryReadInput } from './history'
import { readHistoryChangeAction } from './history/transcript'
import { hasRetiredFingerprint } from './service-index-tidy'
import type { ChatInheritedStop, ChatQuotaReceipt, ChatSendReceipt, ChatSkillTurn, IndexedConversation, NativeChatIndexStore } from './service-model'
import type { NativeChatQuestionLog } from './service-question-log'
import { restoreQuitText, type QuitAnswer } from './service-quit-answer'
import { needsTurnMatch, quotaFingerprint, settleStaleTurn, submission } from './service-receipts'
import { failure, reject, ServiceFault, type ChatScope } from './service-scope'
import type { NativeChatStream } from './service-stream'
import { removeSkillLine } from './skill-names'
import { restoreQuotaFailure, toChatUiError, type NativeChatResult } from './types'

/** Reads the tool's own record of a conversation. Nothing it returns is ever stored. */
export type NativeChatHistory = (
  lease: UiAccountLease, input: NativeChatHistoryReadInput,
) => Promise<NativeChatResult<NativeChatHistoryPage>>

// Keep automatic lookback within the same message budget as a full export.
const maximumAnswerLookback = 20_000

export interface ChatRoom {
  record: IndexedConversation
  /** What has been read back so far, and what was said since. Never serialize this with the index. */
  messages: ChatMessageRecord[]
  /** Whether the tool's record goes back further than `messages` does. */
  earlier: 'unread' | 'more' | 'none'
  /** Where to go on reading. Our own notes in between are unknown to the tool. */
  anchor: string | null
  /** When the first thing here was said that did not come from the tool's record. The record may tell it too. */
  since?: string
  usage: ChatContextUsage
  /** The last answer that was given in full while this app was running. */
  answer?: { text: string; turnId: string }
  /** Something was sent before this app was started. Whoever cannot read it back has to say so. */
  earlierTurns?: boolean
  /** Closed by its owner and not used since. */
  released?: boolean
  live?: { stream: NativeChatStream; turnId: string; pending(): ChatInteractiveRequest | null; stopping: boolean }
  editing: boolean
  failed: boolean
}

export function newRoom(record: IndexedConversation): ChatRoom {
  return {
    record, messages: [], earlier: record.nativeSessionId ? 'unread' : 'none', anchor: null,
    usage: { status: 'unknown', reason: 'before-first-reply' }, editing: false, failed: false,
    earlierTurns: record.nativeSessionId !== null || record.receipts.length > 0,
  }
}

interface RoomDependencies {
  scope: ChatScope
  store: NativeChatIndexStore
  history?: NativeChatHistory
  questions?: NativeChatQuestionLog
  busy(id: string): boolean
}

/** The tool keeps the words it was given. Which of them we put there, and for which skills, is in our own record. */
function withSkills(messages: readonly ChatMessageRecord[], turns: readonly ChatSkillTurn[]): readonly ChatMessageRecord[] {
  if (!turns.length) return messages
  const left = new Map(turns.map(({ turnId, skillIds }) => [turnId, skillIds]))
  return messages.map(message => {
    const skillIds = message.role === 'user' ? left.get(message.turnId) : undefined
    if (!skillIds) return message
    left.delete(message.turnId)
    return { ...message, content: removeSkillLine(message.content, skillIds), skillIds: [...skillIds] }
  })
}

type HistoricalStop = (ChatQuotaReceipt & { turnId: string }) | ChatInheritedStop

/** Codex records the real turn ID. Claude and DeepSeek generate another one for history. */
function withHistoricalStops(
  messages: readonly ChatMessageRecord[], record: IndexedConversation, from?: string, until?: string,
): readonly ChatMessageRecord[] {
  const receipts: HistoricalStop[] = record.receipts.flatMap(({ quota, turnId }) => quota ? [{ ...quota, turnId }] : [])
  const sources = new Set([record.conversationId])
  for (const stop of record.inheritedStops ?? []) {
    receipts.push(stop)
    sources.add(stop.sourceId)
  }
  if (!receipts.length || !messages.length) return messages
  const last = new Map<string, number>()
  const answered = new Set<string>()
  const targets = new Map<string, ChatMessageRecord[]>()
  for (const [index, message] of messages.entries()) {
    const { turnId, role, content } = message
    const first = !last.has(turnId)
    last.set(turnId, index)
    if (role === 'assistant' && content.trim()) answered.add(turnId)
    if (record.providerId === 'codex' ? !first : role !== 'user') continue
    for (const source of sources) {
      const digest = source + ':' + quotaFingerprint(source, record.providerId === 'codex' ? turnId : content)
      const list = targets.get(digest) ?? []
      list.push(message)
      targets.set(digest, list)
    }
  }
  // Repeating the same words is common. Neither the latest turn nor the words
  // alone prove a match. Ambiguity in either direction leaves the tool's record alone.
  const matched = new Map<string, HistoricalStop | null>()
  for (const receipt of receipts) {
    const match = 'match' in receipt ? receipt.match : { turn: receipt.nativeTurnDigest }
    const source = 'sourceId' in receipt ? receipt.sourceId : record.conversationId
    const candidates = 'turn' in match ? targets.get(source + ':' + match.turn)
      : targets.get(source + ':' + match.question)?.filter(({ createdAt }) => createdAt >= match.startedAt && createdAt <= match.endedAt)
    if (candidates?.length !== 1) continue
    const { turnId } = candidates[0]
    // A page boundary inside the dispatch window can hide another identical question.
    // A native turn ID, unlike a question, is independent of the page it was read on.
    const split = 'question' in match && ((from && from >= match.startedAt) || (until && until <= match.endedAt))
    matched.set(turnId, split || matched.has(turnId) ? null : receipt)
  }
  return messages.flatMap((message, index): ChatMessageRecord[] => {
    const receipt = matched.get(message.turnId)
    if (!receipt || index !== last.get(message.turnId)) return [message]
    const stored = 'failure' in receipt ? restoreQuotaFailure(receipt.failure) : undefined
    if (!stored && !('reason' in receipt)) return [message]
    // The transcript marks the ending before pagination. Work seen there may
    // never have reached the live stream. A later refusal cannot undo it.
    const { requestSent } = receipt
    // A step's own success, failure or interruption says nothing about the
    // answer. On a split page only the whole-turn marker rules out an earlier answer.
    const wholeTurn = !from || messages[0].turnId !== message.turnId || messages[0].role === 'user'
    const workOnly = record.providerId === 'codex' && !answered.has(message.turnId)
      && (message.status === 'completed' || !!message.activity)
      && (message.hasProgress === true || (wholeTurn && !!(message.activity || message.fileChanges)))
    const reason = 'reason' in receipt ? receipt.reason : undefined
    const hasProgress = receipt.hasProgress || message.hasProgress === true || workOnly
      || (!stored && !reason && (message.status === 'stopped' || message.role === 'user') && !message.stopReason)
    const restored = stored && (hasProgress && stored.code === 'INSUFFICIENT_BALANCE'
      ? failure('MODEL_TEMPORARILY_UNAVAILABLE') : toChatUiError(stored))
    const end = restored ? {
      status: 'failed' as const, failure: restored, hasProgress, requestSent,
      stopReason: restored.code === 'INSUFFICIENT_BALANCE' ? 'insufficient-balance' as const : undefined,
    } : { status: 'stopped' as const, failure: undefined, hasProgress, requestSent, stopReason: reason ?? message.stopReason }
    // A provider may have saved just the question. Give the notice its own
    // local ID, never change the question, a completed answer or an individual step.
    if (message.role === 'user' || workOnly) return [message, {
      messageId: receipt.turnId + '-failure', turnId: message.turnId, role: 'system', createdAt: message.createdAt,
      content: restored?.customerMessage ?? '', ...end,
    }]
    if (message.activity || (message.role !== 'assistant' && message.role !== 'system')
      || (message.status !== 'stopped' && message.status !== 'failed')) return [message]
    // A warning alone cannot replace a tool's failure. A proven interruption
    // must replace it, since the panel displays a failure ahead of a stop reason.
    if (!restored && !reason) return [{ ...message, hasProgress, requestSent }]
    return [{ ...message, ...end, ...(message.role === 'system' && { content: restored?.customerMessage ?? '' }) }]
  })
}

/** Returns true when a known Codex answer still needs the beginning of its turn. */
function restoreQuitAnswers(
  messages: ChatMessageRecord[], record: IndexedConversation, saved: readonly QuitAnswer[], from?: string, until?: string,
): boolean {
  if (!saved.length) return false
  const nativeIds = new Map<string, string>()
  const questions = []
  if (record.providerId === 'codex') {
    for (const id of new Set(messages.map(m => m.turnId))) nativeIds.set(quotaFingerprint(record.conversationId, id), id)
  } else {
    for (const { role, content, createdAt, turnId } of messages) {
      if (role === 'user') questions.push({ turnId, at: createdAt.slice(0, 19), digest: quotaFingerprint(record.conversationId, content) })
    }
  }
  const matches = new Map<string, QuitAnswer | null>()
  for (const answer of saved) {
    const receipt = record.receipts.find(item => item.turnId === answer.turnId)
    if (record.activeTurnId === answer.turnId) continue
    // A live receipt always wins. After compaction, require both the retired
    // request in this conversation and the same tool-specific turn match.
    if (receipt) {
      if (receipt.status !== 'accepted') continue
    } else if (!answer.requestFingerprint || !hasRetiredFingerprint(record, answer.requestFingerprint)) continue
    // Codex keeps its turn ID. The other two regenerate IDs, so require a
    // unique question inside the dispatch window, allowing whole-second clocks.
    // A failure takes over the identity of its turn, and one that Codex cut short
    // by itself counts as finished, which keeps none. The copy still knows it.
    const failed = receipt?.quota?.match
    const nativeDigest = receipt?.nativeTurnDigest ?? (failed && 'turn' in failed ? failed.turn : undefined) ?? answer.nativeTurnDigest
    let id = nativeDigest && nativeIds.get(nativeDigest)
    if (record.providerId !== 'codex') {
      const start = answer.startedAt.slice(0, 19)
      const end = answer.endedAt.slice(0, 19)
      if ((from && from.slice(0, 19) >= start) || (until && until.slice(0, 19) <= end)) continue
      const turns = questions.filter(q => q.digest === answer.question && q.at >= start && q.at <= end)
      if (turns.length === 1) id = turns[0].turnId
    }
    if (!id) continue
    matches.set(id, matches.has(id) ? null : answer)
  }
  let split = false
  for (const [id, answer] of matches) {
    if (!answer) continue
    // Do not put a missing prefix on this page if it may be on the previous one.
    if (from && messages[0]?.turnId === id && messages[0].role !== 'user') {
      split = record.providerId === 'codex'
      continue
    }
    restoreQuitText(messages, id, answer)
  }
  return split
}

function insertNotes(messages: ChatMessageRecord[], notes: readonly ChatMessageRecord[], record?: IndexedConversation, complete = false): void {
  if (!notes.length) return
  const last = messages.at(-1)
  const receipt = record?.receipts.at(-1)
  // The tool can put the same timestamp on both answers and both questions.
  // Use receipt order only for a complete, untrimmed, one-to-one history.
  const turns = [...new Set(messages.map(message => message.turnId))]
  const targets = new Map<string, string>()
  if (complete && record && !record.retiredRequests && turns.length === record.receipts.length) {
    record.receipts.forEach(({ turnId }, i) => targets.set(turnId, turns[i]))
  }
  const ending = last && (last.requestSent !== undefined || last.stopReason || needsTurnMatch(record))
  if (record && receipt && last && ending) {
    const native = receipt.nativeTurnDigest && turns.find(id => quotaFingerprint(record.conversationId, id) === receipt.nativeTurnDigest)
    if (native || !receipt.nativeTurnDigest || last.historyMissing) targets.set(receipt.turnId, native || last.turnId)
  }
  for (const note of notes) {
    let index = messages.length
    while (index > 0 && messages[index - 1].createdAt > note.createdAt) index--
    const target = targets.get(note.turnId)
    if (target) {
      const start = messages.findIndex(message => message.turnId === target)
      let end = start
      while (messages[end + 1]?.turnId === target) end++
      // A rounded answer must stay after the note, even on a one-item page.
      // With just the original prompt the note goes after it so retry can find it.
      const tail = messages[end]
      const beforeTail = (ending || tail.createdAt.slice(0, 19) === note.createdAt.slice(0, 19)) && !tail.question && tail.role !== 'user'
      const first = messages[start].role === 'user' ? start + 1 : start
      index = Math.max(first, Math.min(index, beforeTail ? end : end + 1))
      messages.splice(index, 0, { ...note, turnId: target })
    } else {
      // An earlier question must not become a separate, actionable last turn.
      if (ending && last && receipt) index = Math.min(index, messages.findIndex(message => message.turnId === last.turnId))
      messages.splice(index, 0, note)
    }
  }
}

/** A tool may keep whole seconds only. */
function turnsBefore(messages: readonly ChatMessageRecord[], time: string): ChatMessageRecord[] {
  const started = new Map<string, string>()
  for (const { turnId, createdAt } of messages) if (!started.has(turnId)) started.set(turnId, createdAt)
  const second = time.slice(0, 19)
  return messages.filter(({ turnId }) => started.get(turnId)!.slice(0, 19) < second)
}

/** The native tool may already have another turn following the one we stopped. */
export function isOtherTurnAfterManualStop(record: IndexedConversation, turnId: string): boolean {
  if (record.providerId !== 'codex' || record.lastStopReason !== 'user-stopped') return false
  const receipt = record.receipts.at(-1)
  return !!receipt?.nativeTurnDigest && turnId !== receipt.turnId
    && quotaFingerprint(record.conversationId, turnId) !== receipt.nativeTurnDigest
}

// Before native turn IDs were recorded, an unrelated turn could fill a gap
// without changing the count. Require a unique question and the original
// send receipt. History attachment IDs cannot identify the original files.
function matchesStoppedRequest(
  messages: readonly ChatMessageRecord[], record: IndexedConversation, receipt: ChatSendReceipt,
): boolean {
  const questions = messages.filter(message => message.role === 'user')
  const last = questions.at(-1)
  if (receipt.status !== 'accepted' || !last || last.turnId !== messages.at(-1)?.turnId || last.attachments?.length) return false
  if (questions.slice(0, -1).some(other => other.turnId === last.turnId || other.content === last.content)) return false
  const input = { conversationId: record.conversationId, clientRequestId: receipt.requestId, text: last.content, skillIds: last.skillIds }
  try {
    // A caller can use defaults or send the panel's explicit choices. A
    // changed selection or redacted question must not fall back to a preview.
    return submission(input).digest === receipt.digest || submission({
      ...input, modelId: record.modelId ?? undefined, reasoningEffort: record.reasoningEffort ?? undefined,
      permissionMode: record.permissionMode ?? undefined, interactionMode: record.interactionMode ?? undefined,
      fastMode: record.fastMode ?? undefined,
    }).digest === receipt.digest
  } catch (error) {
    if (error instanceof ServiceFault && error.detail.code === 'INVALID_INPUT') return false
    throw error
  }
}

// Codex can acknowledge a question but stop before writing it to history.
// A separate local ending keeps the previous answer intact. A manual stop
// retains the actual progress flag. Missing history alone blocks taking it up.
function restoreMissingTurn(messages: ChatMessageRecord[], record: IndexedConversation, complete: boolean): boolean {
  const last = messages.at(-1)
  const receipt = record.receipts.at(-1)
  const reason = record.lastStopReason
  if (!receipt || record.activeTurnId || record.providerId !== 'codex'
    || !reason || !needsTurnMatch(record)) return false
  if (last?.turnId === receipt.turnId && (receipt.nativeTurnDigest || reason !== 'user-stopped')) return false
  const recorded = last?.createdAt.slice(0, 19)
  const interrupted = record.updatedAt.slice(0, 19)
  const later = recorded && recorded > interrupted
  if (later && (receipt.nativeTurnDigest || reason !== 'user-stopped')) return false
  const turns = new Set(messages.map(message => message.turnId))
  if (receipt.nativeTurnDigest) {
    // A later answer in the tool supersedes the interruption, even in the same second.
    for (const id of turns) if (quotaFingerprint(record.conversationId, id) === receipt.nativeTurnDigest) return false
  } else if (reason === 'user-stopped') {
    const accepted = record.receipts.filter(item => item.status === 'accepted').length
    if (complete && !record.retiredRequests && !later && turns.size === accepted
      && matchesStoppedRequest(messages, record, receipt)) return false
  } else {
    // Older indexes have no native ID. The timestamp of an answer may be
    // the start of its turn. Only a full history with fewer turns proves a gap.
    if (!complete || turns.size >= record.receipts.filter(item => item.status === 'accepted').length) return false
  }
  messages.push({
    messageId: receipt.turnId + '-end', turnId: receipt.turnId, role: 'system', content: '',
    createdAt: record.updatedAt, status: 'stopped', stopReason: reason, historyMissing: true,
    hasProgress: reason === 'user-stopped' ? record.lastStopHasProgress : true, requestSent: record.lastStopRequestSent,
  })
  return true
}

export function createRooms({ scope, store, history, questions, busy }: RoomDependencies) {
  const rooms = new Map<string, ChatRoom>()
  const reading = new Map<string, Promise<void>>()
  let stop = new AbortController()

  /**
   * Turns that nothing runs any more: the app was closed in between. This is
   * the only place that owns them, so it can say so before anybody asks.
   */
  async function settle(lease: UiAccountLease): Promise<IndexedConversation[]> {
    const { conversations } = await store.read(lease)
    scope.check(lease)
    const abandoned = (item: IndexedConversation) => !!item.activeTurnId && !busy(item.conversationId)
    if (!conversations.some(abandoned)) return conversations
    return store.update(lease, draft => {
      scope.check(lease)
      for (const item of draft.conversations.filter(abandoned)) {
        settleStaleTurn(item, item.updatedAt)
        const room = rooms.get(item.conversationId)
        if (room) room.record = structuredClone(item)
      }
      return structuredClone(draft.conversations)
    })
  }

  async function open(lease: UiAccountLease, id: string): Promise<ChatRoom | undefined> {
    const known = rooms.get(id)
    if (known) return known
    const record = (await settle(lease)).find(item => item.conversationId === id)
    scope.check(lease)
    if (!record) return undefined
    const opened = rooms.get(id) ?? newRoom(record)
    rooms.set(id, opened)
    return opened
  }

  // The tool knows that a turn was cut short, but not always why, and never
  // whether anything was charged for it. That is in our own record.
  function explain(messages: ChatMessageRecord[], record: IndexedConversation): void {
    let index = messages.length - 1
    while (index >= 0 && isOtherTurnAfterManualStop(record, messages[index].turnId)) index--
    const last = messages[index]
    // Only a turn ending can take this information. Individual steps may
    // fail inside a successful answer written later in the native tool.
    if (!last || last.activity || (last.role !== 'assistant' && last.role !== 'system')
      || (last.status !== 'stopped' && last.status !== 'failed') || last.requestSent !== undefined) return
    const quota = record.receipts.at(-1)?.quota
    if (quota) {
      // Older question fingerprints may no longer match. Within the dispatch
      // window keep the warning, never infer a wallet refusal or a safe retry.
      const { match } = quota
      if (!quota.requestSent || last.stopReason || !('question' in match)
        || last.createdAt < match.startedAt || last.createdAt > match.endedAt) return
      messages[index] = { ...last, requestSent: true, hasProgress: true }
      return
    }
    // Old indexes sometimes inferred the wrong reason but still recorded a
    // real dispatch. Discard the guess without losing the retry warning.
    const reason = record.lastStopReason === 'insufficient-balance' ? undefined : record.lastStopReason
    if (!reason && !record.lastStopRequestSent) return
    const unknownStop = last.status === 'stopped' && !reason && !last.stopReason
    messages[index] = {
      ...last, ...(reason && !last.stopReason && { stopReason: reason }),
      hasProgress: unknownStop || last.hasProgress || record.lastStopHasProgress, requestSent: record.lastStopRequestSent,
    }
  }

  async function read(lease: UiAccountLease, room: ChatRoom, limit: number, signal: AbortSignal): Promise<boolean> {
    const { record } = room
    const newest = room.earlier === 'unread'
    if (!history || !record.nativeSessionId) {
      room.earlier = 'none'
      return false
    }
    scope.check(lease)
    const [savedNotes, savedAnswers] = await Promise.all([
      questions?.read(lease, record.conversationId) ?? [],
      store.quitAnswers?.read(lease, record.conversationId) ?? [],
    ])
    scope.check(lease)
    // Read one bounded native page at a time, regardless of the display page size.
    const reconcile = newest && (record.receipts.length > 1 && savedNotes.length > 0
      || record.providerId === 'codex' && needsTurnMatch(record)
      || record.providerId === 'claude' && record.lastStopReason === 'app-restarted')
    const result = await history(lease, {
      providerId: record.providerId === 'dsh' ? 'deepseek' : record.providerId, nativeSessionId: record.nativeSessionId,
      projectFolder: record.projectPath, signal, ...(room.anchor ? { beforeMessageId: room.anchor } : {}),
      // The other tools' transcript must include the question to identify a failure.
      limit: reconcile || savedAnswers.length || (record.providerId !== 'codex' && record.receipts.some(receipt => receipt.quota)) ? 200 : limit,
    })
    scope.check(lease)
    // It may have been removed, or lost its session, while we were reading.
    const current = (await store.read(lease)).conversations.find(item => item.conversationId === record.conversationId)
    scope.check(lease)
    if (!current || rooms.get(record.conversationId) !== room) reject('CONVERSATION_NOT_FOUND')
    if (current.nativeSessionId !== record.nativeSessionId || current.projectPath !== record.projectPath) reject('CONVERSATION_READ_FAILED')
    if (!result.ok) throw new ServiceFault(toChatUiError(result.error))
    const page = { ...result.data, messages: withSkills(result.data.messages, current.skillTurns) }
    // What was said since the app started is already here, more completely
    // than the tool tells it, and must not show up a second time. It may take
    // more than one page to get past it.
    if (newest) room.since = (room.messages[0] ?? room.live?.stream.messages()[0])?.createdAt
    const older = room.since ? turnsBefore(page.messages, room.since) : page.messages
    const from = page.hasEarlier ? page.messages[0]?.createdAt : undefined
    const until = room.messages[0]?.createdAt
    const notes = savedNotes.filter(note => (!from || note.createdAt >= from)
      && (!until || note.createdAt < until) && !room.messages.some(message => message.messageId === note.messageId))
    // A page can split a turn in two. Join only the continuation already read,
    // so the question at the page boundary cannot get a second ending.
    let overlap = 0
    const boundary = older.at(-1)?.turnId
    while (boundary && room.messages[overlap]?.turnId === boundary) overlap++
    const joined = overlap ? [...older, ...room.messages.slice(0, overlap)] : older
    const untilTurn = room.messages[overlap]?.createdAt
    const combined = [...withHistoricalStops(joined, current, from, untilTurn)]
    const splitAnswer = restoreQuitAnswers(combined, current, savedAnswers, from, untilTurn)
    const restoring = newest && !room.since
    const complete = !page.hasEarlier && !page.incomplete
    if (restoring && !restoreMissingTurn(combined, current, complete)) explain(combined, current)
    // Loading an earlier page can also bring in questions from the last turn.
    insertNotes(combined, notes, !room.since && overlap === room.messages.length ? current : undefined, complete)
    room.messages.splice(0, overlap, ...combined)
    room.anchor = page.nextBeforeMessageId
    room.earlier = page.hasEarlier && page.nextBeforeMessageId ? 'more' : 'none'
    return splitAnswer
  }

  /** One reader at a time for each conversation, so that no page is put in twice. */
  async function readEarlier(lease: UiAccountLease, room: ChatRoom, limit: number): Promise<void> {
    const id = room.record.conversationId
    const running = reading.get(id)
    if (running) return running
    const { signal } = stop
    async function readOn(): Promise<void> {
      const { length } = room.messages
      const seen = new Set<string | null>()
      // A caller (including export) keeps the objects we hand out. Join a
      // split saved turn before returning its tail, not on a later scroll.
      do {
        if (seen.has(room.anchor) || signal.aborted) break
        seen.add(room.anchor)
        const splitAnswer = await read(lease, room, limit, signal)
        const added = room.messages.length - length
        if (added && (!splitAnswer || added >= maximumAnswerLookback)) break
      } while (room.earlier === 'more')
    }
    const work = readOn().finally(() => { if (reading.get(id) === work) reading.delete(id) })
    reading.set(id, work)
    return work
  }

  async function page(
    lease: UiAccountLease, room: ChatRoom, before: string | undefined, limit = 100,
  ): Promise<Pick<ChatConversationDetail, 'messages' | 'historyPagination'>> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) reject('INVALID_INPUT')
    const all = () => room.live ? room.messages.concat(room.live.stream.messages()) : room.messages
    function find(): number {
      if (before === undefined) return all().length
      const index = all().findIndex(message => message.messageId === before)
      return index < 0 ? reject('INVALID_INPUT') : index
    }
    if (reading.has(room.record.conversationId) || room.earlier === 'unread'
      || (before !== undefined && room.earlier === 'more' && find() < limit)) {
      try {
        await readEarlier(lease, room, limit)
      } catch (error) {
        // What we have is worth showing. The older part can be asked for again.
        if (!find()) throw error
      }
    }
    const messages = all()
    const end = find()
    const start = Math.max(0, end - limit)
    const hasEarlier = start > 0 || room.earlier !== 'none'
    const visible = messages.slice(start, end)
    // Only offer a historical file action when the conversation has proofs
    // and the entry has a recorded action. The exact file is checked on click.
    return {
      messages: !room.record.fileChangeProofs?.length ? visible : visible.map(message => {
        const changes = message.fileChanges
        if (!changes) return message
        const items = changes.items.map(item => {
          if (!readHistoryChangeAction(item) || item.hasLaterUnconfirmedEdit) return item
          const { fileActionUnavailable, ...available } = item
          return available
        })
        return { ...message, fileChanges: { ...changes, items } }
      }),
      historyPagination: { hasEarlier, nextBeforeMessageId: hasEarlier ? messages[start]?.messageId ?? null : null },
    }
  }

  /** A slow reader keeps a tool open. Nobody waits for it any more. */
  async function stopReading(): Promise<void> {
    stop.abort()
    stop = new AbortController()
    await Promise.allSettled(reading.values())
  }

  return { rooms, open, settle, page, stopReading }
}

export type ChatRooms = ReturnType<typeof createRooms>
