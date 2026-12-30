import { useEffect, useMemo, useState } from 'react'
import type {
  AppCenterAppDescriptor, AppCenterAppId, AppCenterAppResumeSnapshot, AppCenterDomainService,
} from '../../../core/app-center-contract'
import { AppCenterPage } from '../../pages/app-center/AppCenterPage'
import { sidebarIdOf } from '../../pages/app-center/app-presentation'
import type { AppAttention, AppCenterWorks } from '../../pages/app-center/types'
import type { HostActionResult } from '../../pages/shared/host-action'
import type { LoadState } from '../../pages/shared/load-state'
import type { UiResult } from '../../../core/common'
import type { UiDomainApi } from '../bridge'
import { createLatestRequest } from '../latest-request'
import { HostWork, workLooks } from '../works/HostWork'
import { useWorkHistory } from '../works/use-work-history'
import { workPageId, type WorksView } from '../works/use-works'
import { unavailableAdvice } from '../../pages/error/FeatureUnavailable'
import { attentionOf, createMyAppsSaver, failedApps, keepFailedOpen, openApps } from './app-center-model'
import { defineHostPage, type HostPageProps } from './define'

declare module '../bridge' {
  interface UiDomainApis { readonly appCenter: UiDomainApi<AppCenterDomainService> }
}

function toPageWorks(overview: WorksView['overview']): LoadState<AppCenterWorks> {
  if (overview.status !== 'ready') return overview
  const { added, recent, recentUnavailable, metadataUnavailable, metadataRecoveryId } = overview.data
  return {
    status: 'ready',
    data: {
      added: added.map((work) => ({ ...work, ...workLooks[work.kind] })),
      recent: recent.map(({ id, title, kind }) => ({ id, title, icon: workLooks[kind].icon, finished: true })),
      recentUnavailable,
      metadataUnavailable,
      metadataRecoveryId,
    },
  }
}

/** 作品那一块没接通时，页面不画这一段，这几个动作点不到。 */
async function change(run: (() => Promise<UiResult<unknown, string>>) | undefined): Promise<HostActionResult> {
  const result = await run?.()
  if (!result) return { ok: false }
  return result.ok ? { ok: true } : { ok: false, message: result.error.customerMessage }
}

async function importPage(api: WorksView['api'], from: 'file' | 'folder') {
  const result = await api.importPage({ from })
  if (!result.ok) return { ok: false, message: result.error.customerMessage } as const
  const { workId } = result.data
  return workId === null ? { ok: false, canceled: true } as const : { ok: true, workId } as const
}

function AppCenterHostPage({ domains, accountScope, openFeatures, failedFeatures, showToast, navigate, works, worksFailed, chat, fillComposer }: HostPageProps<'appCenter'>) {
  const { appCenter } = domains
  // 确认只认这次读到的那一份。其他卡片更新时不要把正在看的确认框关掉。
  const pageWorks = useMemo(() => works && toPageWorks(works.overview), [works?.overview, works?.api])
  const { history, media, close, save } = useWorkHistory(works?.api, accountScope, showToast, chat ? fillComposer : undefined)
  const [apps, setApps] = useState<LoadState<readonly AppCenterAppDescriptor[]>>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [snapshots, setSnapshots] = useState<Readonly<Partial<Record<AppCenterAppId, AppCenterAppResumeSnapshot>>>>({})
  const saver = useMemo(() => createMyAppsSaver((input) => appCenter.setMyApps(input), () => appCenter.listApps()), [appCenter])

  useEffect(() => {
    let current = true
    const mailCard = createLatestRequest()
    // 读的这一会儿客户改了，晚到的那份是旧的，不能盖上去。
    let changes = 0
    function accept(next: readonly AppCenterAppDescriptor[]) {
      saver.accept(next)
      setApps({ status: 'ready', data: next })
      for (const { appId } of openApps(next, openFeatures)) {
        const isLatest = appId === 'mail' ? mailCard.begin() : undefined
        // 读不到就不标，不当成“没有等着处理的”写出来。
        void appCenter.getAppResumeSnapshot({ appId }).then((result) => {
          if (!current || (isLatest && !isLatest())) return
          if (result.ok) setSnapshots((known) => ({ ...known, [appId]: result.data }))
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
        // 收信过程中可能刚出故障，先前读取的待回复封数不能盖掉新提醒。
        if (event.snapshot.appId === 'mail') mailCard.invalidate()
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

  // 没起来的也能点开，里面写着怎么办；这里先标出来。
  const shownApps = apps.status !== 'ready' ? apps : { status: 'ready' as const, data: keepFailedOpen(openApps(apps.data, openFeatures), failedFeatures) }
  for (const { appId } of failedApps(apps.status === 'ready' ? apps.data : [], failedFeatures)) attention[appId] = { kind: 'error', message: '暂时打不开' }

  function openApp(appId: AppCenterAppId) {
    const id = sidebarIdOf(appId)
    if (!id) return
    // 点进去就算看过了，下次回来不再标同一个错。
    for (const alert of snapshots[appId]?.recentAlerts ?? []) {
      if (!alert.acknowledged) void appCenter.acknowledgeAlert({ appId, alertId: alert.alertId }).catch(() => undefined)
    }
    navigate(id)
  }

  if (works && media && (media.kind === 'image' || media.kind === 'video')) {
    return (
      <HostWork
        api={works.api} workId={media.id} title={media.title} kind={media.kind}
        back={{ label: '以前的内容', onBack: close }} showToast={showToast} leavingAccount={false}
        onSaveAs={save}
        onShortcut={(shortcut) => {
          if (shortcut === 'back') close()
          else if (shortcut === 'settings' || shortcut === 'help') navigate(shortcut)
        }}
      />
    )
  }

  return (
    <AppCenterPage
      sessionRevision={0}
      history={history}
      apps={shownApps}
      attention={attention}
      works={pageWorks ?? (worksFailed ? { status: 'failed', message: `我的作品暂时打不开，${unavailableAdvice}` } : undefined)}
      onReloadApps={() => {
        setApps({ status: 'loading' })
        setAttempt((count) => count + 1)
      }}
      onReloadWorks={works ? () => works.reload() : undefined}
      onRecoverMetadata={works ? (recoveryId) => change(() => works.api.recoverMetadata({ recoveryId })) : undefined}
      onOpenApp={openApp}
      onOpenTeamwork={openFeatures.has('teamwork') ? () => navigate('teamwork') : undefined}
      onOpenWork={(workId) => navigate(workPageId(workId))}
      onSetInMyApps={(appId, inMyApps) => saver.set(appId, inMyApps)}
      onSetWorkInSidebar={(workId, inSidebar) => change(works ? () => works.api.setInSidebar({ workId, inSidebar }) : undefined)}
      onAddWork={(workId) => change(works ? () => works.api.addWork({ workId }) : undefined)}
      onImportPage={works ? (from) => importPage(works.api, from) : undefined}
      onRemoveWork={(workId) => change(works ? () => works.api.removeWork({ workId }) : undefined)}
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
