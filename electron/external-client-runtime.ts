import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inspectAppxVolumeLink } from './appx-volume-link'
import type { ClaudeDesktopCodeSeedOutcome, ClaudeDesktopSeedClient } from './claude-desktop-code-seed'
import {
  buildClaudeDesktopInstallFailureMessage, classifyClaudeDesktopInstallFailure, isPlainClaudeDesktopInstallMessage,
} from './claude-desktop-install-failure'
import { describeClaudeDesktopMsixDownload, installClaudeDesktopFromBucket, installClaudeDesktopFromOfficial } from './claude-desktop-msix-installer'
import { addWindowsDesktopAppxPackage } from './codex-desktop-appx'
import { describeDesktopBucketFallback, DesktopBucketUnavailableError, type DesktopBucketOptions } from './desktop-package-bucket'
import {
  cleanCommandOutput, CommandRunnerError, runCommand, trustedCommandEnvironment,
  type CommandErrorCode, type CommandSpec, type RunCommandOptions,
} from './command-runner'
import {
  externalClientOfficialDownloadUrls, externalClientProcessIds, externalToolIds, isExternalToolId,
  type DesktopAppUpdateRequest, type ExternalClientInstallProgress, type ExternalClientLaunchResult, type ExternalClientRuntimeStatus,
} from './external-client-contract'
import type { ExternalToolId, WorkBuddyEdition } from './external-tool-config'
import {
  InstallCancellationRegistry, InstallCancelledError, isInstallCancelledError,
  type InstallCancellationHandle, type InstallCancellationOutcome,
} from './install-cancellation'
import { InstallationQueue } from './installation-queue'
import { installationQueueWaitingMessage } from './installation-queue-copy'
import { linuxLaunchRefusalNotice } from './linux-launch-guard'
import { darwinDeepVerificationTimeoutMs, darwinDeveloperIdVerificationArgv, darwinGatekeeperAssessmentTimeoutMs } from './macos-code-signing'
import { installMacosDesktopApp, macosDesktopAppInstallable } from './macos-desktop-app-installer'
import {
  buildMacosDesktopUpdateOffer, prepareMacosDesktopReplacement, withinMacosDesktopLatestVersionBudget,
  type MacosDesktopLatestVersionLookup,
} from './macos-desktop-app-update'
import { resolveSystemWingetExecutable, type SystemWingetResolution } from './node-runtime'
import { sameLocalPathIdentity } from './path-identity'
import { assertNoReparseComponents } from './safe-local-data'
import { resolveWindowsExplorerExecutable } from './system-shell'
import { buildPowerShellJsonOutputStatements, powerShellUtf8OutputStatement } from './powershell-constrained-language'
import { buildPowerShellModuleImportStatement } from './powershell-module-imports'
import { encodeWindowsPowerShellCommand, resolveWindowsPowerShellExecutable, type WindowsCliExecutionMode } from './windows-elevation'
import { uiPageNames } from './ui-page-names'
import { pathWithinWindowsRoot, resolveWindowsMachinePaths, type WindowsMachinePaths } from './windows-machine-paths'
import { createWorkbenchDownloadGuard, guardedWorkbenchFetch } from './workbench-download'

// 每一轮检测只看还在管的那几家：已下架的 OpenCode（yoyo 2026-12-06）不再核签名、不再比新版（external-client-contract.ts）。
const tools: readonly ExternalToolId[] = externalToolIds
// DeepSeek 桌面端仅由智能体页管理，不在经典界面的安装、账号配置和线路跟随名单里。
type InventoryTool = ExternalToolId | 'deepseekDesktop'
export const deepSeekDesktopWindowsProductCode = '1bf39983-50d0-5fe0-9ef4-cece76f67c5e'
const definitions = {
  deepseekDesktop: { name: 'DeepSeek 桌面端', executable: 'DeepSeek Harness.exe', bundle: 'DeepSeek Harness.app', bundleId: 'com.deepseek.dsh' },
  workbuddy: { name: 'WorkBuddy', winget: 'Tencent.WorkBuddy', executable: 'WorkBuddy.exe', bundle: 'WorkBuddy.app', bundleId: 'com.tencent.workbuddy.mac' },
  claudeDesktop: { name: 'Claude Desktop', winget: 'Anthropic.Claude', executable: 'Claude.exe', bundle: 'Claude.app', bundleId: 'com.anthropic.claudefordesktop' },
  opencode: { name: 'OpenCode', winget: 'SST.OpenCodeDesktop', executable: 'OpenCode.exe', bundle: 'OpenCode.app', bundleId: 'ai.opencode.desktop' },
} as const
/**
 * WorkBuddy 两个版的程序（2026-11-18 拆官方安装包核实）：国内版 WorkBuddy.exe / WorkBuddy.app，海外版（WorkBuddy AI，
 * 官网 workbuddy.ai）WorkBuddyAI.exe / WorkBuddy AI.app。两版 Windows 上都是腾讯科技（深圳）签名，Mac 上都是
 * FN2V63AD2J 这个团队，认人的规矩不变，只是多认一种程序名。国内版在前：两版都装着时首页「打开」开的是它。
 */
const workBuddyPrograms: readonly { edition: WorkBuddyEdition; executable: string; bundle: string; bundleId: string }[] = [
  { edition: 'domestic', executable: definitions.workbuddy.executable, bundle: definitions.workbuddy.bundle, bundleId: definitions.workbuddy.bundleId },
  { edition: 'overseas', executable: 'WorkBuddyAI.exe', bundle: 'WorkBuddy AI.app', bundleId: 'com.workbuddy.workbuddy-ai' },
]
const claudeFamily = 'Claude_pzs8sxrjxfjjc'
const claudeApplicationId = `${claudeFamily}!Claude`
const maximumProbeBytes = 256 * 1024
// 找不到可信的系统 winget 时，原因是 ENOENT、包身份校验失败之类的内部细节，客户看不懂
// 也做不了什么；首页行里只说装不了、怎么办，原因写进运行日志给客服查。
export const externalClientWingetUnavailableHint = `本机缺少系统自带的应用安装组件，无法一键安装；${uiPageNames().officialDownload}，安装完成后返回重新检测`
// Windows 上签名不对、Mac 上苹果的签名核对没过，首页那一行说的都是这一句。
const signatureMismatchMessage = '客户端数字签名无效或签名发布者与官方发布者不一致'
const appxPathIdentityMessage = '客户端 AppX 路径身份无法验证'
// 这一句已经说清装在哪、该怎么办；安装时不再套「无法确认当前安装状态」。
const claudeDesktopOtherVolumePattern = /^Claude Desktop (?:装在了|安装在) [A-Z] 盘，/
// 检测脚本最多交回几条读不出来的安装记录（只进运行日志）。
const maximumRegistryFailures = 10
// 安装记录对上了、程序却没认的（路径里有联接、程序不在了），检测脚本最多交回几条（只进运行日志）。
const maximumRejectedClients = 10
// 老电脑上这一轮 PowerShell 盘点（注册表、进程、AppX、签名）要好几秒，而装没装
// 客户端这件事几分钟内几乎不会变；装、卸、打开之后会主动作废。
const defaultScanCacheTtlMs = 5 * 60_000
const maximumKnownSignatures = 32
// How long a display-only macOS scan may reuse a verified bundle (as in
// macos-codex-app.ts). The fingerprint covers the bundle directory, Info.plist
// and the main executable only; edits deeper inside need not touch their
// timestamps, so the reuse is capped rather than trusted indefinitely.
const macVerificationTtlMs = 5 * 60_000
const publisherPatterns: Record<InventoryTool, RegExp> = {
  deepseekDesktop: /(?:^|,\s*)CN="Hangzhou DeepSeek Artificial Intelligence Co\., Ltd\."(?:,|$)/i,
  workbuddy: /(?:^|,\s*)(?:CN|O)="?Tencent Technology \(Shenzhen\) Company Limited"?(?:,|$)/i,
  claudeDesktop: /(?:^|,\s*)(?:CN|O)="Anthropic, PBC"(?:,|$)/i,
  opencode: /(?:^|,\s*)(?:CN|O)="Anomaly Innovations, Inc https:\/\/anoma\.ly\/"(?:,|$)/i,
}

export function isDeepSeekDesktopPublisher(subject: string): boolean {
  return publisherPatterns.deepseekDesktop.test(subject)
}

interface LocatedClient {
  tool: InventoryTool
  path: string
  version: string | null
  running: boolean
  processIds?: number[]
  applicationId?: string
  /** 只有 WorkBuddy 有：认出来的是哪一版。 */
  edition?: WorkBuddyEdition
}
interface Inspection { clients: LocatedClient[]; errors: Partial<Record<InventoryTool, string>>; timings?: ExternalClientInventoryTimings }
interface InspectionScope {
  /** 工作台只允许补装缺失的应用。读到过安装痕迹却认不出是哪一份时，不能当作没装。 */
  requireKnownInstallation?: boolean
  /** 只给展示用的检测：可以认之前验过、文件没变的签名（Mac 上只认几分钟内的）。装、打开从不传。 */
  reuseSignatures?: boolean
  /**
   * Windows 上打开之前那次检测（已知68）：只认之前验过并且通过、文件和版本都没变的签名，
   * 没验过的、上次没通过的照旧现验。装从不传；Mac 上不看它，打开照旧现验。
   */
  reuseVerifiedSignatures?: boolean
  /** 只看这一个客户端（打开它之前）：没点的那几家跟这次打开无关，不该让人多等。 */
  only?: InventoryTool
  /**
   * 打开之前那次：Mac 上同一个应用名认到第一份就停，打开的就是它；另一份开没开跟这次打开无关，不该让人多等它的签名核对。
   * 别的检测不传：开没开要几份一起算（总单 #35）。Windows 上不看它。
   */
  firstCopy?: boolean
}
/** 判断应用包变没变要看的那几项；fs.Stats 本身就满足。 */
interface BundleEntryStats { dev: number; ino: number; mtimeMs: number; size: number; isFile(): boolean }
interface LaunchPlan extends CommandSpec { cwd?: string; env: NodeJS.ProcessEnv; windowsHide: boolean }

interface WorkbenchClaudeInstallRequest {
  readonly assertInstallAllowed: () => void | Promise<void>
  /** 本机探测和落盘前的目录检查也会等待，结束时同步核对发起安装的账号及开关。 */
  readonly assertInstallCurrent?: () => void
  readonly signal?: AbortSignal
  readonly update?: never
}

// 下载期间客户可能自己装好了，也可能已经换账号。两种情况都不能再试另一个下载源。
class WorkbenchInstallStopped extends Error {
  constructor(readonly outcome: { installed: ExternalClientRuntimeStatus } | { error: unknown }) {
    super('Claude Desktop 安装已停止')
  }
}

type DownloadProgressFlags = Pick<ExternalClientInstallProgress, 'cancellable' | 'switchedToOfficial'>

interface ClaudeDesktopDownload {
  signal: AbortSignal
  beforeDownload?: () => Promise<void>
  assertCurrent?: () => void
}

export interface ExternalClientRuntimeOptions {
  installationQueue?: InstallationQueue
  platform?: NodeJS.Platform
  architecture?: NodeJS.Architecture
  userHome?: string
  env?: NodeJS.ProcessEnv
  windowsExecutionMode?: WindowsCliExecutionMode
  runCommand?: typeof runCommand
  resolveWingetExecutable?: () => Promise<SystemWingetResolution>
  resolveMachinePaths?: () => WindowsMachinePaths
  resolveExplorerExecutable?: () => string
  resolvePowerShellExecutable?: () => string
  /** Test seams keep installation and launch tests entirely outside the host machine. */
  verifyPath?: (candidate: string, kind: 'file' | 'directory' | 'appx-file') => Promise<string>
  /** 核对没过时认「Windows 把 Claude 放到了别的盘」用的；测试不碰本机文件。 */
  inspectAppxVolumeLink?: typeof inspectAppxVolumeLink
  /** 读应用包指纹用的 lstat；测试不碰本机文件。 */
  lstatPath?: (candidate: string) => Promise<BundleEntryStats>
  launchProcess?: (plan: LaunchPlan) => Promise<void>
  installClaudeDesktopFromOfficial?: typeof installClaudeDesktopFromOfficial
  installClaudeDesktopFromBucket?: typeof installClaudeDesktopFromBucket
  /**
   * 先从星芒自己的腾讯云存储桶下桌面端（国内快、不用加速），桶不行再照旧走系统自带的安装组件和官网
   * （yoyo 2026-10-10）。缺省 = 不走桶（测试与旧调用方照旧），生产由 system-service 打开。
   */
  bucketDownloads?: DesktopBucketOptions
  /** 星芒自己下官方安装包时用的 fetch（Mac 上各家、Windows 上的 Claude Desktop）；system-service 传接好系统代理的那个。 */
  fetch?: typeof fetch
  /** 把星芒自己下官方安装包的那次下载包进临时加速线路（同命令行工具的安装）；缺省直接下。 */
  withDownloadRoute?: <T>(operation: () => Promise<T>) => Promise<T>
  /** 下载之前先看一眼盘，不够时抛出那句「磁盘空间不足」（Windows 上是「C 盘空间不足」）。 */
  assertDiskSpace?: (subject: string) => Promise<void>
  installMacosDesktopApp?: typeof installMacosDesktopApp
  getuid?: () => number
  /** 同一份盘点结果复用多久；缺省 5 分钟。测试用假时钟时一并注入 now。 */
  scanCacheTtlMs?: number
  now?: () => number
  /** 系统 winget 用不了的原因只进运行日志，不上屏。 */
  onWingetUnavailable?: (reason: string) => void
  /** Windows 上哪几条安装记录读不出来、为什么，只进运行日志；内容和上一次一样就不再调。 */
  onRegistryIncomplete?: (failures: ExternalClientRegistryFailure[]) => void
  /** Windows 上安装记录对上了、程序却没认的那几条（见 ExternalClientRejection），只进运行日志；内容和上一次一样就不再调。 */
  onClientsRejected?: (rejections: ExternalClientRejection[]) => void
  /** Mac 上苹果的签名核对没过时它自己说的原因，只进运行日志；同一个应用包原因没变就不再调。 */
  onMacVerificationFailed?: (failure: ExternalClientMacVerificationFailure) => void
  /**
   * Windows 上 AppX 注册信息、数字签名读不出时 PowerShell 给的原话（多是系统英文），只进运行日志：
   * 首页那一行只说前半句中文（已知3）。同一个客户端内容没变就不再调。
   */
  onDetectionErrorDetail?: (failure: ExternalClientDetectionErrorDetail) => void
  /**
   * 每次打开成了，各段花了多久（排队、打开前那次检测和它里面的各段、交出去），只进运行日志：
   * 客户说「打开还是慢」时，分得清是慢在星芒这边哪一段，还是客户端自己启动慢。没打开成的不调，
   * 那一次一共多久照旧记在「外部客户端启动」那一行。
   */
  onLaunchTiming?: (timing: ExternalClientLaunchTiming) => void
  /**
   * 打开成了的那一个装在哪（这次打开前那次检测认出来的）：之后问它还在不在跑（stillRunning）要用。
   * 只进主进程，不上屏；缺省 = 不记。
   */
  onLaunched?: (tool: ExternalToolId, clientPath: string) => void
  /**
   * 打开 Claude Desktop、交出去之前那一步：替它把 Claude Code 程序放好（Windows 从 npm 镜像，
   * claude-desktop-code-seed.ts；Mac 从星芒的下载站，claude-desktop-mac-code-seed.ts）。在这一家的打开里跑
   * （等它自己正在装的那次装完、打开前那次检测之后），所以同一家的安装照旧等它；抛错也照常打开。
   * 只有 Windows 那一半的结果会变成界面提醒（buildExternalClientLaunchResult），Mac 那一半回 void。缺省 = 不做。
   */
  prepareClaudeDesktopLaunch?: (client: ClaudeDesktopSeedClient) => Promise<ClaudeDesktopCodeSeedOutcome | void>
  /**
   * Mac 上查星芒存储桶里这几家的最新版，首页据此提醒「可更新到 v…」（yoyo 2026-10-27「桌面端更新改」）。
   * 缺省 = 不查、不提醒（测试与旧调用方照旧），生产由 system-service 打开。
   */
  latestMacosDesktopVersions?: MacosDesktopLatestVersionLookup
  /** 测试接缝：关掉正在开着的客户端那一步怎么发信号、怎么等。缺省 process.kill、按真实时间等。 */
  quitMacosDesktopApp?: Pick<Parameters<typeof prepareMacosDesktopReplacement>[0], 'kill' | 'wait' | 'now'>
}

/** 检测脚本读不出来的一条安装记录：记录名（或整处卸载信息的位置）和 PowerShell 给的原因。 */
export interface ExternalClientRegistryFailure {
  // 不叫 key：运行日志把名字正好是 key 的字段当凭据打码（runtime-log.ts 的 SENSITIVE_KEY），
  // 叫了它，客服在日志里就只看得到 [REDACTED]。
  entry: string
  reason: string
}

/** 检测失败时首页那句中文（reason），和 PowerShell 给的原话（message）。 */
/**
 * 安装记录对上了、程序却没认的那一条（只进运行日志）：invalid = 路径不像本机路径或是个文件夹，missing = 程序不在了
 * （卸了但记录还在、搬走了），reparse = 路径里有符号链接或目录联接（C 盘搬家、软件搬家），unreadable = 读不了。
 * 认不认照旧（I8），这里只是让客服看得出「装了怎么显示没装」。
 */
export interface ExternalClientRejection {
  tool: ExternalToolId
  path: string
  reason: 'invalid' | 'missing' | 'reparse' | 'unreadable'
}

export interface ExternalClientDetectionErrorDetail {
  tool: ExternalToolId
  reason: string
  message: string
}

/** Windows 检测脚本里各段花的毫秒数，和这一次现核、照用了几个签名。 */
export interface ExternalClientInventoryTimings {
  /** PowerShell 从起来到退出一共多久；减去下面各段（signatureMs 已算在 clientsMs 里），剩下的多半是它自己启动花的。 */
  powershellMs?: number
  /** 导入要用的几个 PowerShell 模块，再读入记住的签名结果（Windows PowerShell 头一回解析 JSON 也要加载组件）。 */
  importMs?: number
  /** 读三处卸载信息。 */
  registryMs?: number
  /** 看哪些客户端在运行。 */
  processMs?: number
  /** 查 Claude Desktop 的 AppX 注册信息；只看 WorkBuddy 时不查，也就没有这一项。 */
  appxMs?: number
  /** 逐家核对安装位置和签名，含下面的 signatureMs。 */
  clientsMs?: number
  signatureMs?: number
  signaturesChecked?: number
  signaturesReused?: number
}

/** 点「打开」到交给资源管理器（Mac 上是 open）为止，各段花的毫秒数。 */
export interface ExternalClientLaunchTiming extends ExternalClientInventoryTimings {
  tool: ExternalToolId
  /** 等这一家自己正在装的那一次装完等了多久（别的工具装着不等，见 launch）。 */
  queueWaitMs: number
  /** 打开前那次检测一共多久：Windows 上是 powershellMs 加上星芒自己再核一遍路径。 */
  inventoryMs: number
  /** 交给资源管理器（Mac 上是 open）用了多久，含下面的 prepareMs。 */
  launchMs: number
  /** 交出去之前替 Claude Desktop 放程序用了多久（只有 Windows 和 Mac 上的 Claude Desktop 有）。 */
  prepareMs?: number
}

/** spctl 或 codesign 没放行时的那几项；output 是它们写在标准错误里的原话。 */
export interface ExternalClientMacVerificationFailure {
  tool: ExternalToolId
  /** 被核对的那个应用包（「应用程序」和主目录下的「应用程序」里可能各有一个）。 */
  path: string
  command: string
  code: CommandErrorCode
  exitCode: number | null
  output: string
}

export interface ExternalClientScanOptions {
  /**
   * 用户亲手点「重新检测」：不用缓存，也不拿正在跑的那次交差。那次可能起在客户刚去官网装好、
   * 刚把客户端关掉之前，等它跑完，再并进那之后起的一轮或者另起一轮（#1093 第 8 条）。
   */
  force?: boolean
  /**
   * 要一轮这次调用之后才开始的盘点（换线路动客户端配置之前看它开没开）：正在跑的那次可能是在
   * 客户端打开之前起的，等它跑完，再并进那之后起的一轮或者另起一轮。不用缓存。
   */
  fresh?: boolean
}

/** A signature verdict the inventory script may reuse while the file stamp and registered version are unchanged. */
export interface KnownExternalClientSignature {
  path: string
  stamp: string
  status: string
  subject: string
  /** 验签那次卸载信息里登记的版本（DisplayVersion，没有就是空串）；对不上就现验。 */
  version: string
}

function errorText(error: unknown): string {
  return cleanCommandOutput(error instanceof Error ? error.message : String(error)).slice(0, 1500)
}

/** Windows 把 Claude Desktop 放到了别的盘时首页和出错框说的话（yoyo 2026-10-24 定稿，11-22 界面文案正式化改成书面口吻，盘符按这台电脑填）。 */
export function buildClaudeDesktopOtherVolumeMessage(drive: string, systemDrive: string): string {
  return `Claude Desktop 安装在 ${drive} 盘，星芒无法识别，需移回 ${systemDrive} 盘才能使用：请先完全退出 Claude，在 Windows 设置的「已安装的应用」中找到 Claude，点击「…」→「移动」并选择 ${systemDrive} 盘，再返回点击「重新检测」。如没有「移动」选项，请在 Windows 设置中搜索「新内容的保存位置」，将「新的应用将保存到」改回 ${systemDrive} 盘，再卸载 Claude，返回星芒重新安装。`
}

function installStateMessage(detectionError: string): string {
  return claudeDesktopOtherVolumePattern.test(detectionError) ? detectionError : `无法确认当前安装状态：${detectionError}`
}

function officialDownloadUrl(tool: ExternalToolId): string | null {
  const urls: Partial<Record<ExternalToolId, string>> = externalClientOfficialDownloadUrls
  return urls[tool] ?? null
}

/**
 * Windows 上各家怎么装。WorkBuddy 星芒不装也不给下载（yoyo 2026-11-18「下线」）：客户自己装好，星芒认出来
 * （卸载记录和腾讯签名，跟谁装的、装哪一版无关）就替当前账号连上。Claude Desktop 没有可信的系统 winget 时换
 * Claude 官网的离线安装包，和有 winget 时一样只给「安装」；OpenCode 没有 winget 就只能去官网自己下载。
 */
function windowsInstallRoute(tool: ExternalToolId, wingetAvailable: boolean): { hint: string | null; oneClick: boolean } {
  if (tool === 'workbuddy') return { hint: null, oneClick: false }
  if (wingetAvailable || tool === 'claudeDesktop') return { hint: null, oneClick: true }
  return { hint: externalClientWingetUnavailableHint, oneClick: false }
}

function wingetNetworkFailure(error: unknown): boolean {
  if (!(error instanceof CommandRunnerError) || error.code !== 'EXIT_NON_ZERO' || error.exitCode === null || error.signal) return false
  // WinINet timeout, name resolution, connection and connection-reset failures.
  return [0x80072ee2, 0x80072ee7, 0x80072efd, 0x80072efe, 0x80072eff].includes(error.exitCode >>> 0)
}

function wingetCancelled(error: unknown): boolean {
  return error instanceof CommandRunnerError
    && (error.code === 'ABORTED' || error.exitCode !== null && [1223, 0x800704c7].includes(error.exitCode >>> 0))
}

function wingetFailureMessage(error: unknown): string {
  if (!(error instanceof CommandRunnerError)) return errorText(error)
  const exitCode = error.exitCode === null ? '' : `（错误码 0x${(error.exitCode >>> 0).toString(16)}）`
  if (wingetNetworkFailure(error)) return `无法连接微软的软件下载源${exitCode}，请检查网络连接后重试。`
  if (wingetCancelled(error)) return '安装已取消。'
  if (error.code === 'TIMED_OUT') return '安装超时，请重新检测客户端状态后再尝试安装。'
  return `安装未完成${exitCode}，请查看运行日志中的安装器输出。`
}

function installationError(message: string, originalError: unknown): Error {
  return Object.assign(new Error(message), { originalError })
}
/**
 * 放程序那一步的结果里，哪些要客户自己动手、随打开结果带回界面。只有「星芒是以管理员身份运行的」这一种：
 * 别的跳过（开着、远程关了、没网、盘满）要么本来就不该放，要么下次打开会再试，说了客户也做不了什么。
 */
export function buildExternalClientLaunchResult(outcome: ClaudeDesktopCodeSeedOutcome | void): ExternalClientLaunchResult {
  return outcome?.status === 'skipped' && outcome.reason === 'not-same-user' ? { preparationSkipped: 'elevated' } : {}
}

function installKey(tool: ExternalToolId): string {
  return `external-client:install:${tool}`
}
/** Windows 上交给系统去装的那一步不接受取消时，按「取消」弹出的那句话。 */
function installSealReason(tool: ExternalToolId): string {
  return `正在安装 ${definitions[tool].name}，此步骤中断将留下未安装完成的程序，请等待安装结束。`
}
function textValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() && value.length < 32_768 && !/[\x00-\x1f]/.test(value) ? value.trim() : null
}
function versionValue(value: unknown): string | null {
  const result = textValue(value)
  return result && /^[0-9][0-9A-Za-z.+_-]{0,100}$/.test(result) ? result : null
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('客户端检测结果格式无效')
  return value as Record<string, unknown>
}
function localWindowsPath(value: string): boolean {
  return /^[a-z]:\\/i.test(value) && !/[<>"|?*\x00-\x1f]/.test(value) && !value.slice(2).includes(':')
}
function scriptLogText(value: unknown, limit: number): string {
  return typeof value === 'string' ? cleanCommandOutput(value).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, limit) : ''
}
/** 检测脚本交回的读不出来的安装记录。格式不对就当没有：少的只是一行日志，检测结论照旧。 */
function registryFailures(value: unknown): ExternalClientRegistryFailure[] {
  if (!Array.isArray(value)) return []
  try {
    return value.slice(0, maximumRegistryFailures).map((raw) => {
      const item = record(raw)
      return { entry: scriptLogText(item.entry, 260), reason: scriptLogText(item.reason, 500) }
    })
  } catch { return [] }
}
/** 检测脚本交回的 PowerShell 原话，按客户端。格式不对同样当没有。 */
const rejectionReasons: readonly ExternalClientRejection['reason'][] = ['invalid', 'missing', 'reparse', 'unreadable']

function rejectedClients(value: unknown): ExternalClientRejection[] {
  if (!Array.isArray(value)) return []
  return value.slice(0, maximumRejectedClients).flatMap((raw) => {
    const item = record(raw)
    const reason = rejectionReasons.find((entry) => entry === item.reason)
    return isExternalToolId(item.tool) && reason ? [{ tool: item.tool, path: scriptLogText(item.path, 512), reason }] : []
  })
}

function scriptErrorDetails(value: unknown): Partial<Record<ExternalToolId, string>> {
  const details: Partial<Record<ExternalToolId, string>> = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return details
  for (const tool of tools) {
    const message = scriptLogText((value as Record<string, unknown>)[tool], 500)
    if (message) details[tool] = message
  }
  return details
}
const scriptTimingKeys = ['importMs', 'registryMs', 'processMs', 'appxMs', 'clientsMs', 'signatureMs', 'signaturesChecked', 'signaturesReused'] as const
/** 检测脚本报的各段用时，只进运行日志：只留认识的那几项里的非负整数，格式不对同样当没有。 */
function scriptTimings(value: unknown): ExternalClientInventoryTimings {
  const timings: ExternalClientInventoryTimings = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return timings
  for (const key of scriptTimingKeys) {
    const entry = (value as Record<string, unknown>)[key]
    if (typeof entry === 'number' && Number.isSafeInteger(entry) && entry >= 0) timings[key] = entry
  }
  return timings
}
/** spctl 退出码 3 是 Gatekeeper 拒绝；codesign 1 是核对没过，3 是签名完好但不满足钉住的要求（团队、包名）。 */
function macSignatureRefused(error: unknown): boolean {
  if (!(error instanceof CommandRunnerError) || error.code !== 'EXIT_NON_ZERO' || error.signal) return false
  const command = path.posix.basename(error.executable)
  return command === 'spctl' ? error.exitCode === 3 : command === 'codesign' && (error.exitCode === 1 || error.exitCode === 3)
}
function describeMacVerificationFailure(tool: ExternalToolId, bundle: string, error: unknown): ExternalClientMacVerificationFailure | null {
  if (!(error instanceof CommandRunnerError)) return null
  return {
    tool, path: bundle, command: path.posix.basename(error.executable), code: error.code, exitCode: error.exitCode,
    output: cleanCommandOutput(error.stderr || error.stdout).trim().slice(0, 500),
  }
}

export async function verifyExternalClientPath(candidate: string, kind: 'file' | 'directory' | 'appx-file'): Promise<string> {
  if (kind === 'appx-file') {
    // WindowsApps itself denies native realpath to normal users, while the
    // registered package and its executable remain accessible. Compare the
    // complete path identity (including lstat of each component), rather than
    // requiring a native realpath handle on every parent directory.
    if (!sameLocalPathIdentity(candidate, candidate)) throw new Error(appxPathIdentityMessage)
  } else assertNoReparseComponents(candidate, '客户端安装路径')
  const stats = await fs.promises.lstat(candidate)
  if (stats.isSymbolicLink() || (kind === 'directory' ? !stats.isDirectory() : !stats.isFile() || (kind !== 'appx-file' && stats.nlink !== 1))) {
    throw new Error('客户端安装路径不是普通文件或目录')
  }
  return fs.promises.realpath(candidate)
}

// Read registry metadata and current-user AppX registration only. Never execute a
// discovered application's --version, uninstall string, or registry command line.
//
// `knownSignatures` lets a scan skip Get-AuthenticodeSignature for an executable
// whose size, timestamps and registered version are unchanged since it was last
// verified. The list is passed as base64 of ASCII-only JSON (see
// encodeKnownExternalClientSignatures) so no path, subject or version text ever
// becomes PowerShell source. A same-user attacker can forge those timestamps,
// so install never passes this list: what it installs is verified anew.
//
// Launch passes only the entries that verified as Valid. This is a deliberate
// relaxation (已知68, approved in writing by yoyo on 2026-10-06): every 「打开」
// used to wait several seconds for a full signature check. It stays narrow: the
// launch goes through Explorer, which starts the client as the signed-in user,
// so a forged stamp runs nothing that user could not already run; the registry
// and path checks still run on every launch, and the remembered subject must
// still name the official publisher.
//
// The script runs under trustedCommandEnvironment(), where one cmdlet left to
// autoloading costs the whole System32 module scan (20 s and more on the CI
// runner, see buildPowerShellModuleImportStatement) against a 15 s limit, so it
// imports every module it calls before the first call.
//
// It also runs where an application-control policy holds every -Command string
// to ConstrainedLanguage (see powershell-constrained-language.ts). There the
// Stopwatch on the first line was refused, then the base64 decoding of the
// remembered signatures, which under $ErrorActionPreference = 'Stop' ended the
// script with exit code 1 and nothing on stdout: every client card on a
// customer's home page read 「命令执行失败（退出码 1）」 (2026-11-10). So the
// script sticks to what that mode allows: hashtables and arrays instead of
// [pscustomobject] and generic lists, the wall clock instead of a Stopwatch for
// the timings (they only go to the log; a clock set back reads as 0), string
// operators for file names, and its own base64 decoding. The two checks that
// need .NET keep their .NET call where it is allowed:
// - The canonical path. Where System.IO.Path is refused, everything
//   GetFullPath could rewrite is turned away instead: the other separator,
//   doubled or trailing separators, . and .. segments, a segment ending in a
//   dot or a space, a short (8.3) name, and anything as long as MAX_PATH.
// - A key's values read one by one (Read-UninstallValues). Where the key's own
//   GetValue is refused, each value the key holds is read with
//   Get-ItemPropertyValue, which reads that value alone.
// Nothing is checked less in either mode. The script travels on the command
// line, which Windows caps at 32767 characters, so these notes stay out of it.
export const windowsExternalClientInventoryModules = [
  'Microsoft.PowerShell.Utility',
  'Appx',
  'Microsoft.PowerShell.Management',
  'Microsoft.PowerShell.Security',
] as const

export const externalClientSystemCommandTimeoutMs = 15_000

/**
 * 只看进程的那一小段（xm 三线路 C11）：客户端开着、换线路要等它退出时，每 5 分钟问一次「还开着吗」。
 * 整轮盘点要读注册表、核签名，老电脑上好几秒；这里只列一个进程名的路径。进程名是写死的常量，
 * 比路径在 JS 里做，没有任何外来文字进 PowerShell 源码。
 */
export function windowsExternalClientProcessScript(tool: ExternalToolId): string {
  const name = (tool === 'workbuddy' ? workBuddyPrograms.map((program) => program.executable) : [definitions[tool].executable])
    .map((executable) => executable.replace(/\.exe$/i, '')).join(',')
  return String.raw`
$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
${buildPowerShellModuleImportStatement(['Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Management'])}
$ErrorActionPreference = 'Stop'
$paths = @(Get-Process -Name ${name} -ErrorAction SilentlyContinue | ForEach-Object { try { [string]$_.Path } catch {} } | Where-Object { $_ })
ConvertTo-Json -InputObject @($paths) -Compress
`
}

/** 打开 WorkBuddy 之前只看它自己，用不着 Appx：导入它、查 AppX 注册信息都要花时间。 */
export function windowsExternalClientInventoryModulesFor(only?: InventoryTool): readonly string[] {
  return only === undefined || only === 'claudeDesktop' ? windowsExternalClientInventoryModules
    : windowsExternalClientInventoryModules.filter((name) => name !== 'Appx')
}

// Claude Desktop's MSIX install, registered for the current user only.
const windowsClaudeAppxInventory = String.raw`
try {
  foreach ($package in @(Get-AppxPackage -Name Claude)) {
    if ($package.PackageFamilyName -ceq 'Claude_pzs8sxrjxfjjc') {
      $exe = Join-Path $package.InstallLocation 'app\Claude.exe'
      $clients += ,[ordered]@{ tool='claudeDesktop'; path=$exe; version=[string]$package.Version; running=($processes -contains $exe); processIds=@($processIds[$exe]); family=[string]$package.PackageFamilyName; publisher=[string]$package.Publisher; installLocation=[string]$package.InstallLocation; applicationId='Claude_pzs8sxrjxfjjc!Claude' }
    }
  }
} catch { $errors.claudeDesktop = '无法读取当前用户 Claude 桌面端的 AppX 注册信息'; $errorDetails.claudeDesktop = [string]$_.Exception.Message }
$timings['appxMs'] = Get-ElapsedMs $clock; $clock = [datetime]::UtcNow
`.trim()

/**
 * The remembered signatures as the inventory script reads them: base64 of JSON in
 * which every character past ASCII is written as a `\uXXXX` escape. The script
 * decodes it with string methods and bit operators alone, which
 * ConstrainedLanguage allows ([Convert] and [System.Text.Encoding] are refused
 * there), and since every byte is ASCII it needs no UTF-8 decoder;
 * ConvertFrom-Json reads the escapes back. Base64 rather than hex keeps this
 * part of the command line about as long as before: an all-ASCII list encodes
 * to the same length, and each character past ASCII costs six bytes instead of
 * UTF-8's two to four.
 */
export function encodeKnownExternalClientSignatures(knownSignatures: readonly KnownExternalClientSignature[]): string {
  const json = JSON.stringify(knownSignatures.map(({ path: file, stamp, status, subject, version }) => ({ path: file, stamp, status, subject, version })))
  const ascii = json.replace(/[^\x00-\x7f]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`)
  return Buffer.from(ascii, 'latin1').toString('base64')
}

/**
 * `only` is the client about to be opened: the script then reads every uninstall
 * key as before (that is how it finds the client and its registered version) but
 * locates, stamps and verifies that client alone, and queries AppX only for Claude
 * Desktop. Every check on the client being opened is unchanged.
 *
 * `timings` reports, per section, the milliseconds the script spent, for the
 * runtime log alone (see onLaunchTiming).
 */
export function windowsExternalClientInventoryScript(knownSignatures: readonly KnownExternalClientSignature[] = [], only?: InventoryTool): string {
  const deepSeek = only === 'deepseekDesktop'
  if (only !== undefined && !deepSeek && !isExternalToolId(only)) throw new Error('未知客户端')
  const known = encodeKnownExternalClientSignatures(knownSignatures)
  return String.raw`
$clock = [datetime]::UtcNow
${powerShellUtf8OutputStatement}
${buildPowerShellModuleImportStatement(windowsExternalClientInventoryModulesFor(only))}
$ErrorActionPreference = 'Stop'
$fullLanguage = $ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage'
function Get-ElapsedMs($since) {
  $elapsed = [int]([datetime]::UtcNow - $since).TotalMilliseconds
  if ($elapsed -lt 0) { 0 } else { $elapsed }
}
$knownSignatures = @{}
# Windows PowerShell 5.1 emits a JSON array as one pipeline object; assigning it
# first and then iterating enumerates the entries on every PowerShell version.
$knownBase64 = '${known}'
$knownBits = 0
$knownBitCount = 0
$knownList = ConvertFrom-Json (-join @(foreach ($knownCharacter in $knownBase64.ToCharArray()) {
  $knownIndex = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.IndexOf($knownCharacter)
  if ($knownIndex -lt 0) { continue }
  $knownBits = (($knownBits -band 1023) -shl 6) -bor $knownIndex
  $knownBitCount += 6
  if ($knownBitCount -ge 8) { $knownBitCount -= 8; [string][char](($knownBits -shr $knownBitCount) -band 255) }
}))
foreach ($entry in $knownList) {
  if ($entry -and $entry.path) { $knownSignatures[[string]$entry.path] = $entry }
}
# The first ConvertFrom-Json loads its serializer on Windows PowerShell 5.1, so it
# is counted with the imports rather than as reading the registry.
$timings = [ordered]@{ importMs = Get-ElapsedMs $clock }
$clock = [datetime]::UtcNow
$clients = @()
$errors = @{}
# The screen gets only the Chinese sentence in $errors; what PowerShell said, most
# often system English, goes back beside it for the runtime log alone.
$errorDetails = @{}
$registry = @()
$rejected = @()
function Get-LocalExecutableRejection([string]$candidate) {
  # Registry entries are user writable. Reject remote paths, alternate streams
  # and reparse parents before reading metadata or a signature from them. An
  # empty answer accepts the path; the reason for a refusal is only reported to
  # the runtime log (a junction from moving folders off C: was silent before).
  if ($candidate -notmatch '^[A-Za-z]:\\' -or $candidate.Substring(2) -match '[:<>"|?*\x00-\x1f]') { return 'invalid' }
  try {
    if ($fullLanguage) {
      if ([System.IO.Path]::GetFullPath($candidate) -ine $candidate) { return 'invalid' }
    } elseif ($candidate.Length -ge 260 -or $candidate -match '/|\\\\|\\$|\\\.\.?(?:\\|$)|[. ](?:\\|$)|~\d') { return 'invalid' }
    $cursor = $candidate.Substring(0, 3)
    foreach ($segment in $candidate.Substring(3).Split('\')) {
      if (!$segment) { continue }
      $cursor = Join-Path $cursor $segment
      $item = Get-Item -LiteralPath $cursor -Force
      if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { return 'reparse' }
    }
    if ($item.PSIsContainer) { return 'invalid' }
    return ''
  } catch {
    if ([string]$_.FullyQualifiedErrorId -like 'PathNotFound*') { return 'missing' }
    return 'unreadable'
  }
}
$roots = @('Registry::HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Uninstall', 'Registry::HKEY_LOCAL_MACHINE\Software\Microsoft\Windows\CurrentVersion\Uninstall', 'Registry::HKEY_LOCAL_MACHINE\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall')
$registryIncomplete = $false
$registryFailures = @()
# Get-ItemProperty converts every value of a key, and a single malformed one fails
# the whole key: some installers write an 8-byte REG_DWORD (NetBeans' NoModify, for
# one), which the registry provider cannot cast, so that key throws on every scan.
# A key that throws is read again for just the values matched below, straight from
# the key; it counts as unreadable only when one of those is not readable as text.
function Read-UninstallValues($key) {
  $entry = [ordered]@{ PSChildName = [string]$key.PSChildName }
  foreach ($name in @('DisplayName', 'InstallLocation', 'DisplayIcon', 'DisplayVersion')) {
    if ($fullLanguage) { $value = $key.GetValue($name) }
    elseif (@($key.Property) -contains $name) { $value = Get-ItemPropertyValue -LiteralPath $key.PSPath -Name $name }
    else { $value = $null }
    if ($null -ne $value -and $value -isnot [string]) { throw "$name is not text" }
    $entry[$name] = $value
  }
  $entry
}
foreach ($root in $roots) {
  try {
    if (Test-Path -LiteralPath $root) {
      foreach ($key in Get-ChildItem -LiteralPath $root) {
        try { $registry += ,(Get-ItemProperty -LiteralPath $key.PSPath) }
        catch {
          $failure = $_
          try { $registry += ,(Read-UninstallValues $key) }
          catch {
            $registryIncomplete = $true
            if ($registryFailures.Count -lt ${maximumRegistryFailures}) { $registryFailures += ,[ordered]@{ entry=[string]$key.PSChildName; reason=[string]$failure.Exception.Message } }
          }
        }
      }
    }
  } catch {
    $registryIncomplete = $true
    if ($registryFailures.Count -lt ${maximumRegistryFailures}) { $registryFailures += ,[ordered]@{ entry=$root; reason=[string]$_.Exception.Message } }
  }
}
$timings['registryMs'] = Get-ElapsedMs $clock; $clock = [datetime]::UtcNow
$processIds = @{}
$processes = @(Get-Process -Name ${deepSeek ? "'DeepSeek Harness'" : 'WorkBuddy,WorkBuddyAI,Claude'} -ErrorAction SilentlyContinue | ForEach-Object {
  try {
    $processPath = $_.Path
    if ($processPath) { $processPath; $processIds[$processPath] += @($_.Id) }
  } catch {}
})
$timings['processMs'] = Get-ElapsedMs $clock; $clock = [datetime]::UtcNow
$products = @(
  @{ tool='workbuddy'; edition='domestic'; code='BFD312E9-1019-4F57-9F44-F86246833B50'; name='^WorkBuddy(?!\s?AI(?:\s|$))(?:\s|$)'; exe='WorkBuddy.exe' },
  @{ tool='workbuddy'; edition='overseas'; code='C02C88CB-5DAE-4330-AEC1-572CFD048A59'; name='^WorkBuddy\s?AI(?:\s|$)'; exe='WorkBuddyAI.exe' },
  @{ tool='claudeDesktop'; code='AnthropicClaude'; name='^Claude$'; exe='Claude.exe' }${deepSeek ? `
  @{ tool='deepseekDesktop'; code='${deepSeekDesktopWindowsProductCode}'; name='^DeepSeek Harness$'; exe='DeepSeek Harness.exe' }` : ''}
)${only === undefined ? '' : `
$products = @($products | Where-Object { $_.tool -ceq '${only}' })`}
${only === undefined || only === 'claudeDesktop' ? windowsClaudeAppxInventory : ''}
$signatureMs = 0
$signaturesChecked = 0
$signaturesReused = 0
foreach ($product in $products) {
  if ($registryIncomplete -and !$errors.ContainsKey($product.tool)) {
    $errors[$product.tool] = '部分软件安装记录无法读取，暂时不能确认客户端是否未安装，请重试检测'
  }
  foreach ($entry in $registry) {
    $keyName = ([string]$entry.PSChildName).Trim('{}')
    if ($keyName -ine $product.code -and [string]$entry.DisplayName -notmatch $product.name) { continue }
    $paths = @()
    if ($entry.InstallLocation) { $paths += (Join-Path ([string]$entry.InstallLocation).Trim('"') $product.exe) }
    $icon = [string]$entry.DisplayIcon
    if ($icon -match '^"([^"\r\n]+\.exe)"(?:,[-\d]+)?$') { $paths += $Matches[1] }
    elseif ($icon -match '^([^"\r\n]+\.exe)(?:,[-\d]+)?$') { $paths += $Matches[1] }
    foreach ($exe in @($paths | Select-Object -Unique)) {
      if (($exe -split '[\\/]')[-1] -ine $product.exe) { continue }
      $rejection = Get-LocalExecutableRejection $exe
      if ($rejection) {
        if ($rejected.Count -lt ${maximumRejectedClients}) { $rejected += ,[ordered]@{ tool=$product.tool; path=$exe; reason=$rejection } }
        continue
      }
      try {
        $file = Get-Item -LiteralPath $exe -Force
        $stamp = '{0}:{1}:{2}' -f $file.Length, $file.LastWriteTimeUtc.Ticks, $file.CreationTimeUtc.Ticks
        $known = $knownSignatures[$exe]
        if ($known -and [string]$known.stamp -ceq $stamp -and [string]$known.version -ceq [string]$entry.DisplayVersion) {
          $signatureStatus = [string]$known.status
          $signatureSubject = [string]$known.subject
          $signaturesReused++
        } else {
          $signaturesChecked++
          $signatureStartedAt = [datetime]::UtcNow
          try { $signature = Get-AuthenticodeSignature -LiteralPath $exe } finally { $signatureMs += Get-ElapsedMs $signatureStartedAt }
          $signatureStatus = [string]$signature.Status
          $signatureSubject = [string]$signature.SignerCertificate.Subject
        }${deepSeek ? `
        # FileVersion keeps the release suffix from the signed program; ProductVersion drops it.
        if ($file.VersionInfo.ProductName -cne 'DeepSeek Harness') { $errors[$product.tool] = '未能确认 DeepSeek 桌面端的程序信息'; continue }` : ''}
        $clients += ,[ordered]@{ tool=$product.tool; edition=[string]$product.edition; path=$exe; version=[string]${deepSeek ? '$file.VersionInfo.FileVersion' : '$entry.DisplayVersion'}; running=($processes -contains $exe); processIds=@($processIds[$exe]); signatureStatus=$signatureStatus; signatureSubject=$signatureSubject; signatureStamp=$stamp }
      } catch { $errors[$product.tool] = '无法读取客户端数字签名'; $errorDetails[$product.tool] = [string]$_.Exception.Message }
    }
  }
}
$timings['clientsMs'] = Get-ElapsedMs $clock
$timings['signatureMs'] = $signatureMs
$timings['signaturesChecked'] = $signaturesChecked
$timings['signaturesReused'] = $signaturesReused
${buildPowerShellJsonOutputStatements('@{ clients=@($clients); errors=$errors; errorDetails=$errorDetails; registryFailures=@($registryFailures); rejected=@($rejected); timings=$timings } | ConvertTo-Json -Depth 5 -Compress').join('\n')}
`.trim()
}

export function buildExternalClientWingetInstall(tool: ExternalToolId, executable: string): CommandSpec {
  if (!isExternalToolId(tool)) throw new Error('未知客户端')
  return {
    executable,
    argv: ['install', '--id', definitions[tool].winget, '--exact', '--source', 'winget', '--scope', 'user', '--silent', '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity'],
  }
}

function launchDetached(plan: LaunchPlan): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(plan.executable, [...plan.argv], {
      cwd: plan.cwd, env: plan.env, shell: false, detached: true,
      stdio: 'ignore', windowsHide: plan.windowsHide,
    })
    child.once('error', reject)
    child.once('spawn', () => { child.unref(); resolve() })
  })
}

export function createExternalClientRuntime(options: ExternalClientRuntimeOptions = {}) {
  return createClientRuntime(options).external
}

/** 只有主进程能选择这个入口。调用方不提供可执行路径、参数或安装器。 */
export function createDeepSeekDesktopClient(options: ExternalClientRuntimeOptions) {
  return createClientRuntime(options).deepSeekDesktop
}

function createClientRuntime(options: ExternalClientRuntimeOptions) {
  const platform = options.platform ?? process.platform
  const architecture = options.architecture ?? process.arch
  const userHome = options.userHome ?? os.homedir()
  const execute = options.runCommand ?? runCommand
  const verifyPath = options.verifyPath ?? verifyExternalClientPath
  const appxVolumeLink = options.inspectAppxVolumeLink ?? inspectAppxVolumeLink
  const lstatPath = options.lstatPath ?? ((candidate: string) => fs.promises.lstat(candidate))
  const queue = options.installationQueue ?? new InstallationQueue()
  const launchProcess = options.launchProcess ?? launchDetached
  const resolveMachinePaths = options.resolveMachinePaths ?? resolveWindowsMachinePaths
  const jobs = new Map<ExternalToolId, {
    promise: Promise<ExternalClientRuntimeStatus>
    observers: Set<(event: ExternalClientInstallProgress) => void>
    last: ExternalClientInstallProgress | null
    workbench?: WorkbenchClaudeInstallRequest
  }>()
  // 正在打开的那几家：连点两下合成一次；同一家的安装要等它打开完再动手（见 install）。
  const launches = new Map<ExternalToolId, Promise<ExternalClientLaunchResult>>()
  const installCancellations = new InstallCancellationRegistry()
  let inFlightScan: { promise: Promise<ExternalClientRuntimeStatus[]>; generation: number } | null = null
  const now = options.now ?? Date.now
  const scanCacheTtlMs = options.scanCacheTtlMs ?? defaultScanCacheTtlMs
  let cachedScan: { statuses: ExternalClientRuntimeStatus[]; at: number } | null = null
  // 装、卸、打开都会让在飞的那次盘点过时：它的结果照样交给已经在等它的人，但不落进缓存，
  // 之后再来要结果的也不再并进它。
  let scanGeneration = 0
  const knownSignatures = new Map<string, KnownExternalClientSignature>()
  // The macOS half of knownSignatures: a Gatekeeper/codesign pass is remembered
  // against the bundle fingerprint for a few minutes, passes only. A same-user
  // attacker can forge those timestamps, so only display-only scans may reuse it;
  // install and launch act on the bundle and always verify anew (the Windows
  // launch exception above does not extend to macOS).
  const verifiedBundles = new Map<string, { fingerprint: string; verifiedAt: number }>()

  const environment = () => trustedCommandEnvironment(options.env, platform === 'win32' ? resolveMachinePaths() : undefined, platform)
  const runningAsRoot = () => (options.getuid?.() ?? process.getuid?.() ?? 1) === 0
  const systemOptions = (): RunCommandOptions => ({ env: environment(), trustedOnly: true, timeoutMs: externalClientSystemCommandTimeoutMs, maxOutputBytes: maximumProbeBytes, windowsHide: true })
  const noInstallHint = (tool: ExternalToolId): string | null => {
    // WorkBuddy 不走这里（星芒不装、不给下载），剩下两家 x64、arm64 都有官方包。
    if (platform === 'win32') return architecture === 'x64' || architecture === 'arm64' ? null : '当前处理器架构没有可用的官方 Windows 安装包'
    // 有核对过的官方 Mac 包的才一键装；root 身份下装出来的应用归 root，客户自己更新不了。
    if (platform === 'darwin') return macosDesktopAppInstallable(tool, architecture) && !runningAsRoot() ? null : 'macOS 请先从客户端官网下载并将应用移入 Applications，然后重新检测'
    return '星芒当前不支持此系统的桌面客户端安装与启动，请使用客户端官网提供的平台安装方案'
  }
  let lastWingetReason: string | null = null
  const resolveWinget = async (): Promise<SystemWingetResolution> => {
    if (platform !== 'win32') return { executable: null, reason: null }
    let winget: SystemWingetResolution
    try { winget = await (options.resolveWingetExecutable ?? resolveSystemWingetExecutable)() }
    catch (error) { winget = { executable: null, reason: errorText(error) } }
    const reason = winget.executable ? null : winget.reason || '未找到受信任的系统 winget'
    // 每次检测都会重找一遍；原因没变就不重复记，免得运行日志被同一行刷满。
    if (reason && reason !== lastWingetReason) options.onWingetUnavailable?.(reason)
    lastWingetReason = reason
    return winget
  }
  // 读不出来的安装记录、苹果没放行的原因同理：每次检测都会再碰到一次，内容没变就不重复记。
  let lastRegistryFailures: string | null = null
  const lastMacVerificationFailures = new Map<string, string>()
  const lastDetectionErrorDetails = new Map<ExternalToolId, string>()
  function noteRegistryFailures(failures: ExternalClientRegistryFailure[]) {
    const signature = failures.length ? JSON.stringify(failures) : null
    if (signature && signature !== lastRegistryFailures) options.onRegistryIncomplete?.(failures)
    lastRegistryFailures = signature
  }
  // 只记整轮检测的：打开前只看一家的那次交回来的只有那一家，跟整轮的一比就「变了」，同一条会被记好几遍。
  let lastRejectedClients: string | null = null
  function noteRejectedClients(rejections: ExternalClientRejection[]) {
    const signature = rejections.length ? JSON.stringify(rejections) : null
    if (signature && signature !== lastRejectedClients) options.onClientsRejected?.(rejections)
    lastRejectedClients = signature
  }
  function noteMacVerificationFailure(tool: ExternalToolId, bundle: string, error: unknown) {
    const failure = describeMacVerificationFailure(tool, bundle, error)
    if (!failure) return
    const signature = JSON.stringify(failure)
    if (lastMacVerificationFailures.get(bundle) === signature) return
    lastMacVerificationFailures.set(bundle, signature)
    options.onMacVerificationFailed?.(failure)
  }
  // 这一次没有原话（检测成了，或失败的是别的原因）就忘掉，下次同样的原话再来时照样记。
  function noteDetectionErrorDetail(tool: ExternalToolId, reason: string | undefined, message: string | undefined) {
    if (!reason || !message) { lastDetectionErrorDetails.delete(tool); return }
    const signature = JSON.stringify([reason, message])
    if (lastDetectionErrorDetails.get(tool) === signature) return
    lastDetectionErrorDetails.set(tool, signature)
    options.onDetectionErrorDetail?.({ tool, reason, message })
  }

  function rememberSignature(item: Record<string, unknown>) {
    const file = textValue(item.path)
    const stamp = textValue(item.signatureStamp)
    if (!file || !stamp || !/^\d{1,20}:\d{1,20}:\d{1,20}$/.test(stamp)) return
    // 版本原样记（不 trim）：脚本拿它和卸载信息里的 DisplayVersion 逐字比，差一个空格也现验。
    // 太长的不记，这个文件之前记的也忘掉：截短或记成空串，就和别的版本、没登记版本分不开了。
    const version = item.version
    if (typeof version !== 'string' || version.length > 256) {
      knownSignatures.delete(file.toLowerCase())
      return
    }
    if (knownSignatures.size >= maximumKnownSignatures) knownSignatures.clear()
    knownSignatures.set(file.toLowerCase(), { path: file, stamp, status: textValue(item.signatureStatus) ?? '', subject: textValue(item.signatureSubject) ?? '', version })
  }

  /**
   * Claude Desktop 的路径核对没过、是因为 Windows 把它放到了别的盘（见 appx-volume-link.ts）时，
   * 把那句看不懂的换成该怎么办。照样拒：只换说法，认不出就留原话。
   */
  function otherVolumeMessage(item: Record<string, unknown>): string | null {
    try {
      const location = textValue(item.installLocation)
      const candidate = textValue(item.path)
      const programFiles = resolveMachinePaths().programFiles
      const windowsApps = path.win32.join(programFiles, 'WindowsApps')
      if (!location || !candidate || !localWindowsPath(location) || path.win32.dirname(location).toLowerCase() !== windowsApps.toLowerCase()
        || path.win32.relative(location, candidate).toLowerCase() !== 'app\\claude.exe') return null
      const systemDrive = path.win32.parse(programFiles).root.charAt(0).toUpperCase()
      const link = appxVolumeLink(location, systemDrive)
      return link ? buildClaudeDesktopOtherVolumeMessage(link.drive, systemDrive) : null
    } catch {
      return null
    }
  }

  async function inspectWindows(scope: InspectionScope): Promise<Inspection> {
    const remembered = [...knownSignatures.values()]
    const script = windowsExternalClientInventoryScript(scope.reuseSignatures === true ? remembered
      : scope.reuseVerifiedSignatures === true ? remembered.filter((entry) => entry.status === 'Valid') : [], scope.only)
    const result = await execute({ executable: options.resolvePowerShellExecutable?.() ?? resolveWindowsPowerShellExecutable({ platform, machinePaths: resolveMachinePaths() }), argv: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodeWindowsPowerShellCommand(script)] }, systemOptions())
    const data = record(JSON.parse(cleanCommandOutput(result.stdout).trim()) as unknown)
    if (!Array.isArray(data.clients)) throw new Error('客户端安装检测未返回有效列表')
    noteRegistryFailures(registryFailures(data.registryFailures))
    if (scope.only === undefined) noteRejectedClients(rejectedClients(data.rejected))
    const errors: Inspection['errors'] = {}
    if (data.errors !== undefined) {
      const rawErrors = record(data.errors)
      for (const tool of scope.only ? [scope.only] : tools) if (textValue(rawErrors[tool])) errors[tool] = textValue(rawErrors[tool])!
    }
    if (scope.requireKnownInstallation && scope.only) {
      const tool = scope.only
      if (data.errors === undefined || (tool in record(data.errors) && !errors[tool])
        || data.clients.length > 100 || data.clients.some((item) => record(item).tool !== tool)
        || (data.rejected !== undefined && !Array.isArray(data.rejected))) throw new Error('客户端安装检测结果不完整')
      if (Array.isArray(data.rejected) && data.rejected.length > 0) {
        errors[tool] ??= `已有 ${definitions[tool].name} 安装记录，但无法核实应用位置`
      }
    }
    const scriptErrors = { ...errors }
    const details = scriptErrorDetails(data.errorDetails)
    const clients: LocatedClient[] = []
    for (const raw of data.clients.slice(0, 100)) {
      const item = record(raw)
      if (!isExternalToolId(item.tool) && !(scope.only === 'deepseekDesktop' && item.tool === 'deepseekDesktop')) continue
      const tool = item.tool
      if (tool !== 'deepseekDesktop' && item.family === undefined) rememberSignature(item)
      try {
        const candidate = textValue(item.path)
        // WorkBuddy 的程序名按脚本说的那一版对（国内版 WorkBuddy.exe、海外版 WorkBuddyAI.exe）。没说是哪一版的
        // 按国内版对，同以前只认国内版时一样；说了一个不认识的版不认。
        const edition = item.edition === undefined ? 'domestic' : item.edition
        const program = tool === 'workbuddy' ? workBuddyPrograms.find((entry) => entry.edition === edition) : undefined
        const executable = tool === 'workbuddy' ? program?.executable : definitions[tool].executable
        if (!candidate || !executable || !localWindowsPath(candidate) || path.win32.basename(candidate).toLowerCase() !== executable.toLowerCase()) throw new Error('客户端可执行文件路径无效')
        const canonical = await verifyPath(candidate, item.family !== undefined ? 'appx-file' : 'file')
        if (path.win32.normalize(canonical).toLowerCase() !== path.win32.normalize(candidate).toLowerCase()) throw new Error('客户端路径经过符号链接或目录联接')
        let applicationId: string | undefined
        if (item.family !== undefined) {
          const location = textValue(item.installLocation)
          const publisher = textValue(item.publisher)
          if (tool !== 'claudeDesktop' || item.family !== claudeFamily || item.applicationId !== claudeApplicationId
            || !publisher || !/(?:^|,\s*)(?:CN|O)="Anthropic, PBC"(?:,|$)/i.test(publisher)
            || !location || !localWindowsPath(location)
            || !pathWithinWindowsRoot(location, path.win32.join(resolveMachinePaths().programFiles, 'WindowsApps'))
            || path.win32.dirname(location).toLowerCase() !== path.win32.join(resolveMachinePaths().programFiles, 'WindowsApps').toLowerCase()
            || !/^Claude_\d+(?:\.\d+){3}_(?:x64|arm64|neutral)__pzs8sxrjxfjjc$/i.test(path.win32.basename(location))
            || path.win32.relative(location, canonical).toLowerCase() !== 'app\\claude.exe') throw new Error('Claude 桌面端 AppX 身份或安装路径不可信')
          applicationId = claudeApplicationId
        } else if (item.signatureStatus !== 'Valid' || !publisherPatterns[tool].test(textValue(item.signatureSubject) ?? '')) {
          throw new Error(signatureMismatchMessage)
        }
        const ids = item.processIds
        const processIds = tool === 'claudeDesktop' && Array.isArray(ids) && ids.every(id => Number.isSafeInteger(id) && id > 0) ? ids : undefined
        clients.push({ tool, path: canonical, version: versionValue(item.version), running: item.running === true, processIds, ...(applicationId ? { applicationId } : {}), ...(program ? { edition: program.edition } : {}) })
      } catch (error) {
        errors[tool] = errorText(error)
        if (item.family !== undefined && errors[tool] === appxPathIdentityMessage) errors[tool] = otherVolumeMessage(item) ?? errors[tool]
      }
    }
    for (const client of clients) delete errors[client.tool]
    // 原话只配脚本自己说的那句：这一行最后报的要是这边核对路径、签名时另起的错，它就对不上了。
    // 打开前只看了一家，没看的那几家不算「这次没有原话」，免得下一轮检测把同一句再记一遍。
    if (scope.only !== 'deepseekDesktop') {
      for (const tool of scope.only ? [scope.only] : tools) noteDetectionErrorDetail(tool, errors[tool] === scriptErrors[tool] ? errors[tool] : undefined, details[tool])
    }
    return { clients, errors, timings: { powershellMs: result.durationMs, ...scriptTimings(data.timings) } }
  }

  /** 包目录、Info.plist、主程序三处的身份和时间；主程序名不像样或读不到时给 null，那一次就现验。 */
  async function macBundleFingerprint(bundle: string, info: string, executableName: unknown): Promise<string | null> {
    if (typeof executableName !== 'string' || !executableName || executableName === '.' || executableName === '..'
      || path.posix.basename(executableName) !== executableName) return null
    try {
      const [bundleStats, infoStats, executableStats] = await Promise.all([
        lstatPath(bundle), lstatPath(info), lstatPath(path.posix.join(bundle, 'Contents', 'MacOS', executableName)),
      ])
      if (!executableStats.isFile()) return null
      return [
        bundleStats.dev, bundleStats.ino, bundleStats.mtimeMs,
        infoStats.mtimeMs, infoStats.size,
        executableStats.dev, executableStats.ino, executableStats.mtimeMs, executableStats.size,
      ].join(':')
    } catch { return null }
  }

  async function inspectMac(scope: InspectionScope): Promise<Inspection> {
    const clients: LocatedClient[] = []
    const errors: Inspection['errors'] = {}
    for (const tool of scope.only ? [scope.only] : tools) {
      // WorkBuddy 两版各找一遍（国内版在前），两版都装着就都认；别的客户端只有一种应用名。
      // 「应用程序」和家目录下的「应用程序」各有一份的，两份都认：显示、打开用前面那份，开没开两份一起算（status），
      // 开着的是后一份也不改它们共用的那份配置（总单 #35，以前认到第一份就不往下看）。打开之前那次只认前面那份（firstCopy）。
      const programs = tool === 'workbuddy' ? workBuddyPrograms : [{ edition: undefined, bundle: definitions[tool].bundle, bundleId: definitions[tool].bundleId }]
      for (const definition of programs) for (const directory of ['/Applications', path.posix.join(userHome, 'Applications')]) {
        const candidate = path.posix.join(directory, definition.bundle)
        let foundBundle = false
        try {
          const canonical = await verifyPath(candidate, 'directory')
          foundBundle = true
          const info = await verifyPath(path.posix.join(canonical, 'Contents', 'Info.plist'), 'file')
          // `systemOptions()` defaults to trustedOnly for the Windows inventory probe,
          // where it resolves the executable from a trusted system directory and rejects
          // user-writable argument paths. darwin has no such resolution, so runCommand
          // refuses the flag there rather than run with the path checks dropped. Every
          // darwin probe passes the already sanitized trusted environment explicitly and
          // turns the flag off.
          const result = await execute({ executable: '/usr/bin/plutil', argv: ['-convert', 'json', '-o', '-', info] }, { ...systemOptions(), trustedOnly: false })
          const data = record(JSON.parse(result.stdout) as unknown)
          if (definition.bundleId && data.CFBundleIdentifier !== definition.bundleId) throw new Error('应用的 bundle identifier 与官方客户端不一致')
          if (tool === 'deepseekDesktop') {
            if (data.CFBundleExecutable !== 'DeepSeek Harness') throw new Error('DeepSeek 桌面端的主程序名与官方版本不一致')
            await verifyPath(path.posix.join(canonical, 'Contents', 'MacOS', data.CFBundleExecutable), 'file')
          }
          const fingerprint = await macBundleFingerprint(canonical, info, data.CFBundleExecutable)
          const remembered = verifiedBundles.get(canonical)
          const stillVerified = scope.reuseSignatures === true && fingerprint !== null && remembered?.fingerprint === fingerprint
            && now() - remembered.verifiedAt < macVerificationTtlMs
          if (!stillVerified) {
            try {
              // LaunchServices performs the launch as the current user. Gatekeeper
              // checks the entire application; no guessed Team ID is used as proof.
              // Both walk the whole bundle, so they get the installer's budgets: a
              // slow Mac can take longer than the 20s they used to get (macos-code-signing.ts).
              await execute({ executable: '/usr/sbin/spctl', argv: ['--assess', '--type', 'execute', canonical] }, { ...systemOptions(), trustedOnly: false, timeoutMs: darwinGatekeeperAssessmentTimeoutMs })
              const team = tool === 'workbuddy' ? 'FN2V63AD2J' : tool === 'deepseekDesktop' ? 'NAN929V4UM' : null
              if (team) await execute({ executable: '/usr/bin/codesign', argv: darwinDeveloperIdVerificationArgv(team, canonical, { deep: true, bundleIdentifier: definition.bundleId }) }, { ...systemOptions(), trustedOnly: false, timeoutMs: darwinDeepVerificationTimeoutMs })
            } catch (error) {
              // 现验没过就忘掉上次那份：不然下一次展示用的检测会拿旧的「通过」把它报成好的。
              verifiedBundles.delete(canonical)
              if (tool !== 'deepseekDesktop') noteMacVerificationFailure(tool, canonical, error)
              // 苹果说的原话只进运行日志；它明说不放行的，首页那一行说的和 Windows 上签名不对时同一句。
              throw macSignatureRefused(error) ? new Error(signatureMismatchMessage) : error
            }
            lastMacVerificationFailures.delete(canonical)
            if (fingerprint !== null) verifiedBundles.set(canonical, { fingerprint, verifiedAt: now() })
          }
          const columns = tool === 'claudeDesktop' ? 'pid=,comm=' : 'comm='
          const processes = tool === 'deepseekDesktop' ? null : await execute({ executable: '/bin/ps', argv: ['-axo', columns] }, { ...systemOptions(), trustedOnly: false })
          const matches = (processes?.stdout ?? '').split(/\r?\n/).flatMap(line => {
            const match = /^(?:(\d+)\s+(?:\d+\s+)?)?(\/.*)$/.exec(line.trim())
            return match?.[2].startsWith(`${canonical}/Contents/MacOS/`) ? [Number(match[1])] : []
          })
          const processIds = matches.every(id => Number.isSafeInteger(id) && id > 0) ? matches : undefined
          clients.push({ tool, path: canonical, version: versionValue(data.CFBundleShortVersionString), running: matches.length > 0, processIds, ...(definition.edition ? { edition: definition.edition } : {}) })
          delete errors[tool]
          if (scope.firstCopy) break
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') errors[tool] = errorText(error)
          else if (scope.requireKnownInstallation && foundBundle) errors[tool] = '已找到应用，但无法核实安装信息'
        }
      }
    }
    // 另一版没过核对（原话已经进了运行日志）不该把认出来的这一版也报成检测失败：那一版星芒不认、不写，照旧用这一版。
    for (const client of clients) delete errors[client.tool]
    return { clients, errors }
  }

  async function inspect(scope: InspectionScope = {}): Promise<Inspection> {
    try { return platform === 'win32' ? await inspectWindows(scope) : platform === 'darwin' ? await inspectMac(scope) : { clients: [], errors: {} } }
    catch (error) { return { clients: [], errors: Object.fromEntries((scope.only ? [scope.only] : tools).map((tool) => [tool, errorText(error)])) } }
  }
  function status(tool: ExternalToolId, inspection: Inspection, winget: SystemWingetResolution): ExternalClientRuntimeStatus {
    const located = inspection.clients.filter((item) => item.tool === tool)
    const client = located[0]
    // WorkBuddy 星芒不装、不给下载（yoyo 2026-11-18「下线」）：没装时首页只说装好后会自动连上，不给安装、下载那一句。
    const platformHint = tool === 'workbuddy' ? null : noInstallHint(tool)
    const route = platform === 'win32' && platformHint === null ? windowsInstallRoute(tool, Boolean(winget.executable)) : null
    const editions = located.flatMap((item) => item.edition ? [item.edition] : [])
    const running = located.filter(item => item.running)
    const identified = tool === 'claudeDesktop' && running.length > 0 && running.every(item => item.processIds?.length)
    return {
      tool, installed: Boolean(client), version: client?.version ?? null, path: client?.path ?? null,
      installDirectory: client ? (platform === 'win32' ? path.win32.dirname(client.path) : client.path) : null,
      // 同一家认出来几份（两版 WorkBuddy、几条卸载登记、Mac 上两个「应用程序」）有一份开着就算开着：换线路、换 Key 照旧等它退出。
      running: running.length > 0,
      ...(identified ? { [externalClientProcessIds]: [...new Set(running.flatMap(item => item.processIds ?? []))] } : {}),
      installSupported: tool !== 'workbuddy' && platformHint === null && (platform === 'darwin' || Boolean(route?.oneClick)),
      launchSupported: Boolean(client) && (platform === 'win32' || (platform === 'darwin' && !runningAsRoot())),
      detectionError: inspection.errors[tool] ?? null, installHint: platformHint ?? route?.hint ?? null,
      officialDownloadUrl: route && !route.oneClick ? officialDownloadUrl(tool) : null,
      ...(editions.length ? { workBuddyEditions: [...new Set(editions)] } : {}),
    }
  }
  function invalidateScan() {
    scanGeneration++
    cachedScan = null
  }
  /**
   * Mac 上装着的那几家比一比存储桶里的最新版（yoyo 2026-10-27「桌面端更新改」）。清单缓存 6 小时，
   * 这一轮最多多等几秒：等不到先不提醒，下一轮就有了。Windows、没装的不查。
   */
  async function withUpdateOffers(statuses: ExternalClientRuntimeStatus[]): Promise<ExternalClientRuntimeStatus[]> {
    const lookup = options.latestMacosDesktopVersions
    if (platform !== 'darwin' || !lookup || (architecture !== 'arm64' && architecture !== 'x64')) return statuses
    const macArchitecture = architecture
    return Promise.all(statuses.map(async (entry) => {
      if (!entry.installed || entry.detectionError || !macosDesktopAppInstallable(entry.tool, architecture)) return entry
      const latest = await withinMacosDesktopLatestVersionBudget(lookup.latest(entry.tool, macArchitecture))
      return { ...entry, ...buildMacosDesktopUpdateOffer(entry.tool, entry, latest, userHome) }
    }))
  }
  function scan(scanOptions: ExternalClientScanOptions = {}): Promise<ExternalClientRuntimeStatus[]> {
    const running = inFlightScan
    if (running && (scanOptions.force || scanOptions.fresh)) {
      // 正在跑的那次一结束（它自己先清掉 inFlightScan），之后再有正在跑的也是这次调用之后起的。
      const after = () => currentScan()
      return running.promise.then(after, after)
    }
    if (!running && !scanOptions.force && !scanOptions.fresh && cachedScan && now() - cachedScan.at < scanCacheTtlMs) return Promise.resolve(cachedScan.statuses)
    return currentScan()
  }
  // 并进正在跑的那次；它起跑之后作废过的（刚装好、刚卸掉、刚打开），读的是那之前的机器，
  // 刚装好的还会显示「安装」：等它跑完再来。没在跑的另起一轮。
  function currentScan(): Promise<ExternalClientRuntimeStatus[]> {
    const running = inFlightScan
    if (running && running.generation === scanGeneration) return running.promise
    if (running) {
      const after = () => currentScan()
      return running.promise.then(after, after)
    }
    const generation = scanGeneration
    const promise = Promise.all([inspect({ reuseSignatures: true }), resolveWinget()]).then(async ([inspection, winget]) => {
      const statuses = await withUpdateOffers(tools.map((tool) => status(tool, inspection, winget)))
      // 检测出错的那次不缓存：老电脑上一次 PowerShell 超时不该让界面连着几分钟报错。
      if (generation === scanGeneration && statuses.every((entry) => !entry.detectionError)) cachedScan = { statuses, at: now() }
      return statuses
    })
    const started = { promise, generation }
    inFlightScan = started
    void promise.then(() => { if (inFlightScan === started) inFlightScan = null }, () => { if (inFlightScan === started) inFlightScan = null })
    return promise
  }
  /**
   * 只现看一家（回到星芒窗口时看 WorkBuddy 装好没有）：不用缓存，也不起整轮盘点。结果并进几分钟内复用的那份
   * 整轮结果：接着自动连时主进程读的是那一份，不并进去就还当它没装。这次起跑以后作废过的（刚装、刚卸、刚打开）
   * 不并，免得拿旧的盖了新的。展示用的检测，签名照整轮那样可以认之前验过、文件没变的。
   */
  async function scanOne(tool: ExternalToolId, { requireKnownInstallation }: Pick<InspectionScope, 'requireKnownInstallation'> = {}): Promise<ExternalClientRuntimeStatus> {
    if (!isExternalToolId(tool)) throw new Error('未知客户端')
    // 工作台据此决定是否展示安装入口，与安装前的检查一致，不借用经典首页的签名、更新或盘点缓存。
    if (requireKnownInstallation) return status(tool, await inspect({ only: tool, requireKnownInstallation }), { executable: null, reason: null })
    const generation = scanGeneration
    const [inspection, winget] = await Promise.all([inspect({ only: tool, reuseSignatures: true }), resolveWinget()])
    const [entry] = await withUpdateOffers([status(tool, inspection, winget)])
    const cached = cachedScan
    if (generation === scanGeneration && cached && !entry.detectionError) {
      cachedScan = { ...cached, statuses: cached.statuses.map((item) => item.tool === tool ? entry : item) }
    }
    return entry
  }
  /**
   * Mac 上没有 winget 一类的系统安装器：下载官方包、核对签名、放进「应用程序」都在这一步。
   * 放进去是整个改名（跨盘时先拷到旁边的临时名字再改名），哪一步停下都不会留下半个应用，
   * 所以从头到尾都接受取消，不封存。
   */
  async function installOnMac(
    tool: ExternalToolId, report: (phase: ExternalClientInstallProgress['phase'], message: string, percent?: number | null) => void,
    { signal, beforeDownload, assertCurrent }: ClaudeDesktopDownload, beforeNewInstall?: () => Promise<void>,
  ): Promise<void> {
    await options.assertDiskSpace?.(`${definitions[tool].name} 安装失败`)
    assertCurrent?.()
    await (options.installMacosDesktopApp ?? installMacosDesktopApp)({
      tool, architecture, userHome, environment: options.env ?? process.env, fetch: options.fetch ?? fetch,
      runProcess: (plan) => execute({ executable: plan.executable, argv: [...plan.argv] }, { env: environment(), trustedOnly: false, timeoutMs: plan.timeoutMs, maxOutputBytes: 2 * 1024 * 1024, signal }),
      onProgress: (event) => report(event.phase, event.message, event.percent),
      signal,
      ...(beforeNewInstall ? { beforeDownload, beforeNewInstall, assertNewInstallCurrent: assertCurrent } : {}),
      // Claude Desktop、OpenCode 先从星芒自己的存储桶下（国内直连）；只有问官方那一路接下载线路。
      ...(options.bucketDownloads ? { bucket: options.bucketDownloads } : {}),
      ...(options.withDownloadRoute ? { withVendorDownloadRoute: options.withDownloadRoute } : {}),
    })
  }
  /**
   * Mac 上换掉装着的那一份（yoyo 2026-10-27「桌面端更新改」）：和安装同一套下载、核对，装着的那份要是官方原版，
   * 换之前它开着就按客户的意思关掉（prepareMacosDesktopReplacement），换不成旧版原样留着。
   */
  async function updateOnMac(tool: ExternalToolId, current: ExternalClientRuntimeStatus, request: DesktopAppUpdateRequest, report: (phase: ExternalClientInstallProgress['phase'], message: string, percent?: number | null) => void, cancellation: InstallCancellationHandle): Promise<{ unchanged: boolean }> {
    const signal = cancellation.signal
    if (!current.path || !current.version) throw new Error(`无法读取 ${definitions[tool].name} 的版本号，无法比较新旧版本`)
    const clientPath = current.path
    await options.assertDiskSpace?.(`${definitions[tool].name} 更新失败`)
    const runProcess = (plan: { executable: string, argv: readonly string[], timeoutMs: number }) => execute({ executable: plan.executable, argv: [...plan.argv] }, { env: environment(), trustedOnly: false, timeoutMs: plan.timeoutMs, maxOutputBytes: 8 * 1024 * 1024, signal })
    const result = await (options.installMacosDesktopApp ?? installMacosDesktopApp)({
      tool, architecture, userHome, environment: options.env ?? process.env, fetch: options.fetch ?? fetch,
      runProcess,
      onProgress: (event) => report(event.phase, event.message, event.percent),
      signal,
      ...(options.bucketDownloads ? { bucket: options.bucketDownloads } : {}),
      ...(options.withDownloadRoute ? { withVendorDownloadRoute: options.withDownloadRoute } : {}),
      replace: {
        installedPath: clientPath,
        installedVersion: current.version,
        // 关掉它这一步只在请它退出之前看取消：已经开始关了，半路停下只会留下一个关了一半的客户端。
        // 关完要不要换，安装模块会再看一次取消。
        beforeReplace: () => prepareMacosDesktopReplacement({
          bundle: clientPath, name: definitions[tool].name, closeRunning: request.closeRunning, signal,
          runProcess: (plan) => execute({ executable: plan.executable, argv: [...plan.argv] }, { env: environment(), trustedOnly: false, timeoutMs: plan.timeoutMs, maxOutputBytes: 8 * 1024 * 1024 }),
          uid: options.getuid?.() ?? process.getuid?.() ?? -1,
          ...options.quitMacosDesktopApp,
        }),
        // 从挪开旧版起不再接受取消（11-18 F03）：接受了也停不下，界面会说「已取消」，装着的却是新版。
        onReplaceStarting: () => cancellation.seal(installSealReason(tool)),
      },
    })
    return { unchanged: result.unchanged === true }
  }
  /**
   * Windows 上 Claude Desktop 的第一路：星芒自己的存储桶，和官网同一个包，国内直连就快，不接下载线路。
   * 没打开、读不到、对不上都返回 false，照旧走系统自带的安装组件和官网，原因只进运行日志。下好、核过
   * 却没装上时也返回 false：系统自带的安装组件不一定和它是同一种装法，后面几路照存储桶上线前那样走一遍。
   * 只有客户自己取消、取消了授权、盘满了这几样原样交出：换一路也救不了。
   */
  async function installClaudeDesktopFromBucketOnWindows(
    report: (phase: ExternalClientInstallProgress['phase'], message: string, percent?: number | null) => void,
    cancellation: InstallCancellationHandle, { signal, beforeDownload, assertCurrent }: ClaudeDesktopDownload,
    installPackage?: typeof addWindowsDesktopAppxPackage,
  ): Promise<boolean> {
    const bucket = options.bucketDownloads
    if (!bucket || (architecture !== 'x64' && architecture !== 'arm64')) return false
    try {
      await options.assertDiskSpace?.(`${definitions.claudeDesktop.name} 安装失败`)
      assertCurrent?.()
      await (options.installClaudeDesktopFromBucket ?? installClaudeDesktopFromBucket)({
        ...(installPackage ? { installPackage } : {}),
        architecture, fetch: guardedWorkbenchFetch(options.fetch ?? fetch, signal, beforeDownload, assertCurrent),
        windowsExecutionMode: options.windowsExecutionMode ?? 'trusted-only', runCommand: execute, env: options.env,
        resolveMachinePaths, resolvePowerShellExecutable: options.resolvePowerShellExecutable,
        onProgress: (event) => report(event.phase, event.message, event.percent),
        // 下载、核对安装包时点取消就停；交给 Windows 装的那一步不停，同官网那一路。
        signal,
        onInstallStarting: installPackage ? undefined : () => cancellation.seal(installSealReason('claudeDesktop')),
      })
      return true
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof WorkbenchInstallStopped) throw error
      if (!(error instanceof DesktopBucketUnavailableError) && isPlainClaudeDesktopInstallMessage(errorText(error))) {
        throw installationError(errorText(error), error)
      }
      // 工作台的备用来源仍是同一个 MSIX。部署失败后不要再下载一份、再请求一次授权。
      if (installPackage && !(error instanceof DesktopBucketUnavailableError)) {
        throw installationError(buildClaudeDesktopInstallFailureMessage(classifyClaudeDesktopInstallFailure(errorText(error)), { wingetTried: false }), error)
      }
      // 交给 Windows 装的那一步封存了取消；换下一路下载时又能取消了。
      cancellation.unseal()
      bucket.onFallback?.(describeDesktopBucketFallback(`claude-windows-${architecture}`, error))
      return false
    }
  }
  /**
   * Windows 上 Claude Desktop 的第二路：系统自带的安装组件没装上，或这台电脑根本没有它时，
   * 从 Claude 官网下离线安装包装。两路都没装上时把原因归成客户分得清的一句，原话挂在
   * originalError 上进运行日志。
   */
  async function installClaudeDesktopOnWindows(
    wingetFailure: unknown, report: (phase: ExternalClientInstallProgress['phase'], message: string, percent: number | null) => void,
    cancellation: InstallCancellationHandle, { signal, beforeDownload, assertCurrent }: ClaudeDesktopDownload,
    installPackage?: typeof addWindowsDesktopAppxPackage,
  ): Promise<void> {
    const wingetTried = wingetFailure !== undefined
    try {
      await options.assertDiskSpace?.(`${definitions.claudeDesktop.name} 安装失败`)
      // 接上加速线路要一会儿，先换上这一路的第一句，免得还停在上一路那句。
      report('downloading', describeClaudeDesktopMsixDownload(wingetTried, { percent: 0 }), 0)
      const run = async () => {
        if (beforeDownload) await beforeDownload()
        assertCurrent?.()
        return (options.installClaudeDesktopFromOfficial ?? installClaudeDesktopFromOfficial)({
          ...(installPackage ? { installPackage } : {}),
          architecture, wingetTried, fetch: guardedWorkbenchFetch(options.fetch ?? fetch, signal, beforeDownload, assertCurrent),
          windowsExecutionMode: options.windowsExecutionMode ?? 'trusted-only', runCommand: execute, env: options.env,
          resolveMachinePaths, resolvePowerShellExecutable: options.resolvePowerShellExecutable,
          onProgress: (event) => report(event.phase, event.message, event.percent),
          // 下载、核对安装包时点取消就停；交给 Windows 装的那一步不停，见 onInstallStarting。
          signal,
          onInstallStarting: installPackage ? undefined : () => cancellation.seal(installSealReason('claudeDesktop')),
        })
      }
      // 启动下载线路和等线路接好是两个时间点，两边都要确认还是发起安装的账号。
      if (options.withDownloadRoute && beforeDownload) await beforeDownload()
      assertCurrent?.()
      await (options.withDownloadRoute ? options.withDownloadRoute(run) : run())
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof WorkbenchInstallStopped) throw error
      const detail = error instanceof Error ? error.message : String(error)
      const message = isPlainClaudeDesktopInstallMessage(detail)
        ? errorText(error)
        : buildClaudeDesktopInstallFailureMessage(classifyClaudeDesktopInstallFailure(detail), { wingetTried })
      throw installationError(message, wingetTried ? { winget: wingetFailure, official: error } : error)
    }
  }
  function install(tool: ExternalToolId, onProgress?: (event: ExternalClientInstallProgress) => void, request?: DesktopAppUpdateRequest | WorkbenchClaudeInstallRequest): Promise<ExternalClientRuntimeStatus> {
    if (!isExternalToolId(tool)) return Promise.reject(new Error('未知客户端'))
    const workbench = request && 'assertInstallAllowed' in request ? request : undefined
    if (workbench && (tool !== 'claudeDesktop' || workbench.update !== undefined || typeof workbench.assertInstallAllowed !== 'function')) {
      return Promise.reject(new Error('工作台仅支持安装 Claude Desktop'))
    }
    const busy = () => Promise.reject<ExternalClientRuntimeStatus>(new Error(`${definitions[tool].name} 正在安装或更新，请稍后重试`))
    const existing = jobs.get(tool)
    if (existing) {
      // 共用同一个工具的队列及取消键，但不能让经典更新、工作台不同账号的安装互相借用授权。
      if (existing.workbench?.assertInstallAllowed !== workbench?.assertInstallAllowed
        || existing.workbench?.assertInstallCurrent !== workbench?.assertInstallCurrent
        || existing.workbench?.signal !== workbench?.signal) return busy()
      if (onProgress) { existing.observers.add(onProgress); if (existing.last) { try { onProgress(existing.last) } catch { /* Observer errors cannot interrupt installation. */ } } }
      return existing.promise
    }
    // 另一份 runtime 若持有同一队列里的任务，无法验证它的授权。检查与入队之间不能再调外部回调：
    // enqueue 同键会直接返回对方的结果，连本次任务里的资格复核也不会执行。
    if (tool === 'claudeDesktop') {
      const { activeKeys, pendingKeys } = queue.snapshot()
      if (activeKeys.includes(installKey(tool)) || pendingKeys.includes(installKey(tool))) return busy()
    }
    const observers = new Set(onProgress ? [onProgress] : [])
    const job = { promise: null as unknown as Promise<ExternalClientRuntimeStatus>, observers, last: null as ExternalClientInstallProgress | null, workbench }
    const report = (phase: ExternalClientInstallProgress['phase'], message: string, percent: number | null = null, flags?: DownloadProgressFlags) => {
      job.last = { tool, phase, message, percent, ...flags }
      for (const observer of observers) { try { observer(job.last) } catch { /* UI failures cannot change an installer outcome. */ } }
    }
    // 句柄在入队之前登记：排在别的安装后面等待时也要能取消（同命令行工具）。重复点击
    // 走上面的 existing，不会再登记第二个把这一个挤掉。
    const cancellation = installCancellations.begin(installKey(tool))
    const signal = workbench?.signal ? AbortSignal.any([cancellation.signal, workbench.signal]) : cancellation.signal
    const download: ClaudeDesktopDownload = workbench
      ? createWorkbenchDownloadGuard(signal, workbench.assertInstallAllowed, workbench.assertInstallCurrent)
      : { signal }
    // 取消是客户自己按的，不是装失败：换成统一的一句，界面认得出来，不弹错误框。
    const cancelled = (error = new InstallCancelledError(`${definitions[tool].name} 安装已取消`)) => {
      report('error', error.message)
      return error
    }
    let started = false
    const launchAhead = launches.get(tool)
    const announceQueued = () => report('queued', `${definitions[tool].name} 已加入安装队列`)
    job.promise = queue.enqueue(installKey(tool), async () => {
      started = true
      if (!job.last) announceQueued()
      try {
        // 点安装之前这一家已经在打开（打开不排这条队）：等它交给系统再动它的文件。只等点安装之前
        // 那一次：之后点的打开反过来在等这次安装（见 launch），两边都等对方就互相等死了。
        await launchAhead?.catch(() => undefined)
        // 排着队时点的取消已经让这一项直接出队了；这里兜底，这时什么都还没动。
        download.signal.throwIfAborted()
        report('checking', `正在检测 ${definitions[tool].name}`)
        // Windows 工作台只接受星芒自己核验的 MSIX，外部安装器不能保证不升级、不启动、不关闭已有应用。
        const scope: InspectionScope = workbench ? { only: tool, requireKnownInstallation: true } : {}
        const [before, winget] = await Promise.all([inspect(scope), workbench ? { executable: null, reason: null } : resolveWinget()])
        download.signal.throwIfAborted()
        const current = status(tool, before, winget)
        // 更新只在 Mac 上有：Windows 上点不到「可更新到 v…」，照旧当安装。
        if (!workbench && current.installed && request?.update && platform === 'darwin') {
          const { unchanged } = await updateOnMac(tool, current, request, report, cancellation)
          report('checking', '正在验证安装结果')
          const after = (await withUpdateOffers([status(tool, await inspect(), winget)]))[0]
          if (!after.installed) throw new Error(after.detectionError || '安装命令已结束，但未检测到客户端，请检查安装器结果后重试检测')
          report('completed', unchanged ? `${definitions[tool].name} 已是最新版本，无需更新`
            : after.version ? `${definitions[tool].name} 已更新到 v${after.version}` : `${definitions[tool].name} 安装完成`, 100)
          return after
        }
        if (current.installed) { report('completed', '客户端已安装，无需重复安装', 100); return current }
        if (current.detectionError) throw new Error(installStateMessage(current.detectionError))
        if (workbench && current.detectionError !== null) throw new Error('无法确认 Claude Desktop 的安装状态，请重新检测')
        if (!current.installSupported) throw new Error(current.installHint || '当前系统不支持一键安装')
        const { beforeDownload, assertCurrent } = download
        if (beforeDownload) await beforeDownload()
        // 下载和 Windows 第一次部署都可能跨越账号或开关变更。资格检查也要等，之后再现查本机，
        // 避免在等待期间客户自己装好的那一份上继续部署。
        const beforeNewInstall = beforeDownload ? async () => {
          let latest: ExternalClientRuntimeStatus
          try {
            await beforeDownload()
            assertCurrent?.()
            latest = status(tool, await inspect(scope), winget)
            assertCurrent?.()
            if (latest.detectionError !== null) throw new Error(installStateMessage(latest.detectionError))
          } catch (error) { throw new WorkbenchInstallStopped({ error }) }
          if (latest.installed) throw new WorkbenchInstallStopped({ installed: latest })
        } : undefined
        const installPackage: typeof addWindowsDesktopAppxPackage | undefined = beforeNewInstall ? async (file, spec, dependencies) => {
          await beforeNewInstall()
          assertCurrent?.()
          cancellation.seal(installSealReason(tool))
          await addWindowsDesktopAppxPackage(file, { ...spec, forbidShutdown: true, beforeElevation: beforeNewInstall }, dependencies)
        } : undefined
        if (platform === 'darwin') await installOnMac(tool, report, download, beforeNewInstall)
        // Windows 上 Claude Desktop 先从星芒自己的存储桶装；装上了就不再走后面那几路。
        const bucketInstalled = platform === 'win32' && tool === 'claudeDesktop'
          && await installClaudeDesktopFromBucketOnWindows(report, cancellation, download, installPackage)
        if (!bucketInstalled) cancellation.throwIfCancelled()
        let officialDownloadNeeded = platform === 'win32' && !bucketInstalled && !winget.executable
        let sourceFailure: unknown
        let recentOutput = ''
        // The resolver binds winget to Microsoft's protected AppInstaller package.
        // Its WindowsApps ACL is deliberately handled by that resolver, as in
        // node-runtime/python-runtime; never substitute a PATH/AppExecutionAlias.
        if (winget.executable && !bucketInstalled) {
          // winget 自己又下载又安装，看不出哪一刻开始动这台电脑；结束它会连同它拉起的安装程序
          // 一起结束（Windows 上取消是结束整个进程树），所以整段都不接受取消。
          cancellation.seal(installSealReason(tool))
          report('downloading', `正在下载并安装 ${definitions[tool].name}`, null, { cancellable: false })
          try {
            await execute(buildExternalClientWingetInstall(tool, winget.executable), {
              env: environment(), trustedOnly: false, windowsHide: true,
              timeoutMs: 15 * 60_000, maxOutputBytes: 2 * 1024 * 1024, acceptedExitCodes: [0],
              onOutput: (event) => {
                const combined = recentOutput + cleanCommandOutput(event.text)
                if (/installing|starting package install|正在安装|开始.*安装/i.test(combined)) report('installing', `正在安装 ${definitions[tool].name}`)
                recentOutput = combined.slice(-2048)
              },
            })
          } catch (error) {
            // Claude 官网的离线安装包是 MSIX：Windows 的应用部署要么整个装上、要么什么都不留，
            // 前一路装到一半也不会和它打架，所以除了客户自己取消，怎么没装上都换它接着装。
            if (wingetCancelled(error)) throw new InstallCancelledError(wingetFailureMessage(error))
            if (tool !== 'claudeDesktop') throw installationError(wingetFailureMessage(error), error)
            sourceFailure = error
            // 换星芒自己下官方安装包的那一路：下载时又能取消了。
            cancellation.unseal()
            const recheck = status(tool, await inspect(), winget)
            if (recheck.detectionError) throw installationError(installStateMessage(recheck.detectionError), error)
            officialDownloadNeeded = !recheck.installed
          }
        }
        if (officialDownloadNeeded) cancellation.throwIfCancelled()
        // 只有 Claude Desktop 有星芒自己下官方安装包的这一路；别家没有 winget 时上面就停在「去官网下载」。
        if (officialDownloadNeeded && tool === 'claudeDesktop') {
          // 桶失败时，客户可能已切号或自己装好。换到官网之前连本机状态一起现查。
          if (options.bucketDownloads && beforeNewInstall) await beforeNewInstall()
          assertCurrent?.()
          // winget 和存储桶的安装都可能退回下载。首报 0% 就会覆盖上一条进度，换路前先记住。
          const afterInstall = sourceFailure !== undefined || job.last?.phase === 'installing'
          await installClaudeDesktopOnWindows(sourceFailure, (phase, message, percent) => {
            const flags: DownloadProgressFlags = { cancellable: true }
            if (afterInstall && percent !== null) flags.switchedToOfficial = true
            report(phase, message, percent, phase === 'downloading' ? flags : undefined)
          }, cancellation, download, installPackage)
        }
        report('checking', '正在验证安装结果')
        const after = status(tool, await inspect(scope), winget)
        if (!after.installed) throw new Error(after.detectionError || '安装命令已结束，但未检测到客户端，请检查安装器结果后重试检测')
        report('completed', `${definitions[tool].name} 安装完成`, 100)
        return after
      } catch (error) {
        if (cancellation.cancelled) throw cancelled()
        if (isInstallCancelledError(error)) throw cancelled(error instanceof InstallCancelledError ? error : undefined)
        if (download.signal.aborted) error = download.signal.reason
        if (error instanceof WorkbenchInstallStopped) {
          if ('installed' in error.outcome) {
            report('completed', '客户端已安装，无需重复安装', 100)
            return error.outcome.installed
          }
          error = error.outcome.error
        }
        report('error', errorText(error))
        throw error
      }
    }, {
      signal: download.signal,
      // 同一时刻只能有一个系统安装程序在跑：排在别的安装后面时卡片写「排队中」。轮到了任务第一句就是
      //「正在检测」，不用另外换回来。
      waitNotice: { waiting: () => {
        announceQueued()
        report('queued', installationQueueWaitingMessage)
      } },
    })
      // 排着队时点的取消让这一项直接出队，不用等前面那项装完。上面的任务没跑过，
      // 取消的那句在这里补上。
      .catch((error: unknown) => { throw started || !cancellation.cancelled ? error : cancelled() })
      .finally(() => cancellation.release())
    jobs.set(tool, job)
    void job.promise.then(() => { jobs.delete(tool) }, () => { jobs.delete(tool) })
    // 装成、装失败都作废：失败的安装器也可能已经留下了一半的文件。
    void job.promise.then(invalidateScan, invalidateScan)
    return job.promise
  }
  function cancelInstall(tool: ExternalToolId): InstallCancellationOutcome {
    return installCancellations.cancel(installKey(tool))
  }
  async function openVerifiedClient(client: LocatedClient): Promise<void> {
    if (platform === 'win32') {
      const machinePaths = resolveMachinePaths()
      const executable = options.resolveExplorerExecutable?.() ?? resolveWindowsExplorerExecutable({ platform, machinePaths })
      // Reuse the project's Explorer broker boundary for user-installed apps.
      // A signed Electron exe alone does not make writable sibling DLLs safe
      // for an elevated spawn; Explorer delegates to the interactive shell.
      // Not hidden: Explorer would pass that on to the program the customer asked for (system-shell.ts).
      await launchProcess({ executable, argv: [client.applicationId ? `shell:AppsFolder\\${client.applicationId}` : client.path], cwd: machinePaths.systemRoot, env: environment(), windowsHide: false })
    } else if (platform === 'darwin') {
      // platform/entry.ts 已经在最早的入口拦下 Mac 上的管理员身份（D18），这里只是兜底，说同一句话。
      if (runningAsRoot()) throw new Error(linuxLaunchRefusalNotice('root').message)
      await execute({ executable: '/usr/bin/open', argv: ['-a', client.path] }, { env: environment(), trustedOnly: false, timeoutMs: 15_000, maxOutputBytes: maximumProbeBytes })
    } else throw new Error('当前系统不支持启动此桌面客户端')
  }

  function launch(tool: ExternalToolId): Promise<ExternalClientLaunchResult> {
    if (!isExternalToolId(tool)) return Promise.reject(new Error('未知客户端'))
    const existing = launches.get(tool)
    if (existing) return existing
    const requestedAt = now()
    // 不排安装队列（I11 的登记例外），只等这一家自己正在装的那一次。打开它读的是它自己的安装位置和
    // 签名，命令行工具、运行环境、别家客户端装到一半都碰不到（开机那轮盘点本来也不排队）；以前排在
    // 它们后面，装着 Claude Code 点 Claude Desktop 要干等十几分钟，首页别的「打开」也跟着灰掉。
    const ownInstall = jobs.get(tool)?.promise.then(() => undefined, () => undefined) ?? Promise.resolve()
    const launched = ownInstall.then(async () => {
      const startedAt = now()
      // 只看要打开的这一个：没点的那几家跟这次打开无关，不该让人多等它们的检测和签名核对。
      // Windows 上验过并且通过、文件和版本都没变的不再现验（已知68，理由见 windowsExternalClientInventoryScript 上面）。
      const inspection = await inspect({ only: tool, reuseVerifiedSignatures: platform === 'win32', firstCopy: true })
      const inspectedAt = now()
      const client = inspection.clients.find((item) => item.tool === tool)
      if (!client) throw new Error(inspection.errors[tool] || '尚未检测到客户端，请先安装并重新检测')
      let prepareMs: number | undefined
      let result: ExternalClientLaunchResult = {}
      if ((platform === 'win32' || platform === 'darwin') && tool === 'claudeDesktop' && options.prepareClaudeDesktopLaunch) {
        // 它要的 Claude Code 程序国内从官网下不动：先替它放好（Windows 从 npm 镜像，Mac 从星芒的下载站）。放不成照常打开。
        const preparing = now()
        const outcome = await options.prepareClaudeDesktopLaunch({
          path: client.path, running: client.running, isRunning: () => stillRunning(tool, client.path),
        }).catch(() => undefined)
        prepareMs = now() - preparing
        result = buildExternalClientLaunchResult(outcome)
      }
      await openVerifiedClient(client)
      try { options.onLaunchTiming?.({ tool, queueWaitMs: startedAt - requestedAt, inventoryMs: inspectedAt - startedAt, launchMs: now() - inspectedAt, ...(prepareMs === undefined ? {} : { prepareMs }), ...inspection.timings }) }
      catch { /* 客户端已经交出去了：用时记不下也不能让这次打开报失败，不然客户再点一次就开出第二个窗口。 */ }
      try { options.onLaunched?.(tool, client.path) }
      catch { /* 同上：已经交出去了。 */ }
      return result
    })
    launches.set(tool, launched)
    const settle = () => {
      if (launches.get(tool) === launched) launches.delete(tool)
      // 打开之后「正在运行」就变了，下一次检测得重新盘点。
      invalidateScan()
    }
    void launched.then(settle, settle)
    return launched
  }
  /**
   * 上一轮盘点认出来的那个客户端这会儿还开着没有：true / false；看不出来（检测失败、平台不支持）= null。
   * 只比路径，不重新认人：认人那一步在真要改配置之前的整轮盘点里照旧做（followExternalClientRoute）。
   */
  async function stillRunning(tool: ExternalToolId, clientPath: string): Promise<boolean | null> {
    try {
      if (platform === 'win32') {
        const result = await execute({ executable: options.resolvePowerShellExecutable?.() ?? resolveWindowsPowerShellExecutable({ platform, machinePaths: resolveMachinePaths() }), argv: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodeWindowsPowerShellCommand(windowsExternalClientProcessScript(tool))] }, systemOptions())
        const paths = JSON.parse(cleanCommandOutput(result.stdout).trim() || '[]') as unknown
        if (!Array.isArray(paths)) return null
        const expected = path.win32.normalize(clientPath).toLowerCase()
        return paths.some((entry) => typeof entry === 'string' && path.win32.normalize(entry).toLowerCase() === expected)
      }
      if (platform === 'darwin') {
        const processes = await execute({ executable: '/bin/ps', argv: ['-axo', 'comm='] }, { ...systemOptions(), trustedOnly: false })
        return processes.stdout.split(/\r?\n/).some((line) => line.trim().startsWith(`${clientPath}/Contents/MacOS/`))
      }
      return null
    } catch {
      return null
    }
  }

  async function locateDeepSeekDesktop(): Promise<LocatedClient | null> {
    const { clients, errors } = await inspect({ only: 'deepseekDesktop', firstCopy: true, requireKnownInstallation: true })
    const client = clients.find(item => item.tool === 'deepseekDesktop')
    if (client) return client
    if (errors.deepseekDesktop) {
      throw new Error(errors.deepseekDesktop === signatureMismatchMessage
        ? 'DeepSeek 桌面端签名核对未通过，请从官网重新安装。'
        : '未能确认 DeepSeek 桌面端的安装信息，请重新检测。')
    }
    return null
  }

  const deepSeekDesktop = {
    // 只给主进程检测和装卸前后核对，不把安装位置交给界面。
    locate: locateDeepSeekDesktop,
    async launch(isCurrent: () => boolean) {
      // Never hand a path from a previous display scan to Explorer or LaunchServices.
      const client = await locateDeepSeekDesktop()
      if (!client) throw new Error('未找到 DeepSeek 桌面端，请安装后重新检测。')
      if (!isCurrent()) throw new Error('账号已更换，请重新打开。')
      try {
        await openVerifiedClient(client)
      } catch {
        throw new Error(platform === 'win32'
          ? 'Windows 未能打开 DeepSeek 桌面端，请在开始菜单中确认它能否打开。'
          : 'macOS 未能打开 DeepSeek 桌面端，请在「应用程序」中确认它能否打开。')
      }
    },
  }
  return { external: { scan, scanOne, install, cancelInstall, launch, stillRunning }, deepSeekDesktop }
}
