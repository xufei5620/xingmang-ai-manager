import { describe, expect, it } from 'vitest'
import { createMockUiBackend } from '../../xingmang/core'
import type { UiResult } from '../ui-bridge/core/common'
import type { CodeWorkbenchDomainEvent } from '../ui-bridge/core/code-workbench-contract'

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
