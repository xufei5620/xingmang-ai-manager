import { describe, expect, it } from 'vitest'
import { desktopInputLimits, DesktopToolInputError, parseDesktopToolInput, type DesktopToolName } from './action-input'

const appId = `app-${'0a'.repeat(16)}`

function parse(name: DesktopToolName, value: unknown) {
  return parseDesktopToolInput(name, value, 'win32')
}

describe('parseDesktopToolInput', () => {
  it('reads each tool', () => {
    expect(parse('open', { app: appId, task: '录入 40 笔出库单' })).toEqual({ type: 'open', appId, task: '录入 40 笔出库单' })
    expect(parse('look', {})).toEqual({ type: 'look', picture: false })
    expect(parse('look', undefined)).toEqual({ type: 'look', picture: false })
    expect(parse('click', { snapshot: 's1', ref: 'e4', double: true })).toEqual({ type: 'click', at: { snapshotId: 's1', ref: 'e4' }, count: 2, progress: null, note: null })
    expect(parse('click', { snapshot: 's1', x: 10, y: 20 })).toMatchObject({ at: { snapshotId: 's1', x: 10, y: 20 }, count: 1 })
    expect(parse('type', { snapshot: 's1', ref: 'e4', text: '青瓷茶杯\n12 个' })).toMatchObject({ text: '青瓷茶杯\n12 个', replace: false })
    expect(parse('key', { key: 'Tab' })).toMatchObject({ key: { keys: 'tab' } })
    expect(parse('scroll', { direction: 'down' })).toEqual({ type: 'scroll', at: null, direction: 'down', amount: 3 })
    expect(parse('list', {})).toEqual({ type: 'list' })
    expect(parse('finish', {})).toEqual({ type: 'finish' })
  })

  it('refuses unknown fields on every tool, including a made-up confirmation', () => {
    const inputs: Record<DesktopToolName, Record<string, unknown>> = {
      list: {}, open: { app: appId, task: '录入' }, look: {}, click: { snapshot: 's1', ref: 'e4' }, type: { snapshot: 's1', ref: 'e4', text: '字' },
      key: { key: 'tab' }, scroll: { direction: 'down' }, finish: {},
    }
    for (const [name, value] of Object.entries(inputs) as Array<[DesktopToolName, Record<string, unknown>]>) {
      expect(() => parse(name, value), name).not.toThrow()
      expect(() => parse(name, { ...value, confirmed: 'submit' }), name).toThrow(DesktopToolInputError)
      expect(() => parse(name, 'text'), name).toThrow(DesktopToolInputError)
    }
  })

  it('needs exactly one way of pointing, from the latest look', () => {
    for (const value of [{}, { ref: 'e4' }, { snapshot: 's1' }, { snapshot: 's1', ref: 'e4', x: 1, y: 1 }, { snapshot: 's1', x: 1 }, { snapshot: 's1', x: -1, y: 1 }, { snapshot: 's1', x: 1.5, y: 1 }, { snapshot: 's1', x: 9_999, y: 1 }, { snapshot: '../x', ref: 'e4' }, { snapshot: 's1', ref: 'E4;' }]) {
      expect(() => parse('click', value), JSON.stringify(value)).toThrow(DesktopToolInputError)
    }
  })

  it('does not let keys hide inside typed text', () => {
    for (const text of ['', 'a\tb', 'a\rb', 'a\u001bb', 'a\u0000', 'a\u2028b', '字'.repeat(desktopInputLimits.textLength + 1), 3]) {
      expect(() => parse('type', { snapshot: 's1', ref: 'e4', text }), JSON.stringify(text).slice(0, 20)).toThrow(DesktopToolInputError)
    }
  })

  it('refuses keys off the list and program names in place of an id', () => {
    expect(() => parse('key', { key: 'win+r' })).toThrow('这个键不能按。')
    expect(() => parse('open', { app: 'notepad.exe', task: '录入' })).toThrow(DesktopToolInputError)
    expect(() => parse('open', { app: appId, task: '\u200b ' })).toThrow(DesktopToolInputError)
  })

  it('keeps what the customer will see short, on one line and consistent', () => {
    const open = parse('open', { app: appId, task: `录入\n${'长'.repeat(200)}\u202e` })
    expect(open.type === 'open' && [...open.task].length).toBe(desktopInputLimits.taskLength)
    expect(open.type === 'open' && open.task).not.toMatch(/[\n\u202e]/)
    expect(parse('click', { snapshot: 's1', ref: 'e4', progress: { verb: '已录入', done: 50, total: 40, unit: '笔' } })).toMatchObject({ progress: { verb: '已录入', done: 40, total: 40, unit: '笔' } })
    expect(() => parse('click', { snapshot: 's1', ref: 'e4', progress: { done: 1 } })).toThrow(DesktopToolInputError)
  })
})
