import { describe, expect, it } from 'vitest'
import { buildUsageChart } from './usage-chart'
import { clearUsageFilter, defaultUsageFilter, describeBillingSources, describePartialUsage, describeUsageAmount, describeUsageBilling, describeUsageCharge, describeUsageTitle, isUsageFiltered, refineUsageFilter, summarizeShares } from './usage-view'

describe('usage billing source', () => {
  it('writes what the site returned and never guesses', () => {
    expect(describeUsageBilling({ kind: 'balance' })).toBe('API')
    expect(describeUsageBilling({ kind: 'subscription', planTitle: '套餐二' })).toBe('订阅 · 套餐二')
    expect(describeUsageBilling({ kind: 'subscription', planTitle: null })).toBe('订阅套餐')
    expect(describeUsageBilling({ kind: 'free' })).toBe('未扣费')
    expect(describeUsageBilling({ kind: 'unknown' })).toBe('不确定')
    expect(describeBillingSources([])).toBe('不确定')
    expect(describeBillingSources([{ kind: 'balance' }, { kind: 'balance' }, { kind: 'unknown' }])).toBe('API、不确定')
  })

  it('says plainly that nothing was charged, and calls a refund a refund', () => {
    const free = { kind: 'free' } as const
    expect(describeBillingSources([free])).toBe('未扣费')
    expect(describeBillingSources([{ kind: 'balance' }, free])).toBe('API')
    expect(describeBillingSources([free], 'refunded')).toBe('退款')
    expect(describeUsageCharge(0, [free], 'CNY')).toBe('¥0.00')
    // 没写从哪扣、金额又是 0 的说不准，不能写成没扣钱。
    expect(describeUsageCharge(0, [{ kind: 'unknown' }], 'CNY')).toBe('—')
    expect(describeUsageCharge(0, [], 'CNY')).toBe('—')
    expect(describeUsageCharge(.5, [{ kind: 'balance' }, free], 'CNY')).toBe('¥0.50')
  })

  it('shows refunds as money coming back', () => {
    expect(describeUsageAmount(0, 'CNY')).toBe('—')
    expect(describeUsageAmount(-.5, 'CNY')).toBe('+¥0.50')
  })

  it('names the tool or the key when usage cannot be matched to a conversation', () => {
    expect(describeUsageTitle({ origin: 'unmatched', sourceId: 'codex', title: null, keyName: null })).toEqual({ text: '通过 Codex 使用', faint: true })
    expect(describeUsageTitle({ origin: 'unmatched', sourceId: 'unknown', title: null, keyName: null })).toEqual({ text: '其他用量', faint: true })
    expect(describeUsageTitle({ origin: 'external-app', sourceId: 'external-app', title: null, keyName: '巡检' })).toEqual({ text: '密钥“巡检”', faint: false })
    expect(describeUsageTitle({ origin: 'other-device', sourceId: 'codex', title: null, keyName: null })).toEqual({ text: '其他设备', faint: true })
  })
})

describe('usage filter', () => {
  it('returns to the first page after a change and keeps the view when cleared', () => {
    const filter = refineUsageFilter({ ...defaultUsageFilter, page: 3, view: 'requests', pageSize: 50 }, { sourceId: 'canvas' })
    expect(filter).toMatchObject({ page: 1, sourceId: 'canvas' })
    expect(isUsageFiltered(filter)).toBe(true)
    expect(clearUsageFilter(filter)).toEqual({ ...defaultUsageFilter, view: 'requests', pageSize: 50 })
  })
})

describe('usage shares', () => {
  it('folds everything after the fourth into one row without losing money', () => {
    const { shares, restAmount } = summarizeShares([6, 5, 4, 3, 2, 1].map((amount) => ({ key: String(amount), amount, sourceId: 'codex', model: null })))
    expect(shares.map(({ amount }) => amount)).toEqual([6, 5, 4, 3])
    expect(restAmount).toBe(3)
  })
})

describe('usage chart', () => {
  const today = '2026-12-23'

  it('draws one bar per day and fills days without usage', () => {
    const chart = buildUsageChart({ span: { from: '2026-12-17', to: today }, today, daily: [{ day: '2026-12-18', amount: 5.1 }], hourly: null })
    expect(chart.bars.map(({ amount }) => amount)).toEqual([0, 5.1, 0, 0, 0, 0, 0])
    expect(chart).toMatchObject({ maximum: 6, gridLines: [0, 2, 4, 6] })
    expect(chart.bars.at(-1)).toMatchObject({ label: '今天', isToday: true, alwaysLabeled: true })
  })

  it('merges a long range by week, keeping the total and the last partial week', () => {
    const daily = Array.from({ length: 23 }, (_, index) => ({ day: `2026-12-${String(index + 1).padStart(2, '0')}`, amount: 1 }))
    const { bars } = buildUsageChart({ span: { from: '2026-11-01', to: today }, today, daily, hourly: null })
    expect(bars.reduce((sum, { amount }) => sum + amount, 0)).toBe(23)
    expect(bars.at(-1)?.span).toEqual({ from: '2026-12-20', to: today })
  })

  it('draws hours for a single day and survives a day whose hours are unknown', () => {
    const span = { from: today, to: today }
    expect(buildUsageChart({ span, today, daily: [], hourly: Array(24).fill(0) }).bars).toHaveLength(24)
    expect(buildUsageChart({ span, today, daily: [], hourly: null }).bars).toEqual([])
  })
})

describe('partly read usage', () => {
  it('says since when the numbers count', () => {
    expect(describePartialUsage('2026-12-20T14:05:00', '2026-12-23')).toBe('记录较多，这里只统计12 月 20 日 14:05 以后的。缩短日期范围可查看更早的记录。')
  })
})
