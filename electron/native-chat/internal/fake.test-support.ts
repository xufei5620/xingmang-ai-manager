import { randomUUID } from 'node:crypto'
import type { ChatInteractiveRequest, ChatPermissionPromptRequest, ChatQuestionItem } from '../../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import { failure } from '../service-scope'
import type {
  HostedChatError, HostedChatEvent, HostedChatOpenInput, HostedChatOrigin, HostedChatPort, HostedChatResult,
  HostedChatFileChange, HostedChatSendInput, HostedChatSendResult, HostedChatWriteTarget,
} from './types'

type Settled = 'completed' | 'stopped' | 'failed'

export interface FakeHostedTurn {
  readonly input: HostedChatSendInput
  readonly turnId: string
  readonly settled: Settled | null
  text(delta: string): void
  /** `writeTargets` defaults to null, the way a command or an unclear request arrives. */
  askApproval(options?: {
    readonly toolName?: string
    readonly approval?: Partial<ChatPermissionPromptRequest['approval']>
    readonly writeTargets?: readonly HostedChatWriteTarget[] | null
    /** Defaults to `writeTargets`. Give a deletion or a move here, with `complete: false`. */
    readonly fileChanges?: readonly HostedChatFileChange[] | null
  }): Promise<{ readonly decision: 'allow-once' | 'deny'; readonly reason?: string } | null>
  ask(questions: readonly ChatQuestionItem[]): Promise<{
    readonly answers: Readonly<Record<string, readonly string[]>>
    readonly freeTextAnswers?: Readonly<Record<string, string>>
    readonly unanswered?: boolean
  } | null>
  complete(answer?: string): void
  fail(error?: HostedChatError): void
}

interface Conversation {
  readonly input: HostedChatOpenInput
  readonly receipts: Map<string, { readonly content: string; readonly result: HostedChatSendResult }>
  turn?: InternalTurn
  answer?: { readonly text: string; readonly turnId: string }
  released: boolean
}

interface InternalTurn extends FakeHostedTurn {
  settled: Settled | null
  stop(): void
  pending: { readonly request: ChatInteractiveRequest; readonly reply: (value: never) => void } | null
}

export interface FakeHostedChatOptions {
  readonly origin: HostedChatOrigin
  readonly lease: UiAccountLease | null
  /** What the customer has picked on the home page, by folder id. */
  readonly folders?: Readonly<Record<string, { readonly projectPath: string; readonly displayName: string }>>
  /** Runs for every accepted turn. Without it a turn waits until the test ends it. */
  readonly onTurn?: (turn: FakeHostedTurn) => void | Promise<void>
}

/**
 * Behaves like the real entrance as far as a caller can tell, without tools,
 * files or a network. For the tests of teamwork, group chats, scheduled tasks
 * and remote control.
 */
export function createFakeHostedChatPort(options: FakeHostedChatOptions) {
  const { origin } = options
  const conversations = new Map<string, Conversation>()
  const listeners = new Set<(event: HostedChatEvent) => void>()
  const turns: FakeHostedTurn[] = []
  const nextResults: Exclude<HostedChatSendResult['outcome'], 'accepted'>[] = []
  let current = options.lease
  let toolClosed = true

  function emit(event: HostedChatEvent): void {
    for (const listener of [...listeners]) listener(structuredClone(event))
  }

  function refused(lease: UiAccountLease): HostedChatError | null {
    if (!current) return failure('UNAUTHENTICATED')
    return lease.siteId === current.siteId && lease.userId === current.userId && lease.sessionRevision === current.sessionRevision
      ? null : failure('ACCOUNT_SWITCHED')
  }

  function find(input: { lease: UiAccountLease; conversationId: string }): Conversation | HostedChatError {
    const error = refused(input.lease)
    if (error) return error
    const found = conversations.get(input.conversationId)
    if (!found || found.released || found.input.lease.siteId !== input.lease.siteId || found.input.lease.userId !== input.lease.userId) {
      return failure('CONVERSATION_NOT_FOUND')
    }
    return found
  }

  async function on<T>(
    input: { lease: UiAccountLease; conversationId: string }, work: (conversation: Conversation) => T | HostedChatError,
  ): Promise<HostedChatResult<T>> {
    const found = find(input)
    const result = 'code' in found ? found : work(found)
    if (result !== null && typeof result === 'object' && 'code' in result) return { ok: false, error: result as HostedChatError }
    return { ok: true, data: result as T }
  }

  function begin(conversation: Conversation, input: HostedChatSendInput): InternalTurn {
    const turnId = randomUUID()
    const scope = {
      origin, sessionRevision: input.lease.sessionRevision, conversationId: input.conversationId, turnId, clientRequestId: input.clientRequestId,
    }
    const messageId = `${turnId}-assistant`
    let streamed = ''
    let progress = false

    function settle(status: Settled, send: () => void): void {
      if (turn.settled) return
      close()
      turn.settled = status
      conversation.turn = undefined
      send()
    }

    function close(value: unknown = null): void {
      const { pending } = turn
      if (!pending) return
      turn.pending = null
      emit({ ...scope, type: 'request-closed', requestId: pending.request.requestId })
      pending.reply(value as never)
    }

    function wait<T>(request: ChatInteractiveRequest, opened: HostedChatEvent): Promise<T | null> {
      if (turn.settled || turn.pending) throw new Error('这一轮不能再提问。')
      progress = true
      return new Promise(resolve => {
        turn.pending = { request, reply: resolve as (value: never) => void }
        emit(opened)
      })
    }

    const base = () => ({
      requestId: randomUUID(), conversationId: input.conversationId, turnId,
      sessionRevision: input.lease.sessionRevision, createdAt: new Date().toISOString(),
    })

    const turn: InternalTurn = {
      input, turnId, settled: null, pending: null,
      text(delta) {
        if (turn.settled) return
        progress = true
        streamed += delta
        emit({ ...scope, type: 'text', messageId, delta })
      },
      askApproval({ toolName = 'write', approval, writeTargets = null, fileChanges = writeTargets } = {}) {
        const request: ChatPermissionPromptRequest = {
          ...base(), kind: 'permission', toolName, allowAlwaysSupported: false,
          approval: {
            kind: writeTargets ? 'edit-file' : 'command', files: [], trashDisposition: 'unknown', queuePosition: 1, queueTotal: 1,
            showCommandReasons: [], complete: true, ...approval,
          },
        }
        const targets = request.approval.complete ? writeTargets : null
        return wait(request, { ...scope, type: 'approval-opened', request, writeTargets: targets, fileChanges })
      },
      ask(questions) {
        const request = { ...base(), kind: 'question' as const, questions }
        return wait(request, { ...scope, type: 'question-opened', request })
      },
      complete(answer = streamed) {
        settle('completed', () => {
          conversation.answer = { text: answer, turnId }
          emit({ ...scope, type: 'completed', toolClosed, answer, contextUsage: { status: 'unknown', reason: 'before-first-reply' } })
        })
      },
      fail(error = failure('PROVIDER_RESPONSE_FAILED')) {
        settle('failed', () => emit({ ...scope, type: 'failed', toolClosed, error, reason: 'tool-exited', hasProgress: progress }))
      },
      stop() {
        settle('stopped', () => emit({ ...scope, type: 'stopped', toolClosed, reason: 'user-stopped', hasProgress: progress }))
      },
    }
    return turn
  }

  async function send(input: HostedChatSendInput): Promise<HostedChatSendResult> {
    const conversation = find(input)
    if ('code' in conversation) return { outcome: 'not-sent', error: conversation }
    if (!/^[a-zA-Z0-9-]{1,64}$/.test(input.clientRequestId) || !input.text.trim()) {
      return { outcome: 'not-sent', error: failure('INVALID_INPUT') }
    }
    const { text, permission, images } = input
    const content = JSON.stringify([text, permission, (images ?? []).map(image => [...image.bytes])])
    const previous = conversation.receipts.get(input.clientRequestId)
    if (previous) return previous.content === content ? previous.result : { outcome: 'not-sent', error: failure('INVALID_INPUT') }
    if (conversation.turn) return { outcome: 'not-sent', error: failure('TURN_ALREADY_RUNNING') }
    const outcome = nextResults.shift()
    if (outcome) {
      const result: HostedChatSendResult = { outcome, error: failure(outcome === 'unknown' ? 'BACKEND_GUARD_BLOCKED' : 'NETWORK_ERROR') }
      // A message that never left gives its number back. An unclear one does not.
      if (outcome === 'unknown') conversation.receipts.set(input.clientRequestId, { content, result })
      return result
    }
    const turn = begin(conversation, input)
    const result: HostedChatSendResult = { outcome: 'accepted', turnId: turn.turnId }
    conversation.receipts.set(input.clientRequestId, { content, result })
    conversation.turn = turn
    turns.push(turn)
    emit({
      origin, sessionRevision: input.lease.sessionRevision, conversationId: input.conversationId, turnId: turn.turnId,
      clientRequestId: input.clientRequestId, type: 'turn-started',
    })
    void Promise.resolve().then(() => options.onTurn?.(turn)).catch(() => turn.fail())
    return result
  }

  function halt(conversation: Conversation) {
    const stoppedTurnId = conversation.turn?.turnId ?? null
    conversation.turn?.stop()
    return { stoppedTurnId, toolClosed }
  }

  const port: HostedChatPort = {
    origin, send,
    async listProviders({ lease }) {
      const error = refused(lease)
      if (error) return { ok: false, error }
      const providers = (['dsh', 'codex', 'claude'] as const).map(id => ({
        id, displayName: { dsh: 'DeepSeek', codex: 'Codex', claude: 'Claude' }[id], available: true,
      }))
      return { ok: true, data: { providers } as never }
    },
    async getProviderOptions({ lease }) {
      return { ok: false, error: refused(lease) ?? failure('UNSUPPORTED') }
    },
    async inspectFolder({ lease, folderId }) {
      const error = refused(lease)
      if (error) return { ok: false, error }
      const found = folderId === null ? undefined : options.folders?.[folderId]
      return found ? { ok: true, data: { ...found } } : { ok: false, error: failure('INVALID_INPUT') }
    },
    async grantFolder({ lease, projectPath }) {
      const error = refused(lease)
      if (error) return { ok: false, error }
      const known = Object.entries(options.folders ?? {}).find(([, folder]) => folder.projectPath === projectPath)
      if (!known) return { ok: false, error: failure('PROJECT_FOLDER_NOT_FOUND') }
      return { ok: true, data: { folderId: known[0], displayName: known[1].displayName } }
    },
    async open(input) {
      const error = refused(input.lease)
      if (error) return { ok: false, error }
      const conversationId = randomUUID()
      conversations.set(conversationId, { input: structuredClone(input), receipts: new Map(), released: false })
      return { ok: true, data: { conversationId } }
    },
    async resume(input) {
      const known = conversations.get(input.conversationId)
      if (known && known.input.projectPath === input.projectPath && !refused(input.lease)) known.released = false
      return on(input, conversation => conversation.input.projectPath === input.projectPath
        ? { conversationId: input.conversationId, lastStopReason: null, lastStopHasProgress: false } : failure('INVALID_INPUT'))
    },
    stop: input => on(input, halt),
    getPendingRequest: input => on(input, conversation => structuredClone(conversation.turn?.pending?.request ?? null)),
    respondApproval: input => on(input, conversation => {
      const { turn } = conversation
      const request = turn?.pending?.request
      if (request?.kind !== 'permission' || request.requestId !== input.requestId) return failure('INTERACTIVE_REQUEST_EXPIRED')
      if (input.decision === 'allow-once' && !request.approval.complete) return failure('PERMISSION_MODE_UNSUPPORTED')
      reply(turn!, { decision: input.decision, ...(input.reason ? { reason: input.reason } : {}) })
      return { requestId: input.requestId }
    }),
    respondQuestion: input => on(input, conversation => {
      const { turn } = conversation
      const request = turn?.pending?.request
      if (request?.kind !== 'question' || request.requestId !== input.requestId) return failure('INTERACTIVE_REQUEST_EXPIRED')
      const { answers, freeTextAnswers, unanswered } = input
      reply(turn!, { answers, freeTextAnswers, unanswered })
      return { requestId: input.requestId }
    }),
    readLatestAnswer: input => on(input, conversation => conversation.answer
      ? { status: 'found' as const, ...conversation.answer } : { status: 'none' as const }),
    close: input => on(input, conversation => {
      const result = halt(conversation)
      conversation.released = true
      return result
    }),
    getActiveTurnCount: () => [...conversations.values()].filter(conversation => conversation.turn).length,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }

  function reply(turn: InternalTurn, value: unknown): void {
    const pending = turn.pending!
    turn.pending = null
    emit({
      origin, sessionRevision: turn.input.lease.sessionRevision, conversationId: turn.input.conversationId, turnId: turn.turnId,
      clientRequestId: turn.input.clientRequestId, type: 'request-closed', requestId: pending.request.requestId, confirmed: true,
    })
    pending.reply(value as never)
  }

  return {
    port,
    /** Every accepted turn in order, to drive by hand and to check what was sent. */
    turns: turns as readonly FakeHostedTurn[],
    opened: () => [...conversations.values()].map(conversation => conversation.input),
    /** The next send ends this way instead of being accepted. */
    failNextSend(outcome: 'not-sent' | 'unknown') { nextResults.push(outcome) },
    /** From now on `stop` and `close` cannot prove that the tool is gone. */
    loseTool() { toolClosed = false },
    /** Only the sign-in changes; the callers have not been told yet. */
    changeLease(lease: UiAccountLease | null) { current = lease },
    accountSwitched(lease: UiAccountLease | null) {
      for (const conversation of conversations.values()) conversation.turn?.stop()
      current = lease
      emit({ type: 'account-reset', origin, lease })
    },
    /** As after a restart: nothing runs, and every conversation needs `resume`. */
    restart() {
      for (const conversation of conversations.values()) {
        conversation.turn?.stop()
        conversation.released = true
      }
    },
  }
}

export type FakeHostedChatPort = ReturnType<typeof createFakeHostedChatPort>
