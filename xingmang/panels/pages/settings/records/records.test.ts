import { describe, expect, it } from 'vitest'
import { addDays, buildCalendarMonth, countDays, countMonthsBack, describeDayRange, describeRecentDay, resolveDayPreset } from './calendar'
import { formatFen, formatMoney } from './money'
import { buildPageSteps, countPages } from './pagination'

describe('record dates', () => {
  it('crosses months and years', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2028-03-01', -1)).toBe('2028-02-29')
    expect(countDays({ from: '2026-12-30', to: '2027-01-02' })).toBe(4)
  })

  it('resolves the ready-made ranges with both ends included', () => {
    expect(resolveDayPreset('last-7-days', '2026-12-23')).toEqual({ from: '2026-12-17', to: '2026-12-23' })
    expect(resolveDayPreset('last-month', '2027-01-05')).toEqual({ from: '2026-12-01', to: '2026-12-31' })
    expect(resolveDayPreset('all', '2026-12-23')).toBeNull()
  })

  it('names recent days and adds the year once a day would be ambiguous', () => {
    expect(describeRecentDay('2026-12-23', '2026-12-23')).toBe('今天')
    expect(describeRecentDay('2026-12-22', '2026-12-23')).toBe('昨天')
    expect(describeRecentDay('2026-03-02', '2026-12-23')).toBe('3 月 2 日')
    expect(describeRecentDay('2025-03-02', '2026-12-23')).toBe('2025 年 3 月 2 日')
    expect(describeDayRange({ from: '2026-12-07', to: '2026-12-07' })).toBe('12 月 7 日')
  })

  it('lays out a month starting on Monday', () => {
    const month = buildCalendarMonth('2026-12-23', 1)
    expect(month).toMatchObject({ year: 2026, month: 11, leadingBlanks: 6 })
    expect(month.days).toHaveLength(30)
    expect(countMonthsBack('2025-11-30', '2026-12-01')).toBe(13)
  })
})

describe('record amounts', () => {
  it('groups thousands and never writes a negative zero', () => {
    expect(formatMoney(1234567.891, 'CNY')).toBe('¥1,234,567.89')
    expect(formatMoney(-12.5, 'USD')).toBe('-$12.50')
    expect(formatMoney(-.001, 'CNY')).toBe('¥0.00')
    expect(formatFen(25_900)).toBe('¥259.00')
  })
})

describe('record pages', () => {
  it('writes out a single missing page instead of dots', () => {
    expect(buildPageSteps(1, 1)).toEqual([1])
    expect(buildPageSteps(4, 9)).toEqual([1, 2, 3, 4, 5, 'gap', 9])
    expect(buildPageSteps(5, 9)).toEqual([1, 'gap', 4, 5, 6, 'gap', 9])
    expect(countPages(0, 20)).toBe(1)
    expect(countPages(41, 20)).toBe(3)
  })
})
