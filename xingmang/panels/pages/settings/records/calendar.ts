/** 日期一律写成 'YYYY-MM-DD'，由传数据的那一层按客户电脑的时区换好，这里只算日历，不碰时区。 */
export type Day = string

export type DayRangePreset = 'today' | 'yesterday' | 'last-7-days' | 'last-30-days' | 'this-month' | 'last-month' | 'all'

/** from、to 两头都算在内，from 不晚于 to。 */
export interface DaySpan {
  from: Day
  to: Day
}

export type DayRange = { preset: DayRangePreset } | DaySpan

const millisecondsPerDay = 864e5
const weekdayNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

const presetLabels: Readonly<Record<DayRangePreset, string>> = {
  all: '全部时间',
  today: '今天',
  yesterday: '昨天',
  'last-7-days': '近 7 天',
  'last-30-days': '近 30 天',
  'this-month': '本月',
  'last-month': '上月',
}

export const dayRangePresets = Object.keys(presetLabels) as ReadonlyArray<DayRangePreset>

function readDay(day: Day): Date {
  return new Date(`${day}T00:00:00Z`)
}

function writeDay(date: Date): Day {
  return date.toISOString().slice(0, 10)
}

export function addDays(day: Day, count: number): Day {
  return writeDay(new Date(readDay(day).getTime() + count * millisecondsPerDay))
}

export function countDays({ from, to }: DaySpan): number {
  return Math.round((readDay(to).getTime() - readDay(from).getTime()) / millisecondsPerDay) + 1
}

export function resolveDayPreset(preset: DayRangePreset, today: Day): DaySpan | null {
  switch (preset) {
    case 'all': return null
    case 'today': return { from: today, to: today }
    case 'yesterday': return { from: addDays(today, -1), to: addDays(today, -1) }
    case 'last-7-days': return { from: addDays(today, -6), to: today }
    case 'last-30-days': return { from: addDays(today, -29), to: today }
    case 'this-month': return { from: `${today.slice(0, 7)}-01`, to: today }
    case 'last-month': {
      const lastDay = addDays(`${today.slice(0, 7)}-01`, -1)
      return { from: `${lastDay.slice(0, 7)}-01`, to: lastDay }
    }
  }
}

/** 选了“全部时间”就返回 null，没有起止。 */
export function resolveDayRange(range: DayRange, today: Day): DaySpan | null {
  return 'preset' in range ? resolveDayPreset(range.preset, today) : range
}

export function describeDay(day: Day): string {
  return `${Number(day.slice(5, 7))} 月 ${Number(day.slice(8, 10))} 日`
}

export function describeFullDay(day: Day): string {
  return `${Number(day.slice(0, 4))} 年 ${describeDay(day)}`
}

/** 今天、昨天直接说，去年及更早的带上年份，免得跟今年同一天分不开。 */
export function describeRecentDay(day: Day, today: Day): string {
  if (day === today) return '今天'
  if (day === addDays(today, -1)) return '昨天'
  return countDays({ from: day, to: today }) > 366 ? describeFullDay(day) : describeDay(day)
}

export function describeWeekday(day: Day): string {
  return weekdayNames[readDay(day).getUTCDay()] ?? ''
}

export function describeDayRange(range: DayRange): string {
  if ('preset' in range) return presetLabels[range.preset]
  if (range.from === range.to) return describeDay(range.from)
  // 跨年的不写年份，会出现“12 月 20 日 至 12 月 20 日”。
  const describe = range.from.slice(0, 4) === range.to.slice(0, 4) ? describeDay : describeFullDay
  return `${describe(range.from)} 至 ${describe(range.to)}`
}

export interface CalendarMonth {
  year: number
  month: number
  /** 1 号前面空几格，周一排在最前。 */
  leadingBlanks: number
  days: ReadonlyArray<Day>
}

export function buildCalendarMonth(today: Day, monthsBack: number): CalendarMonth {
  const first = readDay(`${today.slice(0, 7)}-01`)
  first.setUTCMonth(first.getUTCMonth() - monthsBack)
  const year = first.getUTCFullYear()
  const month = first.getUTCMonth()
  const count = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  return {
    year,
    month: month + 1,
    leadingBlanks: (first.getUTCDay() + 6) % 7,
    days: Array.from({ length: count }, (_, index) => writeDay(new Date(Date.UTC(year, month, index + 1)))),
  }
}

/** 往前最多能翻几个月，翻到最早有记录的那个月为止。 */
export function countMonthsBack(earliest: Day, today: Day): number {
  const months = (Number(today.slice(0, 4)) - Number(earliest.slice(0, 4))) * 12 + Number(today.slice(5, 7)) - Number(earliest.slice(5, 7))
  return Math.max(0, months)
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** 服务端给的是带时区的时间，换成客户电脑上的那一天。 */
export function toLocalDay(instant: string): Day {
  const date = new Date(instant)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function toLocalTime(instant: string, withSeconds = false): string {
  const date = new Date(instant)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}${withSeconds ? `:${pad(date.getSeconds())}` : ''}`
}
