import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { ChatDomainEvent } from '../../../core/index'
import { createFakeConversation, createFakeMessage } from '../fake-bridge'
import { overlapLength, replayEvents } from './pending-events'

function deltas(parts: readonly string[]): ChatDomainEvent[] {
  return parts.map((delta) => ({ type: 'message-delta', sessionRevision: 1, conversationId: 'talk-1', turnId: 'turn-1', messageId: 'reply', delta }))
}

describe('replayEvents', () => {
  it('finds the longest start that is already at the end', () => {
    expect(overlapLength('你好，世界', '世界真大')).toBe(2)
    expect(overlapLength('abc', 'xyz')).toBe(0)
  })

  it('keeps repeated words that came after the text was read', () => {
    const at = (content: string) => createFakeConversation('talk-1', { messages: [{ ...createFakeMessage('reply', 'turn-1', 'assistant', content), status: 'streaming' }] })
    const now = () => new Date(0)
    expect(replayEvents(at('哈'), deltas(['哈']), now, at('哈')).messages[0]?.content).toBe('哈哈')
    expect(replayEvents(at('哈哈'), deltas(['哈', '哈']), now, at('哈')).messages[0]?.content).toBe('哈哈哈')
    expect(replayEvents(at('哈'), deltas(['哈', '哈']), now, createFakeConversation('talk-1')).messages[0]?.content).toBe('哈哈')
  })

  it('adds every word exactly once when the conversation was on screen, however often words repeat, with random inputs', () => {
    fc.assert(fc.property(fc.array(fc.constantFrom('哈', ' ', '哈哈', 'a'), { minLength: 1, maxLength: 12 }), fc.nat(), fc.nat(), (parts, startSeed, readSeed) => {
      const listening = startSeed % (parts.length + 1)
      const read = listening + readSeed % (parts.length - listening + 1)
      const at = (count: number) => createFakeConversation('talk-1', { messages: count === 0 ? [] : [{ ...createFakeMessage('reply', 'turn-1', 'assistant', parts.slice(0, count).join('')), status: 'streaming' }] })
      const result = replayEvents(at(read), deltas(parts.slice(listening)), () => new Date(0), at(listening))
      expect(result.messages[0]?.content).toBe(parts.join(''))
    }))
  })

  it('adds the words that came while reading exactly once with random inputs', () => {
    // 每个字都不一样时，读到哪里都能准确对上。
    fc.assert(fc.property(fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 1, maxLength: 12 }), fc.nat(), fc.nat(), (sizes, startSeed, readSeed) => {
      let next = 0x4e00
      const parts = sizes.map((size) => Array.from({ length: size }, () => String.fromCharCode(next += 1)).join(''))
      const listening = startSeed % (parts.length + 1)
      const read = listening + readSeed % (parts.length - listening + 1)
      const detail = createFakeConversation('talk-1', { messages: [{ ...createFakeMessage('reply', 'turn-1', 'assistant', parts.slice(0, read).join('')), status: 'streaming' }] })
      const result = replayEvents(detail, deltas(parts.slice(listening)), () => new Date(0))
      expect(result.messages[0]?.content).toBe(parts.join(''))
    }))
  })
})
