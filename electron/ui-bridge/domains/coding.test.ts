import path from 'node:path'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { parseWorkbench } from '../../code-workbench/model'
import { codingDomain } from './coding'

const layout = { windowIds: ['chat-1', 'chat-2'], focusedId: 'chat-2', maximizedId: 'chat-1', panel: 'changes', panelFull: false, panelWidth: 420 }

/** 每个方法一份合格的入参，下面照着多一个、少一个字段。 */
const inputs: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  removeProject: { projectId: 'p1' },
  restoreProject: { projectId: 'p1' },
  createConversation: { projectId: 'p1', providerId: 'codex' },
  openConversation: { projectId: 'p1', conversationId: 'chat-1' },
  saveLayout: { projectId: 'p1', layout },
  openFolder: { projectId: 'p1' },
  listChanges: { projectId: 'p1' },
  setChangeViewed: { projectId: 'p1', changeId: 'c1', viewed: true },
  addTask: { projectId: 'p1', title: '改颜色' },
  setTaskDone: { taskId: 't1', done: true },
  assignTask: { taskId: 't1', providerId: 'claude' },
}

function check(method: string, value: unknown): unknown {
  const { input } = codingDomain.methods[method as keyof typeof codingDomain.methods] as { readonly input: 'none' | ((value: unknown) => unknown) }
  if (input === 'none') throw new Error(`${method} takes nothing`)
  return input(value)
}

describe('coding domain input', () => {
  it('covers every method that takes something', () => {
    const taking = Object.entries(codingDomain.methods).filter(([, { input }]) => input !== 'none').map(([name]) => name)
    expect(taking.sort()).toEqual(Object.keys(inputs).sort())
  })

  it.each(Object.keys(inputs))('%s refuses a missing or an extra field', (method) => {
    const input = inputs[method]
    expect(check(method, input)).toEqual(input)
    expect(() => check(method, { ...input, extra: 1 })).toThrow('未知字段')
    for (const key of Object.keys(input)) {
      const { [key]: _removed, ...rest } = input
      expect(() => check(method, rest), key).toThrow()
    }
  })

  it('refuses unknown tools and panels, too many windows, and anything that is not a plain id', () => {
    expect(() => check('createConversation', { projectId: 'p1', providerId: 'gemini' })).toThrow()
    expect(() => check('listChanges', { projectId: '../../elsewhere' })).toThrow()
    expect(() => check('openConversation', { projectId: 'p1', conversationId: 'a\nb' })).toThrow()
    for (const change of [{ panel: 'terminal' }, { panelWidth: 1.5 }, { panelWidth: -1 }, { windowIds: Array.from({ length: 25 }, (_, index) => `chat-${index}`) }, { windowIds: [1] }, { extra: 1 }]) {
      expect(() => check('saveLayout', { projectId: 'p1', layout: { ...layout, ...change } })).toThrow()
    }
    expect(check('saveLayout', { projectId: 'p1', layout: { windowIds: [] } })).toEqual({ projectId: 'p1', layout: { windowIds: [] } })
    expect(() => check('addTask', { projectId: 'p1', title: 'x'.repeat(201) })).toThrow()
  })

  it.each(['part@name', 'a..b', ' c1', 'c1 ', 'a'.repeat(129)])('rejects an invalid change identifier %s before forwarding it', (changeId) => {
    expect(() => check('setChangeViewed', { ...inputs.setChangeViewed, changeId })).toThrow()
  })

  it('accepts the same unmodified change identifiers as the project file with random inputs', () => {
    const ids = fc.string({ unit: fc.constantFrom(...'abcXYZ019._:-@/ '.split('')), maxLength: 40 })
    fc.assert(fc.property(ids, (changeId) => {
      const input = { projectId: 'p1', changeId, viewed: true }
      const project = {
        projectId: 'p1', path: path.resolve('project'), lastUsedAt: '2026-12-26T00:00:00.000Z',
        conversations: [], layout: null, viewedChangeIds: [changeId],
      }
      if (parseWorkbench({ projects: [project], tasks: [] })) expect(check('setChangeViewed', input)).toEqual(input)
      else expect(() => check('setChangeViewed', input)).toThrow()
    }))
  })
})
