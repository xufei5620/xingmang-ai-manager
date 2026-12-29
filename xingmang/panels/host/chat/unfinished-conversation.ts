import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { ChatBridgeService } from '../../../core/chat-contract'
import { createLatestRequest } from '../latest-request'
import { createObservable } from '../observable'

type History = Pick<ChatBridgeService, 'listConversations' | 'updateConversation' | 'subscribe'>

export interface UnfinishedConversation {
  readonly conversationId: string
  readonly title: string
  dismiss(): void
}

/** 跟着登录走，不跟着首页挂载。读回提示前，客户可能已经从历史打开过，或发了新消息。 */
export function createUnfinishedConversation(
  chat: History | undefined, owner: string | null, revision: number | null, notify: (message: string) => void,
) {
  const hint = createObservable<UnfinishedConversation | undefined>(undefined)
  const visited = new Set<string>()
  let sent = false
  let loading = true

  function opened(id: string) {
    if (loading) visited.add(id)
    const current = hint.getState()
    if (current?.conversationId === id) current.dismiss()
  }

  function connect() {
    if (!chat || owner === null || revision === null) return
    const latest = createLatestRequest()
    const read = async () => {
      const current = latest.begin()
      const result = await chat.listConversations({ unfinishedOnly: true }).catch(() => null)
      if (!current() || !result?.ok) return
      loading = false
      const { items: [row], unfinishedTurnId: turnId } = result.data
      if (!turnId || !row || `${row.owner.siteId}:${row.owner.userId}` !== owner) return
      const { conversationId, title } = row
      let dismissed = false
      const dismiss = () => {
        if (!current() || dismissed) return
        dismissed = true
        hint.setState(() => undefined)
        void chat.updateConversation({ conversationId, dismissUnfinishedTurnId: turnId }).catch(() => null).then(saved => {
          if (current() && !saved?.ok && saved?.error.code !== 'CONVERSATION_NOT_FOUND' && saved?.error.code !== 'TURN_MISMATCH') {
            notify('提示已关闭，未能保存，下次打开时可能还会出现')
          }
        })
      }
      if (sent || visited.has(conversationId)) dismiss()
      else hint.setState(() => ({ conversationId, title, dismiss }))
    }
    const off = chat.subscribe(event => {
      if (event.sessionRevision !== revision) return
      if (event.type === 'account-scope-reset' && event.lease && loading) void read()
      if (event.type === 'turn-started') {
        sent = true
        hint.getState()?.dismiss()
      } else if (event.type === 'conversation-removed') {
        if (loading) visited.add(event.conversationId)
        if (hint.getState()?.conversationId === event.conversationId) hint.setState(() => undefined)
      } else if (event.type === 'conversation-updated') {
        const { conversationId, title } = event.conversation
        hint.setState(previous => previous?.conversationId === conversationId ? { ...previous, title } : previous)
      }
    })
    void read()
    return () => { latest.invalidate(); off() }
  }

  return { getState: hint.getState, subscribe: hint.subscribe, connect, opened }
}

export function useUnfinishedConversation(
  chat: History | undefined, owner: string | null, revision: number | null, openedId: string | undefined,
  notify: (message: string) => void,
) {
  const reminder = useMemo(() => createUnfinishedConversation(chat, owner, revision, notify), [chat, owner, revision, notify])
  useEffect(reminder.connect, [reminder])
  useEffect(() => { if (openedId) reminder.opened(openedId) }, [reminder, openedId])
  return useSyncExternalStore(reminder.subscribe, reminder.getState, reminder.getState)
}
