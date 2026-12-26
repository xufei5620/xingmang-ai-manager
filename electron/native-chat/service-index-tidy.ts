import { nativeChatIndexLimits } from './service-index-codec'
import type { IndexedConversation, NativeChatIndex } from './service-model'

const recentConversations = 100
const recentReceipts = 20
const olderReceipts = 2

function newestFirst(a: IndexedConversation, b: IndexedConversation): number {
  return b.updatedAt.localeCompare(a.updatedAt)
}

/**
 * Lets go of numbers that nobody can send again. The page reuses a number only
 * until it learns that the message was accepted, so the last few are plenty.
 * One whose outcome is unknown stays for as long as its conversation does.
 */
export function tidyNativeChatIndex(index: NativeChatIndex): void {
  // Too much, or not even a list of conversations: that is for the check that follows.
  if (index.conversations.length > nativeChatIndexLimits.conversations) return
  for (const [position, item] of [...index.conversations].sort(newestFirst).entries()) {
    const keep = position < recentConversations ? recentReceipts : olderReceipts
    let spare = item.receipts.filter(receipt => receipt.status === 'accepted').length - keep
    if (spare <= 0) continue
    item.receipts = item.receipts.filter(receipt => receipt.status !== 'accepted' || receipt.turnId === item.activeTurnId || spare-- <= 0)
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
