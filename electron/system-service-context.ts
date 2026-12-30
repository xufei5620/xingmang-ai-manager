// 系统服务各簇共用的那一份上下文（#1070 第 2 步，从 system-service.ts 的 createSystemService 开头原样搬来）：
// 选项解析成实际用的那一份（测试注入的替身或缺省实现）、几份记录文件、安装和保存配置的排队，以及只靠这些
// 就能做的几样（找命令、跑 --version、下载加速、临时目录、装之前看盘）。后面各簇搬出 system-service.ts 时
// 都拿这一份，不再各自去翻 serviceOptions，簇与簇之间也不互相 import。
//
// 这里只 import system-service.ts 的类型：值要是也从那边拿，两个文件就互相 require 了。
import { runtimeRestartState } from './runtime-restart-state'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createMacCodexSettings, readToolSettings } from './agents/codex-settings'
import { noteModelProbeFailure } from './ai-request-quota'
import type { AppSettingsStore } from './app-settings'
import { readBoundedResponseText } from './bounded-response'
import { cliCatalog, type ProviderId } from './catalog'
import {
  describeOccupiedUpdateFailure,
  fileLockErrorCode,
  probeRunningCliProcesses,
  type OccupiedUpdateFailureInput,
} from './cli-process-probe'
import { CliUpdateHistoryStore } from './cli-update-history'
import { defaultProviderConfigRoots } from './codex-home'
import type { CodexRemoteReleaseAction } from './codex-remote-service'
import {
  commandEnvironment,
  findExecutable,
  isTrustedHighIntegrityExecutable,
  primeTrustedHighIntegrityExecutable,
  redactCommandText,
  runCommand,
  trustedCommandEnvironment,
  type WindowsPackageManager,
} from './command-runner'
import { inspectProviderConfig, type NativeConfigInspection } from './config-files'
import type { DesktopBucketOptions } from './desktop-package-bucket'
import { createMacosDesktopLatestVersionLookup } from './macos-desktop-app-update'
import { describeInsufficientDiskSpace, readDiskSpace, tightestDiskSpace } from './disk-space'
import type { DownloadAccelerationLease } from './download-acceleration'
import { ExternalClientOwnershipStore } from './external-client-ownership'
import { installGitRuntime as installGitForWindows } from './git-runtime-install'
import { InstallCancellationRegistry } from './install-cancellation'
import { InstallationQueue, resolveInstallationQueueClaims } from './installation-queue'
import { installLinuxNodeRuntime } from './linux-node-runtime'
import { launchLinuxTerminal } from './linux-terminal'
import { managedCliRoot, managedNpmPrefix } from './managed-cli-paths'
import { inspectMacosCodexApp } from './macos-codex-app'
import { installMacGitRuntime } from './macos-git-install'
import { installDarwinNodeRuntime, resolveDarwinPreferredNodeDirectory } from './macos-node-runtime'
import { launchMacosTerminal } from './macos-platform'
import { parseModelIds } from './models'
import { isServiceUnavailableResponse, parsesAsJsonObject } from './network-failure'
import { NewApiNetworkError } from './new-api-client'
import {
  inspectWindowsRestartRequired,
  installNodeRuntime as installNodeRuntimeLts,
} from './node-runtime'
import { fetchOfficialChatGptUsage } from './official-account-usage'
import { pastedApiKeyFormatMessage } from './pasted-api-key'
import { sameLocalPathIdentity } from './path-identity'
import { describeProbeFailure } from './probe-failure'
import { ProjectInstructionsStateStore } from './project-instructions'
import {
  inspectInstalledPythonRuntime,
  installPythonRuntime as installPythonRuntime312,
} from './python-runtime'
import { modelProbeFailurePrefix } from './relay-quota-failure'
import { environmentHasProxy } from './relay-no-proxy'
import { relayStatusProbeUrl } from './relay-status-probe'
import { createRelayEndpointRoutingSnapshot, relayApiProbeBaseUrl, relaySiteForProviderBaseUrl, type RelaySite } from './relay-sites'
import { carryRequestDiagnostics, noteRequestDiagnostics, responseDiagnostics, type RequestDiagnostics } from './request-diagnostics'
import { bypassClosedLoopbackProxies, describeDroppedProxies, probeLoopbackProxy } from './stale-proxy-environment'
import { redactHomeDirectory } from './startup-log'
import type { SystemServiceOptions, ToolStatus } from './system-service'
import { toolConfigIdentity, ToolConfigOwnershipStore } from './tool-config-ownership'
import { createNpmGlobalRootLookup, resolveCliCommand, resolveCliInstallation, type CliInstallation } from './tool-installation'
import { createToolRouteFollowStore } from './tool-route-follow-state'
import { createTrustedTemporaryDirectory } from './trusted-temp'
import { createCliTerminalAccess } from './windows-cli-shell-access'
import { launchCliPowerShell } from './windows-elevation'
import { readWindowsLivePath } from './windows-live-path'
import { resolveWindowsMachinePaths } from './windows-machine-paths'
import { inspectWindowsExecutableMachine } from './windows-processor'
import { createWorkbenchCliPathReader } from './workbench-cli-paths'

/** 刚跑完的一轮扫描在这么久以内可以直接复用（见 createScanCoalescer）。 */
export const scanReuseMs = 15_000

function firstOutputLine(stdout: string, stderr: string): string | null {
  return `${stdout}\n${stderr}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
    ?.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '') ?? null
}

/**
 * Every darwin Grok post-install and uninstall codesign verification runs through
 * this rather than the plain commandEnvironment() baseline used elsewhere to locate an
 * installation. The result decides whether a just-installed or about-to-be-removed
 * Grok binary is the genuine xAI build, so it must not run in an environment the
 * caller can still shape after the fact — the same reasoning macos-codex-app.ts and
 * resolveCliCommand's darwin staging path already apply for Codex.
 *
 * executeCommand is threaded through explicitly, rather than closed over, so this
 * stays a top-level function callable — and testable — from outside
 * createSystemService's closure.
 */
export function buildDarwinTrustedVerificationRunner(
  executeCommand: typeof runCommand,
): (spec: { executable: string; argv: readonly string[] }) => Promise<{ stdout: string; stderr: string }> {
  return async (spec) => {
    const result = await executeCommand(spec, {
      env: trustedCommandEnvironment(),
      timeoutMs: 8_000,
      maxOutputBytes: 1024 * 1024,
    })
    return { stdout: result.stdout, stderr: result.stderr }
  }
}

export function buildToolStatusFromSettled(result: PromiseSettledResult<ToolStatus>): ToolStatus {
  if (result.status === 'fulfilled') return result.value
  return {
    installed: false,
    version: null,
    path: null,
    installDirectory: null,
    detectionFailed: true,
    detectionError: describeProbeFailure(result.reason),
  }
}

/**
 * 「保存前读到的那份配置一点没动」只有这一个口径：检测模型期间被人改了就不写；写失败以后，
 * 也只有这样才把来源原样放回。修改时间也要一样：回滚会把内容照原样写回去，身份和型号都对得上，
 * 可那几个文件毕竟被这次保存动过，按「写到一半」处理，照旧留着保护。
 */
export function sameNativeConfigSnapshot(before: NativeConfigInspection, current: NativeConfigInspection): boolean {
  return toolConfigIdentity(current) === toolConfigIdentity(before) && current.updatedAt === before.updatedAt && current.model === before.model
}

const maximumModelResponseBytes = 1024 * 1024
const modelAccessCacheMaxEntries = 32

export function modelAccessCacheKey(apiKey: string): string {
  return createHash('sha256').update(apiKey, 'utf8').digest('hex')
}

function safeRelayErrorMessage(value: string, apiKey: string): string {
  return redactCommandText(value, [apiKey])
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500)
}

export function createServiceContext(store: AppSettingsStore, serviceOptions: SystemServiceOptions) {
  const windowsExecutionMode = serviceOptions.windowsExecutionMode ?? 'trusted-only'
  const platform = serviceOptions.platform ?? process.platform
  const providerRoots = serviceOptions.providerRoots ?? defaultProviderConfigRoots()
  // 自动配置、换线和还原可能早于首次打开智能体页。只在确实改了 Codex 后才把两份摘要依序登记，
  // 不在磁盘替换和校验中间让出执行权。读不准时仍由打开工具那一步给条件提醒。
  const observeMacCodexSettings = platform === 'darwin' && serviceOptions.managerDataDirectory
    ? createMacCodexSettings(serviceOptions.managerDataDirectory, providerRoots) : undefined
  function captureMacCodexSettings() {
    if (!observeMacCodexSettings) return
    const before = readToolSettings('codex', providerRoots)
    if (!before?.effectiveFingerprint) return
    return () => {
      const after = readToolSettings('codex', providerRoots)
      if (!after?.effectiveFingerprint || before.effectiveFingerprint === after.effectiveFingerprint) return
      void observeMacCodexSettings(undefined, before)
      void observeMacCodexSettings(undefined, after)
    }
  }

  const runtimeLog = serviceOptions.runtimeLog
  const configOwnership = new ToolConfigOwnershipStore(path.join(serviceOptions.managerDataDirectory ?? store.dataDirectory, 'tool-config-ownership'))
  const externalOwnership = new ExternalClientOwnershipStore(path.join(serviceOptions.managerDataDirectory ?? store.dataDirectory, 'external-client-ownership'))
  const projectInstructionsState = new ProjectInstructionsStateStore(path.join(serviceOptions.managerDataDirectory ?? store.dataDirectory, 'project-instructions'))
  const cliUpdateHistory = new CliUpdateHistoryStore(path.join(serviceOptions.managerDataDirectory ?? store.dataDirectory, 'cli-update-history'))
  const toolRouteFollow = createToolRouteFollowStore(path.join(serviceOptions.managerDataDirectory ?? store.dataDirectory, 'tool-route-follow'))
  let configWriteQueue: Promise<unknown> = Promise.resolve()
  function serializeConfigWrite<T>(operation: () => Promise<T>): Promise<T> {
    const next = configWriteQueue.then(operation, operation)
    configWriteQueue = next.catch(() => undefined)
    return next
  }
  const codexEnv = serviceOptions.codexEnv
    ?? { ...process.env, CODEX_HOME: providerRoots.codexHome }
  const relayRouting = serviceOptions.relayEndpointRouting ?? createRelayEndpointRoutingSnapshot(store.read().relayEndpointIds)
  function activeRelaySite(): RelaySite {
    return relayRouting.resolve(serviceOptions.getRelaySiteId?.() ?? store.read().relaySiteId)
  }
  function providerRelaySite(provider: ProviderId, current: NativeConfigInspection, removal = false): RelaySite {
    const selected = activeRelaySite()
    // 任一站点还在自动选线时，保留工具已经在用的同站地址。
    if (!removal && relayRouting.selection(selected.id) !== undefined) return selected
    return relaySiteForProviderBaseUrl(selected.id, provider, current.actualBaseUrl) ?? selected
  }
  // The account's site remains live. An explicit line is frozen until restart; under "auto" the
  // line may move mid-run, so each write and probe reads it once and uses that line throughout.
  const inspectNativeProviderConfig = (provider: ProviderId) =>
    (serviceOptions.inspectProviderConfig ?? inspectProviderConfig)(
      provider,
      providerRoots,
      activeRelaySite().providerBaseUrls,
    )
  const resolveVerifiedCliCommand = serviceOptions.resolveCliCommand ?? resolveCliCommand
  const launchLinuxTerminalForService = serviceOptions.launchLinuxTerminal ?? launchLinuxTerminal
  const launchCliPowerShellForService = serviceOptions.launchCliPowerShell ?? launchCliPowerShell
  const launchMacosTerminalForService = serviceOptions.launchMacosTerminal ?? launchMacosTerminal
  const resolveInstallation = serviceOptions.resolveCliInstallation ?? resolveCliInstallation
  const findExecutableForService = serviceOptions.findExecutable ?? findExecutable
  const executeCommand = serviceOptions.runCommand ?? runCommand
  const detectMacosCodexApp = serviceOptions.macosCodexAppDetector ?? inspectMacosCodexApp
  const installPythonRuntimeForService = serviceOptions.installPythonRuntime ?? installPythonRuntime312
  const inspectInstalledPythonRuntimeForService = serviceOptions.inspectInstalledPythonRuntime ?? inspectInstalledPythonRuntime
  const inspectWindowsRestartRequiredForService = serviceOptions.inspectWindowsRestartRequired ?? inspectWindowsRestartRequired
  // macOS 上不跑 Windows 那套 winget / MSI：把官方压缩包解进本软件自己的文件夹（第十六批 2）。
  // Linux 同理（linux-node-runtime.ts，Linux 版拆分 ②）；两边的版本和校验值都钉在软件里（S02）。
  const runNodeRuntimeInstall = serviceOptions.installNodeRuntime
    ?? (platform === 'darwin'
      ? installDarwinNodeRuntime
      : platform === 'win32' ? installNodeRuntimeLts : installLinuxNodeRuntime)
  // 首页点的、装工具时顺手补装的，都从这里过：装完要重启电脑的，在这一处记下（runtime-restart-state.ts）。
  const installNodeRuntimeForService = async (request: Parameters<typeof installNodeRuntimeLts>[0]) => {
    const result = await runNodeRuntimeInstall(request)
    if (result.systemRestartRequired) runtimeRestartState.mark()
    return result
  }
  const installGitRuntimeForService = serviceOptions.installGitRuntime ?? installGitForWindows
  const installMacGitRuntimeWith = serviceOptions.installMacGitRuntime ?? installMacGitRuntime
  // 安装下载曾经完全无视机器上的代理：产物下载走 Node 自带网络栈、npm 子进程
  // 没有任何代理变量，于是开着加速也一样直连。这两个注入点把下载接回系统代理。
  const downloadFetch = serviceOptions.downloadFetch ?? fetch
  /**
   * 管理员身份时照旧用 Node 自带的根证书：当前用户的证书库普通权限就写得进，不能
   * 让它决定管理员的安装信任哪张证书（与 trustedCommandEnvironment 剥掉
   * NODE_USE_SYSTEM_CA 同一个理由）。取 fetch 放在调用时，测试替换全局 fetch 才生效。
   */
  const registryMetadataFetch: typeof fetch = (input, init) => (
    serviceOptions.registryFetch && !(platform === 'win32' && windowsExecutionMode === 'trusted-only')
      ? serviceOptions.registryFetch(input, init)
      : fetch(input, init)
  )
  const resolveSubprocessProxyEnvironment = serviceOptions.resolveSubprocessProxyEnvironment
    ?? (async (): Promise<NodeJS.ProcessEnv> => ({}))
  const acquireDownloadAcceleration = serviceOptions.acquireDownloadAcceleration
  const probeLoopbackProxyForService = serviceOptions.probeLoopbackProxy ?? probeLoopbackProxy
  /**
   * 电脑里留着指向本机某个没开的代理的设置时，这一次不带它（第十六批 5）。只减不增：
   * 开着的、指向别的机器的照旧带上；探测出错时原样返回，不挡住打开和安装。
   * from 只进日志：'system-proxy' = 这几条是照系统代理设置替 npm 补上的（resolveSubprocessProxyEnvironment），
   * 缺省 = 星芒自己的环境里本来就有的。客户日志里见到连不上本机代理时，靠它分清是哪一种。
   */
  async function withoutDeadLoopbackProxies(env: NodeJS.ProcessEnv, provider: ProviderId, from?: 'system-proxy'): Promise<NodeJS.ProcessEnv> {
    const bypass = await bypassClosedLoopbackProxies(env, probeLoopbackProxyForService)
    if (bypass.dropped.length) {
      runtimeLog?.log('info', 'network', 'proxy-env.bypassed', '电脑里设的本机代理没开，这一次不带它', {
        provider,
        ...(from ? { from } : {}),
        ...describeDroppedProxies(bypass.dropped),
      })
    }
    return bypass.env
  }
  /**
   * 电脑里有代理会管到星芒时，这个工具正在用的那条线路不经代理连不连得上（relay-no-proxy.ts）。返回那条线路的
   * 主机名 = 连得上；null = 连不上，只能照旧走代理；undefined = 不用管：没有代理，或者工具没在用星芒的线路。
   * env 给 null = 代理写在哪看不到（Mac 的 ~/.zshrc），直接问。
   */
  async function relayHostPastProxy(provider: ProviderId, env: NodeJS.ProcessEnv | null): Promise<string | null | undefined> {
    const { relayBehindSystemProxy, relayReachableDirectly } = serviceOptions
    if (!relayReachableDirectly) return undefined
    const site = relaySiteForProviderBaseUrl(activeRelaySite().id, provider, inspectNativeProviderConfig(provider).actualBaseUrl)
    if (!site) return undefined
    const url = relayStatusProbeUrl(site)
    try {
      if (env && !environmentHasProxy(env) && !await relayBehindSystemProxy?.(url).catch(() => false)) return undefined
      const reachable = await relayReachableDirectly(url)
      runtimeLog?.log('info', 'network', 'relay-no-proxy.checked', reachable
        ? '不经代理连得上星芒，这一次让工具直接连'
        : '不经代理连不上星芒，这一次照旧跟着电脑里的代理', { provider })
      return reachable ? new URL(url).hostname : null
    } catch {
      return null
    }
  }
  // 有多少次下载正跑在加速线路上。只用来决定安装源顺序，所以是个计数而不是
  // 布尔：两个工具同时装时，先装完的那个不能把后一个的官方优先撤掉。
  let acceleratedDownloads = 0
  const resolveWindowsMachinePathsForService = serviceOptions.resolveWindowsMachinePaths ?? resolveWindowsMachinePaths
  const readWorkbenchPaths = createWorkbenchCliPathReader(platform, providerRoots.userHome, async () =>
    (serviceOptions.readWindowsLivePath ?? readWindowsLivePath)(resolveWindowsMachinePathsForService().system32, process.env))
  const resolveCliInstallationForService: typeof resolveCliInstallation = async (provider, options) => {
    if (!options?.readOnly) return resolveInstallation(provider, options)
    // Codex 的环境在启动时已固定。只把后来刷新的搜索目录交给这次文件检查，不改变启动或提权环境。
    const { directories, complete } = await readWorkbenchPaths()
    const env = options.env ?? process.env
    const original = env.PATH ?? env.Path ?? env.path ?? ''
    const installation = await resolveInstallation(provider, {
      ...options, env: { ...env, PATH: [original, ...directories].join(path.delimiter) },
    })
    if (!installation && !complete) throw new Error('无法确认命令行工具是否已安装。')
    return installation
  }
  const installing = new Set<ProviderId>()
  // 互不相干的装、卸、打开同时做（resolveInstallationQueueClaims）：装着 Codex 桌面端也能打开、装别的工具。
  const installationQueue = new InstallationQueue({ claimsOf: resolveInstallationQueueClaims })
  const installCancellations = new InstallCancellationRegistry()
  // 登记着取消句柄的那次 CLI 安装点名的版本（undefined = 没点名）。只在句柄还登记着时读，
  // 每次登记句柄都会先覆盖它，所以句柄放掉以后留着旧值也不会被读到。
  const installRequestedVersions = new Map<ProviderId, string | undefined>()
  // 单独装 Node.js 和装工具时发现没有 npm 顺带装的那一次共用这一个标记：同一时间只装一份。
  const nodeRuntimeInstall = { running: false }
  // 桌面端（Codex、Claude）先从星芒自己的存储桶下（yoyo 2026-10-10）；桶那一路为什么没走通只进日志。
  const desktopBucketDownloads: DesktopBucketOptions = {
    onFallback: (detail) => runtimeLog?.log('warn', 'install', 'desktop-bucket.fallback', '桌面端存储桶这一路没走通，改走原来的下载办法', { detail }),
  }
  // Mac 上几个桌面端的最新版以存储桶为准（yoyo 2026-10-27「桌面端更新改」）；读不到的原因只进日志。
  const latestMacosDesktopVersions = serviceOptions.latestMacosDesktopVersions === undefined
    ? platform === 'darwin' && !process.env.VITEST
      ? createMacosDesktopLatestVersionLookup({
        fetch: downloadFetch,
        onFailure: (detail) => runtimeLog?.log('warn', 'system', 'desktop-update.lookup-failed', '没读到存储桶里桌面端的最新版，这一轮先不提醒', { detail }),
      })
      : undefined
    : serviceOptions.latestMacosDesktopVersions ?? undefined
  const grokBucketDownloads: DesktopBucketOptions = {
    onFallback: (detail) => runtimeLog?.log('warn', 'install', 'grok-bucket.fallback', 'Grok 存储桶这一路没走通，改去 xAI 下载', { detail }),
  }
  // Mac 上要不要改用代下的那份 Node.js（preferredNodeDirectories）。判断要起一两次 `node --version`，
  // 同一阵子里的检测、装工具、开工具共用一次结果；强制重新检测、装完 Node.js 时重新判断。
  let preferredNodeProbe: { at: number; directory: Promise<string | null> } | null = null
  // Mac、Linux 上 `npm root --global` 每问一次起一个 node 进程；同一份 npm 的答案记到这次运行结束，装过 Node.js 作废。
  const npmGlobalRoots = createNpmGlobalRootLookup({ windowsExecutionMode })
  const inspectExecutableMachine = serviceOptions.inspectExecutableMachine ?? inspectWindowsExecutableMachine
  const inspectOfficialUsage = serviceOptions.fetchOfficialChatGptUsage
    ?? (process.env.VITEST ? async () => null : fetchOfficialChatGptUsage)

  function createInstallTemporaryDirectory(
    label: string,
    options: { baseDirectory?: string } = {},
  ): Promise<string> {
    if (options.baseDirectory) {
      return createTrustedTemporaryDirectory(label, {
        platform,
        env: commandEnvironment(),
        baseDirectory: options.baseDirectory,
      })
    }
    if (process.platform === 'win32' && windowsExecutionMode === 'trusted-only') {
      return createTrustedTemporaryDirectory(label, options)
    }
    const safeLabel = label.replace(/[^a-z0-9-]/gi, '-')
    return fs.promises.mkdtemp(path.join(os.tmpdir(), `xingmang-${safeLabel}-`))
  }

  const probeDiskSpace = serviceOptions.readDiskSpace ?? readDiskSpace

  /**
   * 一次安装会同时用到临时事务目录和托管目录，所以两块盘都问一次，按最紧的那
   * 一块判断。npm 的全局目录要跑一条命令才知道，而事务目录和缓存本来就落在临
   * 时目录，够覆盖「C 盘只剩几百兆」这个真实场景。
   */
  function installDiskSpaceTargets(): string[] {
    const targets = [os.tmpdir()]
    try {
      targets.push(managedCliRoot(commandEnvironment(), platform))
    } catch {
      // Windows 上拿不到可信的 ProgramData 时托管目录本来就用不了，这一项跳过。
    }
    return targets
  }

  /**
   * 装之前先看一眼盘。**读不到空间一律放行**（disk-space.ts 的 fail-open）：为了
   * 一个查不到的数字拦下安装，是把小毛病变成大故障。拦住时抛的那句话里有
   * 「磁盘空间不足」（Windows 上是「C 盘空间不足」），渲染层按已有的「磁盘空间不够」
   * 一类呈现，不新立一类。
   */
  async function assertInstallDiskSpace(subject: string): Promise<void> {
    const readings = await Promise.all(
      installDiskSpaceTargets().map((target) => probeDiskSpace(target)),
    )
    const tightest = tightestDiskSpace(readings)
    const shortfall = describeInsufficientDiskSpace(tightest)
    if (!shortfall) return
    runtimeLog?.log('warn', 'install', 'disk-space.insufficient', `${subject}：${shortfall}`, {
      subject,
      availableBytes: tightest?.availableBytes ?? null,
      measuredPath: tightest ? redactHomeDirectory(tightest.measuredPath, providerRoots.userHome) : null,
    })
    throw new Error(`${subject}：${shortfall}`)
  }

  /**
   * 把一次下载包在临时加速里：开始前把线路拉起来，结束（无论成败）再还回去。
   * 拿不到线路就原样执行——加速是加分项，绝不能变成安装的前置条件。
   */
  async function withDownloadAcceleration<T>(
    note: ((message: string) => void) | null,
    operation: () => Promise<T>,
  ): Promise<T> {
    if (!acquireDownloadAcceleration) return operation()
    note?.('正在准备下载加速')
    let lease: DownloadAccelerationLease
    try { lease = await acquireDownloadAcceleration() }
    catch { return operation() }
    // 拿到手就一定要还回去，哪怕这一次并没有线路：租约的归属在协调者那边，
    // 不还回去等于让下一次下载去猜还有没有人在用。
    if (lease.accelerated) {
      note?.('已为本次下载启用加速线路（未改动系统代理）')
      acceleratedDownloads += 1
    } else {
      note?.('未启用下载加速，按现有下载源顺序继续')
    }
    try { return await operation() }
    finally {
      if (lease.accelerated) acceleratedDownloads -= 1
      await lease.release().catch(() => undefined)
    }
  }

  /**
   * Tool discovery is deliberately not restricted to machine PATH entries.
   * npm global installs and the official Grok/Claude installers live under a
   * user's profile on Windows. Discovery is read-only; an explicitly elevated
   * process still blocks version execution from user-writable paths.
   */
  async function findInstalledExecutable(command: string): Promise<string | null> {
    const additionalPaths = await nodeCommandDirectories(command)
    return findExecutableForService(command, {
      env: commandEnvironment(),
      windowsPackageManagers: command.toLowerCase() === 'npm' ? ['npm'] : [],
      ...(additionalPaths.length ? { additionalPaths } : {}),
    })
  }

  /**
   * Mac 上客户自己那份 Node.js 太旧、代下的那份够新时，本软件自己找 node / npm、跑 npm
   * 都把代下的那份排到最前（第三十四批 A，macos-node-runtime.ts）；别的平台、别的情况是空的，
   * 顺序照旧。交给工具的终端 PATH 不经过这里，客户在工具里用的还是他自己那份。
   */
  function preferredNodeDirectories(): Promise<string[]> {
    if (platform !== 'darwin') return Promise.resolve([])
    const now = Date.now()
    if (!preferredNodeProbe || now - preferredNodeProbe.at >= scanReuseMs) {
      preferredNodeProbe = {
        at: now,
        directory: resolveDarwinPreferredNodeDirectory({
          findNode: () => findExecutableForService('node', { env: commandEnvironment() }),
          readVersion: (executable) => executeVersion(executable, ['--version']),
        }).catch(() => null),
      }
    }
    return preferredNodeProbe.directory.then((directory) => directory ? [directory] : [])
  }

  function nodeCommandDirectories(command: string): Promise<string[]> {
    return ['node', 'npm', 'npx'].includes(command.toLowerCase()) ? preferredNodeDirectories() : Promise.resolve([])
  }

  /** `npm root --global` 也得用找 npm 时排在最前的那份 Node.js 跑，不然代下的 npm 会落到客户的旧 node 上。 */
  async function resolveServiceNpmGlobalRoot(npmExecutable: string | null): Promise<string | null> {
    return npmGlobalRoots.resolve(npmExecutable, commandEnvironment(), await preferredNodeDirectories())
  }

  /** 装过 Node.js 以后调，全局安装目录下次重新问。 */
  function forgetNpmGlobalRoots(): void {
    npmGlobalRoots.forget()
  }

  async function executeVersion(
    executable: string,
    args: string[],
    windowsPackageManager?: WindowsPackageManager,
    baseEnv: NodeJS.ProcessEnv = process.env,
    additionalPaths: readonly string[] = [],
  ): Promise<string | null> {
    try {
      const trustedOnly = platform === 'win32' && windowsExecutionMode === 'trusted-only'
      if (trustedOnly) await primeTrustedHighIntegrityExecutable(executable, platform)
      if (trustedOnly && !isTrustedHighIntegrityExecutable(executable)) return null
      const result = await executeCommand({ executable, argv: args, windowsPackageManager }, {
        env: trustedOnly ? trustedCommandEnvironment(baseEnv) : commandEnvironment(baseEnv, additionalPaths),
        trustedOnly,
        timeoutMs: 8_000,
        maxOutputBytes: 1024 * 1024,
      })
      return firstOutputLine(result.stdout, result.stderr)
    } catch (error) {
      const candidate = error as { stdout?: string; stderr?: string }
      return firstOutputLine(candidate.stdout ?? '', candidate.stderr ?? '')
    }
  }

  function isManagedNpmInstallation(installation: Pick<CliInstallation, 'npmPrefix'>): boolean {
    if (!installation.npmPrefix) return false
    const expected = managedNpmPrefix(commandEnvironment(), platform)
    return sameLocalPathIdentity(expected, installation.npmPrefix)
  }

  // 让用户在自己开的 PowerShell / cmd 里直接敲工具名就能用：删掉 npm 写的 .ps1
  // 启动文件（默认执行策略下它会报「禁止运行脚本」），装完时再确认工具目录在
  // 当前用户的 PATH 里。两步都只动当前用户自己的东西，不改执行策略、不提权；
  // 普通安装失败只记日志。工作台改当前用户 PATH 失败时，原生 Grok 交由安装事务回滚。
  const cliTerminalAccess = createCliTerminalAccess({
    platform,
    executionMode: windowsExecutionMode,
    isManaged: isManagedNpmInstallation,
    ensureUserPath: serviceOptions.ensureWindowsUserPath,
    removeUserPath: serviceOptions.removeWindowsUserPath,
    ensureShellProfile: serviceOptions.ensureMacosShellProfile,
    syncTerminalCommands: serviceOptions.syncLinuxTerminalCommands,
    log: (level, event, message, detail) => runtimeLog?.log(level, 'install', event, message, detail),
    describeError: (error) => redactHomeDirectory(
      redactCommandText(error instanceof Error ? error.message : String(error)),
      providerRoots.userHome,
    ),
  })

  /**
   * 把「文件被占用」这句话补到失败原文上,前提是真的撞上了占用:EBUSY / ETXTBSY
   * 自己就够,EPERM / EACCES 必须数到这个工具的进程才算(见 cli-process-probe.ts
   * 的 describeOccupiedUpdateFailure)。数不到就返回 null,原来的失败原样出去。
   */
  async function describeOccupiedCliFailure(
    provider: ProviderId,
    errorLike: unknown,
    detail: string,
    probeRoot: string | null,
    action: OccupiedUpdateFailureInput['action'],
  ): Promise<string | null> {
    if (!fileLockErrorCode(errorLike)) return null
    const probe = probeRoot
      ? await probeRunningCliProcesses(probeRoot)
      : { status: 'unsupported' as const, processes: [] }
    const message = describeOccupiedUpdateFailure({
      toolName: cliCatalog[provider].name,
      action,
      error: errorLike,
      probe,
      detail,
    })
    if (!message) return null
    runtimeLog?.log('warn', 'install', 'cli.file-locked', `${cliCatalog[provider].name} ${action}时文件被占用`, {
      provider,
      probeStatus: probe.status,
      processes: probe.processes.length,
    })
    return message
  }

  /**
   * Windows 上装、卸 Codex 动手之前（已经排到安装队列里）先让手机遥控放开它开着的那份 Codex：闲着就停掉，
   * 正在干活就抛给客户看的那句（#1407 P3-3）。Mac、Linux 换得动正开着的程序文件，别的工具遥控也不用，都不管。
   */
  async function releaseRemoteCodex(provider: ProviderId, action: CodexRemoteReleaseAction): Promise<void> {
    if (provider !== 'codex' || platform !== 'win32') return
    await serviceOptions.releaseCodexRemote?.(action)
  }

  /**
   * Codex 的账号来源或配置密钥落盘后通知手机遥控（codex-remote-service.ts 的 resetCodexSession）：
   * 停掉常驻的旧 app-server、清掉旧对话编号并让脱敏表下次立即重读新密钥。配置已经写成，通知异常只记日志。
   */
  async function notifyRemoteCodexConfigChanged(provider: ProviderId): Promise<void> {
    if (provider !== 'codex' || !serviceOptions.onCodexConfigChanged) return
    try {
      await serviceOptions.onCodexConfigChanged()
    } catch (error) {
      runtimeLog?.log('warn', 'codex-remote', 'remote.config-change.failed', '通知手机遥控重置 Codex 会话没成功', {
        reason: credentialFailureReason(error),
      })
    }
  }

  /** 这会儿有几次下载正跑在加速线路上；挑安装源顺序的两处（inspectNetworkRegion、装命令行工具）读它。 */
  function acceleratedDownloadCount(): number {
    return acceleratedDownloads
  }

  /** 强制重新检测、装完 Node.js 以后，重新判断要不要改用代下的那份。 */
  function forgetPreferredNodeDirectories(): void {
    preferredNodeProbe = null
  }

  // 日志里记失败原因时遮掉用户目录那段路径；首页检测、钩子、外部客户端、保存配置各簇都用。
  function credentialFailureReason(error: unknown): string {
    return redactHomeDirectory(error instanceof Error ? error.message : String(error), providerRoots.userHome)
  }

  // 注册表里整台电脑 + 当前账号的 PATH，最近读到的那一份；读不到时是 null，只看星芒启动时的快照。
  let windowsLivePath: string | null = null
  let windowsLivePathRead: Promise<void> | null = null
  let windowsLivePathReadAt = 0

  /**
   * 星芒开着的时候客户装了 PowerShell 7，启动时的快照里没有它，新开的终端里却有（windows-live-path.ts）。
   * 异步起 reg.exe，同一时刻只读一次，几秒内读过的不再读（修一次钩子会先后问两遍）；读不到就留着上一次的。
   */
  function refreshWindowsLivePath(): Promise<void> {
    if (platform !== 'win32' || Date.now() - windowsLivePathReadAt < 5_000) return Promise.resolve()
    windowsLivePathRead ??= (async () => {
      try {
        const system32 = resolveWindowsMachinePathsForService().system32
        const value = await (serviceOptions.readWindowsLivePath ?? readWindowsLivePath)(system32, process.env)
        if (value) windowsLivePath = value
      } catch {
        // 读不到只是少看见新装的那几段，照旧用快照推。
      } finally {
        windowsLivePathReadAt = Date.now()
        windowsLivePathRead = null
      }
    })()
    return windowsLivePathRead
  }
  // 打开工具和 Grok 钩子都要看最新读到的那一份（refreshWindowsLivePath 会换掉它），所以交出去的是个函数。
  function currentWindowsLivePath(): string | null {
    return windowsLivePath
  }

  // 这次运行从星芒打开过的工具（C19：从星芒打开的 Gemini 窗口按「开着」算）。
  const toolLaunchedAt = new Map<ProviderId, number>()
  // 改了以后要重开才生效、这回没弹提示的（24 小时内弹过、或客户关了提示），首页标「需重开生效」。
  const toolRouteRestartPending = new Set<ProviderId>()

  // 线路跟随（命令行工具和外部客户端两边）用的钟和定时器，测试替身在这里换。
  const toolRouteNow = serviceOptions.toolRouteNow ?? Date.now
  function scheduleToolRouteTimer(callback: () => void, delayMs: number): () => void {
    if (serviceOptions.scheduleToolRoute) return serviceOptions.scheduleToolRoute(callback, delayMs)
    const timer = setTimeout(callback, delayMs)
    timer.unref?.()
    return () => clearTimeout(timer)
  }

  // 读不出来（比如路径里冒出了联接）就当动过：宁可留着「手动」保护，也不能让读配置的错误顶掉保存本来的错误。
  function untouchedSince(provider: ProviderId, before: NativeConfigInspection): boolean {
    try {
      return sameNativeConfigSnapshot(before, inspectNativeProviderConfig(provider))
    } catch {
      return false
    }
  }

  // 问中转这把密钥能用哪些型号：保存配置、打开前核对型号、外部客户端写配置都要问，共用这一份两分钟的缓存。
  const modelAccessCache = new Map<string, { expiresAt: number; models: string[] }>()

  async function fetchAvailableModels(
    apiKeyInput: string,
    options: { bypassCache?: boolean; site?: RelaySite; routed?: boolean } = {},
  ): Promise<string[]> {
    const apiKey = apiKeyInput.trim()
    if (!apiKey) throw new Error('请先填写密钥')
    // Reject any C0/C1 control character, not just CR/LF. A relay API key is a
    // single opaque bearer token with no legitimate embedded control byte; an
    // embedded NUL otherwise reaches undici's fetch below, which throws with
    // the raw "Bearer <key…>" sequence in its message -- and redactCommandText's
    // Bearer rule stops at the first non-token char, leaving the tail past the
    // NUL in the clear in both the runtime log and the renderer-facing failure
    // reason. This one chokepoint covers both models:list and config:save (the
    // latter funnels through fetchAvailableModels before writing).
    if (/[\x00-\x1F\x7F]/.test(apiKey)) throw new Error(pastedApiKeyFormatMessage)

    const now = Date.now()
    for (const [key, entry] of modelAccessCache) {
      if (entry.expiresAt <= now) modelAccessCache.delete(key)
    }
    // Site id joins the cache key: the same API key can be pointed at a
    // different relay site within the 2-minute TTL (site switcher), and a
    // model list fetched from the previous site must not validate a model
    // that then gets written into a config aimed at the new site.
    const activeSite = options.site ?? activeRelaySite()
    const cacheKey = `${activeSite.id}:${relayApiProbeBaseUrl(activeSite)}:${modelAccessCacheKey(apiKey)}`
    const cached = options.bypassCache ? undefined : modelAccessCache.get(cacheKey)
    if (cached) {
      modelAccessCache.delete(cacheKey)
      modelAccessCache.set(cacheKey, cached)
      return [...cached.models]
    }

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 12_000)
    // 写 Key 前查模型没过时，日志要记得出走的哪条线路、服务器回了什么（request-diagnostics.ts）。
    let diagnostics: RequestDiagnostics | null = null
    try {
      const relayFetch = (options.routed ? serviceOptions.relayRoutedFetch : undefined) ?? serviceOptions.relayFetch ?? fetch
      const response = await relayFetch(`${relayApiProbeBaseUrl(activeSite)}/v1/models`, {
        headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
        credentials: 'omit',
        redirect: 'error',
        signal: controller.signal,
      })
      diagnostics = responseDiagnostics(response)
      const body = await readBoundedResponseText(response, maximumModelResponseBytes, '模型接口')
      if (!response.ok) {
        // 维护、网关错误、防护层验证页：写入 Key 与 AI 对话都经过这一步，按「服务
        // 暂时不可用」说，免得渲染层把「服务返回 503」猜成 Key 或分组出了问题。
        if (isServiceUnavailableResponse({ status: response.status, json: parsesAsJsonObject(body), headers: response.headers, bodyText: body })) {
          // 用带分类的错误，一键切换才认得出「服务在维护」而不回滚（account-source-switch.ts）。
          throw new NewApiNetworkError('serviceUnavailable', `模型查询 HTTP ${response.status}`)
        }
        let detail = ''
        let parsed: { error?: { message?: unknown }; message?: unknown } | undefined
        try {
          parsed = JSON.parse(body)
          const message = parsed?.error?.message ?? parsed?.message
          if (typeof message === 'string') detail = safeRelayErrorMessage(message, apiKey)
        } catch {
          detail = ''
        }
        const statusMessage = `${modelProbeFailurePrefix} ${response.status}`
        const error = new Error((detail ? `${statusMessage}：${detail}` : statusMessage).slice(0, 500))
        throw noteModelProbeFailure(error, response.status, parsed, activeSite.accountBackend)
      }

      let payload: unknown
      try {
        payload = JSON.parse(body) as unknown
      } catch {
        throw new Error('模型接口返回的不是有效 JSON')
      }
      const models = parseModelIds(payload)
      if (!models.length) throw new Error('当前 API Key 没有返回可用模型')
      while (modelAccessCache.size >= modelAccessCacheMaxEntries) {
        const oldestKey = modelAccessCache.keys().next().value as string | undefined
        if (!oldestKey) break
        modelAccessCache.delete(oldestKey)
      }
      modelAccessCache.set(cacheKey, {
        expiresAt: Date.now() + 2 * 60_000,
        models: [...models],
      })
      return [...models]
    } catch (error) {
      noteRequestDiagnostics(error, diagnostics)
      if (error instanceof Error && error.name === 'AbortError') {
        throw carryRequestDiagnostics(error, new Error('模型查询超时，请检查网络后重试'))
      }
      throw error
    } finally {
      clearTimeout(timeout)
    }
  }

  return {
    store,
    serviceOptions,
    windowsExecutionMode,
    platform,
    providerRoots,
    captureMacCodexSettings,
    runtimeLog,
    configOwnership,
    externalOwnership,
    projectInstructionsState,
    cliUpdateHistory,
    toolRouteFollow,
    serializeConfigWrite,
    codexEnv,
    relayRouting,
    activeRelaySite,
    providerRelaySite,
    inspectNativeProviderConfig,
    resolveVerifiedCliCommand,
    launchLinuxTerminalForService,
    launchCliPowerShellForService,
    launchMacosTerminalForService,
    resolveCliInstallationForService,
    findExecutableForService,
    executeCommand,
    detectMacosCodexApp,
    installPythonRuntimeForService,
    inspectInstalledPythonRuntimeForService,
    inspectWindowsRestartRequiredForService,
    installNodeRuntimeForService,
    installGitRuntimeForService,
    installMacGitRuntimeWith,
    downloadFetch,
    registryMetadataFetch,
    resolveSubprocessProxyEnvironment,
    withoutDeadLoopbackProxies,
    relayHostPastProxy,
    acceleratedDownloadCount,
    resolveWindowsMachinePathsForService,
    installing,
    installationQueue,
    installCancellations,
    installRequestedVersions,
    nodeRuntimeInstall,
    desktopBucketDownloads,
    latestMacosDesktopVersions,
    grokBucketDownloads,
    inspectExecutableMachine,
    inspectOfficialUsage,
    createInstallTemporaryDirectory,
    assertInstallDiskSpace,
    withDownloadAcceleration,
    findInstalledExecutable,
    preferredNodeDirectories,
    forgetPreferredNodeDirectories,
    nodeCommandDirectories,
    resolveServiceNpmGlobalRoot,
    forgetNpmGlobalRoots,
    executeVersion,
    isManagedNpmInstallation,
    cliTerminalAccess,
    describeOccupiedCliFailure,
    releaseRemoteCodex,
    notifyRemoteCodexConfigChanged,
    credentialFailureReason,
    refreshWindowsLivePath,
    currentWindowsLivePath,
    toolLaunchedAt,
    toolRouteRestartPending,
    toolRouteNow,
    scheduleToolRouteTimer,
    untouchedSince,
    fetchAvailableModels,
  }
}

export type ServiceContext = ReturnType<typeof createServiceContext>
