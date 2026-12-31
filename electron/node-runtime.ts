import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  CommandRunnerError,
  runCommand,
  trustedCommandEnvironment,
  windowsSystemExecutable,
  type CommandResult,
  type RunCommandOptions,
} from './command-runner'
import { createTrustedTemporaryDirectory } from './trusted-temp'
import { createDownloadDeadline, downloadWithResume } from './download-retry'
import { isRegisteredTrustedManagedWindowsPath } from './managed-path-trust'
import {
  isTrustedWindowsMachinePath,
  pathWithinWindowsRoot,
  resolveWindowsMachinePaths,
  type WindowsMachinePaths,
} from './windows-machine-paths'
import { authenticodeSignatureModules, buildPowerShellModuleImportStatement, buildPowerShellPinnedModuleImportStatement } from './powershell-module-imports'
import { buildPowerShellJsonOutputStatements, powerShellUtf8OutputStatement } from './powershell-constrained-language'
import {
  encodeWindowsPowerShellCommand,
  inspectWindowsElevationCapability,
  powerShellLiteral,
  resolveWindowsPowerShellExecutable,
  windowsElevationCancelledMessage,
  windowsElevationDeniedMessage,
  windowsPowerShellExecutable,
  windowsStandardAccountAdvice,
  type WindowsElevationCapability,
} from './windows-elevation'
import { compareVersionsBy, minimumSupportedNodeVersion, nodeVersionStatus, parseNodeReleaseVersion } from './versions'
import { errorCodeClause, loggedFailureNextStep } from './failure-wording'
import { classifyNetworkFailure, isNetworkAuthenticationResponse, isProxyAuthFailure, networkFailureCode } from './network-failure'
import { classifyInstallDownloadIssue, installDownloadMessages } from './install-download-issue'
import { discardResponseBody, readBoundedResponseText } from './bounded-response'
import { readBoundedFileDigest } from './bounded-file'
import { assertSafeDataFile } from './safe-local-data'
import { fetchWithRedirectAllowlist } from './redirect-allowlist-fetch'

export type NodeRuntimeNetworkRegion =
  | 'mainland-china'
  | 'outside-mainland-china'
  | 'unknown'

export type NodeRuntimeArchitecture = 'x64' | 'arm64'
export type NodeRuntimeSource = 'winget' | 'npmmirror' | 'official'
export type NodeRuntimeInstallPhase =
  | 'checking'
  | 'resolving'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'complete'
  | 'error'

export interface NodeRuntimeInstallProgress {
  phase: NodeRuntimeInstallPhase
  source: NodeRuntimeSource | null
  message: string
  percent: number | null
  transferredBytes?: number
  totalBytes?: number | null
}

export interface NodeRuntimeInstallResult {
  installed: true
  action: 'installed' | 'unchanged'
  /** 'archive' = macOS 上把官方压缩包解到本软件自己的文件夹（macos-node-runtime.ts）。 */
  method: 'winget' | 'msi' | 'archive' | null
  source: NodeRuntimeSource | null
  version: string | null
  architecture: NodeRuntimeArchitecture
  /** The current app must restart to inherit the PATH written by the installer. */
  pathRefreshRequired: boolean
  /** Exit code 3010 means Windows requested a reboot to finish the MSI transaction. */
  systemRestartRequired: boolean
}

export interface NodeRuntimeRelease {
  version: string
  lts: string
  architecture: NodeRuntimeArchitecture
  fileName: string
}

export interface NodeRuntimeDownloadSource {
  id: Exclude<NodeRuntimeSource, 'winget'>
  label: string
  baseUrl: string
}

export interface NodeRuntimeProcessPlan {
  executable: string
  argv: readonly string[]
  timeoutMs: number
  /**
   * Counts only awake time toward timeoutMs (RunCommandOptions.timeoutExcludesSleep). Set on
   * the long installer runs, so closing the lid while one works does not end it on wake.
   */
  timeoutExcludesSleep?: boolean
  acceptedExitCodes: readonly number[]
  env?: NodeJS.ProcessEnv
  trustedPaths?: readonly string[]
  trustedOnly?: boolean
  /** Runs the fixed system installer through a UAC broker. */
  elevation?: 'uac'
  /** Expected MSI digest rechecked inside the elevated broker immediately before install. */
  integritySha256?: string
}

export interface NodeRuntimeInstallPlan {
  signature: NodeRuntimeProcessPlan
  msi: NodeRuntimeProcessPlan
}

export interface SystemWingetResolution {
  executable: string | null
  reason: string | null
}

export interface SystemWingetPackage {
  name: string
  packageFamilyName: string
  installLocation: string
}

export interface WindowsRestartStatus {
  required: boolean
  reasons: string[]
}

export interface NodeRuntimeInstallerDependencies {
  fetch: typeof globalThis.fetch
  /** 测试接缝：下载断了以后等多久再在同一条线路上接着下，缺省按真实时间等。 */
  waitBeforeResume?(milliseconds: number, signal?: AbortSignal): Promise<void>
  runProcess(plan: NodeRuntimeProcessPlan, signal?: AbortSignal): Promise<CommandResult>
  resolveWingetExecutable(signal?: AbortSignal): Promise<SystemWingetResolution>
  inspectInstalledNodeRuntime(signal?: AbortSignal): Promise<InstalledNodeRuntimeInspection>
  createTemporaryDirectory(): Promise<string>
  removeTemporaryDirectory(directory: string): Promise<void>
}

export interface InstallNodeRuntimeOptions {
  /**
   * 先走国内镜像还是官方源。可以给一个到要下载时才问的函数：Windows 先试 winget，没装成、
   * 借到下载专用线路以后才定（借到了就官方源优先），先算好就算早了（第二十八批 D）。
   * Windows 上它会被问两次：没借线路时问一次定试不试 winget（nodeRuntimeTriesWingetFirst），
   * 借到线路以后再问一次定先走哪个源。
   */
  networkRegion: NodeRuntimeNetworkRegion | (() => Promise<NodeRuntimeNetworkRegion>)
  architecture?: NodeJS.Architecture
  signal?: AbortSignal
  onProgress?: (progress: NodeRuntimeInstallProgress) => void
  /** 仅助手补装时传入。提交安装后目标已不再缺失，不能再用它判断安装结果。 */
  assertWorkbenchAllowed?: () => void | Promise<void>
  /** 异步复查结束后，交给系统执行前同步确认发起者仍有效。 */
  assertWorkbenchCurrent?: () => void
  preferWinget?: boolean
  temporaryDirectoryMode?: 'trusted-only' | 'same-user'
  /**
   * 星芒这次本身就带着管理员权限在跑（windows-elevation.ts 的 highIntegrity）：装安装包时 Windows
   * 不弹授权窗口，进度那句不说会弹（已知19）。缺省 = 会弹。
   */
  processElevated?: boolean
  dependencies?: Partial<NodeRuntimeInstallerDependencies>
  /**
   * 退到下安装包时才借下载专用线路。只有 Windows 这一份认它：winget 自己下载、不走这条线路；
   * macOS、Linux 一开始就是下载，由调用方整段包住。缺省 = 不借。
   */
  withDownloadRoute?: <T>(operation: () => Promise<T>) => Promise<T>
}

export interface AuthenticodeSignature {
  status: string
  subject: string
}

export interface InstalledNodeRuntimeInspection {
  executable: string
  version: string
  signature: AuthenticodeSignature
}

const metadataTimeoutMs = 30_000
const wingetTimeoutMs = 15 * 60_000
const installerTimeoutMs = 15 * 60_000
const maximumIndexBytes = 4 * 1024 * 1024
const maximumChecksumsBytes = 2 * 1024 * 1024
const maximumMsiBytes = 160 * 1024 * 1024
const minimumMsiBytes = 1024 * 1024
const appInstallerPackageName = 'Microsoft.DesktopAppInstaller'
const appInstallerPackageFamily = 'Microsoft.DesktopAppInstaller_8wekyb3d8bbwe'
const maximumNodeRedirects = 2

// The two probes below get 10 s each under trustedCommandEnvironment(), where a
// cmdlet left to autoloading costs the whole System32 module scan (see
// buildPowerShellModuleImportStatement); they import their modules by name.
export const windowsRestartStatusModules = ['Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Management'] as const
export const appInstallerQueryModules = ['Microsoft.PowerShell.Utility', 'Appx'] as const
export const nodeRuntimeWindowsProbeTimeoutMs = 10_000

// Written for ConstrainedLanguage too, where an application-control policy runs
// every -Command (see powershell-constrained-language.ts): a plain array and a
// hashtable instead of List[string] and [pscustomobject], both refused there.
export const windowsRestartStatusScript = [
  powerShellUtf8OutputStatement,
  buildPowerShellModuleImportStatement(windowsRestartStatusModules),
  "$ErrorActionPreference = 'Stop'",
  '$reasons = @()',
  "$componentServicing = 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Component Based Servicing\\RebootPending'",
  "$windowsUpdate = 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\WindowsUpdate\\Auto Update\\RebootRequired'",
  "if (Test-Path -LiteralPath $componentServicing) { $reasons += 'Windows 组件更新待重启' }",
  "if (Test-Path -LiteralPath $windowsUpdate) { $reasons += 'Windows Update 待重启' }",
  ...buildPowerShellJsonOutputStatements('@{ required = ($reasons.Count -gt 0); reasons = @($reasons) } | ConvertTo-Json -Compress'),
].join('; ')

const sources: Record<Exclude<NodeRuntimeSource, 'winget'>, NodeRuntimeDownloadSource> = {
  npmmirror: {
    id: 'npmmirror',
    label: '国内镜像',
    baseUrl: 'https://npmmirror.com/mirrors/node/',
  },
  official: {
    id: 'official',
    label: 'Node.js 官方源',
    baseUrl: 'https://nodejs.org/dist/',
  },
}

export const nodeInstallerSignatureScript = [
  powerShellUtf8OutputStatement,
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  buildPowerShellPinnedModuleImportStatement(authenticodeSignatureModules),
  "$signature = Get-AuthenticodeSignature -LiteralPath $env:XINGMANG_NODE_MSI_PATH -ErrorAction Stop",
  "$subject = if ($null -ne $signature.SignerCertificate) { $signature.SignerCertificate.Subject } else { '' }",
  ...buildPowerShellJsonOutputStatements('@{ status = [string]$signature.Status; subject = [string]$subject } | ConvertTo-Json -Compress'),
].join('; ')

export const installedNodeSignatureScript = [
  powerShellUtf8OutputStatement,
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  buildPowerShellPinnedModuleImportStatement(authenticodeSignatureModules),
  "$signature = Get-AuthenticodeSignature -LiteralPath $env:XINGMANG_NODE_EXE_PATH -ErrorAction Stop",
  "$subject = if ($null -ne $signature.SignerCertificate) { $signature.SignerCertificate.Subject } else { '' }",
  ...buildPowerShellJsonOutputStatements('@{ status = [string]$signature.Status; subject = [string]$subject } | ConvertTo-Json -Compress'),
].join('; ')

function encodedPowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

export const appInstallerQueryScript = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  powerShellUtf8OutputStatement,
  buildPowerShellModuleImportStatement(appInstallerQueryModules),
  `$packages = @(Get-AppxPackage -Name '${appInstallerPackageName}' -ErrorAction Stop | Sort-Object Version -Descending)`,
  'if ($packages.Count -eq 0) {',
  '  try {',
  `    $packages = @(Get-AppxPackage -AllUsers -Name '${appInstallerPackageName}' -ErrorAction Stop | Sort-Object Version -Descending)`,
  '  } catch {',
  '    $packages = @()',
  '  }',
  '}',
  'if ($packages.Count -gt 0) {',
  '  $package = $packages[0]',
  ...buildPowerShellJsonOutputStatements([
    '@{',
    '    name = [string]$package.Name',
    '    packageFamilyName = [string]$package.PackageFamilyName',
    '    installLocation = [string]$package.InstallLocation',
    '  } | ConvertTo-Json -Compress',
  ].join('\n')).map((statement) => `  ${statement}`),
  '}',
].join('\n')

export function parseSystemWingetPackage(value: string): SystemWingetPackage | null {
  const text = value.replace(/^\uFEFF/, '').trim()
  if (!text) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const name = typeof record.name === 'string' ? record.name.trim() : ''
  const packageFamilyName = typeof record.packageFamilyName === 'string'
    ? record.packageFamilyName.trim()
    : ''
  const installLocation = typeof record.installLocation === 'string'
    ? record.installLocation.trim()
    : ''
  if (!name || !packageFamilyName || !installLocation) return null
  return { name, packageFamilyName, installLocation }
}

export function parseWindowsRestartStatus(value: string): WindowsRestartStatus {
  const text = value.replace(/^\uFEFF/, '').trim()
  if (!text) throw new Error('Windows 待重启状态为空')
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    throw new Error('Windows 待重启状态格式无效')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Windows 待重启状态格式无效')
  }
  const record = parsed as Record<string, unknown>
  if (typeof record.required !== 'boolean' || !Array.isArray(record.reasons)) {
    throw new Error('Windows 待重启状态格式无效')
  }
  const reasons = record.reasons.filter((reason): reason is string => typeof reason === 'string' && reason.trim().length > 0)
  return { required: record.required || reasons.length > 0, reasons }
}

/** Reads the fixed Windows reboot markers without touching user-controlled PATH. */
export async function inspectWindowsRestartRequired(signal?: AbortSignal): Promise<WindowsRestartStatus> {
  if (process.platform !== 'win32') return { required: false, reasons: [] }
  const machinePaths = resolveWindowsMachinePaths()
  const result = await runCommand({
    executable: resolveWindowsPowerShellExecutable({ machinePaths }),
    argv: [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      encodedPowerShellCommand(windowsRestartStatusScript),
    ],
  }, {
    env: trustedCommandEnvironment(process.env, machinePaths, 'win32'),
    trustedOnly: true,
    timeoutMs: nodeRuntimeWindowsProbeTimeoutMs,
    maxOutputBytes: 64 * 1024,
    signal,
  })
  return parseWindowsRestartStatus(result.stdout)
}

export function systemWingetCandidate(
  packageInfo: SystemWingetPackage,
  machinePaths: WindowsMachinePaths,
): string | null {
  if (
    packageInfo.name !== appInstallerPackageName
    || packageInfo.packageFamilyName !== appInstallerPackageFamily
    || packageInfo.installLocation.includes('\0')
    || !path.win32.isAbsolute(packageInfo.installLocation)
  ) return null
  const windowsAppsRoot = path.win32.join(machinePaths.programFiles, 'WindowsApps')
  const installLocation = path.win32.normalize(packageInfo.installLocation)
  if (!pathWithinWindowsRoot(installLocation, windowsAppsRoot)) return null
  if (!path.win32.basename(installLocation).toLowerCase().startsWith('microsoft.desktopappinstaller_')) {
    return null
  }
  return path.win32.join(installLocation, 'winget.exe')
}

export async function resolveSystemWingetExecutable(
  signal?: AbortSignal,
): Promise<SystemWingetResolution> {
  if (process.platform !== 'win32') {
    return { executable: null, reason: '系统级 winget 检测仅支持 Windows' }
  }
  try {
    const machinePaths = resolveWindowsMachinePaths()
    const result = await runCommand({
      executable: resolveWindowsPowerShellExecutable({ machinePaths }),
      argv: [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        encodedPowerShellCommand(appInstallerQueryScript),
      ],
    }, {
      trustedOnly: true,
      machinePaths,
      timeoutMs: nodeRuntimeWindowsProbeTimeoutMs,
      maxOutputBytes: 128 * 1024,
      signal,
    })
    const packageInfo = parseSystemWingetPackage(result.stdout)
    if (!packageInfo) {
      return { executable: null, reason: '未检测到系统级 Microsoft App Installer 包' }
    }
    const candidate = systemWingetCandidate(packageInfo, machinePaths)
    if (!candidate) {
      return { executable: null, reason: 'Microsoft App Installer 包身份或安装目录校验失败' }
    }
    const realInstallLocation = fs.realpathSync.native(packageInfo.installLocation)
    const realExecutable = fs.realpathSync.native(candidate)
    const windowsAppsRoot = path.win32.join(machinePaths.programFiles, 'WindowsApps')
    if (
      !pathWithinWindowsRoot(realInstallLocation, windowsAppsRoot)
      || !pathWithinWindowsRoot(realExecutable, realInstallLocation)
      || path.win32.basename(realExecutable).toLowerCase() !== 'winget.exe'
      || !fs.statSync(realExecutable).isFile()
    ) {
      return { executable: null, reason: '系统级 winget 真实路径校验失败' }
    }
    return { executable: realExecutable, reason: null }
  } catch (error) {
    return {
      executable: null,
      reason: `系统级 winget 解析失败：${errorText(error)}`,
    }
  }
}

function report(
  options: Pick<InstallNodeRuntimeOptions, 'onProgress'>,
  progress: NodeRuntimeInstallProgress,
): void {
  options.onProgress?.(progress)
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error('操作已取消')
}

// 1618：Windows 同一时间只让装一个安装包，别的程序（多半是 Windows 更新）正在装。
// 跟从哪儿下载无关，认出它就不再换下载源重下（第三十五批 D）。
const windowsInstallerBusyMessage = 'Windows 正在安装其他程序（错误 1618），Node.js 尚未安装。请待其安装完成后再点击一键安装；如持续出现，请先重启电脑后重试'

// 授权窗口点了「否」、或者没拿到管理员权限时，runUacProcess 按账号类型写好的那两句（windows-elevation.ts）。
// 普通账号那句多出来的「输入管理员账号的密码 / 找 IT」是写给它的下一步，不能被下面那句泛话盖掉；
// 换个下载源重下，弹的还是同一个授权窗口、同一个账号，所以也不再换源（#1096）。
const elevationDeclinedSentence = /^(?:已取消管理员授权|未获得管理员权限)，/

function errorText(reason: unknown): string {
  const candidate = reason as { message?: unknown; stderr?: unknown } | null
  const raw = [
    typeof candidate?.message === 'string' ? candidate.message : '',
    typeof candidate?.stderr === 'string' ? candidate.stderr : '',
    typeof reason === 'string' ? reason : '',
  ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
  if (elevationDeclinedSentence.test(raw)) return raw
  if (/\b1602\b|取消|cancell?ed|declined/i.test(raw)) return '已取消管理员授权，Node.js 尚未安装'
  if (/\b1925\b/i.test(raw)) {
    return 'Windows Installer 拒绝了机器级安装（错误 1925）。请在管理员授权提示中选择“是”；如系统有待重启的更新，请先重启电脑后重试'
  }
  if (/\b1603\b/i.test(raw)) {
    return 'Windows Installer 安装失败（错误 1603）。请先重启 Windows 完成挂起的更新，再重新点击一键安装；如仍失败，请检查系统安装权限'
  }
  if (/\b1618\b/.test(raw)) return windowsInstallerBusyMessage
  if (raw) return raw
  return '未知错误'
}

/**
 * Node.js 自动安装没装成时上屏那句（#1100 第1条）。以前把每一步的原话拼在一起（「winget：命令执行失败
 * （退出码 -1978335212）：winget.exe；Node.js 官方源：fetch failed；…」），客户读不懂；现在只说一个原因和
 * 下一步，原话挂在 cause 上进运行日志。winget 那一步（先试的系统组件）不再上屏。几个下载源各有原因时，
 * 取最能动手的那一种：授权窗口那两句（点了「否」、没拿到管理员权限）和 Windows Installer 自己那几句
 * （1925、1603、1618，本来就是中文）、
 * 装完没找到能用的、安装包没过校验、网络不通、下载源出错，最后才是说不清的。
 */
export function describeNodeInstallFailure(errors: readonly unknown[]): string {
  const described = errors.map(nodeInstallFailureReason).sort((left, right) => left.rank - right.rank)
  const sentence = described[0]?.sentence ?? loggedFailureNextStep
  return `Node.js 自动安装失败：${sentence}`
}

/** 放安装包的临时文件夹建不起来时那句。 */
export function describeNodeStagingFailure(error: unknown): string {
  return `Node.js 自动安装失败：临时文件夹无法写入，安装包无处存放${errorCodeClause(error)}。请清理磁盘或重启电脑后点击「重试」。`
}

function withFullStop(sentence: string): string {
  return /[。！？]$/.test(sentence) ? sentence : `${sentence}。`
}

// 1618 那句开头 11-22 由「Windows 正在安装别的程序」改成「Windows 正在安装其他程序」（界面文案正式化第 13 批），两种都认。
const windowsInstallerSentences = /^(?:已取消管理员授权|未获得管理员权限|Windows Installer|Windows 正在安装(?:别的|其他)程序)/

/**
 * 只认 runUacProcess 抛出来的那两整句，不认 errorText 按「取消」「cancelled」猜出来的那句：
 * 猜错了就会把连不上之类的失败当成客户拒绝，备用下载源再也轮不到。
 */
function elevationDeclined(error: unknown): boolean {
  return error instanceof Error && elevationDeclinedSentence.test(error.message)
}

/** 保留原始校验结果供本机日志使用，不能把签名或执行前的复核失败也说成下载内容不符。 */
class NodeDownloadError extends Error {
  constructor(readonly issue: 'network-login' | 'content-mismatch', message: string) {
    super(message)
  }
}

function nodeDownloadFailure(response: Response): Error {
  const message = `HTTP ${response.status}`
  return (response.status === 401 || response.status === 403) && isNetworkAuthenticationResponse(response.status, response.headers.get('content-type'))
    ? new NodeDownloadError('network-login', message) : new Error(message)
}

/** 同样的状态码和大小错误可能来自网页或普通文件，拼成各源的文字之前先保留下载器的判断。 */
export function nodeRuntimeDownloadIssue(error: unknown, reason: string, connection = classifyNetworkFailure(error)) {
  if (error instanceof NodeDownloadError) return error.issue
  return isProxyAuthFailure(error) ? 'proxy-auth' : classifyInstallDownloadIssue(reason, connection)
}

function nodeInstallFailureReason(error: unknown): { rank: number; sentence: string } {
  if (error instanceof NodeDownloadError) return { rank: 2, sentence: installDownloadMessages[error.issue] }
  const connection = classifyNetworkFailure(error)
  // Electron 的 “Redirect was cancelled” 指跳转被拒，不能让下面的安装器把它解释成客户取消了授权。
  if (connection === 'intercepted') return { rank: 2, sentence: installDownloadMessages['network-login'] }
  const reason = errorText(error)
  if (windowsInstallerSentences.test(reason)) return { rank: 0, sentence: withFullStop(reason) }
  if (/安装后的 Node\.js/.test(reason)) return { rank: 1, sentence: '安装完成后未找到可用的 Node.js。请重启电脑后再次检查；如仍无法使用，请联系客服。' }
  if (/SHA-256|数字签名|签名|校验后发生变化|安装包大小无效|内容过小|下载不完整|超过 160 MB/.test(reason)) {
    return { rank: 2, sentence: '下载的安装包未通过校验，已删除。请点击「重试」；如持续出现，请更换网络。' }
  }
  const issue = nodeRuntimeDownloadIssue(error, reason, connection)
  if (issue) return { rank: 2, sentence: installDownloadMessages[issue] }
  const status = /^HTTP (\d{3})$/.exec(reason)?.[1]
  // 连上了、下载源那边自己出错，跟这台电脑的网络无关；说成「网络不通」会和错误框「下载源暂时出错」打架。
  if (status && status.startsWith('5')) return { rank: 4, sentence: `下载安装包时下载源出错（错误码 HTTP ${status}）。请几分钟后点击「重试」。` }
  if (connection || /fetch failed|请求超时|服务器返回了空响应|服务器没有返回安装包内容/.test(reason)) {
    const code = networkFailureCode(error)
    return { rank: 3, sentence: `下载安装包时网络不通${code ? `（错误码 ${code}）` : ''}。请检查网络后点击「重试」。` }
  }
  return { rank: 5, sentence: loggedFailureNextStep }
}

function sourceUrl(baseUrl: string, relativePath: string): string {
  return new URL(relativePath, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`).toString()
}

export function normalizeNodeRuntimeArchitecture(
  architecture: NodeJS.Architecture,
): NodeRuntimeArchitecture {
  if (architecture === 'x64' || architecture === 'arm64') return architecture
  throw new Error(`Node.js 自动安装暂不支持 ${architecture} 架构，仅支持 Windows x64/arm64`)
}

/**
 * Mirrors npmInstallRegistries: an unknown region means the region probe was
 * blocked, and the networks that block it are the same ones that cannot reach
 * nodejs.org. Falling back to the official source first stranded exactly the
 * users the mirror exists for. Both sources remain in the list, so the guess
 * only decides the order in which they are attempted.
 */
export function nodeRuntimeDownloadSources(
  region: NodeRuntimeNetworkRegion,
): [NodeRuntimeDownloadSource, NodeRuntimeDownloadSource] {
  return region === 'outside-mainland-china'
    ? [sources.official, sources.npmmirror]
    : [sources.npmmirror, sources.official]
}

export function resolveNodeRuntimeNetworkRegion(
  region: InstallNodeRuntimeOptions['networkRegion'],
): Promise<NodeRuntimeNetworkRegion> {
  return typeof region === 'function' ? region() : Promise.resolve(region)
}

/**
 * #1061 第5条：winget 按它自己的清单去 nodejs.org 下 Node.js，不走国内镜像，也借不到下载专用线路，
 * 国内网络上可能一直下到 15 分钟时限才轮到国内镜像。所以只在明确在海外时先试 winget；在国内或测不出位置
 * （测不出的跟国内一样处理，理由见 nodeRuntimeDownloadSources）直接下经过校验的安装包，镜像排第一。
 * 不改成给 winget 一个短时限：到点杀进程树，普通权限杀不到它提权拉起的 msiexec，真正在装的
 * Windows Installer 服务也可能还在装，后面安装包那一步就撞上 1618（Windows 正在装别的），
 * 整次安装反而失败。
 */
export function nodeRuntimeTriesWingetFirst(region: NodeRuntimeNetworkRegion): boolean {
  return region === 'outside-mainland-china'
}

/**
 * index.json 里每个版本的 files 列出它发布了哪些包：Windows 认 MSI，macOS 认
 * tar 压缩包（`osx-arm64-tar` → `node-vX-darwin-arm64.tar.gz`）。
 */
export type NodeRuntimePackageKind = 'windows-msi' | 'darwin-archive'

/**
 * index.json 里能证明「这一版有这个包」的键，任一个在就算。
 *
 * nodejs.org 的 index.json 从来不写 `win-arm64-msi`（2026-10-13 核过全部版本，一个都没有），
 * 可 v19.9.0 起每一版都发了 node-vX-arm64.msi，SHASUMS256.txt 里也有它。只认 msi 这个键，
 * ARM 电脑上 winget 没装成时，退到下安装包这一步永远挑不到版本。Windows ARM 的压缩包
 * 和 MSI 是同一批发的，就拿 `win-arm64-zip` 作证；包到底在不在，后面校验清单和数字签名照查。
 */
function nodeReleaseFileKeys(architecture: NodeRuntimeArchitecture, kind: NodeRuntimePackageKind): string[] {
  if (kind === 'darwin-archive') return [`osx-${architecture}-tar`]
  return architecture === 'arm64' ? ['win-arm64-msi', 'win-arm64-zip'] : [`win-${architecture}-msi`]
}

export function nodeRuntimePackageFileName(
  version: string,
  architecture: NodeRuntimeArchitecture,
  kind: NodeRuntimePackageKind,
): string {
  return kind === 'darwin-archive'
    ? `node-${version}-darwin-${architecture}.tar.gz`
    : `node-${version}-${architecture}.msi`
}

export function parseNodeReleaseIndex(
  input: string,
  architecture: NodeRuntimeArchitecture,
  kind: NodeRuntimePackageKind = 'windows-msi',
): NodeRuntimeRelease | null {
  if (!input.trim() || Buffer.byteLength(input, 'utf8') > maximumIndexBytes) return null
  try {
    const value = JSON.parse(input) as unknown
    if (!Array.isArray(value)) return null
    const fileKeys = nodeReleaseFileKeys(architecture, kind)
    const releases: NodeRuntimeRelease[] = []
    for (const entry of value) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const record = entry as Record<string, unknown>
      const files = record.files
      if (
        typeof record.version !== 'string'
        || !parseNodeReleaseVersion(record.version)
        || typeof record.lts !== 'string'
        || !record.lts.trim()
        || !Array.isArray(files)
        || !files.every((file) => typeof file === 'string')
        || !fileKeys.some((key) => files.includes(key))
      ) continue
      releases.push({
        version: record.version,
        lts: record.lts.trim(),
        architecture,
        fileName: nodeRuntimePackageFileName(record.version, architecture, kind),
      })
    }
    releases.sort((left, right) => compareVersionsBy(parseNodeReleaseVersion, right.version, left.version) ?? 0)
    return releases[0] ?? null
  } catch {
    return null
  }
}

export function parseNodeShasums(input: string, fileName: string): string | null {
  if (
    !input.trim()
    || Buffer.byteLength(input, 'utf8') > maximumChecksumsBytes
    || path.basename(fileName) !== fileName
  ) return null
  const matches = new Set<string>()
  for (const line of input.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const match = /^([a-fA-F0-9]{64})\s+\*?([^\s]+)$/.exec(line.trim())
    if (match && match[2] === fileName) matches.add(match[1].toLowerCase())
  }
  return matches.size === 1 ? [...matches][0] : null
}

export function parseAuthenticodeSignature(output: string): AuthenticodeSignature | null {
  const trimmed = output.trim().replace(/^\uFEFF/, '')
  if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > 64 * 1024) return null
  try {
    const value = JSON.parse(trimmed) as unknown
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const record = value as Record<string, unknown>
    if (typeof record.status !== 'string' || typeof record.subject !== 'string') return null
    return { status: record.status.trim(), subject: record.subject.trim() }
  } catch {
    return null
  }
}

export function validateNodeAuthenticodeSignature(signature: AuthenticodeSignature): string | null {
  if (signature.status.toLowerCase() !== 'valid') return `安装包数字签名状态不是 Valid（${signature.status || '空'}）`
  const commonName = /(?:^|,)\s*CN=([^,]+)/i.exec(signature.subject)?.[1]?.trim()
  if (commonName !== 'OpenJS Foundation' && commonName !== 'Node.js Foundation') {
    return '安装包数字签名发布者不是 OpenJS Foundation 或 Node.js Foundation'
  }
  return null
}

type InstalledNodePathTrustCheck = (
  executable: string,
  machinePaths: WindowsMachinePaths,
) => boolean

function validateInstalledNodeExecutablePath(
  executable: string,
  machinePaths: WindowsMachinePaths,
  isTrustedPath: InstalledNodePathTrustCheck,
): void {
  const expectedInstallRoot = path.win32.join(machinePaths.programFiles, 'nodejs')
  if (
    !path.win32.isAbsolute(executable)
    || executable.includes('\0')
    || path.win32.basename(executable).toLowerCase() !== 'node.exe'
    || !pathWithinWindowsRoot(executable, expectedInstallRoot)
  ) {
    throw new Error('安装后的 Node.js 可执行文件不在预期的系统级安装目录')
  }
  if (!isTrustedPath(executable, machinePaths)) {
    throw new Error('安装后的 Node.js 可执行文件不在受信任的受保护路径')
  }
}

export function validateInstalledNodeRuntimeInspection(
  inspection: InstalledNodeRuntimeInspection,
  machinePaths: WindowsMachinePaths = resolveWindowsMachinePaths(),
  isTrustedPath: InstalledNodePathTrustCheck = isTrustedWindowsMachinePath,
): string {
  validateInstalledNodeExecutablePath(inspection.executable, machinePaths, isTrustedPath)
  const version = inspection.version.trim()
  const status = nodeVersionStatus(version)
  if (status === 'unknown') throw new Error('安装后的 Node.js 版本输出无效')
  if (status === 'too-old') {
    const minimum = minimumSupportedNodeVersion
    throw new Error(
      `安装后的 Node.js 版本 ${version} 低于最低要求 v${minimum.major}.${minimum.minor}.${minimum.patch}`,
    )
  }
  const signatureError = validateNodeAuthenticodeSignature(inspection.signature)
  if (signatureError) {
    throw new Error(`安装后的 Node.js 可执行文件${signatureError.replace(/^安装包/, '')}`)
  }
  return version
}

interface NodeResourceIdentity {
  family: 'official' | 'npmmirror'
  suffix: string
}

function nodeResourceIdentity(value: string): NodeResourceIdentity {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error('Node.js 下载响应地址无效')
  }
  if (
    parsed.protocol !== 'https:'
    || parsed.port
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
  ) {
    throw new Error('Node.js 下载重定向到了未经批准的 HTTPS 主机')
  }
  const rules: Array<{ origin: string; root: string; family: NodeResourceIdentity['family'] }> = [
    { origin: 'https://nodejs.org', root: '/dist/', family: 'official' },
    { origin: 'https://npmmirror.com', root: '/mirrors/node/', family: 'npmmirror' },
    { origin: 'https://cdn.npmmirror.com', root: '/binaries/node/', family: 'npmmirror' },
  ]
  const rule = rules.find((candidate) => (
    parsed.origin.toLowerCase() === candidate.origin
    && parsed.pathname.startsWith(candidate.root)
  ))
  if (!rule) throw new Error('Node.js 下载重定向到了未经批准的 HTTPS 主机')
  const suffix = parsed.pathname.slice(rule.root.length)
  if (!suffix || suffix.includes('\\') || /(?:^|\/)\.\.?($|\/)/.test(suffix)) {
    throw new Error('Node.js 下载重定向到了未经批准的资源路径')
  }
  return { family: rule.family, suffix }
}

/** Accept only the exact resource on the official host or npmmirror's fixed CDN mapping. */
function validateNodeResourceUrl(value: string, expected: NodeResourceIdentity): URL {
  const actual = nodeResourceIdentity(value)
  if (actual.family !== expected.family || actual.suffix !== expected.suffix) {
    throw new Error('Node.js 下载重定向到了未经批准的资源路径')
  }
  return new URL(value)
}

export function validateNodeResponseUrl(responseUrl: string, expectedUrl: string): void {
  validateNodeResourceUrl(responseUrl, nodeResourceIdentity(expectedUrl))
}

export async function fetchTrustedNodeResource(
  url: string,
  init: RequestInit,
  fetchImplementation: typeof globalThis.fetch,
): Promise<Response> {
  const expected = nodeResourceIdentity(url)
  return fetchWithRedirectAllowlist(url, init, fetchImplementation, {
    label: 'Node.js 下载',
    maximumRedirects: maximumNodeRedirects,
    validate: (candidate) => validateNodeResourceUrl(candidate, expected),
  })
}

export function buildNodeRuntimeInstallPlan(
  msiPath: string,
  powershellExecutable = windowsPowerShellExecutable(),
  trustedOnly = true,
  machinePaths?: WindowsMachinePaths,
  integritySha256?: string,
): NodeRuntimeInstallPlan {
  if (integritySha256 !== undefined && !/^[a-f0-9]{64}$/i.test(integritySha256)) {
    throw new Error('Node.js 安装包 SHA-256 格式无效')
  }
  const roots = machinePaths ?? (process.platform === 'win32' ? resolveWindowsMachinePaths() : undefined)
  const signatureEnv = {
    ...trustedCommandEnvironment(process.env, roots, roots ? 'win32' : process.platform),
    XINGMANG_NODE_MSI_PATH: msiPath,
  }
  return {
    signature: {
      executable: powershellExecutable,
      argv: [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        encodedPowerShellCommand(nodeInstallerSignatureScript),
      ],
      timeoutMs: 60_000,
      acceptedExitCodes: [0],
      env: signatureEnv,
      trustedPaths: [msiPath],
      ...(!trustedOnly ? { trustedOnly: false } : {}),
    },
    msi: {
      executable: windowsSystemExecutable('msiexec.exe', process.env, 'win32', machinePaths),
      argv: ['/i', msiPath, '/qn', '/norestart', 'ADDLOCAL=ALL'],
      timeoutMs: installerTimeoutMs,
      timeoutExcludesSleep: true,
      acceptedExitCodes: [0, 3010],
      env: signatureEnv,
      trustedPaths: [msiPath],
      elevation: 'uac',
      ...(integritySha256 ? { integritySha256: integritySha256.toLowerCase() } : {}),
      ...(!trustedOnly ? { trustedOnly: false } : {}),
    },
  }
}

export function buildNodeRuntimeWingetPlan(
  executable: string,
  architecture?: NodeRuntimeArchitecture,
): NodeRuntimeProcessPlan {
  if (
    !path.win32.isAbsolute(executable)
    || path.win32.basename(executable).toLowerCase() !== 'winget.exe'
    || executable.includes('\0')
  ) {
    throw new Error('系统级 winget 路径无效')
  }
  return {
    executable,
    argv: [
      'install',
      '--id',
      'OpenJS.NodeJS.LTS',
      '--exact',
      '--source',
      'winget',
      '--silent',
      '--accept-package-agreements',
      '--accept-source-agreements',
      '--disable-interactivity',
      // 只在调用方认准了芯片时才钉住：星芒在 ARM 电脑上是模拟运行的，不钉的话装哪一版
      // 由 winget 自己猜，和后面安装包那条路挑的可能不是同一版。
      ...(architecture ? ['--architecture', architecture] : []),
    ],
    timeoutMs: wingetTimeoutMs,
    timeoutExcludesSleep: true,
    acceptedExitCodes: [0],
  }
}

function verifiedNodeRuntimeWingetPlan(
  executable: string,
  architecture?: NodeRuntimeArchitecture,
): NodeRuntimeProcessPlan {
  return {
    ...buildNodeRuntimeWingetPlan(executable, architecture),
    // The resolver immediately above this call validated the App Installer
    // package identity, real install root, canonical executable and basename.
    // Run it as the current user so WindowsApps ACL probing is not repeated by
    // the high-integrity generic command path.
    trustedOnly: false,
    env: trustedCommandEnvironment(),
  }
}

/** Quotes one value for the Windows command line assembled by Start-Process. */
function windowsProcessArgument(value: string): string {
  if (!/[\s"]/.test(value)) return value
  const escaped = value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1')
  return `"${escaped}"`
}

const elevatedStagingDirectoryPrefix = 'Xingmang-Node-Install-'

/**
 * Builds the script that actually runs elevated. It copies the payload into an
 * Administrators-only directory under Program Files and re-verifies the digest and the
 * Authenticode signature there, so the file msiexec finally opens is one that nobody
 * below Administrator could have replaced while the UAC prompt was waiting. Binding the
 * install to that private copy — rather than to the staging path the unelevated app
 * wrote — is what lets the default, non-administrator launch stage the download in the
 * ordinary user temp directory instead of a protected machine directory it cannot create.
 */
export function buildNodeRuntimeElevatedInstallScript(plan: NodeRuntimeProcessPlan): string {
  if (plan.elevation !== 'uac') throw new Error('未配置 UAC 安装计划')
  if (path.win32.basename(plan.executable).toLowerCase() !== 'msiexec.exe'
    || !path.win32.isAbsolute(plan.executable)) {
    throw new Error('UAC 安装计划必须执行系统 msiexec.exe')
  }
  const source = plan.argv[1]
  if (typeof source !== 'string' || !path.win32.isAbsolute(source) || source.includes('\0')
    || path.win32.extname(source).toLowerCase() !== '.msi') {
    throw new Error('UAC 安装计划的 MSI 路径无效')
  }
  if (!plan.integritySha256 || !/^[a-f0-9]{64}$/i.test(plan.integritySha256)) {
    throw new Error('UAC 安装计划缺少 MSI 完整性校验值')
  }
  const installerArguments = plan.argv.slice(2).map(windowsProcessArgument).join(' ')
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    '$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    "$env:PSModulePath = Join-Path $PSHOME 'Modules'",
    // Refuse an authorization granted from a different Windows account: the machine-wide
    // MSI would then be installed under a user the person at the keyboard did not choose.
    '$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()',
    "if ($identity.User.Value -ne '__XINGMANG_ORIGINAL_USER_SID__') { exit 2225 }",
    '$principal = [System.Security.Principal.WindowsPrincipal]::new($identity)',
    'if (-not $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 740 }',
    '$cache = $null; $payload = $null; $source = $null; $held = $null; $created = $false',
    '$result = 1603',
    'try {',
    '  $root = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFiles)',
    "  if (-not [IO.Path]::IsPathRooted($root)) { throw 'Invalid protected installation root' }",
    `  $cache = Join-Path $root ('${elevatedStagingDirectoryPrefix}' + [Guid]::NewGuid().ToString('N'))`,
    '  $acl = [System.Security.AccessControl.DirectorySecurity]::new()',
    '  $acl.SetAccessRuleProtection($true, $false)',
    "  $administrators = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')",
    '  $acl.SetOwner($administrators)',
    "  foreach ($sid in @('S-1-5-18', 'S-1-5-32-544')) {",
    '    $rule = [System.Security.AccessControl.FileSystemAccessRule]::new([System.Security.Principal.SecurityIdentifier]::new($sid), [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit, [System.Security.AccessControl.PropagationFlags]::None, [System.Security.AccessControl.AccessControlType]::Allow)',
    '    $acl.AddAccessRule($rule)',
    '  }',
    '  [void][System.IO.Directory]::CreateDirectory($cache, $acl)',
    '  $created = $true',
    "  $payload = Join-Path $cache 'node-lts.msi'",
    `  $source = [System.IO.File]::Open(${powerShellLiteral(source)}, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)`,
    `  if ($source.Length -lt ${minimumMsiBytes} -or $source.Length -gt ${maximumMsiBytes}) { $result = 13; throw 'MSI size out of range' }`,
    '  $held = [System.IO.File]::Open($payload, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::Read)',
    '  $source.CopyTo($held); $source.Dispose(); $source = $null; $held.Flush(); $held.Dispose(); $held = $null',
    '  $payloadAcl = [System.IO.File]::GetAccessControl($payload)',
    '  $payloadAcl.SetOwner($administrators)',
    '  [System.IO.File]::SetAccessControl($payload, $payloadAcl)',
    `  $expectedHash = ${powerShellLiteral(plan.integritySha256.toUpperCase())}`,
    '  $actualHash = (Get-FileHash -LiteralPath $payload -Algorithm SHA256 -ErrorAction Stop).Hash.ToUpperInvariant()',
    '  if ($actualHash -cne $expectedHash) { $result = 13 } else {',
    "    Import-Module -Name (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1') -Force -ErrorAction Stop",
    '    $signature = Get-AuthenticodeSignature -LiteralPath $payload -ErrorAction Stop',
    "    $subject = if ($null -ne $signature.SignerCertificate) { $signature.SignerCertificate.Subject } else { '' }",
    "    $commonName = [regex]::Match([string]$subject, '(?:^|,)\\s*CN=([^,]+)', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase).Groups[1].Value.Trim()",
    "    if ([string]$signature.Status -ne 'Valid' -or ($commonName -ne 'OpenJS Foundation' -and $commonName -ne 'Node.js Foundation')) { $result = 13 } else {",
    "      $argumentLine = '/i \"' + $payload + '\" ' + " + powerShellLiteral(installerArguments),
    `      $process = Start-Process -FilePath ${powerShellLiteral(plan.executable)} -ArgumentList $argumentLine -Wait -PassThru -WindowStyle Hidden`,
    '      if ($null -eq $process) { $result = 1603 } else { $result = $process.ExitCode }',
    '    }',
    '  }',
    '} catch { if ($result -ne 13) { $result = 1603 } } finally {',
    '  if ($null -ne $source) { $source.Dispose() }',
    '  if ($null -ne $held) { $held.Dispose() }',
    // Delete only the file and the empty directory this script created; never recurse
    // through an elevated path that the unelevated host could have populated.
    '  if ($null -ne $payload) { try { [System.IO.File]::Delete($payload) } catch {} }',
    '  if ($created) { try { [System.IO.Directory]::Delete($cache, $false) } catch {} }',
    '}',
    'exit $result',
  ].join('\n')
}

/**
 * Builds the unelevated broker. It pins the elevated child to the current account's SID
 * and re-checks the staged package before prompting, so a package that is already wrong
 * fails without asking the user for administrator rights at all.
 */
export function buildNodeRuntimeUacBrokerScript(
  plan: NodeRuntimeProcessPlan,
  powershellExecutable: string,
): string {
  if (!path.win32.isAbsolute(powershellExecutable) || !/[\\/]powershell\.exe$/i.test(powershellExecutable)) {
    throw new Error('Node.js UAC 安装需要系统 Windows PowerShell')
  }
  const installer = buildNodeRuntimeElevatedInstallScript(plan)
  const source = plan.argv[1]
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    '$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    `$expectedHash = ${powerShellLiteral((plan.integritySha256 ?? '').toUpperCase())}`,
    `$actualHash = (Get-FileHash -LiteralPath ${powerShellLiteral(source)} -Algorithm SHA256 -ErrorAction Stop).Hash.ToUpperInvariant()`,
    'if ($actualHash -cne $expectedHash) { exit 13 }',
    "Import-Module -Name (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1') -Force -ErrorAction Stop",
    `$signature = Get-AuthenticodeSignature -LiteralPath ${powerShellLiteral(source)} -ErrorAction Stop`,
    "$subject = if ($null -ne $signature.SignerCertificate) { $signature.SignerCertificate.Subject } else { '' }",
    "$commonName = [regex]::Match([string]$subject, '(?:^|,)\\s*CN=([^,]+)', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase).Groups[1].Value.Trim()",
    "if ([string]$signature.Status -ne 'Valid' -or ($commonName -ne 'OpenJS Foundation' -and $commonName -ne 'Node.js Foundation')) { exit 13 }",
    '$originalSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    "if ($originalSid -notmatch '^S-1-[0-9-]+$') { exit 2225 }",
    `$installer = ${powerShellLiteral(installer)}`,
    "$installer = $installer.Replace('__XINGMANG_ORIGINAL_USER_SID__', $originalSid)",
    '$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($installer))',
    '$arguments = "-NoLogo -NoProfile -NonInteractive -EncodedCommand $encoded"',
    'try {',
    `  $process = Start-Process -FilePath ${powerShellLiteral(powershellExecutable)} -ArgumentList $arguments -Verb RunAs -WindowStyle Hidden -WorkingDirectory $PSHOME -Wait -PassThru`,
    '  if ($null -eq $process) { exit 1603 }',
    '  exit $process.ExitCode',
    '} catch {',
    '  $failure = $_.Exception',
    '  while ($null -ne $failure) {',
    '    if ($failure.NativeErrorCode -eq 1223 -or $failure.HResult -eq -2147023673) { exit 1223 }',
    '    $failure = $failure.InnerException',
    '  }',
    '  throw',
    '}',
  ].join('\n')
}

/**
 * Translates the broker's own exit codes into user-facing Chinese. The values stay
 * outside Windows Installer's 1601-1699 range so msiexec's real codes still pass through.
 *
 * 1223 和 740 说的是两件不同的事：一个是用户在授权窗口点了「否」，一个是没拿到
 * 管理员权限。普通账号上两条都会出现，而「重新点一次」对它没用，所以探到账号不在
 * 管理员组时换成另一句（见 windows-elevation.ts）。普通账号在授权窗口输了别的管理员账号的
 * 密码会落到 2225，「用当前账号的管理员身份重试」对它同样做不到，也换成那一句。
 */
export function nodeRuntimeElevationFailureMessage(
  exitCode: number | null,
  capability: WindowsElevationCapability = 'unknown',
): string | null {
  switch (exitCode) {
    case 1223:
      return windowsElevationCancelledMessage('Node.js ', capability)
    case 2225:
      return `管理员授权使用了另一个 Windows 账号，为避免安装到其他账号名下，已停止安装。${capability === 'standard'
        ? windowsStandardAccountAdvice()
        : '请用当前 Windows 账号的管理员身份重试。'}`
    case 740:
      return windowsElevationDeniedMessage('Node.js ', capability)
    case 13:
      return 'Node.js 安装包在授权期间发生变化或签名校验失败，已停止安装。请重新点击安装，程序会重新下载并校验。'
    default:
      return null
  }
}

/**
 * The elevated installer builds its private directory with the .NET Framework ACL
 * overloads (Directory.CreateDirectory taking a DirectorySecurity, File.Get/SetAccessControl)
 * that PowerShell 7 no longer exposes, so the broker must be Windows PowerShell even on a
 * machine where pwsh resolves first. Say so instead of failing inside the elevated child.
 */
export function resolveNodeRuntimeBrokerPowerShell(
  machinePaths: WindowsMachinePaths,
  resolve: (machinePaths: WindowsMachinePaths) => string
    = (paths) => resolveWindowsPowerShellExecutable({ machinePaths: paths }),
): string {
  const resolved = resolve(machinePaths)
  const windowsPowerShell = windowsPowerShellExecutable(process.env, machinePaths)
  if (resolved.toLowerCase() !== windowsPowerShell.toLowerCase()) {
    throw new Error(
      `Node.js 自动安装需要系统自带的 Windows PowerShell（${windowsPowerShell}），当前系统未提供该文件或它不在受保护路径下`,
    )
  }
  return resolved
}

async function runUacProcess(plan: NodeRuntimeProcessPlan, signal?: AbortSignal): Promise<CommandResult> {
  if (process.platform !== 'win32') throw new Error('UAC 安装仅支持 Windows')
  if (plan.integritySha256 === undefined) throw new Error('UAC 安装计划缺少 MSI 完整性校验值')
  const machinePaths = resolveWindowsMachinePaths()
  const powershell = resolveNodeRuntimeBrokerPowerShell(machinePaths)
  try {
    return await runCommand({
      executable: powershell,
      argv: [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        encodeWindowsPowerShellCommand(buildNodeRuntimeUacBrokerScript(plan, powershell)),
      ],
    }, {
      // The encoded command contains the already hash-checked MSI path, so no
      // user-controlled path is parsed as a PowerShell argument by the broker.
      // The broker itself is the fixed inbox PowerShell executable and remains
      // subject to the trusted system-path check.
      env: trustedCommandEnvironment(plan.env ?? process.env, machinePaths, 'win32'),
      trustedOnly: true,
      timeoutMs: plan.timeoutMs,
      timeoutExcludesSleep: plan.timeoutExcludesSleep,
      acceptedExitCodes: plan.acceptedExitCodes,
      maxOutputBytes: 2 * 1024 * 1024,
      windowsHide: true,
      signal,
    })
  } catch (error) {
    if (!(error instanceof CommandRunnerError)) throw error
    // 只有会提到「授权」的那几条才值得多花一次探测。
    const capability = error.exitCode === 1223 || error.exitCode === 740 || error.exitCode === 2225
      ? await inspectWindowsElevationCapability({ env: plan.env ?? process.env, machinePaths })
      : 'unknown'
    const message = nodeRuntimeElevationFailureMessage(error.exitCode, capability)
    if (!message) throw error
    throw new Error(message)
  }
}

async function defaultRunProcess(
  plan: NodeRuntimeProcessPlan,
  signal?: AbortSignal,
): Promise<CommandResult> {
  if (plan.elevation === 'uac') return runUacProcess(plan, signal)
  const options: RunCommandOptions = {
    timeoutMs: plan.timeoutMs,
    timeoutExcludesSleep: plan.timeoutExcludesSleep,
    acceptedExitCodes: plan.acceptedExitCodes,
    maxOutputBytes: 2 * 1024 * 1024,
    windowsHide: true,
    signal,
    env: plan.env,
    trustedOnly: plan.trustedOnly ?? true,
    trustedPaths: plan.trustedPaths,
  }
  return runCommand({ executable: plan.executable, argv: plan.argv }, options)
}

export async function inspectInstalledNodeRuntime(
  signal?: AbortSignal,
): Promise<InstalledNodeRuntimeInspection> {
  throwIfAborted(signal)
  const machinePaths = resolveWindowsMachinePaths()
  const candidate = path.win32.join(machinePaths.programFiles, 'nodejs', 'node.exe')
  let executable: string
  try {
    executable = fs.realpathSync.native(candidate)
    if (!fs.statSync(executable).isFile()) throw new Error('不是普通文件')
  } catch (error) {
    throw new Error(`无法解析安装后的 Node.js 可执行文件：${errorText(error)}`)
  }
  validateInstalledNodeExecutablePath(executable, machinePaths, isTrustedWindowsMachinePath)

  const versionResult = await defaultRunProcess({
    executable,
    argv: ['--version'],
    timeoutMs: 15_000,
    acceptedExitCodes: [0],
  }, signal)
  const signatureResult = await defaultRunProcess({
    executable: resolveWindowsPowerShellExecutable({ machinePaths }),
    argv: [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      encodedPowerShellCommand(installedNodeSignatureScript),
    ],
    timeoutMs: 60_000,
    acceptedExitCodes: [0],
    env: {
      ...process.env,
      XINGMANG_NODE_EXE_PATH: executable,
    },
    trustedPaths: [executable],
  }, signal)
  const signature = parseAuthenticodeSignature(signatureResult.stdout)
  if (!signature) throw new Error('无法读取安装后的 Node.js 可执行文件数字签名')
  const inspection = {
    executable,
    version: versionResult.stdout.trim(),
    signature,
  }
  const version = validateInstalledNodeRuntimeInspection(inspection, machinePaths)
  return { ...inspection, version }
}

/**
 * Only an elevated session can create the ACL-protected machine directory. The default
 * launch is not elevated, so requiring it there made the whole MSI fallback unreachable
 * (E-S7). Staging in the user temp directory is safe because the elevated installer
 * re-copies and re-verifies the package inside Program Files before msiexec touches it.
 */
export function nodeRuntimeStagingRequiresProtectedDirectory(
  mode: InstallNodeRuntimeOptions['temporaryDirectoryMode'],
): boolean {
  return mode !== 'same-user'
}

function createSameUserTemporaryDirectory(): Promise<string> {
  return fs.promises.mkdtemp(path.join(os.tmpdir(), 'xingmang-node-runtime-'))
}

const defaultDependencies: NodeRuntimeInstallerDependencies = {
  fetch: globalThis.fetch,
  runProcess: defaultRunProcess,
  resolveWingetExecutable: resolveSystemWingetExecutable,
  inspectInstalledNodeRuntime,
  createTemporaryDirectory: () => createTrustedTemporaryDirectory('node-runtime'),
  removeTemporaryDirectory: (directory) => fs.promises.rm(directory, { recursive: true, force: true }),
}

function withWorkbenchNodeGuard(options: InstallNodeRuntimeOptions): InstallNodeRuntimeOptions {
  const check = options.assertWorkbenchAllowed
  if (!check) return options
  // 下载器把请求抛错当成断线，可能接着下；换源逻辑也会重试。授权失效要同时中止这两层，
  // 不取消调用方的其他工作，也不把检查时的账号信息带进失败原因和日志。
  const stop = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal
  const refuse = () => stop.abort(new Error('当前无法继续安装 Node.js，请重新检测。'))
  const assertWorkbenchAllowed = async () => {
    throwIfAborted(signal)
    try {
      await check()
    } catch {
      refuse()
    }
    throwIfAborted(signal)
  }
  const assertWorkbenchCurrent = () => {
    throwIfAborted(signal)
    try {
      options.assertWorkbenchCurrent?.()
    } catch {
      refuse()
    }
    throwIfAborted(signal)
  }
  const fetch = options.dependencies?.fetch ?? defaultDependencies.fetch
  return {
    ...options,
    signal,
    assertWorkbenchAllowed,
    assertWorkbenchCurrent,
    dependencies: {
      ...options.dependencies,
      // 放在白名单校验后的实际请求处，重定向和断点续传也必须逐次复核。
      fetch: async (input, init) => {
        await assertWorkbenchAllowed()
        assertWorkbenchCurrent()
        init?.signal?.throwIfAborted()
        return fetch(input, init)
      },
    },
  }
}

async function fetchLimitedText(
  dependencies: Pick<NodeRuntimeInstallerDependencies, 'fetch'>,
  url: string,
  maximumBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  throwIfAborted(signal)
  const controller = new AbortController()
  const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  const timeout = setTimeout(() => controller.abort(new Error('请求超时')), metadataTimeoutMs)
  try {
    const response = await fetchTrustedNodeResource(url, {
      method: 'GET',
      signal: requestSignal,
      headers: { Accept: 'application/json, text/plain, */*' },
    }, dependencies.fetch)
    if (!response.ok) {
      discardResponseBody(response.body)
      throw nodeDownloadFailure(response)
    }
    if (!response.body) throw new Error('服务器返回了空响应')
    return await readBoundedResponseText(response, maximumBytes, '服务器', {
      guard: { signal: requestSignal }, oversizeMessage: '服务器响应超过大小限制',
    })
  } finally {
    clearTimeout(timeout)
  }
}

async function downloadMsi(
  dependencies: Pick<NodeRuntimeInstallerDependencies, 'fetch' | 'waitBeforeResume'>,
  url: string,
  targetPath: string,
  options: Pick<InstallNodeRuntimeOptions, 'signal' | 'onProgress'>,
  source: NodeRuntimeDownloadSource,
): Promise<{ sha256: string; size: number }> {
  const controller = new AbortController()
  const abort = () => controller.abort(options.signal?.reason)
  options.signal?.addEventListener('abort', abort, { once: true })
  // #1061 第5条：3 分钟没进展才停，30 分钟兜底；到点的那句还是「安装包下载超时」。
  const deadline = createDownloadDeadline('安装包下载超时', (reason) => controller.abort(reason))
  let receivedPage = false
  const percentOf = (size: number, total: number | null) => total ? Math.min(99, (size / total) * 100) : null
  try {
    throwIfAborted(options.signal)
    const download = await downloadWithResume({
      targetPath,
      maximumBytes: maximumMsiBytes,
      oversizeMessage: '安装包超过 160 MB 安全限制',
      signal: controller.signal,
      ...(dependencies.waitBeforeResume ? { wait: dependencies.waitBeforeResume } : {}),
      request: (headers, signal) => fetchTrustedNodeResource(url, {
        method: 'GET',
        signal,
        headers: { Accept: 'application/octet-stream', ...headers },
      }, dependencies.fetch),
      acceptResponse: (response) => {
        if (!response.ok) throw nodeDownloadFailure(response)
        receivedPage = isNetworkAuthenticationResponse(response.status, response.headers.get('content-type'))
        if (!response.body) throw new Error('服务器没有返回安装包内容')
        const declaredLengthHeader = response.headers.get('content-length')
        const declaredLength = declaredLengthHeader === null ? null : Number(declaredLengthHeader)
        if (declaredLength !== null && (!Number.isSafeInteger(declaredLength) || declaredLength < minimumMsiBytes)) {
          throw new NodeDownloadError(receivedPage ? 'network-login' : 'content-mismatch', '服务器返回的安装包大小无效')
        }
        if (declaredLength !== null && declaredLength > maximumMsiBytes) {
          throw new Error('安装包超过 160 MB 安全限制')
        }
        return declaredLength
      },
      onProgress: (size, total) => {
        deadline.progressed(size)
        report(options, {
          phase: 'downloading',
          source: source.id,
          message: `正在从${source.label}下载 Node.js LTS`,
          percent: percentOf(size, total),
          transferredBytes: size,
          totalBytes: total,
        })
      },
      onResume: (size, total) => report(options, {
        phase: 'downloading',
        source: source.id,
        message: `网络曾短暂中断，正在从${source.label}继续下载 Node.js LTS`,
        percent: percentOf(size, total),
        transferredBytes: size,
        totalBytes: total,
      }),
    })
    if (download.size < minimumMsiBytes) throw new NodeDownloadError(receivedPage ? 'network-login' : 'content-mismatch', '下载的安装包内容过小')
    if (download.total !== null && download.size !== download.total) throw new Error('安装包下载不完整')
    return { sha256: download.sha256.toString('hex'), size: download.size }
  } finally {
    deadline.stop()
    options.signal?.removeEventListener('abort', abort)
  }
}

/**
 * macOS 那一路（macos-node-runtime.ts）复用同一套下载：只认 nodejs.org 与 npmmirror、
 * 手动跟随重定向、限时限大小、边下边算 SHA-256。两个平台的包都在 50~160 MB 以内，
 * 大小上下限不用分开。
 */
export function fetchNodeRuntimeText(
  fetchImplementation: typeof globalThis.fetch,
  url: string,
  kind: 'index' | 'checksums',
  signal?: AbortSignal,
): Promise<string> {
  return fetchLimitedText(
    { fetch: fetchImplementation },
    url,
    kind === 'index' ? maximumIndexBytes : maximumChecksumsBytes,
    signal,
  )
}

export function downloadNodeRuntimePackage(
  fetchImplementation: typeof globalThis.fetch,
  url: string,
  targetPath: string,
  options: Pick<InstallNodeRuntimeOptions, 'signal' | 'onProgress'>,
  source: NodeRuntimeDownloadSource,
  waitBeforeResume?: NodeRuntimeInstallerDependencies['waitBeforeResume'],
): Promise<{ sha256: string; size: number }> {
  return downloadMsi({ fetch: fetchImplementation, waitBeforeResume }, url, targetPath, options, source)
}

export function nodeRuntimeSourceUrl(baseUrl: string, relativePath: string): string {
  return sourceUrl(baseUrl, relativePath)
}

async function hashFileSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk)
  return hash.digest('hex')
}

// A change to the locally verified file cannot be fixed by switching mirrors.
class WorkbenchRuntimeInstallerChanged extends Error {}

// Hashing can take long enough for the user to finish installing the runtime.
// Probe for absence after hashing, then bind that decision to the same file
// synchronously, without another slow read between the probe and dispatch.
export async function verifyWorkbenchRuntimeInstaller(
  filePath: string,
  download: { size: number; sha256: string },
  label: string,
): Promise<() => void> {
  const before = fs.lstatSync(filePath, { bigint: true })
  const digest = await readBoundedFileDigest(filePath, download.size, label)
  if (digest.sha256 !== download.sha256 || digest.size !== download.size) {
    throw new Error(`${label}在校验后被修改`)
  }
  function assertUnchanged() {
    let current: fs.BigIntStats | undefined
    try {
      if (assertSafeDataFile(filePath, label)) current = fs.lstatSync(filePath, { bigint: true })
    } catch {
      throw new WorkbenchRuntimeInstallerChanged(`${label}在校验后被修改`)
    }
    if (!before.isFile() || before.nlink !== 1n || !current?.isFile() || current.nlink !== 1n
      || before.dev !== current.dev || before.ino !== current.ino || before.birthtimeNs !== current.birthtimeNs
      || before.size !== current.size || before.mtimeNs !== current.mtimeNs || before.ctimeNs !== current.ctimeNs) {
      throw new WorkbenchRuntimeInstallerChanged(`${label}在校验后被修改`)
    }
  }
  assertUnchanged()
  return assertUnchanged
}

/**
 * 装安装包那一步的进度。这时其实在等客户在授权窗口点「是」，那个窗口常常只在任务栏上闪、
 * 不跳到最前面，写「正在静默安装」客户只会干等（深查 D24）。星芒本身带着管理员权限在跑时
 * Windows 不弹窗，照旧说原来那句。
 */
export function nodeRuntimeMsiInstallingMessage(version: string, processElevated?: boolean): string {
  return processElevated
    ? `正在静默安装 Node.js ${version} LTS`
    : `正在安装 Node.js ${version} LTS，Windows 将弹出授权窗口，请选择「是」；如未看到窗口，请查看任务栏上是否有闪烁的盾牌图标。`
}

async function installFromSource(
  source: NodeRuntimeDownloadSource,
  architecture: NodeRuntimeArchitecture,
  temporaryDirectory: string,
  options: InstallNodeRuntimeOptions,
  dependencies: NodeRuntimeInstallerDependencies,
): Promise<NodeRuntimeInstallResult> {
  report(options, {
    phase: 'resolving',
    source: source.id,
    message: `正在从${source.label}查询最新 Node.js LTS`,
    percent: null,
  })
  const index = await fetchLimitedText(
    dependencies,
    sourceUrl(source.baseUrl, 'index.json'),
    maximumIndexBytes,
    options.signal,
  )
  const release = parseNodeReleaseIndex(index, architecture)
  if (!release && isNetworkAuthenticationResponse(200, null, index)) throw new NodeDownloadError('network-login', 'Node.js 版本列表返回了网页')
  if (!release) throw new Error(`${source.label}没有可用于 Windows ${architecture} 的有效 LTS 安装包`)
  const releaseDirectory = `${release.version}/`
  const checksums = await fetchLimitedText(
    dependencies,
    sourceUrl(source.baseUrl, `${releaseDirectory}SHASUMS256.txt`),
    maximumChecksumsBytes,
    options.signal,
  )
  const expectedSha256 = parseNodeShasums(checksums, release.fileName)
  if (!expectedSha256 && isNetworkAuthenticationResponse(200, null, checksums)) throw new NodeDownloadError('network-login', 'Node.js 校验清单返回了网页')
  if (!expectedSha256) throw new Error(`${source.label}校验清单中没有唯一、有效的 MSI SHA-256`)
  // Keep fallback downloads separate when a failed source leaves a partial file.
  const msiPath = path.join(temporaryDirectory, `${source.id}-${release.fileName}`)
  report(options, {
    phase: 'downloading',
    source: source.id,
    message: `准备下载 Node.js ${release.version} LTS`,
    percent: 0,
  })
  const download = await downloadMsi(
    dependencies,
    sourceUrl(source.baseUrl, `${releaseDirectory}${release.fileName}`),
    msiPath,
    options,
    source,
  )
  report(options, {
    phase: 'verifying',
    source: source.id,
    message: '正在校验安装包完整性和官方数字签名',
    percent: null,
  })
  if (download.sha256 !== expectedSha256) throw new NodeDownloadError('content-mismatch', 'Node.js 安装包 SHA-256 校验失败')
  const protectedStaging = nodeRuntimeStagingRequiresProtectedDirectory(options.temporaryDirectoryMode)
  if (process.platform === 'win32' && protectedStaging
    && !isRegisteredTrustedManagedWindowsPath(temporaryDirectory)) {
    throw new Error('Node.js 安装包暂存目录未通过受保护路径校验，已阻止 UAC 安装')
  }
  const plan = buildNodeRuntimeInstallPlan(
    msiPath,
    resolveWindowsPowerShellExecutable(),
    protectedStaging,
    undefined,
    expectedSha256,
  )
  const verifyMsiBeforeInstall = async () => {
    let assertUnchanged: (() => void) | undefined
    if (options.assertWorkbenchAllowed) {
      assertUnchanged = await verifyWorkbenchRuntimeInstaller(msiPath, download, 'Node.js 安装包')
      await options.assertWorkbenchAllowed()
      assertUnchanged()
      options.assertWorkbenchCurrent?.()
    } else {
      const stat = await fs.promises.stat(msiPath)
      if (!stat.isFile() || stat.size !== download.size) throw new Error('Node.js 安装包在校验后发生变化')
      if (await hashFileSha256(msiPath) !== expectedSha256) {
        throw new Error('Node.js 安装包在执行前 SHA-256 校验失败')
      }
    }
    const signatureResult = await dependencies.runProcess(plan.signature, options.signal)
    const signature = parseAuthenticodeSignature(signatureResult.stdout)
    if (!signature) throw new Error('无法读取 Node.js 安装包数字签名')
    const signatureError = validateNodeAuthenticodeSignature(signature)
    if (signatureError) throw new Error(signatureError)
    return assertUnchanged
  }
  await verifyMsiBeforeInstall()
  report(options, {
    phase: 'installing',
    source: source.id,
    message: nodeRuntimeMsiInstallingMessage(release.version, options.processElevated),
    percent: null,
  })
  const assertUnchanged = await verifyMsiBeforeInstall()
  if (options.assertWorkbenchAllowed) await options.assertWorkbenchAllowed()
  assertUnchanged?.()
  options.assertWorkbenchCurrent?.()
  const installResult = await dependencies.runProcess(plan.msi, options.signal)
  return {
    installed: true,
    action: 'installed',
    method: 'msi',
    source: source.id,
    version: release.version,
    architecture,
    pathRefreshRequired: true,
    systemRestartRequired: installResult.exitCode === 3010,
  }
}

/**
 * Installs Node.js LTS on Windows. Outside mainland China winget is attempted
 * first; a verified MSI from the region-preferred source is used when winget
 * is skipped, unavailable or fails.
 */
export async function installNodeRuntime(
  input: InstallNodeRuntimeOptions,
): Promise<NodeRuntimeInstallResult> {
  if (process.platform !== 'win32') throw new Error('Node.js 自动安装当前仅支持 Windows')
  const options = withWorkbenchNodeGuard(input)
  const architecture = normalizeNodeRuntimeArchitecture(options.architecture ?? process.arch)
  const dependencies: NodeRuntimeInstallerDependencies = {
    ...defaultDependencies,
    ...(nodeRuntimeStagingRequiresProtectedDirectory(options.temporaryDirectoryMode)
      ? {}
      : { createTemporaryDirectory: createSameUserTemporaryDirectory }),
    ...options.dependencies,
  }
  throwIfAborted(options.signal)
  const failures: string[] = []
  // 各下载源没装成的原错误：上屏那句从这里挑一个原因说（describeNodeInstallFailure）。
  const sourceErrors: unknown[] = []
  let tryWinget = options.preferWinget !== false
  if (tryWinget) {
    if (options.assertWorkbenchAllowed && typeof options.networkRegion === 'function') await options.assertWorkbenchAllowed()
    // winget 不走下载专用线路，这里问的是没借线路时的位置；问不出来按测不出位置算。
    const region = await resolveNodeRuntimeNetworkRegion(options.networkRegion)
      .catch((): NodeRuntimeNetworkRegion => 'unknown')
    throwIfAborted(options.signal)
    if (!nodeRuntimeTriesWingetFirst(region)) {
      tryWinget = false
      failures.push(`winget：网络位于国内或无法识别位置（${region}），已跳过，直接下载安装包`)
    }
  }
  if (tryWinget) {
    report(options, {
      phase: 'checking',
      source: 'winget',
      message: '正在检测受信任的系统级 Windows 程序包管理器',
      percent: null,
    })
    let winget: SystemWingetResolution
    if (options.assertWorkbenchAllowed) await options.assertWorkbenchAllowed()
    try {
      winget = await dependencies.resolveWingetExecutable(options.signal)
    } catch (error) {
      winget = { executable: null, reason: `系统级 winget 解析失败：${errorText(error)}` }
    }
    if (!winget.executable) {
      const reason = winget.reason || '未找到可安全执行的系统级 winget'
      failures.push(`winget：${reason}`)
      report(options, {
        phase: 'checking',
        source: 'winget',
        message: '本机缺少系统自带的应用安装组件，改用经过校验的 Node.js 安装包',
        percent: null,
      })
    } else {
      if (options.assertWorkbenchAllowed) await options.assertWorkbenchAllowed()
      options.assertWorkbenchCurrent?.()
      try {
        await dependencies.runProcess(
          verifiedNodeRuntimeWingetPlan(winget.executable, options.architecture ? architecture : undefined),
          options.signal,
        )
        const installedRuntime = await dependencies.inspectInstalledNodeRuntime(options.signal)
        const result: NodeRuntimeInstallResult = {
          installed: true,
          action: 'installed',
          method: 'winget',
          source: 'winget',
          version: installedRuntime.version,
          architecture,
          pathRefreshRequired: true,
          systemRestartRequired: false,
        }
        report(options, {
          phase: 'complete',
          source: 'winget',
          message: 'Node.js LTS 安装完成，重启本程序后即可使用',
          percent: 100,
        })
        return result
      } catch (error) {
        const reason = errorText(error)
        failures.push(`winget：${reason}`)
        report(options, {
          phase: 'checking',
          source: 'winget',
          message: '系统自带的应用安装组件安装失败，改用经过校验的 Node.js 安装包',
          percent: null,
        })
      }
    }
  }

  if (options.assertWorkbenchAllowed) await options.assertWorkbenchAllowed()
  let temporaryDirectory: string
  try {
    temporaryDirectory = await dependencies.createTemporaryDirectory()
  } catch (error) {
    failures.push(`安装包暂存目录：${errorText(error)}`)
    const message = describeNodeStagingFailure(error)
    report(options, { phase: 'error', source: null, message, percent: null })
    throw new Error(message, { cause: new Error(`Node.js LTS 自动安装失败。${failures.join('；')}`, { cause: error }) })
  }
  try {
    // 到这里才真要下载，这时才借下载专用线路，借到以后再问先走哪个源（第二十八批 D）。
    const installFromSources = async (): Promise<NodeRuntimeInstallResult | null> => {
      if (options.assertWorkbenchAllowed && typeof options.networkRegion === 'function') await options.assertWorkbenchAllowed()
      for (const source of nodeRuntimeDownloadSources(await resolveNodeRuntimeNetworkRegion(options.networkRegion))) {
        throwIfAborted(options.signal)
        try {
          const result = await installFromSource(
            source,
            architecture,
            temporaryDirectory,
            options,
            dependencies,
          )
          report(options, {
            phase: 'complete',
            source: source.id,
            message: `Node.js ${result.version ?? 'LTS'} 安装完成，重启本程序后即可使用`,
            percent: 100,
          })
          return result
        } catch (error) {
          if (error instanceof WorkbenchRuntimeInstallerChanged) throw error
          const reason = errorText(error)
          failures.push(`${source.label}：${reason}`)
          sourceErrors.push(error)
          if (options.signal?.aborted) throw error
          // 换个源再下几十 MB，Windows 那边还在装别的，照样是 1618；客户在授权窗口点了「否」或者
          // 这个账号拿不到管理员权限，换个源只会再弹一次授权（#1096）。
          if (reason === windowsInstallerBusyMessage || elevationDeclined(error)) break
          report(options, {
            phase: 'resolving',
            source: source.id,
            message: `${source.label}安装失败，正在尝试备用下载源`,
            percent: null,
          })
        }
      }
      return null
    }
    if (options.assertWorkbenchAllowed && options.withDownloadRoute) await options.assertWorkbenchAllowed()
    const installed = await (options.withDownloadRoute
      ? options.withDownloadRoute(installFromSources)
      : installFromSources())
    if (installed) return installed
  } finally {
    await dependencies.removeTemporaryDirectory(temporaryDirectory).catch(() => undefined)
  }
  const message = describeNodeInstallFailure(sourceErrors)
  report(options, { phase: 'error', source: null, message, percent: null })
  // 每一步的原话（winget 那一步也在）进运行日志，给客服看。
  throw new Error(message, { cause: new Error(`Node.js LTS 自动安装失败。${failures.join('；')}`) })
}
