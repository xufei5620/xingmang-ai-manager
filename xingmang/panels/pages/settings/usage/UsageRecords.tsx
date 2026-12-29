import { Fragment, type ReactNode } from 'react'
import type { UsageConversationsPage, UsageRequestsPage, UsageSourceId } from '../../../../core/usage-contract'
import { classNames } from '../../../ui/class-names'
import { Button, Segmented } from '../../../ui/controls'
import { Icon } from '../../../ui/Icon'
import { addDays, describeRecentDay, describeWeekday, toLocalDay, type Day, type DayRange } from '../records/calendar'
import { DayRangeChip } from '../records/DayRangeMenu'
import { ChoiceMenu, FilterChip } from '../records/FilterMenu'
import { formatCount, formatMoney, formatSpent, type Currency } from '../records/money'
import { Pager } from '../records/Pager'
import { EmptyRecords, ExportButton, RecordTableHead, RecordsFailed, RecordsSkeleton, SearchBox, type RecordsFailure } from '../records/RecordParts'
import { billingFilterLabels, clearUsageFilter, describePartialUsage, describeUsageAmount, describeUsageTitle, isUsageFiltered, refineUsageFilter, type UsageBillingFilter, type UsageRecordsFilter } from './usage-view'
import { UsageConversationRow, UsageRequestRow } from './UsageRows'
import { UsageCircle, UsageMark, describeUsageSource } from './UsageSource'

type UsageRecordsPage = UsageConversationsPage | UsageRequestsPage

export type UsageRecordsData =
  /** known 是同一批筛选条件下已经知道的合计；不知道就传 null，写“—”。 */
  | (({ status: 'loading' } | RecordsFailure) & { known: UsageRecordsPage | null })
  | { status: 'ready'; page: UsageRecordsPage }

interface UsageRecordsProps {
  data: UsageRecordsData
  filter: UsageRecordsFilter
  /** 这个账号用过哪些，菜单里就列哪些。 */
  sources: ReadonlyArray<UsageSourceId>
  supportsConversations: boolean
  currency: Currency
  range: DayRange
  today: Day
  earliest: Day
  expandedId: string | null
  onExpand(id: string | null): void
  onRangeChange(range: DayRange): void
  onFilterChange(filter: UsageRecordsFilter): void
  onOpenConversation(id: string): void
  onCopy(text: string): void
  exporting?: boolean
  onExport(): void
  onRetry(): void
}

const billingFilters = Object.keys(billingFilterLabels) as ReadonlyArray<UsageBillingFilter>
const conversationColumns = ['时间', '内容', 'AI', '请求', '扣费方式', '金额']
const requestColumns = ['时间', '内容', '模型', '输入 / 输出 tokens', '扣费方式', '金额']

function describeFocus(page: UsageRecordsPage): string | null {
  if ('conversations' in page) {
    const [conversation] = page.conversations
    return conversation ? describeUsageTitle(conversation).text : null
  }
  const [request] = page.requests
  return request ? describeUsageTitle({ origin: request.origin, sourceId: request.sourceId, title: request.conversationTitle, keyName: request.keyName }).text : null
}

function DayDivider({ day, today, total }: { day: Day; today: Day; total: string }) {
  const named = day >= addDays(today, -1)
  return <div className="rec-day"><b>{describeRecentDay(day, today)}{!named && <span>{describeWeekday(day)}</span>}</b><span>{total}</span></div>
}

export function UsageRecords({ data, filter, sources, supportsConversations, currency, range, today, earliest, expandedId, onExpand, onRangeChange, onFilterChange, onOpenConversation, onCopy, exporting, onExport, onRetry }: UsageRecordsProps) {
  const page = data.status === 'ready' ? data.page : null
  const counted = page ?? (data.status === 'ready' ? null : data.known)
  const refine = (change: Parameters<typeof refineUsageFilter>[1]) => onFilterChange(refineUsageFilter(filter, change))
  const clear = () => onFilterChange(clearUsageFilter(filter))
  const filtered = isUsageFiltered(filter)
  const dayTotals = new Map(page?.dayTotals.map(({ day, amount }) => [day, amount]))
  const focus = counted && filter.conversationId !== null ? describeFocus(counted) : null
  const volume = counted && (filter.sourceId === 'canvas' ? `${formatCount(counted.imageCount)} 张图片` : `${formatCount(counted.requestCount)} 次请求`)

  function divide<TRow>(rows: ReadonlyArray<TRow>, dayOf: (row: TRow) => Day, keyOf: (row: TRow) => string, draw: (row: TRow) => ReactNode) {
    return rows.map((row, index) => {
      const day = dayOf(row)
      const previous = rows[index - 1]
      const startsDay = previous === undefined || dayOf(previous) !== day
      const total = dayTotals.get(day)
      return (
        <Fragment key={keyOf(row)}>
          {startsDay && <DayDivider day={day} today={today} total={total === undefined ? '' : total === 0 ? formatMoney(0, currency) : describeUsageAmount(total, currency)} />}
          {draw(row)}
        </Fragment>
      )
    })
  }

  return (
    <>
      <div className="rec-filters">
        <DayRangeChip range={range} today={today} earliest={earliest} onChange={onRangeChange} />
        <FilterChip
          name="AI"
          label={filter.model ?? (filter.sourceId ? describeUsageSource(filter.sourceId) : '全部 AI')}
          active={filter.model !== null || filter.sourceId !== null}
          menuWidth={220}
          menu={(close) => (
            <ChoiceMenu
              options={[
                { value: null, label: '全部 AI', mark: <UsageCircle size={24}><Icon name="bot" size={15} /></UsageCircle> },
                ...sources.map((sourceId) => ({ value: sourceId, label: describeUsageSource(sourceId), mark: <UsageMark sourceId={sourceId} /> })),
              ]}
              value={filter.sourceId}
              onChoose={(sourceId) => { close(); refine({ sourceId, model: null, conversationId: null }) }}
            />
          )}
        />
        <FilterChip
          name="扣费方式"
          label={filter.billing ? billingFilterLabels[filter.billing] : '全部扣费方式'}
          active={filter.billing !== null}
          menuWidth={200}
          menu={(close) => (
            <ChoiceMenu
              options={[{ value: null, label: '全部扣费方式' }, ...billingFilters.map((value) => ({ value, label: billingFilterLabels[value] }))]}
              value={filter.billing}
              onChoose={(billing) => { close(); refine({ billing, conversationId: null }) }}
            />
          )}
        />
        <SearchBox placeholder={supportsConversations ? '搜索对话或请求编号' : '搜索请求编号'} value={filter.search} onChange={(search) => refine({ search, conversationId: null })} />
        <ExportButton disabled={!page?.total} exporting={exporting} onExport={onExport} />
      </div>
      <div className="rec-summary">
        <b>{counted ? formatSpent(counted.totalAmount, currency) : '—'}</b>
        {exporting && <small role="status">正在导出</small>}
        <span>
          {counted && (focus ? `${focus}，` : counted.conversationCount === null ? '' : `${formatCount(counted.conversationCount)} 个对话，`)}{volume}
          {filtered && <Button variant="quiet" onClick={clear}>清除筛选</Button>}
        </span>
        {supportsConversations && filter.model === null && (
          <Segmented label="怎么列" options={[{ value: 'conversations', label: '按对话' }, { value: 'requests', label: '按请求' }]} value={filter.view} onChange={(view) => refine({ view })} />
        )}
      </div>
      {page?.coveredFrom && <p className="usage-partial">{describePartialUsage(page.coveredFrom, today)}</p>}
      {data.status === 'loading' && <RecordsSkeleton rows={8} />}
      {data.status === 'failed' && <RecordsFailed message={data.message} onRetry={onRetry} />}
      {page?.total === 0 && <EmptyRecords title="没有符合条件的记录">{filtered && <Button onClick={clear}>清除筛选</Button>}</EmptyRecords>}
      {page && page.total > 0 && (
        <div className={classNames('rec-card rec-table', 'conversations' in page ? 'usage-conversations' : 'usage-requests')}>
          <RecordTableHead columns={'conversations' in page ? conversationColumns : requestColumns} />
          {'conversations' in page
            ? divide(page.conversations, ({ lastUsedAt }) => toLocalDay(lastUsedAt), ({ conversationId }) => conversationId, (conversation) => (
                <UsageConversationRow
                  conversation={conversation}
                  currency={currency}
                  expanded={expandedId === conversation.conversationId}
                  onToggle={() => onExpand(expandedId === conversation.conversationId ? null : conversation.conversationId)}
                  onOpenConversation={onOpenConversation}
                  onShowRequests={(conversationId) => refine({ conversationId, view: 'requests' })}
                />
              ))
            : divide(page.requests, ({ occurredAt }) => toLocalDay(occurredAt), ({ recordId }) => recordId, (request) => (
                <UsageRequestRow
                  request={request}
                  currency={currency}
                  expanded={expandedId === request.recordId}
                  onToggle={() => onExpand(expandedId === request.recordId ? null : request.recordId)}
                  onCopy={onCopy}
                />
              ))}
        </div>
      )}
      {page && page.total > 0 && <Pager total={page.total} page={filter.page} pageSize={filter.pageSize} onChange={(next, pageSize) => onFilterChange({ ...filter, page: next, pageSize })} />}
    </>
  )
}
