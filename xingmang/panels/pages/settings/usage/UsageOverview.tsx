import type { CSSProperties } from 'react'
import type { UsageConversation, UsageDaySpan, UsageOverview as UsageOverviewData, UsageRequest, UsageSourceId } from '../../../../core/usage-contract'
import { classNames } from '../../../ui/class-names'
import { Segmented } from '../../../ui/controls'
import { Icon } from '../../../ui/Icon'
import type { Day, DayRange } from '../records/calendar'
import { DayRangeChip } from '../records/DayRangeMenu'
import { formatMoney, formatSpent, type Currency } from '../records/money'
import { EmptyRecords, SectionTitle } from '../records/RecordParts'
import { buildUsageChart, type UsageChart } from './usage-chart'
import { describePartialUsage, summarizeShares, type UsageShare } from './usage-view'
import { UsageConversationRow, UsageRequestRow } from './UsageRows'
import { UsageCircle, UsageMark, describeUsageSource } from './UsageSource'

const shareOptions = [{ value: 'source', label: 'AI' }, { value: 'model', label: '模型' }] as const

function UsageBars({ chart, tall, currency, onOpenDays }: { chart: UsageChart; tall: boolean; currency: Currency; onOpenDays(span: UsageDaySpan): void }) {
  const height = tall ? 196 : 152
  const scale: CSSProperties = { height: height + 30, '--chart-height': `${height}px`, '--bar-width': `${chart.barWidth}px` }
  return (
    <div className="usage-chart" style={scale}>
      {chart.gridLines.map((value) => (
        <div key={value} className={classNames('usage-grid-line', value === 0 && 'base')} style={{ top: height - value / chart.maximum * height }}>
          <span>{value ? formatMoney(value, currency, chart.maximum / (chart.gridLines.length - 1) < 1 ? 1 : 0) : '0'}</span><i />
        </div>
      ))}
      <div className="usage-bars">
        {chart.bars.map((bar) => (
          <button
            key={bar.label}
            type="button"
            className={classNames(bar.alwaysLabeled && 'labeled')}
            aria-label={`${bar.label} ${formatMoney(bar.amount, currency)}`}
            disabled={!bar.amount}
            onClick={() => onOpenDays(bar.span)}
          >
            <span style={{ bottom: bar.ratio * height + 4 }}>{chart.namesBars && <em>{bar.label}</em>}{formatSpent(bar.amount, currency)}</span>
            <i style={{ height: bar.amount ? Math.max(2, bar.ratio * height) : 0 }} />
            {bar.showAxisLabel && <small className={classNames(bar.isToday && 'today')}>{bar.axisLabel}</small>}
          </button>
        ))}
      </div>
    </div>
  )
}

function ShareRow({ share, highest, currency, onOpen }: { share: UsageShare | { amount: number }; highest: number; currency: Currency; onOpen(): void }) {
  const known = 'sourceId' in share ? share : null
  return (
    <button type="button" className="usage-share" onClick={onOpen}>
      <span className="usage-share-name">
        {known ? <UsageMark sourceId={known.sourceId} size={26} /> : <UsageCircle size={26}><Icon name="ellipsis" size={15} /></UsageCircle>}
        <span>{known ? known.model ?? describeUsageSource(known.sourceId) : '其他'}</span>
        <b>{formatSpent(share.amount, currency)}</b>
      </span>
      <span className="usage-share-bar"><i style={{ width: `${share.amount / highest * 100}%` }} /></span>
    </button>
  )
}

export type RecentUsage = { conversations: ReadonlyArray<UsageConversation> } | { requests: ReadonlyArray<UsageRequest> }

interface UsageOverviewProps {
  overview: UsageOverviewData
  recent: RecentUsage
  range: DayRange
  span: UsageDaySpan
  today: Day
  earliest: Day
  shareBy: 'source' | 'model'
  onShareByChange(shareBy: 'source' | 'model'): void
  onRangeChange(range: DayRange): void
  onOpenDays(span: UsageDaySpan): void
  onOpenSource(sourceId: UsageSourceId): void
  onOpenModel(model: string): void
  onOpenRecords(): void
  onOpenRecord(id: string): void
}

export function UsageOverview({ overview, recent, range, span, today, earliest, shareBy, onShareByChange, onRangeChange, onOpenDays, onOpenSource, onOpenModel, onOpenRecords, onOpenRecord }: UsageOverviewProps) {
  const { currency } = overview.capabilities
  const summary = summarizeShares(shareBy === 'source'
    ? overview.bySource.map(({ sourceId, amount }) => ({ key: sourceId, sourceId, amount, model: null }))
    : overview.byModel.map(({ model, sourceId, amount }) => ({ key: model, sourceId, amount, model })))
  const rowCount = summary.shares.length + (summary.restAmount === null ? 0 : 1)
  const recentCount = 'conversations' in recent ? recent.conversations.length : recent.requests.length
  return (
    <>
      {overview.coveredFrom && <p className="usage-partial">{describePartialUsage(overview.coveredFrom, today)}</p>}
      <div className="usage-overview">
        <div className="rec-card usage-total">
          <div>
            <span><small>总用量</small><b>{formatSpent(overview.totalAmount, currency)}</b></span>
            <DayRangeChip range={range} today={today} earliest={earliest} onChange={onRangeChange} />
          </div>
          <UsageBars chart={buildUsageChart({ span, today, daily: overview.daily, hourly: overview.hourly })} tall={rowCount > 4} currency={currency} onOpenDays={onOpenDays} />
        </div>
        <div className="rec-card usage-shares">
          <div>
            <b>用量分布</b>
            <Segmented label="用量分布" options={shareOptions} value={shareBy} onChange={(next) => onShareByChange(next)} />
          </div>
          {summary.shares.map((share) => (
            <ShareRow key={share.key} share={share} highest={summary.highest} currency={currency} onOpen={() => share.model === null ? onOpenSource(share.sourceId) : onOpenModel(share.model)} />
          ))}
          {summary.restAmount !== null && <ShareRow share={{ amount: summary.restAmount }} highest={summary.highest} currency={currency} onOpen={onOpenRecords} />}
          {rowCount === 0 && <p>暂无用量</p>}
        </div>
      </div>
      <SectionTitle title="最近使用" onShowAll={onOpenRecords} />
      {recentCount === 0
        ? <EmptyRecords title="暂无使用记录" short />
        : (
            <div className={classNames('rec-card rec-table', 'conversations' in recent ? 'usage-conversations' : 'usage-requests')}>
              {'conversations' in recent
                ? recent.conversations.map((conversation) => (
                    <UsageConversationRow key={conversation.conversationId} conversation={conversation} currency={currency} recentTo={today} expanded={false} onToggle={() => onOpenRecord(conversation.conversationId)} onOpenConversation={onOpenRecord} onShowRequests={onOpenRecord} />
                  ))
                : recent.requests.map((request) => (
                    <UsageRequestRow key={request.recordId} request={request} currency={currency} recentTo={today} expanded={false} onToggle={() => onOpenRecord(request.recordId)} onCopy={onOpenRecord} />
                  ))}
            </div>
          )}
    </>
  )
}
