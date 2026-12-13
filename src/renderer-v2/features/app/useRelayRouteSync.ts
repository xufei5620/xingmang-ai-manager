import { useCallback, useEffect, useState, type Dispatch, type RefObject, type SetStateAction } from 'react'
import type { AccountSessionState, AppSettingsV2, XingmangApi } from '../../../../electron/ipc-contract'
import type { AccountSiteId } from '../../account-context'
import { currentOutage, toolRouteOutageShownMs, type RelayToolRouteStatus } from '../tools/route-label'
import { useLatestRequest } from '../../latest-request'
import { accountRoutesPending } from '../tools/account-bootstrap'
import type { AccountBootstrap } from './useAccountBootstrap'
import type { AppApi, Toolbox } from './runtime-context'

interface RelayRouteSyncOptions {
  native: XingmangApi
  app: AppApi
  boot: 'loading' | 'ready' | 'failed'
  session: AccountSessionState
  siteId: AccountSiteId
  toolbox: Toolbox
  setSettings: Dispatch<SetStateAction<AppSettingsV2 | null>>
  showRouteRestartHint(settings: AppSettingsV2): void
  runAccountBootstrap: AccountBootstrap['runAccountBootstrap']
  mounted: RefObject<boolean>
  currentLogin(): boolean
}

/**
 * 「自动」那条线路查出了结论、退回默认线路或切回直连（直连适配第二步）：设置里的线路跟着
 * 重读，另外三个客户端重新检测一遍（检测时跟着换，第四十三批 A）。工具配置还停在另一条线路
 * 上的，照开机那一档迁过去，开着的也改（#941）；没有要迁的就不去同步 Key。这一轮首页不摆进度、
 * 只换了线路也不说「已完成…」，出了错照常说（yoyo 10-8：线路的事不要太多提示）。
 */
export function useRelayRouteSync({ native, app, boot, session, siteId, toolbox, setSettings, showRouteRestartHint, runAccountBootstrap, mounted, currentLogin }: RelayRouteSyncOptions) {
  const routeRead = useLatestRequest()
  const statusRead = useLatestRequest()
  const [snapshot, setSnapshot] = useState<{ login: () => boolean; status?: RelayToolRouteStatus }>()
  const readRoute = useCallback(async () => {
    const current = statusRead.begin()
    const next = await app.readSettings().catch(() => null)
    if (next && currentLogin() && current()) setSnapshot({ login: currentLogin, status: next.relayToolRouteStatus })
    return next
  }, [app, currentLogin, statusRead])
  const followRelayRoute = useCallback(async () => {
    const current = routeRead.begin()
    const [next, config] = await Promise.all([readRoute(), native.getConfig()]).catch(() => [null, null] as const)
    if (!mounted.current || !next || !config || !currentLogin() || !current()) return
    // 迟到的旧快照不能覆盖换号或恢复后的显示。原有的线路跟随流程不变。
    setSettings(next)
    showRouteRestartHint(next)
    void toolbox.refreshExternal(true).catch(() => undefined)
    // 星芒账号的工具配置由主进程定点改到新线路（xm 三线路 C9），改完也是叫这一声：首页的线路标签跟着重读。
    void toolbox.refreshConfig().catch(() => undefined)
    // 两张卡的「待连接」看写下的设置是不是当前这条线路：换了线路先按现在的读一遍。主进程替它改完设置另叫
    // antigravity:settings-followed，useToolbox 只重读这两张卡。
    void toolbox.refreshAntigravity()
    if (currentLogin() && session.authenticated && session.account && accountRoutesPending(config, next)) {
      await runAccountBootstrap(session.account.userId, 'restore', true, undefined, siteId, true)
    }
  }, [readRoute, native, runAccountBootstrap, session.account, session.authenticated, showRouteRestartHint, siteId, toolbox.refreshConfig, toolbox.refreshExternal, toolbox.refreshAntigravity, setSettings, mounted, currentLogin, routeRead])
  useEffect(() => {
    if (boot !== 'ready') return
    return native.onRelayRouteChanged?.(kind => {
      if (kind === 'tool-status') {
        if (session.authenticated && siteId === 'solov') void readRoute()
      } else void followRelayRoute()
    })
  }, [boot, native, followRelayRoute, readRoute, session.authenticated, siteId])
  // 首屏读取设置和挂上监听之间可能已经有结论。登录后只补读本地快照，不做工具同步。
  useEffect(() => {
    if (boot === 'ready' && session.authenticated && siteId === 'solov' && currentLogin()) void readRoute()
  }, [boot, session.authenticated, siteId, currentLogin, readRoute])
  return snapshot?.login === currentLogin ? snapshot.status : undefined
}

// 首页与页脚只用本次登录的证据。检测工具本身并不能证明线路恢复。
export function useToolRouteEvidence(status: RelayToolRouteStatus | undefined, scope: number | null, enabled: boolean) {
  const [boundary, setBoundary] = useState({ scope, since: 0 })
  const [recheckedAt, setRecheckedAt] = useState(0)
  const [expired, setExpired] = useState(0)
  const changed = boundary.scope !== scope
  if (changed) setBoundary({ scope, since: boundary.scope === null && !boundary.since ? 0 : Date.now() })
  const outage = currentOutage(status?.outage, Date.now())
  const id = outage?.id
  useEffect(() => {
    if (!id) return
    const timer = window.setTimeout(() => setExpired(id), Math.max(0, id + toolRouteOutageShownMs - Date.now()))
    return () => window.clearTimeout(timer)
  }, [id])
  const since = boundary.since
  const evidence: RelayToolRouteStatus | undefined = enabled && scope && !changed && status ? {
    ...(status.serverSwitching && { serverSwitching: true }),
    ...(outage && outage.id > since && outage.id !== expired && { outage: outage.id <= recheckedAt ? { ...outage, appReachable: false } : outage }),
    ...(status.hijack && status.hijack.id > Math.max(since, recheckedAt) && { hijack: status.hijack }),
  } : undefined
  return { evidence, markRouteRecheck: () => setRecheckedAt(Date.now()) }
}
