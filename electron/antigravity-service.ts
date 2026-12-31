// Antigravity 这一簇（命令行 agy 和桌面端）：检测装没装、一键装、把网关设置写给它、带着设置打开。
// 方案和实测事实见 docs/module-map/main-cli-clients.md 里 antigravity-* 那几条。
//
// 它不是第五个命令行工具（ProviderId）：那样登录时每次都会替它签密钥，安装也是按 npm 写的。这里单独一簇，
// 密钥按需签：只在客户点安装、打开时由调用方（IPC 那一层，手里有账号）交来一把，这里不碰账号。
//
// 和别的簇一样只 import 类型以外的底层模块，不 import 别的簇的值；要用别的簇的东西（终端的环境）由门面传进来。
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  assertNoReparseComponents, assertSafeDataFile, ensureSafeDataDirectory, localPathPresentSync,
  readSafeUtf8File, removeSafeDataFile, writeAtomicSafeUtf8File,
} from './safe-local-data'
import type { WorkbenchToolConfiguration, WorkbenchToolInstallation, WorkbenchToolState } from './workbench-tool-state'
import type { AntigravityManagedKey } from './account-cli-provisioner'
import type { AccountSourceTarget } from './account-source-switch'
import { staleAccountMessage, type QueuedAccountWork } from './account-work-gate'
import {
  inspectAntigravityCliInstallation,
  installAntigravityCli,
  resolveAntigravityCliInstallTarget,
  type AntigravityCliInstallTarget,
  type AntigravityNewInstallChecks,
} from './antigravity-cli-installer'
import { verifyDarwinAntigravityCli, type AntigravityCliDarwinProcess } from './antigravity-cli-macos'
import { resolveAntigravityCliPlatform } from './antigravity-cli-release'
import {
  antigravityConfigFollowValues,
  antigravityConfigGatewayValues,
  buildAntigravityConfigBlocks,
  clearAntigravityConfigFile,
  isExternalAntigravityConfig,
  readAntigravityConfigBlocks,
  readAntigravityConfigFile,
  readAntigravityGatewayBackup,
  removeAntigravityGatewayBackup,
  restoreAntigravityConfigBlocks,
  sameJsonValue,
  writeAntigravityConfigFile,
  writeAntigravityGatewayBackup,
  type AntigravityConfigBlocks,
  type AntigravityConfigFollow,
} from './antigravity-config-file'
import type { InstallationQueueEntryOptions } from './installation-queue'
import {
  buildAntigravityDesktopDebugArguments,
  pickAntigravityDebugPort,
  isAntigravityDebugPortOpen,
  resolveMacAntigravityDebugPortListeners,
  resolveWindowsAntigravityDebugPortListeners,
  watchAntigravityDesktopChinese,
  type AntigravityDebugPortListener,
  type AntigravityDesktopChineseWatch,
} from './antigravity-desktop-cdp'
import { buildAntigravityChineseDictionary, buildAntigravityChineseInjection, readBundledAntigravityChinesePack } from './antigravity-desktop-chinese'
import { resolveAntigravityDesktopPlatform } from './antigravity-desktop-release'
import {
  inspectAntigravityDesktopWindowsInstallation,
  installAntigravityDesktopWindows,
  resolveAntigravityDesktopWindowsExecutable,
} from './antigravity-desktop-windows'
import {
  antigravityGatewayVariableNames,
  buildAntigravityGatewayEnvironment,
  normalizeAntigravityGatewayUrl,
  type AntigravityEnvironmentClearOutcome,
  type AntigravityEnvironmentValues,
  type AntigravityEnvironmentWriteOutcome,
  type AntigravityGatewayEnvironment,
} from './antigravity-gateway'
import { clearMacosAntigravityEnvironment, ensureMacosAntigravityShellProfile, readMacosAntigravityEnvironment } from './antigravity-macos-environment'
import {
  announceWindowsAntigravityEnvironment,
  clearWindowsAntigravityEnvironment,
  hasWindowsAntigravityEnvironment,
  readWindowsAntigravityEnvironment,
  windowsAntigravityClearOrder,
} from './antigravity-windows-environment'
import { raceAbort } from './bounded-response'
import { CommandRunnerError, commandEnvironment, runCommand, trustedCommandEnvironment, windowsSystemExecutable, type CommandResult, type CommandSpec } from './command-runner'
import { installedPackageSite } from './installed-package-site'
import { darwinDeepVerificationTimeoutMs, darwinDeveloperIdVerificationArgv } from './macos-code-signing'
import { installMacosDesktopApp } from './macos-desktop-app-installer'
import { accountSiteFor, type PackageSite } from './package-site'
import { buildPowerShellJsonOutputStatements, powerShellUtf8OutputStatement } from './powershell-constrained-language'
import { buildPowerShellModuleImportStatement } from './powershell-module-imports'
import { relayEndpointForUrl, relayRouteSiteIds, relaySiteEndpointIdForBaseUrl, type RelayEndpointId, type RelayRouteSiteId } from './relay-sites'
import { verifyOfficialNativeCliFile } from './trusted-native-cli'
import { encodeWindowsPowerShellCommand, launchCliPowerShell, powerShellLiteral, resolveWindowsPowerShellExecutable, type WindowsCliExecutionMode, type WindowsCliLaunchRequest } from './windows-elevation'
import { assertWorkspaceDirectory } from './workspace-access'
import { launchMacosTerminal, type MacosTerminalLaunchPlan } from './macos-platform'

export type AntigravityTarget = 'cli' | 'desktop'

export interface AntigravityStatus {
  /** 这台电脑能不能用：Windows、Mac 的 x64 和 arm64（Linux 先不做）。 */
  supported: boolean
  cliInstalled: boolean
  desktopInstalled: boolean
  /**
   * Antigravity 设置文件里的网关设置齐全，地址是当前账号此刻这条线路的 Gemini 地址，密钥是这台电脑上缓存的当前账号那一把。
   * 只看本机，不问服务端：密钥还能不能用、型号菜单是不是最新，每次打开时都会重新签、重新写一遍。
   */
  configured: boolean
  /** 1.0 只标本机确实为本站别的账号缓存过的配置。来源不明、另一站、自填的都不猜。 */
  usesAnotherAccount?: true
  /** 1.0 已有本站设置但归属核不准，或设置无法读取。不能当成首次打开。 */
  accountUnverified?: true
  /**
   * 客户在首页选了「Google 账号」（切回官方账号）：星芒撤掉了自己写的设置，打开时不签密钥、不写设置，
   * Antigravity 用客户自己的 Google 账号登录。命令行和桌面端读的是同一份设置，所以两张卡一起算。缺省 = 用当前账号。
   */
  official?: true
  /**
   * 选了官方账号，可 Antigravity 还连着别处：客户自己的或另一个站点的网关，也可能是读不出来、没法确认。
   * 这时不带 official，界面不能把它写成 Google 账号。
   */
  external?: true
}

// Keep the launch consent bound to this observation only. Neither a serialized
// status nor a shallow copy may carry a reusable credential fingerprint.
const launchFingerprints = new WeakMap<AntigravityStatus, string>()

export function antigravityLaunchFingerprint(status: AntigravityStatus): string | undefined {
  return launchFingerprints.get(status)
}

/** 首页 Antigravity 卡上「切回官方账号 / 改用当前账号」的结果：两张卡的新状态和直接上屏的一句话。 */
export interface AntigravitySourceSwitchResult {
  status: AntigravityStatus
  message: string
}

export interface AntigravityProgress {
  target: AntigravityTarget
  /** queued：排在别的安装后面；preparing：排过队、刚轮到，还没开始下载。 */
  phase: 'queued' | 'preparing' | 'downloading' | 'verifying' | 'installing' | 'configuring'
  percent: number | null
}

export interface AntigravityInstallResult {
  status: AntigravityStatus
  /** 装好了、设置没写成时的那句话（多半是「服务暂时不可用」）。写成了就没有这一项。 */
  configureError?: string
}

/**
 * 打开桌面端的结果。closeFirst：它已经开着，而开着的那一份拿的不是这次写下的设置；它只认启动时带的设置、
 * 又只许开一个（再起一个 0.3 秒就退出），所以这时不打开，由界面请客户先关掉它。
 */
export interface AntigravityDesktopLaunchResult {
  opened: boolean
  closeFirst?: true
}

/** 调用方交来的取密钥那一步：只在要写设置时才调，签不到时抛它自己那句（AntigravityServiceUnavailableError）。 */
export type AntigravityKeyResolver = () => Promise<AntigravityManagedKey>

/** 什么时候回头看一眼 Antigravity 的设置跟没跟上：换了账号（含开机恢复登录），或者这个站换了线路。 */
export type AntigravityFollowReason = 'account-changed' | 'route-changed'

/** 设置里的地址是哪个站的哪条线路（日志里只记这两样，不记地址）。 */
export interface AntigravityGatewayLine {
  site: RelayRouteSiteId
  line: RelayEndpointId
}

/**
 * 回头看那一眼要做什么：
 * - keep：不动。不是星芒写的（not-managed）、已经是当前账号当前线路的（current）、只差线路但线路还没定下来
 *   （route-unsettled）、看不出当前账号的密钥又不在同一个站（unknown-account）。
 * - move-route：密钥就是当前账号那把，只是地址在同一个站的另一条线路上：密钥和菜单原样，只换地址，不联网。
 * - switch-account：同站换了账号，照点「打开」那样按当前账号取一把重写。
 */
export type AntigravityFollowPlan =
  | { action: 'keep', reason: 'not-managed' | 'current' | 'route-unsettled' | 'unknown-account' }
  | { action: 'move-route', environment: AntigravityGatewayEnvironment, from: AntigravityGatewayLine, to: AntigravityGatewayLine }
  | { action: 'switch-account', from: AntigravityGatewayLine, to: AntigravityGatewayLine }

/** 写一次设置时的讲究，缺省是旧行为（不另外核账号）。 */
export interface AntigravityEnvironmentWriteOptions {
  /** 轮到这一笔、动手之前调，抛错就不写。 */
  assertBeforeWrite?: () => void
  /** 后台等账号、等排队期间，客户可能已换掉或停用原来的网关，或给两项加了字段。 */
  follow?: AntigravityConfigFollow
  /** 自动配置在取密钥前看到的两项，排到写入时仍需一致。 */
  previous?: AntigravityConfigBlocks
  /** 仍在写入队列中时核实显式切换的结果，失败时按原样撤回这一笔。 */
  verifySwitch?: (environment: AntigravityGatewayEnvironment, outcome: AntigravityEnvironmentWriteOutcome) => Promise<void>
}

export class AntigravityElevatedSessionError extends Error {
  constructor() {
    super('星芒正以管理员身份运行，无法安装、设置或打开 Antigravity。请以普通方式重新打开星芒。')
    this.name = 'AntigravityElevatedSessionError'
  }
}

export interface AntigravityDetachedLaunchPlan extends CommandSpec {
  cwd?: string
  env: NodeJS.ProcessEnv
  windowsHide: boolean
}

export interface AntigravityServiceLog {
  (level: 'info' | 'warn', event: string, message: string, detail?: Record<string, unknown>): void
}

export interface AntigravityServiceDependencies {
  platform: NodeJS.Platform
  /** 测试可指定安装包。启动时即使尚未恢复账号，也只认包里写的站。 */
  packageSite?: PackageSite
  architecture: NodeJS.Architecture
  env: NodeJS.ProcessEnv
  userHome: string
  /** Windows 上记下尚未确认桌面端已读到的设置改写时间。缺省只在内存里记。 */
  managerDataDirectory?: string
  executionMode: WindowsCliExecutionMode
  /**
   * 安装队列（I11）：同 key 复用同一次，双击不会装两遍；signal 中止时还在排队的直接出队；
   * 没能马上开始时通过 waitNotice 告诉卡片在排队。
   */
  enqueue<T>(key: string, task: () => Promise<T>, options?: InstallationQueueEntryOptions): Promise<T>
  /** 写设置排成一队：安装后写的那次和打开前写的那次不会同时改同一份文件。 */
  serializeSettingsWrite<T>(operation: () => Promise<T>): Promise<T>
  /** 当前账号站点、此刻这条线路上 Gemini 那一项的地址；每次写设置时读一次，整次只用这一个。 */
  gatewayBaseUrl(): string
  /**
   * 「自动」线路这会儿定下来没有（历史账号开机还没查出结论时先走线路1，没定下来）。没定下来不替它挪线路，
   * 同命令行工具的配置（relayRouting.selection）。缺省 = 定下来了。
   */
  gatewayRouteSettled?(): boolean
  /** 现在登录的是哪个账号（站点加用户，同外部客户端的归属），没登录 null。跟到一半换了账号就不写。缺省 = 不跟。 */
  accountOwner?(): string | null
  /**
   * 当前账号在这台电脑上缓存的 Gemini 那几把（Antigravity 用的就是它，和下线的 Gemini CLI 同一格），没登录、
   * 没签过交空的。首页「当前账号」和换账号后跟不跟都靠它比；明文只在主进程里比（I3）。缺省 = 只比地址（旧行为）。
   */
  cachedAccountKeys?(): Promise<readonly string[]>
  /** 1.0 仅在客户确认后才换掉原账号。经典界面维持原有的登录同步。 */
  preserveAccount?: boolean
  cachedOtherAccountKeys?(): Promise<readonly string[]>
  /**
   * 换账号、换线路以后替它跟上了：叫一声，界面只重读 Antigravity 两张卡（main.ts 发 antigravity:settings-followed）。
   * 不借线路那一声：那一声还会让界面把三个外部客户端重新检测一遍（复查 A 第 2 轮第 2 条）。
   */
  onFollowed?(): void
  /**
   * 客户选的是哪个账号（AppSettings.antigravityOfficial）：official 时不签密钥、不写设置，跟账号、跟线路也不跟。
   * 每次用时现读，别处改了这里马上看得到。缺省 = 当前账号（旧行为）。
   */
  accountSource?(): AccountSourceTarget
  /** 记下客户选的那一个。缺省 = 这个版本不给切（switchSource 报错）。 */
  saveAccountSource?(source: AccountSourceTarget): Promise<void>
  /** 打开命令行时交给终端的环境（Windows 上用；Mac 的终端读登录 shell 的启动文件）。 */
  terminalEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv
  fetch: typeof fetch
  log?: AntigravityServiceLog
  /** 只包谷歌那一路（加速线路）；存储桶那一路国内直连，不包。 */
  withVendorDownloadRoute?<T>(operation: () => Promise<T>): Promise<T>
  runCommand?: typeof runCommand
  installCli?: typeof installAntigravityCli
  installDesktopWindows?: typeof installAntigravityDesktopWindows
  installDesktopMac?: typeof installMacosDesktopApp
  /** 只给测试换掉：读、写、撤 Antigravity 自己的设置文件（antigravity-config-file.ts）。 */
  readSettingsFile?: typeof readAntigravityConfigFile
  writeSettingsFile?: typeof writeAntigravityConfigFile
  clearSettingsFile?: typeof clearAntigravityConfigFile
  /**
   * 客户自己接的别家网关换成星芒的之前，原来那两项存在哪（星芒自己的数据文件夹里，yoyo 12-15「外部网关备份」）。
   * 缺省 = 不存，换掉就没了（旧行为）。
   */
  externalGatewayBackupPath?: string
  /** 只给测试换掉：读设置文件里原样的那两项、放回去，读、存、删那份备份。 */
  readSettingsBlocks?: typeof readAntigravityConfigBlocks
  restoreSettingsBlocks?: typeof restoreAntigravityConfigBlocks
  readGatewayBackup?: typeof readAntigravityGatewayBackup
  writeGatewayBackup?: typeof writeAntigravityGatewayBackup
  removeGatewayBackup?: typeof removeAntigravityGatewayBackup
  /** 只给测试换掉：以前的版本写在 Windows 用户环境变量里的那份，问在不在、读、撤，撤的通知没发完时补发。 */
  hasWindowsEnvironment?: typeof hasWindowsAntigravityEnvironment
  readWindowsEnvironment?: typeof readWindowsAntigravityEnvironment
  clearWindowsEnvironment?: typeof clearWindowsAntigravityEnvironment
  announceWindowsEnvironment?: typeof announceWindowsAntigravityEnvironment
  /** 只给测试换掉：以前的版本写在 Mac 终端启动文件读的 gateway.sh 里的那份，读、撤。 */
  readMacosEnvironment?: typeof readMacosAntigravityEnvironment
  clearMacosEnvironment?: typeof clearMacosAntigravityEnvironment
  /** 只给测试换掉：Mac 终端启动文件里让 agy 能直接敲的那一段。 */
  ensureMacosShellProfile?: typeof ensureMacosAntigravityShellProfile
  verifyWindowsCli?(executablePath: string): Promise<unknown>
  verifyMacosCli?(executablePath: string, architecture: 'x64' | 'arm64', runProcess: (plan: AntigravityCliDarwinProcess) => Promise<CommandResult>): Promise<void>
  launchWindowsTerminal?(request: WindowsCliLaunchRequest): Promise<void>
  launchMacosTerminal?(plan: MacosTerminalLaunchPlan): Promise<void>
  /** 起一个和星芒脱开的进程，答回它的进程号（Mac 上靠它认出开着的那一份是不是星芒带着设置起的）。 */
  launchProcess?(plan: AntigravityDetachedLaunchPlan, onExit: () => void): Promise<number | null>
  /**
   * 随包的中文词表（antigravity-desktop-chinese.ts）。给了它，从星芒打开桌面端时带一个只在本机的调试口，
   * 起来以后把界面换成中文（yoyo 11-26「反重力调试口同意」「反重力默认中文」，深度；Windows 12-04「反重力Windows中文」）。
   * 缺省 = 不开口、照旧英文。
   */
  desktopChinesePackPath?: string
  /** 只给测试换掉：挑调试口。 */
  pickDebugPort?(): Promise<number>
  /** 只给测试换掉：核对调试口、送换字脚本那一套。 */
  watchDesktopChinese?: typeof watchAntigravityDesktopChinese
  /** 只给测试换掉：系统目录里 netstat.exe 的绝对路径（I14，由固定解析器给出）。 */
  resolveNetstatExecutable?(): string
  /** 只给测试换掉：Windows 上每轮先问调试口有没有人在听，有了才跑 netstat。 */
  isDebugPortOpen?(port: number): Promise<boolean>
  resolvePowerShellExecutable?(): string
  /** 只给测试换掉：客户选的文件夹在不在、进不进得去。 */
  assertWorkspace?(workspace: string): void
  /** 只给测试换掉：本机一个文件是不是普通文件（不跟随链接）。 */
  isPlainFile?(filePath: string): boolean
  /** 只给测试换掉：本机一个目录是不是普通目录（不跟随链接）。 */
  isPlainDirectory?(directoryPath: string): boolean
  /** 系统的「应用程序」目录；只给测试换成临时目录。 */
  systemApplicationsDirectory?: string
  /** 只给测试换掉：现在的时间（毫秒），跟 Windows 上开着的那一份是什么时候起的比。 */
  now?(): number
}

/** Antigravity 桌面端在 Mac 上的身份：谷歌的 Developer ID 团队和 bundle id（11-23 两种芯片实测）。 */
export const antigravityDesktopMacTeamIdentifier = 'EQHXZ8M8AV'
export const antigravityDesktopMacBundleIdentifier = 'com.google.antigravity'

const desktopNotInstalledMessage = '未检测到 Antigravity，请先安装'
const cliNotInstalledMessage = '未检测到 Antigravity 命令行，请先安装'
const unsupportedMessage = '当前电脑的系统或处理器不支持 Antigravity'
const desktopNotOfficialMessage = '已安装的 Antigravity 不是 Google 官方签名版本，星芒不会打开它'
const cliNotOfficialMessage = '已安装的 Antigravity 命令行不是 Google 官方签名版本，星芒不会打开它'
// 两句同 Claude Desktop 卡上的切换（external-client-route-service.ts），只换了工具名和账号名。
const switchedToOfficialMessage = '已切回官方账号。下次打开 Antigravity 时请使用您自己的 Google 账号登录；如 Antigravity 正在运行，请完全退出后重新打开。'
// 设置里是客户自己的或另一个站点的网关，星芒不动它，Antigravity 就还照它连。不能说成已经换到 Google 账号。
const externalInUseMessage = 'Antigravity 仍在使用外部配置，星芒未做改动。如需使用 Google 账号，请先移除该配置，再完全退出并重新打开 Antigravity。'
const switchedToAccountMessage = '已改用当前账号。如 Antigravity 正在运行，请完全退出后重新打开以生效。'
// 切回官方账号时把客户原来接的别家网关放回去了（yoyo 12-15「外部网关备份」）：Antigravity 这时用的是那个网关，
// 不是 Google 账号，所以不说上面那句。
const restoredExternalMessage = '已恢复 Antigravity 原来的外部配置。请完全退出命令行和桌面端后从系统重新打开。'
// 切回官方账号的那一下和一次还没写完的写设置撞上了（打开、装好、后台跟各自签密钥要几秒）：客户刚选的算数，那一笔不写。
const officialSelectedMessage = '已切回官方账号，本次未修改 Antigravity 的设置'
const switchUnavailableMessage = '当前版本不支持切换 Antigravity 的账号'
const changedSettingsMessage = 'Antigravity 的设置已变化，请重新检测后再试。'
const unverifiedAccountMessage = '未能确认 Antigravity 原来使用的账号，请重新检测后再打开。'
const unverifiedSwitchMessage = '未能确认 Antigravity 已改用当前账号，请重新检测后再试。'
// 官方账号时打开的那一份不带设置；拿它当「设置指纹」，跟星芒带着设置起的那一份区分开（不是 sha256 的样子，撞不上）。
const officialFingerprint = 'official'
const probeTimeoutMs = 15_000
const maximumProbeBytes = 256 * 1024

/** 安装队列里这一项的名字。前缀不是 cli:launch:，退出拦截按安装算它（quit-blocking-tasks.ts）。 */
export function antigravityInstallQueueKey(target: AntigravityTarget): string {
  return `antigravity:install:${target}`
}

/** 打开命令行的排队名：同一文件夹的两次点击合成一次，前缀照旧 cli:launch:，退出拦截不当它是安装。 */
export function antigravityCliLaunchQueueKey(workspace: string, platform: NodeJS.Platform): string {
  const resolved = platform === 'win32' ? path.win32.resolve(workspace).toLowerCase() : path.posix.resolve(workspace)
  return `cli:launch:antigravity:${resolved}`
}

export const antigravityDesktopLaunchQueueKey = 'antigravity:launch:desktop'

/** 这台电脑能不能用：命令行和桌面端支持的平台一样（Windows、Mac 的 x64 和 arm64）。 */
export function isAntigravitySupported(platform: NodeJS.Platform, architecture: NodeJS.Architecture): boolean {
  return resolveAntigravityCliPlatform(platform, architecture) !== null
    && resolveAntigravityDesktopPlatform(platform, architecture) !== null
}

/**
 * 读回来的设置是不是星芒为当前站点、当前线路写的那一份：四个都在、不空，地址就是这条线路的 Gemini 地址，
 * 接口是 genai。地址收不成 Antigravity 要的样子（站点表里没有它）也算不是。菜单不比。
 * accountKeys 给了就连密钥一起比：得是当前账号缓存的那几把之一（同一个站换了账号，地址一样、密钥不一样）；
 * 没给只比地址和接口（旧行为）。
 */
export function isAntigravityEnvironmentCurrent(values: AntigravityEnvironmentValues, gatewayBaseUrl: string, accountKeys?: readonly string[]): boolean {
  for (const name of antigravityGatewayVariableNames) {
    if (!values[name]?.trim()) return false
  }
  let expected: string
  try {
    expected = normalizeAntigravityGatewayUrl(gatewayBaseUrl)
  } catch {
    return false
  }
  if (values.AGY_LLM_GATEWAY_URL !== expected || values.AGY_LLM_GATEWAY_WIRE_PROTOCOL !== 'genai') return false
  return accountKeys === undefined || accountKeys.includes(values.AGY_LLM_GATEWAY_API_KEY ?? '')
}

/**
 * 辨认站点和线路：四个都在、接口是 genai，地址是某个站 Gemini 那一项登记过的地址（退役的别名也认）。
 * 这里只认地址。判断本安装包能不能接管这份设置还要由 isManagedSettings 核对站点。
 */
export function antigravityEnvironmentLine(values: AntigravityEnvironmentValues): AntigravityGatewayLine | null {
  for (const name of antigravityGatewayVariableNames) {
    if (!values[name]?.trim()) return null
  }
  if (values.AGY_LLM_GATEWAY_WIRE_PROTOCOL !== 'genai') return null
  const url = values.AGY_LLM_GATEWAY_URL ?? ''
  for (const site of relayRouteSiteIds) {
    const line = relaySiteEndpointIdForBaseUrl(site, 'gemini', url)
    if (line) return { site, line }
  }
  return null
}

/**
 * 换了账号、换了线路以后，Antigravity 那份设置要怎么跟（复查 A 第 1 轮第 3 条）。只看本机：
 * accountKeys 是当前账号缓存的 Gemini 那几把；undefined 是看不出（没接上账号缓存），这时只挪同一个站的线路。
 * routeSettled 为假（线路还没定下来）时不挪线路，换账号照样换：那一步写的就是点「打开」会写的那一份。
 */
export function planAntigravityFollow(values: AntigravityEnvironmentValues, input: {
  gatewayBaseUrl: string
  routeSettled: boolean
  accountKeys: readonly string[] | undefined
}): AntigravityFollowPlan {
  const from = antigravityEnvironmentLine(values)
  if (!from) return { action: 'keep', reason: 'not-managed' }
  let expected: string
  try {
    expected = normalizeAntigravityGatewayUrl(input.gatewayBaseUrl)
  } catch {
    return { action: 'keep', reason: 'not-managed' }
  }
  const to = antigravityEnvironmentLine({ ...values, AGY_LLM_GATEWAY_URL: expected })
  const key = values.AGY_LLM_GATEWAY_API_KEY ?? ''
  const accountKey = input.accountKeys === undefined ? null : input.accountKeys.includes(key)
  if (!to || to.site !== from.site) return { action: 'keep', reason: accountKey === null ? 'unknown-account' : 'not-managed' }
  if (accountKey === false) return { action: 'switch-account', from, to }
  if (values.AGY_LLM_GATEWAY_URL === expected) return { action: 'keep', reason: 'current' }
  if (!input.routeSettled) return { action: 'keep', reason: 'route-unsettled' }
  try {
    const environment = buildAntigravityGatewayEnvironment({ baseUrl: expected, apiKey: key, models: (values.AGY_LLM_GATEWAY_MODELS ?? '').split(',') })
    return { action: 'move-route', environment, from, to }
  } catch {
    // 菜单被改坏了、一个型号都不剩：原样搬不过去，照点「打开」那样重取一份。
    return { action: 'switch-account', from, to }
  }
}

/**
 * 交给子进程的环境：先去掉同名的旧值（Windows 上名字不分大小写，`agy_llm_gateway_url` 和大写是同一个），
 * 再放这次写下的四个，免得同一个变量交下去两份、子进程拿到哪一份全看运气。
 */
export function withAntigravityEnvironment(env: NodeJS.ProcessEnv, environment: AntigravityGatewayEnvironment): NodeJS.ProcessEnv {
  return { ...withoutAntigravityEnvironment(env), ...environment }
}

function withoutAntigravityEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const names = new Set<string>(antigravityGatewayVariableNames)
  return Object.fromEntries(Object.entries(env).filter(([key]) => !names.has(key.toUpperCase())))
}

/**
 * 官方账号时交给子进程的环境：本进程环境里要是带着星芒写过的那份（星芒启动时从资源管理器或终端继承来的旧值，
 * antigravityEnvironmentLine 认得出是中转的），整组去掉，免得 Antigravity 照旧连中转；认不出的（客户自己接的别的网关）
 * 原样交下去，同撤设置那一步只撤星芒写的。Windows 上名字不分大小写。
 */
export function withoutManagedAntigravityEnvironment(env: NodeJS.ProcessEnv, removedRemainder?: string): NodeJS.ProcessEnv {
  const values: AntigravityEnvironmentValues = {}
  for (const [key, value] of Object.entries(env)) {
    const name = antigravityGatewayVariableNames.find((candidate) => candidate === key.toUpperCase())
    if (name && typeof value === 'string') values[name] = value
  }
  if (!antigravityEnvironmentLine(values) && (!removedRemainder || removedRemainder !== legacySnapshotId(values))) return env
  return withoutAntigravityEnvironment(env)
}

/** 这次写下的设置的指纹，只在内存里比「开着的那一份带的是不是这一份」，不落盘、不进日志。 */
export function antigravityEnvironmentFingerprint(environment: AntigravityGatewayEnvironment): string {
  const hash = createHash('sha256')
  for (const name of antigravityGatewayVariableNames) hash.update(`${name}=${environment[name]}\0`)
  return hash.digest('hex')
}

/** Mac 上 Antigravity.app 可能在的两处：「应用程序」，或没有管理员权限时装进的 ~/Applications。 */
export function antigravityDesktopMacCandidates(userHome: string, systemApplicationsDirectory = '/Applications'): string[] {
  return [
    path.posix.join(systemApplicationsDirectory, 'Antigravity.app'),
    path.posix.join(userHome, 'Applications', 'Antigravity.app'),
  ]
}

/**
 * Windows 上开着的 Antigravity.exe 各在哪里、什么时候起的：列路径和启动时间（FILETIME，UTC），交给调用方比。
 * 开着应用控制策略的电脑上 PowerShell 跑在受限语言模式里：设 UTF-8 那句只在完整模式下做，路径里的中文（用户名）
 * 在受限模式下转成 \uXXXX 再输出，主进程读回来是同一个路径（powershell-constrained-language.ts）；每一项是
 * 哈希表（受限模式不许 [pscustomobject]），启动时间只调 DateTime 自己的方法、转成字符串，两样受限模式都放行。
 * 启动时间读不出来的照样列出来、留空，调用方按「早于设置」算。模块按名字先导入：收窄过的环境里自动加载
 * 一次要十几秒，比打开前这一问的时限还长。
 */
export function buildAntigravityDesktopWindowsProcessScript(): string {
  return [
    powerShellUtf8OutputStatement,
    buildPowerShellModuleImportStatement(['Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Management']),
    "$ErrorActionPreference = 'Stop'",
    "$found = @(Get-Process -Name Antigravity -ErrorAction SilentlyContinue | ForEach-Object { $path = $null; $started = ''; try { $path = [string]$_.Path } catch {}; try { $started = [string]$_.StartTime.ToFileTimeUtc() } catch {}; if ($path) { @{ path = $path; started = $started } } })",
    ...buildPowerShellJsonOutputStatements('ConvertTo-Json -InputObject @($found) -Compress'),
  ].join('\n')
}

// NSIS 会关闭已运行的应用。这里按名字查所有进程，路径不可读也要拦住。
// 先列全再筛，避免 Get-Process -Name 把「没有匹配项」和「查询失败」混在一起。
export function buildAntigravityWindowsInstallProcessScript(target: AntigravityTarget): string {
  const name = target === 'cli' ? 'agy' : 'Antigravity'
  return [
    powerShellUtf8OutputStatement,
    buildPowerShellModuleImportStatement(['Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Management']),
    "$ErrorActionPreference = 'Stop'",
    `$found = @(Get-Process -ErrorAction Stop | Where-Object { $_.ProcessName -eq ${powerShellLiteral(name)} } | ForEach-Object { $_.Id })`,
    ...buildPowerShellJsonOutputStatements('ConvertTo-Json -InputObject @($found) -Compress'),
  ].join('\n')
}

// FILETIME 从 1601-01-01 起、以 100 纳秒计；减掉到 1970-01-01 的这段换成毫秒，跟 Date.now() 比。
const fileTimeTicksPerMillisecond = 10_000
const fileTimeEpochOffsetMilliseconds = 11_644_473_600_000

/**
 * 上面那段脚本的输出里这一份开着的各个进程什么时候起的（毫秒；读不出来的是 null）。没开着交空数组；
 * 读不懂的一律当作没开着之外的「看不出来」，交 null。
 */
export function parseAntigravityDesktopWindowsProcesses(stdout: string, executablePath: string): Array<number | null> | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout.trim() || '[]')
  } catch {
    return null
  }
  if (!Array.isArray(parsed)) return null
  const expected = path.win32.normalize(executablePath).toLowerCase()
  const started: Array<number | null> = []
  for (const entry of parsed) {
    if (typeof entry !== 'object' || entry === null) continue
    const { path: entryPath, started: fileTime } = entry as { path?: unknown, started?: unknown }
    if (typeof entryPath !== 'string' || path.win32.normalize(entryPath).toLowerCase() !== expected) continue
    started.push(typeof fileTime === 'string' && /^\d{1,20}$/.test(fileTime)
      ? Number(fileTime) / fileTimeTicksPerMillisecond - fileTimeEpochOffsetMilliseconds
      : null)
  }
  return started
}

/**
 * `ps -axo pid=,comm=` 的输出里，主程序是 `<bundle>/Contents/MacOS/` 下那几个的进程号。辅助进程在
 * Contents/Frameworks 下，不算。
 */
export function parseAntigravityDesktopMacProcesses(stdout: string, bundle: string): number[] {
  const prefix = `${bundle}/Contents/MacOS/`
  const pids: number[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line)
    if (match && match[2].startsWith(prefix)) pids.push(Number(match[1]))
  }
  return pids
}

/** CFBundleExecutable 只能是 Contents/MacOS 下一个文件的名字：不带路径分隔、不是 . 和 ..。 */
export function isPlainBundleExecutableName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,127}$/.test(name) && name !== '.' && name !== '..'
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function defaultIsPlainFile(filePath: string): boolean {
  try {
    const stats = fs.lstatSync(filePath)
    return stats.isFile() && !stats.isSymbolicLink()
  } catch {
    return false
  }
}

function defaultIsPlainDirectory(directoryPath: string): boolean {
  try {
    const stats = fs.lstatSync(directoryPath)
    return stats.isDirectory() && !stats.isSymbolicLink()
  } catch {
    return false
  }
}

function defaultLaunchProcess(plan: AntigravityDetachedLaunchPlan, onExit: () => void): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(plan.executable, [...plan.argv], {
      cwd: plan.cwd, env: plan.env, shell: false, detached: true,
      stdio: 'ignore', windowsHide: plan.windowsHide,
    })
    child.once('error', reject)
    child.once('exit', onExit)
    child.once('spawn', () => {
      child.unref()
      resolve(child.pid ?? null)
    })
  })
}

// codesign 退出码 1 是核对没过，3 是签名完好但不满足钉住的要求（团队、包名）；别的（没跑起来、超时）原样往上抛。
function refusedByCodesign(error: unknown): boolean {
  return error instanceof CommandRunnerError && error.code === 'EXIT_NON_ZERO' && (error.exitCode === 1 || error.exitCode === 3)
}

function hasGatewayValues(values: NodeJS.ProcessEnv): boolean {
  return antigravityGatewayVariableNames.some((name) => values[name] !== undefined)
}

const legacyProgressLabel = 'Antigravity 旧设置清理进度'

function legacySnapshotId(values: AntigravityEnvironmentValues): string {
  const entries = windowsAntigravityClearOrder.filter((name) => values[name] !== undefined).map((name) => [name, values[name]])
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex')
}

// The old order may have removed the credential already. Keep that verified
// snapshot too in case the next removal stops before the first change.
// Never persist the credential, even hashed.
function removalProgress(values: AntigravityEnvironmentValues): string[] {
  const remaining = { ...values }
  const marks = remaining.AGY_LLM_GATEWAY_API_KEY === undefined ? [legacySnapshotId(remaining)] : []
  for (const name of windowsAntigravityClearOrder) {
    if (remaining[name] === undefined) continue
    delete remaining[name]
    if (remaining.AGY_LLM_GATEWAY_API_KEY === undefined && Object.keys(remaining).length) marks.push(legacySnapshotId(remaining))
  }
  return marks
}

export function createAntigravityService(deps: AntigravityServiceDependencies) {
  const { platform, architecture, env, userHome } = deps
  const site = accountSiteFor(deps.packageSite ?? installedPackageSite)
  const execute = deps.runCommand ?? runCommand
  const isPlainFile = deps.isPlainFile ?? defaultIsPlainFile
  const isPlainDirectory = deps.isPlainDirectory ?? defaultIsPlainDirectory
  const launchProcess = deps.launchProcess ?? defaultLaunchProcess
  const shutdown = new AbortController()
  const pickDebugPort = deps.pickDebugPort ?? pickAntigravityDebugPort
  const watchDesktopChinese = deps.watchDesktopChinese ?? watchAntigravityDesktopChinese
  const isPortOpen = deps.isDebugPortOpen ?? isAntigravityDebugPortOpen
  // Mac 上星芒带着设置起的那一份：开着的主进程就是它、设置也没变，再点打开只把它叫到前面。
  let macSpawn: { bundle: string, pid: number, fingerprint: string } | null = null
  // 换中文那一段：词表只读一次（随包的，运行中不会变），送脚本的连接跟着星芒起的那一份 Antigravity。
  let desktopChineseInjection: Promise<string | null> | null = null
  let desktopChinese: AntigravityDesktopChineseWatch | null = null
  // Windows 上最近一次改写设置是什么时候（毫秒）：装、打开命令行或桌面端时改的，后台跟账号、跟线路改的，都算。它只认
  // 启动时的设置，起得比这早的那一份拿的是旧的，点「打开」时请客户先关掉，不能只看这一次点击写没写（别处已经写过，这次
  // 是 unchanged）。按进程启动时间判、不记「请关掉过」：客户自己关了、从开始菜单或桌面重新打开的，起得比改写晚，
  // 资源管理器已经换上新设置，不再请他关（复查 A 第 2 轮第 2 条）。开着的都比它晚（或都没开）以后清掉。
  // Antigravity 存插件偏好也会改 config.json 的时间。星芒另记自己的改写时间，重开后第一次打开桌面端时才读。
  const windowsTimeFile = platform === 'win32' && deps.managerDataDirectory
    ? path.join(deps.managerDataDirectory, 'antigravity-settings-written-at') : null
  const windowsTimeLabel = 'Antigravity 设置改写时间'
  let pendingWindowsWrite: { writtenAt: number } | null | undefined
  let windowsTimeSave = Promise.resolve()
  // Windows 上撤以前那份环境变量时，通知被时限掐断以后补发的那一声（announceWindowsSettingsAgain）；发完清掉。
  let windowsAnnouncement: Promise<void> | null = null
  // 补发还没发完时星芒自己起过桌面端：第一次是在什么时候（起之前那一刻）。补发完清掉。
  let windowsLaunchedWhileAnnouncing: number | null = null
  // 以前的版本写下的那份（retireLegacySettings）：撤成了（或者本来就没有）这次运行里不再看；检测那一步只试一次，
  // 没撤成的由写、撤、跟的那几步再试。同一时刻只跑一轮。
  let legacyRetired = false
  let legacyTried = false
  let legacyGateway: 'external' | 'unknown' | null = null
  let legacyRound: Promise<void> | null = null
  // 首页可能已经在读旧环境，切换账号却先排到了写入。只在这轮清理期间保留实际撤掉的本站网关。
  let legacyRemovalSource: AntigravityEnvironmentValues | undefined
  // Only this service can retry a verified tail that still contains a credential.
  // Keep its exact fingerprint in memory, separate from the keyless progress file.
  let pendingRemoval: { original: string, remaining: string[] } | undefined
  // 用户环境变了，星芒自己继承的那份不会变。只在内存中比对本次确实撤掉的尾段。
  let removedRemainder: string | undefined
  const progressFile = platform === 'win32' && deps.externalGatewayBackupPath
    ? `${deps.externalGatewayBackupPath}.${site}.retiring` : undefined
  // 换账号、换线路以后自己跟的那一步取密钥用的：IPC 那一层注册通道时交来（手里有账号的只有那一层），撤通道时收回。
  let followKey: AntigravityKeyResolver | null = null
  // 跟的那一轮同一时刻只跑一轮；跑着时又叫的记下最后那个原因，跑完再看一遍（同 followManagedKeysNow）。
  let followRound: Promise<void> | null = null
  let followAgain: AntigravityFollowReason | null = null

  function log(level: 'info' | 'warn', event: string, message: string, detail?: Record<string, unknown>): void {
    try { deps.log?.(level, event, message, detail) } catch { /* 日志记不下不挡安装和打开。 */ }
  }

  function assertSupported(): void {
    if (!isAntigravitySupported(platform, architecture)) throw new Error(unsupportedMessage)
  }

  // 客户选了自己的 Google 账号：每次用时现读设置（切换那一下记进去，别的地方马上看得到）。
  function officialSelected(): boolean {
    return deps.accountSource?.() === 'official'
  }

  // 管理员身份打开的星芒：当前用户的环境变量可能根本不是坐在电脑前那个人的（换了管理员账号提权时
  // HKCU 是管理员那一份），装进用户文件夹的程序也不该从提权的进程里起。检测照常，其余一律不做。
  function assertSameUser(): void {
    if (platform === 'win32' && deps.executionMode !== 'same-user') throw new AntigravityElevatedSessionError()
  }

  function cliTarget(): AntigravityCliInstallTarget | null {
    return resolveAntigravityCliInstallTarget(platform, env, userHome)
  }

  function cliInstalled(): boolean {
    const target = cliTarget()
    if (!target) return false
    return deps.isPlainFile ? deps.isPlainFile(target.executablePath) : inspectAntigravityCliInstallation(target).installed
  }

  function windowsDesktopExecutable(): string | null {
    const executable = resolveAntigravityDesktopWindowsExecutable(platform, env, userHome)
    if (!executable) return null
    const installed = deps.isPlainFile ? deps.isPlainFile(executable) : inspectAntigravityDesktopWindowsInstallation(executable).installed
    return installed ? executable : null
  }

  function macDesktopBundle(): string | null {
    if (platform !== 'darwin') return null
    return antigravityDesktopMacCandidates(userHome, deps.systemApplicationsDirectory).find((candidate) => isPlainDirectory(candidate)) ?? null
  }

  function desktopInstalled(): boolean {
    return platform === 'win32' ? windowsDesktopExecutable() !== null : macDesktopBundle() !== null
  }

  // 这几步碰不碰 Antigravity 的设置：这台电脑支持、不是管理员身份打开的星芒（同 assertSameUser）、装了其中一样。
  function settingsInReach(): boolean {
    if (!isAntigravitySupported(platform, architecture)) return false
    if (platform === 'win32' && deps.executionMode !== 'same-user') return false
    return cliInstalled() || desktopInstalled()
  }

  /** Antigravity 设置文件里的网关设置，换成跟以前四个环境变量一样的四项（antigravity-config-file.ts）。 */
  function readSettings(): Promise<AntigravityEnvironmentValues> {
    return (deps.readSettingsFile ?? readAntigravityConfigFile)({ homeDirectory: userHome, platform })
  }

  function readSettingsBlocks(): Promise<AntigravityConfigBlocks> {
    return (deps.readSettingsBlocks ?? readAntigravityConfigBlocks)({ homeDirectory: userHome, platform })
  }

  /**
   * Windows 有任何一项或 reg.exe 看不准时用 PowerShell 读全四个。Mac 两种终端的文件单独核对。
   */
  async function readLegacySettings(): Promise<AntigravityEnvironmentValues> {
    if (platform !== 'win32') return (deps.readMacosEnvironment ?? readMacosAntigravityEnvironment)({ platform, homeDirectory: userHome })
    try {
      if (!(await (deps.hasWindowsEnvironment ?? hasWindowsAntigravityEnvironment)({ platform }))) return {}
    } catch (error) {
      log('warn', 'antigravity.settings.legacy-probe-failed', '没问出以前写的 Antigravity 设置还在不在，改用 PowerShell 读', { error: errorText(error) })
    }
    return (deps.readWindowsEnvironment ?? readWindowsAntigravityEnvironment)({ platform })
  }

  /** 撤掉以前那一份里认出是星芒写的值。Windows 撤了也记一笔改写时刻：开着的那一份带的是旧的，点「打开」时请客户先关掉。 */
  async function clearLegacySettings(values: AntigravityEnvironmentValues, resuming: boolean): Promise<AntigravityEnvironmentClearOutcome> {
    if (platform !== 'win32') return (deps.clearMacosEnvironment ?? clearMacosAntigravityEnvironment)({ platform, homeDirectory: userHome, expected: values })
    // 旧版先撤地址，剩下的项目也要在按新顺序撤除之前记好进度。
    const marks = removalProgress(values)
    if (resuming) {
      const current = legacySnapshotId(values)
      pendingRemoval = { original: pendingRemoval?.original ?? current, remaining: [current, ...marks] }
    }
    if (progressFile) {
      ensureSafeDataDirectory(path.dirname(progressFile), legacyProgressLabel)
      await writeAtomicSafeUtf8File(progressFile, marks.join('\n'), legacyProgressLabel)
    }
    const outcome = await (deps.clearWindowsEnvironment ?? clearWindowsAntigravityEnvironment)(values, {
      platform, unannounced: announceWindowsSettingsAgain, ...(resuming && { verifiedRemainder: true }),
    })
    if (outcome === 'removed') {
      if (pendingRemoval) removedRemainder = pendingRemoval.original
      await noteWindowsSettingsWritten()
    }
    pendingRemoval = undefined
    if (progressFile) await removeSafeDataFile(progressFile, legacyProgressLabel)
    return outcome
  }

  async function canResumeRemoval(values: AntigravityEnvironmentValues): Promise<boolean> {
    const current = legacySnapshotId(values)
    if (pendingRemoval?.remaining.includes(current)) return true
    // A changed value invalidates the whole attempt, even if it changes back later.
    pendingRemoval = undefined
    if (values.AGY_LLM_GATEWAY_API_KEY === undefined && progressFile) {
      const progress = await readSafeUtf8File(progressFile, legacyProgressLabel, 256)
      if (progress?.split('\n').includes(current)) return true
    }
    // 旧版没有进度，依次撤地址、凭据、协议、菜单。只有与已迁移的设置吻合的尾段才可续做；
    // 不能仅凭同名环境变量或当前登录账号就把客户另外接的网关当成自己的。
    const first = antigravityGatewayVariableNames.findIndex((name) => values[name] !== undefined)
    if (first < 1 || !antigravityGatewayVariableNames.slice(first).every((name) => values[name]?.trim())) return false
    const stored = legacyRemovalSource ?? await readSettings()
    if (!isManagedSettings(stored)) return false
    const migrated = legacyEnvironment({ ...stored, ...values })
    return migrated !== null && antigravityGatewayVariableNames.slice(first).every((name) =>
      values[name] === stored[name] || (name === 'AGY_LLM_GATEWAY_MODELS' && values.AGY_LLM_GATEWAY_API_KEY !== undefined && migrated[name] === stored[name]))
  }

  /**
   * 撤掉以前的版本写的那份设置（0.2.25、0.2.26：Windows 写在当前用户的环境变量，Mac 写在终端启动文件读的 gateway.sh）。
   * 那四个变量逐项盖过设置文件（12-06 实测），留着的话从开始菜单、自己开的终端打开的 Antigravity 还用旧的那份。
   * 只撤本安装包所属站点写的，客户自己接的别的网关不碰。用当前账号、设置文件里
   * 还没有网关时先把它搬进设置文件（密钥、地址、菜单照旧，菜单按现在的规矩收一遍），升级后不点「打开」、直接从开始菜单
   * 打开的照样能用；搬了就叫界面重读两张卡。撤成了（或者本来就没有）这次运行里不再看；没撤成记一笔再抛出去。
   * 自己排进写设置那一队，所以不能在那一队里面调。
   */
  function retireLegacySettings(): Promise<void> {
    if (legacyRetired) return Promise.resolve()
    legacyRound ??= retireLegacySettingsOnce().finally(() => { legacyRound = null })
    return legacyRound
  }

  async function retireLegacySettingsOnce(): Promise<void> {
    legacyTried = true
    try {
      const values = await readLegacySettings()
      const count = antigravityGatewayVariableNames.filter((name) => values[name] !== undefined).length
      const address = values.AGY_LLM_GATEWAY_URL
      const resuming = platform === 'win32' && count > 0 && count < antigravityGatewayVariableNames.length
        && (address === undefined || relaySiteEndpointIdForBaseUrl(site, 'gemini', address) !== null)
      if (!resuming && pendingRemoval) {
        // All values can be gone even if the last notification never returned.
        if (count === 0) removedRemainder = pendingRemoval.original
        pendingRemoval = undefined
      }
      if (!resuming && !isManagedSettings(values)) {
        if (hasGatewayValues(values)) legacyGateway = pointsAtOurSite(address) ? 'unknown' : 'external'
        if (count === 0 && progressFile && localPathPresentSync(progressFile)) await removeSafeDataFile(progressFile, legacyProgressLabel)
        legacyRetired = true
        return
      }
      const retired = await deps.serializeSettingsWrite(async () => {
        let moved = false
        if (resuming && !await canResumeRemoval(values)) {
          // 单独的菜单、协议也可能是客户自己设的。不能据此清理，也不影响客户使用官方账号。
          if (address === undefined && values.AGY_LLM_GATEWAY_API_KEY === undefined) return null
          throw new Error('无法确认 Antigravity 以前的设置归属，已保留原设置，请检查后重试')
        }
        if (!resuming && !officialSelected()) {
          // 停用的网关在 readSettings() 里也是空的。只有原文件根本没有 gateway 才能迁入。
          const blocks = await readSettingsBlocks()
          const environment = 'gateway' in blocks ? null : legacyEnvironment(values)
          if (environment) {
            await backUpExternalSettings(blocks)
            moved = await (deps.writeSettingsFile ?? writeAntigravityConfigFile)(environment, {
              homeDirectory: userHome, platform,
              canReplace: (current) => !officialSelected() && sameJsonValue(current, blocks),
            }) === 'written'
            // 环境变量可能已经被别处撤掉，迁入设置文件本身也算一次改写。
            if (moved) await noteWindowsSettingsWritten()
          }
        }
        return { moved, outcome: await clearLegacySettings(values, resuming) }
      })
      if (!retired) return
      const { moved, outcome } = retired
      legacyRetired = true
      // 只记词，不记地址、不记密钥（I13）。
      log('info', 'antigravity.settings.legacy-retired', '以前写的 Antigravity 设置已搬进它自己的设置文件', { moved, outcome })
      if (moved) deps.onFollowed?.()
    } catch (error) {
      log('warn', 'antigravity.settings.legacy-failed', '以前写的 Antigravity 设置这次没撤掉，下次再试', { error })
      throw error
    }
  }

  /** 以前那一份按现在的规矩重新算一遍（地址、密钥收窄，菜单收成官方那几行）；算不出来就不搬，只撤。 */
  function legacyEnvironment(values: AntigravityEnvironmentValues): AntigravityGatewayEnvironment | null {
    try {
      return buildAntigravityGatewayEnvironment({
        baseUrl: values.AGY_LLM_GATEWAY_URL ?? '',
        apiKey: values.AGY_LLM_GATEWAY_API_KEY ?? '',
        models: (values.AGY_LLM_GATEWAY_MODELS ?? '').split(','),
      })
    } catch {
      return null
    }
  }

  /** Mac：终端启动文件里加上让 agy 能直接敲的那一段。写不进只记一笔：星芒打开命令行用的是完整路径，用不上它。 */
  async function ensureCliOnPath(): Promise<void> {
    if (platform !== 'darwin') return
    try {
      const profile = await (deps.ensureMacosShellProfile ?? ensureMacosAntigravityShellProfile)({
        platform,
        homeDirectory: userHome,
        env,
        skipped: (displayPath, error) => log('warn', 'antigravity.settings.profile-skipped', '没写进终端的启动设置', { file: displayPath, error: errorText(error) }),
      })
      if (profile === 'unsupported-shell') {
        log('warn', 'antigravity.settings.unsupported-shell', '登录 shell 不是 zsh、bash、fish，自己开的终端里不能直接敲 agy')
      }
    } catch (error) {
      log('warn', 'antigravity.settings.profile-skipped', '没写进终端的启动设置', { error: errorText(error) })
    }
  }

  /** 当前账号缓存的 Gemini 那几把；没接上账号缓存回 undefined（只比地址），读不出来当作一把都没有。 */
  async function accountKeys(): Promise<readonly string[] | undefined> {
    if (!deps.cachedAccountKeys) return undefined
    try {
      return await deps.cachedAccountKeys()
    } catch {
      return []
    }
  }

  function pointsAtOurSite(url?: string): boolean {
    return !!url && (relayEndpointForUrl(url)?.siteId === site || relaySiteEndpointIdForBaseUrl(site, 'gemini', url) !== null)
  }

  // An unrecognized key could be a customer's own, a stale cache or another
  // account's. Only a positive match in this site's other-account cache can
  // authorize the guarded switch. Keep the exact blocks for the final write.
  async function accountSettings() {
    const owner = deps.accountOwner?.() ?? null
    const previous = await readSettingsBlocks()
    const values = antigravityConfigFollowValues(previous)
    let source: 'empty' | 'current' | 'other' | 'unknown' | 'external' = 'external'
    if (!('gateway' in previous || 'models' in previous)) {
      const inherited = withoutManagedAntigravityEnvironment(env, removedRemainder)
      if (legacyGateway === 'unknown' || pointsAtOurSite(inherited.AGY_LLM_GATEWAY_URL)) source = 'unknown'
      else if (owner && !legacyGateway && !hasGatewayValues(inherited)) source = 'empty'
    } else {
      // A local relay with extra fields or an incomplete menu still points at this site.
      // It is unsafe to launch, but we must leave unrelated gateways and disabled entries alone.
      const url = (values ?? antigravityConfigGatewayValues({ ...previous })).AGY_LLM_GATEWAY_URL
      if (pointsAtOurSite(url)) source = 'unknown'
      if (owner && values && isManagedSettings(values) && deps.cachedAccountKeys) {
        const key = values.AGY_LLM_GATEWAY_API_KEY
        const current = await deps.cachedAccountKeys().catch(() => null)
        if (current?.includes(key)) source = 'current'
        else if (current && (await deps.cachedOtherAccountKeys?.().catch(() => null))?.includes(key)) source = 'other'
      }
    }
    function assertCurrent(): void {
      if (owner !== (deps.accountOwner?.() ?? null)) throw new Error(staleAccountMessage)
      if (officialSelected()) throw new Error(changedSettingsMessage)
    }
    assertCurrent()
    return { source, previous, values, assertCurrent }
  }

  // Also used inside the settings write queue. Never wait for a migration queued behind this write.
  async function inspectAccountSettings(): Promise<AntigravityStatus> {
    const { source, values } = await accountSettings()
    const status: AntigravityStatus = {
      supported: true, cliInstalled: cliInstalled(), desktopInstalled: desktopInstalled(),
      configured: source === 'current' && !!values && isAntigravityEnvironmentCurrent(values, deps.gatewayBaseUrl()),
    }
    if (source === 'unknown') status.accountUnverified = true
    if (source === 'other' && values) {
      status.usesAnotherAccount = true
      launchFingerprints.set(status, antigravityEnvironmentFingerprint(values))
    }
    return status
  }

  /** 设置文件以外的网关：当前用户的环境变量（Mac 是 gateway.sh），和星芒会原样交给 Antigravity 的那几个。只读，不迁移。 */
  async function gatewayOutsideSettings(): Promise<boolean> {
    return hasGatewayValues(withoutManagedAntigravityEnvironment(env, removedRemainder)) || hasGatewayValues(await readLegacySettings())
  }

  /** 选了官方账号以后，Antigravity 是不是真的会用 Google 账号。读不出来的不算。 */
  async function officialInEffect(): Promise<boolean> {
    try {
      return !hasGatewayValues(await readSettings()) && !await gatewayOutsideSettings()
    } catch (error) {
      log('warn', 'antigravity.settings.read-failed', '没读出 Antigravity 的设置', { error: errorText(error) })
      return false
    }
  }

  // 1.0 的首次盘点不能调用 inspect()。经典版会在探测时异步迁移旧设置。
  // 工作台只核对本机缓存，选了 Google 来源也没有证据证明已登录或订阅有效。
  async function workbenchConfiguration(cachedAccountKey?: { owner: string; key: string }): Promise<WorkbenchToolConfiguration> {
    try {
      const owner = deps.accountOwner?.()
      const baseUrl = deps.gatewayBaseUrl()
      const values = await readSettings()
      if (!hasGatewayValues(values)) {
        if (!officialSelected()) return 'missing'
        return await gatewayOutsideSettings() ? 'custom' : 'official'
      }
      if (!isManagedSettings(values)) return 'custom'
      if (!owner || officialSelected() || !deps.cachedAccountKeys || deps.gatewayRouteSettled?.() === false) return 'unknown'
      // 密钥列表已读过当前账号的缓存。换了人就放弃这次比对，不能再去取新账号的那一把。
      if (cachedAccountKey && cachedAccountKey.owner !== owner) return 'unknown'
      const keys = cachedAccountKey ? [cachedAccountKey.key] : await deps.cachedAccountKeys()
      if (owner !== deps.accountOwner?.() || baseUrl !== deps.gatewayBaseUrl() || officialSelected()) return 'unknown'
      return isAntigravityEnvironmentCurrent(values, baseUrl, keys) ? 'xingmang' : 'unknown'
    } catch {
      return 'unknown'
    }
  }

  async function inspectWorkbenchTarget(target: AntigravityTarget): Promise<WorkbenchToolInstallation> {
    if (!isAntigravitySupported(platform, architecture)) return 'unsupported'
    if (platform === 'win32' && deps.executionMode !== 'same-user') return 'failed'
    try {
      if (target === 'desktop' && platform === 'darwin') {
        for (const bundle of antigravityDesktopMacCandidates(userHome, deps.systemApplicationsDirectory)) {
          if (deps.isPlainDirectory ? !deps.isPlainDirectory(bundle) : !localPathPresentSync(bundle)) continue
          if (!deps.isPlainDirectory) assertNoReparseComponents(bundle, 'Antigravity 应用')
          await verifyMacDesktop(bundle)
          return 'installed'
        }
        return 'not-detected'
      }
      const file = target === 'cli' ? cliTarget()?.executablePath : resolveAntigravityDesktopWindowsExecutable(platform, env, userHome)
      if (!file) return 'failed'
      const installed = deps.isPlainFile ? deps.isPlainFile(file) : assertSafeDataFile(file, 'Antigravity 程序')
      return installed ? 'installed' : 'not-detected'
    } catch {
      // 拒绝访问、无法核验应用身份都不能触发「未安装」的补装流程。
      return 'failed'
    }
  }

  async function inspectForWorkbench(options?: { cliOnPath?: boolean; cachedAccountKey?: { owner: string; key: string } }): Promise<{ cli: WorkbenchToolState, desktop: WorkbenchToolState }> {
    const [localCli, desktop] = await Promise.all([inspectWorkbenchTarget('cli'), inspectWorkbenchTarget('desktop')])
    // 客户的 agy 可以装在默认目录以外。PATH 命中不越过平台和提权会话的读取限制。
    const cli = localCli === 'not-detected' && options?.cliOnPath === true ? 'installed' : localCli
    const configuration = cli === 'installed' || desktop === 'installed' ? await workbenchConfiguration(options?.cachedAccountKey) : 'unknown'
    const state = (installation: WorkbenchToolInstallation): WorkbenchToolState => ({
      installation, configuration: installation === 'installed' ? configuration : 'unknown', officialCredentials: 'unknown',
    })
    return { cli: state(cli), desktop: state(desktop) }
  }

  async function inspect(): Promise<AntigravityStatus> {
    if (!isAntigravitySupported(platform, architecture)) {
      return { supported: false, cliInstalled: false, desktopInstalled: false, configured: false }
    }
    // 升级上来的头一次检测顺手撤掉以前的版本写的那份：在后台做，不让首页等 PowerShell；搬进设置文件以后叫界面重读。
    // 1.0 读取失败会先拦住打开，不能再指望打开时那一轮写入替客户重试。
    const checkLegacy = deps.preserveAccount ? !legacyRetired : !legacyTried
    const retiring = (checkLegacy && settingsInReach() ? retireLegacySettings() : legacyRound)?.catch(() => undefined)
    // 官方账号时要等它撤完再看：客户选的是 Google 账号，设置里还有别的网关时 Antigravity 照那份连，不能写成「官方账号」。
    if (officialSelected()) {
      await retiring
      const installed = { supported: true, cliInstalled: cliInstalled(), desktopInstalled: desktopInstalled(), configured: false }
      return await officialInEffect() ? { ...installed, official: true } : { ...installed, external: true }
    }
    let configured = false
    try {
      if (deps.preserveAccount) {
        // 迁完才读，避免把刚搬到文件里的上一位账号当成未配置。
        await retiring
        if (legacyTried && !legacyRetired) throw new Error(unverifiedAccountMessage)
        return await inspectAccountSettings()
      }
      const values = await readSettings()
      const baseUrl = deps.gatewayBaseUrl()
      // 地址对上了才去读账号缓存：没写过、写的是别的线路的，用不着解一遍缓存。
      configured = isManagedSettings(values) && isAntigravityEnvironmentCurrent(values, baseUrl)
        && isAntigravityEnvironmentCurrent(values, baseUrl, await accountKeys())
    } catch (error) {
      // 经典版打开时会重新写一遍。1.0 必须先核对原账号，读失败不能当作没有配置。
      log('warn', 'antigravity.settings.read-failed', '没读出 Antigravity 的设置', { error: errorText(error) })
      if (deps.preserveAccount) return { supported: true, cliInstalled: cliInstalled(), desktopInstalled: desktopInstalled(), configured: false, accountUnverified: true }
    }
    return { supported: true, cliInstalled: cliInstalled(), desktopInstalled: desktopInstalled(), configured }
  }

  /**
   * 写下整份设置，和别的工具配置排同一队。写的是 Antigravity 自己的设置文件，别的键一个不动（antigravity-config-file.ts），
   * 不起 PowerShell、不发系统通知。assertBeforeWrite 在轮到这一笔、动手之前调：后台跟的那一步排队时换了账号就不写。
   * 以前的版本写的那份盖过设置文件，先撤（它自己排队，所以放在这一笔外面）；撤不掉不挡这次写：星芒打开时设置直接交给它。
   */
  async function writeSettings(environment: AntigravityGatewayEnvironment, options: AntigravityEnvironmentWriteOptions = {}): Promise<AntigravityEnvironmentWriteOutcome> {
    await retireLegacySettings().catch(() => undefined)
    return deps.serializeSettingsWrite(async (): Promise<AntigravityEnvironmentWriteOutcome> => {
      // 排队时客户切回了官方账号（打开、装好、后台跟各自要先签密钥）：他刚选的算数，这一笔不写。
      if (officialSelected()) throw new Error(officialSelectedMessage)
      options.assertBeforeWrite?.()
      if (options.verifySwitch && !(await accountKeys())?.includes(environment.AGY_LLM_GATEWAY_API_KEY)) throw new Error(unverifiedSwitchMessage)
      // 主动打开只覆盖刚核对、已按需备份的两项。后台跟随只更新最初读到的本站网关。
      const before = options.previous ?? (!options.follow && deps.externalGatewayBackupPath ? await readSettingsBlocks() : undefined)
      if (before) await backUpExternalSettings(before)
      const outcome = await (deps.writeSettingsFile ?? writeAntigravityConfigFile)(environment, {
        homeDirectory: userHome, platform, follow: options.follow,
        canReplace: (current) => {
          if (officialSelected()) throw new Error(officialSelectedMessage)
          options.assertBeforeWrite?.()
          return !before || sameJsonValue(current, before)
        },
      })
      // 哪一步写的都记（安装、打开命令行、后台跟、打开桌面端）：开着的桌面端不重读这个文件，哪一次都拿不到（复查 A 第 3 轮）。
      if (outcome === 'written') await noteWindowsSettingsWritten()
      await options.verifySwitch?.(environment, outcome)
      return outcome
    })
  }

  /**
   * 撤掉星芒写的那份设置，和写设置排同一队。只撤本包所属站点写的那份，
   * 客户自己接的别的网关、没写过的都不碰，答 unchanged；设置文件里别的键原样留着。以前的版本写的那份一并撤掉，
   * 撤不掉报错（不然从开始菜单打开的还连着中转）。Windows 上撤了也记一笔改写时刻：开着的那一份还连着中转，
   * 点「打开」时请客户先关掉（同写设置）。
   * 先撤设置文件、再撤以前那份（0.2.27 发版前复查 A1）：以前那份撤不掉（Windows 上 PowerShell 被拦、Mac 上旧文件
   * 删不掉）时照样报错，可设置文件里星芒那份已经撤了，从程序坞、开始菜单打开的不会因为这一步没做而一直连着中转。
   * 以前反过来，旧的一撤不掉就直接报错，设置文件一次都没撤。
   */
  async function clearManagedSettings(): Promise<{ outcome: AntigravityEnvironmentClearOutcome, restored: boolean }> {
    let removedConfig: AntigravityEnvironmentValues | undefined
    const cleared = await deps.serializeSettingsWrite(async () => {
      const outcome = await (deps.clearSettingsFile ?? clearAntigravityConfigFile)({ homeDirectory: userHome, platform }, (values) => {
        if (!isManagedSettings(values)) return false
        removedConfig = values
        return true
      })
      const restored = await restoreExternalSettings()
      if (outcome === 'removed' || restored) await noteWindowsSettingsWritten()
      // 写入前文件有变化会重算，曾经认出过的网关未必真的被撤了。出队前把最终结果交给正在等待的那一轮。
      if (platform === 'win32' && outcome === 'removed') legacyRemovalSource = removedConfig
      return { outcome, restored }
    })
    try {
      await retireLegacySettings()
    } finally {
      if (legacyRemovalSource === removedConfig) legacyRemovalSource = undefined
    }
    return cleared
  }

  function isManagedSettings(values: AntigravityEnvironmentValues): boolean {
    return antigravityEnvironmentLine(values)?.site === site
  }

  /**
   * 写星芒那份之前（已经在写设置那一队里面）：文件里现在是客户自己接的别家网关（或者停用的网关、只有型号清单），
   * 原样存一份，切回官方账号时放回去（yoyo 12-15「外部网关备份」）。已经是星芒那份的、什么都没有的不存，以前存的照旧留着。
   * 存不下就不写：宁可这次打开失败，也不把客户的配置盖掉没处找。没给备份放在哪（旧行为、测试）就不存。
   */
  async function backUpExternalSettings(blocks: AntigravityConfigBlocks): Promise<void> {
    const backupPath = deps.externalGatewayBackupPath
    if (!backupPath) return
    if (!isExternalAntigravityConfig(blocks, isManagedSettings)) return
    await (deps.writeGatewayBackup ?? writeAntigravityGatewayBackup)(backupPath, blocks)
    // 只记有哪两项，不记地址、不记密钥（I13）。
    log('info', 'antigravity.settings.external-backed-up', '换成当前账号之前，已存下 Antigravity 原来的外部配置', { blocks: Object.keys(blocks) })
  }

  /**
   * 星芒那份撤掉以后（同一队里）：存过客户原来的那两项，就放回去，然后删掉备份。客户在这期间自己又接了别的，
   * 以他后来的为准，备份一样删掉（restoreAntigravityConfigBlocks 答 skipped）。放回去写不进就报错，备份留着，
   * 切换算没做完（switchSource 退回原来选的），客户再点一次切回官方账号时再放。备份读不懂当没有。
   */
  async function restoreExternalSettings(): Promise<boolean> {
    const backupPath = deps.externalGatewayBackupPath
    if (!backupPath) return false
    let blocks: Awaited<ReturnType<typeof readAntigravityGatewayBackup>>
    try {
      blocks = await (deps.readGatewayBackup ?? readAntigravityGatewayBackup)(backupPath)
    } catch (error) {
      log('warn', 'antigravity.settings.external-backup-unreadable', 'Antigravity 原来的外部配置备份读不出来，这次不放回', { error: errorText(error) })
      return false
    }
    if (!blocks) return false
    const result = await (deps.restoreSettingsBlocks ?? restoreAntigravityConfigBlocks)({ homeDirectory: userHome, platform }, blocks)
    await (deps.removeGatewayBackup ?? removeAntigravityGatewayBackup)(backupPath)
    log('info', 'antigravity.settings.external-restored', result === 'restored' ? '已放回 Antigravity 原来的外部配置' : '客户已另外接了别的，没放回原来的外部配置', { result })
    return result === 'restored'
  }

  /** 签一把密钥、按当时的型号算出设置、写下去。地址只读一次，整次只用这一个（线路「自动」时可能半路换）。 */
  async function configureNow(
    resolveKey: AntigravityKeyResolver,
    options: AntigravityEnvironmentWriteOptions = {},
  ): Promise<{ environment: AntigravityGatewayEnvironment, outcome: AntigravityEnvironmentWriteOutcome }> {
    const baseUrl = deps.gatewayBaseUrl()
    if (relayEndpointForUrl(baseUrl)?.siteId !== site) throw new Error('当前连接线路不可用，未修改 Antigravity 的设置')
    const key = await resolveKey()
    const environment = buildAntigravityGatewayEnvironment({ baseUrl, apiKey: key.key, models: key.models })
    const outcome = await writeSettings(environment, options)
    // 只记词和个数，不记密钥、不记地址（I13）。
    log('info', 'antigravity.settings.saved', 'Antigravity 的设置已写好', {
      outcome,
      group: key.group,
      models: environment.AGY_LLM_GATEWAY_MODELS.split(',').length,
    })
    return { environment, outcome }
  }

  /** 1.0 只给空配置或已核实的当前账号写入。照旧打开时只交出客户确认过的四项，不签发、不重写。 */
  async function configureForUse(
    resolveKey: AntigravityKeyResolver,
    options: { launch?: boolean, fingerprint?: string, assertBeforeWrite?: () => void } = {},
  ): Promise<{ environment: AntigravityGatewayEnvironment | null, outcome: AntigravityEnvironmentWriteOutcome, fingerprint?: string }> {
    if (!deps.preserveAccount) return configureNow(resolveKey, { assertBeforeWrite: options.assertBeforeWrite })
    await retireLegacySettings()
    const { source, previous, values, assertCurrent } = await accountSettings()
    options.assertBeforeWrite?.()
    const fingerprint = values ? antigravityEnvironmentFingerprint(values) : undefined
    // 排队、选目录期间可能换了第三个人。只准打开刚同意的那一份，也不能以未确认的普通打开代替照旧。
    if (options.launch && (options.fingerprint !== undefined || source === 'other')
      && (source !== 'other' || !fingerprint || fingerprint !== options.fingerprint)) throw new Error(changedSettingsMessage)
    if (options.launch && source === 'unknown') throw new Error(unverifiedAccountMessage)
    if (source === 'other' || source === 'unknown' || source === 'external' || (source === 'current' && deps.gatewayRouteSettled?.() === false)) {
      const environment = options.launch && (source === 'other' || source === 'current') ? values : null
      return { environment, outcome: 'unchanged', fingerprint }
    }
    return configureNow(resolveKey, {
      // 已有型号菜单可能带客户添加的说明。复用换账号的逐项核对，保留原菜单及附加字段。
      ...(source === 'current' ? { follow: { action: 'switch-account' as const, previous } } : { previous }),
      assertBeforeWrite() {
        options.assertBeforeWrite?.()
        assertCurrent()
      },
    })
  }

  async function installCliNow(onProgress?: (progress: AntigravityProgress) => void, checks?: AntigravityNewInstallChecks, signal = shutdown.signal): Promise<void> {
    const installed = await (deps.installCli ?? installAntigravityCli)({
      executionMode: deps.executionMode,
      platform,
      architecture,
      env,
      homeDirectory: userHome,
      fetchImpl: deps.fetch,
      signal,
      onProgress: (progress) => onProgress?.({ target: 'cli', phase: 'downloading', percent: progress.percent }),
      onInstallStarting: () => onProgress?.({ target: 'cli', phase: 'installing', percent: null }),
      bucket: { onFallback: (reason) => log('warn', 'antigravity.cli.bucket-fallback', 'Antigravity 命令行存储桶这一路没走通，改去谷歌下载', { reason }) },
      onUserPathFailed: (error) => log('warn', 'antigravity.cli.user-path-failed', 'Antigravity 命令行已装好，没能加进用户 PATH，客户自己开的终端可能找不到 agy', { error }),
      ...checks,
      ...(deps.withVendorDownloadRoute ? { withVendorDownloadRoute: deps.withVendorDownloadRoute } : {}),
    })
    log('info', 'antigravity.cli.installed', 'Antigravity 命令行已装好', {
      version: installed.version,
      source: installed.source,
      ...(installed.userPath ? { userPath: installed.userPath } : {}),
    })
  }

  async function installDesktopNow(onProgress?: (progress: AntigravityProgress) => void, checks?: AntigravityNewInstallChecks, signal = shutdown.signal): Promise<void> {
    // 两个平台都先从存储桶下；为什么没走通只进运行日志（detail 开头是桶里那个包的名字）。
    const bucket = { onFallback: (detail: string) => log('warn', 'antigravity.desktop.bucket-fallback', 'Antigravity 桌面端存储桶这一路没走通，改去谷歌下载', { detail }) }
    if (platform === 'win32') {
      const installed = await (deps.installDesktopWindows ?? installAntigravityDesktopWindows)({
        executionMode: deps.executionMode,
        platform,
        architecture,
        env,
        homeDirectory: userHome,
        fetchImpl: deps.fetch,
        signal,
        onProgress: (progress) => onProgress?.({ target: 'desktop', phase: progress.phase, percent: progress.percent }),
        ...checks,
        bucket,
        ...(deps.withVendorDownloadRoute ? { withVendorDownloadRoute: deps.withVendorDownloadRoute } : {}),
      })
      log('info', 'antigravity.desktop.installed', 'Antigravity 已装好', { version: installed.version })
      return
    }
    const installed = await (deps.installDesktopMac ?? installMacosDesktopApp)({
      tool: 'antigravityDesktop',
      ...(checks ? {
        beforeDownload: checks.beforeDownload,
        beforeNewInstall: checks.beforeNewInstall,
        assertNewInstallCurrent: checks.assertNewInstallCurrent,
      } : {}),
      architecture,
      userHome,
      environment: env,
      fetch: deps.fetch,
      signal,
      runProcess: (plan) => execute({ executable: plan.executable, argv: [...plan.argv] }, {
        env: commandEnvironment(env), trustedOnly: false, timeoutMs: plan.timeoutMs, maxOutputBytes: 8 * 1024 * 1024,
        ...(checks ? { signal } : {}),
      }),
      onProgress: (event) => onProgress?.({
        target: 'desktop',
        phase: event.phase === 'checking' ? 'verifying' : event.phase,
        percent: event.percent,
      }),
      ...(deps.systemApplicationsDirectory ? { systemApplicationsDirectory: deps.systemApplicationsDirectory } : {}),
      bucket,
      ...(deps.withVendorDownloadRoute ? { withVendorDownloadRoute: deps.withVendorDownloadRoute } : {}),
    })
    log('info', 'antigravity.desktop.installed', 'Antigravity 已装好', { version: installed.version })
  }

  // 两个入口使用同一队列和资源锁，但经典版安装之后会签密钥。不得让经典版复用工作台任务再接着写设置。
  type WorkbenchInstallGate = () => void | Promise<void>
  const activeInstalls = new Map<AntigravityTarget,
    { kind: 'classic', task: Promise<void>, requestSignal?: AbortSignal } | {
      kind: 'workbench'
      assertInstallAllowed: WorkbenchInstallGate
      assertCurrent?: () => void
      requestSignal?: AbortSignal
      assertDownloadAllowed: WorkbenchInstallGate
      task: Promise<WorkbenchToolState>
    }>()
  const otherInstallMessage = 'Antigravity 正在安装，请稍后重新检测'

  function queueInstall<T>(
    target: AntigravityTarget,
    task: () => Promise<T>,
    register: (result: Promise<T>) => void,
    onProgress?: (progress: AntigravityProgress) => void,
    signal = shutdown.signal,
  ): Promise<T> {
    const enqueue = () => deps.enqueue(antigravityInstallQueueKey(target), task, {
      signal,
      waitNotice: {
        waiting: () => onProgress?.({ target, phase: 'queued', percent: null }),
        started: () => onProgress?.({ target, phase: 'preparing', percent: null }),
      },
    })
    // enqueue 会同步通知队列监听器和排队中的卡片，回调有可能立刻发起另一次安装。
    // 先登记本次授权和结果，再在同一轮入队，既不串用另一种授权，也不推迟排队和退出取消。
    let start!: () => void
    const result = new Promise<T>((resolve, reject) => {
      start = () => {
        try { resolve(enqueue()) } catch (error) { reject(error) }
      }
    }).finally(() => activeInstalls.delete(target))
    register(result)
    start()
    return result
  }

  async function assertStoppedForNewInstall(target: AntigravityTarget): Promise<void> {
    let running: boolean
    try {
      if (platform === 'win32') {
        const script = buildAntigravityWindowsInstallProcessScript(target)
        const result = await execute({
          executable: deps.resolvePowerShellExecutable?.() ?? resolveWindowsPowerShellExecutable(),
          argv: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodeWindowsPowerShellCommand(script)],
        }, { env: trustedCommandEnvironment(), trustedOnly: true, timeoutMs: probeTimeoutMs, maxOutputBytes: maximumProbeBytes, windowsHide: true })
        const found: unknown = JSON.parse(result.stdout)
        if (!Array.isArray(found)) throw new Error('进程检测结果格式错误')
        running = found.length > 0
      } else {
        const name = target === 'cli' ? 'agy' : 'Antigravity'
        const result = await execute({ executable: '/bin/ps', argv: ['-axo', 'pid=,comm='] }, {
          env: commandEnvironment(env), trustedOnly: false, timeoutMs: probeTimeoutMs, maxOutputBytes: 4 * 1024 * 1024,
        })
        const processes = result.stdout.trim().split(/\r?\n/).map((line) => /^\s*\d+\s+(.+?)\s*$/.exec(line)?.[1])
        if (processes.some((entry) => !entry)) throw new Error('进程检测结果格式错误')
        running = processes.some((entry) => entry && path.posix.basename(entry).toLowerCase() === name.toLowerCase())
      }
    } catch (error) {
      throw new Error('未能确认 Antigravity 的运行状态，请重新检测', { cause: error })
    }
    if (running) throw new Error('Antigravity 正在运行，请先退出后再安装')
  }

  /** 工作台的安装授权只覆盖程序文件和终端命令入口。检测也不能触发经典版的旧设置迁移。 */
  function installForWorkbench(
    target: AntigravityTarget,
    assertInstallAllowed: WorkbenchInstallGate,
    onProgress?: (progress: AntigravityProgress) => void,
    assertCurrent?: () => void,
    requestSignal?: AbortSignal,
    assertDownloadAllowed: WorkbenchInstallGate = assertInstallAllowed,
  ): Promise<WorkbenchToolState> {
    try {
      if (target !== 'cli' && target !== 'desktop') throw new Error('未知的 Antigravity 安装项')
      if (typeof assertInstallAllowed !== 'function' || typeof assertDownloadAllowed !== 'function') throw new Error('无法确认安装资格，请重试')
      assertSupported()
      assertSameUser()
      const signal = requestSignal ? AbortSignal.any([shutdown.signal, requestSignal]) : shutdown.signal
      signal.throwIfAborted()
      const active = activeInstalls.get(target)
      if (active?.kind === 'workbench' && active.assertInstallAllowed === assertInstallAllowed && active.assertDownloadAllowed === assertDownloadAllowed
        && active.assertCurrent === assertCurrent && active.requestSignal === requestSignal) return active.task
      if (active) throw new Error(otherInstallMessage)

      async function checkEligibility(check: WorkbenchInstallGate): Promise<void> {
        signal.throwIfAborted()
        await raceAbort(Promise.resolve(check()), signal)
        signal.throwIfAborted()
      }
      async function needsInstall(): Promise<boolean> {
        await checkEligibility(assertInstallAllowed)
        const status = await inspectWorkbenchTarget(target)
        signal.throwIfAborted()
        if (status === 'not-detected') await assertStoppedForNewInstall(target)
        else if (status !== 'installed') throw new Error('未能检测 Antigravity 的安装状态，请重新检测')
        // 探测进程、验证签名都可能耗时数秒。期间切换账号或远端停用，不能沿用上一次许可。
        await checkEligibility(assertInstallAllowed)
        return status === 'not-detected'
      }
      async function beforeNewInstall(): Promise<void> {
        if (!await needsInstall()) throw new Error('Antigravity 已安装，请重新检测')
      }
      return queueInstall(target, async () => {
        const installing = await needsInstall()
        if (installing) {
          const checks: AntigravityNewInstallChecks = {
            beforeDownload: () => checkEligibility(assertDownloadAllowed),
            beforeNewInstall,
            assertStoppedForNewInstall: () => assertStoppedForNewInstall(target),
            assertNewInstallCurrent: assertCurrent,
          }
          if (target === 'cli') await installCliNow(onProgress, checks, signal)
          else await installDesktopNow(onProgress, checks, signal)
        }
        signal.throwIfAborted()
        const status = (await inspectForWorkbench())[target]
        if (status.installation !== 'installed') throw new Error('未能确认 Antigravity 已安装，请重新检测')
        if (installing && target === 'cli' && platform === 'darwin') {
          // 安装前的命令检测会拒绝刚装好的 agy。使用独立的资格检查，旧调用方沿用同步守卫。
          signal.throwIfAborted()
          assertCurrent?.()
          if (!assertCurrent || assertDownloadAllowed !== assertInstallAllowed) await checkEligibility(assertDownloadAllowed)
          signal.throwIfAborted()
          assertCurrent?.()
          await ensureCliOnPath()
          signal.throwIfAborted()
          assertCurrent?.()
        }
        return status
      }, (task) => activeInstalls.set(target, {
        kind: 'workbench', assertInstallAllowed, assertDownloadAllowed, assertCurrent, requestSignal, task,
      }), onProgress, signal)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  /**
   * 装好以后接着写设置。写设置在安装队列外面做：要问账号、签密钥，不该让排在后面的别的安装干等。
   * 设置没写成不算装失败（程序已经在了），那句话交给界面另说。
   */
  async function install(
    target: AntigravityTarget,
    resolveKey: AntigravityKeyResolver,
    onProgress?: (progress: AntigravityProgress) => void,
    requestSignal?: AbortSignal,
    onInstallFailure?: (error: unknown) => void,
  ): Promise<AntigravityInstallResult> {
    if (target !== 'cli' && target !== 'desktop') throw new Error('未知的 Antigravity 安装项')
    assertSupported()
    const signal = requestSignal ? AbortSignal.any([shutdown.signal, requestSignal]) : shutdown.signal
    signal.throwIfAborted()
    const active = activeInstalls.get(target)
    // 不能让另一个入口取消当前请求，或在自己点过取消后接着用另一轮的结果写设置。
    if (active && (active.kind === 'workbench' || active.requestSignal !== requestSignal)) throw new Error(otherInstallMessage)
    // 只数队列真正执行、又不是客户取消的那一次。排队时退出、复用同一次安装的点击和装好后的设置都不另计。
    async function installNow(): Promise<void> {
      try {
        await (target === 'cli' ? installCliNow(onProgress, undefined, signal) : installDesktopNow(onProgress, undefined, signal))
      } catch (error) {
        if (!signal.aborted) onInstallFailure?.(error)
        throw error
      }
    }
    await (active?.task ?? queueInstall(target, installNow,
      (task) => activeInstalls.set(target, { kind: 'classic', task, requestSignal }),
      onProgress, signal,
    ))
    // 系统安装器已经开始时不打断它，等它回来也不再替已退出的应用签密钥、改配置。
    signal.throwIfAborted()
    // Mac 上命令行装好了，让客户自己开的终端能直接敲 agy（同以前，只是那一段不再读设置）。
    if (target === 'cli') await ensureCliOnPath()
    signal.throwIfAborted()
    // 选了官方账号：装好就完，不签密钥、不写设置，打开后客户用自己的 Google 账号登录。
    if (officialSelected()) return { status: await inspect() }
    onProgress?.({ target, phase: 'configuring', percent: null })
    let configureError: string | undefined
    // 签密钥要等网络，写又要排在别的写后面：这中间换了账号，上一个账号的那把不写（#2375 B01），同后台跟的那一步。
    const owner = deps.accountOwner?.() ?? null
    const assertOwner = () => {
      signal.throwIfAborted()
      if ((deps.accountOwner?.() ?? null) !== owner) throw new Error(staleAccountMessage)
    }
    try {
      assertSameUser()
      await configureForUse(resolveKey, { assertBeforeWrite: assertOwner })
    } catch (error) {
      configureError = errorText(error)
      // 记整个错（运行日志会带上 cause）：上屏的是中文那句，被掐断还是报错退出、stderr 写了什么在 cause 里。
      log('warn', 'antigravity.settings.failed', 'Antigravity 已装好，设置没写成', { target, error })
    }
    const status = await inspect()
    return configureError === undefined ? { status } : { status, configureError }
  }

  /** 只写设置：签一把、按当时的型号重写一遍。 */
  async function configure(resolveKey: AntigravityKeyResolver): Promise<AntigravityStatus> {
    assertSupported()
    assertSameUser()
    await configureForUse(resolveKey)
    return inspect()
  }

  /**
   * 首页卡上的「切回官方账号 / 改用当前账号」。先记下客户选的（之后打开、后台跟都照它），再动设置：
   * - official：撤掉星芒写的那份设置，Antigravity 回到谷歌登录。不用登录星芒、不签密钥。
   * - account：按当前账号签一把、写下去，同点「打开」写的那一份。签不到（服务暂时不可用）照样算选好了，
   *   卡上写「待连接」，那句原因交给界面，下次点「打开」再写。
   * 命令行和桌面端读的是同一份设置，两张卡一起切。
   */
  async function switchSource(target: AccountSourceTarget, resolveKey: AntigravityKeyResolver, onlyIfAnotherAccount = false): Promise<AntigravitySourceSwitchResult> {
    if (target !== 'account' && target !== 'official') throw new Error('未知的账号来源')
    assertSupported()
    assertSameUser()
    if (!deps.saveAccountSource) throw new Error(switchUnavailableMessage)
    const previous: AccountSourceTarget = officialSelected() ? 'official' : 'account'
    let guard: AntigravityEnvironmentWriteOptions | undefined
    let verified: AntigravityStatus | undefined
    if (onlyIfAnotherAccount) {
      if (!deps.preserveAccount || target !== 'account' || previous !== 'account') throw new Error(changedSettingsMessage)
      const checked = await accountSettings()
      const original = checked.values
      if (checked.source !== 'other' || !original) throw new Error(changedSettingsMessage)
      guard = {
        assertBeforeWrite: checked.assertCurrent,
        follow: { action: 'switch-account', previous: checked.previous },
        async verifySwitch(environment, outcome) {
          // planAntigravityConfigWrite leaves the entire models block intact when the menu is unchanged.
          // A rollback must match both blocks, including customer labels and any later edits.
          const written: AntigravityConfigBlocks = buildAntigravityConfigBlocks(environment)
          if (original.AGY_LLM_GATEWAY_MODELS === environment.AGY_LLM_GATEWAY_MODELS) written.models = checked.previous.models
          try {
            const status = await inspectAccountSettings()
            if (!status.configured || !sameJsonValue(await readSettingsBlocks(), written)) throw new Error(unverifiedSwitchMessage)
            checked.assertCurrent()
            verified = status
          } catch (error) {
            if (outcome === 'written') {
              try {
                await (deps.writeSettingsFile ?? writeAntigravityConfigFile)(original, {
                  homeDirectory: userHome, platform, follow: { action: 'switch-account', previous: written },
                })
              } catch {
                throw new Error('未能确认 Antigravity 已改用当前账号，也无法安全恢复原设置。请先核对 Antigravity 的账号设置。')
              }
            }
            throw error
          }
        },
      }
    }
    // 先记下再撤：排着队的写设置（打开、装好、后台跟各自要先签密钥）轮到时看到的就是官方账号，不再写。
    await deps.saveAccountSource(target)
    if (target === 'official') {
      let cleared: { outcome: AntigravityEnvironmentClearOutcome, restored: boolean }
      try {
        cleared = await clearManagedSettings()
      } catch (error) {
        // 没撤干净（设置文件读不懂、写不进，以前那份撤不掉）：Antigravity 可能还连着中转，卡上不能写「官方账号」
        // （#2375 O2）。退回原来选的，卡片照实显示，客户看到报错再点一次。改用当前账号那一头不退：签不到照样算选好了，
        // 卡上写「待连接」本来就是实情。
        if (previous !== target) await restoreAccountSource(previous)
        throw error
      }
      log('info', 'antigravity.settings.official', 'Antigravity 已切回官方账号', { ...cleared })
      const status = await inspect()
      if (cleared.restored) return { status, message: restoredExternalMessage }
      return { status, message: status.external ? externalInUseMessage : switchedToOfficialMessage }
    }
    guard?.assertBeforeWrite?.()
    const { outcome } = await configureNow(resolveKey, guard)
    log('info', 'antigravity.settings.account', 'Antigravity 已改用当前账号', { outcome })
    return { status: verified ?? await inspect(), message: switchedToAccountMessage }
  }

  /** 切换没做完时退回原来选的那一个；退不回只记一笔，报给客户的还是切换那一步的原因。 */
  async function restoreAccountSource(source: AccountSourceTarget): Promise<void> {
    try {
      await deps.saveAccountSource?.(source)
    } catch (error) {
      log('warn', 'antigravity.settings.source-restore-failed', '切回官方账号没做完，原来选的账号也没记回去', { error: errorText(error) })
    }
  }

  /** IPC 那一层注册通道时交来自动签发那一档的取密钥，撤通道时交 null（同 bindToolRouteAccount）。 */
  function bindFollowKey(resolveKey: AntigravityKeyResolver | null): void {
    followKey = resolveKey
  }

  /**
   * 换了账号、换了线路以后回头看一眼（复查 A 第 1 轮第 3 条）。设置写进了 Antigravity 自己的设置文件，客户以后
   * 从开始菜单、程序坞、自己开的终端打开 Antigravity 都用它，所以不能只在点「打开」时写：
   * 换了账号还扣上一个账号的钱，「自动」换了线路它还连旧线路。
   *
   * 只跟星芒写的那份（antigravityEnvironmentLine 认得出地址是中转的），客户自己接的别的网关不碰；两样都没装、
   * 没登录、管理员身份打开的星芒都不看。密钥按需签的原则不变：只有这台电脑上已经写过星芒的设置才可能替新账号
   * 签一把，没用过 Antigravity 的客户不会因此多签。跟不上（签不到、写不进）只记日志，不挡别的工具，首页那张卡
   * 显示「待连接」，客户点「打开」时再写。
   */
  function follow(reason: AntigravityFollowReason): Promise<void> {
    if (followRound) {
      followAgain = reason
      return followRound
    }
    const round = (async () => {
      let next: AntigravityFollowReason | null = reason
      try {
        while (next) {
          followAgain = null
          await followOnce(next)
          next = followAgain
        }
      } finally {
        // 最后一次看完和这里之间没有 await：之后再叫的另起一轮，不会挂在一个已经不再回头看的轮次上。
        followRound = null
      }
    })()
    followRound = round
    return round
  }

  async function followOnce(reason: AntigravityFollowReason): Promise<void> {
    // 管理员身份打开的星芒不碰当前用户的设置（同 assertSameUser）；两样都没装的不看：没用 Antigravity 的客户
    // 换账号、换线路，不该替它签密钥，也不该去问以前那份环境变量。
    if (!settingsInReach()) return
    // 客户选了自己的 Google 账号：换了星芒账号、换了线路都跟它无关，不签、不写。
    if (officialSelected()) return
    const owner = deps.accountOwner?.() ?? null
    if (owner === null) return
    // 以前的版本写的那份先搬进设置文件、撤掉，下面照设置文件算；撤不掉（已记日志）照样往下跟设置文件。
    await retireLegacySettings().catch(() => undefined)
    let plan: AntigravityFollowPlan
    let previous: AntigravityConfigBlocks
    try {
      previous = await readSettingsBlocks()
      const values = antigravityConfigFollowValues(previous)
      if (!values || !isManagedSettings(values)) return
      const keys = await accountKeys()
      // 1.0 登录、换线都不能替客户换账号。缓存还没就绪或无法核对时同样不动。
      if (deps.preserveAccount && !keys?.includes(values.AGY_LLM_GATEWAY_API_KEY)) return
      plan = planAntigravityFollow(values, {
        gatewayBaseUrl: deps.gatewayBaseUrl(),
        routeSettled: deps.gatewayRouteSettled?.() ?? true,
        accountKeys: keys,
      })
    } catch (error) {
      log('warn', 'antigravity.settings.follow-failed', 'Antigravity 的设置这次没读出来，打开时会重新写', { reason, error: errorText(error) })
      return
    }
    if (plan.action === 'keep') return
    const assertOwner = () => {
      if ((deps.accountOwner?.() ?? null) !== owner) throw new Error('账号已变化，这次不改 Antigravity 的设置')
    }
    const resolveKey = followKey
    // 只记站点和线路，不记地址、不记密钥（I13）。
    const detail = { reason, kind: plan.action, from: plan.from, to: plan.to }
    try {
      assertOwner()
      let outcome: AntigravityEnvironmentWriteOutcome
      const write: AntigravityEnvironmentWriteOptions = { assertBeforeWrite: assertOwner, follow: { action: plan.action, previous } }
      if (plan.action === 'move-route') outcome = await writeSettings(plan.environment, write)
      // 还没接上账号（通道还没注册、或者已经撤了）：要签密钥的这次不做，下次换账号、换线路再看。
      else if (resolveKey) outcome = (await configureNow(resolveKey, write)).outcome
      else return
      log('info', 'antigravity.settings.followed', plan.action === 'move-route' ? 'Antigravity 的设置已换到当前连接线路' : 'Antigravity 的设置已换成当前账号', { ...detail, outcome })
      deps.onFollowed?.()
    } catch (error) {
      log('warn', 'antigravity.settings.follow-failed', 'Antigravity 的设置这次没跟上，打开时会重新写', { ...detail, error: errorText(error) })
    }
  }

  // 改写那一刻记下来（writeSettings、clearManagedSettings 里，不管是哪一步写的），开没开着到点「打开」时再看：那时开着的、
  // 起得比这早的拿不到新设置（开着的不重读设置文件）。写完才记，之后从开始菜单、桌面打开的都读到新的。撤以前那份环境变量时
  // 同样记，那次的系统通知被时限掐断的，补发完再记一遍（announceWindowsSettingsAgain）。
  // Mac 上不用记：星芒起的那一份认设置的指纹（macSpawn），别处打开的本来就带不上设置。
  async function noteWindowsSettingsWritten(): Promise<void> {
    if (platform === 'win32') await saveWindowsSettingsTime((deps.now ?? Date.now)())
  }

  async function restoreWindowsSettingsTime(): Promise<void> {
    if (!windowsTimeFile || pendingWindowsWrite !== undefined) return
    try {
      const raw = await readSafeUtf8File(windowsTimeFile, windowsTimeLabel, 16)
      const writtenAt = Number(raw)
      // 读盘期间可能已经跟随新线路改写。时钟拨回去后也不能一直要求客户重开。
      if (pendingWindowsWrite !== undefined) return
      const valid = raw === String(writtenAt) && Number.isSafeInteger(writtenAt) && writtenAt > 0
      pendingWindowsWrite = valid && writtenAt <= (deps.now ?? Date.now)() ? { writtenAt } : null
    } catch {
      log('warn', 'antigravity.settings.time-unreadable', '上次改写 Antigravity 设置的时间没读到')
    }
  }

  function saveWindowsSettingsTime(writtenAt: number | null): Promise<void> {
    pendingWindowsWrite = writtenAt === null ? null : { writtenAt }
    if (!windowsTimeFile) return Promise.resolve()
    // 补发通知和打开后的清理都不在配置写入队列里。按发生顺序落盘，记录失败也保留本次运行的判断。
    windowsTimeSave = windowsTimeSave.then(async () => {
      if (writtenAt === null) return removeSafeDataFile(windowsTimeFile, windowsTimeLabel)
      ensureSafeDataDirectory(path.dirname(windowsTimeFile), windowsTimeLabel)
      await writeAtomicSafeUtf8File(windowsTimeFile, String(writtenAt), windowsTimeLabel)
    }).catch(() => log('warn', 'antigravity.settings.time-not-saved', 'Antigravity 设置改写时间未能保存'))
    return windowsTimeSave
  }

  /**
   * Windows 上撤以前那份环境变量报错，再读一遍值其实已经撤掉（antigravity-windows-environment.ts 的 unannounced）：值算撤了，
   * 可那声通知被时限掐断，后面的窗口没收到，资源管理器可能还带着旧的，经它打开的 Antigravity 还用那份（它盖过设置文件）。
   * 另起一次只通知、不改值的，时限放宽到两分钟，不挡客户点的这一步往下走；打开桌面端也不等它（复查第 3 块 A7）。
   * 补发完再记一次改写时刻：在它之前从开始菜单打开的那一份拿的还是旧的，点「打开」时请客户先关掉。
   * 前一次还没发完又来一次：排在它后面再发一遍（这次改的值，前一次可能没赶上）。补发也没发完只记日志。
   */
  function announceWindowsSettingsAgain(error: unknown): void {
    log('warn', 'antigravity.settings.unannounced', '以前写的 Antigravity 设置已撤掉，系统通知没发完，在后台补发', { error })
    const round: Promise<void> = announceWindowsSettingsAfter(windowsAnnouncement).finally(() => {
      const saved = noteWindowsSettingsAnnounced()
      if (windowsAnnouncement === round) {
        windowsAnnouncement = null
        windowsLaunchedWhileAnnouncing = null
      }
      return saved
    })
    windowsAnnouncement = round
  }

  /**
   * 补发完记的改写时刻。补发期间星芒自己起过桌面端的，记到那次起之前为止：设置是直接交给那一份的，不靠这声通知，
   * 补发完不能把它当成旧的、下次点「打开」请客户关掉它。那次起之前从开始菜单打开的照旧算旧；起之后、补发完之前
   * 从开始菜单打开的认不出来，跟以前一样最坏是那一份还用旧设置。比这晚的改写（写设置、撤设置）照旧算数。
   */
  function noteWindowsSettingsAnnounced(): Promise<void> {
    if (platform !== 'win32') return Promise.resolve()
    const announcedAt = (deps.now ?? Date.now)()
    const launchedAt = windowsLaunchedWhileAnnouncing
    const settledAt = launchedAt === null ? announcedAt : Math.min(announcedAt, launchedAt)
    return saveWindowsSettingsTime(Math.max(pendingWindowsWrite?.writtenAt ?? settledAt, settledAt))
  }

  /** 等前一次补发发完再发这一次；发不完只记日志，不往外抛（打开桌面端那一步在等它）。 */
  async function announceWindowsSettingsAfter(previous: Promise<void> | null): Promise<void> {
    await previous
    try {
      await (deps.announceWindowsEnvironment ?? announceWindowsAntigravityEnvironment)({ platform })
      log('info', 'antigravity.settings.announced', '已补发 Antigravity 设置变化的系统通知')
    } catch (announceError) {
      log('warn', 'antigravity.settings.announce-failed', '补发的系统通知也没发完，从开始菜单打开的 Antigravity 可能还是旧设置', { error: announceError })
    }
  }

  /** 系统目录里那份 netstat.exe（I14，由固定解析器给出，不查 PATH），核调试口是谁在听用。 */
  function windowsNetstat(): string {
    return deps.resolveNetstatExecutable?.() ?? windowsSystemExecutable('netstat.exe', env, platform)
  }

  /** 开着的这一份各个进程什么时候起的；没开着是空数组，看不出来是 null。 */
  async function windowsDesktopProcesses(executable: string): Promise<Array<number | null> | null> {
    try {
      const powershell = deps.resolvePowerShellExecutable?.() ?? resolveWindowsPowerShellExecutable()
      const result = await execute({
        executable: powershell,
        argv: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodeWindowsPowerShellCommand(buildAntigravityDesktopWindowsProcessScript())],
      }, { env: trustedCommandEnvironment(), trustedOnly: true, timeoutMs: probeTimeoutMs, maxOutputBytes: maximumProbeBytes, windowsHide: true })
      return parseAntigravityDesktopWindowsProcesses(result.stdout, executable)
    } catch (error) {
      log('warn', 'antigravity.desktop.process-probe-failed', '没看出 Antigravity 开没开着', { error: errorText(error) })
      return null
    }
  }

  async function macDesktopProcesses(bundle: string): Promise<number[] | null> {
    try {
      const result = await execute({ executable: '/bin/ps', argv: ['-axo', 'pid=,comm='] }, {
        env: commandEnvironment(env), trustedOnly: false, timeoutMs: probeTimeoutMs, maxOutputBytes: 4 * 1024 * 1024,
      })
      return parseAntigravityDesktopMacProcesses(result.stdout, bundle)
    } catch (error) {
      log('warn', 'antigravity.desktop.process-probe-failed', '没看出 Antigravity 开没开着', { error: errorText(error) })
      return null
    }
  }

  /** Mac 上打开前核对：谷歌团队的 Developer ID、bundle id 对得上，整个包都核（同外部客户端）。 */
  async function verifyMacDesktop(bundle: string): Promise<string> {
    try {
      await execute({
        executable: '/usr/bin/codesign',
        argv: darwinDeveloperIdVerificationArgv(antigravityDesktopMacTeamIdentifier, bundle, { deep: true, bundleIdentifier: antigravityDesktopMacBundleIdentifier }),
      }, { env: commandEnvironment(env), trustedOnly: false, timeoutMs: darwinDeepVerificationTimeoutMs, maxOutputBytes: maximumProbeBytes })
    } catch (error) {
      if (refusedByCodesign(error)) {
        log('warn', 'antigravity.desktop.signature-refused', 'Antigravity 的签名没核过，不打开', { error: errorText(error) })
        throw new Error(desktopNotOfficialMessage, { cause: error })
      }
      throw error
    }
    // 签名封住了 Info.plist，核过以后读到的主程序名才算数。
    const result = await execute({
      executable: '/usr/bin/plutil',
      argv: ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', path.posix.join(bundle, 'Contents', 'Info.plist')],
    }, { env: commandEnvironment(env), trustedOnly: false, timeoutMs: probeTimeoutMs, maxOutputBytes: maximumProbeBytes })
    const name = result.stdout.trim()
    const executable = path.posix.join(bundle, 'Contents', 'MacOS', name)
    if (!isPlainBundleExecutableName(name) || !isPlainFile(executable)) throw new Error(desktopNotOfficialMessage)
    return executable
  }

  async function launchSettings(resolveKey: AntigravityKeyResolver, fingerprint?: string) {
    const official = officialSelected()
    if (!official) {
      const owner = fingerprint ? deps.accountOwner?.() : undefined
      return { official, owner, ...await configureForUse(resolveKey, { launch: true, fingerprint }) }
    }
    if (fingerprint !== undefined) throw new Error(changedSettingsMessage)
    // 1.0 切回 Google 时已清过一次。后来客户另放进去的配置不能在打开时再清掉。
    const outcome = deps.preserveAccount ? 'unchanged' as const : (await clearManagedSettings()).outcome
    return { official, outcome, environment: null, fingerprint: officialFingerprint, owner: undefined }
  }

  // 等进程探测、中文词表期间，账号缓存和文件都可能变。最后一次读放在等完账号缓存之后。
  async function assertKeptSettings(expected: string, owner: string | null | undefined): Promise<void> {
    const checked = await accountSettings()
    if (owner !== deps.accountOwner?.()) throw new Error(staleAccountMessage)
    if (checked.source !== 'other' || !checked.values || antigravityEnvironmentFingerprint(checked.values) !== expected) throw new Error(changedSettingsMessage)
    const values = antigravityConfigFollowValues(await readSettingsBlocks())
    checked.assertCurrent()
    if (!values || antigravityEnvironmentFingerprint(values) !== expected) throw new Error(changedSettingsMessage)
  }

  async function openDesktopOnWindows(resolveKey: AntigravityKeyResolver, expected?: string): Promise<AntigravityDesktopLaunchResult> {
    const executable = windowsDesktopExecutable()
    if (!executable) throw new Error(desktopNotInstalledMessage)
    // 先写设置再看开没开着：写进设置文件，客户之后从开始菜单、桌面打开的也读到新设置。
    // 官方账号时反过来，先撤掉星芒写的那份（多半上次切换时已经撤了，这次答 unchanged），撤了同样请开着的那一份先关掉。
    const { official, environment, outcome, owner } = await launchSettings(resolveKey, expected)
    // 撤以前那份环境变量的那声通知没发完、正在补发时不等它（复查第 3 块 A7：升级后第一次打开，以前要干等最长两分钟）。
    // 打开的这一份设置是直接交给它的，不靠这声通知；下面记下这次起的时刻，补发完记改写时刻时不把它当成旧的。
    await restoreWindowsSettingsTime()
    const processes = await windowsDesktopProcesses(executable)
    const running = processes === null ? null : processes.length > 0
    // 第二个进程会把焦点交给第一个就退出。照旧打开时，启动时间证明不了第一个拿的是客户确认的那份。
    if (expected && running !== false) return { opened: false, closeFirst: true }
    // 开着的里头有起得比最近一次改写早的（这次刚改的，或者之前装、打开命令行、后台跟时改的）：它拿的是旧的（或没有），请客户先关掉。
    // 启动时间读不出来的也算早。主程序和它的辅助进程同名同路径，只要主程序早就算早。
    // 看不出开没开着就照常打开：开着的话第二个自己退出、把原来的叫到前面，最坏是客户看到的还是旧设置，不会开出两个。
    const pending = pendingWindowsWrite
    if (pending && processes?.some((startedAt) => startedAt === null || startedAt <= pending.writtenAt)) {
      return { opened: false, closeFirst: true }
    }
    // yoyo 11-23「Antigravity 免核签名」：装好的 Antigravity.exe 本身没有签名（只有安装包有），打开前不核
    // 程序签名；装的时候安装包照核。
    // yoyo 12-04「反重力Windows中文」：星芒直接起它（同 Mac、同打开命令行），不再交给资源管理器，因为资源管理器
    // 带不上换中文要的调试口参数。资源管理器那样打开原本还多一层保险：万一星芒没认出自己是以管理员身份运行的，
    // Antigravity 也不跟着带上管理员权限。这层没了，跟打开命令行那条一样只靠 assertSameUser（认出是管理员身份的不让开）。
    // 设置文件它自己会读；同一份设置另外放在环境里直接交给它（密钥不进命令行参数），盖过星芒自己启动时从资源管理器
    // 继承来的旧环境变量；官方账号时把那份旧的剔掉。
    // 已经开着时不带口：第二个自己退出、把原来的叫到前面，口开不起来。原来那个要是星芒这次运行里带口起的，
    // 送脚本的连接还挂着，照旧是中文；客户自己开的那个照旧英文，关掉再从星芒打开才换。
    const chinese = running === true ? null : await prepareDesktopChinese()
    if (expected) await assertKeptSettings(expected, owner)
    const launchedAt = (deps.now ?? Date.now)()
    await launchDesktop({
      executable,
      argv: chinese ? buildAntigravityDesktopDebugArguments(chinese.port) : [],
      cwd: userHome,
      env: environment ? withAntigravityEnvironment(commandEnvironment(env), environment) : withoutManagedAntigravityEnvironment(commandEnvironment(env), removedRemainder),
      windowsHide: false,
    }, chinese, (port) => resolveWindowsAntigravityDebugPortListeners(port, { env, netstatExecutable: windowsNetstat(), run: execute }), isPortOpen)
    if (windowsAnnouncement) windowsLaunchedWhileAnnouncing ??= launchedAt
    // 启动途中可能又换了线路，哪怕两笔落在同一毫秒，也只能消掉刚才核对过的那一笔。
    if (processes !== null && pending && pending === pendingWindowsWrite) await saveWindowsSettingsTime(null)
    log('info', 'antigravity.desktop.opened', '已打开 Antigravity', { running, outcome, official, chinese: chinese !== null })
    return { opened: true }
  }

  /** 读随包词表、拼好要送进窗口的那段；读不出来（包被改过、拷错了）只记一笔，照旧英文。 */
  function readDesktopChineseInjection(): Promise<string | null> {
    const packPath = deps.desktopChinesePackPath
    if (!packPath) return Promise.resolve(null)
    desktopChineseInjection ??= readBundledAntigravityChinesePack(packPath).then(
      (pack) => buildAntigravityChineseInjection(buildAntigravityChineseDictionary(pack, 'deep')),
      (error: unknown) => {
        log('warn', 'antigravity.desktop.chinese.unavailable', '中文词表读不出来，Antigravity 照旧英文', { error: errorText(error) })
        return null
      },
    )
    return desktopChineseInjection
  }

  /** 这次打开要不要带调试口：词表读得出、口挑得出才带，否则照旧不带（英文）。 */
  async function prepareDesktopChinese(): Promise<{ port: number, injection: string } | null> {
    const injection = await readDesktopChineseInjection()
    if (!injection) return null
    try {
      return { port: await pickDebugPort(), injection }
    } catch (error) {
      log('warn', 'antigravity.desktop.chinese.skipped', 'Antigravity 没换成中文，照旧英文', { reason: 'no-port', error: errorText(error) })
      return null
    }
  }

  function stopChinese(): void {
    desktopChinese?.stop()
    desktopChinese = null
  }

  /**
   * 新起了一份带口的 Antigravity：上一份的连接撤掉（它要么已经退了，要么是这次被关掉重开的），等这一份把口开起来、
   * 核对过是它在听，再送换字脚本。不知道起来的是哪个进程，就没法核对口上听的是不是它，什么都不送。
   */
  async function launchDesktop(
    plan: AntigravityDetachedLaunchPlan,
    chinese: { port: number, injection: string } | null,
    resolveListeners: (port: number) => Promise<AntigravityDebugPortListener[]>,
    portOpen?: (port: number) => Promise<boolean>,
  ): Promise<number | null> {
    shutdown.signal.throwIfAborted()
    // 进程可能把焦点交给已有实例就退出。按这次启动自己的连接释放，不靠可能被复用的进程号。
    let exited = false
    let owned: AntigravityDesktopChineseWatch | null = null
    const pid = await launchProcess(plan, () => {
      exited = true
      if (owned && desktopChinese === owned) stopChinese()
    })
    if (exited || shutdown.signal.aborted) return null
    if (!chinese) return pid
    stopChinese()
    if (pid === null) {
      log('warn', 'antigravity.desktop.chinese.skipped', 'Antigravity 没换成中文，照旧英文', { reason: 'no-process-id' })
      return null
    }
    owned = watchDesktopChinese({
      port: chinese.port,
      processId: pid,
      injection: chinese.injection,
      resolveListeners,
      ...(portOpen ? { portOpen } : {}),
      log,
    })
    desktopChinese = owned
    return pid
  }

  async function openDesktopOnMac(resolveKey: AntigravityKeyResolver, expected?: string): Promise<AntigravityDesktopLaunchResult> {
    const bundle = macDesktopBundle()
    if (!bundle) throw new Error(desktopNotInstalledMessage)
    const executable = await verifyMacDesktop(bundle)
    const settings = await launchSettings(resolveKey, expected)
    const { official, environment } = settings
    const fingerprint = environment ? antigravityEnvironmentFingerprint(environment) : settings.fingerprint
    const running = await macDesktopProcesses(bundle)
    if (expected && running === null) return { opened: false, closeFirst: true }
    if (running?.length) {
      // 开着的就是星芒带着同一份设置起的那一个：只把它叫到前面。别的（客户自己从程序坞开的、设置后来变了的）
      // 拿不到这次的设置，请客户先关掉。官方账号时也只认星芒不带设置起的那一个：星芒重启过以后认不出开着的那一份
      // 当初带没带中转设置，宁可请客户关掉重开一次。
      const ours = macSpawn !== null && macSpawn.bundle === bundle && macSpawn.fingerprint === fingerprint && running.includes(macSpawn.pid)
      if (!ours) return { opened: false, closeFirst: true }
      if (expected) await assertKeptSettings(expected, settings.owner)
      await execute({ executable: '/usr/bin/open', argv: ['-a', bundle] }, {
        env: commandEnvironment(env), trustedOnly: false, timeoutMs: probeTimeoutMs, maxOutputBytes: maximumProbeBytes,
      })
      log('info', 'antigravity.desktop.focused', 'Antigravity 已经开着，叫到了前面')
      return { opened: true }
    }
    // 直接起主程序，设置文件它自己会读，同一份另外放在环境里交给它（密钥不进命令行参数）。从程序坞、访达打开的
    // 也读设置文件，可带不上调试口，所以上面认得出自己起的那一个。
    const chinese = await prepareDesktopChinese()
    if (expected) await assertKeptSettings(expected, settings.owner)
    const pid = await launchDesktop({
      executable,
      argv: chinese ? buildAntigravityDesktopDebugArguments(chinese.port) : [],
      cwd: userHome,
      env: environment ? withAntigravityEnvironment(commandEnvironment(env), environment) : withoutManagedAntigravityEnvironment(commandEnvironment(env)),
      windowsHide: false,
    }, chinese, (port) => resolveMacAntigravityDebugPortListeners(port, { env, run: execute }))
    macSpawn = pid === null || !fingerprint ? null : { bundle, pid, fingerprint }
    log('info', 'antigravity.desktop.opened', '已打开 Antigravity', { chinese: chinese !== null, official })
    if (!chinese) stopChinese()
    return { opened: true }
  }

  /**
   * 排进安装队列；accountWork 是点的时候那个账号（#1085 的 scoped-queued）：排着队时换了账号就出队，
   * 轮到它时账号换过就一行都不跑，免得拿新账号的密钥替上一个账号打开。
   */
  function enqueueForAccount<T>(key: string, task: () => Promise<T>, accountWork?: QueuedAccountWork): Promise<T> {
    if (!accountWork) return deps.enqueue(key, task)
    return deps.enqueue(key, () => accountWork.run(task), { signal: accountWork.signal })
  }

  /** 带着设置打开桌面端。和装、卸载排同一队（I11）：装到一半时不会从换了一半的位置起。 */
  function openDesktop(resolveKey: AntigravityKeyResolver, accountWork?: QueuedAccountWork, expected?: string): Promise<AntigravityDesktopLaunchResult> {
    try {
      assertSupported()
      assertSameUser()
    } catch (error) {
      return Promise.reject(error)
    }
    return enqueueForAccount(antigravityDesktopLaunchQueueKey, () => platform === 'win32' ? openDesktopOnWindows(resolveKey, expected) : openDesktopOnMac(resolveKey, expected), accountWork)
  }

  async function openCliNow(workspace: string, resolveKey: AntigravityKeyResolver, expected?: string): Promise<void> {
    const target = cliTarget()
    if (!target || !cliInstalled()) throw new Error(cliNotInstalledMessage)
    if (platform === 'win32') {
      try {
        await (deps.verifyWindowsCli ?? ((filePath: string) => verifyOfficialNativeCliFile('antigravity', filePath)))(target.executablePath)
      } catch (error) {
        log('warn', 'antigravity.cli.signature-refused', 'Antigravity 命令行的签名没核过，不打开', { error: errorText(error) })
        throw new Error(cliNotOfficialMessage, { cause: error })
      }
      // agy 自己读设置文件；星芒自己的环境是它启动那一刻从资源管理器继承的，可能还带着以前写的那四个变量（它们盖过
      // 设置文件），所以这次的设置也直接交给终端，同名的旧值整组换掉。官方账号时撤掉星芒写的那份，继承来的旧值也不交给终端。
      const { environment, owner } = await launchSettings(resolveKey, expected)
      const terminalEnv = environment
        ? withAntigravityEnvironment(deps.terminalEnvironment(env), environment)
        : withoutManagedAntigravityEnvironment(deps.terminalEnvironment(env), removedRemainder)
      if (expected) await assertKeptSettings(expected, owner)
      await (deps.launchWindowsTerminal ?? launchCliPowerShell)({
        executable: target.executablePath,
        argv: [],
        workspace,
        title: 'Antigravity 命令行 · 星芒AI',
        env: terminalEnv,
      })
      log('info', 'antigravity.cli.opened', '已打开 Antigravity 命令行')
      return
    }
    const cpu = architecture === 'arm64' ? 'arm64' : 'x64'
    try {
      await (deps.verifyMacosCli ?? verifyDarwinAntigravityCli)(target.executablePath, cpu, (plan) => execute(
        { executable: plan.executable, argv: plan.argv },
        { env: commandEnvironment(env), trustedOnly: false, timeoutMs: plan.timeoutMs, maxOutputBytes: maximumProbeBytes },
      ))
    } catch (error) {
      log('warn', 'antigravity.cli.signature-refused', 'Antigravity 命令行的签名没核过，不打开', { error: errorText(error) })
      throw new Error(cliNotOfficialMessage, { cause: error })
    }
    // agy 自己读设置文件，「终端」的启动脚本里不另写密钥。官方账号时撤掉星芒写的那份，agy 回到谷歌登录。
    // 启动文件那一段只管让客户自己开的终端能直接敲 agy。
    await ensureCliOnPath()
    const { environment, owner } = await launchSettings(resolveKey, expected)
    const terminal = deps.terminalEnvironment(env)
    // Terminal starts a login shell. Clear its overrides in the launcher, never persist a gateway key in the script.
    const clearInherited = deps.preserveAccount && environment !== null
    const terminalEnv = clearInherited ? withoutAntigravityEnvironment(terminal)
      : environment ? terminal : withoutManagedAntigravityEnvironment(terminal)
    if (expected) await assertKeptSettings(expected, owner)
    await (deps.launchMacosTerminal ?? launchMacosTerminal)({
      executable: target.executablePath, argv: [], workspace, env: terminalEnv,
      ...(clearInherited ? { clearedEnvironmentKeys: antigravityGatewayVariableNames } : {}),
    })
    log('info', 'antigravity.cli.opened', '已打开 Antigravity 命令行')
  }

  /** 在客户选的文件夹里开一个终端跑 agy。和别的命令行工具一样排进安装队列，前缀 cli:launch:（I11）。 */
  function openCli(workspace: string, resolveKey: AntigravityKeyResolver, accountWork?: QueuedAccountWork, expected?: string): Promise<void> {
    try {
      assertSupported()
      assertSameUser()
      if (deps.assertWorkspace) deps.assertWorkspace(workspace)
      else assertWorkspaceDirectory(workspace, platform, '项目文件夹不存在，请重新选择')
    } catch (error) {
      return Promise.reject(error)
    }
    return enqueueForAccount(antigravityCliLaunchQueueKey(workspace, platform), () => openCliNow(workspace, resolveKey, expected), accountWork)
  }

  function dispose(): void {
    shutdown.abort(new Error('星芒正在退出'))
    stopChinese()
  }

  return { inspect, inspectForWorkbench, installForWorkbench, install, configure, switchSource, openDesktop, openCli, bindFollowKey, follow, dispose }
}

export type AntigravityService = ReturnType<typeof createAntigravityService>
