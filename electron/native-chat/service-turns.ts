import { createNativeChatGuard, type NativeChatGuard } from './guard'
import type { NativeChatCatalog } from './service-catalog'
import type {
  ChatDomainService, ChatErrorCode, ChatInteractiveResponseInput, ChatTurnStopReason, UiAccountLease,
} from './service-contract'
import { changes, checkRoom, preferences, updated, type ChatRoom } from './service-conversations'
import type { NativeChatFolders } from './service-folders'
import { createNativeChatPrompts } from './service-interactive'
import type { NativeChatIndexStore, NativeChatRuntime, NativeChatRuntimeFactory } from './service-model'
import { journal, replay, submission, type Accepted, type SendJournal, type Submission } from './service-receipts'
import { checkFields, reject, ServiceFault, take, validId, type ChatFailure, type ChatScope } from './service-scope'
import { createNativeChatStream, type NativeChatStream, type NativeChatStreamResult } from './service-stream'
import { mapErrorToNativeChatError, toChatUiError, type NativeChatGuardEvent } from './types'

interface TurnDeps {
  scope: ChatScope
  rooms: Map<string, ChatRoom>
  store: NativeChatIndexStore
  catalog: NativeChatCatalog
  folders: NativeChatFolders
  createRuntime: NativeChatRuntimeFactory
}

function interruption(code: ChatErrorCode): ChatTurnStopReason {
  switch (code) {
    case 'NETWORK_ERROR': return 'network-disconnected'
    case 'INSUFFICIENT_BALANCE': return 'insufficient-balance'
    case 'CONTEXT_FULL': return 'context-full'
    case 'APP_RESTARTED': return 'app-restarted'
    default: return 'tool-exited'
  }
}

type PromptQueue = ReturnType<typeof createNativeChatPrompts>

function begin(
  deps: TurnDeps, lease: UiAccountLease, request: Submission, release: () => void,
) {
  const { scope, rooms, catalog, store, folders } = deps
  const { input } = request
  const { conversationId, clientRequestId: requestId } = input
  const room = rooms.get(conversationId)
  const controller = new AbortController()
  let guard: NativeChatGuard | undefined
  let runtime: NativeChatRuntime | undefined
  let log: SendJournal | undefined
  let prompts: PromptQueue | undefined
  let stream: NativeChatStream | undefined
  let sessionId: string | undefined
  let nativeTurnId: string | undefined
  let unsubscribe: (() => void) | undefined
  let reserved = false
  let dispatched = false
  let acknowledged = false
  let observed = false
  let stopping = false
  let terminal: NativeChatStreamResult | undefined
  let closing: Promise<void> | undefined
  let stopWork: Promise<void> | undefined
  let resolveDone!: () => void
  const done = new Promise<void>(resolve => { resolveDone = resolve })

  function current() {
    return !closing && scope.isCurrent(lease)
  }

  function check() {
    scope.check(lease)
    if (stopping) reject('TURN_NOT_RUNNING')
  }

  function eventError(error: ChatFailure): NativeChatStreamResult {
    return { status: 'failed', error, reason: interruption(error.code) }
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
    if (!current() || terminal || (stopping && event.type !== 'text-delta') ||
        !stream || event.nativeSessionId !== sessionId ||
        (event.requestId && event.requestId !== requestId) ||
        (event.turnId && nativeTurnId && event.turnId !== nativeTurnId)) return
    if (event.turnId) nativeTurnId = event.turnId
    if (event.type === 'disconnected' || event.type === 'turn-failed') {
      end(eventError(toChatUiError(event.error)))
      return
    }
    observed = true
    stream.start()
    if (event.type === 'approval-requested' || event.type === 'question-requested') {
      prompts?.add(event)
      return
    }
    stream.accept(event)
    if (event.type === 'turn-completed') end({ status: 'completed' })
  }

  // A single closer owns terminal events, receipt settlement and native teardown.
  // Keep this entry counted through stop/shutdown even with zero UI listeners.
  function close(): Promise<void> {
    if (closing) return closing
    unsubscribe?.()
    runtime?.endTurn(requestId)
    const result = terminal
    if (stream && room && room.live?.stream === stream) {
      prompts?.close(result?.status === 'completed' ? 'completed' : undefined)
      if (result && (acknowledged || observed || result.status === 'stopped')) {
        stream.finish(result)
        room.failed = result.status === 'failed'
        room.messages.push(...stream.messages())
        room.usage = stream.usage()
      }
      room.live = undefined
    }
    const progress = stream?.hasProgress() ?? false
    stream?.dispose()
    closing = Promise.resolve().then(async () => {
      try {
        await stopWork
        await guard?.shutdown()
      } finally {
        if (reserved && log) {
          const reason = result && result.status !== 'completed' ? result.reason : null
          await log.write(acknowledged ? 'finished' : dispatched ? 'unknown' : 'unused', { reason, progress })
        }
      }
    }).catch(() => {
      // Keep the durable reservation intact on storage failure. Never retry
      // the model, nor attach an old answer to the next request.
      if (room && scope.isCurrent(lease)) room.failed = true
    }).finally(() => {
      release()
      resolveDone()
      if (room && reserved) updated(scope, lease, room)
    })
    return closing
  }

  function stop(): Promise<void> {
    if (closing || stopping || terminal) return done
    stopping = true
    // The guard synchronously drains only already-buffered, redacted text.
    // Retain its redaction scope until that drain has started.
    if (guard && sessionId && dispatched) {
      stopWork = guard.stopTurn({ nativeSessionId: sessionId, requestId }).then(() => undefined, () => undefined)
    }
    controller.abort()
    runtime?.endTurn(requestId)
    if (room?.live && room.live.turnId === log?.receipt.turnId) {
      room.live.stopping = true
      updated(scope, lease, room)
    }
    void Promise.resolve(stopWork).then(() => end({ status: 'stopped', reason: 'user-stopped' }))
    return done
  }

  async function execute(): Promise<Accepted> {
    const { conversations } = await store.read(lease)
    check()
    const record = conversations.find(item => item.conversationId === conversationId)
    if (!record) reject('CONVERSATION_NOT_FOUND')
    const receipt = record.receipts.find(item => item.requestId === requestId)
    if (receipt) return replay(receipt, request)
    if (!room) reject('CONVERSATION_NOT_FOUND')
    checkRoom(record, room)
    if (record.activeTurnId || room.editing || room.live) reject('TURN_ALREADY_RUNNING')
    if (!await folders.verify(lease, record)) reject('BACKEND_GUARD_BLOCKED')
    check()
    const { providerId, projectPath } = record
    const options = take(await catalog.resolve(lease, providerId, record, changes(providerId, input), projectPath))
    check()
    const selection = preferences(options, scope.now())
    const { modelId, permissionMode, interactionMode, reasoningEffort } = selection
    log = journal(store, scope, lease, room, request, selection)
    const duplicate = await log.reserve()
    if (duplicate) return duplicate
    reserved = true
    check()
    runtime = deps.createRuntime({ lease, providerId, conversationId, isCurrent: () => current() && !stopping && !terminal })
    guard = createNativeChatGuard(runtime.adapter, {
      initialSessionRevision: lease.sessionRevision, getSensitiveValues: runtime.getSensitiveValues,
    })
    await runtime.beginTurn({ requestId, modelId })
    check()
    if (!await folders.verify(lease, record)) reject('BACKEND_GUARD_BLOCKED')
    check()
    const params = { permissionMode, modelId, interactionMode, reasoningEffort, signal: controller.signal }
    const opened = take(await guard.openOrResumeSession({
      ...params, nativeSessionId: record.nativeSessionId, projectFolder: projectPath, sessionRevision: lease.sessionRevision,
    }))
    check()
    sessionId = opened.nativeSessionId
    if (record.nativeSessionId && (!opened.resumed || record.nativeSessionId !== sessionId)) reject('CONVERSATION_READ_FAILED')
    if (opened.permissionMode !== permissionMode) reject('PERMISSION_MODE_UNSUPPORTED')
    if (opened.modelId && opened.modelId !== modelId) reject('MODEL_UNAVAILABLE')
    await log.write('opened', { nativeSessionId: sessionId })
    check()
    const { turnId, userMessageId } = log.receipt
    const context = { lease, conversationId, turnId, now: scope.now, emit: scope.emit, isCurrent: current }
    stream = createNativeChatStream({
      ...context, providerId,
      isCurrent: () => !closing && room.live?.turnId === turnId,
      emit: event => { if (scope.isCurrent(lease)) scope.emit(event) },
      contextWindowTokens: options.models.find(model => model.id === modelId)?.contextWindowTokens,
      userMessage: {
        turnId, messageId: userMessageId, role: 'user', content: input.text, createdAt: scope.now(), status: 'completed',
      },
    })
    prompts = createNativeChatPrompts({
      ...context, guard, projectPath, isAccountCurrent: () => scope.isCurrent(lease),
      onChange: () => updated(scope, lease, room),
    })
    room.live = { turnId, stream, stopping: false, pending: prompts.pending }
    unsubscribe = guard.subscribe(receive)
    dispatched = true
    const response = await guard.sendMessage({ ...params, nativeSessionId: sessionId, requestId, text: input.text })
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
    await log.write('accepted')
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
      return await execute()
    } catch (cause) {
      const error = cause instanceof ServiceFault ? cause.detail : toChatUiError(mapErrorToNativeChatError(cause))
      if (stopping) await stopWork
      if (!terminal) end(stopping ? { status: 'stopped', reason: 'user-stopped' } : eventError(error))
      throw new ServiceFault(error)
    } finally {
      if (!acknowledged) await close()
    }
  }

  return {
    lease, requestId, digest: request.digest, result: Promise.resolve().then(dispatch), stop,
    turnId: () => log?.receipt.turnId,
    respond(input: ChatInteractiveResponseInput) {
      if (!prompts || !current() || terminal || stopping) reject('INTERACTIVE_REQUEST_EXPIRED')
      return prompts.respond(input)
    },
  }
}

type TurnMethods = Pick<ChatDomainService, 'sendMessage' | 'stopTurn' | 'respondInteractiveRequest'>

export function createTurns(deps: TurnDeps) {
  const { scope, store } = deps
  const active = new Map<string, ReturnType<typeof begin>>()
  const methods: TurnMethods = {
    sendMessage(value) {
      return scope.scoped(async lease => {
        const request = submission(value)
        const { conversationId, clientRequestId } = request.input
        const running = active.get(conversationId)
        if (running) {
          if (lease !== running.lease) reject('ACCOUNT_SWITCHED')
          if (clientRequestId === running.requestId) {
            if (running.digest !== request.digest) reject('INVALID_INPUT')
            return running.result
          }
          const previous = (await store.read(lease)).conversations.find(item => item.conversationId === conversationId)
            ?.receipts.find(item => item.requestId === clientRequestId)
          if (previous) return replay(previous, request)
          reject('TURN_ALREADY_RUNNING')
        }
        const turn = begin(deps, lease, request, () => {
          if (active.get(conversationId) === turn) active.delete(conversationId)
        })
        active.set(conversationId, turn)
        return turn.result
      })
    },
    stopTurn(input) {
      return scope.scoped(async lease => {
        checkFields(input, ['conversationId', 'turnId'])
        const { conversationId, turnId } = input
        if (!validId(conversationId) || (turnId !== undefined && !validId(turnId))) reject('INVALID_INPUT')
        const turn = active.get(conversationId)
        if (!turn || turn.lease !== lease) reject('TURN_NOT_RUNNING')
        const stoppedTurnId = turn.turnId() ?? null
        if (turnId && stoppedTurnId !== turnId) reject('TURN_MISMATCH')
        await turn.stop()
        return { conversationId, stoppedTurnId, runState: 'idle' as const }
      })
    },
    respondInteractiveRequest(input) {
      return scope.scoped(async lease => {
        if (!validId(input?.conversationId)) reject('INVALID_INPUT')
        const turn = active.get(input.conversationId)
        if (!turn || turn.lease !== lease) reject('INTERACTIVE_REQUEST_EXPIRED')
        return take(await turn.respond(input))
      })
    },
  }
  return {
    methods, busy: (id: string) => active.has(id), count: () => active.size,
    async drain() { await Promise.all([...active.values()].map(turn => turn.stop())) },
  }
}
