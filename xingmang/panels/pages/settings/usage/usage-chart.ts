import type { UsageDailyAmount, UsageDaySpan } from '../../../../core/usage-contract'
import { addDays, countDays, describeWeekday, type Day } from '../records/calendar'

export interface UsageBar {
  /** 悬停和读屏软件用的全名。 */
  label: string
  axisLabel: string
  showAxisLabel: boolean
  amount: number
  /** 占整张图高度的几分之几。 */
  ratio: number
  isToday: boolean
  /** 不用鼠标停上去也写着金额：最高的那根，和 7 天以内的今天。 */
  alwaysLabeled: boolean
  span: UsageDaySpan
}

export interface UsageChart {
  bars: ReadonlyArray<UsageBar>
  gridLines: ReadonlyArray<number>
  maximum: number
  barWidth: number
  /** 天数多或者只看一天时，光有金额看不出是哪根，连名字一起写。 */
  namesBars: boolean
}

interface UsageChartInput {
  span: UsageDaySpan
  today: Day
  daily: ReadonlyArray<UsageDailyAmount>
  hourly: ReadonlyArray<number> | null
}

const gridSteps = [.1, .2, .5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10_000]
const longestDailySpan = 35
const plotWidth = 560

interface RawBar {
  label: string
  axisLabel: string
  amount: number
  span: UsageDaySpan
}

function shortDay(day: Day): string {
  return `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`
}

function buildRawBars({ span, today, daily, hourly }: UsageChartInput, dayCount: number): RawBar[] {
  if (dayCount === 1) return (hourly ?? []).map((amount, hour) => ({ label: `${hour} 时`, axisLabel: `${hour} 时`, amount, span }))
  const amounts = new Map(daily.map(({ day, amount }) => [day, amount]))
  const step = dayCount > longestDailySpan ? 7 : 1
  const bars: RawBar[] = []
  for (let offset = 0; offset < dayCount; offset += step) {
    const from = addDays(span.from, offset)
    const to = addDays(span.from, Math.min(offset + step, dayCount) - 1)
    let amount = 0
    for (let day = from; day <= to; day = addDays(day, 1)) amount += amounts.get(day) ?? 0
    const label = step > 1 ? `${shortDay(from)} 至 ${shortDay(to)}` : from === today ? '今天' : dayCount <= 7 ? describeWeekday(from) : shortDay(from)
    bars.push({ label, axisLabel: step > 1 ? shortDay(from) : label, amount, span: { from, to } })
  }
  return bars
}

/** 天数多了按周合并；刻度取整，最多四格。 */
export function buildUsageChart(input: UsageChartInput): UsageChart {
  const dayCount = countDays(input.span)
  const raw = buildRawBars(input, dayCount)
  const highest = Math.max(.01, ...raw.map(({ amount }) => amount))
  const step = gridSteps.find((size) => highest / size <= 4) ?? Math.ceil(highest / 4)
  const lineCount = Math.max(1, Math.ceil(highest / step))
  const maximum = step * lineCount
  const axisStep = Math.ceil(raw.length / 9)
  const highestIndex = raw.findIndex(({ amount }) => amount === highest)
  return {
    maximum,
    gridLines: Array.from({ length: lineCount + 1 }, (_, index) => index * step),
    barWidth: Math.max(5, Math.min(26, plotWidth / Math.max(1, raw.length) * .62)),
    namesBars: dayCount > 7 || dayCount === 1,
    bars: raw.map((bar, index) => {
      const isToday = dayCount > 1 && bar.span.from === input.today
      const isLast = index === raw.length - 1
      return {
        ...bar,
        ratio: Math.max(0, bar.amount) / maximum,
        isToday,
        alwaysLabeled: index === highestIndex || (isToday && dayCount <= 7),
        showAxisLabel: isLast || (index % axisStep === 0 && (index < raw.length - axisStep * .6 || isToday)),
      }
    }),
  }
}
