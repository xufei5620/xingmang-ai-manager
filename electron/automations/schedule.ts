/** 跟 xingmang/core/automation-contract.ts 的同名类型同形，由 automation-contract.test.ts 核对。 */
export type AutomationSchedule =
  | { readonly frequency: 'daily' | 'workdays'; readonly time: string }
  | { readonly frequency: 'weekly'; readonly weekday: 1 | 2 | 3 | 4 | 5 | 6 | 7; readonly time: string }
  | { readonly frequency: 'monthly'; readonly day: number; readonly time: string }

/**
 * 电脑当地时间的一个时间点，写成 "2026-12-26 09:00"，按字符串就能比先后。
 * 记它而不记时间戳：夏令时重复的那一小时、客户把时间往回调，同一天同一时间点仍是同一个，不会跑两次。
 */
export type LocalSlot = string

export interface ScheduledSlot {
  readonly slot: LocalSlot
  readonly at: Date
}

const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/
const SLOT_PATTERN = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01]) ([01]\d|2[0-3]):[0-5]\d$/
// 每月一次的两个时间点最多隔 31 天，多看几天不影响结果。
const SEARCH_DAYS = 40
const MAX_START_DELAY_MS = 3 * 60_000

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}

function isIntegerBetween(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

export function isAutomationSchedule(value: unknown): value is AutomationSchedule {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const schedule = value as Record<string, unknown>
  if (typeof schedule.time !== 'string' || !TIME_PATTERN.test(schedule.time)) return false
  switch (schedule.frequency) {
    case 'daily':
    case 'workdays':
      return hasOnlyKeys(schedule, ['frequency', 'time'])
    case 'weekly':
      return hasOnlyKeys(schedule, ['frequency', 'weekday', 'time']) && isIntegerBetween(schedule.weekday, 1, 7)
    case 'monthly':
      return hasOnlyKeys(schedule, ['frequency', 'day', 'time']) && isIntegerBetween(schedule.day, 1, 31)
    default:
      return false
  }
}

export function isLocalSlot(value: unknown): value is LocalSlot {
  return typeof value === 'string' && SLOT_PATTERN.test(value)
}

function formatSlot(year: number, month: number, day: number, time: string): LocalSlot {
  return `${String(year).padStart(4, '0')}-${pad(month + 1)}-${pad(day)} ${time}`
}

export function localSlot(date: Date): LocalSlot {
  return formatSlot(date.getFullYear(), date.getMonth(), date.getDate(), `${pad(date.getHours())}:${pad(date.getMinutes())}`)
}

function runsOnDay(schedule: AutomationSchedule, year: number, month: number, day: number): boolean {
  const weekday = new Date(year, month, day, 12).getDay() || 7
  switch (schedule.frequency) {
    case 'daily':
      return true
    case 'workdays':
      return weekday <= 5
    case 'weekly':
      return weekday === schedule.weekday
    case 'monthly':
      // 31 日碰到小月，在当月最后一天跑，不跳过这个月。
      return day === Math.min(schedule.day, new Date(year, month + 1, 0).getDate())
  }
}

function slotOnDay(schedule: AutomationSchedule, now: Date, offset: number): ScheduledSlot | null {
  // 用中午取日期：夏令时当天的零点可能不存在，加减天数会错一天。
  const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 12)
  const [year, month, day] = [date.getFullYear(), date.getMonth(), date.getDate()]
  if (!runsOnDay(schedule, year, month, day)) return null
  const [hours, minutes] = schedule.time.split(':').map(Number)
  return { slot: formatSlot(year, month, day, schedule.time), at: new Date(year, month, day, hours, minutes) }
}

/** 到现在为止最近的一个时间点；delayMs 是错开的时长，还没错开完的不算到点。 */
export function latestSlot(schedule: AutomationSchedule, now: Date, delayMs = 0): ScheduledSlot | null {
  for (let offset = 0; offset >= -SEARCH_DAYS; offset -= 1) {
    const found = slotOnDay(schedule, now, offset)
    if (found && found.at.getTime() + delayMs <= now.getTime()) return found
  }
  return null
}

/** 下一个还没到、而且没有跑过的时间点。 */
export function nextSlot(schedule: AutomationSchedule, after: LocalSlot, now: Date, delayMs = 0): ScheduledSlot | null {
  for (let offset = -1; offset <= SEARCH_DAYS; offset += 1) {
    const found = slotOnDay(schedule, now, offset)
    if (found && found.slot > after && found.at.getTime() + delayMs > now.getTime()) return found
  }
  return null
}

/**
 * 客户把电脑时间调到很久以后又调回来，存着的时间点会停在未来，任务从此不再运行。
 * 超过一天的一律当作时间调错过，从现在重新算起，不补跑。换时区最多差 26 小时。
 */
export function resolveAfter(after: LocalSlot, now: Date): LocalSlot {
  return after > localSlot(new Date(now.getTime() + 26 * 3_600_000)) ? localSlot(now) : after
}

export interface SlotMark {
  /** 只跑比它晚的时间点。 */
  readonly after: LocalSlot
  /** 时间改正以前存着的那个更晚的时间点。时间真的又走到那里，就仍以它为准。 */
  readonly before?: LocalSlot
}

/**
 * 每次核对时间时换算一次，变了就要存下来，不然每次都从「现在」算起，永远到不了点。
 * 反过来也会发生：主板没电的电脑开机先是 2020 年，联网后才跳回来。这时要认回原来那个时间点，
 * 不然今天已经跑过的会再跑一次。
 */
export function correctMark(mark: SlotMark, now: Date): SlotMark {
  const { after, before } = mark
  if (before !== undefined && localSlot(now) >= before) return { after: after > before ? after : before }
  const corrected = resolveAfter(after, now)
  if (corrected === after) return mark
  return { after: corrected, before: before !== undefined && before > after ? before : after }
}

export function nextRunAt(schedule: AutomationSchedule, after: LocalSlot, now: Date): string | null {
  return nextSlot(schedule, resolveAfter(after, now), now)?.at.toISOString() ?? null
}

/** 预设时间都是整点，不错开的话全部客户会在同一秒请求站点。同一个任务每次错开的一样长。 */
export function startDelayMs(taskId: string): number {
  let hash = 2_166_136_261
  for (let index = 0; index < taskId.length; index += 1) {
    hash = Math.imul(hash ^ taskId.charCodeAt(index), 16_777_619)
  }
  // 末尾再搅一次：编号只差最后一位时，FNV 的结果挨得很近。
  hash = Math.imul(hash ^ (hash >>> 15), 2_246_822_507)
  return ((hash ^ (hash >>> 13)) >>> 0) % MAX_START_DELAY_MS
}
