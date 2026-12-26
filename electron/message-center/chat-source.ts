import type { ChatDomainService, ChatInteractiveRequest } from '../ui-bridge/core/chat-contract'
import { buildChatMessages, unwrapMessages } from './source-messages'
import type { SourceMessages } from './types'

/** 停着等客户的对话都是刚动过的，不用往更早的翻。 */
const recentConversations = 100

/** 首页和对话页那一份对话。只看有没有停着等客户的，不碰正文。 */
export function createChatMessages(chat: Pick<ChatDomainService, 'listConversations' | 'subscribe'>, whenReady: () => Promise<void>): SourceMessages {
  const requests = new Map<string, Pick<ChatInteractiveRequest, 'requestId' | 'createdAt'>>()
  return {
    async read() {
      await whenReady()
      return buildChatMessages(unwrapMessages(await chat.listConversations({ limit: recentConversations })).items, requests)
    },
    subscribe: (listener) => chat.subscribe((event) => {
      switch (event.type) {
        case 'interactive-request-opened':
          requests.set(event.conversationId, { requestId: event.request.requestId, createdAt: event.request.createdAt })
          return listener(null)
        case 'interactive-request-resolved':
          requests.delete(event.conversationId)
          return listener(null)
        case 'account-scope-reset':
          requests.clear()
          return undefined
        // 改名、删掉、停下、失败都会让正等着的那一条变样；一个字一个字的回答不用管。
        case 'conversation-updated':
        case 'conversation-removed':
        case 'turn-completed':
        case 'turn-stopped':
        case 'turn-failed':
          return listener(null)
        default:
          return undefined
      }
    }),
  }
}
