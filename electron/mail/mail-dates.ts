/**
 * 把信里写的期限按收信那天算成日期。提醒靠它，算错比不算更糟：说法不止一种意思、
 * 前后对不上的，一律给 null，界面照原话显示。
 */

const dayMs = 86_400_000

/** 用 UTC 装当地的年月日，加减天数不会被夏令时带歪。 */
function toDay(year: number, month: number, day: number): number | null {
  const value = new Date(Date.UTC(year, month - 1, day))
  return value.getUTCFullYear() === year && value.getUTCMonth() === month - 1 && value.getUTCDate() === day ? value.getTime() / dayMs : null
}

function fromDay(day: number): { year: number; month: number; date: number; weekday: number } {
  const value = new Date(day * dayMs)
  return { year: value.getUTCFullYear(), month: value.getUTCMonth() + 1, date: value.getUTCDate(), weekday: value.getUTCDay() || 7 }
}

export function localDay(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / dayMs
}

export function formatDay(day: number): string {
  const { year, month, date } = fromDay(day)
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(date).padStart(2, '0')}`
}

export function parseDayText(text: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  return match ? toDay(Number(match[1]), Number(match[2]), Number(match[3])) : null
}

const chineseDigits = '零一二三四五六七八九'

/** 一到九十九。 */
export function readChineseNumber(text: string): number | null {
  if (/^\d{1,4}$/.test(text)) return Number(text)
  const normalized = text.replace(/[两俩]/g, '二').replace(/〇/g, '零')
  const match = /^([一二三四五六七八九])?(十)?([一二三四五六七八九])?$/.exec(normalized)
  if (!match || !normalized) return null
  const [, first, ten, last] = match
  if (!ten) return first && !last ? chineseDigits.indexOf(first) : null
  return (first ? chineseDigits.indexOf(first) : 1) * 10 + (last ? chineseDigits.indexOf(last) : 0)
}

const weekdayDigits: Readonly<Record<string, number>> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7, 末: 0 }
const englishMonths = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const englishWeekdays = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
const monthPattern = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?'
const yearPattern = '(\\d{4}\\s*年|(?<!大)前年|去年|今年|本年|明年|(?<!大)后年)\\s*的?\\s*'
const englishYear = '(?:\\s*,?\\s*(?:of\\s+)?(\\d{4}|(?:this|next|last)\\s+year))?'
const weekdayPattern = '(mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?'
const number = '(\\d{1,2}|[一二两三四五六七八九十]{1,3})'

export function readEnglishMonth(name: string): number {
  return englishMonths.indexOf(name.slice(0, 3)) + 1
}

/** 没写年份：离收信那天太早的，说的是明年。 */
function monthDay(received: number, month: number, day: number): number | null {
  const { year } = fromDay(received)
  const thisYear = toDay(year, month, day)
  if (thisYear !== null && thisYear >= received - 60) return thisYear
  return toDay(year + 1, month, day)
}

function lastDayOfMonth(year: number, month: number): number | null {
  return month >= 1 && month <= 12 ? Date.UTC(year, month, 0) / dayMs : null
}

/** 写了年份的照写的算，哪怕已经过了：“今年 1 月 5 日”在年底收到，说的不是明年。 */
function readYear(text: string, received: number): number {
  const digits = /\d{4}/.exec(text)
  if (digits) return Number(digits[0])
  const { year } = fromDay(received)
  if (/^前/.test(text)) return year - 2
  if (/^(?:去|last)/.test(text)) return year - 1
  if (/^(?:明|next)/.test(text)) return year + 1
  return /^后/.test(text) ? year + 2 : year
}

interface DateRule {
  readonly pattern: RegExp
  /** undefined 是认出来了但算不准。 */
  readonly read: (match: RegExpMatchArray, received: number) => number | null
}

// 从上到下试，认出来的那几个字先划掉，后面的规则就不会把“12 月 26 日”里的“26 日”再认一遍。
const rules: readonly DateRule[] = [
  { pattern: /(\d{4})\s*[年/.-]\s*(\d{1,2})\s*[月/.-]\s*(\d{1,2})\s*[日号]?/g, read: ([, year, month, day]) => toDay(Number(year), Number(month), Number(day)) },
  { pattern: new RegExp(`${yearPattern}${number}\\s*[月/]\\s*${number}\\s*[日号]?`, 'g'), read: ([, year, month, day], received) => toDay(readYear(year, received), readChineseNumber(month) ?? 0, readChineseNumber(day) ?? 0) },
  { pattern: new RegExp(`${yearPattern}${number}\\s*月\\s*(?:底|末)`, 'g'), read: ([, year, month], received) => lastDayOfMonth(readYear(year, received), readChineseNumber(month) ?? 0) },
  { pattern: new RegExp(`${yearPattern}年?\\s*(?:底|末)`, 'g'), read: ([, year], received) => toDay(readYear(year, received), 12, 31) },
  { pattern: new RegExp(`${number}\\s*月\\s*${number}\\s*[日号]?`, 'g'), read: ([, month, day], received) => monthDay(received, readChineseNumber(month) ?? 0, readChineseNumber(day) ?? 0) },
  {
    pattern: new RegExp(`(下个?月|本月|这个月|当月|上个?月|每个?月)?\\s*${number}\\s*[日号](?!内|之内|以内|起)`, 'g'),
    read([, which, text], received) {
      if (which?.startsWith('上') || which?.startsWith('每')) return null
      const { year, month, date } = fromDay(received)
      const day = readChineseNumber(text) ?? 0
      const next = month === 12 ? toDay(year + 1, 1, day) : toDay(year, month + 1, day)
      if (which?.startsWith('下')) return next
      return which || day >= date ? toDay(year, month, day) : next
    },
  },
  { pattern: /大后天/g, read: (_match, received) => received + 3 },
  { pattern: /后天/g, read: (_match, received) => received + 2 },
  { pattern: /明天|明日|明早|明晚|\btomorrow\b/g, read: (_match, received) => received + 1 },
  { pattern: /今天|今日|今晚|今早|当天|当日|\btoday\b|\btonight\b/g, read: (_match, received) => received },
  { pattern: /(?:24|二十四)\s*(?:个)?\s*(?:小时|hours?)/g, read: (_match, received) => received + 1 },
  { pattern: /(?:48|四十八)\s*(?:个)?\s*(?:小时|hours?)/g, read: (_match, received) => received + 2 },
  // 工作日要看放假安排，算不准。
  { pattern: /(?:工作日|\b(?:business|working) days?\b)/g, read: () => null },
  { pattern: new RegExp(`${number}\\s*(?:天|日)\\s*(?:之内|以内|内)`, 'g'), read: ([, days], received) => received + (readChineseNumber(days) ?? Number.NaN) },
  { pattern: /\b(?:within|in)\s+(\d{1,2})\s+days?\b/g, read: ([, days], received) => received + Number(days) },
  {
    pattern: /(下下个?|下个?|本|这个?|上个?|每个?)\s*(?:周|星期|礼拜)([一二三四五六日天末])/g,
    read([, which, name], received) {
      const wanted = weekdayDigits[name]
      if (!wanted || which.startsWith('上') || which.startsWith('每')) return null
      const monday = received - fromDay(received).weekday + 1
      return monday + wanted - 1 + (which.startsWith('下下') ? 14 : which.startsWith('下') ? 7 : 0)
    },
  },
  {
    pattern: new RegExp(`(下个?|本|这个|上个?|每个?|${number})?\\s*月(?:底|末)`, 'g'),
    read([, which, name], received) {
      if (which?.startsWith('上') || which?.startsWith('每')) return null
      const { year, month } = fromDay(received)
      if (!name) return Date.UTC(year, month + (which?.startsWith('下') ? 1 : 0), 0) / dayMs
      const wanted = readChineseNumber(name) ?? 0
      return lastDayOfMonth(wanted >= month ? year : year + 1, wanted)
    },
  },
  { pattern: /(?<![前后])年(?:底|末)/g, read: (_match, received) => toDay(fromDay(received).year, 12, 31) },
  { pattern: new RegExp(`\\b${monthPattern}\\s+(\\d{1,2})(?:st|nd|rd|th)?${englishYear}\\b`, 'g'), read: ([, month, day, year], received) => year ? toDay(readYear(year, received), readEnglishMonth(month), Number(day)) : monthDay(received, readEnglishMonth(month), Number(day)) },
  { pattern: new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?(?:\\s+of)?\\s+${monthPattern}${englishYear}\\b`, 'g'), read: ([, day, month, year], received) => year ? toDay(readYear(year, received), readEnglishMonth(month), Number(day)) : monthDay(received, readEnglishMonth(month), Number(day)) },
  // “next Friday” 有人指这周五，有人指下周五。
  { pattern: new RegExp(`\\b(?:next|last|every)\\s+${weekdayPattern}\\b`, 'g'), read: () => null },
  {
    // 1/5 在中文里是一月五号，在英文里各国不一样；有一个数超过 12 才说得准。
    pattern: /(?<![\d/.])(\d{1,2})\/(\d{1,2})(?![\d/])/g,
    read(match, received) {
      const [first, second] = [Number(match[1]), Number(match[2])]
      if (match[0] === '24/7') return null
      if (first <= 12 && (second > 12 || /[\u4e00-\u9fff]/.test(match.input ?? ''))) return monthDay(received, first, second)
      return first > 12 && second <= 12 ? monthDay(received, second, first) : null
    },
  },
]

/** 前面没写“这”“下”的星期几：旁边有日期时只拿来核对，没有时指收信以后最近的那一个。 */
const bareWeekdays: readonly { readonly pattern: RegExp; readonly read: (name: string) => number }[] = [
  { pattern: /(?:周|星期|礼拜)([一二三四五六日天末])/g, read: (name) => weekdayDigits[name] },
  { pattern: new RegExp(`\\b(?:this\\s+)?${weekdayPattern}\\b`, 'g'), read: (name) => englishWeekdays.indexOf(name.slice(0, 3)) + 1 },
]

/** 写了年份，却没跟哪个日期连在一起（“12 月 31 日（明年）”）：说不准是给谁的。 */
const looseYear = /[前去今明后]年|\d{4}\s*年|\b(?:this|next|last)\s+year\b|\b20\d{2}\s*,?\s*\u0001/

const uncertainWords = /左右|大约|大概|上下|前后|中旬|上旬|下旬|之间|至|到\s*\d|~|～|或者?|\bor\b|\bbetween\b|\baround\b|\babout\b/

export function resolveDeadline(text: string, receivedAt: Date): string | null {
  if (Number.isNaN(receivedAt.getTime()) || text.length > 200) return null
  const received = localDay(receivedAt)
  let rest = text.normalize('NFKC').toLowerCase()
  if (uncertainWords.test(rest)) return null
  const found = new Set<number>()
  let unclear = false
  for (const { pattern, read } of rules) {
    rest = rest.replace(pattern, (...match: unknown[]) => {
      const groups = match.slice(0, -2) as unknown as RegExpMatchArray
      groups.input = text
      const day = read(groups, received)
      if (day === null || !Number.isFinite(day)) unclear = true
      else found.add(day)
      return '\u0001'
    })
  }
  if (looseYear.test(rest)) return null
  const weekdays = new Set<number>()
  for (const { pattern, read } of bareWeekdays) for (const match of rest.matchAll(pattern)) weekdays.add(read(match[1]))
  if (weekdays.size > 1 || weekdays.has(0)) return null
  const [wanted] = weekdays
  if (found.size === 0 && wanted !== undefined) found.add(received + (wanted - fromDay(received).weekday + 7) % 7)
  if (unclear || found.size !== 1) return null
  const [day] = found
  if (wanted !== undefined && fromDay(day).weekday !== wanted) return null
  // 差得太远的多半是认错了：合同号、旧信里引用的日期。
  if (day < received - 366 || day > received + 366 * 3) return null
  const formatted = formatDay(day)
  return parseDayText(formatted) === day ? formatted : null
}
