import type { MessageItem } from '../../app/MessagesPanel'

export type MessageCategory = 'waiting' | 'task' | 'billing' | 'announcement'
export type MessageFilter = 'all' | MessageCategory

/** 一条消息只存一份，铃铛里的小面板和消息中心都从这里取，时间怎么写由各自算。 */
export interface MessageEntry extends Omit<MessageItem, 'timeLabel'> {
  /** 没有单独分类的提醒只在「全部」和铃铛里显示。 */
  category: MessageCategory | null
  at: string
}

export interface MessageRow {
  entry: MessageEntry
  timeLabel: string
}

export interface MessageGroup {
  dayLabel: string
  rows: ReadonlyArray<MessageRow>
}

function dayNumber(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000
}

function formatDay(date: Date, now: Date): string {
  const days = dayNumber(now) - dayNumber(date)
  if (days <= 0) return '今天'
  if (days === 1) return '昨天'
  const day = `${date.getMonth() + 1} 月 ${date.getDate()} 日`
  return date.getFullYear() === now.getFullYear() ? day : `${date.getFullYear()} 年 ${day}`
}

function formatTime(date: Date, now: Date): string {
  const age = now.getTime() - date.getTime()
  if (age >= 0 && age < 60_000) return '刚刚'
  return [date.getHours(), date.getMinutes()].map((part) => String(part).padStart(2, '0')).join(':')
}

/** 新的在上面，同一天的放在一起；时间读不出来的不知道该排在哪一天，不显示。 */
export function groupMessages(entries: ReadonlyArray<MessageEntry>, filter: MessageFilter, now: Date): ReadonlyArray<MessageGroup> {
  const dated = entries
    .filter(({ category }) => filter === 'all' || category === filter)
    .map((entry) => ({ entry, date: new Date(entry.at) }))
    .filter(({ date }) => !Number.isNaN(date.getTime()))
    .sort((left, right) => right.date.getTime() - left.date.getTime())
  const groups = new Map<string, MessageRow[]>()
  for (const { entry, date } of dated) {
    const dayLabel = formatDay(date, now)
    const rows = groups.get(dayLabel) ?? []
    rows.push({ entry, timeLabel: formatTime(date, now) })
    groups.set(dayLabel, rows)
  }
  return [...groups].map(([dayLabel, rows]) => ({ dayLabel, rows }))
}

/** 小面板里没有按天分开，今天的写几点，再早的写哪一天。 */
export function toMessageItems(entries: ReadonlyArray<MessageEntry>, now: Date): ReadonlyArray<MessageItem> {
  return groupMessages(entries, 'all', now).flatMap(({ dayLabel, rows }) => (
    rows.map(({ entry: { category: _category, at: _at, ...item }, timeLabel }) => ({ ...item, timeLabel: dayLabel === '今天' ? timeLabel : dayLabel }))
  ))
}
