import { createHash } from 'node:crypto'
import type { ChatSendMessageInput, ChatSendMessageResult, ChatTurnStopReason } from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { checkRoom, indexEntry, optionFields, type ChatRoom } from './service-conversations'
import type { ChatSendReceipt, IndexedConversation, NativeChatIndexStore, ServicePreferences } from './service-model'
import { checkFields, failure, reject, ServiceFault, validId, type ChatScope } from './service-scope'

export type Accepted = Extract<ChatSendMessageResult, { accepted: true }>

export interface Submission {
  input: ChatSendMessageInput
  digest: string
}

/** `extra` stands for everything that belongs to this message but is not part of the input. */
export function submission(value: ChatSendMessageInput, extra?: string): Submission {
  checkFields(value, ['clientRequestId', 'conversationId', 'text', 'attachments', 'skillIds', ...optionFields])
  if (!validId(value.conversationId) || typeof value.clientRequestId !== 'string' ||
      !/^[a-zA-Z0-9-]{1,64}$/.test(value.clientRequestId) || typeof value.text !== 'string' ||
      !value.text.trim() || value.text.length > 200_000 || value.text.includes('\0')) reject('INVALID_INPUT')
  if (value.attachments !== undefined) {
    if (!Array.isArray(value.attachments)) reject('INVALID_INPUT')
    if (value.attachments.length) reject('UNSUPPORTED')
  }
  if (value.skillIds !== undefined) {
    if (!Array.isArray(value.skillIds)) reject('INVALID_INPUT')
    if (value.skillIds.length) reject('SKILL_UNSUPPORTED')
  }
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
  if (extra) hash.update('\0' + extra)
  return { input, digest: hash.digest('hex') }
}

// The interface shows this one apart from an ordinary refusal: the message may
// or may not have reached the site, so it must not be offered as "not sent".
const unconfirmedMessage = '未能确认上一次发送的结果，请先核对对话内容。'

export class UnconfirmedSend extends ServiceFault {
  constructor() {
    super(failure('BACKEND_GUARD_BLOCKED', unconfirmedMessage))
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
  if (receipt?.status === 'pending') receipt.status = 'interrupted'
  Object.assign(item, { activeTurnId: null, lastStopReason: 'app-restarted', lastStopHasProgress: true, updatedAt: at })
  return true
}

export function replay(previous: ChatSendReceipt, request: Submission): Accepted {
  if (request.digest !== previous.digest) reject('INVALID_INPUT', '发送编号已用于其他内容，请核对后重试。')
  if (previous.status !== 'accepted') throw new UnconfirmedSend()
  return { accepted: true, conversationId: request.input.conversationId, turnId: previous.turnId, userMessageId: previous.userMessageId }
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
    details: { nativeSessionId?: string; unopened?: boolean; reason?: ChatTurnStopReason | null; progress?: boolean } = {},
  ): Promise<void> {
    const snapshot = await store.update(lease, draft => {
      if (status === 'opened') scope.check(lease)
      const item = indexEntry(draft, conversationId)
      const pending = item.receipts.find(r => r.requestId === clientRequestId)
      if (item.activeTurnId !== receipt.turnId || !pending || pending.turnId !== receipt.turnId ||
          pending.digest !== receipt.digest) reject('BACKEND_GUARD_BLOCKED')
      checkRoom(item, room)
      if (status === 'opened') {
        if (!details.nativeSessionId || (item.nativeSessionId && item.nativeSessionId !== details.nativeSessionId)) reject('BACKEND_GUARD_BLOCKED')
        item.nativeSessionId = details.nativeSessionId
      } else if (status === 'accepted') {
        const { permissionMode } = keepPermission ? item : selection
        Object.assign(item, selection, { permissionMode, lastStopReason: null, lastStopHasProgress: false })
        pending.status = 'accepted'
      } else {
        if (status === 'unused') {
          if (pending.status !== 'pending') reject('BACKEND_GUARD_BLOCKED')
          item.receipts.splice(item.receipts.indexOf(pending), 1)
          // A tool keeps a session only once it has been given a message.
          // Before that the number leads nowhere and would block this
          // conversation for good. The same goes for one it cannot open, if
          // all it could hold is a message nobody can confirm.
          if (!item.receipts.length || (details.unopened && !item.receipts.some(r => r.status === 'accepted'))) {
            item.nativeSessionId = null
          }
        } else {
          if (status === 'unknown' && pending.status !== 'accepted') pending.status = 'interrupted'
          item.lastStopReason = details.reason ?? null
          item.lastStopHasProgress = !!details.progress
          item.updatedAt = scope.now()
        }
        item.activeTurnId = null
      }
      return structuredClone(item)
    })
    room.record = snapshot
  }
  return { receipt, reserve, write }
}

export type SendJournal = ReturnType<typeof journal>
