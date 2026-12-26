import { useState, type ReactNode } from 'react'
import type { AppCenterAppId } from '../../core/app-center-contract'
import type { SidebarApp } from '../app/types'
import { appCenterAttention, appCenterAttentionWithoutMail, appCenterItems, appCenterRecentWorks, appCenterWorks } from '../fixtures/app-center'
import { sidebarApps } from '../fixtures/shell'
import { appPresentations } from '../pages/app-center/app-presentation'
import { AppCenterPage } from '../pages/app-center/AppCenterPage'
import type { AppCenterWork } from '../pages/app-center/types'
import type { ToastMessage } from '../ui/Toast'
import type { AppCenterScenario } from './scenarios-app-center'

interface AppCenterPreviewOptions {
  scenario?: AppCenterScenario
  onOpen(sidebarId: string): void
  onNotify(toast: ToastMessage): void
}

/** 左侧栏示例数据里的编号跟接口里的不一样，对一下。 */
const sidebarIds: Readonly<Partial<Record<AppCenterAppId, string>>> = { workbench: 'coding', canvas: 'canvas', companion: 'bots', compare: 'group-chat', mail: 'mail' }

/** 应用中心的示例动作：都马上成功，左侧栏跟着变。 */
export function useAppCenterPreview({ scenario, onOpen, onNotify }: AppCenterPreviewOptions): { page: ReactNode; apps: ReadonlyArray<SidebarApp> } {
  const [items, setItems] = useState(appCenterItems)
  const [works, setWorks] = useState(appCenterWorks)
  const recent = appCenterRecentWorks.filter(({ id }) => !works.some((work) => work.id === id))

  const apps: ReadonlyArray<SidebarApp> = [
    ...sidebarApps.filter(({ id }) => items.some((item) => item.inMyApps && sidebarIds[item.appId] === id)),
    ...items.filter((item) => item.inMyApps && !sidebarIds[item.appId]).flatMap((item) => {
      const look = appPresentations.find(({ appId }) => appId === item.appId)
      return look ? [{ id: item.appId, label: item.displayName, icon: look.icon, background: look.background }] : []
    }),
    ...works.filter(({ inSidebar }) => inSidebar).map(({ id, title }) => ({ id: `work-${id}`, label: title, icon: 'wallet' as const, background: 'linear-gradient(150deg, #b9a77e, #7d6b42)' })),
  ]

  function notYet() {
    onNotify({ text: '这一步还没做' })
  }

  function changeWork(workId: string, change: Partial<AppCenterWork>) {
    setWorks((current) => current.map((work) => work.id === workId ? { ...work, ...change } : work))
  }

  const page = (
    <AppCenterPage
      sessionRevision={0}
      apps={{ status: 'ready', data: items }}
      attention={scenario?.withoutMail ? appCenterAttentionWithoutMail : appCenterAttention}
      works={{ status: 'ready', data: { added: works, recent } }}
      onReloadApps={() => setItems(appCenterItems)}
      onReloadWorks={() => setWorks(appCenterWorks)}
      onOpenApp={(appId) => {
        const id = sidebarIds[appId]
        if (id) onOpen(id)
        else notYet()
      }}
      onOpenWork={notYet}
      onSetInMyApps={(appId, inMyApps) => {
        setItems((current) => current.map((item) => item.appId === appId ? { ...item, inMyApps } : item))
        return { ok: true }
      }}
      onSetWorkInSidebar={(workId, inSidebar) => {
        changeWork(workId, { inSidebar })
        return { ok: true }
      }}
      onAddWork={(workId) => {
        const sample = appCenterWorks.find(({ id }) => id === workId)
        const option = appCenterRecentWorks.find(({ id }) => id === workId)
        if (!sample && !option) return { ok: false }
        setWorks((current) => [...current, sample ?? { id: workId, title: option?.title ?? '', inSidebar: false }])
        return { ok: true }
      }}
      onRemoveWork={(workId) => {
        setWorks((current) => current.filter(({ id }) => id !== workId))
        return { ok: true }
      }}
      onNotify={onNotify}
    />
  )
  return { page, apps }
}
