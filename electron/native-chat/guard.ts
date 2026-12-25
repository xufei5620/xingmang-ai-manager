import os from 'node:os'
import {
  buildWhitelistedAdapterEvent,
  clearStreamBuffers,
  createStreamBuffers,
  flushStreamBuffers,
  formatDiagnosticFailure,
  redactChatContentText,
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
  NATIVE_CHAT_EVENT_TYPES,
  NATIVE_CHAT_GUARD_MESSAGES,
  NativeChatAdapterError,
  mapErrorToNativeChatError,
  type ChatInteractionMode,
  type ChatPermissionMode,
  type NativeChatAccountSwitchOptions,
  type NativeChatAccountSwitchResult,
  type NativeChatAdapterEvent,
  type NativeChatApprovalDecision,
  type NativeChatCloseOptions,
  type NativeChatCloseResult,
  type NativeChatErrorCode,
  type NativeChatOpenOrResumeSessionInput,
  type NativeChatProviderAdapter,
  type NativeChatProviderOptions,
  type NativeChatReadOptionsInput,
  type NativeChatRespondApprovalInput,
  type NativeChatRespondApprovalResult,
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
  | { readonly kind: 'sending'; readonly requestId: string }
  | { readonly kind: 'running'; readonly requestId: string; readonly turnId: string | null }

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
  readonly streamBuffers: NativeChatStreamBuffers
}

interface PendingApprovalRecord {
  readonly nativeSessionId: string
  readonly sessionEpoch: number
  readonly revision: number
  readonly turnId?: string
  readonly requestId?: string
  readonly allowedDecisions: readonly NativeChatApprovalDecision[]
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
  close(options?: NativeChatCloseOptions): Promise<NativeChatResult<NativeChatCloseResult>>
  shutdown(options?: Omit<NativeChatCloseOptions, 'reason'>): Promise<NativeChatResult<NativeChatCloseResult>>
  notifySessionRevisionChanged(nextRevision?: number, options?: NativeChatAccountSwitchOptions): Promise<NativeChatAccountSwitchResult>
  accountSwitched(options?: NativeChatAccountSwitchOptions): Promise<NativeChatAccountSwitchResult>
  subscribe(listener: (event: NativeChatAdapterEvent) => void): UiUnsubscribe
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

function makeTurnBusyResult(requestId: string, nativeSessionId: string): NativeChatResult<NativeChatSendMessageResult> {
  return {
    ok: true,
    data: {
      accepted: false,
      reason: 'turn-already-running',
      code: 'TURN_ALREADY_RUNNING',
      requestId,
      nativeSessionId,
      customerMessage: NATIVE_CHAT_GUARD_MESSAGES.turnAlreadyRunning,
    },
  }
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

  const listeners = new Set<(event: NativeChatAdapterEvent) => void>()
  const activeSessions = new Map<string, ActiveSessionState>()
  const retiredSessionReasons = new Map<string, 'account-switched' | 'closed'>()
  const terminatedTurnKeys = new Set<string>()
  const terminatedRequestKeys = new Set<string>()
  const pendingApprovals = new Map<string, PendingApprovalRecord>()
  const inFlightApprovalKeys = new Set<string>()
  const resolvedApprovalKeys = new Set<string>()
  const executedRequests = new Map<string, ExecutedRequestEntry>()
  const cachedOptions = new Map<string, NativeChatProviderOptions>()

  let sessionRevision = options.initialSessionRevision ?? 0
  let sessionEpochCounter = 0
  let optionsCacheEpoch = 0
  let closed = false
  let inFlightFullClose: Promise<NativeChatResult<NativeChatCloseResult>> | null = null

  const scopeKey = (epoch: number, id: string) => `${String(epoch)}:${id}`
  const optionsCacheKey = (input?: NativeChatReadOptionsInput) => `${input?.projectFolder ?? ''}::${input?.modelId ?? ''}`

  function invalidateOptionsCache(): void {
    optionsCacheEpoch += 1
    cachedOptions.clear()
  }

  function getCurrentSensitiveValues(): readonly string[] {
    const combined = [...(options.getSensitiveValues?.() ?? []), ...(options.sensitiveValues ?? [])]
    return [...new Set(combined.filter((entry) => typeof entry === 'string' && entry.length >= 3))]
      .sort((a, b) => b.length - a.length)
  }

  function logUpstreamFailure(event: string, error: unknown, detail?: Record<string, unknown>): void {
    options.log?.('error', event, formatDiagnosticFailure(error, { userHome, codexHome, getSensitiveValues: getCurrentSensitiveValues }), detail)
  }

  const redactionCtx = {
    userHome,
    codexHome,
    getSensitiveValues: getCurrentSensitiveValues,
    logFailure: logUpstreamFailure,
  }

  function makeGuardError(code: NativeChatErrorCode, customerMessage: string): NativeChatResult<never> {
    const redact = (text: string) => redactChatContentText(text, getCurrentSensitiveValues())
    return {
      ok: false,
      error: mapErrorToNativeChatError(
        new NativeChatAdapterError(code, customerMessage, { customerMessage, retryable: false }),
        { redact },
      ),
    }
  }

  function toErrorResult(error: unknown, fallbackCode?: NativeChatErrorCode, logEvent = 'native-chat.error'): NativeChatResult<never> {
    logUpstreamFailure(logEvent, error)
    const redact = (text: string) => redactChatContentText(text, getCurrentSensitiveValues())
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

  function retireSessionState(session: ActiveSessionState, reason: 'account-switched' | 'closed'): void {
    session.acceptingEvents = false
    session.stopSequence += 1
    clearStreamBuffers(session.streamBuffers)
    if (session.turn.kind !== 'idle') {
      terminatedRequestKeys.add(scopeKey(session.sessionEpoch, session.turn.requestId))
      if (session.turn.kind === 'running' && session.turn.turnId) {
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
  }

  function emitToListeners(event: NativeChatAdapterEvent): void {
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch {
        // 订阅者异常不得打断守卫状态机。
      }
    }
  }

  const unsubscribeUpstream = adapter.subscribe((rawEvent) => {
    if (closed || !rawEvent || typeof rawEvent !== 'object') return
    if (typeof rawEvent.type !== 'string' || !VALID_EVENT_TYPE_SET.has(rawEvent.type)) return
    if (typeof rawEvent.nativeSessionId !== 'string' || !rawEvent.nativeSessionId) return

    const session = activeSessions.get(rawEvent.nativeSessionId)
    if (!session) return
    if (rawEvent.turnId && terminatedTurnKeys.has(scopeKey(session.sessionEpoch, rawEvent.turnId))) return
    if (rawEvent.requestId && terminatedRequestKeys.has(scopeKey(session.sessionEpoch, rawEvent.requestId))) return

    const matchesActiveTurn =
      session.turn.kind !== 'idle'
      && ((rawEvent.requestId !== undefined && rawEvent.requestId === session.turn.requestId)
        || (session.turn.kind === 'running' && rawEvent.turnId !== undefined && rawEvent.turnId === session.turn.turnId))
    const allowByLifecycle =
      session.acceptingEvents
      || matchesActiveTurn
      || (rawEvent.type === 'turn-started' && !rawEvent.requestId && session.turn.kind === 'sending')
      || rawEvent.type === 'disconnected'
      || (rawEvent.type === 'turn-failed' && !rawEvent.turnId && !rawEvent.requestId && session.turn.kind !== 'idle')
    if (!allowByLifecycle) return

    if (rawEvent.type === 'turn-completed') {
      flushStreamBuffers(session.streamBuffers, rawEvent.nativeSessionId, rawEvent.turnId, rawEvent.requestId, getCurrentSensitiveValues(), emitToListeners)
    }
    const sanitized = buildWhitelistedAdapterEvent(rawEvent, session.streamBuffers, redactionCtx)
    if (!sanitized) return

    // 先完成内部状态收口再通知监听器，确保同步监听器内看到最新会话状态。
    if (sanitized.type === 'turn-started' && session.turn.kind !== 'idle') {
      session.acceptingEvents = true
      session.turn = { kind: 'running', requestId: sanitized.requestId ?? session.turn.requestId, turnId: sanitized.turnId }
    } else if (sanitized.type === 'approval-requested') {
      const reqId = sanitized.requestId ?? (session.turn.kind !== 'idle' ? session.turn.requestId : undefined)
      pendingApprovals.set(scopeKey(session.sessionEpoch, sanitized.approvalId), {
        nativeSessionId: sanitized.nativeSessionId,
        sessionEpoch: session.sessionEpoch,
        revision: session.revision,
        ...(sanitized.turnId ? { turnId: sanitized.turnId } : {}),
        ...(reqId ? { requestId: reqId } : {}),
        allowedDecisions: sanitized.allowedDecisions,
      })
    } else if (sanitized.type === 'turn-completed' || sanitized.type === 'turn-failed') {
      if (sanitized.type === 'turn-failed') clearStreamBuffers(session.streamBuffers)
      const currentTurnId = session.turn.kind === 'running' ? session.turn.turnId : null
      const resolvedTurnId = sanitized.turnId ?? currentTurnId ?? undefined
      const matchesCurrent =
        session.turn.kind !== 'idle'
        && (!sanitized.turnId || currentTurnId === null || sanitized.turnId === currentTurnId)
        && (!sanitized.requestId || sanitized.requestId === session.turn.requestId)
      const resolvedRequestId = sanitized.requestId ?? (matchesCurrent && session.turn.kind !== 'idle' ? session.turn.requestId : undefined)
      if (resolvedTurnId) terminatedTurnKeys.add(scopeKey(session.sessionEpoch, resolvedTurnId))
      if (resolvedRequestId) terminatedRequestKeys.add(scopeKey(session.sessionEpoch, resolvedRequestId))
      if (matchesCurrent) {
        session.turn = { kind: 'idle' }
        session.acceptingEvents = false
      }
      for (const [key, record] of pendingApprovals.entries()) {
        if (record.sessionEpoch === session.sessionEpoch
          && ((resolvedTurnId && record.turnId === resolvedTurnId) || (resolvedRequestId && record.requestId === resolvedRequestId))) {
          pendingApprovals.delete(key)
        }
      }
    } else if (sanitized.type === 'disconnected') {
      activeSessions.delete(sanitized.nativeSessionId)
      retireSessionState(session, 'closed')
    }

    emitToListeners(sanitized)
  })

  async function invokeForceTerminate(closeOpts?: NativeChatCloseOptions, timeoutMs = defaultForceTimeoutMs): Promise<void> {
    const work = Promise.allSettled([
      Promise.resolve().then(() => adapter.forceTerminate(closeOpts)),
      Promise.resolve().then(() => options.onForceTerminate?.(closeOpts)),
    ]).then(() => undefined)
    await raceWithTimeout(work, normalizeTimeoutMs(timeoutMs, defaultForceTimeoutMs))
  }

  async function closeWithTimeout(closeOpts: NativeChatCloseOptions): Promise<NativeChatResult<NativeChatCloseResult>> {
    const timeoutMs = normalizeTimeoutMs(closeOpts.timeoutMs, defaultCloseTimeoutMs)
    const normalizedOpts: NativeChatCloseOptions = { ...closeOpts, timeoutMs }
    const outcome = await raceWithTimeout(Promise.resolve().then(() => adapter.close(normalizedOpts)), timeoutMs)
    if (outcome.kind === 'timeout') {
      await invokeForceTerminate(normalizedOpts, timeoutMs)
      return { ok: true, data: { closed: true, forced: true, timedOut: true } }
    }
    if (outcome.kind === 'rejected') {
      await invokeForceTerminate(normalizedOpts, timeoutMs)
      return toErrorResult(outcome.error, undefined, 'native-chat.close.failed')
    }
    const settled = outcome.value
    if (settled && typeof settled === 'object' && settled.closed === false) {
      await invokeForceTerminate(normalizedOpts, timeoutMs)
      return { ok: true, data: { closed: true, forced: true, timedOut: Boolean(settled.timedOut) } }
    }
    return {
      ok: true,
      data: {
        closed: settled && typeof settled === 'object' ? settled.closed : true,
        forced: false,
        timedOut: Boolean(settled && typeof settled === 'object' && settled.timedOut),
      },
    }
  }

  async function stopSessionTurnUpstream(
    session: ActiveSessionState,
    input: { readonly turnId?: string; readonly requestId?: string; readonly reason?: string; readonly timeoutMs?: number },
  ): Promise<NativeChatResult<NativeChatStopTurnResult>> {
    const timeoutMs = normalizeTimeoutMs(input.timeoutMs, defaultStopTimeoutMs)
    const outcome = await raceWithTimeout(
      Promise.resolve().then(() => adapter.stopTurn({
        nativeSessionId: session.nativeSessionId,
        ...(input.turnId ? { turnId: input.turnId } : {}),
        ...(input.requestId ? { requestId: input.requestId } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        timeoutMs,
      })),
      timeoutMs,
    )
    const mustForceTerminate =
      outcome.kind === 'timeout' || outcome.kind === 'rejected' || !outcome.value.abortedUpstream || outcome.value.stopped === false

    if (mustForceTerminate) {
      if (outcome.kind === 'rejected') {
        logUpstreamFailure('native-chat.stop-turn.failed', outcome.error, { nativeSessionId: session.nativeSessionId })
      }
      await invokeForceTerminate({ nativeSessionId: session.nativeSessionId, timeoutMs, reason: 'stop-timeout' }, timeoutMs)
      activeSessions.delete(session.nativeSessionId)
      retireSessionState(session, 'closed')
      return {
        ok: true,
        data: {
          nativeSessionId: session.nativeSessionId,
          stoppedTurnId: outcome.kind === 'settled' ? (outcome.value.stoppedTurnId ?? input.turnId ?? null) : (input.turnId ?? null),
          abortedUpstream: false,
          stopped: true,
          forced: true,
          timedOut: outcome.kind === 'timeout',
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
      if (!closed && readRevision === sessionRevision && readCacheEpoch === optionsCacheEpoch) {
        cachedOptions.set(key, normalized)
      }
      return { ok: true, data: normalized }
    } catch (error) {
      return toErrorResult(error, undefined, 'native-chat.read-options.failed')
    }
  }

  async function readOptions(input?: NativeChatReadOptionsInput): Promise<NativeChatResult<NativeChatProviderOptions>> {
    return closed ? makeGuardError('PROVIDER_UNAVAILABLE', NATIVE_CHAT_GUARD_MESSAGES.serviceClosed) : await fetchNormalizedOptions(input)
  }

  async function openOrResumeSession(input: NativeChatOpenOrResumeSessionInput): Promise<NativeChatResult<NativeChatSessionHandle>> {
    if (closed) return makeGuardError('PROVIDER_UNAVAILABLE', NATIVE_CHAT_GUARD_MESSAGES.serviceClosed)
    if (!input || typeof input !== 'object') return makeGuardError('INVALID_INPUT', NATIVE_CHAT_GUARD_MESSAGES.invalidSessionOptions)
    const projectFolder = typeof input.projectFolder === 'string' ? input.projectFolder.trim() : ''
    if (!projectFolder) return makeGuardError('INVALID_INPUT', NATIVE_CHAT_GUARD_MESSAGES.emptyProjectFolder)
    if (input.sessionRevision !== undefined && input.sessionRevision !== sessionRevision) {
      return makeGuardError('ACCOUNT_SWITCHED', NATIVE_CHAT_GUARD_MESSAGES.oldRevisionBlocked)
    }

    const requestedSessionId = typeof input.nativeSessionId === 'string' ? input.nativeSessionId.trim() : ''
    const existing = requestedSessionId ? activeSessions.get(requestedSessionId) : undefined
    if (existing && existing.revision === sessionRevision) return { ok: true, data: toSessionHandle(existing, true) }

    const entryRevision = sessionRevision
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
    if (racedExisting && racedExisting.revision === sessionRevision) return { ok: true, data: toSessionHandle(racedExisting, true) }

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
        ...(input.nativeSessionId !== undefined ? { nativeSessionId: input.nativeSessionId } : {}),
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
      if (!cleanupSessionId) return makeGuardError('PROVIDER_RESPONSE_FAILED', NATIVE_CHAT_GUARD_MESSAGES.missingUpstreamSessionId)
      if (handle.permissionMode !== undefined && handle.permissionMode !== resolved.value.permissionMode) {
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
      }
      activeSessions.set(cleanupSessionId, sessionState)
      return { ok: true, data: toSessionHandle(sessionState, Boolean(handle.resumed)) }
    } catch (error) {
      return toErrorResult(error, undefined, 'native-chat.open-session.failed')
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
      return Promise.resolve(makeGuardError('INVALID_INPUT', NATIVE_CHAT_GUARD_MESSAGES.duplicateRequestAcrossSession))
    }
    if (existing.status === 'in-flight') {
      return existing.promise.then((res) => (res.ok ? { ok: true, data: { ...res.data, deduplicated: true } } : res))
    }
    return Promise.resolve(existing.result.ok ? { ok: true, data: { ...existing.result.data, deduplicated: true } } : existing.result)
  }

  async function sendMessage(input: NativeChatSendMessageInput): Promise<NativeChatResult<NativeChatSendMessageResult>> {
    if (!input || typeof input !== 'object') return makeGuardError('INVALID_INPUT', NATIVE_CHAT_GUARD_MESSAGES.invalidSessionOptions)
    const requestId = typeof input.requestId === 'string' ? input.requestId.trim() : ''
    if (!requestId) return makeGuardError('INVALID_INPUT', NATIVE_CHAT_GUARD_MESSAGES.emptyRequestId)
    if (closed) return makeGuardError('PROVIDER_UNAVAILABLE', NATIVE_CHAT_GUARD_MESSAGES.serviceClosed)
    const nativeSessionId = typeof input.nativeSessionId === 'string' ? input.nativeSessionId.trim() : ''
    if (!nativeSessionId) return makeGuardError('INVALID_INPUT', NATIVE_CHAT_GUARD_MESSAGES.emptySessionId)
    if (typeof input.text !== 'string') return makeGuardError('INVALID_INPUT', NATIVE_CHAT_GUARD_MESSAGES.invalidMessageText)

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
    if (session.turn.kind !== 'idle') return makeTurnBusyResult(requestId, nativeSessionId)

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
    if (session.turn.kind !== 'idle') return makeTurnBusyResult(requestId, nativeSessionId)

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

    session.turn = { kind: 'sending', requestId }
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

        const wasSwitched = entryRevision !== sessionRevision
        const wasStoppedOrClosed = closed || wasSwitched || activeSessions.get(nativeSessionId) !== session || session.stopSequence !== entryStopSeq
        if (wasStoppedOrClosed || result.accepted === false) {
          if (result.turnId) terminatedTurnKeys.add(scopeKey(session.sessionEpoch, result.turnId))
          terminatedRequestKeys.add(scopeKey(session.sessionEpoch, requestId))
          if (session.turn.kind !== 'idle' && session.turn.requestId === requestId) session.turn = { kind: 'idle' }
          if (wasStoppedOrClosed) {
            await stopSessionTurnUpstream(session, {
              ...(result.turnId ? { turnId: result.turnId } : {}),
              requestId,
              reason: wasSwitched ? 'account-switched' : closed ? 'shutdown' : 'stopped-mid-send',
              ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
            }).catch(() => undefined)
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

        session.modelId = execOpts.modelId
        session.reasoningEffort = execOpts.reasoningEffort
        session.permissionMode = execOpts.permissionMode
        session.interactionMode = execOpts.interactionMode
        session.pendingFallbackPermissionFrom = null

        const alreadyEndedByEvent =
          (Boolean(result.turnId) && terminatedTurnKeys.has(scopeKey(session.sessionEpoch, result.turnId)))
          || terminatedRequestKeys.has(scopeKey(session.sessionEpoch, requestId))
          || session.turn.kind === 'idle'
        if (!alreadyEndedByEvent) {
          session.acceptingEvents = true
          session.turn = { kind: 'running', requestId, turnId: result.turnId || null }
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
        if (session.turn.kind !== 'idle' && session.turn.requestId === requestId) {
          if (session.turn.kind === 'running' && session.turn.turnId) terminatedTurnKeys.add(scopeKey(session.sessionEpoch, session.turn.turnId))
          session.turn = { kind: 'idle' }
        }
        const failed = toErrorResult(error, undefined, 'native-chat.send-message.failed')
        recordExecutedRequest(requestId, { status: 'settled', revision: entryRevision, nativeSessionId, result: failed })
        return failed
      }
    })()

    recordExecutedRequest(requestId, { status: 'in-flight', revision: entryRevision, nativeSessionId, promise: executionPromise })
    return await executionPromise
  }

  async function stopTurn(input: NativeChatStopTurnInput): Promise<NativeChatResult<NativeChatStopTurnResult>> {
    if (!input || typeof input !== 'object') return makeGuardError('INVALID_INPUT', NATIVE_CHAT_GUARD_MESSAGES.invalidStopInput)
    const nativeSessionId = typeof input.nativeSessionId === 'string' ? input.nativeSessionId.trim() : ''
    if (!nativeSessionId) return makeGuardError('INVALID_INPUT', NATIVE_CHAT_GUARD_MESSAGES.emptySessionId)

    const session = activeSessions.get(nativeSessionId)
    if (!session) {
      if (retiredSessionReasons.get(nativeSessionId) === 'account-switched') {
        return makeGuardError('ACCOUNT_SWITCHED', NATIVE_CHAT_GUARD_MESSAGES.staleRequestAcrossAccount)
      }
      if (closed || retiredSessionReasons.get(nativeSessionId) === 'closed') {
        return makeGuardError('TURN_NOT_RUNNING', NATIVE_CHAT_GUARD_MESSAGES.turnNotRunning)
      }
      return makeGuardError('CONVERSATION_NOT_FOUND', NATIVE_CHAT_GUARD_MESSAGES.conversationNotFound)
    }

    const activeTurnId = session.turn.kind === 'running' ? session.turn.turnId : null
    const activeRequestId = session.turn.kind !== 'idle' ? session.turn.requestId : null
    const targetsActiveTurn = !input.turnId || (activeTurnId !== null && input.turnId === activeTurnId)
    const targetTurnId = input.turnId ?? activeTurnId ?? undefined
    const targetRequestId = input.requestId ?? (targetsActiveTurn ? activeRequestId : null) ?? undefined

    if (targetsActiveTurn) {
      session.acceptingEvents = false
      session.stopSequence += 1
      clearStreamBuffers(session.streamBuffers)
      session.turn = { kind: 'idle' }
    }
    if (targetTurnId) terminatedTurnKeys.add(scopeKey(session.sessionEpoch, targetTurnId))
    if (targetRequestId) terminatedRequestKeys.add(scopeKey(session.sessionEpoch, targetRequestId))

    return await stopSessionTurnUpstream(session, {
      ...(targetTurnId ? { turnId: targetTurnId } : {}),
      ...(targetRequestId ? { requestId: targetRequestId } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    })
  }

  async function respondApproval(input: NativeChatRespondApprovalInput): Promise<NativeChatResult<NativeChatRespondApprovalResult>> {
    if (!input || typeof input !== 'object') return makeGuardError('INVALID_INPUT', NATIVE_CHAT_GUARD_MESSAGES.invalidApprovalInput)
    const nativeSessionId = typeof input.nativeSessionId === 'string' ? input.nativeSessionId.trim() : ''
    const approvalId = typeof input.approvalId === 'string' ? input.approvalId.trim() : ''
    if (!nativeSessionId || !approvalId) return makeGuardError('INVALID_INPUT', NATIVE_CHAT_GUARD_MESSAGES.emptyApprovalIds)
    if ((input.decision as string) === 'allow-always') {
      return makeGuardError('PERMISSION_MODE_UNSUPPORTED', NATIVE_CHAT_GUARD_MESSAGES.allowAlwaysUnsupported)
    }
    if (input.decision !== 'allow-once' && input.decision !== 'deny') {
      return makeGuardError('INVALID_INPUT', NATIVE_CHAT_GUARD_MESSAGES.invalidApprovalDecision)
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
      return toErrorResult(error, undefined, 'native-chat.respond-approval.failed')
    } finally {
      inFlightApprovalKeys.delete(key)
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
        retireSessionState(session, retireReason)
      } else {
        retiredSessionReasons.set(targetSessionId, retireReason)
      }
      return await closeWithTimeout(normalizedCloseOptions)
    }

    if (closed && !inFlightFullClose) return { ok: true, data: { closed: true, forced: false, timedOut: false } }
    if (inFlightFullClose) return await inFlightFullClose

    closed = true
    invalidateOptionsCache()
    for (const session of activeSessions.values()) {
      retireSessionState(session, closeOptions?.reason === 'account-switched' ? 'account-switched' : 'closed')
    }
    activeSessions.clear()
    pendingApprovals.clear()
    unsubscribeUpstream()

    const runClose = closeWithTimeout(normalizedCloseOptions)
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

    const activeSnapshot = [...activeSessions.values()]
    activeSessions.clear()
    for (const session of activeSnapshot) retireSessionState(session, 'account-switched')
    pendingApprovals.clear()

    const timeoutMs = normalizeTimeoutMs(switchOptions?.timeoutMs, defaultCloseTimeoutMs)
    const closedSessionIds: string[] = []
    const forcedSessionIds: string[] = []
    let timedOut = false

    await Promise.all(
      activeSnapshot.map(async (session) => {
        const res = await closeWithTimeout({ nativeSessionId: session.nativeSessionId, timeoutMs, reason: 'account-switched' })
        closedSessionIds.push(session.nativeSessionId)
        if (!res.ok || res.data.forced) forcedSessionIds.push(session.nativeSessionId)
        if (res.ok && res.data.timedOut) timedOut = true
      }),
    )

    return { sessionRevision, closedSessionIds, forcedSessionIds, timedOut, forced: forcedSessionIds.length > 0 }
  }

  async function accountSwitched(switchOptions?: NativeChatAccountSwitchOptions): Promise<NativeChatAccountSwitchResult> {
    return await notifySessionRevisionChanged(undefined, switchOptions)
  }

  function subscribe(listener: (event: NativeChatAdapterEvent) => void): UiUnsubscribe {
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
    close,
    shutdown,
    notifySessionRevisionChanged,
    accountSwitched,
    subscribe,
  }
}
