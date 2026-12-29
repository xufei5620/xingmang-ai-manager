import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { settingsSearch, settingTarget } from '../../../app/settings-search-context'
import { uiOk } from '../result'
import type { UsageConversationsPage, UsageExportResult, UsageRequestsPage, UsageSourceId } from '../../../../core/usage-contract'
import { addDays, resolveDayRange } from '../../../pages/settings/records/calendar'
import { UsagePage, type UsageOverviewState, type UsagePageState } from '../../../pages/settings/usage/UsagePage'
import type { UsageRecordsData } from '../../../pages/settings/usage/UsageRecords'
import { clearUsageFilter, defaultUsageFilter } from '../../../pages/settings/usage/usage-view'
import { useLatestRequest } from '../../latest-request'
import { useHostActions } from '../../../pages/shared/use-host-actions'
import { defineSettingsPage, type HostSettingsProps } from '../define'
import { useLoaded } from '../use-loaded'
import { copyText } from './copy'
import type {} from './domains'
import { useToday } from './today'
import { buildUsageQuery, findRecentRequestPage, type RecentRequest } from './usage-query'

type OverviewValue = Pick<Extract<UsageOverviewState, { status: 'ready' }>, 'overview' | 'recent'> & { total: number }
type RecordsPage = UsageRequestsPage | UsageConversationsPage

const recentCount = 7
const searchDelayMs = 300
const defaultState: UsagePageState = { tab: 'overview', range: { preset: 'last-7-days' }, filter: { ...defaultUsageFilter, view: 'requests' }, shareBy: 'source', expandedId: null }

function useDelayed<T>(value: T, milliseconds: number): T {
  const [delayed, setDelayed] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setDelayed(value), milliseconds)
    return () => clearTimeout(timer)
  }, [value, milliseconds])
  return delayed
}

function UsageSettings({ domains, showToast }: HostSettingsProps<'usage'>) {
  const { usage } = domains
  const actions = useHostActions()
  const today = useToday()
  const target = useContext(settingTarget)
  const { setUsageConversations } = useContext(settingsSearch)
  const [state, setState] = useState<UsagePageState>(target?.tab === 'records' ? { ...defaultState, tab: 'records' } : defaultState)
  const [earliest, setEarliest] = useState<string | null>(null)
  const range = resolveDayRange(state.range, today)
  const from = range?.from ?? earliest ?? addDays(today, -89)
  const to = range?.to ?? today
  const span = useMemo(() => ({ from, to }), [from, to])

  const loadOverview = useCallback(async () => {
    const overview = await usage.getOverview({ span })
    if (!overview.ok) return overview
    const query = { span, page: 1, pageSize: recentCount }
    if (overview.data.capabilities.supportsConversations) {
      const recent = await usage.listConversations(query)
      return recent.ok ? uiOk({ overview: overview.data, recent: { conversations: recent.data.conversations }, total: recent.data.total }) : recent
    }
    const recent = await usage.listRequests(query)
    return recent.ok ? uiOk({ overview: overview.data, recent: { requests: recent.data.requests }, total: recent.data.total }) : recent
  }, [usage, span])
  const { data: overview, retry: retryOverview } = useLoaded<OverviewValue, string>(loadOverview, { retryOnReconnect: true })
  const ready = overview.status === 'ready' ? overview.value.overview : null
  const supportsConversations = ready?.capabilities.supportsConversations ?? false
  useEffect(() => {
    if (!ready) return
    setEarliest(ready.earliestDay)
    setUsageConversations(ready.capabilities.supportsConversations)
  }, [ready, setUsageConversations])

  // 用过哪些 AI 只往上加：换个短一点的日期，菜单里的选项不会跟着少。
  const [sources, setSources] = useState<readonly UsageSourceId[]>([])
  useEffect(() => {
    if (ready) setSources((current) => [...new Set([...current, ...ready.bySource.map(({ sourceId }) => sourceId)])])
  }, [ready])

  const lookup = useLatestRequest()
  const [recent, setRecent] = useState<RecentRequest | null>(null)
  const filter = useDelayed(state.filter, state.filter.search === defaultUsageFilter.search ? 0 : searchDelayMs)
  const settledFilter = filter === state.filter
  const listing = state.tab === 'records' && settledFilter
  const byConversation = supportsConversations && filter.view === 'conversations' && filter.model === null
  const loadRecords = useCallback(async () => {
    const current = lookup.begin()
    if (!listing) return uiOk(null)
    const query = buildUsageQuery(filter, span)
    if (byConversation) return usage.listConversations(query)
    if (!recent) return usage.listRequests(query)
    const result = await findRecentRequestPage(usage.listRequests, query, recent, current)
    if (current() && result.ok && !result.data.requests.some((row) => row.recordId === recent.recordId)) {
      showToast({ text: '暂时找不到这笔记录，请重新打开用量明细刷新。' })
    }
    return result
  }, [usage, span, filter, listing, byConversation, recent, lookup, showToast])
  const { data: records, retry: retryRecords } = useLoaded<RecordsPage | null, string>(loadRecords, { retryOnReconnect: true })

  // 翻页时合计不变，读新一页的这一会儿照旧写着；换了筛选就不知道了。
  const known = useRef<{ readonly key: string; readonly page: RecordsPage } | null>(null)
  const totalsKey = JSON.stringify([span, { ...state.filter, page: 1, pageSize: 1 }])
  if (settledFilter && records.status === 'ready' && records.value) known.current = { key: totalsKey, page: records.value }
  const knownPage = known.current?.key === totalsKey ? known.current.page : null
  const recordsData: UsageRecordsData = settledFilter && records.status === 'ready' && records.value
    ? { status: 'ready', page: records.value }
    : settledFilter && records.status === 'failed' ? { ...records, known: knownPage } : { status: 'loading', known: knownPage }

  const overviewState: UsageOverviewState = overview.status === 'ready'
    ? { status: 'ready', overview: overview.value.overview, recent: overview.value.recent }
    : overview

  function openRecord(id: string) {
    if (overview.status !== 'ready') return
    const { recent, total } = overview.value
    if ('requests' in recent) {
      const index = recent.requests.findIndex((row) => row.recordId === id)
      const request = recent.requests[index]
      if (!request) return
      setRecent({ recordId: id, occurredAt: request.occurredAt, index, total })
    }
    setState({ ...state, tab: 'records', expandedId: id, filter: { ...clearUsageFilter(state.filter), view: supportsConversations ? 'conversations' : 'requests' } })
  }

  // 直接用定位时读到的那一页，展开或收起也不重查。客户翻页、换条件或离开后就不再追这笔。
  const shown = recent && recordsData.status === 'ready'
    ? { ...state, filter: { ...state.filter, page: recordsData.page.page } }
    : state
  function changeState(next: UsagePageState) {
    if (next.tab === state.tab && next.filter === shown.filter) return setState({ ...next, filter: state.filter })
    lookup.invalidate()
    setRecent(null)
    setState(next)
  }

  async function exportRecords() {
    const { page: _page, pageSize: _pageSize, ...query } = buildUsageQuery(state.filter, span)
    const result = await actions.run<{ ok: true; data: UsageExportResult }>('export', async () => {
      const reply = await usage.exportRecords(query)
      return reply.ok ? reply : { ok: false, message: reply.error.customerMessage }
    }, '用量明细未能导出，请稍后重试。')
    if (!result) return
    if (!result.ok) return showToast({ text: result.message })
    if (result.data.saved) showToast({ text: `已导出 ${result.data.rowCount} 条，文件名 ${result.data.fileName}` })
  }

  return (
    <UsagePage
      state={shown}
      overview={overviewState}
      records={recordsData}
      sources={sources}
      today={today}
      onStateChange={changeState}
      onOpenRecord={openRecord}
      onOpenConversation={() => undefined}
      onCopy={(text) => copyText(text, showToast)}
      exporting={actions.isBusy('export')}
      onExport={() => void exportRecords()}
      onRetry={() => {
        if (overview.status === 'failed') retryOverview()
        if (listing && records.status === 'failed') retryRecords()
      }}
    />
  )
}

export const usageSettings = defineSettingsPage({ section: 'usage', requires: ['usage'], Page: UsageSettings })
