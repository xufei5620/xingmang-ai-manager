import type { ChatConversationDetail, ChatDomainEvent } from '../../../core/index'
import { applyChatEvent } from '../../pages/conversation/conversation-store'

/**
 * 读对话的这段时间里来的事件，读到以后补上去。
 * 读到的那一份可能已经包含其中前几段字，直接接上去会重复：
 * 找出这几段字里已经在正文末尾的那一截，只接后面的。
 */
export function replayEvents(detail: ChatConversationDetail, events: ReadonlyArray<ChatDomainEvent>, now: () => Date): ChatConversationDetail {
  const received = new Map<string, string>()
  for (const event of events) {
    if ((event.type === 'message-delta' || event.type === 'reasoning-delta') && event.conversationId === detail.conversationId) {
      received.set(event.messageId, (received.get(event.messageId) ?? '') + event.delta)
    }
  }
  const known = new Map<string, number>()
  for (const { messageId, content } of detail.messages) {
    const text = received.get(messageId)
    if (text !== undefined) known.set(messageId, overlapLength(content, text))
  }
  return events.reduce((current, event) => {
    if (event.type !== 'message-delta' && event.type !== 'reasoning-delta') return applyChatEvent(current, event, now)
    const skip = known.get(event.messageId) ?? 0
    if (skip === 0) return applyChatEvent(current, event, now)
    known.set(event.messageId, Math.max(0, skip - event.delta.length))
    return skip >= event.delta.length ? current : applyChatEvent(current, { ...event, delta: event.delta.slice(skip) }, now)
  }, detail)
}

/** `received` 开头最长有多少个字已经是 `content` 的结尾。 */
export function overlapLength(content: string, received: string): number {
  for (let length = Math.min(content.length, received.length); length > 0; length -= 1) {
    if (content.endsWith(received.slice(0, length))) return length
  }
  return 0
}
