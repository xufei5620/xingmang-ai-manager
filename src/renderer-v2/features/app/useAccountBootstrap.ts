import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react'
import type { AccountSessionState, AppSettingsV2, ProviderId, XingmangApi } from '../../../../electron/ipc-contract'
import type { ActiveProviderId } from '../../../../electron/catalog'
import { useLatestRequest, type LatestRequest } from '../../latest-request'
import { errorMessage } from '../../business-common'
import { accountScope, type AccountSiteId } from '../../account-context'
import type { AuthMode } from '../auth'
import { KeyRewriteSkippedError, bootstrapAccountTools, describeAccountBootstrapFailure, describeAccountBootstrapResult, sessionChangeKeepsBootstrap, settleBootstrapToolFailure, skippedNamedProviders, subscriptionSwitchResult, type AccountBootstrapLogLine, type AccountBootstrapMode, type AccountBootstrapProgress, type AccountBootstrapResult, type SubscriptionCheck } from '../tools/account-bootstrap'
import { idleOnlineResync, noteBootstrapOutcome, planOnlineResync } from '../tools/online-resync'
import { markDiagnosticsStale } from './environment-status'
import { toolTemplateFilledNotice, type StartupNotice } from './startup-notice'
import { createTemplateFillRetry } from './template-fill-retry'
import type { AppToast, Toolbox } from './runtime-context'

export interface AccountBootstrapView extends AccountBootstrapProgress {
  scope: string
  result?: AccountBootstrapResult
  subscriptionCheck?: SubscriptionCheck
  /** result 落下来的时刻，首页「已完成…」那句据此到点收起（已知12）。 */
  finishedAt?: number
  error?: string
  /** 跟着连接线路悄悄改工具配置的那一轮（followRelayRoute）：首页不摆进度，出了错照常说。 */
  quiet?: boolean
}

export interface SubscriptionApplication {
  scope: string
  group?: string
  pending?: boolean
  switched: ActiveProviderId[]
  current: ActiveProviderId[]
  error?: string
}

interface AccountBootstrapOptions {
  native: XingmangApi
  settings: AppSettingsV2 | null
  toast: AppToast
  toolbox: Toolbox
  session: AccountSessionState
  scope: string
  siteId: AccountSiteId
  boot: 'loading' | 'ready' | 'failed'
  auth: AuthMode | null
  offline: boolean
  noteStartupCheck(notice: StartupNotice): void
  mounted: RefObject<boolean>
  accountEpoch: LatestRequest
  setAuth: Dispatch<SetStateAction<AuthMode | null>>
  setWorkspaceEntered: Dispatch<SetStateAction<boolean>>
  /** 缩到托盘关掉界面以后重新加载的这一次（useRendererRelease.ts）：恢复那一轮照跑，首页不再摆进度。 */
  restoredBoot?: boolean
}

/**
 * 登录、开机恢复、装完工具之后把账号密钥写进各家工具（bootstrapAccountTools）。同一个账号同一种
 * 写法一次只跑一轮；换了账号，在跑的那一轮结果作废。断网时没写成的，网回来自动补一次。
 */
export function useAccountBootstrap(options: AccountBootstrapOptions) {
  const { native, settings, toast, toolbox, session, scope, siteId, boot, auth, offline, noteStartupCheck, mounted, accountEpoch, setAuth, setWorkspaceEntered, restoredBoot = false } = options
  // 开机那轮工具开着、设置没补成的，隔一阵再要（第二十六批 E）；真补上了照样在角落说一句。
  const templateFillRetry = useMemo(() => createTemplateFillRetry({
    fill: () => native.fillToolTemplateDefaults(true),
    filled: (providers) => {
      const notice = toolTemplateFilledNotice(providers)
      if (notice) noteStartupCheck(notice)
    },
  }), [native, noteStartupCheck])
  useEffect(() => {
    function foreground() {
      if (document.visibilityState !== 'hidden') templateFillRetry.foreground()
    }
    window.addEventListener('focus', foreground)
    document.addEventListener('visibilitychange', foreground)
    return () => {
      window.removeEventListener('focus', foreground)
      document.removeEventListener('visibilitychange', foreground)
      templateFillRetry.stop()
    }
  }, [templateFillRetry])
  // 换了账号或退出登录：欠着的是上一个账号的，不再替它要（主进程那边也认账号）。
  useEffect(() => { templateFillRetry.stop() }, [templateFillRetry, scope, session.authenticated])
  const bootstrapRequest = useLatestRequest()
  const bootstrapInFlight = useRef<{ scope: string; login: boolean; promise: Promise<void> } | null>(null)
  // 只有开机自动恢复需要去重。登录、切号已覆盖本次启动；设置快照和资料刷新不代表新登录。
  const startupScope = useRef<string | null>(null)
  const awaitingLoginEvent = useRef<string | null>(null)
  const announcedScope = useRef<string | null>(null)
  const queue = useLatestRequest()
  const settingsReady = settings !== null
  const onlineResync = useRef(idleOnlineResync())
  const subscriptionResync = useRef(idleOnlineResync())
  const applicationRequest = useLatestRequest()
  const [application, setApplication] = useState<SubscriptionApplication | null>(null)
  const pendingApplication = useRef<SubscriptionCheck | null>(null)
  const resumeOnline = useRef<(() => void) | null>(null)
  const [accountBootstrap, setAccountBootstrap] = useState<AccountBootstrapView | null>(null)
  const accountBootstrapRef = useRef(accountBootstrap)
  useLayoutEffect(() => { accountBootstrapRef.current = accountBootstrap }, [accountBootstrap])
  const runAccountBootstrap = useCallback(async (userId: number, mode: AccountBootstrapMode = 'restore', force = false, onlyProviders?: readonly ProviderId[], accountSite: AccountSiteId = siteId, quiet = false, subscriptionCheck?: SubscriptionCheck, confirmExpiredReplacement?: true) => {
    if (!settingsReady || !Number.isSafeInteger(userId) || userId < 1) return
    const bootstrapScope = accountScope({ siteId: accountSite, account: { userId } as AccountSessionState['account'] })
    const automatic = !force && mode === 'restore' && !onlyProviders && !subscriptionCheck
    const sameLogin = queue.capture()
    // 前一轮结束时可能有多个等待者；每次醒来都要重新认登录和已占用的恢复机会。
    while (true) {
      const flight = bootstrapInFlight.current
      if (!mounted.current || !sameLogin()) return
      if (automatic && startupScope.current === bootstrapScope) return
      if (!flight || flight.scope !== bootstrapScope) break
      await flight.promise
    }
    if (automatic) startupScope.current = bootstrapScope
    const thisRound = bootstrapRequest.begin()
    const updateProgress = (progress: AccountBootstrapProgress) => {
      if (!mounted.current || !thisRound()) return
      setAccountBootstrap({ ...progress, scope: bootstrapScope, subscriptionCheck, ...(quiet ? { quiet } : {}) })
    }
    updateProgress({ phase: 'syncing', label: subscriptionCheck ? '正在核对订阅账号' : '正在核对账号和本机配置', percent: 5 })
    // 结论要能被调用方读到：这个函数自己把失败收进首页的横幅，而「重新写入密钥」
    // 的人正站在「检查」页上，横幅在他看不见的地方。用对象而不是 let，是因为赋值
    // 发生在闭包里，TypeScript 会把 let 的类型收窄成初始值。
    const outcome: { result?: AccountBootstrapResult; error?: string } = {}
    // 这一轮给哪几家写了、跳过了谁、为什么，只进本机运行日志（info / warn 不上报），
    // 客服拿到报告才看得出「登录成功」和「打开工具」之间发生了什么。
    function logAccountBootstrap(line: AccountBootstrapLogLine) {
      void native.reportRendererError({ message: line.message, context: 'account-bootstrap', level: line.level }).catch(() => undefined)
    }
    const promise = (async () => {
      try {
        const result = await bootstrapAccountTools(native, userId, updateProgress, mode, onlyProviders, undefined, accountSite, subscriptionCheck, thisRound, confirmExpiredReplacement)
        outcome.result = result
        // 真往工具配置里写了（或顺手修了 Codex 认不出的老配置），状态栏那份检查结果就说不准了（已知6）。
        // 换了账号也照样算：文件已经改了。
        if (result.configured.length || result.repairedShadowed?.length) markDiagnosticsStale()
        logAccountBootstrap(describeAccountBootstrapResult(mode, result))
        // 开机恢复只核对连没连上、一个字不写，老客户因此拿不到后来加进模板的设置。
        // 这里让主进程给当前账号写过、版本落后的配置补一次缺省项；补不成只进日志，
        // 真补了才在角落说一句。工具开着没补成的交给 templateFillRetry 隔一阵再要，
        // 等结果这段时间换了账号就不跟了。
        if (mounted.current && thisRound() && mode === 'restore' && !onlyProviders && !subscriptionCheck) {
          const sameAccount = accountEpoch.capture()
          void Promise.resolve().then(() => sameAccount() && thisRound() ? native.fillToolTemplateDefaults() : null).then((filled) => {
            if (!filled || !sameAccount() || !thisRound()) return
            const notice = toolTemplateFilledNotice(filled.filled)
            if (notice) noteStartupCheck(notice)
            templateFillRetry.follow(filled)
          }).catch(() => undefined)
        }
        if (!mounted.current || !thisRound()) return
        setWorkspaceEntered(true)
        // 只重读配置，不再把整轮环境探测走第二遍：跟着 Key 变的只有配置状态，
        // 已装/版本/桌面端是首屏那遍刚探完的（见 useToolbox.refreshConfig）。
        await toolbox.refreshConfig().catch(() => undefined)
        if (!mounted.current || !thisRound()) return
        setAccountBootstrap((current) => current && current.scope === bootstrapScope
          ? { ...current, phase: 'verifying', label: result.subscriptionIssue ? '订阅分组待核对' : result.failed.length ? '密钥同步完成，部分工具待处理' : '账号设置已核对', percent: 100, result, finishedAt: Date.now() }
          : current)
        // 开机那一轮替客户修好了 Codex 认不出的老配置：没人点过按钮，轻轻说一句改了什么、
        // 原样在哪找回。点名重写的那一档由调用方自己报结果，这里不重复。
        if (mode !== 'rewrite' && result.repairedShadowed?.length) toast.show('已修复 Codex 配置文件，损坏的文件已备份', 'ok')
      } catch (cause) {
        outcome.error = errorMessage(cause, '账号密钥配置失败')
        logAccountBootstrap(describeAccountBootstrapFailure(mode, outcome.error))
        if (!mounted.current || !thisRound()) return
        setWorkspaceEntered(true)
        setAccountBootstrap((current) => ({
          ...(current ?? { phase: 'verifying', label: '密钥配置失败', percent: 100, scope: bootstrapScope }),
          scope: bootstrapScope,
          error: errorMessage(cause, '账号密钥配置失败'),
        }))
      }
    })()
    bootstrapInFlight.current = { scope: bootstrapScope, login: mode === 'login' && !onlyProviders && awaitingLoginEvent.current === bootstrapScope, promise }
    try { await promise } finally {
      if (bootstrapInFlight.current?.promise === promise) bootstrapInFlight.current = null
    }
    if (!mounted.current || !thisRound()) return
    // 订阅查询与一般安装写入分开登记。查订阅失败不能把已成功的工具重新排进全量准备。
    if (subscriptionCheck || outcome.result?.subscriptionRetry) {
      const retry = noteBootstrapOutcome(idleOnlineResync(), bootstrapScope, outcome, onlyProviders)
      subscriptionResync.current = retry.scope && subscriptionCheck && !retry.subscriptionCheck
        ? { ...retry, subscriptionCheck } : retry
    }
    if (!subscriptionCheck) {
      const result = outcome.result
      const ordinary = result?.subscriptionRetry
        ? { result: { ...result, subscriptionRetry: undefined, networkBlocked: Boolean(result.ordinaryNetworkBlocked) } }
        : outcome
      onlineResync.current = noteBootstrapOutcome(onlineResync.current, bootstrapScope, ordinary, onlyProviders)
    }
    return outcome
  }, [native, settingsReady, queue, toast.show, toolbox.refreshConfig, siteId, noteStartupCheck, templateFillRetry, accountEpoch, bootstrapRequest, mounted, setWorkspaceEntered])
  /**
   * 「重新写入密钥」与「密钥失效」的「一键修复」共用的入口：跑的就是装完工具后
   * 那条同样的重写流程（syncAfterToolInstalled 里的这一行），只是限定到指定的工具。
   * 主进程说不成的原因原样抛回给调用方，由它决定显示在哪，不在这里吞掉。
   */
  const rewriteAccountKeys = useCallback(async (providers?: readonly ProviderId[], confirmExpiredReplacement?: true) => {
    // 登录已经掉了就没有「当前账号」可写，这时该做的是把登录框打开，而不是报一句
    // 成功。返回值说的就是这次到底写没写。
    if (!session.authenticated || !session.account) { setAuth('login'); return false }
    // 点名某个工具 = 用户明确要求覆盖它，这一档才会去改写一份「被改动过」的配置；
    // 不点名的整轮修复照旧只碰来源确认过的那些，免得顺手改掉别的工具。
    const outcome = await runAccountBootstrap(session.account.userId, providers ? 'rewrite' : 'login', true, providers, siteId, false, undefined, confirmExpiredReplacement)
    if (!outcome) return false
    if (outcome.error) throw new Error(outcome.error)
    const failed = outcome?.result?.failed ?? []
    const relevant = providers ? failed.filter((entry) => providers.includes(entry.provider)) : failed
    if (relevant.length) throw new Error(relevant.map((entry) => entry.message).join('；'))
    // 点名的工具被跳过 = 配置里还是原来那把 Key，不能算写好了（#478）。
    const skipped = skippedNamedProviders(outcome?.result, providers)
    if (skipped.length) throw new KeyRewriteSkippedError(skipped)
    return true
  }, [runAccountBootstrap, session.account, session.authenticated, setAuth, siteId])
  const applySubscriptionToTools = useCallback(async (group?: string) => {
    if (!session.authenticated || !session.account || siteId !== 'solov-api') return
    const check: SubscriptionCheck = { kind: 'activate', userId: session.account.userId, ...(group ? { group } : {}) }
    if (pendingApplication.current?.userId === check.userId && pendingApplication.current.group === group) return
    const pending = subscriptionResync.current
    const providers = pending.scope === scope && pending.subscriptionCheck?.kind === 'activate'
      && pending.subscriptionCheck.group === group ? pending.providers : undefined
    const current = applicationRequest.begin()
    const initial: SubscriptionApplication = { scope, group, switched: [], current: [] }
    pendingApplication.current = check
    setApplication({ ...initial, pending: true })
    try {
      const outcome = await runAccountBootstrap(check.userId, 'restore', true, providers, siteId, false, check)
      if (!current()) return
      if (outcome?.error) throw new Error('暂时无法核对订阅和工具配置，请稍后重试。')
      const switched = subscriptionSwitchResult(outcome?.result)
      setApplication({ ...initial, switched, current: outcome?.result?.subscriptionCurrent ?? [] })
    } catch (cause) {
      if (current()) setApplication({ ...initial, error: errorMessage(cause, '暂时无法核对工具配置。') })
    } finally {
      if (pendingApplication.current === check) pendingApplication.current = null
    }
  }, [runAccountBootstrap, session.account, session.authenticated, siteId, scope, applicationRequest])
  const retryAccountBootstrap = useCallback(() => {
    if (!session.authenticated || !session.account || bootstrapInFlight.current?.scope === scope) return
    const view = accountBootstrapRef.current
    if (!view || view.scope !== scope) return
    const check = view.subscriptionCheck ?? view.result?.subscriptionRetry?.check
    if (check?.kind === 'activate') {
      void applySubscriptionToTools(check.group)
    } else if (check || view.result?.subscriptionIssue) {
      const userId = session.account.userId
      void runAccountBootstrap(userId, 'restore', true, view.result?.subscriptionRetry?.providers, siteId, false,
        check ?? { userId, kind: 'restore' })
    } else {
      void runAccountBootstrap(session.account.userId, 'login', true)
    }
  }, [scope, session, runAccountBootstrap, siteId, applySubscriptionToTools])
  useEffect(() => {
    return () => {
      applicationRequest.invalidate()
      pendingApplication.current = null
      subscriptionResync.current = idleOnlineResync()
    }
  }, [applicationRequest, scope, session.authenticated])
  useEffect(() => {
    if (boot === 'ready' && !auth && session.authenticated && session.account) {
      const userId = session.account.userId
      // StrictMode 会立即清理首次挂载。不要让已清理的 effect 抢占本次恢复。
      let active = true
      queueMicrotask(() => {
        if (active) void runAccountBootstrap(userId, 'restore', false, undefined, siteId, restoredBoot)
      })
      return () => { active = false }
    }
    if (!session.authenticated) {
      startupScope.current = null
      awaitingLoginEvent.current = null
      announcedScope.current = null
      queue.invalidate()
      bootstrapRequest.invalidate()
      bootstrapInFlight.current = null
      onlineResync.current = idleOnlineResync()
      setApplication(null)
      setAccountBootstrap(null)
    }
  }, [boot, runAccountBootstrap, session, siteId, auth, restoredBoot, queue, bootstrapRequest])
  /**
   * 断网时打开软件，Key 同步这一步必然失败，而引导段每次启动只跑一次，网络回来
   * 之后不会有人再去补。这里挂一次自动补跑：只在上一轮确实是被网络拦住时补，
   * 每次离线→在线最多一次，补跑本身不弹任何对话框（结果照旧写进首页那条横幅）。
   *
   * 补跑仍走 restore 模式：已经连好的工具照旧跳过，不会覆盖任何现成配置。
   */
  useEffect(() => {
    if (boot !== 'ready' || !session.authenticated || !session.account) return
    const userId = session.account.userId
    function resume() {
      const retry = planOnlineResync(subscriptionResync.current, scope)
      subscriptionResync.current = retry.state
      const check = retry.state.subscriptionCheck
      if (retry.scope && check) {
        if (check.kind === 'activate') void applySubscriptionToTools(check.group)
        else void runAccountBootstrap(userId, 'restore', true, retry.state.providers, siteId, false, check)
      }
      const plan = planOnlineResync(onlineResync.current, scope)
      onlineResync.current = plan.state
      if (!plan.scope) return
      void runAccountBootstrap(userId, 'restore', true, plan.state.providers).then((outcome) => {
        // 补跑再失败不打扰用户——他并没有点任何东西。留一行给运行日志，客服排查
        // 「明明联网了 Key 还是没写上」时才有据可查。
        const reason = outcome?.error || outcome?.result?.failed.map((entry) => entry.message).join('；') || ''
        if (!reason) return
        void native.reportRendererError({ message: `联网后自动补跑 Key 同步仍未完成：${reason}`, context: 'account-bootstrap-online-resync', level: 'warn' }).catch(() => undefined)
      })
    }
    resumeOnline.current = resume
    window.addEventListener('online', resume)
    return () => {
      resumeOnline.current = null
      window.removeEventListener('online', resume)
    }
  }, [boot, native, runAccountBootstrap, scope, session.account?.userId, session.authenticated, siteId, applySubscriptionToTools])
  // 代理恢复、门户认证做完时系统不会发 online 事件，只有请求重新成功才知道网回来了；
  // 这时同样补跑一次。planOnlineResync 挡住了和 online 事件撞在一起的重复补跑。
  // 要排在上面那个 effect 后面：两个在同一次提交里都重跑时，这里叫到的得是刚挂上的那个 resume。
  const wasOffline = useRef(offline)
  useEffect(() => {
    if (wasOffline.current && !offline) resumeOnline.current?.()
    wasOffline.current = offline
  }, [offline])
  /** 会话事件来了：换到的不是在跑那一轮的账号，就让那一轮停下（sessionChangeKeepsBootstrap）。 */
  const followSessionChange = useCallback((next: AccountSessionState) => {
    // 会话事件也可能来自同站同号重新登录，之前的付款续接授权到此为止。
    const paid = Boolean(pendingApplication.current || accountBootstrapRef.current?.subscriptionCheck)
    applicationRequest.invalidate()
    pendingApplication.current = null
    subscriptionResync.current = idleOnlineResync()
    setApplication(null)
    // 只有登录后立即发起的那一轮，才可能先于自己的登录广播开始。点名重写（含撤销后补签）
    // 的授权属于点击时的登录，不能交给再一次登录的同名账号。
    const flight = bootstrapInFlight.current
    announcedScope.current = next.authenticated ? accountScope(next) : null
    const ownEvent = sessionChangeKeepsBootstrap(awaitingLoginEvent.current, next)
    awaitingLoginEvent.current = null
    if (paid || !ownEvent || (flight && !flight.login)) {
      queue.invalidate()
      startupScope.current = null
      bootstrapRequest.invalidate()
      bootstrapInFlight.current = null
      onlineResync.current = idleOnlineResync()
      setAccountBootstrap(null)
    }
  }, [bootstrapRequest, applicationRequest, queue])
  /** 「切换账号」里换了号：在跑的那一轮作废，首页那条进度收起。 */
  const abandonAccountBootstrap = useCallback(() => {
    queue.invalidate()
    startupScope.current = null
    awaitingLoginEvent.current = null
    onlineResync.current = idleOnlineResync()
    bootstrapRequest.invalidate()
    bootstrapInFlight.current = null
    applicationRequest.invalidate()
    pendingApplication.current = null
    subscriptionResync.current = idleOnlineResync()
    setApplication(null)
    setAccountBootstrap(null)
  }, [bootstrapRequest, applicationRequest, queue])
  /** 刚登录、刚换号的账号由调用方自己跑一轮，开机恢复那一轮就不再跟着跑一次。 */
  const suppressRestore = useCallback((restoredScope: string) => {
    queue.invalidate()
    startupScope.current = restoredScope
    awaitingLoginEvent.current = announcedScope.current === restoredScope ? null : restoredScope
  }, [queue])
  /**
   * 客户自己把这个工具连好了：上一轮替它写密钥没写成的那一条从首页横幅、引导里收起（settleBootstrapToolFailure）。
   * 还在跑、没有结论的那一轮不动。
   */
  const settleToolKeyFailure = useCallback((provider: ProviderId) => {
    const pending = onlineResync.current
    if (pending.providers?.includes(provider)) {
      const providers = pending.providers.filter(id => id !== provider)
      onlineResync.current = providers.length ? { ...pending, providers } : idleOnlineResync()
    }
    setAccountBootstrap((current) => {
      if (!current?.result) return current
      const result = settleBootstrapToolFailure(current.result, provider)
      return result === current.result ? current : { ...current, result }
    })
  }, [])
  return { subscriptionApplication: application?.scope === scope ? application : null, accountBootstrap, accountBootstrapRef, runAccountBootstrap, retryAccountBootstrap, rewriteAccountKeys, applySubscriptionToTools, followSessionChange, abandonAccountBootstrap, suppressRestore, settleToolKeyFailure }
}

export type AccountBootstrap = ReturnType<typeof useAccountBootstrap>
