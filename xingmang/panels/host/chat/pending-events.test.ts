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
