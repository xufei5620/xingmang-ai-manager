import os from 'node:os'
import {
  buildWhitelistedAdapterEvent,
  buildWhitelistedQuestionEvent,
  clearStreamBuffers,
  createStreamBuffers,
  flushStreamBuffers,
  isBufferedTextFlush,
  redactStreamDelta,
  formatDiagnosticFailure,
  redactChatContentText,
  type ContentRedactionContext,
  type NativeChatStreamBuffers,
} from './events'
import {
  normalizeNativeChatProviderOptions,
  normalizeNativeChatTokenUsage,
  resolveExecutionOptions,
  resolveNativeChatPermissionMode,
  type NativeChatPermissionResolution,
} from './options'
import {
  NATIVE_CHAT_CUSTOMER_MESSAGES,
  NATIVE_CHAT_EVENT_TYPES,
  NATIVE_CHAT_GUARD_MESSAGES,
  NATIVE_CHAT_QUESTION_LIMITS,
  NativeChatAdapterError,
  mapErrorToNativeChatError,
  type ChatInteractionMode,
  type ChatPermissionMode,
  type ChatQuestionItem,
  type NativeChatAccountSwitchOptions,
  type NativeChatAccountSwitchResult,
  type NativeChatApprovalDecision,
  type NativeChatCloseOptions,
  type NativeChatCloseResult,
  type NativeChatErrorCode,
  type NativeChatGuardEvent,
  type NativeChatNormalizedError,
  type NativeChatOpenOrResumeSessionInput,
  type NativeChatProviderAdapter,
  type NativeChatProviderOptions,
  type NativeChatReadOptionsInput,
  type NativeChatRespondApprovalInput,
  type NativeChatRespondApprovalResult,
  type NativeChatRespondQuestionInput,
  type NativeChatRespondQuestionResult,
  type NativeChatResult,
  type NativeChatSendMessageInput,
  type NativeChatSendMessageResult,
  type NativeChatSessionHandle,
  type NativeChatStopTurnInput,
  type NativeChatStopTurnResult,
  type UiUnsubscribe,
} from './types'

export {
  normalizeNativeChatProviderOptions,
  normalizeNativeChatTokenUsage,
  resolveNativeChatPermissionMode,
  type NativeChatPermissionResolution,
}

const DEFAULT_CLOSE_TIMEOUT_MS = 5_000
const DEFAULT_STOP_TIMEOUT_MS = 3_000
const DEFAULT_FORCE_TERMINATE_TIMEOUT_MS = 3_000
const DEFAULT_MAX_TRACKED_REQUEST_IDS = 10_000
const VALID_EVENT_TYPE_SET = new Set<string>(NATIVE_CHAT_EVENT_TYPES)
const UNSENT_SEND_FAILURE_CODES = new Set<NativeChatErrorCode>([
  'INVALID_INPUT',
  'UNAUTHENTICATED',
  'TOOL_NOT_INSTALLED',
])

export interface NativeChatGuardOptions {
  readonly userHome?: string
  readonly codexHome?: string
  readonly sensitiveValues?: readonly string[]
  readonly getSensitiveValues?: () => readonly string[]
  readonly defaultCloseTimeoutMs?: number
  readonly defaultStopTimeoutMs?: number
  readonly defaultForceTerminateTimeoutMs?: number
  readonly maxTrackedRequestIds?: number
  readonly initialSessionRevision?: number
  readonly onForceTerminate?: (options?: NativeChatCloseOptions) => Promise<void> | void
  readonly log?: (level: 'info' | 'warn' | 'error', event: string, message: string, detail?: unknown) => void
}

type SessionTurnPhase =
  | { readonly kind: 'idle' }
  | { readonly kind: 'sending'; readonly requestId: string; readonly expectedPermissionMode: ChatPermissionMode }
  | { readonly kind: 'running'; readonly requestId: string; readonly turnId: string | null; readonly expectedPermissionMode: ChatPermissionMode }
  | {
      readonly kind: 'stopping'
      readonly requestId: string | null
      readonly turnId: string | null
      readonly stopPromise: Promise<NativeChatResult<NativeChatStopTurnResult>>
    }

interface ActiveSessionState {
  readonly nativeSessionId: string
  readonly sessionEpoch: number
  readonly revision: number
  readonly projectFolder: string
  modelId: string | null
  reasoningEffort: string | null
  permissionMode: ChatPermissionMode
  interactionMode: ChatInteractionMode | null
  pendingFallbackPermissionFrom: string | null
  acceptingEvents: boolean
  stopSequence: number
  turn: SessionTurnPhase
  permissionMismatch?: {
    readonly requestId?: string
    readonly error: NativeChatResult<never>
    readonly cleanupPromise: Promise<void>
  }
  readonly streamBuffers: NativeChatStreamBuffers
  /** 仅存内存、对话关闭即清的私密反问输入，用于在后续事件与日志中持续脱敏。 */
  readonly sessionSensitiveValues: Set<string>
}

interface InFlightOpenEntry {
  readonly revision: number
  readonly projectFolder: string
  readonly promise: Promise<NativeChatResult<NativeChatSessionHandle>>
}

interface PendingApprovalRecord {
  readonly nativeSessionId: string
  readonly sessionEpoch: number
  readonly revision: number
  readonly turnId?: string
  readonly requestId?: string
  readonly allowedDecisions: readonly NativeChatApprovalDecision[]
}

interface PendingQuestionRecord {
  readonly nativeSessionId: string
  readonly sessionEpoch: number
  readonly revision: number
  readonly turnId?: string
  readonly requestId?: string
  readonly questions: readonly ChatQuestionItem[]
  readonly rawOptionLabels: readonly (readonly string[])[]
}

type ExecutedRequestEntry =
  | { readonly status: 'in-flight'; readonly revision: number; readonly nativeSessionId: string; readonly promise: Promise<NativeChatResult<NativeChatSendMessageResult>> }
  | { readonly status: 'settled'; readonly revision: number; readonly nativeSessionId: string; readonly result: NativeChatResult<NativeChatSendMessageResult> }

export interface NativeChatGuard {
  readonly providerId: string
  getSessionRevision(): number
  isClosed(): boolean
  invalidateOptionsCache(): void
  readOptions(input?: NativeChatReadOptionsInput): Promise<NativeChatResult<NativeChatProviderOptions>>
  openOrResumeSession(input: NativeChatOpenOrResumeSessionInput): Promise<NativeChatResult<NativeChatSessionHandle>>
  sendMessage(input: NativeChatSendMessageInput): Promise<NativeChatResult<NativeChatSendMessageResult>>
  stopTurn(input: NativeChatStopTurnInput): Promise<NativeChatResult<NativeChatStopTurnResult>>
  respondApproval(input: NativeChatRespondApprovalInput): Promise<NativeChatResult<NativeChatRespondApprovalResult>>
  respondQuestion(input: NativeChatRespondQuestionInput): Promise<NativeChatResult<NativeChatRespondQuestionResult>>
  close(options?: NativeChatCloseOptions): Promise<NativeChatResult<NativeChatCloseResult>>
  shutdown(options?: Omit<NativeChatCloseOptions, 'reason'>): Promise<NativeChatResult<NativeChatCloseResult>>
  notifySessionRevisionChanged(nextRevision?: number, options?: NativeChatAccountSwitchOptions): Promise<NativeChatAccountSwitchResult>
  accountSwitched(options?: NativeChatAccountSwitchOptions): Promise<NativeChatAccountSwitchResult>
  subscribe(listener: (event: NativeChatGuardEvent) => void): UiUnsubscribe
}

function normalizeTimeoutMs(timeoutMs: number | undefined, fallback: number): number {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs)) return fallback
  return timeoutMs > 0 ? timeoutMs : 1
}

function raceWithTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
): Promise<{ readonly kind: 'settled'; readonly value: T } | { readonly kind: 'rejected'; readonly error: unknown } | { readonly kind: 'timeout' }> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const wrapped = work.then(
    (value) => ({ kind: 'settled' as const, value }),
    (error) => ({ kind: 'rejected' as const, error }),
  )
  const timeout = new Promise<{ readonly kind: 'timeout' }>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs)
    timer.unref?.()
  })
  return Promise.race([wrapped, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

function toSessionHandle(session: ActiveSessionState, resumed: boolean): NativeChatSessionHandle {
  return {
    nativeSessionId: session.nativeSessionId,
    resumed,
    projectFolder: session.projectFolder,
    modelId: session.modelId,
    reasoningEffort: session.reasoningEffort,
    permissionMode: session.permissionMode,
    interactionMode: session.interactionMode,
  }
}

function makeTurnBusyResult(
  requestId: string,
  nativeSessionId: string,
  stopping = false,
): NativeChatResult<NativeChatSendMessageResult> {
  return {
    ok: true,
    data: {
      accepted: false,
      reason: 'turn-already-running',
      code: 'TURN_ALREADY_RUNNING',
      requestId,
      nativeSessionId,
      customerMessage: stopping
        ? NATIVE_CHAT_GUARD_MESSAGES.stoppingInProgress
        : NATIVE_CHAT_GUARD_MESSAGES.turnAlreadyRunning,
    },
  }
}

function rejectIfSessionBusy(
  session: ActiveSessionState,
  requestId: string,
  nativeSessionId: string,
): NativeChatResult<NativeChatSendMessageResult> | null {
  if (session.turn.kind === 'idle') return null
  return makeTurnBusyResult(requestId, nativeSessionId, session.turn.kind === 'stopping')
}

/**
 * 在任意真实对话后端实例外包一层共享运行时守卫，强制执行单轮独占、全局幂等、限时强关与分层脱敏。
 */
export function createNativeChatGuard(
  adapter: NativeChatProviderAdapter,
  options: NativeChatGuardOptions = {},
): NativeChatGuard {
  const userHome = options.userHome ?? os.homedir()
  const codexHome = options.codexHome
  const defaultCloseTimeoutMs = normalizeTimeoutMs(options.defaultCloseTimeoutMs, DEFAULT_CLOSE_TIMEOUT_MS)
  const defaultStopTimeoutMs = normalizeTimeoutMs(options.defaultStopTimeoutMs, DEFAULT_STOP_TIMEOUT_MS)
  const defaultForceTimeoutMs = normalizeTimeoutMs(options.defaultForceTerminateTimeoutMs, DEFAULT_FORCE_TERMINATE_TIMEOUT_MS)
  const maxTrackedRequestIds = Math.max(16, options.maxTrackedRequestIds ?? DEFAULT_MAX_TRACKED_REQUEST_IDS)

  const listeners = new Set<(event: NativeChatGuardEvent) => void>()
  const activeSessions = new Map<string, ActiveSessionState>()
  const inFlightOpens = new Map<string, InFlightOpenEntry>()
  const unclosedSessionIds = new Set<string>()
  const retiredSessionReasons = new Map<string, 'account-switched' | 'closed'>()
  const terminatedTurnKeys = new Set<string>()
  const terminatedRequestKeys = new Set<string>()
  const pendingApprovals = new Map<string, PendingApprovalRecord>()
  const inFlightApprovalKeys = new Set<string>()
  const resolvedApprovalKeys = new Set<string>()
  const pendingQuestions = new Map<string, PendingQuestionRecord>()
  const inFlightQuestionKeys = new Set<string>()
  const resolvedQuestionKeys = new Set<string>()
  const inFlightSessionCloses = new Map<string, Promise<NativeChatResult<NativeChatCloseResult>>>()
  const executedRequests = new Map<string, ExecutedRequestEntry>()
  const cachedOptions = new Map<string, NativeChatProviderOptions>()

  let sessionRevision = options.initialSessionRevision ?? 0
  let sessionEpochCounter = 0
  let optionsCacheEpoch = 0
  let closed = false
  let lastCloseSucceeded = false
  let inFlightFullClose: Promise<NativeChatResult<NativeChatCloseResult>> | null = null

  const scopeKey = (epoch: number, id: string) => `${String(epoch)}:${id}`
  const optionsCacheKey = (input?: NativeChatReadOptionsInput) => `${input?.projectFolder ?? ''}::${input?.modelId ?? ''}`

  function invalidateOptionsCache(): void {
    optionsCacheEpoch += 1
    cachedOptions.clear()
  }

  function normalizeSessionRedactionList(
    session?: ActiveSessionState | readonly ActiveSessionState[],
  ): readonly ActiveSessionState[] {
    if (!session) return []
    return Array.isArray(session) ? session : [session]
  }

  function getSensitiveValuesForSession(
    session?: ActiveSessionState | readonly ActiveSessionState[],
  ): readonly string[] {
    const sessionSecrets: string[] = []
    for (const entry of normalizeSessionRedactionList(session)) {
      for (const secret of entry.sessionSensitiveValues) {
        sessionSecrets.push(secret)
      }
    }
    const combined = [
      ...(options.getSensitiveValues?.() ?? []),
      ...(options.sensitiveValues ?? []),
      ...sessionSecrets,
    ]
    return [...new Set(combined.filter((entry) => typeof entry === 'string' && entry.length >= 3))]
      .sort((a, b) => b.length - a.length)
  }

  function resolveSessionForRedaction(
    detail?: Record<string, unknown>,
    explicitSession?: ActiveSessionState | readonly ActiveSessionState[],
  ): ActiveSessionState | readonly ActiveSessionState[] | undefined {
    if (explicitSession) return explicitSession
    const sid = detail && typeof detail.nativeSessionId === 'string' ? detail.nativeSessionId : ''
    return sid ? activeSessions.get(sid) : undefined
  }

  function logUpstreamFailure(
    event: string,
    error: unknown,
    detail?: Record<string, unknown>,
    session?: ActiveSessionState | readonly ActiveSessionState[],
  ): void {
    const targetSession = resolveSessionForRedaction(detail, session)
    options.log?.(
      'error',
      event,
      formatDiagnosticFailure(error, {
        userHome,
        codexHome,
        getSensitiveValues: () => getSensitiveValuesForSession(targetSession),
      }),
      detail,
    )
  }

  function makeGuardError(
    code: NativeChatErrorCode,
    customerMessage: string,
    session?: ActiveSessionState,
  ): { readonly ok: false; readonly error: NativeChatNormalizedError } {
    const redact = (text: string) => redactChatContentText(text, getSensitiveValuesForSession(session))
    return {
      ok: false,
      error: mapErrorToNativeChatError(
        new NativeChatAdapterError(code, customerMessage, { customerMessage, retryable: false }),
        { redact },
      ),
    }
  }

  function failInvalidInput(
    logEvent: string,
    reason: string,
    detail?: Record<string, unknown>,
    session?: ActiveSessionState,
  ): { readonly ok: false; readonly error: NativeChatNormalizedError } {
    const resolved = resolveSessionForRedaction(detail, session)
    const targetSession = Array.isArray(resolved) ? resolved[0] : (resolved as ActiveSessionState | undefined)
    options.log?.(
      'warn',
      logEvent,
      formatDiagnosticFailure(reason, {
        userHome,
        codexHome,
        getSensitiveValues: () => getSensitiveValuesForSession(resolved),
      }),
      detail,
    )
    return makeGuardError('INVALID_INPUT', NATIVE_CHAT_GUARD_MESSAGES.operationFailedRetry, targetSession)
  }

  function toErrorResult(
    error: unknown,
    fallbackCode?: NativeChatErrorCode,
    logEvent = 'native-chat.error',
    extraSecrets: readonly string[] = [],
    session?: ActiveSessionState | readonly ActiveSessionState[],
  ): { readonly ok: false; readonly error: NativeChatNormalizedError } {
    const sessionSecrets = getSensitiveValuesForSession(session)
    const filteredExtra = extraSecrets.filter((entry) => typeof entry === 'string' && entry.length >= 3)
    const secrets = filteredExtra.length > 0
      ? [...new Set([...sessionSecrets, ...filteredExtra])].sort((a, b) => b.length - a.length)
      : sessionSecrets
    options.log?.(
      'error',
      logEvent,
      formatDiagnosticFailure(error, { userHome, codexHome, getSensitiveValues: () => secrets }),
    )
    const redact = (text: string) => redactChatContentText(text, secrets)
    return {
      ok: false,
      error: mapErrorToNativeChatError(error, { ...(fallbackCode ? { fallbackCode } : {}), redact }),
    }
  }

  function recordExecutedRequest(requestId: string, entry: ExecutedRequestEntry): void {
    if (!executedRequests.has(requestId) && executedRequests.size >= maxTrackedRequestIds) {
      const oldest = executedRequests.keys().next().value
      if (oldest !== undefined) executedRequests.delete(oldest)
    }
    executedRequests.set(requestId, entry)
  }

  function clearPendingInteractivesForTurn(sessionEpoch: number, turnId?: string, requestId?: string): void {
    for (const [key, record] of pendingApprovals.entries()) {
      if (
        record.sessionEpoch === sessionEpoch
        && ((turnId && record.turnId === turnId) || (requestId && record.requestId === requestId))
      ) {
        pendingApprovals.delete(key)
      }
    }
    for (const [key, record] of pendingQuestions.entries()) {
      if (
        record.sessionEpoch === sessionEpoch
        && ((turnId && record.turnId === turnId) || (requestId && record.requestId === requestId))
      ) {
        pendingQuestions.delete(key)
      }
    }
  }

  function retireSessionState(
    session: ActiveSessionState,
    reason: 'account-switched' | 'closed',
    retireOptions?: { readonly keepSensitiveValues?: boolean },
  ): void {
    session.acceptingEvents = false
    session.stopSequence += 1
    clearStreamBuffers(session.streamBuffers)
    if (session.turn.kind !== 'idle') {
      if (session.turn.requestId) {
        terminatedRequestKeys.add(scopeKey(session.sessionEpoch, session.turn.requestId))
      }
      if ((session.turn.kind === 'running' || session.turn.kind === 'stopping') && session.turn.turnId) {
        terminatedTurnKeys.add(scopeKey(session.sessionEpoch, session.turn.turnId))
      }
    }
    session.turn = { kind: 'idle' }
    // 已被切号退役的会话禁止后续清理路径将其覆盖降级为 'closed'。
    if (!(retiredSessionReasons.get(session.nativeSessionId) === 'account-switched' && reason === 'closed')) {
      retiredSessionReasons.set(session.nativeSessionId, reason)
    }
    for (const [key, record] of pendingApprovals.entries()) {
      if (record.sessionEpoch === session.sessionEpoch || record.nativeSessionId === session.nativeSessionId) {
        pendingApprovals.delete(key)
      }
    }
    for (const [key, record] of pendingQuestions.entries()) {
      if (record.sessionEpoch === session.sessionEpoch || record.nativeSessionId === session.nativeSessionId) {
        pendingQuestions.delete(key)
      }
    }
    if (!retireOptions?.keepSensitiveValues) {
      session.sessionSensitiveValues.clear()
    }
  }

  function emitToListeners(event: NativeChatGuardEvent): void {
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch {
        // 订阅者异常不得打断守卫状态机。
      }
    }
  }

  let draining: { session: ActiveSessionState; turnId: string; requestId?: string; secrets: readonly string[] } | undefined

  const unsubscribeUpstream = adapter.subscribe((rawEvent) => {
    if (closed || !rawEvent || typeof rawEvent !== 'object') return
    if (typeof rawEvent.type !== 'string' || !VALID_EVENT_TYPE_SET.has(rawEvent.type)) return
    if (typeof rawEvent.nativeSessionId !== 'string' || !rawEvent.nativeSessionId) return

    const session = activeSessions.get(rawEvent.nativeSessionId)
    if (!session) return
    if (draining?.session === session && rawEvent.type === 'text-delta' && isBufferedTextFlush(rawEvent)
        && rawEvent.turnId === draining.turnId && (!rawEvent.requestId || rawEvent.requestId === draining.requestId)) {
      const channel = rawEvent.channel === 'reasoning' ? 'reasoning' : 'text'
      const delta = redactStreamDelta(session.streamBuffers, channel, rawEvent.delta, draining.secrets)
      if (delta) emitToListeners({
        type: 'text-delta', nativeSessionId: session.nativeSessionId, turnId: draining.turnId,
        ...(draining.requestId ? { requestId: draining.requestId } : {}), channel, delta,
      })
      return
    }
    if (rawEvent.turnId && terminatedTurnKeys.has(scopeKey(session.sessionEpoch, rawEvent.turnId))) return
    if (rawEvent.requestId && terminatedRequestKeys.has(scopeKey(session.sessionEpoch, rawEvent.requestId))) return

    const currentTurn = session.turn
    const isTurnActive = currentTurn.kind === 'sending' || currentTurn.kind === 'running'
    const matchesActiveTurn =
      (currentTurn.kind === 'sending' || currentTurn.kind === 'running')
      && ((rawEvent.requestId !== undefined && rawEvent.requestId === currentTurn.requestId)
        || (currentTurn.kind === 'running' && rawEvent.turnId !== undefined && rawEvent.turnId === currentTurn.turnId))
    const allowByLifecycle =
      session.acceptingEvents
      || matchesActiveTurn
      || (rawEvent.type === 'turn-started' && !rawEvent.requestId && currentTurn.kind === 'sending')
      || rawEvent.type === 'disconnected'
      || (rawEvent.type === 'turn-failed' && !rawEvent.turnId && !rawEvent.requestId && isTurnActive)
    if (!allowByLifecycle) return

    const sessionRedactionCtx: ContentRedactionContext = {
      userHome,
      codexHome,
      getSensitiveValues: () => getSensitiveValuesForSession(session),
      logFailure: (ev, err, det) => logUpstreamFailure(ev, err, det, session),
    }

    if (rawEvent.type === 'turn-completed' || rawEvent.type === 'turn-failed' || rawEvent.type === 'disconnected') {
      const turnId = currentTurn.kind === 'running' ? currentTurn.turnId : null
      const matches = isTurnActive && (!rawEvent.requestId || rawEvent.requestId === currentTurn.requestId)
        && (!rawEvent.turnId || !turnId || rawEvent.turnId === turnId)
      if (matches && (turnId || rawEvent.turnId)) {
        flushStreamBuffers(session.streamBuffers, session.nativeSessionId, (turnId || rawEvent.turnId)!,
          currentTurn.requestId, getSensitiveValuesForSession(session), emitToListeners)
      }
    }

    let sanitized: NativeChatGuardEvent | null = null
    let rawOptionLabelsForQuestion: readonly (readonly string[])[] = []
    if (rawEvent.type === 'question-requested') {
      const builtQuestion = buildWhitelistedQuestionEvent(rawEvent, sessionRedactionCtx)
      if (!builtQuestion.ok) {
        const rawQuestionId = typeof rawEvent.questionId === 'string' ? rawEvent.questionId.trim() : ''
        if (rawQuestionId) {
          const qKey = scopeKey(session.sessionEpoch, rawQuestionId)
          if (!resolvedQuestionKeys.has(qKey) && !inFlightQuestionKeys.has(qKey) && !pendingQuestions.has(qKey)) {
            resolvedQuestionKeys.add(qKey)
            options.log?.('warn', 'native-chat.question-requested.rejected', builtQuestion.reason, {
              nativeSessionId: rawEvent.nativeSessionId,
              questionId: rawQuestionId,
            })
            void Promise.resolve()
              .then(() => adapter.respondQuestion({
                nativeSessionId: rawEvent.nativeSessionId,
                questionId: rawQuestionId,
                ...(rawEvent.turnId ? { turnId: rawEvent.turnId } : {}),
                answers: {},
                unanswered: true,
                reason: 'question-limits-exceeded',
              }))
              .catch((err) => {
                logUpstreamFailure('native-chat.question-requested.auto-unanswered-failed', err, {
                  nativeSessionId: rawEvent.nativeSessionId,
                  questionId: rawQuestionId,
                }, session)
              })
          }
        }
        return
      }
      sanitized = builtQuestion.event
      rawOptionLabelsForQuestion = builtQuestion.rawOptionLabels
    } else {
      sanitized = buildWhitelistedAdapterEvent(rawEvent, session.streamBuffers, sessionRedactionCtx)
      if (!sanitized) return
    }

    // 先完成内部状态收口再通知监听器，确保同步监听器内看到最新会话状态。
    if (sanitized.type === 'turn-started') {
      const expectedPermissionMode =
        session.turn.kind === 'sending' || session.turn.kind === 'running'
          ? session.turn.expectedPermissionMode
          : session.permissionMode
      if (sanitized.permissionMode !== undefined && sanitized.permissionMode !== expectedPermissionMode) {
        const mismatchRequestId =
          sanitized.requestId
          ?? (session.turn.kind === 'sending' || session.turn.kind === 'running' ? session.turn.requestId : undefined)
        const mismatchError = makeGuardError(
          'PERMISSION_MODE_UNSUPPORTED',
          NATIVE_CHAT_GUARD_MESSAGES.mismatchedUpstreamPermission,
          session,
        )
        logUpstreamFailure(
          'native-chat.turn-started.permission-mismatch',
          new Error(`Upstream permissionMode mismatch: expected ${expectedPermissionMode}, got ${sanitized.permissionMode}`),
          {
            nativeSessionId: session.nativeSessionId,
            ...(sanitized.turnId ? { turnId: sanitized.turnId } : {}),
            ...(mismatchRequestId ? { requestId: mismatchRequestId } : {}),
          },
          session,
        )
        if (sanitized.turnId) terminatedTurnKeys.add(scopeKey(session.sessionEpoch, sanitized.turnId))
        if (mismatchRequestId) terminatedRequestKeys.add(scopeKey(session.sessionEpoch, mismatchRequestId))
        activeSessions.delete(session.nativeSessionId)
        retireSessionState(session, 'closed', { keepSensitiveValues: true })
        const cleanupPromise = (async () => {
          try {
            await stopSessionTurnUpstream(session, {
              ...(sanitized.turnId ? { turnId: sanitized.turnId } : {}),
              ...(mismatchRequestId ? { requestId: mismatchRequestId } : {}),
              reason: 'permission-mode-mismatch',
            }, true).catch(() => undefined)
            await closeWithTimeout({
              nativeSessionId: session.nativeSessionId,
              reason: 'close',
            }, session).catch(() => undefined)
          } finally {
            session.sessionSensitiveValues.clear()
          }
        })()
        session.permissionMismatch = {
          ...(mismatchRequestId ? { requestId: mismatchRequestId } : {}),
          error: mismatchError,
          cleanupPromise,
        }
        emitToListeners({
          type: 'turn-failed',
          nativeSessionId: session.nativeSessionId,
          ...(sanitized.turnId ? { turnId: sanitized.turnId } : {}),
          ...(mismatchRequestId ? { requestId: mismatchRequestId } : {}),
          error: mismatchError.error,
          ...(sanitized.timestamp !== undefined ? { timestamp: sanitized.timestamp } : {}),
        })
        return
      }
      if (session.turn.kind === 'sending' || session.turn.kind === 'running') {
        session.acceptingEvents = true
        session.turn = {
          kind: 'running',
          requestId: sanitized.requestId ?? session.turn.requestId,
          turnId: sanitized.turnId,
          expectedPermissionMode: session.turn.expectedPermissionMode,
        }
      }
    } else if (sanitized.type === 'approval-requested') {
      const reqId = sanitized.requestId ?? (session.turn.kind !== 'idle' && session.turn.kind !== 'stopping' ? session.turn.requestId : undefined)
      pendingApprovals.set(scopeKey(session.sessionEpoch, sanitized.approvalId), {
        nativeSessionId: sanitized.nativeSessionId,
        sessionEpoch: session.sessionEpoch,
        revision: session.revision,
        ...(sanitized.turnId ? { turnId: sanitized.turnId } : {}),
        ...(reqId ? { requestId: reqId } : {}),
        allowedDecisions: sanitized.allowedDecisions,
      })
    } else if (sanitized.type === 'question-requested') {
      const reqId = sanitized.requestId ?? (session.turn.kind !== 'idle' && session.turn.kind !== 'stopping' ? session.turn.requestId : undefined)
      pendingQuestions.set(scopeKey(session.sessionEpoch, sanitized.questionId), {
        nativeSessionId: sanitized.nativeSessionId,
        sessionEpoch: session.sessionEpoch,
        revision: session.revision,
        ...(sanitized.turnId ? { turnId: sanitized.turnId } : {}),
        ...(reqId ? { requestId: reqId } : {}),
        questions: sanitized.questions,
        rawOptionLabels: rawOptionLabelsForQuestion,
      })
    } else if (sanitized.type === 'turn-completed' || sanitized.type === 'turn-failed') {
      const currentTurnId = session.turn.kind === 'running' ? session.turn.turnId : null
      const activeReqId = session.turn.kind === 'sending' || session.turn.kind === 'running' ? session.turn.requestId : undefined
      const resolvedTurnId = sanitized.turnId ?? currentTurnId ?? undefined
      const matchesCurrent =
        (session.turn.kind === 'sending' || session.turn.kind === 'running')
        && (!sanitized.turnId || currentTurnId === null || sanitized.turnId === currentTurnId)
        && (!sanitized.requestId || sanitized.requestId === activeReqId)
      const resolvedRequestId = sanitized.requestId ?? (matchesCurrent ? activeReqId : undefined)
      if (resolvedTurnId) terminatedTurnKeys.add(scopeKey(session.sessionEpoch, resolvedTurnId))
      if (resolvedRequestId) terminatedRequestKeys.add(scopeKey(session.sessionEpoch, resolvedRequestId))
      if (matchesCurrent) {
        session.turn = { kind: 'idle' }
        session.acceptingEvents = false
      }
      clearPendingInteractivesForTurn(session.sessionEpoch, resolvedTurnId, resolvedRequestId)
    } else if (sanitized.type === 'disconnected') {
      activeSessions.delete(sanitized.nativeSessionId)
      retireSessionState(session, 'closed')
    }

    emitToListeners(sanitized)
  })

  async function invokeForceTerminate(
    closeOpts?: NativeChatCloseOptions,
    timeoutMs = defaultForceTimeoutMs,
    redactionSessions?: ActiveSessionState | readonly ActiveSessionState[],
  ): Promise<{ readonly terminated: boolean; readonly timedOut: boolean }> {
    const effectiveTimeoutMs = normalizeTimeoutMs(timeoutMs, defaultForceTimeoutMs)
    const work = Promise.allSettled([
      Promise.resolve().then(() => adapter.forceTerminate(closeOpts)),
      Promise.resolve().then(() => options.onForceTerminate?.(closeOpts)),
    ])
    const outcome = await raceWithTimeout(work, effectiveTimeoutMs)
    const detail = {
      ...(closeOpts?.nativeSessionId ? { nativeSessionId: closeOpts.nativeSessionId } : {}),
      timeoutMs: effectiveTimeoutMs,
    }
    if (outcome.kind === 'timeout') {
      logUpstreamFailure('native-chat.force-terminate.timeout', new Error('forceTerminate timed out'), detail, redactionSessions)
      return { terminated: false, timedOut: true }
    }
    if (outcome.kind === 'rejected') {
      logUpstreamFailure('native-chat.force-terminate.failed', outcome.error, detail, redactionSessions)
      return { terminated: false, timedOut: false }
    }
    const rejected = outcome.value.filter((entry): entry is PromiseRejectedResult => entry.status === 'rejected')
    if (rejected.length > 0) {
      for (const entry of rejected) {
        logUpstreamFailure('native-chat.force-terminate.failed', entry.reason, detail, redactionSessions)
      }
      return { terminated: false, timedOut: false }
    }
    return { terminated: true, timedOut: false }
  }

  async function runCloseWithTimeoutDetailed(
    normalizedOpts: NativeChatCloseOptions,
    timeoutMs: number,
    redactionSessions?: ActiveSessionState | readonly ActiveSessionState[],
  ): Promise<{ readonly result: NativeChatResult<NativeChatCloseResult>; readonly forceTimedOut: boolean }> {
    const outcome = await raceWithTimeout(Promise.resolve().then(() => adapter.close(normalizedOpts)), timeoutMs)
    if (outcome.kind === 'timeout') {
      logUpstreamFailure('native-chat.close.timeout', new Error('close timed out'), {
        ...(normalizedOpts.nativeSessionId ? { nativeSessionId: normalizedOpts.nativeSessionId } : {}),
        timeoutMs,
      }, redactionSessions)
      const force = await invokeForceTerminate(normalizedOpts, timeoutMs, redactionSessions)
      return {
        result: {
          ok: true,
          data: {
            closed: force.terminated,
            forced: true,
            timedOut: true,
            ...(!force.terminated ? { customerMessage: NATIVE_CHAT_GUARD_MESSAGES.forceTerminateFailed } : {}),
          },
        },
        forceTimedOut: force.timedOut,
      }
    }
    if (outcome.kind === 'rejected') {
      const errRes = toErrorResult(outcome.error, undefined, 'native-chat.close.failed', [], redactionSessions)
      const force = await invokeForceTerminate(normalizedOpts, timeoutMs, redactionSessions)
      if (!force.terminated) {
        return {
          result: {
            ok: false,
            error: {
              ...errRes.error,
              customerMessage: NATIVE_CHAT_GUARD_MESSAGES.forceTerminateFailed,
            },
          },
          forceTimedOut: force.timedOut,
        }
      }
      return {
        result: {
          ok: true,
          data: {
            closed: true,
            forced: true,
            timedOut: false,
          },
        },
        forceTimedOut: false,
      }
    }
    const settled = outcome.value
    if (settled && typeof settled === 'object' && settled.closed === false) {
      const force = await invokeForceTerminate(normalizedOpts, timeoutMs, redactionSessions)
      return {
        result: {
          ok: true,
          data: {
            closed: force.terminated,
            forced: true,
            timedOut: Boolean(settled.timedOut) || force.timedOut,
            ...(!force.terminated ? { customerMessage: NATIVE_CHAT_GUARD_MESSAGES.forceTerminateFailed } : {}),
          },
        },
        forceTimedOut: force.timedOut,
      }
    }
    return {
      result: {
        ok: true,
        data: {
          closed: settled && typeof settled === 'object' ? settled.closed : true,
          forced: false,
          timedOut: Boolean(settled && typeof settled === 'object' && settled.timedOut),
        },
      },
      forceTimedOut: false,
    }
  }

  async function closeWithTimeoutDetailed(
    closeOpts: NativeChatCloseOptions,
    redactionSessions?: ActiveSessionState | readonly ActiveSessionState[],
  ): Promise<{ readonly result: NativeChatResult<NativeChatCloseResult>; readonly forceTimedOut: boolean }> {
    const timeoutMs = normalizeTimeoutMs(closeOpts.timeoutMs, defaultCloseTimeoutMs)
    const targetSessionId = typeof closeOpts.nativeSessionId === 'string' && closeOpts.nativeSessionId.trim()
      ? closeOpts.nativeSessionId.trim()
      : undefined
    const normalizedOpts: NativeChatCloseOptions = {
      ...closeOpts,
      ...(targetSessionId ? { nativeSessionId: targetSessionId } : {}),
      timeoutMs,
    }
    const previousClose = targetSessionId ? inFlightSessionCloses.get(targetSessionId) : undefined
    const runPromise = (async () => {
      if (previousClose) {
        await previousClose.catch(() => undefined)
      }
      const detailed = await runCloseWithTimeoutDetailed(normalizedOpts, timeoutMs, redactionSessions)
      if (targetSessionId) {
        if (detailed.result.ok && detailed.result.data.closed) {
          unclosedSessionIds.delete(targetSessionId)
        } else {
          unclosedSessionIds.add(targetSessionId)
        }
      }
      return detailed
    })()
    if (targetSessionId) {
      let trackedClose!: Promise<NativeChatResult<NativeChatCloseResult>>
      trackedClose = runPromise.then((detailed) => detailed.result).finally(() => {
        if (inFlightSessionCloses.get(targetSessionId) === trackedClose) {
          inFlightSessionCloses.delete(targetSessionId)
        }
      })
      inFlightSessionCloses.set(targetSessionId, trackedClose)
    }
    return await runPromise
  }

  async function closeWithTimeout(
    closeOpts: NativeChatCloseOptions,
    redactionSessions?: ActiveSessionState | readonly ActiveSessionState[],
  ): Promise<NativeChatResult<NativeChatCloseResult>> {
    return (await closeWithTimeoutDetailed(closeOpts, redactionSessions)).result
  }

  async function stopSessionTurnUpstream(
    session: ActiveSessionState,
    input: { readonly turnId?: string; readonly requestId?: string; readonly reason?: string; readonly timeoutMs?: number },
    deferSensitiveClear = false,
    flushOnStop = false,
  ): Promise<NativeChatResult<NativeChatStopTurnResult>> {
    const timeoutMs = normalizeTimeoutMs(input.timeoutMs, defaultStopTimeoutMs)
    const secrets = flushOnStop ? getSensitiveValuesForSession(session) : []
    const outcome = await raceWithTimeout(
      Promise.resolve().then(() => {
        const canDrain = () => !closed && session.revision === sessionRevision
          && activeSessions.get(session.nativeSessionId) === session && session.turn.kind === 'stopping'
        const drain = flushOnStop && input.turnId && canDrain()
          ? { session, turnId: input.turnId, requestId: input.requestId, secrets } : undefined
        draining = drain
        try {
          return adapter.stopTurn({
            nativeSessionId: session.nativeSessionId,
            ...(input.turnId ? { turnId: input.turnId } : {}),
            ...(input.requestId ? { requestId: input.requestId } : {}),
            ...(input.reason !== undefined ? { reason: input.reason } : {}),
            timeoutMs,
          })
        } finally {
          draining = undefined
          if (drain && canDrain()) {
            flushStreamBuffers(session.streamBuffers, session.nativeSessionId, drain.turnId, drain.requestId, secrets, emitToListeners)
          } else if (flushOnStop) clearStreamBuffers(session.streamBuffers)
        }
      }),
      timeoutMs,
    )
    const mustForceTerminate =
      outcome.kind === 'timeout' || outcome.kind === 'rejected' || !outcome.value.abortedUpstream || outcome.value.stopped === false

    if (mustForceTerminate) {
      if (outcome.kind === 'rejected') {
        logUpstreamFailure('native-chat.stop-turn.failed', outcome.error, { nativeSessionId: session.nativeSessionId }, session)
      } else if (outcome.kind === 'timeout') {
        logUpstreamFailure('native-chat.stop-turn.timeout', new Error('stopTurn timed out'), {
          nativeSessionId: session.nativeSessionId,
          timeoutMs,
        }, session)
      } else {
        logUpstreamFailure('native-chat.stop-turn.rejected', new Error('stopTurn returned unstopped'), {
          nativeSessionId: session.nativeSessionId,
        }, session)
      }
      const targetSessionId = session.nativeSessionId
      activeSessions.delete(targetSessionId)
      retireSessionState(session, 'closed', { keepSensitiveValues: true })
      const forcePromise = (async () => {
        try {
          const force = await invokeForceTerminate({ nativeSessionId: targetSessionId, timeoutMs, reason: 'stop-timeout' }, timeoutMs, session)
          if (force.terminated) {
            unclosedSessionIds.delete(targetSessionId)
          } else {
            unclosedSessionIds.add(targetSessionId)
          }
          return force
        } finally {
          if (!deferSensitiveClear) {
            session.sessionSensitiveValues.clear()
          }
        }
      })()
      let trackedForceClose!: Promise<NativeChatResult<NativeChatCloseResult>>
      trackedForceClose = forcePromise.then((force): NativeChatResult<NativeChatCloseResult> => ({
        ok: true,
        data: {
          closed: force.terminated,
          forced: true,
          timedOut: outcome.kind === 'timeout' || force.timedOut,
          ...(!force.terminated ? { customerMessage: NATIVE_CHAT_GUARD_MESSAGES.forceTerminateFailed } : {}),
        },
      })).finally(() => {
        if (inFlightSessionCloses.get(targetSessionId) === trackedForceClose) {
          inFlightSessionCloses.delete(targetSessionId)
        }
      })
      inFlightSessionCloses.set(targetSessionId, trackedForceClose)
      const force = await forcePromise
      return {
        ok: true,
        data: {
          nativeSessionId: targetSessionId,
          stoppedTurnId: outcome.kind === 'settled' ? (outcome.value.stoppedTurnId ?? input.turnId ?? null) : (input.turnId ?? null),
          abortedUpstream: false,
          stopped: force.terminated,
          forced: true,
          timedOut: outcome.kind === 'timeout' || force.timedOut,
          ...(!force.terminated ? { customerMessage: NATIVE_CHAT_GUARD_MESSAGES.forceTerminateFailed } : {}),
        },
      }
    }

    if (outcome.value.stoppedTurnId) {
      terminatedTurnKeys.add(scopeKey(session.sessionEpoch, outcome.value.stoppedTurnId))
    }
    return {
      ok: true,
      data: {
        nativeSessionId: outcome.value.nativeSessionId || session.nativeSessionId,
        stoppedTurnId: outcome.value.stoppedTurnId,
        abortedUpstream: true,
        stopped: true,
        forced: false,
        timedOut: false,
      },
    }
  }

  function runSessionTurnStop(
    session: ActiveSessionState,
    stopInput: { readonly turnId?: string; readonly requestId?: string; readonly reason?: string; readonly timeoutMs?: number },
  ): Promise<NativeChatResult<NativeChatStopTurnResult>> {
    session.acceptingEvents = false
    session.stopSequence += 1
    if (stopInput.turnId) terminatedTurnKeys.add(scopeKey(session.sessionEpoch, stopInput.turnId))
    if (stopInput.requestId) terminatedRequestKeys.add(scopeKey(session.sessionEpoch, stopInput.requestId))
    clearPendingInteractivesForTurn(session.sessionEpoch, stopInput.turnId, stopInput.requestId)

    let stopPromise!: Promise<NativeChatResult<NativeChatStopTurnResult>>
    stopPromise = (async () => {
      try {
        return await stopSessionTurnUpstream(session, stopInput, false, true)
      } finally {
        if (
          activeSessions.get(session.nativeSessionId) === session
          && session.turn.kind === 'stopping'
          && session.turn.stopPromise === stopPromise
        ) {
          session.turn = { kind: 'idle' }
        }
      }
    })()
    session.turn = {
      kind: 'stopping',
      requestId: stopInput.requestId ?? null,
      turnId: stopInput.turnId ?? null,
      stopPromise,
    }
    return stopPromise
  }

  function scopeCachedOptionsForModel(
    base: NativeChatProviderOptions,
    matched: NativeChatProviderOptions['models'][number],
  ): NativeChatProviderOptions {
    const { effortOptions: _baseEfforts, defaultEffort: _baseDefaultEffort, contextWindowTokens: _baseCtx, ...rest } = base
    const effortFields: Pick<NativeChatProviderOptions, 'effortOptions' | 'defaultEffort'> = !matched.supportsReasoningEffort
      ? { effortOptions: null, defaultEffort: null }
      : {
          ...(matched.reasoningEfforts !== undefined ? { effortOptions: matched.reasoningEfforts } : {}),
          ...(matched.defaultReasoningEffort !== undefined ? { defaultEffort: matched.defaultReasoningEffort } : {}),
        }
    return {
      ...rest,
      ...effortFields,
      ...(matched.contextWindowTokens !== undefined ? { contextWindowTokens: matched.contextWindowTokens } : {}),
    }
  }

  async function fetchNormalizedOptions(input?: NativeChatReadOptionsInput): Promise<NativeChatResult<NativeChatProviderOptions>> {
    const key = optionsCacheKey(input)
    if (!input?.refresh) {
      const cached = cachedOptions.get(key)
      if (cached) return { ok: true, data: cached }
      if (input?.modelId) {
        const baseCached = cachedOptions.get(optionsCacheKey(input.projectFolder ? { projectFolder: input.projectFolder } : undefined))
        const matched = baseCached?.models.find((m) => m.id === input.modelId)
        if (baseCached && matched && (!matched.supportsReasoningEffort || matched.reasoningEfforts !== undefined)) {
          return { ok: true, data: scopeCachedOptionsForModel(baseCached, matched) }
        }
      }
    }
    const readRevision = sessionRevision
    const readCacheEpoch = optionsCacheEpoch
    try {
      const normalized = normalizeNativeChatProviderOptions(await adapter.readOptions(input))
      if (closed) {
        return makeGuardError('PROVIDER_UNAVAILABLE', NATIVE_CHAT_GUARD_MESSAGES.serviceClosed)
      }
      if (readRevision !== sessionRevision) {
        return makeGuardError('ACCOUNT_SWITCHED', NATIVE_CHAT_GUARD_MESSAGES.oldRevisionBlocked)
      }
      if (readCacheEpoch === optionsCacheEpoch) {
        cachedOptions.set(key, normalized)
      }
      return { ok: true, data: normalized }
    } catch (error) {
      if (closed) {
        logUpstreamFailure('native-chat.read-options.failed', error)
        return makeGuardError('PROVIDER_UNAVAILABLE', NATIVE_CHAT_GUARD_MESSAGES.serviceClosed)
      }
      if (readRevision !== sessionRevision) {
        logUpstreamFailure('native-chat.read-options.failed', error)
        return makeGuardError('ACCOUNT_SWITCHED', NATIVE_CHAT_GUARD_MESSAGES.oldRevisionBlocked)
      }
      return toErrorResult(error, undefined, 'native-chat.read-options.failed')
    }
  }

  async function readOptions(input?: NativeChatReadOptionsInput): Promise<NativeChatResult<NativeChatProviderOptions>> {
    return closed ? makeGuardError('PROVIDER_UNAVAILABLE', NATIVE_CHAT_GUARD_MESSAGES.serviceClosed) : await fetchNormalizedOptions(input)
  }

  async function openOrResumeSession(input: NativeChatOpenOrResumeSessionInput): Promise<NativeChatResult<NativeChatSessionHandle>> {
    if (closed) return makeGuardError('PROVIDER_UNAVAILABLE', NATIVE_CHAT_GUARD_MESSAGES.serviceClosed)
    if (!input || typeof input !== 'object') {
      return failInvalidInput('native-chat.invalid-input', 'openOrResumeSession received non-object input')
    }
    const projectFolder = typeof input.projectFolder === 'string' ? input.projectFolder.trim() : ''
    if (!projectFolder) {
      return failInvalidInput('native-chat.invalid-input', 'openOrResumeSession received empty projectFolder')
    }
    if (input.sessionRevision !== undefined && input.sessionRevision !== sessionRevision) {
      return makeGuardError('ACCOUNT_SWITCHED', NATIVE_CHAT_GUARD_MESSAGES.oldRevisionBlocked)
    }

    const requestedSessionId = typeof input.nativeSessionId === 'string' ? input.nativeSessionId.trim() : ''
    if (requestedSessionId) {
      const existing = activeSessions.get(requestedSessionId)
      if (existing && existing.revision === sessionRevision) {
        if (existing.projectFolder !== projectFolder) {
          return failInvalidInput(
            'native-chat.open-session.folder-mismatch',
            'openOrResumeSession projectFolder differs from active session',
            { nativeSessionId: requestedSessionId },
          )
        }
        return { ok: true, data: toSessionHandle(existing, true) }
      }
      const pending = inFlightOpens.get(requestedSessionId)
      if (pending && pending.revision === sessionRevision) {
        if (pending.projectFolder !== projectFolder) {
          return failInvalidInput(
            'native-chat.open-session.folder-mismatch',
            'openOrResumeSession projectFolder differs from in-flight open',
            { nativeSessionId: requestedSessionId },
          )
        }
        return await pending.promise
      }
    }

    const entryRevision = sessionRevision
    const openPromise: Promise<NativeChatResult<NativeChatSessionHandle>> = (async () => {
      let waitedCloseResult: NativeChatResult<NativeChatCloseResult> | undefined
      while (requestedSessionId) {
        const closingPromise = inFlightSessionCloses.get(requestedSessionId)
        if (!closingPromise) break
        waitedCloseResult = await closingPromise
        if (closed) return makeGuardError('PROVIDER_UNAVAILABLE', NATIVE_CHAT_GUARD_MESSAGES.serviceClosed)
        if (entryRevision !== sessionRevision) return makeGuardError('ACCOUNT_SWITCHED', NATIVE_CHAT_GUARD_MESSAGES.oldRevisionBlocked)
      }
      if (requestedSessionId && unclosedSessionIds.has(requestedSessionId)) {
        if (waitedCloseResult && (!waitedCloseResult.ok || !waitedCloseResult.data.closed)) {
          return makeGuardError('PROVIDER_UNAVAILABLE', NATIVE_CHAT_GUARD_MESSAGES.forceTerminateFailed)
        }
        const retryClose = await closeWithTimeout({
          nativeSessionId: requestedSessionId,
          timeoutMs: normalizeTimeoutMs(input.timeoutMs, defaultCloseTimeoutMs),
          reason: 'close',
        })
        if (!retryClose.ok || !retryClose.data.closed) {
          return makeGuardError('PROVIDER_UNAVAILABLE', NATIVE_CHAT_GUARD_MESSAGES.forceTerminateFailed)
        }
        unclosedSessionIds.delete(requestedSessionId)
        if (closed) return makeGuardError('PROVIDER_UNAVAILABLE', NATIVE_CHAT_GUARD_MESSAGES.serviceClosed)
        if (entryRevision !== sessionRevision) return makeGuardError('ACCOUNT_SWITCHED', NATIVE_CHAT_GUARD_MESSAGES.oldRevisionBlocked)
      }

      const optionsResult = await fetchNormalizedOptions({
        projectFolder,
        ...(input.modelId ? { modelId: input.modelId } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      })
      if (!optionsResult.ok) return optionsResult
      if (closed) return makeGuardError('PROVIDER_UNAVAILABLE', NATIVE_CHAT_GUARD_MESSAGES.serviceClosed)
      if (entryRevision !== sessionRevision) return makeGuardError('ACCOUNT_SWITCHED', NATIVE_CHAT_GUARD_MESSAGES.oldRevisionBlocked)

      const racedExisting = requestedSessionId ? activeSessions.get(requestedSessionId) : undefined
      if (racedExisting && racedExisting.revision === sessionRevision) {
        if (racedExisting.projectFolder !== projectFolder) {
          return failInvalidInput(
            'native-chat.open-session.folder-mismatch',
            'openOrResumeSession projectFolder differs from active session',
            { nativeSessionId: requestedSessionId },
          )
        }
        return { ok: true, data: toSessionHandle(racedExisting, true) }
      }

      const hasStoredMode = Object.prototype.hasOwnProperty.call(input, 'storedPermissionMode')
      const resolved = resolveExecutionOptions(optionsResult.data, {
        requestedModelId: input.modelId,
        requestedEffort: input.reasoningEffort,
        explicitPermissionMode: input.permissionMode,
        storedPermissionMode: hasStoredMode ? input.storedPermissionMode : undefined,
        sessionPermissionMode: undefined,
        requestedInteractionMode: input.interactionMode,
        defaultInteractionMode: null,
      })
      if (!resolved.ok) return resolved.error

      try {
        const handle = await adapter.openOrResumeSession({
          projectFolder,
          modelId: resolved.value.modelId,
          reasoningEffort: resolved.value.reasoningEffort,
          permissionMode: resolved.value.permissionMode,
          interactionMode: resolved.value.interactionMode,
          ...(requestedSessionId ? { nativeSessionId: requestedSessionId } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        })
        const cleanupSessionId = typeof handle?.nativeSessionId === 'string' && handle.nativeSessionId.trim() ? handle.nativeSessionId.trim() : undefined
        if (closed || entryRevision !== sessionRevision) {
          if (cleanupSessionId) {
            await closeWithTimeout({ nativeSessionId: cleanupSessionId, timeoutMs: normalizeTimeoutMs(input.timeoutMs, defaultCloseTimeoutMs), reason: closed ? 'shutdown' : 'account-switched' }).catch(() => undefined)
          }
          return closed
            ? makeGuardError('PROVIDER_UNAVAILABLE', NATIVE_CHAT_GUARD_MESSAGES.serviceClosed)
            : makeGuardError('ACCOUNT_SWITCHED', NATIVE_CHAT_GUARD_MESSAGES.oldRevisionBlocked)
        }
        if (!cleanupSessionId) {
          logUpstreamFailure('native-chat.open-session.missing-id', new Error('openOrResumeSession returned empty nativeSessionId'))
          return makeGuardError('PROVIDER_RESPONSE_FAILED', NATIVE_CHAT_GUARD_MESSAGES.missingUpstreamSessionId)
        }
        if (handle.permissionMode !== undefined && handle.permissionMode !== resolved.value.permissionMode) {
          logUpstreamFailure(
            'native-chat.open-session.permission-mismatch',
            new Error(`openOrResumeSession permissionMode mismatch: expected ${resolved.value.permissionMode}, got ${handle.permissionMode}`),
            { nativeSessionId: cleanupSessionId },
          )
          await closeWithTimeout({ nativeSessionId: cleanupSessionId, timeoutMs: normalizeTimeoutMs(input.timeoutMs, defaultCloseTimeoutMs), reason: 'close' }).catch(() => undefined)
          return makeGuardError('PERMISSION_MODE_UNSUPPORTED', NATIVE_CHAT_GUARD_MESSAGES.mismatchedUpstreamPermission)
        }

        const previous = activeSessions.get(cleanupSessionId)
        if (previous) {
          activeSessions.delete(cleanupSessionId)
          retireSessionState(previous, 'closed')
        }
        retiredSessionReasons.delete(cleanupSessionId)
        const sessionState: ActiveSessionState = {
          nativeSessionId: cleanupSessionId,
          sessionEpoch: ++sessionEpochCounter,
          revision: entryRevision,
          projectFolder,
          modelId: handle.modelId !== undefined ? handle.modelId : resolved.value.modelId,
          reasoningEffort: handle.reasoningEffort !== undefined ? handle.reasoningEffort : resolved.value.reasoningEffort,
          permissionMode: resolved.value.permissionMode,
          interactionMode: handle.interactionMode !== undefined ? handle.interactionMode : resolved.value.interactionMode,
          pendingFallbackPermissionFrom: resolved.value.fellBackPermissionFrom,
          acceptingEvents: true,
          stopSequence: 0,
          turn: { kind: 'idle' },
          streamBuffers: createStreamBuffers(),
          sessionSensitiveValues: new Set(),
        }
        activeSessions.set(cleanupSessionId, sessionState)
        return { ok: true, data: toSessionHandle(sessionState, Boolean(handle.resumed)) }
      } catch (error) {
        return toErrorResult(error, undefined, 'native-chat.open-session.failed')
      }
    })()

    const pendingEntry: InFlightOpenEntry = {
      revision: entryRevision,
      projectFolder,
      promise: openPromise,
    }
    if (requestedSessionId) {
      inFlightOpens.set(requestedSessionId, pendingEntry)
    }
    try {
      return await openPromise
    } finally {
      if (requestedSessionId && inFlightOpens.get(requestedSessionId) === pendingEntry) {
        inFlightOpens.delete(requestedSessionId)
      }
    }
  }

  function resolveDuplicateRequest(
    existing: ExecutedRequestEntry,
    nativeSessionId: string,
  ): Promise<NativeChatResult<NativeChatSendMessageResult>> {
    if (existing.revision !== sessionRevision) {
      return Promise.resolve(makeGuardError('ACCOUNT_SWITCHED', NATIVE_CHAT_GUARD_MESSAGES.staleRequestAcrossAccount))
    }
    if (existing.nativeSessionId !== nativeSessionId) {
      return Promise.resolve(
        failInvalidInput('native-chat.invalid-input', 'sendMessage reused requestId across different session', {
          nativeSessionId,
        }),
      )
    }
    if (existing.status === 'in-flight') {
      return existing.promise.then((res) => (res.ok ? { ok: true, data: { ...res.data, deduplicated: true } } : res))
    }
    return Promise.resolve(existing.result.ok ? { ok: true, data: { ...existing.result.data, deduplicated: true } } : existing.result)
  }

  async function sendMessage(input: NativeChatSendMessageInput): Promise<NativeChatResult<NativeChatSendMessageResult>> {
    if (!input || typeof input !== 'object') {
      return failInvalidInput('native-chat.invalid-input', 'sendMessage received non-object input')
    }
    const requestId = typeof input.requestId === 'string' ? input.requestId.trim() : ''
    if (!requestId) {
      return failInvalidInput('native-chat.invalid-input', 'sendMessage received empty requestId')
    }
    if (closed) return makeGuardError('PROVIDER_UNAVAILABLE', NATIVE_CHAT_GUARD_MESSAGES.serviceClosed)
    const nativeSessionId = typeof input.nativeSessionId === 'string' ? input.nativeSessionId.trim() : ''
    if (!nativeSessionId) {
      return failInvalidInput('native-chat.invalid-input', 'sendMessage received empty nativeSessionId')
    }
    if (typeof input.text !== 'string') {
      return failInvalidInput('native-chat.invalid-input', 'sendMessage received non-string text', { nativeSessionId })
    }

    const session = activeSessions.get(nativeSessionId)
    if (!session) {
      return retiredSessionReasons.get(nativeSessionId) === 'account-switched'
        ? makeGuardError('ACCOUNT_SWITCHED', NATIVE_CHAT_GUARD_MESSAGES.staleRequestAcrossAccount)
        : makeGuardError('CONVERSATION_NOT_FOUND', NATIVE_CHAT_GUARD_MESSAGES.conversationNotFound)
    }
    const existingBefore = executedRequests.get(requestId)
    if (existingBefore) return await resolveDuplicateRequest(existingBefore, nativeSessionId)
    if (terminatedRequestKeys.has(scopeKey(session.sessionEpoch, requestId))) {
      return makeGuardError('TURN_NOT_RUNNING', NATIVE_CHAT_GUARD_MESSAGES.stoppedBeforeUpstream)
    }
    const busyBefore = rejectIfSessionBusy(session, requestId, nativeSessionId)
    if (busyBefore) return busyBefore

    const entryRevision = sessionRevision
    const entryStopSeq = session.stopSequence
    const optionsResult = await fetchNormalizedOptions({
      projectFolder: session.projectFolder,
      ...(input.modelId !== undefined ? { modelId: input.modelId } : session.modelId ? { modelId: session.modelId } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    })
    if (!optionsResult.ok) return optionsResult
    if (closed) return makeGuardError('PROVIDER_UNAVAILABLE', NATIVE_CHAT_GUARD_MESSAGES.serviceClosed)
    if (entryRevision !== sessionRevision || activeSessions.get(nativeSessionId) !== session) {
      return makeGuardError('ACCOUNT_SWITCHED', NATIVE_CHAT_GUARD_MESSAGES.staleRequestAcrossAccount)
    }
    const existingAfter = executedRequests.get(requestId)
    if (existingAfter) return await resolveDuplicateRequest(existingAfter, nativeSessionId)
    if (session.stopSequence !== entryStopSeq || terminatedRequestKeys.has(scopeKey(session.sessionEpoch, requestId))) {
      terminatedRequestKeys.add(scopeKey(session.sessionEpoch, requestId))
      return makeGuardError('TURN_NOT_RUNNING', NATIVE_CHAT_GUARD_MESSAGES.stoppedBeforeUpstream)
    }
    const busyAfter = rejectIfSessionBusy(session, requestId, nativeSessionId)
    if (busyAfter) return busyAfter

    const hasStoredMode = Object.prototype.hasOwnProperty.call(input, 'storedPermissionMode')
    const resolved = resolveExecutionOptions(optionsResult.data, {
      requestedModelId: input.modelId !== undefined ? input.modelId : session.modelId,
      requestedEffort: input.reasoningEffort !== undefined ? input.reasoningEffort : session.reasoningEffort,
      explicitPermissionMode: input.permissionMode,
      storedPermissionMode: hasStoredMode ? input.storedPermissionMode : session.permissionMode,
      sessionPermissionMode: session.permissionMode,
      requestedInteractionMode: input.interactionMode,
      defaultInteractionMode: session.interactionMode,
      hasImageAttachment: Boolean(input.attachments?.some((item) => item.kind === 'image')),
    })
    if (!resolved.ok) return resolved.error

    const execOpts = resolved.value
    const requestedPermissionFallback =
      execOpts.fellBackPermissionFrom ?? (input.permissionMode == null && !hasStoredMode ? session.pendingFallbackPermissionFrom : null)

    session.turn = { kind: 'sending', requestId, expectedPermissionMode: execOpts.permissionMode }
    const executionPromise: Promise<NativeChatResult<NativeChatSendMessageResult>> = (async () => {
      try {
        const result = await adapter.sendMessage({
          requestId,
          nativeSessionId,
          text: input.text,
          ...(input.turnId ? { turnId: input.turnId } : {}),
          modelId: execOpts.modelId,
          reasoningEffort: execOpts.reasoningEffort,
          permissionMode: execOpts.permissionMode,
          interactionMode: execOpts.interactionMode,
          ...(input.attachments ? { attachments: input.attachments } : {}),
          ...(input.skillIds ? { skillIds: input.skillIds } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        })

        const mismatch = session.permissionMismatch
        if (mismatch && (!mismatch.requestId || mismatch.requestId === requestId)) {
          await mismatch.cleanupPromise
          recordExecutedRequest(requestId, { status: 'settled', revision: entryRevision, nativeSessionId, result: mismatch.error })
          return mismatch.error
        }

        const wasSwitched = entryRevision !== sessionRevision
        const wasStoppedOrClosed = closed || wasSwitched || activeSessions.get(nativeSessionId) !== session || session.stopSequence !== entryStopSeq
        if (wasStoppedOrClosed) {
          if (result.turnId) terminatedTurnKeys.add(scopeKey(session.sessionEpoch, result.turnId))
          terminatedRequestKeys.add(scopeKey(session.sessionEpoch, requestId))
          const currentTurn: SessionTurnPhase = session.turn
          const canUseTurnStop = (): boolean => {
            const latestTurn: SessionTurnPhase = session.turn
            return activeSessions.get(nativeSessionId) === session
              && (latestTurn.kind === 'idle' || latestTurn.requestId === requestId)
          }
          const stopReason = wasSwitched ? 'account-switched' : closed ? 'shutdown' : 'stopped-mid-send'
          const stopInput = {
            ...(result.turnId ? { turnId: result.turnId } : {}),
            requestId,
            reason: stopReason,
            ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          }
          const needsUpstreamStop = result.accepted !== false || Boolean(result.turnId)

          if (canUseTurnStop()) {
            if (currentTurn.kind !== 'idle' && currentTurn.kind !== 'stopping' && currentTurn.requestId === requestId) {
              session.turn = { kind: 'idle' }
            }
            if (needsUpstreamStop) {
              if (currentTurn.kind === 'stopping') {
                const pendingStop = await currentTurn.stopPromise.catch(() => undefined)
                if (
                  result.turnId
                  && (!pendingStop || (pendingStop.ok && !pendingStop.data.forced && pendingStop.data.stoppedTurnId !== result.turnId))
                ) {
                  await (canUseTurnStop()
                    ? runSessionTurnStop(session, stopInput)
                    : stopSessionTurnUpstream(session, stopInput)
                  ).catch(() => undefined)
                }
              } else {
                await runSessionTurnStop(session, stopInput).catch(() => undefined)
              }
            }
          } else if (needsUpstreamStop) {
            // 当前会话已注销或已归属后续其他请求：严禁扰动当前会话轮次与流式状态，仅直连停掉该过期请求/turnId。
            await stopSessionTurnUpstream(session, stopInput).catch(() => undefined)
          }
          const stoppedResult: NativeChatResult<NativeChatSendMessageResult> = {
            ok: true,
            data: {
              accepted: false,
              reason: 'stopped',
              code: wasSwitched ? 'ACCOUNT_SWITCHED' : 'TURN_NOT_RUNNING',
              requestId: result.requestId || requestId,
              nativeSessionId: result.nativeSessionId || nativeSessionId,
              ...(result.turnId ? { turnId: result.turnId } : {}),
              customerMessage: wasSwitched ? NATIVE_CHAT_GUARD_MESSAGES.staleRequestAcrossAccount : NATIVE_CHAT_GUARD_MESSAGES.stoppedDuringSend,
            },
          }
          recordExecutedRequest(requestId, { status: 'settled', revision: entryRevision, nativeSessionId, result: stoppedResult })
          return stoppedResult
        }

        if (result.accepted === false) {
          session.acceptingEvents = false
          clearStreamBuffers(session.streamBuffers)
          if (result.turnId) terminatedTurnKeys.add(scopeKey(session.sessionEpoch, result.turnId))
          terminatedRequestKeys.add(scopeKey(session.sessionEpoch, requestId))
          if (session.turn.kind !== 'idle' && session.turn.kind !== 'stopping' && session.turn.requestId === requestId) {
            if (session.turn.kind === 'running' && session.turn.turnId) {
              terminatedTurnKeys.add(scopeKey(session.sessionEpoch, session.turn.turnId))
            }
            session.turn = { kind: 'idle' }
          }
          logUpstreamFailure('native-chat.send-message.rejected', new Error('adapter.sendMessage returned accepted: false'), {
            nativeSessionId,
            requestId,
          }, session)
          const rejectedResult = makeGuardError('PROVIDER_RESPONSE_FAILED', NATIVE_CHAT_CUSTOMER_MESSAGES.PROVIDER_RESPONSE_FAILED, session)
          recordExecutedRequest(requestId, { status: 'settled', revision: entryRevision, nativeSessionId, result: rejectedResult })
          return rejectedResult
        }

        session.modelId = execOpts.modelId
        session.reasoningEffort = execOpts.reasoningEffort
        session.permissionMode = execOpts.permissionMode
        session.interactionMode = execOpts.interactionMode
        session.pendingFallbackPermissionFrom = null

        const alreadyEndedByEvent =
          (Boolean(result.turnId) && terminatedTurnKeys.has(scopeKey(session.sessionEpoch, result.turnId)))
          || terminatedRequestKeys.has(scopeKey(session.sessionEpoch, requestId))
          || session.turn.kind === 'idle'
          || session.turn.kind === 'stopping'
        if (!alreadyEndedByEvent) {
          session.acceptingEvents = true
          session.turn = {
            kind: 'running',
            requestId,
            turnId: result.turnId || null,
            expectedPermissionMode: execOpts.permissionMode,
          }
        }

        const settled: NativeChatResult<NativeChatSendMessageResult> = {
          ok: true,
          data: {
            accepted: true,
            requestId: result.requestId || requestId,
            nativeSessionId: result.nativeSessionId || nativeSessionId,
            turnId: result.turnId,
            modelId: execOpts.modelId,
            reasoningEffort: execOpts.reasoningEffort,
            permissionMode: execOpts.permissionMode,
            interactionMode: execOpts.interactionMode,
            ...(requestedPermissionFallback !== null ? { requestedPermissionMode: requestedPermissionFallback } : {}),
          },
        }
        recordExecutedRequest(requestId, { status: 'settled', revision: entryRevision, nativeSessionId, result: settled })
        return settled
      } catch (error) {
        const mismatch = session.permissionMismatch
        if (mismatch && (!mismatch.requestId || mismatch.requestId === requestId)) {
          await mismatch.cleanupPromise
          recordExecutedRequest(requestId, { status: 'settled', revision: entryRevision, nativeSessionId, result: mismatch.error })
          return mismatch.error
        }

        const failed = toErrorResult(error, undefined, 'native-chat.send-message.failed', [], session)
        const wasSwitched = entryRevision !== sessionRevision
        const sessionRetired = closed || wasSwitched || activeSessions.get(nativeSessionId) !== session
        const wasStoppedBeforeCatch = session.stopSequence !== entryStopSeq

        const catchTurn: SessionTurnPhase = session.turn
        if (catchTurn.kind === 'stopping') {
          if (catchTurn.requestId === null || catchTurn.requestId === requestId) {
            await catchTurn.stopPromise.catch(() => undefined)
            const postStopMismatch = session.permissionMismatch
            if (postStopMismatch && postStopMismatch.requestId === requestId) {
              await postStopMismatch.cleanupPromise
              recordExecutedRequest(requestId, { status: 'settled', revision: entryRevision, nativeSessionId, result: postStopMismatch.error })
              return postStopMismatch.error
            }
          }
        } else if (!wasStoppedBeforeCatch && !sessionRetired) {
          if (
            catchTurn.kind === 'sending'
            && catchTurn.requestId === requestId
            && UNSENT_SEND_FAILURE_CODES.has(failed.error.code)
          ) {
            terminatedRequestKeys.add(scopeKey(session.sessionEpoch, requestId))
            session.turn = { kind: 'idle' }
          } else if (
            (catchTurn.kind === 'sending' || catchTurn.kind === 'running')
            && catchTurn.requestId === requestId
          ) {
            const turnIdToStop = catchTurn.kind === 'running' ? catchTurn.turnId : null
            await runSessionTurnStop(session, {
              ...(turnIdToStop ? { turnId: turnIdToStop } : {}),
              requestId,
              reason: 'send-failed',
              ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
            }).catch(() => undefined)
          }
        }
        recordExecutedRequest(requestId, { status: 'settled', revision: entryRevision, nativeSessionId, result: failed })
        return failed
      }
    })()

    recordExecutedRequest(requestId, { status: 'in-flight', revision: entryRevision, nativeSessionId, promise: executionPromise })
    return await executionPromise
  }

  function stopTurn(input: NativeChatStopTurnInput): Promise<NativeChatResult<NativeChatStopTurnResult>> {
    if (!input || typeof input !== 'object') {
      return Promise.resolve(failInvalidInput('native-chat.invalid-input', 'stopTurn received non-object input'))
    }
    const nativeSessionId = typeof input.nativeSessionId === 'string' ? input.nativeSessionId.trim() : ''
    if (!nativeSessionId) {
      return Promise.resolve(failInvalidInput('native-chat.invalid-input', 'stopTurn received empty nativeSessionId'))
    }

    const session = activeSessions.get(nativeSessionId)
    if (!session) {
      if (retiredSessionReasons.get(nativeSessionId) === 'account-switched') {
        return Promise.resolve(makeGuardError('ACCOUNT_SWITCHED', NATIVE_CHAT_GUARD_MESSAGES.staleRequestAcrossAccount))
      }
      if (closed || retiredSessionReasons.get(nativeSessionId) === 'closed') {
        return Promise.resolve(makeGuardError('TURN_NOT_RUNNING', NATIVE_CHAT_GUARD_MESSAGES.turnNotRunning))
      }
      return Promise.resolve(makeGuardError('CONVERSATION_NOT_FOUND', NATIVE_CHAT_GUARD_MESSAGES.conversationNotFound))
    }

    if (session.turn.kind === 'stopping') {
      const stoppingTurn = session.turn
      const matchesStopping =
        (!input.turnId || (stoppingTurn.turnId !== null && input.turnId === stoppingTurn.turnId))
        && (!input.requestId || (stoppingTurn.requestId !== null && input.requestId === stoppingTurn.requestId))
      if (matchesStopping) {
        return stoppingTurn.stopPromise
      }
      if (input.turnId) terminatedTurnKeys.add(scopeKey(session.sessionEpoch, input.turnId))
      if (input.requestId) terminatedRequestKeys.add(scopeKey(session.sessionEpoch, input.requestId))
      return stopSessionTurnUpstream(session, {
        ...(input.turnId ? { turnId: input.turnId } : {}),
        ...(input.requestId ? { requestId: input.requestId } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      })
    }

    const activeTurnId = session.turn.kind === 'running' ? session.turn.turnId : null
    const activeRequestId = session.turn.kind !== 'idle' ? session.turn.requestId : null
    const targetsActiveTurn =
      (!input.turnId || (activeTurnId !== null && input.turnId === activeTurnId))
      && (!input.requestId || activeRequestId === null || input.requestId === activeRequestId)
    const targetTurnId = input.turnId ?? (targetsActiveTurn ? activeTurnId : null) ?? undefined
    const targetRequestId = input.requestId ?? (targetsActiveTurn ? activeRequestId : null) ?? undefined

    if (targetTurnId) terminatedTurnKeys.add(scopeKey(session.sessionEpoch, targetTurnId))
    if (targetRequestId) terminatedRequestKeys.add(scopeKey(session.sessionEpoch, targetRequestId))

    if (targetsActiveTurn) {
      return runSessionTurnStop(session, {
        ...(targetTurnId ? { turnId: targetTurnId } : {}),
        ...(targetRequestId ? { requestId: targetRequestId } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      })
    }

    return stopSessionTurnUpstream(session, {
      ...(targetTurnId ? { turnId: targetTurnId } : {}),
      ...(targetRequestId ? { requestId: targetRequestId } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    })
  }

  async function respondApproval(input: NativeChatRespondApprovalInput): Promise<NativeChatResult<NativeChatRespondApprovalResult>> {
    if (!input || typeof input !== 'object') {
      return failInvalidInput('native-chat.invalid-input', 'respondApproval received non-object input')
    }
    const nativeSessionId = typeof input.nativeSessionId === 'string' ? input.nativeSessionId.trim() : ''
    const approvalId = typeof input.approvalId === 'string' ? input.approvalId.trim() : ''
    if (!nativeSessionId || !approvalId) {
      return failInvalidInput('native-chat.invalid-input', 'respondApproval received empty nativeSessionId or approvalId')
    }
    if ((input.decision as string) === 'allow-always') {
      return makeGuardError('PERMISSION_MODE_UNSUPPORTED', NATIVE_CHAT_GUARD_MESSAGES.allowAlwaysUnsupported)
    }
    if (input.decision !== 'allow-once' && input.decision !== 'deny') {
      return failInvalidInput('native-chat.invalid-input', 'respondApproval received invalid decision', { nativeSessionId })
    }
    if (closed) return makeGuardError('INTERACTIVE_REQUEST_EXPIRED', NATIVE_CHAT_GUARD_MESSAGES.approvalExpired)

    const session = activeSessions.get(nativeSessionId)
    if (!session) {
      return retiredSessionReasons.get(nativeSessionId) === 'account-switched'
        ? makeGuardError('ACCOUNT_SWITCHED', NATIVE_CHAT_GUARD_MESSAGES.staleRequestAcrossAccount)
        : makeGuardError('INTERACTIVE_REQUEST_EXPIRED', NATIVE_CHAT_GUARD_MESSAGES.approvalExpired)
    }

    const key = scopeKey(session.sessionEpoch, approvalId)
    if (resolvedApprovalKeys.has(key) || inFlightApprovalKeys.has(key)) {
      return makeGuardError('INTERACTIVE_REQUEST_EXPIRED', NATIVE_CHAT_GUARD_MESSAGES.approvalExpired)
    }
    const recorded = pendingApprovals.get(key)
    if (!recorded) return makeGuardError('INTERACTIVE_REQUEST_EXPIRED', NATIVE_CHAT_GUARD_MESSAGES.approvalExpired)
    if (recorded.revision !== sessionRevision || recorded.sessionEpoch !== session.sessionEpoch) {
      return makeGuardError('ACCOUNT_SWITCHED', NATIVE_CHAT_GUARD_MESSAGES.staleRequestAcrossAccount)
    }
    if (
      session.turn.kind === 'idle'
      || session.turn.kind === 'stopping'
      || (recorded.requestId && recorded.requestId !== session.turn.requestId)
      || (session.turn.kind === 'running' && session.turn.turnId && recorded.turnId && recorded.turnId !== session.turn.turnId)
      || (recorded.turnId && terminatedTurnKeys.has(scopeKey(session.sessionEpoch, recorded.turnId)))
      || (recorded.requestId && terminatedRequestKeys.has(scopeKey(session.sessionEpoch, recorded.requestId)))
    ) {
      return makeGuardError('INTERACTIVE_REQUEST_EXPIRED', NATIVE_CHAT_GUARD_MESSAGES.approvalExpired)
    }
    if (!recorded.allowedDecisions.includes(input.decision)) {
      return makeGuardError('PERMISSION_MODE_UNSUPPORTED', NATIVE_CHAT_GUARD_MESSAGES.disallowedApprovalDecision)
    }

    inFlightApprovalKeys.add(key)
    try {
      const result = await adapter.respondApproval({
        nativeSessionId,
        approvalId,
        decision: input.decision,
        ...(input.turnId ? { turnId: input.turnId } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      })
      pendingApprovals.delete(key)
      resolvedApprovalKeys.add(key)
      return { ok: true, data: result }
    } catch (error) {
      return toErrorResult(error, undefined, 'native-chat.respond-approval.failed', [], session)
    } finally {
      inFlightApprovalKeys.delete(key)
    }
  }

  function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const proto = Object.getPrototypeOf(value)
    return proto === Object.prototype || proto === null
  }

  function setOwnProperty<T>(target: Record<string, T>, prop: string, value: T): void {
    Object.defineProperty(target, prop, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }

  async function respondQuestion(input: NativeChatRespondQuestionInput): Promise<NativeChatResult<NativeChatRespondQuestionResult>> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return failInvalidInput('native-chat.invalid-input', 'respondQuestion received non-object input')
    }
    const nativeSessionId = typeof input.nativeSessionId === 'string' ? input.nativeSessionId.trim() : ''
    const questionId = typeof input.questionId === 'string' ? input.questionId.trim() : ''
    if (!nativeSessionId || !questionId) {
      return failInvalidInput('native-chat.invalid-input', 'respondQuestion received empty nativeSessionId or questionId')
    }
    if (input.unanswered !== undefined && typeof input.unanswered !== 'boolean') {
      return failInvalidInput('native-chat.invalid-input', 'respondQuestion received non-boolean unanswered', { nativeSessionId })
    }
    if (input.answers !== undefined && !isPlainRecord(input.answers)) {
      return failInvalidInput('native-chat.invalid-input', 'respondQuestion received invalid answers map', { nativeSessionId })
    }
    if (input.freeTextAnswers !== undefined && !isPlainRecord(input.freeTextAnswers)) {
      return failInvalidInput('native-chat.invalid-input', 'respondQuestion received invalid freeTextAnswers map', { nativeSessionId })
    }
    if (closed) return makeGuardError('INTERACTIVE_REQUEST_EXPIRED', NATIVE_CHAT_GUARD_MESSAGES.questionExpired)

    const session = activeSessions.get(nativeSessionId)
    if (!session) {
      return retiredSessionReasons.get(nativeSessionId) === 'account-switched'
        ? makeGuardError('ACCOUNT_SWITCHED', NATIVE_CHAT_GUARD_MESSAGES.staleRequestAcrossAccount)
        : makeGuardError('INTERACTIVE_REQUEST_EXPIRED', NATIVE_CHAT_GUARD_MESSAGES.questionExpired)
    }

    const key = scopeKey(session.sessionEpoch, questionId)
    if (resolvedQuestionKeys.has(key) || inFlightQuestionKeys.has(key)) {
      return makeGuardError('INTERACTIVE_REQUEST_EXPIRED', NATIVE_CHAT_GUARD_MESSAGES.questionExpired, session)
    }
    const recorded = pendingQuestions.get(key)
    if (!recorded) return makeGuardError('INTERACTIVE_REQUEST_EXPIRED', NATIVE_CHAT_GUARD_MESSAGES.questionExpired, session)
    if (recorded.revision !== sessionRevision || recorded.sessionEpoch !== session.sessionEpoch) {
      return makeGuardError('ACCOUNT_SWITCHED', NATIVE_CHAT_GUARD_MESSAGES.staleRequestAcrossAccount, session)
    }
    if (
      session.turn.kind === 'idle'
      || session.turn.kind === 'stopping'
      || (recorded.requestId && recorded.requestId !== session.turn.requestId)
      || (session.turn.kind === 'running' && session.turn.turnId && recorded.turnId && recorded.turnId !== session.turn.turnId)
      || (recorded.turnId && terminatedTurnKeys.has(scopeKey(session.sessionEpoch, recorded.turnId)))
      || (recorded.requestId && terminatedRequestKeys.has(scopeKey(session.sessionEpoch, recorded.requestId)))
    ) {
      return makeGuardError('INTERACTIVE_REQUEST_EXPIRED', NATIVE_CHAT_GUARD_MESSAGES.questionExpired, session)
    }

    const unanswered = input.unanswered === true
    const rawAnswers = input.answers ?? {}
    const rawFreeText = input.freeTextAnswers ?? {}
    const extraSecrets: string[] = []
    const adapterAnswers: Record<string, readonly string[]> = {}
    const sanitizedFreeText: Record<string, string> = {}

    if (unanswered) {
      for (const val of Object.values(rawAnswers)) {
        if (!Array.isArray(val) || val.length > 0) {
          return failInvalidInput('native-chat.invalid-input', 'respondQuestion unanswered received non-empty answers', { nativeSessionId }, session)
        }
      }
      for (const text of Object.values(rawFreeText)) {
        if (typeof text !== 'string' || text.length > 0) {
          return failInvalidInput('native-chat.invalid-input', 'respondQuestion unanswered received non-empty freeTextAnswers', { nativeSessionId }, session)
        }
      }
      if (recorded.questions.some((question) => question.required === true)) {
        return makeGuardError('INVALID_INPUT', NATIVE_CHAT_GUARD_MESSAGES.questionAnswerRequired, session)
      }
    } else {
      const questionMap = new Map(recorded.questions.map((item) => [item.id, item]))
      const answerMap = new Map<string, readonly string[]>()
      const freeTextMap = new Map<string, string>()

      for (const [id, selection] of Object.entries(rawAnswers)) {
        if (!questionMap.has(id) || !Array.isArray(selection) || selection.some((v) => typeof v !== 'string')) {
          return failInvalidInput('native-chat.invalid-input', 'respondQuestion received unknown questionId or invalid choice array', { nativeSessionId }, session)
        }
        answerMap.set(id, selection)
      }
      for (const [id, text] of Object.entries(rawFreeText)) {
        if (!questionMap.has(id) || typeof text !== 'string') {
          return failInvalidInput('native-chat.invalid-input', 'respondQuestion received unknown questionId or invalid freeText value', { nativeSessionId }, session)
        }
        freeTextMap.set(id, text)
      }

      for (let qIdx = 0; qIdx < recorded.questions.length; qIdx += 1) {
        const question = recorded.questions[qIdx]!
        const rawLabelsForQuestion = recorded.rawOptionLabels[qIdx] ?? []
        const sanitizedToRawLabel = new Map<string, string>()
        for (let optIdx = 0; optIdx < question.options.length; optIdx += 1) {
          const sanitizedOpt = question.options[optIdx]!
          sanitizedToRawLabel.set(sanitizedOpt.label, rawLabelsForQuestion[optIdx] ?? sanitizedOpt.label)
        }

        const selection = answerMap.get(question.id) ?? []
        if (!question.multiSelect && selection.length > 1) {
          return makeGuardError('INVALID_INPUT', NATIVE_CHAT_GUARD_MESSAGES.questionSingleSelectOnly, session)
        }
        const seen = new Set<string>()
        const restoredSelection: string[] = []
        for (const choice of selection) {
          const rawLabel = sanitizedToRawLabel.get(choice)
          if (rawLabel === undefined || seen.has(choice)) {
            return makeGuardError('INVALID_INPUT', NATIVE_CHAT_GUARD_MESSAGES.questionInvalidChoice, session)
          }
          seen.add(choice)
          restoredSelection.push(rawLabel)
        }

        const freeText = freeTextMap.get(question.id)
        if (freeText !== undefined && freeText.length > 0) {
          if (!question.allowFreeText) {
            return makeGuardError('INVALID_INPUT', NATIVE_CHAT_GUARD_MESSAGES.questionFreeTextUnsupported, session)
          }
          if (freeText.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength) {
            return makeGuardError('INVALID_INPUT', NATIVE_CHAT_GUARD_MESSAGES.questionFreeTextTooLong, session)
          }
        }

        const hasFreeText = typeof freeText === 'string' && freeText.trim().length > 0
        if (!question.multiSelect && restoredSelection.length > 0 && hasFreeText) {
          return makeGuardError('INVALID_INPUT', NATIVE_CHAT_GUARD_MESSAGES.questionSingleSelectExclusive, session)
        }
        if (question.required && restoredSelection.length === 0 && !hasFreeText) {
          return makeGuardError('INVALID_INPUT', NATIVE_CHAT_GUARD_MESSAGES.questionAnswerRequired, session)
        }

        if (restoredSelection.length > 0) {
          setOwnProperty(adapterAnswers, question.id, restoredSelection)
        }
        if (typeof freeText === 'string' && hasFreeText) {
          if (question.secretInput) {
            extraSecrets.push(freeText)
            const trimmed = freeText.trim()
            if (trimmed) extraSecrets.push(trimmed)
          }
          setOwnProperty(sanitizedFreeText, question.id, freeText)
        }
      }
    }

    for (const secret of extraSecrets) {
      if (secret.length >= 3) {
        session.sessionSensitiveValues.add(secret)
      }
    }

    const hasAnyAnswer = Object.keys(adapterAnswers).length > 0 || Object.keys(sanitizedFreeText).length > 0
    const effectiveUnanswered = unanswered || !hasAnyAnswer

    inFlightQuestionKeys.add(key)
    try {
      const result = await adapter.respondQuestion({
        nativeSessionId,
        questionId,
        ...(input.turnId ? { turnId: input.turnId } : recorded.turnId ? { turnId: recorded.turnId } : {}),
        answers: effectiveUnanswered ? {} : adapterAnswers,
        ...(!effectiveUnanswered && Object.keys(sanitizedFreeText).length > 0 ? { freeTextAnswers: sanitizedFreeText } : {}),
        ...(effectiveUnanswered ? { unanswered: true } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      })
      pendingQuestions.delete(key)
      resolvedQuestionKeys.add(key)
      return {
        ok: true,
        data: {
          questionId: result.questionId || questionId,
          accepted: result.accepted,
          unanswered: effectiveUnanswered ? true : Boolean(result.unanswered),
        },
      }
    } catch (error) {
      return toErrorResult(error, undefined, 'native-chat.respond-question.failed', extraSecrets, session)
    } finally {
      inFlightQuestionKeys.delete(key)
    }
  }

  async function close(closeOptions?: NativeChatCloseOptions): Promise<NativeChatResult<NativeChatCloseResult>> {
    const targetSessionId = typeof closeOptions?.nativeSessionId === 'string' && closeOptions.nativeSessionId.trim()
      ? closeOptions.nativeSessionId.trim()
      : undefined
    const timeoutMs = normalizeTimeoutMs(closeOptions?.timeoutMs, defaultCloseTimeoutMs)
    const normalizedCloseOptions: NativeChatCloseOptions = {
      ...(targetSessionId ? { nativeSessionId: targetSessionId } : {}),
      timeoutMs,
      ...(closeOptions?.reason ? { reason: closeOptions.reason } : {}),
    }

    if (targetSessionId) {
      const retireReason = closeOptions?.reason === 'account-switched' ? 'account-switched' : 'closed'
      const session = activeSessions.get(targetSessionId)
      if (session) {
        activeSessions.delete(targetSessionId)
        retireSessionState(session, retireReason, { keepSensitiveValues: true })
      } else if (!(retiredSessionReasons.get(targetSessionId) === 'account-switched' && retireReason === 'closed')) {
        retiredSessionReasons.set(targetSessionId, retireReason)
      }
      try {
        return await closeWithTimeout(normalizedCloseOptions, session)
      } finally {
        session?.sessionSensitiveValues.clear()
      }
    }

    if (closed && !inFlightFullClose && lastCloseSucceeded) {
      return { ok: true, data: { closed: true, forced: false, timedOut: false } }
    }
    if (inFlightFullClose) return await inFlightFullClose

    const retiredSessions = !closed ? [...activeSessions.values()] : []
    const activeSnapshotIds = retiredSessions.map((entry) => entry.nativeSessionId)
    if (!closed) {
      closed = true
      invalidateOptionsCache()
      inFlightOpens.clear()
      for (const session of retiredSessions) {
        retireSessionState(session, closeOptions?.reason === 'account-switched' ? 'account-switched' : 'closed', { keepSensitiveValues: true })
      }
      activeSessions.clear()
      pendingApprovals.clear()
      pendingQuestions.clear()
      unsubscribeUpstream()
    }

    const runClose = closeWithTimeout(normalizedCloseOptions, retiredSessions).then((res) => {
      lastCloseSucceeded = res.ok && res.data.closed
      if (lastCloseSucceeded) {
        unclosedSessionIds.clear()
      } else {
        for (const id of activeSnapshotIds) {
          unclosedSessionIds.add(id)
        }
      }
      return res
    }).finally(() => {
      for (const session of retiredSessions) {
        session.sessionSensitiveValues.clear()
      }
    })
    inFlightFullClose = runClose.finally(() => {
      inFlightFullClose = null
    })
    return await inFlightFullClose
  }

  async function shutdown(shutdownOptions?: Omit<NativeChatCloseOptions, 'reason'>): Promise<NativeChatResult<NativeChatCloseResult>> {
    return await close({ ...shutdownOptions, reason: 'shutdown' })
  }

  async function notifySessionRevisionChanged(
    nextRevision?: number,
    switchOptions?: NativeChatAccountSwitchOptions,
  ): Promise<NativeChatAccountSwitchResult> {
    sessionRevision = typeof nextRevision === 'number' && Number.isSafeInteger(nextRevision) && nextRevision > sessionRevision
      ? nextRevision
      : sessionRevision + 1
    invalidateOptionsCache()
    inFlightOpens.clear()

    const activeSnapshot = [...activeSessions.values()]
    activeSessions.clear()
    for (const session of activeSnapshot) {
      retireSessionState(session, 'account-switched', { keepSensitiveValues: true })
    }
    pendingApprovals.clear()
    pendingQuestions.clear()

    const timeoutMs = normalizeTimeoutMs(switchOptions?.timeoutMs, defaultCloseTimeoutMs)
    const closedSessionIds: string[] = []
    const unclosedSessionIds: string[] = []
    const forcedSessionIds: string[] = []
    let timedOut = false

    await Promise.all(
      activeSnapshot.map(async (session) => {
        try {
          const { result: res, forceTimedOut } = await closeWithTimeoutDetailed({
            nativeSessionId: session.nativeSessionId,
            timeoutMs,
            reason: 'account-switched',
          }, session)
          if (res.ok && res.data.closed) {
            closedSessionIds.push(session.nativeSessionId)
          } else {
            unclosedSessionIds.push(session.nativeSessionId)
          }
          if (!res.ok || res.data.forced) forcedSessionIds.push(session.nativeSessionId)
          if ((res.ok && res.data.timedOut) || forceTimedOut) timedOut = true
        } finally {
          session.sessionSensitiveValues.clear()
        }
      }),
    )

    return {
      sessionRevision,
      closedSessionIds,
      unclosedSessionIds,
      forcedSessionIds,
      timedOut,
      forced: forcedSessionIds.length > 0,
      ...(unclosedSessionIds.length > 0 ? { customerMessage: NATIVE_CHAT_GUARD_MESSAGES.forceTerminateFailed } : {}),
    }
  }

  async function accountSwitched(switchOptions?: NativeChatAccountSwitchOptions): Promise<NativeChatAccountSwitchResult> {
    return await notifySessionRevisionChanged(undefined, switchOptions)
  }

  function subscribe(listener: (event: NativeChatGuardEvent) => void): UiUnsubscribe {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  return {
    providerId: adapter.providerId,
    getSessionRevision: () => sessionRevision,
    isClosed: () => closed,
    invalidateOptionsCache,
    readOptions,
    openOrResumeSession,
    sendMessage,
    stopTurn,
    respondApproval,
    respondQuestion,
    close,
    shutdown,
    notifySessionRevisionChanged,
    accountSwitched,
    subscribe,
  }
}
