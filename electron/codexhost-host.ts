import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

const moduleRequire = createRequire(__filename)
import type { ForkOptions } from 'electron'
import { resolveCodexhostModelContext } from './codexhost-model-context'
import { redactDiagnosticText } from './diagnostics-redaction'
import { prepareHarnessDirectories } from './harness-directories'
import { buildPowerShellJsonOutputStatements, powerShellUtf8OutputStatement } from './powershell-constrained-language'
import { buildPowerShellModuleImportStatement } from './powershell-module-imports'
import type { RuntimeLogLevel } from './runtime-log'
import { assertNoReparseComponents, ensureSafeDataDirectory } from './safe-local-data'
import { resolveCliCommand } from './tool-installation'
import { resolveWindowsCliExecutionModeDetailed } from './windows-elevation'
import { resolveWindowsSystemRoot } from './windows-system-root'

export type CodexhostEngine = 'claude' | 'deepseek'
export type CodexhostProfile = 'default' | 'read-only'
export type CodexhostSessionScope = 'home' | 'subagent'
export type CodexhostDeepSeekPermissionMode = 'read-only' | 'workspace-write' | 'danger-full-access'
export type CodexhostWorkerCommandType =
  | 'ping'
  | 'check'
  | 'open'
  | 'resume'
  | 'send'
  | 'stop'
  | 'respondApproval'
  | 'respondQuestion'
  | 'close'
  | 'deleteSession'

export interface CodexhostWorkerModelSpec {
  readonly id: string
  readonly name?: string
  readonly contextWindow?: number
  readonly maxTokens?: number
  readonly input?: readonly ('text' | 'image')[]
  readonly reasoningEfforts?: false | Readonly<Record<string, string | null>>
}

export type CodexhostTurnAttachmentInput =
  | { readonly type: 'text'; readonly text: string; readonly name?: string }
  | { readonly type: 'image'; readonly path: string; readonly mimeType: string; readonly name?: string }
  | { readonly type: 'file'; readonly path: string; readonly mimeType?: string; readonly name?: string }

export interface CodexhostQuestionOption {
  readonly value: string
  readonly label: string
  readonly description?: string
}

export type CodexhostQuestionItem =
  | {
      readonly id: string
      readonly type: 'choice'
      readonly prompt: string
      readonly options: readonly CodexhostQuestionOption[]
      readonly multiple: boolean
      readonly allowOther: boolean
      readonly optional: boolean
    }
  | {
      readonly id: string
      readonly type: 'text'
      readonly prompt: string
      readonly optional: boolean
      readonly secret: boolean
    }

export interface CodexhostUsageSnapshot {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly totalTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly contextWindowTokens?: number
}

export type CodexhostMcpServerConfig =
  | {
      readonly transport: 'stdio'
      readonly command: string
      readonly args?: readonly string[]
      readonly env?: Readonly<Record<string, string>>
      readonly cwd?: string
    }
  | {
      readonly transport: 'streamable-http'
      readonly url: string
      readonly headers?: Readonly<Record<string, string>>
    }

export interface CodexhostTextDeltaEvent {
  readonly type: 'textDelta'
  readonly sessionId: string
  readonly requestId?: string
  readonly turnId?: string
  readonly channel?: 'text' | 'reasoning'
  readonly delta: string
}

export interface CodexhostActionEvent {
  readonly type: 'action'
  readonly sessionId: string
  readonly requestId?: string
  readonly turnId?: string
  readonly itemId: string
  readonly phase: 'started' | 'updated' | 'completed'
  readonly itemType: string
  readonly title?: string
  readonly server?: string
  readonly tool?: string
  readonly arguments?: unknown
  readonly output?: unknown
  readonly status?: string
  readonly error?: string
}

export interface CodexhostApprovalRequestEvent {
  readonly type: 'approvalRequest'
  readonly approvalId: string
  readonly sessionId: string
  readonly requestId?: string
  readonly toolName: string
  readonly callId?: string
  readonly server?: string
  readonly arguments?: unknown
  readonly summary: string
  readonly source: 'xingmang-mcp' | 'adapter'
}

export interface CodexhostQuestionRequestEvent {
  readonly type: 'questionRequest'
  readonly questionId: string
  readonly sessionId: string
  readonly requestId?: string
  readonly turnId?: string
  readonly title?: string
  readonly questions: readonly CodexhostQuestionItem[]
}

export interface CodexhostUsageEvent {
  readonly type: 'usage'
  readonly sessionId: string
  readonly requestId?: string
  readonly turnId?: string
  readonly usage: CodexhostUsageSnapshot
}

export interface CodexhostWorkerErrorEvent {
  readonly type: 'error'
  readonly requestId?: string
  readonly command?: CodexhostWorkerCommandType
  readonly sessionId?: string
  readonly code: string
  readonly message: string
}

export interface CodexhostSessionClosedEvent {
  readonly type: 'sessionClosed'
  readonly sessionId: string
  readonly reason: 'faulted' | 'exited' | 'closed'
  readonly code?: string
  readonly message?: string
}

export interface CodexhostInteractionClosedEvent {
  readonly type: 'interactionClosed'
  readonly sessionId: string
  readonly interactionId: string
  readonly kind: 'approval' | 'question'
  readonly approvalId?: string
  readonly questionId?: string
  readonly callId?: string
  readonly reason?: string
}

export interface CodexhostWorkerCrashedEvent {
  readonly type: 'workerCrashed'
  readonly pid: number | null
  readonly code: number | null
  readonly message: string
}

export type CodexhostHostEvent =
  | CodexhostTextDeltaEvent
  | CodexhostActionEvent
  | CodexhostApprovalRequestEvent
  | CodexhostQuestionRequestEvent
  | CodexhostInteractionClosedEvent
  | CodexhostUsageEvent
  | CodexhostWorkerErrorEvent
  | CodexhostSessionClosedEvent
  | CodexhostWorkerCrashedEvent

export type CodexhostErrorCode =
  | 'privilegeRejected'
  | 'bundleMissing'
  | 'executableInvalid'
  | 'pathUnsafe'
  | 'workerStartFailed'
  | 'workerCrashed'
  | 'workerTimeout'
  | 'workerDisposed'
  | 'workerSuspended'
  | 'accountSwitched'
  | 'invalidRequest'
  | (string & {})

export interface CodexhostProcessIdentity {
  readonly pid: number
  readonly exists: boolean
  readonly startTimeId?: string
  readonly commandLine?: string
}

export interface CodexhostTrackedChildProcess {
  readonly pid: number
  readonly engine: CodexhostEngine
  readonly detached: boolean
  readonly command: string
  readonly startedAtMs: number
  readonly recordedAtMs?: number
  readonly sessionId?: string
}

export class CodexhostHostError extends Error {
  readonly code: CodexhostErrorCode
  readonly command?: CodexhostWorkerCommandType
  readonly sessionId?: string
  readonly cause?: unknown

  constructor(
    code: CodexhostErrorCode,
    message: string,
    options: {
      readonly command?: CodexhostWorkerCommandType
      readonly sessionId?: string
      readonly cause?: unknown
    } = {},
  ) {
    super(message)
    this.name = 'CodexhostHostError'
    this.code = code
    if (options.command !== undefined) this.command = options.command
    if (options.sessionId !== undefined) this.sessionId = options.sessionId
    if (options.cause !== undefined) this.cause = options.cause
  }
}

export interface CodexhostWorkerProcess {
  readonly pid?: number
  readonly stdout?: NodeJS.ReadableStream | null
  readonly stderr?: NodeJS.ReadableStream | null
  postMessage(message: unknown): void
  kill(): boolean
  on(event: 'spawn', listener: () => void): unknown
  on(event: 'message', listener: (message: unknown) => void): unknown
  on(event: 'exit', listener: (code: number) => void): unknown
  on(event: 'error', listener: (type: string, location: string, report: string) => void): unknown
  off?(event: string, listener: (...args: any[]) => void): unknown
  removeListener?(event: string, listener: (...args: any[]) => void): unknown
}

export type CodexhostForkWorker = (
  modulePath: string,
  args?: string[],
  options?: ForkOptions,
) => CodexhostWorkerProcess

export type CodexhostWindowsExecutionInfo = Awaited<ReturnType<typeof resolveWindowsCliExecutionModeDetailed>>

export interface CodexhostHarnessLaunch {
  readonly nodeExecutable: string
  readonly entrypoint: string
}

export type CodexhostHarnessDirectoryInput = Parameters<typeof prepareHarnessDirectories>[0]
export type CodexhostHarnessDirectoryOutput = Awaited<ReturnType<typeof prepareHarnessDirectories>>

export interface CodexhostHarnessAccountScope {
  readonly userDataPath: string
  readonly owner: CodexhostHarnessDirectoryInput['owner']
  readonly source: CodexhostHarnessDirectoryInput['source']
  readonly isCurrent: CodexhostHarnessDirectoryInput['isCurrent']
  readonly env?: NodeJS.ProcessEnv
  readonly homeDirectory?: string
}

export interface CodexhostResolvedEngineExecutable {
  readonly command: string
  readonly commandArgs?: readonly string[]
  readonly nodeRuntimePath?: string
  readonly release?: () => Promise<void>
}

export interface CodexhostCheckInput {
  readonly engine: CodexhostEngine
  readonly cwd?: string
  readonly endpoint?: string
  readonly dshHomeDir?: string
  readonly baseUrl?: string
  readonly apiKey?: string
  readonly provider?: string
  readonly apiProtocol?: 'openai-completions' | 'anthropic-messages'
  readonly models?: readonly CodexhostWorkerModelSpec[]
  readonly environment?: Readonly<Record<string, string>>
  readonly executablePath?: string | null
  readonly harnessLaunch?: CodexhostHarnessLaunch | null
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface CodexhostCheckResult {
  readonly engine: CodexhostEngine
  readonly status: string
  readonly models?: readonly string[]
  readonly catalogModels?: readonly Record<string, unknown>[]
  readonly permissionModes?: readonly string[]
  readonly thinkingOptions?: readonly string[]
  readonly message?: string
}

export interface CodexhostOpenInput {
  readonly sessionId?: string
  readonly engine: CodexhostEngine
  readonly cwd: string
  readonly profile?: CodexhostProfile
  readonly sessionScope?: CodexhostSessionScope
  readonly permissionMode?: CodexhostDeepSeekPermissionMode
  readonly model?: string
  readonly thinkingOptionId?: string
  readonly models?: readonly CodexhostWorkerModelSpec[]
  readonly contextWindow?: number
  readonly maxTokens?: number
  readonly provider?: string
  readonly apiKey?: string
  readonly baseUrl?: string
  readonly apiProtocol?: 'openai-completions' | 'anthropic-messages'
  readonly mcpServers?: Readonly<Record<string, CodexhostMcpServerConfig>>
  readonly allowedTools?: readonly string[]
  readonly allowedAttachmentDir?: string
  readonly nativeSessionId?: string
  readonly systemPrompt?: string
  readonly endpoint?: string
  readonly environment?: Readonly<Record<string, string>>
  readonly timeoutMs?: number
  readonly requestTimeoutMs?: number
  readonly signal?: AbortSignal
  readonly executablePath?: string | null
  readonly harnessLaunch?: CodexhostHarnessLaunch | null
  readonly harnessAccount?: CodexhostHarnessAccountScope
  readonly dshHomeDir?: string
  readonly sessionsDir?: string
}

export interface CodexhostResumeInput {
  readonly sessionId: string
  readonly engine: CodexhostEngine
  readonly cwd?: string
  readonly profile?: CodexhostProfile
  readonly sessionScope?: CodexhostSessionScope
  readonly permissionMode?: CodexhostDeepSeekPermissionMode
  readonly model?: string
  readonly thinkingOptionId?: string
  readonly models?: readonly CodexhostWorkerModelSpec[]
  readonly contextWindow?: number
  readonly maxTokens?: number
  readonly provider?: string
  readonly apiKey?: string
  readonly baseUrl?: string
  readonly apiProtocol?: 'openai-completions' | 'anthropic-messages'
  readonly mcpServers?: Readonly<Record<string, CodexhostMcpServerConfig>>
  readonly allowedTools?: readonly string[]
  readonly allowedAttachmentDir?: string
  readonly nativeSessionId?: string
  readonly systemPrompt?: string
  readonly endpoint?: string
  readonly environment?: Readonly<Record<string, string>>
  readonly timeoutMs?: number
  readonly requestTimeoutMs?: number
  readonly signal?: AbortSignal
  readonly executablePath?: string | null
  readonly harnessLaunch?: CodexhostHarnessLaunch | null
  readonly harnessAccount?: CodexhostHarnessAccountScope
  readonly dshHomeDir?: string
  readonly sessionsDir?: string
}

export interface CodexhostSessionResult {
  readonly sessionId: string
  readonly engine: CodexhostEngine
  readonly profile: CodexhostProfile
  readonly allowedTools?: readonly string[]
  readonly priorTurnCount?: number
  readonly cwd?: string
  readonly sessionScope?: CodexhostSessionScope
  readonly vendorSessionId?: string
  readonly effectiveModel?: string
  readonly effectiveThinkingOptionId?: string
  readonly effectivePermissionModeId?: string
  readonly availableModels?: readonly string[]
}

export interface CodexhostSendInput {
  readonly sessionId: string
  readonly text: string
  readonly attachments?: readonly CodexhostTurnAttachmentInput[]
  readonly model?: string
  readonly thinkingOptionId?: string | null
  readonly permissionMode?: CodexhostDeepSeekPermissionMode
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface CodexhostSendResult {
  readonly sessionId: string
  readonly turnId: string
  readonly outcome?: string
  readonly text: string
  readonly actions?: readonly Record<string, unknown>[]
  readonly usage?: CodexhostUsageSnapshot
}

export interface CodexhostApprovalDecisionInput {
  readonly approvalId: string
  readonly decision: 'allow' | 'deny'
  readonly reason?: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface CodexhostQuestionResponseInput {
  readonly questionId: string
  readonly answers: Readonly<Record<string, readonly string[]>>
  readonly cancelled?: boolean
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface CodexhostPingResult {
  readonly ok: true
  readonly pid: number
  readonly uptimeMs: number
  readonly activeSessions: number
  readonly latencyMs: number
}

export type CodexhostHostStatus =
  | 'idle'
  | 'starting'
  | 'ready'
  | 'stopping'
  | 'suspended'
  | 'disposed'
  | 'crashed'

export interface CodexhostHostState {
  readonly status: CodexhostHostStatus
  readonly pid: number | null
  readonly activeSessions: readonly string[]
  readonly lastError: string | null
}

export interface CodexhostHostOptions {
  readonly appRoot: string
  readonly stateDir: string
  readonly isPackaged?: boolean
  readonly platform?: NodeJS.Platform
  readonly baseEnv?: NodeJS.ProcessEnv
  readonly userHome?: string
  readonly windowsCliExecution?: CodexhostWindowsExecutionInfo
  readonly resolveWindowsExecution?: () => Promise<CodexhostWindowsExecutionInfo> | CodexhostWindowsExecutionInfo
  readonly processElevated?: boolean
  readonly isProcessElevated?: () => boolean
  readonly getuid?: () => number | undefined
  readonly geteuid?: () => number | undefined
  readonly exists?: (targetPath: string) => boolean
  readonly ensureSafeDirectory?: (directory: string, label: string) => void
  readonly assertPathSafe?: (targetPath: string, label: string, options?: { readonly allowAsarInner?: boolean }) => void
  readonly forkWorker?: CodexhostForkWorker
  readonly killProcessTree?: (pid: number) => Promise<void> | void
  readonly inspectProcessIdentity?: (
    pid: number,
  ) => Promise<CodexhostProcessIdentity | null> | CodexhostProcessIdentity | null
  readonly killTrackedChild?: (child: CodexhostTrackedChildProcess) => Promise<void> | void
  readonly resolveClaudeCommand?: (options: {
    readonly executablePath?: string | null
    readonly env?: NodeJS.ProcessEnv
  }) => Promise<{ readonly executable: string; readonly argv: readonly string[]; readonly release?: () => Promise<void> }>
  readonly resolveHarnessLaunch?: () => Promise<CodexhostHarnessLaunch | null> | CodexhostHarnessLaunch | null
  readonly prepareHarnessDirs?: (input: CodexhostHarnessDirectoryInput) => Promise<CodexhostHarnessDirectoryOutput>
  readonly readyTimeoutMs?: number
  readonly shutdownTimeoutMs?: number
  readonly controlCommandTimeoutMs?: number
  readonly checkCommandTimeoutMs?: number
  readonly log?: (level: RuntimeLogLevel, event: string, message: string, detail?: unknown) => void
}

const DEFAULT_READY_TIMEOUT_MS = 15_000
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 750
// The graceful wait, tree command, surviving child checks and exit probes
// share one deadline. Reserve the tail for the worker handle and the probes.
const WINDOWS_WORKER_TREE_BUDGET_MS = 150
const WINDOWS_FORCE_CLEANUP_MS = 600
const WINDOWS_CLEANUP_TIMEOUT_MS = DEFAULT_SHUTDOWN_TIMEOUT_MS + WINDOWS_FORCE_CLEANUP_MS
// A single conversation has a 3 s force-stop guard. Leave room for the
// adapter to release resources, without changing the app shutdown deadline.
const WINDOWS_SESSION_STOP_MS = 2_800
const WINDOWS_SESSION_RETRY_RESERVE_MS = 500
const WINDOWS_CLEANUP_INCOMPLETE = '仍有托管进程未确认退出，将在下次清理时重试'
const DEFAULT_CONTROL_TIMEOUT_MS = 10_000
const DEFAULT_CHECK_TIMEOUT_MS = 30_000
const STDERR_TAIL_LIMIT_BYTES = 8 * 1024
const PROCESS_IDENTITY_TIME_TOLERANCE_MS = 5_000
const WINDOWS_BASH_BASENAME_RE = /^bash\.exe$/iu
const GIT_DIR_HINT_RE = /(?:^|[\\/])git(?:[\\/]|$)/iu

const BASE_WORKER_ENV_ALLOWLIST = new Set([
  'lang',
  'lc_all',
  'lc_ctype',
  'tz',
  'tmpdir',
  'tmp',
  'temp',
  'home',
  'user',
  'logname',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
])

const WINDOWS_WORKER_ENV_ALLOWLIST = new Set([
  'systemroot',
  'windir',
  'systemdrive',
  'os',
  'pathext',
  'processor_architecture',
  'number_of_processors',
  'userprofile',
  'homedrive',
  'homepath',
  'appdata',
  'localappdata',
  'programdata',
  'programfiles',
  'programfiles(x86)',
  'commonprogramfiles',
  'commonprogramfiles(x86)',
  'public',
  'username',
  'userdomain',
])

const BLOCKED_INJECTION_ENV_KEYS = new Set([
  'comspec',
  'node_options',
  'electron_run_as_node',
  'node_path',
  'node_extra_ca_certs',
  'node_use_system_ca',
  'openssl_conf',
  'ssl_cert_file',
  'ssl_cert_dir',
  'ld_preload',
  'ld_library_path',
  'git_askpass',
  'ssh_askpass',
  'psmodulepath',
  'pythonpath',
  'pythonhome',
  'pythonstartup',
  'rubyopt',
  'rubylib',
  'perl5opt',
  'perl5lib',
  'java_tool_options',
  'jdk_java_options',
  '_java_options',
  'browser',
  'npm_config_node_options',
  'bash_env',
  'env',
  'zdotdir',
])

const ASAR_COMPONENT_RE = /^(.+?\.asar)(?:([\\/])(.*))?$/iu
const WINDOWS_BATCH_EXTENSION_RE = /\.(?:cmd|bat|ps1)$/iu
const NODE_EXECUTABLE_BASENAME_RE = /^node(?:\.exe)?$/iu

function isBlockedEnvKey(key: string): boolean {
  const lowered = key.toLowerCase()
  return BLOCKED_INJECTION_ENV_KEYS.has(lowered) || lowered.startsWith('dyld_')
}

function readCaseInsensitiveEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === target && typeof value === 'string') {
      return value
    }
  }
  return undefined
}

function mergeLoopbackNoProxy(rawValue: string | undefined): string {
  const entries = new Set<string>()
  if (rawValue) {
    for (const part of rawValue.split(',')) {
      const trimmed = part.trim()
      if (trimmed) entries.add(trimmed)
    }
  }
  entries.add('127.0.0.1')
  entries.add('localhost')
  return [...entries].join(',')
}

function isAbsoluteForPlatform(targetPath: string, platform: NodeJS.Platform): boolean {
  if (!targetPath || /\0/u.test(targetPath)) return false
  return platform === 'win32'
    ? path.win32.isAbsolute(targetPath)
    : path.posix.isAbsolute(targetPath)
}

export function sanitizeCodexhostMessage(
  input: unknown,
  options: {
    readonly userHome?: string
    readonly sensitiveValues?: readonly string[]
  } = {},
): string {
  const raw = input instanceof Error
    ? input.message
    : typeof input === 'string'
      ? input
      : String(input ?? '')
  return redactDiagnosticText(raw, {
    userHome: options.userHome ?? os.homedir(),
    sensitiveValues: options.sensitiveValues,
  })
}

interface HostAttachmentRoot {
  readonly rawDir: string
  readonly realDir: string
}

function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPathWithinDir(rootDir: string, candidatePath: string, platform: NodeJS.Platform): boolean {
  const pathFlavor = platform === 'win32' ? path.win32 : path.posix
  const resolvedRoot = pathFlavor.resolve(rootDir)
  const resolvedCandidate = pathFlavor.resolve(candidatePath)
  const rel = pathFlavor.relative(resolvedRoot, resolvedCandidate)
  if (
    rel === '' ||
    rel === '.' ||
    rel === '..' ||
    rel.startsWith(`..${pathFlavor.sep}`) ||
    rel.startsWith('../') ||
    pathFlavor.isAbsolute(rel)
  ) {
    return false
  }
  return true
}

function resolveRealpathOrSelf(targetPath: string, platform: NodeJS.Platform): string {
  const pathFlavor = platform === 'win32' ? path.win32 : path.posix
  const resolved = pathFlavor.resolve(targetPath)
  try {
    const realFs = loadUnpatchedFs()
    const fn = typeof realFs.realpathSync?.native === 'function' ? realFs.realpathSync.native : realFs.realpathSync
    return fn(resolved)
  } catch {
    return resolved
  }
}

function sanitizeWorkerUsageSnapshot(raw: unknown): CodexhostUsageSnapshot | undefined {
  if (!isPlainObjectRecord(raw)) return undefined
  const keys = [
    'inputTokens',
    'outputTokens',
    'totalTokens',
    'cacheReadTokens',
    'cacheWriteTokens',
    'contextWindowTokens',
  ] as const
  const result: Record<string, number> = {}
  let definedCount = 0
  for (const key of keys) {
    if (!Object.hasOwn(raw, key) || raw[key] === undefined) continue
    const val = raw[key]
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
      return undefined
    }
    result[key] = val
    definedCount += 1
  }
  if (definedCount === 0) return undefined
  return result as CodexhostUsageSnapshot
}

function sanitizeQuestionItem(
  raw: unknown,
  sanitizeText: (value: unknown) => string,
): CodexhostQuestionItem | null {
  if (!isPlainObjectRecord(raw)) return null
  if (typeof raw.id !== 'string' || !raw.id.trim() || typeof raw.prompt !== 'string') return null
  if (raw.type === 'choice') {
    if (!Array.isArray(raw.options) || raw.options.length === 0) return null
    const optionsList: CodexhostQuestionOption[] = []
    for (const opt of raw.options) {
      if (!isPlainObjectRecord(opt) || typeof opt.value !== 'string' || typeof opt.label !== 'string') {
        return null
      }
      optionsList.push({
        value: opt.value,
        label: sanitizeText(opt.label),
        ...(typeof opt.description === 'string' ? { description: sanitizeText(opt.description) } : {}),
      })
    }
    return {
      id: raw.id,
      type: 'choice',
      prompt: sanitizeText(raw.prompt),
      options: optionsList,
      multiple: raw.multiple === true,
      allowOther: raw.allowOther === true,
      optional: raw.optional === true,
    }
  }
  if (raw.type === 'text') {
    return {
      id: raw.id,
      type: 'text',
      prompt: sanitizeText(raw.prompt),
      optional: raw.optional === true,
      secret: raw.secret === true,
    }
  }
  return null
}

function sanitizeQuestionRequestEvent(
  raw: Record<string, unknown>,
  sanitizeText: (value: unknown) => string,
): CodexhostQuestionRequestEvent | null {
  if (
    typeof raw.questionId !== 'string' ||
    !raw.questionId.trim() ||
    typeof raw.sessionId !== 'string' ||
    !raw.sessionId.trim() ||
    !Array.isArray(raw.questions) ||
    raw.questions.length === 0
  ) {
    return null
  }
  const questions: CodexhostQuestionItem[] = []
  for (const item of raw.questions) {
    const sanitized = sanitizeQuestionItem(item, sanitizeText)
    if (!sanitized) return null
    questions.push(sanitized)
  }
  return {
    type: 'questionRequest',
    questionId: raw.questionId,
    sessionId: raw.sessionId,
    ...(typeof raw.requestId === 'string' ? { requestId: raw.requestId } : {}),
    ...(typeof raw.turnId === 'string' ? { turnId: raw.turnId } : {}),
    ...(typeof raw.title === 'string' && raw.title.trim() ? { title: sanitizeText(raw.title) } : {}),
    questions,
  }
}

export function resolveCodexhostWorkerBundlePath(appRoot: string): string {
  const normalizedRoot = path.resolve(appRoot)
  const expectedDir = path.resolve(normalizedRoot, 'dist-codexhost')
  const candidate = path.resolve(normalizedRoot, 'dist-codexhost', 'worker.cjs')
  if (path.dirname(candidate) !== expectedDir || path.basename(candidate) !== 'worker.cjs') {
    throw new CodexhostHostError('bundleMissing', '非法的 CodexHost worker 入口路径')
  }
  return candidate
}

/**
 * 在 Windows 与 POSIX 上强制核验宿主与 worker 仅运行在普通用户权限下。
 */
export async function assertCodexhostOrdinaryUser(options: {
  readonly isPackaged?: boolean
  readonly platform?: NodeJS.Platform
  readonly windowsCliExecution?: CodexhostWindowsExecutionInfo
  readonly resolveWindowsExecution?: () => Promise<CodexhostWindowsExecutionInfo> | CodexhostWindowsExecutionInfo
  readonly processElevated?: boolean
  readonly isProcessElevated?: () => boolean
  readonly env?: NodeJS.ProcessEnv
  readonly getuid?: () => number | undefined
  readonly geteuid?: () => number | undefined
} = {}): Promise<void> {
  const platform = options.platform ?? process.platform
  if (platform === 'win32') {
    if (options.processElevated === true || options.isProcessElevated?.() === true) {
      throw new CodexhostHostError('privilegeRejected', 'CodexHost 仅允许在普通用户权限下运行，已拒绝在提权会话中启动')
    }
    const execution = options.windowsCliExecution ?? await (
      options.resolveWindowsExecution
        ? options.resolveWindowsExecution()
        : resolveWindowsCliExecutionModeDetailed({
            isPackaged: options.isPackaged ?? false,
            platform,
          })
    )
    if (execution.mode !== 'same-user' || execution.highIntegrity === true) {
      throw new CodexhostHostError('privilegeRejected', 'CodexHost 仅允许在普通用户权限下运行，已拒绝在高完整性或仅限提权模式下启动')
    }
    return
  }

  const uid = options.getuid ? options.getuid() : process.getuid?.()
  const euid = options.geteuid ? options.geteuid() : process.geteuid?.()
  if (uid === 0 || euid === 0) {
    throw new CodexhostHostError('privilegeRejected', 'CodexHost 仅允许在普通用户权限下运行，已拒绝以 root 权限启动')
  }
}

function tryValidateExistingGitBash(candidate: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return undefined
  const trimmed = candidate.trim()
  if (!trimmed || /[\r\n\0]/u.test(trimmed)) return undefined
  if (!path.win32.isAbsolute(trimmed)) return undefined
  if (!WINDOWS_BASH_BASENAME_RE.test(path.win32.basename(trimmed))) return undefined
  try {
    return resolveAndValidateExecutablePath(
      trimmed,
      'Git Bash 可执行文件',
      platform,
      (targetPath, pathLabel) => assertCodexhostPathSafe(targetPath, pathLabel, { platform }),
      { requireExisting: true },
    )
  } catch {
    return undefined
  }
}

function appendGitBashCandidatesFromDir(dir: string, target: string[]): void {
  target.push(
    path.win32.join(dir, 'bash.exe'),
    path.win32.join(dir, '..', 'bin', 'bash.exe'),
    path.win32.join(dir, '..', 'usr', 'bin', 'bash.exe'),
    path.win32.join(dir, '..', '..', 'bin', 'bash.exe'),
    path.win32.join(dir, '..', '..', 'usr', 'bin', 'bash.exe'),
  )
}

/**
 * 在 Windows 上解析并安全核验可用的 Git Bash（`bash.exe`），供隔离 worker 透传 `CLAUDE_CODE_GIT_BASH_PATH`；
 * 只读取传入的 `baseEnv`，保持 worker 自身 `PATH` 仅含系统目录（I2 / 2657-10）。
 */
export function resolveWindowsGitBashPath(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== 'win32') return undefined

  const explicit = readCaseInsensitiveEnvValue(baseEnv, 'CLAUDE_CODE_GIT_BASH_PATH')
  if (explicit) {
    const validatedExplicit = tryValidateExistingGitBash(explicit, platform)
    if (validatedExplicit) return validatedExplicit
  }

  const candidates: string[] = []
  const rawPath = readCaseInsensitiveEnvValue(baseEnv, 'PATH')
  if (rawPath && !/[\r\n\0]/u.test(rawPath)) {
    for (const rawEntry of rawPath.split(path.win32.delimiter)) {
      const entry = rawEntry.trim().replace(/^"(.*)"$/u, '$1')
      if (!entry || !path.win32.isAbsolute(entry)) continue
      const gitExe = path.win32.join(entry, 'git.exe')
      let hasGitExe = false
      try {
        const gitStat = fs.lstatSync(gitExe)
        hasGitExe = gitStat.isFile() || gitStat.isSymbolicLink()
      } catch {
        hasGitExe = false
      }
      if (hasGitExe) {
        appendGitBashCandidatesFromDir(entry, candidates)
        try {
          const realpathNative = typeof fs.realpathSync?.native === 'function'
            ? fs.realpathSync.native
            : fs.realpathSync
          const realGitDir = path.win32.dirname(realpathNative(gitExe))
          if (!sameNormalizedPath(realGitDir, entry, platform)) {
            appendGitBashCandidatesFromDir(realGitDir, candidates)
          }
        } catch {
          // 无法解析真实路径时仅使用原始目录推算候选。
        }
      } else if (GIT_DIR_HINT_RE.test(entry)) {
        // 避免误拾 C:\Windows\System32\bash.exe 等非 Git 目录下的 bash 启动器。
        candidates.push(path.win32.join(entry, 'bash.exe'))
      }
    }
  }

  for (const envKey of ['ProgramFiles', 'ProgramFiles(x86)'] as const) {
    const root = readCaseInsensitiveEnvValue(baseEnv, envKey)?.trim()
    if (root && path.win32.isAbsolute(root) && !/[\r\n\0]/u.test(root)) {
      candidates.push(
        path.win32.join(root, 'Git', 'bin', 'bash.exe'),
        path.win32.join(root, 'Git', 'usr', 'bin', 'bash.exe'),
      )
    }
  }

  const localAppData = readCaseInsensitiveEnvValue(baseEnv, 'LocalAppData')?.trim()
  if (localAppData && path.win32.isAbsolute(localAppData) && !/[\r\n\0]/u.test(localAppData)) {
    candidates.push(
      path.win32.join(localAppData, 'Programs', 'Git', 'bin', 'bash.exe'),
      path.win32.join(localAppData, 'Programs', 'Git', 'usr', 'bin', 'bash.exe'),
    )
  }

  const seen = new Set<string>()
  for (const candidate of candidates) {
    const key = candidate.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const validated = tryValidateExistingGitBash(candidate, platform)
    if (validated) return validated
  }
  return undefined
}

function buildMinimalSystemCommandEnvironment(
  platform: NodeJS.Platform,
  baseEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== 'string') continue
    const lowered = key.toLowerCase()
    if (isBlockedEnvKey(key)) continue
    const allowed = BASE_WORKER_ENV_ALLOWLIST.has(lowered)
      || (platform === 'win32' && WINDOWS_WORKER_ENV_ALLOWLIST.has(lowered))
    if (allowed) {
      env[key] = value
    }
  }

  if (platform === 'win32') {
    const systemRoot = readCaseInsensitiveEnvValue(baseEnv, 'SystemRoot')
      ?? readCaseInsensitiveEnvValue(baseEnv, 'windir')
    for (const existingKey of Object.keys(env)) {
      if (existingKey.toLowerCase() === 'path') {
        delete env[existingKey]
      }
    }
    if (systemRoot && /^[A-Za-z]:[\\/]/u.test(systemRoot) && !/[\r\n\0]/u.test(systemRoot)) {
      const cleanRoot = systemRoot.replace(/[\\/]+$/u, '')
      env.PATH = `${path.win32.join(cleanRoot, 'System32')}${path.win32.delimiter}${cleanRoot}`
    }
  } else {
    const inheritedPath = readCaseInsensitiveEnvValue(baseEnv, 'PATH')
    for (const existingKey of Object.keys(env)) {
      if (existingKey.toLowerCase() === 'path') {
        delete env[existingKey]
      }
    }
    env.PATH = inheritedPath && !/[\r\n\0]/u.test(inheritedPath)
      ? inheritedPath
      : '/usr/local/bin:/usr/bin:/bin'
  }
  return env
}

/**
 * 从空对象 `{}` 起步构建 worker 进程环境变量，严防凭证与注入键透传（I2）。
 */
export function buildCodexhostWorkerEnvironment(options: {
  readonly stateDir: string
  readonly platform?: NodeJS.Platform
  readonly baseEnv?: NodeJS.ProcessEnv
}): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform
  const baseEnv = options.baseEnv ?? process.env
  const env = buildMinimalSystemCommandEnvironment(platform, baseEnv)

  if (platform === 'win32') {
    const gitBashPath = resolveWindowsGitBashPath(baseEnv, platform)
    if (gitBashPath) {
      env.CLAUDE_CODE_GIT_BASH_PATH = gitBashPath
    }
  }

  let existingNoProxy: string | undefined
  for (const existingKey of Object.keys(env)) {
    if (existingKey.toLowerCase() === 'no_proxy') {
      existingNoProxy = env[existingKey]
      delete env[existingKey]
    }
  }
  const mergedNoProxy = mergeLoopbackNoProxy(existingNoProxy)
  env.NO_PROXY = mergedNoProxy
  env.no_proxy = mergedNoProxy

  env.XINGMANG_CODEXHOST_STATE_DIR = options.stateDir
  env.XINGMANG_CODEXHOST_REQUIRE_ABSOLUTE_EXECUTABLES = '1'
  return env
}

function loadUnpatchedFs(): typeof fs {
  try {
    // Electron 主进程会对 node:fs 打上 ASAR 补丁，导致 *.asar 文件在 realpath/lstat 下表现为虚拟目录。
    // 校验 .asar 本体时使用 original-fs 读取真实磁盘节点；非 Electron 环境回退 node:fs。
    return moduleRequire('original-fs') as typeof fs
  } catch {
    return fs
  }
}

function sameNormalizedPath(left: string, right: string, platform: NodeJS.Platform): boolean {
  const pathFlavor = platform === 'win32' ? path.win32 : path.posix
  const resolvedLeft = pathFlavor.normalize(left)
  const resolvedRight = pathFlavor.normalize(right)
  return platform === 'win32'
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight
}

/**
 * 校验文件或目录路径为绝对路径且不含符号链接/目录联接；对包内 app.asar 仅放行 `.asar` 内逻辑子路径。
 */
export function assertCodexhostPathSafe(
  targetPath: string,
  label: string,
  options: {
    readonly allowAsarInner?: boolean
    readonly platform?: NodeJS.Platform
    readonly userHome?: string
    readonly sensitiveValues?: readonly string[]
  } = {},
): void {
  const platform = options.platform ?? process.platform
  if (!isAbsoluteForPlatform(targetPath, platform)) {
    throw new CodexhostHostError('pathUnsafe', `${label}必须是绝对路径`)
  }
  try {
    if (options.allowAsarInner) {
      const asarMatch = ASAR_COMPONENT_RE.exec(targetPath)
      if (asarMatch) {
        const pathFlavor = platform === 'win32' ? path.win32 : path.posix
        const archivePath = asarMatch[1]
        const innerRelative = asarMatch[3] ?? ''
        const innerSegments = innerRelative.split(/[\\/]+/u).filter(Boolean)
        if (innerSegments.some((segment) => segment === '.' || segment === '..')) {
          throw new CodexhostHostError('pathUnsafe', `${label}包含越界路径段`)
        }
        const parentDir = pathFlavor.dirname(archivePath)
        assertNoReparseComponents(parentDir, label)
        const realFs = loadUnpatchedFs()
        let archiveStat: fs.Stats
        try {
          archiveStat = realFs.lstatSync(archivePath)
        } catch (lstatError) {
          if ((lstatError as NodeJS.ErrnoException).code === 'ENOENT') {
            return
          }
          throw lstatError
        }
        if (archiveStat.isSymbolicLink()) {
          throw new CodexhostHostError('pathUnsafe', `${label}不能经过符号链接或目录联接`)
        }
        if (!archiveStat.isFile()) {
          throw new CodexhostHostError('pathUnsafe', `${label}对应的归档路径不是普通文件`)
        }
        if (typeof archiveStat.nlink === 'number' && archiveStat.nlink > 1) {
          throw new CodexhostHostError('pathUnsafe', `${label}不能经过硬链接`)
        }
        const realpathNative = typeof realFs.realpathSync?.native === 'function'
          ? realFs.realpathSync.native
          : realFs.realpathSync
        const realArchive = realpathNative(archivePath)
        const realParent = realpathNative(parentDir)
        const expectedArchive = pathFlavor.join(realParent, pathFlavor.basename(archivePath))
        if (!sameNormalizedPath(realArchive, expectedArchive, platform)) {
          throw new CodexhostHostError('pathUnsafe', `${label}不能经过符号链接或目录联接`)
        }
        return
      }
    }
    assertNoReparseComponents(targetPath, label)
  } catch (error) {
    if (error instanceof CodexhostHostError) throw error
    throw new CodexhostHostError(
      'pathUnsafe',
      sanitizeCodexhostMessage(error, {
        userHome: options.userHome,
        sensitiveValues: options.sensitiveValues,
      }),
      { cause: error },
    )
  }
}

function resolveAndValidateExecutablePath(
  executablePath: string,
  label: string,
  platform: NodeJS.Platform,
  pathCheck: (targetPath: string, pathLabel: string) => void,
  options: { readonly requireExisting?: boolean } = {},
): string {
  if (!isAbsoluteForPlatform(executablePath, platform)) {
    throw new CodexhostHostError('executableInvalid', `${label}必须是绝对路径`)
  }
  if (platform === 'win32' && WINDOWS_BATCH_EXTENSION_RE.test(executablePath)) {
    throw new CodexhostHostError('executableInvalid', `${label}禁止使用 .cmd/.bat/.ps1 包装脚本`)
  }

  let initialStat: fs.Stats
  try {
    initialStat = fs.lstatSync(executablePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      if (options.requireExisting) {
        throw new CodexhostHostError('executableInvalid', `${label}不存在`, { cause: error })
      }
      pathCheck(executablePath, label)
      return executablePath
    }
    throw new CodexhostHostError('executableInvalid', `${label}无法访问`, { cause: error })
  }

  if (!initialStat.isSymbolicLink()) {
    if (!initialStat.isFile()) {
      throw new CodexhostHostError('executableInvalid', `${label}必须是普通文件`)
    }
    pathCheck(executablePath, label)
  } else {
    const parentDir = (platform === 'win32' ? path.win32 : path.posix).dirname(executablePath)
    if (parentDir && parentDir !== executablePath) {
      pathCheck(parentDir, label)
    }
  }

  let realTarget: string
  try {
    const realpathNative = typeof fs.realpathSync?.native === 'function'
      ? fs.realpathSync.native
      : fs.realpathSync
    realTarget = realpathNative(executablePath)
  } catch (error) {
    throw new CodexhostHostError('executableInvalid', `${label}符号链接目标不存在或无法解析`, { cause: error })
  }

  if (!isAbsoluteForPlatform(realTarget, platform)) {
    throw new CodexhostHostError('executableInvalid', `${label}真实路径必须是绝对路径`)
  }
  if (platform === 'win32' && WINDOWS_BATCH_EXTENSION_RE.test(realTarget)) {
    throw new CodexhostHostError('executableInvalid', `${label}真实目标禁止使用 .cmd/.bat/.ps1 包装脚本`)
  }

  let targetStat: fs.Stats
  try {
    targetStat = fs.lstatSync(realTarget)
  } catch (error) {
    throw new CodexhostHostError('executableInvalid', `${label}真实目标不可访问`, { cause: error })
  }
  if (!targetStat.isFile() || targetStat.isSymbolicLink()) {
    throw new CodexhostHostError('executableInvalid', `${label}真实目标必须是普通文件`)
  }

  pathCheck(realTarget, label)
  return realTarget
}

/**
 * 在宿主侧提前解析并核验引擎可执行文件；禁止将 PATH 查找留给 worker 或子进程。
 */
export async function resolveCodexhostEngineExecutable(
  engine: CodexhostEngine,
  options: {
    readonly platform?: NodeJS.Platform
    readonly env?: NodeJS.ProcessEnv
    readonly executablePath?: string | null
    readonly harnessLaunch?: CodexhostHarnessLaunch | null
    readonly resolveClaudeCommand?: CodexhostHostOptions['resolveClaudeCommand']
    readonly resolveHarnessLaunch?: CodexhostHostOptions['resolveHarnessLaunch']
    readonly assertPathSafe?: (targetPath: string, label: string) => void
    readonly userHome?: string
    readonly sensitiveValues?: readonly string[]
  } = {},
): Promise<CodexhostResolvedEngineExecutable> {
  const platform = options.platform ?? process.platform
  const checkPath = options.assertPathSafe
    ?? ((targetPath: string, pathLabel: string) =>
      assertCodexhostPathSafe(targetPath, pathLabel, {
        platform,
        userHome: options.userHome,
        sensitiveValues: options.sensitiveValues,
      }))

  if (engine === 'claude') {
    let resolved: { readonly executable: string; readonly argv: readonly string[]; readonly release?: () => Promise<void> }
    try {
      resolved = options.resolveClaudeCommand
        ? await options.resolveClaudeCommand({ executablePath: options.executablePath, env: options.env })
        : await resolveCliCommand('claude', options.env ?? {}, 'same-user', {
            platform,
            ...(options.executablePath !== undefined ? { executablePath: options.executablePath } : {}),
          })
    } catch (error) {
      if (error instanceof CodexhostHostError) throw error
      throw new CodexhostHostError(
        'executableInvalid',
        sanitizeCodexhostMessage(error, {
          userHome: options.userHome,
          sensitiveValues: options.sensitiveValues,
        }),
        { cause: error },
      )
    }

    try {
      const validatedExecutable = resolveAndValidateExecutablePath(
        resolved.executable,
        'Claude Code 可执行文件',
        platform,
        checkPath,
      )
      if (resolved.argv.length === 0) {
        return {
          command: validatedExecutable,
          ...(resolved.release ? { release: resolved.release } : {}),
        }
      }
      if (resolved.argv.length === 1) {
        const base = (platform === 'win32' ? path.win32 : path.posix).basename(resolved.executable)
        if (!NODE_EXECUTABLE_BASENAME_RE.test(base)) {
          throw new CodexhostHostError('executableInvalid', 'Claude Code 包装启动仅允许通过 Node.js 运行受信任脚本')
        }
        const validatedScript = resolveAndValidateExecutablePath(
          resolved.argv[0],
          'Claude Code 入口脚本',
          platform,
          checkPath,
        )
        return {
          command: validatedExecutable,
          commandArgs: [validatedScript],
          nodeRuntimePath: validatedExecutable,
          ...(resolved.release ? { release: resolved.release } : {}),
        }
      }
      throw new CodexhostHostError('executableInvalid', 'Claude Code 仅允许绝对可执行路径或 [node, cliScript] 包装')
    } catch (error) {
      await resolved.release?.().catch(() => undefined)
      throw error
    }
  }

  let launch: CodexhostHarnessLaunch | null | undefined
  try {
    launch = options.harnessLaunch ?? await options.resolveHarnessLaunch?.()
  } catch (error) {
    if (error instanceof CodexhostHostError) throw error
    throw new CodexhostHostError(
      'executableInvalid',
      sanitizeCodexhostMessage(error, {
        userHome: options.userHome,
        sensitiveValues: options.sensitiveValues,
      }),
      { cause: error },
    )
  }

  if (!launch || !launch.nodeExecutable || !launch.entrypoint) {
    throw new CodexhostHostError('executableInvalid', '未找到已就绪的 DeepSeek Harness 或 Node.js 运行时')
  }

  const validatedNode = resolveAndValidateExecutablePath(
    launch.nodeExecutable,
    'DeepSeek Harness Node.js 运行时',
    platform,
    checkPath,
  )
  const validatedEntrypoint = resolveAndValidateExecutablePath(
    launch.entrypoint,
    'DeepSeek Harness 入口脚本',
    platform,
    checkPath,
  )
  return {
    command: validatedNode,
    commandArgs: ['--no-global-search-paths', validatedEntrypoint],
    nodeRuntimePath: validatedNode,
  }
}

function defaultForkWorker(
  modulePath: string,
  args: string[] = [],
  options: ForkOptions = {},
): CodexhostWorkerProcess {
  // 按需加载 Electron，避免无 Electron 环境的纯单测在模块顶层报错。
  const electron = moduleRequire('electron') as typeof import('electron')
  if (!electron?.utilityProcess || typeof electron.utilityProcess.fork !== 'function') {
    throw new CodexhostHostError('workerStartFailed', '当前运行时缺少 Electron utilityProcess.fork 能力')
  }
  return electron.utilityProcess.fork(modulePath, args, options)
}

function windowsTimeLeft(deadline: number): number {
  return Math.max(0, Math.floor(deadline - performance.now()))
}

// A late dependency result must never resume a timed-out cleanup. System
// commands use execFile's own timeout and wait for the command to exit.
async function withWindowsDeadline<T>(deadline: number, run: () => T | Promise<T>): Promise<T> {
  const remaining = windowsTimeLeft(deadline)
  const timeout = new CodexhostHostError('workerTimeout', '等待托管进程清理超时')
  if (!remaining) throw timeout
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(timeout), remaining) }),
      run(),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function windowsCleanupPaths() {
  // Only System32 is needed here. Resolving all known folders would launch
  // synchronous registry queries on the shutdown path.
  const root = resolveWindowsSystemRoot()
  const system32 = path.win32.join(root, 'System32')
  return {
    taskkill: path.win32.join(system32, 'taskkill.exe'),
    powershell: path.win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    env: {
      SystemRoot: root,
      WINDIR: root,
      PATH: system32,
      PSModulePath: path.win32.join(system32, 'WindowsPowerShell', 'v1.0', 'Modules'),
    },
  }
}

function windowsProcessHasExited(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    // Access denied and other probe failures do not establish that the PID is free.
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

async function defaultKillProcessTree(
  pid: number,
  platform: NodeJS.Platform,
  worker?: CodexhostWorkerProcess,
  deadline = performance.now() + WINDOWS_WORKER_TREE_BUDGET_MS,
): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return

  if (platform === 'win32') {
    const { taskkill, env } = windowsCleanupPaths()
    if (pid === process.pid || (worker && worker.pid !== pid) || windowsProcessHasExited(pid)) return
    const timeout = windowsTimeLeft(deadline)
    if (!timeout) return
    await new Promise<void>((resolve) => {
      execFile(
        taskkill,
        ['/PID', String(pid), '/T', '/F'],
        { env, windowsHide: true, timeout },
        () => resolve(),
      )
    })
    return
  }

  try {
    process.kill(-pid, 'SIGKILL')
    return
  } catch {
    // 非独立进程组时回退为单 PID 强杀。
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // 进程已退出时忽略 ESRCH。
  }
}

function escapeRegExpForToken(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function matchesCommandToken(normalizedActual: string, token: string): boolean {
  if (!token) return false
  if (normalizedActual === token) return true
  const pattern = new RegExp(`(?:^|[\\s/"'\\\\])${escapeRegExpForToken(token)}(?:$|[\\s"'\\\\])`, 'iu')
  return pattern.test(normalizedActual)
}

type WindowsChildStatus = 'unknown' | 'gone' | 'mismatch' | 'match'

function windowsChildStatus(
  child: CodexhostTrackedChildProcess,
  identity: CodexhostProcessIdentity | null | undefined,
): WindowsChildStatus {
  if (!identity || identity.pid !== child.pid || !Number.isSafeInteger(child.pid) || child.pid <= 0) return 'unknown'
  if (identity.exists === false) return 'gone'
  // Windows supplies the image path, not arbitrary command-line tokens.
  // Neither the image nor an approximate creation time alone establishes ownership.
  const started = Number(identity.startTimeId)
  const expected = child.command.trim().replace(/\\/gu, '/').toLowerCase()
  const actual = identity.commandLine?.trim().replace(/\\/gu, '/').toLowerCase()
  if (
    identity.exists !== true || !expected || !actual || child.pid === process.pid
    || !Number.isSafeInteger(child.startedAtMs) || child.startedAtMs <= 0
    || !/^\d+$/u.test(identity.startTimeId ?? '') || !Number.isSafeInteger(started) || started <= 0
  ) return 'unknown'
  // For worker reports both timestamps are upper bounds. The worker samples
  // its clock after spawn returns, before the host receives the message.
  if (child.recordedAtMs !== undefined && started > Math.min(child.startedAtMs, child.recordedAtMs)) return 'mismatch'
  if (Math.abs(started - child.startedAtMs) > PROCESS_IDENTITY_TIME_TOLERANCE_MS) return 'mismatch'
  if (actual === expected) return 'match'
  // Custom inspectors can report a bare launcher followed by its arguments.
  return !expected.includes('/') && actual.startsWith(expected + ' ') ? 'match' : 'mismatch'
}

export function matchesTrackedChildIdentity(
  child: CodexhostTrackedChildProcess,
  identity: CodexhostProcessIdentity | null | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'win32') return windowsChildStatus(child, identity) === 'match'
  if (!identity || !identity.exists) return false

  let verifiedFieldCount = 0
  if (identity.startTimeId !== undefined) {
    const raw = identity.startTimeId.trim()
    const parsedMs = /^\d+(?:\.\d+)?$/u.test(raw) ? Number(raw) : Date.parse(raw)
    if (!Number.isFinite(parsedMs) || parsedMs <= 0) {
      return false
    }
    if (Math.abs(parsedMs - child.startedAtMs) > PROCESS_IDENTITY_TIME_TOLERANCE_MS) {
      return false
    }
    verifiedFieldCount += 1
  }

  if (identity.commandLine !== undefined) {
    const normalizedActual = identity.commandLine.trim().replace(/\\/gu, '/').toLowerCase()
    if (!normalizedActual) {
      return false
    }
    const normalizedExpected = child.command.trim().replace(/\\/gu, '/').toLowerCase()
    const expectedBase = path.posix.basename(normalizedExpected)
    const expectedStem = expectedBase.replace(/\.exe$/iu, '')
    const matches =
      normalizedActual.includes(normalizedExpected)
      || matchesCommandToken(normalizedActual, expectedBase)
      || (expectedStem.length >= 2 && matchesCommandToken(normalizedActual, expectedStem))
    if (!matches) {
      return false
    }
    verifiedFieldCount += 1
  }

  return verifiedFieldCount > 0
}

function inspectLinuxProcessIdentity(pid: number): CodexhostProcessIdentity | null {
  try {
    const rawStat = fs.readFileSync(`/proc/${String(pid)}/stat`, 'utf8')
    const rightParen = rawStat.lastIndexOf(')')
    if (rightParen < 0) return null
    const fields = rawStat.slice(rightParen + 2).trim().split(/\s+/u)
    const state = fields[0]
    if (state === 'Z') {
      return { pid, exists: false }
    }
    const startTicks = Number(fields[19])
    const rawProcStat = fs.readFileSync('/proc/stat', 'utf8')
    const btimeMatch = /^btime\s+(\d+)/mu.exec(rawProcStat)
    if (!Number.isFinite(startTicks) || !btimeMatch) return null
    const btimeSeconds = Number(btimeMatch[1])
    const startTimeMs = Math.round(btimeSeconds * 1000 + startTicks * 10)

    let commandLine = ''
    try {
      const cmdBuf = fs.readFileSync(`/proc/${String(pid)}/cmdline`)
      commandLine = cmdBuf.toString('utf8').split('\0').filter(Boolean).join(' ').trim()
    } catch {
      // 回退至 /proc/<pid>/comm。
    }
    if (!commandLine) {
      try {
        commandLine = fs.readFileSync(`/proc/${String(pid)}/comm`, 'utf8').trim()
      } catch {
        // 忽略 comm 读取失败。
      }
    }
    return {
      pid,
      exists: true,
      startTimeId: String(startTimeMs),
      ...(commandLine ? { commandLine } : {}),
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ESRCH') {
      return { pid, exists: false }
    }
    return null
  }
}

export function interpretDarwinPsOutput(
  pid: number,
  error: { readonly code?: number | string | null; readonly killed?: boolean; readonly signal?: NodeJS.Signals | null } | null,
  stdout: string | Buffer | null | undefined,
  stderr?: string | Buffer | null | undefined,
): CodexhostProcessIdentity | null {
  const trimmed = String(stdout ?? '').trim()
  if (!trimmed) {
    const stderrText = String(stderr ?? '').trim()
    if (stderrText) return null
    if (!error) return { pid, exists: false }
    if (error.killed || error.signal) return null
    if (error.code === 1) return { pid, exists: false }
    return null
  }
  const firstLine = trimmed.split(/\r?\n/u)[0]?.trim() ?? ''
  const match = /^([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/u.exec(firstLine)
  if (!match) {
    return null
  }
  const parsedMs = Date.parse(`${match[1].replace(/\s+/gu, ' ')} UTC`)
  if (!Number.isFinite(parsedMs) || parsedMs <= 0) {
    return null
  }
  return {
    pid,
    exists: true,
    startTimeId: String(parsedMs),
    commandLine: match[2].trim(),
  }
}

async function inspectDarwinProcessIdentity(pid: number): Promise<CodexhostProcessIdentity | null> {
  return await new Promise<CodexhostProcessIdentity | null>((resolve) => {
    execFile(
      '/bin/ps',
      ['-p', String(pid), '-o', 'lstart=,args='],
      {
        env: {
          PATH: '/bin:/usr/bin',
          TZ: 'UTC',
          LANG: 'C',
          LC_ALL: 'C',
        },
        timeout: 500,
      },
      (error, stdout, stderr) => {
        resolve(interpretDarwinPsOutput(pid, error, stdout, stderr))
      },
    )
  })
}

function parseWindowsIdentities(output: string, pids: readonly number[]): Map<number, CodexhostProcessIdentity | null> {
  const results = new Map<number, CodexhostProcessIdentity | null>()
  const parsed: unknown = JSON.parse(output)
  if (!Array.isArray(parsed)) return results
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue
    const { pid, exists, startTimeId, commandLine } = item as Record<string, unknown>
    if (typeof pid !== 'number' || !pids.includes(pid) || typeof exists !== 'boolean') continue
    if (results.has(pid)) {
      results.set(pid, null)
      continue
    }
    results.set(pid, {
      pid,
      exists,
      ...(typeof startTimeId === 'string' ? { startTimeId } : {}),
      ...(typeof commandLine === 'string' ? { commandLine } : {}),
    })
  }
  return results
}

async function inspectWindowsProcessIdentitiesBatch(
  pids: readonly number[],
  deadline: number,
  shouldStop?: (identity: CodexhostProcessIdentity) => boolean,
): Promise<Map<number, CodexhostProcessIdentity | null>> {
  const validPids = pids.filter((pid) => Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff)
  if (!validPids.length || !windowsTimeLeft(deadline)) return new Map()

  // Keep the OS handles open while the host checks the snapshot and tries
  // taskkill /T. Only the verified subset may receive the handle fallback.
  // No command line or path from a worker is ever evaluated by PowerShell.
  // Loading even the standard cmdlets can exhaust the shutdown deadline.
  // Only load them under application control, where PowerShell forbids
  // calling Process.GetProcessById and Kill directly.
  const script = [
    powerShellUtf8OutputStatement,
    "$restricted = $ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage'",
    `if ($restricted) { ${buildPowerShellModuleImportStatement(['Microsoft.PowerShell.Management'])} }`,
    "$ErrorActionPreference = 'Stop'",
    '$handles = @{}',
    `$out = foreach ($id in @(${validPids.join(',')})) {`,
    `  $gone = '{"pid":' + $id + ',"exists":false}'`,
    '  try {',
    '    if ($restricted) {',
    '      try { $p = Get-Process -Id $id -ErrorAction Stop } catch {',
    "        if ($_.FullyQualifiedErrorId -like 'NoProcessFoundForGivenId,*') { $gone }",
    '        continue',
    '      }',
    '    } else {',
    // An ArgumentException from any later read does not establish absence.
    '      try { $p = [System.Diagnostics.Process]::GetProcessById($id) }',
    '      catch [System.ArgumentException] { $gone; continue }',
    '    }',
    '    $null = $p.Handle',
    '    if ($p.HasExited) { $gone; continue }',
    '    $handles[$id] = $p',
    '    $ticks = $p.StartTime.ToUniversalTime().Ticks - 621355968000000000L',
    '    $ms = [long](($ticks - $ticks % 10000) / 10000)',
    // Reject characters that cannot occur in a Windows image path before
    // escaping its backslashes for the single-line JSON snapshot.
    '    $image = $p.MainModule.FileName',
    String.raw`    if (!$image -or $image -match '["\x00-\x1f]') { continue }`,
    String.raw`    $image = $image.Replace('\', '\\')`,
    `    '{"pid":' + $id + ',"exists":true,"startTimeId":"' + $ms + '","commandLine":"' + $image + '"}'`,
    '  } catch {}',
    '}',
    ...buildPowerShellJsonOutputStatements("'[' + ($out -join ',') + ']'"),
    ...(shouldStop ? [
      'foreach ($line in $input) {',
      '  foreach ($id in ($line -split ",")) {',
      '    if (!$id) { continue }',
      '    $p = $handles[[int]$id]',
      '    try {',
      '      if (!$p -or $p.HasExited) { continue }',
      '      if ($restricted) { Stop-Process -InputObject $p -Force -ErrorAction Stop }',
      '      else { $p.Kill() }',
      '    } catch {}',
      '  }',
      '}',
    ] : []),
  ].join('\n')

  try {
    const { powershell, env } = windowsCleanupPaths()
    const timeout = windowsTimeLeft(deadline)
    if (!timeout) return new Map()
    const output = await new Promise<string>((resolve) => {
      const probe = execFile(
        powershell,
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
        { env, windowsHide: true, timeout, maxBuffer: 256 * 1024 },
        (error, stdout, stderr) => resolve(error || stderr.trim() ? '' : stdout),
      )
      if (!shouldStop) return
      probe.stdin?.on('error', () => undefined)
      let line = ''
      const reply = async () => {
        const snapshot = parseWindowsIdentities(line, validPids)
        const approved: CodexhostProcessIdentity[] = []
        for (const identity of snapshot.values()) {
          if (identity && shouldStop(identity)) approved.push(identity)
        }
        // Preserve time to signal the already open handles and observe exit.
        const treeDeadline = Math.min(deadline - 100, performance.now() + WINDOWS_WORKER_TREE_BUDGET_MS)
        if (!probe.killed && windowsTimeLeft(treeDeadline)) {
          await Promise.allSettled(approved.map(({ pid }) => defaultKillProcessTree(pid, 'win32', undefined, treeDeadline)))
        }
        if (!probe.killed && windowsTimeLeft(deadline)) {
          probe.stdin?.end(approved.filter(shouldStop).map(({ pid }) => pid).join(',') + '\n')
        }
      }
      const onData = (chunk: string) => {
        line += chunk
        if (!line.includes('\n')) return
        probe.stdout?.off('data', onData)
        void reply().catch(() => probe.stdin?.end())
      }
      probe.stdout?.setEncoding('utf8').on('data', onData)
    })
    return output.trim() ? parseWindowsIdentities(output, validPids) : new Map()
  } catch {
    // A failed launch or lookup says nothing about whether the process exited.
    return new Map()
  }
}

async function defaultInspectProcessIdentitiesBatch(
  pids: readonly number[],
  platform: NodeJS.Platform,
  deadline: number,
): Promise<Map<number, CodexhostProcessIdentity | null>> {
  const results = new Map<number, CodexhostProcessIdentity | null>()
  const validPids = [...new Set(pids.filter((pid) => Number.isSafeInteger(pid) && pid > 0))]
  if (validPids.length === 0) return results

  if (platform === 'win32') {
    return await inspectWindowsProcessIdentitiesBatch(validPids, deadline)
  }
  if (platform === 'linux') {
    for (const pid of validPids) {
      results.set(pid, inspectLinuxProcessIdentity(pid))
    }
    return results
  }
  if (platform === 'darwin') {
    await Promise.all(
      validPids.map(async (pid) => {
        results.set(pid, await inspectDarwinProcessIdentity(pid))
      }),
    )
    return results
  }
  return results
}

async function defaultKillTrackedChild(
  child: CodexhostTrackedChildProcess,
  platform: NodeJS.Platform,
  identity: CodexhostProcessIdentity,
  deadline: number,
  isCurrent: () => boolean,
): Promise<void> {
  if (!Number.isSafeInteger(child.pid) || child.pid <= 0) return

  if (platform === 'win32') {
    await inspectWindowsProcessIdentitiesBatch([child.pid], deadline, (current) =>
      isCurrent() && windowsChildStatus(child, current) === 'match'
      && current.startTimeId === identity.startTimeId
      && current.commandLine === identity.commandLine,
    )
    return
  }

  let groupSignaled = false
  if (child.detached) {
    try {
      process.kill(-child.pid, 'SIGKILL')
      groupSignaled = true
    } catch {
      // 若子进程已非组长则回退单 PID。
    }
  }
  try {
    process.kill(child.pid, 'SIGKILL')
  } catch {
    if (!groupSignaled) {
      // 进程已退出时忽略 ESRCH。
    }
  }
}

interface PendingRequest {
  readonly id: string
  readonly command: CodexhostWorkerCommandType
  readonly sessionId?: string
  readonly startedAtMs: number
  readonly resolve: (value: any) => void
  readonly reject: (reason: CodexhostHostError) => void
  readonly timer: ReturnType<typeof setTimeout> | null
  readonly abortCleanup: (() => void) | null
}

interface ActiveWorker {
  readonly child: CodexhostWorkerProcess
  readonly pid: number | null
  readonly detachListeners: () => void
}

function detachListener(
  child: CodexhostWorkerProcess,
  event: string,
  listener: (...args: any[]) => void,
): void {
  if (typeof child.off === 'function') {
    child.off(event, listener)
  } else if (typeof child.removeListener === 'function') {
    child.removeListener(event, listener)
  }
}

export function createCodexhostHost(options: CodexhostHostOptions) {
  const platform = options.platform ?? process.platform
  const baseEnv = options.baseEnv ?? process.env
  const userHome = options.userHome ?? os.homedir()
  const exists = options.exists ?? ((targetPath: string) => fs.existsSync(targetPath))
  const ensureSafeDirectory = options.ensureSafeDirectory ?? ensureSafeDataDirectory
  const assertPathSafe = options.assertPathSafe
    ?? ((targetPath: string, label: string, pathOpts?: { readonly allowAsarInner?: boolean }) =>
      assertCodexhostPathSafe(targetPath, label, {
        ...pathOpts,
        platform,
        userHome,
        sensitiveValues: getSensitiveValues(),
      }))
  const forkWorker = options.forkWorker ?? defaultForkWorker
  const prepareHarnessDirs = options.prepareHarnessDirs ?? prepareHarnessDirectories
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS
  const controlCommandTimeoutMs = options.controlCommandTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS
  const checkCommandTimeoutMs = options.checkCommandTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS

  const listeners = new Set<(event: CodexhostHostEvent) => void>()
  const pendingRequests = new Map<string, PendingRequest>()
  const activeSessions = new Set<string>()
  const sessionReleasers = new Map<string, () => Promise<void>>()
  const sessionAttachmentDirs = new Map<string, HostAttachmentRoot>()
  const sensitiveSecrets = new Set<string>()
  const trackedChildren = new Map<number, {
    readonly workerEpoch: number
    readonly info: CodexhostTrackedChildProcess
    windowsStartTimeId?: string
  }>()
  const pendingCrashCleanups = new Set<Promise<void>>()
  const pendingWindowsWorkers = new Set<CodexhostWorkerProcess>()
  const useWindowsHandles = platform === 'win32' && !options.inspectProcessIdentity && !options.killTrackedChild

  let status: CodexhostHostStatus = 'idle'
  let lastError: string | null = null
  let activeWorker: ActiveWorker | null = null
  let startPromise: Promise<ActiveWorker> | null = null
  let interruptWorkerStart: ((deadline: number) => void) | null = null
  let shutdownPromise: Promise<void> | null = null
  let disposed = false
  let disposedCleanly = false
  let inFlightDispose: Promise<void> | null = null
  let suspendedForQuit = false
  let workerEpoch = 0
  let hostGeneration = 0

  function assertGenerationActive(
    expectedGeneration: number | undefined,
    command: CodexhostWorkerCommandType,
    sessionId?: string,
  ): void {
    if (disposed) {
      throw new CodexhostHostError('workerDisposed', 'CodexHost 宿主已停止工作', { command, sessionId })
    }
    if (suspendedForQuit) {
      throw new CodexhostHostError('workerSuspended', '应用正在准备退出，已暂停 CodexHost 启动', { command, sessionId })
    }
    if (expectedGeneration !== undefined && expectedGeneration !== hostGeneration) {
      throw new CodexhostHostError('accountSwitched', '账号已切换，已中止本次 CodexHost 操作', { command, sessionId })
    }
  }

  function recordChildProcessMessage(epoch: number, msg: Record<string, unknown>): boolean {
    if (msg.type !== 'childProcess') return false
    const pid = typeof msg.pid === 'number' && Number.isSafeInteger(msg.pid) && msg.pid > 0 ? msg.pid : null
    if (pid === null) return true
    const phase = msg.phase === 'exited' ? 'exited' : msg.phase === 'spawned' ? 'spawned' : null
    if (!phase) return true
    const startedAtMs = typeof msg.startedAtMs === 'number' && Number.isFinite(msg.startedAtMs)
      ? msg.startedAtMs
      : platform === 'win32' ? 0 : Date.now()
    if (phase === 'spawned') {
      const engine: CodexhostEngine = msg.engine === 'deepseek' ? 'deepseek' : 'claude'
      const detached = msg.detached === true
      const command = typeof msg.command === 'string' ? msg.command : platform === 'win32' ? '' : engine
      const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : undefined
      trackedChildren.set(pid, {
        workerEpoch: epoch,
        info: {
          pid,
          engine,
          detached,
          command,
          startedAtMs,
          ...(platform === 'win32' ? { recordedAtMs: Date.now() } : {}),
          ...(sessionId ? { sessionId } : {}),
        },
      })
      return true
    }

    const existing = trackedChildren.get(pid)
    if (!existing || existing.workerEpoch !== epoch) return true
    // The Windows adapters echo the original spawn stamp on exit.
    if (platform === 'win32'
      ? startedAtMs > 0 && existing.info.startedAtMs === startedAtMs && existing.info.sessionId === msg.sessionId
      : existing.info.startedAtMs <= startedAtMs) forgetChild(existing.info)
    return true
  }

  function trackedChildStatus(
    entry: CodexhostTrackedChildProcess,
    identity: CodexhostProcessIdentity | null | undefined,
  ): WindowsChildStatus {
    if (platform !== 'win32') {
      if (!identity) return 'unknown'
      return matchesTrackedChildIdentity(entry, identity, platform) ? 'match' : 'gone'
    }
    const tracked = trackedChildren.get(entry.pid)
    if (tracked?.info !== entry) return 'gone'
    const status = windowsChildStatus(entry, identity)
    if (status !== 'match' || !identity) return status
    // Spawn time is approximate. Once the OS supplies a creation time for
    // this record, every retry must identify that exact process.
    if (tracked.windowsStartTimeId !== undefined && tracked.windowsStartTimeId !== identity.startTimeId) return 'mismatch'
    tracked.windowsStartTimeId = identity.startTimeId
    return 'match'
  }

  async function inspectIdentitiesOnce(
    pids: readonly number[],
    deadline = performance.now() + 1_500,
  ): Promise<Map<number, CodexhostProcessIdentity | null>> {
    const inspect = options.inspectProcessIdentity
    const identities = inspect
      ? new Map(await Promise.all(pids.map(async (pid): Promise<[number, CodexhostProcessIdentity | null]> => {
          try {
            const identity = platform === 'win32'
              ? await withWindowsDeadline(deadline, () => inspect(pid))
              : await inspect(pid)
            return [pid, identity]
          } catch {
            return [pid, null]
          }
        })))
      : await defaultInspectProcessIdentitiesBatch(pids, platform, deadline)
    if (platform === 'win32') {
      for (const pid of pids) {
        const entry = trackedChildren.get(pid)?.info
        const identity = identities.get(pid)
        if (!entry || windowsChildStatus(entry, identity) === 'unknown') {
          identities.set(pid, null)
        }
      }
    }
    return identities
  }

  function clearCompletedWindowsCleanupNotice(): void {
    if (lastError === WINDOWS_CLEANUP_INCOMPLETE && !trackedChildren.size && !pendingWindowsWorkers.size) {
      lastError = null
    }
  }

  function forgetChild(entry: CodexhostTrackedChildProcess): void {
    if (trackedChildren.get(entry.pid)?.info !== entry) return
    trackedChildren.delete(entry.pid)
    clearCompletedWindowsCleanupNotice()
  }

  async function finishWindowsWorker(child: CodexhostWorkerProcess, deadline: number): Promise<void> {
    // Retrying the handle is safe even after a long delay. Never replay a
    // tree command with a PID retained from an earlier shutdown.
    try {
      child.kill()
    } catch {
      // The handle may already be closed. Confirm exit below.
    }
    const until = Math.min(deadline, performance.now() + 100)
    while (child.pid && !windowsProcessHasExited(child.pid)) {
      const remaining = windowsTimeLeft(until)
      if (!remaining) {
        pendingWindowsWorkers.add(child)
        lastError = WINDOWS_CLEANUP_INCOMPLETE
        options.log?.('warn', 'codexhost.worker.cleanup.incomplete', lastError, { pid: child.pid })
        return
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(20, remaining)))
    }
    pendingWindowsWorkers.delete(child)
    clearCompletedWindowsCleanupNotice()
  }

  async function waitForWindowsExits(
    entries: CodexhostTrackedChildProcess[],
    deadline: number,
  ): Promise<CodexhostTrackedChildProcess[]> {
    for (;;) {
      entries = entries.filter((entry) => {
        if (trackedChildren.get(entry.pid)?.info !== entry) return false
        if (!windowsProcessHasExited(entry.pid)) return true
        forgetChild(entry)
        return false
      })
      const remaining = windowsTimeLeft(deadline)
      if (!entries.length || !remaining) return entries
      await new Promise((resolve) => setTimeout(resolve, Math.min(20, remaining)))
    }
  }

  async function inspectAndStopWindowsChildren(
    entries: readonly CodexhostTrackedChildProcess[],
    deadline: number,
    mode: 'session' | 'shutdown',
  ): Promise<Map<number, CodexhostProcessIdentity | null>> {
    // Keep one handle open from identity verification through termination.
    // A probe can time out after dispatch, so never send a second stop for
    // an approved record. Exit is confirmed separately by the caller.
    const approved = new Map<number, CodexhostProcessIdentity>()
    async function inspect(targets: readonly CodexhostTrackedChildProcess[], until: number) {
      return await inspectWindowsProcessIdentitiesBatch(targets.map(entry => entry.pid), until, identity => {
        const child = trackedChildren.get(identity.pid)?.info
        if (!child || !targets.includes(child) || trackedChildStatus(child, identity) !== 'match') return false
        approved.set(identity.pid, identity)
        return true
      })
    }
    const results = await inspect(entries, mode === 'session' ? deadline - WINDOWS_SESSION_RETRY_RESERVE_MS : deadline)
    if (mode === 'session') {
      const missing = entries.filter(entry => !approved.has(entry.pid)
        && trackedChildStatus(entry, results.get(entry.pid)) === 'unknown')
      if (missing.length && windowsTimeLeft(deadline)) {
        for (const [pid, identity] of await inspect(missing, deadline)) results.set(pid, identity)
      }
    }
    for (const [pid, identity] of approved) results.set(pid, identity)
    return results
  }

  async function cleanupTrackedChildren(
    filterEpoch?: number,
    deadline = performance.now() + WINDOWS_CLEANUP_TIMEOUT_MS,
    afterWorkerKill = false,
  ): Promise<void> {
    const windows = platform === 'win32'
    let entries: CodexhostTrackedChildProcess[] = []
    for (const [pid, tracked] of trackedChildren) {
      if (filterEpoch !== undefined && tracked.workerEpoch !== filterEpoch) {
        // A fresh worker can start between a failed cleanup and the next
        // shutdown. Retry old Windows records, but never touch a newer epoch.
        if (!windows || tracked.workerEpoch > filterEpoch || pendingCrashCleanups.size) continue
      }
      if (!windows) trackedChildren.delete(pid)
      entries.push(tracked.info)
    }
    if (windows) {
      // A worker can exit a little before its children. Avoid launching a
      // process inspector at all if all the handles are already gone.
      entries = await waitForWindowsExits(entries, Math.min(deadline, performance.now() + (afterWorkerKill ? 40 : 0)))
    }
    if (!entries.length) return

    const pids = entries.map((entry) => entry.pid)
    const identities = useWindowsHandles
      ? await inspectAndStopWindowsChildren(entries, deadline, 'shutdown')
      : await inspectIdentitiesOnce(pids, deadline)
    await Promise.allSettled(entries.map(async (entry) => {
      if (windows && trackedChildren.get(entry.pid)?.info !== entry) return
      const identity = identities.get(entry.pid)
      if (!identity) return
      const status = trackedChildStatus(entry, identity)
      if (status === 'unknown') return
      if (status !== 'match') {
        if (identity.exists) {
          options.log?.('warn', 'codexhost.child.cleanup.skipped-mismatch', '进程身份校验未通过（疑似 PID 复用），已跳过强杀', {
            pid: entry.pid,
            engine: entry.engine,
          })
        }
        if (windows && status === 'gone') forgetChild(entry)
        return
      }
      if (useWindowsHandles) return
      try {
        const kill = options.killTrackedChild
        if (!kill) {
          await defaultKillTrackedChild(entry, platform, identity, deadline, () => trackedChildren.get(entry.pid)?.info === entry)
        } else if (windows) {
          await withWindowsDeadline(deadline, () => kill(entry))
        } else {
          await kill(entry)
        }
      } catch (error) {
        options.log?.('warn', 'codexhost.child.cleanup.failed', sanitize(error), {
          pid: entry.pid,
          engine: entry.engine,
        })
      }
    }))

    if (windows) {
      // Successful dispatch is not confirmation of exit. Unknown entries
      // remain owned by their epoch for the next shutdown or session retry.
      const remaining = await waitForWindowsExits(entries, Math.min(deadline, performance.now() + 100))
      if (remaining.length) {
        lastError = WINDOWS_CLEANUP_INCOMPLETE
        options.log?.('warn', 'codexhost.child.cleanup.incomplete', lastError, { count: remaining.length })
      }
    }
  }

  async function awaitPendingCrashCleanups(): Promise<void> {
    const pending = [...pendingCrashCleanups]
    if (pending.length === 0) return
    await Promise.allSettled(pending)
  }

  function getSensitiveValues(): readonly string[] {
    return [...sensitiveSecrets]
  }

  function registerSensitiveSecret(secret: string | undefined): void {
    if (typeof secret === 'string' && secret.trim().length >= 6) {
      sensitiveSecrets.add(secret)
    }
  }

  function sanitize(input: unknown): string {
    return sanitizeCodexhostMessage(input, {
      userHome,
      sensitiveValues: getSensitiveValues(),
    })
  }

  function sanitizeDetailObject<T extends Record<string, unknown>>(raw: T): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(raw)) {
      out[key] = typeof value === 'string' ? sanitize(value) : value
    }
    return out
  }

  function emitEvent(event: CodexhostHostEvent): void {
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch {
        // 订阅者异常不得影响宿主与正在运行的请求。
      }
    }
  }

  async function releaseSessionResources(sessionId?: string): Promise<void> {
    if (sessionId) {
      const release = sessionReleasers.get(sessionId)
      sessionReleasers.delete(sessionId)
      sessionAttachmentDirs.delete(sessionId)
      activeSessions.delete(sessionId)
      if (release) {
        await release().catch(() => undefined)
      }
      return
    }
    const releasers = [...sessionReleasers.values()]
    sessionReleasers.clear()
    sessionAttachmentDirs.clear()
    activeSessions.clear()
    await Promise.allSettled(releasers.map((fn) => fn()))
  }

  function clearPendingRequest(id: string): PendingRequest | undefined {
    const entry = pendingRequests.get(id)
    if (!entry) return undefined
    pendingRequests.delete(id)
    if (entry.timer) clearTimeout(entry.timer)
    entry.abortCleanup?.()
    return entry
  }

  function rejectAllPending(code: CodexhostErrorCode, message: string): void {
    for (const id of [...pendingRequests.keys()]) {
      const entry = clearPendingRequest(id)
      if (!entry) continue
      entry.reject(new CodexhostHostError(code, message, {
        command: entry.command,
        sessionId: entry.sessionId,
      }))
    }
  }

  async function forceKillWorkerTree(
    child: CodexhostWorkerProcess,
    pid: number | null,
    epoch: number,
    deadline = performance.now() + WINDOWS_FORCE_CLEANUP_MS,
  ): Promise<void> {
    async function killTree(pid: number | null | undefined): Promise<void> {
      if (!pid || !Number.isSafeInteger(pid) || pid <= 0) return
      try {
        const treeDeadline = Math.min(deadline, performance.now() + WINDOWS_WORKER_TREE_BUDGET_MS)
        const kill = options.killProcessTree
        if (!kill) {
          await defaultKillProcessTree(pid, platform, child, treeDeadline)
        } else if (platform === 'win32') {
          await withWindowsDeadline(treeDeadline, () => kill(pid))
        } else {
          await kill(pid)
        }
      } catch (error) {
        options.log?.('warn', 'codexhost.kill-tree.failed', sanitize(error), { pid })
      }
    }

    if (platform === 'win32') {
      // taskkill /T needs a live root. Only the process handle, never a ready
      // message, can supply that root. Fall back even if taskkill failed.
      await killTree(child.pid)
      await Promise.all([
        finishWindowsWorker(child, deadline),
        cleanupTrackedChildren(epoch, deadline, true),
      ])
      return
    }
    try {
      child.kill()
    } catch {
      // 忽略 kill 调用本身抛出的已退出错误。
    }
    await Promise.allSettled([killTree(pid), cleanupTrackedChildren(epoch)])
  }

  function sanitizeIncomingEvent(raw: Record<string, unknown>): CodexhostHostEvent | null {
    const type = raw.type
    if (type === 'textDelta' && typeof raw.sessionId === 'string' && typeof raw.delta === 'string') {
      const channel = raw.channel === 'reasoning' || raw.channel === 'text' ? raw.channel : undefined
      return {
        type: 'textDelta',
        sessionId: raw.sessionId,
        ...(typeof raw.requestId === 'string' ? { requestId: raw.requestId } : {}),
        ...(typeof raw.turnId === 'string' ? { turnId: raw.turnId } : {}),
        ...(channel ? { channel } : {}),
        delta: raw.delta,
      }
    }
    if (type === 'action' && typeof raw.sessionId === 'string' && typeof raw.itemId === 'string') {
      return {
        type: 'action',
        sessionId: raw.sessionId,
        ...(typeof raw.requestId === 'string' ? { requestId: raw.requestId } : {}),
        ...(typeof raw.turnId === 'string' ? { turnId: raw.turnId } : {}),
        itemId: raw.itemId,
        phase: raw.phase === 'updated' || raw.phase === 'completed' ? raw.phase : 'started',
        itemType: typeof raw.itemType === 'string' ? raw.itemType : 'unknown',
        ...(typeof raw.title === 'string' ? { title: sanitize(raw.title) } : {}),
        ...(typeof raw.server === 'string' ? { server: raw.server } : {}),
        ...(typeof raw.tool === 'string' ? { tool: raw.tool } : {}),
        ...(raw.arguments !== undefined ? { arguments: raw.arguments } : {}),
        ...(raw.output !== undefined ? { output: raw.output } : {}),
        ...(typeof raw.status === 'string' ? { status: raw.status } : {}),
        ...(typeof raw.error === 'string' ? { error: sanitize(raw.error) } : {}),
      }
    }
    if (
      type === 'approvalRequest' &&
      typeof raw.approvalId === 'string' &&
      typeof raw.sessionId === 'string' &&
      typeof raw.toolName === 'string'
    ) {
      return {
        type: 'approvalRequest',
        approvalId: raw.approvalId,
        sessionId: raw.sessionId,
        ...(typeof raw.requestId === 'string' ? { requestId: raw.requestId } : {}),
        toolName: raw.toolName,
        ...(typeof raw.callId === 'string' && raw.callId.trim() ? { callId: sanitize(raw.callId) } : {}),
        ...(typeof raw.server === 'string' ? { server: raw.server } : {}),
        ...(raw.arguments !== undefined ? { arguments: raw.arguments } : {}),
        summary: sanitize(typeof raw.summary === 'string' ? raw.summary : raw.toolName),
        source: raw.source === 'xingmang-mcp' ? 'xingmang-mcp' : 'adapter',
      }
    }
    if (type === 'questionRequest') {
      return sanitizeQuestionRequestEvent(raw, sanitize)
    }
    if (type === 'usage' && typeof raw.sessionId === 'string') {
      const usage = sanitizeWorkerUsageSnapshot(raw.usage)
      if (!usage) return null
      return {
        type: 'usage',
        sessionId: raw.sessionId,
        ...(typeof raw.requestId === 'string' ? { requestId: raw.requestId } : {}),
        ...(typeof raw.turnId === 'string' ? { turnId: raw.turnId } : {}),
        usage,
      }
    }
    if (type === 'interactionClosed' && typeof raw.sessionId === 'string' && typeof raw.interactionId === 'string') {
      return {
        type: 'interactionClosed',
        sessionId: raw.sessionId,
        interactionId: raw.interactionId,
        kind: raw.kind === 'question' ? 'question' : 'approval',
        ...(typeof raw.approvalId === 'string' ? { approvalId: raw.approvalId } : {}),
        ...(typeof raw.questionId === 'string' ? { questionId: raw.questionId } : {}),
        ...(typeof raw.callId === 'string' && raw.callId.trim() ? { callId: sanitize(raw.callId) } : {}),
        ...(typeof raw.reason === 'string' ? { reason: sanitize(raw.reason) } : {}),
      }
    }
    if (type === 'sessionClosed' && typeof raw.sessionId === 'string') {
      const reason = raw.reason === 'exited' || raw.reason === 'closed' ? raw.reason : 'faulted'
      return {
        type: 'sessionClosed',
        sessionId: raw.sessionId,
        reason,
        ...(typeof raw.code === 'string' ? { code: raw.code } : {}),
        ...(typeof raw.message === 'string' ? { message: sanitize(raw.message) } : {}),
      }
    }
    if (type === 'error' && typeof raw.code === 'string' && typeof raw.message === 'string') {
      return {
        type: 'error',
        ...(typeof raw.requestId === 'string' ? { requestId: raw.requestId } : {}),
        ...(typeof raw.command === 'string' ? { command: raw.command as CodexhostWorkerCommandType } : {}),
        ...(typeof raw.sessionId === 'string' ? { sessionId: raw.sessionId } : {}),
        code: raw.code,
        message: sanitize(raw.message),
      }
    }
    return null
  }

  function handleWorkerCrash(epoch: number, pid: number | null, code: number | null, rawReason: string): void {
    if (epoch !== workerEpoch) return
    const worker = activeWorker
    activeWorker = null
    worker?.detachListeners()

    const safeReason = sanitize(rawReason)
    lastError = safeReason
    if (!disposed && !suspendedForQuit) {
      status = 'crashed'
    }

    options.log?.('error', 'codexhost.worker.crashed', safeReason, { pid, code })
    rejectAllPending('workerCrashed', safeReason)
    void releaseSessionResources()
    const crashCleanup = cleanupTrackedChildren(epoch)
      .catch(() => undefined)
      .finally(() => {
        pendingCrashCleanups.delete(crashCleanup)
      })
    pendingCrashCleanups.add(crashCleanup)
    emitEvent({
      type: 'workerCrashed',
      pid,
      code,
      message: safeReason,
    })
  }

  function ensureWorker(expectedGeneration?: number): Promise<ActiveWorker> {
    if (disposed) {
      return Promise.reject(new CodexhostHostError('workerDisposed', 'CodexHost 宿主已停止工作'))
    }
    if (suspendedForQuit) {
      return Promise.reject(new CodexhostHostError('workerSuspended', '应用正在准备退出，已暂停 CodexHost 启动'))
    }
    if (expectedGeneration !== undefined && expectedGeneration !== hostGeneration) {
      return Promise.reject(new CodexhostHostError('accountSwitched', '账号已切换，已中止本次 CodexHost 启动'))
    }
    if (activeWorker && !shutdownPromise) {
      return Promise.resolve(activeWorker)
    }
    if (startPromise) {
      return startPromise
    }

    const startGeneration = hostGeneration
    const startRun = (async (): Promise<ActiveWorker> => {
      if (shutdownPromise) {
        await shutdownPromise.catch(() => undefined)
      }
      assertGenerationActive(startGeneration, 'open')
      if (activeWorker) {
        return activeWorker
      }

      status = 'starting'
      lastError = null

      await assertCodexhostOrdinaryUser({
        isPackaged: options.isPackaged,
        platform,
        windowsCliExecution: options.windowsCliExecution,
        resolveWindowsExecution: options.resolveWindowsExecution,
        processElevated: options.processElevated,
        isProcessElevated: options.isProcessElevated,
        env: baseEnv,
        getuid: options.getuid,
        geteuid: options.geteuid,
      })

      assertGenerationActive(startGeneration, 'open')

      const bundlePath = resolveCodexhostWorkerBundlePath(options.appRoot)
      assertPathSafe(bundlePath, 'CodexHost worker 产物', { allowAsarInner: true })
      if (!exists(bundlePath)) {
        throw new CodexhostHostError('bundleMissing', '未找到 CodexHost worker 产物（dist-codexhost/worker.cjs）')
      }

      try {
        ensureSafeDirectory(options.stateDir, 'CodexHost 状态目录')
      } catch (error) {
        if (error instanceof CodexhostHostError) throw error
        throw new CodexhostHostError('pathUnsafe', sanitize(error), { cause: error })
      }

      const workerEnv = buildCodexhostWorkerEnvironment({
        stateDir: options.stateDir,
        platform,
        baseEnv,
      })

      const currentEpoch = ++workerEpoch
      let child: CodexhostWorkerProcess
      try {
        child = forkWorker(bundlePath, [], {
          cwd: options.stateDir,
          env: workerEnv,
          stdio: 'pipe',
          serviceName: 'xingmang-codexhost-worker',
          allowLoadingUnsignedLibraries: false,
        })
      } catch (error) {
        status = 'crashed'
        const safe = sanitize(error)
        lastError = safe
        throw new CodexhostHostError('workerStartFailed', safe, { cause: error })
      }

      let stderrTail = ''
      let resolvedReady = false
      let readySettled = false
      let exitedDuringStart = false
      let pendingReadyResolve: (() => void) | null = null
      let pendingReadyReject: ((error: CodexhostHostError) => void) | null = null
      let readyTimer: ReturnType<typeof setTimeout> | null = null
      let shutdownDeadline: number | undefined

      const finishReadyWait = () => {
        if (readySettled) return
        readySettled = true
        if (readyTimer) clearTimeout(readyTimer)
        readyTimer = null
        pendingReadyResolve?.()
      }

      const settleReadyError = (err: CodexhostHostError) => {
        if (readySettled) return
        if (shutdownDeadline !== undefined) return finishReadyWait()
        readySettled = true
        if (readyTimer) clearTimeout(readyTimer)
        readyTimer = null
        pendingReadyReject?.(err)
      }

      let observedPid: number | null = typeof child.pid === 'number' && Number.isSafeInteger(child.pid) ? child.pid : null

      const onStdoutData = () => undefined
      const onStderrData = (chunk: Buffer | string) => {
        const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
        stderrTail = `${stderrTail}${text}`
        if (stderrTail.length > STDERR_TAIL_LIMIT_BYTES) {
          stderrTail = stderrTail.slice(stderrTail.length - STDERR_TAIL_LIMIT_BYTES)
        }
        const safeLine = sanitize(text.trim())
        if (safeLine) {
          options.log?.('warn', 'codexhost.worker.stderr', safeLine, { pid: observedPid })
        }
      }

      const onMessage = (rawMessage: unknown) => {
        const payload =
          typeof rawMessage === 'object' && rawMessage !== null && 'data' in rawMessage
            ? (rawMessage as { data?: unknown }).data
            : rawMessage
        if (!payload || typeof payload !== 'object') return
        const msg = payload as Record<string, unknown>

        if (recordChildProcessMessage(currentEpoch, msg)) {
          return
        }

        if (msg.type === 'ready') {
          if (readySettled || shutdownDeadline !== undefined) return
          if (typeof msg.pid === 'number' && Number.isSafeInteger(msg.pid) && msg.pid > 0) {
            observedPid = msg.pid
          }
          resolvedReady = true
          finishReadyWait()
          return
        }

        if (msg.type === 'pong' && typeof msg.id === 'string') {
          const entry = clearPendingRequest(msg.id)
          if (entry) {
            entry.resolve({
              ok: true,
              pid: typeof msg.pid === 'number' ? msg.pid : (observedPid ?? 0),
              uptimeMs: typeof msg.uptimeMs === 'number' ? msg.uptimeMs : 0,
              activeSessions: typeof msg.activeSessions === 'number' ? msg.activeSessions : activeSessions.size,
              latencyMs: Math.max(0, Date.now() - entry.startedAtMs),
            } satisfies CodexhostPingResult)
          }
          return
        }

        if (msg.type === 'done' && typeof msg.requestId === 'string') {
          const entry = clearPendingRequest(msg.requestId)
          if (entry) {
            const resolvedSessionId = typeof msg.sessionId === 'string' ? msg.sessionId : entry.sessionId
            if (entry.command === 'stop') {
              entry.resolve({
                sessionId: resolvedSessionId ?? '',
                stopped: true,
              })
            } else if (entry.command === 'close') {
              entry.resolve({
                ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
                closed: true,
              })
            } else if (entry.command === 'deleteSession') {
              entry.resolve({
                sessionId: resolvedSessionId ?? '',
                deleted: true,
              })
            } else if (entry.command === 'send' && msg.result && typeof msg.result === 'object') {
              const rawResult = msg.result as Record<string, unknown>
              const sanitizedUsage = Object.hasOwn(rawResult, 'usage')
                ? sanitizeWorkerUsageSnapshot(rawResult.usage)
                : undefined
              const { usage: _ignoredUsage, ...restResult } = rawResult
              entry.resolve({
                ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
                ...restResult,
                ...(sanitizedUsage ? { usage: sanitizedUsage } : {}),
              })
            } else {
              entry.resolve(msg.result)
            }
          }
          return
        }

        if (msg.type === 'error') {
          const safeMessage = sanitize(typeof msg.message === 'string' ? msg.message : 'CodexHost worker 执行失败')
          const code = typeof msg.code === 'string' ? msg.code : 'internalError'
          const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined
          if (requestId) {
            const entry = clearPendingRequest(requestId)
            if (entry) {
              entry.reject(new CodexhostHostError(code, safeMessage, {
                command: entry.command,
                sessionId: typeof msg.sessionId === 'string' ? msg.sessionId : entry.sessionId,
              }))
            }
          }
          const sanitized = sanitizeIncomingEvent({ ...msg, message: safeMessage })
          if (sanitized) emitEvent(sanitized)
          return
        }

        const hostEvent = sanitizeIncomingEvent(msg)
        if (hostEvent) {
          if (hostEvent.type === 'sessionClosed') {
            void releaseSessionResources(hostEvent.sessionId)
          }
          emitEvent(hostEvent)
        }
      }

      const onError = (type: string, _location: string, report: string) => {
        const message = sanitize(`CodexHost worker 进程异常（${type}）：${report || stderrTail || 'unknown error'}`)
        if (!resolvedReady) {
          settleReadyError(new CodexhostHostError('workerStartFailed', message))
          return
        }
        handleWorkerCrash(currentEpoch, observedPid, null, message)
      }

      const onExit = (code: number) => {
        const tailHint = stderrTail.trim() ? `: ${stderrTail.trim().split(/\r?\n/u).slice(-3).join(' | ')}` : ''
        const message = `CodexHost worker 已意外退出（退出码 ${String(code)}${tailHint}）`
        if (!resolvedReady) {
          exitedDuringStart = true
          settleReadyError(new CodexhostHostError('workerStartFailed', sanitize(message)))
          return
        }
        handleWorkerCrash(currentEpoch, observedPid, Number.isFinite(code) ? code : null, message)
      }

      const noopErrorListener = () => undefined

      const detachListeners = () => {
        detachListener(child, 'spawn', finishReadyWait)
        detachListener(child, 'message', onMessage)
        detachListener(child, 'exit', onExit)
        detachListener(child, 'error', onError)
        detachListener(child, 'error', noopErrorListener)
        child.on('error', noopErrorListener)
        child.stdout?.removeListener?.('data', onStdoutData)
        child.stderr?.removeListener?.('data', onStderrData)
      }

      child.stdout?.on('data', onStdoutData)
      child.stderr?.on('data', onStderrData)
      child.on('message', onMessage)
      child.on('error', onError)
      child.on('exit', onExit)

      try {
        await new Promise<void>((resolve, reject) => {
          pendingReadyResolve = resolve
          pendingReadyReject = reject
          interruptWorkerStart = (deadline) => {
            shutdownDeadline = deadline
            if (readySettled || child.pid) return finishReadyWait()
            // Electron assigns the PID on spawn. Reserve time to reap that
            // handle even when fork returned before the OS started it.
            if (readyTimer) clearTimeout(readyTimer)
            const wait = Math.min(shutdownTimeoutMs, windowsTimeLeft(deadline - WINDOWS_FORCE_CLEANUP_MS))
            readyTimer = setTimeout(finishReadyWait, wait)
            child.on('spawn', finishReadyWait)
          }
          readyTimer = setTimeout(() => {
            settleReadyError(new CodexhostHostError('workerStartFailed', '等待 CodexHost worker 启动就绪超时'))
          }, readyTimeoutMs)
        })
      } catch (error) {
        detachListeners()
        await forceKillWorkerTree(child, child.pid ?? null, currentEpoch, shutdownDeadline)
        status = 'crashed'
        const safe = sanitize(error)
        lastError = safe
        if (error instanceof CodexhostHostError) throw error
        throw new CodexhostHostError('workerStartFailed', safe, { cause: error })
      }

      if (disposed || suspendedForQuit || currentEpoch !== workerEpoch || startGeneration !== hostGeneration) {
        detachListeners()
        if (!exitedDuringStart) await forceKillWorkerTree(child, child.pid ?? null, currentEpoch, shutdownDeadline)
        if (disposed) {
          throw new CodexhostHostError('workerDisposed', 'CodexHost 宿主已停止工作')
        }
        if (suspendedForQuit) {
          throw new CodexhostHostError('workerSuspended', '应用正在准备退出，已中止 CodexHost 启动')
        }
        throw new CodexhostHostError('accountSwitched', '账号已切换，已中止 CodexHost 启动')
      }

      const worker: ActiveWorker = {
        child,
        pid: observedPid,
        detachListeners,
      }
      activeWorker = worker
      status = 'ready'
      lastError = null
      options.log?.('info', 'codexhost.worker.ready', 'CodexHost worker 已就绪', { pid: observedPid })
      return worker
    })().finally(() => {
      if (startPromise === startRun) {
        startPromise = null
        interruptWorkerStart = null
      }
    })

    startPromise = startRun
    return startRun
  }

  async function shutdownWorker(reason: 'quiesce' | 'suspend' | 'dispose'): Promise<void> {
    // The owner already waits for crash cleanup. Concurrent callers share
    // that attempt, while a later request may retry unconfirmed exits.
    if (shutdownPromise && platform === 'win32') return shutdownPromise
    const deadline = performance.now() + (activeWorker ? shutdownTimeoutMs + WINDOWS_FORCE_CLEANUP_MS : WINDOWS_CLEANUP_TIMEOUT_MS)
    if (shutdownPromise) {
      await shutdownPromise
      await awaitPendingCrashCleanups()
      await cleanupTrackedChildren(undefined, deadline)
      return
    }

    // Only a forked worker needs reaping. Wake its handshake and let the
    // original start own cleanup. A pending privilege check has no child
    // and must pass the generation check before it can ever fork.
    const priorStart = interruptWorkerStart ? startPromise : null
    if (startPromise) {
      status = 'stopping'
      interruptWorkerStart?.(deadline)
      startPromise = null
      interruptWorkerStart = null
    }
    const run = (async () => {
      if (pendingWindowsWorkers.size) {
        await Promise.all([...pendingWindowsWorkers].map((child) => finishWindowsWorker(child, deadline)))
      }
      if (priorStart) {
        await priorStart.catch(() => undefined)
      }
      const worker = activeWorker
      if (!worker) {
        await releaseSessionResources()
        await awaitPendingCrashCleanups()
        await cleanupTrackedChildren(undefined, deadline)
        return
      }

      const shutdownEpoch = workerEpoch
      workerEpoch += 1
      activeWorker = null
      status = 'stopping'

      const { child, pid, detachListeners } = worker
      detachListeners()

      const shutdownId = randomUUID()
      let acked = false
      let exited = false

      const exitWaiter = new Promise<boolean>((resolve) => {
        const timeout = setTimeout(() => {
          cleanup()
          resolve(exited)
        }, shutdownTimeoutMs)

        const onAckMessage = (rawMessage: unknown) => {
          const payload =
            typeof rawMessage === 'object' && rawMessage !== null && 'data' in rawMessage
              ? (rawMessage as { data?: unknown }).data
              : rawMessage
          if (!payload || typeof payload !== 'object') return
          const msg = payload as Record<string, unknown>
          if (recordChildProcessMessage(shutdownEpoch, msg)) {
            return
          }
          if (msg.type === 'shutdown-ack' && (msg.id === undefined || msg.id === shutdownId)) {
            acked = true
          }
        }

        const onExitDone = () => {
          exited = true
          cleanup()
          resolve(true)
        }

        const cleanup = () => {
          clearTimeout(timeout)
          detachListener(child, 'message', onAckMessage)
          detachListener(child, 'exit', onExitDone)
        }

        child.on('message', onAckMessage)
        child.on('exit', onExitDone)

        try {
          child.postMessage({ type: 'shutdown', id: shutdownId })
        } catch {
          cleanup()
          resolve(false)
        }
      })

      const cleanlyExited = await exitWaiter
      if (!cleanlyExited) {
        options.log?.('warn', 'codexhost.worker.force-kill', 'CodexHost worker 未在时限内优雅退出，强杀进程树与托管子进程', {
          pid,
          acked,
          reason,
        })
        await forceKillWorkerTree(child, pid, shutdownEpoch, deadline)
      } else {
        await cleanupTrackedChildren(shutdownEpoch, deadline)
      }

      if (reason === 'quiesce') {
        rejectAllPending('accountSwitched', '账号已切换，已关闭当前 CodexHost worker')
      } else {
        rejectAllPending('workerCrashed', 'CodexHost worker 已关闭')
      }
      await releaseSessionResources()
      await awaitPendingCrashCleanups()
    })().finally(() => {
      shutdownPromise = null
    })

    shutdownPromise = run
    await run
  }

  function dispatchCancelForAbortedCommand(
    targetWorker: ActiveWorker,
    command: CodexhostWorkerCommandType,
    sessionId: string | undefined,
  ): void {
    if (!sessionId) return
    if (activeWorker !== targetWorker || disposed || suspendedForQuit) return
    if (command === 'send') {
      try {
        targetWorker.child.postMessage({
          id: randomUUID(),
          type: 'stop',
          sessionId,
        })
      } catch {
        // 忽略已退出 worker 的停止投递错误。
      }
      return
    }
    if (command === 'open' || command === 'resume') {
      activeSessions.delete(sessionId)
      sessionAttachmentDirs.delete(sessionId)
      const release = sessionReleasers.get(sessionId)
      if (release) {
        sessionReleasers.delete(sessionId)
        void release().catch(() => undefined)
      }
      try {
        targetWorker.child.postMessage({
          id: randomUUID(),
          type: 'close',
          sessionId,
        })
      } catch {
        // 忽略已退出 worker 的关闭投递错误。
      }
    }
  }

  async function sendCommand<TResult>(params: {
    readonly command: CodexhostWorkerCommandType
    readonly sessionId?: string
    readonly payload: Record<string, unknown>
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
    readonly expectedGeneration?: number
  }): Promise<TResult> {
    if (params.expectedGeneration !== undefined) {
      assertGenerationActive(params.expectedGeneration, params.command, params.sessionId)
    }
    if (params.signal?.aborted) {
      throw new CodexhostHostError('workerTimeout', 'CodexHost 请求在发送前已取消', {
        command: params.command,
        sessionId: params.sessionId,
      })
    }

    const requestGeneration = params.expectedGeneration ?? hostGeneration
    let worker: ActiveWorker
    try {
      worker = await ensureWorker(params.expectedGeneration)
    } catch (error) {
      if (
        error instanceof CodexhostHostError
        && error.code === 'accountSwitched'
        && requestGeneration === hostGeneration
      ) {
        worker = await ensureWorker(params.expectedGeneration)
      } else {
        throw error
      }
    }

    if (params.expectedGeneration !== undefined) {
      assertGenerationActive(params.expectedGeneration, params.command, params.sessionId)
    }
    if (params.signal?.aborted) {
      throw new CodexhostHostError('workerTimeout', 'CodexHost 请求在发送前已取消', {
        command: params.command,
        sessionId: params.sessionId,
      })
    }
    if (!activeWorker || activeWorker !== worker) {
      throw new CodexhostHostError('workerCrashed', 'CodexHost worker 未就绪', {
        command: params.command,
        sessionId: params.sessionId,
      })
    }

    const requestId = randomUUID()
    const message = {
      id: requestId,
      type: params.command,
      ...params.payload,
    }

    return await new Promise<TResult>((resolve, reject) => {
      let abortCleanup: (() => void) | null = null
      const timer = params.timeoutMs && params.timeoutMs > 0
        ? setTimeout(() => {
            const removed = clearPendingRequest(requestId)
            if (removed) {
              dispatchCancelForAbortedCommand(worker, params.command, params.sessionId)
              removed.reject(new CodexhostHostError('workerTimeout', `CodexHost ${params.command} 请求超时`, {
                command: params.command,
                sessionId: params.sessionId,
              }))
            }
          }, params.timeoutMs)
        : null

      if (params.signal) {
        const onAbort = () => {
          const removed = clearPendingRequest(requestId)
          if (removed) {
            dispatchCancelForAbortedCommand(worker, params.command, params.sessionId)
            removed.reject(new CodexhostHostError('workerTimeout', `CodexHost ${params.command} 请求已取消`, {
              command: params.command,
              sessionId: params.sessionId,
            }))
          }
        }
        params.signal.addEventListener('abort', onAbort, { once: true })
        abortCleanup = () => params.signal?.removeEventListener('abort', onAbort)
      }

      pendingRequests.set(requestId, {
        id: requestId,
        command: params.command,
        sessionId: params.sessionId,
        startedAtMs: Date.now(),
        resolve,
        reject,
        timer,
        abortCleanup,
      })

      try {
        worker.child.postMessage(message)
      } catch (error) {
        clearPendingRequest(requestId)
        reject(new CodexhostHostError('workerCrashed', sanitize(error), {
          command: params.command,
          sessionId: params.sessionId,
          cause: error,
        }))
      }
    })
  }

  async function resolveHarnessDirsForSession(
    engine: CodexhostEngine,
    sessionScope: CodexhostSessionScope,
    input: Pick<CodexhostOpenInput, 'harnessAccount' | 'dshHomeDir' | 'sessionsDir'>,
  ): Promise<{ readonly dshHomeDir?: string; readonly sessionsDir?: string }> {
    if (engine !== 'deepseek') {
      return {}
    }
    if (sessionScope === 'home' && input.harnessAccount) {
      try {
        const prepared = await prepareHarnessDirs({
          userDataPath: input.harnessAccount.userDataPath,
          owner: input.harnessAccount.owner,
          source: input.harnessAccount.source,
          isCurrent: input.harnessAccount.isCurrent,
          ...(input.harnessAccount.env ? { env: input.harnessAccount.env } : {}),
          ...(input.harnessAccount.homeDirectory ? { homeDirectory: input.harnessAccount.homeDirectory } : {}),
        })
        ensureSafeDirectory(prepared.dshHome, 'DeepSeek Harness 主目录')
        ensureSafeDirectory(prepared.sessionsDirectory, 'DeepSeek Harness 会话目录')
        return {
          dshHomeDir: prepared.dshHome,
          sessionsDir: prepared.sessionsDirectory,
        }
      } catch (error) {
        if (error instanceof CodexhostHostError) throw error
        throw new CodexhostHostError('pathUnsafe', sanitize(error), { cause: error })
      }
    }

    const resolved: { dshHomeDir?: string; sessionsDir?: string } = {}
    if (input.dshHomeDir) {
      try {
        ensureSafeDirectory(input.dshHomeDir, 'DeepSeek Harness 目录')
        resolved.dshHomeDir = input.dshHomeDir
      } catch (error) {
        if (error instanceof CodexhostHostError) throw error
        throw new CodexhostHostError('pathUnsafe', sanitize(error), { cause: error })
      }
    }
    if (input.sessionsDir) {
      try {
        ensureSafeDirectory(input.sessionsDir, 'DeepSeek Harness 会话目录')
        resolved.sessionsDir = input.sessionsDir
      } catch (error) {
        if (error instanceof CodexhostHostError) throw error
        throw new CodexhostHostError('pathUnsafe', sanitize(error), { cause: error })
      }
    }
    return resolved
  }

  async function ping(): Promise<CodexhostPingResult> {
    return await sendCommand<CodexhostPingResult>({
      command: 'ping',
      payload: {},
      timeoutMs: controlCommandTimeoutMs,
    })
  }

  async function check(input: CodexhostCheckInput): Promise<CodexhostCheckResult> {
    const entryGeneration = hostGeneration
    assertGenerationActive(entryGeneration, 'check')
    if (input.signal?.aborted) {
      throw new CodexhostHostError('workerTimeout', 'CodexHost check 请求在发送前已取消', { command: 'check' })
    }

    await assertCodexhostOrdinaryUser({
      isPackaged: options.isPackaged,
      platform,
      windowsCliExecution: options.windowsCliExecution,
      resolveWindowsExecution: options.resolveWindowsExecution,
      processElevated: options.processElevated,
      isProcessElevated: options.isProcessElevated,
      env: baseEnv,
      getuid: options.getuid,
      geteuid: options.geteuid,
    })

    assertGenerationActive(entryGeneration, 'check')
    registerSensitiveSecret(input.apiKey)
    if (input.cwd !== undefined) {
      assertPathSafe(input.cwd, 'CodexHost 检查工作目录')
    }
    if (input.dshHomeDir !== undefined) {
      assertPathSafe(input.dshHomeDir, 'CodexHost DSH 主目录')
    }

    const resolvedExe = await resolveCodexhostEngineExecutable(input.engine, {
      platform,
      env: baseEnv,
      executablePath: input.executablePath,
      harnessLaunch: input.harnessLaunch,
      resolveClaudeCommand: options.resolveClaudeCommand,
      resolveHarnessLaunch: options.resolveHarnessLaunch,
      assertPathSafe: (targetPath, label) => assertPathSafe(targetPath, label),
      userHome,
      sensitiveValues: getSensitiveValues(),
    })

    try {
      assertGenerationActive(entryGeneration, 'check')
      const result = await sendCommand<CodexhostCheckResult>({
        command: 'check',
        payload: {
          engine: input.engine,
          command: resolvedExe.command,
          ...(resolvedExe.commandArgs ? { commandArgs: [...resolvedExe.commandArgs] } : {}),
          ...(resolvedExe.nodeRuntimePath ? { nodeRuntimePath: resolvedExe.nodeRuntimePath } : {}),
          ...(input.endpoint ? { endpoint: input.endpoint } : {}),
          ...(input.dshHomeDir ? { dshHomeDir: input.dshHomeDir } : {}),
          ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
          ...(input.apiKey ? { apiKey: input.apiKey } : {}),
          ...(input.provider ? { provider: input.provider } : {}),
          ...(input.apiProtocol ? { apiProtocol: input.apiProtocol } : {}),
          ...(input.models ? { models: input.models } : {}),
          ...(input.environment ? { environment: { ...input.environment } } : {}),
          ...(input.cwd ? { cwd: input.cwd } : {}),
        },
        timeoutMs: input.timeoutMs ?? checkCommandTimeoutMs,
        signal: input.signal,
        expectedGeneration: entryGeneration,
      })
      assertGenerationActive(entryGeneration, 'check')
      return {
        ...result,
        ...(result.message ? { message: sanitize(result.message) } : {}),
      }
    } finally {
      await resolvedExe.release?.().catch(() => undefined)
    }
  }

  async function open(input: CodexhostOpenInput): Promise<CodexhostSessionResult> {
    const entryGeneration = hostGeneration
    const effectiveSessionId = input.sessionId ?? randomUUID()
    assertGenerationActive(entryGeneration, 'open', effectiveSessionId)
    if (input.signal?.aborted) {
      throw new CodexhostHostError('workerTimeout', 'CodexHost open 请求在发送前已取消', {
        command: 'open',
        sessionId: effectiveSessionId,
      })
    }

    registerSensitiveSecret(input.apiKey)
    await assertCodexhostOrdinaryUser({
      isPackaged: options.isPackaged,
      platform,
      windowsCliExecution: options.windowsCliExecution,
      resolveWindowsExecution: options.resolveWindowsExecution,
      processElevated: options.processElevated,
      isProcessElevated: options.isProcessElevated,
      env: baseEnv,
      getuid: options.getuid,
      geteuid: options.geteuid,
    })

    assertGenerationActive(entryGeneration, 'open', effectiveSessionId)
    assertPathSafe(input.cwd, 'CodexHost 会话工作目录')
    let attachmentRoot: HostAttachmentRoot | undefined
    if (input.allowedAttachmentDir !== undefined) {
      assertPathSafe(input.allowedAttachmentDir, 'CodexHost 附件目录')
      attachmentRoot = {
        rawDir: (platform === 'win32' ? path.win32 : path.posix).resolve(input.allowedAttachmentDir),
        realDir: resolveRealpathOrSelf(input.allowedAttachmentDir, platform),
      }
    }

    const sessionScope: CodexhostSessionScope = input.sessionScope ?? 'subagent'
    const harnessDirs = await resolveHarnessDirsForSession(input.engine, sessionScope, input)
    assertGenerationActive(entryGeneration, 'open', effectiveSessionId)
    const modelContext = resolveCodexhostModelContext(input.model, {
      appRoot: options.appRoot,
      explicitContextWindow: input.contextWindow,
      explicitMaxTokens: input.maxTokens,
    })

    const resolvedExe = await resolveCodexhostEngineExecutable(input.engine, {
      platform,
      env: baseEnv,
      executablePath: input.executablePath,
      harnessLaunch: input.harnessLaunch,
      resolveClaudeCommand: options.resolveClaudeCommand,
      resolveHarnessLaunch: options.resolveHarnessLaunch,
      assertPathSafe: (targetPath, label) => assertPathSafe(targetPath, label),
      userHome,
      sensitiveValues: getSensitiveValues(),
    })

    try {
      assertGenerationActive(entryGeneration, 'open', effectiveSessionId)
      const result = await sendCommand<CodexhostSessionResult>({
        command: 'open',
        sessionId: effectiveSessionId,
        payload: {
          sessionId: effectiveSessionId,
          engine: input.engine,
          cwd: input.cwd,
          profile: input.profile ?? 'default',
          sessionScope,
          ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
          ...(input.model ? { model: input.model } : {}),
          ...(input.thinkingOptionId ? { thinkingOptionId: input.thinkingOptionId } : {}),
          ...(input.models ? { models: input.models } : {}),
          ...(modelContext.contextWindow !== undefined ? { contextWindow: modelContext.contextWindow } : {}),
          ...(modelContext.maxTokens !== undefined ? { maxTokens: modelContext.maxTokens } : {}),
          ...(input.provider ? { provider: input.provider } : {}),
          ...(input.apiKey ? { apiKey: input.apiKey } : {}),
          ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
          ...(input.apiProtocol ? { apiProtocol: input.apiProtocol } : {}),
          ...(input.mcpServers ? { mcpServers: input.mcpServers } : {}),
          ...(input.allowedTools ? { allowedTools: [...input.allowedTools] } : {}),
          ...(input.allowedAttachmentDir ? { allowedAttachmentDir: input.allowedAttachmentDir } : {}),
          ...(input.nativeSessionId ? { nativeSessionId: input.nativeSessionId } : {}),
          ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
          command: resolvedExe.command,
          ...(resolvedExe.commandArgs ? { commandArgs: [...resolvedExe.commandArgs] } : {}),
          ...(resolvedExe.nodeRuntimePath ? { nodeRuntimePath: resolvedExe.nodeRuntimePath } : {}),
          ...(harnessDirs.dshHomeDir ? { dshHomeDir: harnessDirs.dshHomeDir } : {}),
          ...(harnessDirs.sessionsDir ? { sessionsDir: harnessDirs.sessionsDir } : {}),
          ...(input.endpoint ? { endpoint: input.endpoint } : {}),
          ...(input.environment ? { environment: { ...input.environment } } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        },
        timeoutMs: input.requestTimeoutMs,
        signal: input.signal,
        expectedGeneration: entryGeneration,
      })

      assertGenerationActive(entryGeneration, 'open', result.sessionId)
      activeSessions.add(result.sessionId)
      if (attachmentRoot) {
        sessionAttachmentDirs.set(result.sessionId, attachmentRoot)
      }
      if (resolvedExe.release) {
        sessionReleasers.set(result.sessionId, resolvedExe.release)
      }
      return result
    } catch (error) {
      sessionAttachmentDirs.delete(effectiveSessionId)
      await resolvedExe.release?.().catch(() => undefined)
      throw error
    }
  }

  async function resume(input: CodexhostResumeInput): Promise<CodexhostSessionResult> {
    const entryGeneration = hostGeneration
    assertGenerationActive(entryGeneration, 'resume', input.sessionId)
    if (input.signal?.aborted) {
      throw new CodexhostHostError('workerTimeout', 'CodexHost resume 请求在发送前已取消', {
        command: 'resume',
        sessionId: input.sessionId,
      })
    }

    registerSensitiveSecret(input.apiKey)
    await assertCodexhostOrdinaryUser({
      isPackaged: options.isPackaged,
      platform,
      windowsCliExecution: options.windowsCliExecution,
      resolveWindowsExecution: options.resolveWindowsExecution,
      processElevated: options.processElevated,
      isProcessElevated: options.isProcessElevated,
      env: baseEnv,
      getuid: options.getuid,
      geteuid: options.geteuid,
    })

    assertGenerationActive(entryGeneration, 'resume', input.sessionId)
    if (input.cwd !== undefined) {
      assertPathSafe(input.cwd, 'CodexHost 会话工作目录')
    }
    let attachmentRoot: HostAttachmentRoot | undefined
    if (input.allowedAttachmentDir !== undefined) {
      assertPathSafe(input.allowedAttachmentDir, 'CodexHost 附件目录')
      attachmentRoot = {
        rawDir: (platform === 'win32' ? path.win32 : path.posix).resolve(input.allowedAttachmentDir),
        realDir: resolveRealpathOrSelf(input.allowedAttachmentDir, platform),
      }
    }

    const sessionScope: CodexhostSessionScope | undefined = input.sessionScope
    const harnessDirs = await resolveHarnessDirsForSession(
      input.engine,
      sessionScope ?? 'subagent',
      input,
    )
    assertGenerationActive(entryGeneration, 'resume', input.sessionId)
    const modelContext = resolveCodexhostModelContext(input.model, {
      appRoot: options.appRoot,
      explicitContextWindow: input.contextWindow,
      explicitMaxTokens: input.maxTokens,
    })

    const resolvedExe = await resolveCodexhostEngineExecutable(input.engine, {
      platform,
      env: baseEnv,
      executablePath: input.executablePath,
      harnessLaunch: input.harnessLaunch,
      resolveClaudeCommand: options.resolveClaudeCommand,
      resolveHarnessLaunch: options.resolveHarnessLaunch,
      assertPathSafe: (targetPath, label) => assertPathSafe(targetPath, label),
      userHome,
      sensitiveValues: getSensitiveValues(),
    })

    try {
      assertGenerationActive(entryGeneration, 'resume', input.sessionId)
      const result = await sendCommand<CodexhostSessionResult>({
        command: 'resume',
        sessionId: input.sessionId,
        payload: {
          sessionId: input.sessionId,
          engine: input.engine,
          ...(input.cwd ? { cwd: input.cwd } : {}),
          ...(input.profile ? { profile: input.profile } : {}),
          ...(sessionScope ? { sessionScope } : {}),
          ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
          ...(input.model ? { model: input.model } : {}),
          ...(input.thinkingOptionId ? { thinkingOptionId: input.thinkingOptionId } : {}),
          ...(input.models ? { models: input.models } : {}),
          ...(modelContext.contextWindow !== undefined ? { contextWindow: modelContext.contextWindow } : {}),
          ...(modelContext.maxTokens !== undefined ? { maxTokens: modelContext.maxTokens } : {}),
          ...(input.provider ? { provider: input.provider } : {}),
          ...(input.apiKey ? { apiKey: input.apiKey } : {}),
          ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
          ...(input.apiProtocol ? { apiProtocol: input.apiProtocol } : {}),
          ...(input.mcpServers ? { mcpServers: input.mcpServers } : {}),
          ...(input.allowedTools ? { allowedTools: [...input.allowedTools] } : {}),
          ...(input.allowedAttachmentDir ? { allowedAttachmentDir: input.allowedAttachmentDir } : {}),
          ...(input.nativeSessionId ? { nativeSessionId: input.nativeSessionId } : {}),
          ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
          command: resolvedExe.command,
          ...(resolvedExe.commandArgs ? { commandArgs: [...resolvedExe.commandArgs] } : {}),
          ...(resolvedExe.nodeRuntimePath ? { nodeRuntimePath: resolvedExe.nodeRuntimePath } : {}),
          ...(harnessDirs.dshHomeDir ? { dshHomeDir: harnessDirs.dshHomeDir } : {}),
          ...(harnessDirs.sessionsDir ? { sessionsDir: harnessDirs.sessionsDir } : {}),
          ...(input.endpoint ? { endpoint: input.endpoint } : {}),
          ...(input.environment ? { environment: { ...input.environment } } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        },
        timeoutMs: input.requestTimeoutMs,
        signal: input.signal,
        expectedGeneration: entryGeneration,
      })

      assertGenerationActive(entryGeneration, 'resume', result.sessionId)
      activeSessions.add(result.sessionId)
      if (attachmentRoot) {
        sessionAttachmentDirs.set(result.sessionId, attachmentRoot)
      }
      if (resolvedExe.release) {
        sessionReleasers.set(result.sessionId, resolvedExe.release)
      }
      return result
    } catch (error) {
      sessionAttachmentDirs.delete(input.sessionId)
      await resolvedExe.release?.().catch(() => undefined)
      throw error
    }
  }

  async function send(input: CodexhostSendInput): Promise<CodexhostSendResult> {
    const entryGeneration = hostGeneration
    if (input.attachments && input.attachments.length > 0) {
      const allowedRoot = sessionAttachmentDirs.get(input.sessionId)
      for (const att of input.attachments) {
        if (att.type === 'text') continue
        assertPathSafe(att.path, 'CodexHost 附件文件')
        if (!allowedRoot) {
          throw new CodexhostHostError('pathUnsafe', '当前会话未配置受信任的附件目录', {
            command: 'send',
            sessionId: input.sessionId,
          })
        }
        const resolvedCandidate = (platform === 'win32' ? path.win32 : path.posix).resolve(att.path)
        const realCandidate = resolveRealpathOrSelf(att.path, platform)
        const withinRaw = isPathWithinDir(allowedRoot.rawDir, resolvedCandidate, platform)
        const withinReal = isPathWithinDir(allowedRoot.realDir, realCandidate, platform)
        if (!withinRaw && !withinReal) {
          throw new CodexhostHostError('pathUnsafe', '附件路径超出当前会话允许的目录范围', {
            command: 'send',
            sessionId: input.sessionId,
          })
        }
      }
    }
    return await sendCommand<CodexhostSendResult>({
      command: 'send',
      sessionId: input.sessionId,
      payload: {
        sessionId: input.sessionId,
        text: input.text,
        ...(input.attachments && input.attachments.length > 0 ? { attachments: input.attachments } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.thinkingOptionId !== undefined ? { thinkingOptionId: input.thinkingOptionId } : {}),
        ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
      },
      timeoutMs: input.timeoutMs,
      signal: input.signal,
      expectedGeneration: entryGeneration,
    })
  }

  async function stop(sessionId: string, timeoutMs = controlCommandTimeoutMs): Promise<{ readonly sessionId: string; readonly stopped: boolean }> {
    return await sendCommand({
      command: 'stop',
      sessionId,
      payload: { sessionId },
      timeoutMs,
    })
  }

  async function respondApproval(input: CodexhostApprovalDecisionInput): Promise<{ readonly approvalId: string; readonly decision: 'allow' | 'deny' }> {
    return await sendCommand({
      command: 'respondApproval',
      payload: {
        approvalId: input.approvalId,
        decision: input.decision,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      },
      timeoutMs: input.timeoutMs ?? controlCommandTimeoutMs,
      signal: input.signal,
    })
  }

  async function respondQuestion(
    input: CodexhostQuestionResponseInput,
  ): Promise<{ readonly questionId: string; readonly cancelled: boolean }> {
    return await sendCommand({
      command: 'respondQuestion',
      payload: {
        questionId: input.questionId,
        answers: input.answers,
        ...(input.cancelled !== undefined ? { cancelled: input.cancelled } : {}),
      },
      timeoutMs: input.timeoutMs ?? controlCommandTimeoutMs,
      signal: input.signal,
    })
  }

  function hasPendingWindowsChild(sessionId?: string): boolean {
    if (platform !== 'win32') return false
    for (const { info } of trackedChildren.values()) {
      if (sessionId === undefined || info.sessionId === sessionId) return true
    }
    return false
  }

  async function close(sessionId?: string, timeoutMs = controlCommandTimeoutMs): Promise<{ readonly sessionId?: string; readonly closed: boolean }> {
    let result: { readonly sessionId?: string; readonly closed: boolean }
    try {
      result = await sendCommand({
        command: 'close',
        sessionId,
        payload: sessionId ? { sessionId } : {},
        timeoutMs,
      })
    } finally {
      await releaseSessionResources(sessionId)
    }
    return hasPendingWindowsChild(sessionId) ? { ...result, closed: false } : result
  }

  async function deleteSession(sessionId: string, timeoutMs = controlCommandTimeoutMs): Promise<{ readonly sessionId: string; readonly deleted: boolean }> {
    try {
      return await sendCommand({
        command: 'deleteSession',
        sessionId,
        payload: { sessionId },
        timeoutMs,
      })
    } finally {
      await releaseSessionResources(sessionId)
    }
  }

  async function forceTerminateSession(sessionId: string): Promise<void> {
    const entries: CodexhostTrackedChildProcess[] = []
    for (const tracked of trackedChildren.values()) {
      if (tracked.info.sessionId === sessionId) {
        entries.push(tracked.info)
      }
    }

    const inspectSessionPids = async (pids: readonly number[]): Promise<Map<number, CodexhostProcessIdentity | null>> => {
      if (platform !== 'win32') return await inspectIdentitiesOnce(pids)
      // An exit event can retire this precise record while the inspector
      // is running. Never wait on (or terminate) a replacement at that PID.
      function current(pid: number): boolean {
        const child = trackedChildren.get(pid)?.info
        return !!child && entries.includes(child)
      }
      const result = await inspectIdentitiesOnce(pids.filter(current))
      for (const pid of pids) {
        if (!current(pid)) result.set(pid, { pid, exists: false })
      }
      return result
    }

    const inspectIdentitiesWithRetry = async (pids: readonly number[]): Promise<Map<number, CodexhostProcessIdentity | null>> => {
      const merged = await inspectSessionPids(pids)
      const missingPids = pids.filter((pid) => (merged.get(pid) ?? null) === null)
      if (missingPids.length === 0) return merged
      const retryMap = await inspectSessionPids(missingPids)
      for (const pid of missingPids) {
        const retried = retryMap.get(pid) ?? null
        if (retried !== null) {
          merged.set(pid, retried)
        }
      }
      return merged
    }

    let firstFailure: unknown = null
    const confirmedGonePids = new Set<number>()
    if (entries.length > 0) {
      const stopDeadline = performance.now() + WINDOWS_SESSION_STOP_MS
      const initialIdentities = useWindowsHandles
        ? await inspectAndStopWindowsChildren(entries, stopDeadline, 'session')
        : await inspectIdentitiesWithRetry(entries.map((entry) => entry.pid))
      const liveTargets: CodexhostTrackedChildProcess[] = []
      const awaitingExit: CodexhostTrackedChildProcess[] = []
      const unconfirmedPids: number[] = []
      for (const entry of entries) {
        const identity = initialIdentities.get(entry.pid) ?? null
        const status = trackedChildStatus(entry, identity)
        if (status === 'match') {
          if (useWindowsHandles) awaitingExit.push(entry)
          else liveTargets.push(entry)
        } else if (status === 'gone') {
          confirmedGonePids.add(entry.pid)
        } else {
          unconfirmedPids.push(entry.pid)
        }
      }
      if (unconfirmedPids.length > 0) {
        firstFailure = new CodexhostHostError(
          'workerTimeout',
          `无法查询会话关联进程状态：${unconfirmedPids.join(', ')}`,
          { sessionId },
        )
      }

      const killedTargets: CodexhostTrackedChildProcess[] = []
      if (awaitingExit.length) {
        // A successful signal alone does not mean the process exited.
        // Keep unresolved records for the final session check and retry.
        await waitForWindowsExits(awaitingExit, Math.min(stopDeadline, performance.now() + 120))
      }
      for (const entry of liveTargets) {
        if (platform === 'win32' && trackedChildren.get(entry.pid)?.info !== entry) continue
        try {
          const kill = options.killTrackedChild
          const deadline = performance.now() + 1_500
          if (!kill) {
            await defaultKillTrackedChild(entry, platform, initialIdentities.get(entry.pid)!, deadline,
              () => trackedChildren.get(entry.pid)?.info === entry)
          } else if (platform === 'win32') {
            await withWindowsDeadline(deadline, () => kill(entry))
          } else {
            await kill(entry)
          }
          killedTargets.push(entry)
        } catch (error) {
          if (!firstFailure) firstFailure = error
        }
      }

      if (killedTargets.length > 0) {
        let recheckIdentities = await inspectIdentitiesWithRetry(killedTargets.map((entry) => entry.pid))
        let unresolvedTargets: CodexhostTrackedChildProcess[] = []
        for (const entry of killedTargets) {
          const identity = recheckIdentities.get(entry.pid) ?? null
          if (trackedChildStatus(entry, identity) !== 'gone') {
            unresolvedTargets.push(entry)
          } else {
            confirmedGonePids.add(entry.pid)
          }
        }
        if (unresolvedTargets.length > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 120)
            timer.unref?.()
          })
          recheckIdentities = await inspectIdentitiesWithRetry(unresolvedTargets.map((entry) => entry.pid))
          const stillRemaining: CodexhostTrackedChildProcess[] = []
          for (const entry of unresolvedTargets) {
            const identity = recheckIdentities.get(entry.pid) ?? null
            if (trackedChildStatus(entry, identity) !== 'gone') {
              stillRemaining.push(entry)
            } else {
              confirmedGonePids.add(entry.pid)
            }
          }
          unresolvedTargets = stillRemaining
        }
        if (unresolvedTargets.length > 0 && !firstFailure) {
          firstFailure = new CodexhostHostError(
            'workerTimeout',
            `未能结束或确认会话关联进程：${unresolvedTargets.map((e) => String(e.pid)).join(', ')}`,
            { sessionId },
          )
        }
      }
    }

    for (const entry of entries) {
      if (confirmedGonePids.has(entry.pid)) forgetChild(entry)
    }

    if (firstFailure) {
      throw firstFailure
    }

    // A worker may have reported another child during inspection or while
    // asynchronous resource release was in progress. Leave it for a retry.
    if (!hasPendingWindowsChild(sessionId)) await releaseSessionResources(sessionId)
    if (hasPendingWindowsChild(sessionId)) {
      throw new CodexhostHostError('workerTimeout', '仍有会话关联进程未确认退出，请重试', { sessionId })
    }
  }

  async function quiesce(): Promise<void> {
    hostGeneration += 1
    if (disposed) return
    await shutdownWorker('quiesce')
    if (!disposed && !suspendedForQuit) {
      status = 'idle'
    }
  }

  async function suspendForQuit(): Promise<void> {
    hostGeneration += 1
    if (disposed) return
    suspendedForQuit = true
    await shutdownWorker('suspend')
    if (!disposed && suspendedForQuit) {
      status = 'suspended'
    }
  }

  function resumeAfterAbortedQuit(): void {
    if (disposed) return
    suspendedForQuit = false
    if (status === 'suspended' || status === 'stopping') {
      status = activeWorker ? 'ready' : 'idle'
    }
  }

  function dispose(): Promise<void> {
    if (disposedCleanly) {
      return Promise.resolve()
    }
    if (inFlightDispose) {
      return inFlightDispose
    }
    disposed = true
    suspendedForQuit = false
    const run = shutdownWorker('dispose')
      .then(() => {
        disposedCleanly = platform !== 'win32' || (!trackedChildren.size && !pendingWindowsWorkers.size)
        if (disposedCleanly) clearCompletedWindowsCleanupNotice()
        status = 'disposed'
      })
      .catch((error) => {
        const safe = sanitize(error)
        lastError = safe
        status = 'disposed'
        options.log?.('error', 'codexhost.dispose.failed', safe, sanitizeDetailObject({ stateDir: options.stateDir }))
        throw error
      })
      .finally(() => {
        if (inFlightDispose === run) {
          inFlightDispose = null
        }
      })
    inFlightDispose = run
    return run
  }

  function getState(): CodexhostHostState {
    return {
      status,
      pid: activeWorker?.pid ?? null,
      activeSessions: [...activeSessions],
      lastError,
    }
  }

  function subscribe(listener: (event: CodexhostHostEvent) => void): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  return {
    bundlePath: resolveCodexhostWorkerBundlePath(options.appRoot),
    getState,
    subscribe,
    ping,
    check,
    open,
    resume,
    send,
    stop,
    respondApproval,
    respondQuestion,
    close,
    forceTerminateSession,
    deleteSession,
    quiesce,
    suspendForQuit,
    resumeAfterAbortedQuit,
    dispose,
  }
}

export type CodexhostHost = ReturnType<typeof createCodexhostHost>
