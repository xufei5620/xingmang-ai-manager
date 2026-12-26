import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatConversationDetail, ChatDomainEvent, ChatMessageRecord } from '../../../core/chat-contract'
import { buildConversationFixture, conversationScenarios } from '../../fixtures/conversation'
import { applyChatEvent, createEventBuffer, prependEarlier } from './conversation-store'

const now = () => new Date('2025-12-26T06:32:00.000Z')

function empty(): ChatConversationDetail {
  const { state } = buildConversationFixture(conversationScenarios['对话状态21_未发送'] ?? {})
  if (state.status !== 'ready') throw new Error('示例数据里应当有内容')
  return state.detail
}

const { conversationId } = empty()
const base = { sessionRevision: 1, conversationId, turnId: 't1' } as const
const user: ChatMessageRecord = { messageId: 'u1', turnId: 't1', role: 'user', content: '你好', createdAt: now().toISOString(), status: 'completed' }

function play(events: ReadonlyArray<ChatDomainEvent>, start = empty()): ChatConversationDetail {
  return events.reduce((detail, event) => applyChatEvent(detail, event, now), start)
}

const started: ChatDomainEvent = { ...base, type: 'turn-started', message: user }

function delta(text: string, messageId = 'a1'): ChatDomainEvent {
  return { ...base, type: 'message-delta', messageId, delta: text }
}

describe('applying chat events', () => {
  it('builds up an answer and leaves the other messages untouched', () => {
    const before = play([started, delta('你')])
    const after = play([delta('好')], before)
    expect(after.messages.at(-1)).toMatchObject({ role: 'assistant', content: '你好', status: 'streaming' })
    expect(after.messages[0]).toBe(before.messages[0])
  })

  it('ignores another conversation and pieces that arrive after the whole answer', () => {
    const usage = empty().contextUsage
    const done = play([started, delta('你'), { ...base, type: 'turn-completed', contextUsage: usage, message: { ...user, messageId: 'a1', role: 'assistant', content: '你好' } }])
    expect(done).toMatchObject({ runState: 'idle', activeTurnId: null })
    expect(play([delta('好'), { ...delta('x'), conversationId: 'other' } as ChatDomainEvent], done)).toBe(done)
  })

  it('records why a turn ended even when nothing was answered', () => {
    const detail = play([started, { ...base, type: 'turn-failed', hasProgress: false, error: { code: 'PROVIDER_UNAVAILABLE', customerMessage: '', retryable: true } }])
    expect(detail.messages.at(-1)).toMatchObject({ role: 'system', status: 'failed', hasProgress: false, failure: { code: 'PROVIDER_UNAVAILABLE' } })
    expect(detail.activeTurnId).toBeNull()
  })

  it('keeps a newer request when an older one is closed late', () => {
    const { state } = buildConversationFixture(conversationScenarios['对话状态12_批准运行命令'] ?? {})
    if (state.status !== 'ready' || !state.detail.pendingRequest) throw new Error('示例数据里应当有一条批准')
    const { pendingRequest } = state.detail
    expect(play([{ ...base, type: 'interactive-request-resolved', requestId: 'older' }], state.detail).pendingRequest).toBe(pendingRequest)
    expect(play([{ ...base, type: 'interactive-request-resolved', requestId: pendingRequest.requestId }], state.detail)).toMatchObject({ pendingRequest: null, runState: 'running' })
  })

  it('puts earlier messages in front without repeating any', () => {
    const detail = play([started])
    const earlier = { ...empty(), messages: [{ ...user, messageId: 'u0', turnId: 't0' }, user], historyPagination: { hasEarlier: false, nextBeforeMessageId: null } }
    expect(prependEarlier(detail, earlier).messages.map(({ messageId }) => messageId)).toEqual(['u0', 'u1'])
  })
})

describe('buffering fast events', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('hands over pieces together, and everything else at once and in order', () => {
    const deliver = vi.fn()
    const buffer = createEventBuffer(deliver)
    buffer.push(delta('你'))
    buffer.push(delta('好'))
    expect(deliver).not.toHaveBeenCalled()
    vi.advanceTimersByTime(50)
    expect(deliver.mock.calls).toEqual([[[delta('你'), delta('好')]]])
    buffer.push(delta('。'))
    buffer.push(started)
    expect(deliver.mock.calls[1]).toEqual([[delta('。'), started]])
    buffer.push(delta('x'))
    buffer.clear()
    vi.advanceTimersByTime(100)
    expect(deliver).toHaveBeenCalledTimes(2)
  })
})
