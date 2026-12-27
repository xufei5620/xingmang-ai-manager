import { describe, expect, it } from 'vitest'
import { drawOperationBar, operationBarSize, parseOperationBarAction, placeOperationBar, type OperationBarView } from './operation-bar'

const running: OperationBarView = { operationId: 'o1', providerName: 'Claude', appName: '进销存', progress: null, step: null, state: { status: 'running' } }
const progress = { verb: '已录入', done: 12, total: 40, unit: '笔' }

describe('what the operation bar shows', () => {
  it('says who operates what, and always offers a way to stop that counts at once', () => {
    const drawings = [
      running, { ...running, state: { status: 'paused', reason: 'customer', message: '已暂停' } },
      { ...running, state: { status: 'confirming', confirmationId: 'q1', question: '要提交吗？', detail: '提交', accept: '提交', refuse: '停止', fullText: null } },
    ].map((view) => drawOperationBar(view as OperationBarView))
    expect(drawings.map(({ title }) => title)).toEqual(['Claude 正在操作进销存', '已暂停', '要提交吗？'])
    for (const { buttons } of drawings) {
      const stop = buttons.find(({ action }) => action.type === 'stop')
      expect(stop).toMatchObject({ action: { operationId: 'o1' } })
      expect(stop?.settle).toBeUndefined()
    }
    // The two that let something happen have to stand still first.
    expect(drawings.flatMap(({ buttons }) => buttons).filter(({ settle }) => settle).map(({ action }) => action)).toEqual([
      { type: 'resume', operationId: 'o1' }, { type: 'confirm', operationId: 'o1', confirmationId: 'q1' },
    ])
  })

  it('shows the progress before the current step, and never more than a full ring', () => {
    expect(drawOperationBar({ ...running, step: '正在填字' })).toMatchObject({ detail: '正在填字', share: 0 })
    expect(drawOperationBar({ ...running, step: '正在填字', progress })).toMatchObject({ detail: '已录入 12 / 40 笔', share: 0.3 })
    expect(drawOperationBar({ ...running, progress: { ...progress, total: 0 } }).share).toBe(0)
    expect(drawOperationBar({ ...running, progress: { ...progress, done: 90 } }).share).toBe(1)
  })

  it('counts every question as a new one', () => {
    const ask = (confirmationId: string) => drawOperationBar({ ...running, state: { status: 'confirming', confirmationId, question: '要提交吗？', detail: '', accept: '提交', refuse: '停止', fullText: null } }).key
    expect(ask('q1')).not.toBe(ask('q2'))
  })

  it('sits in the middle of the top edge, grows for a long text, and fits a narrow screen', () => {
    expect(placeOperationBar({ x: 1920, y: 40, width: 1920 })).toEqual({ x: 1920 + 650, y: 54, width: 620, height: 60 })
    expect(placeOperationBar({ x: 0, y: 0, width: 1920 }, true).height).toBe(operationBarSize.height + operationBarSize.fullTextHeight)
    expect(placeOperationBar({ x: 0, y: 0, width: 500 })).toMatchObject({ x: 14, width: 472 })
  })
})

describe('what the operation bar may say back', () => {
  it('takes the four actions and nothing around them', () => {
    for (const type of ['pause', 'resume', 'stop'] as const) expect(parseOperationBarAction({ type, operationId: 'o1' })).toEqual({ type, operationId: 'o1' })
    expect(parseOperationBarAction({ type: 'confirm', operationId: 'o1', confirmationId: 'q1' })).toEqual({ type: 'confirm', operationId: 'o1', confirmationId: 'q1' })
    for (const value of [
      null, undefined, 'stop', [], ['stop'], {}, { type: 'stop' }, { type: 'stop', operationId: '' }, { type: 'stop', operationId: 7 }, { type: 'stop', operationId: '../x' }, { type: 'stop', operationId: 'x'.repeat(65) },
      { type: 'click', operationId: 'o1' }, { type: 'toString', operationId: 'o1' }, { type: 'resume', operationId: 'o1', confirmed: true }, { type: 'resume', operationId: 'o1', confirmationId: 'q1' },
      { type: 'confirm', operationId: 'o1' }, { type: 'confirm', operationId: 'o1', confirmationId: 1 }, { type: 'confirm', operationId: 'o1', confirmationId: 'q1', more: 1 },
    ]) expect(parseOperationBarAction(value), JSON.stringify(value)).toBeNull()
  })
})
