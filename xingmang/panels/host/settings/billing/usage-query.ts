import type { UiResult } from '../../../../core/common'
import type { UsageRecordsQuery, UsageRequestsPage } from '../../../../core/usage-contract'
import type { DaySpan } from '../../../pages/settings/records/calendar'
import type { UsageRecordsFilter } from '../../../pages/settings/usage/usage-view'

export interface RecentRequest {
  readonly recordId: string
  readonly occurredAt: string
  readonly index: number
  readonly total: number
}

/** 概览停留超过半分钟后，明细可能已换了一批。总数差只用来猜页码，同秒、同号或没有请求号也只认记录编号。 */
export async function findRecentRequestPage(
  read: (query: UsageRecordsQuery) => Promise<UiResult<UsageRequestsPage>>,
  query: UsageRecordsQuery,
  recent: RecentRequest,
  current: () => boolean,
): Promise<UiResult<UsageRequestsPage>> {
  const first = await read(query)
  if (!first.ok || first.data.requests.some((row) => row.recordId === recent.recordId)) return first
  const { total, pageSize } = first.data
  const expected = 1 + Math.floor((total - recent.total + recent.index) / pageSize)
  const ranges = [{ low: 2, high: Math.ceil(total / pageSize) }]
  // 只保留最近一部分时，总数可能不变。按时间倒序二分：三类各 5000 笔、每页至少 20 笔，最多 750 页，二分只需 10 次。
  // 再给估算页和同秒跨页各留一次；若大量记录挤在同一秒，两侧都可能命中，不能为此遍历所有页。
  for (let attempt = 0; attempt < 12 && current(); attempt += 1) {
    const range = ranges.pop()
    if (!range || range.low > range.high) break
    const { low, high } = range
    const page = attempt === 0 ? Math.max(low, Math.min(expected, high)) : Math.floor((low + high) / 2)
    const result = await read({ ...query, page })
    if (!result.ok || result.data.requests.some((row) => row.recordId === recent.recordId)) return result
    const newest = result.data.requests[0]
    const oldest = result.data.requests.at(-1)
    if (oldest && page < high && recent.occurredAt <= oldest.occurredAt) ranges.push({ low: page + 1, high })
    if (newest && low < page && recent.occurredAt >= newest.occurredAt) ranges.push({ low, high: page - 1 })
  }
  return first
}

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
