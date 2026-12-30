import { useEffect, useState } from 'react'
import type { WorksOverview } from '../../../core/works-contract'
import type { WorkPageId } from '../../app/features'
import type { SidebarApp } from '../../app/types'
import type { LoadState } from '../../pages/shared/load-state'
import { workLooks, type WorksApi } from './HostWork'

/** 应用中心、左侧栏和打开以后的那一页用同一份。 */
export interface WorksView {
  readonly api: WorksApi
  readonly overview: LoadState<WorksOverview>
  reload(): void
}

/** 先听着再去读。变一次重读一次，只认最后一次读到的；读不到时手上原来的留着。 */
export function watchWorks(
  api: Pick<WorksApi, 'getWorks' | 'subscribe'>,
  onOverview: (overview: WorksOverview) => void,
  onError: (message?: string) => void,
  onReading?: () => void,
): () => void {
  let latest = 0
  function read(): void {
    latest += 1
    const mine = latest
    onReading?.()
    void api.getWorks()
      .then((result) => {
        if (mine !== latest) return
        if (result.ok) onOverview(result.data)
        else onError(result.error.customerMessage)
      })
      .catch(() => { if (mine === latest) onError() })
  }
  const unsubscribe = api.subscribe((event) => { if (event.type === 'changed') read() })
  read()
  // 刚生成的图片、视频不会叫一声，切回来时补看一眼。
  if (typeof window !== 'undefined') window.addEventListener('focus', read)
  return () => {
    latest = -1
    unsubscribe()
    if (typeof window !== 'undefined') window.removeEventListener('focus', read)
  }
}

/** 没登录、这一块没接通时 `api` 是 null，哪里都不显示。换了人马上清空，同一个人续期不闪。 */
export function useWorks(api: WorksApi | null, owner: string | null, inAppCenter: boolean): WorksView | null {
  const [known, setKnown] = useState<{ readonly owner: string | null; readonly overview: LoadState<WorksOverview> }>({ owner, overview: { status: 'loading' } })
  const [attempt, setAttempt] = useState(0)
  // 图片、视频是在别的页面生成的，进应用中心时再读一次。
  useEffect(() => {
    if (!api) return undefined
    return watchWorks(
      api,
      (data) => setKnown({ owner, overview: { status: 'ready', data } }),
      (message) => setKnown((previous) => previous.owner === owner && previous.overview.status === 'ready' ? previous : { owner, overview: { status: 'failed', message } }),
      // 旧卡片可以留着，重读前的确认不能留。尤其这次读不到时，不能沿用上次的损坏判断。
      () => setKnown((previous) => {
        const { overview } = previous
        if (previous.owner !== owner || overview.status !== 'ready' || !overview.data.metadataRecoveryId) return previous
        return { owner, overview: { status: 'ready', data: { ...overview.data, metadataRecoveryId: undefined } } }
      }),
    )
  }, [api, owner, attempt, inAppCenter])
  if (!api) return null
  return {
    api,
    overview: known.owner === owner ? known.overview : { status: 'loading' },
    reload() {
      setKnown({ owner, overview: { status: 'loading' } })
      setAttempt((count) => count + 1)
    },
  }
}

export function workPageId(workId: string): WorkPageId {
  return `work:${workId}`
}

/** 现在打开的是哪个作品。不是作品页、名单还没读到、已经移除的都是 undefined。 */
export function findOpenWork(works: WorksView | null, pageId: string) {
  return works?.overview.status === 'ready' ? works.overview.data.added.find(({ id }) => workPageId(id) === pageId) : undefined
}

/** 客户放进左侧栏的，加上正打开着的那一个。底色浅，图标用深色。 */
export function sidebarWorks(works: WorksView | null): { readonly apps: readonly SidebarApp[]; readonly pinnedIds: readonly string[] } {
  if (works?.overview.status !== 'ready') return { apps: [], pinnedIds: [] }
  const { added } = works.overview.data
  return {
    apps: added.map(({ id, title, kind }) => ({ id: workPageId(id), label: title, color: '#22375a', ...workLooks[kind] })),
    pinnedIds: added.filter(({ inSidebar }) => inSidebar).map(({ id }) => workPageId(id)),
  }
}
