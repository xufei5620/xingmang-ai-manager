import type { ChatConversationListPage, ChatConversationSummary, ChatDomainService, ChatInteractiveRequest } from '../ui-bridge/core/chat-contract'
import { buildChatMessages, unwrapMessages } from './source-messages'
import type { SourceMessages } from './types'

/** 对话服务一页最多给这么多，多数人一页就够。 */
const pageSize = 200

/** 首页和对话页那一份对话。只看有没有停着等客户的，不碰正文。 */
export function createChatMessages(chat: Pick<ChatDomainService, 'listConversations' | 'subscribe'>, whenReady: () => Promise<void>): SourceMessages {
  const requests = new Map<string, Pick<ChatInteractiveRequest, 'requestId' | 'createdAt'>>()
  return {
    async read() {
      await whenReady()
      const waiting = new Map<string, ChatConversationSummary>()
      // 置顶的排在前面，正等着客户的可能在很后面，要翻到底。翻页时顺序变了会重复，按编号去掉。
      for (let cursor: string | null | undefined; cursor !== null;) {
        const page: ChatConversationListPage = unwrapMessages(await chat.listConversations({ limit: pageSize, ...(cursor === undefined ? {} : { cursor }) }))
        for (const conversation of page.items) if (conversation.hasPendingRequest) waiting.set(conversation.conversationId, conversation)
        cursor = page.hasMore ? page.nextCursor : null
      }
      return buildChatMessages([...waiting.values()], requests)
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
