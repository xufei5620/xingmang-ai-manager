import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { readChineseNumber, resolveDeadline } from './mail-dates'

/** 2026-12-23 是星期三。 */
const received = new Date(2026, 11, 23, 17, 42)

function resolve(text: string, at = received): string | null {
  return resolveDeadline(text, at)
}

describe('resolveDeadline', () => {
  it('counts from the day the mail arrived', () => {
    expect(resolve('今天')).toBe('2026-12-23')
    expect(resolve('今晚 12 点前')).toBe('2026-12-23')
    expect(resolve('明天下班前')).toBe('2026-12-24')
    expect(resolve('后天')).toBe('2026-12-25')
    expect(resolve('大后天')).toBe('2026-12-26')
    expect(resolve('3 天内')).toBe('2026-12-26')
    expect(resolve('三日之内')).toBe('2026-12-26')
    expect(resolve('请在 24 小时内')).toBe('2026-12-24')
    expect(resolve('within 5 days')).toBe('2026-12-28')
  })

  it('reads weekdays', () => {
    expect(resolve('周五下班前')).toBe('2026-12-25')
    expect(resolve('周三前')).toBe('2026-12-23')
    expect(resolve('周二前')).toBe('2026-12-29')
    expect(resolve('这周二')).toBe('2026-12-22')
    expect(resolve('下周二')).toBe('2026-12-29')
    expect(resolve('下下周一')).toBe('2027-01-04')
    expect(resolve('星期天')).toBe('2026-12-27')
    expect(resolve('by Friday')).toBe('2026-12-25')
    expect(resolve('this Monday')).toBe('2026-12-28')
  })

  it('reads dates and picks the year that makes sense', () => {
    expect(resolve('31 日前')).toBe('2026-12-31')
    expect(resolve('5 号前')).toBe('2027-01-05')
    expect(resolve('下个月 5 号')).toBe('2027-01-05')
    expect(resolve('1 月 5 日前')).toBe('2027-01-05')
    expect(resolve('十二月二十六日')).toBe('2026-12-26')
    expect(resolve('12 月 20 日')).toBe('2026-12-20')
    expect(resolve('2026 年 12 月 26 日')).toBe('2026-12-26')
    expect(resolve('2027-01-05')).toBe('2027-01-05')
    expect(resolve('１２月２６日')).toBe('2026-12-26')
    expect(resolve('by January 5')).toBe('2027-01-05')
    expect(resolve('5th of January 2027')).toBe('2027-01-05')
    expect(resolve('Dec. 31st, 2026')).toBe('2026-12-31')
    expect(resolve('1/5 前')).toBe('2027-01-05')
    expect(resolve('12/31')).toBe('2026-12-31')
    expect(resolve('本月底')).toBe('2026-12-31')
    expect(resolve('1 月底')).toBe('2027-01-31')
    expect(resolve('年底前')).toBe('2026-12-31')
    expect(resolve('明年底')).toBe('2027-12-31')
  })

  it('takes the year that was written, and guesses only when there is none', () => {
    const yearEnd = new Date(2026, 11, 26)
    const cases: Readonly<Record<string, string | null>> = {
      '今年1月5日前': '2026-01-05', '今年一月五日': '2026-01-05', '本年 1 月 5 日': '2026-01-05', '1月5日前': '2027-01-05',
      '明年12月31日': '2027-12-31', '明年的 1 月 5 号': '2027-01-05', '明年12/31': '2027-12-31', '后年1月5日': '2028-01-05', '去年12月30日': '2025-12-30', '2027年一月五日': '2027-01-05',
      '今年1月底': '2026-01-31', '1月底': '2027-01-31', '明年3月底前': '2027-03-31', '2027年12月底': '2027-12-31', '2028 年 2 月末': '2028-02-29',
      '今年底': '2026-12-31', '明年年底': '2027-12-31', '去年底': '2025-12-31', '2027年底': '2027-12-31', '2027 年年底': '2027-12-31',
      'January 5 this year': '2026-01-05', 'December 31, next year': '2027-12-31', '5th of January of next year': '2027-01-05', 'by January 5': '2027-01-05',
      // 写了年份、却说不清是给哪一天的，不猜。
      'next year, on December 31': null, '2027, December 31': null, '12 月 31 日（明年）': null, '前年 13 月 5 日': null, '大后年1月5日': null, '大后年底': null,
    }
    for (const [text, expected] of Object.entries(cases)) expect(resolve(text, yearEnd), text).toBe(expected)
  })

  it('accepts a weekday next to a date only when both agree', () => {
    expect(resolve('12 月 26 日（周六）')).toBe('2026-12-26')
    expect(resolve('1 月 5 日（周二）')).toBe('2027-01-05')
    expect(resolve('Friday, January 8')).toBe('2027-01-08')
    expect(resolve('12 月 26 日（周五）')).toBeNull()
  })

  it('gives nothing when the words allow more than one day', () => {
    for (const text of ['尽快', '下周', '本周末', '月中', '3 个工作日内', '12 月 24 日至 31 日', '周五或周六', '12 月 26 日左右', 'next Friday', '1/5', '每周五', '上周五', '每月 5 日', '2 月 30 日', '13 月 1 日', '24/7', '', '明天和后天']) expect(resolve(text), text).toBeNull()
    expect(resolve('今天', new Date(Number.NaN))).toBeNull()
  })

  it('crosses month and year ends', () => {
    const newYearsEve = new Date(2026, 11, 31, 23, 59)
    expect(resolve('明天', newYearsEve)).toBe('2027-01-01')
    expect(resolve('下个月 31 号', newYearsEve)).toBe('2027-01-31')
    expect(resolve('31 日', new Date(2027, 0, 31))).toBe('2027-01-31')
    expect(resolve('30 号', new Date(2027, 0, 31))).toBeNull()
  })

  it('does not infer a deadline from a missing or unusable reception date', () => {
    fc.assert(fc.property(fc.constantFrom('明天', '今天', '月底', '周五', 'today', 'in 2 days'), fc.string(), (when, tail) => {
      const started = performance.now()
      expect(resolveDeadline(when + tail, new Date(Number.NaN))).toBeNull()
      expect(resolveDeadline(when, new Date(8_640_000_000_000_000))).toBeNull()
      expect(performance.now() - started).toBeLessThan(1_000)
    }))
  })

  it('never throws and only ever gives a real calendar day', () => {
    const words = fc.array(fc.oneof(fc.constantFrom('月', '日', '号', '周', '下', '下个', '年', '一', '十', '五', '前', '内', ' ', '/', 'jan ', 'friday', '底'), fc.nat(40).map(String), fc.string({ maxLength: 4 })), { maxLength: 20 }).map((parts) => parts.join(''))
    fc.assert(fc.property(words, fc.date({ min: new Date(2000, 0, 1), max: new Date(2100, 0, 1), noInvalidDate: true }), (text, at) => {
      const day = resolveDeadline(text, at)
      if (day !== null) {
        const [year, month, date] = day.split('-').map(Number)
        const value = new Date(Date.UTC(year!, month! - 1, date!))
        expect([value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate()]).toEqual([year, month, date])
      }
    }), { numRuns: 800 })
  })
})

describe('readChineseNumber', () => {
  it('reads one to ninety-nine', () => {
    expect(['九', '十', '十二', '二十', '九十九', '两', '7'].map(readChineseNumber)).toEqual([9, 10, 12, 20, 99, 2, 7])
    expect(['', '零', '一一', '百'].map(readChineseNumber)).toEqual([null, null, null, null])
  })
})
