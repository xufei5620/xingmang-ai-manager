import { randomUUID } from 'node:crypto'
import {
  classifyRelayQuotaFailure,
  classifySub2apiBillingFailure,
} from '../../relay-quota-failure'
import type { ResolveCliCommandOptions } from '../../tool-installation'
import type { WindowsCliExecutionMode } from '../../windows-elevation'
import {
  buildWhitelistedAdapterEvent,
  clearStreamBuffers,
  createStreamBuffers,
  redactChatContentText,
  type ContentRedactionContext,
  type NativeChatStreamBuffers,
} from '../events'
import { normalizeNativeChatTokenUsage } from '../options'
import {
  DEFAULT_UNCONSTRAINED_READ_WARNING,
  NATIVE_CHAT_CUSTOMER_MESSAGES,
  NativeChatAdapterError,
  mapErrorToNativeChatError,
  normalizePermissionBoundaryEntry,
  type ChatInteractionMode,
  type ChatPermissionMode,
  type NativeChatActionCompletedEvent,
  type NativeChatActionStartedEvent,
  type NativeChatAdapterEvent,
  type NativeChatAdapterOpenOrResumeSessionInput,
  type NativeChatAdapterSendMessageInput,
  type NativeChatAdapterSendMessageResult,
  type NativeChatCloseOptions,
  type NativeChatCloseResult,
  type NativeChatEffortOption,
  type NativeChatErrorCode,
  type NativeChatModelOption,
  type NativeChatNormalizedError,
  type NativeChatPermissionBoundaryEntry,
  type NativeChatProviderAdapter,
  type NativeChatProviderOptions,
  type NativeChatReadOptionsInput,
  type NativeChatRespondApprovalInput,
  type NativeChatRespondApprovalResult,
  type NativeChatSessionHandle,
  type NativeChatStopTurnInput,
  type NativeChatStopTurnResult,
  type NativeChatTokenUsage,
  type UiUnsubscribe,
} from '../types'
import {
  mergeAnthropicTokenUsage,
  redactClaudeDiagnosticString,
  redactUnknownValue,
  startClaudeLoopbackGateway,
  type ClaudeLoopbackGateway,
  type ClaudeUpstreamCredentials,
  type RawAnthropicUsageAccumulator,
} from './loopback-gateway'
import {
  buildClaudeChildEnvironment,
  mapExecutionModeToWindowsCliMode,
  queryClaudeCliVersion,
  resolveClaudeCliExecutable,
  writeClaudeSettingsFile,
  type ClaudeCliCapabilities,
  type ClaudeSettingsFileHandle,
  type ClaudeWirePermissionMode,
  type PosixSettingsRootFsSeams,
  type QueryClaudeVersionDependencies,
  type ResolveClaudeExecutableDependencies,
  type ResolvedClaudeCliExecutable,
} from './settings-config'
import {
  buildClaudeStreamArgs,
  spawnClaudeStreamClient,
  type ClaudeInboundControlRequest,
  type ClaudeStreamClient,
  type SpawnClaudeStreamClientOptions,
} from './stream-client'

export const CLAUDE_PERMISSION_BOUNDARIES: readonly NativeChatPermissionBoundaryEntry[] = [
  normalizePermissionBoundaryEntry({
    mode: 'ask',
    readScope: 'unconstrained-machine',
    readScopeDescription: '读取操作未限制在当前目录内，默认读取工具可访问本机其他可读路径。',
    writeScope: 'ask-each-time',
    writeScopeDescription: '修改文件、写入文件与执行命令前，均需逐次确认后才允许继续。',
    evidenceRef: 'electron/native-chat/claude/adapter.ts#CLAUDE_PERMISSION_BOUNDARIES & docs/1.0/m1-02-claude-permission-boundaries.md',
    unconstrainedWarning: DEFAULT_UNCONSTRAINED_READ_WARNING,
  }),
  normalizePermissionBoundaryEntry({
    mode: 'accept-edits',
    readScope: 'unconstrained-machine',
    readScopeDescription: '读取操作未限制在当前目录内，默认读取工具可访问本机其他可读路径。',
    writeScope: 'workspace-and-approved',
    writeScopeDescription: '自动允许编辑当前目录及已放行路径内的文件，执行命令与目录外修改仍需逐次确认。',
    evidenceRef: 'electron/native-chat/claude/adapter.ts#CLAUDE_PERMISSION_BOUNDARIES & docs/1.0/m1-02-claude-permission-boundaries.md',
    unconstrainedWarning: DEFAULT_UNCONSTRAINED_READ_WARNING,
  }),
  normalizePermissionBoundaryEntry({
    mode: 'auto',
    readScope: 'unconstrained-machine',
    readScopeDescription: '读取操作未限制在当前目录内，默认读取工具可访问本机其他可读路径。',
    writeScope: 'workspace-and-approved',
    writeScopeDescription: '仅在工具声明支持且未被策略禁用时可用，由内置安全判断放行低风险变更并拦截高危操作。',
    evidenceRef: 'electron/native-chat/claude/adapter.ts#CLAUDE_PERMISSION_BOUNDARIES & docs/1.0/m1-02-claude-permission-boundaries.md',
    unconstrainedWarning: DEFAULT_UNCONSTRAINED_READ_WARNING,
  }),
  normalizePermissionBoundaryEntry({
    mode: 'full-access',
    readScope: 'unconstrained-machine',
    readScopeDescription: '读取操作未限制在当前目录内，默认读取工具可访问本机其他可读路径。',
    writeScope: 'unconstrained-machine',
    writeScopeDescription: '自动允许绝大多数读写文件与命令执行，范围覆盖本机可访问位置，仅交互问答与方案确认仍停下询问。',
    evidenceRef: 'electron/native-chat/claude/adapter.ts#CLAUDE_PERMISSION_BOUNDARIES & docs/1.0/m1-02-claude-permission-boundaries.md',
    unconstrainedWarning: DEFAULT_UNCONSTRAINED_READ_WARNING,
  }),
]

const CLAUDE_BOUNDARY_BY_MODE = new Map<ChatPermissionMode, NativeChatPermissionBoundaryEntry>(
  CLAUDE_PERMISSION_BOUNDARIES.map((entry) => [entry.mode, entry]),
)

const DEFAULT_PROBE_TIMEOUT_MS = 15_000
const DEFAULT_CONTROL_TIMEOUT_MS = 15_000
const DEFAULT_STOP_GRACEFUL_TIMEOUT_MS = 1_500
const EFFORT_DISPLAY_LABELS: Record<string, string> = {
  low: '低',
  medium: '中',
  high: '高',
  max: '极高',
}

export interface ClaudeNativeChatAdapterDependencies {
  resolveCredentials: () => Promise<ClaudeUpstreamCredentials | null> | ClaudeUpstreamCredentials | null
  allowLoopbackUpstream?: boolean
  executionMode?: 'same-user' | 'trusted-only'
  windowsExecutionMode?: WindowsCliExecutionMode
  env?: NodeJS.ProcessEnv
  tempRootDir?: string
  posixRootSeams?: PosixSettingsRootFsSeams
  platform?: NodeJS.Platform
  getEffectiveEuid?: () => number | undefined
  resolveCliOptions?: ResolveCliCommandOptions
  resolveCommand?: ResolveClaudeExecutableDependencies['resolveCommand']
  runVersionCommand?: QueryClaudeVersionDependencies['runVersionCommand']
  spawnProcess?: SpawnClaudeStreamClientOptions['spawnProcess']
  execTaskkill?: SpawnClaudeStreamClientOptions['execTaskkill']
  fetchImpl?: typeof fetch
  gatewayRequestTimeoutMs?: number
  probeTimeoutMs?: number
  turnControlTimeoutMs?: number
  stopGracefulTimeoutMs?: number
  onLog?: (level: 'info' | 'warn' | 'error', event: string, meta?: Record<string, unknown>) => void
}

export interface ClaudeNativeChatAdapter extends NativeChatProviderAdapter {
  accountSwitched(options?: NativeChatCloseOptions): Promise<NativeChatCloseResult>
  refreshContextUsage?(nativeSessionId: string): Promise<number | null>
}

interface ProbedCapabilitiesSnapshot {
  capabilities: ClaudeCliCapabilities
  options: NativeChatProviderOptions
  allowFullAccess: boolean
  allowAuto: boolean
}

interface PendingApprovalEntry {
  approvalId: string
  turnId: string
  requestId: string
  toolName: string
  toolUseId: string
  input: Record<string, unknown>
  cancelled: boolean
}

interface ActiveTurnState {
  turnId: string
  requestId: string
  expectedPermissionMode: ChatPermissionMode
  expectedInteractionMode: ChatInteractionMode
  resolvedModelId: string | null
  emittedStarted: boolean
  settled: boolean
  stopping: boolean
  currentStreamMessageId: string
  streamedTextBlocksByMsg: Map<string, Set<number>>
  streamedThinkingBlocksByMsg: Map<string, Set<number>>
  startedToolUseIds: Set<string>
  completedToolUseIds: Set<string>
  toolMetaById: Map<string, { toolName: string; actionType: string; title: string }>
  accumulatedText: string
  pendingSyntheticError: { message: string; code?: NativeChatErrorCode; statusCode?: number } | null
  rawUsageAccumulator: RawAnthropicUsageAccumulator
  usage: NativeChatTokenUsage | undefined
  settleWaiters: Set<() => void>
}

interface ClaudeSessionRuntime {
  nativeSessionId: string
  projectFolder: string
  capabilities: ClaudeCliCapabilities
  resolvedCommand: ResolvedClaudeCliExecutable
  gateway: ClaudeLoopbackGateway
  settingsHandle: ClaudeSettingsFileHandle
  client: ClaudeStreamClient
  streamBuffers: NativeChatStreamBuffers
  allowFullAccess: boolean
  allowAuto: boolean
  currentModelId: string | null
  currentReasoningEffort: string | null
  currentPermissionMode: ChatPermissionMode
  currentInteractionMode: ChatInteractionMode
  observedWirePermissionMode: string | null
  permissionMismatchDetected: boolean
  closed: boolean
  closingPromise: Promise<NativeChatCloseResult> | null
  activeTurn: ActiveTurnState | null
  pendingApprovals: Map<string, PendingApprovalEntry>
  observedCredentialsSecrets: Set<string>
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function clonePlainObject(input: unknown): Record<string, unknown> {
  if (!isPlainRecord(input)) {
    return {}
  }
  return structuredClone(input)
}

export function mapPermissionModeToClaudeWire(
  permissionMode: ChatPermissionMode,
  interactionMode?: ChatInteractionMode | null,
): ClaudeWirePermissionMode {
  if (interactionMode === 'plan') {
    return 'plan'
  }
  switch (permissionMode) {
    case 'ask':
      return 'default'
    case 'accept-edits':
      return 'acceptEdits'
    case 'auto':
      return 'auto'
    case 'full-access':
      return 'bypassPermissions'
  }
}

export function mapClaudeWireModeToPermissionMode(
  wireMode: unknown,
): ChatPermissionMode | 'plan' | 'dontAsk' | null {
  if (typeof wireMode !== 'string') {
    return null
  }
  const normalized = wireMode.trim()
  switch (normalized) {
    case 'default':
      return 'ask'
    case 'acceptEdits':
      return 'accept-edits'
    case 'auto':
      return 'auto'
    case 'bypassPermissions':
      return 'full-access'
    case 'plan':
      return 'plan'
    case 'dontAsk':
      return 'dontAsk'
    default:
      return null
  }
}

function resolveReportedPermissionModeForGuard(
  wireMode: unknown,
  expectedPermissionMode: ChatPermissionMode,
  expectedInteractionMode: ChatInteractionMode,
): { matched: boolean; reportedMode: ChatPermissionMode | undefined } {
  const mapped = mapClaudeWireModeToPermissionMode(wireMode)
  if (mapped === null) {
    return { matched: true, reportedMode: expectedPermissionMode }
  }
  if (mapped === 'dontAsk') {
    return {
      matched: false,
      reportedMode: expectedPermissionMode === 'ask' ? 'full-access' : 'ask',
    }
  }
  if (mapped === 'plan') {
    if (expectedInteractionMode === 'plan') {
      return { matched: true, reportedMode: expectedPermissionMode }
    }
    return {
      matched: false,
      reportedMode: expectedPermissionMode === 'ask' ? 'full-access' : 'ask',
    }
  }
  if (expectedInteractionMode === 'plan') {
    return {
      matched: mapped === expectedPermissionMode,
      reportedMode: mapped,
    }
  }
  return {
    matched: mapped === expectedPermissionMode,
    reportedMode: mapped,
  }
}

function detectRootWithoutSandbox(
  platform: NodeJS.Platform,
  childEnv: NodeJS.ProcessEnv,
  getEffectiveEuid?: () => number | undefined,
): boolean {
  if (platform === 'win32') {
    return false
  }
  const euid = getEffectiveEuid ? getEffectiveEuid() : process.geteuid?.()
  if (euid !== 0) {
    return false
  }
  const sandbox = childEnv.IS_SANDBOX
  return !(typeof sandbox === 'string' && sandbox.trim().length > 0 && sandbox.trim() !== '0' && sandbox.trim().toLowerCase() !== 'false')
}

function readSettingsPermissionFlags(getSettingsPayload: Record<string, unknown> | null): {
  disableAutoMode: boolean
  disableBypassPermissionsMode: boolean
  defaultEffort: string | null
  defaultModel: string | null
} {
  const effective = isPlainRecord(getSettingsPayload?.effective)
    ? getSettingsPayload.effective
    : null
  const effectivePerms = isPlainRecord(effective?.permissions)
    ? effective.permissions
    : null
  const applied = isPlainRecord(getSettingsPayload?.applied)
    ? getSettingsPayload.applied
    : null

  const disableAutoRaw = effectivePerms?.disableAutoMode ?? effective?.disableAutoMode
  const disableBypassRaw =
    effectivePerms?.disableBypassPermissionsMode ?? effective?.disableBypassPermissionsMode

  const disableAutoMode =
    disableAutoRaw === true ||
    disableAutoRaw === 'disable' ||
    disableAutoRaw === 'disabled'

  const disableBypassPermissionsMode =
    disableBypassRaw === true ||
    disableBypassRaw === 'disable' ||
    disableBypassRaw === 'disabled'

  const effortRaw =
    typeof applied?.effort === 'string'
      ? applied.effort
      : typeof effective?.effortLevel === 'string'
        ? effective.effortLevel
        : null

  const modelRaw = typeof applied?.model === 'string' ? applied.model.trim() || null : null

  return {
    disableAutoMode,
    disableBypassPermissionsMode,
    defaultEffort: effortRaw && effortRaw.trim() ? effortRaw.trim() : null,
    defaultModel: modelRaw,
  }
}

function detectSupportsAutoMode(
  initPayload: Record<string, unknown> | null,
  listModelsPayload: Record<string, unknown> | null,
): boolean {
  const initCaps = isPlainRecord(initPayload?.capabilities) ? initPayload.capabilities : null
  if (initPayload?.supportsAutoMode === true || initCaps?.supportsAutoMode === true) {
    return true
  }
  if (listModelsPayload?.supportsAutoMode === true) {
    return true
  }
  const rawModels = Array.isArray(listModelsPayload?.models)
    ? listModelsPayload.models
    : Array.isArray(initPayload?.models)
      ? initPayload.models
      : []
  return rawModels.some(
    (entry) =>
      isPlainRecord(entry) &&
      entry.disabled !== true &&
      entry.supportsAutoMode === true,
  )
}

export function resolveExposedClaudePermissionModes(params: {
  supportsAutoMode: boolean
  disableAutoMode: boolean
  disableBypassPermissionsMode: boolean
  isRootWithoutSandbox: boolean
}): ChatPermissionMode[] {
  const modes: ChatPermissionMode[] = ['ask', 'accept-edits']
  if (params.supportsAutoMode && !params.disableAutoMode) {
    modes.push('auto')
  }
  if (!params.disableBypassPermissionsMode && !params.isRootWithoutSandbox) {
    modes.push('full-access')
  }
  return modes
}

function mapEffortOptions(rawLevels: unknown, defaultEffort: string | null): NativeChatEffortOption[] | null {
  if (!Array.isArray(rawLevels) || rawLevels.length === 0) {
    return null
  }
  const seen = new Set<string>()
  const out: NativeChatEffortOption[] = []
  for (const item of rawLevels) {
    const id = typeof item === 'string'
      ? item.trim()
      : isPlainRecord(item) && typeof item.id === 'string'
        ? item.id.trim()
        : ''
    if (!id || seen.has(id)) {
      continue
    }
    seen.add(id)
    const displayName =
      isPlainRecord(item) && typeof item.displayName === 'string' && item.displayName.trim()
        ? item.displayName.trim()
        : (EFFORT_DISPLAY_LABELS[id.toLowerCase()] ?? id)
    out.push({
      id,
      displayName,
      ...(defaultEffort && id === defaultEffort ? { isDefault: true } : {}),
    })
  }
  return out.length > 0 ? out : null
}

function normalizeClaudeModelsFromProbe(params: {
  initPayload: Record<string, unknown> | null
  listModelsPayload: Record<string, unknown> | null
  defaultModelHint: string | null
  defaultEffortHint: string | null
  observedContextWindows: ReadonlyMap<string, number>
}): {
  models: NativeChatModelOption[]
  defaultModelId: string | null
  effortOptions: readonly NativeChatEffortOption[] | null
  defaultEffort: string | null
  contextWindowTokens: number | null
} {
  const rawModels = Array.isArray(params.listModelsPayload?.models)
    ? params.listModelsPayload.models
    : Array.isArray(params.initPayload?.models)
      ? params.initPayload.models
      : []

  const seen = new Set<string>()
  const parsed: Array<{
    id: string
    displayName: string
    supportsImages: boolean
    supportsEffort: boolean
    efforts: NativeChatEffortOption[] | null
    contextWindow: number | null
    isDefaultFlag: boolean
  }> = []

  for (const entry of rawModels) {
    if (!isPlainRecord(entry) || entry.disabled === true) {
      continue
    }
    const idRaw = typeof entry.value === 'string'
      ? entry.value
      : typeof entry.id === 'string'
        ? entry.id
        : ''
    const id = idRaw.trim()
    if (!id || seen.has(id)) {
      continue
    }
    seen.add(id)
    const displayName =
      typeof entry.displayName === 'string' && entry.displayName.trim()
        ? entry.displayName.trim()
        : id
    const supportsImages = typeof entry.supportsImages === 'boolean' ? entry.supportsImages : true
    const supportsEffort = Boolean(entry.supportsEffort)
    const efforts = supportsEffort
      ? mapEffortOptions(entry.supportedEffortLevels, params.defaultEffortHint)
      : null
    const probeCtxWindow =
      typeof entry.contextWindowTokens === 'number' && Number.isFinite(entry.contextWindowTokens) && entry.contextWindowTokens > 0
        ? Math.floor(entry.contextWindowTokens)
        : typeof entry.contextWindow === 'number' && Number.isFinite(entry.contextWindow) && entry.contextWindow > 0
          ? Math.floor(entry.contextWindow)
          : null
    const observedCtx = params.observedContextWindows.get(id) ?? null

    parsed.push({
      id,
      displayName,
      supportsImages,
      supportsEffort,
      efforts,
      contextWindow: probeCtxWindow ?? observedCtx,
      isDefaultFlag: entry.isDefault === true,
    })
  }

  let defaultModelId: string | null = null
  if (params.defaultModelHint && parsed.some((m) => m.id === params.defaultModelHint)) {
    defaultModelId = params.defaultModelHint
  } else {
    const flagged = parsed.find((m) => m.isDefaultFlag)
    defaultModelId = flagged?.id ?? parsed[0]?.id ?? null
  }

  const models: NativeChatModelOption[] = parsed.map((m) => ({
    id: m.id,
    displayName: m.displayName,
    isDefault: defaultModelId !== null && m.id === defaultModelId,
    supportsImages: m.supportsImages,
    contextWindowTokens: m.contextWindow,
    supportsReasoningEffort: m.supportsEffort,
    reasoningEfforts: m.efforts,
    defaultReasoningEffort:
      m.efforts && params.defaultEffortHint && m.efforts.some((e) => e.id === params.defaultEffortHint)
        ? params.defaultEffortHint
        : m.efforts?.[0]?.id ?? null,
  }))

  const defaultModel = models.find((m) => m.id === defaultModelId) ?? models[0] ?? null

  return {
    models,
    defaultModelId,
    effortOptions: defaultModel?.reasoningEfforts ?? null,
    defaultEffort: defaultModel?.defaultReasoningEffort ?? null,
    contextWindowTokens: defaultModel?.contextWindowTokens ?? null,
  }
}

function classifyToolActionType(toolName: string): string {
  const lower = toolName.trim().toLowerCase()
  if (lower === 'bash' || lower === 'shell') return 'command'
  if (lower === 'read' || lower === 'glob' || lower === 'grep') return 'read'
  if (lower === 'edit' || lower === 'write' || lower === 'multiedit') return 'write'
  if (lower === 'webfetch' || lower === 'websearch') return 'web'
  if (lower === 'agent' || lower === 'task') return 'subagent'
  return 'tool'
}

function summarizeToolActionTitle(toolName: string, input: unknown): string {
  if (isPlainRecord(input)) {
    if (typeof input.description === 'string' && input.description.trim()) {
      return `${toolName}: ${input.description.trim().slice(0, 120)}`
    }
    if (typeof input.file_path === 'string' && input.file_path.trim()) {
      return `${toolName}: ${input.file_path.trim()}`
    }
    if (typeof input.command === 'string' && input.command.trim()) {
      return `${toolName}: ${input.command.trim().slice(0, 120)}`
    }
  }
  return toolName
}

function extractTextFromContentBlocks(content: unknown): string {
  if (typeof content === 'string') {
    return content
  }
  if (!Array.isArray(content)) {
    return ''
  }
  const parts: string[] = []
  for (const block of content) {
    if (isPlainRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('')
}

function isQuietSyntheticRepairText(text: string): boolean {
  const normalized = text.trim()
  return (
    normalized.length === 0 ||
    normalized === 'No response requested.' ||
    normalized === '(no content)'
  )
}

function classifySyntheticOrResultTextCode(
  text: string,
  payload: unknown,
): NativeChatErrorCode | undefined {
  if (classifySub2apiBillingFailure(payload) === 'balance') {
    return 'INSUFFICIENT_BALANCE'
  }
  const quotaKind = classifyRelayQuotaFailure(403, text)
  if (quotaKind === 'balance' || quotaKind === 'keyLimit') {
    return 'INSUFFICIENT_BALANCE'
  }
  if (quotaKind === 'keyInvalid') {
    return 'TOOL_NOT_CONFIGURED'
  }
  if (/context_length_exceeded|context length|context window|maximum context|too many tokens|prompt is too long/i.test(text)) {
    return 'CONTEXT_FULL'
  }
  return undefined
}

function buildAskUserQuestionUpdatedInput(
  originalInput: Record<string, unknown>,
  reason: string | undefined,
): Record<string, unknown> {
  const cloned = clonePlainObject(originalInput)
  if (reason && reason.trim()) {
    try {
      const parsed = JSON.parse(reason) as unknown
      if (isPlainRecord(parsed) && isPlainRecord(parsed.answers)) {
        const sanitizedAnswers: Record<string, string> = {}
        for (const [k, v] of Object.entries(parsed.answers)) {
          if (typeof v === 'string') {
            sanitizedAnswers[k] = v
          }
        }
        return {
          ...cloned,
          answers: sanitizedAnswers,
        }
      }
    } catch {
      // treat non-JSON reason as plain-text answer
    }
  }

  const questions = Array.isArray(cloned.questions) ? cloned.questions : []
  const answers: Record<string, string> = {}
  for (const item of questions) {
    if (!isPlainRecord(item) || typeof item.question !== 'string') {
      continue
    }
    if (reason && reason.trim()) {
      answers[item.question] = reason.trim()
    } else if (Array.isArray(item.options) && isPlainRecord(item.options[0]) && typeof item.options[0].label === 'string') {
      answers[item.question] = item.options[0].label
    }
  }
  if (Object.keys(answers).length > 0 || !cloned.answers) {
    cloned.answers = answers
  }
  return cloned
}

export function createClaudeNativeChatAdapter(
  deps: ClaudeNativeChatAdapterDependencies,
): ClaudeNativeChatAdapter {
  const platform = deps.platform ?? process.platform
  const windowsExecutionMode =
    deps.windowsExecutionMode ??
    mapExecutionModeToWindowsCliMode(deps.executionMode)
  const probeTimeoutMs = deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const turnControlTimeoutMs = deps.turnControlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS
  const stopGracefulTimeoutMs = deps.stopGracefulTimeoutMs ?? DEFAULT_STOP_GRACEFUL_TIMEOUT_MS

  const listeners = new Set<(event: NativeChatAdapterEvent) => void>()
  const sessions = new Map<string, ClaudeSessionRuntime>()
  const inFlightClosings = new Map<string, Promise<NativeChatCloseResult>>()
  const observedModelContextWindows = new Map<string, number>()
  const globalKnownSecrets = new Set<string>()
  let cachedCapabilities: ProbedCapabilitiesSnapshot | null = null
  let accountEpoch = 0

  const emitRawEvent = (
    session: ClaudeSessionRuntime | null,
    raw: NativeChatAdapterEvent,
  ) => {
    const buffers = session?.streamBuffers ?? createStreamBuffers()
    const secrets = new Set<string>(globalKnownSecrets)
    if (session) {
      secrets.add(session.gateway.token)
      for (const s of session.observedCredentialsSecrets) {
        secrets.add(s)
      }
    }
    const redactionCtx: ContentRedactionContext = {
      getSensitiveValues: () => [...secrets],
      userHome: (deps.env ?? process.env).HOME || (deps.env ?? process.env).USERPROFILE || '',
      logFailure: (eventName, err, detail) => {
        const msg = redactClaudeDiagnosticString(
          err instanceof Error ? err.message : String(err),
          [...secrets],
        )
        deps.onLog?.('error', eventName, {
          ...(detail ?? {}),
          detail: msg,
        })
      },
    }
    const safeEvent = buildWhitelistedAdapterEvent(raw, buffers, redactionCtx) as NativeChatAdapterEvent | null
    if (!safeEvent) {
      return
    }
    for (const listener of listeners) {
      try {
        listener(safeEvent)
      } catch {
        // isolate subscriber errors
      }
    }
  }

  const flushBufferedStreamText = (session: ClaudeSessionRuntime, turn: ActiveTurnState) => {
    const secrets = [
      ...globalKnownSecrets,
      session.gateway.token,
      ...session.observedCredentialsSecrets,
    ]
    if (session.streamBuffers.reasoning.length > 0) {
      const trailingReasoning = redactChatContentText(session.streamBuffers.reasoning, secrets)
      session.streamBuffers.reasoning = ''
      if (trailingReasoning.length > 0) {
        emitRawEvent(session, {
          type: 'text-delta',
          nativeSessionId: session.nativeSessionId,
          turnId: turn.turnId,
          requestId: turn.requestId,
          channel: 'reasoning',
          delta: trailingReasoning,
        })
      }
    }
    if (session.streamBuffers.text.length > 0) {
      const trailingText = redactChatContentText(session.streamBuffers.text, secrets)
      session.streamBuffers.text = ''
      if (trailingText.length > 0) {
        turn.accumulatedText += trailingText
        emitRawEvent(session, {
          type: 'text-delta',
          nativeSessionId: session.nativeSessionId,
          turnId: turn.turnId,
          requestId: turn.requestId,
          channel: 'text',
          delta: trailingText,
        })
      }
    }
    clearStreamBuffers(session.streamBuffers)
  }

  const settleTurnFailed = (
    session: ClaudeSessionRuntime,
    turn: ActiveTurnState,
    rawError: unknown,
    explicitCode?: NativeChatErrorCode,
    statusCode?: number,
  ) => {
    if (turn.settled) {
      return
    }
    turn.settled = true
    flushBufferedStreamText(session, turn)
    session.activeTurn = null
    for (const waiter of turn.settleWaiters) {
      waiter()
    }
    turn.settleWaiters.clear()

    const secrets = [
      ...globalKnownSecrets,
      session.gateway.token,
      ...session.observedCredentialsSecrets,
    ]
    const redact = (value: string) => redactChatContentText(value, secrets)
    const normalized: NativeChatNormalizedError =
      explicitCode !== undefined
        ? mapErrorToNativeChatError(
            new NativeChatAdapterError(
              explicitCode,
              typeof rawError === 'string'
                ? redact(rawError)
                : rawError instanceof Error
                  ? redact(rawError.message)
                  : NATIVE_CHAT_CUSTOMER_MESSAGES[explicitCode],
              { ...(statusCode !== undefined ? { statusCode } : {}) },
            ),
            { redact },
          )
        : mapErrorToNativeChatError(rawError, {
            fallbackCode: 'PROVIDER_RESPONSE_FAILED',
            redact,
          })

    emitRawEvent(session, {
      type: 'turn-failed',
      nativeSessionId: session.nativeSessionId,
      turnId: turn.turnId,
      requestId: turn.requestId,
      error: normalized,
    })
  }

  const wrapCredentialResolver = (
    observedSet?: Set<string>,
  ): (() => Promise<ClaudeUpstreamCredentials | null>) => {
    return async () => {
      const creds = await deps.resolveCredentials()
      if (creds?.apiKey) {
        globalKnownSecrets.add(creds.apiKey)
        observedSet?.add(creds.apiKey)
      }
      return creds
    }
  }

  const probeOptionsInternal = async (
    input?: NativeChatReadOptionsInput,
  ): Promise<ProbedCapabilitiesSnapshot> => {
    let resolvedCommand: ResolvedClaudeCliExecutable | null = null
    let probeGateway: ClaudeLoopbackGateway | null = null
    let probeSettings: ClaudeSettingsFileHandle | null = null
    let probeClient: ClaudeStreamClient | null = null

    try {
      resolvedCommand = await resolveClaudeCliExecutable({
        env: deps.env,
        windowsExecutionMode,
        resolveCliOptions: deps.resolveCliOptions,
        resolveCommand: deps.resolveCommand,
      })
      const childEnv = buildClaudeChildEnvironment({
        baseEnv: deps.env,
        windowsExecutionMode,
        platform,
      })
      const versionInfo = await queryClaudeCliVersion({
        resolvedCommand,
        env: childEnv,
        cwd: input?.projectFolder,
        platform,
        runVersionCommand: deps.runVersionCommand,
      })
      const capabilities = versionInfo.capabilities

      probeGateway = await startClaudeLoopbackGateway({
        resolveCredentials: wrapCredentialResolver(),
        probeMode: true,
        allowLoopbackUpstream: deps.allowLoopbackUpstream,
        requestTimeoutMs: deps.gatewayRequestTimeoutMs,
        fetchImpl: deps.fetchImpl,
        onLog: deps.onLog,
      })

      probeSettings = await writeClaudeSettingsFile({
        loopbackBaseUrl: probeGateway.baseUrl,
        loopbackToken: probeGateway.token,
        defaultMode: 'default',
        probeMode: true,
        tempRootDir: deps.tempRootDir,
        platform,
        posixRootSeams: deps.posixRootSeams,
      })

      const args = buildClaudeStreamArgs({
        settingsPath: probeSettings.filePath,
        probeMode: true,
        wirePermissionMode: 'default',
        capabilities,
      })

      probeClient = await spawnClaudeStreamClient({
        resolvedCommand,
        args,
        env: childEnv,
        cwd: input?.projectFolder,
        platform,
        extraSecrets: [probeGateway.token],
        spawnProcess: deps.spawnProcess,
        execTaskkill: deps.execTaskkill,
      })

      const timeoutMs = input?.timeoutMs ?? probeTimeoutMs
      const initPayload = await probeClient.initialize(timeoutMs)

      let listModelsPayload: Record<string, unknown> | null = null
      try {
        listModelsPayload = await probeClient.listModels(timeoutMs)
      } catch {
        listModelsPayload = null
      }

      let getSettingsPayload: Record<string, unknown> | null = null
      try {
        getSettingsPayload = await probeClient.getSettings(timeoutMs)
      } catch {
        getSettingsPayload = null
      }

      const settingsFlags = readSettingsPermissionFlags(getSettingsPayload)
      const supportsAutoMode = detectSupportsAutoMode(initPayload, listModelsPayload)
      const isRootWithoutSandbox = detectRootWithoutSandbox(
        platform,
        childEnv,
        deps.getEffectiveEuid,
      )

      const permissionModes = resolveExposedClaudePermissionModes({
        supportsAutoMode,
        disableAutoMode: settingsFlags.disableAutoMode,
        disableBypassPermissionsMode: settingsFlags.disableBypassPermissionsMode,
        isRootWithoutSandbox,
      })

      const permissionBoundaries = permissionModes
        .map((mode) => CLAUDE_BOUNDARY_BY_MODE.get(mode))
        .filter((entry): entry is NativeChatPermissionBoundaryEntry => Boolean(entry))

      const normalizedModels = normalizeClaudeModelsFromProbe({
        initPayload,
        listModelsPayload,
        defaultModelHint: settingsFlags.defaultModel,
        defaultEffortHint: settingsFlags.defaultEffort,
        observedContextWindows: observedModelContextWindows,
      })

      const providerOptions: NativeChatProviderOptions = {
        providerId: 'claude',
        models: normalizedModels.models,
        defaultModelId: normalizedModels.defaultModelId,
        effortOptions: normalizedModels.effortOptions,
        defaultEffort: normalizedModels.defaultEffort,
        contextWindowTokens: normalizedModels.contextWindowTokens,
        permissionModes,
        defaultPermissionMode: permissionModes.includes('ask') ? 'ask' : (permissionModes[0] ?? null),
        permissionBoundaries,
        interactionModeSupport: {
          supported: true,
          modes: ['default', 'plan'],
          defaultMode: 'default',
        },
        supportsPlanMode: true,
      }

      const snapshot: ProbedCapabilitiesSnapshot = {
        capabilities,
        options: providerOptions,
        allowFullAccess: permissionModes.includes('full-access'),
        allowAuto: permissionModes.includes('auto'),
      }
      cachedCapabilities = snapshot
      return snapshot
    } finally {
      await probeClient?.close(800).catch(() => undefined)
      await probeGateway?.close().catch(() => undefined)
      await probeSettings?.cleanup().catch(() => undefined)
      await resolvedCommand?.release?.().catch(() => undefined)
    }
  }

  const closeSessionRuntime = async (
    session: ClaudeSessionRuntime,
    options: { timeoutMs?: number; forced?: boolean; reason?: string },
  ): Promise<NativeChatCloseResult> => {
    if (session.closingPromise) {
      return session.closingPromise
    }
    session.closed = true
    sessions.delete(session.nativeSessionId)

    const run = async (): Promise<NativeChatCloseResult> => {
      session.gateway.abortActiveRequests()

      for (const pending of session.pendingApprovals.values()) {
        pending.cancelled = true
      }
      session.pendingApprovals.clear()

      let forced = Boolean(options.forced)
      let timedOut = false

      try {
        if (options.forced) {
          await session.client.forceKill()
        } else {
          await session.client.close(options.timeoutMs ?? stopGracefulTimeoutMs)
        }
      } catch {
        forced = true
        timedOut = true
        await session.client.forceKill().catch(() => undefined)
      }

      if (session.activeTurn && !session.activeTurn.settled) {
        if (options.reason === 'account-switched') {
          settleTurnFailed(
            session,
            session.activeTurn,
            NATIVE_CHAT_CUSTOMER_MESSAGES.ACCOUNT_SWITCHED,
            'ACCOUNT_SWITCHED',
          )
        } else {
          settleTurnFailed(
            session,
            session.activeTurn,
            NATIVE_CHAT_CUSTOMER_MESSAGES.CONVERSATION_NOT_FOUND,
            'CONVERSATION_NOT_FOUND',
          )
        }
      }

      await session.gateway.close().catch(() => undefined)
      await session.settingsHandle.cleanup().catch(() => undefined)
      await session.resolvedCommand.release?.().catch(() => undefined)

      return {
        closed: true,
        forced,
        timedOut,
      }
    }

    const closing = run().finally(() => {
      if (inFlightClosings.get(session.nativeSessionId) === closing) {
        inFlightClosings.delete(session.nativeSessionId)
      }
    })
    session.closingPromise = closing
    inFlightClosings.set(session.nativeSessionId, closing)
    return closing
  }

  const handleSessionFrame = (session: ClaudeSessionRuntime, frame: Record<string, unknown>) => {
    if (session.closed) {
      return
    }

    const frameType = frame.type
    const parentToolUseId =
      typeof frame.parent_tool_use_id === 'string' && frame.parent_tool_use_id.trim().length > 0
        ? frame.parent_tool_use_id.trim()
        : null

    if (frameType === 'system') {
      const subtype = typeof frame.subtype === 'string' ? frame.subtype : ''
      if (subtype === 'init' || subtype === 'status') {
        if (typeof frame.permissionMode === 'string') {
          session.observedWirePermissionMode = frame.permissionMode
          const activeTurn = session.activeTurn
          if (activeTurn && !activeTurn.settled) {
            const checked = resolveReportedPermissionModeForGuard(
              frame.permissionMode,
              activeTurn.expectedPermissionMode,
              activeTurn.expectedInteractionMode,
            )
            if (!checked.matched || !activeTurn.emittedStarted) {
              activeTurn.emittedStarted = true
              if (!checked.matched) {
                activeTurn.stopping = true
                session.permissionMismatchDetected = true
              }
              emitRawEvent(session, {
                type: 'turn-started',
                nativeSessionId: session.nativeSessionId,
                turnId: activeTurn.turnId,
                requestId: activeTurn.requestId,
                modelId: activeTurn.resolvedModelId,
                permissionMode: checked.reportedMode ?? activeTurn.expectedPermissionMode,
                interactionMode: activeTurn.expectedInteractionMode,
              })
            }
          }
        }
      }
      return
    }

    const turn = session.activeTurn
    if (!turn || turn.settled) {
      return
    }

    if (parentToolUseId !== null) {
      return
    }

    if (frameType === 'stream_event') {
      const event = isPlainRecord(frame.event) ? frame.event : null
      if (!event) {
        return
      }
      const eventType = event.type
      if (eventType === 'message_start') {
        const msgObj = isPlainRecord(event.message) ? event.message : null
        if (typeof msgObj?.id === 'string' && msgObj.id.trim()) {
          turn.currentStreamMessageId = msgObj.id.trim()
        } else {
          turn.currentStreamMessageId = `msg_${randomUUID().slice(0, 8)}`
        }
        const merged = mergeAnthropicTokenUsage(turn.rawUsageAccumulator, event)
        turn.rawUsageAccumulator = merged.raw
        if (merged.normalized) {
          turn.usage = merged.normalized
        }
        return
      }
      if (eventType === 'content_block_start') {
        const block = isPlainRecord(event.content_block) ? event.content_block : null
        if (block && block.type === 'tool_use') {
          const actionId =
            typeof block.id === 'string' && block.id.trim()
              ? block.id.trim()
              : `tool_${randomUUID().slice(0, 8)}`
          const toolName =
            typeof block.name === 'string' && block.name.trim() ? block.name.trim() : 'tool'
          if (!turn.startedToolUseIds.has(actionId)) {
            turn.startedToolUseIds.add(actionId)
            const actionType = classifyToolActionType(toolName)
            const title = summarizeToolActionTitle(toolName, block.input)
            turn.toolMetaById.set(actionId, { toolName, actionType, title })
            const startedEvent: NativeChatActionStartedEvent = {
              type: 'action-started',
              nativeSessionId: session.nativeSessionId,
              turnId: turn.turnId,
              requestId: turn.requestId,
              actionId,
              actionType,
              title,
              toolName,
              ...(block.input !== undefined ? { arguments: block.input } : {}),
            }
            emitRawEvent(session, startedEvent)
          }
        }
        return
      }
      if (eventType === 'content_block_delta') {
        const index = typeof event.index === 'number' ? event.index : -1
        const deltaObj = isPlainRecord(event.delta) ? event.delta : null
        if (!deltaObj) {
          return
        }
        if (deltaObj.type === 'text_delta' && typeof deltaObj.text === 'string' && deltaObj.text.length > 0) {
          if (index >= 0) {
            let set = turn.streamedTextBlocksByMsg.get(turn.currentStreamMessageId)
            if (!set) {
              set = new Set()
              turn.streamedTextBlocksByMsg.set(turn.currentStreamMessageId, set)
            }
            set.add(index)
          }
          turn.accumulatedText += deltaObj.text
          emitRawEvent(session, {
            type: 'text-delta',
            nativeSessionId: session.nativeSessionId,
            turnId: turn.turnId,
            requestId: turn.requestId,
            channel: 'text',
            delta: deltaObj.text,
          })
          return
        }
        if (
          deltaObj.type === 'thinking_delta' &&
          typeof deltaObj.thinking === 'string' &&
          deltaObj.thinking.length > 0
        ) {
          if (index >= 0) {
            let set = turn.streamedThinkingBlocksByMsg.get(turn.currentStreamMessageId)
            if (!set) {
              set = new Set()
              turn.streamedThinkingBlocksByMsg.set(turn.currentStreamMessageId, set)
            }
            set.add(index)
          }
          emitRawEvent(session, {
            type: 'text-delta',
            nativeSessionId: session.nativeSessionId,
            turnId: turn.turnId,
            requestId: turn.requestId,
            channel: 'reasoning',
            delta: deltaObj.thinking,
          })
        }
        return
      }
      if (eventType === 'message_delta') {
        const merged = mergeAnthropicTokenUsage(turn.rawUsageAccumulator, event)
        turn.rawUsageAccumulator = merged.raw
        if (merged.normalized) {
          turn.usage = merged.normalized
          emitRawEvent(session, {
            type: 'usage',
            nativeSessionId: session.nativeSessionId,
            turnId: turn.turnId,
            requestId: turn.requestId,
            usage: merged.normalized,
          })
        }
      }
      return
    }

    if (frameType === 'assistant') {
      const message = isPlainRecord(frame.message) ? frame.message : null
      if (!message) {
        return
      }
      const modelName = typeof message.model === 'string' ? message.model : ''
      const isSynthetic = modelName === '<synthetic>'

      if (isSynthetic) {
        const syntheticText = extractTextFromContentBlocks(message.content)
        const hasErrorFlag = Boolean(
          frame.isApiErrorMessage ||
            frame.is_api_error_message ||
            frame.error ||
            message.error ||
            message.is_api_error_message ||
            message.apiError,
        )
        if (hasErrorFlag) {
          const secrets = [
            ...globalKnownSecrets,
            session.gateway.token,
            ...session.observedCredentialsSecrets,
          ]
          const gatewayFailure = session.gateway.getLastObservedFailure()
          const safeText = redactClaudeDiagnosticString(
            syntheticText || gatewayFailure?.detail || 'Provider synthetic error',
            secrets,
          )
          const classifiedCode =
            gatewayFailure?.code ?? classifySyntheticOrResultTextCode(safeText, frame)
          turn.pendingSyntheticError = {
            message: safeText,
            ...(classifiedCode ? { code: classifiedCode } : {}),
            ...(gatewayFailure?.statusCode !== undefined ? { statusCode: gatewayFailure.statusCode } : {}),
          }
        } else if (!isQuietSyntheticRepairText(syntheticText)) {
          const secrets = [
            ...globalKnownSecrets,
            session.gateway.token,
            ...session.observedCredentialsSecrets,
          ]
          deps.onLog?.('warn', 'claude-synthetic-assistant-filtered', {
            nativeSessionId: session.nativeSessionId,
            preview: redactClaudeDiagnosticString(syntheticText.slice(0, 120), secrets),
          })
        }
        return
      }

      const msgId =
        typeof message.id === 'string' && message.id.trim()
          ? message.id.trim()
          : turn.currentStreamMessageId
      let streamedThinking = turn.streamedThinkingBlocksByMsg.get(msgId)
      if (!streamedThinking) {
        streamedThinking = new Set()
        turn.streamedThinkingBlocksByMsg.set(msgId, streamedThinking)
      }
      let streamedText = turn.streamedTextBlocksByMsg.get(msgId)
      if (!streamedText) {
        streamedText = new Set()
        turn.streamedTextBlocksByMsg.set(msgId, streamedText)
      }

      const contentBlocks = Array.isArray(message.content) ? message.content : []
      for (let idx = 0; idx < contentBlocks.length; idx += 1) {
        const block = contentBlocks[idx]
        if (!isPlainRecord(block)) {
          continue
        }
        if (
          block.type === 'thinking' &&
          typeof block.thinking === 'string' &&
          block.thinking.length > 0 &&
          !streamedThinking.has(idx)
        ) {
          streamedThinking.add(idx)
          emitRawEvent(session, {
            type: 'text-delta',
            nativeSessionId: session.nativeSessionId,
            turnId: turn.turnId,
            requestId: turn.requestId,
            channel: 'reasoning',
            delta: block.thinking,
          })
        } else if (
          block.type === 'text' &&
          typeof block.text === 'string' &&
          block.text.length > 0 &&
          !streamedText.has(idx)
        ) {
          streamedText.add(idx)
          turn.accumulatedText += block.text
          emitRawEvent(session, {
            type: 'text-delta',
            nativeSessionId: session.nativeSessionId,
            turnId: turn.turnId,
            requestId: turn.requestId,
            channel: 'text',
            delta: block.text,
          })
        } else if (block.type === 'tool_use') {
          const actionId =
            typeof block.id === 'string' && block.id.trim()
              ? block.id.trim()
              : `tool_${randomUUID().slice(0, 8)}`
          const toolName =
            typeof block.name === 'string' && block.name.trim() ? block.name.trim() : 'tool'
          if (!turn.startedToolUseIds.has(actionId)) {
            turn.startedToolUseIds.add(actionId)
            const actionType = classifyToolActionType(toolName)
            const title = summarizeToolActionTitle(toolName, block.input)
            turn.toolMetaById.set(actionId, { toolName, actionType, title })
            emitRawEvent(session, {
              type: 'action-started',
              nativeSessionId: session.nativeSessionId,
              turnId: turn.turnId,
              requestId: turn.requestId,
              actionId,
              actionType,
              title,
              toolName,
              ...(block.input !== undefined ? { arguments: block.input } : {}),
            })
          }
        }
      }
      return
    }

    if (frameType === 'user') {
      const message = isPlainRecord(frame.message) ? frame.message : null
      const contentBlocks = Array.isArray(message?.content) ? message.content : []
      for (const block of contentBlocks) {
        if (!isPlainRecord(block) || block.type !== 'tool_result') {
          continue
        }
        const toolUseId = typeof block.tool_use_id === 'string' ? block.tool_use_id.trim() : ''
        if (!toolUseId || turn.completedToolUseIds.has(toolUseId)) {
          continue
        }
        turn.completedToolUseIds.add(toolUseId)
        const meta = turn.toolMetaById.get(toolUseId) ?? {
          toolName: 'tool',
          actionType: 'tool',
          title: 'tool',
        }
        const isErr = block.is_error === true
        const outputText =
          typeof block.content === 'string'
            ? block.content
            : Array.isArray(block.content)
              ? extractTextFromContentBlocks(block.content)
              : block.content
        const completedEvent: NativeChatActionCompletedEvent = {
          type: 'action-completed',
          nativeSessionId: session.nativeSessionId,
          turnId: turn.turnId,
          requestId: turn.requestId,
          actionId: toolUseId,
          actionType: meta.actionType,
          title: meta.title,
          toolName: meta.toolName,
          status: isErr ? 'failed' : 'completed',
          ...(outputText !== undefined ? { output: outputText } : {}),
          ...(isErr && typeof outputText === 'string' ? { error: outputText } : {}),
        }
        emitRawEvent(session, completedEvent)
      }
      return
    }

    if (frameType === 'result') {
      let observedContextWindow: number | null = null
      if (isPlainRecord(frame.modelUsage)) {
        for (const [modelKey, rawModelUsage] of Object.entries(frame.modelUsage)) {
          if (isPlainRecord(rawModelUsage)) {
            const cw = rawModelUsage.contextWindow
            if (typeof cw === 'number' && Number.isFinite(cw) && cw > 0) {
              const floored = Math.floor(cw)
              observedModelContextWindows.set(modelKey, floored)
              if (!turn.resolvedModelId || modelKey === turn.resolvedModelId) {
                observedContextWindow = floored
              } else if (observedContextWindow === null) {
                observedContextWindow = floored
              }
            }
          }
        }
      }

      const gatewayUsage = session.gateway.getLastObservedUsage()
      const streamAndResultUsage = mergeAnthropicTokenUsage(turn.rawUsageAccumulator, frame).normalized
      const mergedUsage = normalizeNativeChatTokenUsage({
        inputTokens: gatewayUsage?.inputTokens ?? streamAndResultUsage?.inputTokens,
        outputTokens: gatewayUsage?.outputTokens ?? streamAndResultUsage?.outputTokens,
        cacheReadTokens: gatewayUsage?.cacheReadTokens ?? streamAndResultUsage?.cacheReadTokens,
        cacheWriteTokens: gatewayUsage?.cacheWriteTokens ?? streamAndResultUsage?.cacheWriteTokens,
        totalTokens: gatewayUsage?.totalTokens ?? streamAndResultUsage?.totalTokens,
        ...(observedContextWindow !== null ? { contextWindowTokens: observedContextWindow } : {}),
      })

      const gatewayFailure = session.gateway.getLastObservedFailure()
      const isError = frame.is_error === true || Boolean(turn.pendingSyntheticError && !frame.result)

      if (isError) {
        if (gatewayFailure) {
          settleTurnFailed(
            session,
            turn,
            gatewayFailure.detail,
            gatewayFailure.code,
            gatewayFailure.statusCode,
          )
          return
        }
        const rawErrText =
          turn.pendingSyntheticError?.message ||
          (Array.isArray(frame.errors) ? frame.errors.join('; ') : '') ||
          (typeof frame.result === 'string' ? frame.result : '') ||
          (typeof frame.subtype === 'string' ? frame.subtype : 'Claude turn failed')
        const fallbackClassifiedCode =
          turn.pendingSyntheticError?.code ?? classifySyntheticOrResultTextCode(rawErrText, frame)
        settleTurnFailed(
          session,
          turn,
          rawErrText,
          fallbackClassifiedCode,
          turn.pendingSyntheticError?.statusCode,
        )
        return
      }

      turn.settled = true
      flushBufferedStreamText(session, turn)
      session.activeTurn = null
      for (const waiter of turn.settleWaiters) {
        waiter()
      }
      turn.settleWaiters.clear()

      if (mergedUsage) {
        emitRawEvent(session, {
          type: 'usage',
          nativeSessionId: session.nativeSessionId,
          turnId: turn.turnId,
          requestId: turn.requestId,
          usage: mergedUsage,
        })
      }

      const finalText =
        turn.accumulatedText.length > 0
          ? turn.accumulatedText
          : typeof frame.result === 'string'
            ? frame.result
            : ''

      emitRawEvent(session, {
        type: 'turn-completed',
        nativeSessionId: session.nativeSessionId,
        turnId: turn.turnId,
        requestId: turn.requestId,
        ...(finalText ? { text: finalText } : {}),
        ...(mergedUsage ? { usage: mergedUsage } : {}),
        ...(typeof frame.stop_reason === 'string'
          ? { stopReason: frame.stop_reason }
          : typeof frame.subtype === 'string'
            ? { stopReason: frame.subtype }
            : {}),
      })
    }
  }

  const handleInboundControlRequest = async (
    session: ClaudeSessionRuntime,
    req: ClaudeInboundControlRequest,
  ) => {
    if (session.closed) {
      return
    }
    if (req.request.subtype !== 'can_use_tool') {
      await session.client.sendControlResponseError(
        req.requestId,
        `Unsupported control request subtype: ${req.request.subtype}`,
        'UNSUPPORTED',
      )
      return
    }

    const toolName =
      typeof req.request.tool_name === 'string' && req.request.tool_name.trim()
        ? req.request.tool_name.trim()
        : 'tool'
    const toolUseId =
      typeof req.request.tool_use_id === 'string' && req.request.tool_use_id.trim()
        ? req.request.tool_use_id.trim()
        : req.requestId
    const rawInput = clonePlainObject(req.request.input)

    const turn = session.activeTurn
    if (!turn || turn.settled) {
      await session.client.sendControlResponseSuccess(req.requestId, {
        behavior: 'deny',
        message: 'No active turn for tool approval',
        toolUseID: toolUseId,
      })
      return
    }

    const entry: PendingApprovalEntry = {
      approvalId: req.requestId,
      turnId: turn.turnId,
      requestId: turn.requestId,
      toolName,
      toolUseId,
      input: rawInput,
      cancelled: false,
    }
    session.pendingApprovals.set(req.requestId, entry)

    req.signal.addEventListener(
      'abort',
      () => {
        entry.cancelled = true
        session.pendingApprovals.delete(req.requestId)
      },
      { once: true },
    )

    const description =
      typeof req.request.description === 'string' && req.request.description.trim()
        ? req.request.description.trim()
        : summarizeToolActionTitle(toolName, rawInput)

    const secrets = [
      ...globalKnownSecrets,
      session.gateway.token,
      ...session.observedCredentialsSecrets,
    ]
    const redactedSummary = redactClaudeDiagnosticString(description, secrets)
    const redactedArgs = redactUnknownValue(rawInput, secrets)

    emitRawEvent(session, {
      type: 'approval-requested',
      nativeSessionId: session.nativeSessionId,
      turnId: turn.turnId,
      requestId: turn.requestId,
      approvalId: req.requestId,
      toolName,
      summary: redactedSummary,
      arguments: redactedArgs,
      allowedDecisions: ['allow-once', 'deny'],
    })
  }

  const openOrResumeSession = async (
    input: NativeChatAdapterOpenOrResumeSessionInput,
  ): Promise<NativeChatSessionHandle> => {
    const startEpoch = accountEpoch
    const resumed = Boolean(input.nativeSessionId && input.nativeSessionId.trim())
    const nativeSessionId = resumed ? input.nativeSessionId!.trim() : randomUUID()

    const snapshot =
      cachedCapabilities ??
      (await probeOptionsInternal({
        projectFolder: input.projectFolder,
        timeoutMs: input.timeoutMs,
      }))

    if (startEpoch !== accountEpoch) {
      throw new NativeChatAdapterError(
        'ACCOUNT_SWITCHED',
        NATIVE_CHAT_CUSTOMER_MESSAGES.ACCOUNT_SWITCHED,
      )
    }

    const expectedInteractionMode: ChatInteractionMode = input.interactionMode ?? 'default'
    if (input.permissionMode === 'full-access' && !snapshot.allowFullAccess) {
      throw new NativeChatAdapterError(
        'PERMISSION_MODE_UNSUPPORTED',
        NATIVE_CHAT_CUSTOMER_MESSAGES.PERMISSION_MODE_UNSUPPORTED,
      )
    }
    if (input.permissionMode === 'auto' && !snapshot.allowAuto) {
      throw new NativeChatAdapterError(
        'PERMISSION_MODE_UNSUPPORTED',
        NATIVE_CHAT_CUSTOMER_MESSAGES.PERMISSION_MODE_UNSUPPORTED,
      )
    }

    let resolvedCommand: ResolvedClaudeCliExecutable | null = null
    let gateway: ClaudeLoopbackGateway | null = null
    let settingsHandle: ClaudeSettingsFileHandle | null = null
    let client: ClaudeStreamClient | null = null
    let sessionRuntime: ClaudeSessionRuntime | null = null

    try {
      resolvedCommand = await resolveClaudeCliExecutable({
        env: deps.env,
        windowsExecutionMode,
        resolveCliOptions: deps.resolveCliOptions,
        resolveCommand: deps.resolveCommand,
      })
      const childEnv = buildClaudeChildEnvironment({
        baseEnv: deps.env,
        windowsExecutionMode,
        platform,
      })

      const observedSecrets = new Set<string>()
      gateway = await startClaudeLoopbackGateway({
        resolveCredentials: wrapCredentialResolver(observedSecrets),
        probeMode: false,
        allowLoopbackUpstream: deps.allowLoopbackUpstream,
        requestTimeoutMs: deps.gatewayRequestTimeoutMs,
        fetchImpl: deps.fetchImpl,
        onLog: deps.onLog,
      })

      const wireLaunchMode = mapPermissionModeToClaudeWire(
        input.permissionMode,
        expectedInteractionMode,
      )
      const settingsMode = mapPermissionModeToClaudeWire(input.permissionMode, 'default')
      settingsHandle = await writeClaudeSettingsFile({
        loopbackBaseUrl: gateway.baseUrl,
        loopbackToken: gateway.token,
        defaultMode: settingsMode,
        probeMode: false,
        tempRootDir: deps.tempRootDir,
        platform,
        posixRootSeams: deps.posixRootSeams,
      })

      const sessionIdForCli = resumed ? undefined : nativeSessionId
      const resumeIdForCli = resumed ? nativeSessionId : undefined
      const modelId = input.modelId ?? snapshot.options.defaultModelId ?? null
      const effort = input.reasoningEffort ?? snapshot.options.defaultEffort ?? null

      const args = buildClaudeStreamArgs({
        settingsPath: settingsHandle.filePath,
        probeMode: false,
        sessionId: sessionIdForCli,
        resumeSessionId: resumeIdForCli,
        modelId: modelId ?? undefined,
        wirePermissionMode: wireLaunchMode,
        allowDangerouslySkipPermissions: snapshot.allowFullAccess,
        effort: effort ?? undefined,
        capabilities: snapshot.capabilities,
      })

      client = await spawnClaudeStreamClient({
        resolvedCommand,
        args,
        env: childEnv,
        cwd: input.projectFolder,
        platform,
        extraSecrets: [gateway.token],
        spawnProcess: deps.spawnProcess,
        execTaskkill: deps.execTaskkill,
        callbacks: {
          onFrame: (frame) => {
            if (sessionRuntime) {
              handleSessionFrame(sessionRuntime, frame)
            }
          },
          onInboundControlRequest: (req) => {
            if (sessionRuntime) {
              return handleInboundControlRequest(sessionRuntime, req)
            }
            return undefined
          },
          onInboundControlCancel: (reqId) => {
            if (!sessionRuntime) {
              return
            }
            const entry = sessionRuntime.pendingApprovals.get(reqId)
            if (entry) {
              entry.cancelled = true
              sessionRuntime.pendingApprovals.delete(reqId)
            }
          },
          onExit: ({ exitCode, unexpected }) => {
            if (!sessionRuntime) {
              return
            }
            const s = sessionRuntime
            const stderr = s.client.getStderrTail()
            void s.settingsHandle.cleanup().catch(() => undefined)
            void s.gateway.close().catch(() => undefined)
            void s.resolvedCommand.release?.().catch(() => undefined)

            if (unexpected && !s.closed) {
              s.closed = true
              sessions.delete(s.nativeSessionId)
              const failure = s.gateway.getLastObservedFailure()
              if (s.activeTurn && !s.activeTurn.settled) {
                if (failure) {
                  settleTurnFailed(
                    s,
                    s.activeTurn,
                    failure.detail,
                    failure.code,
                    failure.statusCode,
                  )
                } else {
                  settleTurnFailed(
                    s,
                    s.activeTurn,
                    stderr || `Claude exited unexpectedly (${exitCode ?? 'signal'})`,
                    'PROVIDER_RESPONSE_FAILED',
                  )
                }
              } else {
                const disconnectErr = failure
                  ? mapErrorToNativeChatError(
                      new NativeChatAdapterError(failure.code, failure.detail, {
                        statusCode: failure.statusCode,
                      }),
                    )
                  : mapErrorToNativeChatError(
                      new NativeChatAdapterError(
                        'NETWORK_ERROR',
                        stderr || 'Claude session disconnected',
                      ),
                    )
                emitRawEvent(s, {
                  type: 'disconnected',
                  nativeSessionId: s.nativeSessionId,
                  reason: stderr || `exit:${exitCode ?? 'signal'}`,
                  error: disconnectErr,
                })
              }
            }
          },
        },
      })

      sessionRuntime = {
        nativeSessionId,
        projectFolder: input.projectFolder,
        capabilities: snapshot.capabilities,
        resolvedCommand,
        gateway,
        settingsHandle,
        client,
        streamBuffers: createStreamBuffers(),
        allowFullAccess: snapshot.allowFullAccess,
        allowAuto: snapshot.allowAuto,
        currentModelId: modelId,
        currentReasoningEffort: effort,
        currentPermissionMode: input.permissionMode,
        currentInteractionMode: expectedInteractionMode,
        observedWirePermissionMode: null,
        permissionMismatchDetected: false,
        closed: false,
        closingPromise: null,
        activeTurn: null,
        pendingApprovals: new Map(),
        observedCredentialsSecrets: observedSecrets,
      }

      const initTimeout = input.timeoutMs ?? probeTimeoutMs
      const initResult = await client.initialize(initTimeout)

      if (startEpoch !== accountEpoch) {
        await closeSessionRuntime(sessionRuntime, { forced: true, reason: 'account-switched' })
        throw new NativeChatAdapterError(
          'ACCOUNT_SWITCHED',
          NATIVE_CHAT_CUSTOMER_MESSAGES.ACCOUNT_SWITCHED,
        )
      }

      const observedModeRaw =
        sessionRuntime.observedWirePermissionMode ??
        (typeof initResult.current_permission_mode === 'string'
          ? initResult.current_permission_mode
          : typeof initResult.permissionMode === 'string'
            ? initResult.permissionMode
            : null)

      const checked = resolveReportedPermissionModeForGuard(
        observedModeRaw,
        input.permissionMode,
        expectedInteractionMode,
      )

      sessions.set(nativeSessionId, sessionRuntime)

      if (!checked.matched) {
        await closeSessionRuntime(sessionRuntime, { forced: true, reason: 'close' })
        return {
          nativeSessionId,
          resumed,
          projectFolder: input.projectFolder,
          modelId,
          reasoningEffort: effort,
          permissionMode: checked.reportedMode,
          interactionMode: expectedInteractionMode,
        }
      }

      return {
        nativeSessionId,
        resumed,
        projectFolder: input.projectFolder,
        modelId,
        reasoningEffort: effort,
        permissionMode: input.permissionMode,
        interactionMode: expectedInteractionMode,
      }
    } catch (err) {
      if (sessionRuntime) {
        await closeSessionRuntime(sessionRuntime, { forced: true, reason: 'close' }).catch(
          () => undefined,
        )
      } else {
        await client?.forceKill().catch(() => undefined)
        await gateway?.close().catch(() => undefined)
        await settingsHandle?.cleanup().catch(() => undefined)
        await resolvedCommand?.release?.().catch(() => undefined)
      }
      throw err
    }
  }

  const sendMessage = async (
    input: NativeChatAdapterSendMessageInput,
  ): Promise<NativeChatAdapterSendMessageResult> => {
    const session = sessions.get(input.nativeSessionId)
    if (!session || session.closed || !session.client.isRunning()) {
      throw new NativeChatAdapterError(
        'CONVERSATION_NOT_FOUND',
        NATIVE_CHAT_CUSTOMER_MESSAGES.CONVERSATION_NOT_FOUND,
      )
    }
    if (session.activeTurn && !session.activeTurn.settled) {
      throw new NativeChatAdapterError(
        'TURN_ALREADY_RUNNING',
        NATIVE_CHAT_CUSTOMER_MESSAGES.TURN_ALREADY_RUNNING,
      )
    }

    const expectedInteractionMode: ChatInteractionMode =
      input.interactionMode ?? session.currentInteractionMode
    const expectedPermissionMode: ChatPermissionMode = input.permissionMode

    if (expectedPermissionMode === 'full-access' && !session.allowFullAccess) {
      throw new NativeChatAdapterError(
        'PERMISSION_MODE_UNSUPPORTED',
        NATIVE_CHAT_CUSTOMER_MESSAGES.PERMISSION_MODE_UNSUPPORTED,
      )
    }
    if (expectedPermissionMode === 'auto' && !session.allowAuto) {
      throw new NativeChatAdapterError(
        'PERMISSION_MODE_UNSUPPORTED',
        NATIVE_CHAT_CUSTOMER_MESSAGES.PERMISSION_MODE_UNSUPPORTED,
      )
    }

    const turnId = input.turnId?.trim() || `turn_${randomUUID()}`
    const targetModel = input.modelId !== undefined ? input.modelId : session.currentModelId
    const targetEffort =
      input.reasoningEffort !== undefined ? input.reasoningEffort : session.currentReasoningEffort

    const targetWireMode = mapPermissionModeToClaudeWire(
      expectedPermissionMode,
      expectedInteractionMode,
    )

    const activeTurn: ActiveTurnState = {
      turnId,
      requestId: input.requestId,
      expectedPermissionMode,
      expectedInteractionMode,
      resolvedModelId: targetModel ?? null,
      emittedStarted: false,
      settled: false,
      stopping: false,
      currentStreamMessageId: '__initial__',
      streamedTextBlocksByMsg: new Map(),
      streamedThinkingBlocksByMsg: new Map(),
      startedToolUseIds: new Set(),
      completedToolUseIds: new Set(),
      toolMetaById: new Map(),
      accumulatedText: '',
      pendingSyntheticError: null,
      rawUsageAccumulator: {},
      usage: undefined,
      settleWaiters: new Set(),
    }

    session.activeTurn = activeTurn
    session.gateway.resetObservedTurnState()
    clearStreamBuffers(session.streamBuffers)

    try {
      const controlTimeout = input.timeoutMs ?? turnControlTimeoutMs

      if (
        expectedPermissionMode !== session.currentPermissionMode ||
        expectedInteractionMode !== session.currentInteractionMode
      ) {
        const permResp = await session.client.setPermissionMode(targetWireMode, controlTimeout)
        const reportedWire =
          typeof permResp.mode === 'string'
            ? permResp.mode
            : typeof permResp.permissionMode === 'string'
              ? permResp.permissionMode
              : targetWireMode
        const checked = resolveReportedPermissionModeForGuard(
          reportedWire,
          expectedPermissionMode,
          expectedInteractionMode,
        )
        if (!checked.matched) {
          activeTurn.emittedStarted = true
          emitRawEvent(session, {
            type: 'turn-started',
            nativeSessionId: session.nativeSessionId,
            turnId,
            requestId: input.requestId,
            modelId: targetModel ?? null,
            permissionMode: checked.reportedMode,
            interactionMode: expectedInteractionMode,
          })
          throw new NativeChatAdapterError(
            'PERMISSION_MODE_UNSUPPORTED',
            NATIVE_CHAT_CUSTOMER_MESSAGES.PERMISSION_MODE_UNSUPPORTED,
          )
        }
        session.currentPermissionMode = expectedPermissionMode
        session.currentInteractionMode = expectedInteractionMode
        session.observedWirePermissionMode = reportedWire
      }

      if (targetModel && targetModel !== session.currentModelId) {
        await session.client.setModel(targetModel, controlTimeout)
        session.currentModelId = targetModel
      }

      if (
        targetEffort !== null &&
        targetEffort !== session.currentReasoningEffort &&
        session.capabilities.supportsApplyFlagSettings
      ) {
        await session.client.applyFlagSettings({ effortLevel: targetEffort }, controlTimeout)
        session.currentReasoningEffort = targetEffort
      }

      const startupCheck = resolveReportedPermissionModeForGuard(
        session.observedWirePermissionMode,
        expectedPermissionMode,
        expectedInteractionMode,
      )
      if (!startupCheck.matched) {
        activeTurn.emittedStarted = true
        emitRawEvent(session, {
          type: 'turn-started',
          nativeSessionId: session.nativeSessionId,
          turnId,
          requestId: input.requestId,
          modelId: targetModel ?? null,
          permissionMode: startupCheck.reportedMode,
          interactionMode: expectedInteractionMode,
        })
        throw new NativeChatAdapterError(
          'PERMISSION_MODE_UNSUPPORTED',
          NATIVE_CHAT_CUSTOMER_MESSAGES.PERMISSION_MODE_UNSUPPORTED,
        )
      }

      activeTurn.emittedStarted = true
      emitRawEvent(session, {
        type: 'turn-started',
        nativeSessionId: session.nativeSessionId,
        turnId,
        requestId: input.requestId,
        modelId: targetModel ?? null,
        permissionMode: expectedPermissionMode,
        interactionMode: expectedInteractionMode,
      })

      await session.client.sendUserMessage({
        type: 'user',
        session_id: session.nativeSessionId,
        parent_tool_use_id: null,
        uuid: randomUUID(),
        message: {
          role: 'user',
          content: [{ type: 'text', text: input.text }],
        },
      })

      return {
        requestId: input.requestId,
        nativeSessionId: session.nativeSessionId,
        turnId,
        accepted: true,
      }
    } catch (err) {
      if (session.activeTurn === activeTurn && !activeTurn.settled) {
        session.activeTurn = null
      }
      throw err
    }
  }

  const stopTurn = async (
    input: NativeChatStopTurnInput,
  ): Promise<NativeChatStopTurnResult> => {
    const session = sessions.get(input.nativeSessionId)
    if (!session || session.closed) {
      return {
        nativeSessionId: input.nativeSessionId,
        stoppedTurnId: input.turnId ?? null,
        abortedUpstream: false,
        stopped: true,
      }
    }

    const turn = session.activeTurn
    const targetTurnId = turn?.turnId ?? input.turnId ?? null
    if (!turn || turn.settled) {
      session.gateway.abortActiveRequests()
      return {
        nativeSessionId: session.nativeSessionId,
        stoppedTurnId: targetTurnId,
        abortedUpstream: true,
        stopped: true,
      }
    }

    turn.stopping = true
    session.gateway.abortActiveRequests()

    for (const [approvalId, pending] of session.pendingApprovals.entries()) {
      if (pending.turnId === turn.turnId) {
        pending.cancelled = true
        session.pendingApprovals.delete(approvalId)
        void session.client.sendControlResponseSuccess(approvalId, {
          behavior: 'deny',
          message: 'Turn stopped by user',
          toolUseID: pending.toolUseId,
        })
      }
    }

    if (session.permissionMismatchDetected || input.reason === 'permission-mode-mismatch') {
      await session.client.forceKill().catch(() => undefined)
      await session.settingsHandle.cleanup().catch(() => undefined)
      settleTurnFailed(
        session,
        turn,
        NATIVE_CHAT_CUSTOMER_MESSAGES.PERMISSION_MODE_UNSUPPORTED,
        'PERMISSION_MODE_UNSUPPORTED',
      )
      return {
        nativeSessionId: session.nativeSessionId,
        stoppedTurnId: targetTurnId,
        abortedUpstream: true,
        stopped: true,
        forced: true,
        timedOut: false,
      }
    }

    const timeoutMs = input.timeoutMs ?? stopGracefulTimeoutMs
    const waitBudgetMs = Math.max(20, Math.floor(timeoutMs * 0.4))
    let forced = false
    let timedOut = false

    try {
      await session.client.interrupt(Math.min(waitBudgetMs, turnControlTimeoutMs))
    } catch {
      // interrupt failed or timed out
    }

    if (!turn.settled) {
      await new Promise<void>((resolve) => {
        let timer: NodeJS.Timeout | undefined
        const done = () => {
          if (timer) {
            clearTimeout(timer)
            timer = undefined
          }
          turn.settleWaiters.delete(done)
          resolve()
        }
        turn.settleWaiters.add(done)
        timer = setTimeout(done, waitBudgetMs)
      })
    }

    if (!turn.settled) {
      timedOut = true
      forced = true
      await session.client.forceKill().catch(() => undefined)
      await session.settingsHandle.cleanup().catch(() => undefined)
      settleTurnFailed(
        session,
        turn,
        NATIVE_CHAT_CUSTOMER_MESSAGES.PROVIDER_RESPONSE_FAILED,
        'PROVIDER_RESPONSE_FAILED',
      )
    }

    return {
      nativeSessionId: session.nativeSessionId,
      stoppedTurnId: targetTurnId,
      abortedUpstream: true,
      stopped: true,
      forced,
      timedOut,
    }
  }

  const respondApproval = async (
    input: NativeChatRespondApprovalInput,
  ): Promise<NativeChatRespondApprovalResult> => {
    const session = sessions.get(input.nativeSessionId)
    if (!session || session.closed) {
      throw new NativeChatAdapterError(
        'INTERACTIVE_REQUEST_EXPIRED',
        NATIVE_CHAT_CUSTOMER_MESSAGES.INTERACTIVE_REQUEST_EXPIRED,
      )
    }
    if ((input.decision as string) === 'allow-always') {
      throw new NativeChatAdapterError(
        'PERMISSION_MODE_UNSUPPORTED',
        NATIVE_CHAT_CUSTOMER_MESSAGES.PERMISSION_MODE_UNSUPPORTED,
      )
    }

    const pending = session.pendingApprovals.get(input.approvalId)
    if (!pending || pending.cancelled) {
      throw new NativeChatAdapterError(
        'INTERACTIVE_REQUEST_EXPIRED',
        NATIVE_CHAT_CUSTOMER_MESSAGES.INTERACTIVE_REQUEST_EXPIRED,
      )
    }
    session.pendingApprovals.delete(input.approvalId)

    if (input.decision === 'allow-once') {
      const updatedInput =
        pending.toolName === 'AskUserQuestion'
          ? buildAskUserQuestionUpdatedInput(pending.input, input.reason)
          : clonePlainObject(pending.input)
      const sent = await session.client.sendControlResponseSuccess(pending.approvalId, {
        behavior: 'allow',
        updatedInput,
        toolUseID: pending.toolUseId,
      })
      if (!sent) {
        throw new NativeChatAdapterError(
          'INTERACTIVE_REQUEST_EXPIRED',
          NATIVE_CHAT_CUSTOMER_MESSAGES.INTERACTIVE_REQUEST_EXPIRED,
        )
      }
    } else {
      const denyMessage =
        typeof input.reason === 'string' && input.reason.trim()
          ? input.reason.trim()
          : pending.toolName === 'AskUserQuestion'
            ? 'User declined question'
            : 'User denied tool execution'
      const sent = await session.client.sendControlResponseSuccess(pending.approvalId, {
        behavior: 'deny',
        message: denyMessage,
        toolUseID: pending.toolUseId,
      })
      if (!sent) {
        throw new NativeChatAdapterError(
          'INTERACTIVE_REQUEST_EXPIRED',
          NATIVE_CHAT_CUSTOMER_MESSAGES.INTERACTIVE_REQUEST_EXPIRED,
        )
      }
    }

    return {
      approvalId: input.approvalId,
      decision: input.decision,
      accepted: true,
    }
  }

  const close = async (options?: NativeChatCloseOptions): Promise<NativeChatCloseResult> => {
    const isAccountSwitch = options?.reason === 'account-switched'
    if (isAccountSwitch) {
      accountEpoch += 1
      cachedCapabilities = null
    }

    if (options?.nativeSessionId) {
      const target = sessions.get(options.nativeSessionId)
      if (target) {
        return closeSessionRuntime(target, {
          timeoutMs: options.timeoutMs,
          forced: isAccountSwitch || options.reason === 'stop-timeout',
          reason: options.reason,
        })
      }
      const inFlight = inFlightClosings.get(options.nativeSessionId)
      if (inFlight) {
        return inFlight
      }
      return { closed: true, forced: false, timedOut: false }
    }

    const targets = [...sessions.values()]
    const activePromises = targets.map((target) =>
      closeSessionRuntime(target, {
        timeoutMs: options?.timeoutMs,
        forced: isAccountSwitch || options?.reason === 'stop-timeout',
        reason: options?.reason,
      }),
    )
    const pendingInFlight = [...inFlightClosings.values()]
    const allPromises = [...activePromises, ...pendingInFlight]
    if (allPromises.length === 0) {
      return { closed: true, forced: false, timedOut: false }
    }
    const results = await Promise.all(allPromises)
    return {
      closed: results.every((r) => r.closed),
      forced: results.some((r) => r.forced),
      timedOut: results.some((r) => r.timedOut),
    }
  }

  const forceTerminate = async (options?: NativeChatCloseOptions): Promise<void> => {
    if (options?.reason === 'account-switched') {
      accountEpoch += 1
      cachedCapabilities = null
    }
    if (options?.nativeSessionId) {
      const target = sessions.get(options.nativeSessionId)
      if (target) {
        await closeSessionRuntime(target, {
          forced: true,
          timeoutMs: options.timeoutMs,
          reason: options.reason ?? 'shutdown',
        })
        return
      }
      const inFlight = inFlightClosings.get(options.nativeSessionId)
      if (inFlight) {
        await inFlight
      }
      return
    }
    const targets = [...sessions.values()]
    await Promise.all([
      ...targets.map((target) =>
        closeSessionRuntime(target, {
          forced: true,
          timeoutMs: options?.timeoutMs,
          reason: options?.reason ?? 'shutdown',
        }),
      ),
      ...inFlightClosings.values(),
    ])
  }

  return {
    providerId: 'claude',
    async readOptions(input?: NativeChatReadOptionsInput): Promise<NativeChatProviderOptions> {
      const snapshot = await probeOptionsInternal(input)
      return snapshot.options
    },
    openOrResumeSession,
    sendMessage,
    stopTurn,
    respondApproval,
    close,
    forceTerminate,
    accountSwitched(options?: NativeChatCloseOptions) {
      return close({
        ...options,
        reason: 'account-switched',
      })
    },
    async refreshContextUsage(nativeSessionId: string): Promise<number | null> {
      const session = sessions.get(nativeSessionId)
      if (!session || session.closed || !session.capabilities.supportsGetContextUsage) {
        return null
      }
      try {
        const resp = await session.client.getContextUsage('summary', turnControlTimeoutMs)
        const maxTokens =
          typeof resp.maxTokens === 'number' && Number.isFinite(resp.maxTokens) && resp.maxTokens > 0
            ? Math.floor(resp.maxTokens)
            : typeof resp.rawMaxTokens === 'number' && Number.isFinite(resp.rawMaxTokens) && resp.rawMaxTokens > 0
              ? Math.floor(resp.rawMaxTokens)
              : null
        if (maxTokens !== null) {
          const modelKey =
            typeof resp.model === 'string' && resp.model.trim()
              ? resp.model.trim()
              : session.currentModelId
          if (modelKey) {
            observedModelContextWindows.set(modelKey, maxTokens)
          }
        }
        return maxTokens
      } catch {
        return null
      }
    },
    subscribe(listener: (event: NativeChatAdapterEvent) => void): UiUnsubscribe {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
