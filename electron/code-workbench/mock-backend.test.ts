import { describe, expect, it } from 'vitest'
import { createMockUiBackend } from '../../xingmang/core'
import type { UiResult } from '../ui-bridge/core/common'
import { CODE_WORKBENCH_LIMITS as limits, type CodeWorkbenchDomainEvent } from '../ui-bridge/core/code-workbench-contract'

function take<T>(result: UiResult<T, string>): T {
  if (!result.ok) throw new Error(result.error.code)
  return result.data
}

describe('coding workspace of the mock backend', () => {
  it('opens ordinary conversations of the mock chat service and follows what they are doing', async () => {
    const { coding, chat, flushTurns } = createMockUiBackend({ turnStepDelayMs: 0 })
    const { projectId } = take(await coding.addProject()).project!
    const { conversationId } = take(await coding.createConversation({ projectId, providerId: 'codex' }))
    expect(take(await chat.listConversations()).items.map((item) => item.conversationId)).toContain(conversationId)
    const events: CodeWorkbenchDomainEvent[] = []
    coding.subscribe((event) => { events.push(event) })
    expect(take(await chat.sendMessage({ conversationId, clientRequestId: 'request-1', text: '把首页改成蓝色' }))).toMatchObject({ accepted: true })
    await flushTurns()
    const states = events.map(({ snapshot }) => snapshot.projects[0].conversations[0].state)
    expect(states[0]).toBe('running')
    expect(events[0].snapshot.projects[0].conversations[0].title).toBe('把首页改成蓝色')
  })

  it('keeps the assigned conversation and publishes exactly one snapshot per removal and undo', async () => {
    const { coding, chat, getLease } = createMockUiBackend()
    const { projectId } = take(await coding.addProject()).project!
    const { taskId } = take(await coding.addTask({ projectId, title: '检查表格' }))
    const opening = coding.assignTask({ taskId, providerId: 'codex' })
    const removal = coding.removeTasks({ taskId })
    const hidden = coding.removeProject({ projectId })
    expect(await removal).toMatchObject({ ok: false, error: { code: 'PROJECT_BUSY' } })
    expect(await hidden).toMatchObject({ ok: false, error: { code: 'PROJECT_BUSY' } })
    const { conversationId } = take(await opening)
    const before = take(await coding.getWorkspace())
    const events: CodeWorkbenchDomainEvent[] = []
    coding.subscribe((event) => { events.push(event) })
    const result = take(await coding.removeTasks({ taskId }))
    expect(result).toEqual({ removed: 1, undoId: expect.any(String) })
    const after = take(await coding.getWorkspace())
    expect(after).toEqual({ projects: before.projects, tasks: [] })
    expect(take(await chat.listConversations()).items.map((item) => item.conversationId)).toContain(conversationId)
    expect(await coding.removeTasks({ taskId })).toMatchObject({ ok: false, error: { code: 'TASK_NOT_FOUND' } })
    const undo = { undoId: result.undoId }
    expect(take(await coding.restoreTasks(undo))).toEqual({ restored: 1 })
    expect(await coding.restoreTasks(undo)).toMatchObject({ ok: false, error: { code: 'TASK_NOT_FOUND' } })
    expect(take(await coding.getWorkspace())).toEqual(before)
    expect(events).toEqual([after, before].map((snapshot) => ({ type: 'workspace-changed', sessionRevision: getLease()!.sessionRevision, snapshot })))
  })

  it('clears only visible completed tasks and restores whole batches in creation order', async () => {
    const { coding } = createMockUiBackend()
    const first = take(await coding.addProject()).project!.projectId
    const second = take(await coding.addProject()).project!.projectId
    const hidden = take(await coding.addProject()).project!.projectId
    async function complete(projectId: string) {
      const { taskId } = take(await coding.addTask({ projectId, title: '查错' }))
      return take(await coding.setTaskDone({ taskId, done: true }))
    }
    await complete(first)
    const pending = take(await coding.addTask({ projectId: first, title: '改首页' }))
    const archived = await complete(hidden)
    await complete(second)
    const original = take(await coding.getWorkspace()).tasks
    take(await coding.removeProject({ projectId: hidden }))
    expect(await coding.setTaskDone({ taskId: archived.taskId, done: false })).toMatchObject({ ok: false, error: { code: 'PROJECT_NOT_FOUND' } })
    expect((await coding.removeTasks({ taskId: archived.taskId })).ok).toBe(false)
    const batch = take(await coding.removeTasks({ completed: true }))
    expect(batch.removed).toBe(2)
    expect(take(await coding.getWorkspace()).tasks).toEqual([pending])
    expect(await coding.removeTasks({ completed: true })).toMatchObject({ ok: false, error: { code: 'TASK_NOT_FOUND' } })
    const single = take(await coding.removeTasks({ taskId: pending.taskId }))
    take(await coding.removeProject({ projectId: second }))
    expect((await coding.restoreTasks({ undoId: batch.undoId })).ok).toBe(false)
    expect(take(await coding.getWorkspace()).tasks).toEqual([])
    take(await coding.restoreProject({ projectId: second }))
    take(await coding.restoreProject({ projectId: hidden }))
    expect(take(await coding.getWorkspace()).tasks).toEqual([archived])
    const newest = take(await coding.addTask({ projectId: first, title: '写说明' }))
    expect(take(await coding.restoreTasks({ undoId: batch.undoId }))).toEqual({ restored: 2 })
    expect(take(await coding.restoreTasks({ undoId: single.undoId }))).toEqual({ restored: 1 })
    expect(take(await coding.getWorkspace()).tasks).toEqual([newest, ...original])
  })

  it('expires task undo ids on account changes, even after signing back in', async () => {
    const { coding, getLease, switchAccount } = createMockUiBackend()
    const original = getLease()!
    const { projectId } = take(await coding.addProject()).project!
    const { taskId } = take(await coding.addTask({ projectId, title: '改首页' }))
    const { undoId } = take(await coding.removeTasks({ taskId }))
    switchAccount({ ...original, userId: original.userId + 1 })
    expect(await coding.restoreTasks({ undoId })).toMatchObject({ ok: false, error: { code: 'TASK_NOT_FOUND' } })
    expect(take(await coding.getWorkspace())).toEqual({ projects: [], tasks: [] })
    switchAccount(original)
    expect(await coding.restoreTasks({ undoId })).toMatchObject({ ok: false, error: { code: 'TASK_NOT_FOUND' } })
    expect(take(await coding.getWorkspace()).tasks).toEqual([])
  })

  it('never overfills the list or keeps partial batches beyond the undo limit', async () => {
    const { coding } = createMockUiBackend()
    const { projectId } = take(await coding.addProject()).project!
    const add = () => coding.addTask({ projectId, title: '改首页' })
    for (let i = 0; i < limits.maxTasks; i += 1) {
      const { taskId } = take(await add())
      take(await coding.setTaskDone({ taskId, done: true }))
    }
    expect(await add()).toMatchObject({ ok: false, error: { code: 'LIMIT_REACHED' } })
    const { undoId } = take(await coding.removeTasks({ completed: true }))
    const newer = take(await add())
    expect(await coding.restoreTasks({ undoId })).toMatchObject({ ok: false, error: { code: 'LIMIT_REACHED' } })
    expect(take(await coding.getWorkspace()).tasks).toEqual([newer])
    const latest = take(await coding.removeTasks({ taskId: newer.taskId }))
    expect(await coding.restoreTasks({ undoId })).toMatchObject({ ok: false, error: { code: 'TASK_NOT_FOUND' } })
    take(await coding.restoreTasks({ undoId: latest.undoId }))
    expect(take(await coding.getWorkspace()).tasks).toEqual([newer])
  })

  it('takes a removal back, and keeps the projects of two people apart', async () => {
    const { coding, mockCoding, switchAccount } = createMockUiBackend()
    const { projectId } = take(await coding.addProject()).project!
    take(await coding.addTask({ projectId, title: '改首页' }))
    take(await coding.removeProject({ projectId }))
    expect(take(await coding.getWorkspace())).toEqual({ projects: [], tasks: [] })
    take(await coding.restoreProject({ projectId }))
    expect(take(await coding.getWorkspace())).toMatchObject({ projects: [{ projectId }], tasks: [{ title: '改首页' }] })
    mockCoding.chooseNext(null)
    expect(take(await coding.addProject())).toEqual({ canceled: true, project: null })

    const events: CodeWorkbenchDomainEvent[] = []
    coding.subscribe((event) => { events.push(event) })
    switchAccount({ siteId: 'xm', userId: 20002, sessionRevision: 9 })
    expect(events).toEqual([{ type: 'workspace-changed', sessionRevision: 9, snapshot: { projects: [], tasks: [] } }])
  })
})
