import type { UsageOverview as UsageOverviewData, UsageSourceId } from '../../../../core/usage-contract'
import { Segmented } from '../../../ui/controls'
import { addDays, resolveDayRange, type Day, type DayRange } from '../records/calendar'
import { EmptyRecords, RecordsFailed, RecordsSkeleton } from '../records/RecordParts'
import { SettingsPage } from '../../../app/SettingsDialog'
import { clearUsageFilter, type UsageRecordsFilter } from './usage-view'
import { UsageOverview, type RecentUsage } from './UsageOverview'
import { UsageRecords, type UsageRecordsData } from './UsageRecords'
import '../records/records.css'
import './usage.css'

export interface UsagePageState {
  tab: 'overview' | 'records'
  range: DayRange
  filter: UsageRecordsFilter
  /** “用量分布”按什么分。 */
  shareBy: 'source' | 'model'
  /** 展开的那一条的编号。 */
  expandedId: string | null
}

export type UsageOverviewState =
  | { status: 'loading' }
  | { status: 'failed'; message?: string }
  | { status: 'ready'; overview: UsageOverviewData; recent: RecentUsage }

export interface UsagePageProps {
  state: UsagePageState
  overview: UsageOverviewState
  records: UsageRecordsData
  sources: ReadonlyArray<UsageSourceId>
  today: Day
  onStateChange(state: UsagePageState): void
  /** 从概览点进某一条。它在第几页只有取数的那一层知道，所以由那边翻好页、展开。 */
  onOpenRecord(id: string): void
  onOpenConversation(id: string): void
  onCopy(text: string): void
  exporting?: boolean
  onExport(): void
  onRetry(): void
}

const tabs = [{ value: 'overview', label: '概览' }, { value: 'records', label: '使用记录' }] as const

export function UsagePage({ state, overview, records, sources, today, onStateChange, onOpenRecord, onOpenConversation, onCopy, exporting, onExport, onRetry }: UsagePageProps) {
  const { tab, range, filter, expandedId } = state
  const change = (next: Partial<UsagePageState>) => onStateChange({ ...state, expandedId: null, ...next })
  const ready = overview.status === 'ready' ? overview.overview : null
  const neverUsed = ready !== null && ready.earliestDay === null
  const earliest = ready?.earliestDay ?? addDays(today, -89)
  const span = resolveDayRange(range, today) ?? { from: earliest, to: today }
  const openFiltered = (picked: Partial<UsageRecordsFilter>, nextRange = range) => change({ tab: 'records', range: nextRange, filter: { ...clearUsageFilter(filter), ...picked } })
  const changeRange = (nextRange: DayRange) => change({ range: nextRange, filter: { ...filter, conversationId: null, page: 1 } })

  return (
    <SettingsPage section="usage" actions={<Segmented label="用量明细" options={tabs} value={tab} onChange={(next) => change({ tab: next })} />}>
      {neverUsed && <EmptyRecords title="暂无使用记录" />}
      {!neverUsed && tab === 'overview' && overview.status === 'loading' && <RecordsSkeleton rows={9} />}
      {!neverUsed && tab === 'overview' && overview.status === 'failed' && <RecordsFailed message={overview.message} onRetry={onRetry} />}
      {!neverUsed && tab === 'overview' && overview.status === 'ready' && (
        <UsageOverview
          overview={overview.overview}
          recent={overview.recent}
          range={range}
          span={span}
          today={today}
          earliest={earliest}
          shareBy={state.shareBy}
          onShareByChange={(shareBy) => change({ shareBy })}
          onRangeChange={changeRange}
          onOpenDays={(days) => openFiltered({}, days)}
          onOpenSource={(sourceId) => openFiltered({ sourceId })}
          onOpenModel={(model) => openFiltered({ model, view: 'requests' })}
          onOpenRecords={() => openFiltered({})}
          onOpenRecord={onOpenRecord}
        />
      )}
      {!neverUsed && tab === 'records' && (
        <UsageRecords
          data={overview.status === 'ready' ? records : { ...overview, known: null }}
          filter={filter}
          sources={sources}
          supportsConversations={ready?.capabilities.supportsConversations ?? false}
          currency={ready?.capabilities.currency ?? 'CNY'}
          range={range}
          today={today}
          earliest={earliest}
          expandedId={expandedId}
          onExpand={(id) => change({ expandedId: id })}
          onRangeChange={changeRange}
          onFilterChange={(next) => change({ filter: next })}
          onOpenConversation={onOpenConversation}
          onCopy={onCopy}
          exporting={exporting}
          onExport={onExport}
          onRetry={onRetry}
        />
      )}
    </SettingsPage>
  )
}
