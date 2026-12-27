import { useState } from 'react'
import type { AppCenterAppId } from '../../../core/app-center-contract'
import { appCenterAttention, appCenterAttentionWithoutMail, appCenterItems, appCenterRecentWorks, appCenterWorks } from '../../fixtures/app-center'
import { sampleCounts } from '../../fixtures/shell'
import { sidebarIdOf } from '../../pages/app-center/app-presentation'
import { AppCenterPage } from '../../pages/app-center/AppCenterPage'
import type { AppAttention, AppCenterWork } from '../../pages/app-center/types'
import { definePreviewPage, type PreviewContext } from '../preview-page'

type Attention = Readonly<Partial<Record<AppCenterAppId, AppAttention>>>

/** 应用中心的示例动作：都马上成功，左侧栏跟着变。 */
function AppCenterPreview({ attention, context }: { attention: Attention; context: PreviewContext }) {
  const { pinnedAppIds, onPinnedAppsChange, goTo, notify, notYet } = context
  const [works, setWorks] = useState(appCenterWorks)
  const items = appCenterItems.map((item) => ({ ...item, inMyApps: pinnedAppIds.includes(sidebarIdOf(item.appId) ?? '') }))
  const recent = appCenterRecentWorks.filter(({ id }) => !works.some((work) => work.id === id))

  function changeWork(workId: string, change: Partial<AppCenterWork>) {
    setWorks((current) => current.map((work) => work.id === workId ? { ...work, ...change } : work))
  }

  return (
    <AppCenterPage
      sessionRevision={0}
      apps={{ status: 'ready', data: items }}
      attention={attention}
      works={{ status: 'ready', data: { added: works, recent } }}
      onReloadApps={notYet}
      onReloadWorks={() => setWorks(appCenterWorks)}
      onOpenApp={(appId) => {
        const id = sidebarIdOf(appId)
        if (id) goTo(id)
      }}
      onOpenWork={notYet}
      onSetInMyApps={(appId, inMyApps) => {
        const id = sidebarIdOf(appId)
        if (!id) return { ok: false }
        onPinnedAppsChange(inMyApps ? [...pinnedAppIds, id] : pinnedAppIds.filter((pinned) => pinned !== id))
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
        setWorks((current) => [...current, sample ?? { id: workId, title: option?.title ?? '', kind: 'web', icon: option?.icon ?? 'app-window', background: '#e9e8f3', inSidebar: false }])
        return { ok: true }
      }}
      onRemoveWork={(workId) => {
        setWorks((current) => current.filter(({ id }) => id !== workId))
        return { ok: true }
      }}
      onNotify={notify}
    />
  )
}

export default definePreviewPage<Attention>({
  id: 'apps',
  place: 'main',
  data: appCenterAttention,
  scenarios: {
    应用中心: { counts: sampleCounts },
    应用中心_未连接邮箱: { data: appCenterAttentionWithoutMail, counts: { ...sampleCounts, bots: 2 } },
    应用中心_添加作品: { open: '添加作品', counts: sampleCounts },
    应用中心_深色: { theme: 'dark', counts: sampleCounts },
  },
  draw: (attention, context) => <AppCenterPreview attention={attention} context={context} />,
})
