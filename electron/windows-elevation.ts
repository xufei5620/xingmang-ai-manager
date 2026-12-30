import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  cleanCommandOutput,
  isUserWritableResolvedPathSync,
  trustedCommandEnvironment,
  type CommandSpec,
} from './command-runner'
import { raceAbort } from './bounded-response'
import { activeProviderIds, cliCatalog } from './catalog'
import { isChineseSentence } from './chinese-sentence'
import { cliExitHintLines } from './cli-exit-hint'
import { assertNoReparseComponents, findReparseComponent } from './safe-local-data'
import { resolveWindowsMachinePaths, type WindowsMachinePaths } from './windows-machine-paths'
import { buildPowerShellModuleImportStatement, buildPowerShellPinnedModuleImportStatement } from './powershell-module-imports'

const execFileAsync = promisify(execFile)

export interface WindowsCliLaunchRequest {
  executable: string
  argv?: readonly string[]
  workspace: string
  title: string
  env?: NodeJS.ProcessEnv
}

export interface WindowsPowerShellLaunchPlan {
  executable: string
  argv: string[]
  cwd: string
  windowsHide: true
}

export interface WindowsPowerShellResolutionOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  isFile?: (candidate: string) => boolean
  isTrustedPath?: (candidate: string, env: NodeJS.ProcessEnv) => boolean
  machinePaths?: WindowsMachinePaths
}

export interface TrustedElevatedCliCommandOptions {
  env?: NodeJS.ProcessEnv
  isUserWritableResolvedPath?: (candidate: string, env: NodeJS.ProcessEnv) => boolean
  machinePaths?: WindowsMachinePaths
}

export type WindowsCliExecutionMode = 'trusted-only' | 'same-user'
export type WindowsTokenElevationType = 'default' | 'full' | 'limited'
/** 这个账号能不能自己提权：administrator = 在管理员组，standard = 不在，unknown = 没问出来。 */
export type WindowsElevationCapability = 'administrator' | 'standard' | 'unknown'

export interface ResolveWindowsCliExecutionModeOptions {
  isPackaged: boolean
  platform?: NodeJS.Platform
  probeAdministrator?: () => Promise<boolean>
  probeElevationType?: () => Promise<WindowsTokenElevationType>
  /** Mandatory integrity RID of the current token, or null when it cannot be read. */
  probeIntegrityRid?: () => Promise<number | null>
}

export interface WindowsAdministratorProbeOptions {
  env?: NodeJS.ProcessEnv
  machinePaths?: WindowsMachinePaths
  timeoutMs?: number
}

/** Resolve Windows PowerShell from the protected system directory. Never let
 * an elevated launch depend on the caller's (user-modifiable) PATH. */
export function windowsPowerShellExecutable(
  _env: NodeJS.ProcessEnv = process.env,
  machinePathsInput?: WindowsMachinePaths,
): string {
  if (process.platform !== 'win32' && !machinePathsInput) return 'powershell.exe'
  const machinePaths = machinePathsInput ?? resolveWindowsMachinePaths()
  return path.win32.join(machinePaths.system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

export function windowsPowerShellCandidates(
  _env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  machinePathsInput?: WindowsMachinePaths,
): string[] {
  if (platform !== 'win32') return []
  const machinePaths = machinePathsInput ?? resolveWindowsMachinePaths()
  const candidates = [
    path.win32.join(machinePaths.system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ]
  const programFilesRoots = [machinePaths.programFiles, machinePaths.programFilesX86]
    .filter((value): value is string => Boolean(value))
  for (const root of programFilesRoots) {
    const candidate = path.win32.join(root, 'PowerShell', '7', 'pwsh.exe')
    if (!candidates.some((value) => value.toLowerCase() === candidate.toLowerCase())) {
      candidates.push(candidate)
    }
  }
  return candidates
}

function regularFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile()
  } catch {
    return false
  }
}

/** Resolve only fixed, machine-level PowerShell locations. PATH is never read. */
export function resolveWindowsPowerShellExecutable(
  options: WindowsPowerShellResolutionOptions = {},
): string {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') throw new Error('PowerShell CLI 启动仅支持 Windows')
  const env = options.env ?? process.env
  const machinePaths = options.machinePaths ?? resolveWindowsMachinePaths()
  const isFile = options.isFile ?? regularFile
  const isTrustedPath = options.isTrustedPath
    ?? ((candidate, candidateEnv) => !isUserWritableResolvedPathSync(candidate, candidateEnv, machinePaths))
  const executable = windowsPowerShellCandidates(env, platform, machinePaths)
    .find((candidate) => isFile(candidate) && isTrustedPath(candidate, env))
  if (executable) return executable
  throw new Error(
    '未找到可用的系统 PowerShell；请启用 Windows PowerShell，或将 64 位 PowerShell 7 安装到 Program Files\\PowerShell\\7',
  )
}

/**
 * Detects the current Windows token without consulting PATH or a user-owned
 * executable. An invalid probe result is an error so callers can fail closed.
 */
export async function inspectCurrentWindowsProcessAdministrator(
  options: WindowsAdministratorProbeOptions = {},
): Promise<boolean> {
  if (process.platform !== 'win32') return false
  const env = options.env ?? process.env
  const machinePaths = options.machinePaths ?? resolveWindowsMachinePaths()
  const { stdout } = await execFileAsync(
    resolveWindowsPowerShellExecutable({ env, machinePaths }),
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '$identity=[Security.Principal.WindowsIdentity]::GetCurrent();$principal=[Security.Principal.WindowsPrincipal]::new($identity);$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
    ],
    {
      env: trustedCommandEnvironment(env, machinePaths),
      windowsHide: true,
      timeout: 8_000,
      maxBuffer: 64 * 1024,
    },
  )
  const value = stdout.trim().toLowerCase()
  if (value === 'true') return true
  if (value === 'false') return false
  throw new Error('无法确认当前 Windows 进程是否具有管理员权限')
}

/**
 * Whether this Windows account can raise itself to administrator at all. This is a
 * different question from `inspectCurrentWindowsProcessAdministrator`, which only
 * reports the *current* token: under UAC an administrator normally runs filtered,
 * so that probe answers "no" for an account that can elevate with one click, and
 * also "no" for a standard account that cannot elevate without someone else's
 * password. Node.js and the Codex desktop package both need a real elevation, so
 * the two cases have to be told apart before the UAC prompt appears.
 *
 * A UAC-filtered token still carries BUILTIN\Administrators in its group list
 * (as deny-only), which is why group membership survives the filtering and can be
 * read from the ordinary, unelevated process. whoami lists deny-only groups;
 * .NET's WindowsIdentity.Groups deliberately skips them, so a PowerShell probe
 * built on it calls every filtered administrator "standard". The SID is compared
 * as a whole quoted field so the answer does not depend on the display language,
 * and output without exactly one mandatory label is not whoami's and answers
 * "unknown".
 */
export function parseWindowsElevationCapability(output: string): WindowsElevationCapability {
  if (parseWindowsMandatoryLabelRid(output) === null) return 'unknown'
  return /"S-1-5-32-544"/.test(output) ? 'administrator' : 'standard'
}

export async function inspectWindowsElevationCapability(
  options: WindowsAdministratorProbeOptions & { signal?: AbortSignal } = {},
): Promise<WindowsElevationCapability> {
  if (process.platform !== 'win32') return 'unknown'
  try {
    return parseWindowsElevationCapability(await readCurrentWindowsTokenGroups(options))
  } catch {
    // Never let this probe break an install or a self-check: an unknown answer
    // only means the extra sentence is left out.
    return 'unknown'
  }
}

/**
 * 提权装好的东西归谁，决定普通账号该往哪儿走。Node.js 是机器级 MSI，换个管理员账号装一次，
 * 这台电脑上每个账号都能用；Codex 桌面端、Claude Desktop 走 Add-AppxPackage，只注册给装它的那个账号。
 */
export type WindowsElevatedInstallTarget =
  | { kind: 'machine' }
  | { kind: 'account'; product: string }

// 「Windows 账号」而不是「当前账号」：界面上「当前账号」指的是登录星芒的那个账号。
const standardAccountAccountStep = '请使用管理员账号登录 Windows，并在该账号中安装和使用'
const standardAccountMachineReach = '安装后本机所有 Windows 账号均可使用'

/**
 * The sentence appended when the account provably cannot elevate on its own.
 * Deliberately not an instruction to re-run the app as administrator: running
 * elevated bypasses the problem instead of fixing it, and this app is built to
 * run unelevated (I2 keeps the elevation boundary narrow on purpose).
 *
 * Nor is it "type an administrator's password at the prompt": both elevated
 * installers refuse a token that belongs to another account (exit 2225), so
 * over-the-shoulder credentials never finish the install. The old sentence sent
 * standard users round that loop. The way out is installing from an account
 * that is itself an administrator.
 */
export function windowsStandardAccountAdvice(target: WindowsElevatedInstallTarget = { kind: 'machine' }): string {
  const tail = '公司或学校的电脑请联系 IT 协助。'
  if (target.kind === 'account') {
    const product = /^[A-Za-z0-9]/.test(target.product) ? ` ${target.product}` : target.product
    return `此 Windows 账号没有管理员权限，无法安装${product}。如需使用，${standardAccountAccountStep}。${tail}`
  }
  return `此 Windows 账号没有管理员权限，无法完成安装。请先使用管理员账号登录 Windows，并在星芒中完成 Node.js 的安装，${standardAccountMachineReach}；随后切换回此账号并点击「重试」。${tail}`
}

/** 用户在授权窗口点了「否」或直接关掉。 */
export function windowsElevationCancelledMessage(
  subject: string,
  capability: WindowsElevationCapability = 'unknown',
  target: WindowsElevatedInstallTarget = { kind: 'machine' },
): string {
  const head = `已取消管理员授权，${subject}安装未开始。`
  return capability === 'standard'
    ? `${head}${windowsStandardAccountAdvice(target)}`
    : `${head}重新点击安装即可再次授权。`
}

/** 授权窗口出现过，但没拿到管理员权限（多半是账号本身没有）。 */
export function windowsElevationDeniedMessage(
  subject: string,
  capability: WindowsElevationCapability = 'unknown',
  target: WindowsElevatedInstallTarget = { kind: 'machine' },
): string {
  const head = `未获得管理员权限，${subject}安装已停止。`
  if (capability === 'standard') return `${head}${windowsStandardAccountAdvice(target)}`
  // 没问出账号类型（或问出是管理员）：先叫他点「是」，再把普通账号能走通的那条路说上。
  // 不说「输入管理员账号的密码」，理由见 windowsStandardAccountAdvice（#1321）。
  const standard = target.kind === 'account'
    ? standardAccountAccountStep
    : `请先使用管理员账号登录 Windows 完成安装，${standardAccountMachineReach}`
  return `${head}请在弹出的授权窗口中点击「是」；如本机登录的是普通账号，${standard}。`
}

export function parseWindowsTokenElevationType(value: string): WindowsTokenElevationType | null {
  const normalized = value.trim().toLowerCase()
  if (normalized === 'default' || normalized === 'full' || normalized === 'limited') return normalized
  return null
}

/** SECURITY_MANDATORY_HIGH_RID: every TokenElevationTypeFull token runs at or above it. */
const highMandatoryIntegrityRid = 0x3000

/**
 * Reads the mandatory label out of `whoami /groups /fo csv /nh`. Group names are
 * localized, SIDs are not, so only a quoted field that is exactly an S-1-16-*
 * SID counts; anything but exactly one such field is "unknown", never a guess.
 */
export function parseWindowsMandatoryLabelRid(output: string): number | null {
  const labels = [...output.matchAll(/"S-1-16-(\d{1,6})"/g)]
  if (labels.length !== 1) return null
  const rid = Number(labels[0][1])
  return Number.isSafeInteger(rid) ? rid : null
}

/**
 * whoami.exe answers in tens of milliseconds, where the Add-Type probe below has
 * to start PowerShell and compile C# first: seconds on an ordinary machine, and
 * past its 15 second cap on a slow one or right after boot. The main window
 * waits for this answer, so it is asked first.
 */
export async function inspectCurrentWindowsIntegrityRid(
  options: WindowsAdministratorProbeOptions = {},
): Promise<number | null> {
  if (process.platform !== 'win32') return null
  return parseWindowsMandatoryLabelRid(await readCurrentWindowsTokenGroups(options))
}

/**
 * Whether the current token runs at High integrity or above, which is what an
 * elevated administrator (or the built-in Administrator) holds. Null when the
 * label cannot be read; the caller decides what that means.
 */
export async function inspectCurrentWindowsProcessHighIntegrity(
  options: WindowsAdministratorProbeOptions = {},
): Promise<boolean | null> {
  const rid = await inspectCurrentWindowsIntegrityRid(options)
  return rid === null ? null : rid >= highMandatoryIntegrityRid
}

/**
 * The groups and mandatory label of this process's token cannot change while it
 * runs, so one whoami answer serves every caller. Launch used to start whoami
 * twice, once for the CLI execution boundary and once for whether an update may
 * install by itself (0.2.22 performance checkup #2).
 *
 * Callers that overlap share the query in flight, which keeps the timeout of the
 * caller that started it. A failure is not kept: the next caller asks again, as
 * every caller did before. A caller's abort signal only ends its own wait and is
 * never handed to whoami, so a self-check that gives up cannot fail an install
 * waiting on the same answer.
 */
export function createCurrentWindowsTokenGroupsReader(
  query: (options: WindowsAdministratorProbeOptions) => Promise<string>,
): (options: WindowsAdministratorProbeOptions & { signal?: AbortSignal }) => Promise<string> {
  let shared: Promise<string> | null = null
  return ({ signal, ...options }) => {
    if (signal?.aborted) return Promise.reject(signal.reason)
    if (!shared) {
      const pending = query(options)
      shared = pending
      pending.catch(() => {
        if (shared === pending) shared = null
      })
    }
    return signal ? raceAbort(shared, signal) : shared
  }
}

const readCurrentWindowsTokenGroups = createCurrentWindowsTokenGroupsReader(queryCurrentWindowsTokenGroups)

async function queryCurrentWindowsTokenGroups(options: WindowsAdministratorProbeOptions): Promise<string> {
  const env = options.env ?? process.env
  const machinePaths = options.machinePaths ?? resolveWindowsMachinePaths()
  const { stdout } = await execFileAsync(
    path.win32.join(machinePaths.system32, 'whoami.exe'),
    ['/groups', '/fo', 'csv', '/nh'],
    {
      env: trustedCommandEnvironment(env, machinePaths),
      windowsHide: true,
      timeout: options.timeoutMs ?? 5_000,
      maxBuffer: 256 * 1024,
    },
  )
  return stdout
}

/**
 * Distinguishes an explicitly elevated UAC token from a default token. The
 * built-in Administrator account can hold a high-integrity default token when
 * Admin Approval Mode is disabled; that is the account's ordinary execution
 * context, not an elevation boundary introduced by launching this app.
 */
/**
 * What the token-elevation probe hands PowerShell. Pure, so the script is checked as text on
 * every platform: compiling this Add-Type through csc.exe inside a cold Windows PowerShell is
 * what a busy runner kept failing to finish in time (#511).
 */
export function buildWindowsTokenElevationProbeScript(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -TypeDefinition @'",
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class XingMangTokenElevationProbe {',
    '  [DllImport("advapi32.dll", SetLastError = true)]',
    '  public static extern bool GetTokenInformation(IntPtr token, int informationClass, out int information, int informationLength, out int returnLength);',
    '}',
    "'@",
    '$identity = [Security.Principal.WindowsIdentity]::GetCurrent()',
    '$elevationType = 0',
    '$returnLength = 0',
    '$ok = [XingMangTokenElevationProbe]::GetTokenInformation($identity.Token, 18, [ref]$elevationType, 4, [ref]$returnLength)',
    'if (-not $ok) { throw "GetTokenInformation(TokenElevationType) failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())" }',
    'switch ($elevationType) {',
    '  1 { "default" }',
    '  2 { "full" }',
    '  3 { "limited" }',
    '  default { throw "Unexpected TokenElevationType: $elevationType" }',
    '}',
  ].join('\n')
}

export interface WindowsTokenElevationProbeOptions extends WindowsAdministratorProbeOptions {
  platform?: NodeJS.Platform
  /** Test seams: production leaves both unset and runs the resolved system PowerShell through execFile. */
  resolvePowerShell?: () => string
  run?: (executable: string, argv: string[], options: { env: NodeJS.ProcessEnv; timeoutMs: number; maxOutputBytes: number }) => Promise<string>
}

async function runTokenElevationProbe(
  executable: string,
  argv: string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number; maxOutputBytes: number },
): Promise<string> {
  const { stdout } = await execFileAsync(executable, argv, {
    env: options.env,
    windowsHide: true,
    timeout: options.timeoutMs,
    maxBuffer: options.maxOutputBytes,
  })
  return stdout
}

export async function inspectCurrentWindowsTokenElevationType(
  options: WindowsTokenElevationProbeOptions = {},
): Promise<WindowsTokenElevationType> {
  if ((options.platform ?? process.platform) !== 'win32') return 'default'
  const env = options.env ?? process.env
  const machinePaths = options.machinePaths ?? resolveWindowsMachinePaths()
  const executable = options.resolvePowerShell?.() ?? resolveWindowsPowerShellExecutable({ env, machinePaths })
  const stdout = await (options.run ?? runTokenElevationProbe)(
    executable,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', buildWindowsTokenElevationProbeScript()],
    {
      env: trustedCommandEnvironment(env, machinePaths),
      // Keep startup bounded: main-window creation waits for this probe.
      // A timeout is a failed probe; the caller decides what that means.
      timeoutMs: options.timeoutMs ?? 15_000,
      maxOutputBytes: 64 * 1024,
    },
  )
  const elevationType = parseWindowsTokenElevationType(stdout)
  if (!elevationType) throw new Error('无法确认当前 Windows 进程的令牌提升类型')
  return elevationType
}

/**
 * 探测失败的几种可以分辨的原因。只用来让客服看懂「这次为什么没问出来」，
 * **不参与判定**：按哪种方式处理只看完整性标签读没读出来（见
 * `resolveWindowsCliExecutionModeDetailed`）。
 */
export type WindowsExecutionProbeFailureReason =
  | 'timeout'
  | 'powershell-unavailable'
  | 'blocked'
  | 'unexpected-output'
  | 'failed'

export interface WindowsExecutionProbeFailure {
  reason: WindowsExecutionProbeFailureReason
  /** 上游原文的第一段，只进运行日志，不上屏、不进检查页。 */
  detail: string
}

export interface WindowsCliExecutionModeResolution {
  mode: WindowsCliExecutionMode
  /** 探测花了多久。主窗口要等它，慢机器上这一项本身就是线索。 */
  elapsedMs: number
  /** 只有探测失败时才有；这时 mode 可能是 same-user，也可能是 trusted-only。 */
  probeFailure?: WindowsExecutionProbeFailure
  /**
   * 这个进程是不是 High 完整性：自带 Administrator（没开管理员批准模式）、关了 UAC、右键
   * 「以管理员身份运行」都是。这时提权装 Node.js、Codex 桌面端、装更新都不会再弹授权窗口，
   * 界面就不说会弹（已知19）。只有读出了完整性标签才有这一项。
   */
  highIntegrity?: boolean
}

const PROBE_FAILURE_DETAIL_LIMIT = 300

function probeFailureText(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const stderr = (error as { stderr?: unknown }).stderr
  const stderrText = typeof stderr === 'string' ? stderr : Buffer.isBuffer(stderr) ? stderr.toString('utf8') : ''
  if (stderrText.trim()) return stderrText
  // execFile 的 message 是「Command failed: <整条命令行>」，命令行里就是探测脚本本身
  // （Add-Type、TokenElevationType 都在里面），拿它归类每次都会归成同一类。
  return error.message.startsWith('Command failed:') ? '' : error.message
}

/**
 * Classifies why the token probe failed without changing what the failure
 * means; that is decided by `resolveWindowsCliExecutionModeDetailed`. The
 * distinctions exist so support can tell a machine whose security software
 * blocks PowerShell's `Add-Type` compilation from one that was merely too slow.
 */
export function classifyWindowsExecutionProbeFailure(error: unknown): WindowsExecutionProbeFailure {
  const text = probeFailureText(error)
  // execFile 的 code 在进程非零退出时是退出码（数字），spawn 失败时才是 ENOENT 这类字符串。
  const code = error instanceof Error ? (error as { code?: unknown }).code : undefined
  const killed = error instanceof Error && (error as { killed?: unknown }).killed === true
  const signal = error instanceof Error ? (error as { signal?: unknown }).signal : undefined
  const fallbackDetail = [typeof code === 'string' || typeof code === 'number' ? `code=${code}` : '', typeof signal === 'string' ? `signal=${signal}` : '']
    .filter(Boolean)
    .join(' ')
  const detail = (text.replace(/\s+/g, ' ').trim() || fallbackDetail || 'unknown').slice(0, PROBE_FAILURE_DETAIL_LIMIT)
  let reason: WindowsExecutionProbeFailureReason = 'failed'
  // execFile 超时时先 kill 子进程，再以 killed=true、signal=SIGTERM 报错。
  if (killed || code === 'ETIMEDOUT' || /timed? ?out|超时/i.test(text)) reason = 'timeout'
  else if (code === 'ENOENT' || /未找到可用的系统 PowerShell/.test(text)) reason = 'powershell-unavailable'
  else if (
    code === 'EPERM'
    || code === 'EACCES'
    || /Add-Type|language mode|语言模式|Cannot add type|无法添加类型|csc\.exe|compil|编译|blocked|拦截|access is denied|拒绝访问|group policy|组策略/i.test(text)
  ) reason = 'blocked'
  else if (/无法确认当前 Windows 进程的令牌提升类型|Unexpected TokenElevationType/.test(text)) reason = 'unexpected-output'
  return { reason, detail }
}

const probeFailureDescriptions: Readonly<Record<WindowsExecutionProbeFailureReason, string>> = {
  timeout: '权限确认超过 15 秒未完成，常见于电脑运行较慢或刚开机',
  'powershell-unavailable': '系统自带的命令行组件缺失或无法打开',
  blocked: '权限确认被安全软件或电脑的管控策略拦截',
  'unexpected-output': '无法识别权限确认时系统返回的结果',
  failed: '权限确认出错',
}

/** 检查页与反馈报告共用的那半句原因，面向用户，不带任何上游原文。 */
export function describeWindowsExecutionProbeFailure(reason: WindowsExecutionProbeFailureReason): string {
  return probeFailureDescriptions[reason]
}

/** Packaged and development builds normally run as the current user. If a user
 * explicitly starts the app as administrator and that can be confirmed, retain
 * the restrictive boundary so user-writable commands are never inherited by the
 * elevated process. */
export async function resolveWindowsCliExecutionMode(
  options: ResolveWindowsCliExecutionModeOptions,
): Promise<WindowsCliExecutionMode> {
  return (await resolveWindowsCliExecutionModeDetailed(options)).mode
}

/**
 * Same decision as `resolveWindowsCliExecutionMode`, plus why a probe failed.
 *
 * A failed elevation probe is resolved by what the integrity label already said:
 * - label read as High or above: the token is known to be elevated (or the
 *   built-in Administrator), so the failure keeps the restrictive boundary;
 * - label unreadable too: nothing is known, and since this app never elevates
 *   itself that is overwhelmingly an ordinary user on a slow or locked-down
 *   machine. The strict fallback left exactly those users unable to install or
 *   open any tool, so it answers same-user (product decision, 2026-09-23).
 * The residual risk is an app started as administrator on a machine where
 * whoami and the PowerShell probe both fail; the self-check page still
 * compares the live token and tells that user to start it normally.
 */
export async function resolveWindowsCliExecutionModeDetailed(
  options: ResolveWindowsCliExecutionModeOptions & { now?: () => number },
): Promise<WindowsCliExecutionModeResolution> {
  const platform = options.platform ?? process.platform
  const now = options.now ?? Date.now
  const startedAt = now()
  let integrityRid: number | null = null
  const settle = (mode: WindowsCliExecutionMode, probeFailure?: WindowsExecutionProbeFailure) => ({
    mode,
    elapsedMs: Math.max(0, now() - startedAt),
    ...(probeFailure ? { probeFailure } : {}),
    ...(integrityRid === null ? {} : { highIntegrity: integrityRid >= highMandatoryIntegrityRid }),
  })
  if (platform !== 'win32') return settle('same-user')
  try {
    // Below High integrity the token cannot be the elevated half of a split
    // admin token, which is the only case that answers trusted-only, so the
    // verdict is the one the full probe would reach. At High and above (an
    // elevated admin, or the built-in Administrator with a default token) and
    // whenever the label cannot be read, the full probe still decides.
    const probeIntegrityRid = options.probeIntegrityRid
      ?? (options.probeElevationType || options.probeAdministrator ? undefined : inspectCurrentWindowsIntegrityRid)
    if (probeIntegrityRid) {
      integrityRid = await probeIntegrityRid().catch(() => null)
      if (integrityRid !== null && integrityRid < highMandatoryIntegrityRid) return settle('same-user')
    }
    if (options.probeElevationType) {
      return settle(await options.probeElevationType() === 'full' ? 'trusted-only' : 'same-user')
    }
    if (options.probeAdministrator) {
      return settle(await options.probeAdministrator() ? 'trusted-only' : 'same-user')
    }
    return settle(await inspectCurrentWindowsTokenElevationType() === 'full' ? 'trusted-only' : 'same-user')
  } catch (error) {
    return settle(integrityRid === null ? 'same-user' : 'trusted-only', classifyWindowsExecutionProbeFailure(error))
  }
}

function requireWindowsLaunchValue(value: string, label: string): string {
  if (!value.trim()) throw new Error(`${label}不能为空`)
  if (value.includes('\0')) throw new Error(`${label}包含无效字符`)
  return value
}

// PowerShell's tokenizer accepts U+2018..U+201B as single quotes too
// (CharExtensions.IsSingleQuote in engine/parser/CharTraits.cs), both to open
// and to close a verbatim string. Escaping only the ASCII quote lets a path
// such as C:\Users\O’Brien end the literal early and run the rest as code.
// Inside a verbatim string any quote character followed by another is read as
// one literal copy of the second, so doubling each one in place keeps the text.
export function powerShellLiteral(value: string): string {
  return `'${value.replace(/['\u2018-\u201b]/g, '$&$&')}'`
}

// Some path parameters are always resolved as wildcard patterns and have no
// -LiteralPath twin, Start-Process -WorkingDirectory among them
// (PathUtils.ResolveFilePath without isLiteralPath). Unescaped, D:\作业[1]
// means "作业1" and fails with "the wildcard path ... did not resolve to a
// file". The backtick is the escape character itself, so it is escaped too, or
// a name such as a`[1] turns back into a pattern. [WildcardPattern]::Escape
// leaves the backtick alone before PowerShell 7.6, Windows PowerShell 5.1 (the
// shell tried first) included, which is why this is done here and not in the
// script. Wrap the result in powerShellLiteral: a verbatim string hands the
// backticks over as typed.
export function escapePowerShellWildcard(value: string): string {
  return value.replace(/[`[\]*?]/g, '`$&')
}

export function encodeWindowsPowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

export function decodeWindowsPowerShellCommand(encodedCommand: string): string {
  return Buffer.from(encodedCommand, 'base64').toString('utf16le')
}

export function parseStartedWindowsProcessId(output: string): number | null {
  const line = output.split(/\r?\n/).map((entry) => entry.trim()).find(Boolean)
  if (!line || !/^\d{1,10}$/.test(line)) return null
  const processId = Number(line)
  return Number.isSafeInteger(processId) && processId > 0 ? processId : null
}

export function assertTrustedElevatedCliCommand(
  command: Pick<CommandSpec, 'executable' | 'argv'>,
  toolName: string,
  options: TrustedElevatedCliCommandOptions = {},
): void {
  const env = options.env ?? process.env
  const isUserWritableResolvedPath = options.isUserWritableResolvedPath
    ?? ((candidate, candidateEnv) => (
      isUserWritableResolvedPathSync(candidate, candidateEnv, options.machinePaths)
    ))
  const executable = requireWindowsLaunchValue(command.executable, 'CLI 路径')
  if (!path.win32.isAbsolute(executable)) {
    throw new Error(`${toolName}的运行时不是绝对路径，无法安全地以管理员权限执行`)
  }
  const targets = [
    { value: executable, label: '运行时' },
    ...command.argv
      .filter((argument) => path.win32.isAbsolute(argument))
      .map((value) => ({ value, label: 'CLI 脚本或绝对路径参数' })),
  ]
  const unsafe = targets.find((target) => isUserWritableResolvedPath(target.value, env))
  if (unsafe) {
    throw new Error(
      `${toolName}使用的${unsafe.label}位于用户可写目录、链接目标不可信或已失效，无法安全地以管理员权限执行；请通过本工具重新安装该 CLI（${unsafe.value}）`,
    )
  }
}

function windowsCliExitHint(lines: readonly string[], color: 'Cyan' | 'Yellow'): string {
  return ["Write-Host ''", ...lines.map((line) => `Write-Host ${powerShellLiteral(line)} -ForegroundColor ${color}`)].join('; ')
}

export const cliTerminalScriptModules = ['Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Management'] as const
// The broker gets 10 s to hand back the terminal's process id (launchCliPowerShell).
export const cliLaunchBrokerModules = ['Microsoft.PowerShell.Management'] as const
export const cliLaunchBrokerTimeoutMs = 10_000

export function buildCliLaunchPlan(
  request: WindowsCliLaunchRequest,
  resolvedPowerShellExecutable = windowsPowerShellExecutable(),
): WindowsPowerShellLaunchPlan {
  const cliExecutable = requireWindowsLaunchValue(request.executable, 'CLI 路径')
  const cliArguments = (request.argv ?? []).map((argument) => requireWindowsLaunchValue(argument, 'CLI 参数'))
  const workspace = requireWindowsLaunchValue(request.workspace, '项目文件夹')
  const title = requireWindowsLaunchValue(request.title, '窗口标题')
  const powershellExecutable = requireWindowsLaunchValue(resolvedPowerShellExecutable, '系统 PowerShell 路径')
  if (!path.win32.isAbsolute(powershellExecutable)) {
    throw new Error('系统 PowerShell 路径必须是绝对路径')
  }

  const terminalScript = [
    // 这个窗口是交给用户的，-NoProfile 让用户自己在 profile 里设的编码也不生效：
    // 简体中文 Windows 默认代码页是 936，CLI 让子进程跑 `dir`、`git log` 时读回的
    // 中文会按 GBK 解码，AI 看到的就是乱码。主进程自己起的探测脚本都写了同一句。
    // .NET 的 OutputEncoding / InputEncoding 赋值本身就会调 SetConsoleOutputCP /
    // SetConsoleCP，等价于 chcp 65001，所以不额外跑 chcp——那会在可能提权的窗口里
    // 引入一次 PATH 查找系统可执行文件（I14）。设不上只是继续乱码，不能因此让
    // 用户点「打开」后 CLI 根本起不来，所以整句吞掉异常。
    'try { $OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { }',
    // 以管理员身份打开时这个窗口的基底是 trustedCommandEnvironment，下面的 Remove-Item /
    // Set-Location / Write-Host 留给 PowerShell 自己找模块，要先把系统模块整个扫一遍
    // （CI 上 20 多秒），工具迟迟不出来。先按名字导入。
    buildPowerShellModuleImportStatement(cliTerminalScriptModules),
    `$Host.UI.RawUI.WindowTitle = ${powerShellLiteral(title)}`,
    // 只说终端能显示颜色，不逼着上色（D74）：FORCE_COLOR、CLICOLOR_FORCE 会让 AI 跑的命令接管道
    // 也输出颜色控制码，同 interactiveTerminalEnvironment，这个窗口里一并去掉。
    `$env:TERM = 'xterm-256color'`,
    `$env:COLORTERM = 'truecolor'`,
    `$env:CLICOLOR = '1'`,
    'Remove-Item Env:FORCE_COLOR -ErrorAction SilentlyContinue',
    'Remove-Item Env:CLICOLOR_FORCE -ErrorAction SilentlyContinue',
    'Remove-Item Env:NO_COLOR -ErrorAction SilentlyContinue',
    'Remove-Item Env:NODE_DISABLE_COLORS -ErrorAction SilentlyContinue',
    `Set-Location -LiteralPath ${powerShellLiteral(workspace)}`,
    `& ${powerShellLiteral(cliExecutable)}${cliArguments.map((argument) => ` ${powerShellLiteral(argument)}`).join('')}`,
    // 工具退出后 -NoExit 留下一个 PowerShell 提示符，小白会以为 AI 还在，往里打中文
    // 只换来一串红字。补一句中文告诉他下一步；各家退出码含义不一，非零只说「可能」。
    // 启动失败时 $LASTEXITCODE 仍是 $null，同样落到意外那一支。只输出固定文案，不引入变量。
    `if ($LASTEXITCODE -eq 0) { ${windowsCliExitHint(cliExitHintLines.normal, 'Cyan')} } else { ${windowsCliExitHint(cliExitHintLines.unexpected, 'Yellow')} }`,
  ].join('; ')
  const terminalEncodedCommand = encodeWindowsPowerShellCommand(terminalScript)
  const terminalArguments = [
    '-NoLogo',
    '-NoProfile',
    '-NoExit',
    '-EncodedCommand',
    terminalEncodedCommand,
  ]
  const brokerScript = [
    // 这一步的报错由 launchCliPowerShell 按 UTF-8 读回，describeWindowsCliLaunchError 再按
    // 中文字认原因；中文 Windows 默认 GBK，不切过来客户和客服看到的都是乱码，中文那几条
    // 也认不上。这个脚本不读控制台输入，所以只切输出；设不上照旧往下走，同终端窗口那句。
    'try { $OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { }',
    buildPowerShellModuleImportStatement(cliLaunchBrokerModules),
    '$ErrorActionPreference = "Stop"',
    // -WorkingDirectory 把方括号当通配符，文件夹叫「作业[1]」时每次都打不开，所以先转义；
    // 终端里那句 Set-Location 用的是 -LiteralPath，照原样给。
    // 出错时只把原因写回去：留给 PowerShell 自己报，它会包上一层 CLIXML，再附上出错的那行
    // 脚本，错误框里就是一串 XML。写 $_ 而不是 $_.Exception.Message：通配符那种报错的原因
    // 只在 ErrorDetails 里，异常本身只有一句「找不到文件」，还会被认成 PowerShell 不见了。
    `try { $process = Start-Process -FilePath ${powerShellLiteral(powershellExecutable)} -ArgumentList @(${terminalArguments.map(powerShellLiteral).join(', ')}) -WorkingDirectory ${powerShellLiteral(escapePowerShellWildcard(workspace))} -WindowStyle Normal -PassThru; [Console]::Out.WriteLine($process.Id) } catch { [Console]::Error.WriteLine($_.ToString()); exit 1 }`,
  ].join('; ')

  return {
    executable: powershellExecutable,
    argv: [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      encodeWindowsPowerShellCommand(brokerScript),
    ],
    cwd: workspace,
    windowsHide: true,
  }
}

// The broker's whole script travels base64-encoded on its command line, folder and home
// directory included, where the log's home-directory redaction cannot reach them. Node's
// message has it as -EncodedCommand <base64>; PowerShell's own error view quotes the line
// that launches the terminal, '-EncodedCommand', '<base64>'.
function redactEncodedCommand(value: string): string {
  return value.replace(/(-EncodedCommand['",\s]+)[A-Za-z0-9+/=]+/gi, '$1[REDACTED]')
}

function compactErrorDetail(value: string): string {
  return redactEncodedCommand(value)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400)
}

const clixmlEntities: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }

// XML escapes first, then PowerShell's own _xHHHH_ escapes for line breaks and other
// characters XML cannot hold; a literal "_x" in the text was itself written as _x005F_x.
function decodeClixmlText(value: string): string {
  return value
    .replace(/&(lt|gt|quot|apos|amp);/g, (_match, name: string) => clixmlEntities[name])
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
}

// What the error view puts around the cause, none of it the cause. Windows PowerShell 5.1
// says where the error happened, "At line:1 char:236" or "所在位置 行:1 字符: 236", then
// quotes the script and gives the category on lines starting with "+"; a failed command's
// cause comes before all that, but that of a script it never ran, such as one an antivirus
// blocked, after the quote. PowerShell 7 opens the latter with the reason alone
// ("ParserError:"), "Line |" and the quote as "1 | ...", then puts a row of "~" and the
// cause behind a "|".
const errorViewDecoration = /^(?:At line:\d+ char:\d+|所在位置 行:\d+ 字符: ?\d+|\+|Line \|$|\d+ \||~+$|[A-Za-z][\w.-]*:$)/
// A failed command's view opens with its name, "Start-Process : " or "Start-Process: ".
const errorViewCommandName = /^[A-Z][a-z]+-[A-Za-z]+ ?: /

// The broker's catch writes the cause alone, as plain text. Should the catch fail too, as
// its [Console] call does under Constrained Language Mode, or the script never run at all,
// PowerShell reports the error itself, and for a redirected stream the host wraps the
// report in CLIXML: <S S="Error"> elements holding the error view. Windows PowerShell 5.1
// breaks it over lines at the console width; PowerShell 7 colours it with ANSI escapes
// (both seen on the Windows CI runner).
export function parseWindowsCliLaunchCause(stderr: string): string | null {
  const text = cleanCommandOutput(stderr)
  // The host writes the CLIXML header the first time it reports anything, progress
  // included, but holds the XML until it exits, so what the catch wrote lands outside both.
  const written = text.replace(/#< CLIXML/g, '').replace(/<Objs[\s\S]*?(?:<\/Objs>|$)/g, '').trim()
  if (written) return written
  const lines = cleanCommandOutput([...text.matchAll(/<S S="Error">([^<]*)<\/S>/g)]
    .map((match) => decodeClixmlText(match[1]))
    .join(''))
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^\|\s*/, ''))
  // The first run of lines that are not decoration: 5.1 wraps the category lines as well,
  // and what they spill onto the next line does not start with "+".
  const start = lines.findIndex((line) => line && !errorViewDecoration.test(line))
  if (start < 0) return null
  const end = lines.findIndex((line, index) => index > start && errorViewDecoration.test(line))
  const cause = lines.slice(start, end < 0 ? undefined : end).filter(Boolean).join(' ')
  return cause.replace(errorViewCommandName, '') || null
}

export function describeWindowsCliLaunchError(error: unknown): string {
  const candidate = error as NodeJS.ErrnoException & { stderr?: unknown; stdout?: unknown; message?: unknown }
  // When the broker ran and failed, execFile's message only puts the whole command line in
  // front of its stderr, so the cause is read from stderr alone; a timeout leaves none and
  // falls through to the advice to look at the log. When PowerShell could not be started at
  // all, execFile still attaches an empty stderr, but the error names the spawn syscall and
  // its message says what went wrong, as do errors raised in launchCliPowerShell itself.
  const stderr = typeof candidate?.stderr === 'string' && typeof candidate.syscall !== 'string' ? candidate.stderr : null
  const detail = compactErrorDetail(stderr !== null
    ? parseWindowsCliLaunchCause(stderr) ?? ''
    : typeof candidate?.message === 'string' ? candidate.message : String(error ?? ''))
  const code = typeof candidate?.code === 'string' ? candidate.code.toUpperCase() : ''
  if (code === 'ENOENT' || /cannot find|找不到.*文件|系统找不到/i.test(detail)) {
    return '系统 PowerShell 启动文件不存在或已被移除，请修复 Windows PowerShell 或安装 PowerShell 7'
  }
  if (
    code === 'EACCES'
    || code === 'EPERM'
    || /access (?:is )?denied|permission denied|拒绝访问|无权访问/i.test(detail)
  ) {
    return 'Windows 拒绝访问 PowerShell 或项目文件夹，请检查文件夹权限后重试'
  }
  if (/directory (?:name )?is invalid|cannot find.*path|找不到.*路径|目录.*(?:无效|不存在)/i.test(detail)) {
    return '项目文件夹已失效或无法访问，请重新选择项目文件夹'
  }
  // 中文 Windows 上 PowerShell 的原话本来就是中文，照旧接上；英文的（spawn … EMFILE、英文系统的报错）和
  // 什么都没说的，只说原因已经记进运行日志：原话在 system-service.ts 的 terminal.failed 那条里（#1100 第1、4条）。
  return detail && isChineseSentence(detail)
    ? `Windows 无法启动 PowerShell：${detail}`
    : 'Windows 未能启动 PowerShell，原因已记录到运行日志。'
}

/** What the broker and Node reported about a launch that failed, for the log only. */
export interface WindowsCliLaunchOutput {
  stderr: string | null
  message: string | null
  /** The broker's exit code, or the errno when PowerShell could not be started at all. */
  code: number | string | null
  /** Set, along with killed, when the broker ran past cliLaunchBrokerTimeoutMs. */
  signal: string | null
  killed: boolean
}

export function buildWindowsCliLaunchOutput(error: unknown): WindowsCliLaunchOutput {
  const candidate = error as { stderr?: unknown; message?: unknown; code?: unknown; signal?: unknown; killed?: unknown } | null | undefined
  const stderr = typeof candidate?.stderr === 'string' ? candidate.stderr.trim() : ''
  const code = candidate?.code
  return {
    stderr: stderr ? redactEncodedCommand(stderr) : null,
    message: typeof candidate?.message === 'string' ? redactEncodedCommand(candidate.message) : null,
    code: typeof code === 'number' || typeof code === 'string' ? code : null,
    signal: typeof candidate?.signal === 'string' ? candidate.signal : null,
    killed: candidate?.killed === true,
  }
}

export class WindowsCliLaunchError extends Error {
  /** The message is all the error dialog shows; the rest goes to the log from here. */
  readonly launchOutput: WindowsCliLaunchOutput

  constructor(message: string, launchOutput: WindowsCliLaunchOutput) {
    super(message)
    this.name = 'WindowsCliLaunchError'
    this.launchOutput = launchOutput
  }
}

function assertAccessibleWorkspace(workspace: string): void {
  try {
    if (!fs.statSync(workspace).isDirectory()) throw new Error('not-directory')
    fs.accessSync(workspace, fs.constants.R_OK)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EACCES' || code === 'EPERM') {
      throw new Error('项目文件夹无法访问，请检查文件夹权限后重试')
    }
    throw new Error('项目文件夹不存在或已失效，请重新选择')
  }
}

/** 命令窗口里给人看的几句话，全是固定文案，不许拼进渲染进程传来的字。 */
export interface UnelevatedCommandWindowText {
  title: string
  /** 命令开始前那一行。 */
  running: string
  /** 卸载命令成功并且已确认原来的包目录消失。 */
  succeeded: string
  /** 命令失败时那一行，{code} 换成退出码。 */
  failed: string
}

export interface WindowsNpmUninstallTarget {
  prefix: string
  packageRoot: string
  packageName: string
}

export interface UnelevatedCommandWindowRequest {
  npmTarget: WindowsNpmUninstallTarget
  text: UnelevatedCommandWindowText
  env?: NodeJS.ProcessEnv
  machinePaths?: WindowsMachinePaths
}

export interface UnelevatedCommandWindowDependencies {
  platform?: NodeJS.Platform
  baseEnv?: NodeJS.ProcessEnv
  tempDirectory?: () => string
  isExplorerFile?: (candidate: string) => boolean
  realPath?: (candidate: string) => string
  spawnProcess?: typeof spawn
}

// Accept only an unambiguous local Windows layout. Never normalize away a
// component (in particular ".." across a junction) or let a shell or npm
// reinterpret an environment reference in a copied manual command.
export function isSafeWindowsNpmUninstallTarget(target: WindowsNpmUninstallTarget): boolean {
  if (!target || !activeProviderIds.some((id) => cliCatalog[id].packageName === target.packageName)) return false
  const { prefix, packageName, packageRoot } = target
  if (typeof prefix !== 'string' || !/^[A-Za-z]:\\/.test(prefix) || prefix.length > 1024) return false
  if (!prefix.slice(3).split('\\').every((part) =>
    /^[\p{L}\p{N}\p{M} ._@+()[\]'\u2018-\u201b-]{1,255}$/u.test(part)
    && !/[. ]$/.test(part)
    && !/^(?:con|prn|aux|nul|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(part))) return false
  return packageRoot === path.win32.join(prefix, 'node_modules', packageName)
}

// The Explorer hand-off cannot carry our argv or environment into the user's
// shell. Pass the prefix as data only and run node + npm-cli.js directly, like
// command-runner, so neither CALL's second expansion nor npm.cmd parses it.
// Explorer can supply its own PSModulePath. Pin imports to the system shell
// before checking whoami's mandatory label, also in ConstrainedLanguage.
// Walk the path again after npm. A missing child counts only below a readable
// prefix and only if a fresh listing of its parent confirms it is gone.
function buildUnelevatedNpmProgram(target: WindowsNpmUninstallTarget, system32: string): string {
  if (!isSafeWindowsNpmUninstallTarget(target)) throw new Error('无法确认卸载目标，已拒绝执行')
  return String.raw`
${buildPowerShellPinnedModuleImportStatement(['Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Management'])}
$ErrorActionPreference = 'Stop'
try {
  $groups = & ${powerShellLiteral(path.win32.join(system32, 'whoami.exe'))} /groups /fo csv /nh
  if ($LASTEXITCODE -ne 0) { exit 1 }
  $labels = @($groups | Select-String -Pattern '"S-1-16-[0-9]+"' -AllMatches | ForEach-Object { $_.Matches })
  if ($labels.Count -ne 1 -or $labels[0].Value -cne '"S-1-16-8192"') { exit 1 }
  $prefix = ${powerShellLiteral(target.prefix)}
  $name = ${powerShellLiteral(target.packageName)}
  $root = $prefix + '\node_modules\' + $name.Replace('/', '\')
  function Test-PackageRoot {
    $current = $root.Substring(0, 2)
    foreach ($part in $root.Substring(3).Split('\')) {
      $parent = $current
      $current += '\' + $part
      try { $item = Get-Item -LiteralPath $current -Force -ErrorAction Stop }
      catch {
        if ($_.FullyQualifiedErrorId -ne 'PathNotFound,Microsoft.PowerShell.Commands.GetItemCommand') { throw }
        $item = $null
      }
      if ($null -eq $item) {
        if ($current.Length -le $prefix.Length) { throw 'Missing prefix' }
        if (@(Get-ChildItem -LiteralPath $parent -Force -Name -ErrorAction Stop) -contains $part) { throw 'Unreadable directory' }
        return $false
      }
      if (!$item.PSIsContainer -or ([int]$item.Attributes -band 1024)) { throw 'Invalid directory' }
    }
    return $true
  }
  if (!(Test-PackageRoot)) { exit 1 }
  $shim = (Get-Command npm.cmd -CommandType Application).Source
  $dir = Split-Path -LiteralPath $shim
  $npm = $dir + '\node_modules\npm\bin\npm-cli.js'
  try { $node = (Get-Item -LiteralPath ($dir + '\node.exe') -Force -ErrorAction Stop).FullName }
  catch {
    if ($_.FullyQualifiedErrorId -ne 'PathNotFound,Microsoft.PowerShell.Commands.GetItemCommand') { throw }
    $node = (Get-Command node.exe -CommandType Application).Source
  }
  & $node $npm uninstall --global "--prefix=$prefix" --ignore-scripts --no-audit --no-fund $name
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  if (Test-PackageRoot) { exit 1 }
  exit 0
} catch { exit 1 }
`
}

/**
 * 拼出那个 .cmd。命令行只许 ASCII；说明文字可以是中文（已知33），但不许带 cmd 会当成
 * 命令符号的字（引号、百分号、&|<>^、半角括号、换行）：它们原样写进批处理，带上就成了
 * 另一条命令。
 *
 * 文件按 UTF-8（不带 BOM）写。cmd.exe 按当前代码页一行一行地读 .cmd：头两行只有 ASCII，
 * 第二行把这个窗口的代码页换成 UTF-8（65001），之后读到的每一行都按 UTF-8 解，中文才不乱码。
 * 以前这里全写英文，理由是「chcp 管不到解析」；那只对 chcp 那一行之前读进来的内容成立。
 * 这一点要在 Windows 真机上看过（星芒本来只支持 Windows 10 以上）。
 *
 * chcp 是 System32 里的外部程序，按固定解析出来的绝对路径叫它，不在窗口里查 PATH（I14 的
 * 口径；这个窗口虽然已经降权，也不多开这个口子）。
 */
export function buildUnelevatedCommandScript(npmTarget: WindowsNpmUninstallTarget, text: UnelevatedCommandWindowText, chcpPath: string): string {
  if (!/^[A-Za-z]:\\[\x20-\x7E]+\\chcp\.com$/i.test(chcpPath) || /["%!&|<>^]/.test(chcpPath)) {
    throw new Error('系统 chcp 路径无效，已拒绝执行')
  }
  const system32 = path.win32.dirname(chcpPath)
  const powershell = path.win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const encoded = encodeWindowsPowerShellCommand(buildUnelevatedNpmProgram(npmTarget, system32))
  const commandLine = `"${powershell}" -NoLogo -NoProfile -NonInteractive -EncodedCommand ${encoded}`
  if (!/^[\x20-\x7E]+$/.test(commandLine) || commandLine.length >= 8191) {
    throw new Error('降权卸载命令过长或包含非 ASCII 字符，已拒绝执行')
  }
  for (const line of [text.title, text.running, text.succeeded, text.failed.replaceAll('{code}', '')]) {
    if (!line.trim() || /["%&|<>^()\r\n]/.test(line)) throw new Error('降权命令窗口的说明文字含有命令符号，已拒绝执行')
  }
  return [
    '@echo off',
    `"${chcpPath}" 65001 >nul`,
    `title ${text.title}`,
    `echo ${text.running}`,
    'echo.',
    'setlocal DisableDelayedExpansion',
    'set "errorlevel="',
    commandLine,
    'set "exitCode=%errorlevel%"',
    'echo.',
    `if not "%exitCode%"=="0" (echo ${text.failed.replaceAll('{code}', '%exitCode%')}) else (echo ${text.succeeded})`,
    'echo.',
    'pause',
    'del "%~f0"',
    '',
  ].join('\r\n')
}

const unelevatedScriptLabel = '降权卸载脚本'

function normalizedWindowsComparisonPath(candidate: string): string {
  return path.win32.normalize(candidate).replace(/[\\/]+$/, '').toLowerCase()
}

function assertSafeUnelevatedScriptPath(scriptPath: string): void {
  assertNoReparseComponents(scriptPath, unelevatedScriptLabel)
  if (findReparseComponent(scriptPath)) {
    throw new Error(`${unelevatedScriptLabel}不能经过符号链接或目录联接`)
  }
}

/** 从提权进程以登录用户身份打开一个命令窗口。explorer.exe 始终以 shell 用户的
 * 令牌运行，它拉起的进程因此不会继承管理员令牌——这是不引入原生模块就能降权的
 * 常规做法。用于执行位于用户可写目录、不应以管理员身份运行的卸载脚本。 */
export async function launchUnelevatedCommandWindow(
  request: UnelevatedCommandWindowRequest,
  dependencies: UnelevatedCommandWindowDependencies = {},
): Promise<void> {
  const platform = dependencies.platform ?? process.platform
  if (platform !== 'win32') {
    throw new Error('降权命令窗口仅支持 Windows')
  }
  const machinePaths = request.machinePaths ?? resolveWindowsMachinePaths()
  const script = buildUnelevatedCommandScript(request.npmTarget, request.text, path.win32.join(machinePaths.system32, 'chcp.com'))
  const explorer = path.win32.join(machinePaths.systemRoot, 'explorer.exe')
  const isExplorerFile = dependencies.isExplorerFile ?? regularFile
  if (!isExplorerFile(explorer)) throw new Error('未找到 Windows 资源管理器，无法降权执行')
  const realPath = dependencies.realPath ?? (dependencies.isExplorerFile ? (candidate: string) => candidate : fs.realpathSync.native)
  let canonicalExplorer: string
  try {
    canonicalExplorer = realPath(explorer)
  } catch {
    throw new Error('无法解析受信任的 Windows 资源管理器')
  }
  if (normalizedWindowsComparisonPath(canonicalExplorer) !== normalizedWindowsComparisonPath(explorer)) {
    throw new Error('Windows 资源管理器路径经过了符号链接或目录联接，已拒绝执行')
  }

  const tempDirectory = (dependencies.tempDirectory ?? os.tmpdir)()
  if (!tempDirectory || !path.isAbsolute(tempDirectory)) {
    throw new Error('降权卸载脚本临时目录无效，已拒绝执行')
  }
  const scriptPath = path.join(tempDirectory, `xingmang-uninstall-${randomUUID()}.cmd`)
  assertSafeUnelevatedScriptPath(scriptPath)
  let directoryStats: fs.Stats
  try {
    directoryStats = fs.lstatSync(tempDirectory)
  } catch {
    throw new Error('降权卸载脚本临时目录不存在或无法访问')
  }
  if (!directoryStats.isDirectory() || directoryStats.isSymbolicLink()) {
    throw new Error('降权卸载脚本临时目录必须是普通目录')
  }
  await fs.promises.writeFile(scriptPath, script, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  assertSafeUnelevatedScriptPath(scriptPath)

  const sanitizedEnv = trustedCommandEnvironment(request.env ?? dependencies.baseEnv ?? process.env, machinePaths, 'win32')
  const spawnProcess = dependencies.spawnProcess ?? spawn
  const child = spawnProcess(canonicalExplorer, [scriptPath], {
    cwd: machinePaths.systemRoot,
    detached: true,
    shell: false,
    stdio: 'ignore',
    env: sanitizedEnv,
    windowsHide: false,
  })
  child.once('error', () => {
    try {
      assertSafeUnelevatedScriptPath(scriptPath)
      if (!fs.lstatSync(scriptPath).isSymbolicLink()) {
        void fs.promises.unlink(scriptPath).catch(() => undefined)
      }
    } catch {
      // Refuse to delete through a path that became unreadable or redirected after spawn failed.
    }
  })
  child.unref()
}

export async function launchCliPowerShell(
  request: WindowsCliLaunchRequest,
): Promise<void> {
  if (process.platform !== 'win32') {
    throw new Error('PowerShell CLI 启动仅支持 Windows')
  }
  assertAccessibleWorkspace(request.workspace)
  const powershellExecutable = resolveWindowsPowerShellExecutable()
  const plan = buildCliLaunchPlan(request, powershellExecutable)
  try {
    const { stdout } = await execFileAsync(plan.executable, plan.argv, {
      cwd: plan.cwd,
      env: request.env ?? process.env,
      windowsHide: plan.windowsHide,
      timeout: cliLaunchBrokerTimeoutMs,
      maxBuffer: 64 * 1024,
      encoding: 'utf8',
    })
    if (!parseStartedWindowsProcessId(stdout)) {
      throw new Error('PowerShell 启动代理未返回有效的终端进程 ID')
    }
  } catch (error) {
    throw new WindowsCliLaunchError(describeWindowsCliLaunchError(error), buildWindowsCliLaunchOutput(error))
  }
}
