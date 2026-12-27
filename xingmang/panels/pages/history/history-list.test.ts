import { describe, expect, it } from 'vitest'
import { baseDetail } from '../../fixtures/conversation'
import { buildHistoryEntry, describeStatus, formatUpdatedAt, readNewTitle, readPreview, selectEntries, type HistoryEntry } from './history-list'

function entry(id: string, change: Partial<HistoryEntry> = {}): HistoryEntry {
  return { id, title: id, provider: { id: 'codex', name: 'Codex', logo: 'openai' }, updatedAt: '2025-12-26T06:00:00.000Z', ...change }
}

const waiting = entry('waiting', { status: { kind: 'waiting', label: '待回答', answer: true } })
const running = entry('running', { status: { kind: 'running', label: '进行中' } })
const failed = entry('failed', { status: { kind: 'failed', label: '网络中断' }, summary: 'Quarterly Report' })
const done = entry('done', { provider: { id: 'deepseek', name: 'DeepSeek', logo: 'deepseek' }, pinned: true })
const entries = [waiting, running, failed, done]
const ids = (query: Parameters<typeof selectEntries>[1]) => selectEntries(entries, query).map(({ id }) => id)

describe('history list', () => {
  it('puts pinned conversations first and keeps the given order otherwise', () => {
    expect(ids({ filter: 'all', text: '' })).toEqual(['done', 'waiting', 'running', 'failed'])
  })

  it('counts interrupted conversations as unfinished and puts each conversation under exactly one filter', () => {
    expect(ids({ filter: 'waiting', text: '' })).toEqual(['waiting'])
    expect(ids({ filter: 'active', text: '' })).toEqual(['running', 'failed'])
    expect(ids({ filter: 'finished', text: '' })).toEqual(['done'])
  })

  it('searches the title and the first question, ignoring case, together with the other filters', () => {
    expect(ids({ filter: 'all', text: ' report ' })).toEqual(['failed'])
    expect(ids({ filter: 'finished', text: 'report' })).toEqual([])
    expect(ids({ filter: 'all', providerId: 'deepseek', text: '' })).toEqual(['done'])
  })

  it('says what a conversation is waiting for only when that is known', () => {
    const state = { runState: 'awaiting-answer', hasPendingRequest: true, lastStopReason: null } as const
    expect(describeStatus(state)).toEqual({ kind: 'waiting', label: '待处理', answer: false })
    expect(describeStatus(state, 'permission')?.label).toBe('待确认')
    expect(describeStatus(state, 'question')).toEqual({ kind: 'waiting', label: '待回答', answer: true })
  })

  it('builds a row from what the main process gives, with or without the newer fields', () => {
    const provider = { id: 'codex', name: 'Codex', logo: 'openai' } as const
    expect(buildHistoryEntry(baseDetail, provider)).toMatchObject({ id: baseDetail.conversationId, title: baseDetail.title, summary: undefined, status: undefined })
    const waitingForAnswer = { ...baseDetail, runState: 'awaiting-answer', hasPendingRequest: true, pendingRequestKind: 'question', lastMessagePreview: '使用哪种格式？', pinned: true } as const
    expect(buildHistoryEntry(waitingForAnswer, provider)).toMatchObject({ summary: '使用哪种格式？', pinned: true, status: { label: '待回答' } })
  })

  it('shows the preview without the marks used for layout', () => {
    expect(readPreview('你好，我可以帮你**写代码、改文件**。')).toBe('你好，我可以帮你写代码、改文件。')
    expect(readPreview('## 结果\n- 改了 `my_file_name.ts`\n- 见[说明](https://example.test/a)')).toBe('结果 改了 my_file_name.ts 见说明')
    expect(readPreview('先看**这一段还没')).toBe('先看这一段还没')
    expect(readPreview('2 ** 3 = 8')).toBe('2 ** 3 = 8')
  })

  it('tells a stop by the customer from an interruption, and shows nothing once finished', () => {
    const idle = { runState: 'idle', hasPendingRequest: false } as const
    expect(describeStatus({ ...idle, lastStopReason: 'user-stopped' })?.kind).toBe('stopped')
    expect(describeStatus({ ...idle, lastStopReason: 'insufficient-balance' })).toEqual({ kind: 'failed', label: '余额不足' })
    expect(describeStatus({ ...idle, runState: 'failed', lastStopReason: null })?.label).toBe('未完成')
    expect(describeStatus(idle)).toBeUndefined()
  })

  it('writes the time by calendar day rather than by elapsed hours', () => {
    const now = new Date(2025, 11, 26, 0, 30)
    const label = (...parts: [number, number, number, number, number]) => formatUpdatedAt(new Date(...parts).toISOString(), now)
    expect(label(2025, 11, 26, 0, 30)).toBe('刚刚')
    expect(label(2025, 11, 25, 23, 50)).toBe('40 分钟前')
    expect(label(2025, 11, 25, 23, 0)).toBe('昨天')
    expect(label(2025, 11, 18, 9, 0)).toBe('12 月 18 日')
    expect(label(2024, 11, 18, 9, 0)).toBe('2024 年 12 月 18 日')
    expect(formatUpdatedAt(new Date(2025, 11, 26, 9, 0).toISOString(), new Date(2025, 11, 26, 20, 0))).toBe('今天')
    expect(formatUpdatedAt('not a date', now)).toBe('')
  })

  it('treats an empty or unchanged name as no change', () => {
    expect(readNewTitle('  ', '订单')).toBeUndefined()
    expect(readNewTitle(' 订单 ', '订单')).toBeUndefined()
    expect(readNewTitle('订单\n12 月', '订单')).toBe('订单 12 月')
    expect(readNewTitle('长'.repeat(80), '订单')).toHaveLength(60)
  })
})
