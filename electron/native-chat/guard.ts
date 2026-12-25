import os from 'node:os'
import { redactDiagnosticText } from '../diagnostics-redaction'
import {
  DEFAULT_UNCONSTRAINED_READ_WARNING,
  DEFAULT_UNCONSTRAINED_WRITE_WARNING,
  NATIVE_CHAT_APPROVAL_DECISIONS,
  NATIVE_CHAT_EVENT_TYPES,
  NATIVE_CHAT_PERMISSION_MODES,
  NativeChatAdapterError,
  isInteractionMode,
  isPermissionMode,
  mapErrorToNativeChatError,
  normalizePermissionBoundaryEntry,
  type ChatInteractionMode,
  type ChatPermissionMode,
  type NativeChatAdapterEvent,
  type NativeChatApprovalDecision,
  type NativeChatCloseOptions,
  type NativeChatCloseResult,
  type NativeChatErrorCode,
  type NativeChatNormalizedError,
  type NativeChatOpenOrResumeSessionInput,
  type NativeChatPermissionBoundaryEntry,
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
  type NativeChatTokenUsage,
  type UiUnsubscribe,
} from './types'

const DEFAULT_CLOSE_TIMEOUT_MS = 5_000
const MAX_REDACTION_DEPTH = 6
const SENSITIVE_KEY_RE = /(?:(?:api|private|access|secret|signing|auth|session|client|encryption|master|ssh|service|bearer|oauth|refresh|webhook)[_-]?key(?![a-z0-9_-])|(?<![a-z0-9_-])(?:[a-z0-9]+[_-])+key(?![a-z0-9_-])|authorization|bearer|token(?!s)|secret|password|passwd|credential|cookie)|^key$/i
const VALID_EVENT_TYPE_SET = new Set<string>(NATIVE_CHAT_EVENT_TYPES)

export interface NativeChatGuardOptions {
  readonly userHome?: string
  readonly codexHome?: string
  readonly sensitiveValues?: readonly string[]
  readonly defaultCloseTimeoutMs?: number
  readonly initialSessionRevision?: number
  readonly onForceTerminate?: (options?: NativeChatCloseOptions) => Promise<void> | void
}

export type NativeChatPermissionResolution =
  | {
      readonly ok: true
      readonly mode: ChatPermissionMode
      readonly fellBackFrom: string | null
    }
  | {
      readonly ok: false
      readonly errorCode: 'PERMISSION_MODE_REQUIRED' | 'PERMISSION_MODE_UNSUPPORTED'
      readonly rejectedMode: unknown
    }

interface ActiveSessionState {
  readonly nativeSessionId: string
  readonly sessionEpoch: number
  readonly revision: number
  projectFolder: string
  modelId: string | null
  reasoningEffort: string | null
  permissionMode: ChatPermissionMode
  interactionMode: ChatInteractionMode | null
  acceptingEvents: boolean
  stopSequence: number
  activeTurnId: string | null
  activeRequestId: string | null
  readonly inFlightRequests: Map<string, number>
  readonly inFlightTurns: Map<string, string>
  readonly stoppedRequestIds: Set<string>
}

interface PendingApprovalRecord {
  readonly nativeSessionId: string
  readonly sessionEpoch: number
  readonly revision: number
  readonly turnId?: string
  readonly requestId?: string
}

type ExecutedRequestEntry =
  | {
      readonly status: 'in-flight'
      readonly revision: number
      readonly sessionEpoch: number
      readonly promise: Promise<NativeChatResult<NativeChatSendMessageResult>>
    }
  | {
      readonly status: 'settled'
      readonly revision: number
      readonly sessionEpoch: number
      readonly result: NativeChatResult<NativeChatSendMessageResult>
    }

export interface NativeChatGuard {
  readonly providerId: string
  getSessionRevision(): number
  isClosed(): boolean
  readOptions(input?: NativeChatReadOptionsInput): Promise<NativeChatResult<NativeChatProviderOptions>>
  openOrResumeSession(
    input: NativeChatOpenOrResumeSessionInput,
  ): Promise<NativeChatResult<NativeChatSessionHandle>>
  sendMessage(input: NativeChatSendMessageInput): Promise<NativeChatResult<NativeChatSendMessageResult>>
  stopTurn(input: NativeChatStopTurnInput): Promise<NativeChatResult<NativeChatStopTurnResult>>
  respondApproval(
    input: NativeChatRespondApprovalInput,
  ): Promise<NativeChatResult<NativeChatRespondApprovalResult>>
  close(options?: NativeChatCloseOptions): Promise<NativeChatResult<NativeChatCloseResult>>
  shutdown(options?: Omit<NativeChatCloseOptions, 'reason'>): Promise<NativeChatResult<NativeChatCloseResult>>
  notifySessionRevisionChanged(nextRevision?: number): void
  accountSwitched(): void
  subscribe(listener: (event: NativeChatAdapterEvent) => void): UiUnsubscribe
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function normalizePositiveContextWindow(value: unknown): number | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    return value
  }
  // 绝不用 0 或伪造数值替代无法读取的上下文窗口。
  return null
}

function normalizeEffortOptions(
  value: unknown,
): NativeChatProviderOptions['effortOptions'] {
  if (value === undefined) return undefined
  if (value === null || !Array.isArray(value)) return null
  const out = value
    .filter((entry): entry is Record<string, unknown> => isPlainRecord(entry) && typeof entry.id === 'string' && entry.id.trim().length > 0)
    .map((entry) => ({
      id: entry.id as string,
      displayName: typeof entry.displayName === 'string' && entry.displayName.trim()
        ? entry.displayName
        : (entry.id as string),
      ...(entry.isDefault === true ? { isDefault: true } : {}),
    }))
  return out.length > 0 ? out : null
}

function normalizeSupportedPermissionModes(modes: readonly unknown[] | undefined): ChatPermissionMode[] {
  if (!Array.isArray(modes)) return []
  const seen = new Set<ChatPermissionMode>()
  const out: ChatPermissionMode[] = []
  for (const mode of modes) {
    if (isPermissionMode(mode) && !seen.has(mode)) {
      seen.add(mode)
      out.push(mode)
    }
  }
  return out
}

export function normalizeNativeChatProviderOptions(raw: NativeChatProviderOptions): NativeChatProviderOptions {
  const permissionModes = normalizeSupportedPermissionModes(raw.permissionModes)
  const models = Array.isArray(raw.models)
    ? raw.models.map((model) => {
        const {
          reasoningEfforts: rawModelEfforts,
          defaultReasoningEffort: rawModelDefaultEffort,
          ...modelBase
        } = model
        if (!model.supportsReasoningEffort) {
          return {
            ...modelBase,
            contextWindowTokens: normalizePositiveContextWindow(model.contextWindowTokens),
          }
        }
        const efforts = normalizeEffortOptions(rawModelEfforts)
        const defaultEffort =
          efforts && typeof rawModelDefaultEffort === 'string' && efforts.some((e) => e.id === rawModelDefaultEffort)
            ? rawModelDefaultEffort
            : rawModelDefaultEffort === null
              ? null
              : undefined
        return {
          ...modelBase,
          contextWindowTokens: normalizePositiveContextWindow(model.contextWindowTokens),
          ...(efforts !== undefined ? { reasoningEfforts: efforts } : {}),
          ...(defaultEffort !== undefined ? { defaultReasoningEffort: defaultEffort } : {}),
        }
      })
    : []

  const defaultModelId =
    typeof raw.defaultModelId === 'string' && models.some((m) => m.id === raw.defaultModelId)
      ? raw.defaultModelId
      : null

  const effortOptions = normalizeEffortOptions(raw.effortOptions)
  const defaultEffort =
    effortOptions && typeof raw.defaultEffort === 'string' && effortOptions.some((e) => e.id === raw.defaultEffort)
      ? raw.defaultEffort
      : raw.defaultEffort === null
        ? null
        : undefined

  const defaultPermissionMode =
    isPermissionMode(raw.defaultPermissionMode) && permissionModes.includes(raw.defaultPermissionMode)
      ? raw.defaultPermissionMode
      : permissionModes.includes('ask')
        ? 'ask'
        : null

  const interactionModeSupport = raw.interactionModeSupport?.supported
    ? {
        supported: true as const,
        modes: raw.interactionModeSupport.modes.filter((mode) => isInteractionMode(mode)),
        defaultMode: isInteractionMode(raw.interactionModeSupport.defaultMode)
          ? raw.interactionModeSupport.defaultMode
          : 'default',
      }
    : ({ supported: false as const })

  const permissionBoundaries: readonly NativeChatPermissionBoundaryEntry[] | undefined =
    Array.isArray(raw.permissionBoundaries)
      ? raw.permissionBoundaries.map((entry) => normalizePermissionBoundaryEntry(entry))
      : undefined

  return {
    providerId: raw.providerId,
    models,
    defaultModelId,
    ...(effortOptions !== undefined ? { effortOptions } : {}),
    ...(defaultEffort !== undefined ? { defaultEffort } : {}),
    ...(raw.contextWindowTokens !== undefined
      ? { contextWindowTokens: normalizePositiveContextWindow(raw.contextWindowTokens) }
      : {}),
    permissionModes,
    defaultPermissionMode,
    ...(permissionBoundaries !== undefined ? { permissionBoundaries } : {}),
    interactionModeSupport,
    supportsPlanMode: Boolean(interactionModeSupport.supported && interactionModeSupport.modes.includes('plan')),
  }
}

/**
 * 权限档位解析规则：
 * - 若显式指定了档位：必须存在于当前工具支持列表中，否则返回 PERMISSION_MODE_UNSUPPORTED；
 * - 若仅来自持久化存储或缺失（missing/invalid）：严格回落到 'ask'（绝不静默提权），
 *   若当前工具不支持 'ask'，则阻断并返回 PERMISSION_MODE_REQUIRED。
 */
export function resolveNativeChatPermissionMode(
  supportedModes: readonly ChatPermissionMode[],
  storedMode: unknown,
  explicitMode?: ChatPermissionMode | null,
): NativeChatPermissionResolution {
  const validSupported = normalizeSupportedPermissionModes(supportedModes)
  if (explicitMode !== undefined && explicitMode !== null) {
    if (!isPermissionMode(explicitMode) || !validSupported.includes(explicitMode)) {
      return {
        ok: false,
        errorCode: 'PERMISSION_MODE_UNSUPPORTED',
        rejectedMode: explicitMode,
      }
    }
    return {
      ok: true,
      mode: explicitMode,
      fellBackFrom: null,
    }
  }

  if (isPermissionMode(storedMode) && validSupported.includes(storedMode)) {
    return {
      ok: true,
      mode: storedMode,
      fellBackFrom: null,
    }
  }

  if (validSupported.includes('ask')) {
    return {
      ok: true,
      mode: 'ask',
      fellBackFrom: storedMode !== undefined && storedMode !== null ? String(storedMode) : null,
    }
  }

  return {
    ok: false,
    errorCode: 'PERMISSION_MODE_REQUIRED',
    rejectedMode: storedMode,
  }
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/**
 * 令牌用量归一化：未知字段保持省略，绝不填 0；
 * 若所有核心字段均不可用或为全 0 占位，则视为用量不可用并返回 undefined。
 */
export function normalizeNativeChatTokenUsage(raw: unknown): NativeChatTokenUsage | undefined {
  if (!isPlainRecord(raw)) return undefined
  const inputTokens = isNonNegativeFiniteNumber(raw.inputTokens) ? raw.inputTokens : undefined
  const outputTokens = isNonNegativeFiniteNumber(raw.outputTokens) ? raw.outputTokens : undefined
  const totalTokens = isNonNegativeFiniteNumber(raw.totalTokens) ? raw.totalTokens : undefined
  const cacheReadTokens = isNonNegativeFiniteNumber(raw.cacheReadTokens) ? raw.cacheReadTokens : undefined
  const cacheWriteTokens = isNonNegativeFiniteNumber(raw.cacheWriteTokens) ? raw.cacheWriteTokens : undefined
  const contextWindowTokens = normalizePositiveContextWindow(raw.contextWindowTokens)

  const positiveTokenCounts = [inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens]
    .filter((value): value is number => value !== undefined && value > 0)
  if (positiveTokenCounts.length === 0) {
    return undefined
  }

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
  }
}

function normalizeCloseTimeoutMs(timeoutMs: number | undefined, fallback: number): number {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs)) return fallback
  return timeoutMs > 0 ? timeoutMs : 1
}

export function createNativeChatGuard(
  adapter: NativeChatProviderAdapter,
  options: NativeChatGuardOptions = {},
): NativeChatGuard {
  const userHome = options.userHome ?? os.homedir()
  const codexHome = options.codexHome
  const defaultCloseTimeoutMs = normalizeCloseTimeoutMs(options.defaultCloseTimeoutMs, DEFAULT_CLOSE_TIMEOUT_MS)
  const sensitiveValues = [...new Set((options.sensitiveValues ?? []).filter((entry) => entry.length >= 3))]

  const listeners = new Set<(event: NativeChatAdapterEvent) => void>()
  const activeSessions = new Map<string, ActiveSessionState>()
  const retiredSessionReasons = new Map<string, 'account-switched' | 'closed'>()
  const terminatedTurnKeys = new Set<string>()
  const terminatedRequestKeys = new Set<string>()
  const pendingApprovals = new Map<string, PendingApprovalRecord>()
  const inFlightApprovalKeys = new Set<string>()
  const resolvedApprovalKeys = new Set<string>()
  const executedRequests = new Map<string, ExecutedRequestEntry>()

  function turnScopeKey(sessionEpoch: number, turnId: string): string {
    return `${String(sessionEpoch)}:${turnId}`
  }

  function requestScopeKey(sessionEpoch: number, requestId: string): string {
    return `${String(sessionEpoch)}:${requestId}`
  }

  function approvalScopeKey(sessionEpoch: number, approvalId: string): string {
    return `${String(sessionEpoch)}:${approvalId}`
  }

  let sessionRevision = options.initialSessionRevision ?? 0
  let sessionEpochCounter = 0
  let closed = false
  let inFlightFullClose: Promise<NativeChatResult<NativeChatCloseResult>> | null = null

  function redactText(value: string): string {
    return redactDiagnosticText(value, {
      userHome,
      ...(codexHome ? { codexHome } : {}),
      sensitiveValues,
    })
  }

  function redactStructuredValue(
    value: unknown,
    depth = 0,
    seen: WeakSet<object> = new WeakSet(),
  ): unknown {
    if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') {
      return value
    }
    if (typeof value === 'string') {
      return redactText(value)
    }
    if (depth >= MAX_REDACTION_DEPTH) {
      return '[TRUNCATED]'
    }
    if (Array.isArray(value)) {
      if (seen.has(value)) return '[CIRCULAR]'
      seen.add(value)
      try {
        return value.map((entry) => redactStructuredValue(entry, depth + 1, seen))
      } finally {
        seen.delete(value)
      }
    }
    if (typeof value === 'object') {
      if (seen.has(value)) return '[CIRCULAR]'
      seen.add(value)
      try {
        const out: Record<string, unknown> = {}
        for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
          out[key] = SENSITIVE_KEY_RE.test(key)
            ? '[REDACTED]'
            : redactStructuredValue(entry, depth + 1, seen)
        }
        return out
      } finally {
        seen.delete(value)
      }
    }
    return redactText(String(value))
  }

  function toErrorResult(
    error: unknown,
    fallbackCode?: NativeChatErrorCode,
  ): NativeChatResult<never> {
    const normalized = mapErrorToNativeChatError(error, {
      ...(fallbackCode ? { fallbackCode } : {}),
      redact: redactText,
    })
    return {
      ok: false,
      error: normalized,
    }
  }

  function makeGuardError(
    code: NativeChatErrorCode,
    customerMessage: string,
    extra: { readonly retryable?: boolean } = {},
  ): NativeChatResult<never> {
    return toErrorResult(
      new NativeChatAdapterError(code, customerMessage, {
        customerMessage,
        retryable: extra.retryable ?? false,
      }),
      code,
    )
  }

  function retireSessionState(session: ActiveSessionState, reason: 'account-switched' | 'closed'): void {
    session.acceptingEvents = false
    session.stopSequence += 1
    if (session.activeTurnId) terminatedTurnKeys.add(turnScopeKey(session.sessionEpoch, session.activeTurnId))
    if (session.activeRequestId) terminatedRequestKeys.add(requestScopeKey(session.sessionEpoch, session.activeRequestId))
    for (const turnId of session.inFlightTurns.keys()) {
      terminatedTurnKeys.add(turnScopeKey(session.sessionEpoch, turnId))
    }
    for (const reqId of session.inFlightRequests.keys()) {
      terminatedRequestKeys.add(requestScopeKey(session.sessionEpoch, reqId))
      session.stoppedRequestIds.add(reqId)
    }
    session.inFlightTurns.clear()
    session.inFlightRequests.clear()
    session.activeTurnId = null
    session.activeRequestId = null
    retiredSessionReasons.set(session.nativeSessionId, reason)
    for (const [key, record] of pendingApprovals.entries()) {
      if (record.sessionEpoch === session.sessionEpoch || record.nativeSessionId === session.nativeSessionId) {
        pendingApprovals.delete(key)
      }
    }
  }

  function retireAllSessions(reason: 'account-switched' | 'closed'): void {
    for (const session of activeSessions.values()) {
      retireSessionState(session, reason)
    }
    activeSessions.clear()
    pendingApprovals.clear()
  }

  function redactAndNormalizeEvent(raw: NativeChatAdapterEvent): NativeChatAdapterEvent | null {
    switch (raw.type) {
      case 'turn-started':
        return {
          ...raw,
        }
      case 'text-delta':
        return {
          ...raw,
          delta: redactText(raw.delta),
        }
      case 'action-started':
        return {
          ...raw,
          title: redactText(raw.title),
          ...(raw.toolName !== undefined ? { toolName: redactText(raw.toolName) } : {}),
          ...(raw.server !== undefined ? { server: redactText(raw.server) } : {}),
          ...(raw.arguments !== undefined ? { arguments: redactStructuredValue(raw.arguments) } : {}),
        }
      case 'action-completed':
        return {
          ...raw,
          ...(raw.title !== undefined ? { title: redactText(raw.title) } : {}),
          ...(raw.toolName !== undefined ? { toolName: redactText(raw.toolName) } : {}),
          ...(raw.output !== undefined ? { output: redactStructuredValue(raw.output) } : {}),
          ...(raw.error !== undefined ? { error: redactText(raw.error) } : {}),
        }
      case 'approval-requested': {
        const filteredDecisions = Array.isArray(raw.allowedDecisions)
          ? raw.allowedDecisions.filter(
              (d): d is NativeChatApprovalDecision =>
                NATIVE_CHAT_APPROVAL_DECISIONS.includes(d as NativeChatApprovalDecision),
            )
          : [...NATIVE_CHAT_APPROVAL_DECISIONS]
        const allowedDecisions: readonly NativeChatApprovalDecision[] =
          filteredDecisions.length > 0 ? filteredDecisions : [...NATIVE_CHAT_APPROVAL_DECISIONS]
        return {
          ...raw,
          toolName: redactText(raw.toolName),
          summary: redactText(raw.summary),
          ...(raw.server !== undefined ? { server: redactText(raw.server) } : {}),
          ...(raw.arguments !== undefined ? { arguments: redactStructuredValue(raw.arguments) } : {}),
          allowedDecisions,
        }
      }
      case 'usage': {
        const usage = normalizeNativeChatTokenUsage(raw.usage)
        if (!usage) return null
        return {
          ...raw,
          usage,
        }
      }
      case 'turn-completed': {
        const usage = raw.usage !== undefined ? normalizeNativeChatTokenUsage(raw.usage) : undefined
        const { usage: _ignoredUsage, ...rest } = raw
        return {
          ...rest,
          ...(raw.text !== undefined ? { text: redactText(raw.text) } : {}),
          ...(usage !== undefined ? { usage } : {}),
        }
      }
      case 'turn-failed': {
        const normalizedError = mapErrorToNativeChatError(raw.error, {
          fallbackCode: 'PROVIDER_RESPONSE_FAILED',
          redact: redactText,
        })
        return {
          ...raw,
          error: normalizedError,
        }
      }
      case 'disconnected': {
        const normalizedError = raw.error !== undefined
          ? mapErrorToNativeChatError(raw.error, {
              fallbackCode: 'NETWORK_ERROR',
              redact: redactText,
            })
          : undefined
        return {
          ...raw,
          reason: redactText(raw.reason),
          ...(normalizedError !== undefined ? { error: normalizedError } : {}),
        }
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
    if (closed) return
    if (!rawEvent || typeof rawEvent !== 'object') return
    if (typeof rawEvent.type !== 'string' || !VALID_EVENT_TYPE_SET.has(rawEvent.type)) return
    if (typeof rawEvent.nativeSessionId !== 'string' || !rawEvent.nativeSessionId) return

    const session = activeSessions.get(rawEvent.nativeSessionId)
    if (!session) return
    if (rawEvent.turnId && terminatedTurnKeys.has(turnScopeKey(session.sessionEpoch, rawEvent.turnId))) return
    if (rawEvent.requestId && terminatedRequestKeys.has(requestScopeKey(session.sessionEpoch, rawEvent.requestId))) return

    const matchesInFlightRequest =
      rawEvent.requestId !== undefined && session.inFlightRequests.has(rawEvent.requestId)
    const matchesInFlightTurn =
      rawEvent.turnId !== undefined && session.inFlightTurns.has(rawEvent.turnId)
    const isInFlightTurnStart =
      rawEvent.type === 'turn-started' && !rawEvent.requestId && session.inFlightRequests.size > 0
    const isSessionDisconnected = rawEvent.type === 'disconnected'
    const isInFlightTurnFailedWithoutIds =
      rawEvent.type === 'turn-failed'
      && !rawEvent.turnId
      && !rawEvent.requestId
      && (session.inFlightRequests.size > 0 || session.inFlightTurns.size > 0)

    if (
      !session.acceptingEvents
      && !matchesInFlightRequest
      && !matchesInFlightTurn
      && !isInFlightTurnStart
      && !isSessionDisconnected
      && !isInFlightTurnFailedWithoutIds
    ) {
      return
    }

    const sanitized = redactAndNormalizeEvent(rawEvent)
    if (!sanitized) return

    // 先完成内部状态收口再向监听器推送，确保同步监听器内看到最新会话/轮次状态。
    if (sanitized.type === 'turn-started') {
      session.activeTurnId = sanitized.turnId
      if (sanitized.requestId) {
        session.activeRequestId = sanitized.requestId
        if (session.inFlightRequests.has(sanitized.requestId)) {
          session.inFlightTurns.set(sanitized.turnId, sanitized.requestId)
        }
      } else if (session.inFlightRequests.size === 1) {
        const onlyReqId = session.inFlightRequests.keys().next().value as string
        session.inFlightTurns.set(sanitized.turnId, onlyReqId)
        session.activeRequestId = onlyReqId
      }
    } else if (sanitized.type === 'approval-requested') {
      pendingApprovals.set(approvalScopeKey(session.sessionEpoch, sanitized.approvalId), {
        nativeSessionId: sanitized.nativeSessionId,
        sessionEpoch: session.sessionEpoch,
        revision: session.revision,
        ...(sanitized.turnId ? { turnId: sanitized.turnId } : {}),
        ...(sanitized.requestId ? { requestId: sanitized.requestId } : {}),
      })
    } else if (sanitized.type === 'turn-completed' || sanitized.type === 'turn-failed') {
      const matchedActiveTurn = sanitized.turnId ? session.activeTurnId === sanitized.turnId : true
      const resolvedTurnId = sanitized.turnId ?? session.activeTurnId ?? undefined
      const soleInFlightRequestId =
        !sanitized.turnId && !sanitized.requestId && session.inFlightRequests.size === 1
          ? (session.inFlightRequests.keys().next().value as string)
          : undefined
      const resolvedRequestId =
        sanitized.requestId
        ?? (resolvedTurnId ? session.inFlightTurns.get(resolvedTurnId) : undefined)
        ?? (matchedActiveTurn ? (session.activeRequestId ?? soleInFlightRequestId) : undefined)
      if (resolvedTurnId) {
        terminatedTurnKeys.add(turnScopeKey(session.sessionEpoch, resolvedTurnId))
        session.inFlightTurns.delete(resolvedTurnId)
      }
      if (resolvedRequestId) {
        terminatedRequestKeys.add(requestScopeKey(session.sessionEpoch, resolvedRequestId))
        session.inFlightRequests.delete(resolvedRequestId)
      }
      if (!sanitized.turnId || session.activeTurnId === resolvedTurnId) {
        session.activeTurnId = null
      }
      if (
        (resolvedRequestId !== undefined && session.activeRequestId === resolvedRequestId)
        || (resolvedRequestId === undefined && matchedActiveTurn)
      ) {
        session.activeRequestId = null
      }
      if (session.inFlightRequests.size === 0 && session.inFlightTurns.size === 0 && session.activeTurnId === null) {
        session.acceptingEvents = false
      }
      for (const [key, record] of pendingApprovals.entries()) {
        if (
          record.sessionEpoch === session.sessionEpoch
          && record.nativeSessionId === sanitized.nativeSessionId
          && (
            (resolvedTurnId && record.turnId === resolvedTurnId)
            || (resolvedRequestId && record.requestId === resolvedRequestId)
          )
        ) {
          pendingApprovals.delete(key)
        }
      }
    } else if (sanitized.type === 'disconnected') {
      activeSessions.delete(sanitized.nativeSessionId)
      retireSessionState(session, 'closed')
    }

    emitToListeners(sanitized)
  })

  async function fetchNormalizedOptions(
    input?: NativeChatReadOptionsInput,
  ): Promise<NativeChatResult<NativeChatProviderOptions>> {
    try {
      const raw = await adapter.readOptions(input)
      return {
        ok: true,
        data: normalizeNativeChatProviderOptions(raw),
      }
    } catch (error) {
      return toErrorResult(error)
    }
  }

  function resolveExecutionOptions(
    providerOptions: NativeChatProviderOptions,
    params: {
      readonly requestedModelId: string | null | undefined
      readonly requestedEffort: string | null | undefined
      readonly explicitPermissionMode: ChatPermissionMode | null | undefined
      readonly storedPermissionMode: unknown
      readonly sessionPermissionMode: ChatPermissionMode | null | undefined
      readonly requestedInteractionMode: ChatInteractionMode | null | undefined
      readonly defaultInteractionMode: ChatInteractionMode | null
      readonly hasImageAttachment?: boolean
    },
  ):
    | {
        readonly ok: true
        readonly modelId: string | null
        readonly reasoningEffort: string | null
        readonly permissionMode: ChatPermissionMode
        readonly interactionMode: ChatInteractionMode | null
      }
    | { readonly ok: false; readonly error: NativeChatResult<never> } {
    // 1. 模型一致性校验
    let resolvedModelId: string | null = null
    let matchedModel = null
    if (params.requestedModelId !== undefined && params.requestedModelId !== null) {
      const trimmedModel = params.requestedModelId.trim()
      if (!trimmedModel) {
        return { ok: false, error: makeGuardError('MODEL_UNAVAILABLE', '所选模型标识不能为空。') }
      }
      matchedModel = providerOptions.models.find((m) => m.id === trimmedModel) ?? null
      if (!matchedModel) {
        return {
          ok: false,
          error: makeGuardError('MODEL_UNAVAILABLE', `当前工具不支持所选模型（${trimmedModel}）。`),
        }
      }
      resolvedModelId = matchedModel.id
    } else if (providerOptions.defaultModelId !== null) {
      matchedModel = providerOptions.models.find((m) => m.id === providerOptions.defaultModelId) ?? null
      resolvedModelId = matchedModel ? matchedModel.id : null
    }

    if (params.hasImageAttachment && matchedModel && !matchedModel.supportsImages) {
      return {
        ok: false,
        error: makeGuardError('ATTACHMENT_IMAGES_UNSUPPORTED', `模型 ${matchedModel.displayName} 仅支持文字输入，无法附带图片。`),
      }
    }

    // 2. 思考强度一致性校验（单模型显式返回 null 时绝不越级回退到全局 providerOptions）
    const availableEfforts = matchedModel
      ? (matchedModel.supportsReasoningEffort
          ? (matchedModel.reasoningEfforts !== undefined
              ? matchedModel.reasoningEfforts
              : (providerOptions.effortOptions ?? null))
          : null)
      : (providerOptions.effortOptions ?? null)
    const defaultEffortCandidate = matchedModel
      ? (matchedModel.defaultReasoningEffort !== undefined
          ? matchedModel.defaultReasoningEffort
          : (providerOptions.defaultEffort ?? null))
      : (providerOptions.defaultEffort ?? null)

    let resolvedEffort: string | null = null
    if (params.requestedEffort !== undefined && params.requestedEffort !== null) {
      const trimmedEffort = typeof params.requestedEffort === 'string' ? params.requestedEffort.trim() : ''
      if (
        (matchedModel && !matchedModel.supportsReasoningEffort)
        || !trimmedEffort
        || !availableEfforts
        || !availableEfforts.some((entry) => entry.id === trimmedEffort)
      ) {
        return {
          ok: false,
          error: makeGuardError('EFFORT_UNSUPPORTED', '当前模型不支持所选思考强度。'),
        }
      }
      resolvedEffort = trimmedEffort
    } else if (
      defaultEffortCandidate
      && availableEfforts
      && availableEfforts.some((entry) => entry.id === defaultEffortCandidate)
    ) {
      resolvedEffort = defaultEffortCandidate
    }

    // 3. 权限档位一致性与严格回落规则
    const storedCandidate = params.storedPermissionMode !== undefined
      ? params.storedPermissionMode
      : params.sessionPermissionMode
    const permissionResolution = resolveNativeChatPermissionMode(
      providerOptions.permissionModes,
      storedCandidate,
      params.explicitPermissionMode,
    )
    if (!permissionResolution.ok) {
      if (permissionResolution.errorCode === 'PERMISSION_MODE_REQUIRED') {
        return {
          ok: false,
          error: makeGuardError(
            'PERMISSION_MODE_REQUIRED',
            '当前工具不支持默认询问档位（ask），必须先选择受支持的权限档位后再继续。',
          ),
        }
      }
      return {
        ok: false,
        error: makeGuardError(
          'PERMISSION_MODE_UNSUPPORTED',
          '当前工具不支持所选权限档位，请重新选择受支持的权限档位。',
        ),
      }
    }

    // 4. 交互方式（default / plan）与权限档位正交校验
    let resolvedInteractionMode: ChatInteractionMode | null = params.defaultInteractionMode
    if (params.requestedInteractionMode !== undefined && params.requestedInteractionMode !== null) {
      if (
        !providerOptions.interactionModeSupport.supported
        || !isInteractionMode(params.requestedInteractionMode)
        || !providerOptions.interactionModeSupport.modes.includes(params.requestedInteractionMode)
      ) {
        return {
          ok: false,
          error: makeGuardError('INTERACTION_MODE_UNSUPPORTED', '当前工具不支持所选交互方式。'),
        }
      }
      resolvedInteractionMode = params.requestedInteractionMode
    } else if (resolvedInteractionMode === null && providerOptions.interactionModeSupport.supported) {
      resolvedInteractionMode = providerOptions.interactionModeSupport.defaultMode
    }

    return {
      ok: true,
      modelId: resolvedModelId,
      reasoningEffort: resolvedEffort,
      permissionMode: permissionResolution.mode,
      interactionMode: resolvedInteractionMode,
    }
  }

  async function invokeForceTerminate(closeOpts?: NativeChatCloseOptions): Promise<void> {
    await Promise.allSettled([
      Promise.resolve().then(() => adapter.forceTerminate?.(closeOpts)),
      Promise.resolve().then(() => options.onForceTerminate?.(closeOpts)),
    ])
  }

  async function closeWithTimeout(
    closeOpts: NativeChatCloseOptions,
  ): Promise<NativeChatResult<NativeChatCloseResult>> {
    const timeoutMs = normalizeCloseTimeoutMs(closeOpts.timeoutMs, defaultCloseTimeoutMs)
    const normalizedCloseOptions: NativeChatCloseOptions = {
      ...closeOpts,
      timeoutMs,
    }
    let timer: ReturnType<typeof setTimeout> | null = null
    const closePromise = Promise.resolve().then(() => adapter.close(normalizedCloseOptions))

    type RaceOutcome =
      | { readonly kind: 'settled'; readonly res: NativeChatCloseResult | void }
      | { readonly kind: 'rejected'; readonly error: unknown }
      | { readonly kind: 'timeout' }

    const wrappedClose: Promise<RaceOutcome> = closePromise.then(
      (res) => ({ kind: 'settled' as const, res }),
      (error) => ({ kind: 'rejected' as const, error }),
    )

    const timeoutPromise = new Promise<RaceOutcome>((resolve) => {
      timer = setTimeout(() => {
        resolve({ kind: 'timeout' })
      }, timeoutMs)
      timer.unref?.()
    })

    const outcome = await Promise.race([wrappedClose, timeoutPromise])
    if (timer) clearTimeout(timer)

    if (outcome.kind === 'timeout') {
      await invokeForceTerminate(normalizedCloseOptions)
      return {
        ok: true,
        data: {
          closed: true,
          forced: true,
          timedOut: true,
        },
      }
    }

    if (outcome.kind === 'rejected') {
      await invokeForceTerminate(normalizedCloseOptions)
      return toErrorResult(outcome.error)
    }

    const settled = outcome.res
    if (settled && typeof settled === 'object') {
      return {
        ok: true,
        data: {
          closed: settled.closed,
          forced: Boolean(settled.forced),
          timedOut: Boolean(settled.timedOut),
        },
      }
    }
    return {
      ok: true,
      data: {
        closed: true,
        forced: false,
        timedOut: false,
      },
    }
  }

  async function readOptions(
    input?: NativeChatReadOptionsInput,
  ): Promise<NativeChatResult<NativeChatProviderOptions>> {
    if (closed) {
      return makeGuardError('PROVIDER_UNAVAILABLE', '原生对话适配器已关闭，无法读取配置项。')
    }
    return await fetchNormalizedOptions(input)
  }

  async function openOrResumeSession(
    input: NativeChatOpenOrResumeSessionInput,
  ): Promise<NativeChatResult<NativeChatSessionHandle>> {
    if (closed) {
      return makeGuardError('PROVIDER_UNAVAILABLE', '原生对话适配器已关闭，无法打开会话。')
    }
    if (!input || typeof input !== 'object') {
      return makeGuardError('INVALID_INPUT', '会话参数格式有误。')
    }
    const projectFolder = typeof input.projectFolder === 'string' ? input.projectFolder.trim() : ''
    if (!projectFolder) {
      return makeGuardError('INVALID_INPUT', '项目目录不能为空。')
    }
    if (input.sessionRevision !== undefined && input.sessionRevision !== sessionRevision) {
      return makeGuardError('ACCOUNT_SWITCHED', '账号或会话版本已切换，无法打开旧版本会话。')
    }

    const entryRevision = sessionRevision
    const optionsResult = await fetchNormalizedOptions({
      projectFolder,
      ...(input.modelId ? { modelId: input.modelId } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    })
    if (!optionsResult.ok) return optionsResult
    if (closed) {
      return makeGuardError('PROVIDER_UNAVAILABLE', '原生对话适配器已关闭，无法打开会话。')
    }
    if (entryRevision !== sessionRevision) {
      return makeGuardError('ACCOUNT_SWITCHED', '账号或会话版本已切换，已中止打开会话。')
    }

    const hasStoredModeField = Object.prototype.hasOwnProperty.call(input, 'storedPermissionMode')
    const resolved = resolveExecutionOptions(optionsResult.data, {
      requestedModelId: input.modelId,
      requestedEffort: input.reasoningEffort,
      explicitPermissionMode: input.permissionMode,
      storedPermissionMode: hasStoredModeField ? input.storedPermissionMode : undefined,
      sessionPermissionMode: undefined,
      requestedInteractionMode: input.interactionMode,
      defaultInteractionMode: null,
    })
    if (!resolved.ok) return resolved.error

    try {
      const handle = await adapter.openOrResumeSession({
        projectFolder,
        modelId: resolved.modelId,
        reasoningEffort: resolved.reasoningEffort,
        permissionMode: resolved.permissionMode,
        interactionMode: resolved.interactionMode,
        ...(input.nativeSessionId !== undefined ? { nativeSessionId: input.nativeSessionId } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      })
      if (closed || entryRevision !== sessionRevision) {
        // 若在异步打开期间发生关闭或切号，先对返回值做空值保护再走统一超时强杀清理新开会话。
        const cleanupSessionId =
          handle && typeof handle.nativeSessionId === 'string' && handle.nativeSessionId.trim()
            ? handle.nativeSessionId.trim()
            : undefined
        if (cleanupSessionId) {
          await closeWithTimeout({
            nativeSessionId: cleanupSessionId,
            timeoutMs: normalizeCloseTimeoutMs(input.timeoutMs, defaultCloseTimeoutMs),
            reason: closed ? 'shutdown' : 'account-switched',
          }).catch(() => undefined)
        }
        return closed
          ? makeGuardError('PROVIDER_UNAVAILABLE', '原生对话适配器已关闭，已收回会话。')
          : makeGuardError('ACCOUNT_SWITCHED', '账号或会话版本已切换，已中止会话打开。')
      }
      if (!handle || typeof handle.nativeSessionId !== 'string' || !handle.nativeSessionId.trim()) {
        return makeGuardError('PROVIDER_RESPONSE_FAILED', '上游工具未返回有效的原生会话标识。')
      }

      const previousSession = activeSessions.get(handle.nativeSessionId)
      if (previousSession) {
        activeSessions.delete(handle.nativeSessionId)
        retireSessionState(previousSession, 'closed')
      }

      const epoch = ++sessionEpochCounter
      retiredSessionReasons.delete(handle.nativeSessionId)
      activeSessions.set(handle.nativeSessionId, {
        nativeSessionId: handle.nativeSessionId,
        sessionEpoch: epoch,
        revision: entryRevision,
        projectFolder,
        modelId: handle.modelId !== undefined ? handle.modelId : resolved.modelId,
        reasoningEffort: handle.reasoningEffort !== undefined ? handle.reasoningEffort : resolved.reasoningEffort,
        permissionMode: handle.permissionMode ?? resolved.permissionMode,
        interactionMode: handle.interactionMode !== undefined ? handle.interactionMode : resolved.interactionMode,
        acceptingEvents: true,
        stopSequence: 0,
        activeTurnId: null,
        activeRequestId: null,
        inFlightRequests: new Map(),
        inFlightTurns: new Map(),
        stoppedRequestIds: new Set(),
      })

      return {
        ok: true,
        data: {
          nativeSessionId: handle.nativeSessionId,
          resumed: Boolean(handle.resumed),
          projectFolder,
          modelId: handle.modelId !== undefined ? handle.modelId : resolved.modelId,
          reasoningEffort: handle.reasoningEffort !== undefined ? handle.reasoningEffort : resolved.reasoningEffort,
          permissionMode: handle.permissionMode ?? resolved.permissionMode,
          interactionMode: handle.interactionMode !== undefined ? handle.interactionMode : resolved.interactionMode,
        },
      }
    } catch (error) {
      return toErrorResult(error)
    }
  }

  function returnDeduplicatedRequest(
    existing: ExecutedRequestEntry,
    currentSession: ActiveSessionState,
    currentRevision: number,
  ): Promise<NativeChatResult<NativeChatSendMessageResult>> {
    if (existing.revision !== currentRevision || existing.sessionEpoch !== currentSession.sessionEpoch) {
      return Promise.resolve(
        makeGuardError('ACCOUNT_SWITCHED', '账号会话已切换，原请求编号已失效。'),
      )
    }
    if (existing.status === 'in-flight') {
      return existing.promise.then((res) =>
        res.ok
          ? { ok: true, data: { ...res.data, deduplicated: true } }
          : res,
      )
    }
    return Promise.resolve(
      existing.result.ok
        ? { ok: true, data: { ...existing.result.data, deduplicated: true } }
        : existing.result,
    )
  }

  async function sendMessage(
    input: NativeChatSendMessageInput,
  ): Promise<NativeChatResult<NativeChatSendMessageResult>> {
    if (!input || typeof input !== 'object') {
      return makeGuardError('INVALID_INPUT', '发送消息参数格式有误。')
    }
    const requestId = typeof input.requestId === 'string' ? input.requestId.trim() : ''
    if (!requestId) {
      return makeGuardError('INVALID_INPUT', '发送消息必须提供非空的幂等请求标识（requestId）。')
    }

    if (closed) {
      return makeGuardError('PROVIDER_UNAVAILABLE', '原生对话适配器已关闭，无法发送消息。')
    }

    const nativeSessionId = typeof input.nativeSessionId === 'string' ? input.nativeSessionId.trim() : ''
    if (!nativeSessionId) {
      return makeGuardError('INVALID_INPUT', '原生会话标识不能为空。')
    }
    if (typeof input.text !== 'string') {
      return makeGuardError('INVALID_INPUT', '消息正文必须为文本字符串。')
    }

    const session = activeSessions.get(nativeSessionId)
    if (!session) {
      const retiredReason = retiredSessionReasons.get(nativeSessionId)
      if (retiredReason === 'account-switched') {
        return makeGuardError('ACCOUNT_SWITCHED', '账号已切换，该对话会话已失效。')
      }
      return makeGuardError('CONVERSATION_NOT_FOUND', '未找到对应的活跃原生会话，请重新打开会话。')
    }

    const cacheKey = requestScopeKey(session.sessionEpoch, requestId)
    const existingBeforeValidation = executedRequests.get(cacheKey)
    if (existingBeforeValidation) {
      return await returnDeduplicatedRequest(existingBeforeValidation, session, sessionRevision)
    }
    if (terminatedRequestKeys.has(cacheKey) || session.stoppedRequestIds.has(requestId)) {
      return makeGuardError('TURN_NOT_RUNNING', '该请求所属轮次已停止，请使用新的 requestId 重新发送。')
    }

    const entryRevision = sessionRevision
    const entryStopSeq = session.stopSequence
    const optionsResult = await fetchNormalizedOptions({
      projectFolder: session.projectFolder,
      ...(input.modelId !== undefined ? { modelId: input.modelId } : session.modelId ? { modelId: session.modelId } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    })
    if (!optionsResult.ok) return optionsResult

    // 异步读取配置后复检关闭、切号、并发重复 requestId 与停止态，防止窗口期竞态穿透。
    if (closed) {
      return makeGuardError('PROVIDER_UNAVAILABLE', '原生对话适配器已关闭，无法发送消息。')
    }
    if (entryRevision !== sessionRevision || activeSessions.get(nativeSessionId) !== session) {
      return makeGuardError('ACCOUNT_SWITCHED', '账号或会话状态已切换，已取消本次发送。')
    }
    const existingAfterOptions = executedRequests.get(cacheKey)
    if (existingAfterOptions) {
      return await returnDeduplicatedRequest(existingAfterOptions, session, sessionRevision)
    }
    if (
      session.stopSequence !== entryStopSeq
      || terminatedRequestKeys.has(cacheKey)
      || session.stoppedRequestIds.has(requestId)
    ) {
      terminatedRequestKeys.add(cacheKey)
      session.stoppedRequestIds.add(requestId)
      return makeGuardError('TURN_NOT_RUNNING', '该轮次已在发送前被停止。')
    }

    const hasStoredModeField = Object.prototype.hasOwnProperty.call(input, 'storedPermissionMode')
    const hasImageAttachment = Boolean(input.attachments?.some((item) => item.kind === 'image'))
    const resolved = resolveExecutionOptions(optionsResult.data, {
      requestedModelId: input.modelId !== undefined ? input.modelId : session.modelId,
      requestedEffort: input.reasoningEffort !== undefined ? input.reasoningEffort : session.reasoningEffort,
      explicitPermissionMode: input.permissionMode,
      storedPermissionMode: hasStoredModeField && input.storedPermissionMode !== undefined
        ? input.storedPermissionMode
        : hasStoredModeField && input.storedPermissionMode === null
          ? null
          : session.permissionMode,
      sessionPermissionMode: session.permissionMode,
      requestedInteractionMode: input.interactionMode,
      defaultInteractionMode: session.interactionMode,
      hasImageAttachment,
    })
    if (!resolved.ok) return resolved.error

    // 未获上游成功受理前，绝不覆写会话选项、activeRequestId 或全局 acceptingEvents。
    session.inFlightRequests.set(requestId, entryStopSeq)

    const executionPromise: Promise<NativeChatResult<NativeChatSendMessageResult>> = (async () => {
      try {
        const result = await adapter.sendMessage({
          requestId,
          nativeSessionId,
          text: input.text,
          ...(input.turnId ? { turnId: input.turnId } : {}),
          modelId: resolved.modelId,
          reasoningEffort: resolved.reasoningEffort,
          permissionMode: resolved.permissionMode,
          interactionMode: resolved.interactionMode,
          ...(input.attachments ? { attachments: input.attachments } : {}),
          ...(input.skillIds ? { skillIds: input.skillIds } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        })

        session.inFlightRequests.delete(requestId)
        const wasStoppedOrSwitched =
          closed
          || entryRevision !== sessionRevision
          || activeSessions.get(nativeSessionId) !== session
          || session.stopSequence !== entryStopSeq
          || session.stoppedRequestIds.has(requestId)
        const alreadyTerminatedByEvent =
          (Boolean(result.turnId) && terminatedTurnKeys.has(turnScopeKey(session.sessionEpoch, result.turnId)))
          || terminatedRequestKeys.has(cacheKey)

        if (wasStoppedOrSwitched) {
          if (result.turnId) {
            terminatedTurnKeys.add(turnScopeKey(session.sessionEpoch, result.turnId))
            session.inFlightTurns.delete(result.turnId)
          }
          if (session.activeTurnId === result.turnId) {
            session.activeTurnId = null
          }
          if (session.activeRequestId === requestId) {
            session.activeRequestId = null
          }
        } else {
          session.modelId = resolved.modelId
          session.reasoningEffort = resolved.reasoningEffort
          session.permissionMode = resolved.permissionMode
          session.interactionMode = resolved.interactionMode
          if (!alreadyTerminatedByEvent) {
            session.acceptingEvents = true
            session.activeRequestId = requestId
            if (result.turnId) {
              session.activeTurnId = result.turnId
            }
          }
        }

        const settled: NativeChatResult<NativeChatSendMessageResult> = {
          ok: true,
          data: {
            requestId: result.requestId || requestId,
            nativeSessionId: result.nativeSessionId || nativeSessionId,
            turnId: result.turnId,
            accepted: true,
          },
        }
        executedRequests.set(cacheKey, {
          status: 'settled',
          revision: entryRevision,
          sessionEpoch: session.sessionEpoch,
          result: settled,
        })
        return settled
      } catch (error) {
        session.inFlightRequests.delete(requestId)
        for (const [linkedTurnId, linkedReqId] of session.inFlightTurns.entries()) {
          if (linkedReqId === requestId) {
            session.inFlightTurns.delete(linkedTurnId)
            terminatedTurnKeys.add(turnScopeKey(session.sessionEpoch, linkedTurnId))
            if (session.activeTurnId === linkedTurnId) {
              session.activeTurnId = null
            }
          }
        }
        if (session.activeRequestId === requestId) {
          session.activeRequestId = null
        }
        // 严格零自动重试：记录本次失败结果，且绝不破坏前序活跃或停止态。
        const failed = toErrorResult(error)
        executedRequests.set(cacheKey, {
          status: 'settled',
          revision: entryRevision,
          sessionEpoch: session.sessionEpoch,
          result: failed,
        })
        return failed
      }
    })()

    executedRequests.set(cacheKey, {
      status: 'in-flight',
      revision: entryRevision,
      sessionEpoch: session.sessionEpoch,
      promise: executionPromise,
    })

    return await executionPromise
  }

  async function stopTurn(
    input: NativeChatStopTurnInput,
  ): Promise<NativeChatResult<NativeChatStopTurnResult>> {
    if (!input || typeof input !== 'object') {
      return makeGuardError('INVALID_INPUT', '停止参数格式有误。')
    }
    const nativeSessionId = typeof input.nativeSessionId === 'string' ? input.nativeSessionId.trim() : ''
    if (!nativeSessionId) {
      return makeGuardError('INVALID_INPUT', '原生会话标识不能为空。')
    }

    const session = activeSessions.get(nativeSessionId)
    if (!session) {
      const retiredReason = retiredSessionReasons.get(nativeSessionId)
      if (retiredReason === 'account-switched') {
        return makeGuardError('ACCOUNT_SWITCHED', '账号已切换，该对话已终止。')
      }
      if (closed || retiredReason === 'closed') {
        return makeGuardError('TURN_NOT_RUNNING', '会话已关闭，没有进行中的回答轮次。')
      }
      return makeGuardError('CONVERSATION_NOT_FOUND', '未找到对应的原生对话会话。')
    }

    // 仅当未指定 turnId 或精确命中当前活跃/在途 turnId 时才关停会话事件闸门，避免误杀并发刚发起的新轮次。
    const linkedInFlightRequest = input.turnId ? session.inFlightTurns.get(input.turnId) : undefined
    const targetsActiveTurn =
      !input.turnId
      || (session.activeTurnId !== null && input.turnId === session.activeTurnId)
      || linkedInFlightRequest !== undefined
    const targetTurnId = input.turnId ?? session.activeTurnId ?? undefined
    const targetRequestId =
      input.requestId
      ?? linkedInFlightRequest
      ?? (targetsActiveTurn ? session.activeRequestId : null)
      ?? undefined

    if (targetsActiveTurn) {
      session.acceptingEvents = false
      session.stopSequence += 1
    }
    if (targetTurnId) {
      terminatedTurnKeys.add(turnScopeKey(session.sessionEpoch, targetTurnId))
      session.inFlightTurns.delete(targetTurnId)
    }
    if (targetRequestId) {
      terminatedRequestKeys.add(requestScopeKey(session.sessionEpoch, targetRequestId))
      session.stoppedRequestIds.add(targetRequestId)
      session.inFlightRequests.delete(targetRequestId)
    }
    if (!input.turnId) {
      if (session.activeTurnId) terminatedTurnKeys.add(turnScopeKey(session.sessionEpoch, session.activeTurnId))
      if (session.activeRequestId) {
        terminatedRequestKeys.add(requestScopeKey(session.sessionEpoch, session.activeRequestId))
        session.stoppedRequestIds.add(session.activeRequestId)
      }
      for (const turnId of session.inFlightTurns.keys()) {
        terminatedTurnKeys.add(turnScopeKey(session.sessionEpoch, turnId))
      }
      for (const reqId of session.inFlightRequests.keys()) {
        terminatedRequestKeys.add(requestScopeKey(session.sessionEpoch, reqId))
        session.stoppedRequestIds.add(reqId)
      }
      session.inFlightTurns.clear()
      session.inFlightRequests.clear()
      session.activeTurnId = null
      session.activeRequestId = null
    } else if (targetsActiveTurn) {
      if (session.activeTurnId === input.turnId) {
        session.activeTurnId = null
      }
      if (targetRequestId && session.activeRequestId === targetRequestId) {
        session.activeRequestId = null
      }
    }

    try {
      const res = await adapter.stopTurn({
        nativeSessionId,
        ...(targetTurnId ? { turnId: targetTurnId } : {}),
        ...(targetRequestId ? { requestId: targetRequestId } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      })
      if (res.stoppedTurnId) {
        terminatedTurnKeys.add(turnScopeKey(session.sessionEpoch, res.stoppedTurnId))
      }
      return {
        ok: true,
        data: res,
      }
    } catch (error) {
      return toErrorResult(error)
    }
  }

  async function respondApproval(
    input: NativeChatRespondApprovalInput,
  ): Promise<NativeChatResult<NativeChatRespondApprovalResult>> {
    if (!input || typeof input !== 'object') {
      return makeGuardError('INVALID_INPUT', '授权响应参数格式有误。')
    }
    const nativeSessionId = typeof input.nativeSessionId === 'string' ? input.nativeSessionId.trim() : ''
    const approvalId = typeof input.approvalId === 'string' ? input.approvalId.trim() : ''
    if (!nativeSessionId || !approvalId) {
      return makeGuardError('INVALID_INPUT', '会话标识与授权请求标识均不能为空。')
    }

    if ((input.decision as string) === 'allow-always') {
      return makeGuardError('PERMISSION_MODE_UNSUPPORTED', '当前操作仅支持单次允许（allow-once）或拒绝（deny），不支持始终允许。')
    }
    if (input.decision !== 'allow-once' && input.decision !== 'deny') {
      return makeGuardError('INVALID_INPUT', '授权决定仅允许 allow-once 或 deny。')
    }

    if (closed) {
      return makeGuardError('INTERACTIVE_REQUEST_EXPIRED', '会话已关闭，该授权请求已失效。')
    }

    const session = activeSessions.get(nativeSessionId)
    if (!session) {
      if (retiredSessionReasons.get(nativeSessionId) === 'account-switched') {
        return makeGuardError('ACCOUNT_SWITCHED', '账号已切换，原授权请求已失效。')
      }
      return makeGuardError('INTERACTIVE_REQUEST_EXPIRED', '对话会话已结束，该授权请求已过期。')
    }

    const scopedApprovalKey = approvalScopeKey(session.sessionEpoch, approvalId)
    if (resolvedApprovalKeys.has(scopedApprovalKey) || inFlightApprovalKeys.has(scopedApprovalKey)) {
      return makeGuardError('INTERACTIVE_REQUEST_EXPIRED', '该授权请求已处理完成，不可重复提交。')
    }

    if (!session.acceptingEvents && session.inFlightRequests.size === 0) {
      return makeGuardError('INTERACTIVE_REQUEST_EXPIRED', '当前轮次已停止，该授权请求已失效。')
    }
    if (input.turnId && terminatedTurnKeys.has(turnScopeKey(session.sessionEpoch, input.turnId))) {
      return makeGuardError('INTERACTIVE_REQUEST_EXPIRED', '目标轮次已结束，该授权请求已过期。')
    }

    const recordedApproval = pendingApprovals.get(scopedApprovalKey)
    if (recordedApproval) {
      if (
        recordedApproval.revision !== sessionRevision
        || recordedApproval.sessionEpoch !== session.sessionEpoch
        || recordedApproval.nativeSessionId !== nativeSessionId
      ) {
        return makeGuardError('ACCOUNT_SWITCHED', '会话状态已变更，原授权请求已失效。')
      }
      if (
        (recordedApproval.turnId && terminatedTurnKeys.has(turnScopeKey(session.sessionEpoch, recordedApproval.turnId)))
        || (recordedApproval.requestId && terminatedRequestKeys.has(requestScopeKey(session.sessionEpoch, recordedApproval.requestId)))
      ) {
        return makeGuardError('INTERACTIVE_REQUEST_EXPIRED', '所属轮次已结束，该授权请求已失效。')
      }
    }

    inFlightApprovalKeys.add(scopedApprovalKey)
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
      pendingApprovals.delete(scopedApprovalKey)
      resolvedApprovalKeys.add(scopedApprovalKey)
      return {
        ok: true,
        data: result,
      }
    } catch (error) {
      return toErrorResult(error)
    } finally {
      inFlightApprovalKeys.delete(scopedApprovalKey)
    }
  }

  async function close(
    closeOptions?: NativeChatCloseOptions,
  ): Promise<NativeChatResult<NativeChatCloseResult>> {
    const targetSessionId = typeof closeOptions?.nativeSessionId === 'string' && closeOptions.nativeSessionId.trim()
      ? closeOptions.nativeSessionId.trim()
      : undefined
    const timeoutMs = normalizeCloseTimeoutMs(closeOptions?.timeoutMs, defaultCloseTimeoutMs)
    const normalizedCloseOptions: NativeChatCloseOptions = {
      ...(targetSessionId ? { nativeSessionId: targetSessionId } : {}),
      timeoutMs,
      ...(closeOptions?.reason ? { reason: closeOptions.reason } : {}),
    }

    // 单会话关闭与整宿主关闭都立即锁死对应事件的外部投递。
    if (targetSessionId) {
      const session = activeSessions.get(targetSessionId)
      if (session) {
        activeSessions.delete(targetSessionId)
        retireSessionState(session, closeOptions?.reason === 'account-switched' ? 'account-switched' : 'closed')
      } else {
        retiredSessionReasons.set(targetSessionId, closeOptions?.reason === 'account-switched' ? 'account-switched' : 'closed')
      }
      for (const [approvalId, record] of pendingApprovals.entries()) {
        if (record.nativeSessionId === targetSessionId) {
          pendingApprovals.delete(approvalId)
        }
      }
      return await closeWithTimeout(normalizedCloseOptions)
    }

    if (closed && !inFlightFullClose) {
      return {
        ok: true,
        data: { closed: true, forced: false, timedOut: false },
      }
    }
    if (inFlightFullClose) {
      return await inFlightFullClose
    }
    closed = true
    retireAllSessions(closeOptions?.reason === 'account-switched' ? 'account-switched' : 'closed')
    unsubscribeUpstream()

    const runClose = closeWithTimeout(normalizedCloseOptions)
    inFlightFullClose = runClose.finally(() => {
      inFlightFullClose = null
    })
    return await inFlightFullClose
  }

  async function shutdown(
    shutdownOptions?: Omit<NativeChatCloseOptions, 'reason'>,
  ): Promise<NativeChatResult<NativeChatCloseResult>> {
    return await close({
      ...shutdownOptions,
      reason: 'shutdown',
    })
  }

  function notifySessionRevisionChanged(nextRevision?: number): void {
    if (typeof nextRevision === 'number' && Number.isSafeInteger(nextRevision) && nextRevision > sessionRevision) {
      sessionRevision = nextRevision
    } else {
      sessionRevision += 1
    }
    retireAllSessions('account-switched')
  }

  function accountSwitched(): void {
    notifySessionRevisionChanged()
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
