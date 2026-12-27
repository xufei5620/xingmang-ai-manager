import type { UsageRecordsQuery } from '../../../../core/usage-contract'
import type { DaySpan } from '../../../pages/settings/records/calendar'
import type { UsageRecordsFilter } from '../../../pages/settings/usage/usage-view'

/** 界面上的筛选换成接口认的。“退款”在界面上算一种扣费方式，接口那边是结果。 */
export function buildUsageQuery(filter: UsageRecordsFilter, span: DaySpan): UsageRecordsQuery {
  const { sourceId, model, billing, search, conversationId, page, pageSize } = filter
  return {
    span,
    ...(sourceId === null ? {} : { sourceId }),
    ...(model === null ? {} : { model }),
    ...(billing === null ? {} : billing === 'refunded' ? { outcome: 'refunded' as const } : { billing }),
    ...(search.trim() === '' ? {} : { search: search.trim() }),
    ...(conversationId === null ? {} : { conversationId }),
    page,
    pageSize,
  }
}
