import { describe, expect, it } from 'vitest'
import { collectFilledValues, describeBlockedApp, describeOperation, describeStopped, isClickSettled, progressShare } from './operation-state'

const entered = (done: number, total = 40) => ({ verb: '已录入', done, total, unit: '笔' })

describe('operation text', () => {
  it('says how far it got and where it would go on from', () => {
    expect(describeStopped(entered(12))).toEqual({ text: '已停止。已录入 12 笔，剩余 28 笔未录入。', resume: '从第 13 笔继续' })
  })

  it('does not invent a remainder when no total was reported or everything is done', () => {
    expect(describeStopped(undefined)).toEqual({ text: '已停止。已完成的操作已保留。', resume: '继续' })
    expect(describeStopped(entered(40))).toEqual({ text: '已停止。已录入 40 笔。', resume: '继续' })
    expect(describeStopped(entered(41)).text).not.toContain('-')
  })

  it('shows the step when there is no progress and the question while confirming', () => {
    expect(describeOperation({ status: 'running', step: '打开出库单' }, 'DeepSeek', '进销存')).toEqual({ title: 'DeepSeek 正在操作进销存', detail: '打开出库单' })
    expect(describeOperation({ status: 'paused', progress: entered(12) }, 'DeepSeek', '进销存')).toEqual({ title: '您正在操作，已暂停', detail: '已录入 12 / 40 笔' })
    expect(describeOperation({ status: 'confirming', kind: 'delete', question: '删除 2 条记录？' }, 'DeepSeek', '进销存')).toEqual({ title: '删除 2 条记录？', detail: undefined })
  })

  it('tells the customer what to do by hand for every blocked kind', () => {
    for (const kind of ['payment', 'password', 'system'] as const) expect(describeBlockedApp(kind)).toContain('手动')
  })
})

describe('progress ring', () => {
  it('stays between empty and full for impossible numbers', () => {
    expect(progressShare(entered(12))).toBeCloseTo(0.3)
    expect(progressShare(undefined)).toBe(0)
    expect(progressShare(entered(3, 0))).toBe(0)
    expect(progressShare(entered(-1))).toBe(0)
    expect(progressShare(entered(41))).toBe(1)
    expect(progressShare(entered(Number.NaN))).toBe(0)
  })
})

describe('missing values', () => {
  it('hands over only the rows the customer filled in', () => {
    const rows = [
      { id: '17', position: '第 17 行', description: '手工碗', field: '商品编号' },
      { id: '29', position: '第 29 行', description: '杯垫', field: '商品编号' },
      { id: '30', position: '第 30 行', description: '茶杯', field: '商品编号', filled: true },
    ]
    expect(collectFilledValues(rows, { 17: ' B-02 ', 29: '  ', 30: 'late', other: 'x' })).toEqual({ 17: 'B-02' })
  })
})

describe('settled clicks', () => {
  it('ignores a click made before the buttons had been there for half a second', () => {
    expect(isClickSettled(1000, 1499)).toBe(false)
    expect(isClickSettled(1000, 1500)).toBe(true)
    expect(isClickSettled(Number.POSITIVE_INFINITY, 1500)).toBe(false)
  })
})
