import { createHash } from 'node:crypto'
import { isFileChangeProof, nativeChatIndexLimits, validateFileChangeProofs } from './service-index-codec'
import type { ChatSkillTurn, IndexedConversation, NativeChatIndex } from './service-model'

const recentConversations = 100
const recentReceipts = 20
const olderReceipts = 2
const fingerprintLength = 12
/** About 80,000 messages. They share one file, and that must not get too big to send anything. */
const maximumRetired = 80_000 * fingerprintLength

/** In characters, for the whole file. A message that falls out shows its skills as plain words again. */
const maximumSkills = 300_000

function newestThatFit(turns: readonly ChatSkillTurn[], room: number): { readonly kept: ChatSkillTurn[]; readonly size: number } {
  let from = turns.length
  let size = 0
  while (from > 0) {
    const next = JSON.stringify(turns[from - 1]).length
    if (size + next > room) break
    size += next
    from -= 1
  }
  return { kept: turns.slice(from), size }
}

export function requestFingerprint(requestId: string): string {
  return createHash('sha256').update(requestId).digest('hex').slice(0, fingerprintLength)
}

/** A fork already has history even before its first new message. Codex may
 * have saved the first turn even if its acknowledgement never reached us.
 * Keep its number retired too, without treating it as an accepted receipt. */
export function inheritedRequests(item: IndexedConversation): string {
  return (item.retiredRequests + item.receipts.filter(r => r.status !== 'pending').map(r => requestFingerprint(r.requestId)).join(''))
    .slice(-recentReceipts * fingerprintLength)
}

/** This number was accepted long ago. All that is left to say is that it must not be sent again. */
export function isRetired(item: IndexedConversation, requestId: string): boolean {
  return hasRetiredFingerprint(item, requestFingerprint(requestId))
}

export function hasRetiredFingerprint(item: IndexedConversation, wanted: string): boolean {
  if (wanted.length !== fingerprintLength) return false
  const { retiredRequests } = item
  for (let at = retiredRequests.indexOf(wanted); at >= 0; at = retiredRequests.indexOf(wanted, at + 1)) {
    if (at % fingerprintLength === 0) return true
  }
  return false
}

function newestFirst(a: IndexedConversation, b: IndexedConversation): number {
  return b.updatedAt.localeCompare(a.updatedAt)
}

/** The newest occurrence wins. A bad optional proof must never stop a receipt from settling. */
export function noteFileChangeProofs(item: IndexedConversation, proofs: readonly string[] | undefined): void {
  if (!Array.isArray(proofs) || !proofs.length) return
  const newest = new Set<string>()
  for (const batch of [proofs, item.fileChangeProofs ?? []]) {
    for (let i = batch.length - 1; i >= 0 && newest.size < nativeChatIndexLimits.fileChangeProofsPerConversation; i--) {
      const proof = batch[i]
      if (isFileChangeProof(proof)) newest.add(proof)
    }
  }
  if (newest.size) item.fileChangeProofs = [...newest].reverse()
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
  let skillsLeft = maximumSkills
  let proofsLeft = nativeChatIndexLimits.fileChangeProofs
  for (const [position, item] of [...index.conversations].sort(newestFirst).entries()) {
    const keep = position < recentConversations ? recentReceipts : olderReceipts
    let spare = item.receipts.filter(receipt => receipt.status === 'accepted').length - keep
    if (spare > 0) {
      const retired: string[] = []
      item.receipts = item.receipts.filter(receipt => {
        if (receipt.status !== 'accepted' || receipt.turnId === item.activeTurnId || spare-- <= 0) return true
        retired.push(requestFingerprint(receipt.requestId))
        return false
      })
      item.retiredRequests += retired.join('')
    }
    if (Array.isArray(item.skillTurns) && item.skillTurns.length) {
      const { kept, size } = newestThatFit(item.skillTurns, skillsLeft)
      item.skillTurns = kept
      skillsLeft -= size
    }
    // Validate before eviction, including the entries that will not fit.
    // Leave accessors and hidden properties for the strict record check.
    const field = Object.getOwnPropertyDescriptor(item, 'fileChangeProofs')
    if (field?.enumerable && 'value' in field) {
      const proofs: unknown = field.value
      validateFileChangeProofs(proofs, nativeChatIndexLimits.fileChangeProofs)
      const count = Math.min(proofs.length, proofsLeft, nativeChatIndexLimits.fileChangeProofsPerConversation)
      if (!count) delete item.fileChangeProofs
      else if (count < proofs.length) item.fileChangeProofs = proofs.slice(-count)
      proofsLeft -= count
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
