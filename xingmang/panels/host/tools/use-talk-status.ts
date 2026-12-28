import { useEffect, useMemo, useSyncExternalStore } from 'react'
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

/** 没登录时是空的。`onScreenId` 是内容已经摆在客户眼前的那条，它的新回答就算看过了。 */
export function useTalkStatuses(chat: TalkStatusChat | undefined, owner: string | null, onScreenId: string | undefined): TalkStatuses {
  const store = useMemo<TalkStatusStore | null>(() => chat && owner !== null ? createTalkStatusStore(chat) : null, [chat, owner])
  useEffect(() => store?.connect(), [store])
  const statuses = useSyncExternalStore(store?.subscribe ?? noSubscription, store?.getState ?? knowNothing, knowNothing)
  const inFront = useSyncExternalStore(subscribeToAttention, isInFront, isInFrontOnServer)
  useEffect(() => {
    if (inFront && onScreenId !== undefined) void store?.markRead(onScreenId)
  }, [store, statuses, inFront, onScreenId])
  return statuses
}
