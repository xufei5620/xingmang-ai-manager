import { expect, it, vi } from 'vitest'
import type { ChatConversationSummary, ChatDomainService } from '../ui-bridge/core/chat-contract'
import { createChatMessages } from './chat-source'

it('finds a conversation that waits for the customer on a later page', async () => {
  const all = Array.from({ length: 450 }, (_, index) => ({
    conversationId: `c${index}`, title: `对话 ${index}`, hasPendingRequest: index === 449, pendingRequestKind: 'question', activeTurnId: 'turn', updatedAt: '2026-12-27T01:00:00.000Z',
  }) as ChatConversationSummary)
  const listConversations = vi.fn<ChatDomainService['listConversations']>(async ({ cursor, limit = 50 } = {}) => {
    const start = cursor === undefined ? 0 : all.findIndex(({ conversationId }) => conversationId === cursor) + 1
    const items = all.slice(start, start + limit)
    const hasMore = start + limit < all.length
    return { ok: true, data: { items, hasMore, nextCursor: hasMore ? items.at(-1)!.conversationId : null } }
  })
  const source = createChatMessages({ listConversations, subscribe: () => () => undefined }, async () => undefined)
  expect((await source.read()).map(({ title }) => title)).toEqual(['对话 449'])
  expect(listConversations).toHaveBeenCalledTimes(3)
})
