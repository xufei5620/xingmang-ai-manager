import { readChatToolInstallations } from '../agents/tool-facts'
import { provider } from '../native-chat/service-conversations'
import type { NativeChatIndexStore } from '../native-chat/service-model'
import { checkFields, createChatScope, reject, sameOwner, take, validId } from '../native-chat/service-scope'
import {
  buildChatStatus,
  type ChatBridgeService, type ChatConversationRunState, type ChatConversationStatus,
  type ChatDomainEvent, type ChatDomainService, type ChatProviderCatalogSnapshot, type ChatStatusInput,
} from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import type { createChatReadStore } from './chat-read-store'

interface ChatStatusOptions {
  readonly index: Pick<NativeChatIndexStore, 'read'>
  readonly reads: ReturnType<typeof createChatReadStore>
  readonly service: ChatDomainService
  readonly currentLease: () => UiAccountLease | null
  readonly platform: NodeJS.Platform
  readonly system?: Parameters<typeof readChatToolInstallations>[0]
}

type StatusMethods = Pick<ChatBridgeService, 'getConversationStatus' | 'markConversationRead' | 'subscribe' | 'sendMessage' | 'listProviders'>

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
export function createChatStatus({ index, reads, service, currentLease, platform, system }: ChatStatusOptions) {
  const scope = createChatScope(currentLease)
  const states = new Map<string, ChatConversationRunState>()
  const occupied = new Map<string, ReturnType<typeof setTimeout>>()
  const unavailable = new Set<string>()
  const direct = new Set<string>()
  let catalog: ChatProviderCatalogSnapshot | null = null
  let catalogRevision = 0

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
  }

  function observe(event: ChatDomainEvent): void {
    if (event.type === 'message-delta' || event.type === 'reasoning-delta' || event.type === 'tool-activity') return
    const lease = scope.getLease()
    if (!lease || event.sessionRevision !== lease.sessionRevision) return
    if (event.type === 'providers-changed') return noteCatalog(lease, event.snapshot)
    if (event.type === 'conversation-created' || event.type === 'conversation-updated') {
      const { owner, conversationId, runState, nativeAppAccess } = event.conversation
      if (owner.siteId !== lease.siteId || owner.userId !== lease.userId) return
      states.set(conversationId, event.conversation.hasPendingRequest ? 'awaiting-answer' : runState)
      // Installation, a CLI resume command and opening the app's home screen
      // are not evidence that this particular desktop thread can be opened.
      if (nativeAppAccess.canOpenNativeDesktopApp && nativeAppAccess.nativeDesktopVisibility === 'visible') direct.add(conversationId)
      else direct.delete(conversationId)
      return
    }
    if (!('conversationId' in event)) return
    const id = event.conversationId
    switch (event.type) {
      case 'turn-started':
        clearOccupied(id)
        states.set(id, 'running')
        break
      case 'interactive-request-opened':
        states.set(id, 'awaiting-answer')
        break
      case 'interactive-request-resolved':
        states.set(id, 'running')
        break
      case 'turn-failed':
        states.set(id, 'failed')
        break
      case 'turn-stopped':
        states.set(id, event.reason === 'user-stopped' ? 'idle' : 'failed')
        break
      case 'turn-completed':
        states.set(id, 'idle')
        void reads.appendAnswer(lease, id, scope.now(), () => scope.check(lease)).then(
          () => { if (scope.isCurrent(lease)) unavailable.delete(id) },
          () => { if (scope.isCurrent(lease)) unavailable.add(id) },
        ).then(() => notify(lease, id))
        return
      case 'conversation-removed':
        clearOccupied(id)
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
    getConversationStatus(input = {}) {
      return scope.scoped(async lease => {
        validateFilter(input)
        const [{ conversations }, times, tools] = await Promise.all([
          index.read(lease), reads.read(lease).catch(() => null), readChatToolInstallations(system, catalog, platform),
        ])
        scope.check(lease)
        const desktop = tools.find(item => item.providerId === 'codex')?.desktopInstalled === true
        const records = conversations.map(record => {
          const { conversationId: id, providerId, projectFolder, title, updatedAt, lastStopReason } = record
          // An active marker left on disk after a crash is not a live turn.
          const runState = states.get(id) ?? (record.activeTurnId ? 'failed' : 'idle')
          const busy = runState === 'awaiting-answer' || runState === 'running' || runState === 'stopping'
          const codex = providerId === 'codex' && !!record.nativeSessionId
          const nativeState: ChatConversationStatus['nativeState'] = !codex ? 'unknown'
            : occupied.has(id) ? 'open' : busy ? 'closed' : 'unknown'
          const saved = times?.get(id)
          const readAt = saved?.readAt ?? null
          const answeredAt = saved?.answeredAt ?? null
          // A legacy preview might be a question. Neither its text nor the
          // last edit time proves that a new answer arrived.
          const unknown = !times || unavailable.has(id) || (!saved && !!record.nativeSessionId && !!record.preview)
          return {
            conversationId: id, providerId, projectFolder, title, updatedAt, lastStopReason, runState,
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
        checkFields(input, ['conversationId', 'answeredAt'])
        const { conversationId: id, answeredAt } = input
        if (!validId(id) || (answeredAt !== null && (typeof answeredAt !== 'string' || answeredAt.length !== 24
          || !Number.isFinite(Date.parse(answeredAt)) || new Date(answeredAt).toISOString() !== answeredAt))) reject('INVALID_INPUT')
        const { conversations } = await index.read(lease)
        scope.check(lease)
        if (!conversations.some(record => record.conversationId === id)) reject('CONVERSATION_NOT_FOUND')
        if (unavailable.has(id)) reject('CONVERSATION_READ_FAILED')
        const marked = await reads.acknowledge(lease, id, answeredAt, scope.now(), () => scope.check(lease))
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
    for (const id of occupied.keys()) clearOccupied(id)
    states.clear()
    unavailable.clear()
    direct.clear()
    catalogRevision += 1
    catalog = null
  }

  return {
    methods,
    pause: scope.pause,
    settle() { scope.settle(clear) },
    close() { unsubscribe(); scope.close(); clear() },
  }
}
