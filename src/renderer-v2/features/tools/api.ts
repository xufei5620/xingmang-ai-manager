import {
  providerIds,
  type AccountSourceTarget,
  type ActiveExternalToolId,
  type AntigravitySourceTarget,
  type AntigravityTarget,
  type AppConfigSummary,
  type ChooseWorkspaceOptions,
  type ClaudeCommandConfirmationChoice,
  type CliModelHints,
  type CliUninstallOptions,
  type CodexDesktopLaunchMode,
  type DesktopAppUpdateRequest,
  type ExternalClientStatus,
  type ExternalToolId,
  type InstallCancelResult,
  type ProviderConfigSummary,
  type ProviderId,
  type ToolModelCheck,
  type XingmangApi,
} from '../../../../electron/ipc-contract'
import { providerFor, type ToolboxSnapshot, type ToolId } from './model'
import { readAllAccountKeys } from './key-selection'
import { autoConnectExternalClient, describeExternalAutoConnect, type ExternalAutoConnectTrigger } from './external-client-auto-connect'
import { errorMessage } from '../../business-common'
import { createTtlCache } from './ttl-cache'
import { weekSpendFor } from './week-spend'
import { withoutRetiredSessions, type CliLaunchChoice } from './recent-workspaces'
import { usageCalendarDate, usageDateRange } from '../../../../electron/usage-date-range'
import { accountScope } from '../../account-context'
import type { ActiveProviderId } from '../../../../electron/catalog'
import { deepSeekPlatformApiKeysUrl, type DeepSeekCodexModel } from '../../../../electron/deepseek-platform'

/** 工具页一次读取里互相独立的三块。 */
export type ToolboxPartition = 'system' | 'config' | 'platform'

export interface ToolboxPartitionFailure {
  partition: ToolboxPartition
  message: string
}

export interface ToolboxReadResult {
  /**
   * system 或 platform 读失败时为 null。这两块是工具列表本身，
   * 缺了没有东西可渲染；config 只决定每一行的连接状态，
   * 所以它失败时降级而不连坐整页。
   */
  snapshot: ToolboxSnapshot | null
  failures: ToolboxPartitionFailure[]
}

/**
 * 把重读到的配置并回快照，system / platform 两块原样保留——它们是首屏那遍扫描
 * 刚探完的，不该因为写了一次 Key 就作废。没有快照时保持 null（还没有东西可并）。
 */
export function withToolboxConfig(snapshot: ToolboxSnapshot | null, config: AppConfigSummary): ToolboxSnapshot | null {
  return snapshot ? { ...snapshot, config } : null
}

/** 只重读配置这一块时的结果：读成功给配置，读失败给一条分区错误。 */
export interface ToolboxConfigReadResult {
  config: AppConfigSummary | null
  failure: ToolboxPartitionFailure | null
}

/**
 * 换上新的 config 分区错误：同一时刻 config 只可能有一条，所以先把旧的那条摘掉，
 * 再按需要补上。读成功时传 null，等于把上一次的失败清掉。
 */
export function withConfigFailure(
  failures: readonly ToolboxPartitionFailure[],
  failure: ToolboxPartitionFailure | null,
): ToolboxPartitionFailure[] {
  const rest = failures.filter((entry) => entry.partition !== 'config')
  return failure ? [...rest, failure] : rest
}

/**
 * 配置读不出来时的占位表。每个工具都落到「未配置」，让工具列表、
 * 安装和卸载照常可用；真正的原因由分区错误单独告诉用户，不靠这张表去表达。
 * 形状和主进程回来的配置一样按 providerIds 全集铺（含已下线的 Gemini）：
 * 它只是替代那份数据，界面读哪几项照旧由工具注册表决定。
 */
function placeholderConfig(): AppConfigSummary {
  const providers = {} as Record<ProviderId, ProviderConfigSummary>
  for (const provider of providerIds) {
    providers[provider] = {
      baseUrl: '', actualBaseUrl: '', exists: false, hasApiKey: false, matchesRelay: false,
      apiKeyPreview: null, model: '', dataDirectory: '', dataDirectoryExists: false,
      files: [], updatedAt: null,
    }
  }
  return { workspace: '', providers }
}

/**
 * 最近记录的缓存有效期。首页是切来切去最频繁的一页，离开就卸载、回来又读一遍，
 * 而主进程那一侧要把三家 CLI 的会话目录整个走一遍才能给出这份列表。一分钟内
 * 复用上一次的结果，真正变了的时刻（装卸工具、打开工具、换账号、主动重新检测）
 * 都有对应的作废点，不靠把时间调短来兜底。
 */
export const recentSessionsTtlMs = 60_000

/**
 * 首页余额卡上「本月已用 / 约还能用 N 天」的缓存有效期。首页离开就卸载，以前每回来
 * 一次就对账号后端发两次用量查询（本月、最近 7 天），那一栏也先空着等网络。一分钟内
 * 直接复用；过了一分钟先摆上一次的数，后台再查。换账号时整份作废（见 App 的 scope）。
 */
export const balanceUsageTtlMs = 60_000

export interface BalanceUsage {
  monthQuota: number
  weekQuota: number
}

/** 用量缓存里记着是哪个账号查的：换账号那一帧不能把上一个账号的数摆出来。 */
interface OwnedBalanceUsage {
  scope: string
  usage: BalanceUsage
}

async function loadBalanceUsage(bridge: XingmangApi): Promise<OwnedBalanceUsage> {
  const check = await weekSpendFor(bridge).afterLogin('totals')
  const now = new Date()
  const session = await bridge.getAccountSession()
  const scope = accountScope(session)
  check(scope)
  if (!session.authenticated || !session.account) throw new Error('请先登录')
  const calendar = session.siteId === 'solov-api' || session.realmId === 'api-account'
  const dates = usageDateRange({}, now)
  const monthDate = `${usageCalendarDate(now, dates.timezone).slice(0, 7)}-01`
  const endTimestamp = Math.floor(now.getTime() / 1000)
  const monthStart = Math.floor(new Date(now.getFullYear(), now.getMonth(), 1).getTime() / 1000)
  // 只用合计：星芒账号只查合计那一个接口，不再陪着查一页明细。
  const [month, week] = await Promise.all([
    bridge.getAccountUsage(calendar ? { ...dates, startDate: monthDate, page: 1, pageSize: 1 }
      : { type: 2, statsOnly: true, startTimestamp: monthStart, endTimestamp }),
    bridge.getAccountUsage(calendar ? { ...dates, page: 1, pageSize: 1 }
      : { type: 2, statsOnly: true, startTimestamp: endTimestamp - 7 * 86400, endTimestamp }),
  ])
  check(scope)
  return { scope, usage: { monthQuota: month.stats.quota, weekQuota: week.stats.quota } }
}

export function createToolsApi(bridge: XingmangApi) {
  const recentSessions = createTtlCache({
    ttlMs: recentSessionsTtlMs,
    load: () => bridge.listProviderSessions({ page: 1, pageSize: 60 }).then(withoutRetiredSessions),
  })
  const usageCache = createTtlCache({ ttlMs: balanceUsageTtlMs, load: () => loadBalanceUsage(bridge) })
  const weekSpend = weekSpendFor(bridge)
  return {
    /**
     * 三块分开结算（对照 legacy 的 runCoordinatedScan）。一份损坏的
     * CLI 配置文件曾经能让整个工具页空白，用户连重新配置的入口都找不到。
     * `acceptCached` 只给开机首屏：主进程可以先回上次落盘的检测结果
     * （`system.cachedAt` 有值），调用方要接着再读一次真的。
     */
    async read(force = false, acceptCached = false, recheckRoutes = false): Promise<ToolboxReadResult> {
      const [system, config, platform] = await Promise.allSettled([
        acceptCached ? bridge.scanSystem(force, { acceptCached: true }) : recheckRoutes ? bridge.scanSystem(force, { recheckRoutes: true }) : bridge.scanSystem(force),
        bridge.getConfig(), bridge.getPlatformCapabilities(),
      ])
      const failures: ToolboxPartitionFailure[] = []
      if (system.status === 'rejected') failures.push({ partition: 'system', message: errorMessage(system.reason, '工具检测未完成，请重试。') })
      if (config.status === 'rejected') failures.push({ partition: 'config', message: errorMessage(config.reason, '工具配置获取失败，请重试。') })
      if (platform.status === 'rejected') failures.push({ partition: 'platform', message: errorMessage(platform.reason, '当前系统支持的操作获取失败，请重试。') })
      if (system.status !== 'fulfilled' || platform.status !== 'fulfilled') return { snapshot: null, failures }
      return {
        snapshot: {
          system: system.value,
          config: config.status === 'fulfilled' ? config.value : placeholderConfig(),
          platform: platform.value,
        },
        failures,
      }
    },
    /**
     * 只重读配置这一块，不碰 scanSystem。账号 Key 刚写完时界面要更新的只有
     * 配置状态，已装/版本/桌面端几秒前刚探完，没必要再起一轮探测子进程，
     * 也没必要把主进程里的 npm 版本与网络位置缓存清掉重来（开机那十秒最贵的
     * 就是这一遍）。失败不抛：config 分区本来就按降级处理，见 read 的注释。
     */
    async readConfigPartition(): Promise<ToolboxConfigReadResult> {
      try {
        return { config: await bridge.getConfig(), failure: null }
      } catch (cause) {
        return { config: null, failure: { partition: 'config', message: errorMessage(cause, '工具配置获取失败，请重试。') } }
      }
    },
    readExternal: (force = false) => bridge.scanExternalClients(force),
    // 只要上次落盘的那份，主进程不起盘点；本次启动已经真检测过、或没有旧结果时是空列表（已知13）。
    readCachedExternal: () => bridge.scanExternalClients(false, { cachedOnly: true }),
    inspectClient: async (only: ActiveExternalToolId): Promise<ExternalClientStatus | null> => (await bridge.scanExternalClients(true, { only })).find(status => status.tool === only) ?? null,
    installExternal: (id: ExternalToolId) => bridge.installExternalClient(id),
    // Mac 上首页「可更新到 v…」那一下：换掉装着的那一份（closeRunning = 客户点过「关掉并更新」）。
    updateMacDesktopApp: async (id: 'codexDesktop' | ExternalToolId, request: DesktopAppUpdateRequest) => {
      if (id !== 'codexDesktop') return { kind: 'external' as const, status: await bridge.installExternalClient(id, request) }
      const result = await bridge.installCodexDesktop(request)
      recentSessions.invalidate()
      return { kind: 'codexDesktop' as const, result }
    },
    /** 更新前现看一眼它开没开着：首页那份「运行中」可能是几分钟前的。 */
    readMacDesktopRunning: async (id: 'codexDesktop' | ExternalToolId) => id === 'codexDesktop'
      ? (await bridge.getCodexDesktopStatus()).running
      : (await bridge.scanExternalClients(true)).find((status) => status.tool === id)?.running ?? false,
    /** Mac 拦住了更新时「去打开」：系统设置里「App 管理」那一页，地址在主进程。 */
    openAppManagementSettings: () => bridge.openAppManagementSettings(),
    cancelExternalInstall: (id: ExternalToolId): Promise<InstallCancelResult> => bridge.cancelExternalClientInstall(id),
    launchExternal: (id: ExternalToolId) => bridge.launchExternalClient(id),
    switchExternalSource: (id: ExternalToolId, target: AccountSourceTarget) => bridge.switchExternalClientSource(id, target),
    /** 装好或登录以后替从没配置过的客户端自动连一次（决定单 D7）。连没连都只记进运行日志，界面上说不说由调用方定。 */
    autoConnectExternal: async (status: ExternalClientStatus, trigger: ExternalAutoConnectTrigger, stillCurrent: () => boolean) => {
      const outcome = await autoConnectExternalClient(bridge, status, stillCurrent)
      const line = describeExternalAutoConnect(status.tool, trigger, outcome)
      void bridge.reportRendererError({ message: line.message, context: 'external-client-auto-connect', level: line.level }).catch(() => undefined)
      return outcome
    },
    // version 省略时由主进程按已验证版本名单与设置决定装哪个版本(N1);
    // 只有「回到推荐版本」会点名版本。
    install: async (id: ToolId, version?: string, replaceNativeClaude = false) => {
      const result = await (id === 'codexDesktop' ? bridge.installCodexDesktop() : replaceNativeClaude ? bridge.installCli(id, version, true) : bridge.installCli(id, version))
      recentSessions.invalidate()
      return result
    },
    cancelInstall: (id: ToolId): Promise<InstallCancelResult> => id === 'codexDesktop'
      ? bridge.cancelCodexDesktopInstall()
      : bridge.cancelCliInstall(id),
    // options 只有「改用星芒安装」会带（reinstall），见 CliUninstallOptions。
    uninstall: async (id: ToolId, options?: CliUninstallOptions) => {
      const result = await (id === 'codexDesktop' ? bridge.uninstallCodexDesktop() : bridge.uninstallCli(id, options))
      recentSessions.invalidate()
      return result
    },
    /** 卸载框里的「一键清理」（已知48）：只说是哪个工具，删哪几个文件由主进程按那次卸载记下的定。 */
    cleanUninstallLeftovers: (id: ActiveProviderId) => bridge.cleanUninstallLeftovers(id),
    /** 只有 Codex 桌面端有这一步，见错误框里的「重置 Codex」。 */
    resetCodexDesktop: () => bridge.resetCodexDesktop(),
    checkUpdate: (id: ToolId) => id === 'codexDesktop' ? bridge.checkCodexDesktopUpdate() : bridge.checkCliUpdate(id),
    // mode 是两套互不相干的取值:codexDesktop 认 'open' | 'restart',各家 CLI 认
    // 'new' | 'resumeLast'(#292)。各自只取自己认得的那一个,另一套的值落回本侧
    // 默认,也就是旧行为。以前这里的 CLI 分支根本没把 mode 传下去,首页和记录页
    // 都发不出「接着上次对话」。
    // 带 resumeSessionId 的是 Codex 按记录 id 接着聊，其余情况与原来一样。
    launch: async (id: ToolId, workspace: string, mode: CodexDesktopLaunchMode | CliLaunchChoice = 'open') => {
      const result = await (id === 'codexDesktop'
        ? bridge.launchCodexDesktop(mode === 'restart' ? 'restart' : 'open')
        : typeof mode === 'object' ? bridge.launchCli(id, workspace, 'resumeLast', mode.resumeSessionId)
          : mode === 'resumeLast' ? bridge.launchCli(id, workspace, 'resumeLast') : bridge.launchCli(id, workspace))
      // 打开工具就是在开一条新对话（或接上一条），首页那份「最近」立刻就旧了。
      recentSessions.invalidate()
      return result
    },
    prepareRuntime: (runtime: 'node' | 'python') => runtime === 'node' ? bridge.installNodeRuntime() : bridge.installPythonRuntime(),
    // 客户确认过要换：电脑上的 Node.js 够装工具、却认不了公司证书时照样装新版（第十八批 4）。
    replaceNode: () => bridge.installNodeRuntime({ reason: 'certificate' }),
    installGit: () => bridge.installGitRuntime(),
    // 带上 askIfWorking：「创作」里还有对话在回复、视频在合成、画布在出图时，主进程先问一句再重启（D10 那一问）。
    restartWindows: () => bridge.restartWindows({ askIfWorking: true }),
    // Antigravity 命令行和桌面端：渲染层只说装哪个、开哪个，密钥由主进程现签现写，不经过这里（I3）。
    inspectAntigravity: () => bridge.inspectAntigravity(),
    installAntigravity: (target: AntigravityTarget) => bridge.installAntigravity(target),
    openAntigravityDesktop: () => bridge.openAntigravityDesktop(),
    openAntigravityCli: (workspace: string) => bridge.openAntigravityCli(workspace),
    switchAntigravitySource: (target: AntigravitySourceTarget) => bridge.switchAntigravitySource(target),
    chooseWorkspace: (options?: ChooseWorkspaceOptions) => options === undefined ? bridge.chooseWorkspace() : bridge.chooseWorkspace(options),
    // 首页「最近」卡只显示 3 条,但同一份记录还要推出每个工具最近用过的目录(N7),
    // 一页 3 条不够铺开几个工具。主进程本来就把全部会话读出来再切片,页大一点不多花钱。
    recent: () => recentSessions.read(),
    /** 让首页那份「最近」立刻作废：用户主动重新检测、切换账号时调。 */
    invalidateRecent: () => recentSessions.invalidate(),
    // 卡片「…」里「接着之前的对话」那个窗口：只读这一个工具的，每次打开现读、不走缓存。用得少的工具
    // 挤不进首页那 60 条，也照样列得出来；100 是主进程一页的上限。
    toolSessions: (provider: ProviderId) => bridge.listProviderSessions({ provider, page: 1, pageSize: 100 }).then(withoutRetiredSessions),
    readConfig: () => bridge.getConfig(),
    readKeys: () => readAllAccountKeys((query) => bridge.getAccountKeys(query)),
    readUsableGroups: () => bridge.getAccountUsableGroups(),
    readKeyOptions: (tool: ToolId) => bridge.getAccountKeyOptions(providerFor(tool)),
    keyModels: (id: number) => bridge.listAccountKeyModels(id),
    configuredModels: (tool: ToolId) => bridge.listConfiguredModels(providerFor(tool)),
    manualModels: (key: string) => bridge.listModels(key),
    reveal: (tool: ToolId) => bridge.revealApiKey(providerFor(tool)),
    // 只打开工具自己的配置目录，不打开里面任何文件；Codex 桌面端与 Codex CLI
    // 共用一份配置，所以两行打开的是同一个文件夹。
    openConfigDirectory: (tool: ToolId) => bridge.openProviderConfigDirectory(providerFor(tool)),
    // 只传会话 id：工作目录由主进程从记录里取并校验，渲染层不传任意路径。
    openSessionDirectory: (sessionId: string) => bridge.openProviderSessionDirectory(sessionId),
    /** 首页「画图技能为旧版本」那句的「更新」：不带参数，换哪几份由主进程照随包的文件定。 */
    updateImageSkill: () => bridge.updateImageSkill(),
    saveManual: (input: Parameters<XingmangApi['saveConfig']>[0]) => bridge.saveConfig(input),
    saveAccountKey: (input: Parameters<XingmangApi['saveConfigWithAccountKey']>[0]) => bridge.saveConfigWithAccountKey(input),
    // Codex 的「DeepSeek 开放平台」来源。验证由主进程替客户问 DeepSeek 一次（列型号，不扣钱）；保存时主进程还会再问
    // 一次再写。密钥空着 = 沿用 Codex 里现在那把 DeepSeek 密钥（明文不回渲染层）。
    checkDeepSeekKey: (apiKey: string) => bridge.checkCodexDeepSeekKey(apiKey),
    saveDeepSeek: (input: { apiKey: string; model: DeepSeekCodexModel; mode: 'merge' | 'reset' }) => bridge.saveConfig({ provider: 'codex', source: 'deepseek', ...input }),
    // 只开 DeepSeek 开放平台创建密钥那一页，地址写死；主进程的外链白名单全等匹配同一条（I12）。
    openDeepSeekKeys: () => bridge.openExternal(deepSeekPlatformApiKeysUrl),
    // repair = 首页「立即修复」：读不了的那份重建，读得懂的那份只改账号几处（主进程 NativeConfigWriteMode）。
    configureManaged: (tool: ToolId, model?: string, mode: 'merge' | 'reset' | 'repair' = 'merge') => bridge.configureManagedCliKeys({
      providers: [providerFor(tool)], preferredModels: model ? { [providerFor(tool)]: model } : {}, mode, intent: 'explicit',
    }),
    official: (tool: ToolId, mode: 'merge' | 'reset' | 'repair' = 'merge') => bridge.switchToOfficialAccount(providerFor(tool), mode),
    // 切回官方后那一问「要不要让官方 Claude Code 先问再执行？」的回答；改不改、改之前备份都在主进程。
    answerCommandConfirmation: (choice: ClaudeCommandConfirmationChoice) => bridge.answerClaudeCommandConfirmation(choice),
    // 首页的一键切换：备份、写入、自检、失败回滚都在主进程一次做完。
    switchSource: (tool: ToolId, target: AccountSourceTarget) => bridge.switchAccountSource(providerFor(tool), target),
    // 提醒设置指向旧位置时的「立即修复」：备份、只改那几行、再查一遍都在主进程。
    repairHooks: (tool: ToolId) => bridge.repairCliHooks(providerFor(tool)),
    /** 打开前的模型核对（第十二批候选 5）。核对本身出错也绝不挡住打开，一律当没核。 */
    async checkModels(tool: ToolId): Promise<ToolModelCheck> {
      try { return await bridge.checkToolModels(providerFor(tool)) }
      catch { return { status: 'skipped' } }
    },
    /** 服务状态文件里的型号表，配置窗口挑默认型号用（#1154 附录）。读不到一律当没有，用程序自带的那份。 */
    async cliModelHints(): Promise<CliModelHints | null> {
      try { return await bridge.getCliModelHints() }
      catch { return null }
    },
    getLocale: () => bridge.inspectCodexDesktopLocale(),
    setLocale: (locale: 'zh-CN' | 'system' = 'zh-CN') => bridge.setCodexDesktopLocale(locale),
    getPermissions: () => bridge.inspectCodexWorkspacePermissions(),
    trustWorkspace: () => bridge.trustCodexWorkspace(),
    officialUsage: () => bridge.refreshOfficialChatGptUsage(),
    /**
     * 当前账号本月与最近 7 天的用量。一分钟内复用上一次的结果；scope 传了而缓存
     * 不是这个账号查的（换账号那一瞬间），作废后重查。重查回来还不是这个账号的就报错，
     * 不把别的账号的用量交给它：侧栏账号卡会把拿到的数记在 scope 名下（F8-6）。
     */
    async balanceUsage(scope?: string): Promise<BalanceUsage> {
      const owned = await usageCache.read()
      if (scope === undefined || owned.scope === scope) return owned.usage
      usageCache.invalidate()
      const reread = await usageCache.read()
      if (reread.scope !== scope) throw new Error('账号刚刚切换，请重试')
      return reread.usage
    },
    /** 上一次查到的用量，过期了也给；不是 scope 这个账号的就当没有。 */
    peekBalanceUsage(scope: string): BalanceUsage | null {
      const owned = usageCache.peek()
      return owned && owned.scope === scope ? owned.usage : null
    },
    /** 让用量缓存立刻作废：换账号、首页点余额刷新时调。近 7 天的小柱子跟着一起作废（过完的那几天另记着，不会重查）。 */
    dashboard: weekSpend,
    invalidateBalanceUsage: () => { usageCache.invalidate(); weekSpend.invalidate() },
    /** 首页余额卡「近 7 天花费」每天一根柱子（只给能按时段查看板的账号用）。 */
    weekSpend: (scope?: string) => weekSpend.read(scope),
    peekWeekSpend: (scope: string) => weekSpend.peek(scope),
  }
}

export type ToolsApi = ReturnType<typeof createToolsApi>
