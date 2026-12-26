import { useEffect, useState } from 'react'
import type { SidebarPageId } from '../app/features'
import { defaultPinnedAppIds, pinnedSidebarApps } from '../app/navigation'
import type { SidebarApp } from '../app/types'
import type { UiDomainApis } from './bridge'
import { appIdOfPage, sidebarIdsOf } from './pages/app-center-model'

export interface SidebarAppsOptions {
  /** 应用中心没接通、或者还没登录时不传。 */
  readonly appCenter: UiDomainApis['appCenter'] | undefined
  readonly userId: number | null
  readonly activeId: SidebarPageId
}

/** 左侧栏显示客户放进来的那几个应用，并告诉主进程客户正看着哪一个。 */
export function useSidebarApps({ appCenter, userId, activeId }: SidebarAppsOptions): ReadonlyArray<SidebarApp> {
  const [chosen, setChosen] = useState<{ readonly userId: number | null; readonly ids: readonly string[] } | null>(null)
  const activeAppId = appIdOfPage(activeId)

  useEffect(() => {
    if (!appCenter) return undefined
    let current = true
    // 先订阅再读：读的这一会儿客户改了，事件里的更新，晚到的那份不盖它。
    let changed = false
    const unsubscribe = appCenter.subscribe((event) => {
      if (!current || event.type !== 'my-apps-changed') return
      changed = true
      setChosen({ userId, ids: sidebarIdsOf(event.apps) })
    })
    void appCenter.listApps().then((result) => {
      if (current && !changed && result.ok) setChosen({ userId, ids: sidebarIdsOf(result.data) })
    }).catch(() => undefined)
    return () => {
      current = false
      unsubscribe()
    }
  }, [appCenter, userId])

  useEffect(() => {
    if (!appCenter || !activeAppId) return undefined
    void appCenter.notifyViewVisibility({ appId: activeAppId, visible: true }).catch(() => undefined)
    return () => { void appCenter.notifyViewVisibility({ appId: activeAppId, visible: false }).catch(() => undefined) }
  }, [appCenter, activeAppId])

  // 上一个人选的不给下一个人看；没读到以前先用默认的。
  return pinnedSidebarApps(chosen && chosen.userId === userId ? chosen.ids : defaultPinnedAppIds, activeId)
}
