import { describe, expect, it, vi } from 'vitest'
import { createTaskDraft, taskDraftOf } from './task-draft'

describe('task draft', () => {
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
