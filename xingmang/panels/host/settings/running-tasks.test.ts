import { describe, expect, it } from 'vitest'
import type { ChatSessionState } from '../chat/chat-session'
import { countRunningConversations } from './running-tasks'

function state(listed: Record<string, string | null>, opened: Record<string, string | null> = {}): Pick<ChatSessionState, 'list' | 'conversations'> {
  return {
    list: { items: Object.entries(listed).map(([conversationId, activeTurnId]) => ({ conversationId, activeTurnId })) },
    conversations: Object.fromEntries(Object.entries(opened).map(([id, activeTurnId]) => [id, { detail: { activeTurnId } }])),
  } as unknown as Pick<ChatSessionState, 'list' | 'conversations'>
}

describe('running conversations', () => {
  it('counts each conversation once, whichever copy heard about it first', () => {
    expect(countRunningConversations(state({ a: null, b: null }))).toBe(0)
    expect(countRunningConversations(state({ a: 'turn', b: null }, { a: 'turn', b: 'turn' }))).toBe(2)
    expect(countRunningConversations(state({}, { fresh: 'turn' }))).toBe(1)
  })
})
