import { useContext, useEffect, useState } from 'react'
import { settingTarget } from '../../app/settings-search-context'
import { billingToday, buildUsageOverview, listUsageEntries, queryUsage, usageEarliest, usageSources } from '../../fixtures/billing'
import { resolveDayRange, type DayRange } from '../../pages/settings/records/calendar'
import { defaultUsageFilter, type UsageRecordsFilter } from '../../pages/settings/usage/usage-view'
import { UsagePage, type UsagePageState } from '../../pages/settings/usage/UsagePage'
import { definePreviewPage, type PreviewContext } from '../preview-page'
import { monday } from '../sample-scenes'

interface UsageLook {
  start?: Partial<Omit<UsagePageState, 'filter'>> & { filter?: Partial<UsageRecordsFilter> }
  loading?: 'loading' | 'failed' | 'none'
  scrolledToEnd?: boolean
  supportsConversations?: boolean
}

function UsagePreview({ look, context }: { look: UsageLook; context: PreviewContext }) {
  const { start, loading, scrolledToEnd, supportsConversations = true } = look
  const search = useContext(settingTarget)
  const [state, setState] = useState<UsagePageState>({ range: { preset: 'last-7-days' }, shareBy: 'source', expandedId: null, ...start, tab: search?.tab === 'records' ? 'records' : start?.tab ?? 'overview', filter: { ...defaultUsageFilter, ...start?.filter } })
  const [phase, setPhase] = useState(loading)
  const span = resolveDayRange(state.range, billingToday) ?? { from: usageEarliest, to: billingToday }
  const overview = buildUsageOverview(span, supportsConversations)
  const inRange = queryUsage({ ...defaultUsageFilter, view: supportsConversations ? 'conversations' : 'requests' }, span, supportsConversations)
  const page = queryUsage(state.filter, span, supportsConversations)
  const failing = phase === 'loading' || phase === 'failed' ? { status: phase } as const : null

  useEffect(() => {
    if (!scrolledToEnd) return undefined
    const timer = window.setTimeout(() => document.querySelector('.rec-pager')?.parentElement?.scrollIntoView({ block: 'end' }))
    return () => window.clearTimeout(timer)
  }, [scrolledToEnd])

  function openRecord(id: string) {
    const all = listUsageEntries().filter(({ conversation }) => conversation.conversationId === id || id.length > 8)
    const index = queryUsage({ ...defaultUsageFilter, pageSize: 10_000 }, span)
    const position = 'conversations' in index ? index.conversations.findIndex(({ conversationId }) => conversationId === all[0]?.conversation.conversationId) : 0
    setState({ ...state, tab: 'records', expandedId: id, filter: { ...defaultUsageFilter, page: 1 + Math.floor(Math.max(0, position) / defaultUsageFilter.pageSize) } })
  }

  return (
    <UsagePage
      state={state}
      overview={failing && state.tab === 'overview' ? failing : { status: 'ready', overview: phase === 'none' ? { ...overview, earliestDay: null } : overview, recent: 'conversations' in inRange ? { conversations: inRange.conversations.slice(0, 7) } : { requests: inRange.requests.slice(0, 7) } }}
      records={failing ? { ...failing, known: page } : { status: 'ready', page }}
      sources={usageSources}
      today={billingToday}
      onStateChange={setState}
      onOpenRecord={openRecord}
      onOpenConversation={context.close}
      onCopy={() => context.notify({ text: '已复制' })}
      onExport={() => context.notify({ text: '已导出到“下载”文件夹', actionLabel: '打开' })}
      onRetry={() => setPhase(undefined)}
    />
  )
}

const lastMonth: DayRange = { preset: 'last-30-days' }

export default definePreviewPage<UsageLook>({
  id: 'usage',
  place: 'settings',
  data: {},
  scenarios: {
    设置_用量明细: { scene: monday },
    设置_用量明细_2近30天: { scene: monday, data: { start: { range: lastMonth, shareBy: 'model' } } },
    设置_用量明细_3使用记录: { scene: monday, data: { start: { tab: 'records' } } },
    设置_用量明细_4展开一条: { scene: monday, data: { start: { tab: 'records', expandedId: '0' } } },
    设置_用量明细_5按请求: { scene: monday, data: { start: { tab: 'records', range: lastMonth, filter: { view: 'requests' }, expandedId: listUsageEntries()[0]?.requests[1]?.recordId ?? null } } },
    设置_用量明细_6选择日期: { scene: monday, open: '时间', data: { start: { tab: 'records', range: { from: '2026-12-07', to: '2026-12-19' } } } },
    设置_用量明细_7按AI筛选: { scene: monday, data: { start: { tab: 'records', range: lastMonth, filter: { sourceId: 'canvas' } } } },
    设置_用量明细_8翻页: { scene: monday, data: { start: { tab: 'records', range: lastMonth, filter: { page: 3 } }, scrolledToEnd: true } },
    设置_用量明细_9没有结果: { scene: monday, data: { start: { tab: 'records', filter: { search: '会员海报' } } } },
    设置_用量明细_状态1加载中: { scene: monday, data: { start: { tab: 'records' }, loading: 'loading' } },
    设置_用量明细_状态2加载失败: { scene: monday, data: { start: { tab: 'records' }, loading: 'failed' } },
    设置_用量明细_状态3暂无记录: { scene: monday, data: { loading: 'none' } },
    设置_用量明细_深色: { theme: 'dark', scene: { ...monday, time: 'night' }, data: { start: { tab: 'records', range: lastMonth } } },
  },
  draw: (look, context) => <UsagePreview look={look} context={context} />,
})
