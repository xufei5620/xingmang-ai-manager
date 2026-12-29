import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { ChatConversationDetail } from '../../../core/chat-contract'
import { watchReplyEnd } from './reply-visibility'
import { createTalkStatusStore, nothingKnown, type TalkStatusChat, type TalkStatuses, type TalkStatusStore } from './talk-status'

function noSubscription() {
  return () => undefined
}

function knowNothing(): TalkStatuses {
  return nothingKnown
}

function subscribeToAttention(listener: () => void) {
  window.addEventListener('focus', listener)
  window.addEventListener('blur', listener)
  document.addEventListener('visibilitychange', listener)
  return () => {
    window.removeEventListener('focus', listener)
    window.removeEventListener('blur', listener)
    document.removeEventListener('visibilitychange', listener)
  }
}

/** 窗口收起来了、客户正在用别的软件时，摆着的内容不算看过。 */
function isInFront(): boolean {
  return document.visibilityState === 'visible' && document.hasFocus()
}

function isInFrontOnServer(): boolean {
  return false
}

/** 选中一行并不表示已经看到了这一轮的结尾。 */
export function useTalkStatuses(chat: TalkStatusChat | undefined, owner: string | null, shown: ChatConversationDetail | undefined, refreshAnswer?: (id: string) => void): TalkStatuses {
  const store = useMemo<TalkStatusStore | null>(() => chat && owner !== null ? createTalkStatusStore(chat, refreshAnswer) : null, [chat, owner, refreshAnswer])
  useEffect(() => store?.connect(), [store])
  const statuses = useSyncExternalStore(store?.subscribe ?? noSubscription, store?.getState ?? knowNothing, knowNothing)
  const inFront = useSyncExternalStore(subscribeToAttention, isInFront, isInFrontOnServer)
  const status = shown && statuses.get(shown.conversationId)
  const reply = shown?.runState === 'idle' && !shown.activeTurnId ? shown.messages.at(-1) : undefined
  useEffect(() => {
    if (!inFront || !store || !status?.unread || reply?.role !== 'assistant' || reply.status !== 'completed') return
    return watchReplyEnd(reply, () => {
      if (isInFront()) void store.markRead(status)
    })
  }, [store, status, inFront, reply])
  return statuses
}
