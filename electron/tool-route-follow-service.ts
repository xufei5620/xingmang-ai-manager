// 换线路时定点改写命令行工具配置的那一段（#1070 第 3 步，从 system-service.ts 的 createSystemService 原样搬来）：
// 两站都只接手本账号已确认的配置。改不动的稍后再试，改完一分钟回头看有没有被
// 别的程序改回去，要重开才生效的给首页一条提示（半小时内有效）。
//
// 各簇共用的那份在 system-service-context.ts；哪些工具开着、撤掉外部客户端那边的定时由 createSystemService 传进来
// （ToolRouteFollowServiceDependencies）。这里只 import system-service.ts 的类型。
import { createHash } from 'node:crypto'
import type { AppSettings } from './app-settings'
import { activeProviderIds, type ProviderId } from './catalog'
import {
  applyProviderRouteFollow,
  type NativeConfigInspection,
  type NativeConfigSummary,
  planProviderRouteFollow,
} from './config-files'
import {
  type RelayEndpointId,
  relayProviderBaseUrlEquals,
  relaySiteEndpointIdForBaseUrl,
  relaySiteExactEndpointIdForBaseUrl,
  relaySiteProviderBaseUrlVariants,
} from './relay-sites'
import {
  emptyRunningToolsReport,
  type RunningToolsReport,
  type ToolRouteRestartHint,
  toolRouteRestartNeeds,
} from './running-tools'
import type { ToolRouteAccountHooks, ToolRouteFollowReport, ToolRouteFollowRequest } from './system-service'
import type { ServiceContext } from './system-service-context'
import { toolConfigIdentity } from './tool-config-ownership'
import {
  recordToolRouteRevert,
  type ToolRouteFollowRecord,
  toolRouteHintDue,
  toolRouteRetryAllowed,
  toolRouteRetryDelayMs,
} from './tool-route-follow-state'
import { followXingmangAiSkillRoute } from './xingmang-ai-skill'
import { beginToolRouteRecovery } from './tool-route-recovery'

/** 两站只处理已知的本账号配置，密钥相同不能替代客户的管理授权。 */
export function supportsAccountRoute(config: Pick<NativeConfigInspection, 'hasApiKey' | 'matchesRelay' | 'codexAuthMode' | 'configurationConflict' | 'configBroken'>): boolean {
  return config.hasApiKey && config.matchesRelay && config.codexAuthMode !== 'chatgpt'
    && !config.configurationConflict && !config.configBroken
}

/** 线路跟随要用、但归别处管的几样，由 createSystemService 传进来。 */
export interface ToolRouteFollowServiceDependencies {
  /** 哪些工具正开着（首页检测那边），决定改完要不要提示重开。 */
  inspectRunningTools: (providers: readonly ProviderId[]) => Promise<RunningToolsReport>
  /** 星芒退出时连外部客户端那边等着回头看的定时一起撤掉。 */
  cancelPendingExternalRouteRecheck: () => void
  /** 已持有配置锁，不能经公开的 saveConfig 再入队。 */
  mergeToolRouteLocked: (provider: ProviderId, before: NativeConfigInspection, assertCurrent: () => void) => Promise<void>
  /** Codex 的配置换到了新线路：它 `.env` 里放行的地址也要跟着换（codex-relay-dotenv.ts）。自己排队，不等它。 */
  codexRouteRewritten: () => void
}

export function createToolRouteFollowService(context: ServiceContext, dependencies: ToolRouteFollowServiceDependencies) {
  const {
    store, serviceOptions, platform, providerRoots, runtimeLog, configOwnership, toolRouteFollow,
    serializeConfigWrite, relayRouting, activeRelaySite, inspectNativeProviderConfig, credentialFailureReason,
    toolLaunchedAt, toolRouteRestartPending, toolRouteNow, scheduleToolRouteTimer, untouchedSince,
  } = context
  const {
    inspectRunningTools,
    cancelPendingExternalRouteRecheck,
  } = dependencies

  // 两站都按当前已生效的工具线路跟随，在配置写队列里核实会话和归属。
  let disposed = false
  let routeEpoch = 0
  let payloadNotice: { identity: string; at: number } | undefined
  const payloadNoticeIntervalMs = 60_000
  const pendingVerification = new Set<ProviderId>()
  // 旧版「就用现在这份」只记在窗口里，开机跟线可能比它先到。磁盘上的回退指纹
  // 不能证明客户同意托管。只回看本次登录中主进程亲自写成并核对过的那一对配置。
  const targetedWrites = new Map<ProviderId, { session: string; before: string; after: string }>()
  let toolRouteAccount: ToolRouteAccountHooks | null = null
  let toolRouteRestartHint: ToolRouteRestartHint | null = null
  let toolRouteRestartHintAt = 0
  const routeSession = () => JSON.stringify([activeRelaySite().id, serviceOptions.getExternalClientAccountId?.(), serviceOptions.getExternalClientSessionRevision?.()])
  let hintOwner: string | undefined
  let pendingOwner: string | undefined
  // 暂时性失败已经连着失败了几次；换线或重启从头算。
  const toolRouteFailures = new Map<ProviderId, number>()
  // 因为连不上换的线路、那一轮没改成要重试的几家，记着是哪个账号的（D21）：重试时（或之后哪一轮）改成了照样提示重开，
  // 不然配置已经换了、开着的 Codex / Grok 还走旧线路，客户却以为全好了。只认同一个账号；换线、重启从头算；改成了、
  // 不用改了就忘掉。别的工具那一轮成没成不碰这几家的记号。
  const toolRouteFaultPending = new Map<ProviderId, string>()
  let cancelToolRouteRetry: (() => void) | null = null
  let cancelToolRouteVerify: (() => void) | null = null
  // 提示只在出来以后半小时内给界面：窗口晚开、重载时还能看到，过了就是旧事。
  const toolRouteHintTtlMs = 30 * 60 * 1000
  // 改完一分钟回头看一眼有没有被别的程序改回去（cc-switch 这类会在几秒内改回）。
  const toolRouteVerifyDelayMs = 60 * 1000

  function toolRouteRewriteMode(): 'targeted' | 'merge' {
    return serviceOptions.getToolRouteRewriteMode?.() === 'merge' ? 'merge' : 'targeted'
  }

  async function writeToolRouteRecord(provider: ProviderId, update: (record: ToolRouteFollowRecord) => ToolRouteFollowRecord): Promise<void> {
    try {
      const state = toolRouteFollow.read()
      state.providers[provider] = update(state.providers[provider] ?? {})
      await toolRouteFollow.write(state)
    } catch (error) {
      runtimeLog?.log('warn', 'config', 'route.record-failed', '换线路的跟随记录没能写下，不影响工具使用', { provider, reason: credentialFailureReason(error) })
    }
  }

  type ToolRouteOutcome = 'rewritten' | 'on-target' | 'skipped' | 'retry'

  /** 配置里那把正是当前账号签给这个工具、本机缓存着的那把。读不到缓存、没接上账号就当不是。 */
  async function holdsAccountKey(provider: ProviderId, current: NativeConfigInspection): Promise<boolean> {
    if (!toolRouteAccount?.accountKeyMatches || !current.apiKey) return false
    try {
      return await toolRouteAccount.accountKeyMatches(provider, current.apiKey)
    } catch {
      return false
    }
  }

  /** 一个工具。已经在 serializeConfigWrite 里。 */
  async function followProviderToolRoute(provider: ProviderId, owner: string, request: ToolRouteFollowRequest, attempt: number): Promise<ToolRouteOutcome> {
    const mode = toolRouteRewriteMode()
    const current = () => !disposed && request.isCurrent?.() !== false && toolRouteRewriteMode() === mode
      && serviceOptions.getExternalClientAccountId?.() === owner && !store.read().officialProviders?.includes(provider)
    if (!current() || !activeProviderIds.some(id => id === provider)) return 'skipped'
    const site = activeRelaySite()
    const before = inspectNativeProviderConfig(provider)
    const record = toolRouteFollow.read().providers[provider] ?? {}
    if (record.managedElsewhere) return 'skipped'
    const ownership = configOwnership.read(provider, before, owner)
    if (!supportsAccountRoute(before)) return 'skipped'
    // 仅上一次定点写入、确切回到原配置才可重试。整份合并不接手外部改动。
    const lastWrite = targetedWrites.get(provider)
    const reverted = mode === 'targeted' && ownership === 'changed' && lastWrite?.session === routeSession()
      && lastWrite.before === record.revertIdentity && record.revertIdentity === toolConfigIdentity(before)
    if (!reverted && ownership !== 'account') return 'skipped'
    const templateRevision = configOwnership.templateRevision(provider, before)
    const target = site.providerBaseUrls[provider]
    let plan: ReturnType<typeof planProviderRouteFollow>
    try {
      plan = planProviderRouteFollow(provider, site.id, target, providerRoots)
    } catch (error) {
      runtimeLog?.log('warn', 'config', 'route.follow-failed', '工具配置这次没读成，稍后再换线路', { provider, kind: 'tool', reason: credentialFailureReason(error), attempt })
      return 'retry'
    }
    // 定点改写认不出这种写法，整份合并照样能改：地址已经核对过是本站的线路。
    const mergeable = mode === 'merge' && plan.status === 'unlocated' && plan.from !== undefined
    if (plan.status === 'unlocated' && !mergeable) {
      runtimeLog?.log('info', 'config', 'route.unlocated', '工具配置里找不到要改的那一处地址，这次不改', { provider })
    }
    if (reverted) {
      // 先核实上次托管的仍是同一套文件和同一把密钥。客户换过密钥后，
      // 旧文件即使刚好回到目标线路，也不能重新认领或计入外部改动次数。
      const source = configOwnership.routeOwnership(provider, before.files.map((file) => file.path))
      const prior = source.read()
      if (prior?.version !== 2 || prior.source !== 'account' || prior.owner !== owner || prior.pendingRoute !== undefined
        || prior.identity !== lastWrite.after || prior.legacyManualIdentity === record.revertIdentity
        || !relaySiteProviderBaseUrlVariants(site.id, provider).some(({ baseUrl }) =>
          prior.identity === toolConfigIdentity({ ...before, actualBaseUrl: baseUrl }))) return 'skipped'
      if (plan.status === 'on-target') {
        await source.replace(prior, { ...prior, identity: toolConfigIdentity(before) }, () => {
          if (!current() || !untouchedSince(provider, before)) throw new Error('工具配置已变化，请重新检测')
        })
        targetedWrites.delete(provider)
        return 'on-target'
      }
    }
    if (plan.status !== 'rewrite' && !mergeable) return plan.status === 'on-target' ? 'on-target' : 'skipped'
    // 目标恰好是客户要求保留的手填版本。两种模式都在备份、查型号之前停下，不能当成临时故障反复重试。
    if (configOwnership.read(provider, { ...before, actualBaseUrl: target }, owner) === 'manual') return 'skipped'
    const revision = serviceOptions.getExternalClientSessionRevision?.()
    const assertSession = () => {
      if (serviceOptions.getExternalClientAccountId?.() !== owner || serviceOptions.getExternalClientSessionRevision?.() !== revision) {
        throw new Error('账号已变化，请重新检测工具配置')
      }
    }
    const assertCurrent = () => {
      assertSession()
      if (!current()) throw new Error('当前连接线路已变化，请重新检测工具配置')
    }
    if (reverted) {
      // 再改一次；24 小时内第二次就停手，首页标「由其他工具管理」。
      const next = recordToolRouteRevert(record, toolRouteNow())
      await writeToolRouteRecord(provider, () => next)
      if (next.managedElsewhere) {
        runtimeLog?.log('warn', 'config', 'route.managed-elsewhere', '工具配置被别的软件改回过两次，不再自动换线路', { provider })
        return 'skipped'
      }
      runtimeLog?.log('warn', 'config', 'route.reverted', '工具配置换完线路又被改了回去，再换一次', { provider })
    }
    // 第一次定点改写之前整套备份一次，整份合并每次都备份。备份失败就留着原件，稍后重试。
    if (mode === 'merge' && !toolRouteAccount) return 'skipped'
    // 换账号、换密钥或换配置目录都要新备份。旧记录缺指纹时宁可多备份一次。
    const originalScope = createHash('sha256').update(JSON.stringify([
      owner, site.id, toolConfigIdentity({ ...before, actualBaseUrl: '' }),
    ])).digest('hex')
    let originalKept = record.originalKept === true && record.originalScope === originalScope
    if ((!originalKept || mode === 'merge') && toolRouteAccount) {
      try {
        await toolRouteAccount.backup(provider)
        originalKept = true
      } catch (error) {
        runtimeLog?.log('warn', 'config', 'route.original-backup-failed', '换线路前的备份没能完成，保留现有配置，稍后再试', { provider, reason: credentialFailureReason(error) })
        return 'retry'
      }
    }
    if (!current() || !untouchedSince(provider, before) || configOwnership.read(provider, before, owner) !== ownership) return 'skipped'
    if (mode === 'merge') {
      await dependencies.mergeToolRouteLocked(provider, before, assertCurrent)
      targetedWrites.delete(provider)
      await writeToolRouteRecord(provider, (entry) => ({ ...entry, revertIdentity: undefined, originalKept, originalScope }))
      runtimeLog?.log('info', 'config', 'route.followed', '工具配置已换到当前线路', {
        provider, kind: 'tool', mode, reason: request.reason, attempt, readback: true,
        from: !('from' in plan) || plan.from === undefined ? null : relaySiteEndpointIdForBaseUrl(site.id, provider, plan.from),
        to: relaySiteEndpointIdForBaseUrl(site.id, provider, target),
      })
      return 'rewritten'
    }
    if (plan.status !== 'rewrite') return 'skipped'
    const pending = await beginToolRouteRecovery({
      configOwnership, provider, providerRoots, owner, before, target, plan, assertCurrent,
      ...(reverted ? { revertIdentity: record.revertIdentity } : {}),
    })
    async function putOwnershipBack(): Promise<void> {
      await pending.restore().catch((error: unknown) => {
        runtimeLog?.log('warn', 'config', 'ownership.restore-failed', '换线路没成功，工具配置的来源记录也没能原样放回', { provider, reason: credentialFailureReason(error) })
      })
    }
    const from = relaySiteEndpointIdForBaseUrl(site.id, provider, plan.from)
    const to = relaySiteEndpointIdForBaseUrl(site.id, provider, target)
    const detail = {
      provider, kind: 'tool', from, to, reason: request.reason, ...(request.fault ? { fault: true } : {}), mode: 'targeted', attempt,
    }
    try {
      if (!current() || !untouchedSince(provider, before)) {
        await putOwnershipBack()
        return 'skipped'
      }
      pending.assertPending()
      // 备份、临时文件写好以后到替换之前还隔着几次读写：这期间同一家的登录文件或来源记录变了，也不能写。
      const recordChange = provider === 'codex' ? context.captureMacCodexSettings() : undefined
      applyProviderRouteFollow(provider, plan, providerRoots, () => pending.assertPending())
      recordChange?.()
    } catch (error) {
      if (untouchedSince(provider, before)) await putOwnershipBack()
      runtimeLog?.log('warn', 'config', 'route.follow-failed', '工具配置这次没换成线路，稍后再试', { ...detail, reason: credentialFailureReason(error) })
      return 'retry'
    }
    const after = inspectNativeProviderConfig(provider)
    if (!relayProviderBaseUrlEquals(after.actualBaseUrl, target) || !supportsAccountRoute(after)
      || toolConfigIdentity({ ...after, actualBaseUrl: before.actualBaseUrl }) !== toolConfigIdentity(before)) {
      await putOwnershipBack()
      runtimeLog?.log('warn', 'config', 'route.followed', '工具配置写了，回读出来的地址不对，稍后再试', { ...detail, readback: false })
      return 'retry'
    }
    // 写入已完成后即使线路又变了，也先提交这份可核实的结果，下一轮才认得它。
    await pending.commit(after, templateRevision ?? undefined, assertSession)
    const revertIdentity = toolConfigIdentity(before)
    if (current()) targetedWrites.set(provider, { session: routeSession(), before: revertIdentity, after: toolConfigIdentity(after) })
    await writeToolRouteRecord(provider, (current) => ({
      ...current, revertIdentity, originalKept, originalScope,
    }))
    // 客服从日志看得出工具配置是什么时候、从哪条线路换到哪条的：只记线路 id，不记地址。
    runtimeLog?.log('info', 'config', 'route.followed', '工具配置已换到当前连接线路', { ...detail, readback: true })
    return 'rewritten'
  }

  async function followSkillToolRoute(isCurrent: () => boolean): Promise<void> {
    if (!isCurrent()) return
    const site = activeRelaySite()
    const account = toolRouteAccount?.skillAccount?.()
    if (!account || account.siteId !== site.id) return
    try {
      const result = await followXingmangAiSkillRoute({
        userHome: providerRoots.userHome,
        siteId: site.id,
        baseUrl: new URL(site.providerBaseUrls.codex).origin,
        account: { ...account, current: () => isCurrent() && account.current() },
      })
      if (result.rewritten) runtimeLog?.log('info', 'config', 'route.followed', '画图工具的连接地址已换到当前线路', { provider: 'skill', kind: 'tool', count: result.rewritten, mode: 'targeted' })
      if (result.skipped.length && isCurrent()) runtimeLog?.log('warn', 'config', 'route.skill-skipped', '部分画图工具配置未能确认，已保留原文件，请在工具设置中检查', {
        provider: 'skill', reasons: [...new Set(result.skipped)],
      })
    } catch (error) {
      runtimeLog?.log('warn', 'config', 'route.follow-failed', 'images 的连接地址这次没换成', { provider: 'skill', kind: 'tool', reason: credentialFailureReason(error) })
    }
  }

  function scheduleToolRouteRetry(providers: readonly ProviderId[], isCurrent: () => boolean): void {
    const due = providers.filter((provider) => {
      const failures = (toolRouteFailures.get(provider) ?? 0) + 1
      toolRouteFailures.set(provider, failures)
      if (toolRouteRetryAllowed(failures)) return true
      runtimeLog?.log('warn', 'config', 'route.retry-exhausted', '工具配置换线路连着失败了 12 次，等下次换线或重启再试', { provider })
      return false
    })
    if (!due.length || cancelToolRouteRetry) return
    const cancel = scheduleToolRouteTimer(() => {
      if (cancelToolRouteRetry !== cancel) return
      cancelToolRouteRetry = null
      if (!isCurrent()) return
      const retry = [...toolRouteFailures].filter(([, count]) => toolRouteRetryAllowed(count)).map(([id]) => id)
      if (retry.length) void followToolRoutes({ reason: 'retry', providers: retry, isCurrent })
    }, toolRouteRetryDelayMs)
    cancelToolRouteRetry = cancel
  }

  /**
   * 因为连不上换的线路，开着的工具要重开才走新线路（C10）。同一个工具 24 小时最多弹一次，之后、或者
   * 客户关了提示，只在首页标「需重开生效」。Claude Code 每次请求都重读配置，不提。
   * cause = payload-too-large：Codex 有个对话在线路 1 上太大、换到了线路 2（codex-payload-limit.ts），只说 Codex，
   * 不管 24 小时一次、也不管提示关没关：不说的话客户不知道那个对话为什么一直发不出去。
   */
  async function noteToolRouteRestart(rewritten: readonly ProviderId[], cause?: 'payload-too-large', isCurrent = () => true): Promise<boolean> {
    const owner = routeSession()
    const payload = cause === 'payload-too-large'
    const candidates = rewritten.filter((provider) => payload ? provider === 'codex' : provider !== 'claude')
    if (!candidates.length) return false
    let report: RunningToolsReport
    try {
      report = await (serviceOptions.inspectRunningToolsForRouteHint ?? inspectRunningTools)(candidates)
    } catch {
      report = { ...emptyRunningToolsReport, unknown: [...candidates], codexDesktopRunning: candidates.includes('codex') ? null : false }
    }
    if (!isCurrent() || owner !== routeSession()) return false
    const needs = toolRouteRestartNeeds(candidates, report, { geminiLaunched: toolLaunchedAt.has('gemini'), platform })
    const tools = (['codex', 'gemini', 'grok'] as const).filter((provider) => needs[provider] !== undefined)
    if (!tools.length) return false
    const now = toolRouteNow()
    const enabled = payload || store.read().toolRouteRestartHints !== false
    const records = toolRouteFollow.read().providers
    const hinted = tools.filter((provider) => enabled && (payload || toolRouteHintDue(records[provider], now)))
    if (pendingOwner !== owner) toolRouteRestartPending.clear()
    pendingOwner = owner
    for (const provider of tools) if (!hinted.includes(provider)) toolRouteRestartPending.add(provider)
    if (!hinted.length) return true
    // 渲染层按 id 只弹一次：紧跟着上一条出的也要分得开。
    const hint: ToolRouteRestartHint = { id: Math.max(now, (toolRouteRestartHint?.id ?? 0) + 1), ...(payload ? { cause } : {}) }
    if (hinted.includes('codex')) hint.codex = needs.codex
    if (hinted.includes('gemini')) hint.gemini = needs.gemini
    if (hinted.includes('grok')) hint.grok = needs.grok
    for (const provider of hinted) {
      if (!isCurrent() || owner !== routeSession()) return false
      await writeToolRouteRecord(provider, (current) => ({ ...current, hintAt: now }))
    }
    if (!isCurrent() || owner !== routeSession()) return false
    toolRouteRestartHint = hint
    hintOwner = owner
    toolRouteRestartHintAt = now
    runtimeLog?.log('info', 'config', 'route.restart-hint', payload ? 'Codex 有个对话太大、换到了线路2，提示客户重开 Codex' : '连接线路因为连不上换了，提示客户重开工具', {
      providers: hinted, tagged: tools.filter((provider) => !hinted.includes(provider)), ...(payload ? { cause } : {}),
    })
    return true
  }

  /**
   * Codex 有个对话在线路 1 上太大、换到（或者本来就在）线路 2 以后（codex-payload-limit.ts）：Codex 的配置真在线路 2
   * 上才提示「重开 Codex 接着聊」；不在（客户自己管的配置、切回了官方账号）返回 false，由那边改说「新开对话」。
   */
  async function noteCodexPayloadRestart(stillCurrent = () => true): Promise<boolean> {
    const siteId = activeRelaySite().id
    const owner = serviceOptions.getExternalClientAccountId?.()
    const revision = serviceOptions.getExternalClientSessionRevision?.()
    if (!owner) return false
    const isDirect = () => {
      if (disposed || !stillCurrent() || serviceOptions.getExternalClientAccountId?.() !== owner
        || serviceOptions.getExternalClientSessionRevision?.() !== revision || activeRelaySite().id !== siteId
        || relayRouting.selection(siteId) !== 'direct' || store.read().officialProviders?.includes('codex')
        || toolRouteFollow.read().providers.codex?.managedElsewhere) return false
      const current = inspectNativeProviderConfig('codex')
      return supportsAccountRoute(current) && configOwnership.read('codex', current, owner) === 'account'
        && !!current.actualBaseUrl && relaySiteExactEndpointIdForBaseUrl(siteId, 'codex', current.actualBaseUrl) === 'direct'
    }
    // 两条通知路径可能一起到。令第二条等第一次检查真正落定，再核对本次会话。
    return serializeConfigWrite(async () => {
      if (!isDirect()) return false
      const identity = JSON.stringify([siteId, owner, revision, toolConfigIdentity(inspectNativeProviderConfig('codex'))])
      const now = toolRouteNow()
      if (payloadNotice?.identity === identity && now >= payloadNotice.at && now - payloadNotice.at < payloadNoticeIntervalMs) return true
      if (!await noteToolRouteRestart(['codex'], 'payload-too-large', isDirect) || !isDirect()) return false
      payloadNotice = { identity, at: now }
      serviceOptions.onToolRouteFollowed?.()
      serviceOptions.onCodexPayloadRestart?.()
      return true
    })
  }

  // 登录补钥或客户明确切换来源时仍可能一并改到新线路。只为这一轮实际写过的工具补一次提示。
  const accountRouteFollowed = new Map<ProviderId, string | null>()

  /**
   * 整份写入跟过去的这条线路，是不是半小时内「自动」换过来的那条、为什么换的：fault = 连不上；payload = Codex 有个
   * 对话在线路 1 上太大（codex-payload-limit.ts）。按换线时刻算、不按这次运行：上次运行刚换完线就退出、这次开机才
   * 跟过去的也算；更早的、写死线路的、切回先走那条的不算。
   */
  function accountRouteFollowCause(siteId: string, line: RelayEndpointId): 'fault' | 'payload' | null {
    // 星芒账号由 followToolRoutes 自己提示（R6 切回整份写入时它的工具线路也不在应用线路这里）。
    if (siteId !== 'solov-api') return null
    const change = serviceOptions.relayRouteLastChange?.(siteId)
    if (!change || change.to !== line) return null
    const cause = change.reason === 'health-failed' || change.reason === 'line-down' ? 'fault' as const
      : change.reason === 'payload-too-large' ? 'payload' as const : null
    const age = toolRouteNow() - change.at
    return cause && age >= 0 && age < toolRouteHintTtlMs ? cause : null
  }

  function accountRouteFaultFollowed(siteId: string, line: RelayEndpointId): boolean {
    return accountRouteFollowCause(siteId, line) !== null
  }

  async function noteRouteFollowRestart(written: readonly ProviderId[]): Promise<void> {
    const owner = serviceOptions.getExternalClientAccountId?.() ?? null
    const followed = written.filter((provider) => accountRouteFollowed.has(provider) && accountRouteFollowed.get(provider) === owner)
    for (const provider of written) accountRouteFollowed.delete(provider)
    if (!followed.length) return
    // 记进 accountRouteFollowed 的都跟的是最近那次换线（config-save-service.ts 按 accountRouteFaultFollowed 记）。
    const siteId = activeRelaySite().id
    const change = siteId === 'solov-api' ? serviceOptions.relayRouteLastChange?.(siteId) : null
    const payload = change ? accountRouteFollowCause(siteId, change.to) === 'payload' : false
    // 配置已经写好了：提示没出成只进日志，不能把这一轮写入算成失败。
    try {
      // Codex 对话太大换的线路只说 Codex（别的工具在线路 1 上本来就能用），Codex 这一轮没跟过去就不说。
      if (payload) {
        if (followed.includes('codex')) await noteCodexPayloadRestart()
      } else if (await noteToolRouteRestart(followed)) serviceOptions.onToolRouteFollowed?.()
    } catch (error) {
      runtimeLog?.log('warn', 'config', 'route.restart-hint-failed', '换线路的重开提示这次没出成，不影响工具使用', { providers: followed, reason: credentialFailureReason(error) })
    }
  }

  /** 这一家上回因为连不上换线、没改成，记号是同一个账号留下的；别的账号留下的顺手扔掉。 */
  function inheritsToolRouteFault(provider: ProviderId, owner: string): boolean {
    const pending = toolRouteFaultPending.get(provider)
    if (pending === undefined) return false
    if (pending === owner) return true
    toolRouteFaultPending.delete(provider)
    return false
  }

  async function followToolRoutes(request: ToolRouteFollowRequest): Promise<ToolRouteFollowReport> {
    const siteId = activeRelaySite().id
    const line = relayRouting.selection(siteId)
    const owner = serviceOptions.getExternalClientAccountId?.()
    const revision = serviceOptions.getExternalClientSessionRevision?.()
    if (!owner || !line || disposed || request.isCurrent?.() === false) return { rewritten: [] }
    if (request.reason === 'startup') targetedWrites.clear()
    if (request.reason === 'route-changed' || request.reason === 'startup') {
      routeEpoch++
      toolRouteFailures.clear()
      toolRouteFaultPending.clear()
      cancelToolRouteRetry?.()
      cancelToolRouteRetry = null
      cancelToolRouteVerify?.()
      cancelToolRouteVerify = null
      pendingVerification.clear()
    }
    const epoch = routeEpoch
    const isCurrent = () => !disposed && epoch === routeEpoch && request.isCurrent?.() !== false
      && serviceOptions.getExternalClientAccountId?.() === owner && serviceOptions.getExternalClientSessionRevision?.() === revision
      && activeRelaySite().id === siteId && relayRouting.selection(siteId) === line
    const rewritten: ProviderId[] = []
    const faultRewritten: ProviderId[] = []
    const failed: ProviderId[] = []
    for (const provider of request.providers ?? activeProviderIds) {
      if (!isCurrent()) break
      const attempt = request.reason === 'retry' ? toolRouteFailures.get(provider) ?? 0 : 0
      const fault = request.fault === true || inheritsToolRouteFault(provider, owner)
      const providerRequest = { ...request, isCurrent, fault }
      let outcome: ToolRouteOutcome
      try {
        outcome = await serializeConfigWrite(() => followProviderToolRoute(provider, owner, providerRequest, attempt))
      } catch (error) {
        runtimeLog?.log('warn', 'config', 'route.follow-failed', '工具配置这次没换成线路，稍后再试', { provider, kind: 'tool', reason: credentialFailureReason(error), attempt })
        outcome = 'retry'
      }
      if (!isCurrent()) break
      if (outcome === 'retry') {
        failed.push(provider)
        if (fault) toolRouteFaultPending.set(provider, owner)
      } else {
        toolRouteFailures.delete(provider)
        toolRouteFaultPending.delete(provider)
      }
      if (outcome === 'rewritten') {
        rewritten.push(provider)
        if (provider === 'codex') dependencies.codexRouteRewritten()
        if (fault) faultRewritten.push(provider)
        // 这回又改了一次，之前那句「需重开生效」说的是上一条线路：因故障换的下面再按这次的标。
        toolRouteRestartPending.delete(provider)
      }
    }
    if (!request.providers && isCurrent()) await serializeConfigWrite(() => followSkillToolRoute(isCurrent))
    if (!isCurrent()) return { rewritten }
    if (failed.length) scheduleToolRouteRetry(failed, isCurrent)
    const hinted = faultRewritten.length > 0 && request.reason !== 'payload'
      && await serializeConfigWrite(() => noteToolRouteRestart(faultRewritten, undefined, isCurrent))
    if (!isCurrent()) return { rewritten }
    if (rewritten.length) {
      cancelToolRouteVerify?.()
      for (const id of rewritten) pendingVerification.add(id)
      const cancel = scheduleToolRouteTimer(() => {
        if (cancelToolRouteVerify !== cancel) return
        cancelToolRouteVerify = null
        const verify = [...pendingVerification]
        pendingVerification.clear()
        if (isCurrent()) void followToolRoutes({ reason: 'verify', providers: verify, isCurrent })
      }, toolRouteVerifyDelayMs)
      cancelToolRouteVerify = cancel
    }
    if (rewritten.length || hinted) serviceOptions.onToolRouteFollowed?.()
    return { rewritten }
  }

  function toolRouteSummaryFields(provider: ProviderId, current: NativeConfigInspection, records: ReturnType<typeof toolRouteFollow.read>['providers']): Pick<NativeConfigSummary, 'relayLine' | 'relayRouteState'> {
    const site = activeRelaySite()
    if (!current.actualBaseUrl || !current.matchesRelay) return {}
    if (store.read().officialProviders?.includes(provider)) return {}
    const relayLine = relaySiteExactEndpointIdForBaseUrl(site.id, provider, current.actualBaseUrl)
    const owner = serviceOptions.getExternalClientAccountId?.()
    const needsConfirmation = owner && relayRouting.selection(site.id) && supportsAccountRoute(current)
      && !relayProviderBaseUrlEquals(current.actualBaseUrl, site.providerBaseUrls[provider])
      && configOwnership.read(provider, current, owner) !== 'account'
    const state = records[provider]?.managedElsewhere ? 'managed-elsewhere' as const
      : needsConfirmation ? 'needs-confirmation' as const
        : toolRouteRestartPending.has(provider) && pendingOwner === routeSession() ? 'restart' as const : undefined
    return { relayLine, ...(state ? { relayRouteState: state } : {}) }
  }

  // relayRouteLines 一直是管理工具自己那条（应用线路）；接了工具线路时另给星芒账号写进工具配置的那条和它的状态。
  function routeLineSnapshotFields(): Pick<AppSettings, 'relayRouteLines' | 'relayToolRouteLines' | 'relayToolRouteStatus'> {
    const tool = serviceOptions.relayToolRouting
    if (!tool) return { relayRouteLines: relayRouting.lines() }
    const status = tool.status()
    return {
      relayRouteLines: tool.applicationLines(),
      relayToolRouteLines: { solov: relayRouting.lines().solov },
      ...(status ? { relayToolRouteStatus: status } : {}),
    }
  }

  function toolRouteSnapshotFields(): { toolRouteRestartHint?: ToolRouteRestartHint; toolRouteRewrite?: 'merge' } {
    const hint = currentToolRouteRestartHint()
    return { ...(hint ? { toolRouteRestartHint: hint } : {}), ...(toolRouteRewriteMode() === 'merge' ? { toolRouteRewrite: 'merge' as const } : {}) }
  }

  function disposeToolRoutes(): void {
    disposed = true
    pendingVerification.clear()
    targetedWrites.clear()
    toolRouteFailures.clear()
    cancelToolRouteRetry?.()
    cancelToolRouteRetry = null
    toolRouteFaultPending.clear()
    cancelToolRouteVerify?.()
    cancelToolRouteVerify = null
    cancelPendingExternalRouteRecheck()
  }

  // 注册通道时挂上、撤通道时摘掉（ipc/handlers/config.ts）：迁移前那份备份带账号信息、生图技能认当前账号的 Key，都靠这两件。
  function bindToolRouteAccount(hooks: ToolRouteAccountHooks | null): void {
    toolRouteAccount = hooks
  }

  /** 设置快照里给界面的那条重开提示；过了半小时不再给。 */
  function currentToolRouteRestartHint(): ToolRouteRestartHint | undefined {
    if (!toolRouteRestartHint || hintOwner !== routeSession()) return undefined
    const age = toolRouteNow() - toolRouteRestartHintAt
    return age >= 0 && age < toolRouteHintTtlMs ? toolRouteRestartHint : undefined
  }

  return {
    followToolRoutes,
    noteRouteFollowRestart,
    noteCodexPayloadRestart,
    accountRouteFollowed,
    accountRouteFaultFollowed,
    writeToolRouteRecord,
    toolRouteSummaryFields,
    routeLineSnapshotFields,
    toolRouteSnapshotFields,
    disposeToolRoutes,
    bindToolRouteAccount,
    holdsAccountKey,
  }
}
