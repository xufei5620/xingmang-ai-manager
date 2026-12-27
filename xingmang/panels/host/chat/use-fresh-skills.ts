import { useEffect } from 'react'
import type { ChatSession } from './chat-session'

/** 选好的技能可能刚在别处停用又打开、删了又装上：回到这一页、窗口回到前面时重读一次。 */
export function useFreshSkills(chat: ChatSession, conversationId: string | null): void {
  useEffect(() => {
    const read = () => chat.refreshSkills(conversationId)
    read()
    window.addEventListener('focus', read)
    return () => window.removeEventListener('focus', read)
  }, [chat, conversationId])
}
