import type { ChatBridgeService, ChatConversationStatus, ChatDomainEvent } from '../../../core/index'
import { createObservable } from '../observable'
import { deliversReply } from './reply-visibility'

/** 每条对话在不在原版里开着、有没有没看过的回答，按对话编号放。 */
export type TalkStatuses = ReadonlyMap<string, ChatConversationStatus>

export type TalkStatusChat = Pick<ChatBridgeService, 'getConversationStatus' | 'markConversationRead' | 'subscribe'>

export type TalkStatusStore = ReturnType<typeof createTalkStatusStore>

/** 没登录、没读成时的样子。 */
export const nothingKnown: TalkStatuses = new Map()

/**
 * 只属于一个账号，换了人整份另建。每次都把全部对话一起读回来，几个工具看的是同一刻的。
 * 没读成时一个记号都不留：上一次的可能已经过时，宁可不标。
 */
export function createTalkStatusStore(chat: TalkStatusChat, refreshAnswer?: (id: string) => void) {
  const store = createObservable<TalkStatuses>(nothingKnown)
  const received = new Set<string>()
  let connected = false
  let reading = false
  let outdated = false
  /** 告诉过主程序看过了的。主程序说没记上、又给回同一次回答时，不来回一直说。 */
  const told = new Set<string>()

  async function read(): Promise<void> {
    outdated = true
    if (reading) return
    reading = true
    while (connected && outdated) {
      outdated = false
      const result = await chat.getConversationStatus().catch(() => null)
      // 读的时候又变过，这一份可能是变之前的，再读一遍。
      if (!connected || outdated) continue
      const previous = store.getState()
      const items = result?.ok ? result.data.items : []
      for (const { conversationId: id, answeredAt, readSessionId, unread } of items) {
        const before = previous.get(id)
        if (!answeredAt || answeredAt === before?.answeredAt) continue
        // 另一条对话也会触发整份状态更新。只收到新时间、没收到正文时，
        // 先让旧正文失效。重新登录会单独重读所有打开过的对话。
        const hasBody = received.delete(id)
        if (!hasBody && unread && (!before || before.readSessionId === readSessionId)) refreshAnswer?.(id)
      }
      store.setState(() => result?.ok ? new Map(items.map((item) => [item.conversationId, item])) : nothingKnown)
    }
    reading = false
  }

  function receive(event: ChatDomainEvent) {
    if (event.type === 'turn-completed' && deliversReply(event)) received.add(event.conversationId)
    if (event.type === 'turn-started' || event.type === 'conversation-removed') received.delete(event.conversationId)
    if (event.type === 'account-scope-reset') received.clear()
    if (event.type === 'conversation-status-changed' || (event.type === 'account-scope-reset' && event.lease)) void read()
  }

  return {
    getState: store.getState,
    subscribe: store.subscribe,

    /** 这条的回答客户看到了。只有主程序说“还没看过”的才用说，说不准的不动。 */
    async markRead(status: ChatConversationStatus | undefined): Promise<void> {
      // 等回答滚进窗口期间，可能已经换了登录或又来了一次回答。
      if (!connected || status?.unread !== true || status.answeredAt === null || store.getState().get(status.conversationId) !== status) return
      const { conversationId, readSessionId, answeredAt } = status
      const key = [conversationId, readSessionId, answeredAt].join('\n')
      if (told.has(key)) return
      told.add(key)
      const result = await chat.markConversationRead({ conversationId, readSessionId, answeredAt }).catch(() => null)
      // 没说成的，下次再看到它时重新说。
      if (!result?.ok) told.delete(key)
      // 刚好又有了新回答，记下的不是这一次，按最新的来。记上了的主程序自己会说一声。
      else if (!result.data.marked) await read()
    },

    /** 开始听主程序的事件并读第一遍，返回停下来的办法。 */
    connect() {
      connected = true
      const stop = chat.subscribe(receive)
      void read()
      return () => {
        connected = false
        stop()
      }
    },
  }
}
