import { useEffect, useMemo, useState } from 'react'
import type {
  AppCenterAppDescriptor, AppCenterAppId, AppCenterAppResumeSnapshot, AppCenterDomainService,
} from '../../../core/app-center-contract'
import { AppCenterPage } from '../../pages/app-center/AppCenterPage'
import { sidebarIdOf } from '../../pages/app-center/app-presentation'
import type { AppAttention, AppCenterWorks } from '../../pages/app-center/types'
import type { HostActionResult } from '../../pages/shared/host-action'
import type { LoadState } from '../../pages/shared/load-state'
import type { UiDomainApi } from '../bridge'
import { attentionOf, createMyAppsSaver, openApps } from './app-center-model'
import { defineHostPage, type HostPageProps } from './define'

declare module '../bridge' {
  interface UiDomainApis { readonly appCenter: UiDomainApi<AppCenterDomainService> }
}

// “我的作品”要等作品那个领域接通。两样都空时页面不画这一段，下面几个动作也就点不到。
const noWorks: LoadState<AppCenterWorks> = { status: 'ready', data: { added: [], recent: [] } }

function doNothing() {}

function worksUnavailable(): HostActionResult {
  return { ok: false }
}

function AppCenterHostPage({ domains, openFeatures, showToast, navigate }: HostPageProps<'appCenter'>) {
  const { appCenter } = domains
  const [apps, setApps] = useState<LoadState<readonly AppCenterAppDescriptor[]>>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [snapshots, setSnapshots] = useState<Readonly<Partial<Record<AppCenterAppId, AppCenterAppResumeSnapshot>>>>({})
  const saver = useMemo(() => createMyAppsSaver((input) => appCenter.setMyApps(input), () => appCenter.listApps()), [appCenter])

  useEffect(() => {
    let current = true
    // 读的这一会儿客户改了，晚到的那份是旧的，不能盖上去。
    let changes = 0
    function accept(next: readonly AppCenterAppDescriptor[]) {
      saver.accept(next)
      setApps({ status: 'ready', data: next })
      for (const { appId } of openApps(next, openFeatures)) {
        // 读不到就不标，不当成“没有等着处理的”写出来。
        void appCenter.getAppResumeSnapshot({ appId }).then((result) => {
          if (current && result.ok) setSnapshots((known) => ({ ...known, [appId]: result.data }))
        }).catch(() => undefined)
      }
    }
    function load() {
      const started = changes
      void appCenter.listApps().then((result) => {
        if (!current || started !== changes) return
        if (result.ok) accept(result.data)
        else setApps((known) => known.status === 'ready' ? known : { status: 'failed', message: result.error.customerMessage })
      }).catch(() => {
        if (current) setApps((known) => known.status === 'ready' ? known : { status: 'failed' })
      })
    }
    const unsubscribe = appCenter.subscribe((event) => {
      if (!current) return
      if (event.type === 'my-apps-changed') {
        changes += 1
        saver.accept(event.apps)
        setApps({ status: 'ready', data: event.apps })
      } else if (event.type === 'app-resume-updated') {
        setSnapshots((known) => ({ ...known, [event.snapshot.appId]: event.snapshot }))
      }
    })
    load()
    // 切到别的软件再回来，等着处理的几项可能已经变了。
    window.addEventListener('focus', load)
    return () => {
      current = false
      unsubscribe()
      window.removeEventListener('focus', load)
    }
    // openFeatures 每次渲染都是新的一份，写进依赖会一直重读；它变了整页的卡片会跟着重画。
  }, [appCenter, saver, attempt])

  const attention: Partial<Record<AppCenterAppId, AppAttention>> = {}
  for (const snapshot of Object.values(snapshots)) {
    const notice = attentionOf(snapshot)
    if (notice) attention[snapshot.appId] = notice
  }

  function openApp(appId: AppCenterAppId) {
    const id = sidebarIdOf(appId)
    if (!id) return
    // 点进去就算看过了，下次回来不再标同一个错。
    for (const alert of snapshots[appId]?.recentAlerts ?? []) {
      if (!alert.acknowledged) void appCenter.acknowledgeAlert({ appId, alertId: alert.alertId }).catch(() => undefined)
    }
    navigate(id)
  }

  return (
    <AppCenterPage
      sessionRevision={0}
      apps={apps.status === 'ready' ? { status: 'ready', data: openApps(apps.data, openFeatures) } : apps}
      attention={attention}
      works={noWorks}
      onReloadApps={() => {
        setApps({ status: 'loading' })
        setAttempt((count) => count + 1)
      }}
      onReloadWorks={doNothing}
      onOpenApp={openApp}
      onOpenWork={doNothing}
      onSetInMyApps={(appId, inMyApps) => saver.set(appId, inMyApps)}
      onSetWorkInSidebar={worksUnavailable}
      onAddWork={worksUnavailable}
      onRemoveWork={worksUnavailable}
      onNotify={showToast}
    />
  )
}

export const appCenterPage = defineHostPage({
  id: 'apps',
  requires: ['appCenter'],
  entry: { label: '应用中心', icon: 'layout-grid' },
  Page: AppCenterHostPage,
})
