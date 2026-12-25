import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import {
  AppServerMethodError,
  AppServerRequestError,
  AppServerTimeoutError,
  CodexAppServerClient,
} from '../../codex-remote-app-server'
import { spawnCodexAppServer, type SpawnAppServerProcess } from '../../codex-remote-process'
import { redactDiagnosticText } from '../../diagnostics-redaction'
import { isRecord } from '../../input-guards'
import { redactSecretShapes } from '../../redaction-patterns'
import { extractRelayErrorDetail } from '../../relay-quota-failure'
import type { ResolvedCliCommand } from '../../tool-installation'
import {
  buildWhitelistedAdapterEvent,
  clearStreamBuffers,
  createStreamBuffers,
  flushStreamBuffers,
  redactChatContentText,
  type NativeChatStreamBuffers,
} from '../events'
import { normalizeNativeChatTokenUsage } from '../options'
import {
  DEFAULT_UNCONSTRAINED_READ_WARNING,
  NATIVE_CHAT_CUSTOMER_MESSAGES,
  NATIVE_CHAT_GUARD_MESSAGES,
  NativeChatAdapterError,
  mapErrorToNativeChatError,
  type ChatInteractionMode,
  type ChatInteractionModeSupport,
  type ChatMessageAttachmentInput,
  type ChatPermissionMode,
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
  DEFAULT_CODEX_MODEL_PROVIDER,
  buildCodexLaunchEnv,
  buildCodexLaunchPrefixArgs,
  detectCodexModelProviderFromConfig,
  resolveCodexCliCommand,
  resolveCodexLaunchHome,
} from './launch-config'
import {
  redactUnknownValue,
  startCodexLoopbackGateway,
  type CodexLoopbackGateway,
  type CodexLoopbackUpstreamError,
  type CodexLoopbackUpstreamTarget,
} from './loopback-gateway'

const DEFAULT_INIT_TIMEOUT_MS = 15_000
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_STOP_TIMEOUT_MS = 5_000
const DEFAULT_CLOSE_GRACE_MS = 1_000
const DEFAULT_GATEWAY_TIMEOUT_MS = 120_000
const MAX_MODEL_PAGES = 20
const MODEL_PAGE_LIMIT = 100
const MAX_STDERR_IN_ERROR = 400
const MAX_PERMISSION_LIST_ENTRIES = 128

const CODEX_NATIVE_CHAT_OPT_OUT_NOTIFICATIONS = [
  'rawResponseItem/completed',
  'rawResponse/completed',
  'process/outputDelta',
] as const

const CODEX_SUPPORTED_PERMISSION_MODES = ['ask', 'full-access'] as const
const CODEX_SUPPORTED_INTERACTION_MODES = ['default', 'plan'] as const

const CODEX_INTERACTION_MODE_SUPPORT: ChatInteractionModeSupport = Object.freeze({
  supported: true,
  modes: CODEX_SUPPORTED_INTERACTION_MODES,
  defaultMode: 'default',
})

/**
 * 与 docs/1.0/m1-02-codex-permission-boundaries.md 严格对齐的 Codex 权限边界清单：
 * 两档读范围均诚实标注为 'unconstrained-machine' 并附 DEFAULT_UNCONSTRAINED_READ_WARNING；
 * 并明确提示在 'ask' 档下沙箱内只读命令不会逐条弹窗询问。
 */
export const CODEX_PERMISSION_BOUNDARIES: readonly NativeChatPermissionBoundaryEntry[] = Object.freeze([
  {
    mode: 'ask',
    readScope: 'unconstrained-machine',
    readScopeDescription: 'Codex on-request + workspace-write 仅约束写边界于项目目录，沙箱内只读命令不会逐条弹窗，AI 仍可读取这台电脑上的其他文件',
    writeScope: 'workspace-only',
    writeScopeDescription: '对应 approvalPolicy="on-request" + workspace-write（writableRoots 仅限当前项目目录，networkAccess=false）：越界写入、联网及高风险执行先经单次确认',
    evidenceRef: 'docs/1.0/m1-02-codex-permission-boundaries.md#codex-ask',
    unconstrainedWarning: DEFAULT_UNCONSTRAINED_READ_WARNING,
  },
  {
    mode: 'full-access',
    readScope: 'unconstrained-machine',
    readScopeDescription: '对应 approvalPolicy="never" + danger-full-access：不受项目目录边界限制，可读取这台电脑上的其他文件',
    writeScope: 'unconstrained-machine',
    writeScopeDescription: '对应 approvalPolicy="never" + danger-full-access：不受项目目录边界限制，可直接写入文件、执行命令与联网且不再逐条询问',
    evidenceRef: 'docs/1.0/m1-02-codex-permission-boundaries.md#codex-full-access',
    unconstrainedWarning: DEFAULT_UNCONSTRAINED_READ_WARNING,
  },
])

export interface CodexNativeChatAdapterOptions {
  readonly resolveUpstream: () => Promise<CodexLoopbackUpstreamTarget>
  readonly resolveCommand?: () => Promise<ResolvedCliCommand>
  readonly env?: NodeJS.ProcessEnv
  readonly userHome?: string
  readonly isPackaged?: boolean
  readonly platform?: NodeJS.Platform
  readonly spawnProcess?: SpawnAppServerProcess
  readonly resolveWindowsSystemExecutable?: (fileName: string) => string
  readonly detachedProcessGroup?: boolean
  readonly getSensitiveValues?: () => readonly string[]
  readonly clientVersion?: string
  readonly allowLoopbackUpstream?: boolean
  readonly requestTimeoutMs?: number
  readonly initTimeoutMs?: number
  readonly stopTimeoutMs?: number
  readonly closeGraceMs?: number
  readonly maxLineBytes?: number
  readonly gatewayRequestTimeoutMs?: number
  readonly log?: (level: 'info' | 'warn' | 'error', event: string, detail?: Record<string, string | number | boolean | null>) => void
}

export interface CodexNativeChatAdapter extends NativeChatProviderAdapter {
  accountSwitched(options?: NativeChatCloseOptions): Promise<NativeChatCloseResult>
}

interface PendingCodexApproval {
  readonly approvalId: string
  readonly rpcId: string | number
  readonly method: string
  readonly params: unknown
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
}

interface ActiveCodexTurn {
  readonly requestId: string
  turnId: string | null
  readonly modelId: string | null
  readonly expectedPermissionMode: ChatPermissionMode
  readonly interactionMode: ChatInteractionMode
  startedEmitted: boolean
  streamedAgentDelta: boolean
  accumulatedText: string
  finalAnswer: string | null
  lastError: unknown
  lastProtocolUsage: NativeChatTokenUsage | undefined
  stopped: boolean
  settled: boolean
  readonly streamBuffers: NativeChatStreamBuffers
  readonly pendingApprovals: Map<string, PendingCodexApproval>
  readonly settleWaiter: Promise<void>
  readonly resolveSettle: () => void
}

interface ActiveCodexSession {
  readonly nativeSessionId: string
  readonly threadId: string
  readonly projectFolder: string
  readonly codexHome: string
  readonly modelProviderName: string
  readonly client: CodexAppServerClient
  readonly gateway: CodexLoopbackGateway
  readonly knownSensitiveValues: Set<string>
  modelId: string | null
  reasoningEffort: string | null
  permissionMode: ChatPermissionMode
  interactionMode: ChatInteractionMode
  activeTurn: ActiveCodexTurn | null
  closing: boolean
  disconnected: boolean
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function readPositiveFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : null
}

function formatEffortLabel(value: string): string {
  if (value === 'xhigh') return 'Extra High'
  if (value === 'minimal') return 'Minimal'
  return `${value.charAt(0).toUpperCase()}${value.slice(1)}`
}

function isSupportedPermissionMode(mode: unknown): mode is 'ask' | 'full-access' {
  return mode === 'ask' || mode === 'full-access'
}

function normalizeFolderForCompare(folderPath: string, platform: NodeJS.Platform): string {
  const resolved = platform === 'win32'
    ? path.win32.resolve(folderPath).replace(/[\\/]+$/, '').toLowerCase()
    : path.posix.resolve(folderPath).replace(/\/+$/, '')
  return resolved
}

function sameWorkspaceFolder(left: string, right: string, platform: NodeJS.Platform): boolean {
  return normalizeFolderForCompare(left, platform) === normalizeFolderForCompare(right, platform)
}

function isToolNotInstalledError(error: unknown): boolean {
  if (error instanceof NativeChatAdapterError && error.code === 'TOOL_NOT_INSTALLED') return true
  const code = isRecord(error) && typeof error.code === 'string' ? error.code : ''
  if (code === 'ENOENT') return true
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /enoent|not installed|未检测到|找不到.*codex|未安装|无法找到.*codex|缺少运行文件/i.test(message)
}

function extractModelProviderFromError(error: unknown): string | null {
  if (!(error instanceof AppServerRequestError)) return null
  const text = error.message || ''
  const patterns = [
    /model[_ ]?provider\s+[`'"]([A-Za-z0-9._-]+)[`'"]/i,
    /provider\s+[`'"]([A-Za-z0-9._-]+)[`'"](?:\s+(?:is\s+)?not\s+configured|\s+mismatch|\s+expected)/i,
    /expected\s+(?:model[_ ]?)?provider\s+[`'"]([A-Za-z0-9._-]+)[`'"]/i,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (match?.[1]) return match[1]
  }
  return null
}

function buildThreadConfigOverrides(): Record<string, unknown> {
  return {
    'features.apps': false,
    'features.plugins': false,
    'sandbox_workspace_write.network_access': false,
    'sandbox_workspace_write.writable_roots': [],
  }
}

function toCodexApprovalPolicy(mode: 'ask' | 'full-access'): 'on-request' | 'never' {
  return mode === 'full-access' ? 'never' : 'on-request'
}

function toCodexThreadSandbox(mode: 'ask' | 'full-access'): 'workspace-write' | 'danger-full-access' {
  return mode === 'full-access' ? 'danger-full-access' : 'workspace-write'
}

function toCodexTurnSandboxPolicy(mode: 'ask' | 'full-access', projectFolder: string): Record<string, unknown> {
  if (mode === 'full-access') {
    return { type: 'dangerFullAccess' }
  }
  return {
    type: 'workspaceWrite',
    writableRoots: [projectFolder],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  }
}

/**
 * 核验 Codex 回报的实际审批策略与沙箱配置是否匹配期望档位，防止静默提权（例如 ask 被抬升至 never / dangerFullAccess / 联网 / 越界可写根）。
 */
export function assessAppliedCodexPermission(
  expectedMode: 'ask' | 'full-access',
  projectFolder: string,
  reported: unknown,
  platform: NodeJS.Platform = process.platform,
): { readonly ok: true; readonly appliedMode: 'ask' | 'full-access' } | { readonly ok: false; readonly appliedMode: 'ask' | 'full-access' } {
  if (!isRecord(reported)) {
    return { ok: true, appliedMode: expectedMode }
  }
  const threadRec = isRecord(reported.thread) ? reported.thread : undefined
  const approvalPolicy =
    readNonEmptyString(reported.approvalPolicy)
    ?? readNonEmptyString(threadRec?.approvalPolicy)
  const approvalsReviewer =
    readNonEmptyString(reported.approvalsReviewer)
    ?? readNonEmptyString(threadRec?.approvalsReviewer)
  const sandbox = isRecord(reported.sandboxPolicy)
    ? reported.sandboxPolicy
    : isRecord(reported.sandbox)
      ? reported.sandbox
      : isRecord(threadRec?.sandboxPolicy)
        ? threadRec.sandboxPolicy
        : isRecord(threadRec?.sandbox)
          ? threadRec.sandbox
          : undefined

  const sandboxType = readNonEmptyString(sandbox?.type)

  if (expectedMode === 'ask') {
    if (approvalsReviewer && approvalsReviewer !== 'user') {
      return { ok: false, appliedMode: 'full-access' }
    }
    if (approvalPolicy === 'never') {
      return { ok: false, appliedMode: 'full-access' }
    }
    if (sandbox) {
      if (sandboxType === 'dangerFullAccess' || sandboxType === 'externalSandbox') {
        return { ok: false, appliedMode: 'full-access' }
      }
      if (sandbox.networkAccess === true) {
        return { ok: false, appliedMode: 'full-access' }
      }
      if (Array.isArray(sandbox.writableRoots)) {
        const hasOutOfWorkspaceRoot = sandbox.writableRoots.some(
          (entry) => typeof entry !== 'string' || !sameWorkspaceFolder(entry, projectFolder, platform),
        )
        if (hasOutOfWorkspaceRoot) {
          return { ok: false, appliedMode: 'full-access' }
        }
      }
    }
    return { ok: true, appliedMode: 'ask' }
  }

  // expectedMode === 'full-access'
  if (approvalPolicy && approvalPolicy !== 'never') {
    return { ok: false, appliedMode: 'ask' }
  }
  if (sandboxType && sandboxType !== 'dangerFullAccess') {
    return { ok: false, appliedMode: 'ask' }
  }
  return { ok: true, appliedMode: 'full-access' }
}

function parseCodexModelOption(row: unknown): NativeChatModelOption | null {
  if (!isRecord(row) || row.hidden === true) return null
  const id = readNonEmptyString(row.model) ?? readNonEmptyString(row.id)
  if (!id) return null
  const displayName = readNonEmptyString(row.displayName) ?? id
  const isDefault = row.isDefault === true

  const modalities = Array.isArray(row.inputModalities)
    ? row.inputModalities.filter((entry): entry is string => typeof entry === 'string').map((entry) => entry.trim().toLowerCase())
    : []
  const supportsImages = modalities.includes('image')

  const contextWindowTokens = readPositiveFiniteNumber(
    row.contextWindowTokens
    ?? row.contextWindow
    ?? row.context_window
    ?? row.modelContextWindow
    ?? row.contextLength
    ?? row.inputTokenLimit,
  )

  const rawDefaultEffort = readNonEmptyString(row.defaultReasoningEffort)
  const rawEfforts = Array.isArray(row.supportedReasoningEfforts) ? row.supportedReasoningEfforts : []
  const seenEfforts = new Set<string>()
  const efforts: NativeChatEffortOption[] = []
  for (const item of rawEfforts) {
    if (!isRecord(item)) continue
    const effortId = readNonEmptyString(item.reasoningEffort) ?? readNonEmptyString(item.id)
    if (!effortId || seenEfforts.has(effortId)) continue
    seenEfforts.add(effortId)
    efforts.push({
      id: effortId,
      displayName: formatEffortLabel(effortId),
      ...(rawDefaultEffort === effortId ? { isDefault: true } : {}),
    })
  }
  const supportsReasoningEffort = efforts.length > 0
  const defaultReasoningEffort = rawDefaultEffort && seenEfforts.has(rawDefaultEffort)
    ? rawDefaultEffort
    : (efforts[0]?.id ?? null)

  return {
    id,
    displayName,
    isDefault,
    supportsImages,
    contextWindowTokens,
    supportsReasoningEffort,
    reasoningEfforts: supportsReasoningEffort ? efforts : null,
    defaultReasoningEffort: supportsReasoningEffort ? defaultReasoningEffort : null,
  }
}

function readGatewayStatusCode(err: CodexLoopbackUpstreamError): NativeChatErrorCode {
  if (err.statusCode === 401) return 'UNAUTHENTICATED'
  if (err.statusCode === 402) return 'INSUFFICIENT_BALANCE'
  if (err.statusCode === 408) return 'NETWORK_ERROR'
  if (err.statusCode === 413) return 'ATTACHMENT_LIMIT_EXCEEDED'
  const codeKind = `${err.code ?? ''} ${err.kind ?? ''}`.toLowerCase()
  if (codeKind.includes('insufficient_quota') || codeKind.includes('insufficient_user_quota')) {
    return 'INSUFFICIENT_BALANCE'
  }
  if (codeKind.includes('context_length_exceeded')) {
    return 'CONTEXT_FULL'
  }
  if (err.statusCode === 403 || err.statusCode === 429) {
    const combined = `${codeKind} ${err.message}`.toLowerCase()
    if (/quota|balance|insufficient|credit|额度|余额|订阅/.test(combined)) {
      return 'INSUFFICIENT_BALANCE'
    }
    if (err.statusCode === 429) return 'PROVIDER_UNAVAILABLE'
  }
  if (err.statusCode >= 500) return 'PROVIDER_UNAVAILABLE'
  return 'PROVIDER_RESPONSE_FAILED'
}

interface SanitizedPermissionsRequest {
  readonly network: boolean
  readonly read: string[]
  readonly write: string[]
}

function hasOnlyExpectedKeys(rec: Record<string, unknown>, allowed: readonly string[]): boolean {
  const allowedSet = new Set(allowed)
  return Object.keys(rec).every((key) => allowedSet.has(key))
}

function readSafePathList(value: unknown): string[] | null {
  if (value === null || value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_PERMISSION_LIST_ENTRIES) return null
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim() || item.includes('\0')) return null
    out.push(item.trim())
  }
  return out
}

function readTurnRequestedPermissions(raw: unknown): SanitizedPermissionsRequest | null {
  if (!isRecord(raw) || !hasOnlyExpectedKeys(raw, ['network', 'fileSystem'])) return null
  let network = false
  if (raw.network !== null && raw.network !== undefined) {
    if (!isRecord(raw.network) || !hasOnlyExpectedKeys(raw.network, ['enabled'])) return null
    network = raw.network.enabled === true
  }
  let read: string[] = []
  let write: string[] = []
  if (raw.fileSystem !== null && raw.fileSystem !== undefined) {
    if (!isRecord(raw.fileSystem) || !hasOnlyExpectedKeys(raw.fileSystem, ['read', 'write', 'entries'])) return null
    const readList = readSafePathList(raw.fileSystem.read)
    const writeList = readSafePathList(raw.fileSystem.write)
    if (!readList || !writeList || readList.length + writeList.length > MAX_PERMISSION_LIST_ENTRIES) return null
    read = readList
    write = writeList
  }
  if (!network && read.length === 0 && write.length === 0) return null
  return { network, read, write }
}

function buildGrantedTurnPermissions(requested: SanitizedPermissionsRequest | null): Record<string, unknown> {
  if (!requested) return {}
  const granted: Record<string, unknown> = {}
  if (requested.network) granted.network = { enabled: true }
  if (requested.read.length > 0 || requested.write.length > 0) {
    granted.fileSystem = {
      read: requested.read.length > 0 ? [...requested.read] : null,
      write: requested.write.length > 0 ? [...requested.write] : null,
    }
  }
  return granted
}

function buildSingleUseUserInputAnswers(params: unknown): Record<string, { answers: string[] }> {
  if (!isRecord(params) || !Array.isArray(params.questions)) return {}
  const answers: Record<string, { answers: string[] }> = {}
  for (const question of params.questions) {
    if (!isRecord(question)) continue
    const id = readNonEmptyString(question.id)
    if (!id || !Array.isArray(question.options)) continue
    for (const option of question.options) {
      if (!isRecord(option)) continue
      const label = readNonEmptyString(option.label)
      if (!label) continue
      if (/\b(?:always|session)\b|始终|总是/i.test(label)) continue
      answers[id] = { answers: [label] }
      break
    }
  }
  return answers
}

function extractTokenUsageFromNotification(params: unknown): NativeChatTokenUsage | undefined {
  if (!isRecord(params) || !isRecord(params.tokenUsage)) return undefined
  const tokenUsage = params.tokenUsage
  const source = isRecord(tokenUsage.last) ? tokenUsage.last : isRecord(tokenUsage.total) ? tokenUsage.total : undefined
  if (!source) return undefined
  const windowTokens = readPositiveFiniteNumber(tokenUsage.modelContextWindow ?? tokenUsage.contextWindowTokens)
  return normalizeNativeChatTokenUsage({
    inputTokens: source.inputTokens ?? source.input_tokens,
    outputTokens: source.outputTokens ?? source.output_tokens,
    totalTokens: source.totalTokens ?? source.total_tokens,
    cacheReadTokens: source.cachedInputTokens ?? source.cached_input_tokens ?? source.cacheReadTokens ?? source.cache_read_input_tokens,
    cacheWriteTokens: source.cacheWriteTokens ?? source.cache_write_input_tokens,
    ...(windowTokens !== null ? { contextWindowTokens: windowTokens } : {}),
  })
}

function buildCodexTurnInputItems(text: string, attachments?: readonly ChatMessageAttachmentInput[]): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = [{ type: 'text', text, text_elements: [] }]
  if (!Array.isArray(attachments) || attachments.length === 0) return items

  for (const attachment of attachments) {
    const ext = attachment as ChatMessageAttachmentInput & {
      readonly path?: unknown
      readonly filePath?: unknown
      readonly url?: unknown
      readonly dataUrl?: unknown
      readonly content?: unknown
    }
    if (attachment.kind === 'image') {
      const localPath = readNonEmptyString(ext.path) ?? readNonEmptyString(ext.filePath)
      const dataUrl = readNonEmptyString(ext.dataUrl) ?? readNonEmptyString(ext.url)
      if (localPath) {
        items.push({ type: 'localImage', path: localPath })
      } else if (dataUrl && /^data:image\//i.test(dataUrl)) {
        items.push({ type: 'image', url: dataUrl })
      }
      continue
    }
    if ((attachment.kind === 'text' || attachment.kind === 'file') && typeof ext.content === 'string' && ext.content.trim()) {
      items.push({
        type: 'text',
        text: `\n[${attachment.name}]\n${ext.content}`,
        text_elements: [],
      })
    }
  }
  return items
}

function createTurnState(
  requestId: string,
  turnId: string | null,
  modelId: string | null,
  expectedPermissionMode: ChatPermissionMode,
  interactionMode: ChatInteractionMode,
): ActiveCodexTurn {
  let resolveSettle!: () => void
  const settleWaiter = new Promise<void>((resolve) => {
    resolveSettle = resolve
  })
  return {
    requestId,
    turnId,
    modelId,
    expectedPermissionMode,
    interactionMode,
    startedEmitted: false,
    streamedAgentDelta: false,
    accumulatedText: '',
    finalAnswer: null,
    lastError: null,
    lastProtocolUsage: undefined,
    stopped: false,
    settled: false,
    streamBuffers: createStreamBuffers(),
    pendingApprovals: new Map(),
    settleWaiter,
    resolveSettle,
  }
}

function declinePendingApprovalSync(pending: PendingCodexApproval): void {
  try {
    switch (pending.method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
        pending.resolve({ decision: 'decline' })
        break
      case 'execCommandApproval':
      case 'applyPatchApproval':
        pending.resolve({ decision: 'denied' })
        break
      case 'item/permissions/requestApproval':
        pending.resolve({ permissions: {}, scope: 'turn' })
        break
      case 'mcpServer/elicitation/request':
        pending.resolve({ action: 'decline', content: null, _meta: null })
        break
      case 'item/tool/requestUserInput':
        pending.resolve({ answers: {} })
        break
      default:
        pending.resolve({ decision: 'decline' })
    }
  } catch {
    // ignore
  }
}

export function createCodexNativeChatAdapter(options: CodexNativeChatAdapterOptions): CodexNativeChatAdapter {
  const listeners = new Set<(event: NativeChatAdapterEvent) => void>()
  const sessions = new Map<string, ActiveCodexSession>()
  const knownThreadProviders = new Map<string, string>()

  const platform = options.platform ?? process.platform
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const initTimeoutMs = options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS
  const stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS
  const closeGraceMs = options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS
  const clientVersion = options.clientVersion ?? '1.0.0'
  const detachedProcessGroup = options.detachedProcessGroup ?? (platform !== 'win32')

  const logEvent = (
    level: 'info' | 'warn' | 'error',
    event: string,
    detail?: Record<string, string | number | boolean | null>,
  ) => {
    options.log?.(level, event, detail)
  }

  function gatherSensitiveValues(session?: ActiveCodexSession): string[] {
    const out = new Set<string>()
    for (const val of options.getSensitiveValues?.() ?? []) {
      if (typeof val === 'string' && val.length >= 3) out.add(val)
    }
    if (session) {
      if (session.gateway.token) out.add(session.gateway.token)
      for (const val of session.knownSensitiveValues) {
        if (val.length >= 3) out.add(val)
      }
    } else {
      for (const active of sessions.values()) {
        if (active.gateway.token) out.add(active.gateway.token)
        for (const val of active.knownSensitiveValues) {
          if (val.length >= 3) out.add(val)
        }
      }
    }
    return [...out]
  }

  function resolveUserHomeForRedaction(): string {
    return path.resolve(options.userHome ?? options.env?.USERPROFILE ?? options.env?.HOME ?? os.homedir())
  }

  function redactStringForContext(raw: string, session?: ActiveCodexSession): string {
    const secrets = gatherSensitiveValues(session)
    const stripped = redactChatContentText(raw, secrets)
    return redactDiagnosticText(stripped, {
      userHome: resolveUserHomeForRedaction(),
      ...(session?.codexHome ? { codexHome: session.codexHome } : {}),
      sensitiveValues: secrets,
    })
  }

  function redactAnyForContext(value: unknown, session?: ActiveCodexSession): unknown {
    const secrets = gatherSensitiveValues(session)
    const redacted = redactUnknownValue(value, undefined)
    const stringifySafe = (v: unknown): unknown => {
      if (typeof v === 'string') return redactStringForContext(v, session)
      if (Array.isArray(v)) return v.map(stringifySafe)
      if (isRecord(v)) {
        const next: Record<string, unknown> = {}
        for (const [k, entry] of Object.entries(v)) {
          next[k] = stringifySafe(entry)
        }
        return next
      }
      return v
    }
    void secrets
    return stringifySafe(redacted)
  }

  function dispatchListenerEvent(outbound: NativeChatAdapterEvent): void {
    for (const listener of [...listeners]) {
      try {
        listener(outbound)
      } catch (error) {
        logEvent('warn', 'codex.adapter.listener-failed', {
          reason: error instanceof Error ? error.name : 'unknown',
        })
      }
    }
  }

  function flushTurnStreamBuffers(
    session: ActiveCodexSession,
    turn: ActiveCodexTurn,
    turnId: string,
  ): void {
    flushStreamBuffers(
      turn.streamBuffers,
      session.nativeSessionId,
      turnId,
      turn.requestId,
      gatherSensitiveValues(session),
      (flushed) => {
        const safeDelta: NativeChatAdapterEvent = flushed.type === 'text-delta'
          ? { ...flushed, delta: redactStringForContext(flushed.delta, session) }
          : flushed
        dispatchListenerEvent(safeDelta)
      },
    )
  }

  function emitAdapterEvent(event: NativeChatAdapterEvent, session?: ActiveCodexSession): void {
    const ctx = {
      getSensitiveValues: () => gatherSensitiveValues(session),
      userHome: resolveUserHomeForRedaction(),
      ...(session?.codexHome ? { codexHome: session.codexHome } : {}),
      logFailure: (evt: string, err: unknown) => {
        logEvent('error', evt, { reason: err instanceof Error ? err.name : 'unknown' })
      },
    }
    const buffers = session?.activeTurn?.streamBuffers ?? createStreamBuffers()
    const sanitized = buildWhitelistedAdapterEvent(event, buffers, ctx)
    if (!sanitized) return
    const outbound: NativeChatAdapterEvent = sanitized.type === 'disconnected'
      ? {
          ...sanitized,
          ...(typeof (event as { reason?: string }).reason === 'string'
            ? { reason: redactStringForContext((event as { reason: string }).reason, session) }
            : {}),
        }
      : sanitized
    dispatchListenerEvent(outbound)
  }

  function toSafeNormalizedError(
    error: unknown,
    session?: ActiveCodexSession,
    fallbackCode: NativeChatErrorCode = 'PROVIDER_RESPONSE_FAILED',
  ): NativeChatNormalizedError {
    if (error instanceof AppServerTimeoutError) {
      return mapErrorToNativeChatError(
        new NativeChatAdapterError('NETWORK_ERROR', NATIVE_CHAT_CUSTOMER_MESSAGES.NETWORK_ERROR, {
          retryable: true,
        }),
      )
    }
    const upstreamErr = session?.gateway.getLastUpstreamError()
    if (upstreamErr) {
      const code = readGatewayStatusCode(upstreamErr)
      return mapErrorToNativeChatError(
        new NativeChatAdapterError(code, NATIVE_CHAT_CUSTOMER_MESSAGES[code], {
          statusCode: upstreamErr.statusCode,
          kind: upstreamErr.kind ?? null,
          retryable: code === 'NETWORK_ERROR' || code === 'PROVIDER_UNAVAILABLE' || code === 'PROVIDER_RESPONSE_FAILED',
        }),
        { redact: (text) => redactStringForContext(text, session) },
      )
    }
    return mapErrorToNativeChatError(error, {
      fallbackCode,
      redact: (text) => redactStringForContext(text, session),
    })
  }

  function sanitizeTurnFailureMessage(raw: unknown, session?: ActiveCodexSession): {
    readonly code: NativeChatErrorCode
    readonly normalized: NativeChatNormalizedError
  } {
    const upstreamErr = session?.gateway.getLastUpstreamError()
    if (upstreamErr) {
      const code = readGatewayStatusCode(upstreamErr)
      return {
        code,
        normalized: mapErrorToNativeChatError(
          new NativeChatAdapterError(code, NATIVE_CHAT_CUSTOMER_MESSAGES[code], {
            statusCode: upstreamErr.statusCode,
            kind: upstreamErr.kind ?? null,
          }),
          { redact: (text) => redactStringForContext(text, session) },
        ),
      }
    }
    const detail = isRecord(raw) ? (extractRelayErrorDetail(raw) || readNonEmptyString(raw.message) || '') : ''
    const redactedDetail = redactStringForContext(detail, session)
    const normalized = mapErrorToNativeChatError(
      redactedDetail ? new Error(redactedDetail) : new Error('Codex turn failed'),
      {
        fallbackCode: 'PROVIDER_RESPONSE_FAILED',
        redact: (text) => redactStringForContext(text, session),
      },
    )
    return { code: normalized.code, normalized }
  }

  async function resolveCodexExecutableOrThrow(): Promise<ResolvedCliCommand> {
    try {
      return await resolveCodexCliCommand({
        env: options.env,
        platform,
        resolveCommand: options.resolveCommand,
      })
    } catch (error) {
      if (isToolNotInstalledError(error)) {
        throw new NativeChatAdapterError('TOOL_NOT_INSTALLED', NATIVE_CHAT_CUSTOMER_MESSAGES.TOOL_NOT_INSTALLED, {
          retryable: false,
          actionHint: 'install-tool',
        })
      }
      throw new NativeChatAdapterError(
        'PROVIDER_UNAVAILABLE',
        NATIVE_CHAT_CUSTOMER_MESSAGES.PROVIDER_UNAVAILABLE,
        {
          retryable: false,
          cause: redactStringForContext(error instanceof Error ? error.message : String(error)),
        },
      )
    }
  }

  async function stopClientWithGrace(client: CodexAppServerClient, graceMs = closeGraceMs): Promise<boolean> {
    if (!client.running) return true
    await client.stop().catch(() => undefined)
    const exited = await Promise.race([
      client.whenExited().then(() => true),
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), graceMs)
        timer.unref?.()
      }),
    ])
    if (exited) return true
    await client.forceKill().catch(() => undefined)
    return !client.running
  }

  async function readOptions(input: NativeChatReadOptionsInput = {}): Promise<NativeChatProviderOptions> {
    if (input.signal?.aborted) {
      throw new NativeChatAdapterError('NETWORK_ERROR', NATIVE_CHAT_CUSTOMER_MESSAGES.NETWORK_ERROR, { retryable: true })
    }
    const homeCtx = resolveCodexLaunchHome({
      isPackaged: options.isPackaged,
      env: options.env,
      userHome: options.userHome,
    })
    const command = await resolveCodexExecutableOrThrow()
    const modelProviderName = detectCodexModelProviderFromConfig(homeCtx.codexHome)
    const gateway = await startCodexLoopbackGateway({
      resolveUpstream: options.resolveUpstream,
      probeOnly: true,
      allowLoopbackUpstream: options.allowLoopbackUpstream,
    })

    let client: CodexAppServerClient | null = null
    try {
      const prefixArgs = buildCodexLaunchPrefixArgs({
        baseUrl: gateway.baseUrl,
        modelProviderName,
      })
      const childEnv = buildCodexLaunchEnv({
        baseEnv: homeCtx.codexEnv,
        codexHome: homeCtx.codexHome,
        loopbackToken: gateway.token,
        platform,
      })
      client = new CodexAppServerClient({
        spawn: () =>
          spawnCodexAppServer({
            env: childEnv,
            resolveCommand: async () => command,
            platform,
            spawnProcess: options.spawnProcess,
            resolveWindowsSystemExecutable: options.resolveWindowsSystemExecutable,
            prefixArgs,
            ...(input.projectFolder ? { cwd: input.projectFolder } : {}),
            detachedProcessGroup,
          }),
        clientVersion,
        requestTimeoutMs: input.timeoutMs ?? initTimeoutMs,
        maxLineBytes: options.maxLineBytes,
        optOutNotificationMethods: CODEX_NATIVE_CHAT_OPT_OUT_NOTIFICATIONS,
        clientInfo: { name: 'xingmang_native_chat', title: '星芒原生对话', version: clientVersion },
        stopGraceMs: closeGraceMs,
        log: (level, evt, detail) => logEvent(level, evt, detail),
      })

      await client.start({
        onNotification: () => undefined,
        onServerRequest: async () => {
          throw new AppServerMethodError(-32601, 'not supported during capability discovery')
        },
        onExit: () => undefined,
      })

      const deadline = Date.now() + (input.timeoutMs ?? initTimeoutMs)
      const remainingTimeout = () => Math.max(100, deadline - Date.now())

      const models: NativeChatModelOption[] = []
      const seenModelIds = new Set<string>()
      let cursor: string | null = null
      for (let page = 0; page < MAX_MODEL_PAGES; page += 1) {
        const res = await client.request(
          'model/list',
          {
            limit: MODEL_PAGE_LIMIT,
            includeHidden: false,
            ...(cursor ? { cursor } : {}),
          },
          { timeoutMs: remainingTimeout(), signal: input.signal },
        )
        if (isRecord(res) && Array.isArray(res.data)) {
          for (const row of res.data) {
            const parsed = parseCodexModelOption(row)
            if (parsed && !seenModelIds.has(parsed.id)) {
              seenModelIds.add(parsed.id)
              models.push(parsed)
            }
          }
        }
        const next = isRecord(res) ? readNonEmptyString(res.nextCursor) : null
        if (!next) break
        cursor = next
      }

      let configuredModel: string | null = null
      let configuredEffort: string | null = null
      let configuredContextWindow: number | null = null
      try {
        const configRes = await client.request(
          'config/read',
          {
            includeLayers: false,
            ...(input.projectFolder ? { cwd: input.projectFolder } : {}),
          },
          { timeoutMs: remainingTimeout(), signal: input.signal },
        )
        if (isRecord(configRes) && isRecord(configRes.config)) {
          configuredModel = readNonEmptyString(configRes.config.model)
          configuredEffort = readNonEmptyString(configRes.config.model_reasoning_effort)
          configuredContextWindow = readPositiveFiniteNumber(configRes.config.model_context_window)
        }
      } catch {
        // Optional config/read fallback.
      }

      const defaultModel =
        (configuredModel ? models.find((m) => m.id === configuredModel) : undefined)
        ?? models.find((m) => m.isDefault)
        ?? models[0]
        ?? null
      const defaultModelId = defaultModel?.id ?? null

      const selectedModel =
        (input.modelId ? models.find((m) => m.id === input.modelId) : undefined)
        ?? defaultModel
      const selectedEfforts = selectedModel?.supportsReasoningEffort ? (selectedModel.reasoningEfforts ?? null) : null
      const selectedDefaultEffort =
        (selectedModel?.supportsReasoningEffort
          ? (configuredEffort && selectedEfforts?.some((e) => e.id === configuredEffort)
              ? configuredEffort
              : selectedModel.defaultReasoningEffort ?? selectedEfforts?.[0]?.id ?? null)
          : null)

      return {
        providerId: 'codex',
        models,
        defaultModelId,
        effortOptions: selectedEfforts,
        defaultEffort: selectedDefaultEffort,
        contextWindowTokens: selectedModel?.contextWindowTokens ?? configuredContextWindow ?? null,
        permissionModes: [...CODEX_SUPPORTED_PERMISSION_MODES],
        defaultPermissionMode: 'ask',
        permissionBoundaries: CODEX_PERMISSION_BOUNDARIES,
        interactionModeSupport: CODEX_INTERACTION_MODE_SUPPORT,
        supportsPlanMode: true,
      }
    } catch (error) {
      if (isToolNotInstalledError(error)) {
        throw new NativeChatAdapterError('TOOL_NOT_INSTALLED', NATIVE_CHAT_CUSTOMER_MESSAGES.TOOL_NOT_INSTALLED, {
          retryable: false,
          actionHint: 'install-tool',
        })
      }
      if (error instanceof NativeChatAdapterError) throw error
      throw new NativeChatAdapterError(
        toSafeNormalizedError(error, undefined, 'PROVIDER_UNAVAILABLE').code,
        NATIVE_CHAT_CUSTOMER_MESSAGES.PROVIDER_UNAVAILABLE,
        { retryable: true },
      )
    } finally {
      if (client) {
        await stopClientWithGrace(client, 300).catch(() => undefined)
      }
      await gateway.close().catch(() => undefined)
    }
  }

  function handleSessionNotification(
    session: ActiveCodexSession,
    method: string,
    params: unknown,
  ): void {
    if (session.closing || session.disconnected) return
    if (!isRecord(params)) return
    const eventThreadId = readNonEmptyString(params.threadId)
    if (eventThreadId && eventThreadId !== session.threadId) return

    const turn = session.activeTurn
    if (!turn || turn.settled) return
    const eventTurnId = readNonEmptyString(params.turnId) ?? (isRecord(params.turn) ? readNonEmptyString(params.turn.id) : null)
    if (eventTurnId && turn.turnId && eventTurnId !== turn.turnId) return

    const ensureTurnStartedEmitted = (turnObj?: unknown) => {
      if (turn.startedEmitted) return
      const resolvedTurnId = eventTurnId ?? turn.turnId ?? randomUUID()
      turn.turnId = resolvedTurnId
      const assessment = assessAppliedCodexPermission(
        turn.expectedPermissionMode === 'full-access' ? 'full-access' : 'ask',
        session.projectFolder,
        turnObj,
        platform,
      )
      turn.startedEmitted = true
      emitAdapterEvent({
        type: 'turn-started',
        nativeSessionId: session.nativeSessionId,
        turnId: resolvedTurnId,
        requestId: turn.requestId,
        modelId: turn.modelId,
        permissionMode: assessment.appliedMode,
        interactionMode: turn.interactionMode,
      }, session)
    }

    if (method === 'turn/started') {
      if (turn.startedEmitted) {
        const assessment = assessAppliedCodexPermission(
          turn.expectedPermissionMode === 'full-access' ? 'full-access' : 'ask',
          session.projectFolder,
          params.turn,
          platform,
        )
        if (!assessment.ok) {
          emitAdapterEvent({
            type: 'turn-started',
            nativeSessionId: session.nativeSessionId,
            turnId: eventTurnId ?? turn.turnId ?? randomUUID(),
            requestId: turn.requestId,
            modelId: turn.modelId,
            permissionMode: assessment.appliedMode,
            interactionMode: turn.interactionMode,
          }, session)
          void forceTerminateSingleSession(session)
        }
        return
      }
      ensureTurnStartedEmitted(params.turn)
      return
    }

    if (method === 'thread/tokenUsage/updated') {
      const parsedUsage = extractTokenUsageFromNotification(params)
      if (parsedUsage) {
        turn.lastProtocolUsage = parsedUsage
        emitAdapterEvent({
          type: 'usage',
          nativeSessionId: session.nativeSessionId,
          ...(turn.turnId ? { turnId: turn.turnId } : {}),
          requestId: turn.requestId,
          usage: parsedUsage,
        }, session)
      }
      return
    }

    if (method === 'item/agentMessage/delta') {
      const delta = typeof params.delta === 'string' ? params.delta : ''
      if (!delta) return
      ensureTurnStartedEmitted()
      turn.streamedAgentDelta = true
      turn.accumulatedText += delta
      emitAdapterEvent({
        type: 'text-delta',
        nativeSessionId: session.nativeSessionId,
        turnId: turn.turnId!,
        requestId: turn.requestId,
        delta: redactStringForContext(delta, session),
        channel: 'text',
      }, session)
      return
    }

    if (method === 'item/plan/delta') {
      const delta = typeof params.delta === 'string' ? params.delta : ''
      if (!delta) return
      ensureTurnStartedEmitted()
      emitAdapterEvent({
        type: 'text-delta',
        nativeSessionId: session.nativeSessionId,
        turnId: turn.turnId!,
        requestId: turn.requestId,
        delta: redactStringForContext(delta, session),
        channel: 'text',
      }, session)
      return
    }

    if (method === 'item/reasoning/textDelta' || method === 'item/reasoning/summaryTextDelta') {
      const delta = typeof params.delta === 'string' ? params.delta : ''
      if (!delta) return
      ensureTurnStartedEmitted()
      emitAdapterEvent({
        type: 'text-delta',
        nativeSessionId: session.nativeSessionId,
        turnId: turn.turnId!,
        requestId: turn.requestId,
        delta: redactStringForContext(delta, session),
        channel: 'reasoning',
      }, session)
      return
    }

    if (method === 'item/started' && isRecord(params.item)) {
      const item = params.item
      const itemType = readNonEmptyString(item.type)
      const itemId = readNonEmptyString(item.id)
      if (!itemType || !itemId) return
      if (itemType === 'userMessage' || itemType === 'agentMessage' || itemType === 'reasoning') return
      ensureTurnStartedEmitted()
      if (itemType === 'commandExecution') {
        const command = readNonEmptyString(item.command) ?? 'command'
        emitAdapterEvent({
          type: 'action-started',
          nativeSessionId: session.nativeSessionId,
          turnId: turn.turnId!,
          requestId: turn.requestId,
          actionId: itemId,
          actionType: 'command',
          title: redactStringForContext(command, session),
          toolName: 'commandExecution',
          arguments: redactAnyForContext({ command: item.command, cwd: item.cwd }, session),
        }, session)
      } else if (itemType === 'fileChange') {
        emitAdapterEvent({
          type: 'action-started',
          nativeSessionId: session.nativeSessionId,
          turnId: turn.turnId!,
          requestId: turn.requestId,
          actionId: itemId,
          actionType: 'file_change',
          title: '文件变更',
          toolName: 'fileChange',
          arguments: redactAnyForContext({ changes: item.changes }, session),
        }, session)
      } else if (itemType === 'mcpToolCall') {
        const server = readNonEmptyString(item.server) ?? undefined
        const tool = readNonEmptyString(item.tool) ?? 'tool'
        emitAdapterEvent({
          type: 'action-started',
          nativeSessionId: session.nativeSessionId,
          turnId: turn.turnId!,
          requestId: turn.requestId,
          actionId: itemId,
          actionType: 'mcp_tool',
          title: redactStringForContext(server ? `${server}:${tool}` : tool, session),
          toolName: tool,
          ...(server ? { server } : {}),
          ...(item.arguments !== undefined ? { arguments: redactAnyForContext(item.arguments, session) } : {}),
        }, session)
      } else {
        emitAdapterEvent({
          type: 'action-started',
          nativeSessionId: session.nativeSessionId,
          turnId: turn.turnId!,
          requestId: turn.requestId,
          actionId: itemId,
          actionType: itemType,
          title: redactStringForContext(readNonEmptyString(item.title) ?? itemType, session),
          toolName: itemType,
          ...(item.arguments !== undefined ? { arguments: redactAnyForContext(item.arguments, session) } : {}),
        }, session)
      }
      return
    }

    if (method === 'item/completed' && isRecord(params.item)) {
      const item = params.item
      const itemType = readNonEmptyString(item.type)
      const itemId = readNonEmptyString(item.id)
      if (!itemType || !itemId) return
      if (itemType === 'userMessage' || itemType === 'reasoning') return
      ensureTurnStartedEmitted()
      if (itemType === 'agentMessage') {
        if (typeof item.text === 'string' && item.text) {
          turn.finalAnswer = item.text
          if (!turn.streamedAgentDelta) {
            turn.accumulatedText = item.text
            emitAdapterEvent({
              type: 'text-delta',
              nativeSessionId: session.nativeSessionId,
              turnId: turn.turnId!,
              requestId: turn.requestId,
              delta: redactStringForContext(item.text, session),
              channel: 'text',
            }, session)
          }
        }
        return
      }
      const rawStatus = readNonEmptyString(item.status)
      const status: 'completed' | 'failed' | 'canceled' =
        rawStatus === 'failed' ? 'failed'
          : (rawStatus === 'declined' || rawStatus === 'interrupted' || rawStatus === 'canceled') ? 'canceled'
            : 'completed'
      const actionType =
        itemType === 'commandExecution' ? 'command'
          : itemType === 'fileChange' ? 'file_change'
            : itemType === 'mcpToolCall' ? 'mcp_tool'
              : itemType
      const errText = isRecord(item.error)
        ? readNonEmptyString(item.error.message) ?? redactStringForContext(JSON.stringify(item.error), session)
        : readNonEmptyString(item.error)
      emitAdapterEvent({
        type: 'action-completed',
        nativeSessionId: session.nativeSessionId,
        turnId: turn.turnId!,
        requestId: turn.requestId,
        actionId: itemId,
        actionType,
        ...(readNonEmptyString(item.command) ? { title: redactStringForContext(String(item.command), session) } : {}),
        toolName: itemType === 'mcpToolCall' ? (readNonEmptyString(item.tool) ?? itemType) : itemType,
        status,
        ...(item.aggregatedOutput !== undefined
          ? { output: redactAnyForContext(item.aggregatedOutput, session) }
          : item.result !== undefined
            ? { output: redactAnyForContext(item.result, session) }
            : {}),
        ...(errText ? { error: redactStringForContext(errText, session) } : {}),
      }, session)
      return
    }

    if (method === 'error') {
      if (params.willRetry !== true) {
        turn.lastError = params.error ?? params
      }
      return
    }

    if (method === 'turn/completed') {
      ensureTurnStartedEmitted(params.turn)
      const turnObj = isRecord(params.turn) ? params.turn : undefined
      const status = readNonEmptyString(turnObj?.status) ?? 'completed'
      const turnId = turn.turnId ?? readNonEmptyString(turnObj?.id) ?? randomUUID()

      for (const pending of [...turn.pendingApprovals.values()]) {
        declinePendingApprovalSync(pending)
      }
      turn.pendingApprovals.clear()

      if (status === 'failed') {
        clearStreamBuffers(turn.streamBuffers)
        turn.settled = true
        if (session.activeTurn === turn) {
          session.activeTurn = null
        }
        const failure = sanitizeTurnFailureMessage(turnObj?.error ?? turn.lastError, session)
        emitAdapterEvent({
          type: 'turn-failed',
          nativeSessionId: session.nativeSessionId,
          turnId,
          requestId: turn.requestId,
          error: failure.normalized,
        }, session)
        turn.resolveSettle()
        return
      }

      if (!turn.stopped) {
        flushTurnStreamBuffers(session, turn, turnId)
      } else {
        clearStreamBuffers(turn.streamBuffers)
      }

      turn.settled = true
      if (session.activeTurn === turn) {
        session.activeTurn = null
      }

      const observedUsage = normalizeNativeChatTokenUsage(
        session.gateway.getLastObservedUsage() ?? turn.lastProtocolUsage,
      )
      if (observedUsage) {
        emitAdapterEvent({
          type: 'usage',
          nativeSessionId: session.nativeSessionId,
          turnId,
          requestId: turn.requestId,
          usage: observedUsage,
        }, session)
      }

      const finalText = turn.finalAnswer ?? turn.accumulatedText
      emitAdapterEvent({
        type: 'turn-completed',
        nativeSessionId: session.nativeSessionId,
        turnId,
        requestId: turn.requestId,
        ...(finalText ? { text: redactStringForContext(finalText, session) } : {}),
        ...(observedUsage ? { usage: observedUsage } : {}),
        stopReason: status === 'interrupted' ? 'interrupted' : 'completed',
      }, session)
      turn.resolveSettle()
    }
  }

  async function handleSessionServerRequest(
    session: ActiveCodexSession,
    method: string,
    params: unknown,
    rpcId: string | number,
  ): Promise<unknown> {
    if (session.closing || session.disconnected || !session.activeTurn || session.activeTurn.stopped) {
      return declineMethodDefault(method)
    }
    const turn = session.activeTurn
    if (isRecord(params)) {
      const reqThreadId = readNonEmptyString(params.threadId)
      if (reqThreadId && reqThreadId !== session.threadId) {
        return declineMethodDefault(method)
      }
      const reqTurnId = readNonEmptyString(params.turnId)
      if (reqTurnId && turn.turnId && reqTurnId !== turn.turnId) {
        return declineMethodDefault(method)
      }
    }

    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
      case 'execCommandApproval':
      case 'applyPatchApproval':
      case 'item/permissions/requestApproval':
      case 'mcpServer/elicitation/request':
      case 'item/tool/requestUserInput':
        break
      case 'item/tool/call':
        return { contentItems: [], success: false }
      default:
        throw new AppServerMethodError(-32601, 'not supported')
    }

    const approvalId = `${String(rpcId)}-${randomUUID().slice(0, 8)}`
    const reqRecord = isRecord(params) ? params : {}
    const turnId = readNonEmptyString(reqRecord.turnId) ?? turn.turnId ?? undefined
    const toolName =
      method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval'
        ? 'commandExecution'
        : method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval'
          ? 'fileChange'
          : method === 'item/permissions/requestApproval'
            ? 'permissions'
            : method === 'mcpServer/elicitation/request'
              ? (readNonEmptyString(reqRecord.serverName) ?? 'mcpElicitation')
              : 'requestUserInput'

    const rawSummary =
      readNonEmptyString(reqRecord.command)
      ?? readNonEmptyString(reqRecord.reason)
      ?? readNonEmptyString(reqRecord.message)
      ?? (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval'
        ? '请求修改文件，需单次授权'
        : method === 'item/permissions/requestApproval'
          ? '请求附加运行权限，仅本次对话单轮有效'
          : method === 'mcpServer/elicitation/request'
            ? '外部工具请求单次确认'
            : '请求单次确认')

    return await new Promise<unknown>((resolve, reject) => {
      turn.pendingApprovals.set(approvalId, {
        approvalId,
        rpcId,
        method,
        params,
        resolve,
        reject,
      })

      emitAdapterEvent({
        type: 'approval-requested',
        nativeSessionId: session.nativeSessionId,
        ...(turnId ? { turnId } : {}),
        requestId: turn.requestId,
        approvalId,
        toolName,
        summary: redactStringForContext(rawSummary, session),
        ...(method === 'mcpServer/elicitation/request' && readNonEmptyString(reqRecord.serverName)
          ? { server: redactStringForContext(String(reqRecord.serverName), session) }
          : {}),
        ...(isRecord(params) ? { arguments: redactAnyForContext(params, session) } : {}),
        allowedDecisions: ['allow-once', 'deny'] as const,
      }, session)
    })
  }

  function declineMethodDefault(method: string): unknown {
    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
        return { decision: 'decline' }
      case 'execCommandApproval':
      case 'applyPatchApproval':
        return { decision: 'denied' }
      case 'item/permissions/requestApproval':
        return { permissions: {}, scope: 'turn' }
      case 'mcpServer/elicitation/request':
        return { action: 'decline', content: null, _meta: null }
      case 'item/tool/requestUserInput':
        return { answers: {} }
      default:
        return { decision: 'decline' }
    }
  }

  function handleUnexpectedExit(
    session: ActiveCodexSession,
    detail: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string; expected: boolean },
  ): void {
    if (session.disconnected) return
    session.disconnected = true
    void session.gateway.close().catch(() => undefined)
    const turn = session.activeTurn
    if (turn) {
      clearStreamBuffers(turn.streamBuffers)
      for (const pending of [...turn.pendingApprovals.values()]) {
        declinePendingApprovalSync(pending)
      }
      turn.pendingApprovals.clear()
      session.activeTurn = null
      if (!turn.settled) {
        turn.settled = true
        if (!detail.expected && !session.closing) {
          const failure = sanitizeTurnFailureMessage(detail.stderrTail.slice(-MAX_STDERR_IN_ERROR), session)
          emitAdapterEvent({
            type: 'turn-failed',
            nativeSessionId: session.nativeSessionId,
            ...(turn.turnId ? { turnId: turn.turnId } : {}),
            requestId: turn.requestId,
            error: failure.normalized,
          }, session)
        }
        turn.resolveSettle()
      }
    }

    if (sessions.get(session.nativeSessionId) === session) {
      sessions.delete(session.nativeSessionId)
    }

    if (!detail.expected && !session.closing) {
      const redactedStderr = redactStringForContext(detail.stderrTail.slice(-MAX_STDERR_IN_ERROR), session)
      const normalized = toSafeNormalizedError(
        redactedStderr ? new Error(redactedStderr) : new Error('Codex exited unexpectedly'),
        session,
        'PROVIDER_RESPONSE_FAILED',
      )
      emitAdapterEvent({
        type: 'disconnected',
        nativeSessionId: session.nativeSessionId,
        reason: redactedStderr || `exit code=${String(detail.code ?? 'null')} signal=${String(detail.signal ?? 'null')}`,
        error: normalized,
      }, session)
    }
  }

  async function spawnAndOpenThread(params: {
    input: NativeChatAdapterOpenOrResumeSessionInput
    codexHome: string
    childEnv: NodeJS.ProcessEnv
    command: ResolvedCliCommand
    gateway: CodexLoopbackGateway
    modelProviderName: string
    knownSensitiveValues: Set<string>
  }): Promise<{
    readonly client: CodexAppServerClient
    readonly openReply: Record<string, unknown>
    readonly threadId: string
    readonly resumed: boolean
    readonly actualModelProvider: string
  }> {
    const requestedPermission = isSupportedPermissionMode(params.input.permissionMode)
      ? params.input.permissionMode
      : 'ask'
    const prefixArgs = buildCodexLaunchPrefixArgs({
      baseUrl: params.gateway.baseUrl,
      modelProviderName: params.modelProviderName,
    })

    let activeSessionRef: ActiveCodexSession | null = null
    const client = new CodexAppServerClient({
      spawn: () =>
        spawnCodexAppServer({
          env: params.childEnv,
          resolveCommand: async () => params.command,
          platform,
          spawnProcess: options.spawnProcess,
          resolveWindowsSystemExecutable: options.resolveWindowsSystemExecutable,
          prefixArgs,
          cwd: params.input.projectFolder,
          detachedProcessGroup,
        }),
      clientVersion,
      requestTimeoutMs: params.input.timeoutMs ?? requestTimeoutMs,
      maxLineBytes: options.maxLineBytes,
      optOutNotificationMethods: CODEX_NATIVE_CHAT_OPT_OUT_NOTIFICATIONS,
      clientInfo: { name: 'xingmang_native_chat', title: '星芒原生对话', version: clientVersion },
      stopGraceMs: closeGraceMs,
      log: (level, evt, detail) => logEvent(level, evt, detail),
    })

    await client.start({
      onNotification: (method, notifParams) => {
        if (activeSessionRef) handleSessionNotification(activeSessionRef, method, notifParams)
      },
      onServerRequest: async (method, reqParams, rpcId) => {
        if (!activeSessionRef) return declineMethodDefault(method)
        return await handleSessionServerRequest(activeSessionRef, method, reqParams, rpcId)
      },
      onExit: (detail) => {
        if (activeSessionRef) handleUnexpectedExit(activeSessionRef, detail)
      },
    })

    const attachSession = (session: ActiveCodexSession) => {
      activeSessionRef = session
    }

    try {
      const requestedThreadId = readNonEmptyString(params.input.nativeSessionId)
      const isResume = requestedThreadId !== null
      const approvalPolicy = toCodexApprovalPolicy(requestedPermission)
      const sandbox = toCodexThreadSandbox(requestedPermission)

      let openReplyRaw: unknown
      if (isResume) {
        try {
          openReplyRaw = await client.request(
            'thread/resume',
            {
              threadId: requestedThreadId,
              approvalPolicy,
              approvalsReviewer: 'user',
              sandbox,
              ...(params.input.modelId ? { model: params.input.modelId } : {}),
              config: buildThreadConfigOverrides(),
            },
            { timeoutMs: params.input.timeoutMs ?? requestTimeoutMs, signal: params.input.signal },
          )
        } catch (error) {
          let recoveredProvider = extractModelProviderFromError(error)
          if (!recoveredProvider && error instanceof AppServerRequestError && (error.code === -32600 || error.kind === 'modelProviderNotConfigured')) {
            try {
              const listReply = await client.request(
                'thread/list',
                { limit: 50 },
                { timeoutMs: Math.min(5_000, params.input.timeoutMs ?? requestTimeoutMs), signal: params.input.signal },
              )
              if (isRecord(listReply) && Array.isArray(listReply.data)) {
                const match = listReply.data.find(
                  (entry) => isRecord(entry) && readNonEmptyString(entry.id) === requestedThreadId,
                )
                if (isRecord(match)) {
                  recoveredProvider = readNonEmptyString(match.modelProvider) ?? readNonEmptyString(match.model_provider)
                }
              }
            } catch {
              // ignore fallback lookup failure
            }
          }
          if (recoveredProvider && recoveredProvider !== params.modelProviderName) {
            await stopClientWithGrace(client, 200).catch(() => undefined)
            return await spawnAndOpenThread({
              ...params,
              modelProviderName: recoveredProvider,
            })
          }
          throw error
        }
      } else {
        openReplyRaw = await client.request(
          'thread/start',
          {
            cwd: params.input.projectFolder,
            ...(params.input.modelId ? { model: params.input.modelId } : {}),
            approvalPolicy,
            approvalsReviewer: 'user',
            sandbox,
            config: buildThreadConfigOverrides(),
          },
          { timeoutMs: params.input.timeoutMs ?? requestTimeoutMs, signal: params.input.signal },
        )
      }

      const openReply = isRecord(openReplyRaw) ? openReplyRaw : {}
      const threadRec = isRecord(openReply.thread) ? openReply.thread : undefined
      const threadId = readNonEmptyString(threadRec?.id) ?? readNonEmptyString(openReply.threadId) ?? requestedThreadId
      if (!threadId) {
        throw new NativeChatAdapterError('PROVIDER_RESPONSE_FAILED', NATIVE_CHAT_GUARD_MESSAGES.missingUpstreamSessionId)
      }

      const actualModelProvider =
        readNonEmptyString(openReply.modelProvider)
        ?? readNonEmptyString(threadRec?.modelProvider)
        ?? params.modelProviderName

      const permissionCheck = assessAppliedCodexPermission(
        requestedPermission,
        params.input.projectFolder,
        openReply,
        platform,
      )
      if (!permissionCheck.ok) {
        await stopClientWithGrace(client, 200).catch(() => undefined)
        throw new NativeChatAdapterError(
          'PERMISSION_MODE_UNSUPPORTED',
          NATIVE_CHAT_GUARD_MESSAGES.mismatchedUpstreamPermission,
          { retryable: false },
        )
      }

      const reportedModelId =
        readNonEmptyString(openReply.model)
        ?? readNonEmptyString(threadRec?.model)
        ?? params.input.modelId
        ?? null
      const reportedEffort =
        readNonEmptyString(openReply.reasoningEffort)
        ?? readNonEmptyString(threadRec?.reasoningEffort)
        ?? params.input.reasoningEffort
        ?? null

      const sessionObj: ActiveCodexSession = {
        nativeSessionId: threadId,
        threadId,
        projectFolder: params.input.projectFolder,
        codexHome: params.codexHome,
        modelProviderName: actualModelProvider,
        client,
        gateway: params.gateway,
        knownSensitiveValues: params.knownSensitiveValues,
        modelId: reportedModelId,
        reasoningEffort: reportedEffort,
        permissionMode: permissionCheck.appliedMode,
        interactionMode: params.input.interactionMode === 'plan' ? 'plan' : 'default',
        activeTurn: null,
        closing: false,
        disconnected: false,
      }
      attachSession(sessionObj)
      knownThreadProviders.set(threadId, actualModelProvider)
      sessions.set(threadId, sessionObj)

      return {
        client,
        openReply,
        threadId,
        resumed: isResume,
        actualModelProvider,
      }
    } catch (error) {
      await stopClientWithGrace(client, 200).catch(() => undefined)
      throw error
    }
  }

  async function openOrResumeSession(
    input: NativeChatAdapterOpenOrResumeSessionInput,
  ): Promise<NativeChatSessionHandle> {
    if (!isSupportedPermissionMode(input.permissionMode)) {
      throw new NativeChatAdapterError(
        'PERMISSION_MODE_UNSUPPORTED',
        NATIVE_CHAT_GUARD_MESSAGES.unsupportedPermissionMode,
        { retryable: false },
      )
    }

    const homeCtx = resolveCodexLaunchHome({
      isPackaged: options.isPackaged,
      env: options.env,
      userHome: options.userHome,
    })
    const command = await resolveCodexExecutableOrThrow()
    const knownSensitiveValues = new Set<string>()

    const gateway = await startCodexLoopbackGateway({
      resolveUpstream: async () => {
        const target = await options.resolveUpstream()
        if (target.apiKey) knownSensitiveValues.add(target.apiKey)
        return target
      },
      allowLoopbackUpstream: options.allowLoopbackUpstream,
      requestTimeoutMs: options.gatewayRequestTimeoutMs ?? DEFAULT_GATEWAY_TIMEOUT_MS,
    })

    const childEnv = buildCodexLaunchEnv({
      baseEnv: homeCtx.codexEnv,
      codexHome: homeCtx.codexHome,
      loopbackToken: gateway.token,
      platform,
    })

    const requestedThreadId = readNonEmptyString(input.nativeSessionId)
    const initialProviderName =
      (requestedThreadId ? knownThreadProviders.get(requestedThreadId) : undefined)
      ?? detectCodexModelProviderFromConfig(homeCtx.codexHome)
      ?? DEFAULT_CODEX_MODEL_PROVIDER

    try {
      const opened = await spawnAndOpenThread({
        input,
        codexHome: homeCtx.codexHome,
        childEnv,
        command,
        gateway,
        modelProviderName: initialProviderName,
        knownSensitiveValues,
      })

      const session = sessions.get(opened.threadId)!
      return {
        nativeSessionId: opened.threadId,
        resumed: opened.resumed,
        projectFolder: session.projectFolder,
        modelId: session.modelId,
        reasoningEffort: session.reasoningEffort,
        permissionMode: session.permissionMode,
        interactionMode: session.interactionMode,
      }
    } catch (error) {
      await gateway.close().catch(() => undefined)
      if (error instanceof NativeChatAdapterError) throw error
      if (isToolNotInstalledError(error)) {
        throw new NativeChatAdapterError('TOOL_NOT_INSTALLED', NATIVE_CHAT_CUSTOMER_MESSAGES.TOOL_NOT_INSTALLED, {
          retryable: false,
          actionHint: 'install-tool',
        })
      }
      throw new NativeChatAdapterError(
        toSafeNormalizedError(error, undefined, 'PROVIDER_RESPONSE_FAILED').code,
        redactStringForContext(
          error instanceof Error ? error.message : String(error),
        ) || NATIVE_CHAT_CUSTOMER_MESSAGES.PROVIDER_RESPONSE_FAILED,
        { retryable: false },
      )
    }
  }

  async function sendMessage(
    input: NativeChatAdapterSendMessageInput,
  ): Promise<NativeChatAdapterSendMessageResult> {
    const session = sessions.get(input.nativeSessionId)
    if (!session || session.closing || session.disconnected || !session.client.running) {
      throw new NativeChatAdapterError('CONVERSATION_NOT_FOUND', NATIVE_CHAT_CUSTOMER_MESSAGES.CONVERSATION_NOT_FOUND)
    }
    if (!isSupportedPermissionMode(input.permissionMode)) {
      throw new NativeChatAdapterError('PERMISSION_MODE_UNSUPPORTED', NATIVE_CHAT_GUARD_MESSAGES.unsupportedPermissionMode)
    }
    if (session.activeTurn && !session.activeTurn.settled) {
      throw new NativeChatAdapterError('TURN_ALREADY_RUNNING', NATIVE_CHAT_CUSTOMER_MESSAGES.TURN_ALREADY_RUNNING)
    }

    session.gateway.resetObservedTurnState()

    const effectiveModelId = input.modelId !== undefined ? input.modelId : session.modelId
    const effectiveEffort = input.reasoningEffort !== undefined ? input.reasoningEffort : session.reasoningEffort
    const effectiveInteractionMode: ChatInteractionMode =
      input.interactionMode === 'plan'
        ? 'plan'
        : input.interactionMode === 'default'
          ? 'default'
          : session.interactionMode
    const effectivePermissionMode = input.permissionMode

    const turnState = createTurnState(
      input.requestId,
      input.turnId ?? null,
      effectiveModelId ?? null,
      effectivePermissionMode,
      effectiveInteractionMode,
    )
    session.activeTurn = turnState

    const collaborationMode: Record<string, unknown> = {
      mode: effectiveInteractionMode,
      settings: {
        ...(effectiveModelId ? { model: effectiveModelId } : {}),
        reasoning_effort: effectiveEffort ?? null,
        developer_instructions: null,
      },
    }

    try {
      const replyRaw = await session.client.request(
        'turn/start',
        {
          threadId: session.threadId,
          input: buildCodexTurnInputItems(input.text, input.attachments),
          approvalPolicy: toCodexApprovalPolicy(effectivePermissionMode),
          approvalsReviewer: 'user',
          sandboxPolicy: toCodexTurnSandboxPolicy(effectivePermissionMode, session.projectFolder),
          ...(effectiveModelId ? { model: effectiveModelId } : {}),
          ...(effectiveEffort ? { effort: effectiveEffort } : {}),
          collaborationMode,
        },
        { timeoutMs: input.timeoutMs ?? requestTimeoutMs, signal: input.signal },
      )

      const replyRec = isRecord(replyRaw) ? replyRaw : {}
      const replyTurnObj = isRecord(replyRec.turn) ? replyRec.turn : undefined
      const resolvedTurnId =
        readNonEmptyString(replyTurnObj?.id)
        ?? readNonEmptyString(replyRec.turnId)
        ?? turnState.turnId
        ?? randomUUID()
      turnState.turnId = resolvedTurnId

      session.modelId = effectiveModelId ?? null
      session.reasoningEffort = effectiveEffort ?? null
      session.permissionMode = effectivePermissionMode
      session.interactionMode = effectiveInteractionMode

      if (!turnState.startedEmitted) {
        const assessment = assessAppliedCodexPermission(
          effectivePermissionMode,
          session.projectFolder,
          replyTurnObj ?? replyRec,
          platform,
        )
        turnState.startedEmitted = true
        emitAdapterEvent({
          type: 'turn-started',
          nativeSessionId: session.nativeSessionId,
          turnId: resolvedTurnId,
          requestId: input.requestId,
          modelId: effectiveModelId ?? null,
          permissionMode: assessment.appliedMode,
          interactionMode: effectiveInteractionMode,
        }, session)
      }

      return {
        requestId: input.requestId,
        nativeSessionId: session.nativeSessionId,
        turnId: resolvedTurnId,
        accepted: true,
      }
    } catch (error) {
      clearStreamBuffers(turnState.streamBuffers)
      if (session.activeTurn === turnState) {
        session.activeTurn = null
      }
      turnState.settled = true
      turnState.resolveSettle()
      const normalized = toSafeNormalizedError(error, session, 'PROVIDER_RESPONSE_FAILED')
      throw new NativeChatAdapterError(normalized.code, normalized.customerMessage, {
        retryable: normalized.retryable,
      })
    }
  }

  async function stopTurn(input: NativeChatStopTurnInput): Promise<NativeChatStopTurnResult> {
    const session = sessions.get(input.nativeSessionId)
    if (!session || session.closing || session.disconnected || !session.client.running) {
      return {
        nativeSessionId: input.nativeSessionId,
        stoppedTurnId: input.turnId ?? null,
        abortedUpstream: false,
        stopped: false,
      }
    }

    const turn = session.activeTurn
    const stoppedTurnId = turn?.turnId ?? input.turnId ?? null
    if (turn) {
      turn.stopped = true
      clearStreamBuffers(turn.streamBuffers)
      for (const pending of [...turn.pendingApprovals.values()]) {
        declinePendingApprovalSync(pending)
      }
      turn.pendingApprovals.clear()
    }

    session.gateway.abortActiveRequests()

    const totalBudget = (input.timeoutMs ?? stopTimeoutMs) + 250
    const interruptTimeoutMs = Math.max(50, Math.floor(totalBudget * 0.6))
    let interruptOk = true
    try {
      await session.client.request(
        'turn/interrupt',
        {
          threadId: session.threadId,
          ...(stoppedTurnId ? { turnId: stoppedTurnId } : {}),
        },
        { timeoutMs: interruptTimeoutMs },
      )
    } catch {
      interruptOk = false
    }

    if (!interruptOk) {
      return {
        nativeSessionId: session.nativeSessionId,
        stoppedTurnId,
        abortedUpstream: false,
        stopped: false,
        timedOut: true,
      }
    }

    if (!turn || turn.settled) {
      if (session.activeTurn === turn) session.activeTurn = null
      return {
        nativeSessionId: session.nativeSessionId,
        stoppedTurnId,
        abortedUpstream: true,
        stopped: true,
      }
    }

    const waitRemainingMs = Math.max(50, totalBudget - interruptTimeoutMs)
    const settledInTime = await Promise.race([
      turn.settleWaiter.then(() => true),
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), waitRemainingMs)
        timer.unref?.()
      }),
    ])

    if (!settledInTime) {
      return {
        nativeSessionId: session.nativeSessionId,
        stoppedTurnId,
        abortedUpstream: false,
        stopped: false,
        timedOut: true,
      }
    }

    if (session.activeTurn === turn) session.activeTurn = null
    return {
      nativeSessionId: session.nativeSessionId,
      stoppedTurnId,
      abortedUpstream: true,
      stopped: true,
    }
  }

  async function respondApproval(input: NativeChatRespondApprovalInput): Promise<NativeChatRespondApprovalResult> {
    if (input.decision !== 'allow-once' && input.decision !== 'deny') {
      throw new NativeChatAdapterError('PERMISSION_MODE_UNSUPPORTED', NATIVE_CHAT_GUARD_MESSAGES.allowAlwaysUnsupported)
    }
    const session = sessions.get(input.nativeSessionId)
    const turn = session?.activeTurn
    if (!session || session.closing || session.disconnected || !turn || turn.settled) {
      throw new NativeChatAdapterError('INTERACTIVE_REQUEST_EXPIRED', NATIVE_CHAT_CUSTOMER_MESSAGES.INTERACTIVE_REQUEST_EXPIRED)
    }
    const pending = turn.pendingApprovals.get(input.approvalId)
    if (!pending) {
      throw new NativeChatAdapterError('INTERACTIVE_REQUEST_EXPIRED', NATIVE_CHAT_CUSTOMER_MESSAGES.INTERACTIVE_REQUEST_EXPIRED)
    }
    turn.pendingApprovals.delete(input.approvalId)

    let wireReply: unknown
    if (input.decision === 'deny') {
      wireReply = declineMethodDefault(pending.method)
    } else {
      switch (pending.method) {
        case 'item/commandExecution/requestApproval':
        case 'item/fileChange/requestApproval':
          wireReply = { decision: 'accept' }
          break
        case 'execCommandApproval':
        case 'applyPatchApproval':
          wireReply = { decision: 'approved' }
          break
        case 'item/permissions/requestApproval': {
          const requested = isRecord(pending.params) ? readTurnRequestedPermissions(pending.params.permissions) : null
          wireReply = {
            permissions: buildGrantedTurnPermissions(requested),
            scope: 'turn',
          }
          break
        }
        case 'mcpServer/elicitation/request':
          wireReply = { action: 'accept', content: null, _meta: null }
          break
        case 'item/tool/requestUserInput':
          wireReply = { answers: buildSingleUseUserInputAnswers(pending.params) }
          break
        default:
          throw new NativeChatAdapterError('PERMISSION_MODE_UNSUPPORTED', NATIVE_CHAT_GUARD_MESSAGES.disallowedApprovalDecision)
      }
    }

    pending.resolve(wireReply)
    return {
      approvalId: input.approvalId,
      decision: input.decision,
      accepted: true,
    }
  }

  async function closeSingleSession(
    session: ActiveCodexSession,
    graceMs: number,
    isAccountSwitch: boolean,
  ): Promise<{ readonly closed: boolean; readonly forced: boolean; readonly timedOut: boolean }> {
    session.closing = true
    const turn = session.activeTurn
    if (turn) {
      turn.stopped = true
      clearStreamBuffers(turn.streamBuffers)
      for (const pending of [...turn.pendingApprovals.values()]) {
        declinePendingApprovalSync(pending)
      }
      turn.pendingApprovals.clear()
      turn.settled = true
      turn.resolveSettle()
      session.activeTurn = null
    }

    session.gateway.abortActiveRequests()
    await session.gateway.close().catch(() => undefined)

    if (isAccountSwitch) {
      await session.client.stop().catch(() => undefined)
      const exited = await Promise.race([
        session.client.whenExited().then(() => true),
        new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), graceMs)
          timer.unref?.()
        }),
      ])
      if (!exited) {
        await session.client.forceKill().catch(() => undefined)
        if (sessions.get(session.nativeSessionId) === session) {
          sessions.delete(session.nativeSessionId)
        }
        return { closed: !session.client.running, forced: true, timedOut: false }
      }
      if (sessions.get(session.nativeSessionId) === session) {
        sessions.delete(session.nativeSessionId)
      }
      return { closed: true, forced: false, timedOut: false }
    }

    await session.client.stop().catch(() => undefined)
    const exited = await Promise.race([
      session.client.whenExited().then(() => true),
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), graceMs)
        timer.unref?.()
      }),
    ])
    if (!exited) {
      return { closed: false, forced: false, timedOut: true }
    }
    if (sessions.get(session.nativeSessionId) === session) {
      sessions.delete(session.nativeSessionId)
    }
    return { closed: true, forced: false, timedOut: false }
  }

  async function forceTerminateSingleSession(session: ActiveCodexSession): Promise<void> {
    session.closing = true
    const turn = session.activeTurn
    if (turn) {
      turn.stopped = true
      clearStreamBuffers(turn.streamBuffers)
      for (const pending of [...turn.pendingApprovals.values()]) {
        declinePendingApprovalSync(pending)
      }
      turn.pendingApprovals.clear()
      turn.settled = true
      turn.resolveSettle()
      session.activeTurn = null
    }
    session.gateway.abortActiveRequests()
    await Promise.allSettled([
      session.gateway.close(),
      session.client.forceKill(),
    ])
    if (sessions.get(session.nativeSessionId) === session) {
      sessions.delete(session.nativeSessionId)
    }
  }

  async function close(closeOptions?: NativeChatCloseOptions): Promise<NativeChatCloseResult> {
    const isAccountSwitch = closeOptions?.reason === 'account-switched'
    const graceMs = closeOptions?.timeoutMs
      ? Math.max(20, Math.min(closeGraceMs, Math.floor(closeOptions.timeoutMs * 0.6)))
      : closeGraceMs

    if (closeOptions?.nativeSessionId) {
      const target = sessions.get(closeOptions.nativeSessionId)
      if (!target) {
        return { closed: true, forced: false, timedOut: false }
      }
      return await closeSingleSession(target, graceMs, isAccountSwitch)
    }

    const targets = [...sessions.values()]
    if (targets.length === 0) {
      return { closed: true, forced: false, timedOut: false }
    }
    const results = await Promise.all(targets.map((session) => closeSingleSession(session, graceMs, isAccountSwitch)))
    return {
      closed: results.every((r) => r.closed),
      forced: results.some((r) => r.forced),
      timedOut: results.some((r) => r.timedOut),
    }
  }

  async function forceTerminate(closeOptions?: NativeChatCloseOptions): Promise<void> {
    if (closeOptions?.nativeSessionId) {
      const target = sessions.get(closeOptions.nativeSessionId)
      if (target) {
        await forceTerminateSingleSession(target)
      }
      return
    }
    const targets = [...sessions.values()]
    await Promise.all(targets.map((session) => forceTerminateSingleSession(session)))
  }

  async function accountSwitched(closeOptions?: NativeChatCloseOptions): Promise<NativeChatCloseResult> {
    return await close({ ...closeOptions, reason: 'account-switched' })
  }

  function subscribe(listener: (event: NativeChatAdapterEvent) => void): UiUnsubscribe {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  return {
    providerId: 'codex',
    readOptions,
    openOrResumeSession,
    sendMessage,
    stopTurn,
    respondApproval,
    close,
    forceTerminate,
    accountSwitched,
    subscribe,
  }
}
