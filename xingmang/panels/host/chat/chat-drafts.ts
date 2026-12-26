import type { SendLedger } from '../../pages/conversation/send-ledger'

export interface ConversationDraft {
  text?: string
  /** 点过发送、还没收到“已接受”的那一句，编号跟它放在一起。 */
  pending?: { text: string; ledger: SendLedger }
}

export interface ChatDrafts {
  home: string
  conversations: Readonly<Record<string, ConversationDraft>>
}

export type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export const emptyDrafts: ChatDrafts = { home: '', conversations: {} }

const storageKey = 'xingmang.chat-drafts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readPending(value: unknown): ConversationDraft['pending'] {
  if (!isRecord(value) || !isRecord(value.ledger)) return undefined
  const { clientRequestId, fingerprint } = value.ledger
  if (typeof value.text !== 'string' || typeof clientRequestId !== 'string' || typeof fingerprint !== 'string') return undefined
  return { text: value.text, ledger: { clientRequestId, fingerprint } }
}

/**
 * 没发出去的字和发送编号，只存在这个窗口的内存里：界面重新加载以后还在，软件关了就没有。
 * 只存一个人的，换了人读不出来，也不留给下一个人。
 */
export function createDraftStore(storage: DraftStorage | null) {
  return {
    read(owner: string): ChatDrafts {
      try {
        const saved: unknown = JSON.parse(storage?.getItem(storageKey) ?? 'null')
        if (!isRecord(saved) || saved.owner !== owner || !isRecord(saved.conversations)) return emptyDrafts
        const conversations: Record<string, ConversationDraft> = {}
        for (const [id, draft] of Object.entries(saved.conversations)) {
          if (!isRecord(draft)) continue
          const pending = readPending(draft.pending)
          conversations[id] = { ...(typeof draft.text === 'string' ? { text: draft.text } : {}), ...(pending ? { pending } : {}) }
        }
        return { home: typeof saved.home === 'string' ? saved.home : '', conversations }
      } catch {
        return emptyDrafts
      }
    },
    write(owner: string, drafts: ChatDrafts): void {
      try {
        storage?.setItem(storageKey, JSON.stringify({ owner, ...drafts }))
      } catch {
        // 存不下时照常能发，只是重新加载以后草稿没了；主进程那边仍按编号防重复。
      }
    },
    clear(): void {
      try {
        storage?.removeItem(storageKey)
      } catch {
        // 同上。
      }
    },
  }
}
