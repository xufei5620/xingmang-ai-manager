import { describe, expect, it } from 'vitest'
import type { ChatSessionState } from '../chat/chat-session'
import { createFakeSession } from '../fake-bridge'
import { countRunningConversations, readAccountTasks } from './running-tasks'

function state(listed: Record<string, string | null>, opened: Record<string, string | null> = {}): Pick<ChatSessionState, 'list' | 'conversations'> {
  return {
    list: { items: Object.entries(listed).map(([conversationId, activeTurnId]) => ({ conversationId, activeTurnId })) },
    conversations: Object.fromEntries(Object.entries(opened).map(([id, activeTurnId]) => [id, { detail: { activeTurnId } }])),
  } as unknown as Pick<ChatSessionState, 'list' | 'conversations'>
}

describe('running conversations', () => {
  it('prefers the current host summary over an older list and never counts the same chat twice', async () => {
    const work = [{ label: '对话', count: 1, mayCost: true }, { label: 'AI 群聊', count: 2, mayCost: true }]
    const account = { getSession: async () => ({ ok: true as const, data: createFakeSession({ runningWork: work }) }) }
    const tasks = await readAccountTasks(account, '切换账号', 1)
    expect(tasks?.runningTaskCount).toBe(3)
    expect(tasks?.runningTaskWarning).toMatch(/对话.*AI 群聊.*切换账号.*可能已扣费/)
    work.length = 0
    expect(await readAccountTasks(account, '退出登录', 1)).toEqual({ runningTaskCount: 0 })
  })

  it('does not treat a failed activity read as permission to leave', async () => {
    const account = { getSession: async () => { throw new Error('disconnected') } }
    expect(await readAccountTasks(account, '退出登录', 0)).toBeNull()
  })

  it('counts each conversation once, whichever copy heard about it first', () => {
    expect(countRunningConversations(state({ a: null, b: null }))).toBe(0)
    expect(countRunningConversations(state({ a: 'turn', b: null }, { a: 'turn', b: 'turn' }))).toBe(2)
    expect(countRunningConversations(state({}, { fresh: 'turn' }))).toBe(1)
  })
})
