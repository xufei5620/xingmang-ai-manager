import { createHash } from 'node:crypto'
import { createNativeChatGuard, type NativeChatGuard, type NativeChatGuardOptions } from './guard'
import type { NativeChatCatalog } from './service-catalog'
import type {
  ChatDomainEvent,
  ChatDomainService,
  ChatErrorCode,
  ChatInteractiveResponseInput,
  ChatMessageAttachmentInput,
  ChatSendMessageInput,
  ChatTurnStopReason,
} from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { deepSeekResumeFor, sameChatModel } from './service-catalog-options'
import { changes, checkRoom, indexEntry, needsDeepSeekSelection, preferences, updated } from './service-conversations'
import { fileChangeProofs } from './service-files'
import { sharedWorkspaceNotice, type NativeChatFolders } from './service-folders'
import { buildQuestionNote, type NativeChatQuestionLog } from './service-question-log'
import type { ChatRoom, ChatRooms } from './service-rooms'
import type { NativeChatSupportedImageMime, ResolvedNativeChatAttachment } from './attachments'
import type { NativeChatAttachments } from './service-attachments'
import type { NativeFileChange, NativeWriteTarget } from './service-interactive-approval'
import { createNativeChatPrompts } from './service-interactive'
import type { NativeChatIndexStore, NativeChatRuntime, NativeChatRuntimeFactory, ServicePreferences, ServiceProviderId } from './service-model'
import type { NativeChatAccountModels } from './service-runtime-groups'
import { DeepSeekGroupChoiceRequired } from './service-runtime-errors'
import { isRetired, requestFingerprint } from './service-index-tidy'
import { unfinishedAnswerNotice } from './service-quit-answer'
import { journal, quotaFingerprint, replay, settleStaleTurn, submission, UnconfirmedSend, type Accepted, type SendJournal, type Submission } from './service-receipts'
import { redactChatContentText } from './events'
import { checkFields, describeUnsent, failure, reject, ServiceFault, take, validId, type ChatFailure, type ChatScope } from './service-scope'
import { createNativeChatStream, type NativeChatStream, type NativeChatStreamResult } from './service-stream'
import {
  conversationTooLargeMessage, mapErrorToNativeChatError, nativeChatRequestLimitBytes, toChatUiError, type NativeChatGuardEvent, type NativeChatTiming,
} from './types'

/** Who asked for this turn. The home page is the customer in front of the screen. */
export type NativeChatTurnOrigin = 'home' | 'remote' | 'automation' | 'teamwork' | 'group'

/**
 * `not-sent`: nothing has left for the site and the tool is gone; the same
 * number may be used again. `unknown`: it may have been received and charged,
 * so it must never be sent again on its own.
 */
export type NativeChatSubmitOutcome =
  | { readonly outcome: 'accepted'; readonly turnId: string; readonly userMessageId: string }
  | { readonly outcome: 'not-sent' | 'unknown'; readonly error: ChatFailure }

export interface NativeChatActiveTurn {
  readonly conversationId: string
  readonly origin: NativeChatTurnOrigin
}

/** What a caller inside the main process can ask of a turn, beyond the home page. */
export interface NativeChatTurnExtras {
  /** Ask before every single write, also where `ask` would let the tool write inside the project. */
  readonly askBeforeEveryWrite?: boolean
  /** The permission is for this turn only and must not change the conversation. */
  readonly keepPermission?: boolean
  /** Already checked by the caller. */
  readonly images?: readonly { readonly mimeType: NativeChatSupportedImageMime; readonly bytes: Buffer }[]
  /** Exactly the events of this turn, also while the account is being changed. */
  onEvent?(event: ChatDomainEvent, receipt?: 'confirmed'): void
  onWriteTargets?(requestId: string, targets: readonly NativeWriteTarget[] | null, changes: readonly NativeFileChange[] | null): void
  /** The last call for this turn. Only `toolClosed` proves that the tool can no longer touch a file. */
  onSettled?(result: { readonly toolClosed: boolean; readonly progress: boolean }): void
}

interface TurnDeps {
  scope: ChatScope
  rooms: ChatRooms
  questions?: NativeChatQuestionLog
  store: NativeChatIndexStore
  catalog: NativeChatCatalog
  folders: NativeChatFolders
  createRuntime: NativeChatRuntimeFactory
  selectDeepSeekGroup?: NativeChatAccountModels['selectDeepSeekGroup']
  openLog(providerId: ServiceProviderId): NativeChatGuardOptions['log']
  onUnrecognizedApproval?(providerId: ServiceProviderId, signature: string): void
  onTiming?: (timing: NativeChatTiming) => void
  attachments: NativeChatAttachments
}

/** The two refusals grant different actions. Neither can be supplied by a renderer. */
export interface ConversationForkSource {
  lease: UiAccountLease
  reason: 'occupied' | 'missing-folder'
  nativeSessionId: string | null
  /** The original refusal and the eventual send on the copy have different request IDs. */
  requestId?: string
  selection?: ServicePreferences
  copy?: { conversationId: string; nativeSessionId: string | null; projectPath: string; folderIdentity: string | null }
  forkedId?: string
}

/** How much of an answer a power cut may cost. */
const answerCopyInterval = 4_000
const unclosedMessage = 'AI 工具还没有完全关闭，请稍后再试。仍然不行时，请重启电脑。'

/**
 * Tools that would not go away. They can no longer reach the site, but may
 * still change files, so no second one may start for the same conversation.
 */
function createUnclosedTools() {
  const guards = new Map<string, NativeChatGuard>()

  async function tryClose(conversationId: string, guard: NativeChatGuard): Promise<boolean> {
    const result = await guard.shutdown().catch(() => undefined)
    if (!result?.ok || !result.data.closed) return false
    if (guards.get(conversationId) === guard) guards.delete(conversationId)
    return true
  }

  return {
    add: (conversationId: string, guard: NativeChatGuard) => { guards.set(conversationId, guard) },
    has: (conversationId: string) => guards.has(conversationId),
    async close(conversationId: string): Promise<boolean> {
      const guard = guards.get(conversationId)
      return !guard || await tryClose(conversationId, guard)
    },
    async closeAll(): Promise<void> {
      await Promise.all([...guards].map(([conversationId, guard]) => tryClose(conversationId, guard)))
    },
  }
}

function interruption(code: ChatErrorCode): ChatTurnStopReason | undefined {
  switch (code) {
    case 'NETWORK_ERROR': return 'network-disconnected'
    case 'INSUFFICIENT_BALANCE': return 'insufficient-balance'
    // Neither goes away by asking again in the same conversation.
    case 'ATTACHMENT_LIMIT_EXCEEDED':
    case 'CONTEXT_FULL': return 'context-full'
    case 'APP_RESTARTED': return 'app-restarted'
    case 'TOOL_EXITED': return 'tool-exited'
    // A failed request is not evidence that the tool itself exited.
    default: return undefined
  }
}

/**
 * Codex and DeepSeek send every picture again each time and cannot make the
 * conversation smaller once it no longer fits: then nothing gets through, not
 * even plain text. So say so before the message leaves the composer. Claude
 * Code shortens the conversation by itself and must not be kept from it.
 * Held in memory: after a restart the first message is stopped by the gateway
 * instead, equally unsent and free of charge.
 */
function createRequestSizes() {
  const sizes = new Map<string, number>()
  // For the last answer and what the tools read during this turn.
  const spare = 1024 * 1024

  return {
    note(conversationId: string, providerId: ServiceProviderId, bytes: number, refused: boolean): void {
      if (providerId === 'claude') return
      if (refused) sizes.set(conversationId, nativeChatRequestLimitBytes)
      else if (bytes > 0) sizes.set(conversationId, bytes)
    },
    /** Pictures travel as base64, which makes them a third larger. */
    fits(conversationId: string, text: string, attachmentBytes: number): boolean {
      const last = sizes.get(conversationId)
      return last === undefined || last + Buffer.byteLength(text) + attachmentBytes * 4 / 3 + spare <= nativeChatRequestLimitBytes
    },
  }
}

type PromptQueue = ReturnType<typeof createNativeChatPrompts>

function begin(
  deps: TurnDeps, unclosed: ReturnType<typeof createUnclosedTools>, sizes: ReturnType<typeof createRequestSizes>, lease: UiAccountLease, request: Submission,
  origin: NativeChatTurnOrigin, extras: NativeChatTurnExtras, forks: WeakMap<ChatRoom, ConversationForkSource>, release: () => void,
) {
  const { scope, rooms, catalog, store, folders, questions } = deps
  const { input } = request
  const { conversationId, clientRequestId: requestId } = input
  const room = rooms.rooms.get(conversationId)
  if (room) room.released = false
  const files = new Map<string, ResolvedNativeChatAttachment>()
  const attachments = (extras.images ?? []).map((image, index): ChatMessageAttachmentInput => {
    const attachmentId = 'image-' + (index + 1)
    files.set(attachmentId, { kind: 'image', ...image })
    return { attachmentId, name: attachmentId, kind: 'image', mimeType: image.mimeType, sizeBytes: image.bytes.byteLength }
  })
  const controller = new AbortController()
  let stepStartedAt = performance.now()
  let answering = false
  let guard: NativeChatGuard | undefined
  let runtime: NativeChatRuntime | undefined
  let log: SendJournal | undefined
  let prompts: PromptQueue | undefined
  let stream: NativeChatStream | undefined
  let sessionId: string | undefined
  let openRefused = false
  let missingFolder = false
  let nativeTurnId: string | undefined
  let startedAt: string | undefined
  let unsubscribe: (() => void) | undefined
  let reserved = false
  let dispatched = false
  let acknowledged = false
  let observed = false
  let stopping = false
  let draining = false
  let unconfirmed = false
  let progress = false
  let cutShort = false
  let toolClosed = false
  let answer = ''
  let proofs: string[] | undefined
  let terminal: NativeChatStreamResult | undefined
  let closing: Promise<void> | undefined
  let stopWork: Promise<void> | undefined
  let keepTimer: ReturnType<typeof setTimeout> | undefined
  let kept = ''
  let nextCopy: (() => Promise<void> | undefined) | undefined
  let copying: Promise<void> | undefined
  let resolveDone!: () => void
  const done = new Promise<void>(resolve => { resolveDone = resolve })

  function current() {
    return !closing && scope.isCurrent(lease)
  }

  // Looking up a key, the models or the folder has its own time limit, but no
  // customer should sit through that after pressing stop. What comes back
  // afterwards is dropped. Never use this around a write to the index.
  function unlessStopped<T>(work: Promise<T>): Promise<T> {
    const { signal } = controller
    if (signal.aborted) {
      work.catch(() => undefined)
      reject('TURN_NOT_RUNNING')
    }
    return new Promise<T>((resolve, fail) => {
      const abort = () => { fail(new ServiceFault(failure('TURN_NOT_RUNNING'))) }
      signal.addEventListener('abort', abort, { once: true })
      void work.then(resolve, fail).finally(() => { signal.removeEventListener('abort', abort) })
    })
  }

  function observe(event: ChatDomainEvent, receipt?: 'confirmed') {
    try { extras.onEvent?.(structuredClone(event), receipt) } catch { /* A caller cannot stop a turn by failing. */ }
  }

  function measured(step: NativeChatTiming['step']) {
    const now = performance.now()
    if (room) deps.onTiming?.({ providerId: room.record.providerId, step, milliseconds: Math.round(now - stepStartedAt) })
    stepStartedAt = now
  }

  function check() {
    scope.check(lease)
    if (stopping) reject('TURN_NOT_RUNNING')
  }

  function eventError(error: ChatFailure): NativeChatStreamResult {
    // A later request in a turn that has already produced work cannot prove
    // the customer's wallet prevented the answer from starting.
    const detail = error.code === 'INSUFFICIENT_BALANCE' && stream?.hasProgress()
      ? failure('MODEL_TEMPORARILY_UNAVAILABLE') : error
    return { status: 'failed', error: detail, reason: interruption(detail.code) }
  }

  function end(result: NativeChatStreamResult) {
    if (terminal) return
    terminal = result
    // A synchronous final event is legal. Close the billing gate immediately,
    // but do not retire the guard while it is returning the send receipt.
    runtime?.endTurn(requestId)
    if (acknowledged) void close()
  }

  function receive(event: NativeChatGuardEvent) {
    if (!current() || terminal || (stopping && !(draining && event.type === 'text-delta')) ||
        !stream || event.nativeSessionId !== sessionId ||
        (event.requestId && event.requestId !== requestId) ||
        (event.turnId && nativeTurnId && event.turnId !== nativeTurnId)) return
    if (event.turnId) nativeTurnId = event.turnId
    if (event.type === 'disconnected' || event.type === 'turn-failed') {
      end(eventError(toChatUiError(event.error)))
      return
    }
    // Accepting the send announces the turn. Until then this event alone is
    // no sign that the site has been reached.
    if (event.type === 'turn-started') return
    observed = true
    if (!answering && event.type !== 'usage') {
      answering = true
      measured('first-output')
    }
    stream.start()
    if (event.type === 'approval-requested' || event.type === 'question-requested') {
      prompts?.add(event)
      return
    }
    stream.accept(event)
    if (event.type === 'text-delta') keepSoon()
    if (event.type === 'turn-completed') {
      cutShort = event.stopReason === 'interrupted'
      // Codex also emits turn/completed for an interrupted turn. Keep its partial
      // text, but never let group chat publish the unfinished files as a version.
      if (origin === 'group' && room?.record.providerId === 'codex' && event.stopReason === 'interrupted') {
        end(eventError(failure('PROVIDER_RESPONSE_FAILED', 'Codex 处理时中断，未生成新版本')))
      } else end({ status: 'completed' })
    }
  }

  // Losing the extra copy must never prevent stopping or settling the receipt.
  // One write at a time, and only ever the newest: a slow disk cannot pile them up.
  async function copy(): Promise<void> {
    try {
      while (nextCopy) {
        const next = nextCopy
        nextCopy = undefined
        try { await next() } catch { /* The answer stays on screen. */ }
      }
    } finally {
      copying = undefined
    }
  }

  /**
   * Codex records nothing of an answer it did not finish. Keep what is already
   * on screen for this account, for the next time the conversation is read.
   */
  function keepAnswer(stopReason: ChatTurnStopReason | null): void {
    if (origin !== 'home' || !acknowledged || !stream || !startedAt || !log) return
    const text = stream.messages().filter(message => message.role === 'assistant').map(message => message.content).join('')
    const mark = stopReason + '\n' + text
    if (!text.trim() || mark === kept) return
    kept = mark
    const { turnId } = log.receipt
    const saved = {
      turnId, startedAt, endedAt: scope.now(), text, stopReason,
      requestFingerprint: requestFingerprint(requestId),
      nativeTurnDigest: room?.record.receipts.find(item => item.turnId === turnId)?.nativeTurnDigest,
      question: quotaFingerprint(conversationId, redactChatContentText(input.text, [])),
    }
    nextCopy = () => store.quitAnswers?.save(lease, conversationId, saved)
    copying ??= copy()
  }

  function forgetAnswer(): void {
    if (!kept || !log) return
    const { turnId } = log.receipt
    nextCopy = () => store.quitAnswers?.forget(lease, conversationId, turnId)
    copying ??= copy()
  }

  // A power cut or a killed process announces nothing. What it costs is the last few seconds.
  function keepSoon(): void {
    if (keepTimer || origin !== 'home') return
    keepTimer = setTimeout(() => {
      keepTimer = undefined
      if (!terminal && !stopping) keepAnswer('app-restarted')
    }, answerCopyInterval)
    keepTimer.unref?.()
  }

  // A single closer owns terminal events, receipt settlement and native teardown.
  // Keep this entry counted through stop/shutdown even with zero UI listeners.
  function close(): Promise<void> {
    if (closing) return closing
    unsubscribe?.()
    runtime?.endTurn(requestId)
    const result = terminal
    prompts?.close(result?.status === 'completed' ? 'completed' : undefined)
    clearTimeout(keepTimer)
    // The last words are still in the stream's buffer until it is told to finish.
    if (acknowledged || observed) publish(result)
    if (result?.status === 'completed' && !cutShort) forgetAnswer()
    else if (result) keepAnswer(result.status === 'failed' ? result.reason ?? null : 'user-stopped')
    closing = Promise.resolve().then(async () => {
      try {
        await stopWork
        const closed = await guard?.shutdown()
        toolClosed = !guard || (!!closed?.ok && closed.data.closed)
      } finally {
        if (guard && !toolClosed) unclosed.add(conversationId, guard)
        if (room && runtime) {
          // Refused before it was accepted means something else, such as one file that is too large.
          const refused = acknowledged && result?.status === 'failed' && result.error.code === 'ATTACHMENT_LIMIT_EXCEEDED'
          sizes.note(conversationId, room.record.providerId, runtime.lastRequestBytes?.() ?? 0, refused)
        }
        if (reserved && log) {
          // Every request goes through our own relay. If none was let through
          // and the tool can no longer make one, the site knows nothing of it.
          const unsent = !dispatched || (!observed && toolClosed && !runtime?.hasForwarded())
          unconfirmed = !acknowledged && !unsent
          if (unconfirmed) publish(result, true)
          const reason = result && result.status !== 'completed' ? result.reason : null
          try {
            await log.write(acknowledged ? 'finished' : unsent ? 'unused' : 'unknown', {
              fileChangeProofs: proofs,
              nativeTurnId, reason, progress: progress || unconfirmed, requestSent: requestSent(), answer, unopened: openRefused && result?.status === 'failed',
              failure: result?.status === 'failed' ? result.error : undefined, startedAt,
            })
          } catch (error) {
            // The number is still taken on disk, whatever happened to the message.
            if (!acknowledged) unconfirmed = true
            throw error
          }
        }
      }
    }).catch(() => {
      // Keep the durable reservation intact on storage failure. Never retry
      // the model, nor attach an old answer to the next request.
      if (room && scope.isCurrent(lease)) room.failed = true
    }).finally(async () => {
      retire()
      // Removing the conversation next must not leave a copy behind.
      await copying
      release()
      try { extras.onSettled?.({ toolClosed, progress: progress || unconfirmed }) } catch { /* See observe(). */ }
      resolveDone()
      if (room && reserved) updated(scope, lease, room)
    })
    if (acknowledged || observed) retire()
    return closing
  }

  /** Every request goes through our own relay, so it knows. Without one, rather say yes. */
  function requestSent(): boolean {
    return dispatched && (observed || !runtime || runtime.hasForwarded())
  }

  function publish(result: NativeChatStreamResult | undefined, uncertain = false) {
    if (!result || !stream || !room || room.live?.stream !== stream) return
    if (uncertain) stream.start()
    stream.finish(result, uncertain, requestSent())
    answer = stream.answer()
    progress = stream.hasProgress()
    room.failed = result.status === 'failed'
    const messages = stream.messages()
    proofs = fileChangeProofs(room.record, messages)
    room.messages.push(...messages)
    room.usage = stream.usage()
    // An older answer must not pass for the result of this turn.
    room.answer = result.status === 'completed' ? { text: stream.answer(), turnId: room.live.turnId } : undefined
    room.earlierTurns = false
    room.live = undefined
  }

  function retire() {
    if (room && stream && room.live?.stream === stream) room.live = undefined
    stream?.dispose()
  }

  function stop(): Promise<void> {
    if (closing || stopping || terminal) return done
    stopping = true
    // The guard synchronously drains only already-buffered, redacted text.
    // Retain its redaction scope until that drain has started.
    if (guard && sessionId && dispatched) {
      draining = true
      try {
        stopWork = guard.stopTurn({ nativeSessionId: sessionId, requestId }).then(() => undefined, () => undefined)
      } finally {
        draining = false
      }
    }
    // Not after the tool has closed: quitting does not wait for a slow one.
    keepAnswer('user-stopped')
    controller.abort()
    runtime?.endTurn(requestId)
    if (room?.live && room.live.turnId === log?.receipt.turnId) {
      room.live.stopping = true
      updated(scope, lease, room)
    }
    void Promise.resolve(stopWork).then(() => end({ status: 'stopped', reason: 'user-stopped' }))
    return done
  }

  async function confirmProject(record: ChatRoom['record']) {
    try {
      await unlessStopped(folders.confirm(lease, record))
    } catch (error) {
      // Only our own folder verification can authorize moving a conversation.
      // A tool or a relay reporting the same error cannot do so.
      missingFolder = error instanceof ServiceFault && error.detail.code === 'PROJECT_FOLDER_NOT_FOUND'
      throw error
    }
  }

  async function execute(): Promise<Accepted> {
    let record = (await store.read(lease)).conversations.find(item => item.conversationId === conversationId)
    check()
    if (record?.activeTurnId) {
      // This is the only turn of the conversation, so that one has no owner left.
      record = await store.update(lease, draft => {
        scope.check(lease)
        const item = indexEntry(draft, conversationId)
        settleStaleTurn(item, scope.now())
        return structuredClone(item)
      })
      if (room) room.record = structuredClone(record)
      check()
    }
    if (!record) reject('CONVERSATION_NOT_FOUND')
    const receipt = record.receipts.find(item => item.requestId === requestId)
    if (receipt) return replay(receipt, request)
    if (isRetired(record, requestId)) throw new UnconfirmedSend()
    if (!room) reject('CONVERSATION_NOT_FOUND')
    checkRoom(record, room)
    if (room.editing || room.live) reject('TURN_ALREADY_RUNNING')
    if (!await unlessStopped(unclosed.close(conversationId))) reject('BACKEND_GUARD_BLOCKED', unclosedMessage)
    check()
    await confirmProject(record)
    check()
    const { providerId, projectPath } = record
    if (needsDeepSeekSelection(record) && input.modelId === undefined) reject('MODEL_UNAVAILABLE')
    let resume = deepSeekResumeFor(record, input.modelId)
    const options = take(await unlessStopped(catalog.resolve(lease, providerId, record, changes(providerId, input), projectPath, resume)))
    check()
    if (input.skillIds && !options.skillSupport.supported) reject('SKILL_UNSUPPORTED')
    const selection = preferences(options, scope.now())
    const attached = deps.attachments.sizeOf(lease, request.attachmentIds) + attachments.reduce((total, item) => total + item.sizeBytes, 0)
    if (!sizes.fits(conversationId, input.text, attached)) reject('ATTACHMENT_LIMIT_EXCEEDED', conversationTooLargeMessage)
    if (resume && !resume.deepSeekGroupHash && deps.selectDeepSeekGroup) {
      if (!selection.modelId || !sameChatModel(providerId, resume.modelId, selection.modelId)) reject('MODEL_UNAVAILABLE')
      const picked = await unlessStopped(deps.selectDeepSeekGroup({
        lease, origin, signal: controller.signal, modelId: selection.modelId,
      }))
      check()
      if (!picked) throw new DeepSeekGroupChoiceRequired()
      if (!sameChatModel(providerId, resume.modelId, picked.modelId)) reject('MODEL_UNAVAILABLE')
      resume = picked
      selection.modelId = picked.modelId
    }
    const { modelId, permissionMode, interactionMode, reasoningEffort } = selection
    log = journal(store, scope, lease, room, request, selection, extras.keepPermission)
    const duplicate = await log.reserve()
    if (duplicate) return duplicate
    forks.delete(room)
    reserved = true
    check()
    // Not earlier: once a message was accepted its files are gone, and asking
    // about it again must still find the answer above.
    for (const { ref, content } of deps.attachments.collect(lease, request.attachmentIds)) {
      attachments.push(ref)
      files.set(ref.attachmentId, content)
    }
    runtime = deps.createRuntime({
      lease, providerId, conversationId, deepSeekResume: resume, isCurrent: () => current() && !stopping && !terminal,
      workspaceNotice: origin === 'home' || origin === 'remote' || origin === 'automation'
        ? sharedWorkspaceNotice(record.projectFolder) : undefined,
      unfinishedAnswer: origin === 'home' && providerId === 'codex' ? unfinishedAnswerNotice(room.messages) : undefined,
      askBeforeEveryWrite: extras.askBeforeEveryWrite,
      ...(files.size ? { resolveAttachment: ({ attachmentId }) => files.get(attachmentId) ?? null } : {}),
    })
    guard = createNativeChatGuard(runtime.adapter, {
      initialSessionRevision: lease.sessionRevision, getSensitiveValues: runtime.getSensitiveValues, log: deps.openLog(providerId),
    })
    const previousGroup = sameChatModel(providerId, record.modelId, modelId)
      ? record.deepSeekGroupHash ?? resume?.deepSeekGroupHash : undefined
    const binding = await unlessStopped(runtime.beginTurn({
      requestId, modelId, ...(previousGroup ? { deepSeekGroupHash: previousGroup } : {}),
      ...(resume && (!previousGroup || resume.requireSingleDeepSeekGroup) ? { requireSingleDeepSeekGroup: true } : {}),
    }))
    check()
    await confirmProject(record)
    check()
    const params = { permissionMode, modelId, interactionMode, reasoningEffort, signal: controller.signal }
    measured('prepare')
    const reply = await guard.openOrResumeSession({
      ...params, nativeSessionId: record.nativeSessionId, projectFolder: projectPath, sessionRevision: lease.sessionRevision,
    })
    measured('open')
    // A writer proves the conversation exists. It is not a missing first turn.
    openRefused = !reply.ok && reply.error.code !== 'CONVERSATION_IN_USE'
    if (!reply.ok && reply.error.code === 'CONVERSATION_IN_USE' && origin === 'home' && providerId === 'codex' && record.nativeSessionId) {
      check()
      forks.set(room, { reason: 'occupied', lease, nativeSessionId: record.nativeSessionId, selection })
    }
    const opened = take(reply)
    check()
    sessionId = opened.nativeSessionId
    if (record.nativeSessionId && (!opened.resumed || record.nativeSessionId !== sessionId)) reject('CONVERSATION_READ_FAILED')
    if (opened.permissionMode !== permissionMode) reject('PERMISSION_MODE_UNSUPPORTED')
    if (opened.modelId && opened.modelId !== modelId) reject('MODEL_UNAVAILABLE')
    await log.write('opened', { nativeSessionId: sessionId })
    check()
    const { turnId, userMessageId } = log.receipt
    const context = { lease, conversationId, turnId, now: scope.now, emit: scope.emit, isCurrent: current }
    startedAt = scope.now()
    stream = createNativeChatStream({
      ...context, providerId,
      ...(origin === 'home' ? { projectPath } : {}),
      isCurrent: () => room.live?.turnId === turnId,
      emit: event => {
        // A failure can precede the send receipt. Keep the original reason and
        // the anti-replay progress flag, but distinguish them from acceptance.
        const update = !acknowledged && (event.type === 'turn-failed' || event.type === 'turn-stopped')
          ? { ...event, sendUnconfirmed: true as const } : event
        observe(update)
        if (scope.isCurrent(lease)) scope.emit(update)
      },
      contextWindowTokens: options.models.find(model => sameChatModel(providerId, model.id, modelId))?.contextWindowTokens,
      userMessage: {
        turnId, messageId: userMessageId, role: 'user', content: input.text, createdAt: startedAt, status: 'completed',
        ...(request.attachmentIds.length ? { attachments: attachments.slice(-request.attachmentIds.length) } : {}),
        ...(input.skillIds ? { skillIds: input.skillIds } : {}),
      },
    })
    prompts = createNativeChatPrompts({
      ...context, guard, projectPath, isAccountCurrent: () => scope.isCurrent(lease),
      unattended: origin === 'remote' || origin === 'automation', plans: origin === 'home',
      emit: (event, receipt) => { observe(event, receipt); scope.emit(event) },
      onWriteTargets: (id, targets, changes) => extras.onWriteTargets?.(id, targets, changes),
      onUnrecognizedApproval: signature => deps.onUnrecognizedApproval?.(providerId, signature),
      onQuestion: (request, given, state) => {
        const message = buildQuestionNote(request, given, `${turnId}-question-${request.requestId}`, state)
        stream?.note(message)
        // Losing the note must not cost the customer the answer.
        void questions?.append(lease, conversationId, message).catch(() => undefined)
      },
      onChange: () => {
        stream?.awaitApproval(prompts?.awaiting())
        updated(scope, lease, room)
      },
    })
    room.live = { turnId, stream, stopping: false, pending: prompts.pending }
    unsubscribe = guard.subscribe(receive)
    dispatched = true
    stepStartedAt = performance.now()
    const response = await guard.sendMessage({ ...params, nativeSessionId: sessionId, requestId, text: input.text, ...(attachments.length ? { attachments } : {}), ...(input.skillIds ? { skillIds: input.skillIds } : {}) })
    if (!response.ok || !response.data.accepted) {
      // A tool can disconnect after executing an action but before its RPC returns.
      if (!terminal || !stream.hasProgress()) {
        if (!response.ok) throw new ServiceFault(toChatUiError(response.error))
        if (!response.data.accepted) reject(response.data.code)
      }
    } else {
      const result = response.data
      if (result.requestId !== requestId || result.nativeSessionId !== sessionId ||
          (nativeTurnId && result.turnId !== nativeTurnId)) reject('TURN_MISMATCH')
      nativeTurnId = result.turnId
    }
    await log.write('accepted', { nativeTurnId, ...binding })
    acknowledged = true
    if (current()) {
      stream.start()
      updated(scope, lease, room)
    }
    if (terminal) await close()
    return { accepted: true, conversationId, turnId, userMessageId }
  }

  async function dispatch(): Promise<Accepted> {
    try {
      const accepted = await execute()
      // A replayed receipt starts nothing, so nothing else would retire this entry.
      if (!acknowledged) await close()
      return accepted
    } catch (cause) {
      const error = cause instanceof ServiceFault ? cause.detail : toChatUiError(mapErrorToNativeChatError(cause))
      if (stopping) await stopWork
      if (!terminal) end(stopping ? { status: 'stopped', reason: 'user-stopped' } : eventError(error))
      // Whatever we knew about this tool may be out of date. Ask it again next time.
      if (guard && room && !stopping) catalog.forget(room.record.providerId)
      if (acknowledged) throw new ServiceFault(error)
      await close()
      if (missingFolder && origin === 'home' && room && !room.record.projectFolder.isDefaultWorkspace &&
          !stopping && !dispatched && !unconfirmed && toolClosed && scope.isCurrent(lease)) {
        const previous = forks.get(room)
        const { nativeSessionId } = room.record
        if (previous?.reason !== 'missing-folder' || previous.lease !== lease ||
            previous.nativeSessionId !== nativeSessionId || previous.requestId !== requestId) {
          forks.set(room, { reason: 'missing-folder', lease, nativeSessionId, requestId })
        }
      }
      throw unconfirmed || cause instanceof UnconfirmedSend ? new UnconfirmedSend() : new ServiceFault(dispatched ? error : describeUnsent(error))
    }
  }

  return {
    lease, requestId, origin, digest: request.digest, result: Promise.resolve().then(dispatch), stop,
    turnId: () => log?.receipt.turnId,
    // Whoever stopped it first owns the reason. Draining an already finished
    // tool or cancelling a pending send is not an interrupted answer.
    isAwaitingReply: () => acknowledged && !terminal && !stopping && current(),
    /** The answer is complete on screen; only the tool is still being put away. */
    finishing: () => acknowledged && !!terminal,
    done,
    respond(input: ChatInteractiveResponseInput, reason?: string) {
      if (!prompts || !current() || terminal || stopping) reject('INTERACTIVE_REQUEST_EXPIRED')
      return prompts.respond(input, reason)
    },
  }
}

/** Quitting has to go on holding, also when the account changes on the way out. */
export type NativeChatHoldUntil = 'switched' | 'released'

const heldMessage = '正在切换账号或准备退出，这一条没有发出去，请稍后再发。'

type TurnMethods = Pick<ChatDomainService, 'sendMessage' | 'stopTurn' | 'respondInteractiveRequest'>

export function createTurns(deps: TurnDeps) {
  const { scope, store } = deps
  const forks = new WeakMap<ChatRoom, ConversationForkSource>()
  const active = new Map<string, ReturnType<typeof begin>>()
  const unclosed = createUnclosedTools()
  const sizes = createRequestSizes()
  // Messages that wait for the conversation to be read or for the last tool to
  // be put away. Nothing of them has left yet, so stopping the conversation has to stop them as well.
  const waiting = new Map<string, Map<() => void, NativeChatTurnOrigin>>()

  async function wait(conversationId: string, work: Promise<unknown>, origin: NativeChatTurnOrigin): Promise<void> {
    const waiters = waiting.get(conversationId) ?? new Map<() => void, NativeChatTurnOrigin>()
    waiting.set(conversationId, waiters)
    let stopped = false
    let cancel = () => {}
    const cancelled = new Promise<void>(resolve => { cancel = () => { stopped = true; resolve() } })
    waiters.set(cancel, origin)
    try {
      await Promise.race([cancelled, work])
      if (stopped) reject('TURN_NOT_RUNNING')
    } finally {
      waiters.delete(cancel)
      if (!waiters.size && waiting.get(conversationId) === waiters) waiting.delete(conversationId)
    }
  }

  function cancelWaiting(conversationId: string, origin?: NativeChatTurnOrigin): void {
    for (const [cancel, by] of [...waiting.get(conversationId) ?? []]) if (!origin || by === origin) cancel()
  }

  const holds = new Map<symbol, NativeChatHoldUntil>()

  /** What became of a message that went out before, if it did. */
  async function earlier(lease: UiAccountLease, request: Submission): Promise<Accepted | null> {
    const { conversationId, clientRequestId } = request.input
    const item = (await store.read(lease)).conversations.find(entry => entry.conversationId === conversationId)
    const receipt = item?.receipts.find(entry => entry.requestId === clientRequestId)
    if (receipt) return replay(receipt, request)
    if (item && isRetired(item, clientRequestId)) throw new UnconfirmedSend()
    return null
  }

  async function submit(
    lease: UiAccountLease, value: ChatSendMessageInput, origin: NativeChatTurnOrigin, extras: NativeChatTurnExtras = {},
  ): Promise<Accepted> {
    const { askBeforeEveryWrite, images } = extras
    const request = submission(value, askBeforeEveryWrite || images?.length
      ? JSON.stringify([!!askBeforeEveryWrite, ...(images ?? []).map(({ bytes }) => createHash('sha256').update(bytes).digest('hex'))]) : undefined)
    const { conversationId, clientRequestId } = request.input
    // Somebody may write to a conversation that nobody has looked at yet.
    await wait(conversationId, deps.rooms.open(lease, conversationId), origin)
    // The customer sees a finished answer, so the next message just waits a moment.
    for (;;) {
      const last = active.get(conversationId)
      if (!last?.finishing() || last.lease !== lease || last.requestId === clientRequestId) break
      await wait(conversationId, last.done, origin)
      scope.check(lease)
    }
    const running = active.get(conversationId)
    if (running) {
      if (lease !== running.lease) reject('ACCOUNT_SWITCHED')
      if (clientRequestId === running.requestId) {
        if (running.digest !== request.digest) reject('INVALID_INPUT')
        return running.result
      }
      const previous = await earlier(lease, request)
      if (previous) return previous
      reject('TURN_ALREADY_RUNNING')
    }
    if (holds.size) {
      // Asked about a message that did go out, the answer is still what became of it.
      const previous = await earlier(lease, request)
      if (previous) return previous
      reject('BACKEND_GUARD_BLOCKED', heldMessage)
    }
    const turn = begin(deps, unclosed, sizes, lease, request, origin, extras, forks, () => {
      if (active.get(conversationId) === turn) active.delete(conversationId)
    })
    active.set(conversationId, turn)
    if (!request.attachmentIds.length) return turn.result
    const accepted = await turn.result
    deps.attachments.forget(request.attachmentIds)
    return accepted
  }

  async function respond(input: ChatInteractiveResponseInput, by?: { origin: NativeChatTurnOrigin; reason?: string }) {
    return scope.scoped(async lease => {
      if (!validId(input?.conversationId)) reject('INVALID_INPUT')
      const turn = active.get(input.conversationId)
      if (!turn || turn.lease !== lease || (by && by.origin !== turn.origin)) reject('INTERACTIVE_REQUEST_EXPIRED')
      return take(await turn.respond(input, by?.reason))
    })
  }

  const methods: TurnMethods = {
    sendMessage(value) {
      return scope.scoped(lease => submit(lease, value, 'home'))
    },
    stopTurn(input) {
      return scope.scoped(async lease => {
        checkFields(input, ['conversationId', 'turnId'])
        const { conversationId, turnId } = input
        if (!validId(conversationId) || (turnId !== undefined && !validId(turnId))) reject('INVALID_INPUT')
        const turn = active.get(conversationId)
        if (!turn && waiting.has(conversationId)) {
          cancelWaiting(conversationId)
          return { conversationId, stoppedTurnId: null, runState: 'idle' as const }
        }
        if (!turn || turn.lease !== lease) reject('TURN_NOT_RUNNING')
        const stoppedTurnId = turn.turnId() ?? null
        if (turnId && stoppedTurnId !== turnId) reject('TURN_MISMATCH')
        cancelWaiting(conversationId)
        await turn.stop()
        if (unclosed.has(conversationId)) reject('BACKEND_GUARD_BLOCKED', unclosedMessage)
        return { conversationId, stoppedTurnId, runState: 'idle' as const }
      })
    },
    respondInteractiveRequest: input => respond(input),
  }
  return {
    methods, respond,
    forkSource(lease: UiAccountLease, room: ChatRoom, reason: ConversationForkSource['reason']): ConversationForkSource {
      const source = forks.get(room)
      if (holds.size) reject('BACKEND_GUARD_BLOCKED', heldMessage)
      if (unclosed.has(room.record.conversationId)) reject('BACKEND_GUARD_BLOCKED', unclosedMessage)
      const record = room.record
      if (!source || source.reason !== reason || source.lease !== lease || source.nativeSessionId !== record.nativeSessionId ||
          record.activeTurnId || room.live) reject('UNSUPPORTED')
      if (reason === 'occupied' && (record.providerId !== 'codex' || !record.nativeSessionId)) reject('UNSUPPORTED')
      if (reason === 'missing-folder') {
        if (record.receipts.at(-1)?.status === 'interrupted' || record.receipts.some(r => r.status === 'pending')) reject('SEND_UNCONFIRMED')
        if (!record.nativeSessionId && (record.receipts.length || record.retiredRequests || room.messages.length ||
            room.earlierTurns || record.lastStopRequestSent || record.lastStopHasProgress)) reject('CONVERSATION_READ_FAILED')
        if (record.nativeSessionId && record.providerId !== 'codex') {
          reject('UNSUPPORTED', '这个工具暂不能复制对话，请恢复原文件夹，或在新文件夹里新建对话。')
        }
      }
      return source
    },
    hold(until: NativeChatHoldUntil = 'switched') {
      const id = Symbol('hold')
      holds.set(id, until)
      return () => { holds.delete(id) }
    },
    accountSwitched() {
      for (const [id, until] of [...holds]) if (until === 'switched') holds.delete(id)
    },
    /** Ends whatever runs in this conversation and says whether its tool is gone. */
    async halt(conversationId: string, origin: NativeChatTurnOrigin) {
      const turn = active.get(conversationId)
      if (turn && turn.origin !== origin) reject('TURN_NOT_RUNNING')
      const stoppedTurnId = turn?.turnId() ?? null
      cancelWaiting(conversationId, origin)
      await turn?.stop()
      return { stoppedTurnId, toolClosed: await unclosed.close(conversationId) }
    },
    /** For callers inside the main process, which must tell the three outcomes apart. */
    async submitTurn(
      value: ChatSendMessageInput, origin: NativeChatTurnOrigin, extras?: NativeChatTurnExtras,
    ): Promise<NativeChatSubmitOutcome> {
      let unknown = false
      const result = await scope.scoped(async lease => {
        try {
          const accepted = await submit(lease, value, origin, extras)
          // The account may change before this result gets out. It is still sent.
          unknown = true
          return accepted
        } catch (error) {
          unknown = error instanceof UnconfirmedSend
          throw error
        }
      })
      if (!result.ok) return { outcome: unknown ? 'unknown' : 'not-sent', error: result.error }
      return { outcome: 'accepted', turnId: result.data.turnId, userMessageId: result.data.userMessageId }
    },
    list: (): NativeChatActiveTurn[] => [...active].map(([conversationId, { origin }]) => ({ conversationId, origin })),
    unfinishedHomeTurn() {
      // Insertion order follows the sends, independent of pinned conversations.
      for (const [conversationId, turn] of [...active].reverse()) {
        const turnId = turn.turnId()
        if (turn.origin === 'home' && turnId && turn.isAwaitingReply()) return { conversationId, turnId }
      }
      return null
    },
    busy: (id: string) => active.has(id), count: () => active.size,
    /** Quitting and changing the account must go on, even past a tool that will not close. */
    async drain() {
      await Promise.all([...active.values()].map(turn => turn.stop()))
      await unclosed.closeAll()
    },
  }
}
