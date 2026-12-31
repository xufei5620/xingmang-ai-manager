import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { claudeDeniedRelayTools } from '../../claude-relay-tools'
import {
  commandEnvironment,
  trustedCommandEnvironment,
} from '../../command-runner'
import {
  assertNoReparseComponents,
  ensureSafeDataDirectory,
  removeSafeDataFile,
  removeSafeDataFileSync,
  writeAtomicSafeUtf8File,
} from '../../safe-local-data'
import {
  resolveCliCommand,
  type ResolveCliCommandOptions,
  type ResolvedCliCommand,
} from '../../tool-installation'
import type { WindowsCliExecutionMode } from '../../windows-elevation'
import type { WindowsMachinePaths } from '../../windows-machine-paths'
import {
  NATIVE_CHAT_CUSTOMER_MESSAGES,
  NativeChatAdapterError,
} from '../types'

export type ClaudeWirePermissionMode =
  | 'default'
  | 'acceptEdits'
  | 'auto'
  | 'plan'
  | 'bypassPermissions'

export interface ClaudeSemver {
  major: number
  minor: number
  patch: number
  prerelease: string | null
  raw: string
}

export interface ClaudeCliCapabilities {
  version: ClaudeSemver | null
  supportsNoSessionPersistence: boolean
  supportsEffort: boolean
  supportsApplyFlagSettings: boolean
  supportsThinkingDisplaySummarized: boolean
  supportsGetContextUsage: boolean
}

export const CLAUDE_SEMVER_GATES = {
  noSessionPersistence: '2.0.63',
  effort: '2.1.38',
  applyFlagSettings: '2.1.50',
  thinkingDisplaySummarized: '2.1.94',
  getContextUsage: '2.1.257',
} as const

export const CLAUDE_DEFAULT_VERSION_CHECK_TIMEOUT_MS = 8_000
const MAX_VERSION_OUTPUT_BYTES = 16 * 1024
const TEMP_SETTINGS_DIR_NAME = 'xingmang-claude-native-chat'

const BLOCKED_ENV_PREFIXES_UPPER = [
  'ANTHROPIC_',
  'OPENAI_',
  'DEEPSEEK_',
  'GEMINI_',
  'CLAUDE_CODE_',
  'DYLD_',
  'LD_',
] as const

const BLOCKED_ENV_EXACT_UPPER = new Set([
  'IS_SANDBOX',
  'AWS_BEARER_TOKEN_BEDROCK',
  'CLAUDECODE',
  'CLAUDE_EFFORT',
  'CLAUDE_PID',
  'CLAUDE_AGENT_SDK_VERSION',
  'CLAUDE_SESSION_ID',
])

const TELEMETRY_DISABLE_ENV = {
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1',
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
  CLAUDE_CODE_DISABLE_CRON: '1',
  // A conversation here starts only from what the signed-in account puts in it.
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_MAX_RETRIES: '0',
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  CLAUDE_CODE_ENABLE_TELEMETRY: '0',
} as const

export interface ResolvedClaudeCliExecutable {
  executable: string
  baseArgv: readonly string[]
  release?: () => Promise<void>
}

export interface ResolveClaudeExecutableDependencies {
  env?: NodeJS.ProcessEnv
  windowsExecutionMode?: WindowsCliExecutionMode
  resolveCliOptions?: ResolveCliCommandOptions
  resolveCommand?: (
    provider: 'claude',
    env?: NodeJS.ProcessEnv,
    windowsExecutionMode?: WindowsCliExecutionMode,
    options?: ResolveCliCommandOptions,
  ) => Promise<ResolvedCliCommand>
}

export interface BuildClaudeChildEnvironmentOptions {
  baseEnv?: NodeJS.ProcessEnv
  windowsExecutionMode?: WindowsCliExecutionMode
  platform?: NodeJS.Platform
  machinePaths?: WindowsMachinePaths
  extraEnv?: Record<string, string | undefined>
}

export interface QueryClaudeVersionDependencies {
  resolvedCommand: ResolvedClaudeCliExecutable
  env: NodeJS.ProcessEnv
  cwd?: string
  timeoutMs?: number
  platform?: NodeJS.Platform
  signal?: AbortSignal
  runVersionCommand?: (input: {
    executable: string
    argv: readonly string[]
    env: NodeJS.ProcessEnv
    cwd?: string
    timeoutMs: number
  }) => Promise<{ stdout: string; stderr: string; exitCode: number | null }>
}

export interface ClaudeTempSettingsPayload {
  env: {
    ANTHROPIC_BASE_URL: string
    ANTHROPIC_AUTH_TOKEN: string
    ANTHROPIC_API_KEY: ''
    CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1'
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1'
    CLAUDE_CODE_DISABLE_CRON: '1'
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1'
    CLAUDE_CODE_MAX_RETRIES: '0'
  }
  permissions: {
    defaultMode: ClaudeWirePermissionMode
    deny: readonly string[]
  }
  attribution?: { commit: ''; pr: '' }
  disableAllHooks?: true
}

export interface PosixSettingsRootFsSeams {
  resolveUid?: () => number | null
  mkdirSync?: (dir: string, options: { recursive: boolean; mode: number }) => void
  lstatSync?: (target: string) => Pick<fs.Stats, 'uid' | 'mode' | 'isDirectory'>
  chmodSync?: (target: string, mode: number) => void
  mkdtempSync?: (prefix: string) => string
  assertNoReparse?: (target: string, label: string) => void
}

export interface WriteClaudeSettingsOptions {
  loopbackBaseUrl: string
  loopbackToken: string
  defaultMode: ClaudeWirePermissionMode
  hidesCommitAttribution?: boolean
  probeMode?: boolean
  tempRootDir?: string
  platform?: NodeJS.Platform
  posixRootSeams?: PosixSettingsRootFsSeams
}

export interface ClaudeSettingsFileHandle {
  filePath: string
  cleanup: () => Promise<void>
  cleanupSync: () => void
}

export function mapExecutionModeToWindowsCliMode(
  executionMode?: WindowsCliExecutionMode,
): WindowsCliExecutionMode {
  return executionMode === 'same-user' ? 'same-user' : 'trusted-only'
}

export async function resolveClaudeCliExecutable(
  deps: ResolveClaudeExecutableDependencies = {},
): Promise<ResolvedClaudeCliExecutable> {
  const resolver = deps.resolveCommand ?? resolveCliCommand
  const executionMode = deps.windowsExecutionMode ?? 'trusted-only'
  try {
    const resolved = await resolver(
      'claude',
      deps.env ?? process.env,
      executionMode,
      deps.resolveCliOptions,
    )
    if (!resolved || !resolved.executable) {
      throw new NativeChatAdapterError(
        'TOOL_NOT_INSTALLED',
        NATIVE_CHAT_CUSTOMER_MESSAGES.TOOL_NOT_INSTALLED,
        { cause: 'missing-claude-executable' },
      )
    }
    return {
      executable: resolved.executable,
      baseArgv: [...(resolved.argv ?? [])],
      ...(resolved.release ? { release: resolved.release } : {}),
    }
  } catch (error) {
    if (error instanceof NativeChatAdapterError) {
      throw error
    }
    const detail = error instanceof Error ? error.message : String(error)
    const code = error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : ''
    if (
      code === 'ENOENT' ||
      /not installed|not found|enoent|未安装/i.test(detail)
    ) {
      throw new NativeChatAdapterError(
        'TOOL_NOT_INSTALLED',
        NATIVE_CHAT_CUSTOMER_MESSAGES.TOOL_NOT_INSTALLED,
        { cause: code || 'ENOENT' },
      )
    }
    throw new NativeChatAdapterError(
      'PROVIDER_UNAVAILABLE',
      NATIVE_CHAT_CUSTOMER_MESSAGES.PROVIDER_UNAVAILABLE,
      { retryable: true, cause: code || 'resolve-cli-failed' },
    )
  }
}

export function parseClaudeSemver(value: string): ClaudeSemver | null {
  const match = value.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/)
  if (!match) {
    return null
  }
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null
  }
  return {
    major,
    minor,
    patch,
    prerelease: match[4] ?? null,
    raw: value.trim(),
  }
}

export function parseClaudeVersionOutput(output: string): ClaudeSemver | null {
  if (!output || typeof output !== 'string') {
    return null
  }
  const lines = output.split(/\r?\n/)
  for (const line of lines) {
    const match = line.match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/)
    if (match) {
      const parsed = parseClaudeSemver(match[1])
      if (parsed) {
        return parsed
      }
    }
  }
  return null
}

export function compareClaudeSemver(
  left: ClaudeSemver | string,
  right: ClaudeSemver | string,
): number {
  const a = typeof left === 'string' ? parseClaudeSemver(left) : left
  const b = typeof right === 'string' ? parseClaudeSemver(right) : right
  if (!a || !b) {
    return 0
  }
  if (a.major !== b.major) {
    return a.major - b.major
  }
  if (a.minor !== b.minor) {
    return a.minor - b.minor
  }
  if (a.patch !== b.patch) {
    return a.patch - b.patch
  }
  if (a.prerelease === b.prerelease) {
    return 0
  }
  if (a.prerelease === null) {
    return 1
  }
  if (b.prerelease === null) {
    return -1
  }
  return a.prerelease.localeCompare(b.prerelease)
}

export function isClaudeVersionAtLeast(
  version: ClaudeSemver | string | null,
  minimum: string,
): boolean {
  if (!version) {
    return false
  }
  const parsed = typeof version === 'string' ? parseClaudeSemver(version) : version
  if (!parsed) {
    return false
  }
  return compareClaudeSemver(parsed, minimum) >= 0
}

export function resolveClaudeVersionCapabilities(
  version: ClaudeSemver | null,
): ClaudeCliCapabilities {
  return {
    version,
    supportsNoSessionPersistence: isClaudeVersionAtLeast(
      version,
      CLAUDE_SEMVER_GATES.noSessionPersistence,
    ),
    supportsEffort: isClaudeVersionAtLeast(
      version,
      CLAUDE_SEMVER_GATES.effort,
    ),
    supportsApplyFlagSettings: isClaudeVersionAtLeast(
      version,
      CLAUDE_SEMVER_GATES.applyFlagSettings,
    ),
    supportsThinkingDisplaySummarized: isClaudeVersionAtLeast(
      version,
      CLAUDE_SEMVER_GATES.thinkingDisplaySummarized,
    ),
    supportsGetContextUsage: isClaudeVersionAtLeast(
      version,
      CLAUDE_SEMVER_GATES.getContextUsage,
    ),
  }
}

function shouldStripClaudeEnvKey(key: string): boolean {
  const upper = key.toUpperCase()
  if (BLOCKED_ENV_EXACT_UPPER.has(upper)) {
    return true
  }
  return BLOCKED_ENV_PREFIXES_UPPER.some((prefix) => upper.startsWith(prefix))
}

function mergeNoProxyEntries(existing: string | undefined): string {
  const required = ['127.0.0.1', 'localhost']
  const entries = (existing ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
  const seen = new Set(entries.map((entry) => entry.toLowerCase()))
  for (const host of required) {
    if (!seen.has(host)) {
      entries.push(host)
      seen.add(host)
    }
  }
  return entries.join(',')
}

function findEnvKeyCaseInsensitive(
  env: NodeJS.ProcessEnv,
  targetUpper: string,
): string | undefined {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === targetUpper && env[key] !== undefined) {
      return env[key]
    }
  }
  return undefined
}

function deleteEnvKeysCaseInsensitive(
  env: NodeJS.ProcessEnv,
  targetUpper: string,
): void {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === targetUpper) {
      delete env[key]
    }
  }
}

export function buildClaudeChildEnvironment(
  options: BuildClaudeChildEnvironmentOptions = {},
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform
  const sourceEnv = options.baseEnv ?? process.env
  const executionMode = options.windowsExecutionMode ?? 'trusted-only'
  const base =
    executionMode === 'same-user'
      ? commandEnvironment(sourceEnv)
      : trustedCommandEnvironment(sourceEnv, options.machinePaths, platform)

  const sanitized: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) {
      continue
    }
    if (shouldStripClaudeEnvKey(key)) {
      continue
    }
    sanitized[key] = value
  }

  for (const [key, value] of Object.entries(TELEMETRY_DISABLE_ENV)) {
    deleteEnvKeysCaseInsensitive(sanitized, key.toUpperCase())
    sanitized[key] = value
  }

  const existingNoProxy =
    sanitized.NO_PROXY ??
    sanitized.no_proxy ??
    findEnvKeyCaseInsensitive(sanitized, 'NO_PROXY')
  const mergedNoProxy = mergeNoProxyEntries(existingNoProxy)
  if (platform === 'win32') {
    deleteEnvKeysCaseInsensitive(sanitized, 'NO_PROXY')
    sanitized.NO_PROXY = mergedNoProxy
    deleteEnvKeysCaseInsensitive(sanitized, 'PYTHONIOENCODING')
    sanitized.PYTHONIOENCODING = 'utf-8'
  } else {
    sanitized.NO_PROXY = mergedNoProxy
    sanitized.no_proxy = mergedNoProxy
  }

  if (options.extraEnv) {
    for (const [key, value] of Object.entries(options.extraEnv)) {
      if (shouldStripClaudeEnvKey(key)) {
        continue
      }
      if (value === undefined) {
        deleteEnvKeysCaseInsensitive(sanitized, key.toUpperCase())
      } else {
        sanitized[key] = value
      }
    }
  }

  return sanitized
}

export async function queryClaudeCliVersion(
  deps: QueryClaudeVersionDependencies,
): Promise<{ version: ClaudeSemver | null; capabilities: ClaudeCliCapabilities }> {
  const timeoutMs = deps.timeoutMs ?? CLAUDE_DEFAULT_VERSION_CHECK_TIMEOUT_MS
  const argv = [...deps.resolvedCommand.baseArgv, '--version']

  const output = deps.runVersionCommand
    ? await deps.runVersionCommand({
        executable: deps.resolvedCommand.executable,
        argv,
        env: deps.env,
        cwd: deps.cwd,
        timeoutMs,
      })
    : await runBoundedVersionProcess({
        executable: deps.resolvedCommand.executable,
        argv,
        env: deps.env,
        cwd: deps.cwd,
        timeoutMs,
        platform: deps.platform ?? process.platform,
        signal: deps.signal,
      })

  const combined = `${output.stdout}\n${output.stderr}`
  const version = parseClaudeVersionOutput(combined)
  return {
    version,
    capabilities: resolveClaudeVersionCapabilities(version),
  }
}

function runBoundedVersionProcess(input: {
  executable: string
  argv: readonly string[]
  env: NodeJS.ProcessEnv
  cwd?: string
  timeoutMs: number
  platform: NodeJS.Platform
  signal?: AbortSignal
}): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  return new Promise((resolve, reject) => {
    let stdoutBytes = 0
    let stderrBytes = 0
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let settled = false
    let timer: NodeJS.Timeout | undefined

    const child = spawn(input.executable, [...input.argv], {
      cwd: input.cwd,
      env: input.env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const cleanupTimer = () => {
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      input.signal?.removeEventListener('abort', giveUp)
    }

    const finishError = (err: unknown) => {
      if (settled) {
        return
      }
      settled = true
      cleanupTimer()
      reject(err)
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= MAX_VERSION_OUTPUT_BYTES) {
        return
      }
      const remaining = MAX_VERSION_OUTPUT_BYTES - stdoutBytes
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
      stdoutBytes += slice.length
      stdoutChunks.push(slice)
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= MAX_VERSION_OUTPUT_BYTES) {
        return
      }
      const remaining = MAX_VERSION_OUTPUT_BYTES - stderrBytes
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
      stderrBytes += slice.length
      stderrChunks.push(slice)
    })

    child.on('error', (error) => {
      const code = error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code ?? '')
        : ''
      if (code === 'ENOENT') {
        finishError(
          new NativeChatAdapterError(
            'TOOL_NOT_INSTALLED',
            NATIVE_CHAT_CUSTOMER_MESSAGES.TOOL_NOT_INSTALLED,
            { cause: 'ENOENT' },
          ),
        )
        return
      }
      finishError(
        new NativeChatAdapterError(
          'PROVIDER_UNAVAILABLE',
          NATIVE_CHAT_CUSTOMER_MESSAGES.PROVIDER_UNAVAILABLE,
          { retryable: true, cause: code || 'version-check-spawn-error' },
        ),
      )
    })

    child.on('close', (code) => {
      if (settled) {
        return
      }
      settled = true
      cleanupTimer()
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        exitCode: code,
      })
    })

    function killAndFail(cause: string): void {
      try {
        if (input.platform === 'win32') {
          child.kill()
        } else {
          child.kill('SIGKILL')
        }
      } catch {
        // ignore kill failure
      }
      finishError(
        new NativeChatAdapterError(
          'PROVIDER_UNAVAILABLE',
          NATIVE_CHAT_CUSTOMER_MESSAGES.PROVIDER_UNAVAILABLE,
          { retryable: true, cause },
        ),
      )
    }

    function giveUp(): void {
      killAndFail('version-check-stopped')
    }

    timer = setTimeout(() => killAndFail('version-check-timeout'), input.timeoutMs)
    input.signal?.addEventListener('abort', giveUp, { once: true })
    if (input.signal?.aborted) giveUp()
  })
}

function defaultTempRootDir(platform: NodeJS.Platform = process.platform): string {
  const baseTmp = os.tmpdir()
  if (platform === 'win32') {
    return path.join(baseTmp, TEMP_SETTINGS_DIR_NAME)
  }
  try {
    return path.join(fs.realpathSync(baseTmp), TEMP_SETTINGS_DIR_NAME)
  } catch {
    return path.join(baseTmp, TEMP_SETTINGS_DIR_NAME)
  }
}

function currentPosixEffectiveUid(): number | null {
  if (typeof process.geteuid === 'function') {
    return process.geteuid()
  }
  if (typeof process.getuid === 'function') {
    return process.getuid()
  }
  return null
}

export function isExclusivelyOwnedPosixDirectory(
  stats: Pick<fs.Stats, 'uid' | 'mode' | 'isDirectory'>,
  uid: number | null,
): boolean {
  if (uid === null) {
    return false
  }
  return stats.isDirectory() && stats.uid === uid && (stats.mode & 0o077) === 0
}

export function ensureTrustedClaudeSettingsRoot(options: {
  requestedRootDir?: string
  platform?: NodeJS.Platform
  seams?: PosixSettingsRootFsSeams
}): { rootDir: string; createdEphemeralRoot: boolean } {
  const fsPlatform = options.seams ? (options.platform ?? process.platform) : process.platform
  const hasExplicitRoot = Boolean(options.requestedRootDir)
  const candidateRoot = options.seams
    ? (options.requestedRootDir ?? defaultTempRootDir(fsPlatform))
    : path.resolve(options.requestedRootDir ?? defaultTempRootDir(fsPlatform))

  if (fsPlatform === 'win32') {
    ensureSafeDataDirectory(candidateRoot, 'claude-native-chat-settings-dir')
    assertNoReparseComponents(candidateRoot, 'claude-native-chat-settings-dir')
    return { rootDir: candidateRoot, createdEphemeralRoot: false }
  }

  const seams = options.seams ?? {}
  const mkdirImpl = seams.mkdirSync ?? ((dir, opts) => fs.mkdirSync(dir, opts))
  const lstatImpl = seams.lstatSync ?? ((target) => fs.lstatSync(target))
  const chmodImpl = seams.chmodSync ?? ((target, mode) => fs.chmodSync(target, mode))
  const mkdtempImpl = seams.mkdtempSync ?? ((prefix) => fs.mkdtempSync(prefix))
  const assertNoReparseImpl = seams.assertNoReparse ?? assertNoReparseComponents
  const resolveUid = seams.resolveUid ?? currentPosixEffectiveUid

  mkdirImpl(candidateRoot, { recursive: true, mode: 0o700 })
  assertNoReparseImpl(candidateRoot, 'claude-native-chat-settings-dir')

  const uid = resolveUid()
  let stats = lstatImpl(candidateRoot)
  if (uid !== null && stats.isDirectory() && stats.uid === uid && (stats.mode & 0o077) !== 0) {
    chmodImpl(candidateRoot, 0o700)
    stats = lstatImpl(candidateRoot)
  }

  if (isExclusivelyOwnedPosixDirectory(stats, uid)) {
    return { rootDir: candidateRoot, createdEphemeralRoot: false }
  }

  if (hasExplicitRoot) {
    throw new Error('Claude settings directory is not exclusively owned with 0700 permissions')
  }

  const ephemeralPrefix = path.join(path.dirname(candidateRoot), `${TEMP_SETTINGS_DIR_NAME}-`)
  const ephemeralRoot = mkdtempImpl(ephemeralPrefix)
  assertNoReparseImpl(ephemeralRoot, 'claude-native-chat-settings-dir')
  const ephemeralStats = lstatImpl(ephemeralRoot)
  if (!isExclusivelyOwnedPosixDirectory(ephemeralStats, uid)) {
    throw new Error('Failed to create exclusively owned 0700 Claude settings directory')
  }
  return { rootDir: ephemeralRoot, createdEphemeralRoot: true }
}

function normalizeLoopbackOriginUrl(value: string): string {
  const parsed = new URL(value)
  if (parsed.protocol !== 'http:' || (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost')) {
    throw new Error('Claude settings loopback base URL must point to loopback HTTP')
  }
  return parsed.origin
}

export async function writeClaudeSettingsFile(
  options: WriteClaudeSettingsOptions,
): Promise<ClaudeSettingsFileHandle> {
  const platform = options.platform ?? process.platform
  const { rootDir, createdEphemeralRoot } = ensureTrustedClaudeSettingsRoot({
    requestedRootDir: options.tempRootDir,
    platform,
    seams: options.posixRootSeams,
  })

  const filePath = path.join(rootDir, `settings-${process.pid}-${randomUUID()}.json`)
  assertNoReparseComponents(filePath, 'claude-native-chat-settings-file')

  const payload: ClaudeTempSettingsPayload = {
    env: {
      ANTHROPIC_BASE_URL: normalizeLoopbackOriginUrl(options.loopbackBaseUrl),
      ANTHROPIC_AUTH_TOKEN: options.loopbackToken,
      ANTHROPIC_API_KEY: '',
      CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1',
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
      CLAUDE_CODE_DISABLE_CRON: '1',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      CLAUDE_CODE_MAX_RETRIES: '0',
    },
    permissions: {
      defaultMode: options.defaultMode,
      // The managed session deliberately ignores the customer's settings.
      deny: claudeDeniedRelayTools,
    },
    ...(options.hidesCommitAttribution ? { attribution: { commit: '', pr: '' } } : {}),
    ...(options.probeMode ? { disableAllHooks: true } : {}),
  }

  await writeAtomicSafeUtf8File(
    filePath,
    `${JSON.stringify(payload, null, 2)}\n`,
    'claude-native-chat-settings-file',
    {
      mode: 0o600,
    },
  )
  if (process.platform !== 'win32') {
    await fs.promises.chmod(filePath, 0o600)
  }

  let physicallyCleaned = false
  let inFlightCleanup: Promise<void> | null = null

  const onProcessExit = () => {
    cleanupSync()
  }
  process.once('exit', onProcessExit)

  const deregisterExitHook = () => {
    try {
      process.removeListener('exit', onProcessExit)
    } catch {
      // ignore listener removal failure
    }
  }

  const cleanupSync = () => {
    if (physicallyCleaned) {
      deregisterExitHook()
      return
    }
    try {
      removeSafeDataFileSync(filePath, 'claude-native-chat-settings-file')
      physicallyCleaned = true
    } catch {
      try {
        fs.rmSync(filePath, { force: true })
        physicallyCleaned = true
      } catch {
        // leave physicallyCleaned false if unlink failed
      }
    }
    if (createdEphemeralRoot && physicallyCleaned) {
      try {
        fs.rmdirSync(rootDir)
      } catch {
        // ignore if non-empty or already deleted
      }
    }
    if (physicallyCleaned) {
      deregisterExitHook()
    }
  }

  const cleanup = async () => {
    if (physicallyCleaned) {
      deregisterExitHook()
      return
    }
    if (inFlightCleanup) {
      return inFlightCleanup
    }
    inFlightCleanup = (async () => {
      let deleted = false
      try {
        await removeSafeDataFile(filePath, 'claude-native-chat-settings-file')
        deleted = true
      } catch {
        try {
          await fs.promises.rm(filePath, { force: true })
          deleted = true
        } catch {
          // leave physicallyCleaned false if unlink failed
        }
      }
      if (deleted) {
        physicallyCleaned = true
        if (createdEphemeralRoot) {
          try {
            await fs.promises.rmdir(rootDir)
          } catch {
            // ignore if non-empty or already deleted
          }
        }
        deregisterExitHook()
      }
    })().finally(() => {
      inFlightCleanup = null
    })
    return inFlightCleanup
  }

  return {
    filePath,
    cleanup,
    cleanupSync,
  }
}
