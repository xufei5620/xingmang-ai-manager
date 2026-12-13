import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react'
import type { AccountSessionState, XingmangApi } from '../../../../electron/ipc-contract'
import { createLatestRequest, type LatestRequest } from '../../latest-request'
import { accountScope } from '../../account-context'
import { formatAccountReadError } from './account-read-error'
import type { AccountSubscriptionCache } from './subscription-cache'
import type { AccountBalanceStore } from './balance-store'
import { vaultRecoveredNotice, type StartupNotice } from './startup-notice'
import type { AppApi, AppToast, Toolbox, ToolsApi } from './runtime-context'
import { sessionEndedNotice, voluntaryLogoutTracker, type VoluntaryLogoutTracker } from './voluntary-logout'

interface AccountSessionSyncOptions {
  native: XingmangApi
  app: AppApi
  toolsApi: ToolsApi
  toolbox: Toolbox
  toast: AppToast
  balanceStore: AccountBalanceStore
  subscriptionCache?: AccountSubscriptionCache
  session: AccountSessionState
  setSession: Dispatch<SetStateAction<AccountSessionState>>
  scope: string
  dashboardLine: string
  dashboardReady: boolean
  offline: boolean
  restoring: boolean
  sessionEvents: LatestRequest
  accountEpoch: LatestRequest
  mounted: RefObject<boolean>
  /** 上一个账号点的「打开」和它弹的问话框，换账号时一并放掉（useToolLaunch）。 */
  cancelPendingLaunchDialogs(): void
  /** 在跑的那一轮密钥同步要不要停下，由它按换到的账号判断（useAccountBootstrap）。 */
  followSessionChange(next: AccountSessionState): void
  refreshRecent(): void
  noteStartupCheck(notice: StartupNotice): void
  /** 收起工具配置、客户端连接这两个跟账号走的弹窗。 */
  closeAccountDialogs(): void
  /** 退到未登录：收起引导，回首页，欢迎页重新出来。 */
  leaveWorkspace(): void
  setUnread: Dispatch<SetStateAction<boolean>>
  setPaymentReturn: Dispatch<SetStateAction<{ sequence: number; order: string | null } | undefined>>
  logoutTracker?: VoluntaryLogoutTracker
}

/**
 * 换账号、退出登录、登录被结束、开机恢复落定：主进程广播会话变化，这里把整套界面跟过去，
 * 上一个账号还没做完的事一律作废（accountEpoch）。
 */
export function useAccountSessionSync(options: AccountSessionSyncOptions) {
  const { native, app, toolsApi, toolbox, toast, balanceStore, session, setSession, scope, restoring, sessionEvents, accountEpoch, mounted, cancelPendingLaunchDialogs, followSessionChange, refreshRecent, noteStartupCheck, closeAccountDialogs, leaveWorkspace, setUnread, setPaymentReturn, logoutTracker = voluntaryLogoutTracker } = options
  const { dashboardLine, dashboardReady, offline, subscriptionCache } = options
  // accountEpoch 也会在主动刷新时变。用户已经确认的动作归这次登录所有，刷新资料不丢回执。
  // 广播时就让旧控件、请求和重试失效，即使 A → B → A 被 React 合并成一次绘制也一样。
  const [visits] = useState(createLatestRequest)
  const [visit, setVisit] = useState(() => {
    const live = visits.capture()
    return { key: 0, current: () => mounted.current && live() }
  })
  const bound = useRef({ scope: accountScope(session), signedIn: session.authenticated })
  const bindLogin = useCallback((next: AccountSessionState, fresh = false) => {
    const nextScope = accountScope(next)
    if (!fresh && bound.current.scope === nextScope && bound.current.signedIn === next.authenticated) return false
    bound.current = { scope: nextScope, signedIn: next.authenticated }
    if (next.authenticated) logoutTracker.startLogin()
    const live = visits.begin()
    const current = () => mounted.current && live()
    setVisit(previous => ({ key: previous.key + 1, current }))
    return true
  }, [visits, mounted, logoutTracker])
  useLayoutEffect(() => { bindLogin(session) }, [bindLogin, session])
  const dashboardScope = session.authenticated && !offline ? scope : null
  const [accountReadError, setAccountReadError] = useState<{ scope: string; message: string } | null>(null)
  // 换账号等于换了一整套上下文：首页那份「最近」和余额卡用量两份缓存（各 60 秒）
  // 必须当场作废，否则切过去的头一眼看到的还是上一个账号在的时候读到的东西。
  useLayoutEffect(() => { accountEpoch.invalidate(); cancelPendingLaunchDialogs(); setAccountReadError(null); refreshRecent() }, [scope, session.authenticated, refreshRecent, accountEpoch, cancelPendingLaunchDialogs])
  useLayoutEffect(() => {
    toolsApi.invalidateBalanceUsage()
    toolsApi.dashboard.setSession(dashboardScope, dashboardLine, true)
    return () => toolsApi.dashboard.setSession(null, '')
  }, [toolsApi, dashboardScope, dashboardLine])
  useLayoutEffect(() => {
    if (dashboardReady) toolsApi.dashboard.release()
  }, [toolsApi, dashboardScope, dashboardLine, dashboardReady])
  const reloadAccount = useCallback(async () => {
    const thisReload = accountEpoch.begin()
    cancelPendingLaunchDialogs()
    let next: AccountSessionState
    try { next = await app.session() }
    catch (cause) {
      if (!mounted.current || !thisReload()) return
      const message = formatAccountReadError(cause, 'session')
      if (message) setAccountReadError({ scope, message })
      return
    }
    if (!mounted.current || !thisReload()) return
    if (bindLogin(next)) followSessionChange(next)
    setSession(next); closeAccountDialogs(); setAccountReadError(null)
    balanceStore.setScope(next.authenticated ? accountScope(next) : null)
    if (next.authenticated) await balanceStore.refresh('foreground')
    else leaveWorkspace()
  }, [app, balanceStore, scope, bindLogin, followSessionChange, accountEpoch, cancelPendingLaunchDialogs, closeAccountDialogs, leaveWorkspace, mounted, setSession])
  const logoutVoluntarily = useCallback(function logout(): Promise<void> {
    return logoutTracker.runLogout(() => app.logout())
  }, [app, logoutTracker])
  useEffect(() => native.onAccountSessionChanged?.((next) => {
    const loginChanged = bindLogin(next, !next.sameLogin)
    sessionEvents.invalidate()
    accountEpoch.invalidate()
    cancelPendingLaunchDialogs()
    // 同一站同一账号重新登录也要废弃上一轮请求。不同账号等上面的 layout effect 绑定新作用域。
    if (next.authenticated && dashboardScope === accountScope(next)) {
      toolsApi.invalidateBalanceUsage()
      toolsApi.dashboard.setSession(dashboardScope, dashboardLine)
    }
    if (loginChanged) {
      followSessionChange(next)
      // 同站同编号重新登录时 scope 没变，原来的 layout effect 不会重跑。
      if (next.authenticated && accountScope(next) === scope) {
        balanceStore.setScope(null)
        subscriptionCache?.setScope(null)
        subscriptionCache?.setScope(scope)
      }
    }
    setSession(next); setAccountReadError(null); setUnread(false); closeAccountDialogs(); setPaymentReturn(undefined)
    balanceStore.setScope(next.authenticated ? accountScope(next) : null)
    if (restoring) {
      logoutTracker.resetDelayedLogout()
      // 开机恢复结束。先进首页时读到的配置没有账号可比，来源是「待定」：恢复成功
      // 就当场补读一次（作用域没变，首页不重来）；没恢复成就只是落回未登录，
      // 回到欢迎页，不按「登录被结束」处理。
      if (next.authenticated) {
        // 账号库还没读出就放行时，之前没扫过。新作用域自己会加载，不再给旧作用域补读。
        if (scope === accountScope(next)) void toolbox.refreshConfig().catch(() => undefined)
        void balanceStore.refresh('foreground')
      }
      return
    }
    if (!next.authenticated) {
      leaveWorkspace()
      // 外壳这边本来就没登着，不算掉线；登着时是自己点了退出、历史账号改了密码，也不说「当前登录已结束」。
      if (!session.authenticated) logoutTracker.resetDelayedLogout()
      else if (!logoutTracker.consumeExpectedLogout()) toast.show(sessionEndedNotice, 'warn')
    }
    else {
      logoutTracker.resetDelayedLogout()
      void balanceStore.refresh('foreground')
    }
  }), [native, bindLogin, scope, subscriptionCache, toolsApi, dashboardScope, dashboardLine, balanceStore, restoring, session.authenticated, toast, toolbox.refreshConfig, sessionEvents, accountEpoch, cancelPendingLaunchDialogs, followSessionChange, closeAccountDialogs, leaveWorkspace, setSession, setUnread, setPaymentReturn, logoutTracker])
  // 本机账号存储被重建：主进程一次启动只发一条，界面照后台检查那套挂在角落，
  // 用户关掉就不再出现。事件不带任何账号内容，这里也不去读它。
  useEffect(() => native.onAccountVaultRecovered?.(() => noteStartupCheck(vaultRecoveredNotice())), [native, noteStartupCheck])
  return { visit, accountReadError, setAccountReadError, reloadAccount, logoutVoluntarily }
}
