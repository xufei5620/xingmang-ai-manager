import { isRecord } from '../input-guards'
import { describe } from '../native-chat/service-conversations'
import type { NativeChatIndexStore } from '../native-chat/service-model'
import { newRoom } from '../native-chat/service-rooms'
import { checkFields, reject, sameOwner, validId, type ChatScope } from '../native-chat/service-scope'
import type { ChatBridgeService } from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { createChatProjectStore } from './chat-project-store'

interface InterruptedTurn {
  conversationId: string
  turnId: string
}

interface Reminder {
  turn: InterruptedTurn | null
}

function decode(value: unknown): Reminder {
  if (!isRecord(value) || Object.keys(value).length !== 1) reject('INVALID_INPUT')
  const { turn } = value
  if (turn === null) return { turn }
  if (!isRecord(turn) || Object.keys(turn).length !== 2 || !validId(turn.conversationId) || !validId(turn.turnId)) reject('INVALID_INPUT')
  return { turn: { conversationId: turn.conversationId, turnId: turn.turnId } }
}

/** 退出前只记一轮的编号。标题和归属下次从当前账号的对话索引里核实，不打开工具，也不改已读、发送回执或历史。 */
export function createUnfinishedConversation(
  directory: string, index: Pick<NativeChatIndexStore, 'read'>, scope: ChatScope, currentLease: () => UiAccountLease | null,
) {
  const store = createChatProjectStore<Reminder>(directory, decode, () => ({ turn: null }), 'unfinished')

  // Quitting pauses the bridge synchronously. Finish writes that already
  // belong to this login, but never let them follow an account change.
  function checkOwner(lease: UiAccountLease) {
    const live = currentLease()
    if (scope.getOwner() !== lease || !sameOwner(lease, live) || live?.sessionRevision !== lease.sessionRevision) reject('ACCOUNT_SWITCHED')
  }

  const list: ChatBridgeService['listConversations'] = input => scope.scoped(async lease => {
    checkFields(input, ['unfinishedOnly'])
    if (input?.unfinishedOnly !== true) reject('INVALID_INPUT')
    const { turn } = await store.read(lease)
    const empty = { items: [], nextCursor: null, hasMore: false }
    if (!turn) return empty
    scope.check(lease)
    const { conversations } = await index.read(lease)
    const item = conversations.find(row => row.conversationId === turn.conversationId)
    // A hard exit can leave the reservation behind. The normal history reader
    // will settle it. Never guess from a stop reason or a matching title alone.
    const receipt = item?.receipts.at(-1)
    if (!item || receipt?.turnId !== turn.turnId || receipt.status !== 'accepted'
      || (item.activeTurnId !== null ? item.activeTurnId !== turn.turnId
        : item.lastStopReason !== 'user-stopped' && item.lastStopReason !== 'app-restarted')) return empty
    return { ...empty, items: [describe(lease, newRoom(item))], unfinishedTurnId: turn.turnId }
  })

  const dismiss: ChatBridgeService['updateConversation'] = input => scope.scoped(async lease => {
    checkFields(input, ['conversationId', 'dismissUnfinishedTurnId'])
    const { conversationId, dismissUnfinishedTurnId } = input
    if (!validId(conversationId) || !validId(dismissUnfinishedTurnId)) reject('INVALID_INPUT')
    const item = (await index.read(lease)).conversations.find(row => row.conversationId === conversationId)
    if (!item) reject('CONVERSATION_NOT_FOUND')
    await store.update(lease, draft => {
      if (draft.turn?.conversationId !== conversationId || draft.turn.turnId !== dismissUnfinishedTurnId) reject('TURN_MISMATCH')
      draft.turn = null
    }, () => checkOwner(lease))
    return describe(lease, newRoom(item))
  })

  return {
    list, dismiss,
    remember(turn: InterruptedTurn): Promise<void> {
      const lease = scope.getLease()
      if (!lease) return Promise.resolve()
      return store.update(lease, draft => { draft.turn = turn }, () => checkOwner(lease))
    },
  }
}
