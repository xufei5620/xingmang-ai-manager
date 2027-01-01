import { readChatToolInstallations } from '../agents/tool-facts'
import type { NativeChatService } from '../native-chat/service'
import { describe, provider } from '../native-chat/service-conversations'
import type { IndexedConversation, NativeChatIndexStore } from '../native-chat/service-model'
import { newRoom } from '../native-chat/service-rooms'
import { checkFields, createChatScope, reject, sameOwner, take, validId } from '../native-chat/service-scope'
import {
  buildChatStatus, hasCompletedChatAnswer,
  type ChatBridgeService, type ChatConversationStatus, type ChatConversationSummary,
  type ChatDomainEvent, type ChatDomainService, type ChatProviderCatalogSnapshot, type ChatStatusInput,
} from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import type { ChatReadTimes, createChatReadStore } from './chat-read-store'
import { createUnfinishedConversation } from './unfinished-conversation'

interface ChatStatusOptions {
  readonly index: Pick<NativeChatIndexStore, 'read'>
  readonly reads: ReturnType<typeof createChatReadStore>
  readonly service: ChatDomainService & Partial<Pick<NativeChatService, 'getActiveTurns' | 'getUnfinishedHomeTurn' | 'getLoadedConversationState'>>
  readonly dataDirectory?: string
  readonly currentLease: () => UiAccountLease | null
  readonly onCatalog?: (snapshot: ChatProviderCatalogSnapshot) => void
  readonly platform: NodeJS.Platform
  readonly system?: Parameters<typeof readChatToolInstallations>[0]
}

type StatusMethods = Pick<ChatBridgeService, 'getConversationStatus' | 'markConversationRead' | 'getConversation' | 'subscribe' | 'sendMessage' | 'listProviders' | 'listConversations' | 'updateConversation'>

// The index and the read log are separate atomic files. If the latter missed
// a completion, even a perfectly valid timestamp may belong to an older turn.
function matchesTurn(record: IndexedConversation, saved: ChatReadTimes | undefined): boolean {
  const latest = record.receipts.at(-1)
  if (!latest) return !record.nativeSessionId || !!saved?.turnId
  return latest.turnId === saved?.turnId
}

function validateFilter(input: ChatStatusInput): void {
  checkFields(input, ['query', 'providerId'])
  if (input.providerId !== undefined) provider(input.providerId)
  const { query } = input
  if (query !== undefined && (typeof query !== 'string' || query.length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(query))) {
    reject('INVALID_INPUT')
  }
}

// The public index covers all pages, but only the live service knows about a
// question awaiting an answer. Observe it even while the renderer is asleep.
export function createChatStatus({ index, reads, service, currentLease, platform, system, dataDirectory, onCatalog }: ChatStatusOptions) {
  const scope = createChatScope(currentLease)
  const unfinished = dataDirectory ? createUnfinishedConversation(dataDirectory, index, scope, currentLease) : null
  const states = new Map<string, Pick<ChatConversationSummary, 'runState' | 'lastStopReason'>>()
  // The completion carries only the final segment. Remember which turn
  // published visible assistant text, never the text or the reasoning.
  const turnsWithText = new Map<string, string>()
  const pendingWrites = new Set<Promise<unknown>>()

  let readSessionId = scope.nextId()
  const occupied = new Map<string, ReturnType<typeof setTimeout>>()
  const unavailable = new Set<string>()
  const direct = new Set<string>()
  let catalog: ChatProviderCatalogSnapshot | null = null
  let catalogRevision = 0

  function track<T>(write: Promise<T>) {
    pendingWrites.add(write)
    return write.finally(() => pendingWrites.delete(write))
  }

  function notify(lease: UiAccountLease, conversationId: string): void {
    if (scope.isCurrent(lease)) scope.emit({ type: 'conversation-status-changed', sessionRevision: lease.sessionRevision, conversationId })
  }

  function clearOccupied(id: string): void {
    clearTimeout(occupied.get(id))
    occupied.delete(id)
  }

  // Codex reports a conflicting writer only when resuming this exact thread.
  // There is no release signal from another app. Never probe by opening it.
  function noteOccupied(lease: UiAccountLease, id: string): void {
    clearOccupied(id)
    const timer = setTimeout(() => {
      if (occupied.get(id) !== timer) return
      occupied.delete(id)
      notify(lease, id)
    }, 30_000)
    timer.unref()
    occupied.set(id, timer)
    notify(lease, id)
  }

  function noteCatalog(lease: UiAccountLease, snapshot: ChatProviderCatalogSnapshot): void {
    if (!sameOwner(lease, snapshot.lease) || snapshot.lease?.sessionRevision !== lease.sessionRevision) return
    catalogRevision += 1
    catalog = snapshot
    // 手动重读和余额恢复后的通知都走到这里。只有通过账号和先后顺序核对的名单才交给首次引导。
    onCatalog?.(snapshot)
  }

  function noteSummary(lease: UiAccountLease, summary: ChatConversationSummary): void {
    const { owner, conversationId, runState, lastStopReason, nativeAppAccess } = summary
    if (owner.siteId !== lease.siteId || owner.userId !== lease.userId) return
    // Opening native history may have superseded a disconnect still in the index.
    states.set(conversationId, { runState: summary.hasPendingRequest ? 'awaiting-answer' : runState, lastStopReason })
    // Installation, a CLI resume command and opening the app's home screen
    // are not evidence that this particular desktop thread can be opened.
    if (nativeAppAccess.canOpenNativeDesktopApp && nativeAppAccess.nativeDesktopVisibility === 'visible') direct.add(conversationId)
    else direct.delete(conversationId)
  }

  function completed(event: Extract<ChatDomainEvent, { type: 'turn-completed' }>): void {
    // The renderer is paused before other domains and the native tool finish.
    // Only the tool's completion can settle during that drain. Recheck the
    // original owner at each write, even if the same user logs in again.
    const lease = scope.getOwner()
    if (!lease || event.sessionRevision !== lease.sessionRevision) return
    const current = () => {
      const live = currentLease()
      return scope.getOwner() === lease && sameOwner(lease, live) && live?.sessionRevision === lease.sessionRevision
    }
    if (!current()) return
    const { conversationId: id, turnId, message } = event
    states.set(id, { runState: 'idle' })
    const earlierText = turnsWithText.get(id) === turnId && message.role === 'assistant' && message.status === 'completed'
    turnsWithText.delete(id)
    if (message.turnId !== turnId || (!earlierText && !hasCompletedChatAnswer(message, event.fileChanges))) {
      notify(lease, id)
      return
    }
    const saving = reads.appendAnswer(lease, id, scope.now(), () => {
      if (!current()) reject('ACCOUNT_SWITCHED')
    }, turnId).then(
      () => { if (scope.isCurrent(lease)) unavailable.delete(id) },
      () => { if (scope.isCurrent(lease)) unavailable.add(id) },
    ).then(() => notify(lease, id))
    void track(saving)
  }

  function observe(event: ChatDomainEvent): void {
    if (event.type === 'message-delta') {
      if (event.sessionRevision === scope.getOwner()?.sessionRevision
        && turnsWithText.get(event.conversationId) !== event.turnId && /\S/.test(event.delta)) {
        turnsWithText.set(event.conversationId, event.turnId)
      }
      return
    }
    if (event.type === 'reasoning-delta' || event.type === 'tool-activity' || event.type === 'turn-preparing') return
    if (event.type === 'turn-completed') return completed(event)
    const lease = scope.getLease()
    if (!lease || event.sessionRevision !== lease.sessionRevision) return
    if (event.type === 'providers-changed') return noteCatalog(lease, event.snapshot)
    if (event.type === 'conversation-created' || event.type === 'conversation-updated') {
      return noteSummary(lease, event.conversation)
    }
    if (!('conversationId' in event)) return
    const id = event.conversationId
    switch (event.type) {
      case 'turn-started':
        clearOccupied(id)
        turnsWithText.delete(id)
        states.set(id, { runState: 'running' })
        break
      case 'interactive-request-opened':
        states.set(id, { runState: 'awaiting-answer' })
        break
      case 'interactive-request-resolved':
        states.set(id, { runState: 'running' })
        break
      case 'turn-failed':
        turnsWithText.delete(id)
        states.set(id, { runState: 'failed' })
        break
      case 'turn-stopped':
        turnsWithText.delete(id)
        states.set(id, { runState: event.reason === 'user-stopped' ? 'idle' : 'failed' })
        break
      case 'conversation-removed':
        clearOccupied(id)
        turnsWithText.delete(id)
        states.delete(id)
        unavailable.delete(id)
        direct.delete(id)
        return
      default:
        return
    }
    notify(lease, id)
  }
  const unsubscribe = service.subscribe(observe)

  const methods: StatusMethods = {
    listConversations(input) {
      return unfinished && input?.unfinishedOnly ? unfinished.list(input) : service.listConversations(input)
    },
    updateConversation(input) {
      return unfinished && input?.dismissUnfinishedTurnId !== undefined ? track(unfinished.dismiss(input)) : service.updateConversation(input)
    },
    getConversation(input) {
      return scope.scoped(async lease => {
        const previous = states.get(input.conversationId)
        const detail = take(await service.getConversation(input))
        scope.check(lease)
        // A new turn may already have overtaken this history read.
        if (states.get(detail.conversationId) === previous) noteSummary(lease, detail)
        return detail
      })
    },
    getConversationStatus(input = {}) {
      return scope.scoped(async lease => {
        validateFilter(input)
        const [{ conversations }, times, tools] = await Promise.all([
          index.read(lease), reads.read(lease).catch(() => null), readChatToolInstallations(system, catalog, platform),
        ])
        scope.check(lease)
        const desktop = tools.find(item => item.providerId === 'codex')?.desktopInstalled === true
        const active = new Set(service.getActiveTurns?.().map(turn => turn.conversationId))
        const records = conversations.map(record => {
          const { conversationId: id, providerId, projectFolder, title, updatedAt } = record
          // A cancelled switch clears our event cache, but the list still
          // knows when a later answer superseded a disconnect in the index.
          const { runState, lastStopReason } = states.get(id) ?? (
            record.activeTurnId && !active.has(id) ? { runState: 'failed', lastStopReason: null }
              : service.getLoadedConversationState?.(lease, id) ?? describe(lease, newRoom(record))
          )
          const busy = runState === 'awaiting-answer' || runState === 'running' || runState === 'stopping'
          const codex = providerId === 'codex' && !!record.nativeSessionId
          const nativeState: ChatConversationStatus['nativeState'] = !codex ? 'unknown'
            : occupied.has(id) ? 'open' : busy ? 'closed' : 'unknown'
          const saved = times?.get(id)
          const unknown = !times || unavailable.has(id) || !matchesTurn(record, saved)
          const readAt = unknown ? null : saved?.readAt ?? null
          const answeredAt = unknown ? null : saved?.answeredAt ?? null
          return {
            conversationId: id, readSessionId, providerId, projectFolder, title, updatedAt, lastStopReason, runState,
            hasPendingRequest: runState === 'awaiting-answer', lastMessagePreview: record.preview ?? undefined,
            nativeState, canOpenInNativeApp: codex && desktop && !busy && direct.has(id),
            readAt, answeredAt, unread: unknown ? null : !!answeredAt && (!readAt || answeredAt > readAt),
          }
        })
        return buildChatStatus(records, tools, input)
      })
    },
    markConversationRead(input) {
      return scope.scoped(async lease => {
        checkFields(input, ['conversationId', 'answeredAt', 'readSessionId'])
        const { conversationId: id, answeredAt } = input
        if (!validId(id) || !validId(input.readSessionId) || (answeredAt !== null && (typeof answeredAt !== 'string' || answeredAt.length !== 24
          || !Number.isFinite(Date.parse(answeredAt)) || new Date(answeredAt).toISOString() !== answeredAt))) reject('INVALID_INPUT')
        if (input.readSessionId !== readSessionId) reject('ACCOUNT_SWITCHED')
        const { conversations } = await index.read(lease)
        scope.check(lease)
        const record = conversations.find(item => item.conversationId === id)
        if (!record) reject('CONVERSATION_NOT_FOUND')
        if (unavailable.has(id)) reject('CONVERSATION_READ_FAILED')
        const marked = await reads.acknowledge(lease, id, answeredAt, scope.now(), () => scope.check(lease),
          saved => matchesTurn(record, saved))
          .catch(() => reject('CONVERSATION_READ_FAILED'))
        if (marked) notify(lease, id)
        return { marked }
      })
    },
    sendMessage(input) {
      return scope.scoped(async lease => {
        const result = await service.sendMessage(input)
        scope.check(lease)
        if (!result.ok && result.error.code === 'CONVERSATION_IN_USE') noteOccupied(lease, input.conversationId)
        return take(result)
      })
    },
    listProviders(input) {
      return scope.scoped(async lease => {
        const revision = ++catalogRevision
        const snapshot = take(await service.listProviders(input))
        scope.check(lease)
        // A completed installation may have announced a newer catalog while the list was loading.
        if (revision === catalogRevision) noteCatalog(lease, snapshot)
        return snapshot
      })
    },
    subscribe(listener) {
      const offChat = service.subscribe(listener)
      const offStatus = scope.subscribe(event => {
        if (event.type === 'conversation-status-changed') listener(event)
      })
      return () => { offStatus(); offChat() }
    },
  }

  function clear(): void {
    readSessionId = scope.nextId()
    for (const id of occupied.keys()) clearOccupied(id)
    states.clear()
    turnsWithText.clear()
    unavailable.clear()
    direct.clear()
    catalogRevision += 1
    catalog = null
  }

  return {
    methods,
    async rememberForQuit() {
      const turn = service.getUnfinishedHomeTurn?.()
      if (unfinished && turn) await unfinished.remember(turn)
    },
    async drain() { await Promise.all(pendingWrites) },
    pause: scope.pause,
    settle() { scope.settle(clear) },
    close() { unsubscribe(); scope.close(); clear() },
  }
}
