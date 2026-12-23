import { describe, expect, it } from 'vitest'
import type { AccountDashboardData } from '../../../../electron/ipc-contract'
import { usageDetailFixture } from '../../testing/usage-fixture'
import { spendSegmentQuery } from './account-center'
import {
  frequentModels,
  priceListCells,
  priceListMoney,
  mergeDashboards,
  modelShares,
  modelShareTitle,
  quickFilterQuery,
  sub2ApiFilterId,
  sub2ApiUsageFilterFields,
  usageBillingSource,
  usageCalendarNote,
  usageChartScale,
  usageCost,
  usageCostShown,
  usageDailyAverageText,
  usageEmptyText,
  usageFailedFree,
  usageHourBlocks,
  usageQuotaCost,
  usageRangeStart,
  usageSegments,
  usageStatus,
  usageTickText,
} from './usage'

// 本机时间构造，换了时区跑结果也一样。
const now = new Date(2026, 9, 15, 10, 30)
const seconds = (date: Date) => Math.floor(date.getTime() / 1000)

describe('usage billing source', () => {
  it('uses only the recorded charge source, even if the group or model looks like a subscription', () => {
    const record = usageDetailFixture('missing')
    record.modelName = 'fixture-async-video'
    expect(usageBillingSource(record)).toBe('不确定')
    record.details.billingType = null
    record.details.subscriptionPlanTitle = '测试套餐 A'
    expect(usageBillingSource(record)).toBe('不确定')
    record.details.billingType = 'balance'
    expect(usageBillingSource(record)).toBe('API')
    record.details.billingType = 'subscription'
    expect(usageBillingSource(record)).toBe('订阅 · 测试套餐 A')
    delete record.details.subscriptionPlanTitle
    expect(usageBillingSource(record)).toBe('订阅')
  })

  it('distinguishes paid failures from refunds, top-ups, and free calls on new-api', () => {
    const record = usageDetailFixture('missing')
    record.details.billingType = 'subscription'
    for (const type of [1, 3, 4, 6, 7]) {
      expect(usageBillingSource({ ...record, type })).toBe('—')
    }
    for (const type of [2, 5]) {
      expect(usageBillingSource({ ...record, type, quota: 0 })).toBe('—')
      expect(usageBillingSource({ ...record, type, quota: 0.0001 })).toBe('订阅')
    }
  })

  it.each([
    { actual: null, total: null, billingType: undefined, source: '不确定' },
    { actual: null, total: null, billingType: null, source: '不确定' },
    { actual: null, total: 0.75, billingType: null, source: '不确定' },
    { actual: null, total: null, billingType: 'balance', source: 'API' },
    { actual: null, total: null, billingType: 'subscription', source: '订阅' },
    { actual: 0, total: 0.5, billingType: 'balance', source: '—' },
    { actual: 0.05, total: 0.1, billingType: 'subscription', source: '订阅' },
    { actual: 0.05, total: 0.1, billingType: null, source: '不确定' },
  ] as const)('shows $source for Sub2API billing type $billingType with actual $actual and total $total', ({ actual, total, billingType, source }) => {
    const record = usageDetailFixture('sub2-missing')
    record.quota = actual ?? total ?? 0
    record.details.costs!.actual = actual
    record.details.costs!.total = total
    record.details.billingType = billingType
    expect(usageBillingSource(record)).toBe(source)
  })

  it('keeps the Sub2API filter values while matching the call list labels', () => {
    expect(sub2ApiUsageFilterFields.find((field) => field.key === 'billingType')).toEqual({
      key: 'billingType', label: '扣费来源', options: [
        { value: '', label: '全部来源' }, { value: '0', label: 'API' }, { value: '1', label: '订阅' },
      ],
    })
  })
})

function dashboard(quota: number, models: Array<[string, number, number]>): AccountDashboardData {
  return {
    startTimestamp: 0,
    endTimestamp: 0,
    discardedCount: 0,
    quota,
    count: models.reduce((sum, [, count]) => sum + count, 0),
    tokens: 1000,
    models: models.map(([model, count, modelQuota]) => ({ model, count, tokens: 500, quota: modelQuota })),
    buckets: [],
    coverage: 'range',
  }
}

function bucket(at: Date, quota: number): AccountDashboardData['buckets'][number] {
  return { timestamp: seconds(at), quota, count: 1, tokens: 10, models: {} }
}

describe('usage', () => {
  it('starts the day ranges at local midnight and the 24 hour range no later than a day ago', () => {
    expect(usageRangeStart('1', now)).toBeLessThanOrEqual(seconds(now) - 86_400)
    expect(usageRangeStart('7', now)).toBe(seconds(new Date(2026, 9, 9)))
    expect(usageRangeStart('30', now)).toBe(seconds(new Date(2026, 8, 16)))
  })

  it('backs the 24 hour range off to the whole hour so the oldest hourly row still comes back', () => {
    // new-api 把看板数据记在整点上（created_at - created_at % 3600），只回 created_at >= 起点的行。
    const at = new Date(Date.UTC(2026, 9, 15, 2, 34, 55))
    const start = usageRangeStart('1', at)
    expect(start).toBe(Date.UTC(2026, 9, 14, 2) / 1000)
    const used = seconds(at) - 86_400 + 60
    expect(used - used % 3_600).toBeGreaterThanOrEqual(start)
    expect(usageRangeStart('1', new Date(Date.UTC(2026, 9, 15, 2)))).toBe(Date.UTC(2026, 9, 14, 2) / 1000)
  })

  it('gives the week one bar per local day, titled like the overview without the amount', () => {
    const days = usageSegments('7', now)
    expect(days).toHaveLength(7)
    expect(days[6]).toMatchObject({ label: '今天', start: new Date(2026, 9, 15).getTime(), end: now.getTime() })
    expect(days[6].title).toBe('10月15日 周四')
    expect(days[0].start).toBe(new Date(2026, 9, 9).getTime())
  })

  it('gives the month one bar per week counted back from today, the oldest one shorter', () => {
    const weeks = usageSegments('30', now)
    expect(weeks).toHaveLength(5)
    expect(weeks[4]).toMatchObject({ label: '10/9', title: '10月9日至10月15日', end: now.getTime() })
    expect(weeks[0]).toMatchObject({ label: '9/16', title: '9月16日至9月17日' })
    expect(weeks[1].start).toBe(weeks[0].end)
  })

  it('never counts the second where two bars meet twice', () => {
    const [first, second] = usageSegments('7', now)
    const a = spendSegmentQuery(first, false)
    const b = spendSegmentQuery(second, false)
    expect(a.endTimestamp).toBe(b.startTimestamp - 1)
    expect(spendSegmentQuery({ start: 0, end: now.getTime() }, true).endTimestamp).toBe(seconds(now))
  })

  it('folds hourly buckets into four hour blocks on the local clock', () => {
    const start = usageRangeStart('1', now)
    const blocks = usageHourBlocks(start, now, [
      bucket(new Date(2026, 9, 15, 9), 30),
      bucket(new Date(2026, 9, 15, 8, 30), 20),
      bucket(new Date(2026, 9, 14, 13), 5),
    ])
    expect(blocks[0]).toMatchObject({ label: '8 点', start: new Date(2026, 9, 14, 8).getTime(), quota: 0 })
    expect(blocks.at(-1)).toMatchObject({ label: '8 点', title: '10月15日 8 点', quota: 50 })
    expect(blocks.find((block) => block.start === new Date(2026, 9, 14, 12).getTime())?.quota).toBe(5)
    expect(blocks).toHaveLength(7)
  })

  it('adds up the parts and merges models of the same name', () => {
    const merged = mergeDashboards([dashboard(10, [['a', 1, 6], ['b', 2, 4]]), dashboard(5, [['a', 3, 5]])])
    expect(merged.quota).toBe(15)
    expect(merged.count).toBe(6)
    expect(merged.tokens).toBe(2000)
    expect(merged.models).toEqual([{ model: 'a', count: 4, tokens: 1000, quota: 11 }, { model: 'b', count: 2, tokens: 500, quota: 4 }])
  })

  it('picks a round chart top with at most four steps', () => {
    expect(usageChartScale([0, 0])).toEqual({ top: 0, ticks: [] })
    expect(usageChartScale([1.3, 0.2])).toEqual({ top: 1.5, ticks: [0, 0.5, 1, 1.5] })
    expect(usageChartScale([7.2])).toEqual({ top: 8, ticks: [0, 2, 4, 6, 8] })
    expect(usageChartScale([0.03])).toEqual({ top: 0.03, ticks: [0, 0.01, 0.02, 0.03] })
    expect(usageTickText(1, [0, 0.5, 1])).toBe('$1.0')
    expect(usageTickText(4, [0, 2, 4])).toBe('$4')
  })

  it('leaves out the daily average for the 24-hour range, where it would just repeat the total', () => {
    // D60：「24 小时」那一档 days = 1，日均就等于总花费。
    expect(usageDailyAverageText(3.5, 1)).toBeUndefined()
    expect(usageDailyAverageText(14, 7)).toBe('日均 $2.00')
    expect(usageDailyAverageText(0.09, 30)).toBe('日均 $0.0030')
    expect(usageDailyAverageText(null, 7)).toBeUndefined()
  })

  it('writes sub-cent usage costs out like the call details instead of rounding them to $0.00', () => {
    // D53：几厘钱的调用以前一整页都是「$0.00」，点进详情又是「$0.0032」。
    expect(usageCost(0.0032)).toBe('$0.0032')
    expect(usageCost(0.003215)).toBe('$0.003215')
    expect(usageCost(0.000002)).toBe('$0.000002')
    expect(usageCost(0.009998)).toBe('$0.009998')
    expect(usageCost(-0.0032)).toBe('-$0.0032')
    // 一分以上、正好是 0、读不到的照旧：两位小数带千分位，读不到写「—」。
    expect(usageCost(0.01)).toBe('$0.01')
    expect(usageCost(0.0156)).toBe('$0.02')
    expect(usageCost(23456.784)).toBe('$23,456.78')
    expect(usageCost(0)).toBe('$0.00')
    expect(usageCost(null)).toBe('—')
    expect(usageCost(Number.NaN)).toBe('—')
    expect(usageCost(Number.POSITIVE_INFINITY)).toBe('—')
  })

  it('converts backend quota to the same usage cost and shows a dash without a conversion rate', () => {
    expect(usageQuotaCost(1600, { quotaPerUnit: 500_000 })).toBe('$0.0032')
    expect(usageQuotaCost(1, { quotaPerUnit: 500_000 })).toBe('$0.000002')
    expect(usageQuotaCost(2_500_000, { quotaPerUnit: 500_000 })).toBe('$5.00')
    expect(usageQuotaCost(0, { quotaPerUnit: 500_000 })).toBe('$0.00')
    expect(usageQuotaCost(1600, { quotaPerUnit: 0 })).toBe('—')
    expect(usageQuotaCost(1600, null)).toBe('—')
    expect(usageQuotaCost(null, { quotaPerUnit: 500_000 })).toBe('—')
  })

  it('lists the five costliest models with their share of the spend', () => {
    const models = dashboard(0, [['a', 1, 50], ['b', 9, 30], ['c', 1, 10], ['d', 1, 5], ['e', 1, 3], ['f', 1, 2]]).models
    const shares = modelShares(models)
    expect(shares.map((model) => model.model)).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(shares[0].percent).toBe(50)
    expect(modelShareTitle({ count: 1234, tokens: 5678 })).toBe('1,234 次请求，5,678 Token')
    expect(frequentModels(models)).toEqual(['b', 'a'])
  })

  it('turns the quick filters into the query fields', () => {
    expect(quickFilterQuery('all')).toEqual({})
    expect(quickFilterQuery('fail')).toEqual({ type: 5 })
    expect(quickFilterQuery('model:gpt-5')).toEqual({ modelName: 'gpt-5' })
  })

  it('says whether a failed call was charged', () => {
    expect(usageStatus({ type: 2, quota: 10 })).toEqual({ label: '成功', tone: 'ok' })
    expect(usageStatus({ type: 5, quota: 0 })).toEqual({ label: '失败，未扣费', tone: 'warn' })
    expect(usageStatus({ type: 5, quota: 3 })).toEqual({ label: '失败', tone: 'bad' })
    expect(usageStatus({ type: 6, quota: 0 })).toEqual({ label: '退款', tone: 'neutral' })
    expect(usageFailedFree({ type: 5, quota: 0 })).toBe(true)
    expect(usageFailedFree({ type: 2, quota: 0 })).toBe(false)
  })

  it('shows a cost only for calls that spent money', () => {
    // 余额审查 F5：充值、管理、系统、退款、登录这些不是花出去的钱，「花费」一栏跟没扣费的错误记录一样写「—」。
    expect(usageCostShown({ type: 2, quota: 10 })).toBe(true)
    expect(usageCostShown({ type: 2, quota: 0 })).toBe(true)
    expect(usageCostShown({ type: 5, quota: 3 })).toBe(true)
    expect(usageCostShown({ type: 5, quota: 0 })).toBe(false)
    for (const type of [1, 3, 4, 6, 7, 0, 99]) {
      expect(usageCostShown({ type, quota: 0 })).toBe(false)
      expect(usageCostShown({ type, quota: 500 })).toBe(false)
    }
  })

  it('words an empty list by what was filtered', () => {
    expect(usageEmptyText(false, false)).toEqual({ title: '该时间段暂无调用', description: '' })
    expect(usageEmptyText(true, false)).toEqual({ title: '该时间段暂无调用', description: '请调整筛选条件。' })
    expect(usageEmptyText(true, true)).toEqual({ title: '该时间段无失败的调用', description: '请调整筛选条件。' })
  })

  it('accepts only positive whole numbers for the Sub2API key and group filters', () => {
    expect(sub2ApiFilterId(undefined)).toBeUndefined()
    expect(sub2ApiFilterId('')).toBeUndefined()
    expect(sub2ApiFilterId('4')).toBe(4)
    expect(() => sub2ApiFilterId('0')).toThrow('密钥编号和分组编号须为正整数。')
    expect(() => sub2ApiFilterId('1.5')).toThrow('密钥编号和分组编号须为正整数。')
  })

  it('leaves the time zone out of the calendar note on a Beijing clock and says it follows this computer otherwise', () => {
    const instant = new Date(Date.UTC(2026, 10, 9, 16, 30))
    const plain = '按整日统计，包含结束日期全天，默认最近 7 天。'
    expect(usageCalendarNote('Asia/Shanghai', instant)).toBe(plain)
    // 跟北京同一个钟的时区也不提。
    expect(usageCalendarNote('Asia/Hong_Kong', instant)).toBe(plain)
    expect(usageCalendarNote('Asia/Tokyo', instant)).toBe(`${plain}按本机时间计算。`)
    expect(usageCalendarNote('America/Los_Angeles', instant)).toBe(`${plain}按本机时间计算。`)
    expect(usageCalendarNote('UTC', instant)).toBe(`${plain}按本机时间计算。`)
    expect(usageCalendarNote('Not/A_Zone', instant)).toBe(`${plain}按本机时间计算。`)
    for (const note of [usageCalendarNote('Asia/Tokyo', instant), usageCalendarNote('Asia/Shanghai', instant)]) expect(note).not.toMatch(/[A-Za-z]/)
  })
})

describe('usage price table cells', () => {
  it('shows at least two decimals, more for cheap models, and never rounds a tiny price down to zero', () => {
    expect(priceListMoney(10)).toBe('$10.00')
    expect(priceListMoney(1.25)).toBe('$1.25')
    expect(priceListMoney(0.075)).toBe('$0.075')
    expect(priceListMoney(0)).toBe('$0.00')
    expect(priceListMoney(0.0000001)).toBe('< $0.000001')
  })

  it('puts a per-call price in the input cell and gives tiered pricing words instead of a number', () => {
    expect(priceListCells({ model: 'm', group: 'g', kind: 'token', input: 1.25, output: 10 })).toEqual({ input: '$1.25', output: '$10.00' })
    expect(priceListCells({ model: 'm', group: 'g', kind: 'call', perCall: 0.04 })).toEqual({ input: '$0.04 / 次', output: '—' })
    expect(priceListCells({ model: 'm', group: 'g', kind: 'tiered' })).toEqual({ input: '分档计价', output: '—' })
  })
})
