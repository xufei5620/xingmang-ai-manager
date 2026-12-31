// 保存工具配置的那一段（#1070 第 3 步，从 system-service.ts 的 createSystemService 原样搬来）：保存配置、换型号、
// 刷新菜单、配置摘要和明文密钥，打开前的型号核对，开机补模板缺省项，Codex 随包型号名单的写入和收回，
// 写进各家工具的钩子和状态行（含 Grok 换终端后重写钩子），以及退役 Gemini 留下的接入清理。
//
// 各簇共用的那份在 system-service-context.ts（问中转能用哪些型号的 fetchAvailableModels 也在那里）；首页检测、
// 外部客户端、线路跟随、官方账号那几样由 createSystemService 传进来（ConfigSaveServiceDependencies）。
// 这里只 import system-service.ts 的类型。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { GrokWriteUnconfirmedError } from './account-source-switch'
import { offeredModelUpgradeKey, type SeededToolDefault } from './app-settings'
import { activeProviderIds, isActiveProviderId, type ProviderId, providerIds } from './catalog'
import { type CcSwitchLeftover, inspectCcSwitchInstalled, resolveCcSwitchLeftover } from './cc-switch-leftover'
import { buildClaudeStatusLineCommand } from './claude-status-line'
import { providerConfigRoot } from './codex-home'
import { createConfigReadCache } from './config-read-cache'
import {
  buildCliHookInvocation,
  cliHookEventsDirectory,
  type CliHookInvocation,
  cliHookTargetsStale,
  grokCliHookCommand,
  grokCliHookShellChanged,
  type GrokWindowsShell,
  resolveGrokWindowsShell,
} from './cli-hooks'
import { type CliModelHints, isRetiredCliModel } from './cli-model-defaults'
import { type CodexDesktopPackageProbe, inspectCodexDesktopPackage } from './codex-desktop-service'
import { trustedCommandEnvironment } from './command-runner'
import {
  buildCodexRelayModelCatalog,
  codexCliAcceptsModelCatalog,
  codexDesktopAcceptsModelCatalog,
  type CodexDesktopCatalogProbe,
  type CodexModelCatalog,
  codexModelCatalogContent,
  codexModelCatalogListsModel,
  codexModelCatalogRequiredCliVersion,
  type CodexModelCatalogVerdict,
  combineCodexModelCatalogVerdicts,
  fitCodexModelCatalogToCli,
  parseCodexModelCatalog,
  type ParsedCodexModelCatalog,
  appendCodexModelCatalog,
  bundledDeepSeekCodexModelCatalogSource,
  readBundledCodexModelCatalog,
} from './codex-model-catalog'
import {
  applyProviderModelReplace,
  applyProviderPickerRefresh,
  claudeFallbackModelMissing,
  claudeModelPickerNeedsRefresh,
  codexModelCatalogNeedsRefresh,
  codexDeepSeekModelCatalogTargetUsable,
  codexFullAccessTemplateRevision,
  codexModelCatalogTargetUsable,
  codexOfficialAliasPending,
  fillRelayTemplateDefaults,
  applyClaudeToggle,
  type ClaudeToggle,
  type ClaudeToggleOutcome,
  type ClaudeWriteBoundaryStatus,
  readClaudeWriteBoundary,
  inspectCodexModelCatalogOnDisk,
  inspectManagedCliHookParts,
  inspectManagedCliHookTargets,
  inspectOfficialLogin,
  inspectProviderConfig,
  inspectRetiredGeminiIntegrations,
  managedGlobalResponseLanguagePresent,
  type NativeConfigInspection,
  type NativeConfigSummary,
  type AccountSwitchWrite,
  planProviderModelReplace,
  planProviderPickerRefresh,
  planProviderRouteFollow,
  providerConfigPaths,
  type ProviderRoutePlan,
  relayTemplateDefaultsPending,
  relayTemplateRevision,
  removeRetiredGeminiIntegrations,
  restoreCodexOfficialAlias,
  restoreManagedCliHooks,
  type RetiredGeminiIntegrations,
  rewriteManagedCliHooks,
  saveCodexDeepSeekConfig,
  saveProviderConfig,
  type NativeConfigSaveResult,
  type SeededToolDefaults,
  takeBackCodexModelCatalog,
  toNativeConfigSummary,
  unreadableGrokConfig,
  withRecordedConfigReads,
  withSharedConfigReads,
} from './config-files'
import { type EditorId, ensureEditorClaudeLoginPromptDisabled } from './editor-claude-login-prompt'
import type { MacosCodexAppInspection } from './macos-codex-app'
import { isReplacedManagedKey, type StoredManagedCliKey } from './managed-cli-key-store'
import {
  type RelayEndpointId,
  type RelayRouteSiteId,
  type RelaySite,
  relayProviderBaseUrlEquals,
  relayProviderBaseUrls,
  relaySiteEndpointIdForBaseUrl,
  relaySiteExactEndpointIdForBaseUrl,
  relaySiteForProviderBaseUrl,
  relaySiteProviderBaseUrlVariants,
} from './relay-sites'
import {
  planRemovedCliHooksRestore,
  readRemovedCliHooks,
  type RemovedCliHooks,
  removedCliHooksContent,
  replaceRemovedCliHooks,
} from './removed-cli-hooks'
import { emptyRunningToolsReport, type RunningToolsReport } from './running-tools'
import type { AppConfigSummary, CodexDeepSeekSavePayload, CodexReadinessStatus, ConfigSavePayload, ToolStatus } from './system-service'
import { checkDeepSeekKey, DeepSeekKeyCheckError } from './deepseek-key-check'
import { deepSeekKeyMessages, type DeepSeekKeyCheckResult, isDeepSeekCodexModel, normalizeDeepSeekKey } from './deepseek-platform'
import type { ClaudeToggleResult } from './ipc-contract'
import { modelAccessCacheKey, sameNativeConfigSnapshot, type ServiceContext } from './system-service-context'
import { toolConfigIdentity, type ToolConfigOwnership, type ToolTemplateFillResult } from './tool-config-ownership'
import type { CliInstallation } from './tool-installation'
import { createToolModelChecker, type ToolModelCheckTarget } from './tool-model-check'
import type { ToolRouteFollowRecord, ToolRouteFollowState } from './tool-route-follow-state'
import { beginToolRouteRecovery } from './tool-route-recovery'
import type { WindowsCliExecutionMode } from './windows-elevation'
import { withAppendedWindowsPath } from './windows-live-path'
import { isUntouchedStarterWorkspace } from './starter-workspace'
import { resolveRememberedWorkspace } from './workspace-guard'
import { applyStandingInstructions, type StandingInstructionsSaveResult } from './standing-instructions'

export interface AccountSave {
  source: 'account'
  automatic: boolean
  /** 只指定 Codex 并沿用已存的密钥。是否在换型号，仍要进写队列核对原件。 */
  keepCodexKey?: true
  switchWrite?: AccountSwitchWrite
}

/** Grok 的对话已在目标线路上时，出图地址还停在本站另一条线路的两种：定点改得了的，和写法特别、只能整份合并的。 */
function routeMergeStillNeeded(plan: ProviderRoutePlan): boolean {
  return plan.status === 'rewrite' || (plan.status === 'unlocated' && plan.from !== undefined)
}

/** 换线只沿用原来的密钥和型号，不能顺手切换来源、修坏文件或接管冲突的配置。 */
function permitsToolRouteMerge(current: NativeConfigInspection): boolean {
  return current.exists && current.matchesRelay && current.hasApiKey
    && current.apiKey.length > 0 && current.apiKey.trim() === current.apiKey
    && current.model.length > 0 && current.model.trim() === current.model
    && !current.configBroken && !current.configurationConflict && !current.codexAuthBroken
    && !current.codexDeepSeek && !current.codexProviderShadowed && current.codexAuthMode !== 'chatgpt'
}

/**
 * 老版本写下的 Codex 配置把当前账号的服务放在 openai 这类内置名下，Codex 不认那张表，
 * 一打开就 401；这种配置往往没有归属记录，平常会被「来源未经确认就不自动改写」挡住。
 * 只在三件事都对得上时让开机那一轮自动修（yoyo 9-30 同意第十七批 1b）：地址是当前站、
 * 配置里的 Key 正是这次要写入的当前账号 Key、写入只把那张表搬到我们自己的连接名下。
 * 「被改过」（changed）和手动来源不在其列：那是用户动过的配置，照旧只给按钮。
 */
export function permitsShadowedCodexRepair(
  provider: ProviderId,
  before: Pick<NativeConfigInspection, 'hasApiKey' | 'matchesRelay' | 'apiKey' | 'codexProviderShadowed'>,
  previousOwnership: ToolConfigOwnership,
  apiKey: string,
): boolean {
  const key = apiKey.trim()
  return provider === 'codex' && previousOwnership === 'unknown' && before.codexProviderShadowed === true
    && before.hasApiKey && before.matchesRelay && key.length > 0 && before.apiKey === key
}

/**
 * 老客户的 Codex 权限要不要这一次换成完整访问（yoyo 12-13「老客户也改」）：来源记录说这份配置是第 10 版模板
 * 以前星芒写的才换。没有记录（客户自己的配置、记录丢了）不换；已经是第 10 版的不再换，客户换完以后改回去的
 * 星芒不再动。换哪几个值由 config-files.ts 的 widenLegacyCodexRelayPermissions 决定。
 */
export function withLegacyPermissionWidening(
  provider: ProviderId,
  seeded: SeededToolDefaults,
  templateRevision: number | null,
): SeededToolDefaults {
  if (provider !== 'codex' || templateRevision === null || templateRevision >= codexFullAccessTemplateRevision) return seeded
  return { ...seeded, codexWidenLegacyPermissions: true }
}

/**
 * 工具自己读不了的主配置（configBroken）读不出地址，matchesRelay 只能是 false，可这不说明 Key 是别家的
 * （11-18 客户：Codex 的 config.toml 被 PowerShell 5.1 按 GBK 改坏，Key 在 auth.json 里好好的）。来源记录的
 * 指纹里有地址，把地址换成当前站各条线路的地址逐个对一遍：对得上的就是星芒上回替这个账号（account）或客户
 * 自己（manual）写下的那一份，Key 一个字没变，原本就是发给当前站的。地址读得出来的照旧按读到的算，不在此列；
 * 只认这两种记录，没有记录、记录是「看不出来」的一律不认。
 */
export function recoverBrokenConfigOwnership(
  before: NativeConfigInspection,
  siteBaseUrls: readonly string[],
  read: (config: NativeConfigInspection) => ToolConfigOwnership,
): 'account' | 'manual' | null {
  if (before.configBroken !== true || !before.hasApiKey || before.actualBaseUrl) return null
  for (const baseUrl of siteBaseUrls) {
    const ownership = read({ ...before, actualBaseUrl: baseUrl })
    if (ownership === 'account' || ownership === 'manual') return ownership
  }
  return null
}

/**
 * 推 Windows 版 Grok 拿哪个 shell 跑钩子时用的环境：得是从星芒打开 Grok 时它真拿到的那份
 * （provider-launch-service.ts 的 launchProviderOperation）。同一用户身份打开时是启动时的快照再补上注册表里
 * 新加的那几段 PATH；以管理员身份运行星芒（trusted-only）时，那个窗口的环境由 trustedCommandEnvironment
 * 重建，PATH 只留机器目录，用户目录里的 pwsh（商店版在 WindowsApps、scoop 装的）Grok 找不到。照完整 PATH
 * 推会推成 PowerShell、按它写钩子，Grok 却改用 Git Bash 跑，每一轮多一行红字（深查 Shell差异 SH-10）。
 * 这里只拿来推 shell，不拿去起任何进程。
 */
export function grokShellEnvironment(
  mode: WindowsCliExecutionMode,
  baseEnv: NodeJS.ProcessEnv,
  livePath: string | null,
  trustedEnvironment: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv = trustedCommandEnvironment,
): NodeJS.ProcessEnv {
  return mode === 'trusted-only' ? trustedEnvironment(baseEnv) : withAppendedWindowsPath(baseEnv, livePath)
}

/** 看不出来就不带这个字段，旧的快照与测试夹具不用跟着改。 */
export function ccSwitchLeftoverField(leftover: CcSwitchLeftover | null): { ccSwitchLeftover?: CcSwitchLeftover } {
  return leftover ? { ccSwitchLeftover: leftover } : {}
}

/** 首页「提醒设置要修」那两项；「换了命令行」只在真换了时才带，旧快照和测试夹具不用跟着改。null = 引导预览，一律不报。 */
export function cliHooksSummaryFields(
  state: { stale: boolean; shellChanged: boolean; missing?: boolean } | null,
): { cliHooksStale: boolean; cliHooksShellChanged?: true; cliHooksMissing?: true } {
  if (!state) return { cliHooksStale: false }
  if (state.shellChanged) return { cliHooksStale: true, cliHooksShellChanged: true }
  return !state.stale && state.missing ? { cliHooksStale: false, cliHooksMissing: true } : { cliHooksStale: state.stale }
}

/**
 * Windows 上只装 Grok 时不装运行环境（#695），那时钩子写不出来，配置照写，Grok 于是少了做完提醒和
 * 防睡两项。只认本软件替当前账号写的那份（连着星芒、有 Key）；推到 cmd 本来就不写，不算缺。
 * Mac 上的 Grok 从 npm 装，没有运行环境装不上，不会走到这里。
 */
export function grokCliHooksMissing(input: {
  platform: NodeJS.Platform
  provider: ProviderId
  managedTargets: number
  relayConfigured: boolean
  shell: GrokWindowsShell | null
}): boolean {
  return input.platform === 'win32' && input.provider === 'grok' && input.managedTargets === 0
    && input.relayConfigured && input.shell !== null && input.shell !== 'cmd'
}

/**
 * 开机发现的旧钩子要不要不等客户点就改掉（第十八批 1b，yoyo 2026-09-30 同意）：只改本账号写的、
 * 这次启动还没试过的那份。别处来的配置、被改过的配置不自动动，首页照旧给「立即修复」；
 * 试过一次没修好的也不再反复试，免得每次读配置都去改文件。
 */
export function shouldAutoRepairCliHooks(input: {
  stale: boolean
  ownership: ToolConfigOwnership
  attempted: boolean
}): boolean {
  return input.stale && !input.attempted && input.ownership === 'account'
}

/** 这次启动替用户改好了、而且现在确实不再指向旧位置，才带这个字段；旧快照和测试夹具不用跟着改。 */
export function cliHooksAutoRepairedField(autoRepaired: boolean, stale: boolean): { cliHooksAutoRepaired?: true } {
  return autoRepaired && !stale ? { cliHooksAutoRepaired: true } : {}
}

/**
 * Windows 上桌面端是哪一批：Appx 探测明确报了「没有」才算没装，报错、没下结论都算看不出
 * （同 codex-desktop-service.ts 判卸载干净的口径）。
 */
export function codexDesktopCatalogProbeFromPackage(probe: CodexDesktopPackageProbe): CodexDesktopCatalogProbe {
  if (probe.value) return { installed: true, version: probe.value.version }
  return probe.confirmedAbsent === true && !probe.error ? { installed: false, version: null } : { installed: null, version: null }
}

/** Mac 上同理：检测没跑完（detectionFailed）就是看不出，不当没装。 */
export function codexDesktopCatalogProbeFromMacosApp(inspection: MacosCodexAppInspection): CodexDesktopCatalogProbe {
  if (inspection.app) return { installed: true, version: inspection.app.version }
  return inspection.detectionFailed ? { installed: null, version: null } : { installed: false, version: null }
}

/** 读本软件写的 Codex 型号名单的是哪几份 Codex：命令行、桌面端自带的那份，或两边都看。 */
type CodexModelCatalogReaders = 'cli' | 'desktop' | 'all'

type CodexModelCatalogGuardTrigger = 'cli-installed' | 'desktop-installed' | 'startup' | 'before-launch'

/** 收回读不进的名单时只看这次可能变了的那一边：装了命令行只看命令行，开机两边都看。 */
const codexModelCatalogGuardReaders: Record<CodexModelCatalogGuardTrigger, CodexModelCatalogReaders> = {
  'cli-installed': 'cli',
  'desktop-installed': 'desktop',
  startup: 'all',
  'before-launch': 'cli',
}

/**
 * 补设置这一轮看哪些：开机那轮（连同联网后、开通订阅后补跑的那几次）什么都看；渲染层
 * 隔一阵来补做（retry）时只看开机那轮因为工具可能开着而欠下的（第二十六批 E）。
 */
interface TemplateFillRound {
  retry: boolean
  providers: readonly ProviderId[]
  codexModelCatalog: boolean
}

/**
 * 等 start() 起的活落定，signal 一停就不等了（按停下的原因拒绝），活自己接着跑完、结果没人要；
 * 已经停了就不起。给只读的本机探测用：起出去的进程收不回来，放着跑完无害，等它的人不必陪着。
 */
export function unlessStopped<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const work = start()
    function stop(): void {
      reject(signal.reason)
    }
    signal.addEventListener('abort', stop, { once: true })
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

/**
 * 同一个本机探测在 ttlMs 内复用上一次的结果（同时只跑一遍）；forget 之后下一次重新探。
 * probe 自己不该抛错：抛了也会被复用到过期为止。
 */
export function createCachedProbe<T>(probe: () => Promise<T>, ttlMs: number, now: () => number = () => Date.now()) {
  let cached: { at: number; result: Promise<T> } | null = null
  return {
    read(): Promise<T> {
      const at = now()
      // 系统时间往回拨过也重新探，不能让上一次的结论一直用下去。
      if (!cached || at - cached.at >= ttlMs || at < cached.at) cached = { at, result: probe() }
      return cached.result
    },
    forget(): void {
      cached = null
    },
  }
}

/** config:get 每次要从磁盘读的那几样，几秒内接着用（config-read-cache.ts）。 */
interface ConfigFileReads {
  routeRecords: ToolRouteFollowState['providers']
  providers: Record<ProviderId, {
    current: NativeConfigInspection
    officialLoginPresent?: boolean | null
    hooks: { stale: boolean; shellChanged: boolean; missing: boolean } | null
    ownership: ToolConfigOwnership
    usesAnotherAccount?: true
  }>
}

/** 保存配置要用、但归别处管的几样，由 createSystemService 传进来。 */
export interface ConfigSaveServiceDependencies {
  /** 首页检测那边：Codex 命令行装没装、哪一版（核型号名单用），哪些工具正开着（补设置、换型号前看）。 */
  inspectCliTool: (
    provider: ProviderId,
    npmExecutable?: string | null,
    npmGlobalRoot?: string | null,
    executablePath?: string | null,
  ) => Promise<{ status: ToolStatus; installation: CliInstallation | null }>
  inspectRunningTools: (providers: readonly ProviderId[]) => Promise<RunningToolsReport>
  /** 外部客户端那边：保存完替星芒换过 Key 的话，让三个外部客户端跟上。 */
  followManagedKeysNow: () => Promise<void>
  /** 线路跟随那边：整份保存后记下这次写的是哪条线路，配置摘要里带上线路那两个字段。 */
  accountRouteFollowed: Map<ProviderId, string | null>
  accountRouteFaultFollowed: (siteId: string, line: RelayEndpointId) => boolean
  writeToolRouteRecord: (provider: ProviderId, update: (record: ToolRouteFollowRecord) => ToolRouteFollowRecord) => Promise<void>
  toolRouteSummaryFields: (
    provider: ProviderId,
    current: NativeConfigInspection,
    records: ToolRouteFollowState['providers'],
  ) => Pick<NativeConfigSummary, 'relayLine' | 'relayRouteState'>
  /** 官方账号那边：接中转时挪开 Claude Code 的官方 Console Key，写失败放回；Codex 跟着账号开关星芒AI技能。 */
  restoreOfficialCredentialsNow: () => boolean
  moveOfficialCredentialsAside: () => boolean
  withCredentialUndo: (error: unknown, undo: () => unknown, leftover: string) => unknown
  applyXingmangAiSkillForCodexAccount: (official: boolean, switchWrite?: AccountSwitchWrite) => Promise<void>
  /**
   * 线路跟随那边：配置里那把是不是当前账号签给这个工具、本机缓存着的那把（读不到缓存、没接上账号 = 不是）。
   * 「保持当前」重置读不了的配置时，来源记录对不上就靠它认人。缺省 = 不认（旧行为）。
   */
  holdsAccountKey?: (provider: ProviderId, current: NativeConfigInspection) => Promise<boolean>
}

export function createConfigSaveService(context: ServiceContext, dependencies: ConfigSaveServiceDependencies) {
  const {
    store, serviceOptions, platform, windowsExecutionMode, providerRoots, runtimeLog, configOwnership, toolRouteFollow,
    serializeConfigWrite, relayRouting, activeRelaySite, providerRelaySite, inspectNativeProviderConfig,
    detectMacosCodexApp, findInstalledExecutable, credentialFailureReason, refreshWindowsLivePath,
    currentWindowsLivePath, untouchedSince, fetchAvailableModels, notifyRemoteCodexConfigChanged,
  } = context
  const {
    inspectCliTool,
    inspectRunningTools,
    followManagedKeysNow,
    accountRouteFollowed,
    accountRouteFaultFollowed,
    writeToolRouteRecord,
    toolRouteSummaryFields,
    restoreOfficialCredentialsNow,
    moveOfficialCredentialsAside,
    withCredentialUndo,
    applyXingmangAiSkillForCodexAccount,
    holdsAccountKey,
  } = dependencies

  // 这次启动替用户改过的钩子（第十八批 1b）：试过的不再试，改好的让首页说一句。只在内存里，重开软件从头算。
  const autoRepairAttemptedCliHooks = new Set<ProviderId>()
  const autoRepairCheckedOwners = new Set<string>()
  const autoRepairedCliHooks = new Set<ProviderId>()
  let autoRepairQueue: Promise<unknown> = Promise.resolve()

  /**
   * Windows 版 Grok 找得到 Git Bash 就改用它跑钩子，原来按 PowerShell 写的那几行会每一轮报红。
   * 所以星芒装好 Git 之后，把 Grok 配置里本软件那几条钩子按新的 shell 重写一遍（只动我们
   * 写过的那几条，原来没有就不补，同「立即修复」那条路）。失败只记日志，不影响装 Git。
   */
  async function refreshGrokHooksForShellChange(): Promise<void> {
    try {
      const cliHook = await resolveCliHookInvocation()
      if (!cliHook) return
      await serializeConfigWrite(async () => {
        rewriteManagedCliHooks('grok', providerRoots, { cliHook })
      })
      runtimeLog?.log('info', 'config', 'grok-hooks.rewritten', '装好 Git 后按新的命令行重写了 Grok 的钩子', { shell: cliHook.grokWindowsShell ?? null })
    } catch (error) {
      runtimeLog?.log('warn', 'config', 'grok-hooks.rewrite-failed', '装好 Git 后重写 Grok 钩子没成功', { reason: credentialFailureReason(error) })
    }
  }

  /**
   * Windows 上只装 Grok 时没有运行环境，做完提醒和防睡的钩子写不出来（#695）。等这台电脑有了运行环境
   * （星芒装的、客户自己装的都算），就把那几条补上：装好运行环境后、打开 Grok 前、每次启动各看一眼。
   * 只补本软件替当前账号写的那份，其余设置一个字不动，写之前照旧备份。补不上只记日志，下次再看。
   */
  async function addMissingGrokHooks(trigger: 'runtime-installed' | 'before-launch' | 'startup'): Promise<boolean> {
    if (platform !== 'win32') return false
    try {
      await refreshWindowsLivePath()
      if (!managedCliHooksState('grok').missing) return false
      const owner = serviceOptions.getExternalClientAccountId?.() ?? null
      if (!owner || configOwnership.read('grok', inspectNativeProviderConfig('grok'), owner) !== 'account') return false
      const cliHook = await resolveCliHookInvocation()
      // 还是找不到运行环境：首页那句「缺什么」留着，不写文件。
      if (!cliHook || grokCliHookCommand(cliHook) === null) return false
      await serializeConfigWrite(async () => {
        rewriteManagedCliHooks('grok', providerRoots, { cliHook, addIfMissing: true })
      })
      const added = !managedCliHooksState('grok').missing
      runtimeLog?.log(added ? 'info' : 'warn', 'config', added ? 'grok-hooks.added' : 'grok-hooks.add-incomplete',
        added ? '有了运行环境，给 Grok 补上了做完提醒和防睡' : '给 Grok 补做完提醒和防睡没补上', { trigger, shell: cliHook.grokWindowsShell ?? null })
      return added
    } catch (error) {
      runtimeLog?.log('warn', 'config', 'grok-hooks.add-failed', '给 Grok 补做完提醒和防睡没成功', { trigger, reason: credentialFailureReason(error) })
      return false
    }
  }

  function rememberedWorkspaceFor(workspace: string): string | null {
    return resolveRememberedWorkspace(workspace, {
      platform,
      home: providerRoots.userHome,
      defaultWorkspace: os.homedir(),
    })
  }

  // config:get 要的那几样里从磁盘读的（四家的配置和钩子、来源记录、线路跟随记录）几秒内接着用（0.2.24 深查 R3）：
  // 开机那两秒里首页、开机补密钥、线路跟随接连要五遍，每遍几百次磁盘查询。星芒自己写过、读过的文件动过、
  // 账号或站点线路换了都重读，见 config-read-cache.ts。只给 config:get 用：保存、核对快照照旧每次现读。
  const configReads = createConfigReadCache<ConfigFileReads>({ maxAgeMs: serviceOptions.configReadCacheMs ?? 0 })

  function buildConfigSummary(previewOnboarding: boolean, cachedKeys: readonly StoredManagedCliKey[] = []): AppConfigSummary {
    const stored = store.read()
    const owner = serviceOptions.getExternalClientAccountId?.() ?? null
    const ccSwitchInstalled = inspectCcSwitchInstalled(providerRoots.userHome)
    const rememberedWorkspace = rememberedWorkspaceFor(stored.workspace)
    const { routeRecords, providers } = readConfigFiles(previewOnboarding, owner)
    const result = {
      workspace: stored.workspace,
      ...(rememberedWorkspace ? { rememberedWorkspace } : {}),
      ...(rememberedWorkspace && isUntouchedStarterWorkspace(rememberedWorkspace, platform) ? { rememberedWorkspaceFresh: true } : {}),
      ...(rememberedWorkspace && stored.workspaceChosenAt !== undefined ? { rememberedWorkspaceChosenAt: stored.workspaceChosenAt } : {}),
      providers: Object.fromEntries(
        providerIds.map((id) => {
          const { current, hooks, ownership, officialLoginPresent, usesAnotherAccount } = providers[id]
          if (current.configReadFailed) return [id, { ...toNativeConfigSummary(current), configurationOwnership: ownership }]
          const configurationAccountMatched = Boolean(owner) && current.hasApiKey && current.matchesRelay
            && cachedKeys.some((entry) => entry.provider === id && entry.key === current.apiKey)
          const configurationKeyReplaced = Boolean(owner) && current.hasApiKey && current.matchesRelay
            && isReplacedManagedKey(id, current.apiKey, cachedKeys)
          return [id, {
            ...toNativeConfigSummary(current),
            ...(officialLoginPresent !== undefined ? { officialLoginPresent } : {}),
            configurationOwnership: ownership,
            configurationAccountMatched,
            configurationKeyReplaced,
            ...(usesAnotherAccount && !configurationAccountMatched && !configurationKeyReplaced
              && !stored.officialProviders?.includes(id) && !routeRecords[id]?.managedElsewhere ? { usesAnotherAccount: true } : {}),
            ...ccSwitchLeftoverField(resolveCcSwitchLeftover(current, ccSwitchInstalled)),
            ...cliHooksSummaryFields(hooks),
            ...cliHooksAutoRepairedField(!previewOnboarding && autoRepairedCliHooks.has(id), hooks?.stale === true),
            ...(previewOnboarding ? {} : toolRouteSummaryFields(id, current, routeRecords)),
          }]
        }),
      ) as Record<ProviderId, NativeConfigSummary>,
    }
    if (previewOnboarding) {
      result.providers.codex = {
        ...result.providers.codex,
        actualBaseUrl: '',
        exists: false,
        hasApiKey: false,
        matchesRelay: false,
        configurationAccountMatched: false,
        configurationKeyReplaced: false,
        ccSwitchLeftover: undefined,
        apiKeyPreview: null,
        officialAccountEmail: null,
        officialAccountPlan: null,
        officialAccountRenewsAt: null,
        codexAuthMode: null,
        codexProviderName: null,
        codexProviderShadowed: false,
        model: '',
        updatedAt: null,
        files: result.providers.codex.files.map((file) => ({ ...file, exists: false })),
      }
    }
    return result
  }

  function usesRecordedRelay(id: ProviderId, current: NativeConfigInspection, site: RelayRouteSiteId): boolean {
    if (!current.exists || !current.apiKey.trim() || current.configBroken || current.codexAuthBroken || current.configurationConflict
      || current.codexProviderShadowed || current.codexDeepSeek || current.codexAuthMode === 'chatgpt' || current.grokModelIncomplete) return false
    if (current.matchesRelay) return true
    if (site === activeRelaySite().id) return false
    // 跨站时 matchesRelay 本来就是 false。用原站复核同一遍读下的内容，排除另带凭据或被其他设置改道的配置。
    try {
      const inspect = serviceOptions.inspectProviderConfig ?? inspectProviderConfig
      const original = inspect(id, providerRoots, relayProviderBaseUrls(site), { requireCompleteRead: true })
      return original.matchesRelay && !original.configurationConflict && sameNativeConfigSnapshot(current, original)
    } catch { return false }
  }

  function readConfigFiles(previewOnboarding: boolean, owner: string | null): ConfigFileReads {
    // 读的结果跟着这几样变：引导预览不看钩子，来源要比对账号，「是不是当前线路」要比对站点地址。
    const key = JSON.stringify([previewOnboarding, owner, activeRelaySite().providerBaseUrls])
    // 各家的配置文件夹也盯着：多了、少了一份文件（官方登录写出 auth.json、挪开一份），文件夹本身就变了。
    const watched = providerIds.flatMap((id) => {
      const paths = providerConfigPaths(id, providerRoots)
      return [path.dirname(paths[0]), ...paths]
    })
    // Claude Code 的两份登录记录不经下面那套记录读过哪几份的读法，这里自己盯着：登录、/logout 改的就是它们。
    if (!previewOnboarding) watched.push(...claudeLoginRecordPaths())
    // 看配置和看钩子读的是同一份文件，这一整遍只读一遍。
    return configReads.read(key, watched, () => withRecordedConfigReads(() => ({
      routeRecords: toolRouteFollow.read().providers,
      providers: Object.fromEntries(providerIds.map((id) => {
        let current: NativeConfigInspection
        try {
          current = inspectNativeProviderConfig(id)
        } catch (error) {
          // 只在汇总时隔离 Grok 的拒读。单独查看密钥、保存时仍须重新校验并拒绝不安全的路径。
          if (id !== 'grok') throw error
          current = unreadableGrokConfig(providerConfigPaths(id, providerRoots)[0], activeRelaySite().providerBaseUrls.grok)
        }
        if (current.configReadFailed) return [id, { current, hooks: null, ownership: 'unknown' }]
        const { ownership, otherAccountSite } = configOwnership.inspect(id, current, owner)
        return [id, {
          current,
          // 填了密钥或地址的不会是官方来源，不去读那份可能很大的 ~/.claude.json（#2375 B09）。
          ...(id === 'claude' && !previewOnboarding && !current.hasApiKey && !current.actualBaseUrl ? { officialLoginPresent: inspectClaudeLogin() } : {}),
          hooks: previewOnboarding ? null : managedCliHooksState(id),
          ownership,
          ...(!previewOnboarding && isActiveProviderId(id) && otherAccountSite && usesRecordedRelay(id, current, otherAccountSite)
            ? { usesAnotherAccount: true } : {}),
        }]
      })) as ConfigFileReads['providers'],
    })))
  }

  function claudeLoginRecordPaths(): string[] {
    return [path.join(providerRoots.userHome, '.claude.json'), path.join(providerConfigRoot('claude', providerRoots), '.credentials.json')]
  }

  /** 登录记录所在的位置被换成链接之类、查不了的，同样说不准。 */
  function inspectClaudeLogin(): boolean | null {
    try {
      return inspectOfficialLogin('claude', providerRoots)
    } catch {
      return null
    }
  }

  function inspectCodexReadiness(previewOnboarding: boolean): CodexReadinessStatus {
    if (previewOnboarding) return { hasApiKey: false, matchesRelay: false }
    const codex = inspectNativeProviderConfig('codex')
    return { hasApiKey: codex.hasApiKey, matchesRelay: codex.matchesRelay }
  }

  function revealApiKey(provider: ProviderId, previewOnboarding: boolean): string {
    if (previewOnboarding) return ''
    return inspectNativeProviderConfig(provider).apiKey
  }

  /**
   * Claude Code 的状态行命令。解析不到托管 Node、脚本没随包拷进来、路径里带 shell
   * 元字符，一律返回 undefined——状态行是锦上添花，任何一环不成立都只是「这次不写
   * 状态行」，不能让整条配置写入失败。
   */
  async function resolveClaudeStatusLineCommand(provider: ProviderId): Promise<string | undefined> {
    if (provider !== 'claude') return undefined
    const scriptPath = serviceOptions.claudeStatusLineScriptPath
    if (!scriptPath) return undefined
    try {
      const nodeExecutable = await findInstalledExecutable('node')
      if (!nodeExecutable) return undefined
      return buildClaudeStatusLineCommand(nodeExecutable, scriptPath) ?? undefined
    } catch {
      return undefined
    }
  }

  /**
   * 终端里出错、做完、等人时通知星芒的钩子。与状态行同一个口径：哪一环不成立（没有
   * 托管 Node、脚本没随包、路径带 shell 元字符）都只是这次不写，配置照写。
   */
  async function resolveCliHookInvocation(): Promise<CliHookInvocation | undefined> {
    const scriptPath = serviceOptions.cliHookScriptPath
    const dataDirectory = serviceOptions.managerDataDirectory
    if (!scriptPath || !dataDirectory) return undefined
    try {
      const nodeExecutable = await findInstalledExecutable('node')
      if (!nodeExecutable) return undefined
      const invocation = buildCliHookInvocation(nodeExecutable, scriptPath, cliHookEventsDirectory(dataDirectory), platform)
      if (!invocation) return undefined
      if (platform === 'win32') {
        await refreshWindowsLivePath()
        invocation.grokWindowsShell = expectedGrokWindowsShell()
      }
      return invocation
    } catch {
      return undefined
    }
  }

  // 随包那份官方 Codex 型号名单同一次运行里不会变，只读一次；读不成（构建残留、被替换）
  // 也不必每次保存都再试，这次运行就不写名单。
  let bundledCodexModelCatalog: ParsedCodexModelCatalog | null | undefined

  function loadBundledCodexModelCatalog(): ParsedCodexModelCatalog | null {
    if (bundledCodexModelCatalog !== undefined) return bundledCodexModelCatalog
    bundledCodexModelCatalog = null
    const filePath = serviceOptions.bundledCodexModelCatalogPath
    if (!filePath) return null
    try {
      bundledCodexModelCatalog = readBundledCodexModelCatalog(filePath)
    } catch (error) {
      runtimeLog?.log('warn', 'config', 'codex-model-catalog.bundled-unreadable', '随包的 Codex 型号名单读不出来，这次运行不写型号名单', {
        reason: credentialFailureReason(error),
      })
      return null
    }
    bundledCodexModelCatalog = withBundledDeepSeekCodexModels(bundledCodexModelCatalog)
    if (bundledCodexModelCatalog.rejected.length) {
      runtimeLog?.log('warn', 'config', 'codex-model-catalog.bundled-rejected', '随包的 Codex 型号名单里有 Codex 读不进去的型号，已经剔掉', {
        rejected: bundledCodexModelCatalog.rejected,
      })
    }
    return bundledCodexModelCatalog
  }

  // DeepSeek 那份只是加几个型号：读不成只少了 DeepSeek，官方名单照用，GPT 的菜单不受连累。
  function withBundledDeepSeekCodexModels(official: ParsedCodexModelCatalog): ParsedCodexModelCatalog {
    const vendor = loadBundledDeepSeekCodexModelCatalog()
    return vendor ? appendCodexModelCatalog(official, vendor) : official
  }

  // 随包的 DeepSeek 型号资料：接在当前账号那份名单后面，DeepSeek 开放平台来源单独用它。同一次运行里只读一次。
  let bundledDeepSeekCodexModelCatalog: ParsedCodexModelCatalog | null | undefined

  function loadBundledDeepSeekCodexModelCatalog(): ParsedCodexModelCatalog | null {
    if (bundledDeepSeekCodexModelCatalog !== undefined) return bundledDeepSeekCodexModelCatalog
    bundledDeepSeekCodexModelCatalog = null
    const filePath = serviceOptions.bundledDeepSeekCodexModelCatalogPath
    if (!filePath) return null
    try {
      bundledDeepSeekCodexModelCatalog = readBundledCodexModelCatalog(filePath, bundledDeepSeekCodexModelCatalogSource.sha256)
    } catch (error) {
      runtimeLog?.log('warn', 'config', 'codex-model-catalog.deepseek-unreadable', '随包的 DeepSeek 型号资料读不出来，这次运行 Codex 名单里不带 DeepSeek', {
        reason: credentialFailureReason(error),
      })
      return null
    }
    return bundledDeepSeekCodexModelCatalog
  }

  // 读 xingmang-models.json 的不只命令行，还有桌面端自带的那份 Codex：两边是哪一版都在本机
  // 探（命令行读 npm 包的版本或跑一次 --version，桌面端 Windows 问 Appx 包、Mac 看应用包）。
  // 一次保存、开机那一轮会连着问好几遍，30 秒内复用上一次的结论；星芒自己装、卸、更新过
  // 之后作废。
  const codexCliForModelCatalog = createCachedProbe(async (): Promise<{ installed: boolean; version: string | null } | null> => {
    try {
      const { status } = await inspectCliTool('codex', null, null)
      return { installed: status.installed, version: status.version }
    } catch {
      return null
    }
  }, 30_000)
  const codexDesktopForModelCatalog = createCachedProbe(async (): Promise<CodexDesktopCatalogProbe> => {
    try {
      if (serviceOptions.inspectCodexDesktopForModelCatalog) return await serviceOptions.inspectCodexDesktopForModelCatalog()
      if (platform === 'win32') return codexDesktopCatalogProbeFromPackage(await inspectCodexDesktopPackage())
      if (platform === 'darwin') return codexDesktopCatalogProbeFromMacosApp(await detectMacosCodexApp())
      return { installed: false, version: null }
    } catch {
      return { installed: null, version: null }
    }
  }, 30_000)

  function forgetCodexModelCatalogReaders(): void {
    codexCliForModelCatalog.forget()
    codexDesktopForModelCatalog.forget()
  }

  /** 读这份名单的几份 Codex 合起来能不能用它（codex-model-catalog.ts），顺带各自的版本留给日志。 */
  async function codexModelCatalogReadersVerdict(catalog: CodexModelCatalog, readers: CodexModelCatalogReaders): Promise<{
    verdict: CodexModelCatalogVerdict
    detail: Record<string, unknown>
  }> {
    const verdicts: CodexModelCatalogVerdict[] = []
    const detail: Record<string, unknown> = { required: codexModelCatalogRequiredCliVersion(catalog) }
    if (readers !== 'desktop') {
      const cli = await codexCliForModelCatalog.read()
      const verdict = cli ? codexCliAcceptsModelCatalog(cli, catalog) : 'unknown'
      verdicts.push(verdict)
      Object.assign(detail, { cli: verdict, cliVersion: cli?.version ?? null })
    }
    if (readers !== 'cli') {
      const desktop = await codexDesktopForModelCatalog.read()
      const verdict = codexDesktopAcceptsModelCatalog(desktop)
      verdicts.push(verdict)
      Object.assign(detail, { desktop: verdict, desktopVersion: desktop.version })
    }
    return { verdict: combineCodexModelCatalogVerdicts(verdicts), detail }
  }

  /**
   * 这次要给 Codex 写的型号名单（codex-model-catalog.ts）：全文 = 照写，命令行够不上的新型号
   * 不写；null = 收回本软件写的那一行（账号的型号随包名单里一个都没有、默认型号不在名单里、
   * 名单文件的位置被换成了链接、这台电脑上的命令行或桌面端太旧）；undefined = 原样不动（没有随包名单、看不出
   * 命令行或桌面端是哪一版），免得一次没读到就把菜单来回改。
   */
  async function resolveCodexModelCatalog(availableModels: readonly string[], model: string): Promise<string | null | undefined> {
    const official = loadBundledCodexModelCatalog()
    if (!official) return undefined
    const offered = buildCodexRelayModelCatalog(official, availableModels)
    if (!offered) {
      runtimeLog?.log('info', 'config', 'codex-model-catalog.no-match', '当前账号能用的型号随包名单里都没有，Codex 用它自带的菜单', {
        models: availableModels.length,
      })
      return null
    }
    if (offered.borrowed.length) {
      runtimeLog?.log('info', 'config', 'codex-model-catalog.borrowed', '随包名单里还没有的新型号，借了同系列最新那一项的资料', {
        borrowed: offered.borrowed,
      })
    }
    const cli = await codexCliForModelCatalog.read()
    const catalog = fitCodexModelCatalogToCli(offered, cli, official)
    const kept = new Set(catalog?.models.map((entry) => entry.slug) ?? [])
    if (catalog?.models.length !== offered.models.length) {
      runtimeLog?.log('info', 'config', 'codex-model-catalog.cli-too-old-for-models', '这台电脑上的 Codex 命令行够不上几个新型号，这几个先不进菜单', {
        cliVersion: cli?.version ?? null,
        skipped: offered.models.map((entry) => entry.slug).filter((slug) => !kept.has(slug)),
      })
    }
    const fellBack = offered.models.filter((entry) => kept.has(entry.slug) && !catalog?.models.includes(entry)).map((entry) => entry.slug)
    if (fellBack.length) {
      runtimeLog?.log('info', 'config', 'codex-model-catalog.cli-too-old-borrowed', '这台电脑上的 Codex 命令行够不上几个新型号的官方资料，先借同系列旧一档的资料', {
        cliVersion: cli?.version ?? null,
        models: fellBack,
      })
    }
    if (!catalog) return null
    if (!codexModelCatalogListsModel(catalog, model)) {
      runtimeLog?.log('info', 'config', 'codex-model-catalog.model-not-listed', 'Codex 的默认型号不在随包名单里，这次不写型号名单', { model })
      return null
    }
    if (!codexModelCatalogTargetUsable(providerRoots)) {
      runtimeLog?.log('warn', 'config', 'codex-model-catalog.target-unsafe', 'Codex 型号名单的位置被换成了链接，这次不写型号名单')
      return null
    }
    const { verdict, detail } = await codexModelCatalogReadersVerdict(catalog, 'all')
    if (verdict === 'unknown') {
      runtimeLog?.log('info', 'config', 'codex-model-catalog.reader-unknown', '看不出 Codex 命令行或桌面端是哪一版，型号名单这次不动', detail)
      return undefined
    }
    if (verdict === 'too-old') {
      runtimeLog?.log('info', 'config', 'codex-model-catalog.reader-too-old', '这台电脑上的 Codex 命令行或桌面端太旧，读不进型号名单，这次不写', detail)
      return null
    }
    return codexModelCatalogContent(catalog)
  }

  /**
   * DeepSeek 开放平台来源要写的型号名单（只有随包 DeepSeek 那份里的两个型号），口径同 resolveCodexModelCatalog：
   * 全文 = 照写；null = 收回那一行（命令行够不上、默认型号不在里面、位置被换成了链接、读它的 Codex 太旧）；
   * undefined = 没有随包资料或看不出 Codex 是哪一版，已经写着的照留。
   */
  async function resolveCodexDeepSeekModelCatalog(model: string): Promise<string | null | undefined> {
    const bundled = loadBundledDeepSeekCodexModelCatalog()
    if (!bundled) return undefined
    const cli = await codexCliForModelCatalog.read()
    const catalog = fitCodexModelCatalogToCli({ models: bundled.models }, cli)
    if (!catalog || !codexModelCatalogListsModel(catalog, model)) {
      runtimeLog?.log('info', 'config', 'codex-model-catalog.deepseek-not-listed', '这台电脑上的 Codex 命令行够不上 DeepSeek 的型号资料，这次不写', {
        model, cliVersion: cli?.version ?? null,
      })
      return null
    }
    if (!codexDeepSeekModelCatalogTargetUsable(providerRoots)) {
      runtimeLog?.log('warn', 'config', 'codex-model-catalog.target-unsafe', 'Codex 型号名单的位置被换成了链接，这次不写型号名单')
      return null
    }
    const { verdict, detail } = await codexModelCatalogReadersVerdict(catalog, 'all')
    if (verdict === 'unknown') return undefined
    if (verdict === 'too-old') {
      runtimeLog?.log('info', 'config', 'codex-model-catalog.reader-too-old', '这台电脑上的 Codex 命令行或桌面端太旧，读不进型号名单，这次不写', detail)
      return null
    }
    return codexModelCatalogContent(catalog)
  }

  /** Codex 那份型号名单按当前账号的型号重写会不会变；看不出该不该写的时候算没变。 */
  async function codexModelCatalogOutdated(availableModels: readonly string[], model: string): Promise<boolean> {
    const expected = await resolveCodexModelCatalog(availableModels, model)
    return expected !== undefined && codexModelCatalogNeedsRefresh(expected, providerRoots)
  }

  /**
   * 本软件写的名单该不该收回：名单文件丢了、读不进，或读它的命令行 / 桌面端太旧（只看这次
   * 可能变了的那一边）。不该收回是 null，该收回给出原因留给日志；看不出版本的算不该。
   */
  async function codexModelCatalogTakeBackReason(trigger: CodexModelCatalogGuardTrigger): Promise<Record<string, unknown> | null> {
    const onDisk = inspectCodexModelCatalogOnDisk(providerRoots)
    if (!onDisk.managed) return null
    let catalog: ParsedCodexModelCatalog | null = null
    try {
      catalog = onDisk.content === null ? null : parseCodexModelCatalog(onDisk.content)
    } catch {
      catalog = null
    }
    if (!catalog || catalog.rejected.length) return { reason: onDisk.content === null ? 'missing' : 'unreadable' }
    const readers = await codexModelCatalogReadersVerdict(catalog, codexModelCatalogGuardReaders[trigger])
    return readers.verdict === 'too-old' ? { reason: 'too-old', ...readers.detail } : null
  }

  /**
   * 不看账号、不联网，只看本机，读不进就收回 config.toml 里那一行（名单文件留着）：Codex 读
   * 不进名单整个起不来，这一步不能等联网核对，也不管工具开没开。失败只记日志。
   */
  async function takeBackUnreadableCodexModelCatalog(trigger: CodexModelCatalogGuardTrigger): Promise<void> {
    if (!serviceOptions.bundledCodexModelCatalogPath) return
    try {
      // 打开前那次有人在等：名单好好的（绝大多数时候）就不必排在别的写入后面。装完那两次
      // 不能这样省：正在进行的保存可能拿装之前探的版本写下那一行，要等它写完再看。
      if (trigger === 'before-launch' && !(await codexModelCatalogTakeBackReason(trigger))) return
      await serializeConfigWrite(async () => {
        if (trigger === 'cli-installed' || trigger === 'desktop-installed') {
          // 刚装完的那一边要重新探，不能用装之前那次的结论；当天那次核对说的「名单该不该写」
          // 也跟着作废，版本够了下次打开就补上。
          forgetCodexModelCatalogReaders()
          toolModelChecker.forget('codex')
        }
        // 进锁以后按同一套条件再判一次：排队期间配置可能刚被重写过。
        const detail = await codexModelCatalogTakeBackReason(trigger)
        if (detail && takeBackCodexModelCatalog(providerRoots)) {
          runtimeLog?.log('info', 'config', 'codex-model-catalog.taken-back', 'Codex 读不进本软件写的型号名单，已经收回 config.toml 里那一行', { trigger, ...detail })
        }
      })
    } catch (error) {
      runtimeLog?.log('warn', 'config', 'codex-model-catalog.take-back-failed', '没能收回 Codex 读不进的型号名单', { trigger, reason: credentialFailureReason(error) })
    }
  }

  // 开机那次只做一遍：没登录的由 main.ts 在开机后调，登录状态下开机那轮按账号同步也先等它，
  // 两边共用这一次，不为同一件事问两遍命令行和桌面端。
  let startupCodexModelCatalogGuard: Promise<void> | null = null
  function guardCodexModelCatalogAtStartup(): Promise<void> {
    startupCodexModelCatalogGuard ??= takeBackUnreadableCodexModelCatalog('startup')
    return startupCodexModelCatalogGuard
  }

  /**
   * Gemini CLI 下线后，星芒以前写进它 settings.json 的做完提醒和画图工具没人跟着改了：星芒换了
   * 位置或被卸掉，Gemini 每一轮都会多报一行错。每次开机看一眼，有就收回（gemini-retired.ts 的
   * removeRetiredGeminiIntegrations），收过了就什么都不写。Gemini 开着时它可能正在写同一个文件，
   * 和补设置同一套规矩：开着或看不出开没开的这次不动。
   */
  async function reclaimRetiredToolIntegrations(): Promise<RetiredGeminiIntegrations> {
    const none: RetiredGeminiIntegrations = { hooks: false, imageMcp: false }
    try {
      const pending = inspectRetiredGeminiIntegrations(providerRoots)
      if (!pending.hooks && !pending.imageMcp) return none
    } catch (error) {
      runtimeLog?.log('warn', 'config', 'retired-integrations.unreadable', 'Gemini CLI 的设置读不懂，星芒写进去的提醒和画图这次没收回', { reason: credentialFailureReason(error) })
      return none
    }
    let report: RunningToolsReport
    try {
      report = await (serviceOptions.inspectRunningToolsForTemplateFill ?? inspectRunningTools)(['gemini'])
    } catch {
      report = { ...emptyRunningToolsReport, unknown: ['gemini'] }
    }
    if (report.running.includes('gemini') || report.unknown.includes('gemini')) {
      runtimeLog?.log('info', 'config', 'retired-integrations.deferred', 'Gemini CLI 可能正开着，星芒写进去的提醒和画图下次开机再收回')
      return none
    }
    try {
      const removed = await serializeConfigWrite(async () => removeRetiredGeminiIntegrations(providerRoots))
      if (removed.hooks || removed.imageMcp) {
        runtimeLog?.log('info', 'config', 'retired-integrations.removed', '已收回星芒写进 Gemini CLI 的提醒和画图', { hooks: removed.hooks, imageMcp: removed.imageMcp })
      }
      return { hooks: removed.hooks, imageMcp: removed.imageMcp }
    } catch (error) {
      runtimeLog?.log('warn', 'config', 'retired-integrations.failed', '收回星芒写进 Gemini CLI 的提醒和画图没有完成，下次开机再试', { reason: credentialFailureReason(error) })
      return none
    }
  }

  /**
   * Windows 版 Grok 现在会拿哪个 shell 跑钩子。PATH 用启动时快照再补上注册表里新加的那几段：
   * 客户新开的终端看得到的，这里也要看得到；从星芒打开 Grok 时也补上同样几段（launchProviderOperation），
   * 两边推出来的是同一个 shell。以管理员身份运行时照那个窗口收窄过的 PATH 推（grokShellEnvironment）。
   * Git Bash 那三处本来就是实时看文件在不在。
   */
  function expectedGrokWindowsShell(): GrokWindowsShell {
    return resolveGrokWindowsShell(
      grokShellEnvironment(windowsExecutionMode, process.env, currentWindowsLivePath()),
      (candidate) => fs.existsSync(candidate),
    )
  }

  /**
   * 本软件写进这家配置的钩子、状态行要不要重写：指向旧位置（cliHookTargetsStale），或 Windows 上 Grok 换了 shell；
   * 以及 Windows 上只装 Grok 时一条都没写上（grokCliHooksMissing）。读不出来按不用算。
   */
  function managedCliHooksState(provider: ProviderId): { stale: boolean; shellChanged: boolean; missing: boolean } {
    try {
      const targets = inspectManagedCliHookTargets(provider, providerRoots)
      const windowsGrok = provider === 'grok' && platform === 'win32'
      const shell = windowsGrok ? expectedGrokWindowsShell() : null
      const shellChanged = shell !== null && grokCliHookShellChanged(targets, shell)
      const moved = cliHookTargetsStale(targets, [serviceOptions.cliHookScriptPath, serviceOptions.claudeStatusLineScriptPath])
      let missing = false
      if (windowsGrok && targets.length === 0) {
        const current = inspectNativeProviderConfig(provider)
        missing = grokCliHooksMissing({
          platform,
          provider,
          managedTargets: targets.length,
          relayConfigured: current.hasApiKey && current.matchesRelay,
          shell,
        })
      }
      return { stale: moved || shellChanged, shellChanged, missing }
    } catch {
      return { stale: false, shellChanged: false, missing: false }
    }
  }

  /**
   * 打开 Grok 之前复核一遍星芒写的那几条钩子：Grok 换了 shell、或指向旧位置，就先修好再开，
   * 与 Codex「打开前先修」同一个路数。这是客户点了「打开」才做的，不是开机静默改文件；
   * 修不好只记日志，不挡打开。
   */
  async function repairGrokHooksBeforeLaunch(): Promise<void> {
    await refreshWindowsLivePath()
    const state = managedCliHooksState('grok')
    if (state.missing) {
      await addMissingGrokHooks('before-launch')
      return
    }
    if (!state.stale) return
    const shell = platform === 'win32' ? expectedGrokWindowsShell() : null
    try {
      await repairCliHooks('grok')
      runtimeLog?.log('info', 'config', state.shellChanged ? 'grok-hooks.shell-changed' : 'grok-hooks.repaired-before-launch',
        state.shellChanged ? 'Grok 换了命令行，打开前按新的命令行重写了钩子' : '打开 Grok 前把指向旧位置的钩子改好了', { shell })
    } catch (error) {
      runtimeLog?.log('warn', 'config', 'grok-hooks.repair-before-launch-failed', '打开 Grok 前修钩子没成功，照常打开', {
        shellChanged: state.shellChanged,
        shell,
        reason: credentialFailureReason(error),
      })
    }
  }

  async function repairCliHooks(provider: ProviderId): Promise<ReturnType<typeof saveProviderConfig>> {
    // 找 node 要读 PATH，放在排队之前；与 saveConfig 同一个次序。修完的复核也按最新的 PATH 推 Grok 的 shell。
    await refreshWindowsLivePath()
    const cliHook = await resolveCliHookInvocation()
    const claudeStatusLineCommand = await resolveClaudeStatusLineCommand(provider)
    return serializeConfigWrite(async () => {
      // 首页「启用」也走这里：Grok 一条没写过的，这次一并补上。
      const result = rewriteManagedCliHooks(provider, providerRoots, { cliHook, claudeStatusLineCommand, addIfMissing: provider === 'grok' })
      const after = managedCliHooksState(provider)
      if (after.stale) throw new Error('提醒设置修复失败，原设置已备份，可在「设置 › 备份迁移」中找回')
      if (cliHook && after.missing) throw new Error('「完成与出错通知」和「运行时防止休眠」尚未启用，请先点击首页的「启用」准备运行环境后重试')
      runtimeLog?.log('info', 'config', 'cli-hooks.repaired', '已把工具里的提醒设置改到这次安装的位置', {
        provider,
        rewritten: Boolean(cliHook),
      })
      return result
    })
  }

  // 卸载时收回的提醒设置，这次启动只补一遍：开机那次和开机后第一次读配置共用，谁先到谁跑。
  let removedCliHooksRestore: Promise<ProviderId[]> | null = null
  function restoreCliHooksRemovedByUninstall(): Promise<ProviderId[]> {
    removedCliHooksRestore ??= restoreRemovedCliHooks().catch(() => [])
    return removedCliHooksRestore
  }

  /**
   * 卸载星芒时收回了哪几家的提醒设置（removed-cli-hooks.ts 那份记录），重装回来开机按记录补回：做完、出错时的
   * 提醒，干活时不让电脑睡着，Claude Code 的状态栏。只补记录里那几样、只补进当时收回的那份文件；客户自己设过的
   * 状态栏、Codex notify 不顶掉。补上了、或者已经有了就从记录里划掉，这台电脑现在写不出来的留到下次开机。
   * 不看账号：补的只是卸载时收走的那几行。修不好只记日志，从不抛错。
   */
  async function restoreRemovedCliHooks(): Promise<ProviderId[]> {
    const dataDirectory = serviceOptions.managerDataDirectory
    if (!dataDirectory) return []
    let entries: RemovedCliHooks[]
    try {
      entries = await readRemovedCliHooks(dataDirectory)
    } catch (error) {
      runtimeLog?.log('warn', 'config', 'cli-hooks.restore-record-unreadable', '卸载时收回的提醒设置记录读不了，这次不补', { reason: credentialFailureReason(error) })
      return []
    }
    if (!entries.length) return []
    const cliHook = await resolveCliHookInvocation()
    const claudeStatusLineCommand = await resolveClaudeStatusLineCommand('claude')
    const restored: ProviderId[] = []
    const remaining: RemovedCliHooks[] = []
    for (const entry of entries) {
      const { provider } = entry
      const step = planRemovedCliHooksRestore({
        entry,
        currentConfigPath: providerConfigPaths(provider, providerRoots)[0],
        present: inspectManagedCliHookParts(provider, providerRoots),
        hooksWritable: cliHook !== undefined && (provider !== 'grok' || grokCliHookCommand(cliHook) !== null),
        statusLineWritable: provider === 'claude' && Boolean(claudeStatusLineCommand),
        platform,
      })
      if (!step.restore.length) {
        if (step.keep) remaining.push(step.keep)
        continue
      }
      try {
        const result = await serializeConfigWrite(async () => restoreManagedCliHooks(provider, providerRoots, { parts: step.restore, cliHook, claudeStatusLineCommand }))
        if (step.keep) remaining.push(step.keep)
        // 没写文件 = 客户已经有自己的状态栏或 notify，照样划掉，只是不算补过。
        if (result.files.length) {
          restored.push(provider)
          runtimeLog?.log('info', 'config', 'cli-hooks.restored', '重装后把卸载时收回的提醒设置补回来了', { provider, parts: step.restore })
        }
      } catch (error) {
        // 这次没写成的几样原样留着，下次开机再补。
        remaining.push({ ...entry, parts: [...step.restore, ...(step.keep?.parts ?? [])] })
        runtimeLog?.log('warn', 'config', 'cli-hooks.restore-failed', '重装后补回提醒设置没成功，下次开机再试', {
          provider,
          parts: step.restore,
          reason: credentialFailureReason(error),
        })
      }
    }
    if (removedCliHooksContent(remaining) !== removedCliHooksContent(entries)) {
      try {
        await replaceRemovedCliHooks(dataDirectory, remaining)
      } catch (error) {
        // 记录没划掉也不要紧：下次开机看到已经有了，照样划掉不补。
        runtimeLog?.log('warn', 'config', 'cli-hooks.restore-record-update-failed', '卸载时收回的提醒设置记录没更新成', { reason: credentialFailureReason(error) })
      }
    }
    return restored
  }

  /**
   * 开机后第一次读配置时，把本账号写的、指向旧位置的钩子和状态行直接改好（卸载后换文件夹重装、
   * 挪了软件、换装了 Node.js 之后），不用客户去首页点「立即修复」。每个账号只查一遍、每家只试一次；
   * 修不好只记日志，首页照旧给「立即修复」。串成一条队，同时来的几次读配置不会一起改同一份文件。
   */
  function autoRepairStaleCliHooks(): Promise<ProviderId[]> {
    const run = autoRepairQueue.then(repairStaleAccountCliHooks, repairStaleAccountCliHooks)
    autoRepairQueue = run.catch(() => [])
    return run
  }

  async function repairStaleAccountCliHooks(): Promise<ProviderId[]> {
    // 卸了重装回来，先把卸载时收回的补上，首页这次读到的就是补完的样子（Windows 上 Grok 不会先冒出「启用」）。
    await restoreCliHooksRemovedByUninstall()
    const owner = serviceOptions.getExternalClientAccountId?.() ?? null
    // 每个账号这次启动只查一遍：读配置很频繁，不能每次都去翻四家的文件（Windows 上还要读注册表）。
    // Grok 换了命令行这种开着软件时才发生的事，交给打开 Grok 前那一道（repairGrokHooksBeforeLaunch）。
    if (!owner || autoRepairCheckedOwners.has(owner)) return []
    autoRepairCheckedOwners.add(owner)
    const repaired: ProviderId[] = []
    for (const provider of activeProviderIds) {
      if (provider === 'grok' && platform === 'win32') {
        // 只装 Grok 时缺的那几条：这台电脑后来有了运行环境就补上（addMissingGrokHooks 自己看归属）。
        if (await addMissingGrokHooks('startup')) repaired.push(provider)
      }
      let due = false
      try {
        due = shouldAutoRepairCliHooks({
          stale: managedCliHooksState(provider).stale,
          ownership: configOwnership.read(provider, inspectNativeProviderConfig(provider), owner),
          attempted: autoRepairAttemptedCliHooks.has(provider),
        })
      } catch {
        due = false
      }
      if (!due) continue
      autoRepairAttemptedCliHooks.add(provider)
      try {
        await repairCliHooks(provider)
        autoRepairedCliHooks.add(provider)
        repaired.push(provider)
        runtimeLog?.log('info', 'config', 'cli-hooks.auto-repaired', '打开软件时把指向旧位置的提醒设置改好了', { provider })
      } catch (error) {
        runtimeLog?.log('warn', 'config', 'cli-hooks.auto-repair-failed', '打开软件时没能改好提醒设置，首页留着「立即修复」', {
          provider,
          reason: credentialFailureReason(error),
        })
      }
    }
    return repaired
  }

  /**
   * 星芒替客户往客户自己的文件里放的几样，这台电脑上出现过哪些（app-settings.ts 的 seededToolDefaults）。出现过、
   * 现在没有的是客户删的，或者恢复了一份更早的备份，不再补回（0.2.22 第二轮回归第 2、3 条）。
   */
  function seededToolDefaults(): readonly SeededToolDefault[] {
    return store.read().seededToolDefaults ?? []
  }

  function seededFor(provider: ProviderId): SeededToolDefaults {
    const seeded = seededToolDefaults()
    return {
      claudeFallbackModel: provider === 'claude' && seeded.includes('claude:fallbackModel'),
      responseLanguage: (provider === 'codex' && seeded.includes('codex:response-language'))
        || (provider === 'grok' && seeded.includes('grok:response-language')),
      claudeWritesInsideProject: provider === 'claude' && store.read().claudeWritesInsideProject === true,
      claudeHidesCommitAttribution: provider === 'claude' && store.read().claudeHidesCommitAttribution === true,
    }
  }

  /**
   * 设置里两个默认关的 Claude Code 开关：「仅允许 Claude Code 修改项目文件夹内的文件」（Fable 第二轮 Q6）、
   * 「Claude Code 提交代码时不署名」（同类对比 备选 6）。先对齐 Claude Code 现在的配置，再记下开关。
   * 只有接着当前账号、配置归当前账号（星芒写的）时才当场改，改之前 backup 做一份整套备份；官方账号、自己填的密钥、
   * 换了账号、还没配过的只记开关（later），以后接当前账号写配置时 merge / reset 按开关补或撤（seededFor 里那两项）。
   * 改配置失败就抛，开关不记，跟客户看到的一致。
   */
  async function setClaudeToggle(toggle: ClaudeToggle, enabled: boolean, backup?: () => void): Promise<ClaudeToggleResult> {
    // 记开关也在写锁里：不然中间插进来的一次保存配置会按旧开关把刚写的那一项又撤掉（或补回去）。
    const applied = await serializeConfigWrite(async (): Promise<ClaudeToggleOutcome | 'later'> => {
      const outcome = alignClaudeToggleNow(toggle, enabled, backup)
      await store.update(toggle === 'writesInsideProject' ? { version: 2, claudeWritesInsideProject: enabled } : { version: 2, claudeHidesCommitAttribution: enabled })
      return outcome
    })
    return { enabled, applied }
  }

  function canApplyClaudeToggle(read: () => NativeConfigInspection): boolean {
    const owner = serviceOptions.getExternalClientAccountId?.() ?? null
    if (!owner || store.read().officialProviders?.includes('claude')) return false
    const config = read()
    return config.hasApiKey && config.matchesRelay && configOwnership.read('claude', config, owner) === 'account'
  }

  function inspectClaudeWriteBoundary(): ClaudeWriteBoundaryStatus {
    // 账号、配置和个人选择都可能在上次保存后变过。归属和开关必须读到同一份内容。
    try {
      return withSharedConfigReads(() => {
        const inspect = serviceOptions.inspectProviderConfig ?? inspectProviderConfig
        if (!canApplyClaudeToggle(() => inspect('claude', providerRoots, activeRelaySite().providerBaseUrls, { requireCompleteRead: true }))) return 'later'
        return readClaudeWriteBoundary(providerRoots)
      })
    } catch {
      return 'unknown'
    }
  }

  function alignClaudeToggleNow(toggle: ClaudeToggle, enabled: boolean, backup?: () => void): ClaudeToggleOutcome | 'later' {
    if (!canApplyClaudeToggle(() => inspectNativeProviderConfig('claude'))) return 'later'
    backup?.()
    return applyClaudeToggle(providerRoots, toggle, enabled).outcome
  }

  async function setClaudeWriteBoundary(enabled: boolean, backup?: () => void): Promise<ClaudeToggleResult> {
    const result = await setClaudeToggle('writesInsideProject', enabled, backup)
    runtimeLog?.log('info', 'config', 'claude.write-boundary', enabled ? '已打开「只让 Claude Code 改项目文件夹里的文件」' : '已关掉「只让 Claude Code 改项目文件夹里的文件」', { ...result })
    return result
  }

  async function setClaudeCommitAttribution(hidden: boolean, backup?: () => void): Promise<ClaudeToggleResult> {
    const result = await setClaudeToggle('hidesCommitAttribution', hidden, backup)
    runtimeLog?.log('info', 'config', 'claude.commit-attribution', hidden ? '已打开「Claude Code 提交代码时不署名」' : '已关掉「Claude Code 提交代码时不署名」', { ...result })
    return result
  }

  /**
   * 设置里「给 AI 的长期嘱咐」（总单 Q4 C5）：三家各写各的全局说明（standing-instructions.ts），一家写不上不挡别家。
   * 在配置写入锁里，跟保存配置、补模板不打架。跟用哪个账号无关：官方账号、自己填的密钥、还没装的工具一样写
   * （还没装的先放好，装上就读得到）。至少一家写上了（或者本来就是这样）才记下这段话；三家都没写上就不记，
   * 设置页照旧显示上次那段。
   */
  async function saveStandingInstructions(text: string): Promise<StandingInstructionsSaveResult> {
    return serializeConfigWrite(async () => {
      const tools = activeProviderIds.map((provider) => applyStandingInstructions(provider, text, providerRoots))
      const settled = tools.some((tool) => tool.outcome !== 'skipped' && tool.outcome !== 'failed')
      if (settled) await store.update({ version: 2, standingInstructions: text })
      const missed = tools.filter((tool) => tool.outcome === 'skipped' || tool.outcome === 'failed')
      runtimeLog?.log(
        missed.length ? 'warn' : 'info',
        'config',
        'standing-instructions.saved',
        missed.length ? '给 AI 的长期嘱咐有工具没写上' : text ? '已写好给 AI 的长期嘱咐' : '已清空给 AI 的长期嘱咐',
        { length: [...text].length, tools: tools.map((tool) => ({ provider: tool.provider, outcome: tool.outcome })), remembered: settled },
      )
      return { text: settled ? text : store.read().standingInstructions ?? '', tools }
    })
  }

  // 记不下只少记一笔：客户删掉以后下次可能又补回去，不算这次保存失败。
  async function rememberSeededToolDefaults(entries: readonly SeededToolDefault[]): Promise<void> {
    const seeded = seededToolDefaults()
    const fresh = entries.filter((entry) => !seeded.includes(entry))
    if (!fresh.length) return
    try {
      await store.update({ version: 2, seededToolDefaults: fresh })
    } catch (error) {
      runtimeLog?.log('warn', 'config', 'seeded-defaults.remember-failed', '没能记下星芒放过的设置', { entries: fresh, reason: credentialFailureReason(error) })
    }
  }

  /** 写完这家工具的配置看一眼：星芒放的那几样在不在，在就记下。读不了的当这次没看见。 */
  async function noteSeededToolDefaults(provider: ProviderId): Promise<void> {
    const present: SeededToolDefault[] = []
    if (provider === 'claude') {
      try {
        if (!claudeFallbackModelMissing(providerRoots)) present.push('claude:fallbackModel')
      } catch { /* 读不了的 settings.json 由检测和保存那边报。 */ }
    }
    if (provider === 'codex' && managedGlobalResponseLanguagePresent('codex', providerRoots)) present.push('codex:response-language')
    if (provider === 'grok' && managedGlobalResponseLanguagePresent('grok', providerRoots)) present.push('grok:response-language')
    await rememberSeededToolDefaults(present)
  }

  /**
   * 写完 Claude Code 配置顺手在 VS Code、Cursor 的用户设置里关掉 Claude Code 插件的登录页
   * （editor-claude-login-prompt.ts）。补不上只记日志，不算这次保存或补设置失败。这一项在哪家编辑器里出现过
   * （星芒补的或者客户自己写的）就记下，之后那家不再看也不再补。
   */
  async function disableEditorClaudeLoginPrompt(): Promise<void> {
    const seeded = seededToolDefaults()
    const skipped: EditorId[] = []
    if (seeded.includes('vscode:login-prompt')) skipped.push('vscode')
    if (seeded.includes('cursor:login-prompt')) skipped.push('cursor')
    const present: SeededToolDefault[] = []
    try {
      for (const result of ensureEditorClaudeLoginPromptDisabled({ platform, userHome: providerRoots.userHome }, {}, skipped)) {
        if (result.outcome === 'added' || result.outcome === 'present') present.push(result.editor === 'vscode' ? 'vscode:login-prompt' : 'cursor:login-prompt')
        if (result.outcome === 'added') {
          runtimeLog?.log('info', 'config', 'editor-login-prompt.disabled', '已在编辑器设置里关掉 Claude Code 插件的登录页', { editor: result.editor })
        } else if (result.outcome === 'unreadable') {
          runtimeLog?.log('info', 'config', 'editor-login-prompt.skipped', '编辑器设置读不懂，没有替 Claude Code 插件关登录页', { editor: result.editor })
        } else if (result.outcome === 'failed') {
          runtimeLog?.log('warn', 'config', 'editor-login-prompt.failed', '没能在编辑器设置里关掉 Claude Code 插件的登录页', {
            editor: result.editor,
            reason: credentialFailureReason(result.error),
          })
        }
      }
    } catch (error) {
      runtimeLog?.log('warn', 'config', 'editor-login-prompt.failed', '没能在编辑器设置里关掉 Claude Code 插件的登录页', { reason: credentialFailureReason(error) })
    }
    await rememberSeededToolDefaults(present)
  }

  /**
   * 「保持当前」的重置碰上工具自己读不了的主配置：本机认得出这把 Key 是当前站这边的（来源记录对得上，见
   * recoverBrokenConfigOwnership），或者它正是当前账号签给这个工具、本机缓存着的那把，就照旧沿用。重置是坏文件
   * 唯一的出路（首页「立即修复」也走它），以前在这里一律报「属于其他账号」，一个字没写。认不出来的照旧拦，Key 不
   * 发出去。只更新（merge）要照着原文件改，读不了照旧走不通，不在此列。返回 cached = 只靠缓存认出来的，来源照旧
   * 按记录算（同读得懂的配置沿用这把时）。
   */
  async function brokenConfigKeyOwnership(
    provider: ProviderId,
    mode: ConfigSavePayload['mode'],
    before: NativeConfigInspection,
    owner: string | null,
  ): Promise<'account' | 'manual' | 'cached' | null> {
    if (mode === 'merge' || before.configBroken !== true || before.actualBaseUrl) return null
    const siteBaseUrls = relaySiteProviderBaseUrlVariants(activeRelaySite().id, provider).map((variant) => variant.baseUrl)
    const recovered = recoverBrokenConfigOwnership(before, siteBaseUrls, (config) => configOwnership.read(provider, config, owner))
    if (recovered) return recovered
    return owner && holdsAccountKey && await holdsAccountKey(provider, before) ? 'cached' : null
  }

  function saveConfig(
    payload: ConfigSavePayload,
    previewOnboarding: boolean,
    assertBeforeWrite?: () => void,
    ownership?: AccountSave,
  ) {
    return writeConfig(payload, previewOnboarding, assertBeforeWrite, ownership)
  }

  /**
   * 只给线路跟随用：调用方已持有 serializeConfigWrite 的锁、备份过整套配置，不能再排一次队。
   * 客户手选的分组不一定在托管密钥缓存里（#1159），只认当前账号写下且指纹仍相符的这一把。
   * 空密钥让保存流程沿用它，在目标线路验证原型号，不签新密钥、不换分组。
   */
  async function mergeToolRouteLocked(provider: ProviderId, before: NativeConfigInspection, assertCurrent: () => void): Promise<void> {
    const site = activeRelaySite()
    const target = site.providerBaseUrls[provider]
    const line = relaySiteExactEndpointIdForBaseUrl(site.id, provider, target)
    // Grok 的对话已在目标线路上时，出图地址可能还停在本站另一条线路。
    const onTarget = relayProviderBaseUrlEquals(before.actualBaseUrl, target)
    if (!isActiveProviderId(provider) || !permitsToolRouteMerge(before)
      || relaySiteEndpointIdForBaseUrl(site.id, provider, before.actualBaseUrl) === null
      || line === 'other' || (onTarget && (provider !== 'grok' || !routeMergeStillNeeded(planProviderRouteFollow(provider, site.id, target, providerRoots))))) {
      throw new Error('工具配置无需换线路或无法确认原线路')
    }
    const check = () => {
      assertCurrent()
      const current = activeRelaySite()
      // 自动选择还没定下来时，resolve 也有一个地址，不能拿它当作迁移目标。
      if (current.id !== site.id || current.providerBaseUrls[provider] !== target || relayRouting.selection(site.id) !== line) {
        throw new Error('连接线路尚未确定或已经变化，请重新检测')
      }
      if (store.read().officialProviders?.includes(provider) || toolRouteFollow.read().providers[provider]?.managedElsewhere) {
        throw new Error('工具配置已改由其他来源管理，已保留原配置')
      }
    }
    await writeConfig({ provider, apiKey: '', model: before.model, mode: 'merge' }, false, check, { source: 'account', automatic: true }, { before, site })
  }

  async function writeConfig(
    payload: ConfigSavePayload,
    previewOnboarding: boolean,
    assertBeforeWrite?: () => void,
    ownership?: AccountSave,
    lockedRoute?: { before: NativeConfigInspection; site: RelaySite },
  ) {
    const owner = serviceOptions.getExternalClientAccountId?.() ?? null
    const assertOwner = () => {
      assertBeforeWrite?.()
      if ((serviceOptions.getExternalClientAccountId?.() ?? null) !== owner) throw new Error('账号已变化，请重新配置')
    }
    let managedKeyReplaced = false
    const write = async () => {
      assertOwner()
      if (ownership?.source === 'account' && !owner) throw new Error('请先登录账号再配置账号密钥')
      const switchWrite = ownership?.switchWrite
      switchWrite?.assertOriginal()
      const before = inspectNativeProviderConfig(payload.provider)
      if (before.configReadFailed) throw new Error('无法读取 Grok 的配置或登录记录，已保留原配置，请重新检测')
      const previousOwnership = configOwnership.read(payload.provider, before, owner)
      if (lockedRoute && (previousOwnership !== 'account' || !sameNativeConfigSnapshot(lockedRoute.before, before) || !permitsToolRouteMerge(before))) {
        throw new Error('工具配置或来源在备份期间发生变化，已保留原配置')
      }
      // `changed`（我们写过、之后被改动）同样不在放行之列：自动写入永远不覆盖
      // 用户或工具自己改出来的配置，首页只会提示，改不改由用户点。
      const shadowRepair = ownership?.automatic === true && permitsShadowedCodexRepair(payload.provider, before, previousOwnership, payload.apiKey)
      if (ownership?.automatic && previousOwnership !== 'account' && previousOwnership !== 'missing' && !shadowRepair) {
        throw new Error('已有工具配置的来源未经确认，已保留原配置；请在工具配置中明确选择账号密钥')
      }
      const model = payload.model.trim()
      // 切过官方后，客户可能在外面放回了这个账号原来的配置。只准定点换型号，
      // 不重写登录文件、不跟着换线路，也不撤销客户对后台自动写入的限制。
      const official = ownership?.automatic && store.read().officialProviders?.includes(payload.provider)
      const restoredModelChange = official && ownership.keepCodexKey && !lockedRoute && !switchWrite
        && payload.provider === 'codex' && payload.mode === 'merge' && payload.apiKey === ''
        && previousOwnership === 'account' && permitsToolRouteMerge(before) && model !== before.model
      if (official && !restoredModelChange) {
        throw new Error('工具已选择官方账号，已保留原配置')
      }
      const activeSite = lockedRoute?.site ?? providerRelaySite(payload.provider, before)
      const previousRoute = relaySiteForProviderBaseUrl(activeSite.id, payload.provider, before.actualBaseUrl)
      // 旧的界面自动写入在这里记下换线，工具开着也照样改（#941）。主进程整轮换线的提示由 followToolRoutes 统一处理。
      const followedRoute = !lockedRoute && ownership?.automatic === true && previousRoute !== null
        && previousRoute.providerBaseUrls[payload.provider] !== activeSite.providerBaseUrls[payload.provider]
        ? relayRouting.selection(activeSite.id)
        : undefined
      const assertUnchanged = () => {
        assertOwner()
        switchWrite?.assertOriginal()
        const current = inspectNativeProviderConfig(payload.provider)
        if (current.configReadFailed || !sameNativeConfigSnapshot(before, current) || (lockedRoute && !permitsToolRouteMerge(current))) {
          throw new Error('工具配置在模型检测期间发生变化，已保留现有配置，请重新检测')
        }
        if (activeRelaySite().id !== activeSite.id) throw new Error('账号已变化，请重新配置')
      }
      // An empty key is an explicit renderer sentinel: reuse the main-process key.
      const configured = payload.apiKey.trim() ? null : before
      // 只放客户亲手点的重置。自动写入平时到不了这里（读不了的配置来源对不上，上面那道闸先拦下），这里再写明一遍。
      const recovered = configured?.hasApiKey && !configured.matchesRelay && ownership?.automatic !== true
        ? await brokenConfigKeyOwnership(payload.provider, payload.mode, configured, owner)
        : null
      if (configured?.hasApiKey && !configured.matchesRelay && !recovered) throw new Error('已保存的密钥属于其他账号，请使用当前账号重新配置')
      if (recovered) {
        runtimeLog?.log('info', 'config', 'broken-config.key-kept', '工具读不了的配置：认出原来那把密钥是当前账号这边的，重置时照旧沿用', {
          provider: payload.provider,
          by: recovered === 'cached' ? 'cache' : 'record',
        })
      }
      // Grok saves a trimmed value. Use those same bytes for verification and
      // ownership without changing the original snapshot used to detect edits.
      const savedKey = configured?.apiKey ?? ''
      const apiKey = payload.apiKey.trim() || (payload.provider === 'grok' ? savedKey.trim() : savedKey)
      if (!apiKey) throw new Error('请先填写密钥')
      const availableModels = await fetchAvailableModels(apiKey, { site: activeSite, bypassCache: !!lockedRoute })
      if (!availableModels.includes(model)) throw new Error(`当前密钥不支持模型 ${model}，请重新检测并选择可用模型`)
      // 在 assertUnchanged 之前解析：找 node 要读 PATH，不该夹在「校验没变」和写入之间。
      const statusLineCommand = lockedRoute ? undefined : await resolveClaudeStatusLineCommand(payload.provider)
      const cliHook = lockedRoute ? undefined : await resolveCliHookInvocation()
      if (previewOnboarding && payload.provider === 'codex') return { backups: [], files: [] }
      // 同上：要问一遍 Codex 命令行是哪一版，也放在「校验没变」之前。
      const codexModelCatalog = !lockedRoute && payload.provider === 'codex' ? await resolveCodexModelCatalog(availableModels, model) : undefined
      assertUnchanged()
      if ((lockedRoute || restoredModelChange) && configOwnership.read(payload.provider, before, owner) !== 'account') {
        throw new Error('工具配置的来源在模型检测期间发生变化，已保留原配置')
      }
      if (restoredModelChange) {
        const recordChange = context.captureMacCodexSettings()
        const result = replaceModelInConfig('codex', before.model, model, codexModelCatalog)
        recordChange?.()
        await notifyRemoteCodexConfigChanged('codex')
        return result
      }
      // Invalidate previous consent before a write, including same-key manual
      // saves. A crash or persistence failure then leaves a protected source.
      // 读不了的配置按记录认出来的，来源照记录放回：不然重置完首页又说「来源未确认」。
      const keptOwnership = recovered === 'account' || recovered === 'manual' ? recovered : previousOwnership
      const source = ownership?.source ?? (payload.apiKey.trim() ? 'manual'
        : keptOwnership === 'account' || keptOwnership === 'manual' ? keptOwnership : 'unknown')
      // 暂记为手动之前先取出模板版本。
      const revision = configOwnership.templateRevision(payload.provider, before)
      // 换线不能趁机扩大 Codex 权限。老模板的迁移留给原来的补设置流程，版本号也留给它。
      const defaults = seededFor(payload.provider)
      const seeded = lockedRoute ? { routeMergeSiteId: activeSite.id } : withLegacyPermissionWidening(payload.provider, defaults, revision)
      // 换线中断后只有这次暂记的来源和原件都能核对时才恢复，不能把客户后来选的「手动」改回去。
      const pending = lockedRoute ? await beginToolRouteRecovery({
        configOwnership, provider: payload.provider, providerRoots, owner, before,
        target: activeSite.providerBaseUrls[payload.provider], assertCurrent: assertUnchanged,
      }) : null
      const restoreOwnership = pending ? () => pending.restore() : configOwnership.remember(payload.provider, before)
      if (switchWrite?.rememberOtherAccount) {
        const id = payload.provider
        if (!restoreOwnership || !configOwnership.inspect(id, before, owner).otherAccountSite || store.read().officialProviders?.includes(id)) {
          throw new Error('工具的账号来源已变化，请重新检测后再试。')
        }
        const previous = toolConfigIdentity(before)
        switchWrite.rememberOtherAccount(async () => {
          if (toolConfigIdentity(inspectNativeProviderConfig(id)) !== previous) throw new Error('恢复的配置与原来的账号不符，请重新检测。')
          await restoreOwnership()
        })
      }
      if (!pending) await configOwnership.write(payload.provider, before, 'manual', owner)
      let result: ReturnType<typeof saveProviderConfig>
      try {
        if (pending) pending.assertPending()
        else assertUnchanged()
        // 官方 Key 先挪、配置后写：挪不开就一个字都不写，写配置失败再把 Key 放回，
        // 不会留下「配置已是当前账号、官方 Key 还在抢道」的半切换状态（#477）。
        const movedConsoleKey = !lockedRoute && payload.provider === 'claude' && moveOfficialCredentialsAside()
        try {
          // 备份和正式替换之间也可能有客户写入。仅一个设置文件参加换线，重试时仍可逐份核对原始摘要及来源。
          const hooks = pending ? { beforeReplace: () => pending.assertPending() } : switchWrite ?? {}
          // 套餐、登录和更换到期密钥的自动写入（含整份换线）没有页面的前后核对。
          // 手动切来源要等自检和可能的回滚，不在这里记录它的临时值。
          const recordChange = payload.provider === 'codex' && ownership?.automatic && !switchWrite ? context.captureMacCodexSettings() : undefined
          result = saveProviderConfig(payload.provider, apiKey, payload.model, payload.mode, providerRoots, hooks, activeSite.providerBaseUrls, statusLineCommand, availableModels, cliHook, codexModelCatalog, seeded)
          recordChange?.()
        } catch (error) {
          if (movedConsoleKey) throw withCredentialUndo(error, restoreOfficialCredentialsNow, '原登录留下的官方密钥已暂时移开，切回官方账号时将放回')
          throw error
        }
      } catch (error) {
        // 上面那条「手动」防的是写到一半崩掉。没写成、配置也一点没动时（最常见的是工具开着、
        // 文件被占用）要原样放回：不然客户关掉工具再保存一次就成功了，可这一次把「手动」当成了
        // 原来的来源，「当前账号」从此变成「手动」，开机同步 Key、换账号、换连接线路都不再改它
        // （10-06 写 #899 真机清单时看到）。账号中途换了就照旧留着「手动」：那一刻是谁在操作已经
        // 说不清，宁可多挡一次自动写入。
        const sameOwner = (serviceOptions.getExternalClientAccountId?.() ?? null) === owner
        if (restoreOwnership && sameOwner && untouchedSince(payload.provider, before)) {
          await restoreOwnership().catch((restoreError: unknown) => {
            runtimeLog?.log('warn', 'config', 'ownership.restore-failed', '保存没成功，工具配置的来源记录也没能原样放回', {
              provider: payload.provider,
              reason: credentialFailureReason(restoreError),
            })
          })
        }
        throw error
      }
      let after = inspectNativeProviderConfig(payload.provider)
      if (!pending && after.configReadFailed) after = inspectNativeProviderConfig(payload.provider)
      const unconfirmed = payload.provider === 'grok' && !pending
        && (after.configReadFailed || after.apiKey !== apiKey || after.actualBaseUrl !== activeSite.providerBaseUrls.grok || after.model !== model)
      if (pending) {
        assertOwner()
        const target = activeSite.providerBaseUrls[payload.provider]
        if (!permitsToolRouteMerge(after) || after.apiKey !== before.apiKey || after.model !== before.model
          || !relayProviderBaseUrlEquals(after.actualBaseUrl, target)
          || (payload.provider === 'grok' && planProviderRouteFollow('grok', activeSite.id, target, providerRoots).status !== 'on-target')) {
          throw new Error('工具配置换线路后回读不一致，请重新检测')
        }
        await pending.commit(after, revision ?? undefined, assertOwner)
      } else {
        // The Grok writer commits exactly this endpoint and key. Bind ownership to that
        // identity, never to an unreadable placeholder or another editor's replacement.
        // A later inspection must match the stored digest before accepting the source.
        const written = unconfirmed
          ? { ...before, actualBaseUrl: activeSite.providerBaseUrls.grok, apiKey, model, hasApiKey: true, exists: true }
          : after
        await configOwnership.write(payload.provider, written, source, owner, relayTemplateRevision)
      }
      if (!previewOnboarding && !lockedRoute) await noteSeededToolDefaults(payload.provider)
      // 这一轮没切换来源。跟随记录、日志和重开提示由持锁的调用方统一处理，不占用旧的界面回调。
      if (lockedRoute) {
        assertOwner()
        await notifyRemoteCodexConfigChanged(payload.provider)
        assertOwner()
        // 写来源和通知遥控时都让出过执行权，别的配置管理器可能已经把线路换了回去。
        const latest = inspectNativeProviderConfig(payload.provider)
        if (!sameNativeConfigSnapshot(after, latest) || !permitsToolRouteMerge(latest)
          || configOwnership.read(payload.provider, latest, owner) !== 'account') {
          throw new Error('工具配置换线路后回读不一致，请重新检测')
        }
        return result
      }
      if (payload.provider === 'claude' && !previewOnboarding) await disableEditorClaudeLoginPrompt()
      if (shadowRepair) runtimeLog?.log('info', 'config', 'codex-provider.auto-repaired', '开机时把 Codex 认不出的连接设置改好了，原来的设置已备份', { provider: payload.provider })
      // 客服从日志看得出工具配置是什么时候、从哪条线路换到哪条的：只记线路 id，不记地址。
      if (followedRoute) {
        runtimeLog?.log('info', 'config', 'route.followed', '工具配置已换到当前连接线路', {
          provider: payload.provider,
          kind: 'tool',
          from: relaySiteEndpointIdForBaseUrl(activeSite.id, payload.provider, before.actualBaseUrl),
          to: followedRoute,
          mode: 'merge',
          readback: relayProviderBaseUrlEquals(inspectNativeProviderConfig(payload.provider).actualBaseUrl, activeSite.providerBaseUrls[payload.provider]),
        })
      }
      // 这一家刚写的这一笔是不是因为连不上换线、跟过去的：是就等这一轮写完提示重开，不是就把以前记下的作废。
      if (followedRoute && accountRouteFaultFollowed(activeSite.id, followedRoute)) accountRouteFollowed.set(payload.provider, owner)
      else accountRouteFollowed.delete(payload.provider)
      // 整份写过一遍、来源重新记成了这次的：之前「被别的软件改回过」的结论作废，换线路照常跟。
      if (toolRouteFollow.read().providers[payload.provider]?.managedElsewhere) {
        await writeToolRouteRecord(payload.provider, ({ managedElsewhere: _managedElsewhere, reverts: _reverts, ...rest }) => rest)
      }
      assertOwner()
      await store.setOfficialProvider(payload.provider, false)
      if (payload.provider === 'codex') await applyXingmangAiSkillForCodexAccount(false, switchWrite)
      await notifyRemoteCodexConfigChanged(payload.provider)
      if (unconfirmed) throw new GrokWriteUnconfirmedError()
      managedKeyReplaced = ownership?.source === 'account' && apiKey !== before.apiKey
      return result
    }
    const saved = lockedRoute ? await write() : await serializeConfigWrite(write)
    // #1113：星芒刚替这个工具换了 Key（撤销后换新、失效重签、换组，换账号时同步到工具也算，已知37），借它那把的
    // 外部客户端马上看一眼要不要跟着换，不等下次检测。不等它：换 Key 那一步出岔子只进日志，不算这次保存失败。
    if (managedKeyReplaced) {
      void followManagedKeysNow().catch((error: unknown) => {
        runtimeLog?.log('warn', 'config', 'external-client.key.failed', '外部客户端的密钥这次没换成，下次检测再试', {
          provider: payload.provider, reason: credentialFailureReason(error),
        })
      })
    }
    return saved
  }

  function replaceModelInConfig(provider: ProviderId, from: string, to: string, codexModelCatalog?: string | null) {
    const plan = planProviderModelReplace(provider, from, to, providerRoots, codexModelCatalog)
    if (plan.status !== 'rewrite') throw new Error(plan.status === 'changed' ? '工具中的型号已被修改，本次不更换' : '工具配置中未找到型号设置位置，本次不更换')
    return applyProviderModelReplace(provider, plan, providerRoots)
  }

  /**
   * 开机换掉已下架的型号（tool-model-check.ts 的 replaceRetiredModel）：配置里只把 from 换成 to，Codex 客户
   * 自己定的 review_model、Grok 的出图地址、注释这些一个字不动（#1154 第 4 条）。以前走 saveConfig 的整份合并，
   * 模板里的每一项都按当前版本重写一遍。闸照自动写入那道：只认当前账号写的、没选官方账号的，账号确实能用
   * to 才写。来源记录不动：它认的是路径、地址和 Key（toolConfigIdentity），型号不在里面，换完照旧是「当前账号」。
   */
  async function replaceToolModel(provider: ProviderId, from: string, to: string, assertBeforeWrite: () => void): Promise<void> {
    const owner = serviceOptions.getExternalClientAccountId?.() ?? null
    function assertOwner(): void {
      assertBeforeWrite()
      if (!owner || (serviceOptions.getExternalClientAccountId?.() ?? null) !== owner) throw new Error('账号已变化，本次不更换')
    }
    await serializeConfigWrite(async () => {
      assertOwner()
      if (store.read().officialProviders?.includes(provider)) throw new Error('工具已选择官方账号，已保留原配置')
      const before = inspectNativeProviderConfig(provider)
      if (configOwnership.read(provider, before, owner) !== 'account') throw new Error('已有工具配置的来源未经确认，已保留原配置')
      const apiKey = before.apiKey?.trim() ?? ''
      if (!before.matchesRelay || !apiKey) throw new Error('已保存的密钥属于其他账号，已保留原配置')
      const activeSite = providerRelaySite(provider, before)
      const availableModels = await fetchAvailableModels(apiKey, { site: activeSite })
      if (!availableModels.includes(to)) throw new Error(`当前密钥不支持模型 ${to}`)
      // 要问一遍 Codex 命令行是哪一版，放在「校验没变」之前，同 saveConfig。
      const codexModelCatalog = provider === 'codex' ? await resolveCodexModelCatalog(availableModels, to) : undefined
      assertOwner()
      if (activeRelaySite().id !== activeSite.id) throw new Error('账号已变化，本次不更换')
      if (!sameNativeConfigSnapshot(before, inspectNativeProviderConfig(provider))) throw new Error('工具配置在模型检测期间发生变化，已保留现有配置')
      replaceModelInConfig(provider, from, to, codexModelCatalog)
      await notifyRemoteCodexConfigChanged(provider)
    })
  }

  /**
   * 打开前、开机核对时刷新型号菜单（tool-model-check.ts 的 refreshPickerIfOutdated）：只改菜单那几处，
   * Claude Code 的 modelPicker 和没写过的「Default」，Codex 的型号名单和指向它的那一行（#1154 后续）。以前走
   * saveConfig 的整份合并，Codex 客户自己定的 review_model、打开的检查更新、注释，Claude Code 放开的 deny 项
   * 和另指的「Default」都被改回模板的样子。闸同 replaceToolModel；来源记录、模板版本号都不动。
   */
  async function refreshToolPicker(provider: ProviderId, model: string, assertBeforeWrite: () => void): Promise<void> {
    const owner = serviceOptions.getExternalClientAccountId?.() ?? null
    function assertOwner(): void {
      assertBeforeWrite()
      if (!owner || (serviceOptions.getExternalClientAccountId?.() ?? null) !== owner) throw new Error('账号已变化，本次不刷新')
    }
    await serializeConfigWrite(async () => {
      assertOwner()
      if (store.read().officialProviders?.includes(provider)) throw new Error('工具已选择官方账号，已保留原配置')
      const before = inspectNativeProviderConfig(provider)
      if (configOwnership.read(provider, before, owner) !== 'account') throw new Error('已有工具配置的来源未经确认，已保留原配置')
      const apiKey = before.apiKey?.trim() ?? ''
      if (!before.matchesRelay || !apiKey) throw new Error('已保存的密钥属于其他账号，已保留原配置')
      const activeSite = providerRelaySite(provider, before)
      const availableModels = await fetchAvailableModels(apiKey, { site: activeSite })
      if (!availableModels.includes(model)) throw new Error(`当前密钥不支持模型 ${model}`)
      const codexModelCatalog = provider === 'codex' ? await resolveCodexModelCatalog(availableModels, model) : undefined
      assertOwner()
      if (activeRelaySite().id !== activeSite.id) throw new Error('账号已变化，本次不刷新')
      if (!sameNativeConfigSnapshot(before, inspectNativeProviderConfig(provider))) throw new Error('工具配置在模型检测期间发生变化，已保留现有配置')
      const plan = planProviderPickerRefresh(provider, model, availableModels, providerRoots, codexModelCatalog, seededFor(provider))
      if (plan.status === 'current') return
      if (plan.status !== 'rewrite') throw new Error(plan.status === 'changed' ? '工具中的型号已被修改，本次不刷新' : '工具配置中未找到型号菜单设置位置，本次不刷新')
      applyProviderPickerRefresh(provider, plan, providerRoots)
      await noteSeededToolDefaults(provider)
    })
  }

  // 打开前的模型核对（tool-model-check.ts）。只认本软件用当前账号写的配置：官方账号、
  // 手填、被改动过的都不碰；刷新菜单走 refreshToolPicker 定点改写，闸与开机同步 Key
  // 同一套所有权规则，写一半回滚（I9）也照旧。
  function modelCheckTarget(provider: ProviderId, accountOwnedOnly: boolean): ToolModelCheckTarget | null {
    if (store.read().officialProviders?.includes(provider)) return null
    const owner = serviceOptions.getExternalClientAccountId?.() ?? null
    if (!owner) return null
    const config = inspectNativeProviderConfig(provider)
    const apiKey = config.apiKey?.trim() ?? ''
    const model = config.model.trim()
    if (!config.hasApiKey || !config.matchesRelay || !apiKey || !model) return null
    if (accountOwnedOnly && configOwnership.read(provider, config, owner) !== 'account') return null
    const site = activeRelaySite()
    return { apiKey, model, identity: `${site.id}:${owner}:${modelAccessCacheKey(apiKey)}:${model}` }
  }

  const toolModelChecker = createToolModelChecker({
    now: () => Date.now(),
    target: (provider) => modelCheckTarget(provider, true),
    // 写入当中认人时不看来源记录：来源是不是当前账号，由写入那道闸（refreshToolPicker、
    // replaceToolModel）进锁时自己把关。刷新以前走 saveConfig，写之前先把记录改成「手动」，
    // 按记录认人的话刷新永远在写到一半时作废，记录还留在「手动」（#562 起 Claude Code 的菜单
    // 就是这样一次没刷成过）。
    identity: (provider) => modelCheckTarget(provider, false)?.identity ?? null,
    listModels: (apiKey) => fetchAvailableModels(apiKey, { bypassCache: true }),
    pickerOutdated: (provider, models, model) => provider === 'claude'
      ? claudeModelPickerNeedsRefresh(models, model, providerRoots, seededFor('claude'))
      : codexModelCatalogOutdated(models, model),
    refreshPicker: (provider, model, assertCurrent) => refreshToolPicker(provider, model, assertCurrent),
    replaceModel: (provider, from, to, assertCurrent) => replaceToolModel(provider, from, to, assertCurrent),
    ...(serviceOptions.cliModelHints ? { modelHints: serviceOptions.cliModelHints } : {}),
    upgradeOffered: (provider, model) => (store.read().offeredModelUpgrades ?? []).includes(offeredModelUpgradeKey(provider, model)),
    markUpgradeOffered: async (provider, model) => {
      await store.update({ version: 2, offeredModelUpgrades: [offeredModelUpgradeKey(provider, model)] })
    },
    log: (level, event, message, detail) => runtimeLog?.log(level, 'config', event, message, detail),
  })

  /**
   * 开机那轮因为工具可能开着而没做的（第二十六批 E）：哪几个工具的设置没补、Codex 的型号
   * 名单有没有按账号核对。客户升级后头一回开星芒时 Codex 多半正开着，以前要等下次开机；
   * 现在渲染层隔一阵来要一次（retry），只补这几样。记的是那一轮的账号，换了账号就作废。
   */
  let templateFillDebt: { owner: string; providers: readonly ProviderId[]; codexModelCatalog: boolean } | null = null

  /**
   * 换账号、退出、登录要先等跟账号有关的活都收尾（main.ts 的 quiesce 等 accountWork），补设置
   * 那次调用也算在里面。它动手前要在本机看工具开没开（Windows 上起 PowerShell），开机那次还要
   * 先等型号名单的本机核对；安全软件拖慢的电脑上这几步各自等到超时，加起来超过换账号肯等的
   * 30 秒，客户就看到「账号服务请求超时」，被引去查网络。这几步都只是看：换账号前叫停
   * （stopTemplateFillWaits）就不再等，还没看完的当成没看出来，不写、记成还欠着；已经在写的
   * 照常写完（都在本机，很快）。真换了账号，欠的就作废。
   * 每次调用开头拿当时那个 signal，叫停之后这次调用里后面的等待也都不等了。叫停一直管到换账号
   * 那段等待结束（调返回的函数）：已经进了门、晚一步才走到这里的那次（ipc.ts 要先读备份用的账号
   * 信息）也不等。上一次换账号超时了还在等、又来一次的，两次都放开才恢复。
   */
  let templateFillWaits = new AbortController()
  let templateFillHolds = 0
  function stopTemplateFillWaits(): () => void {
    templateFillHolds += 1
    templateFillWaits.abort()
    let resumed = false
    return () => {
      if (resumed) return
      resumed = true
      templateFillHolds -= 1
      if (!templateFillHolds) templateFillWaits = new AbortController()
    }
  }

  /**
   * 老客户的配置不跟着模板升级（第十七批第 2 条）：开机恢复账号只核对连没连上，一个字
   * 不写。这里对「来源确认是当前账号、记录的模板版本落后」的配置补一次缺省项
   * （fillRelayTemplateDefaults：只补缺的，用户写过的一律不动）。官方账号、手填、来源
   * 没确认、被改动过的都不碰；工具开着或看不出开没开的这次跳过，记进 pending 等渲染层
   * 再来要。失败只记日志，不打扰用户，版本号不前进，下次开机再试。
   * 官方账号上的 Codex 只补一样：这次以前切官方时删掉的、旧对话记着的那张表
   * （restoreCodexOfficialAlias），开着不补、先备份，与上面同一套规矩。
   */
  async function fillToolTemplateDefaults(backup: ((provider: ProviderId) => void) | undefined, round: TemplateFillRound, stopped: AbortSignal): Promise<ToolTemplateFillResult> {
    const filled: ProviderId[] = []
    const owner = serviceOptions.getExternalClientAccountId?.() ?? null
    if (!owner) return { filled }
    function outdated(provider: ProviderId): boolean {
      if (store.read().officialProviders?.includes(provider)) return false
      const config = inspectNativeProviderConfig(provider)
      if (!config.hasApiKey || !config.matchesRelay) return false
      if (configOwnership.read(provider, config, owner) !== 'account') return false
      const revision = configOwnership.templateRevision(provider, config)
      return revision !== null && revision < relayTemplateRevision
    }
    function codexSiteBaseUrls(): Record<ProviderId, string> {
      return providerRelaySite('codex', inspectNativeProviderConfig('codex')).providerBaseUrls
    }
    function relayChatsStranded(provider: ProviderId): boolean {
      if (provider !== 'codex' || !store.read().officialProviders?.includes(provider)) return false
      try {
        return codexOfficialAliasPending(providerRoots, codexSiteBaseUrls())
      } catch {
        // 配置读不了是别处要报的事，这一项看不了就不补，不连累别的工具补设置。
        return false
      }
    }
    const due = round.providers.filter((provider) => outdated(provider) || relayChatsStranded(provider))
    if (!due.length) return { filled }
    let report: RunningToolsReport
    try {
      report = await unlessStopped(() => (serviceOptions.inspectRunningToolsForTemplateFill ?? inspectRunningTools)(due), stopped)
    } catch {
      return { filled, pending: due }
    }
    // 补做那几次在日志里标出来，客服看得出开机那轮之后又试过几回。
    const again = round.retry ? { retry: true } : {}
    const pending: ProviderId[] = []
    for (const provider of due) {
      const busy = report.running.includes(provider) || report.unknown.includes(provider)
        || (provider === 'codex' && report.codexDesktopRunning !== false)
      if (busy) {
        runtimeLog?.log('info', 'config', 'template-defaults.deferred', '工具可能正开着，这次先不补设置', { provider, ...again })
        pending.push(provider)
        continue
      }
      try {
        const wrote = await serializeConfigWrite(async () => {
          // 排队期间账号、配置都可能变了：进锁以后按同一套条件再判一次。
          if ((serviceOptions.getExternalClientAccountId?.() ?? null) !== owner) return false
          if (relayChatsStranded(provider)) {
            backup?.(provider)
            const restored = restoreCodexOfficialAlias(providerRoots, codexSiteBaseUrls()) !== null
            if (restored) runtimeLog?.log('info', 'config', 'codex.official-alias.restored', '已给官方账号上的 Codex 补回以前对话要用的线路表', round.retry ? { retry: true } : undefined)
            return restored
          }
          if (!outdated(provider)) return false
          const site = providerRelaySite(provider, inspectNativeProviderConfig(provider))
          // 已经齐了（多半是新模板写的，只是记录里还没有版本号）就只记版本号，不留备份。
          // 真要补才先做一份与保存配置同样的整套备份，「设置 › 备份迁移」里能找回补之前的样子；
          // 备份不成就不补。
          const seeded = withLegacyPermissionWidening(provider, seededFor(provider), configOwnership.templateRevision(provider, inspectNativeProviderConfig(provider)))
          const pending = relayTemplateDefaultsPending(provider, providerRoots, site.providerBaseUrls, process.platform, seeded)
          if (pending) backup?.(provider)
          const result = pending ? fillRelayTemplateDefaults(provider, providerRoots, site.providerBaseUrls, {}, process.platform, seeded) : null
          // 补的都是指纹之外的键，来源记录照旧是当前账号，只把版本号往前挪。
          await configOwnership.updateTemplateRevision(provider, inspectNativeProviderConfig(provider), owner, relayTemplateRevision)
          await noteSeededToolDefaults(provider)
          // 第 5 版：编辑器设置不在工具配置目录里，不算进上面的「补齐」，每份配置跟着版本号只做这一次。
          if (provider === 'claude') await disableEditorClaudeLoginPrompt()
          return result !== null
        })
        if (wrote) {
          filled.push(provider)
          runtimeLog?.log('info', 'config', 'template-defaults.filled', '已按新版模板给工具补齐设置', { provider, ...again })
        }
      } catch (error) {
        runtimeLog?.log('warn', 'config', 'template-defaults.failed', '给工具补齐设置没有完成，下次开机再试', { provider, reason: credentialFailureReason(error) })
      }
    }
    return pending.length ? { filled, pending } : { filled }
  }

  /**
   * 开机那一轮把 Codex 的型号名单对一遍：先在本机收回读不进的（不看账号），再按当前账号能用
   * 的型号补上或刷新（tool-model-check.ts 的 syncPicker）。老客户升级以后配置不会重写，多半
   * 也直接从开始菜单打开桌面端、不经过打开前那次核对，不在这里补，新型号就一直进不了菜单。
   * 按账号刷新与补设置同一套规矩：Codex 开着或看不出开没开的这次不动（桌面端自己也会写
   * config.toml），返回 true 记成还欠着；真要改先做一份与保存配置同样的备份，备份不成就不改。
   * 按账号核对要先问一遍中转，放到后台去做，不等它。失败只记日志。
   */
  async function syncCodexModelCatalog(backup: ((provider: ProviderId) => void) | undefined, round: TemplateFillRound, stopped: AbortSignal): Promise<boolean> {
    if (!serviceOptions.bundledCodexModelCatalogPath) return false
    try {
      await unlessStopped(guardCodexModelCatalogAtStartup, stopped)
    } catch {
      // 那次核对从不抛错，到这里只会是换账号叫停：核对照旧在后台做（main.ts 开机也起它）；欠不欠这次还没看，照原样记。
      return round.codexModelCatalog
    }
    // 不是当前账号写的 Codex 配置本来就不按账号刷新，谈不上欠着，不必起进程看它开没开。
    if (!round.codexModelCatalog || !modelCheckTarget('codex', true)) return false
    let report: RunningToolsReport
    try {
      report = await unlessStopped(() => (serviceOptions.inspectRunningToolsForTemplateFill ?? inspectRunningTools)(['codex']), stopped)
    } catch {
      return true
    }
    if (report.running.includes('codex') || report.unknown.includes('codex') || report.codexDesktopRunning !== false) {
      runtimeLog?.log('info', 'config', 'codex-model-catalog.sync-deferred', 'Codex 可能正开着，型号名单这次先不按账号刷新', round.retry ? { retry: true } : undefined)
      return true
    }
    if (round.retry) runtimeLog?.log('info', 'config', 'codex-model-catalog.sync-resumed', 'Codex 已经关了，型号名单补做一次按账号核对')
    void toolModelChecker.syncPicker('codex', {
      // 问中转、问 Codex 版本那几秒里客户可能刚打开了它：写之前再看一眼，规矩同下面 Claude Code、Grok 那条（#1154）。
      beforeRefresh: async () => {
        const latest = await (serviceOptions.inspectRunningToolsForTemplateFill ?? inspectRunningTools)(['codex'])
        if (latest.running.includes('codex') || latest.unknown.includes('codex') || latest.codexDesktopRunning !== false) throw new Error('Codex 可能正在运行，本次暂不写入')
        backup?.('codex')
      },
    }).catch(() => undefined)
    return false
  }

  /**
   * 开机那轮替 Claude Code、Grok 换掉已下架的默认型号（Codex 由上面的 syncPicker 连菜单一起管，Claude Code 的菜单在下面）。下架名单
   * 可以由服务状态文件加（cli-model-defaults.ts），站上下架一个型号不用等发版。只碰当前账号写的配置：
   * 配置里的型号不在名单上就什么都不做，不起进程看工具开没开；在名单上、工具开着或看不出开没开的这次不换，
   * 交回去记成还欠着，与补设置同一套规矩。真换由 toolModelChecker.replaceRetired 在后台做：先问一遍中转，
   * 账号确实不再列它、写之前再看一眼工具还关着才换，先备份。返回这次欠下的工具。
   */
  async function replaceRetiredCliModels(backup: ((provider: ProviderId) => void) | undefined, round: TemplateFillRound, stopped: AbortSignal): Promise<ProviderId[]> {
    const candidates = round.providers.filter((provider) => provider === 'claude' || provider === 'grok')
    if (!candidates.length) return []
    let hints: CliModelHints | null = null
    if (serviceOptions.cliModelHints) {
      const loadHints = serviceOptions.cliModelHints
      try {
        hints = await unlessStopped(() => loadHints().catch(() => null), stopped)
      } catch {
        // 换账号叫停：没看过就谈不上欠，下次开机再看。
        return []
      }
    }
    const due = candidates.filter((provider) => {
      const target = modelCheckTarget(provider, true)
      return target !== null && isRetiredCliModel(provider, target.model, hints)
    })
    if (!due.length) return []
    let report: RunningToolsReport
    try {
      report = await unlessStopped(() => (serviceOptions.inspectRunningToolsForTemplateFill ?? inspectRunningTools)(due), stopped)
    } catch {
      return due
    }
    const pending: ProviderId[] = []
    for (const provider of due) {
      if (report.running.includes(provider) || report.unknown.includes(provider)) {
        runtimeLog?.log('info', 'config', 'tool-models.retired-deferred', '工具可能正开着，已下架的默认模型这次先不换', { provider, ...(round.retry ? { retry: true } : {}) })
        pending.push(provider)
        continue
      }
      void toolModelChecker.replaceRetired(provider, {
        // 问中转那几秒里客户可能刚从终端打开工具：写之前再看一眼，开着或看不出就这次不写。这时开机那轮
        // 已经交了差，不再记成欠着；下次开机再换，从星芒打开的打开前那一问也会劝换。
        beforeReplace: async () => {
          const latest = await (serviceOptions.inspectRunningToolsForTemplateFill ?? inspectRunningTools)([provider])
          if (latest.running.includes(provider) || latest.unknown.includes(provider)) throw new Error('工具可能正在运行，本次暂不更换')
          backup?.(provider)
        },
      }).catch(() => undefined)
    }
    return pending
  }

  /**
   * 开机那轮把 Claude Code 的 /model 菜单按当前账号能用的型号对一遍（tool-model-check.ts 的 syncPicker），同
   * Codex 那条：菜单以前只在保存配置和从星芒点「打开」时刷新，从终端、VS Code 直接开 Claude Code 的客户，站上
   * 新上的型号一直进不了菜单。只改菜单那几处（claude-model-picker.ts 的 claudeRelayModelPickerUpdates）：
   * 菜单本身、没写过的「Default」、老配置没有的备用型号（fallbackModel，挑法见 cli-model-defaults.ts 的
   * resolveClaudeFallbackModels）；客户选的型号、自己写的菜单和备用型号一个字不动，客户删掉的备用型号也不补。
   * 菜单已经是新的就只问了一遍中转，不看工具开没开；型号已下架的留给上面换型号那条，换完下次开机再对，
   * 免得两条路一起写。真要写之前看一眼 Claude Code 开没开，开着或看不出这次不写，也不记成欠着，下次开机或
   * 从星芒打开时再刷。先备份，失败只记日志。
   */
  async function syncClaudeModelPicker(backup: ((provider: ProviderId) => void) | undefined, round: TemplateFillRound, stopped: AbortSignal): Promise<void> {
    if (!round.providers.includes('claude')) return
    const target = modelCheckTarget('claude', true)
    if (!target) return
    // 记下这台电脑上出现过备用型号：以后不见了就是客户删的，刷菜单时不再补（seededFor 的 claudeFallbackModel）。
    if (!claudeFallbackModelMissing(providerRoots)) await rememberSeededToolDefaults(['claude:fallbackModel'])
    const loadHints = serviceOptions.cliModelHints
    const hints = loadHints ? await unlessStopped(() => loadHints().catch(() => null), stopped) : null
    if (isRetiredCliModel('claude', target.model, hints)) return
    void toolModelChecker.syncPicker('claude', {
      beforeRefresh: async () => {
        const latest = await (serviceOptions.inspectRunningToolsForTemplateFill ?? inspectRunningTools)(['claude'])
        if (latest.running.includes('claude') || latest.unknown.includes('claude')) throw new Error('Claude Code 可能正在运行，本次暂不写入')
        backup?.('claude')
      },
    }).catch(() => undefined)
  }

  /**
   * 开机那次：先补设置，再在本机看 Codex 开没开、型号名单欠不欠，两样都算进 pending 交回去；
   * 按账号核对型号名单要先问一遍中转，补设置那句提示不等它。retry = 渲染层隔一阵来补做
   * （第二十六批 E）：只做开机那轮欠下的，换了账号就什么都不做。
   */
  async function fillToolTemplateDefaultsThenSyncPickers(backup?: (provider: ProviderId) => void, retry = false): Promise<ToolTemplateFillResult> {
    const owner = serviceOptions.getExternalClientAccountId?.() ?? null
    const debt = templateFillDebt?.owner === owner ? templateFillDebt : null
    if (retry && !debt) return { filled: [] }
    const round: TemplateFillRound = retry && debt
      ? { retry, providers: debt.providers, codexModelCatalog: debt.codexModelCatalog }
      : { retry: false, providers: activeProviderIds, codexModelCatalog: true }
    const stopped = templateFillWaits.signal
    let result: ToolTemplateFillResult
    try {
      result = await fillToolTemplateDefaults(backup, round, stopped)
    } catch (error) {
      void syncCodexModelCatalog(backup, round, stopped).catch(() => false)
      void replaceRetiredCliModels(backup, round, stopped).catch(() => [])
      void syncClaudeModelPicker(backup, round, stopped).catch(() => undefined)
      throw error
    }
    const catalogOwed = await syncCodexModelCatalog(backup, round, stopped).catch(() => false)
    const retiredOwed = await replaceRetiredCliModels(backup, round, stopped).catch((): ProviderId[] => [])
    await syncClaudeModelPicker(backup, round, stopped).catch(() => undefined)
    const skipped = [...new Set([...(result.pending ?? []), ...retiredOwed])]
    templateFillDebt = owner && (skipped.length || catalogOwed) ? { owner, providers: skipped, codexModelCatalog: catalogOwed } : null
    const pending = activeProviderIds.filter((provider) => skipped.includes(provider) || (provider === 'codex' && catalogOwed))
    // 客服看报告分得清是工具开着没补，还是给换账号让了路。
    if (stopped.aborted) runtimeLog?.log('info', 'config', 'template-defaults.stopped', '要换账号了，补设置不再等本机检测，没补的下次再补', { pending, ...(round.retry ? { retry: true } : {}) })
    return pending.length ? { filled: result.filled, pending } : { filled: result.filled }
  }

  /**
   * 「验证密钥」与保存 DeepSeek 开放平台来源前那一问（deepseek-key-check.ts）。日志只记结果、状态码和连不上的类别，
   * 密钥和 DeepSeek 的原话都不记（I13）。
   */
  async function verifyDeepSeekKey(apiKey: string, purpose: 'check' | 'save'): Promise<DeepSeekKeyCheckResult> {
    try {
      const result = await checkDeepSeekKey(apiKey, serviceOptions.deepSeekFetch)
      runtimeLog?.log('info', 'config', 'deepseek.key-checked', 'DeepSeek 密钥验证通过', { purpose, models: result.models })
      return result
    } catch (error) {
      const failure = error instanceof DeepSeekKeyCheckError ? error : new DeepSeekKeyCheckError('unreachable', null, error)
      runtimeLog?.log('warn', 'config', 'deepseek.key-check-failed', 'DeepSeek 密钥没验证通过', {
        purpose,
        failure: failure.failure,
        status: failure.status,
        network: failure.networkReason,
        code: failure.networkCode,
      })
      throw failure
    }
  }

  /**
   * 配置框里填的那串：有字就按 DeepSeek 密钥的样子收拾一遍，格式不对报那一句；空着时，现在本来就接着 DeepSeek
   * 开放平台、密钥读得出来就沿用那把（明文不回渲染层，配置框里那一格从来是空的），否则报「请输入」。
   */
  function deepSeekKeyFromInput(input: string): string {
    if (input.trim()) {
      const key = normalizeDeepSeekKey(input)
      if (!key) throw new Error(deepSeekKeyMessages.format)
      return key
    }
    const current = inspectNativeProviderConfig('codex')
    if (current.codexDeepSeek === true && current.hasApiKey && current.configBroken !== true) return current.apiKey
    throw new Error(deepSeekKeyMessages.empty)
  }

  async function checkCodexDeepSeekKey(apiKeyInput: string): Promise<DeepSeekKeyCheckResult> {
    return verifyDeepSeekKey(deepSeekKeyFromInput(apiKeyInput), 'check')
  }

  /**
   * 把 Codex 切到 DeepSeek 开放平台来源（或在这个来源下换型号、换密钥）。先问 DeepSeek 密钥能不能用，再写。来源记成
   * 「手动」：登录签密钥、换账号、换线路、开机补设置、型号下架这些自动写入只认「当前账号」的配置，都不会碰它。
   */
  async function saveCodexDeepSeek(
    payload: CodexDeepSeekSavePayload,
    previewOnboarding: boolean,
    assertBeforeWrite?: () => void,
  ): Promise<NativeConfigSaveResult> {
    const owner = serviceOptions.getExternalClientAccountId?.() ?? null
    const assertOwner = () => {
      assertBeforeWrite?.()
      if ((serviceOptions.getExternalClientAccountId?.() ?? null) !== owner) throw new Error('账号已变化，请重新配置')
    }
    const model = payload.model.trim()
    if (!isDeepSeekCodexModel(model)) throw new Error('请选择默认模型。')
    return serializeConfigWrite(async () => {
      assertOwner()
      const before = inspectNativeProviderConfig('codex')
      const apiKey = deepSeekKeyFromInput(payload.apiKey)
      await verifyDeepSeekKey(apiKey, 'save')
      const cliHook = await resolveCliHookInvocation()
      if (previewOnboarding) return { backups: [], files: [] }
      const codexModelCatalog = await resolveCodexDeepSeekModelCatalog(model)
      const assertUnchanged = () => {
        assertOwner()
        if (!sameNativeConfigSnapshot(before, inspectNativeProviderConfig('codex'))) {
          throw new Error('工具配置在验证期间发生变化，已保留现有配置，请重新保存')
        }
      }
      assertUnchanged()
      const restoreOwnership = configOwnership.remember('codex', before)
      // 来源记录上的模板版本说的是当前账号那份有多旧，切到 DeepSeek 时那份正好存成快照。记成「手动」时照抄过去：
      // 不抄就读成 0，换回当前账号时客户在第 10 版以后自己改回的「按请求」会被当成老模板再换一次（复查 K3）。
      const templateRevision = configOwnership.templateRevision('codex', before) ?? undefined
      await configOwnership.write('codex', before, 'manual', owner, templateRevision)
      let result: NativeConfigSaveResult
      try {
        assertUnchanged()
        result = saveCodexDeepSeekConfig(apiKey, model, payload.mode, providerRoots, {}, activeRelaySite().providerBaseUrls, cliHook, codexModelCatalog, seededFor('codex'))
      } catch (error) {
        // 同 saveConfig：没写成、配置一点没动时把来源记录原样放回。
        const sameOwner = (serviceOptions.getExternalClientAccountId?.() ?? null) === owner
        if (restoreOwnership && sameOwner && untouchedSince('codex', before)) {
          await restoreOwnership().catch((restoreError: unknown) => {
            runtimeLog?.log('warn', 'config', 'ownership.restore-failed', '保存没成功，工具配置的来源记录也没能原样放回', {
              provider: 'codex',
              reason: credentialFailureReason(restoreError),
            })
          })
        }
        throw error
      }
      await configOwnership.write('codex', inspectNativeProviderConfig('codex'), 'manual', owner, templateRevision)
      await noteSeededToolDefaults('codex')
      accountRouteFollowed.delete('codex')
      runtimeLog?.log('info', 'config', 'deepseek.saved', 'Codex 已改用 DeepSeek 开放平台', { model, mode: payload.mode, catalog: typeof codexModelCatalog === 'string' })
      assertOwner()
      // 不是官方账号，也不是当前账号：「选了官方账号」的记号清掉；星芒AI技能照当前账号那样开着（DeepSeek 没有自带画图）。
      await store.setOfficialProvider('codex', false)
      await applyXingmangAiSkillForCodexAccount(false)
      await notifyRemoteCodexConfigChanged('codex')
      return result
    })
  }

  return { refreshGrokHooksForShellChange, addMissingGrokHooks, takeBackUnreadableCodexModelCatalog, forgetCodexModelCatalogReaders, rememberedWorkspaceFor, repairGrokHooksBeforeLaunch, buildConfigSummary, inspectCodexReadiness, revealApiKey, saveConfig, mergeToolRouteLocked, checkCodexDeepSeekKey, saveCodexDeepSeek, repairCliHooks, inspectClaudeWriteBoundary, setClaudeWriteBoundary, setClaudeCommitAttribution, saveStandingInstructions, autoRepairStaleCliHooks, restoreCliHooksRemovedByUninstall, toolModelChecker, guardCodexModelCatalogAtStartup, reclaimRetiredToolIntegrations, fillToolTemplateDefaultsThenSyncPickers, stopTemplateFillWaits }
}
