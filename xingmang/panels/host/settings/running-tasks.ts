import type { ChatSessionState } from '../chat/chat-session'

/** 正在答、等客户点头的对话有几段。列表和打开着的那一份谁先收到消息说不准，有一份说在答就算。 */
export function countRunningConversations({ list, conversations }: Pick<ChatSessionState, 'list' | 'conversations'>): number {
  const running = new Set(list.items.filter(({ activeTurnId }) => activeTurnId !== null).map(({ conversationId }) => conversationId))
  for (const [id, { detail }] of Object.entries(conversations)) if (detail && detail.activeTurnId !== null) running.add(id)
  return running.size
}
