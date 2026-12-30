// 各工具眼下装没装、用的是哪种账号。只读检测和配置的结果，拼成界面要的样子，不碰文件和网络。
import type { DeepSeekDesktopStatus } from './deepseek-desktop'
import type { AntigravityStatus } from '../antigravity-service'
import type { ActiveProviderId } from '../catalog'
import { configRepairIssue, resolveToolKeySource } from '../account-tool-setup-plan'
import type { ActiveExternalToolId, ExternalClientStatus } from '../external-client-contract'
import type { HarnessRuntimeStatus } from '../harness-runtime-service'
import { relaySiteEndpointIdForBaseUrl, relaySites } from '../relay-sites'
import type { AppConfigSummary, CliStatus, DesktopAppStatus, SystemService, SystemSnapshot, ToolStatus } from '../system-service'
import { redactHomeDirectory } from '../startup-log'
import type { ToolInstallPreparation } from '../tool-install-board'
import {
  AGENT_TOOL_IDS,
  type AgentSourceId,
  type AgentsSnapshot,
  type AgentToolFailure,
  type AgentToolId,
  type AgentToolProgress,
  type AgentToolSnapshot,
  type AgentToolStatus,
} from '../ui-bridge/core/agents-contract'
import type { ChatProviderCatalogSnapshot, ChatToolInstallation } from '../ui-bridge/core/chat-contract'

export type AgentToolTarget =
  | { readonly kind: 'cli'; readonly provider: ActiveProviderId }
  | { readonly kind: 'codex-desktop' }
  | { readonly kind: 'external'; readonly tool: ActiveExternalToolId }
  | { readonly kind: 'antigravity'; readonly target: 'cli' | 'desktop' }
  | { readonly kind: 'deepseek' }
  | { readonly kind: 'deepseek-desktop' }

export interface AgentToolDefinition {
  readonly name: string
  readonly target: AgentToolTarget
  readonly sources: readonly AgentSourceId[]
}

const bothSources = ['account', 'official'] as const
/** 能填自己密钥的是配置归星芒写的那几家命令行工具；Codex 两端共用一份。 */
const withOwnKey = ['account', 'official', 'customer-own-credential'] as const

export const agentTools: Readonly<Record<AgentToolId, AgentToolDefinition>> = {
  deepseek: { name: 'DeepSeek', target: { kind: 'deepseek' }, sources: ['account'] },
  'deepseek-desktop': { name: 'DeepSeek 桌面端', target: { kind: 'deepseek-desktop' }, sources: [] },
  codex: { name: 'Codex', target: { kind: 'cli', provider: 'codex' }, sources: withOwnKey },
  claude: { name: 'Claude Code', target: { kind: 'cli', provider: 'claude' }, sources: withOwnKey },
  grok: { name: 'Grok', target: { kind: 'cli', provider: 'grok' }, sources: withOwnKey },
  antigravity: { name: 'Antigravity', target: { kind: 'antigravity', target: 'cli' }, sources: bothSources },
  'codex-desktop': { name: 'Codex 桌面端', target: { kind: 'codex-desktop' }, sources: withOwnKey },
  'claude-desktop': { name: 'Claude 桌面端', target: { kind: 'external', tool: 'claudeDesktop' }, sources: bothSources },
  workbuddy: { name: 'WorkBuddy', target: { kind: 'external', tool: 'workbuddy' }, sources: ['account'] },
  'antigravity-desktop': { name: 'Antigravity 桌面端', target: { kind: 'antigravity', target: 'desktop' }, sources: bothSources },
}

/** undefined = 还没看完；null = 看了，没看出来。 */
export interface AgentToolFacts {
  readonly imageSkillAccount?: AgentsSnapshot['imageSkillAccount']
  readonly system?: Pick<SystemSnapshot, 'clis' | 'desktopApps'> | null
  readonly externals?: readonly ExternalClientStatus[] | null
  readonly antigravity?: AntigravityStatus | null
  readonly harness?: HarnessRuntimeStatus | null
  readonly deepSeekDesktop?: DeepSeekDesktopStatus | null
  readonly deepSeekDesktopUninstallSupported?: boolean
  readonly config?: AppConfigSummary | null
  readonly officialProviders: readonly string[]
}

export type AgentOperations = ReadonlyMap<AgentToolId, AgentToolProgress | AgentToolFailure>

export interface AgentToolViewOptions {
  readonly operations: AgentOperations
  /** 上次退出软件时还没装完的。 */
  readonly interrupted?: ReadonlySet<AgentToolId>
  /** 首页想装、还没真的开始装的。 */
  readonly preparing?: ReadonlyMap<AgentToolId, ToolInstallPreparation>
  readonly needsRestart: ReadonlySet<AgentToolId>
  readonly homeDirectory: string
  readonly platform: NodeJS.Platform
  readonly accountLabel: string
}

/** 跟星芒装的是不是同一份：客户用别的办法装的，不在它旁边另装一份，也就不给更新和重新安装。 */
function installedByXingmang(status: ToolStatus): boolean {
  return status.installSource === undefined || status.installSource === 'npm'
}

/** 官方安装器装的 Claude Code 能先卸再用星芒的办法装回来。 */
export function replacesNativeInstall(provider: ActiveProviderId, status: ToolStatus): boolean {
  return provider === 'claude' && status.installSource === 'native' && status.uninstall?.available === true
}

export interface CliUpdateTarget {
  /** 交给安装的版本；null = 不点名，由安装那一步按已验证的版本定。 */
  readonly version: string | null
  readonly label: string
}

/** 装着的版本要不要换。已验证名单说该换的优先，跟旧界面首页同一条规矩。 */
export function cliUpdateTarget(provider: ActiveProviderId, status: CliStatus): CliUpdateTarget | null {
  if (!status.installed || !(installedByXingmang(status) || replacesNativeInstall(provider, status))) return null
  const advice = status.versionAdvice
  const recommended = advice?.rollbackAvailable ? advice.recommendedVersion : null
  if (recommended && (advice?.recommendedIsNewer || advice?.blockedReason)) return { version: recommended, label: recommended }
  if (!status.updateAvailable || !status.latestVersion || (advice?.pinned && advice.recommendedVersion)) return null
  return { version: null, label: status.latestVersion }
}

function desktopUpdateVersion(status: DesktopAppStatus): string | null {
  if (!status.installed) return null
  if (status.mirrorUpdateAvailable === true) return status.mirrorVersion
  return null
}

function installedStatus(version: string | null, updateVersion: string | null): AgentToolStatus {
  return { kind: 'installed', version, updateVersion }
}

const checking: AgentToolStatus = { kind: 'checking' }
const unknown: AgentToolStatus = { kind: 'unknown' }
const notInstalled: AgentToolStatus = { kind: 'not-installed' }

/** 只看检测结果，不管手上正在做什么。 */
export function detectedStatus(id: AgentToolId, facts: AgentToolFacts): AgentToolStatus {
  const { target } = agentTools[id]
  switch (target.kind) {
    case 'cli': {
      if (facts.system === undefined) return checking
      const status = facts.system?.clis[target.provider]
      if (!status || (!status.installed && status.detectionFailed)) return unknown
      // 认不出来路的那份星芒不替客户跑，装一份自己的再用。
      if (!status.installed || status.unrecognizedInstall) return notInstalled
      return installedStatus(status.version, cliUpdateTarget(target.provider, status)?.label ?? null)
    }
    case 'codex-desktop': {
      if (facts.system === undefined) return checking
      const status = facts.system?.desktopApps.codex
      if (!status || (!status.installed && status.detectionFailed)) return unknown
      return status.installed ? installedStatus(status.appVersion ?? status.version, desktopUpdateVersion(status)) : notInstalled
    }
    case 'external': {
      if (facts.externals === undefined) return checking
      const status = facts.externals?.find(({ tool }) => tool === target.tool)
      if (!status || (!status.installed && status.detectionError)) return unknown
      return status.installed ? installedStatus(status.version, status.updateAvailable ? status.latestVersion ?? null : null) : notInstalled
    }
    case 'antigravity': {
      if (facts.antigravity === undefined) return checking
      if (!facts.antigravity) return unknown
      return (target.target === 'cli' ? facts.antigravity.cliInstalled : facts.antigravity.desktopInstalled) ? installedStatus(null, null) : notInstalled
    }
    case 'deepseek-desktop': {
      const desktop = facts.deepSeekDesktop
      if (desktop === undefined) return checking
      if (!desktop) return unknown
      return desktop.supported && desktop.installed ? installedStatus(desktop.version, null) : notInstalled
    }
    case 'deepseek': {
      if (facts.harness === undefined) return checking
      if (!facts.harness) return unknown
      // 包还在、能带动它的运行环境没了，也要再装一次才能用。
      return facts.harness.ready ? installedStatus(facts.harness.installedVersion, null) : notInstalled
    }
  }
}

// recentScan 也可能给出还在跑的那一轮。两份结果各自限时，慢的一份不能让另一份也丢掉。
async function readInstallationCache<T>(read: () => T | Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      read(),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 35) }),
    ])
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** 对话列表只借用已有的检测结果，不能为显示安装状态再启动一轮检测。 */
export async function readChatToolInstallations(
  system: Pick<SystemService, 'recentScan' | 'cachedScan' | 'getLastExternalClients' | 'cachedExternalClients'> | undefined,
  catalog: ChatProviderCatalogSnapshot | null,
  platform: NodeJS.Platform,
): Promise<ChatToolInstallation[]> {
  const desktopSupported = platform !== 'linux'
  const [scan, externals] = await Promise.all([
    system ? readInstallationCache(() => system.recentScan(24 * 60 * 60 * 1000) ?? system.cachedScan({ startScan: false })) : null,
    system && desktopSupported ? readInstallationCache(() => system.getLastExternalClients() ?? system.cachedExternalClients()) : null,
  ])
  const facts: AgentToolFacts = { system: scan, externals, officialProviders: [] }
  function installed(id: AgentToolId): boolean | null {
    const { kind } = detectedStatus(id, facts)
    return kind === 'installed' ? true : kind === 'not-installed' ? false : null
  }
  function cli(providerId: 'codex' | 'claude' | 'dsh'): boolean | null {
    const availability = catalog?.providers.find(entry => entry.id === providerId)?.availability
    const fromCatalog = availability === 'ready' ? true : availability === 'not-installed' ? false : null
    if (providerId === 'dsh') return fromCatalog
    // 落盘的上次检测可能已经过时，不能盖过这次对话目录里明确的安装结果。
    return scan?.cachedAt ? fromCatalog ?? installed(providerId) : installed(providerId) ?? fromCatalog
  }
  return [
    { providerId: 'codex', installed: cli('codex'), desktopInstalled: desktopSupported ? installed('codex-desktop') : null },
    { providerId: 'claude', installed: cli('claude'), desktopInstalled: desktopSupported ? installed('claude-desktop') : null },
    { providerId: 'dsh', installed: cli('dsh'), desktopInstalled: null },
  ]
}

type DetectedSource = AgentSourceId | 'deepseek' | null

function providerSource(provider: ActiveProviderId, facts: AgentToolFacts): DetectedSource {
  const config = facts.config?.providers[provider]
  if (!config || config.configReadFailed || facts.config?.ownershipPending) return null
  // 两端共用的实际配置优先于旧的官方账号偏好。自带的 DeepSeek 密钥不能当成自填中转密钥。
  if (provider === 'codex' && resolveToolKeySource(config, provider) === 'deepseek') return 'deepseek'
  // 已选中的来源不能再点。Grok 主配置确实坏了时，允许重新选同一来源来修复。
  if (provider === 'grok' && config.configBroken) return null
  if (provider === 'codex') {
    // 终端登录可能只换了 auth.json，外部改配置也不会更新上次选择。误选官方会挡住客户再次切回。
    const source = resolveToolKeySource(config, provider)
    if (source === 'official') {
      // 自动配置只核对当前站。这里跟切回官方时一样，也要认出换站前留下的地址。
      const stillOnRelay = config.actualBaseUrl && relaySites.some(site => relaySiteEndpointIdForBaseUrl(site.id, provider, config.actualBaseUrl) !== null)
      return stillOnRelay ? null : source
    }
    if (source === 'changed' || source === 'deepseek' || configRepairIssue(config)) return null
  } else if (facts.officialProviders.includes(provider)) return 'official'
  if (!config.hasApiKey || !config.matchesRelay) return null
  if (config.configurationOwnership === 'manual') return 'customer-own-credential'
  return config.configurationOwnership === 'account' || config.configurationAccountMatched === true ? 'account' : null
}

export function currentSource(id: AgentToolId, facts: AgentToolFacts): DetectedSource {
  const { target } = agentTools[id]
  switch (target.kind) {
    case 'cli': return providerSource(target.provider, facts)
    // 命令行和桌面端读同一份配置。
    case 'codex-desktop': return providerSource('codex', facts)
    case 'external': {
      const status = facts.externals?.find(({ tool }) => tool === target.tool)
      if (status?.officialAccount) return 'official'
      return status?.configured ? 'account' : null
    }
    case 'antigravity':
      if (facts.antigravity?.official) return 'official'
      return facts.antigravity?.configured ? 'account' : null
    case 'deepseek': return 'account'
    case 'deepseek-desktop': return null
  }
}

/** 这个工具的配置归哪一家命令行工具管；不归它们管的是 null。 */
export function configProvider(id: AgentToolId): ActiveProviderId | null {
  const { target } = agentTools[id]
  return target.kind === 'cli' ? target.provider : target.kind === 'codex-desktop' ? 'codex' : null
}

/** 来源不明仍然只给提示。只有本机的托管记录与实际配置一致，才能给出换号操作。 */
export function usesAnotherAccount(id: AgentToolId, facts: AgentToolFacts): boolean {
  if (currentSource(id, facts) !== null) return false
  const provider = configProvider(id)
  if (provider) {
    const config = facts.config?.providers[provider]
    return config?.usesAnotherAccount === true && !facts.config?.ownershipPending
      && !config.configReadFailed && !configRepairIssue(config) && config.configurationOwnership === 'unknown'
      && !config.configurationAccountMatched && !config.codexDeepSeek
  }
  const { target } = agentTools[id]
  if (target.kind === 'antigravity') return facts.antigravity?.usesAnotherAccount === true
  if (target.kind !== 'external') return false
  const status = facts.externals?.find(entry => entry.tool === target.tool)
  return status?.usesAnotherAccount === true && !status.cachedAt && !status.configurationError && !status.detectionError
}

export function mayUseAnotherAccount(id: AgentToolId, facts: Pick<AgentToolFacts, 'config'>): boolean {
  const provider = configProvider(id)
  const config = provider ? facts.config?.providers[provider] : undefined
  return config !== undefined && config.hasApiKey && config.matchesRelay
    && config.configurationOwnership === 'unknown' && config.configurationAccountMatched !== true
}

export function installDirectory(id: AgentToolId, facts: AgentToolFacts): string | null {
  const { target } = agentTools[id]
  if (target.kind === 'cli') return facts.system?.clis[target.provider]?.installDirectory ?? null
  if (target.kind === 'codex-desktop') return facts.system?.desktopApps.codex.installDirectory ?? null
  if (target.kind === 'external') return facts.externals?.find(({ tool }) => tool === target.tool)?.installDirectory ?? null
  return null
}

/** 用户文件夹换成代号，界面看不到登录名。微软商店装的应用不给看：那个文件夹客户打不开。 */
export function describeLocation(directory: string, homeDirectory: string, platform: NodeJS.Platform): string | null {
  if (/[\\/]WindowsApps([\\/]|$)/i.test(directory)) return null
  return redactHomeDirectory(directory, homeDirectory, platform).replace(/^(?:%USERPROFILE%|~)/, '用户文件夹')
}

function canUninstall(id: AgentToolId, facts: AgentToolFacts): boolean {
  const { target } = agentTools[id]
  if (target.kind === 'cli') return facts.system?.clis[target.provider]?.uninstall.available === true
  if (target.kind === 'codex-desktop') return facts.system?.desktopApps.codex.uninstall?.available === true
  if (target.kind === 'deepseek-desktop') return facts.deepSeekDesktopUninstallSupported === true
  return false
}

function canReinstall(id: AgentToolId, facts: AgentToolFacts): boolean {
  const { target } = agentTools[id]
  if (target.kind !== 'cli') return false
  const status = facts.system?.clis[target.provider]
  return !!status && installedByXingmang(status)
}

function describeTool(
  detected: AgentToolStatus, operation: AgentToolProgress | AgentToolFailure | undefined, preparing: ToolInstallPreparation | undefined, interrupted: boolean,
): AgentToolStatus {
  if (operation && operation.kind !== 'failed') return operation
  // 首页又要装它了，上次没装成的那句就不提了。
  if (preparing) return preparing === 'checking' ? checking : { kind: 'not-installed', needsAuthorization: true }
  if (operation) return detected.kind === 'installed' ? { ...operation, installed: true } : operation
  return detected.kind === 'not-installed' && interrupted ? { kind: 'not-installed', interrupted: true } : detected
}

function toolSnapshot(id: AgentToolId, facts: AgentToolFacts, options: AgentToolViewOptions): AgentToolSnapshot {
  const { sources, target } = agentTools[id]
  const detected = detectedStatus(id, facts)
  const operation = options.operations.get(id)
  const preparing = detected.kind === 'not-installed' ? options.preparing?.get(id) : undefined
  const status = describeTool(detected, operation, preparing, options.interrupted?.has(id) === true)
  const installed = status.kind === 'installed'
  const cli = target.kind === 'cli' ? facts.system?.clis[target.provider] : undefined
  // 安装失败后「重试」也可能先卸载。确认要用刚检测到的目标，不能沿用上次点过的那份。
  const updateRequiresUninstall = (installed || (status.kind === 'failed' && status.task === 'update'))
    && detected.kind === 'installed' && detected.updateVersion && target.kind === 'cli' && cli && replacesNativeInstall(target.provider, cli)
  const directory = installed || updateRequiresUninstall ? installDirectory(id, facts) : null
  const locationLabel = directory ? describeLocation(directory, options.homeDirectory, options.platform) : null
  const uninstall = installed || updateRequiresUninstall ? cli?.uninstall : undefined
  const provider = configProvider(id)
  const source = installed ? currentSource(id, facts) : null
  const configIssue = installed && provider ? configRepairIssue(facts.config?.providers[provider]) : undefined
  return {
    id,
    status,
    ...(id === 'deepseek-desktop' && facts.deepSeekDesktop?.supported === false ? { desktopUnsupported: true } : {}),
    sources,
    source: source === 'deepseek' ? null : source,
    ...(source === 'deepseek' ? { codexDeepSeek: true } : {}),
    ...(installed && usesAnotherAccount(id, facts) ? { usesAnotherAccount: true } : {}),
    needsRestart: installed && options.needsRestart.has(id),
    ...(configIssue ? { configIssue } : {}),
    modelId: provider && !configIssue && source === 'account' ? facts.config?.providers[provider]?.model || null : null,
    locationLabel,
    canOpenLocation: locationLabel !== null,
    canReinstall: installed && canReinstall(id, facts),
    canUninstall: installed && canUninstall(id, facts),
    ...(updateRequiresUninstall && { updateRequiresUninstall: true }),
    ...(uninstall?.available && uninstall.targetId ? { uninstallTargetId: uninstall.targetId } : {}),
    ...(uninstall?.available && uninstall.external !== undefined ? { uninstallExternal: uninstall.external } : {}),
  }
}

export function buildAgentsSnapshot(facts: AgentToolFacts, options: AgentToolViewOptions): AgentsSnapshot {
  // 这台电脑、这个系统上用不了的不列出来。
  const available = AGENT_TOOL_IDS.filter((id) => {
    const { target } = agentTools[id]
    if (target.kind === 'antigravity') return facts.antigravity?.supported !== false
    if (target.kind === 'external' || target.kind === 'codex-desktop') return options.platform !== 'linux'
    return true
  })
  return {
    accountLabel: options.accountLabel,
    tools: available.map((id) => toolSnapshot(id, facts, options)),
    ...(facts.imageSkillAccount ? { imageSkillAccount: facts.imageSkillAccount } : {}),
  }
}
