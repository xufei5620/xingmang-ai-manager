import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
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
import { ensureSafeDataDirectory } from '../../safe-local-data'
import type { ResolvedCliCommand } from '../../tool-installation'
import type { WindowsCliExecutionMode } from '../../windows-elevation'
import {
  isSupportedNativeChatImageMime,
  validateTrustedAttachmentLocalPath,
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
  type NativeChatStreamBuffers,
} from '../events'
import { readCodexFileChanges } from '../history/codex'
import { createLoopbackTurnGate, type LoopbackTurnGate } from '../loopback-turn-gate'
import { formatNativeChatEffortLabel, normalizeNativeChatTokenUsage } from '../options'
import { addSkillLine, isPlainSkillName } from '../skill-names'
import {
  DEFAULT_UNCONSTRAINED_READ_WARNING,
  classifyChatRequestFailure,
  NATIVE_CHAT_CUSTOMER_MESSAGES,
  NATIVE_CHAT_GUARD_MESSAGES,
  NATIVE_CHAT_QUESTION_LIMITS,
  NativeChatAdapterError,
  classifyChatQuotaError,
  describeChatQuota,
  mapErrorToNativeChatError,
  type ChatInteractionMode,
  type ChatInteractionModeSupport,
  type ChatMessageAttachmentInput,
  type ChatPermissionMode,
  type ChatQuestionItem,
  type ChatQuestionOption,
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
  DEFAULT_CODEX_MODEL_PROVIDER,
  buildCodexLaunchEnv,
  buildCodexLaunchPrefixArgs,
  detectCodexModelProviderFromConfig,
  isReservedCodexModelProvider,
  resolveCodexCliCommand,
  resolveCodexLaunchHome,
} from './launch-config'
import { hasStandingCodexApprovals } from './standing-approvals'
import {
  redactUnknownValue,
  startCodexLoopbackGateway,
  type CodexLoopbackGateway,
  type CodexLoopbackUpstreamError,
  type CodexLoopbackUpstreamTarget,
} from './loopback-gateway'

// Loading the program alone took 8 seconds on a slow Mac (1.0 full machine test), so
// 15 seconds left Codex unavailable there for good. Same limit as opening a conversation.
const DEFAULT_INIT_TIMEOUT_MS = 60_000
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_STOP_TIMEOUT_MS = 5_000
const DEFAULT_CLOSE_GRACE_MS = 1_000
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

// PowerShell 5.1 can silently replace Chinese characters with question marks.
// Keep this in application context so resumed threads get it too, without
// replacing custom instructions or changing the message shown in history.
const windowsTextFileContext = {
  xingmang_windows_text_files: {
    kind: 'application',
    value: [
      'On Windows prefer apply_patch for UTF-8 text. Preserve existing encodings and respect any requested encoding.',
      'For new text files default to UTF-8. In PowerShell use explicit encoding (e.g. Set-Content -Encoding UTF8) and avoid > or >>.',
      'Read back non-ASCII text with the intended encoding and compare it with the original before reporting success.',
    ].join(' '),
  },
} as const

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
    writeScopeDescription: '对应 approvalPolicy="on-request" + workspace-write（writableRoots 仅限当前项目目录，系统临时目录可写，networkAccess=false；曾在 Codex 里点过「总是允许」的命令不再询问）：越界写入、联网及高风险执行先经单次确认；Windows 上的沙箱约束较弱，不保证每次联网都先问',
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
  readonly getQuotaContext?: () => NativeChatQuotaContext
  readonly resolveCommand?: () => Promise<ResolvedCliCommand>
  readonly env?: NodeJS.ProcessEnv
  readonly userHome?: string
  readonly isPackaged?: boolean
  readonly platform?: NodeJS.Platform
  /** With `trusted-only` this app may be elevated: nothing inherited may steer the child (I2). */
  readonly windowsExecutionMode?: WindowsCliExecutionMode
  readonly spawnProcess?: SpawnAppServerProcess
  readonly resolveWindowsSystemExecutable?: (fileName: string) => string
  readonly detachedProcessGroup?: boolean
  readonly getSensitiveValues?: () => readonly string[]
  readonly clientVersion?: string
  readonly allowLoopbackUpstream?: boolean
  readonly requestTimeoutMs?: number
  readonly initTimeoutMs?: number
  onTiming?: (step: 'find' | 'launch' | 'models', milliseconds: number) => void
  readonly stopTimeoutMs?: number
  readonly closeGraceMs?: number
  readonly maxLineBytes?: number
  readonly gatewayConnectTimeoutMs?: number
  readonly gatewayIdleTimeoutMs?: number
  readonly gatewayRequestTimeoutMs?: number
  readonly resolveAttachment?: NativeChatAttachmentResolver
  /**
   * `ask` normally lets Codex write inside the project without a question.
   * This keeps the sandbox read-only, so that every single write is asked for,
   * and on Windows every command as well.
   */
  readonly askBeforeEveryWrite?: boolean
  readonly workspaceNotice?: string
  /** What the customer already has of the last answer. Codex itself records only finished ones. */
  readonly unfinishedAnswer?: string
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

interface PendingCodexQuestion {
  readonly questionId: string
  readonly rpcId: string | number
  readonly questions: readonly ChatQuestionItem[]
  readonly resolve: (value: unknown) => void
}

interface ActiveCodexTurn {
  readonly requestId: string
  turnId: string | null
  readonly modelId: string | null
  readonly expectedPermissionMode: ChatPermissionMode
  readonly interactionMode: ChatInteractionMode
  permissionVerified: boolean
  permissionMismatch: boolean
  startedEmitted: boolean
  streamedAgentDelta: boolean
  /** The message that is being said. */
  agentMessageId: string | null
  /** What that message streamed, exactly as the tool sent it. */
  agentMessageText: string
  /** Every word of the last message was already handed over while it was written. */
  finalAnswerStreamed: boolean
  accumulatedText: string
  finalAnswer: string | null
  lastError: unknown
  lastProtocolUsage: NativeChatTokenUsage | undefined
  stopped: boolean
  settled: boolean
  readonly streamBuffers: NativeChatStreamBuffers
  readonly pendingApprovals: Map<string, PendingCodexApproval>
  readonly pendingQuestions: Map<string, PendingCodexQuestion>
  /** Files and kinds of change by step. The request to approve a step does not repeat them. */
  readonly fileChanges: Map<string, unknown>
  readonly subagents: Map<string, { number?: number; turnId?: string }>
  nextSubagentNumber: number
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
  readonly turnGate: LoopbackTurnGate
  readonly subagentThreads: Map<string, string | null>
  readonly knownSensitiveValues: Set<string>
  modelId: string | null
  reasoningEffort: string | null
  permissionMode: ChatPermissionMode
  verifiedPermissionMode: ChatPermissionMode | null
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

function isSupportedPermissionMode(mode: unknown): mode is 'ask' | 'full-access' {
  return mode === 'ask' || mode === 'full-access'
}

function stripWindowsExtendedPrefix(rawPath: string): string {
  if (/^\\\\\?\\UNC\\/i.test(rawPath)) {
    return `\\\\${rawPath.slice(8)}`
  }
  if (/^\\\\\?\\[a-zA-Z]:/.test(rawPath)) {
    return rawPath.slice(4)
  }
  return rawPath
}

function normalizeFolderForCompare(folderPath: string, platform: NodeJS.Platform): string {
  const trimmed = folderPath.trim()
  const cleaned = platform === 'win32' ? stripWindowsExtendedPrefix(trimmed) : trimmed
  let resolved = cleaned
  if (platform === process.platform) {
    try {
      const real = fs.realpathSync.native(cleaned)
      resolved = platform === 'win32' ? stripWindowsExtendedPrefix(real) : real
    } catch {
      resolved = platform === 'win32' ? path.win32.resolve(cleaned) : path.posix.resolve(cleaned)
    }
  } else {
    resolved = platform === 'win32' ? path.win32.resolve(cleaned) : path.posix.resolve(cleaned)
  }
  if (platform === 'win32') {
    const winResolved = path.win32.resolve(resolved)
    const root = path.win32.parse(winResolved).root
    const stripped = winResolved.length > root.length ? winResolved.replace(/[\\/]+$/, '') : winResolved
    return stripped.toLowerCase()
  }
  let posixResolved = path.posix.resolve(resolved)
  if (platform === 'darwin') {
    if (posixResolved === '/private/var' || posixResolved.startsWith('/private/var/')) {
      posixResolved = posixResolved.slice('/private'.length)
    } else if (posixResolved === '/private/tmp' || posixResolved.startsWith('/private/tmp/')) {
      posixResolved = posixResolved.slice('/private'.length)
    }
  }
  return posixResolved === '/' ? '/' : posixResolved.replace(/\/+$/, '')
}

function sameWorkspaceFolder(left: string, right: string, platform: NodeJS.Platform): boolean {
  if (!left.trim() || !right.trim()) return false
  return normalizeFolderForCompare(left, platform) === normalizeFolderForCompare(right, platform)
}

function isWithinOrSameWorkspaceFolder(candidate: string, workspace: string, platform: NodeJS.Platform): boolean {
  if (!candidate.trim() || !workspace.trim()) return false
  const normCandidate = normalizeFolderForCompare(candidate, platform)
  const normWorkspace = normalizeFolderForCompare(workspace, platform)
  if (normCandidate === normWorkspace) return true
  const sep = platform === 'win32' ? '\\' : '/'
  const prefix = normWorkspace.endsWith(sep) ? normWorkspace : `${normWorkspace}${sep}`
  return normCandidate.startsWith(prefix)
}

function isToolNotInstalledError(error: unknown): boolean {
  if (error instanceof NativeChatAdapterError && error.code === 'TOOL_NOT_INSTALLED') return true
  const code = isRecord(error) && typeof error.code === 'string' ? error.code : ''
  if (code === 'ENOENT') return true
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /enoent|not installed|未检测到|找不到.*codex|未安装|无法找到.*codex|缺少运行文件/i.test(message)
}

function isActiveWriterError(error: unknown, threadId: string): error is AppServerRequestError {
  if (!(error instanceof AppServerRequestError) || error.code !== -32600) return false
  const match = /\bthread\s+(\S+)\s+already has an active writer\b/i.exec(error.message)
  return match?.[1]?.toLowerCase() === threadId.toLowerCase()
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
    'features.goals': false,
    'features.memories': false,
    'sandbox_workspace_write.network_access': false,
    'sandbox_workspace_write.writable_roots': [],
  }
}

/**
 * What of the customer's own settings could act without a question. A hook can
 * answer for them, a connector tool may call itself harmless, and a command
 * that keeps running takes further input under the first approval. The
 * connectors are only known by name after Codex has put its settings together.
 */
async function buildAskEveryWriteOverrides(
  client: CodexAppServerClient, cwd: string, request: { readonly timeoutMs: number; readonly signal?: AbortSignal },
): Promise<Record<string, unknown>> {
  const reply = await client.request('config/read', { includeLayers: false, cwd }, request)
  if (!isRecord(reply) || !isRecord(reply.config)) {
    throw new NativeChatAdapterError('PROVIDER_RESPONSE_FAILED', 'Codex did not report its settings')
  }
  const servers = isRecord(reply.config.mcp_servers) ? Object.keys(reply.config.mcp_servers) : []
  return {
    'features.hooks': false,
    // A helper cannot ask the customer. All its writes would be refused in their name.
    'agents.enabled': false,
    // Codex reports input to a running command only after it has arrived, and
    // without its sandbox it does not ask first. So nothing runs with a
    // terminal, and then there is nothing that takes input.
    'features.unified_exec_tty': false,
    'features.write_stdin_approval': true,
    'features.skill_mcp_dependency_install': false,
    ...(servers.length ? { mcp_servers: Object.fromEntries(servers.map(name => [name, { enabled: false }])) } : {}),
  }
}

/**
 * `on-request` leaves whatever fits into the sandbox unasked. On Linux and
 * macOS a closed sandbox lets a command do nothing but read. The one on Windows
 * promises less, so there every single command has to be asked for.
 */
export function toCodexApprovalPolicy(
  mode: 'ask' | 'full-access', askBeforeEveryWrite: boolean, platform: NodeJS.Platform,
): 'on-request' | 'untrusted' | 'never' {
  if (mode === 'full-access') return 'never'
  return askBeforeEveryWrite && platform === 'win32' ? 'untrusted' : 'on-request'
}

function toCodexThreadSandbox(
  mode: 'ask' | 'full-access', readOnly: boolean,
): 'read-only' | 'workspace-write' | 'danger-full-access' {
  if (readOnly) return 'read-only'
  return mode === 'full-access' ? 'danger-full-access' : 'workspace-write'
}

function toCodexTurnSandboxPolicy(
  mode: 'ask' | 'full-access', projectFolder: string, readOnly: boolean,
): Record<string, unknown> {
  if (readOnly) return { type: 'readOnly', networkAccess: false }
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

function normalizeSandboxType(raw: unknown): string | null {
  const str = readNonEmptyString(raw)
  if (!str) return null
  const compact = str.toLowerCase().replace(/[-_]/g, '')
  if (compact === 'workspacewrite') return 'workspaceWrite'
  if (compact === 'readonly') return 'readOnly'
  if (compact === 'dangerfullaccess') return 'dangerFullAccess'
  if (compact === 'externalsandbox') return 'externalSandbox'
  return str
}

/**
 * 严格 fail-closed 核验 Codex 回报的实际审批策略与沙箱配置是否匹配期望档位：
 * 缺字段、非对象或任意越界配置（例如 ask 下缺少 approvalsReviewer/networkAccess/writableRoots 确认）一律判失败；
 * Windows 无沙箱下真实 Codex 在 thread/start 可能收紧回报 readOnly (networkAccess: false)，因严格窄于 workspaceWrite 而放行。
 */
export function assessAppliedCodexPermission(
  expectedMode: 'ask' | 'full-access',
  projectFolder: string,
  reported: unknown,
  platform: NodeJS.Platform = process.platform,
  requireReadOnly = false,
): { readonly ok: true; readonly appliedMode: 'ask' | 'full-access' } | { readonly ok: false; readonly appliedMode: 'ask' | 'full-access' } {
  const failResult: { readonly ok: false; readonly appliedMode: 'ask' | 'full-access' } = {
    ok: false,
    appliedMode: expectedMode === 'ask' ? 'full-access' : 'ask',
  }
  if (!isRecord(reported)) {
    return failResult
  }

  const settingsRec = isRecord(reported.threadSettings)
    ? reported.threadSettings
    : isRecord(reported.thread_settings)
      ? reported.thread_settings
      : undefined
  const threadRec = isRecord(reported.thread) ? reported.thread : undefined
  const sources: readonly (Record<string, unknown> | undefined)[] = [reported, settingsRec, threadRec]

  const pickString = (...keys: readonly string[]): string | null => {
    for (const src of sources) {
      if (!src) continue
      for (const key of keys) {
        const val = readNonEmptyString(src[key])
        if (val) return val
      }
    }
    return null
  }
  const pickSandboxValue = (): unknown => {
    for (const src of sources) {
      if (!src) continue
      for (const key of ['sandboxPolicy', 'sandbox_policy', 'sandbox'] as const) {
        if (src[key] !== undefined) return src[key]
      }
    }
    return undefined
  }

  const approvalPolicy = pickString('approvalPolicy', 'approval_policy')
  const approvalsReviewer = pickString('approvalsReviewer', 'approvals_reviewer')
  const rawSandbox = pickSandboxValue()
  const sandboxObj = isRecord(rawSandbox) ? rawSandbox : undefined
  const sandboxType = sandboxObj
    ? normalizeSandboxType(sandboxObj.type ?? sandboxObj.mode)
    : normalizeSandboxType(rawSandbox)

  if (expectedMode === 'ask') {
    if (approvalPolicy !== toCodexApprovalPolicy('ask', requireReadOnly, platform)) return failResult
    if (approvalsReviewer !== 'user') return failResult
    if (!sandboxObj || !sandboxType) return failResult
    const networkAccess =
      sandboxObj.networkAccess !== undefined
        ? sandboxObj.networkAccess
        : sandboxObj.network_access
    if (networkAccess !== false) return failResult
    const rawRoots =
      sandboxObj.writableRoots !== undefined
        ? sandboxObj.writableRoots
        : sandboxObj.writable_roots
    if (sandboxType === 'readOnly') {
      if (rawRoots !== undefined && (!Array.isArray(rawRoots) || rawRoots.length > 0)) {
        return failResult
      }
      return { ok: true, appliedMode: 'ask' }
    }
    if (requireReadOnly || sandboxType !== 'workspaceWrite') return failResult
    if (!Array.isArray(rawRoots)) return failResult
    const hasOutOfWorkspaceRoot = rawRoots.some(
      (entry) => typeof entry !== 'string' || !isWithinOrSameWorkspaceFolder(entry, projectFolder, platform),
    )
    if (hasOutOfWorkspaceRoot) return failResult
    return { ok: true, appliedMode: 'ask' }
  }

  // expectedMode === 'full-access'
  if (requireReadOnly) return failResult
  if (approvalPolicy !== 'never') return failResult
  if (sandboxType !== 'dangerFullAccess') return failResult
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
      displayName: formatNativeChatEffortLabel(effortId),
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

function describeGatewayFailure(
  err: CodexLoopbackUpstreamError,
  context?: NativeChatQuotaContext,
): Pick<NativeChatNormalizedError, 'code' | 'customerMessage'> {
  if (err.statusCode === 408 || err.code === 'NETWORK_ERROR') {
    return { code: 'NETWORK_ERROR', customerMessage: NATIVE_CHAT_CUSTOMER_MESSAGES.NETWORK_ERROR }
  }
  // Only the original envelope distinguishes the historical site's billing_error from a forwarded message.
  const status = err.inStream ? 200 : err.statusCode
  const quota = classifyChatQuotaError(status, err.errorObject, err.message, err.answerStarted ? undefined : context)
  if (quota) return describeChatQuota(quota, err.message, context)
  const rejection = classifyChatRequestFailure(status, err.message)
  if (rejection) return rejection
  const code = err.statusCode === 429 || err.statusCode >= 500 ? 'PROVIDER_UNAVAILABLE' : 'PROVIDER_RESPONSE_FAILED'
  return { code, customerMessage: NATIVE_CHAT_CUSTOMER_MESSAGES[code] }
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

function readSkillNames(skillIds: readonly string[] | undefined): readonly string[] {
  if (skillIds === undefined) return []
  if (!Array.isArray(skillIds) || !skillIds.every(isPlainSkillName)) {
    throw new NativeChatAdapterError('INVALID_INPUT', NATIVE_CHAT_CUSTOMER_MESSAGES.INVALID_INPUT, { retryable: false })
  }
  return [...new Set(skillIds)]
}

/** Stopped by the customer while nothing had left yet. The words are not an answer that broke off. */
function stoppedBeforeSending(): NativeChatAdapterError {
  return new NativeChatAdapterError('TURN_NOT_RUNNING', NATIVE_CHAT_GUARD_MESSAGES.stoppedBeforeUpstream, { retryable: false })
}

function skillUnavailable(customerMessage?: string): NativeChatAdapterError {
  return new NativeChatAdapterError('SKILL_UNAVAILABLE', NATIVE_CHAT_CUSTOMER_MESSAGES.SKILL_UNAVAILABLE, { ...(customerMessage ? { customerMessage } : {}), retryable: false })
}

/**
 * Right before the message leaves, Codex itself says where the skills are. One
 * that was removed, renamed or turned off since it was chosen would otherwise
 * just be ignored, and the customer pays for an answer without it. The place
 * only ever comes from Codex, never from the message.
 */
async function buildCodexSkillItems(
  client: CodexAppServerClient, cwd: string, names: readonly string[], request: { readonly timeoutMs: number; readonly signal?: AbortSignal },
): Promise<Array<Record<string, unknown>>> {
  if (names.length === 0) return []
  let reply: unknown
  try {
    reply = await client.request('skills/list', { cwds: [cwd], forceReload: true }, request)
  } catch (error) {
    if (request.signal?.aborted) throw stoppedBeforeSending()
    throw skillUnavailable('没有读到 Codex 的技能，这条消息没有发出去。请重试，或更新 Codex。')
  }
  const listed = isRecord(reply) && Array.isArray(reply.data) ? reply.data.flatMap((entry) => (isRecord(entry) && Array.isArray(entry.skills) ? entry.skills : [])) : []
  return names.map((name) => {
    // The customer chose one of their own. One of the same name that came with the folder is somebody else's.
    const found = listed.find((skill) => isRecord(skill) && skill.name === name && skill.scope === 'user' && skill.enabled !== false && readNonEmptyString(skill.path))
    if (!found) throw skillUnavailable()
    return { type: 'skill', name, path: found.path }
  })
}

async function buildCodexTurnInputItems(
  text: string,
  skillItems: ReadonlyArray<Record<string, unknown>>,
  attachments: readonly ChatMessageAttachmentInput[] | undefined,
  resolveAttachment?: NativeChatAttachmentResolver,
): Promise<Array<Record<string, unknown>>> {
  const items: Array<Record<string, unknown>> = [{ type: 'text', text, text_elements: [] }, ...skillItems]
  if (attachments === undefined || attachments.length === 0) return items
  if (!Array.isArray(attachments) || typeof resolveAttachment !== 'function') {
    throw new NativeChatAdapterError(
      'ATTACHMENT_NOT_FOUND',
      NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_NOT_FOUND,
      { retryable: false },
    )
  }

  for (const attachment of attachments) {
    const attachmentId = readNonEmptyString(attachment?.attachmentId)
    if (!attachmentId) {
      throw new NativeChatAdapterError(
        'ATTACHMENT_NOT_FOUND',
        NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_NOT_FOUND,
        { retryable: false },
      )
    }
    const resolved = await resolveAttachment({
      attachmentId,
      name: readNonEmptyString(attachment.name) ?? 'attachment',
      kind: attachment.kind,
      ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
      sizeBytes: typeof attachment.sizeBytes === 'number' ? attachment.sizeBytes : 0,
    })
    if (!resolved) {
      throw new NativeChatAdapterError(
        'ATTACHMENT_NOT_FOUND',
        NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_NOT_FOUND,
        { retryable: false },
      )
    }
    if (resolved.kind === 'image') {
      const trustedPath = validateTrustedAttachmentLocalPath(resolved.localPath)
      if (trustedPath) {
        items.push({ type: 'localImage', path: trustedPath })
        continue
      }
      const trustedUrl = validateTrustedImageDataUrl(resolved.dataUrl)
      if (trustedUrl) {
        items.push({ type: 'image', url: trustedUrl })
        continue
      }
      if (
        Buffer.isBuffer(resolved.bytes)
        && resolved.bytes.byteLength > 0
        && isSupportedNativeChatImageMime(resolved.mimeType)
      ) {
        items.push({
          type: 'image',
          url: `data:${resolved.mimeType};base64,${resolved.bytes.toString('base64')}`,
        })
        continue
      }
      throw new NativeChatAdapterError(
        'ATTACHMENT_NOT_FOUND',
        NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_NOT_FOUND,
        { retryable: false },
      )
    }
    if (resolved.kind === 'text' || resolved.kind === 'file') {
      if (typeof resolved.text === 'string' && resolved.text.trim().length > 0) {
        const displayName = readNonEmptyString(attachment.name) ?? 'file'
        items.push({
          type: 'text',
          text: `\n[${displayName}]\n${resolved.text}`,
          text_elements: [],
        })
        continue
      }
      throw new NativeChatAdapterError(
        'UNSUPPORTED',
        NATIVE_CHAT_CUSTOMER_MESSAGES.UNSUPPORTED,
        { retryable: false },
      )
    }
    throw new NativeChatAdapterError(
      'UNSUPPORTED',
      NATIVE_CHAT_CUSTOMER_MESSAGES.UNSUPPORTED,
      { retryable: false },
    )
  }
  return items
}

function createTurnState(
  requestId: string,
  turnId: string | null,
  modelId: string | null,
  expectedPermissionMode: ChatPermissionMode,
  interactionMode: ChatInteractionMode,
  permissionVerified: boolean,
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
    permissionVerified,
    permissionMismatch: false,
    startedEmitted: false,
    streamedAgentDelta: false,
    agentMessageId: null,
    agentMessageText: '',
    finalAnswerStreamed: false,
    accumulatedText: '',
    finalAnswer: null,
    lastError: null,
    lastProtocolUsage: undefined,
    stopped: false,
    settled: false,
    streamBuffers: createStreamBuffers(),
    pendingApprovals: new Map(),
    fileChanges: new Map(),
    pendingQuestions: new Map(),
    subagents: new Map(),
    nextSubagentNumber: 1,
    settleWaiter,
    resolveSettle,
  }
}

/** Two threads may use the same number for an item. */
function helperItem(threadId: string, itemId: string): string {
  return JSON.stringify([threadId, itemId])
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
      default:
        pending.resolve({ decision: 'decline' })
    }
  } catch {
    // ignore
  }
}

function declinePendingQuestionSync(pending: PendingCodexQuestion): void {
  try {
    pending.resolve({ answers: {} })
  } catch {
    // ignore
  }
}

// The approval itself names no file, so it takes them from this step. The whole
// list goes on as it is: the service refuses any field that it does not know.
function readFileChangeTargets(item: Record<string, unknown>): unknown {
  // The released 0.177.4 adds the two times, though its own types do not list them.
  const known = ['id', 'type', 'status', 'changes', 'startedAtMs', 'completedAtMs']
  if (!Array.isArray(item.changes) || Object.keys(item).some((key) => !known.includes(key))) return null
  return item.changes
}

export function createCodexNativeChatAdapter(options: CodexNativeChatAdapterOptions): CodexNativeChatAdapter {
  const listeners = new Set<(event: NativeChatAdapterEvent) => void>()
  const sessions = new Map<string, ActiveCodexSession>()
  const knownThreadProviders = new Map<string, string>()

  const platform = options.platform ?? process.platform
  const trustedOnly = (options.windowsExecutionMode ?? 'trusted-only') === 'trusted-only'
  const askBeforeEveryWrite = options.askBeforeEveryWrite === true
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

  function emitAdapterEvent(event: NativeChatAdapterEvent, session?: ActiveCodexSession, fileItem?: Record<string, unknown>): void {
    const ctx = {
      getSensitiveValues: () => gatherSensitiveValues(session),
      userHome: resolveUserHomeForRedaction(),
      ...(session?.codexHome ? { codexHome: session.codexHome } : {}),
      logFailure: (evt: string, err: unknown) => {
        logEvent('error', evt, { reason: err instanceof Error ? err.name : 'unknown' })
      },
    }
    const buffers = session?.activeTurn?.streamBuffers ?? createStreamBuffers()
    if (event.type === 'action-started' || event.type === 'message-ended') {
      releaseStreamTails(buffers, event.nativeSessionId, event.turnId, event.requestId, dispatchListenerEvent)
    }
    const files = fileItem?.changes !== undefined ? readCodexFileChanges(fileItem) : undefined
    const sanitized = buildWhitelistedAdapterEvent(event, buffers, ctx, files)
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
    if (upstreamErr) return normalizeGatewayError(upstreamErr, session, true)
    return mapErrorToNativeChatError(error, {
      fallbackCode,
      quotaContext: options.getQuotaContext?.(),
      redact: (text) => redactStringForContext(text, session),
    })
  }

  function normalizeGatewayError(
    upstreamErr: CodexLoopbackUpstreamError,
    session: ActiveCodexSession | undefined,
    allowRetry: boolean,
  ): NativeChatNormalizedError {
    const quotaContext = options.getQuotaContext?.()
    const { code, customerMessage } = describeGatewayFailure(upstreamErr, quotaContext)
    return mapErrorToNativeChatError(
      new NativeChatAdapterError(code, customerMessage, {
        customerMessage,
        statusCode: upstreamErr.statusCode,
        kind: upstreamErr.kind ?? null,
        retryable: allowRetry && (code === 'NETWORK_ERROR' || code === 'PROVIDER_UNAVAILABLE' || code === 'PROVIDER_RESPONSE_FAILED'),
      }),
      { quotaContext, redact: (text) => redactStringForContext(text, session) },
    )
  }

  function sanitizeTurnFailureMessage(raw: unknown, session: ActiveCodexSession): NativeChatNormalizedError {
    const upstreamErr = session.gateway.getLastUpstreamError()
    if (upstreamErr) return normalizeGatewayError(upstreamErr, session, false)
    const quotaContext = options.getQuotaContext?.()
    const detail = isRecord(raw) ? (extractRelayErrorDetail(raw) || readNonEmptyString(raw.message) || '') : ''
    const status = isRecord(raw) ? raw.statusCode ?? raw.status : undefined
    // The CLI can supply any properties, including customerSafe. Only pass on a recognised code or redacted text.
    const quota = classifyChatQuotaError(
      typeof status === 'number' ? status : undefined,
      raw,
      typeof raw === 'string' ? raw : detail,
      quotaContext,
    )
    return mapErrorToNativeChatError(
      quota ? describeChatQuota(quota, typeof raw === 'string' ? raw : detail, quotaContext)
        : new Error(redactStringForContext(detail, session) || 'Codex turn failed'),
      {
        fallbackCode: 'PROVIDER_RESPONSE_FAILED',
        quotaContext,
        redact: (text) => redactStringForContext(text, session),
      },
    )
  }

  async function resolveCodexExecutableOrThrow(): Promise<ResolvedCliCommand> {
    try {
      return await resolveCodexCliCommand({
        env: options.env,
        platform,
        resolveCommand: options.resolveCommand,
      })
    } catch (error) {
      if (error instanceof NativeChatAdapterError && error.actionHint === 'install-tool') throw error
      if (isToolNotInstalledError(error)) {
        throw new NativeChatAdapterError('TOOL_NOT_INSTALLED', NATIVE_CHAT_CUSTOMER_MESSAGES.TOOL_NOT_INSTALLED, {
          retryable: false,
          actionHint: 'install-tool',
        })
      }
      throw new NativeChatAdapterError(
        'PROVIDER_UNAVAILABLE',
        redactStringForContext(error instanceof Error ? error.message : String(error)),
        { customerMessage: NATIVE_CHAT_CUSTOMER_MESSAGES.PROVIDER_UNAVAILABLE, retryable: false },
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

  // We name the directory explicitly, and then Codex exits at once if it is not
  // there yet. That is every customer who has never opened Codex on its own.
  function ensureCodexHome(codexHome: string): void {
    if (fs.existsSync(codexHome)) return
    ensureSafeDataDirectory(codexHome, 'Codex 配置目录')
  }

  // Reads on their way. Nobody waits for them any more once the account changes or 星芒 quits,
  // and each keeps a whole Codex running for up to a minute.
  const optionReads = new Set<() => void>()
  function endOptionReads(): void {
    for (const end of [...optionReads]) end()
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
    let stepStartedAt = performance.now()
    const measured = (step: 'find' | 'launch' | 'models'): void => {
      const now = performance.now()
      options.onTiming?.(step, Math.round(now - stepStartedAt))
      stepStartedAt = now
    }
    const command = await resolveCodexExecutableOrThrow()
    measured('find')
    ensureCodexHome(homeCtx.codexHome)
    const modelProviderName = detectCodexModelProviderFromConfig(homeCtx.codexHome)
    const gateway = await startCodexLoopbackGateway({
      resolveUpstream: options.resolveUpstream,
      probeOnly: true,
      allowLoopbackUpstream: options.allowLoopbackUpstream,
    })

    let client: CodexAppServerClient | null = null
    let ended = false
    const end = (): void => {
      ended = true
      void client?.stop().catch(() => undefined)
    }
    const assertStillWanted = (): void => {
      if (ended) throw new Error('Codex 已停止')
    }
    optionReads.add(end)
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
        trustedOnly,
      })
      const deadline = Date.now() + (input.timeoutMs ?? initTimeoutMs)
      const remainingTimeout = () => Math.max(100, deadline - Date.now())
      client = new CodexAppServerClient({
        spawn: async () => {
          assertStillWanted()
          const child = await spawnCodexAppServer({
            env: childEnv,
            resolveCommand: async () => command,
            platform,
            spawnProcess: options.spawnProcess,
            resolveWindowsSystemExecutable: options.resolveWindowsSystemExecutable,
            prefixArgs,
            ...(input.projectFolder ? { cwd: input.projectFolder } : {}),
            detachedProcessGroup,
          })
          if (ended) child.kill('SIGKILL')
          assertStillWanted()
          return child
        },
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
      measured('launch')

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
      measured('models')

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
      logEvent('warn', 'codex.adapter.read-options.failed', {
        reason: error instanceof Error ? error.name : 'unknown',
      })
      // The message is what the log keeps. The customer sees the other one.
      throw new NativeChatAdapterError(
        toSafeNormalizedError(error, undefined, 'PROVIDER_UNAVAILABLE').code,
        redactStringForContext(error instanceof Error ? error.message : String(error)) || NATIVE_CHAT_CUSTOMER_MESSAGES.PROVIDER_UNAVAILABLE,
        { customerMessage: NATIVE_CHAT_CUSTOMER_MESSAGES.PROVIDER_UNAVAILABLE, retryable: true },
      )
    } finally {
      optionReads.delete(end)
      if (client) {
        await stopClientWithGrace(client, 300).catch(() => undefined)
      }
      await gateway.close().catch(() => undefined)
    }
  }

  function cancelTrackedSubagents(session: ActiveCodexSession): void {
    if (session.closing || session.disconnected || !session.client.running) return
    for (const [subThreadId, subTurnId] of session.subagentThreads.entries()) {
      if (!subTurnId) continue
      void session.client
        .request(
          'turn/interrupt',
          { threadId: subThreadId, turnId: subTurnId },
          { timeoutMs: Math.min(2_000, stopTimeoutMs) },
        )
        .catch(() => undefined)
    }
  }

  function failTurnForPermissionMismatch(
    session: ActiveCodexSession,
    turn: ActiveCodexTurn,
    appliedMode: ChatPermissionMode,
    eventTurnId?: string | null,
  ): void {
    session.turnGate.closeTurn('permission-mismatch', turn.requestId)
    cancelTrackedSubagents(session)
    const resolvedTurnId = turn.turnId ?? eventTurnId ?? randomUUID()
    turn.turnId = resolvedTurnId
    clearStreamBuffers(turn.streamBuffers)
    for (const pending of [...turn.pendingApprovals.values()]) {
      declinePendingApprovalSync(pending)
    }
    turn.pendingApprovals.clear()
    for (const pendingQuestion of [...turn.pendingQuestions.values()]) {
      declinePendingQuestionSync(pendingQuestion)
    }
    turn.pendingQuestions.clear()
    turn.startedEmitted = true
    emitAdapterEvent({
      type: 'turn-started',
      nativeSessionId: session.nativeSessionId,
      turnId: resolvedTurnId,
      requestId: turn.requestId,
      modelId: turn.modelId,
      permissionMode: appliedMode,
      interactionMode: turn.interactionMode,
    }, session)
    turn.settled = true
    if (session.activeTurn === turn) {
      session.activeTurn = null
    }
    emitAdapterEvent({
      type: 'turn-failed',
      nativeSessionId: session.nativeSessionId,
      turnId: resolvedTurnId,
      requestId: turn.requestId,
      error: mapErrorToNativeChatError(
        new NativeChatAdapterError(
          'PERMISSION_MODE_UNSUPPORTED',
          NATIVE_CHAT_GUARD_MESSAGES.mismatchedUpstreamPermission,
          { retryable: false },
        ),
      ),
    }, session)
    turn.resolveSettle()
    void forceTerminateSingleSession(session).catch(() => undefined)
  }

  // The session registry is for interrupts and survives parent turns. Only
  // a receiver named by this turn (or a confirmed child) gets a display number.
  function registerTurnSubagent(
    session: ActiveCodexSession, senderId: string | null, senderTurnId: unknown, receiverId: string,
  ): void {
    const turn = session.activeTurn
    if (!turn?.startedEmitted || turn.stopped || turn.settled || !senderId || !senderTurnId) return
    const parent = turn.subagents.get(senderId)
    const expectedTurnId = senderId === session.threadId ? turn.turnId : parent?.number && parent.turnId
    if (senderTurnId !== expectedTurnId || receiverId === session.threadId) return
    const child = turn.subagents.get(receiverId) ?? {}
    child.number ??= turn.nextSubagentNumber++
    turn.subagents.set(receiverId, child)
  }

  function handleSessionNotification(
    session: ActiveCodexSession,
    method: string,
    params: unknown,
  ): void {
    if (session.closing || session.disconnected) return
    if (!isRecord(params)) return
    const eventThreadId = readNonEmptyString(params.threadId)

    if (method === 'thread/started' && isRecord(params.thread)) {
      const startedThread = params.thread
      const subThreadId = readNonEmptyString(startedThread.id)
      const parentThreadId =
        readNonEmptyString(startedThread.parentThreadId) ?? readNonEmptyString(startedThread.parent_thread_id)
      if (
        subThreadId
        && subThreadId !== session.threadId
        && (parentThreadId === session.threadId
          || (parentThreadId !== null && session.subagentThreads.has(parentThreadId)))
        && !session.subagentThreads.has(subThreadId)
      ) {
        session.subagentThreads.set(subThreadId, null)
      }
    } else if (
      (method === 'item/started' || method === 'item/completed')
      && isRecord(params.item)
      && params.item.type === 'collabAgentToolCall'
      && (eventThreadId === null || eventThreadId === session.threadId || session.subagentThreads.has(eventThreadId))
    ) {
      const receiverIds = Array.isArray(params.item.receiverThreadIds) ? params.item.receiverThreadIds : []
      const senderMatches = params.item.senderThreadId === undefined || params.item.senderThreadId === eventThreadId
      for (const rawReceiver of receiverIds) {
        const subThreadId = readNonEmptyString(rawReceiver)
        if (subThreadId && senderMatches) registerTurnSubagent(session, eventThreadId, params.turnId, subThreadId)
        if (subThreadId && subThreadId !== session.threadId && !session.subagentThreads.has(subThreadId)) {
          session.subagentThreads.set(subThreadId, null)
        }
      }
    } else if (method === 'thread/closed' && eventThreadId && eventThreadId !== session.threadId) {
      session.subagentThreads.delete(eventThreadId)
      session.activeTurn?.subagents.delete(eventThreadId)
      return
    }

    if (eventThreadId && eventThreadId !== session.threadId) {
      if (session.subagentThreads.has(eventThreadId)) {
        if (method === 'turn/started') {
          const subTurnObj = isRecord(params.turn) ? params.turn : undefined
          const subTurnId = readNonEmptyString(params.turnId) ?? readNonEmptyString(subTurnObj?.id)
          if (subTurnId) {
            if (!session.activeTurn || session.activeTurn.settled || session.activeTurn.stopped) {
              void session.client
                .request(
                  'turn/interrupt',
                  { threadId: eventThreadId, turnId: subTurnId },
                  { timeoutMs: Math.min(2_000, stopTimeoutMs) },
                )
                .catch(() => undefined)
            } else {
              session.subagentThreads.set(eventThreadId, subTurnId)
              // A child may start before the spawn item reports its receivers.
              const children = session.activeTurn.subagents
              children.set(eventThreadId, { ...children.get(eventThreadId), turnId: subTurnId })
            }
          }
        } else if (method === 'item/started' && isRecord(params.item) && params.item.type === 'fileChange') {
          // The request for approval names the item only, not the files.
          const itemId = readNonEmptyString(params.item.id)
          if (itemId && session.activeTurn?.subagents.get(eventThreadId)?.number) {
            session.activeTurn.fileChanges.set(helperItem(eventThreadId, itemId), readFileChangeTargets(params.item))
          }
        } else if (method === 'turn/completed') {
          session.subagentThreads.set(eventThreadId, null)
          const child = session.activeTurn?.subagents.get(eventThreadId)
          if (child) delete child.turnId
          for (const [approvalId, pending] of session.activeTurn?.pendingApprovals ?? []) {
            if (!isRecord(pending.params) || pending.params.threadId !== eventThreadId) continue
            session.activeTurn?.pendingApprovals.delete(approvalId)
            declinePendingApprovalSync(pending)
          }
        }
      }
      return
    }

    // Input for a running command can only be refused, so what got through was
    // never asked about. Another version of Codex may not ask at all.
    if (
      askBeforeEveryWrite && method === 'item/commandExecution/terminalInteraction' && params.stdin !== ''
      && session.activeTurn && !session.activeTurn.settled
    ) {
      logEvent('warn', 'codex.adapter.unasked-terminal-input', { nativeSessionId: session.nativeSessionId })
      failTurnForPermissionMismatch(session, session.activeTurn, 'ask', readNonEmptyString(params.turnId))
      return
    }

    if (method === 'thread/settings/updated') {
      const settingsObj = isRecord(params.threadSettings)
        ? params.threadSettings
        : isRecord(params.thread_settings)
          ? params.thread_settings
          : params
      const updatedModel = readNonEmptyString(settingsObj.model)
      const updatedEffort = readNonEmptyString(settingsObj.effort) ?? readNonEmptyString(settingsObj.reasoningEffort)
      if (updatedModel) session.modelId = updatedModel
      if (updatedEffort) session.reasoningEffort = updatedEffort

      const currentTurn = session.activeTurn && !session.activeTurn.settled ? session.activeTurn : null
      const expectedMode: 'ask' | 'full-access' =
        (currentTurn ? currentTurn.expectedPermissionMode : session.permissionMode) === 'full-access'
          ? 'full-access'
          : 'ask'
      const assessment = assessAppliedCodexPermission(
        expectedMode,
        session.projectFolder,
        params,
        platform,
        askBeforeEveryWrite,
      )
      if (assessment.ok) {
        session.verifiedPermissionMode = assessment.appliedMode
        if (currentTurn) {
          currentTurn.permissionVerified = true
          if (currentTurn.turnId && !currentTurn.startedEmitted) {
            currentTurn.startedEmitted = true
            emitAdapterEvent({
              type: 'turn-started',
              nativeSessionId: session.nativeSessionId,
              turnId: currentTurn.turnId,
              requestId: currentTurn.requestId,
              modelId: currentTurn.modelId,
              permissionMode: currentTurn.expectedPermissionMode,
              interactionMode: currentTurn.interactionMode,
            }, session)
          }
        }
        return
      }

      session.verifiedPermissionMode = null
      if (currentTurn) {
        currentTurn.permissionVerified = false
        currentTurn.permissionMismatch = true
        failTurnForPermissionMismatch(session, currentTurn, assessment.appliedMode, currentTurn.turnId)
      } else {
        void forceTerminateSingleSession(session).catch(() => undefined)
      }
      return
    }

    const turn = session.activeTurn
    if (!turn || turn.settled) return
    const eventTurnId = readNonEmptyString(params.turnId) ?? (isRecord(params.turn) ? readNonEmptyString(params.turn.id) : null)
    if (eventTurnId && turn.turnId && eventTurnId !== turn.turnId) return

    const ensureVerifiedAndEmitTurnStarted = (): boolean => {
      if (!turn.permissionVerified) {
        turn.permissionMismatch = true
        const mismatchedApplied: ChatPermissionMode = turn.expectedPermissionMode === 'ask' ? 'full-access' : 'ask'
        failTurnForPermissionMismatch(session, turn, mismatchedApplied, eventTurnId)
        return false
      }
      if (turn.startedEmitted) return true
      const resolvedTurnId = eventTurnId ?? turn.turnId ?? randomUUID()
      turn.turnId = resolvedTurnId
      turn.startedEmitted = true
      emitAdapterEvent({
        type: 'turn-started',
        nativeSessionId: session.nativeSessionId,
        turnId: resolvedTurnId,
        requestId: turn.requestId,
        modelId: turn.modelId,
        permissionMode: turn.expectedPermissionMode,
        interactionMode: turn.interactionMode,
      }, session)
      return true
    }

    if (method === 'turn/started') {
      turn.turnId = eventTurnId ?? turn.turnId ?? randomUUID()
      if (!turn.permissionVerified) {
        return
      }
      ensureVerifiedAndEmitTurnStarted()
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
      if (!ensureVerifiedAndEmitTurnStarted()) return
      const messageId = readNonEmptyString(params.itemId) ?? null
      // Something said on the way, then the answer. They are not one sentence.
      if (turn.agentMessageId && messageId && messageId !== turn.agentMessageId) {
        emitAdapterEvent({
          type: 'message-ended', nativeSessionId: session.nativeSessionId, turnId: turn.turnId!, requestId: turn.requestId,
        }, session)
      }
      if (messageId && messageId !== turn.agentMessageId) turn.agentMessageText = ''
      turn.agentMessageId = messageId ?? turn.agentMessageId
      turn.agentMessageText += delta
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
      if (!ensureVerifiedAndEmitTurnStarted()) return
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
      if (!ensureVerifiedAndEmitTurnStarted()) return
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
      if (!ensureVerifiedAndEmitTurnStarted()) return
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
        turn.fileChanges.set(itemId, readFileChangeTargets(item))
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
        }, session, item)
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
      if (!ensureVerifiedAndEmitTurnStarted()) return
      if (itemType === 'agentMessage') {
        if (typeof item.text === 'string' && item.text) {
          turn.finalAnswer = item.text
          // Compare before redacting. A home folder or an address that came in
          // pieces is hidden in the whole text only, and then looks like news.
          const streamed = turn.agentMessageId === null || turn.agentMessageId === itemId ? turn.agentMessageText : ''
          turn.finalAnswerStreamed = streamed.trimEnd().startsWith(item.text.trimEnd())
          if (!turn.streamedAgentDelta) {
            turn.accumulatedText = item.text
            turn.finalAnswerStreamed = true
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
      const canceled = rawStatus === 'declined' || rawStatus === 'interrupted' || rawStatus === 'canceled'
      // Completion of the notification alone does not prove a patch was applied.
      const unconfirmedPatch = itemType === 'fileChange' && (item.status !== 'completed' || item.error != null)
      const status = canceled ? 'canceled' : rawStatus === 'failed' || unconfirmedPatch ? 'failed' : 'completed'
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
      }, session, itemType === 'fileChange' && status === 'completed' ? item : undefined)
      return
    }

    if (method === 'error') {
      if (params.willRetry !== true) {
        turn.lastError = params.error ?? params
      }
      return
    }

    if (method === 'turn/completed') {
      if (!ensureVerifiedAndEmitTurnStarted()) return
      const turnObj = isRecord(params.turn) ? params.turn : undefined
      const status = readNonEmptyString(turnObj?.status) ?? 'completed'
      const turnId = turn.turnId ?? readNonEmptyString(turnObj?.id) ?? randomUUID()

      for (const pending of [...turn.pendingApprovals.values()]) {
        declinePendingApprovalSync(pending)
      }
      turn.pendingApprovals.clear()
      for (const pendingQuestion of [...turn.pendingQuestions.values()]) {
        declinePendingQuestionSync(pendingQuestion)
      }
      turn.pendingQuestions.clear()

      if (turn.stopped) clearStreamBuffers(turn.streamBuffers)
      else flushTurnStreamBuffers(session, turn, turnId)

      // Codex 有时把网关拒绝收成空白的成功。只在本轮没有回答时采信网关，保留已返回的正文和用户中断。
      const emptyAfterRejection = status === 'completed' && !turn.stopped
        && session.gateway.getLastUpstreamError() !== undefined
        && !turn.finalAnswer?.trim() && !turn.accumulatedText.trim()
      if (status === 'failed' || emptyAfterRejection) {
        turn.settled = true
        if (session.activeTurn === turn) {
          session.activeTurn = null
        }
        session.turnGate.closeTurn('turn-failed', turn.requestId)
        cancelTrackedSubagents(session)
        const failure = sanitizeTurnFailureMessage(turnObj?.error ?? turn.lastError, session)
        emitAdapterEvent({
          type: 'turn-failed',
          nativeSessionId: session.nativeSessionId,
          turnId,
          requestId: turn.requestId,
          error: failure,
        }, session)
        turn.resolveSettle()
        return
      }

      turn.settled = true
      if (session.activeTurn === turn) {
        session.activeTurn = null
      }
      session.turnGate.closeTurn(status === 'interrupted' ? 'turn-interrupted' : 'turn-completed', turn.requestId)
      cancelTrackedSubagents(session)

      const protocolUsage = normalizeNativeChatTokenUsage(turn.lastProtocolUsage)
      const fallbackGatewayUsage = protocolUsage
        ? undefined
        : normalizeNativeChatTokenUsage(session.gateway.getLastObservedUsage())
      const finalUsage = protocolUsage ?? fallbackGatewayUsage
      if (!protocolUsage && fallbackGatewayUsage) {
        emitAdapterEvent({
          type: 'usage',
          nativeSessionId: session.nativeSessionId,
          turnId,
          requestId: turn.requestId,
          usage: fallbackGatewayUsage,
        }, session)
      }

      const finalText = turn.finalAnswer ?? turn.accumulatedText
      emitAdapterEvent({
        type: 'turn-completed',
        nativeSessionId: session.nativeSessionId,
        turnId,
        requestId: turn.requestId,
        ...(finalText ? { text: redactStringForContext(finalText, session) } : {}),
        ...(turn.finalAnswer !== null ? { lastMessageOnly: true } : {}),
        ...(turn.finalAnswer === null || turn.finalAnswerStreamed ? { alreadyStreamed: true } : {}),
        ...(finalUsage ? { usage: finalUsage } : {}),
        stopReason: status === 'interrupted' ? 'interrupted' : 'completed',
      }, session)
      turn.resolveSettle()
    }
  }

  function parseCodexRequestUserInputQuestions(
    session: ActiveCodexSession,
    params: unknown,
  ): readonly ChatQuestionItem[] | null {
    if (!isRecord(params) || !Array.isArray(params.questions) || params.questions.length === 0) {
      return null
    }
    if (params.questions.length > NATIVE_CHAT_QUESTION_LIMITS.maxQuestions) {
      return null
    }
    const seenIds = new Set<string>()
    const parsed: ChatQuestionItem[] = []
    for (const rawQ of params.questions) {
      if (!isRecord(rawQ)) return null
      const qId = readNonEmptyString(rawQ.id)
      const rawPrompt = readNonEmptyString(rawQ.question)
      if (
        !qId
        || qId.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength
        || !rawPrompt
        || typeof rawQ.question !== 'string'
        || rawQ.question.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength
        || seenIds.has(qId)
      ) {
        return null
      }
      seenIds.add(qId)
      if (rawQ.header !== undefined && rawQ.header !== null && typeof rawQ.header !== 'string') {
        return null
      }
      if (typeof rawQ.header === 'string' && rawQ.header.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength) {
        return null
      }
      if (rawQ.options !== undefined && rawQ.options !== null && !Array.isArray(rawQ.options)) {
        return null
      }
      if (rawQ.isOther !== undefined && rawQ.isOther !== null && typeof rawQ.isOther !== 'boolean') {
        return null
      }
      if (rawQ.isSecret !== undefined && rawQ.isSecret !== null && typeof rawQ.isSecret !== 'boolean') {
        return null
      }
      const rawHeader = readNonEmptyString(rawQ.header)
      const rawOptions = Array.isArray(rawQ.options) ? rawQ.options : []
      if (rawOptions.length > NATIVE_CHAT_QUESTION_LIMITS.maxOptionsPerQuestion) {
        return null
      }
      const mappedOptions: ChatQuestionOption[] = []
      const seenOptLabels = new Set<string>()
      for (const rawOpt of rawOptions) {
        if (!isRecord(rawOpt)) return null
        const label = readNonEmptyString(rawOpt.label)
        if (
          !label
          || typeof rawOpt.label !== 'string'
          || rawOpt.label.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength
          || seenOptLabels.has(rawOpt.label)
          || seenOptLabels.has(label)
        ) {
          return null
        }
        const cleanLabel = redactStringForContext(label, session)
        if (!cleanLabel.trim() || cleanLabel.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength || seenOptLabels.has(cleanLabel)) {
          return null
        }
        seenOptLabels.add(rawOpt.label)
        seenOptLabels.add(label)
        seenOptLabels.add(cleanLabel)
        if (rawOpt.description !== undefined && rawOpt.description !== null && typeof rawOpt.description !== 'string') {
          return null
        }
        if (typeof rawOpt.description === 'string' && rawOpt.description.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength) {
          return null
        }
        const rawDesc = readNonEmptyString(rawOpt.description)
        const cleanDesc = rawDesc ? redactStringForContext(rawDesc, session) : undefined
        if (cleanDesc && cleanDesc.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength) {
          return null
        }
        mappedOptions.push({
          label: cleanLabel,
          ...(cleanDesc ? { description: cleanDesc } : {}),
        })
      }
      const cleanPrompt = redactStringForContext(rawPrompt, session)
      if (!cleanPrompt.trim() || cleanPrompt.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength) {
        return null
      }
      const cleanHeader = rawHeader ? redactStringForContext(rawHeader, session) : undefined
      if (cleanHeader && cleanHeader.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength) {
        return null
      }
      const allowFreeText = rawQ.isOther === true || mappedOptions.length === 0
      const secretInput = rawQ.isSecret === true
      parsed.push({
        id: qId,
        question: cleanPrompt,
        ...(cleanHeader ? { header: cleanHeader } : {}),
        multiSelect: false,
        options: mappedOptions,
        ...(allowFreeText ? { allowFreeText: true as const } : {}),
        ...(secretInput ? { secretInput: true as const } : {}),
      })
    }
    return parsed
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
    let helper: { threadId: string; number: number } | undefined
    if (isRecord(params)) {
      const reqThreadId = readNonEmptyString(params.threadId)
      if (reqThreadId && reqThreadId !== session.threadId) {
        const child = turn.subagents.get(reqThreadId)
        const actionType =
          method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval'
            ? 'subagent_command_denied'
            : method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval'
              ? 'subagent_file_change_denied'
              : null
        // Only a helper that this very turn has started may ask, and only for
        // what the main AI could ask for as well.
        const known = child?.number && child.turnId && child.turnId === params.turnId
          && turn.turnId && turn.startedEmitted && turn.permissionVerified && !turn.settled ? child.number : undefined
        if (known && (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval')) {
          helper = { threadId: reqThreadId, number: known }
        } else if (known && actionType && turn.turnId) {
          // The older requests do not say enough for a card. Never forward the
          // helper's command, paths or native identifiers with the denial.
          emitAdapterEvent({
            type: 'action-completed',
            nativeSessionId: session.nativeSessionId,
            turnId: turn.turnId,
            requestId: turn.requestId,
            actionId: randomUUID(),
            actionType,
            status: 'canceled',
            output: { subagentNumber: known },
          }, session)
        }
        if (!helper) return declineMethodDefault(method)
      }
      const reqTurnId = readNonEmptyString(params.turnId)
      if (!helper && reqTurnId && turn.turnId && reqTurnId !== turn.turnId) {
        return declineMethodDefault(method)
      }
    }

    if (method === 'item/tool/requestUserInput') {
      const parsedQuestions = parseCodexRequestUserInputQuestions(session, params)
      if (!parsedQuestions || listeners.size === 0) {
        if (!parsedQuestions) {
          logEvent('warn', 'codex.adapter.request-user-input.invalid', {
            nativeSessionId: session.nativeSessionId,
          })
        }
        return { answers: {} }
      }
      const reqRecord = isRecord(params) ? params : {}
      const turnId = readNonEmptyString(reqRecord.turnId) ?? turn.turnId ?? undefined
      const questionId = `${String(rpcId)}-${randomUUID().slice(0, 8)}`
      return await new Promise<unknown>((resolve) => {
        turn.pendingQuestions.set(questionId, {
          questionId,
          rpcId,
          questions: parsedQuestions,
          resolve,
        })
        dispatchListenerEvent({
          type: 'question-requested',
          nativeSessionId: session.nativeSessionId,
          ...(turnId ? { turnId } : {}),
          requestId: turn.requestId,
          questionId,
          questions: parsedQuestions,
        })
      })
    }

    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
      case 'execCommandApproval':
      case 'applyPatchApproval':
      case 'item/permissions/requestApproval':
      case 'mcpServer/elicitation/request':
        break
      case 'item/tool/call':
        return { contentItems: [], success: false }
      default:
        throw new AppServerMethodError(-32601, 'not supported')
    }

    const approvalId = `${String(rpcId)}-${randomUUID().slice(0, 8)}`
    const reqRecord = isRecord(params) ? params : {}
    const turnId = (helper ? null : readNonEmptyString(reqRecord.turnId)) ?? turn.turnId ?? undefined
    const itemId = readNonEmptyString(reqRecord.itemId)
    const toolName =
      method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval'
        ? 'commandExecution'
        : method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval'
          ? 'fileChange'
          : method === 'item/permissions/requestApproval'
            ? 'permissions'
            : readNonEmptyString(reqRecord.serverName) ?? 'mcpElicitation'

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
        // A helper's steps are not shown, so there is none to point at.
        ...(helper ? { subagentNumber: helper.number } : itemId ? { actionId: itemId } : {}),
        toolName,
        summary: redactStringForContext(rawSummary, session),
        ...(method === 'mcpServer/elicitation/request' && readNonEmptyString(reqRecord.serverName)
          ? { server: redactStringForContext(String(reqRecord.serverName), session) }
          : {}),
        ...(isRecord(params) ? {
          // Known secrets are removed on the way out, but paths must stay exact:
          // with the home directory abbreviated, nobody can tell whether this
          // stays inside the project, and the customer could only ever refuse.
          arguments: {
            ...params,
            ...(helper ? { threadId: session.threadId, turnId } : {}),
            ...(method === 'item/fileChange/requestApproval'
              ? { changes: turn.fileChanges.get(helper ? helperItem(helper.threadId, itemId ?? '') : itemId ?? '') ?? null } : {}),
          },
        } : {}),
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
    session.turnGate.dispose('unexpected-exit')
    void session.gateway.close().catch(() => undefined)
    const turn = session.activeTurn
    if (turn) {
      if (!detail.expected && !session.closing && !turn.settled && turn.turnId) {
        flushTurnStreamBuffers(session, turn, turn.turnId)
      } else {
        clearStreamBuffers(turn.streamBuffers)
      }
      for (const pending of [...turn.pendingApprovals.values()]) {
        declinePendingApprovalSync(pending)
      }
      turn.pendingApprovals.clear()
      for (const pendingQuestion of [...turn.pendingQuestions.values()]) {
        declinePendingQuestionSync(pendingQuestion)
      }
      turn.pendingQuestions.clear()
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
            error: failure,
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
    sourceThreadId: string | null
    isFork: boolean
    codexHome: string
    childEnv: NodeJS.ProcessEnv
    command: ResolvedCliCommand
    gateway: CodexLoopbackGateway
    turnGate: LoopbackTurnGate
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
      const { sourceThreadId: requestedThreadId, isFork } = params
      const isResume = requestedThreadId !== null && !isFork
      const approvalPolicy = toCodexApprovalPolicy(requestedPermission, askBeforeEveryWrite, platform)
      const sandbox = toCodexThreadSandbox(requestedPermission, askBeforeEveryWrite)
      const config = {
        ...buildThreadConfigOverrides(),
        ...(askBeforeEveryWrite ? await buildAskEveryWriteOverrides(client, params.input.projectFolder, {
          timeoutMs: params.input.timeoutMs ?? requestTimeoutMs, signal: params.input.signal,
        }) : {}),
      }

      let openReplyRaw: unknown
      if (requestedThreadId) {
        try {
          openReplyRaw = await client.request(
            isFork ? 'thread/fork' : 'thread/resume',
            {
              threadId: requestedThreadId,
              approvalPolicy,
              approvalsReviewer: 'user',
              sandbox,
              ...(params.input.modelId ? { model: params.input.modelId } : {}),
              config,
              // The reply is one line. With every picture of a long
              // conversation in it, it no longer fits and nothing opens.
              excludeTurns: true,
              // A fork can inherit the old thread's directory even if the server
              // was started in the new one. Resume still verifies the saved cwd.
              ...(isFork ? { cwd: params.input.projectFolder, deferGoalContinuation: true } : {}),
            },
            { timeoutMs: params.input.timeoutMs ?? requestTimeoutMs, signal: params.input.signal },
          )
        } catch (error) {
          // A fork may already have been saved. Never repeat it on provider recovery.
          if (isFork) throw error
          if (isActiveWriterError(error, requestedThreadId)) {
            throw new NativeChatAdapterError('CONVERSATION_IN_USE', redactStringForContext(error.message), { retryable: true })
          }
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
          if (
            recoveredProvider
            && recoveredProvider !== params.modelProviderName
            && !isReservedCodexModelProvider(recoveredProvider)
          ) {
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
            config,
          },
          { timeoutMs: params.input.timeoutMs ?? requestTimeoutMs, signal: params.input.signal },
        )
      }

      const openReply = isRecord(openReplyRaw) ? openReplyRaw : {}
      const threadRec = isRecord(openReply.thread) ? openReply.thread : undefined
      const threadId = readNonEmptyString(threadRec?.id)
        ?? (isFork ? null : readNonEmptyString(openReply.threadId) ?? requestedThreadId)
      if (!threadId || (isFork && (
        threadId.toLowerCase() === requestedThreadId?.toLowerCase()
        || knownThreadProviders.has(threadId)
        || (threadRec?.forkedFromId != null && readNonEmptyString(threadRec.forkedFromId) !== requestedThreadId)
      ))) {
        throw new NativeChatAdapterError('PROVIDER_RESPONSE_FAILED', NATIVE_CHAT_GUARD_MESSAGES.missingUpstreamSessionId)
      }

      const actualModelProvider =
        readNonEmptyString(openReply.modelProvider)
        ?? readNonEmptyString(threadRec?.modelProvider)
        ?? params.modelProviderName

      const reportedCwd = readNonEmptyString(openReply.cwd) ?? readNonEmptyString(threadRec?.cwd)
      if (requestedThreadId) {
        if (!reportedCwd || !sameWorkspaceFolder(reportedCwd, params.input.projectFolder, platform)) {
          await stopClientWithGrace(client, 200).catch(() => undefined)
          throw new NativeChatAdapterError(
            'INVALID_INPUT',
            NATIVE_CHAT_GUARD_MESSAGES.operationFailedRetry,
            { retryable: false },
          )
        }
      } else if (reportedCwd && !sameWorkspaceFolder(reportedCwd, params.input.projectFolder, platform)) {
        await stopClientWithGrace(client, 200).catch(() => undefined)
        throw new NativeChatAdapterError(
          'INVALID_INPUT',
          NATIVE_CHAT_GUARD_MESSAGES.operationFailedRetry,
          { retryable: false },
        )
      }

      const permissionCheck = assessAppliedCodexPermission(
        requestedPermission,
        params.input.projectFolder,
        openReply,
        platform,
        askBeforeEveryWrite,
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
        turnGate: params.turnGate,
        subagentThreads: new Map(),
        knownSensitiveValues: params.knownSensitiveValues,
        modelId: reportedModelId,
        reasoningEffort: reportedEffort,
        permissionMode: permissionCheck.appliedMode,
        verifiedPermissionMode: permissionCheck.appliedMode,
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
    const isFork = input.forkFromNativeSessionId !== undefined
    const sourceThreadId = readNonEmptyString(isFork ? input.forkFromNativeSessionId : input.nativeSessionId)
    if (isFork && (!sourceThreadId || input.nativeSessionId != null)) {
      throw new NativeChatAdapterError('INVALID_INPUT', NATIVE_CHAT_CUSTOMER_MESSAGES.INVALID_INPUT, { retryable: false })
    }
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
    if (askBeforeEveryWrite && hasStandingCodexApprovals(homeCtx.codexHome, input.projectFolder, homeCtx.userHome)) {
      const message = '你的 Codex 或这个项目里有自己的命令规则（以后不再询问），这里没法做到每次都先问你。请改用 Claude，或去掉这些规则。'
      throw new NativeChatAdapterError('PERMISSION_MODE_UNSUPPORTED', message, { customerMessage: message, retryable: false })
    }
    const command = await resolveCodexExecutableOrThrow()
    ensureCodexHome(homeCtx.codexHome)
    const knownSensitiveValues = new Set<string>()
    const turnGate = createLoopbackTurnGate()

    const gateway: CodexLoopbackGateway = await startCodexLoopbackGateway({
      turnGate,
      onToolCall: (toolName) => {
        const session = [...sessions.values()].find(candidate => candidate.gateway === gateway)
        const turn = session?.activeTurn
        if (!session || !turn?.turnId || turn.settled || turn.stopped) return
        emitAdapterEvent({
          type: 'action-preparing', nativeSessionId: session.nativeSessionId, turnId: turn.turnId, requestId: turn.requestId, toolName,
        }, session)
      },
      resolveUpstream: async () => {
        const target = await options.resolveUpstream()
        if (target.apiKey) knownSensitiveValues.add(target.apiKey)
        return target
      },
      allowLoopbackUpstream: options.allowLoopbackUpstream,
      ...(options.gatewayConnectTimeoutMs !== undefined ? { connectTimeoutMs: options.gatewayConnectTimeoutMs } : {}),
      ...(options.gatewayIdleTimeoutMs !== undefined ? { idleTimeoutMs: options.gatewayIdleTimeoutMs } : {}),
      ...(options.gatewayRequestTimeoutMs !== undefined ? { requestTimeoutMs: options.gatewayRequestTimeoutMs } : {}),
    })

    const childEnv = buildCodexLaunchEnv({
      baseEnv: homeCtx.codexEnv,
      codexHome: homeCtx.codexHome,
      loopbackToken: gateway.token,
      platform,
      trustedOnly,
    })

    const initialProviderName =
      (sourceThreadId ? knownThreadProviders.get(sourceThreadId) : undefined)
      ?? detectCodexModelProviderFromConfig(homeCtx.codexHome)
      ?? DEFAULT_CODEX_MODEL_PROVIDER

    try {
      const opened = await spawnAndOpenThread({
        input,
        sourceThreadId,
        isFork,
        codexHome: homeCtx.codexHome,
        childEnv,
        command,
        gateway,
        turnGate,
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

    const effectiveModelId = readNonEmptyString(input.modelId) ?? readNonEmptyString(session.modelId)
    if (!effectiveModelId) {
      throw new NativeChatAdapterError(
        'MODEL_UNAVAILABLE',
        NATIVE_CHAT_GUARD_MESSAGES.emptyModelId,
        { retryable: false },
      )
    }

    const skillNames = readSkillNames(input.skillIds)
    const skillItems = await buildCodexSkillItems(session.client, session.projectFolder, skillNames, { timeoutMs: requestTimeoutMs, signal: input.signal })
    const turnInputItems = await buildCodexTurnInputItems(
      addSkillLine(input.text, skillNames),
      skillItems,
      input.attachments,
      options.resolveAttachment,
    )

    if (sessions.get(input.nativeSessionId) !== session || session.closing || session.disconnected || !session.client.running) {
      throw new NativeChatAdapterError('CONVERSATION_NOT_FOUND', NATIVE_CHAT_CUSTOMER_MESSAGES.CONVERSATION_NOT_FOUND)
    }
    if (session.activeTurn && !session.activeTurn.settled) {
      throw new NativeChatAdapterError('TURN_ALREADY_RUNNING', NATIVE_CHAT_CUSTOMER_MESSAGES.TURN_ALREADY_RUNNING)
    }
    if (input.signal?.aborted) throw stoppedBeforeSending()

    session.gateway.resetObservedTurnState()

    const effectiveEffort = input.reasoningEffort !== undefined ? input.reasoningEffort : session.reasoningEffort
    const effectiveInteractionMode: ChatInteractionMode =
      input.interactionMode === 'plan'
        ? 'plan'
        : input.interactionMode === 'default'
          ? 'default'
          : session.interactionMode
    const effectivePermissionMode = input.permissionMode
    const initialPermissionVerified = session.verifiedPermissionMode === effectivePermissionMode

    const turnState = createTurnState(
      input.requestId,
      input.turnId ?? null,
      effectiveModelId,
      effectivePermissionMode,
      effectiveInteractionMode,
      initialPermissionVerified,
    )
    session.activeTurn = turnState
    session.turnGate.openTurn(input.requestId)

    const collaborationMode: Record<string, unknown> = {
      mode: effectiveInteractionMode,
      settings: {
        model: effectiveModelId,
        reasoning_effort: effectiveEffort ?? null,
        developer_instructions: null,
      },
    }

    const additionalContext = {
      ...(platform === 'win32' ? windowsTextFileContext : {}),
      ...(options.workspaceNotice ? { xingmang_shared_workspace: { kind: 'application', value: options.workspaceNotice } } : {}),
      ...(options.unfinishedAnswer ? { xingmang_unfinished_answer: { kind: 'application', value: options.unfinishedAnswer } } : {}),
    }

    try {
      const replyRaw = await session.client.request(
        'turn/start',
        {
          threadId: session.threadId,
          input: turnInputItems,
          ...(Object.keys(additionalContext).length ? { additionalContext } : {}),
          approvalPolicy: toCodexApprovalPolicy(effectivePermissionMode, askBeforeEveryWrite, platform),
          approvalsReviewer: 'user',
          sandboxPolicy: toCodexTurnSandboxPolicy(effectivePermissionMode, session.projectFolder, askBeforeEveryWrite),
          model: effectiveModelId,
          ...(effectiveEffort ? { effort: effectiveEffort } : {}),
          collaborationMode,
        },
        { timeoutMs: input.timeoutMs ?? requestTimeoutMs, signal: input.signal },
      )

      if (turnState.permissionMismatch) {
        throw new NativeChatAdapterError(
          'PERMISSION_MODE_UNSUPPORTED',
          NATIVE_CHAT_GUARD_MESSAGES.mismatchedUpstreamPermission,
          { retryable: false },
        )
      }

      const replyRec = isRecord(replyRaw) ? replyRaw : {}
      const replyTurnObj = isRecord(replyRec.turn) ? replyRec.turn : undefined
      const resolvedTurnId =
        readNonEmptyString(replyTurnObj?.id)
        ?? readNonEmptyString(replyRec.turnId)
        ?? turnState.turnId
        ?? randomUUID()
      turnState.turnId = resolvedTurnId

      session.modelId = effectiveModelId
      session.reasoningEffort = effectiveEffort ?? null
      session.permissionMode = effectivePermissionMode
      session.interactionMode = effectiveInteractionMode

      if (!turnState.startedEmitted && turnState.permissionVerified) {
        turnState.startedEmitted = true
        emitAdapterEvent({
          type: 'turn-started',
          nativeSessionId: session.nativeSessionId,
          turnId: resolvedTurnId,
          requestId: input.requestId,
          modelId: effectiveModelId,
          permissionMode: effectivePermissionMode,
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
      for (const pending of [...turnState.pendingApprovals.values()]) {
        declinePendingApprovalSync(pending)
      }
      turnState.pendingApprovals.clear()
      for (const pendingQuestion of [...turnState.pendingQuestions.values()]) {
        declinePendingQuestionSync(pendingQuestion)
      }
      turnState.pendingQuestions.clear()
      if (session.activeTurn === turnState) {
        session.activeTurn = null
      }
      turnState.settled = true
      session.turnGate.closeTurn('turn-start-failed', turnState.requestId)
      cancelTrackedSubagents(session)
      turnState.resolveSettle()
      if (error instanceof NativeChatAdapterError) throw error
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
    if (!turn && !input.turnId) {
      return {
        nativeSessionId: session.nativeSessionId,
        stoppedTurnId: null,
        abortedUpstream: true,
        stopped: true,
      }
    }
    const stoppedTurnId = turn?.turnId ?? input.turnId ?? null
    if (turn) {
      turn.stopped = true
      clearStreamBuffers(turn.streamBuffers)
      for (const pending of [...turn.pendingApprovals.values()]) {
        declinePendingApprovalSync(pending)
      }
      turn.pendingApprovals.clear()
      for (const pendingQuestion of [...turn.pendingQuestions.values()]) {
        declinePendingQuestionSync(pendingQuestion)
      }
      turn.pendingQuestions.clear()
    }

    session.turnGate.closeTurn('turn-stopped', turn?.requestId)
    cancelTrackedSubagents(session)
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

  // A refusal has no room for a reason in this protocol. A message added to the
  // running turn is read together with the refusal, in the very next request.
  async function explainDenial(session: ActiveCodexSession, turn: ActiveCodexTurn, reason: string): Promise<void> {
    if (!turn.turnId) return
    try {
      await session.client.request('turn/steer', {
        threadId: session.threadId,
        expectedTurnId: turn.turnId,
        input: [{ type: 'text', text: `（刚才那一步没有同意。原因：${reason}）`, text_elements: [] }],
      }, { timeoutMs: 5_000 })
    } catch {
      // The refusal itself must reach the tool whether or not it hears why.
      logEvent('warn', 'native-chat.codex.denial-reason-lost')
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
      if (input.reason?.trim()) await explainDenial(session, turn, input.reason.trim())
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

  async function respondQuestion(input: NativeChatRespondQuestionInput): Promise<NativeChatRespondQuestionResult> {
    const session = sessions.get(input.nativeSessionId)
    const turn = session?.activeTurn
    if (!session || session.closing || session.disconnected || !turn || turn.settled) {
      throw new NativeChatAdapterError('INTERACTIVE_REQUEST_EXPIRED', NATIVE_CHAT_CUSTOMER_MESSAGES.INTERACTIVE_REQUEST_EXPIRED)
    }
    const pending = turn.pendingQuestions.get(input.questionId)
    if (!pending) {
      throw new NativeChatAdapterError('INTERACTIVE_REQUEST_EXPIRED', NATIVE_CHAT_CUSTOMER_MESSAGES.INTERACTIVE_REQUEST_EXPIRED)
    }
    turn.pendingQuestions.delete(input.questionId)

    const wireAnswers: Record<string, { answers: string[] }> = {}
    if (input.unanswered !== true) {
      const ansMap = input.answers ?? {}
      const freeMap = input.freeTextAnswers ?? {}
      for (const question of pending.questions) {
        const selectedRaw = Object.hasOwn(ansMap, question.id) ? ansMap[question.id] : undefined
        const selected = Array.isArray(selectedRaw)
          ? selectedRaw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          : []
        const freeRaw = Object.hasOwn(freeMap, question.id) ? freeMap[question.id] : undefined
        const freeText = typeof freeRaw === 'string' && freeRaw.trim().length > 0 ? freeRaw : undefined
        const combined = [...selected, ...(freeText !== undefined ? [freeText] : [])]
        if (combined.length > 0) {
          Object.defineProperty(wireAnswers, question.id, {
            value: { answers: combined },
            enumerable: true,
            writable: true,
            configurable: true,
          })
        }
      }
    }

    const isUnanswered = input.unanswered === true || Object.keys(wireAnswers).length === 0
    pending.resolve({ answers: isUnanswered ? {} : wireAnswers })
    return {
      questionId: input.questionId,
      accepted: true,
      unanswered: isUnanswered,
    }
  }

  async function closeSingleSession(
    session: ActiveCodexSession,
    graceMs: number,
    isAccountSwitch: boolean,
    forceKillTimeoutMs?: number,
  ): Promise<{ readonly closed: boolean; readonly forced: boolean; readonly timedOut: boolean }> {
    session.closing = true
    session.turnGate.dispose('session-closing')
    const turn = session.activeTurn
    if (turn) {
      turn.stopped = true
      clearStreamBuffers(turn.streamBuffers)
      for (const pending of [...turn.pendingApprovals.values()]) {
        declinePendingApprovalSync(pending)
      }
      turn.pendingApprovals.clear()
      for (const pendingQuestion of [...turn.pendingQuestions.values()]) {
        declinePendingQuestionSync(pendingQuestion)
      }
      turn.pendingQuestions.clear()
      turn.settled = true
      turn.resolveSettle()
      session.activeTurn = null
    }

    session.turnGate.closeTurn('turn-stopped', turn?.requestId)
    cancelTrackedSubagents(session)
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
        let killFailed = false
        try {
          await session.client.forceKill(forceKillTimeoutMs)
        } catch {
          killFailed = true
        }
        if (killFailed || session.client.running) {
          return { closed: false, forced: true, timedOut: true }
        }
        if (sessions.get(session.nativeSessionId) === session) {
          sessions.delete(session.nativeSessionId)
        }
        return { closed: true, forced: true, timedOut: false }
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

  async function forceTerminateSingleSession(session: ActiveCodexSession, timeoutMs?: number): Promise<void> {
    session.closing = true
    session.turnGate.dispose('session-force-terminating')
    const turn = session.activeTurn
    if (turn) {
      turn.stopped = true
      clearStreamBuffers(turn.streamBuffers)
      for (const pending of [...turn.pendingApprovals.values()]) {
        declinePendingApprovalSync(pending)
      }
      turn.pendingApprovals.clear()
      for (const pendingQuestion of [...turn.pendingQuestions.values()]) {
        declinePendingQuestionSync(pendingQuestion)
      }
      turn.pendingQuestions.clear()
      turn.settled = true
      turn.resolveSettle()
      session.activeTurn = null
    }
    session.turnGate.closeTurn('turn-stopped', turn?.requestId)
    cancelTrackedSubagents(session)
    session.gateway.abortActiveRequests()
    await session.gateway.close().catch(() => undefined)
    try {
      await session.client.forceKill(timeoutMs)
    } catch (error) {
      throw new NativeChatAdapterError(
        'PROVIDER_RESPONSE_FAILED',
        NATIVE_CHAT_GUARD_MESSAGES.forceTerminateFailed,
        { retryable: false, cause: error },
      )
    }
    if (session.client.running) {
      throw new NativeChatAdapterError(
        'PROVIDER_RESPONSE_FAILED',
        NATIVE_CHAT_GUARD_MESSAGES.forceTerminateFailed,
        { retryable: false },
      )
    }
    if (sessions.get(session.nativeSessionId) === session) {
      sessions.delete(session.nativeSessionId)
    }
  }

  async function close(closeOptions?: NativeChatCloseOptions): Promise<NativeChatCloseResult> {
    const isAccountSwitch = closeOptions?.reason === 'account-switched'
    const graceMs = closeOptions?.timeoutMs
      ? Math.max(20, Math.min(closeGraceMs, Math.floor(closeOptions.timeoutMs * 0.6)))
      : closeGraceMs
    const forceKillTimeoutMs = closeOptions?.timeoutMs

    if (closeOptions?.nativeSessionId) {
      const target = sessions.get(closeOptions.nativeSessionId)
      if (!target) {
        return { closed: true, forced: false, timedOut: false }
      }
      return await closeSingleSession(target, graceMs, isAccountSwitch, forceKillTimeoutMs)
    }

    endOptionReads()
    const targets = [...sessions.values()]
    if (targets.length === 0) {
      return { closed: true, forced: false, timedOut: false }
    }
    const results = await Promise.all(
      targets.map((session) => closeSingleSession(session, graceMs, isAccountSwitch, forceKillTimeoutMs)),
    )
    return {
      closed: results.every((r) => r.closed),
      forced: results.some((r) => r.forced),
      timedOut: results.some((r) => r.timedOut),
    }
  }

  async function forceTerminate(closeOptions?: NativeChatCloseOptions): Promise<void> {
    const timeoutMs = closeOptions?.timeoutMs
    if (closeOptions?.nativeSessionId) {
      const target = sessions.get(closeOptions.nativeSessionId)
      if (target) {
        await forceTerminateSingleSession(target, timeoutMs)
      }
      return
    }
    endOptionReads()
    const targets = [...sessions.values()]
    await Promise.all(targets.map((session) => forceTerminateSingleSession(session, timeoutMs)))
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
    respondQuestion,
    close,
    forceTerminate,
    accountSwitched,
    subscribe,
  }
}
