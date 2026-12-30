import { describe, expect, it, vi } from 'vitest'
import { createTaskDraft, hasTaskDraft, taskDraftOf } from './task-draft'

describe('task draft', () => {
  it('only warns about an unadded non-empty task in this login', () => {
    const scope = {}
    expect(hasTaskDraft(scope)).toBe(false)
    taskDraftOf(scope).write('  ')
    expect(hasTaskDraft(scope)).toBe(false)
    taskDraftOf(scope).write('补充价格')
    expect(hasTaskDraft(scope)).toBe(true)
    expect(hasTaskDraft({})).toBe(false)
    taskDraftOf(scope).write('')
    expect(hasTaskDraft(scope)).toBe(false)
  })

  it('keeps what one signed-in person typed apart from the next one', () => {
    const first = {}
    taskDraftOf(first).write('改首页颜色')
    expect(taskDraftOf(first).read()).toBe('改首页颜色')
    expect(taskDraftOf({}).read()).toBe('')
  })

  it('tells every open page about a change, and nobody about the same text', () => {
    const draft = createTaskDraft()
    const heard = vi.fn()
    const stop = draft.subscribe(heard)
    draft.write('改页脚')
    draft.write('改页脚')
    stop()
    draft.write('')
    expect(heard).toHaveBeenCalledTimes(1)
  })
})
