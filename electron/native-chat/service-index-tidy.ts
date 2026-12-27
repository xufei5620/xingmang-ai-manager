import { createHash } from 'node:crypto'
import { nativeChatIndexLimits } from './service-index-codec'
import type { IndexedConversation, NativeChatIndex } from './service-model'

const recentConversations = 100
const recentReceipts = 20
const olderReceipts = 2
const fingerprintLength = 12
/** About 80,000 messages. They share one file, and that must not get too big to send anything. */
const maximumRetired = 80_000 * fingerprintLength

function fingerprint(requestId: string): string {
  return createHash('sha256').update(requestId).digest('hex').slice(0, fingerprintLength)
}

/** This number was accepted long ago. All that is left to say is that it must not be sent again. */
export function isRetired(item: IndexedConversation, requestId: string): boolean {
  const { retiredRequests } = item
  const wanted = fingerprint(requestId)
  for (let at = retiredRequests.indexOf(wanted); at >= 0; at = retiredRequests.indexOf(wanted, at + 1)) {
    if (at % fingerprintLength === 0) return true
  }
  return false
}

function newestFirst(a: IndexedConversation, b: IndexedConversation): number {
  return b.updatedAt.localeCompare(a.updatedAt)
}

/**
 * Keeps the last few receipts in full. The page reuses a number only until it
 * learns that the message was accepted. Whoever asks on behalf of the customer
 * may come back much later, so of the others a fingerprint stays, or an old
 * number would start, and charge for, another turn. One whose outcome is
 * unknown stays for as long as its conversation does.
 */
export function tidyNativeChatIndex(index: NativeChatIndex): void {
  // Too much, or not even a list of conversations: that is for the check that follows.
  if (index.conversations.length > nativeChatIndexLimits.conversations) return
  let left = maximumRetired
  for (const [position, item] of [...index.conversations].sort(newestFirst).entries()) {
    const keep = position < recentConversations ? recentReceipts : olderReceipts
    let spare = item.receipts.filter(receipt => receipt.status === 'accepted').length - keep
    if (spare > 0) {
      const retired: string[] = []
      item.receipts = item.receipts.filter(receipt => {
        if (receipt.status !== 'accepted' || receipt.turnId === item.activeTurnId || spare-- <= 0) return true
        retired.push(fingerprint(receipt.requestId))
        return false
      })
      item.retiredRequests += retired.join('')
    }
    if (typeof item.retiredRequests !== 'string') continue
    if (item.retiredRequests.length > left) item.retiredRequests = left ? item.retiredRequests.slice(-left) : ''
    left -= item.retiredRequests.length
  }
}

/** Makes room for new conversations. The tools keep their own records of the ones that go. */
export function dropOldConversations(index: NativeChatIndex, limit: number, isOpen: (id: string) => boolean): string[] {
  const spare = index.conversations.length - limit
  if (spare <= 0) return []
  const old = index.conversations.filter(item => !item.pinned && !item.activeTurnId && !isOpen(item.conversationId))
    .sort(newestFirst).slice(-spare).map(item => item.conversationId)
  index.conversations = index.conversations.filter(item => !old.includes(item.conversationId))
  return old
}
