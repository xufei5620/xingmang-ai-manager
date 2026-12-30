import { createHash } from 'node:crypto'
import type { ChatSendMessageInput, ChatSendMessageResult, ChatTurnStopReason } from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { redactChatContentText } from './events'
import { checkRoom, indexEntry, optionFields } from './service-conversations'
import { isRetired, noteFileChangeProofs } from './service-index-tidy'
import type { ChatSendReceipt, IndexedConversation, NativeChatIndexStore, ServicePreferences } from './service-model'
import type { ChatRoom } from './service-rooms'
import { checkFields, failure, reject, ServiceFault, validId, type ChatFailure, type ChatScope } from './service-scope'
import { previewOf, titleOf } from './service-text'
import { isPlainSkillName, maxSkillsPerMessage } from './skill-names'
import { toStoredQuotaFailure } from './types'

export type Accepted = Extract<ChatSendMessageResult, { accepted: true }>

/** These interruptions can occur after acceptance but before a native history entry exists. */
export function needsTurnMatch(record?: Pick<IndexedConversation, 'providerId' | 'lastStopReason'>) {
  const reason = record?.lastStopReason
  return (record?.providerId === 'codex' && reason === 'user-stopped') || reason === 'network-disconnected'
    || reason === 'app-restarted' || reason === 'tool-exited' || reason === 'context-full'
}

/** A tool's arbitrary ID or a customer's question must never be copied into a failure receipt. */
export function quotaFingerprint(conversationId: string, value: string): string {
  return createHash('sha256').update(conversationId).update('\0').update(value).digest('hex')
}

export interface Submission {
  input: ChatSendMessageInput
  digest: string
  attachmentIds: readonly string[]
}

/** `extra` stands for everything that belongs to this message but is not part of the input. */
export function submission(value: ChatSendMessageInput, extra?: string): Submission {
  checkFields(value, ['clientRequestId', 'conversationId', 'text', 'attachments', 'skillIds', ...optionFields])
  if (!validId(value.conversationId) || typeof value.clientRequestId !== 'string' ||
      !/^[a-zA-Z0-9-]{1,64}$/.test(value.clientRequestId) || typeof value.text !== 'string' ||
      !value.text.trim() || value.text.length > 200_000 || value.text.includes('\0')) reject('INVALID_INPUT')
  if (value.attachments !== undefined) {
    if (!Array.isArray(value.attachments) || value.attachments.length > 32) reject('INVALID_INPUT')
  }
  // Only the numbers count: what they stand for is known in this process.
  const attachmentIds = (value.attachments ?? []).map(item => validId(item?.attachmentId) ? item.attachmentId : reject('INVALID_INPUT'))
  if (new Set(attachmentIds).size !== attachmentIds.length) reject('INVALID_INPUT')
  if (value.skillIds !== undefined) {
    if (!Array.isArray(value.skillIds)) reject('INVALID_INPUT')
    if (value.skillIds.length > maxSkillsPerMessage || !value.skillIds.every(isPlainSkillName) || new Set(value.skillIds).size !== value.skillIds.length) reject('INVALID_INPUT')
  }
  const skillIds = value.skillIds?.length ? [...value.skillIds] : undefined
  const { modelId, permissionMode, interactionMode, reasoningEffort, fastMode } = value
  for (const field of [modelId, permissionMode, interactionMode]) {
    if (field !== undefined && (typeof field !== 'string' || !field || field.length > 256)) reject('INVALID_INPUT')
  }
  if (reasoningEffort != null && (typeof reasoningEffort !== 'string' || reasoningEffort.length > 64)) reject('INVALID_INPUT')
  if (fastMode !== undefined && typeof fastMode !== 'boolean') reject('INVALID_INPUT')
  // A fixed key order makes retries independent of object insertion order.
  // JSON omits undefined but retains an explicit null (reset the effort).
  const input = {
    conversationId: value.conversationId, clientRequestId: value.clientRequestId,
    text: value.text, modelId, reasoningEffort, permissionMode, interactionMode, fastMode,
  }
  const hash = createHash('sha256').update(JSON.stringify(input))
  // A message without files or skills keeps the fingerprint it always had.
  if (attachmentIds.length) hash.update('\0files' + JSON.stringify(attachmentIds))
  if (skillIds) hash.update('\0skills' + JSON.stringify(skillIds))
  if (extra) hash.update('\0' + extra)
  return { input: { ...input, ...(skillIds ? { skillIds } : {}) }, digest: hash.digest('hex'), attachmentIds }
}

// Apart from every ordinary refusal: the message may or may not have reached
// the site, so it must not be offered as "not sent".
export class UnconfirmedSend extends ServiceFault {
  constructor() {
    super(failure('SEND_UNCONFIRMED'))
  }
}

/**
 * A turn that is still marked as running although nothing runs it: the last
 * write of its result failed, or the app was closed in between. It may well
 * have done something, so its number stays taken and it counts as progress.
 */
export function settleStaleTurn(item: IndexedConversation, at: string): boolean {
  if (!item.activeTurnId) return false
  const receipt = item.receipts.find(r => r.turnId === item.activeTurnId)
  if (receipt?.status === 'pending') {
    receipt.status = 'interrupted'
    // The tool never confirmed the very first message, and keeps nothing of a
    // session before that. Its number would lead nowhere for good.
    if (!item.retiredRequests && !item.inheritedStops && !item.receipts.some(({ status }) => status === 'accepted')) item.nativeSessionId = null
  }
  Object.assign(item, { activeTurnId: null, lastStopReason: 'app-restarted', lastStopHasProgress: true, lastStopRequestSent: true, updatedAt: at })
  return true
}

export function replay(previous: ChatSendReceipt, request: Submission): Accepted {
  if (request.digest !== previous.digest) reject('INVALID_INPUT', '发送编号已用于其他内容，请核对后重试。')
  if (previous.status !== 'accepted') throw new UnconfirmedSend()
  return { accepted: true, conversationId: request.input.conversationId, turnId: previous.turnId, userMessageId: previous.userMessageId }
}

/** Without a number of the tool's own nothing is noted: rather a line too many on the screen than words of the customer missing. */
function noteSkills(item: IndexedConversation, turnId: string | undefined, skillIds: readonly string[] | undefined): void {
  if (!skillIds || !turnId || !validId(turnId) || item.skillTurns.some(turn => turn.turnId === turnId)) return
  item.skillTurns.push({ turnId, skillIds: [...skillIds] })
}

export function journal(
  store: NativeChatIndexStore, scope: ChatScope, lease: UiAccountLease, room: ChatRoom,
  request: Submission, selection: ServicePreferences, keepPermission = false,
) {
  const { conversationId, clientRequestId } = request.input
  const receipt: ChatSendReceipt = {
    requestId: clientRequestId, digest: request.digest, turnId: scope.nextId(), userMessageId: scope.nextId(), status: 'pending',
  }

  // Never hold the index lock during I/O to the account or tool. Recheck on
  // the latest draft under that lock before claiming this exact request.
  async function reserve(): Promise<Accepted | null> {
    const existing = await store.update(lease, draft => {
      scope.check(lease)
      const item = indexEntry(draft, conversationId)
      const found = item.receipts.find(r => r.requestId === clientRequestId)
      if (found) return replay(found, request)
      if (isRetired(item, clientRequestId)) throw new UnconfirmedSend()
      checkRoom(item, room)
      if (item.activeTurnId) reject('TURN_ALREADY_RUNNING')
      item.activeTurnId = receipt.turnId
      item.receipts.push({ ...receipt })
      return null
    })
    if (!existing) {
      room.record.activeTurnId = receipt.turnId
      room.record.receipts.push(receipt)
    }
    return existing
  }

  // An old lease can settle only its own reservation, never a newer turn.
  // As soon as dispatch becomes ambiguous, the pending receipt must survive.
  async function write(
    status: 'opened' | 'accepted' | 'finished' | 'unused' | 'unknown',
    details: {
      nativeSessionId?: string; nativeTurnId?: string; deepSeekGroupHash?: string; unopened?: boolean; reason?: ChatTurnStopReason | null
      progress?: boolean; requestSent?: boolean; answer?: string; failure?: ChatFailure; startedAt?: string; fileChangeProofs?: readonly string[]
    } = {},
  ): Promise<void> {
    const snapshot = await store.update(lease, draft => {
      if (status === 'opened') scope.check(lease)
      const item = indexEntry(draft, conversationId)
      const pending = item.receipts.find(r => r.requestId === clientRequestId)
      if (item.activeTurnId !== receipt.turnId || !pending || pending.turnId !== receipt.turnId ||
          pending.digest !== receipt.digest) reject('BACKEND_GUARD_BLOCKED')
      checkRoom(item, room)
      noteSkills(item, details.nativeTurnId, request.input.skillIds)
      if (status === 'opened') {
        if (!details.nativeSessionId || (item.nativeSessionId && item.nativeSessionId !== details.nativeSessionId)) reject('BACKEND_GUARD_BLOCKED')
        item.nativeSessionId = details.nativeSessionId
      } else if (status === 'accepted') {
        const { permissionMode } = keepPermission ? item : selection
        if (details.deepSeekGroupHash) item.deepSeekGroupHash = details.deepSeekGroupHash
        Object.assign(item, selection, {
          permissionMode, lastStopReason: null, lastStopHasProgress: false, lastStopRequestSent: false,
          preview: previewOf(request.input.text) ?? item.preview,
        })
        const title = item.titleSource === 'default' ? titleOf(request.input.text) : null
        if (title) Object.assign(item, { title, titleSource: 'message' })
        pending.status = 'accepted'
      } else {
        if (status === 'unused') {
          if (pending.status !== 'pending') reject('BACKEND_GUARD_BLOCKED')
          item.receipts.splice(item.receipts.indexOf(pending), 1)
          // A tool keeps a session only once it has been given a message.
          // Before that the number leads nowhere and would block this
          // conversation for good. The same goes for one it cannot open, if
          // all it could hold is a message nobody can confirm.
          if (!item.retiredRequests && !item.inheritedStops && (!item.receipts.length || (details.unopened && !item.receipts.some(r => r.status === 'accepted')))) {
            item.nativeSessionId = null
          }
        } else {
          if (status === 'unknown' && pending.status !== 'accepted') pending.status = 'interrupted'
          item.lastStopReason = details.reason ?? null
          item.lastStopHasProgress = !!details.progress
          item.lastStopRequestSent = (!!item.lastStopReason || !!details.failure) && !!details.requestSent
          item.preview = previewOf(details.answer ?? '') ?? item.preview
          item.updatedAt = scope.now()
          const failure = details.failure && toStoredQuotaFailure(details.failure)
          if (failure) {
            const { nativeTurnId, startedAt } = details
            const match = item.providerId === 'codex'
              ? nativeTurnId && { turn: quotaFingerprint(conversationId, nativeTurnId) }
              : startedAt && startedAt <= item.updatedAt && {
                  // History can only compare the question as displayed after redaction.
                  question: quotaFingerprint(conversationId, redactChatContentText(request.input.text, [])),
                  startedAt, endedAt: item.updatedAt,
                }
            if (match) pending.quota = { failure, match, hasProgress: item.lastStopHasProgress, requestSent: item.lastStopRequestSent }
          }
          if (status === 'finished') noteFileChangeProofs(item, details.fileChangeProofs)
        }
        item.activeTurnId = null
      }
      // A crash or a later fork needs the exact turn, not the most recent
      // words in the tool. Quota decisions already have their own fingerprint.
      if (item.providerId === 'codex' && !pending.quota &&
          (status === 'accepted' || details.reason || (details.failure && details.requestSent))) {
        if (details.nativeTurnId) pending.nativeTurnDigest = quotaFingerprint(conversationId, details.nativeTurnId)
      } else delete pending.nativeTurnDigest
      return structuredClone(item)
    })
    room.record = snapshot
  }
  return { receipt, reserve, write }
}

export type SendJournal = ReturnType<typeof journal>
