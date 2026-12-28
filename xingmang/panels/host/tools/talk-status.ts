import type { ChatBridgeService, ChatConversationStatus, ChatDomainEvent } from '../../../core/index'
import { createObservable } from '../observable'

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
export function createTalkStatusStore(chat: TalkStatusChat) {
  const store = createObservable<TalkStatuses>(nothingKnown)
  let reading = false
  let outdated = false
  /** 告诉过主程序看过了的。主程序说没记上、又给回同一次回答时，不来回一直说。 */
  const told = new Set<string>()

  async function read(): Promise<void> {
    outdated = true
    if (reading) return
    reading = true
    while (outdated) {
      outdated = false
      const result = await chat.getConversationStatus().catch(() => null)
      // 读的时候又变过，这一份可能是变之前的，再读一遍。
      if (!outdated) store.setState(() => result?.ok ? new Map(result.data.items.map((item) => [item.conversationId, item])) : nothingKnown)
    }
    reading = false
  }

  function receive(event: ChatDomainEvent) {
    if (event.type === 'conversation-status-changed' || (event.type === 'account-scope-reset' && event.lease)) void read()
  }

  return {
    getState: store.getState,
    subscribe: store.subscribe,

    /** 这条的回答客户看到了。只有主程序说“还没看过”的才用说，说不准的不动。 */
    async markRead(conversationId: string): Promise<void> {
      const status = store.getState().get(conversationId)
      if (status?.unread !== true) return
      const { readSessionId, answeredAt } = status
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
      const stop = chat.subscribe(receive)
      void read()
      return stop
    },
  }
}
