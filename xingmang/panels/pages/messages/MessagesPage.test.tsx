import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { groupMessages, toMessageItems, type MessageEntry } from './message-list'
import { MessagesPage, type MessagesPageProps } from './MessagesPage'

const now = new Date(2026, 11, 22, 19, 40, 30)

function entry(id: string, at: Date, more: Partial<MessageEntry> = {}): MessageEntry {
  return { id, at: at.toISOString(), category: 'task', title: id, detail: '任务已完成', icon: 'tag', tone: 'system', ...more }
}

const entries = [
  entry('old', new Date(2025, 11, 31, 9, 5), { category: 'billing' }),
  entry('new', new Date(2026, 11, 22, 19, 40), { category: 'waiting', unread: true }),
  entry('late', new Date(2026, 11, 21, 23, 59)),
  entry('early', new Date(2026, 11, 22, 0, 1)),
  entry('month', new Date(2026, 11, 2, 8, 0)),
]

function draw(props: Partial<MessagesPageProps> = {}): string {
  return renderToStaticMarkup(<MessagesPage state={{ status: 'ready', entries }} now={() => now} onOpen={() => undefined} onReadAll={() => undefined} onReload={() => undefined} {...props} />)
}

describe('message list', () => {
  it('puts the newest first and groups by calendar day, not by hours passed', () => {
    expect(groupMessages(entries, 'all', now).map(({ dayLabel, rows }) => [dayLabel, ...rows.map(({ entry: { id }, timeLabel }) => `${id} ${timeLabel}`)])).toEqual([
      ['今天', 'new 刚刚', 'early 00:01'],
      ['昨天', 'late 23:59'],
      ['12 月 2 日', 'month 08:00'],
      ['2025 年 12 月 31 日', 'old 09:05'],
    ])
  })

  it('keeps only the chosen kind and leaves out what has no readable time', () => {
    expect(groupMessages([...entries, { ...entries[0], id: 'broken', at: 'soon' }], 'billing', now).flatMap(({ rows }) => rows.map(({ entry: { id } }) => id))).toEqual(['old'])
  })

  it('shows a clock for today and a day for anything older in the small panel', () => {
    expect(toMessageItems(entries, now).map(({ id, timeLabel }) => `${id} ${timeLabel}`)).toEqual(['new 刚刚', 'early 00:01', 'late 昨天', 'month 12 月 2 日', 'old 2025 年 12 月 31 日'])
    expect(toMessageItems(entries, now)[0]).not.toHaveProperty('category')
  })

  it('does not call a message from the future just now', () => {
    expect(toMessageItems([entry('ahead', new Date(2026, 11, 22, 21, 0))], now)[0].timeLabel).toBe('21:00')
  })
})

describe('message center', () => {
  it('leaves out the kinds that nothing reports yet', () => {
    expect(draw()).toContain('账单')
    const html = draw({ categories: ['waiting', 'announcement'] })
    for (const label of ['全部', '待确认', '公告']) expect(html).toContain(`>${label}<`)
    for (const label of ['账单', '任务']) expect(html).not.toContain(`>${label}<`)
  })

  it('tells a screen reader which rows are unread', () => {
    expect(draw().match(/未读/g)).toHaveLength(1)
  })

  it('only offers to mark everything read when something is unread', () => {
    expect(draw()).not.toContain('disabled')
    expect(draw({ state: { status: 'ready', entries: entries.map((item) => ({ ...item, unread: false })) } })).toMatch(/disabled=""[^>]*>全部标为已读/)
  })

  it('says loading, failed and empty apart', () => {
    expect(draw({ state: { status: 'loading' } })).toContain('正在读取消息')
    const failed = draw({ state: { status: 'failed' } })
    expect(failed).toContain('消息读取失败')
    expect(failed).not.toContain('暂无消息')
    expect(draw({ state: { status: 'ready', entries: [] } })).toContain('暂无消息')
  })

  it('hides the way to the notification settings when that page is not open', () => {
    expect(draw()).not.toContain('通知设置')
    expect(draw({ onNotificationSettings: () => undefined })).toContain('通知设置')
  })
})
