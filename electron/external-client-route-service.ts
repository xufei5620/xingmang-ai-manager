// 外部桌面客户端（Claude Desktop、WorkBuddy）的那一段（#1070 第 3 步，从 system-service.ts 的
// createSystemService 原样搬来）：盘点、安装、打开、测试连接，写配置和切回官方账号，以及换线路、换 Key 以后
// 替当前账号写进去的那份跟着换（客户端开着就等它退出再换）。写配置的几件事排同一个队（queueExternalConfigWork）。
// OpenCode 2026-12-06 下架：检测结果里不再有它，入口在 IPC 那层拒掉，下面认它的几处走不到了（external-client-contract.ts）。
//
// 各簇共用的那份在 system-service-context.ts；查当前密钥能用哪些型号由 createSystemService 传进来
// （ExternalClientRouteServiceDependencies）。这里只 import system-service.ts 的类型。
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { bindExternalLaunchFingerprint } from './agents/launch-account-choice'
import { cliCatalog, isRetiredProviderId, type ProviderId } from './catalog'
import { claudeCodeSeedPlatform, claudeDesktopAsarPath, createClaudeCodeSeedProgressRelay, createClaudeDesktopCodeSeeder } from './claude-desktop-code-seed'
import { claudeDesktopMacAsarPath, type ClaudeDesktopVmArchitecture } from './claude-desktop-component-manifest'
import { createClaudeDesktopMacCodeSeeder } from './claude-desktop-mac-code-seed'
import { createClaudeDesktopVmCodeSeeder } from './claude-desktop-vm-code-seed'
import { createClaudeDesktopWorkspaceSeeder, type ClaudeDesktopComponentTarget } from './claude-desktop-workspace-seed'
import { createClaudeDesktopConfigService } from './claude-desktop-config'
import { inspectClaudeDesktopStoreVirtualization } from './claude-desktop-manifest'
import { resolveClaudeDesktopPaths } from './claude-desktop-paths'
import { assertClaudeDesktopUnmanaged } from './claude-desktop-policy'
import { resolveClaudeDesktopModels } from './claude-desktop-models'
import { isCliModelName, isNonInteractiveCliModel, resolveDefaultCliModel } from './cli-model-defaults'
import { planClaudeDesktopModelCheck, readClaudeDesktopModelRecord, writeClaudeDesktopModelRecord } from './claude-desktop-model-check'
import { trustedCommandEnvironment } from './command-runner'
import { buildGatewayMessagesProbe, runConnectionProbe } from './connection-check'
import { type ExternalClientCheckResult, runExternalClientCheck } from './external-client-connection'
import {
  type DesktopAppUpdateRequest,
  type ExternalClientConfigResult,
  type ExternalClientInstallProgress,
  type ExternalClientLaunchResult,
  externalClientNames,
  externalToolIds,
  isActiveExternalToolId,
  type ExternalClientRuntimeStatus,
  type ExternalClientSourceSwitchResult,
  type ExternalClientStatus,
} from './external-client-contract'
import type { ExternalClientKeySource } from './external-client-ownership'
import {
  createExternalClientRuntime,
  type ExternalClientDetectionErrorDetail,
  type ExternalClientMacVerificationFailure,
  type ExternalClientRegistryFailure,
  type ExternalClientRejection,
} from './external-client-runtime'
import { createExternalClientSnapshotCache } from './external-client-snapshot-cache'
import {
  type ExternalToolConfigOptions,
  type ExternalToolId,
  type ExternalToolPathRoots,
  type ExternalToolProbeCredential,
  followExternalToolKey,
  followExternalToolRoute,
  inspectExternalToolConnection,
  listWorkBuddyOwnModels,
  resolveExternalToolProbeCredential,
  saveExternalToolConfig,
  switchWorkBuddyAccount,
} from './external-tool-config'
import { isReplacedManagedKey, type StoredManagedCliKey } from './managed-cli-key-store'
import { type RelayEndpointId, type RelaySite, relayRouteSiteIds, relaySiteProviderBaseUrlVariants } from './relay-sites'
import { redactHomeDirectory } from './startup-log'
import type { RendererMessageTarget } from './system-service'
import type { ServiceContext } from './system-service-context'

/**
 * OpenCode 的配置位置跟着 XDG_CONFIG_HOME 走，这个设置不是完整路径时找不到它（0.2.24 深查决定单 D62 第 4 条的原字）。
 * WorkBuddy 的配置在主目录下的 .workbuddy 里，不看这个设置，所以只拦 OpenCode。
 */
const relativeXdgConfigHomeMessage = '本机的 XDG_CONFIG_HOME 设置不是完整路径，无法确定 OpenCode 的配置位置。请将其改为以 / 开头的完整路径，或删除该设置后重试。'

/** 读不出来的安装记录进运行日志时的那几项：原因里万一带着主目录，按主目录脱敏。 */
export function buildExternalClientRegistryLogDetail(failures: ExternalClientRegistryFailure[], userHome: string) {
  return { failures: failures.map((failure) => ({ ...failure, reason: redactHomeDirectory(failure.reason, userHome) })) }
}

/** 苹果没放行时进运行日志的那几项：应用包可能在主目录下的「应用程序」里，原话里也会带着这个路径。 */
export function buildExternalClientMacVerificationLogDetail(failure: ExternalClientMacVerificationFailure, userHome: string) {
  return { ...failure, path: redactHomeDirectory(failure.path, userHome), output: redactHomeDirectory(failure.output, userHome) }
}

/** 安装记录对上了、程序却没认的那几条进运行日志时：路径多在主目录下（按用户装的程序都在 AppData 里），按主目录脱敏。 */
export function buildExternalClientRejectionLogDetail(rejections: ExternalClientRejection[], userHome: string) {
  return { rejected: rejections.map((rejection) => ({ ...rejection, path: redactHomeDirectory(rejection.path, userHome) })) }
}

/**
 * WorkBuddy 的配置位置被客户用环境变量另指过（它先看 WORKBUDDY_CONFIG_DIR，再看 WORKBUDDY_DATA_FOLDER_NAME，
 * 2026-11-18 拆安装包核实）：星芒写的那份它可能不读，不替他自动连（D7）。客户自己点「确认连接」照旧写主目录下那份。
 */
export function workBuddyConfiguredByEnvironment(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.WORKBUDDY_CONFIG_DIR?.trim() || env.WORKBUDDY_DATA_FOLDER_NAME?.trim())
}

/** 检测失败时 PowerShell 的原话进运行日志的那几项：读签名报的错里常带着客户端的完整路径。 */
export function buildExternalClientDetectionErrorLogDetail(failure: ExternalClientDetectionErrorDetail, userHome: string) {
  return { ...failure, message: redactHomeDirectory(failure.message, userHome) }
}

/**
 * 外部客户端要跟上的那几把（#1113）：星芒替哪几个工具换过 Key、它们自己也已经换上了缓存里那把，连同读出来的缓存。
 * 换了账号的（已知37）另交两样：工具现在用的就是当前账号缓存里那把的（inUse），和这台电脑上同一个站别的账号缓存过的
 * 托管 Key（previousAccounts）。主进程内部专用（I3）。
 */
export interface ManagedKeyFollowTarget {
  owner: string
  keys: readonly { provider: ProviderId; apiKey: string }[]
  cachedKeys: readonly StoredManagedCliKey[]
  inUse: readonly { provider: ProviderId; apiKey: string }[]
  previousAccounts: readonly { owner: string; keys: readonly StoredManagedCliKey[] }[]
}

/** 这把是不是这个账号缓存里给 provider 的托管 Key：眼下那把，或者以前缓存过、后来被换掉的那几把。 */
function isAccountManagedKey(provider: ProviderId, key: string, cachedKeys: readonly StoredManagedCliKey[]): boolean {
  return cachedKeys.some((entry) => entry.provider === provider && entry.key === key) || isReplacedManagedKey(provider, key, cachedKeys)
}

/** 星芒写进客户端、现在正用着的那一份（externalClientKeyCredential）。主进程内部专用（I3）。 */
interface ExternalClientKeyCredential {
  route: { endpointId: RelayEndpointId; baseUrl: string }
  baseUrl: string
  apiKey: string
  model: string | null
}

interface ExternalRouteAttempt {
  site: RelaySite
  owner: string | null
  to: RelayEndpointId | undefined
  currentSession(): boolean
  current(): boolean
}

/** 比两个线路地址时不计末尾的斜杠：Claude Desktop 设置窗口里存的地址可能带一个。 */
function sameRouteUrl(left: string, right: string): boolean {
  return left.replace(/\/+$/, '') === right.replace(/\/+$/, '')
}

/**
 * OpenCode 的配置被客户用环境变量另指过（D7 认「从没配置过」时用）：OPENCODE_CONFIG、OPENCODE_CONFIG_DIR、
 * OPENCODE_CONFIG_CONTENT 任何一个设了，星芒看的那几个全局文件就不是它全部的配置；XDG_DATA_HOME 设了却不是
 * 完整路径时，又看不准它把登录凭据放在哪。这几种都当客户自己配过，不替他自动连。
 */
export function openCodeConfiguredByEnvironment(env: NodeJS.ProcessEnv): boolean {
  if (env.OPENCODE_CONFIG || env.OPENCODE_CONFIG_DIR || env.OPENCODE_CONFIG_CONTENT) return true
  return Boolean(env.XDG_DATA_HOME) && !path.isAbsolute(env.XDG_DATA_HOME ?? '')
}

// 保存 Claude Desktop 配置时试一个型号最多等多久。试的那几个不通只是菜单里少一个，不值得照自检默认的 20 秒等。
const claudeDesktopModelProbeTimeoutMs = 8_000

/** 保存 Claude Desktop 配置时刚用这把密钥试通过的型号（选中的那个不在里面，它没单独试）。 */
export interface ClaudeDesktopAnsweredModels {
  apiKey: string
  models: readonly string[]
}

/**
 * 保存后的复测还要不要照 Claude Desktop 开机检查挑的那个型号再发一条：读回来的还是保存时试的那把密钥，
 * 那个型号几秒前又刚试通过，就不用。不是同一把（读回来的不是刚写的）照旧发。
 */
export function claudeDesktopStartupCheckAnswered(
  credential: { apiKey: string; startupCheckModel?: string | null },
  answered: ClaudeDesktopAnsweredModels | undefined,
): boolean {
  const model = credential.startupCheckModel
  return Boolean(model && answered && credential.apiKey === answered.apiKey && answered.models.includes(model))
}

/** 外部客户端要用、但归别处管的那一样，由 createSystemService 传进来。 */
export interface ExternalClientRouteServiceDependencies {
  /** 查这把密钥在当前站能用哪些型号（带缓存；保存配置前要绕过缓存现查）。 */
  fetchAvailableModels: (
    apiKeyInput: string,
    options?: { bypassCache?: boolean; site?: RelaySite; routed?: boolean },
  ) => Promise<string[]>
}

export function createExternalClientRouteService(context: ServiceContext, dependencies: ExternalClientRouteServiceDependencies) {
  const {
    serviceOptions, windowsExecutionMode, platform, providerRoots, runtimeLog, externalOwnership, relayRouting,
    activeRelaySite, inspectNativeProviderConfig, executeCommand, downloadFetch, installationQueue,
    desktopBucketDownloads, latestMacosDesktopVersions, assertInstallDiskSpace, withDownloadAcceleration, credentialFailureReason, toolRouteNow,
    scheduleToolRouteTimer,
  } = context
  const {
    fetchAvailableModels,
  } = dependencies

  // 从星芒打开过的客户端装在哪：之后问它还在不在跑要用。没打开成记 null（当它不在），还在打开就没有这一项。
  const launchedClientPaths = new Map<ExternalToolId, string | null>()
  /** 这一份 Claude Desktop 的几个配置目录：商店版要先读它的安装包清单，才知道数据目录有没有被挪进 Packages 底下。 */
  async function claudeDesktopRoots(installationPath: string | undefined) {
    const env = serviceOptions.claudeDesktopEnv ?? (providerRoots.userHome === os.homedir() ? process.env : {})
    const storeVirtualization = env.CLAUDE_USER_DATA_DIR ? undefined
      : await (serviceOptions.inspectClaudeDesktopStoreVirtualization ?? inspectClaudeDesktopStoreVirtualization)({ platform, installationPath })
    return { env, storeVirtualization }
  }
  // Windows 上从星芒打开 Claude Desktop 前，替它把 Claude Code 程序从 npm 镜像放好（国内从它官网下不动）。
  // 下载那段时间工具行说「正在替 Claude Desktop 准备…（35%）」，进度转给点了「打开」的窗口。
  const claudeDesktopSeedProgress = createClaudeCodeSeedProgressRelay()
  const claudeDesktopCodeSeeder = createClaudeDesktopCodeSeeder({
    platform,
    architecture: process.arch,
    executionMode: windowsExecutionMode,
    fetch: downloadFetch,
    userHome: providerRoots.userHome,
    resolveProfileDirectory: async (installationPath) => {
      const { env, storeVirtualization } = await claudeDesktopRoots(installationPath)
      return resolveClaudeDesktopPaths({ platform, userHome: providerRoots.userHome, env, installationPath, storeVirtualization }).profileDirectory
    },
    isOff: () => serviceOptions.remoteFeatureOff?.('claude-desktop-code-seed') === true,
    onProgress: (event) => claudeDesktopSeedProgress.report(event),
    log: (level, event, message, detail) => runtimeLog?.log(level, 'install', event, message, detail),
  })
  // Mac 只问一次是不是 Apple 芯片：Claude 是通用程序，在 Apple 芯片上按 arm64 跑，星芒自己可能在 Rosetta 里。
  let macArchitecture: Promise<ClaudeDesktopVmArchitecture> | null = null
  function probeMacArchitecture(): Promise<ClaudeDesktopVmArchitecture> {
    macArchitecture ??= (async (): Promise<ClaudeDesktopVmArchitecture> => {
      if (process.arch === 'arm64') return 'arm64'
      try {
        const result = await executeCommand({ executable: '/usr/sbin/sysctl', argv: ['-n', 'hw.optional.arm64'] }, {
          env: trustedCommandEnvironment(), trustedOnly: false, timeoutMs: 5_000, maxOutputBytes: 1024,
        })
        if (result.stdout.trim() === '1') return 'arm64'
      } catch {
        // 只有「1」才算 Apple 芯片；Intel 的 Mac 回 0 或者没有这一项（sysctl 非零退出），都是 x64。
      }
      return 'x64'
    })()
    return macArchitecture
  }
  /** 这一份 Claude Desktop 的数据目录、程序文件和它的虚拟机、Claude Code 用哪个架构（Windows 看安装位置，Mac 看芯片）。 */
  async function claudeDesktopComponentTarget(clientPath: string): Promise<ClaudeDesktopComponentTarget | null> {
    if (platform !== 'win32' && platform !== 'darwin') return null
    const { env, storeVirtualization } = await claudeDesktopRoots(clientPath)
    const { profileDirectory } = resolveClaudeDesktopPaths({ platform, userHome: providerRoots.userHome, env, installationPath: clientPath, storeVirtualization })
    if (platform === 'darwin') return { profileDirectory, asarPath: claudeDesktopMacAsarPath(clientPath), architecture: await probeMacArchitecture() }
    const seedPlatform = claudeCodeSeedPlatform(clientPath, process.arch)
    if (!seedPlatform) return null
    return { profileDirectory, asarPath: claudeDesktopAsarPath(clientPath), architecture: seedPlatform === 'win32-arm64' ? 'arm64' : 'x64' }
  }
  function componentLog(level: 'info' | 'warn', event: string, message: string, detail?: Record<string, unknown>): void {
    runtimeLog?.log(level, 'install', event, message, detail)
  }
  // Mac 上 Claude Code 要的是官网那个带签名的程序包，npm 上没有，从星芒的下载站放（跟 Windows 那一半共用一个远程开关）。
  // 下载那段跟 Windows 一样，工具行说「正在替 Claude Desktop 准备…（35%）」。点「打开」前放一次（prepare）；开机、
  // 装好或更新好、点「打开」以后、首页检测到它，再在后台补一次（seed，Claude 开着也放），直接从启动台开的也能用上。
  const claudeDesktopMacCodeSeeder = createClaudeDesktopMacCodeSeeder({
    platform,
    fetch: downloadFetch,
    resolveTarget: claudeDesktopComponentTarget,
    userHome: providerRoots.userHome,
    isOff: () => serviceOptions.remoteFeatureOff?.('claude-desktop-code-seed') === true,
    onProgress: (event) => claudeDesktopSeedProgress.report(event),
    log: componentLog,
  })
  // Cowork 的工作区（约 1.3 GB）从星芒的下载站放，它虚拟机里那份 Linux 版 Claude Code 从 npm 镜像放。
  // 装好或更新好 Claude、开机、从星芒点「打开」都叫一次，在后台做（seedClaudeDesktopWorkspace）。
  const claudeDesktopWorkspaceSeeder = createClaudeDesktopWorkspaceSeeder({
    platform,
    executionMode: windowsExecutionMode,
    fetch: downloadFetch,
    resolveTarget: claudeDesktopComponentTarget,
    stateDirectory: path.join(serviceOptions.managerDataDirectory ?? path.join(providerRoots.userHome, '.xingmang-ai-manager'), 'claude-desktop-components'),
    userHome: providerRoots.userHome,
    isOff: () => serviceOptions.remoteFeatureOff?.('claude-desktop-workspace-seed') === true,
    linuxCode: createClaudeDesktopVmCodeSeeder({ fetch: downloadFetch, userHome: providerRoots.userHome, platform, log: componentLog }),
    log: componentLog,
  })
  const externalClientRuntime = serviceOptions.externalClientRuntime ?? createExternalClientRuntime({
    installationQueue, platform, userHome: providerRoots.userHome, runCommand: executeCommand, windowsExecutionMode,
    // Mac 上一键装桌面端自己下官方包：和命令行工具一样走系统代理、临时加速，下之前先看盘。
    fetch: downloadFetch,
    withDownloadRoute: (operation) => withDownloadAcceleration(null, operation),
    bucketDownloads: desktopBucketDownloads,
    ...(latestMacosDesktopVersions ? { latestMacosDesktopVersions } : {}),
    assertDiskSpace: assertInstallDiskSpace,
    onWingetUnavailable: (reason) => runtimeLog?.log('warn', 'install', 'external-client.winget-unavailable', '桌面客户端无法一键安装：系统 winget 不可用', { reason }),
    // 首页只说「部分软件安装记录无法读取」；是哪几条、为什么，客服在反馈报告里看这一行。
    onRegistryIncomplete: (failures) => runtimeLog?.log('warn', 'system', 'external-client.registry-incomplete', '部分软件安装记录无法读取，桌面客户端检测不完整',
      buildExternalClientRegistryLogDetail(failures, providerRoots.userHome)),
    // 客户说「装了怎么显示没装」：安装记录在、程序没认的是哪几条、为什么（联接、程序不在了），客服在反馈报告里看这一行。
    onClientsRejected: (rejections) => runtimeLog?.log('warn', 'system', 'external-client.candidate-rejected', '找到了桌面客户端的安装记录，但程序没有认',
      buildExternalClientRejectionLogDetail(rejections, providerRoots.userHome)),
    onMacVerificationFailed: (failure) => runtimeLog?.log('warn', 'system', 'external-client.mac-verification-failed', '桌面客户端没通过苹果的签名核对',
      buildExternalClientMacVerificationLogDetail(failure, providerRoots.userHome)),
    // 首页只说「无法读取客户端数字签名」这类前半句中文（已知3），系统给的原话客服在反馈报告里看这一行。
    onDetectionErrorDetail: (failure) => runtimeLog?.log('warn', 'system', 'external-client.detection-error-detail', '桌面客户端检测失败时系统给的原话',
      buildExternalClientDetectionErrorLogDetail(failure, providerRoots.userHome)),
    // 客户说「打开还是慢」，客服在反馈报告里看这一行：慢在排队、PowerShell 启动、读安装记录、核签名，还是交出去以后客户端自己慢。
    onLaunchTiming: (timing) => runtimeLog?.log('info', 'system', 'external-client.launch-timing', '打开桌面客户端前各段用时', { ...timing }),
    onLaunched: (tool, clientPath) => {
      launchedClientPaths.set(tool, clientPath)
      if (tool !== 'claudeDesktop') return
      // 点「打开」时它已经开着，前面那次就没放：这会儿在后台补上，它开对话、点「Try again」时就认得到。
      // 先放小的 Claude Code，再放 1.3 GB 的工作区，不让两样抢一条网。
      void seedClaudeDesktopMacCode(clientPath).then(() => claudeDesktopWorkspaceSeeder.seed(clientPath)).catch(() => undefined)
    },
    prepareClaudeDesktopLaunch: async (client) => {
      if (platform !== 'darwin') return claudeDesktopCodeSeeder.prepare(client)
      await claudeDesktopMacCodeSeeder.prepare(client)
    },
  })

  // 首页检测到 Claude Desktop 时顺手在后台看一眼它要的 Claude Code 在不在（它自己升了版、上回没放成，都在这里补）。
  // 开机那阵不抢：等开机那次后台放（seedClaudeDesktopWorkspace）叫过以后才跟着首页检测走。
  let claudeDesktopMacCodeFollowsScans = false
  function seedClaudeDesktopMacCode(clientPath: string): Promise<unknown> {
    return platform === 'darwin' ? claudeDesktopMacCodeSeeder.seed(clientPath) : Promise.resolve()
  }

  let externalConfigQueue: Promise<unknown> = Promise.resolve()
  // 写配置、切回官方账号、跟着换线路换 Key，改的都是这几家客户端的同一批文件，排同一个队。前一件失败不挡
  // 后一件（then 的两支都接 work）；队尾吞掉失败只为接着排，调用方照样拿到自己那件的结果或错误。
  function queueExternalConfigWork<T>(work: () => Promise<T>): Promise<T> {
    const task = externalConfigQueue.then(work, work)
    externalConfigQueue = task.catch(() => undefined)
    return task
  }
  let latestExternalClients: ExternalClientStatus[] | null = null
  const externalClientCache = serviceOptions.externalClientSnapshotCacheFile
    ? createExternalClientSnapshotCache({
        filePath: serviceOptions.externalClientSnapshotCacheFile,
        onWarning: (code, message) => runtimeLog?.log('warn', 'system', code, '上次客户端检测结果没有读写成功', { error: message }),
      })
    : null
  let externalScansStarted = 0
  let newestExternalScanSaved = 0
  // 这次运行里替客户端换成过几回 Key（#1113、已知37）：保存配置后台那一眼换成了，界面要重读。
  let externalKeysFollowed = 0
  // 保存配置后台那一眼正在跑的那一轮，和跑着时又有人叫过（见 followManagedKeysNow）。
  let followingManagedKeys: Promise<void> | null = null
  let followManagedKeysAgain = false
  // 这次运行里替哪个账号的哪个客户端换过线路，记着原来的地址和那把 Key（只在主进程内存里）：
  // 换完又回到原来那份（推测是客户端退出时把旧配置写了回去），要能在日志里说出来。
  const externalRoutesFollowed = new Map<string, { from: RelayEndpointId; baseUrl: string; apiKey: string }>()
  const managerDataDirectory = serviceOptions.managerDataDirectory ?? path.join(providerRoots.userHome, '.xingmang-ai-manager')
  // 开机核型号（checkClaudeDesktopModels）核出 Claude Desktop 要客户保存一次：是哪个账号、哪个站核出来的。只在内存里，
  // 下次开机重核；客户保存一次就清掉。
  let claudeDesktopModelsOutdated: { owner: string; site: string } | null = null
  /**
   * 读写 WorkBuddy、OpenCode 配置用的目录。WorkBuddy 按这次认出来的是哪几版，每版各一份 models.json（国内版、海外版
   * 文件夹不同）；没认出来时照旧只有国内版那份。OpenCode 跟着 XDG_CONFIG_HOME，不是完整路径的由调用方先拦下。
   */
  function externalToolRoots(status: Pick<ExternalClientRuntimeStatus, 'workBuddyEditions'> | null | undefined, extra: Partial<ExternalToolPathRoots> = {}): ExternalToolPathRoots {
    const xdgConfig = providerRoots.userHome === os.homedir() ? process.env.XDG_CONFIG_HOME : undefined
    return {
      userHome: providerRoots.userHome, configHome: xdgConfig || path.join(providerRoots.userHome, '.config'), ...extra,
      ...(status?.workBuddyEditions?.length ? { workBuddyEditions: status.workBuddyEditions } : {}),
    }
  }
  // WorkBuddy 的配置位置被环境变量另指过时只记一次：每次检测都会碰到。
  let workBuddyEnvironmentNoted = false
  async function claudeDesktopConfig(status: ExternalClientRuntimeStatus, assertBeforeWrite?: () => void) {
    if (status.detectionError) throw new Error('Claude Desktop 安装位置无法确认，请重新检测')
    const installationPath = status.path ?? undefined
    const { env, storeVirtualization } = await claudeDesktopRoots(installationPath)
    assertBeforeWrite?.()
    const roots = resolveClaudeDesktopPaths({ platform, userHome: providerRoots.userHome, env, installationPath, storeVirtualization })
    return createClaudeDesktopConfigService({
      dataDirectory: managerDataDirectory,
      ...roots,
      assertBeforeWrite,
      assertUnmanaged: serviceOptions.assertClaudeDesktopUnmanaged ?? (() => assertClaudeDesktopUnmanaged({ platform, userHome: providerRoots.userHome })),
    })
  }
  /**
   * 「这个客户端该对哪个地址、用谁的账号对账」只算一次：检测、连接自检与保存
   * 后的复测读的必须是同一份，否则换过站点或换过账号的用户会在三处拿到三种
   * 说法。
   */
  function externalClientContext(tool: ExternalToolId) {
    const activeSite = activeRelaySite()
    const owner = serviceOptions.getExternalClientAccountId?.() ?? null
    const baseUrl = tool === 'claudeDesktop' ? activeSite.providerBaseUrls.claude : activeSite.providerBaseUrls.codex
    // 归属按配置所在那条线路的地址认：平时就是当前线路，Claude Desktop 从官方登录切回时也认这个站的别的线路（#1112）。
    const ownedOnRoute = (apiKey: string, routeBaseUrl: string) => owner !== null
      && serviceOptions.getExternalClientAccountId?.() === owner
      && activeRelaySite().id === activeSite.id
      && externalOwnership.matches(tool, owner, routeBaseUrl, apiKey)
    const belongsToCurrentAccount = (apiKey: string) => ownedOnRoute(apiKey, baseUrl)
    return { activeSite, owner, baseUrl, belongsToCurrentAccount, ownedOnRoute }
  }
  /**
   * WorkBuddy 的 models.json 里没有星芒的模型之外，还要星芒从没替当前账号配过它（客户删了星芒那条就不再加回去），
   * 配置位置也没被环境变量另指过，才算能自动连（D7）。别的客户端不看这两条。
   */
  function workBuddyUntouched(status: ExternalClientRuntimeStatus, env: NodeJS.ProcessEnv): boolean {
    if (status.tool !== 'workbuddy') return true
    if (workBuddyConfiguredByEnvironment(env)) {
      if (status.installed && !workBuddyEnvironmentNoted) {
        workBuddyEnvironmentNoted = true
        runtimeLog?.log('info', 'config', 'external-client.workbuddy.config-dir-env', 'WorkBuddy 的配置位置被环境变量另指过，不替它自动连接', {})
      }
      return false
    }
    const owner = serviceOptions.getExternalClientAccountId?.() ?? null
    return owner !== null && !externalOwnership.recorded(status.tool, owner)
  }
  async function describeExternalClient(status: ExternalClientRuntimeStatus): Promise<ExternalClientStatus> {
    const { baseUrl, belongsToCurrentAccount } = externalClientContext(status.tool)
    if (status.tool === 'claudeDesktop') {
      try {
        const connection = await (await claudeDesktopConfig(status)).inspectConnection(baseUrl, belongsToCurrentAccount)
        return { ...status, ...connection, ...(claudeDesktopModelsOutdatedFor(connection) ? { modelsOutdated: true } : {}) }
      } catch {
        return { ...status, configured: false, model: null, configurationSource: 'unknown',
          configurationError: 'Claude Desktop 本地配置目录无法确认，请重新检测。' }
      }
    }
    const env = providerRoots.userHome === os.homedir() ? process.env : {}
    const xdgConfig = env.XDG_CONFIG_HOME
    if (status.tool === 'opencode' && xdgConfig && !path.isAbsolute(xdgConfig)) return { ...status, configured: false, model: null,
      configurationSource: 'unknown', configurationError: relativeXdgConfigHomeMessage }
    const externalPlatform = platform === 'win32' || platform === 'darwin' ? platform : 'linux'
    const dataHome = env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME) ? { dataHome: env.XDG_DATA_HOME } : {}
    const { pristine, ...connection } = inspectExternalToolConnection(status.tool, externalPlatform, externalToolRoots(status, dataHome), baseUrl, belongsToCurrentAccount)
    const fresh = pristine && !(status.tool === 'opencode' && openCodeConfiguredByEnvironment(env)) && workBuddyUntouched(status, env) ? { pristine: true } : {}
    return { ...status, ...connection, ...fresh }
  }
  /**
   * 客户端配置里那把密钥。**只在主进程内部用**：它要被拿去发一次真实请求，
   * 永远不跨 IPC（I3）。取不出来（没配、不是当前账号写的、文件读不了）一律
   * 回 null，由调用方按「未配置 / 本地配置」去说。
   */
  async function externalClientProbeCredential(
    status: ExternalClientRuntimeStatus,
    baseUrl: string,
    belongsToCurrentAccount: (apiKey: string) => boolean,
    savedModel?: string,
  ): Promise<ExternalToolProbeCredential | null> {
    try {
      if (status.tool === 'claudeDesktop') {
        return await (await claudeDesktopConfig(status)).inspectGatewayCredential(baseUrl, belongsToCurrentAccount)
      }
      const xdgConfig = providerRoots.userHome === os.homedir() ? process.env.XDG_CONFIG_HOME : undefined
      if (xdgConfig && !path.isAbsolute(xdgConfig)) return null
      const externalPlatform = platform === 'win32' || platform === 'darwin' ? platform : 'linux'
      return resolveExternalToolProbeCredential(status.tool, externalPlatform, externalToolRoots(status), baseUrl, belongsToCurrentAccount, savedModel)
    } catch {
      // 读不出来不是自检失败，是「本地配置」层的结论，由 describeExternalClient
      // 那一份已经算出来的 configurationSource 去说。
      return null
    }
  }
  /**
   * 外部客户端的连接自检。「检查」页与保存后的复测走同一条路，所以两处永远
   * 给同一句结论。answered 是保存时刚用同一把密钥照 Claude Desktop 开机检查那条请求试通过的型号：
   * 它开机要挑的正是其中一个时，复测不再给它发一遍（每发一条都是一条扣钱的对话，yoyo 2026-12-14），
   * 默认那个照旧发，读回来的密钥和地址还是靠它核。
   */
  async function checkExternalClientConnection(
    tool: ExternalToolId,
    knownStatus?: ExternalClientRuntimeStatus | null,
    savedModel?: string,
    answered?: ClaudeDesktopAnsweredModels,
  ): Promise<ExternalClientCheckResult> {
    const { activeSite, baseUrl, belongsToCurrentAccount } = externalClientContext(tool)
    // 装没装这件事只在 Windows 上要跑一轮 PowerShell 盘点。调用方手里已经有一份
    // 时就用那份：保存配置之后顺手自检不该为此再盘点一次机器。
    const status = knownStatus ?? (await externalClientRuntime.scan()).find((entry) => entry.tool === tool) ?? null
    const described = status ? await describeExternalClient(status) : null
    const credential = status && described?.configurationSource === 'xingmang'
      ? await externalClientProbeCredential(status, baseUrl, belongsToCurrentAccount, savedModel)
      : null
    return runExternalClientCheck({
      tool,
      installed: status?.installed === true,
      baseUrl,
      configurationSource: described?.configurationSource ?? 'unknown',
      configurationError: described?.configurationError ?? null,
      model: credential?.model ?? described?.model ?? null,
      apiKey: credential?.apiKey ?? null,
      ...(credential?.startupCheckModel && !claudeDesktopStartupCheckAnswered(credential, answered) ? { startupCheckModel: credential.startupCheckModel } : {}),
      ...(described?.officialAccount ? { officialAccount: true } : {}),
    }, activeSite.id, { fetch: serviceOptions.relayFetch })
  }
  async function scanExternalClients(force = false): Promise<ExternalClientStatus[]> {
    const started = ++externalScansStarted
    const attempt = captureExternalRouteAttempt()
    // 本机盘点几分钟内复用（见 external-client-runtime 的缓存），配置每次都重读：
    // 保存配置之后那次刷新要看到的正是刚写下去的那份。
    const followed = await followExternalClientRoutes(await externalClientRuntime.scan({ force }), attempt)
    const clients = await markOtherAccounts(followed, attempt)
    // 反馈报告要答「客户端装没装、什么版本、配置指没指向当前账号」，而生成报告
    // 时不该再发一轮探测（同 latestTraySystem 的取舍）。这份快照就是那一段的
    // 数据源：只在用户自己点检测时更新。
    latestExternalClients = clients
    const claudeDesktop = clients.find((entry) => entry.tool === 'claudeDesktop')
    if (claudeDesktopMacCodeFollowsScans && claudeDesktop?.installed && claudeDesktop.path && !claudeDesktop.detectionError) {
      void seedClaudeDesktopMacCode(claudeDesktop.path)
    }
    // 下次开机首页先摆它（已知13）。强制重扫与普通扫描可能交错完成，落盘只让后开始的那一轮
    // 覆盖先开始的，同 CLI 那份快照。
    if (started > newestExternalScanSaved) {
      newestExternalScanSaved = started
      void externalClientCache?.save(clients)
    }
    return clients
  }
  /**
   * 回到星芒窗口时只现看 WorkBuddy 这一家（yoyo 2026-11-18「改」）。只认得出新装的就够了：刚装好的没有星芒那条，
   * 用不着跟线路、换 Key，整轮检测时再跟。不落盘、不改反馈报告那份快照，那两份都要每家各一条的整份。
   */
  async function scanExternalClient(tool: ExternalToolId): Promise<ExternalClientStatus> {
    const attempt = captureExternalRouteAttempt()
    const client = await describeExternalClient(await externalClientRuntime.scanOne(tool))
    return (await markOtherAccounts([client], attempt))[0]
  }

  /** 1.0 点「连接」以前现读：客户在 WorkBuddy 里自己加的型号叫什么。只给名字，不给地址和密钥。 */
  async function readWorkBuddyOwnModels(): Promise<string[]> {
    const status = await externalClientRuntime.scanOne('workbuddy')
    if (status.detectionError) throw new Error('暂时未能确认 WorkBuddy 的安装位置，请重新检测')
    return listWorkBuddyOwnModels(platform === 'win32' || platform === 'darwin' ? platform : 'linux', externalToolRoots(status))
  }

  /**
   * 1.0 只在给界面的本次检测结果上标记。先按原有规则认当前账号（WorkBuddy 里它的模型可能排在旧账号后面），
   * 再看剩下的：只认本机确实给别的账号写过、现在还启用的同一份，两站、各条线路都算。不能凭 other 猜。
   */
  async function markOtherAccounts(clients: ExternalClientStatus[], attempt: ExternalRouteAttempt): Promise<ExternalClientStatus[]> {
    const matches = await otherAccountCredentials(clients, attempt)
    if (!matches.size || !attempt.current()) return clients
    return clients.map((client) => {
      const found = matches.get(client.tool)
      if (!found) return client
      const status: ExternalClientStatus = { ...client, model: found.model, usesAnotherAccount: true }
      // 只认这次核实过归属的那份连接。同一型号也可能换了账号。
      bindExternalLaunchFingerprint(status, createHash('sha256').update(JSON.stringify([found.baseUrl, found.apiKey])).digest('hex'))
      return status
    })
  }

  // 仅在主进程内使用。确认换号时排进写队列后重新读取，不能把检测结果当成写入授权。
  async function otherAccountCredentials(clients: ExternalClientStatus[], attempt: ExternalRouteAttempt) {
    const result = new Map<ExternalToolId, ExternalClientKeyCredential>()
    if (!serviceOptions.preserveExternalClientAccount || !attempt.owner || !attempt.current()) return result
    const candidates = clients.filter((client) => isActiveExternalToolId(client.tool) && client.installed && !client.detectionError
      && client.configurationSource === 'other' && !client.configurationError && !client.officialAccount && !client.ccSwitchProfile
      && !client.pristine && !client.routePending && !client.keyPending && client.configurationReady !== false
      && !(client.tool === 'workbuddy' && providerRoots.userHome === os.homedir() && workBuddyConfiguredByEnvironment(process.env)))
    if (!candidates.length) return result
    const matches = await externalOwnership.readOtherAccountMatcher(attempt.owner)
    if (!matches || !attempt.current()) return result
    await Promise.all(candidates.map(async (client) => {
      const found = await externalClientKeyCredential(client, relayRouteSiteIds, (baseUrl, apiKey) => matches(client.tool, baseUrl, apiKey))
      if (!found) return
      if (client.tool === 'workbuddy') {
        // 未连当前账号时 model 可能只是列表第一条（客户自己加的）。重连按型号名写每一版，必须都对上同一条。
        const { model, baseUrl, apiKey } = found
        if (!model || model !== model.trim() || model.length > 256 || /[\x00-\x1f\x7f]/.test(model)) return
        if (client.workBuddyEditions && client.workBuddyEditions.length > 1) {
          for (const edition of client.workBuddyEditions) {
            const single = { ...client, workBuddyEditions: [edition] }
            if (!await externalClientProbeCredential(single, baseUrl, (key) => key === apiKey, model)) return
          }
        }
      }
      result.set(client.tool, found)
    }))
    if (!attempt.current()) result.clear()
    return result
  }
  async function cachedExternalClients(): Promise<ExternalClientStatus[]> {
    if (latestExternalClients || !externalClientCache) return []
    const cached = await externalClientCache.load()
    // 读文件这几毫秒里真的检测可能已经回来了，那就不必再给旧的。
    return latestExternalClients || !cached ? [] : cached
  }
  /** 反馈报告用的上一份客户端快照；还没检测过时为 null，那一段写「未能读取」。 */
  function getLastExternalClients(): ExternalClientStatus[] | null {
    return latestExternalClients
  }
  function installProgressFor(target: RendererMessageTarget) {
    return (event: ExternalClientInstallProgress) => {
      if (!target.isDestroyed()) {
        try { target.send('external-clients:install-progress', event) } catch { /* Installation continues if the renderer exits. */ }
      }
    }
  }
  // 工作台只装应用。经典入口还会放 Claude Code 和工作区、读取配置并更新首页快照，不能借用。
  async function installWorkbenchClaudeDesktop(
    target: RendererMessageTarget,
    assertInstallAllowed: () => void | Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    const status = await externalClientRuntime.install('claudeDesktop', installProgressFor(target), {
      assertInstallAllowed,
      signal,
      assertInstallCurrent() {
        if (target.isDestroyed()) throw new Error('安装条件已变化，请重新检测工具。')
      },
    })
    if (status.tool !== 'claudeDesktop' || !status.installed || !status.path || status.detectionError !== null) {
      throw new Error('无法确认 Claude Desktop 是否安装成功，请重新检测')
    }
  }
  async function installExternalClient(tool: ExternalToolId, target: RendererMessageTarget, request?: DesktopAppUpdateRequest): Promise<ExternalClientStatus> {
    const forward = installProgressFor(target)
    const status = await (request ? externalClientRuntime.install(tool, forward, request) : externalClientRuntime.install(tool, forward))
    // 装好或更新好 Claude Desktop 就在后台把它的工作区下好，不等客户点进 Cowork（yoyo 2026-11-20）；Mac 上连它要的
    // Claude Code 一起放好，客户装完从启动台直接开也能用。
    if (tool === 'claudeDesktop' && status.installed && status.path && !status.detectionError) {
      const clientPath = status.path
      void seedClaudeDesktopMacCode(clientPath).then(() => claudeDesktopWorkspaceSeeder.seed(clientPath)).catch(() => undefined)
    }
    const attempt = captureExternalRouteAttempt()
    const [described] = await markOtherAccounts([await describeExternalClient(status)], attempt)
    // 就地替换而不是追加：这份快照的顺序就是反馈报告与界面读到的顺序。
    latestExternalClients = latestExternalClients?.some((entry) => entry.tool === tool)
      ? latestExternalClients.map((entry) => entry.tool === tool ? described : entry)
      : [...(latestExternalClients ?? []), described]
    return described
  }
  const cancelExternalClientInstall = (tool: ExternalToolId) => externalClientRuntime.cancelInstall(tool)
  async function launchedClientRunning(tool: ExternalToolId): Promise<boolean | null> {
    const clientPath = launchedClientPaths.get(tool)
    if (clientPath === undefined) return null
    if (clientPath === null) return false
    return await externalClientRuntime.stillRunning?.(tool, clientPath) ?? null
  }
  async function launchExternalClient(tool: ExternalToolId, target?: RendererMessageTarget): Promise<ExternalClientLaunchResult> {
    // Claude Desktop 第一次用、每次自己升级以后都要从官网下 1GB 多的组件，国内直连下不动：先在后台替他连上
    // 加速（#1373）。连不上照常打开（它永不抛错，这里再兜一层）。
    if (tool === 'claudeDesktop' && serviceOptions.prepareClaudeDesktopLaunch) {
      await serviceOptions.prepareClaudeDesktopLaunch({ isDesktopRunning: () => launchedClientRunning('claudeDesktop') }).catch(() => undefined)
    }
    const unwatch = tool === 'claudeDesktop' && target ? claudeDesktopSeedProgress.watch(target) : null
    try {
      return await externalClientRuntime.launch(tool)
    } catch (error) {
      if (tool === 'claudeDesktop') launchedClientPaths.set(tool, null)
      throw error
    } finally {
      unwatch?.()
    }
  }
  /**
   * 保存之后立刻回读一遍并自检。这一步问出来的比保存时那次模型清单校验多两件
   * 事：写下去的配置本机能不能原样读回来、读回来的那把密钥在客户端真正会打的
   * 那个地址上还认不认。自检本身出岔子不该把「已经写成功了」变成失败，所以整
   * 段吞掉异常，只是结果变成 null（界面照实说「这次没测成」）。
   */
  async function verifySavedExternalClient(
    tool: ExternalToolId,
    knownStatus?: ExternalClientRuntimeStatus | null,
    savedModel?: string,
    answered?: ClaudeDesktopAnsweredModels,
  ): Promise<ExternalClientCheckResult | null> {
    try {
      return await checkExternalClientConnection(tool, knownStatus, savedModel, answered)
    } catch {
      return null
    }
  }
  /**
   * 装好或登录以后自动连的那一次（D7），排到队里、真要写之前再看一眼：还是从没配置过、也没开着才写。渲染层
   * 挑型号那几秒里客户可能自己在配置窗口保存过，或者把客户端打开了；这时一个字不写，原因只进运行日志。
   */
  async function assertAutomaticTarget(tool: ExternalToolId, status: ExternalClientRuntimeStatus | undefined): Promise<void> {
    // WorkBuddy 开着也写：它盯着 models.json，改了自己就同步（2026-11-18 拆安装包核实）。另两家开着时不碰。
    const described = status?.installed && (!status.running || tool === 'workbuddy') && !status.detectionError ? await describeExternalClient(status) : null
    if (!described?.pristine) throw new Error(`${externalClientNames[tool]} 已有配置或正在运行，本次未自动连接`)
  }
  /** 1.0 明确选了换成当前账号。只查新账号的型号清单，不发对话测试。 */
  async function switchConfirmedExternalAccount(
    tool: ExternalToolId, model: string, apiKey: string, keySource: ExternalClientKeySource | undefined,
    attempt: ExternalRouteAttempt, assertCurrent: () => void,
  ): Promise<ExternalClientConfigResult> {
    const { owner, site } = attempt
    const changed = () => new Error('客户端配置已变化，本次未切换，请重新检测')
    if (!serviceOptions.preserveExternalClientAccount || !owner || !isActiveExternalToolId(tool)
      || (keySource !== 'configured' && keySource !== 'account') || !apiKey || apiKey.length > 16384 || /[\s\x00-\x1f\x7f]/.test(apiKey)) throw changed()
    assertCurrent()
    // 两次都只核对本机的安装位置，不顺带查更新或安装器。
    const status = await externalClientRuntime.scanOne(tool, { requireKnownInstallation: true })
    if (status.tool !== tool || !status.installed || status.detectionError) throw changed()
    const client = await describeExternalClient(status)
    const found = (await otherAccountCredentials([client], attempt)).get(tool)
    assertCurrent()
    if (!found || found.apiKey === apiKey || (found.model !== null && found.model !== model)) throw changed()
    const nextBaseUrl = tool === 'claudeDesktop' ? site.providerBaseUrls.claude : site.providerBaseUrls.codex
    const change = { baseUrl: found.baseUrl, from: found.apiKey, to: apiKey, nextBaseUrl, model: found.model }
    let savedModel = model
    const verify = async (models: readonly string[], reserved?: ReadonlySet<string>) => {
      assertCurrent()
      const offered = await fetchAvailableModels(apiKey, { bypassCache: true, site })
      assertCurrent()
      const name = externalClientNames[tool]
      // WorkBuddy 的同连接条目分不出是谁加的。Claude Desktop 有自己的菜单归属记录，交给配置事务逐项核对。
      if (tool === 'workbuddy' && models.some(entry => entry !== found.model && !offered.includes(entry))) {
        throw new Error(`当前账号不支持 ${name} 正在使用的部分型号，已保留原配置。请先在 ${name} 中移除用不了的型号，再重新切换。`)
      }
      // 只替换确认为旧账号写入、现在不能用的默认型号。不抢占客户自己添加的同名条目。
      if (found.model && !offered.includes(found.model)) {
        const claude = tool === 'claudeDesktop'
        const choices = offered.filter(entry => isCliModelName(entry) && !isNonInteractiveCliModel(entry)
          && !reserved?.has(entry) && (!claude || /claude/i.test(entry)))
        const replacement = resolveDefaultCliModel(claude ? 'claude' : 'codex', choices)
        if (!replacement) {
          throw new Error(models.some(entry => offered.includes(entry))
            ? `当前账号能用的型号都已在 ${name} 中单独添加，已保留原配置。请先在 ${name} 中移除用不了的型号，再重新切换。`
            : '当前账号没有适用于这个工具的可用型号，已保留原配置。')
        }
        savedModel = replacement
      } else if (!offered.includes(model)) {
        throw new Error(`当前账号不支持 ${name} 正在使用的部分型号，已保留原配置。`)
      }
      const latest = await externalClientRuntime.scanOne(tool, { requireKnownInstallation: true })
      if (!latest.installed || latest.detectionError || latest.tool !== tool || latest.path !== status.path
        || JSON.stringify(latest.workBuddyEditions) !== JSON.stringify(status.workBuddyEditions)) throw changed()
      const matches = await externalOwnership.readOtherAccountMatcher(owner)
      if (!matches?.(tool, change.baseUrl, change.from)) throw changed()
      assertCurrent()
      return { replacement: savedModel === model ? null : savedModel, offered }
    }
    let saved: { path: string; files: string[]; backups: string[] }
    if (tool === 'claudeDesktop') {
      const gateway = await claudeDesktopConfig(status, assertCurrent)
      const updated = await gateway.switchAccount(change, verify)
      saved = { ...updated, files: updated.files ?? [updated.path] }
      claudeDesktopModelsOutdated = null
    } else {
      const externalPlatform = platform === 'win32' || platform === 'darwin' ? platform : 'linux'
      saved = await switchWorkBuddyAccount(externalPlatform, externalToolRoots(status), change,
        async (models, reserved) => (await verify(models, reserved)).replacement, assertCurrent)
    }
    try {
      await externalOwnership.write(tool, owner, nextBaseUrl, apiKey, keySource)
    } catch {
      throw new Error(`${externalClientNames[tool]} 的配置已更改，但未能记录账号归属，请重新检测。`)
    }
    assertCurrent()
    return { tool, model: savedModel, path: saved.path, files: saved.files, backups: saved.backups, outcome: 'configured',
      message: '已切换到当前账号，原配置已备份。', restartRequired: tool === 'claudeDesktop', connectionVerified: false, connection: null }
  }

  function configureExternalTool(
    tool: ExternalToolId,
    requested: ExternalToolConfigOptions,
    assertBeforeWrite?: () => void,
    keySource?: ExternalClientKeySource,
    options: { automatic?: boolean; onlyIfAnotherAccount?: true } = {},
  ): Promise<ExternalClientConfigResult> {
    const attempt = options.onlyIfAnotherAccount ? captureExternalRouteAttempt() : null
    const work = async (): Promise<ExternalClientConfigResult> => {
      assertBeforeWrite?.()
      const activeSite = activeRelaySite()
      const owner = serviceOptions.getExternalClientAccountId?.() ?? null
      const apiKey = requested.apiKey?.trim() ?? ''
      const model = requested.model?.trim() ?? ''
      if (!model || model.length > 256 || /[\x00-\x1f\x7f]/.test(model)) throw new Error('请选择有效模型')
      const assertContext = () => {
        assertBeforeWrite?.()
        if (attempt && !attempt.current()) throw new Error('账号或线路已变化，请重新检测')
        if (activeRelaySite().id !== activeSite.id) throw new Error('账号已变化，请重新配置')
        if ((serviceOptions.getExternalClientAccountId?.() ?? null) !== owner) throw new Error('账号已变化，请重新配置')
      }
      if (attempt) {
        if (options.automatic) throw new Error('请确认后再切换客户端账号')
        return switchConfirmedExternalAccount(tool, model, apiKey, keySource, attempt, assertContext)
      }
      const models = await fetchAvailableModels(apiKey, { bypassCache: true })
      assertContext()
      if (!models.includes(model)) throw new Error('当前密钥不支持所选模型，请重新检测')
      if (tool === 'claudeDesktop') {
        const status = (await externalClientRuntime.scan()).find((entry) => entry.tool === tool)
        assertContext()
        if (!status?.installed) throw new Error('请先安装 Claude Desktop，再保存第三方推理配置')
        // Claude Desktop 的型号菜单就是写进去的那份清单。选中的排第一当默认，其余 Claude 型号照它开机检查那条
        // 请求各发一个字，试通了才放进去（claude-desktop-models.ts）：0.2.12 把列着的全写进去（#685），里面有发不
        // 通的，客户那边就型号被拒、发消息没回复；#746 起只写一个，客户又在 Claude Desktop 里换不了型号。
        const baseUrl = activeSite.providerBaseUrls.claude
        const selection = await resolveClaudeDesktopModels(model, models, async (candidate) => {
          // 试到一半换了账号：还没派出去的型号不再拿上一个账号的密钥去试（#2375 C2）。这里抛错算没通，
          // 试完紧跟着那次 assertContext 照旧把整次保存停下。
          assertContext()
          return (await runConnectionProbe(
            buildGatewayMessagesProbe(externalClientNames.claudeDesktop, baseUrl, candidate, apiKey),
            { fetch: serviceOptions.relayFetch, timeoutMs: claudeDesktopModelProbeTimeoutMs },
          )).ok
        })
        assertContext()
        runtimeLog?.log('info', 'config', 'external-client.claude-desktop.models', 'Claude Desktop 型号菜单只放试通了的型号', {
          models: selection.models.length, rejected: selection.rejected,
        })
        const gateway = await claudeDesktopConfig(status, assertContext)
        if (options.automatic) {
          await assertAutomaticTarget(tool, status)
          assertContext()
        }
        const input = { baseUrl, apiKey, authScheme: 'bearer' as const, models: selection.models }
        const result = await gateway.saveGateway(input)
        assertContext()
        if (owner) await externalOwnership.write(tool, owner, baseUrl, apiKey, keySource)
        // 保存那一下候选都看过了：首页「立即同步」那一句收起，这把密钥列着的 Claude 型号记一笔，开机不再当新上的。
        claudeDesktopModelsOutdated = null
        await recordClaudeDesktopModels(gateway, apiKey, models)
        const connection = await verifySavedExternalClient(tool, status, undefined, { apiKey, models: selection.models.slice(1) })
        return { tool, model, path: result.path, files: result.files, backups: result.backups,
          outcome: 'configured', message: result.warnings.join(' '),
          restartRequired: result.restartRequired,
          connectionVerified: connection?.ok === true, connection }
      }
      const externalPlatform = platform === 'win32' || platform === 'darwin' || platform === 'linux' ? platform : 'linux'
      const xdgConfig = providerRoots.userHome === os.homedir() ? process.env.XDG_CONFIG_HOME : undefined
      if (tool === 'opencode' && xdgConfig && !path.isAbsolute(xdgConfig)) throw new Error(relativeXdgConfigHomeMessage)
      // WorkBuddy 要知道装的是哪几版（每版一份 models.json）：盘点几分钟内复用，这里一般不用再跑一轮。
      const status = tool === 'workbuddy' || options.automatic ? (await externalClientRuntime.scan()).find((entry) => entry.tool === tool) : undefined
      assertContext()
      if (options.automatic) {
        await assertAutomaticTarget(tool, status)
        assertContext()
      }
      const result = await saveExternalToolConfig(tool, externalPlatform, externalToolRoots(status), { apiKey, model, baseUrl: activeSite.providerBaseUrls.codex,
        protocol: tool === 'workbuddy' ? 'chat-completions' : requested.protocol ?? 'responses',
        // 自动连的那一次：WorkBuddy 里已经有星芒的或者同名的模型就整笔不写（主进程在这次读出来的内容上再核一遍）。
        ...(options.automatic ? { automatic: true } : {}),
      }, { beforeReplace: assertContext })
      assertContext()
      if (owner) await externalOwnership.write(tool, owner, activeSite.providerBaseUrls.codex, apiKey, keySource)
      // WorkBuddy 里星芒的模型可以有好几条：测刚保存的这一条，不测以前存的第一条（#2375 O3）。
      const connection = await verifySavedExternalClient(tool, latestExternalClients?.find((entry) => entry.tool === tool), tool === 'workbuddy' ? model : undefined)
      return { tool, model, path: result.path, files: result.files, backups: result.backups, outcome: 'configured',
        message: tool === 'workbuddy' ? '配置已写入 WorkBuddy 桌面端。请重新进入「设置 → 模型」选择该模型；如列表未刷新，请重启 WorkBuddy。'
          : '已连接完成。请关闭 OpenCode 后重新打开即可使用；如您在某个项目中单独为 OpenCode 配置过模型，该项目以您自己的配置为准。',
        restartRequired: tool === 'opencode',
        connectionVerified: connection?.ok === true, connection }
    }
    return queueExternalConfigWork(work)
  }
  /**
   * 开机替已经装着的 Claude Desktop 把工作区下好（升到这一版之前装的、从开始菜单直接打开从不点星芒「打开」的，
   * 也能补上）；Mac 上先放它要的 Claude Code 程序（小，聊天和 Code 都靠它）。看这台电脑装没装、装在哪，不管开没开；
   * 下载站只给确认有余额的账号下（yoyo 2026-12-13，两个放的那一边各自问 desktopBucketObjectsAllowed）。永不抛错，原因只进运行日志。叫过一次以后，首页每次检测到 Claude Desktop 也在后台看一眼 Claude Code。
   */
  async function seedClaudeDesktopWorkspace(): Promise<void> {
    claudeDesktopMacCodeFollowsScans = true
    try {
      const status = (await externalClientRuntime.scan()).find((entry) => entry.tool === 'claudeDesktop')
      if (!status?.installed || !status.path || status.detectionError) return
      await seedClaudeDesktopMacCode(status.path)
      await claudeDesktopWorkspaceSeeder.seed(status.path)
    } catch (error) {
      runtimeLog?.log('warn', 'install', 'claude-desktop.workspace-seed.skipped', '开机没认出 Claude Desktop 装在哪，这次不放工作区', {
        reason: 'target-unresolved', cause: redactHomeDirectory(error instanceof Error ? error.message : String(error), providerRoots.userHome, platform),
      })
    }
  }
  // 开机核型号正在跑的那一次：main.ts 开机只叫一次，这里再挡一下同时叫两次。
  let checkingClaudeDesktopModels: Promise<void> | null = null
  /**
   * 开机核一次 Claude Desktop 的型号菜单（0.2.27 复查 L1，claude-desktop-model-check.ts）：只读这把密钥列着的型号，一条
   * 消息都不发。只看星芒替当前账号写的、正在用的、地址在当前线路上的那一份。菜单里有、列表里没有的，Claude Desktop 关着
   * 才拿掉（排进写配置的队，写之前再盘点一次它关着），开着就这次不动、下次开机再看；有新上的或者一个都对不上了，记在
   * claudeDesktopModelsOutdated，首页那张卡提示客户保存一次。核完有要说的、或者拿掉了型号，叫一声界面重读客户端那一栏。
   * 从不抛错，出了岔子只记运行日志。
   */
  function checkClaudeDesktopModels(): Promise<void> {
    checkingClaudeDesktopModels ??= checkClaudeDesktopModelsOnce().finally(() => { checkingClaudeDesktopModels = null })
    return checkingClaudeDesktopModels
  }
  async function checkClaudeDesktopModelsOnce(): Promise<void> {
    const tool = 'claudeDesktop'
    const name = externalClientNames[tool]
    const { activeSite, owner, baseUrl, belongsToCurrentAccount } = externalClientContext(tool)
    if (owner === null) return
    const assertContext = () => {
      if (activeRelaySite().id !== activeSite.id || (serviceOptions.getExternalClientAccountId?.() ?? null) !== owner) {
        throw new Error('账号已变化，这次不核型号')
      }
    }
    let changed = false
    try {
      const status = (await externalClientRuntime.scan()).find((entry) => entry.tool === tool)
      if (!status?.installed || status.detectionError) return
      const menu = await (await claudeDesktopConfig(status)).inspectOwnedModelMenu()
      // 不是星芒替当前账号写的、不在当前线路上（换线路那边会先换过去）、没写清单（Claude Desktop 自己问网关要）、
      // 还是 0.2.12 那串写法（留给开机修复）的，都不核。
      if (!menu || !sameRouteUrl(menu.baseUrl, baseUrl) || !belongsToCurrentAccount(menu.apiKey) || !menu.models.length || menu.legacy) return
      const offered = await fetchAvailableModels(menu.apiKey, { site: activeSite })
      assertContext()
      const plan = planClaudeDesktopModelCheck(menu.models, offered, await readClaudeDesktopModelRecord(managerDataDirectory, menu))
      assertContext()
      if (plan.outdated) {
        claudeDesktopModelsOutdated = { owner, site: activeSite.id }
        changed = true
      }
      let removed: string[] = []
      if (plan.stale.length && status.running) {
        runtimeLog?.log('info', 'config', 'external-client.claude-desktop.models.prune-skipped', `${name} 开着，这次不拿掉停用的型号`, { reason: 'running', stale: plan.stale })
      } else if (plan.stale.length) {
        removed = await queueExternalConfigWork(async () => {
          assertContext()
          // 动文件之前再盘点一次开没开（同换线路）：客户可能是在读型号那几秒里打开的。
          const recheck = async () => {
            const latest = (await externalClientRuntime.scan({ fresh: true })).find((entry) => entry.tool === tool)
            if (latest?.running) throw new Error(`${name} 已经打开了，这次不拿掉型号`)
            if (!latest?.installed || latest.detectionError) throw new Error(`${name} 这次没认出来开没开，这次不拿掉型号`)
            assertContext()
          }
          const saved = await (await claudeDesktopConfig(status, assertContext)).removeModels({ baseUrl: menu.baseUrl, apiKey: menu.apiKey }, plan.stale, recheck)
          return saved.removed
        })
        if (removed.length) changed = true
      }
      if (plan.outdated || removed.length) {
        runtimeLog?.log('info', 'config', 'external-client.claude-desktop.models.checked', removed.length
          ? `已从 ${name} 的型号菜单拿掉服务端停用的型号` : `${name} 的型号菜单需要重新保存一次`, {
          removed, fresh: plan.fresh, outdated: plan.outdated,
        })
      }
    } catch (error) {
      runtimeLog?.log('warn', 'config', 'external-client.claude-desktop.models.check-failed', `${name} 的型号菜单这次没核成，下次开机再看`, {
        reason: credentialFailureReason(error),
      })
    } finally {
      if (changed) serviceOptions.onExternalClientsChanged?.()
    }
  }
  /**
   * 首页 Claude Desktop 卡上那句「可用模型已更新」挂不挂：开机核出来要客户保存一次、还是同一个账号同一个站，而且正在用的
   * 就是当前账号那份（官方登录、被 CC Switch 接管的那会儿另有说法）。客户保存一次就收起（configureExternalTool）。
   */
  function claudeDesktopModelsOutdatedFor(connection: Pick<ExternalClientStatus, 'configured' | 'officialAccount' | 'ccSwitchProfile'>): boolean {
    const flagged = claudeDesktopModelsOutdated
    return flagged !== null && connection.configured && connection.officialAccount !== true && connection.ccSwitchProfile !== true
      && flagged.site === activeRelaySite().id && flagged.owner === (serviceOptions.getExternalClientAccountId?.() ?? null)
  }
  /** 保存成了以后记下这把密钥列着的 Claude 型号（claude-desktop-model-check.ts）。记不下只进运行日志，保存照样算成。 */
  async function recordClaudeDesktopModels(gateway: Awaited<ReturnType<typeof claudeDesktopConfig>>, apiKey: string, offered: readonly string[]): Promise<void> {
    try {
      const menu = await gateway.inspectOwnedModelMenu()
      if (menu?.apiKey === apiKey) await writeClaudeDesktopModelRecord(managerDataDirectory, menu, offered)
    } catch (error) {
      runtimeLog?.log('warn', 'config', 'external-client.claude-desktop.models.record-failed', 'Claude Desktop 的型号记录这次没写成，下次开机按没有记录核', {
        reason: credentialFailureReason(error),
      })
    }
  }
  /**
   * 首页 Claude Desktop 卡上「切回官方账号 / 改用当前账号」。和保存配置排同一个队：两件事改的是同一个
   * 文件。切回当前账号只认星芒替当前账号写的、地址是这个站登记过的线路的那一份，用不上就回 reconnect，
   * 界面接着打开「连接 Claude Desktop」重新保存。官方登录期间换过线路的（#1112），归属按原来那条线路的
   * 地址认，切回时换到当前线路、归属跟着记过来，同换线路。
   */
  function switchExternalClientSource(
    tool: ExternalToolId,
    target: 'account' | 'official',
    assertBeforeWrite?: () => void,
  ): Promise<ExternalClientSourceSwitchResult> {
    const work = async (): Promise<ExternalClientSourceSwitchResult> => {
      if (tool !== 'claudeDesktop') throw new Error('未知的外部客户端类型')
      assertBeforeWrite?.()
      const { activeSite, owner, baseUrl, belongsToCurrentAccount, ownedOnRoute } = externalClientContext(tool)
      const status = (await externalClientRuntime.scan()).find((entry) => entry.tool === tool)
      assertBeforeWrite?.()
      if (!status?.installed) throw new Error(`尚未检测到 ${externalClientNames[tool]}`)
      const gateway = await claudeDesktopConfig(status, assertBeforeWrite)
      if (target === 'official') {
        const result = await gateway.useOfficialLogin(belongsToCurrentAccount)
        runtimeLog?.log('info', 'config', 'external-client.source-switched', 'Claude Desktop 已切回官方登录', { target, running: status.running })
        return { tool, target, outcome: 'switched', backups: result.backups,
          message: '已切回官方账号，原配置已备份。下次打开 Claude Desktop 时请使用您自己的 Claude 账号登录；如 Claude Desktop 正在运行，请完全退出后重新打开。使用星芒期间的聊天记录不会删除，切回当前账号后仍可查看。' }
      }
      const routes = relaySiteProviderBaseUrlVariants(activeSite.id, 'claude')
      const result = await gateway.useGatewayLogin(baseUrl, ownedOnRoute, routes.map((route) => route.baseUrl))
      const moved = result.outcome === 'switched' ? result.moved : undefined
      // 换过线路的记一笔原来是哪条线路，日志里不记地址（同 external-client.route.*）。
      runtimeLog?.log('info', 'config', 'external-client.source-switched', result.outcome === 'switched' ? 'Claude Desktop 已改用当前账号' : 'Claude Desktop 原来那份配置用不上，要重新连接', {
        target, outcome: result.outcome, running: status.running, ...(result.outcome === 'switched' && result.fromCcSwitch ? { fromCcSwitch: true } : {}),
        ...(moved ? { from: routes.find((route) => route.baseUrl === moved.from)?.endpointId ?? null } : {}),
      })
      if (result.outcome === 'reconnect') return { tool, target, outcome: 'reconnect' }
      if (moved && owner !== null) {
        // 归属按账号分开记，这一笔记的就是写进去的那个账号，中途换了账号也照记。地址已经换好、归属没记上的，
        // 下次检测换线路那边补记（external-client.route.recorded）。
        try {
          await externalOwnership.rewrite(tool, owner, baseUrl, moved.apiKey)
        } catch (error) {
          runtimeLog?.log('warn', 'config', 'external-client.route.failed', 'Claude Desktop 已换到当前连接线路，归属没记上，下次检测补记', {
            tool, reason: credentialFailureReason(error),
          })
        }
      }
      return { tool, target, outcome: 'switched', backups: result.backups,
        // 从 CC Switch 那份换回星芒那份（一键恢复，yoyo 2026-12-13「桌面端接管」原字）。
        message: result.fromCcSwitch ? '已恢复为当前账号，请完全退出 Claude Desktop 后重新打开。'
          : '已改用当前账号，原配置已备份。如 Claude Desktop 正在运行，请完全退出后重新打开以生效。' }
    }
    return queueExternalConfigWork(work)
  }
  /**
   * 账号恢复或换线后，星芒替当前账号写进 Claude Desktop、WorkBuddy 的那一份跟着换到当前线路，
   * 只换地址，Key、型号和别的设置都不动。规矩同 #872：线路已经定下、地址是这个站登记过的另一条、归属对得上、
   * 客户端没开着，四条都满足才写；开着就先不写，那一行带 routePending。和保存配置排同一个队。
   * 主进程自己做，检测时也顺带做。换过以后归属
   * 记在新地址上：客户端要是又把旧的那份写了回来，那份不再算星芒的，不会来回改。
   *
   * 选过线路的人连读配置也排进队：同时有两次检测时，后一次要读到前一次换完的那份，不然
   * 首页会被它旧的结论盖回去。
   */
  let externalRoutesDisposed = false
  function captureExternalRouteAttempt(isCurrent?: () => boolean): ExternalRouteAttempt {
    // 盘点本身也要等。先记下会话，防止等到一半退出重登同一账号，拿上一轮盘点结果写这一轮的文件。
    const site = activeRelaySite()
    const owner = serviceOptions.getExternalClientAccountId?.() ?? null
    const revision = serviceOptions.getExternalClientSessionRevision?.()
    const to = relayRouting.selection(site.id)
    const currentSession = () => !externalRoutesDisposed && serviceOptions.getExternalClientSessionRevision?.() === revision
      && (serviceOptions.getExternalClientAccountId?.() ?? null) === owner && activeRelaySite().id === site.id
    const current = () => currentSession() && relayRouting.selection(site.id) === to && (isCurrent?.() ?? true)
    return { site, owner, to, currentSession, current }
  }

  // 只跟线路：不要借首页的整轮检测触发换账号换 Key、下载组件或写首页快照。没给这两家记过归属时连盘点也省掉。
  async function followExternalClientRoutesNow(isCurrent?: () => boolean): Promise<void> {
    const attempt = captureExternalRouteAttempt(isCurrent)
    const { owner, to } = attempt
    try {
      if (!owner || to === undefined || !attempt.current()) return
      if (!externalToolIds.some((tool) => externalOwnership.recorded(tool, owner))) return
      await checkExternalClientRoutes(attempt)
    } finally {
      // 先让这一轮比对前后两份待办（换回原线路时要撤下提示），盘点失败了也要撤掉旧线路的定时器。
      syncExternalRouteTimer()
    }
  }

  async function checkExternalClientRoutes(attempt: ExternalRouteAttempt): Promise<void> {
    const statuses = await externalClientRuntime.scan({ force: true })
    if (attempt.current()) await followExternalClientRoutes(statuses, attempt, true)
  }

  // C11：外部客户端开着、换线路要等它退出的，每 5 分钟只看一眼它的进程（runtime.stillRunning，不做整轮盘点），
  // 星芒窗口回到前台时也看一眼（同一个客户端两次至少隔 2 分钟）；退了就整轮检测一次，换线路在那一轮里做，
  // 写之前照旧再盘点一次（followExternalClientRoute 的 recheck）。一直看到换成、线路又变、换账号或星芒退出，
  // 不设次数上限：Claude Desktop 往往整天开着。看不出开没开的（检测失败）退成每 15 分钟整轮检测一次。
  // 跟着工具换 Key 开着等的（#1113）也记在这里，两个站都等，那一行带 keyPending。
  const externalRoutePending = new Map<ExternalToolId, {
    path: string | null
    checkedAt: number
    scannedAt: number
    attempt: ExternalRouteAttempt
    routePending: boolean
    keyPending: boolean
  }>()
  let cancelExternalRouteRecheck: (() => void) | null = null
  let recheckingExternalRoutes = false
  const externalRouteRecheckMs = 5 * 60 * 1000
  const externalRouteFocusGapMs = 2 * 60 * 1000
  const externalRouteFullScanMs = 15 * 60 * 1000

  function noteExternalRoutePending(
    clients: readonly ExternalClientStatus[],
    attempt: ExternalRouteAttempt,
    keyPending?: ReadonlySet<ExternalToolId>,
  ): void {
    if (!attempt.current()) return
    const now = toolRouteNow()
    for (const [tool, entry] of externalRoutePending) {
      if (!clients.some((client) => client.tool === tool) && (keyPending || !entry.keyPending)) externalRoutePending.delete(tool)
    }
    for (const client of clients) {
      const known = externalRoutePending.get(client.tool)
      // 只跟线路的那轮不看密钥，也就不能把另一轮记下的等待换 Key 抹掉。
      const waitingForKey = keyPending?.has(client.tool) ?? Boolean(known?.keyPending && known.attempt.currentSession())
      const routePending = Boolean(client.routePending && client.routeRecheck)
      if (routePending || waitingForKey) {
        // 后台挂起时通知窗口重读；重读不能把队列给的取消条件盖成一次无条件的重试。
        const same = known?.path === client.path && known.attempt.current()
        externalRoutePending.set(client.tool, {
          path: client.path, attempt: same && keyPending ? known.attempt : attempt, routePending, keyPending: waitingForKey,
          checkedAt: same ? known.checkedAt : now, scannedAt: same ? known.scannedAt : now,
        })
      } else {
        externalRoutePending.delete(client.tool)
      }
    }
    syncExternalRouteTimer()
  }

  function syncExternalRouteTimer(): void {
    for (const [tool, entry] of externalRoutePending) {
      if (!(entry.keyPending ? entry.attempt.currentSession() : entry.attempt.current())) externalRoutePending.delete(tool)
    }
    if (!externalRoutePending.size) {
      cancelExternalRouteRecheck?.()
      cancelExternalRouteRecheck = null
    } else if (!cancelExternalRouteRecheck && !recheckingExternalRoutes) {
      const cancel = scheduleToolRouteTimer(() => {
        if (cancelExternalRouteRecheck !== cancel) return
        cancelExternalRouteRecheck = null
        void recheckExternalRoutes('timer')
      }, externalRouteRecheckMs)
      cancelExternalRouteRecheck = cancel
    }
  }

  function externalRouteCheckDue(entry: { checkedAt: number }, trigger: 'timer' | 'focus', now: number): boolean {
    return trigger === 'timer' || now - entry.checkedAt >= externalRouteFocusGapMs
  }

  /** 挨个看等着的客户端退出没有。一起退出的都在这一次里处理完，后一家不用再等五分钟。 */
  async function checkQuitExternalClients(trigger: 'timer' | 'focus'): Promise<void> {
    const now = toolRouteNow()
    for (const tool of [...externalRoutePending.keys()]) {
      // 前一家那轮检测会把记录换成新的一份，所以每次现取；那一轮里顺带换好的已经不在了。
      const entry = externalRoutePending.get(tool)
      if (!entry || !externalRouteCheckDue(entry, trigger, now)) continue
      entry.checkedAt = now
      const running = entry.path ? await externalClientRuntime.stillRunning?.(tool, entry.path) ?? null : null
      // 进程检查期间可能退出、重登或另一次检测替换了待办。旧回调不能替新任务发起一次检测。
      syncExternalRouteTimer()
      if (externalRoutePending.get(tool) !== entry) continue
      if (running === true || (running === null && now - entry.scannedAt < externalRouteFullScanMs)) continue
      // 整轮检测顺带看了别家：看不出开没开的那几家不用紧接着再检测一遍。
      for (const other of externalRoutePending.values()) if (entry.keyPending || !other.keyPending) other.scannedAt = now
      const waiting = [...externalRoutePending.keys()]
      if (entry.keyPending) await scanExternalClients(true)
      else await checkExternalClientRoutes(entry.attempt)
      if (entry.attempt.currentSession() && waiting.some((id) => !externalRoutePending.has(id))) {
        serviceOptions.onToolRouteFollowed?.()
        if (entry.keyPending) serviceOptions.onExternalClientsChanged?.()
      }
    }
  }

  async function recheckExternalRoutes(trigger: 'timer' | 'focus'): Promise<void> {
    if (externalRoutesDisposed || recheckingExternalRoutes) return
    recheckingExternalRoutes = true
    try {
      syncExternalRouteTimer()
      const runAccountWork = serviceOptions.runAccountWork ?? ((task: () => Promise<void>) => task())
      // 没有到点要看的就不占账号工作：窗口来回切时这里走得很勤。
      if ([...externalRoutePending.values()].some((entry) => externalRouteCheckDue(entry, trigger, toolRouteNow()))) {
        await runAccountWork(() => checkQuitExternalClients(trigger))
      }
    } catch (error) {
      runtimeLog?.log('warn', 'config', 'external-client.route.recheck-failed', '外部客户端这次没检测成，稍后再看', { reason: credentialFailureReason(error) })
    } finally {
      recheckingExternalRoutes = false
      syncExternalRouteTimer()
    }
  }

  function recheckPendingExternalRoutes(): void {
    if (externalRoutePending.size) void recheckExternalRoutes('focus')
  }

  // 星芒退出时停掉还在等客户端退出的那次回头看（createSystemService 的 disposeToolRoutes 调）。
  function cancelPendingExternalRouteRecheck(): void {
    externalRoutesDisposed = true
    externalRoutePending.clear()
    externalRoutesFollowed.clear()
    cancelExternalRouteRecheck?.()
    cancelExternalRouteRecheck = null
  }

  async function followExternalClientRoutes(
    scanned: readonly ExternalClientRuntimeStatus[],
    attempt: ExternalRouteAttempt,
    routesOnly = false,
  ): Promise<ExternalClientStatus[]> {
    const statuses = scanned.filter((status) => isActiveExternalToolId(status.tool))
    const describe = () => Promise.all(statuses.map(describeExternalClient))
    const { to } = attempt
    if (!attempt.current()) return routesOnly ? [] : describe()
    if (to === undefined && !await externalKeyTarget(statuses)) {
      const clients = await describe()
      // 之前开着等换 Key 的，现在不用换了（客户自己重配过、Claude Code 又换了别的）：别再隔 5 分钟看一眼。
      if (externalRoutePending.size) noteExternalRoutePending(clients, attempt, new Set())
      return clients
    }
    const work = async () => {
      const clients = await describe()
      const updated = new Map<ExternalToolId, ExternalClientStatus>()
      // 已经在当前线路上的不用再读一遍（Windows 商店版读 Claude Desktop 配置要起一次 PowerShell）；
      // 没装上的看不出开没开，不碰。
      const candidates = to === undefined ? [] : statuses.flatMap((status) => {
        const client = clients.find((entry) => entry.tool === status.tool)
        return client && status.installed && !status.detectionError && client.configurationSource === 'other' ? [{ status, client, to }] : []
      })
      for (const { status, client, to } of candidates) {
        if (!attempt.current()) break
        try {
          const next = await followExternalClientRoute(status, client, to, attempt)
          if (next) updated.set(status.tool, next)
        } catch (error) {
          runtimeLog?.log('warn', 'config', 'external-client.route.failed', `${externalClientNames[status.tool]} 的连接线路这次没换成，下次检测再试`, {
            tool: status.tool, to, reason: credentialFailureReason(error),
          })
        }
      }
      // 换 Key 放在换线路之后：两样都要换时，这一轮先换地址；旧 Key 在新线路上不认、地址没换成的，Key 照样换，
      // 地址下一轮再换。排队这会儿工具的 Key 可能又换过，所以进了队再看一次。
      const keyPending = new Set<ExternalToolId>()
      const keyTarget = !routesOnly && attempt.current() ? await externalKeyTarget(statuses) : null
      if (keyTarget) {
        for (const status of statuses) {
          if (!attempt.current()) break
          const client = updated.get(status.tool) ?? clients.find((entry) => entry.tool === status.tool)
          if (!client || !status.installed || status.detectionError) continue
          const followed = await followExternalClientKey(status, client, keyTarget, attempt.currentSession)
          if (followed.client) updated.set(status.tool, followed.client)
          if (followed.pending) keyPending.add(status.tool)
        }
      }
      const result = clients.map((client) => updated.get(client.tool) ?? client)
      const changed = routesOnly && (result.some((client) => updated.get(client.tool)?.configured)
        || result.some((client) => Boolean(client.routePending) !== Boolean(externalRoutePending.get(client.tool)?.routePending)))
      noteExternalRoutePending(result, attempt, routesOnly ? undefined : keyPending)
      if (changed && attempt.current()) serviceOptions.onExternalClientsChanged?.()
      return result
    }
    return queueExternalConfigWork(work)
  }
  /** 这一轮要不要看外部客户端跟没跟上工具的 Key：一个都没装上、看不出装没装的不看（#1113）。 */
  async function externalKeyTarget(statuses: readonly ExternalClientRuntimeStatus[]): Promise<ManagedKeyFollowTarget | null> {
    return statuses.some((status) => status.installed && !status.detectionError) ? managedKeyFollowTarget() : null
  }
  /**
   * #1113：Claude Desktop 默认借 Claude Code 那把星芒密钥，WorkBuddy、OpenCode 也能选「使用某工具当前的密钥」。
   * 星芒替那个工具换了 Key（撤销后换新、失效重签、换组）以后，客户端要跟上的就是它现在用的那把，连同缓存一起交出。
   * 只交这台电脑上托管 Key 换过、自己也已经换上缓存里那把的工具。已知37：换了账号、工具同步成新账号那把的，客户端
   * 手上要是上一个账号给这个工具的那把也跟上，所以同一个站别的账号缓存过 Key 时也交出。两样都没有回 null：没登录、
   * 从没换过，或者工具自己还没换上（写配置没成、客户换成了别的 Key、换账号时没勾这个工具），这时不替客户端做主。
   * 主进程内部专用，密钥永不跨 IPC（I3）。
   */
  async function managedKeyFollowTarget(): Promise<ManagedKeyFollowTarget | null> {
    const owner = serviceOptions.getExternalClientAccountId?.() ?? null
    if (owner === null || !serviceOptions.readCurrentManagedCliKeys) return null
    const cachedKeys = await serviceOptions.readCurrentManagedCliKeys().catch(() => [])
    // 1.0 换账号要由客户自己选，后台扫描、开机和退出后补查都不能替换前一个账号的配置。同账号换密钥照旧。
    const otherAccounts = !serviceOptions.preserveExternalClientAccount && cachedKeys.length && serviceOptions.readOtherManagedCliKeyAccounts
      ? (await serviceOptions.readOtherManagedCliKeyAccounts().catch(() => [])).filter((account) => account.owner !== owner) : []
    // 别的账号给同一个工具缓存过另一把：换账号以后客户端手上可能还是那一把。
    const otherAccountKey = (entry: StoredManagedCliKey) => otherAccounts.some((account) => account.keys.some((key) => key.provider === entry.provider && key.key !== entry.key))
    // 先只看缓存：这台电脑上的托管 Key 从没被星芒换过、也没有别的账号时，一个工具的配置都不读。
    const inUse = cachedKeys.flatMap((entry) => {
      if (isRetiredProviderId(entry.provider) || (!entry.replacedKeyDigests?.length && !otherAccountKey(entry))) return []
      const tool = inspectNativeProviderConfig(entry.provider)
      return tool.hasApiKey && tool.matchesRelay && tool.apiKey === entry.key ? [{ provider: entry.provider, apiKey: entry.key }] : []
    })
    const keys = inUse.filter((key) => cachedKeys.some((entry) => entry.provider === key.provider && entry.replacedKeyDigests?.length))
    const previousAccounts = otherAccounts.filter((account) => account.keys.some((entry) => inUse.some((key) => key.provider === entry.provider && key.apiKey !== entry.key)))
    if ((!keys.length && !previousAccounts.length) || (serviceOptions.getExternalClientAccountId?.() ?? null) !== owner) return null
    return { owner, keys, cachedKeys, inUse, previousAccounts }
  }
  /**
   * 星芒刚替某个工具换了 Key（保存配置那一下）：马上看一眼外部客户端要不要跟上，不等下次检测。先只看缓存和工具配置，
   * 没有要跟的不为它盘点一遍本机客户端。这一轮是后台做的，界面手上还是换之前那份（换账号时首页在同步工具之前就读过
   * 客户端），换成了叫一声让它重读。
   *
   * 换账号时同步到 Claude Code、Codex 是连着保存两家，各叫一次这里。以前两轮各跑各的：后一轮在前一轮换完之前就记下
   * 了计数，两轮都看到「变了」，界面重读两次（#1413 的用例在 Mac CI 上偶发红）。现在一轮跑着时再叫，只记一笔「跑完
   * 再看一遍」，后一家刚写的 Key 照样跟上，从头到尾只叫一次。
   */
  async function followManagedKeysNow(): Promise<void> {
    if (followingManagedKeys) {
      followManagedKeysAgain = true
      return followingManagedKeys
    }
    followingManagedKeys = followManagedKeyRounds()
    return followingManagedKeys
  }
  async function followManagedKeyRounds(): Promise<void> {
    const before = externalKeysFollowed
    try {
      do {
        followManagedKeysAgain = false
        if (await managedKeyFollowTarget()) await scanExternalClients()
      } while (followManagedKeysAgain)
    } finally {
      // 最后一次看完和这里之间没有 await：之后再叫的另起一轮，不会挂在一个已经不再回头看的轮次上。
      followingManagedKeys = null
      if (externalKeysFollowed !== before && !externalRoutesDisposed) {
        serviceOptions.onToolRouteFollowed?.()
        serviceOptions.onExternalClientsChanged?.()
      }
    }
  }
  /**
   * 把客户端那份换成借的那个工具现在的 Key（#1113），只换 Key，地址、型号和别的设置都不动。全都对上才换：
   * 正在用的是星芒替当前账号写的那份、地址是这个站的线路；它那把是缓存记着「被换掉」的某个工具的旧 Key；
   * 不是客户自己填的（保存时记下的来源，0.2.20 以前保存的没记，凭「就是工具换下来的那把」认）；新 Key 认它
   * 用着的型号。用着的不止默认那一个：Claude Desktop 菜单里的、WorkBuddy 存的每一条都拿新 Key 的清单核一遍，
   * 不认的不跟着换（见 moveExternalClientKey）。换了账号的（已知37）认的是上一个账号：见 externalClientKeyChange。
   * 客户端开着就先不写，等它退出再换（同换线路 C11），那一行带 keyPending、pending 交回去记着。
   */
  async function followExternalClientKey(
    status: ExternalClientRuntimeStatus,
    client: ExternalClientStatus,
    target: ManagedKeyFollowTarget,
    currentSession: () => boolean,
  ): Promise<{ client: ExternalClientStatus | null; pending: boolean }> {
    const { tool } = status
    const name = externalClientNames[tool]
    const activeSite = activeRelaySite()
    const { owner } = target
    const assertContext = () => {
      if (!currentSession() || (serviceOptions.getExternalClientAccountId?.() ?? null) !== owner) {
        throw new Error('账号已变化，这次不换密钥')
      }
    }
    const change = await externalClientKeyChange(status, client, activeSite, target)
    if (!change || !currentSession()) return { client: null, pending: false }
    const { found, next } = change
    const switched = change.from !== owner
    const detail = { tool, route: found.route.endpointId, ...(switched ? { accountSwitch: true } : {}) }
    if (status.running) {
      runtimeLog?.log('info', 'config', 'external-client.key.deferred', `${name} 还开着，先不换密钥，退出后再换`, detail)
      return { client: { ...client, keyPending: true }, pending: true }
    }
    const latest = { status }
    try {
      // 新 Key 认它默认那个型号才换，不替客户换型号；Claude Desktop 没写型号（由它自动获取）的，新 Key 能用就够了。
      // 别的型号写之前在重读出来的那份上逐个核（moveExternalClientKey）。
      const models = await fetchAvailableModels(next.apiKey, { bypassCache: true, site: activeSite })
      assertContext()
      if (found.model !== null && !models.includes(found.model)) throw new Error(`新密钥不支持 ${name} 现在用的型号`)
      // 同换线路：动文件之前再盘点一次开没开，要的是拉清单之后才开始的那一轮。
      const recheck = async () => {
        latest.status = (await externalClientRuntime.scan({ fresh: true })).find((entry) => entry.tool === tool) ?? { ...status, installed: false }
        if (latest.status.running) throw new Error(`${name} 还开着，已保留原配置`)
        if (!latest.status.installed || latest.status.detectionError) throw new Error(`${name} 这次没认出来开没开，已保留原配置`)
        assertContext()
      }
      const keyChange = { baseUrl: found.baseUrl, from: found.apiKey, to: next.apiKey, offered: models }
      let unsupportedModels: string[]
      if (switched) {
        // 换了账号：归属先记到当前账号名下（来源照上一个账号那份记），再改客户端。中途断了，客户端手上还是上一个
        // 账号那把，上一个账号的归属也还在，下次检测照样认出来再换。
        await externalOwnership.write(tool, owner, found.route.baseUrl, next.apiKey, change.source)
        unsupportedModels = await moveExternalClientKey(status, keyChange, assertContext, recheck)
      } else {
        await externalOwnership.stageKey(tool, owner, found.route.baseUrl, found.apiKey, next.apiKey)
        unsupportedModels = await moveExternalClientKey(status, keyChange, assertContext, recheck)
        await externalOwnership.rewrite(tool, owner, found.route.baseUrl, next.apiKey)
      }
      externalKeysFollowed += 1
      // 新 Key 不认、没跟过去的那几个型号只进运行日志，客服看得到是哪几个。
      runtimeLog?.log('info', 'config', 'external-client.key.followed', `已把 ${name} 换成 ${cliCatalog[next.provider].name} 现在用的密钥`,
        unsupportedModels.length ? { ...detail, unsupportedModels } : detail)
      return { client: await describeExternalClient(latest.status), pending: false }
    } catch (error) {
      if (latest.status.running) {
        runtimeLog?.log('info', 'config', 'external-client.key.deferred', `${name} 还开着，先不换密钥，退出后再换`, detail)
        return { client: { ...client, ...latest.status, keyPending: true }, pending: true }
      }
      // 拉不到模型清单、型号不在了、写之前客户刚改过配置都走这里：这次不动，下次检测再看。
      runtimeLog?.log('warn', 'config', 'external-client.key.failed', `${name} 的密钥这次没换成，下次检测再试`, {
        ...detail, reason: credentialFailureReason(error),
      })
      return { client: { ...client, ...latest.status }, pending: false }
    }
  }
  /**
   * 这个客户端要换成哪把，换不了回 null。from 是归属记在哪个账号名下：
   * - 当前账号（#1113）：它那把是哪个工具换下来的，就跟那个工具现在那把。
   * - 上一个账号（已知37）：首页认它不是当前账号那份（configurationSource 为 other）；归属记在这个站别的账号名下，
   *   它那把是那个账号缓存里给某个工具的托管 Key；那个工具现在用的是当前账号缓存里那把（换账号时勾了它同步）。
   *   换账号时没同步这个工具的，客户端也不动，跟着客户在「同步到工具」里的选择走。
   * 两种都不动客户自己填的（manual）。只读一遍客户端配置：Windows 上读 Claude Desktop 每次都要起 PowerShell。
   */
  async function externalClientKeyChange(
    status: ExternalClientRuntimeStatus,
    client: ExternalClientStatus,
    activeSite: RelaySite,
    target: ManagedKeyFollowTarget,
  ): Promise<{ found: ExternalClientKeyCredential; next: { provider: ProviderId; apiKey: string }; from: string; source?: ExternalClientKeySource } | null> {
    const { tool } = status
    const { owner } = target
    const unchanged = () => (serviceOptions.getExternalClientAccountId?.() ?? null) === owner
    const sameAccount = (baseUrl: string, apiKey: string) => target.keys.length > 0 && unchanged()
      && externalOwnership.matches(tool, owner, baseUrl, apiKey)
    const switchable = client.configurationSource === 'other' && target.previousAccounts.length > 0
    const previous = (baseUrl: string, apiKey: string) => switchable && unchanged() ? previousAccountKey(tool, target, baseUrl, apiKey) : null
    if (!target.keys.length && !switchable) return null
    const found = await externalClientKeyCredential(status, [activeSite.id], (baseUrl, apiKey) => sameAccount(baseUrl, apiKey) || previous(baseUrl, apiKey) !== null)
    if (!found) return null
    if (sameAccount(found.route.baseUrl, found.apiKey)) {
      const next = target.keys.find((key) => key.apiKey !== found.apiKey && isReplacedManagedKey(key.provider, found.apiKey, target.cachedKeys))
      const recorded = next && unchanged() ? externalOwnership.inspect(tool, owner, found.route.baseUrl, found.apiKey) : null
      // 客户自己在客户端里填的那把，哪怕就是工具的旧 Key 也不动。
      return next && recorded && recorded.source !== 'manual' ? { found, next, from: owner, ...(recorded.source ? { source: recorded.source } : {}) } : null
    }
    const match = previous(found.route.baseUrl, found.apiKey)
    return match ? { found, ...match } : null
  }
  /** 已知37：这把是不是这个站别的账号缓存里给某个工具的托管 Key、归属记在那个账号名下、不是客户自己填的。 */
  function previousAccountKey(
    tool: ExternalToolId,
    target: ManagedKeyFollowTarget,
    baseUrl: string,
    apiKey: string,
  ): { next: { provider: ProviderId; apiKey: string }; from: string; source?: ExternalClientKeySource } | null {
    for (const account of target.previousAccounts) {
      const next = target.inUse.find((key) => key.apiKey !== apiKey && isAccountManagedKey(key.provider, apiKey, account.keys))
      if (!next) continue
      const recorded = externalOwnership.inspect(tool, account.owner, baseUrl, apiKey)
      if (!recorded || recorded.source === 'manual') continue
      return { next, from: account.owner, ...(recorded.source ? { source: recorded.source } : {}) }
    }
    return null
  }
  /**
   * 星芒写进这个客户端、现在正用着的那一份（#1113）：route 是它在这个站登记的哪条线路，baseUrl 是配置里原样写着的
   * 地址（Claude Desktop 设置窗口存的可能带斜杠），Key 和型号原样交出（Claude Desktop 没写型号时 model 为 null）。
   * 归属认不认由 owned 说。要改配置时只查当前站，1.0 只读提示查两站。对不上、不在指定站的线路上回 null。主进程内部
   * 专用，密钥永不跨 IPC（I3）。
   */
  async function externalClientKeyCredential(
    status: ExternalClientRuntimeStatus,
    siteIds: readonly string[],
    owned: (baseUrl: string, apiKey: string) => boolean,
  ): Promise<ExternalClientKeyCredential | null> {
    const routes = siteIds.flatMap((id) => relaySiteProviderBaseUrlVariants(id, status.tool === 'claudeDesktop' ? 'claude' : 'codex'))
    if (status.tool === 'claudeDesktop') {
      // 一次读出地址再比：Windows 上每读一次都要起 PowerShell 查管理策略。
      const gateway = await claudeDesktopConfig(status).then((service) => service.inspectOwnedRoute()).catch(() => null)
      const route = gateway ? routes.find((variant) => sameRouteUrl(gateway.baseUrl, variant.baseUrl)) : undefined
      return gateway && route && owned(route.baseUrl, gateway.apiKey) ? { route, ...gateway } : null
    }
    for (const route of routes) {
      const credential = await externalClientProbeCredential(status, route.baseUrl, (apiKey) => owned(route.baseUrl, apiKey))
      if (credential) return { route, baseUrl: route.baseUrl, ...credential }
    }
    return null
  }
  /**
   * 只改 Key 的那一笔写，recheck 的位置同 moveExternalClientRoute。offered 是新 Key 能用的型号：Claude Desktop 一把
   * Key 管整个菜单，新 Key 不认的从菜单里拿掉；WorkBuddy 每条各带各的 Key，新 Key 不认的那条留着原来的 Key。
   * 交回这次没跟过去的型号。
   */
  async function moveExternalClientKey(
    status: ExternalClientRuntimeStatus,
    change: { baseUrl: string; from: string; to: string; offered: readonly string[] },
    assertContext: () => void,
    recheck: () => Promise<void>,
  ): Promise<string[]> {
    if (status.tool === 'claudeDesktop') {
      return (await (await claudeDesktopConfig(status, assertContext)).followKey(change, recheck)).removedModels
    }
    const xdgConfig = providerRoots.userHome === os.homedir() ? process.env.XDG_CONFIG_HOME : undefined
    if (status.tool === 'opencode' && xdgConfig && !path.isAbsolute(xdgConfig)) throw new Error(relativeXdgConfigHomeMessage)
    await recheck()
    return (await followExternalToolKey(status.tool, platform === 'win32' || platform === 'darwin' ? platform : 'linux', externalToolRoots(status), change, { beforeReplace: assertContext })).unsupportedModels
  }
  /** followExternalClientRoutes 里的一个客户端：那一行要换成什么就回什么，不用动时回 null。 */
  async function followExternalClientRoute(
    status: ExternalClientRuntimeStatus,
    client: ExternalClientStatus,
    to: RelayEndpointId,
    attempt: ExternalRouteAttempt,
  ): Promise<ExternalClientStatus | null> {
    const { tool } = status
    const name = externalClientNames[tool]
    const { site: activeSite, owner } = attempt
    if (owner === null) return null
    const followedKey = JSON.stringify([tool, owner])
    const baseUrl = tool === 'claudeDesktop' ? activeSite.providerBaseUrls.claude : activeSite.providerBaseUrls.codex
    const found = await externalClientRouteCredential(status, activeSite, owner)
    if (!attempt.current()) return null
    if (!found) {
      // 换过的又回到原来那份：归属已经记在新地址上，不会再换，只在日志里说一次。
      const followed = externalRoutesFollowed.get(followedKey)
      if (!followed) return null
      externalRoutesFollowed.delete(followedKey)
      if (await externalClientProbeCredential(status, followed.baseUrl, (apiKey) => apiKey === followed.apiKey)) {
        runtimeLog?.log('warn', 'config', 'external-client.route.reverted', `${name} 换过连接线路后又回到了原来那条，不再替它换`, { tool, from: followed.from, to })
      }
      return null
    }
    const detail = { tool, from: found.from, to }
    const assertContext = () => {
      if (!attempt.current()) throw new Error('账号已变化，这次不换线路')
      if (!externalOwnership.matches(tool, owner, found.ownedBaseUrl, found.apiKey)) throw new Error('外部客户端配置归属已变化')
    }
    assertContext()
    if (found.baseUrl === baseUrl) {
      // 地址已经在当前线路上，归属还记在原来那条：上回换完没记上（记归属那一步失败，或者星芒
      // 正好在两步之间退出）。客户端那份不用再动，补记归属就行。
      await externalOwnership.rewrite(tool, owner, baseUrl, found.apiKey)
      runtimeLog?.log('info', 'config', 'external-client.route.recorded', `${name} 已在当前连接线路上，补记归属`, detail)
      return await describeExternalClient(status)
    }
    // 开着先不写：两个站都隔 5 分钟回头看一眼，关了自动换。
    // 一开始就开着的、拉清单那几秒里才打开的（下面 catch 那一支）都按这一份标，不然后者关掉以后没人回头看（总单 #34）。
    const deferred = { routePending: true, routeRecheck: true }
    if (status.running) {
      runtimeLog?.log('info', 'config', 'external-client.route.deferred', `${name} 还开着，连接线路暂未改动`, detail)
      return { ...client, ...deferred }
    }
    const latest = { status, moved: false }
    try {
      // 新线路上认这把 Key、型号也还在才换，不替客户换型号（同 #872）；Claude Desktop 没写型号
      // （由它自动获取）的那份，新线路认这把 Key 就够了。
      const models = await fetchAvailableModels(found.apiKey, { bypassCache: true, site: activeSite })
      assertContext()
      if (found.model !== null && !models.includes(found.model)) throw new Error('当前密钥不支持所选模型，请重新检测')
      // 动文件之前再盘点一次客户端开没开，放在写之前最后一步异步里（同 #872）。要的是这之后才
      // 开始的那一轮：客户端可能是在拉清单那几秒里打开的，而那时正在跑的盘点可能比它早。
      const recheck = async () => {
        latest.status = (await externalClientRuntime.scan({ fresh: true })).find((entry) => entry.tool === tool) ?? { ...status, installed: false }
        if (latest.status.running) throw new Error(`${name} 还开着，已保留原配置`)
        if (!latest.status.installed || latest.status.detectionError || latest.status.path !== status.path
          || JSON.stringify(latest.status.workBuddyEditions) !== JSON.stringify(status.workBuddyEditions)) {
          throw new Error(`${name} 这次没认出来开没开，已保留原配置`)
        }
        assertContext()
      }
      await moveExternalClientRoute(status, { from: found.baseUrl, to: baseUrl, apiKey: found.apiKey }, assertContext, recheck)
      latest.moved = true
      assertContext()
      externalRoutesFollowed.set(followedKey, { from: found.from, baseUrl: found.baseUrl, apiKey: found.apiKey })
      await externalOwnership.rewrite(tool, owner, baseUrl, found.apiKey)
      runtimeLog?.log('info', 'config', 'external-client.route.followed', `已把 ${name} 换到当前连接线路`, detail)
      return await describeExternalClient(latest.status)
    } catch (error) {
      if (latest.status.running) {
        runtimeLog?.log('info', 'config', 'external-client.route.deferred', `${name} 还开着，连接线路暂未改动`, detail)
        return { ...client, ...latest.status, ...deferred }
      }
      // 拉不到模型清单、型号不在了、写之前客户刚改过配置也走这里：这次不动，下次检测再试。
      // 地址已经换好、只是归属没记上的，下次检测补记（上面 recorded 那一支）。
      runtimeLog?.log('warn', 'config', 'external-client.route.failed', latest.moved
        ? `${name} 已换到当前连接线路，归属没记上，下次检测补记` : `${name} 的连接线路这次没换成，下次检测再试`,
      { ...detail, reason: credentialFailureReason(error) })
      return { ...client, ...latest.status }
    }
  }
  /**
   * 星芒替当前账号写的那一份在这个站的哪条线路上：from 是归属记在哪条线路，baseUrl 是那份配置
   * 现在指着的地址，Key 和型号原样交出（Claude Desktop 没写型号时 model 为 null）。baseUrl 是另一条
   * 线路的，跟着换；已经是当前线路的（上回地址换好了、归属没记上），补记归属。归属对不上、不是
   * 这个站登记过的线路，回 null。别名也认：直连原来的地址是 IP 测试入口，那时存的那份归属记在
   * IP 上，现在 IP 退成别名、要关掉，得跟着换到域名。主进程内部专用，密钥永不跨 IPC（I3）。
   */
  async function externalClientRouteCredential(
    status: ExternalClientRuntimeStatus,
    activeSite: RelaySite,
    owner: string,
  ): Promise<{ from: RelayEndpointId; ownedBaseUrl: string; baseUrl: string; apiKey: string; model: string | null } | null> {
    const provider = status.tool === 'claudeDesktop' ? 'claude' : 'codex'
    const current = activeSite.providerBaseUrls[provider]
    const routes = relaySiteProviderBaseUrlVariants(activeSite.id, provider)
      .map((variant) => ({ from: variant.endpointId, baseUrl: variant.baseUrl }))
      .filter((route) => route.baseUrl !== current)
    const unchanged = () => serviceOptions.getExternalClientAccountId?.() === owner && activeRelaySite().id === activeSite.id
    const ownedRoute = (apiKey: string) => unchanged() ? routes.find((route) => externalOwnership.matches(status.tool, owner, route.baseUrl, apiKey)) : undefined
    if (status.tool === 'claudeDesktop') {
      // 一次读出地址再比：Windows 上每读一次都要起 PowerShell 查管理策略。
      const gateway = await claudeDesktopConfig(status).then((service) => service.inspectOwnedRoute()).catch(() => null)
      const route = gateway ? ownedRoute(gateway.apiKey) : undefined
      if (!gateway || !route) return null
      const at = sameRouteUrl(gateway.baseUrl, current) ? current : sameRouteUrl(gateway.baseUrl, route.baseUrl) ? route.baseUrl : null
      return at ? { ...gateway, from: route.from, ownedBaseUrl: route.baseUrl, baseUrl: at } : null
    }
    for (const route of routes) {
      const credential = await externalClientProbeCredential(status, route.baseUrl, (apiKey) => ownedRoute(apiKey) === route)
      if (credential) return { ...credential, from: route.from, ownedBaseUrl: route.baseUrl, baseUrl: route.baseUrl }
    }
    const credential = await externalClientProbeCredential(status, current, (apiKey) => ownedRoute(apiKey) !== undefined)
    const route = credential ? ownedRoute(credential.apiKey) : undefined
    return credential && route ? { ...credential, from: route.from, ownedBaseUrl: route.baseUrl, baseUrl: current } : null
  }
  /**
   * 只改地址的那一笔写：Claude Desktop 改网关地址，WorkBuddy、OpenCode 改星芒那几条的地址。
   * recheck 是写之前最后看一眼客户端开没开，放在最后一步异步之后：Claude Desktop 那边商店版目录、
   * 管理策略都要起 PowerShell，所以交给 followRoute 在那之后调。
   */
  async function moveExternalClientRoute(
    status: ExternalClientRuntimeStatus,
    route: { from: string; to: string; apiKey: string },
    assertContext: () => void,
    recheck: () => Promise<void>,
  ): Promise<void> {
    if (status.tool === 'claudeDesktop') {
      await (await claudeDesktopConfig(status, assertContext)).followRoute(route.from, route.to, route.apiKey, recheck)
      return
    }
    const xdgConfig = providerRoots.userHome === os.homedir() ? process.env.XDG_CONFIG_HOME : undefined
    if (status.tool === 'opencode' && xdgConfig && !path.isAbsolute(xdgConfig)) throw new Error(relativeXdgConfigHomeMessage)
    await recheck()
    await followExternalToolRoute(status.tool, platform === 'win32' || platform === 'darwin' ? platform : 'linux', externalToolRoots(status), route, { beforeReplace: assertContext })
  }

  return {
    scanExternalClients,
    scanExternalClient,
    readWorkBuddyOwnModels,
    cachedExternalClients,
    getLastExternalClients,
    installExternalClient,
    installWorkbenchClaudeDesktop,
    cancelExternalClientInstall,
    launchExternalClient,
    checkExternalClientConnection,
    configureExternalTool,
    switchExternalClientSource,
    followExternalClientRoutesNow,
    recheckPendingExternalRoutes,
    followManagedKeysNow,
    cancelPendingExternalRouteRecheck,
    checkClaudeDesktopModels,
    seedClaudeDesktopWorkspace,
  }
}
