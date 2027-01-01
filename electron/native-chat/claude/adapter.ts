import { randomUUID } from 'node:crypto'
import { CHAT_ATTACHMENT_LIMITS } from '../../ai-chat-attachments'
import type { ResolveCliCommandOptions } from '../../tool-installation'
import type { WindowsCliExecutionMode } from '../../windows-elevation'
import {
  isSupportedNativeChatImageMime,
  validateTrustedImageDataUrl,
  type NativeChatAttachmentResolver,
} from '../attachments'
import {
  buildWhitelistedAdapterEvent,
  clearStreamBuffers,
  createStreamBuffers,
  flushStreamBuffers,
  releaseStreamTails,
  redactChatContentText,
  type ContentRedactionContext,
  type NativeChatStreamBuffers,
} from '../events'
import { createLoopbackTurnGate, type LoopbackTurnGate } from '../loopback-turn-gate'
import { formatNativeChatEffortLabel, normalizeNativeChatTokenUsage } from '../options'
import {
  DEFAULT_UNCONSTRAINED_READ_WARNING,
  NATIVE_CHAT_CUSTOMER_MESSAGES,
  NATIVE_CHAT_GUARD_MESSAGES,
  NATIVE_CHAT_QUESTION_LIMITS,
  NativeChatAdapterError,
  classifyChatQuotaError,
  describeChatQuota,
  mapErrorToNativeChatError,
  normalizePermissionBoundaryEntry,
  type ChatInteractionMode,
  type ChatMessageAttachmentInput,
  type ChatPermissionMode,
  type ChatQuestionItem,
  type ChatQuestionOption,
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
  type NativeChatGuardEvent,
  type NativeChatModelOption,
  type NativeChatNormalizedError,
  type NativeChatPermissionBoundaryEntry,
  type NativeChatProviderAdapter,
  type NativeChatProviderOptions,
  type NativeChatQuotaContext,
  type NativeChatReadOptionsInput,
  type NativeChatRespondApprovalInput,
  type NativeChatRespondApprovalResult,
  type NativeChatRespondQuestionInput,
  type NativeChatRespondQuestionResult,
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
import { buildClaudeSystemPromptAddition, type ClaudeSessionPreferences } from './session-preferences'
import {
  buildClaudeStreamArgs,
  spawnClaudeStreamClient,
  type ClaudeInboundControlRequest,
  type ClaudeStreamClient,
  type SpawnClaudeStreamClientOptions,
} from './stream-client'
import { createClaudeToolMemory, identifyClaudeTool, type ClaudeToolMemory } from './tool-memory'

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

export interface ClaudeNativeChatAdapterDependencies {
  resolveCredentials: () => Promise<ClaudeUpstreamCredentials | null> | ClaudeUpstreamCredentials | null
  getQuotaContext?: () => NativeChatQuotaContext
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
  gatewayConnectTimeoutMs?: number
  gatewayIdleTimeoutMs?: number
  resolveAttachment?: NativeChatAttachmentResolver
  probeTimeoutMs?: number
  turnControlTimeoutMs?: number
  stopGracefulTimeoutMs?: number
  /** Share one between adapters, or each of them asks the tool about itself again. */
  toolMemory?: ClaudeToolMemory<ClaudeToolKnowledge>
  /** Read again for every session that opens, so a change counts from the next one. */
  readPreferences?: () => ClaudeSessionPreferences
  workspaceNotice?: string
  onTiming?: (step: 'find' | 'version' | 'models' | 'launch', milliseconds: number) => void
  onLog?: (level: 'info' | 'warn' | 'error', event: string, meta?: Record<string, unknown>) => void
}

export interface ClaudeNativeChatAdapter extends NativeChatProviderAdapter {
  close(options?: NativeChatCloseOptions): Promise<NativeChatCloseResult>
  accountSwitched(options?: NativeChatCloseOptions): Promise<NativeChatCloseResult>
  refreshContextUsage?(nativeSessionId: string): Promise<number | null>
}

export interface ClaudeToolKnowledge {
  capabilities: ClaudeCliCapabilities
  options: NativeChatProviderOptions
  wireModelValueByCanonicalId: ReadonlyMap<string, string>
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

interface ParsedClaudeQuestionEntry {
  item: ChatQuestionItem
  wireKey: string
}

interface PendingQuestionEntry {
  questionId: string
  turnId: string
  requestId: string
  toolUseId: string
  input: Record<string, unknown>
  entries: readonly ParsedClaudeQuestionEntry[]
  cancelled: boolean
}

interface StreamedBlockRecord {
  kind: 'thinking' | 'text'
  text: string
  matchedInAssistant: boolean
}

interface MessageContentDedupState {
  byStreamIndex: Map<number, StreamedBlockRecord>
  thinkingOrder: StreamedBlockRecord[]
  textOrder: StreamedBlockRecord[]
}

interface ActiveTurnState {
  turnId: string
  requestId: string
  expectedPermissionMode: ChatPermissionMode
  expectedInteractionMode: ChatInteractionMode
  resolvedModelId: string | null
  turnStartModeVerified: boolean
  planExitApproved: boolean
  planExitTargetPermissionMode: ChatPermissionMode | null
  planExitRecoveryPromise: Promise<void> | null
  planExitDegradedToAsk: boolean
  emittedStarted: boolean
  settled: boolean
  stopping: boolean
  currentStreamMessageId: string
  contentDedupByMsg: Map<string, MessageContentDedupState>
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
  readonly turnGate: LoopbackTurnGate
  gateway: ClaudeLoopbackGateway
  settingsHandle: ClaudeSettingsFileHandle
  client: ClaudeStreamClient
  streamBuffers: NativeChatStreamBuffers
  allowFullAccess: boolean
  allowAuto: boolean
  wireModelValueByCanonicalId: ReadonlyMap<string, string>
  currentModelId: string | null
  currentReasoningEffort: string | null
  currentPermissionMode: ChatPermissionMode
  currentInteractionMode: ChatInteractionMode
  observedWirePermissionMode: string | null
  permissionMismatchDetected: boolean
  closed: boolean
  closingPromise: Promise<NativeChatCloseResult> | null
  activeTurn: ActiveTurnState | null
  liveBackgroundTaskIds: Set<string>
  pendingApprovals: Map<string, PendingApprovalEntry>
  pendingQuestions: Map<string, PendingQuestionEntry>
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

const TERMINAL_BACKGROUND_TASK_STATUSES = new Set([
  'completed',
  'failed',
  'stopped',
  'cancelled',
  'canceled',
  'killed',
  'done',
  'error',
  'exited',
])

function stripClaudeContextWindowSuffix(modelId: string): string {
  return modelId.trim().replace(/\[[^\]]+\]$/, '').trim().toLowerCase()
}

export function doesClaudeInitModelMatch(
  expectedModelId: string | null | undefined,
  observedModelId: string | null | undefined,
): boolean {
  if (!expectedModelId || !observedModelId) {
    return true
  }
  const expected = stripClaudeContextWindowSuffix(expectedModelId)
  const observed = stripClaudeContextWindowSuffix(observedModelId)
  if (!expected || !observed) {
    return true
  }
  if (expected === observed) {
    return true
  }
  const expectedBase = expected.replace(/-\d{8}$/, '')
  const observedBase = observed.replace(/-\d{8}$/, '')
  return expectedBase === observed || observedBase === expected
}

function readBackgroundTaskIdCandidate(obj: Record<string, unknown>): string | null {
  const candidates = [obj.task_id, obj.taskId, obj.id]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim()
    }
  }
  return null
}

function isTerminalBackgroundTaskStatus(status: unknown): boolean {
  return typeof status === 'string' && TERMINAL_BACKGROUND_TASK_STATUSES.has(status.trim().toLowerCase())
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
  options?: { allowExitedPlan?: boolean },
): { matched: boolean; reportedMode: ChatPermissionMode } {
  const mismatchMode: ChatPermissionMode = expectedPermissionMode === 'ask' ? 'full-access' : 'ask'
  const mapped = mapClaudeWireModeToPermissionMode(wireMode)
  if (mapped === null || mapped === 'dontAsk') {
    return {
      matched: false,
      reportedMode: mismatchMode,
    }
  }
  if (expectedInteractionMode === 'plan') {
    if (mapped === 'plan') {
      return { matched: true, reportedMode: expectedPermissionMode }
    }
    if (options?.allowExitedPlan === true && mapped === expectedPermissionMode) {
      return { matched: true, reportedMode: expectedPermissionMode }
    }
    return {
      matched: false,
      reportedMode: mapped === expectedPermissionMode ? mismatchMode : mapped,
    }
  }
  if (mapped === 'plan') {
    return {
      matched: false,
      reportedMode: mismatchMode,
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

function extractModelArrayFromPayloads(
  initPayload: Record<string, unknown> | null,
  listModelsPayload: Record<string, unknown> | null,
): unknown[] {
  if (Array.isArray(listModelsPayload?.models)) {
    return listModelsPayload.models
  }
  if (Array.isArray(listModelsPayload?.supported_models)) {
    return listModelsPayload.supported_models
  }
  if (Array.isArray(initPayload?.models)) {
    return initPayload.models
  }
  if (Array.isArray(initPayload?.supported_models)) {
    return initPayload.supported_models
  }
  return []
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
  const rawModels = extractModelArrayFromPayloads(initPayload, listModelsPayload)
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
    const fallbackDisplayName =
      isPlainRecord(item) && typeof item.displayName === 'string' ? item.displayName : null
    out.push({
      id,
      displayName: formatNativeChatEffortLabel(id, fallbackDisplayName),
      ...(defaultEffort && id === defaultEffort ? { isDefault: true } : {}),
    })
  }
  return out.length > 0 ? out : null
}

function readModelContextWindow(
  entry: Record<string, unknown>,
  canonicalId: string,
  rawValue: string,
  observedContextWindows: ReadonlyMap<string, number>,
): number | null {
  if (typeof entry.contextWindowTokens === 'number' && Number.isFinite(entry.contextWindowTokens) && entry.contextWindowTokens > 0) {
    return Math.floor(entry.contextWindowTokens)
  }
  if (typeof entry.contextWindow === 'number' && Number.isFinite(entry.contextWindow) && entry.contextWindow > 0) {
    return Math.floor(entry.contextWindow)
  }
  return observedContextWindows.get(canonicalId) ?? observedContextWindows.get(rawValue) ?? null
}

function normalizeClaudeModelsFromProbe(params: {
  initPayload: Record<string, unknown> | null
  listModelsPayload: Record<string, unknown> | null
  defaultModelHint: string | null
  defaultEffortHint: string | null
  observedContextWindows: ReadonlyMap<string, number>
}): {
  models: NativeChatModelOption[]
  wireModelValueByCanonicalId: ReadonlyMap<string, string>
  defaultModelId: string | null
  effortOptions: readonly NativeChatEffortOption[] | null
  defaultEffort: string | null
  contextWindowTokens: number | null
} {
  const rawModels = extractModelArrayFromPayloads(params.initPayload, params.listModelsPayload)

  interface ParsedModelCandidate {
    id: string
    displayName: string
    fromAlias: boolean
    supportsImages: boolean
    supportsEffort: boolean
    efforts: NativeChatEffortOption[] | null
    contextWindow: number | null
    isDefaultFlag: boolean
  }

  const byId = new Map<string, ParsedModelCandidate>()
  const defaultAliasFallbackById = new Map<string, ParsedModelCandidate>()
  const aliasToCanonicalId = new Map<string, string>()
  const wireModelValueByCanonicalId = new Map<string, string>()
  let defaultFromAlias: string | null = null

  const recordWireModelValue = (canonicalId: string, wireValue: string) => {
    const key = canonicalId.toLowerCase()
    const existingWire = wireModelValueByCanonicalId.get(key)
    if (wireValue.toLowerCase() === 'default') {
      if (!existingWire) {
        wireModelValueByCanonicalId.set(key, wireValue)
      }
      return
    }
    const isWireAlias = wireValue.toLowerCase() !== key
    if (
      !existingWire ||
      existingWire.toLowerCase() === 'default' ||
      (existingWire.toLowerCase() === key && isWireAlias)
    ) {
      wireModelValueByCanonicalId.set(key, wireValue)
    }
  }

  for (const entry of rawModels) {
    if (!isPlainRecord(entry) || entry.disabled === true) {
      continue
    }
    const rawValue = (
      typeof entry.value === 'string'
        ? entry.value
        : typeof entry.id === 'string'
          ? entry.id
          : ''
    ).trim()
    if (!rawValue) {
      continue
    }
    const resolved = (
      typeof entry.resolvedModel === 'string'
        ? entry.resolvedModel
        : typeof entry.resolved_model === 'string'
          ? entry.resolved_model
          : ''
    ).trim()

    const supportsImages = typeof entry.supportsImages === 'boolean' ? entry.supportsImages : true
    const supportsEffort = Boolean(entry.supportsEffort)
    const efforts = supportsEffort
      ? mapEffortOptions(entry.supportedEffortLevels, params.defaultEffortHint)
      : null

    if (rawValue.toLowerCase() === 'default') {
      if (!resolved || resolved.toLowerCase() === 'default') {
        continue
      }
      if (!defaultFromAlias) {
        defaultFromAlias = resolved
      }
      aliasToCanonicalId.set('default', resolved)
      recordWireModelValue(resolved, rawValue)
      const fallbackCtx = readModelContextWindow(entry, resolved, rawValue, params.observedContextWindows)
      if (!defaultAliasFallbackById.has(resolved)) {
        defaultAliasFallbackById.set(resolved, {
          id: resolved,
          displayName: resolved,
          fromAlias: true,
          supportsImages,
          supportsEffort,
          efforts,
          contextWindow: fallbackCtx,
          isDefaultFlag: true,
        })
      }
      continue
    }

    const canonicalId = resolved && resolved.toLowerCase() !== 'default' ? resolved : rawValue
    if (canonicalId.toLowerCase() === 'default') {
      continue
    }
    aliasToCanonicalId.set(rawValue.toLowerCase(), canonicalId)
    aliasToCanonicalId.set(canonicalId.toLowerCase(), canonicalId)
    recordWireModelValue(canonicalId, rawValue)

    const isAliasRow = Boolean(resolved && resolved.toLowerCase() !== rawValue.toLowerCase())
    const rawDisplay = typeof entry.displayName === 'string' ? entry.displayName.trim() : ''
    const isGenericDefaultDisplay = /^default(\b|\s*\()/i.test(rawDisplay)
    const displayName =
      isAliasRow || !rawDisplay || isGenericDefaultDisplay ? canonicalId : rawDisplay
    const contextWindow = readModelContextWindow(entry, canonicalId, rawValue, params.observedContextWindows)

    const existing = byId.get(canonicalId)
    if (existing) {
      byId.set(canonicalId, {
        id: canonicalId,
        displayName:
          !existing.fromAlias
            ? existing.displayName
            : !isAliasRow
              ? displayName
              : existing.displayName,
        fromAlias: existing.fromAlias && isAliasRow,
        supportsImages: existing.supportsImages && supportsImages,
        supportsEffort: existing.supportsEffort || supportsEffort,
        efforts: existing.efforts ?? efforts,
        contextWindow: existing.contextWindow ?? contextWindow,
        isDefaultFlag: existing.isDefaultFlag || entry.isDefault === true,
      })
    } else {
      byId.set(canonicalId, {
        id: canonicalId,
        displayName,
        fromAlias: isAliasRow,
        supportsImages,
        supportsEffort,
        efforts,
        contextWindow,
        isDefaultFlag: entry.isDefault === true,
      })
    }
  }

  for (const [id, fallback] of defaultAliasFallbackById.entries()) {
    if (!byId.has(id)) {
      byId.set(id, fallback)
    }
  }

  const parsed = [...byId.values()]
  const rawHint = params.defaultModelHint?.trim() || null
  const resolvedHint = rawHint
    ? (aliasToCanonicalId.get(rawHint.toLowerCase()) ?? (byId.has(rawHint) ? rawHint : null))
    : null

  let defaultModelId: string | null = null
  if (resolvedHint && byId.has(resolvedHint)) {
    defaultModelId = resolvedHint
  } else if (defaultFromAlias && byId.has(defaultFromAlias)) {
    defaultModelId = defaultFromAlias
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
    wireModelValueByCanonicalId,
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
  quotaContext?: NativeChatQuotaContext,
): NativeChatErrorCode | undefined {
  const quotaCode = classifyChatQuotaError(undefined, payload, text, quotaContext)
  if (quotaCode) return quotaCode
  if (/context_length_exceeded|context length|context window|maximum context|too many tokens|prompt is too long/i.test(text)) {
    return 'CONTEXT_FULL'
  }
  return undefined
}

async function buildClaudeUserMessageContent(
  text: string,
  attachments: readonly ChatMessageAttachmentInput[] | undefined,
  resolveAttachment: NativeChatAttachmentResolver | undefined,
): Promise<Array<Record<string, unknown>>> {
  const blocks: Array<Record<string, unknown>> = []
  if (text.length > 0) {
    blocks.push({ type: 'text', text })
  }
  const items = Array.isArray(attachments) ? attachments : []
  if (items.length === 0) {
    return blocks.length > 0 ? blocks : [{ type: 'text', text }]
  }
  if (!resolveAttachment) {
    throw new NativeChatAdapterError(
      'ATTACHMENT_NOT_FOUND',
      NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_NOT_FOUND,
      { retryable: false },
    )
  }

  for (const att of items) {
    const safeRequest: ChatMessageAttachmentInput = {
      attachmentId: att.attachmentId,
      name: att.name,
      kind: att.kind,
      ...(att.mimeType !== undefined ? { mimeType: att.mimeType } : {}),
      sizeBytes: typeof att.sizeBytes === 'number' && Number.isFinite(att.sizeBytes) ? att.sizeBytes : 0,
    }
    let resolved: Awaited<ReturnType<NativeChatAttachmentResolver>>
    try {
      resolved = await resolveAttachment(safeRequest)
    } catch (error) {
      if (error instanceof NativeChatAdapterError) {
        throw error
      }
      throw new NativeChatAdapterError(
        'ATTACHMENT_NOT_FOUND',
        NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_NOT_FOUND,
        { retryable: false },
      )
    }
    if (!resolved) {
      throw new NativeChatAdapterError(
        'ATTACHMENT_NOT_FOUND',
        NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_NOT_FOUND,
        { retryable: false },
      )
    }

    if (resolved.kind === 'image') {
      if (!isSupportedNativeChatImageMime(resolved.mimeType)) {
        throw new NativeChatAdapterError(
          'UNSUPPORTED',
          NATIVE_CHAT_CUSTOMER_MESSAGES.UNSUPPORTED,
          { retryable: false },
        )
      }
      let mediaType: string = resolved.mimeType
      let base64Data = ''
      if (Buffer.isBuffer(resolved.bytes)) {
        if (resolved.bytes.byteLength <= 0) {
          throw new NativeChatAdapterError(
            'ATTACHMENT_NOT_FOUND',
            NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_NOT_FOUND,
            { retryable: false },
          )
        }
        if (resolved.bytes.byteLength > CHAT_ATTACHMENT_LIMITS.storedBytes) {
          throw new NativeChatAdapterError(
            'ATTACHMENT_LIMIT_EXCEEDED',
            NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_LIMIT_EXCEEDED,
            { retryable: false },
          )
        }
        base64Data = resolved.bytes.toString('base64')
      } else {
        const cleanDataUrl = validateTrustedImageDataUrl(resolved.dataUrl)
        if (!cleanDataUrl) {
          throw new NativeChatAdapterError(
            'ATTACHMENT_NOT_FOUND',
            NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_NOT_FOUND,
            { retryable: false },
          )
        }
        const commaIdx = cleanDataUrl.indexOf(',')
        const headerPart = cleanDataUrl.slice(5, commaIdx)
        const mimeRaw = headerPart.split(';')[0]?.trim().toLowerCase() ?? ''
        const normalizedMime = mimeRaw === 'image/jpg' ? 'image/jpeg' : mimeRaw
        if (!isSupportedNativeChatImageMime(normalizedMime)) {
          throw new NativeChatAdapterError(
            'UNSUPPORTED',
            NATIVE_CHAT_CUSTOMER_MESSAGES.UNSUPPORTED,
            { retryable: false },
          )
        }
        const b64 = cleanDataUrl.slice(commaIdx + 1)
        const decodedBytes = Buffer.from(b64, 'base64').byteLength
        if (decodedBytes <= 0) {
          throw new NativeChatAdapterError(
            'ATTACHMENT_NOT_FOUND',
            NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_NOT_FOUND,
            { retryable: false },
          )
        }
        if (decodedBytes > CHAT_ATTACHMENT_LIMITS.storedBytes) {
          throw new NativeChatAdapterError(
            'ATTACHMENT_LIMIT_EXCEEDED',
            NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_LIMIT_EXCEEDED,
            { retryable: false },
          )
        }
        mediaType = normalizedMime
        base64Data = b64
      }
      blocks.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: mediaType,
          data: base64Data,
        },
      })
      continue
    }

    if (resolved.kind === 'text') {
      if (typeof resolved.text !== 'string') {
        throw new NativeChatAdapterError(
          'ATTACHMENT_NOT_FOUND',
          NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_NOT_FOUND,
          { retryable: false },
        )
      }
      blocks.push({
        type: 'document',
        source: {
          type: 'text',
          media_type: 'text/plain',
          data: resolved.text,
        },
        ...(att.name ? { title: att.name } : {}),
      })
      continue
    }

    if (resolved.kind === 'file') {
      if (resolved.mimeType === 'application/pdf' && Buffer.isBuffer(resolved.bytes)) {
        if (resolved.bytes.byteLength <= 0) {
          throw new NativeChatAdapterError(
            'ATTACHMENT_NOT_FOUND',
            NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_NOT_FOUND,
            { retryable: false },
          )
        }
        if (resolved.bytes.byteLength > CHAT_ATTACHMENT_LIMITS.storedBytes) {
          throw new NativeChatAdapterError(
            'ATTACHMENT_LIMIT_EXCEEDED',
            NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_LIMIT_EXCEEDED,
            { retryable: false },
          )
        }
        blocks.push({
          type: 'document',
          source: {
            type: 'base64',
            media_type: 'application/pdf',
            data: resolved.bytes.toString('base64'),
          },
          ...(att.name ? { title: att.name } : {}),
        })
        continue
      }
      if (typeof resolved.text === 'string') {
        blocks.push({
          type: 'document',
          source: {
            type: 'text',
            media_type: 'text/plain',
            data: resolved.text,
          },
          ...(att.name ? { title: att.name } : {}),
        })
        continue
      }
    }

    throw new NativeChatAdapterError(
      'UNSUPPORTED',
      NATIVE_CHAT_CUSTOMER_MESSAGES.UNSUPPORTED,
      { retryable: false },
    )
  }

  return blocks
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
  const lingeringSessions = new Map<string, ClaudeSessionRuntime>()
  const inFlightClosings = new Map<string, Promise<NativeChatCloseResult>>()
  const observedModelContextWindows = new Map<string, number>()
  const globalKnownSecrets = new Set<string>()
  const toolMemory = deps.toolMemory ?? createClaudeToolMemory<ClaudeToolKnowledge>()
  // Questions to the tool that are still open, each with what ends when its process is gone.
  const openQuestions = new Map<AbortController, Promise<unknown>>()
  let accountEpoch = 0

  const dispatchSafeEvent = (event: NativeChatGuardEvent) => {
    for (const listener of listeners) {
      try {
        listener(event)
      } catch {
        // isolate subscriber errors
      }
    }
  }

  const emitRawEvent = (
    session: ClaudeSessionRuntime | null,
    raw: NativeChatAdapterEvent,
  ) => {
    const buffers = session?.streamBuffers ?? createStreamBuffers()
    if (raw.type === 'action-started') {
      releaseStreamTails(buffers, raw.nativeSessionId, raw.turnId, raw.requestId, dispatchSafeEvent)
    }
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
    const safeEvent = buildWhitelistedAdapterEvent(raw, buffers, redactionCtx)
    if (!safeEvent) {
      return
    }
    if (
      raw.type === 'turn-failed' &&
      safeEvent.type === 'turn-failed' &&
      isPlainRecord(raw.error) &&
      raw.error.customerSafe === true &&
      isPlainRecord(safeEvent.error)
    ) {
      Object.defineProperty(safeEvent.error, 'customerSafe', {
        value: true,
        enumerable: false,
        configurable: true,
      })
    }
    dispatchSafeEvent(safeEvent)
  }

  const flushBufferedStreamText = (session: ClaudeSessionRuntime, turn: ActiveTurnState) => {
    // 正文入流时已计入全文。脱敏后直接交给订阅方，再过 emitRawEvent 会把同一段尾字重新暂存。
    flushStreamBuffers(
      session.streamBuffers,
      session.nativeSessionId,
      turn.turnId,
      turn.requestId,
      [...globalKnownSecrets, session.gateway.token, ...session.observedCredentialsSecrets],
      dispatchSafeEvent,
    )
  }

  const closeTurnGateAndStopBackgroundTasks = (
    session: ClaudeSessionRuntime,
    reason: string,
    expectedRequestId?: string,
  ) => {
    session.turnGate.closeTurn(reason, expectedRequestId)
    if (session.liveBackgroundTaskIds.size === 0) {
      return
    }
    const taskIds = [...session.liveBackgroundTaskIds]
    session.liveBackgroundTaskIds.clear()
    for (const taskId of taskIds) {
      void session.client.stopTask(taskId, turnControlTimeoutMs).catch(() => undefined)
    }
  }

  const trackBackgroundTasksFromSystemFrame = (
    session: ClaudeSessionRuntime,
    subtype: string,
    frame: Record<string, unknown>,
  ) => {
    const newlyAddedIds: string[] = []
    if (subtype === 'task_started' || subtype === 'task_updated') {
      const taskObj = isPlainRecord(frame.task) ? frame.task : null
      const taskId = readBackgroundTaskIdCandidate(taskObj ?? frame)
      if (taskId) {
        const status = taskObj?.status ?? frame.status
        if (isTerminalBackgroundTaskStatus(status)) {
          session.liveBackgroundTaskIds.delete(taskId)
        } else if (!session.liveBackgroundTaskIds.has(taskId)) {
          session.liveBackgroundTaskIds.add(taskId)
          newlyAddedIds.push(taskId)
        }
      }
    } else if (subtype === 'task_notification') {
      const taskId = readBackgroundTaskIdCandidate(frame)
      if (taskId) {
        const status = frame.status
        if (!status || isTerminalBackgroundTaskStatus(status)) {
          session.liveBackgroundTaskIds.delete(taskId)
        } else if (!session.liveBackgroundTaskIds.has(taskId)) {
          session.liveBackgroundTaskIds.add(taskId)
          newlyAddedIds.push(taskId)
        }
      }
    } else if (subtype === 'background_tasks_changed') {
      const nextActiveIds = new Set<string>()
      let sawList = false
      const listCandidates = [frame.tasks, frame.active_tasks, frame.task_ids, frame.active_task_ids]
      for (const candidateList of listCandidates) {
        if (!Array.isArray(candidateList)) {
          continue
        }
        sawList = true
        for (const item of candidateList) {
          if (typeof item === 'string' && item.trim().length > 0) {
            nextActiveIds.add(item.trim())
          } else if (isPlainRecord(item)) {
            const id = readBackgroundTaskIdCandidate(item)
            if (id && !isTerminalBackgroundTaskStatus(item.status)) {
              nextActiveIds.add(id)
            }
          }
        }
      }
      if (sawList) {
        session.liveBackgroundTaskIds.clear()
        for (const id of nextActiveIds) {
          session.liveBackgroundTaskIds.add(id)
          newlyAddedIds.push(id)
        }
      } else {
        const singleId = readBackgroundTaskIdCandidate(frame)
        if (singleId) {
          if (isTerminalBackgroundTaskStatus(frame.status)) {
            session.liveBackgroundTaskIds.delete(singleId)
          } else if (!session.liveBackgroundTaskIds.has(singleId)) {
            session.liveBackgroundTaskIds.add(singleId)
            newlyAddedIds.push(singleId)
          }
        }
      }
    }

    const turnActive = Boolean(session.activeTurn && !session.activeTurn.settled && !session.activeTurn.stopping)
    if (!turnActive && newlyAddedIds.length > 0) {
      for (const taskId of newlyAddedIds) {
        session.liveBackgroundTaskIds.delete(taskId)
        void session.client.stopTask(taskId, turnControlTimeoutMs).catch(() => undefined)
      }
    }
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
    closeTurnGateAndStopBackgroundTasks(session, 'turn-failed', turn.requestId)
    flushBufferedStreamText(session, turn)
    session.activeTurn = null
    cancelPendingInteractivesForTurn(session, turn.turnId)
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
    const preserveCustomerMessage =
      rawError instanceof NativeChatAdapterError ||
      (isPlainRecord(rawError) && rawError.customerSafe === true)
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
            { redact, quotaContext: deps.getQuotaContext?.() },
          )
        : mapErrorToNativeChatError(rawError, {
            fallbackCode: 'PROVIDER_RESPONSE_FAILED',
            redact,
            quotaContext: deps.getQuotaContext?.(),
          })

    if (preserveCustomerMessage && isPlainRecord(normalized)) {
      Object.defineProperty(normalized, 'customerSafe', {
        value: true,
        enumerable: false,
        configurable: true,
      })
    }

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

  const timed = async <T>(
    step: 'find' | 'version' | 'models' | 'launch',
    work: () => Promise<T>,
  ): Promise<T> => {
    const startedAt = performance.now()
    try {
      return await work()
    } finally {
      deps.onTiming?.(step, Math.round(performance.now() - startedAt))
    }
  }

  const findTool = () => timed('find', () => resolveClaudeCliExecutable({
    env: deps.env,
    windowsExecutionMode,
    resolveCliOptions: deps.resolveCliOptions,
    resolveCommand: deps.resolveCommand,
  }))

  const learnAboutTool = async (
    resolvedCommand: ResolvedClaudeCliExecutable,
    input: NativeChatReadOptionsInput,
  ): Promise<ClaudeToolKnowledge> => {
    const question = new AbortController()
    const { signal } = question
    const giveUp = () => question.abort(new NativeChatAdapterError(
      'PROVIDER_UNAVAILABLE',
      NATIVE_CHAT_CUSTOMER_MESSAGES.PROVIDER_UNAVAILABLE,
      { retryable: true, cause: 'stopped' },
    ))
    if (input.signal?.aborted) giveUp()
    input.signal?.addEventListener('abort', giveUp, { once: true })
    const answer = identifyClaudeTool(resolvedCommand).then((identity) => toolMemory.learn(
      identity, () => askTool(resolvedCommand, input, signal), signal,
    ))
    openQuestions.set(question, answer)
    try {
      return await answer
    } catch (error) {
      // A process that was ended from here has its own way of failing.
      throw signal.aborted ? signal.reason : error
    } finally {
      openQuestions.delete(question)
      input.signal?.removeEventListener('abort', giveUp)
    }
  }

  /** Nothing is being answered yet, so there is nothing to wait for but the process. */
  const dropOpenQuestions = async (accountSwitch: boolean): Promise<void> => {
    const code = accountSwitch ? 'ACCOUNT_SWITCHED' : 'PROVIDER_UNAVAILABLE'
    await Promise.all([...openQuestions].map(([question, answer]) => {
      question.abort(new NativeChatAdapterError(code, NATIVE_CHAT_CUSTOMER_MESSAGES[code], { cause: 'stopped' }))
      return answer.catch(() => undefined)
    }))
  }

  const askTool = async (
    resolvedCommand: ResolvedClaudeCliExecutable,
    input: NativeChatReadOptionsInput,
    signal: AbortSignal,
  ): Promise<ClaudeToolKnowledge> => {
    let probeGateway: ClaudeLoopbackGateway | null = null
    let probeSettings: ClaudeSettingsFileHandle | null = null
    let probeClient: ClaudeStreamClient | null = null
    const killProbe = () => { void probeClient?.forceKill().catch(() => undefined) }
    signal.addEventListener('abort', killProbe, { once: true })

    try {
      const childEnv = buildClaudeChildEnvironment({
        baseEnv: deps.env,
        windowsExecutionMode,
        platform,
      })
      const versionInfo = await timed('version', () => queryClaudeCliVersion({
        resolvedCommand,
        env: childEnv,
        cwd: input.projectFolder,
        platform,
        signal,
        runVersionCommand: deps.runVersionCommand,
      }))
      signal.throwIfAborted()
      const capabilities = versionInfo.capabilities

      probeGateway = await startClaudeLoopbackGateway({
        resolveCredentials: wrapCredentialResolver(),
        getQuotaContext: deps.getQuotaContext,
        probeMode: true,
        allowLoopbackUpstream: deps.allowLoopbackUpstream,
        connectTimeoutMs: deps.gatewayConnectTimeoutMs,
        idleTimeoutMs: deps.gatewayIdleTimeoutMs,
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

      signal.throwIfAborted()
      const askedAt = performance.now()
      probeClient = await spawnClaudeStreamClient({
        resolvedCommand,
        args,
        env: childEnv,
        cwd: input.projectFolder,
        platform,
        extraSecrets: [probeGateway.token],
        spawnProcess: deps.spawnProcess,
        execTaskkill: deps.execTaskkill,
      })

      signal.throwIfAborted()
      const timeoutMs = input.timeoutMs ?? probeTimeoutMs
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
      // Both may fail on an older tool, but not because it was stopped here.
      signal.throwIfAborted()
      deps.onTiming?.('models', Math.round(performance.now() - askedAt))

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

      return {
        capabilities,
        options: providerOptions,
        wireModelValueByCanonicalId: normalizedModels.wireModelValueByCanonicalId,
        allowFullAccess: permissionModes.includes('full-access'),
        allowAuto: permissionModes.includes('auto'),
      }
    } finally {
      signal.removeEventListener('abort', killProbe)
      if (signal.aborted) await probeClient?.forceKill().catch(() => undefined)
      else await probeClient?.close(800).catch(() => undefined)
      await probeGateway?.close().catch(() => undefined)
      await probeSettings?.cleanup().catch(() => undefined)
    }
  }

  const cancelPendingInteractives = (session: ClaudeSessionRuntime) => {
    for (const pending of session.pendingApprovals.values()) {
      pending.cancelled = true
    }
    session.pendingApprovals.clear()
    for (const pendingQ of session.pendingQuestions.values()) {
      pendingQ.cancelled = true
    }
    session.pendingQuestions.clear()
  }

  const cancelPendingInteractivesForTurn = (session: ClaudeSessionRuntime, turnId: string) => {
    for (const [approvalId, pending] of session.pendingApprovals.entries()) {
      if (pending.turnId === turnId) {
        pending.cancelled = true
        session.pendingApprovals.delete(approvalId)
      }
    }
    for (const [questionId, pendingQ] of session.pendingQuestions.entries()) {
      if (pendingQ.turnId === turnId) {
        pendingQ.cancelled = true
        session.pendingQuestions.delete(questionId)
      }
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

    let closing!: Promise<NativeChatCloseResult>
    const run = async (): Promise<NativeChatCloseResult> => {
      closeTurnGateAndStopBackgroundTasks(session, options.reason ?? 'session-closing')
      session.turnGate.dispose(options.reason ?? 'session-closing')
      session.gateway.abortActiveRequests()
      cancelPendingInteractives(session)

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

      const exited = session.client.hasExited()
      if (!exited) {
        forced = true
        timedOut = true
        lingeringSessions.set(session.nativeSessionId, session)
      } else {
        lingeringSessions.delete(session.nativeSessionId)
      }

      if (session.activeTurn && !session.activeTurn.settled) {
        if (options.reason === 'account-switched') {
          settleTurnFailed(
            session,
            session.activeTurn,
            NATIVE_CHAT_CUSTOMER_MESSAGES.ACCOUNT_SWITCHED,
            'ACCOUNT_SWITCHED',
          )
        } else if (options.reason === 'permission-mode-mismatch') {
          settleTurnFailed(
            session,
            session.activeTurn,
            NATIVE_CHAT_CUSTOMER_MESSAGES.PERMISSION_MODE_UNSUPPORTED,
            'PERMISSION_MODE_UNSUPPORTED',
          )
        } else if (options.reason === 'stop-timeout') {
          settleTurnFailed(
            session,
            session.activeTurn,
            NATIVE_CHAT_CUSTOMER_MESSAGES.PROVIDER_RESPONSE_FAILED,
            'PROVIDER_RESPONSE_FAILED',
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

      if (!exited) {
        return {
          closed: false,
          forced: true,
          timedOut: true,
          customerMessage: NATIVE_CHAT_GUARD_MESSAGES.forceTerminateFailed,
        }
      }

      return {
        closed: true,
        forced,
        timedOut,
      }
    }

    closing = run().finally(() => {
      if (session.closingPromise === closing && !session.client.hasExited()) {
        session.closingPromise = null
      }
      if (inFlightClosings.get(session.nativeSessionId) === closing) {
        inFlightClosings.delete(session.nativeSessionId)
      }
    })
    session.closingPromise = closing
    inFlightClosings.set(session.nativeSessionId, closing)
    return closing
  }

  const triggerPermissionMismatchShutdown = (
    session: ClaudeSessionRuntime,
    turn: ActiveTurnState,
    reportedMode: ChatPermissionMode,
    emittedTurnStartNeeded: boolean,
  ) => {
    turn.stopping = true
    session.permissionMismatchDetected = true
    closeTurnGateAndStopBackgroundTasks(session, 'permission-mode-mismatch', turn.requestId)
    if (emittedTurnStartNeeded && !turn.emittedStarted) {
      turn.emittedStarted = true
      emitRawEvent(session, {
        type: 'turn-started',
        nativeSessionId: session.nativeSessionId,
        turnId: turn.turnId,
        requestId: turn.requestId,
        modelId: turn.resolvedModelId,
        permissionMode: reportedMode,
        interactionMode: turn.expectedInteractionMode,
      })
      return
    }
    void closeSessionRuntime(session, {
      forced: true,
      reason: 'permission-mode-mismatch',
    })
  }

  const recoverPlanExitPermissionMode = (
    session: ClaudeSessionRuntime,
    turn: ActiveTurnState,
    targetMode: ChatPermissionMode,
  ): Promise<void> => {
    if (turn.planExitRecoveryPromise) {
      return turn.planExitRecoveryPromise
    }
    const actionId = `plan-exit-permission-restore-${turn.turnId}`
    const actionTitle = '恢复权限档位'
    const targetWireMode = mapPermissionModeToClaudeWire(targetMode, 'default')
    const run = (async () => {
      if (session.closed || turn.settled || turn.stopping) {
        return
      }
      emitRawEvent(session, {
        type: 'action-started',
        nativeSessionId: session.nativeSessionId,
        turnId: turn.turnId,
        requestId: turn.requestId,
        actionId,
        actionType: 'permission-mode',
        title: actionTitle,
        toolName: 'ExitPlanMode',
      })

      let confirmed = false
      let isIllegalMode = false
      let illegalMismatchMode: ChatPermissionMode = targetMode === 'ask' ? 'full-access' : 'ask'
      try {
        const permResp = await session.client.setPermissionMode(targetWireMode, turnControlTimeoutMs)
        const reportedWire =
          typeof permResp.mode === 'string'
            ? permResp.mode
            : typeof permResp.permissionMode === 'string'
              ? permResp.permissionMode
              : null
        const effectiveWire =
          reportedWire ??
          (session.observedWirePermissionMode === targetWireMode ? targetWireMode : null)
        if (effectiveWire !== null) {
          const mapped = mapClaudeWireModeToPermissionMode(effectiveWire)
          if (mapped === targetMode) {
            confirmed = true
          } else if (mapped !== 'ask') {
            isIllegalMode = true
            illegalMismatchMode =
              mapped === null || mapped === 'dontAsk' || mapped === 'plan'
                ? targetMode === 'ask'
                  ? 'full-access'
                  : 'ask'
                : mapped
          }
        }
      } catch {
        confirmed = false
      }

      if (session.closed) {
        return
      }

      if (isIllegalMode) {
        if (!turn.settled) {
          emitRawEvent(session, {
            type: 'action-completed',
            nativeSessionId: session.nativeSessionId,
            turnId: turn.turnId,
            requestId: turn.requestId,
            actionId,
            actionType: 'permission-mode',
            title: actionTitle,
            toolName: 'ExitPlanMode',
            status: 'failed',
            error: 'Permission mode mismatch after plan exit',
          })
          triggerPermissionMismatchShutdown(session, turn, illegalMismatchMode, false)
        }
        return
      }

      if (confirmed) {
        session.observedWirePermissionMode = targetWireMode
        session.currentPermissionMode = targetMode
        session.currentInteractionMode = 'default'
        if (!turn.settled && !turn.stopping) {
          emitRawEvent(session, {
            type: 'action-completed',
            nativeSessionId: session.nativeSessionId,
            turnId: turn.turnId,
            requestId: turn.requestId,
            actionId,
            actionType: 'permission-mode',
            title: actionTitle,
            toolName: 'ExitPlanMode',
            status: 'completed',
            output: '已恢复至目标权限档位',
          })
        }
        return
      }

      turn.planExitDegradedToAsk = true
      turn.expectedPermissionMode = 'ask'
      session.currentPermissionMode = 'ask'
      session.currentInteractionMode = 'default'
      session.observedWirePermissionMode = 'default'
      if (!turn.settled && !turn.stopping) {
        emitRawEvent(session, {
          type: 'action-completed',
          nativeSessionId: session.nativeSessionId,
          turnId: turn.turnId,
          requestId: turn.requestId,
          actionId,
          actionType: 'permission-mode',
          title: actionTitle,
          toolName: 'ExitPlanMode',
          status: 'completed',
          output: '无法恢复原权限档位，已保留在「每次询问」模式继续执行',
        })
      }
    })()
    turn.planExitRecoveryPromise = run
    return run
  }

  const verifyPermissionFrame = (
    session: ClaudeSessionRuntime,
    rawWireMode: unknown,
    isInitFrame: boolean,
  ): boolean => {
    session.observedWirePermissionMode = typeof rawWireMode === 'string' ? rawWireMode : null
    const activeTurn = session.activeTurn
    if (!activeTurn || activeTurn.settled) {
      return true
    }
    const allowExitedPlan = activeTurn.turnStartModeVerified ? activeTurn.planExitApproved : false
    const mapped = mapClaudeWireModeToPermissionMode(rawWireMode)
    if (
      allowExitedPlan &&
      activeTurn.expectedInteractionMode === 'plan' &&
      mapped === 'ask' &&
      activeTurn.expectedPermissionMode !== 'ask'
    ) {
      session.currentInteractionMode = 'default'
      if (!activeTurn.planExitDegradedToAsk) {
        const targetMode = activeTurn.planExitTargetPermissionMode ?? activeTurn.expectedPermissionMode
        void recoverPlanExitPermissionMode(session, activeTurn, targetMode)
      }
      return true
    }

    const checked = resolveReportedPermissionModeForGuard(
      rawWireMode,
      activeTurn.expectedPermissionMode,
      activeTurn.expectedInteractionMode,
      { allowExitedPlan },
    )
    if (checked.matched) {
      if (
        allowExitedPlan &&
        activeTurn.expectedInteractionMode === 'plan' &&
        mapped === activeTurn.expectedPermissionMode
      ) {
        session.currentInteractionMode = 'default'
      }
      if (isInitFrame || !activeTurn.emittedStarted) {
        activeTurn.turnStartModeVerified = true
      }
      if (!activeTurn.emittedStarted) {
        activeTurn.emittedStarted = true
        emitRawEvent(session, {
          type: 'turn-started',
          nativeSessionId: session.nativeSessionId,
          turnId: activeTurn.turnId,
          requestId: activeTurn.requestId,
          modelId: activeTurn.resolvedModelId,
          permissionMode: checked.reportedMode,
          interactionMode: activeTurn.expectedInteractionMode,
        })
      }
      return true
    }

    triggerPermissionMismatchShutdown(session, activeTurn, checked.reportedMode, true)
    return false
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
      if (subtype === 'init') {
        const permOk = verifyPermissionFrame(session, frame.permissionMode, true)
        const activeTurn = session.activeTurn
        if (
          permOk &&
          activeTurn &&
          !activeTurn.settled &&
          !activeTurn.stopping &&
          activeTurn.resolvedModelId &&
          typeof frame.model === 'string' &&
          frame.model.trim().length > 0 &&
          !doesClaudeInitModelMatch(activeTurn.resolvedModelId, frame.model)
        ) {
          activeTurn.stopping = true
          closeTurnGateAndStopBackgroundTasks(session, 'init-model-mismatch', activeTurn.requestId)
          void session.client.interrupt(turnControlTimeoutMs).catch(() => undefined)
          const secrets = [
            ...globalKnownSecrets,
            session.gateway.token,
            ...session.observedCredentialsSecrets,
          ]
          const safeExpected = redactClaudeDiagnosticString(activeTurn.resolvedModelId, secrets)
          const safeObserved = redactClaudeDiagnosticString(frame.model.trim(), secrets)
          const mismatchMsg = `所选模型（${safeExpected}）与实际启动模型（${safeObserved}）不一致，已停止本轮请求。`
          settleTurnFailed(
            session,
            activeTurn,
            new NativeChatAdapterError('MODEL_UNAVAILABLE', mismatchMsg, {
              customerMessage: mismatchMsg,
              retryable: false,
            }),
          )
        }
      } else if (subtype === 'status' && Object.hasOwn(frame, 'permissionMode')) {
        verifyPermissionFrame(session, frame.permissionMode, false)
      } else if (
        subtype === 'task_started' ||
        subtype === 'task_updated' ||
        subtype === 'task_notification' ||
        subtype === 'background_tasks_changed'
      ) {
        trackBackgroundTasksFromSystemFrame(session, subtype, frame)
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

    if (!turn.turnStartModeVerified) {
      verifyPermissionFrame(session, session.observedWirePermissionMode, false)
      return
    }

    const getOrCreateDedupState = (
      activeTurn: ActiveTurnState,
      msgId: string,
    ): MessageContentDedupState => {
      let existing = activeTurn.contentDedupByMsg.get(msgId)
      if (!existing) {
        if (msgId !== '__initial__' && activeTurn.contentDedupByMsg.has('__initial__')) {
          existing = activeTurn.contentDedupByMsg.get('__initial__')!
          activeTurn.contentDedupByMsg.delete('__initial__')
          activeTurn.contentDedupByMsg.set(msgId, existing)
        } else {
          existing = {
            byStreamIndex: new Map(),
            thinkingOrder: [],
            textOrder: [],
          }
          activeTurn.contentDedupByMsg.set(msgId, existing)
        }
      } else if (msgId !== '__initial__' && activeTurn.contentDedupByMsg.has('__initial__')) {
        const initialState = activeTurn.contentDedupByMsg.get('__initial__')!
        activeTurn.contentDedupByMsg.delete('__initial__')
        for (const [idx, rec] of initialState.byStreamIndex.entries()) {
          if (!existing.byStreamIndex.has(idx)) {
            existing.byStreamIndex.set(idx, rec)
          }
        }
        existing.thinkingOrder.push(...initialState.thinkingOrder)
        existing.textOrder.push(...initialState.textOrder)
      }
      return existing
    }

    const registerStreamBlockStart = (
      state: MessageContentDedupState,
      index: number,
      kind: 'thinking' | 'text',
      initialText: string,
    ) => {
      const rec: StreamedBlockRecord = {
        kind,
        text: initialText,
        matchedInAssistant: false,
      }
      if (index >= 0) {
        state.byStreamIndex.set(index, rec)
      }
      if (kind === 'thinking') {
        state.thinkingOrder.push(rec)
      } else {
        state.textOrder.push(rec)
      }
    }

    const recordStreamBlockDelta = (
      state: MessageContentDedupState,
      index: number,
      kind: 'thinking' | 'text',
      deltaText: string,
    ) => {
      let rec = index >= 0 ? state.byStreamIndex.get(index) : undefined
      if (!rec || rec.kind !== kind) {
        rec = {
          kind,
          text: '',
          matchedInAssistant: false,
        }
        if (index >= 0) {
          state.byStreamIndex.set(index, rec)
        }
        if (kind === 'thinking') {
          state.thinkingOrder.push(rec)
        } else {
          state.textOrder.push(rec)
        }
      }
      rec.text += deltaText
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
        getOrCreateDedupState(turn, turn.currentStreamMessageId)
        const merged = mergeAnthropicTokenUsage(turn.rawUsageAccumulator, event)
        turn.rawUsageAccumulator = merged.raw
        if (merged.normalized) {
          turn.usage = merged.normalized
        }
        return
      }
      if (eventType === 'content_block_start') {
        const index = typeof event.index === 'number' && event.index >= 0 ? event.index : -1
        const block = isPlainRecord(event.content_block) ? event.content_block : null
        if (block && block.type === 'text') {
          const initialText = typeof block.text === 'string' ? block.text : ''
          const state = getOrCreateDedupState(turn, turn.currentStreamMessageId)
          registerStreamBlockStart(state, index, 'text', initialText)
          if (initialText.length > 0) {
            turn.accumulatedText += initialText
            emitRawEvent(session, {
              type: 'text-delta',
              nativeSessionId: session.nativeSessionId,
              turnId: turn.turnId,
              requestId: turn.requestId,
              channel: 'text',
              delta: initialText,
            })
          }
          return
        }
        if (block && block.type === 'thinking') {
          const initialThinking = typeof block.thinking === 'string' ? block.thinking : ''
          const state = getOrCreateDedupState(turn, turn.currentStreamMessageId)
          registerStreamBlockStart(state, index, 'thinking', initialThinking)
          if (initialThinking.length > 0) {
            emitRawEvent(session, {
              type: 'text-delta',
              nativeSessionId: session.nativeSessionId,
              turnId: turn.turnId,
              requestId: turn.requestId,
              channel: 'reasoning',
              delta: initialThinking,
            })
          }
          return
        }
        if (block && block.type === 'tool_use') {
          // 流式开头的参数还是空的，命令和文件名要等同一次调用的完整内容；那一份在工具动手之前就到。
          if (isPlainRecord(block.input) && Object.keys(block.input).length === 0) {
            if (typeof block.name === 'string' && block.name.trim()) {
              emitRawEvent(session, {
                type: 'action-preparing', nativeSessionId: session.nativeSessionId, turnId: turn.turnId, requestId: turn.requestId,
                toolName: block.name.trim(),
              })
            }
            return
          }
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
          const state = getOrCreateDedupState(turn, turn.currentStreamMessageId)
          recordStreamBlockDelta(state, index, 'text', deltaObj.text)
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
          const state = getOrCreateDedupState(turn, turn.currentStreamMessageId)
          recordStreamBlockDelta(state, index, 'thinking', deltaObj.thinking)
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
          const gatewayFailure = session.gateway.getLastObservedFailure('message')
          // A local "Provider" placeholder would look like a forwarded refusal.
          const safeText = redactClaudeDiagnosticString(syntheticText.trim() || gatewayFailure?.detail || '', secrets)
          const statusCode = gatewayFailure?.statusCode ?? frame.apiErrorStatus
          const classifiedCode =
            gatewayFailure?.code ?? classifySyntheticOrResultTextCode(safeText, frame, deps.getQuotaContext?.())
          turn.pendingSyntheticError = {
            message: safeText,
            ...(classifiedCode ? { code: classifiedCode } : {}),
            ...(typeof statusCode === 'number' ? { statusCode } : {}),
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
      const dedupState = getOrCreateDedupState(turn, msgId)

      const reconcileAssistantBlock = (
        kind: 'thinking' | 'text',
        fullText: string,
      ): string => {
        const order = kind === 'thinking' ? dedupState.thinkingOrder : dedupState.textOrder
        const matched = order.find(
          (rec) =>
            !rec.matchedInAssistant &&
            rec.text.length > 0 &&
            (rec.text === fullText || fullText.startsWith(rec.text) || rec.text.startsWith(fullText)),
        )
        if (matched) {
          matched.matchedInAssistant = true
          if (fullText.length > matched.text.length && fullText.startsWith(matched.text)) {
            const suffix = fullText.slice(matched.text.length)
            matched.text = fullText
            return suffix
          }
          return ''
        }
        order.push({
          kind,
          text: fullText,
          matchedInAssistant: true,
        })
        return fullText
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
          block.thinking.length > 0
        ) {
          const deltaToEmit = reconcileAssistantBlock('thinking', block.thinking)
          if (deltaToEmit.length > 0) {
            emitRawEvent(session, {
              type: 'text-delta',
              nativeSessionId: session.nativeSessionId,
              turnId: turn.turnId,
              requestId: turn.requestId,
              channel: 'reasoning',
              delta: deltaToEmit,
            })
          }
        } else if (
          block.type === 'text' &&
          typeof block.text === 'string' &&
          block.text.length > 0
        ) {
          const deltaToEmit = reconcileAssistantBlock('text', block.text)
          if (deltaToEmit.length > 0) {
            turn.accumulatedText += deltaToEmit
            emitRawEvent(session, {
              type: 'text-delta',
              nativeSessionId: session.nativeSessionId,
              turnId: turn.turnId,
              requestId: turn.requestId,
              channel: 'text',
              delta: deltaToEmit,
            })
          }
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

      const isError = frame.is_error === true || Boolean(turn.pendingSyntheticError && !frame.result)
      // A refused message can still end in a blank success frame. A failed
      // auxiliary request (e.g. count_tokens) cannot disprove a successful turn.
      const gatewayFailure = session.gateway.getLastObservedFailure('message')
      const emptyAfterRejection = gatewayFailure && !turn.stopping && !turn.accumulatedText.trim()
        && !(typeof frame.result === 'string' && frame.result.trim())

      if (isError || emptyAfterRejection) {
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
          turn.pendingSyntheticError?.code ?? classifySyntheticOrResultTextCode(rawErrText, frame, deps.getQuotaContext?.())
        settleTurnFailed(
          session,
          turn,
          rawErrText,
          fallbackClassifiedCode,
          turn.pendingSyntheticError?.statusCode ?? (typeof frame.apiErrorStatus === 'number' ? frame.apiErrorStatus : undefined),
        )
        return
      }

      turn.settled = true
      closeTurnGateAndStopBackgroundTasks(session, 'turn-completed', turn.requestId)
      flushBufferedStreamText(session, turn)
      session.activeTurn = null
      cancelPendingInteractivesForTurn(session, turn.turnId)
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

  const parseClaudeAskUserQuestionItems = (
    session: ClaudeSessionRuntime,
    rawInput: Record<string, unknown>,
  ): readonly ParsedClaudeQuestionEntry[] | null => {
    if (!Array.isArray(rawInput.questions) || rawInput.questions.length === 0) {
      return null
    }
    if (rawInput.questions.length > NATIVE_CHAT_QUESTION_LIMITS.maxQuestions) {
      return null
    }
    const secrets = [
      ...globalKnownSecrets,
      session.gateway.token,
      ...session.observedCredentialsSecrets,
    ]
    const redact = (value: string) => redactClaudeDiagnosticString(value, secrets)
    const seenIds = new Set<string>()
    const seenWireKeys = new Set<string>()
    const parsed: ParsedClaudeQuestionEntry[] = []

    for (let idx = 0; idx < rawInput.questions.length; idx += 1) {
      const rawQ = rawInput.questions[idx]
      if (!isPlainRecord(rawQ)) {
        return null
      }
      if (typeof rawQ.question !== 'string') {
        return null
      }
      const rawPrompt = rawQ.question
      if (!rawPrompt.trim() || rawPrompt.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength) {
        return null
      }
      if (seenWireKeys.has(rawPrompt)) {
        return null
      }
      seenWireKeys.add(rawPrompt)
      const cleanPrompt = redact(rawPrompt).trim()
      if (!cleanPrompt || cleanPrompt.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength) {
        return null
      }

      let qId = ''
      if (rawQ.id !== undefined && rawQ.id !== null) {
        if (typeof rawQ.id !== 'string') {
          return null
        }
        const trimmedId = rawQ.id.trim()
        if (!trimmedId || trimmedId.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength) {
          return null
        }
        qId = trimmedId
      } else {
        qId = `q-${idx + 1}`
      }
      if (seenIds.has(qId)) {
        return null
      }
      seenIds.add(qId)

      let cleanHeader: string | undefined
      if (rawQ.header !== undefined && rawQ.header !== null) {
        if (typeof rawQ.header !== 'string' || rawQ.header.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength) {
          return null
        }
        const redactedHeader = redact(rawQ.header).trim()
        if (redactedHeader.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength) {
          return null
        }
        if (redactedHeader.length > 0) {
          cleanHeader = redactedHeader
        }
      }

      if (rawQ.multiSelect !== undefined && rawQ.multiSelect !== null && typeof rawQ.multiSelect !== 'boolean') {
        return null
      }
      const multiSelect = rawQ.multiSelect === true

      if (rawQ.options !== undefined && rawQ.options !== null && !Array.isArray(rawQ.options)) {
        return null
      }
      const rawOptions = Array.isArray(rawQ.options) ? rawQ.options : []
      if (rawOptions.length > NATIVE_CHAT_QUESTION_LIMITS.maxOptionsPerQuestion) {
        return null
      }

      const mappedOptions: ChatQuestionOption[] = []
      const seenLabels = new Set<string>()
      for (const rawOpt of rawOptions) {
        if (!isPlainRecord(rawOpt) || typeof rawOpt.label !== 'string') {
          return null
        }
        const rawLabel = rawOpt.label.trim()
        if (!rawLabel || rawOpt.label.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength) {
          return null
        }
        const cleanLabel = redact(rawOpt.label).trim()
        if (
          !cleanLabel ||
          cleanLabel.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength ||
          seenLabels.has(rawOpt.label) ||
          seenLabels.has(rawLabel) ||
          seenLabels.has(cleanLabel)
        ) {
          return null
        }
        seenLabels.add(rawOpt.label)
        seenLabels.add(rawLabel)
        seenLabels.add(cleanLabel)

        let cleanDesc: string | undefined
        if (rawOpt.description !== undefined && rawOpt.description !== null) {
          if (typeof rawOpt.description !== 'string' || rawOpt.description.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength) {
            return null
          }
          const redactedDesc = redact(rawOpt.description).trim()
          if (redactedDesc.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength) {
            return null
          }
          if (redactedDesc.length > 0) {
            cleanDesc = redactedDesc
          }
        }
        mappedOptions.push({
          label: cleanLabel,
          ...(cleanDesc ? { description: cleanDesc } : {}),
        })
      }

      parsed.push({
        wireKey: rawPrompt,
        item: {
          id: qId,
          question: cleanPrompt,
          ...(cleanHeader ? { header: cleanHeader } : {}),
          multiSelect,
          options: mappedOptions,
          allowFreeText: true,
        },
      })
    }

    return parsed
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
    if (!turn.turnStartModeVerified) {
      verifyPermissionFrame(session, session.observedWirePermissionMode, false)
      await session.client.sendControlResponseSuccess(req.requestId, {
        behavior: 'deny',
        message: 'Turn permission mode has not been verified',
        toolUseID: toolUseId,
      })
      return
    }

    if (toolName === 'AskUserQuestion') {
      const parsedEntries = parseClaudeAskUserQuestionItems(session, rawInput)
      if (!parsedEntries || listeners.size === 0) {
        if (!parsedEntries) {
          deps.onLog?.('warn', 'claude-ask-user-question-invalid', {
            nativeSessionId: session.nativeSessionId,
            turnId: turn.turnId,
          })
        }
        await session.client.sendControlResponseSuccess(req.requestId, {
          behavior: 'deny',
          message: 'User did not answer the interactive question. Please ask in chat directly.',
          toolUseID: toolUseId,
        })
        return
      }
      const qEntry: PendingQuestionEntry = {
        questionId: req.requestId,
        turnId: turn.turnId,
        requestId: turn.requestId,
        toolUseId,
        input: rawInput,
        entries: parsedEntries,
        cancelled: false,
      }
      session.pendingQuestions.set(req.requestId, qEntry)
      req.signal.addEventListener(
        'abort',
        () => {
          qEntry.cancelled = true
          session.pendingQuestions.delete(req.requestId)
        },
        { once: true },
      )
      dispatchSafeEvent({
        type: 'question-requested',
        nativeSessionId: session.nativeSessionId,
        turnId: turn.turnId,
        requestId: turn.requestId,
        questionId: req.requestId,
        questions: parsedEntries.map((item) => item.item),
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

    emitRawEvent(session, {
      type: 'approval-requested',
      nativeSessionId: session.nativeSessionId,
      turnId: turn.turnId,
      requestId: turn.requestId,
      approvalId: req.requestId,
      ...(toolUseId ? { actionId: toolUseId } : {}),
      toolName,
      summary: redactedSummary,
      // Known secrets are removed on the way out, but paths must stay exact to
      // decide whether this stays inside the project.
      arguments: rawInput,
      allowedDecisions: ['allow-once', 'deny'],
    })
  }

  const openOrResumeSession = async (
    input: NativeChatAdapterOpenOrResumeSessionInput,
  ): Promise<NativeChatSessionHandle> => {
    const startEpoch = accountEpoch
    const resumed = Boolean(input.nativeSessionId && input.nativeSessionId.trim())
    const nativeSessionId = resumed ? input.nativeSessionId!.trim() : randomUUID()

    const expectedInteractionMode: ChatInteractionMode = input.interactionMode ?? 'default'
    const turnGate = createLoopbackTurnGate()
    let resolvedCommand: ResolvedClaudeCliExecutable | null = null
    let gateway: ClaudeLoopbackGateway | null = null
    let settingsHandle: ClaudeSettingsFileHandle | null = null
    let client: ClaudeStreamClient | null = null
    let sessionRuntime: ClaudeSessionRuntime | null = null

    try {
      resolvedCommand = await findTool()
      const snapshot = await learnAboutTool(resolvedCommand, input)
      if (startEpoch !== accountEpoch) {
        throw new NativeChatAdapterError(
          'ACCOUNT_SWITCHED',
          NATIVE_CHAT_CUSTOMER_MESSAGES.ACCOUNT_SWITCHED,
        )
      }
      if (
        (input.permissionMode === 'full-access' && !snapshot.allowFullAccess) ||
        (input.permissionMode === 'auto' && !snapshot.allowAuto)
      ) {
        throw new NativeChatAdapterError(
          'PERMISSION_MODE_UNSUPPORTED',
          NATIVE_CHAT_CUSTOMER_MESSAGES.PERMISSION_MODE_UNSUPPORTED,
        )
      }
      if (input.reasoningEffort?.trim() && !snapshot.capabilities.supportsEffort) {
        const msg = '当前版本过旧，不支持设置思考强度，请升级后再试。'
        throw new NativeChatAdapterError('UNSUPPORTED', msg, {
          customerMessage: msg,
          retryable: false,
        })
      }
      const childEnv = buildClaudeChildEnvironment({
        baseEnv: deps.env,
        windowsExecutionMode,
        platform,
      })

      const observedSecrets = new Set<string>()
      gateway = await startClaudeLoopbackGateway({
        resolveCredentials: wrapCredentialResolver(observedSecrets),
        getQuotaContext: deps.getQuotaContext,
        probeMode: false,
        turnGate,
        allowLoopbackUpstream: deps.allowLoopbackUpstream,
        connectTimeoutMs: deps.gatewayConnectTimeoutMs,
        idleTimeoutMs: deps.gatewayIdleTimeoutMs,
        fetchImpl: deps.fetchImpl,
        onLog: deps.onLog,
      })

      const wireLaunchMode = mapPermissionModeToClaudeWire(
        input.permissionMode,
        expectedInteractionMode,
      )
      const settingsMode = mapPermissionModeToClaudeWire(input.permissionMode, 'default')
      const preferences = deps.readPreferences?.()
      settingsHandle = await writeClaudeSettingsFile({
        loopbackBaseUrl: gateway.baseUrl,
        loopbackToken: gateway.token,
        defaultMode: settingsMode,
        hidesCommitAttribution: preferences?.hidesCommitAttribution,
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

      const launchedAt = performance.now()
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
            const questionEntry = sessionRuntime.pendingQuestions.get(reqId)
            if (questionEntry) {
              questionEntry.cancelled = true
              sessionRuntime.pendingQuestions.delete(reqId)
            }
          },
          onExit: ({ exitCode, unexpected }) => {
            if (!sessionRuntime) {
              turnGate.dispose('session-exited')
              return
            }
            const s = sessionRuntime
            s.turnGate.closeTurn('process-exited')
            s.turnGate.dispose('process-exited')
            s.liveBackgroundTaskIds.clear()
            lingeringSessions.delete(s.nativeSessionId)
            cancelPendingInteractives(s)
            const stderr = s.client.getStderrTail()
            void s.settingsHandle.cleanup().catch(() => undefined)
            void s.gateway.close().catch(() => undefined)
            void s.resolvedCommand.release?.().catch(() => undefined)

            if (unexpected && !s.closed) {
              s.closed = true
              sessions.delete(s.nativeSessionId)
              const failure = s.gateway.getLastObservedFailure('message')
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
                      { quotaContext: deps.getQuotaContext?.() },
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
        turnGate,
        gateway,
        settingsHandle,
        client,
        streamBuffers: createStreamBuffers(),
        allowFullAccess: snapshot.allowFullAccess,
        allowAuto: snapshot.allowAuto,
        wireModelValueByCanonicalId: snapshot.wireModelValueByCanonicalId,
        currentModelId: modelId,
        currentReasoningEffort: effort,
        currentPermissionMode: input.permissionMode,
        currentInteractionMode: expectedInteractionMode,
        observedWirePermissionMode: null,
        permissionMismatchDetected: false,
        closed: false,
        closingPromise: null,
        activeTurn: null,
        liveBackgroundTaskIds: new Set(),
        pendingApprovals: new Map(),
        pendingQuestions: new Map(),
        observedCredentialsSecrets: observedSecrets,
      }

      const initTimeout = input.timeoutMs ?? probeTimeoutMs
      // Over stdin, not on the command line: it is free text, and Windows would show it to every program.
      const appendSystemPrompt = [
        deps.workspaceNotice,
        preferences && buildClaudeSystemPromptAddition(preferences.instructions),
      ].filter(Boolean).join('\n\n')
      const initResult = await client.initialize(initTimeout, appendSystemPrompt ? { appendSystemPrompt } : undefined)
      deps.onTiming?.('launch', Math.round(performance.now() - launchedAt))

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
        { allowExitedPlan: false },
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
      sessionRuntime.observedWirePermissionMode = observedModeRaw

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

    if (Array.isArray(input.skillIds) && input.skillIds.length > 0) {
      throw new NativeChatAdapterError(
        'SKILL_UNSUPPORTED',
        NATIVE_CHAT_CUSTOMER_MESSAGES.SKILL_UNSUPPORTED,
        { retryable: false },
      )
    }

    const userContentBlocks = await buildClaudeUserMessageContent(
      input.text,
      input.attachments,
      deps.resolveAttachment,
    )

    if (
      sessions.get(input.nativeSessionId) !== session ||
      session.closed ||
      !session.client.isRunning()
    ) {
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

    const turnId = input.turnId?.trim() || `turn_${randomUUID()}`
    const targetModel = input.modelId !== undefined ? input.modelId : session.currentModelId
    const requestedEffort =
      typeof input.reasoningEffort === 'string' && input.reasoningEffort.trim()
        ? input.reasoningEffort.trim()
        : null
    const targetEffort =
      input.reasoningEffort !== undefined ? input.reasoningEffort : session.currentReasoningEffort

    if (
      requestedEffort !== null &&
      requestedEffort !== session.currentReasoningEffort &&
      !session.capabilities.supportsApplyFlagSettings
    ) {
      const msg = '当前版本过旧，不支持在对话中途切换思考强度，请升级后再试。'
      throw new NativeChatAdapterError('UNSUPPORTED', msg, {
        customerMessage: msg,
        retryable: false,
      })
    }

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
      turnStartModeVerified: false,
      planExitApproved: false,
      planExitTargetPermissionMode: null,
      planExitRecoveryPromise: null,
      planExitDegradedToAsk: false,
      emittedStarted: false,
      settled: false,
      stopping: false,
      currentStreamMessageId: '__initial__',
      contentDedupByMsg: new Map(),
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
        expectedInteractionMode !== session.currentInteractionMode ||
        session.observedWirePermissionMode !== targetWireMode
      ) {
        const permResp = await session.client.setPermissionMode(targetWireMode, controlTimeout)
        const reportedWire =
          typeof permResp.mode === 'string'
            ? permResp.mode
            : typeof permResp.permissionMode === 'string'
              ? permResp.permissionMode
              : null
        if (reportedWire !== null) {
          const checked = resolveReportedPermissionModeForGuard(
            reportedWire,
            expectedPermissionMode,
            expectedInteractionMode,
            { allowExitedPlan: false },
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
          session.observedWirePermissionMode = reportedWire
        } else {
          session.observedWirePermissionMode = null
        }
        session.currentPermissionMode = expectedPermissionMode
        session.currentInteractionMode = expectedInteractionMode
      }

      let openedGateForTurn = false
      if (targetModel && targetModel !== session.currentModelId) {
        const mappedWire = session.wireModelValueByCanonicalId.get(targetModel.toLowerCase())
        const wireModelToSet = mappedWire ?? targetModel
        const hasShortWireAlias =
          mappedWire !== undefined &&
          mappedWire.toLowerCase() !== targetModel.toLowerCase()
        if (!hasShortWireAlias) {
          if (session.closed || activeTurn.stopping || activeTurn.settled) {
            throw new NativeChatAdapterError(
              'SESSION_NOT_READY',
              'Claude session or turn closed before user message dispatch',
              { retryable: true },
            )
          }
          session.turnGate.openTurn(input.requestId)
          openedGateForTurn = true
        }
        try {
          await session.client.setModel(wireModelToSet, controlTimeout)
          session.currentModelId = targetModel
        } catch (modelErr) {
          // 全名确认失败时工具可能只回一句通用拒绝，重置前先保留本轮转发的错误码。
          const gatewayFailure = openedGateForTurn ? session.gateway.getLastObservedFailure() : undefined
          const gatewayCode = gatewayFailure?.code
          if (openedGateForTurn) {
            closeTurnGateAndStopBackgroundTasks(session, 'set-model-failed', input.requestId)
            session.gateway.resetObservedTurnState()
          }
          const controlCode = isPlainRecord(modelErr) ? modelErr.errorCode : undefined
          if (controlCode === 'TIMEOUT' || gatewayCode === 'NETWORK_ERROR') {
            throw new NativeChatAdapterError('NETWORK_ERROR', NATIVE_CHAT_CUSTOMER_MESSAGES.NETWORK_ERROR, {
              retryable: true,
            })
          }
          if (controlCode === 'PROCESS_EXITED' || controlCode === 'STDIN_CLOSED') {
            throw new NativeChatAdapterError('TOOL_EXITED', NATIVE_CHAT_CUSTOMER_MESSAGES.TOOL_EXITED)
          }
          const quotaContext = deps.getQuotaContext?.()
          const quotaCode = gatewayCode ?? classifyChatQuotaError(
            undefined,
            modelErr,
            [typeof controlCode === 'string' ? controlCode : '', modelErr instanceof Error ? modelErr.message : ''].join(' '),
            quotaContext,
          )
          if (
            quotaCode === 'INSUFFICIENT_BALANCE' || quotaCode === 'CHAT_ALLOWANCE_LIMIT' ||
            quotaCode === 'SUBSCRIPTION_LIMIT' || quotaCode === 'MODEL_TEMPORARILY_UNAVAILABLE' ||
            quotaCode === 'TOOL_NOT_CONFIGURED'
          ) {
            const detail = gatewayFailure?.detail ?? (modelErr instanceof Error ? modelErr.message : '')
            const quota = describeChatQuota(quotaCode, detail, quotaContext)
            throw new NativeChatAdapterError(quota.code, quota.customerMessage, quota)
          }
          const message = '这个型号现在用不了，请换一个'
          throw new NativeChatAdapterError('MODEL_UNAVAILABLE', message, {
            customerMessage: message,
          })
        }
      }

      if (
        targetEffort !== null &&
        targetEffort !== session.currentReasoningEffort &&
        session.capabilities.supportsApplyFlagSettings
      ) {
        await session.client.applyFlagSettings({ effortLevel: targetEffort }, controlTimeout)
        session.currentReasoningEffort = targetEffort
      }

      if (session.closed || activeTurn.stopping || activeTurn.settled) {
        throw new NativeChatAdapterError(
          'SESSION_NOT_READY',
          'Claude session or turn closed before user message dispatch',
          { retryable: true },
        )
      }

      if (!openedGateForTurn) {
        session.turnGate.openTurn(input.requestId)
      }
      await session.client.sendUserMessage({
        type: 'user',
        session_id: session.nativeSessionId,
        parent_tool_use_id: null,
        uuid: randomUUID(),
        message: {
          role: 'user',
          content: userContentBlocks,
        },
      })

      return {
        requestId: input.requestId,
        nativeSessionId: session.nativeSessionId,
        turnId,
        accepted: true,
      }
    } catch (err) {
      closeTurnGateAndStopBackgroundTasks(session, 'send-failed', input.requestId)
      if (session.activeTurn === activeTurn && !activeTurn.settled) {
        session.activeTurn = null
      }
      throw err
    }
  }

  const stopTurn = async (
    input: NativeChatStopTurnInput,
  ): Promise<NativeChatStopTurnResult> => {
    const pendingClose = inFlightClosings.get(input.nativeSessionId)
    if (pendingClose) {
      const closeResult = await pendingClose
      return {
        nativeSessionId: input.nativeSessionId,
        stoppedTurnId: input.turnId ?? null,
        abortedUpstream: closeResult.closed,
        stopped: closeResult.closed,
        forced: closeResult.forced,
        timedOut: closeResult.timedOut,
        ...(closeResult.customerMessage ? { customerMessage: closeResult.customerMessage } : {}),
      }
    }

    const lingering = lingeringSessions.get(input.nativeSessionId)
    if (lingering && !sessions.has(input.nativeSessionId)) {
      const retryClose = await closeSessionRuntime(lingering, {
        forced: true,
        timeoutMs: input.timeoutMs,
        reason: input.reason ?? 'stop-timeout',
      })
      return {
        nativeSessionId: input.nativeSessionId,
        stoppedTurnId: input.turnId ?? null,
        abortedUpstream: retryClose.closed,
        stopped: retryClose.closed,
        forced: true,
        timedOut: retryClose.timedOut,
        ...(retryClose.customerMessage ? { customerMessage: retryClose.customerMessage } : {}),
      }
    }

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
      closeTurnGateAndStopBackgroundTasks(session, 'stop-turn-idle')
      if (input.turnId) {
        session.gateway.abortActiveRequests()
      }
      return {
        nativeSessionId: session.nativeSessionId,
        stoppedTurnId: targetTurnId,
        abortedUpstream: true,
        stopped: true,
      }
    }

    turn.stopping = true
    closeTurnGateAndStopBackgroundTasks(session, 'stop-turn', turn.requestId)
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
    for (const [questionId, pendingQ] of session.pendingQuestions.entries()) {
      if (pendingQ.turnId === turn.turnId) {
        pendingQ.cancelled = true
        session.pendingQuestions.delete(questionId)
        void session.client.sendControlResponseSuccess(questionId, {
          behavior: 'deny',
          message: 'Turn stopped by user',
          toolUseID: pendingQ.toolUseId,
        })
      }
    }

    if (session.permissionMismatchDetected || input.reason === 'permission-mode-mismatch') {
      const mismatchClose = await closeSessionRuntime(session, {
        forced: true,
        timeoutMs: input.timeoutMs,
        reason: 'permission-mode-mismatch',
      })
      return {
        nativeSessionId: session.nativeSessionId,
        stoppedTurnId: targetTurnId,
        abortedUpstream: mismatchClose.closed,
        stopped: mismatchClose.closed,
        forced: true,
        timedOut: mismatchClose.timedOut,
        ...(mismatchClose.customerMessage ? { customerMessage: mismatchClose.customerMessage } : {}),
      }
    }

    const timeoutMs = input.timeoutMs ?? stopGracefulTimeoutMs
    const waitBudgetMs = Math.max(20, Math.floor(timeoutMs * 0.4))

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
      const timeoutClose = await closeSessionRuntime(session, {
        forced: true,
        timeoutMs,
        reason: 'stop-timeout',
      })
      return {
        nativeSessionId: session.nativeSessionId,
        stoppedTurnId: targetTurnId,
        abortedUpstream: timeoutClose.closed,
        stopped: timeoutClose.closed,
        forced: true,
        timedOut: true,
        ...(timeoutClose.customerMessage ? { customerMessage: timeoutClose.customerMessage } : {}),
      }
    }

    return {
      nativeSessionId: session.nativeSessionId,
      stoppedTurnId: targetTurnId,
      abortedUpstream: true,
      stopped: true,
      forced: false,
      timedOut: false,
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
      const updatedInput = clonePlainObject(pending.input)
      const isExitPlan =
        pending.toolName === 'ExitPlanMode' &&
        session.activeTurn !== null &&
        session.activeTurn.turnId === pending.turnId &&
        !session.activeTurn.settled
      const exitPlanTurn = isExitPlan ? session.activeTurn : null
      const prevPlanExitApproved = exitPlanTurn ? exitPlanTurn.planExitApproved : false
      const prevPlanExitTarget = exitPlanTurn ? exitPlanTurn.planExitTargetPermissionMode : null
      if (exitPlanTurn) {
        exitPlanTurn.planExitApproved = true
        exitPlanTurn.planExitTargetPermissionMode = exitPlanTurn.expectedPermissionMode
      }

      let sent = false
      try {
        sent = await session.client.sendControlResponseSuccess(pending.approvalId, {
          behavior: 'allow',
          updatedInput,
          toolUseID: pending.toolUseId,
        })
      } catch (err) {
        if (exitPlanTurn) {
          exitPlanTurn.planExitApproved = prevPlanExitApproved
          exitPlanTurn.planExitTargetPermissionMode = prevPlanExitTarget
        }
        throw err
      }
      if (!sent) {
        if (exitPlanTurn) {
          exitPlanTurn.planExitApproved = prevPlanExitApproved
          exitPlanTurn.planExitTargetPermissionMode = prevPlanExitTarget
        }
        throw new NativeChatAdapterError(
          'INTERACTIVE_REQUEST_EXPIRED',
          NATIVE_CHAT_CUSTOMER_MESSAGES.INTERACTIVE_REQUEST_EXPIRED,
        )
      }
    } else {
      const denyMessage =
        typeof input.reason === 'string' && input.reason.trim()
          ? input.reason.trim()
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

  const respondQuestion = async (
    input: NativeChatRespondQuestionInput,
  ): Promise<NativeChatRespondQuestionResult> => {
    const session = sessions.get(input.nativeSessionId)
    if (!session || session.closed) {
      throw new NativeChatAdapterError(
        'INTERACTIVE_REQUEST_EXPIRED',
        NATIVE_CHAT_CUSTOMER_MESSAGES.INTERACTIVE_REQUEST_EXPIRED,
      )
    }
    const pending = session.pendingQuestions.get(input.questionId)
    if (!pending || pending.cancelled) {
      throw new NativeChatAdapterError(
        'INTERACTIVE_REQUEST_EXPIRED',
        NATIVE_CHAT_CUSTOMER_MESSAGES.INTERACTIVE_REQUEST_EXPIRED,
      )
    }
    session.pendingQuestions.delete(input.questionId)

    const wireAnswers: Record<string, string> = {}
    if (input.unanswered !== true) {
      for (const entry of pending.entries) {
        const qId = entry.item.id
        const selectedRaw =
          input.answers && Object.hasOwn(input.answers, qId) ? input.answers[qId] : undefined
        const selected = Array.isArray(selectedRaw)
          ? selectedRaw.filter((val): val is string => typeof val === 'string' && val.trim().length > 0).map((val) => val.trim())
          : []
        const freeTextRaw =
          input.freeTextAnswers && Object.hasOwn(input.freeTextAnswers, qId)
            ? input.freeTextAnswers[qId]
            : undefined
        const freeText = typeof freeTextRaw === 'string' && freeTextRaw.trim().length > 0
          ? freeTextRaw.trim()
          : ''
        const combined = [...selected, ...(freeText ? [freeText] : [])]
        if (combined.length > 0) {
          Object.defineProperty(wireAnswers, entry.wireKey, {
            value: combined.join(', '),
            enumerable: true,
            writable: true,
            configurable: true,
          })
        }
      }
    }

    const unanswered = input.unanswered === true || Object.keys(wireAnswers).length === 0
    const sent = unanswered
      ? await session.client.sendControlResponseSuccess(pending.questionId, {
          behavior: 'deny',
          message: 'User skipped interactive question without answering. Ask in chat directly if needed.',
          toolUseID: pending.toolUseId,
        })
      : await session.client.sendControlResponseSuccess(pending.questionId, {
          behavior: 'allow',
          updatedInput: {
            ...clonePlainObject(pending.input),
            answers: wireAnswers,
          },
          toolUseID: pending.toolUseId,
        })

    if (!sent) {
      throw new NativeChatAdapterError(
        'INTERACTIVE_REQUEST_EXPIRED',
        NATIVE_CHAT_CUSTOMER_MESSAGES.INTERACTIVE_REQUEST_EXPIRED,
      )
    }

    return {
      questionId: input.questionId,
      accepted: true,
      unanswered,
    }
  }

  const close = async (options?: NativeChatCloseOptions): Promise<NativeChatCloseResult> => {
    const isAccountSwitch = options?.reason === 'account-switched'
    if (isAccountSwitch) {
      accountEpoch += 1
      toolMemory.forget()
    }
    if (!options?.nativeSessionId) await dropOpenQuestions(isAccountSwitch)

    if (options?.nativeSessionId) {
      const target =
        sessions.get(options.nativeSessionId) ?? lingeringSessions.get(options.nativeSessionId)
      if (target) {
        return closeSessionRuntime(target, {
          timeoutMs: options.timeoutMs,
          forced: isAccountSwitch || options.reason === 'stop-timeout' || lingeringSessions.has(options.nativeSessionId),
          reason: options.reason,
        })
      }
      const inFlight = inFlightClosings.get(options.nativeSessionId)
      if (inFlight) {
        return inFlight
      }
      return { closed: true, forced: false, timedOut: false }
    }

    const activeTargets = [...sessions.values()]
    const lingeringTargets = [...lingeringSessions.values()].filter(
      (s) => !sessions.has(s.nativeSessionId),
    )
    const activePromises = activeTargets.map((target) =>
      closeSessionRuntime(target, {
        timeoutMs: options?.timeoutMs,
        forced: isAccountSwitch || options?.reason === 'stop-timeout',
        reason: options?.reason,
      }),
    )
    const lingeringPromises = lingeringTargets.map((target) =>
      closeSessionRuntime(target, {
        timeoutMs: options?.timeoutMs,
        forced: true,
        reason: options?.reason ?? 'shutdown',
      }),
    )
    const pendingInFlight = [...inFlightClosings.values()]
    const allPromises = [...activePromises, ...lingeringPromises, ...pendingInFlight]
    if (allPromises.length === 0) {
      return { closed: true, forced: false, timedOut: false }
    }
    const results = await Promise.all(allPromises)
    return {
      closed: results.every((r) => r.closed),
      forced: results.some((r) => r.forced),
      timedOut: results.some((r) => r.timedOut),
      ...(results.some((r) => !r.closed)
        ? { customerMessage: NATIVE_CHAT_GUARD_MESSAGES.forceTerminateFailed }
        : {}),
    }
  }

  const forceTerminate = async (options?: NativeChatCloseOptions): Promise<void> => {
    if (options?.reason === 'account-switched') {
      accountEpoch += 1
      toolMemory.forget()
    }
    if (!options?.nativeSessionId) await dropOpenQuestions(options?.reason === 'account-switched')
    if (options?.nativeSessionId) {
      const target =
        sessions.get(options.nativeSessionId) ?? lingeringSessions.get(options.nativeSessionId)
      if (target) {
        const res = await closeSessionRuntime(target, {
          forced: true,
          timeoutMs: options.timeoutMs,
          reason: options.reason ?? 'shutdown',
        })
        if (!res.closed || !target.client.hasExited()) {
          throw new NativeChatAdapterError(
            'PROVIDER_RESPONSE_FAILED',
            NATIVE_CHAT_GUARD_MESSAGES.forceTerminateFailed,
            { retryable: false },
          )
        }
        return
      }
      const inFlight = inFlightClosings.get(options.nativeSessionId)
      if (inFlight) {
        const res = await inFlight
        if (!res.closed) {
          throw new NativeChatAdapterError(
            'PROVIDER_RESPONSE_FAILED',
            NATIVE_CHAT_GUARD_MESSAGES.forceTerminateFailed,
            { retryable: false },
          )
        }
      }
      return
    }
    const activeTargets = [...sessions.values()]
    const lingeringTargets = [...lingeringSessions.values()].filter(
      (s) => !sessions.has(s.nativeSessionId),
    )
    const results = await Promise.all([
      ...activeTargets.map((target) =>
        closeSessionRuntime(target, {
          forced: true,
          timeoutMs: options?.timeoutMs,
          reason: options?.reason ?? 'shutdown',
        }),
      ),
      ...lingeringTargets.map((target) =>
        closeSessionRuntime(target, {
          forced: true,
          timeoutMs: options?.timeoutMs,
          reason: options?.reason ?? 'shutdown',
        }),
      ),
      ...inFlightClosings.values(),
    ])
    if (results.some((r) => !r.closed) || lingeringSessions.size > 0) {
      throw new NativeChatAdapterError(
        'PROVIDER_RESPONSE_FAILED',
        NATIVE_CHAT_GUARD_MESSAGES.forceTerminateFailed,
        { retryable: false },
      )
    }
  }

  return {
    providerId: 'claude',
    async readOptions(input?: NativeChatReadOptionsInput): Promise<NativeChatProviderOptions> {
      const resolvedCommand = await findTool()
      try {
        // On its own an adapter keeps nothing between two readings.
        if (input?.refresh || !deps.toolMemory) toolMemory.forget()
        return (await learnAboutTool(resolvedCommand, input ?? {})).options
      } finally {
        await resolvedCommand.release?.().catch(() => undefined)
      }
    },
    openOrResumeSession,
    sendMessage,
    stopTurn,
    respondApproval,
    respondQuestion,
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
