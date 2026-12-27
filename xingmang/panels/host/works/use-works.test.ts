import { describe, expect, it, vi } from 'vitest'
import type { WorksDomainEvent, WorksOverview } from '../../../core/works-contract'
import type { WorksApi } from './HostWork'
import { findOpenWork, sidebarWorks, watchWorks } from './use-works'

function overview(...titles: string[]): WorksOverview {
  return { added: titles.map((title, index) => ({ id: `page-${index}`, title, kind: 'web', inSidebar: index === 0 })), recent: [], recentUnavailable: false }
}

function createApi() {
  const answers: Array<(overview: WorksOverview) => void> = []
  let listener: (event: WorksDomainEvent) => void = () => undefined
  const unsubscribe = vi.fn()
  return {
    api: {
      getWorks: () => new Promise((resolve) => { answers.push((data) => resolve({ ok: true, data })) }),
      subscribe(next: typeof listener) {
        listener = next
        return unsubscribe
      },
    } as Pick<WorksApi, 'getWorks' | 'subscribe'>,
    answers,
    unsubscribe,
    push: (event: WorksDomainEvent) => listener(event),
  }
}

describe('watching works', () => {
  it('reads again after a change and ignores the older answer that arrives last', async () => {
    const { api, answers, push } = createApi()
    const onOverview = vi.fn()
    watchWorks(api, onOverview, vi.fn())
    push({ type: 'view', workId: 'page-0', state: 'open', sessionRevision: 1 })
    expect(answers).toHaveLength(1)
    push({ type: 'changed', sessionRevision: 1 })
    answers[1](overview('新的'))
    answers[0](overview('旧的'))
    await Promise.resolve()
    await Promise.resolve()
    expect(onOverview.mock.calls).toEqual([[overview('新的')]])
  })

  it('says nothing more once stopped', async () => {
    const { api, answers, unsubscribe } = createApi()
    const onOverview = vi.fn()
    watchWorks(api, onOverview, vi.fn())()
    answers[0](overview('晚到的'))
    await Promise.resolve()
    await Promise.resolve()
    expect(onOverview).not.toHaveBeenCalled()
    expect(unsubscribe).toHaveBeenCalledOnce()
  })
})

describe('works in the sidebar', () => {
  const works = { api: {} as WorksApi, overview: { status: 'ready', data: overview('记账', '报名') } as const, reload: () => undefined }

  it('knows every work but keeps only the chosen ones there', () => {
    const { apps, pinnedIds } = sidebarWorks(works)
    expect(apps.map(({ id, label, icon }) => [id, label, icon])).toEqual([['work:page-0', '记账', 'app-window'], ['work:page-1', '报名', 'app-window']])
    expect(pinnedIds).toEqual(['work:page-0'])
    expect(sidebarWorks(null)).toEqual({ apps: [], pinnedIds: [] })
  })

  it('finds the open work only by its page id', () => {
    expect(findOpenWork(works, 'work:page-1')?.title).toBe('报名')
    expect(findOpenWork(works, 'page-1')).toBeUndefined()
    expect(findOpenWork({ ...works, overview: { status: 'loading' } }, 'work:page-1')).toBeUndefined()
  })
})
