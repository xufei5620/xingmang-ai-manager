import { redactSecretPatterns } from '../redaction-patterns'
import type { NativeChatCatalog } from './service-catalog'
import type {
  ChatContextUsage,
  ChatConversationDetail,
  ChatConversationSummary,
  ChatDomainService,
  ChatInteractiveRequest,
  ChatMessageRecord,
  ChatProviderOptionsSnapshot,
  ChatUpdateConversationOptionsInput,
  ChatUpdateDefaultsInput,
} from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import type { NativeChatFolders } from './service-folders'
import type { IndexedConversation, NativeChatIndex, NativeChatIndexStore, ServicePreferences, ServiceProviderId } from './service-model'
import { settleStaleTurn } from './service-receipts'
import { checkFields, reject, take, validId, type ChatScope } from './service-scope'
import type { NativeChatStream } from './service-stream'

export interface ChatRoom {
  record: IndexedConversation
  // Only conversations created by this running app are visible until a native
  // history reader is available. Never serialize this cache with the index.
  messages: ChatMessageRecord[]
  usage: ChatContextUsage
  /** The last answer that was given in full while this app was running. */
  answer?: { text: string; turnId: string }
  /** Something was sent before this app was started. Its messages are not here. */
  earlierTurns?: boolean
  /** Closed by its owner and not used since. */
  released?: boolean
  live?: { stream: NativeChatStream; turnId: string; pending(): ChatInteractiveRequest | null; stopping: boolean }
  editing: boolean
  failed: boolean
}

export const optionFields = ['modelId', 'reasoningEffort', 'permissionMode', 'interactionMode', 'fastMode']

function label(input: unknown): string {
  if (typeof input !== 'string' || !input.trim() || input.length > 256 || /[\x00-\x1f\x7f\ufffd]/.test(input)
    || /\b(?:sk-|gh[pousr]_|Bearer\s+)/i.test(input) || redactSecretPatterns(input) !== input) reject('INVALID_INPUT')
  return input.trim()
}

export function provider(value: unknown): ServiceProviderId {
  if (!validId(value)) reject('INVALID_INPUT')
  if (value !== 'dsh' && value !== 'codex' && value !== 'claude') reject('UNSUPPORTED')
  return value
}

export function changes(providerId: ServiceProviderId, input: Omit<ChatUpdateDefaultsInput, 'providerId'>): ChatUpdateDefaultsInput {
  const { modelId, reasoningEffort, permissionMode, interactionMode, fastMode } = input
  if (modelId === null || permissionMode === null || interactionMode === null || fastMode === null) reject('INVALID_INPUT')
  return { providerId, modelId, reasoningEffort, permissionMode, interactionMode, fastMode }
}

export function preferences(options: ChatProviderOptionsSnapshot, updatedAt: string): ServicePreferences {
  if (!options.selectedPermissionMode) reject('PERMISSION_MODE_REQUIRED')
  if (!options.selectedModelId) reject('MODEL_UNAVAILABLE')
  return {
    modelId: options.selectedModelId, permissionMode: options.selectedPermissionMode,
    reasoningEffort: options.selectedReasoningEffort, interactionMode: options.selectedInteractionMode,
    fastMode: options.selectedFastMode, updatedAt,
  }
}

export function indexEntry(index: NativeChatIndex, id: string): IndexedConversation {
  const entry = index.conversations.find(item => item.conversationId === id)
  if (!entry) reject('CONVERSATION_NOT_FOUND')
  return entry
}

export function checkRoom(entry: IndexedConversation, room: ChatRoom): void {
  const current = room.record
  if (entry.billingSourceKind !== 'xingmang-account' || current.billingSourceKind !== entry.billingSourceKind ||
      current.providerId !== entry.providerId || current.nativeSessionId !== entry.nativeSessionId ||
      current.projectPath !== entry.projectPath || current.projectFolder.folderId !== entry.projectFolder.folderId ||
      current.conversationId !== entry.conversationId || current.permissionMode !== entry.permissionMode ||
      current.modelId !== entry.modelId || current.reasoningEffort !== entry.reasoningEffort ||
      current.interactionMode !== entry.interactionMode || current.fastMode !== entry.fastMode) reject('BACKEND_GUARD_BLOCKED')
}

export function describe(lease: UiAccountLease, room: ChatRoom): ChatConversationSummary {
  const r = room.record
  const pending = room.live?.pending()
  return {
    conversationId: r.conversationId, owner: { siteId: lease.siteId, userId: lease.userId },
    providerId: r.providerId, billingSourceKind: r.billingSourceKind, title: r.title, projectLabel: r.projectLabel,
    projectFolder: r.projectFolder, createdAt: r.createdAt, updatedAt: r.updatedAt,
    modelId: r.modelId, reasoningEffort: r.reasoningEffort, permissionMode: r.permissionMode,
    interactionMode: r.interactionMode, fastMode: r.fastMode,
    contextUsage: room.live?.stream.usage() ?? room.usage,
    activeTurnId: room.live?.turnId ?? null, hasPendingRequest: !!pending,
    runState: room.live ? room.live.stopping ? 'stopping' : pending ? 'awaiting-answer' : 'running' : room.failed ? 'failed' : 'idle',
    lastStopReason: r.lastStopReason, lastStopHasProgress: r.lastStopHasProgress,
    nativeAppAccess: {
      canForkToCli: false, canOpenNativeDesktopApp: false, storageDirectoryKind: 'unverified',
      nativeDesktopVisibility: 'unverified', nativeCliResumeVisibility: 'unverified',
    },
  }
}

function detail(lease: UiAccountLease, room: ChatRoom, before?: string, limit = 100): ChatConversationDetail {
  const messages = room.live ? room.messages.concat(room.live.stream.messages()) : room.messages
  const end = before === undefined ? messages.length : messages.findIndex(message => message.messageId === before)
  if (end < 0 || !Number.isInteger(limit) || limit < 1 || limit > 200) reject('INVALID_INPUT')
  const start = Math.max(0, end - limit)
  return {
    ...describe(lease, room), messages: messages.slice(start, end), pendingRequest: room.live?.pending() ?? null,
    historyPagination: { hasEarlier: start > 0, nextBeforeMessageId: start > 0 ? messages[start].messageId : null },
  }
}

export function updated(scope: ChatScope, lease: UiAccountLease, room: ChatRoom): void {
  if (scope.isCurrent(lease)) scope.emit({
    type: 'conversation-updated', sessionRevision: lease.sessionRevision, conversation: describe(lease, room),
  })
}

interface Dependencies {
  scope: ChatScope
  catalog: NativeChatCatalog
  store: NativeChatIndexStore
  folders: NativeChatFolders
  rooms: Map<string, ChatRoom>
  busy(id: string): boolean
  /** Lets go of the oldest records beyond this number instead of refusing a new conversation. */
  keepRecords?: number
}

type Conversations = Pick<ChatDomainService, 'createConversation' | 'listConversations' | 'getConversation' | 'updateConversationOptions'>

interface HostedConversations {
  /** Brings a conversation back after a restart, with the folder it was opened with. */
  restore(lease: UiAccountLease, conversationId: string, projectPath: string | null): Promise<IndexedConversation>
}

export function createConversations({ scope, catalog, store, rooms, folders, busy, keepRecords }: Dependencies): Conversations & HostedConversations {
  async function change(lease: UiAccountLease, room: ChatRoom, input: ChatUpdateConversationOptionsInput) {
    if (!(await folders.verify(lease, room.record))) reject('BACKEND_GUARD_BLOCKED')
    scope.check(lease)
    const r = room.record
    const options = take(await catalog.resolve(lease, r.providerId, r, changes(r.providerId, input), r.projectPath))
    const patch = preferences(options, scope.now())
    room.record = await store.update(lease, draft => {
      scope.check(lease)
      const entry = indexEntry(draft, r.conversationId)
      checkRoom(entry, room)
      settleStaleTurn(entry, scope.now())
      Object.assign(entry, patch)
      return structuredClone(entry)
    })
    scope.check(lease)
    updated(scope, lease, room)
    return options
  }

  return {
    async restore(lease, conversationId, projectPath) {
      const record = indexEntry(await store.read(lease), conversationId)
      scope.check(lease)
      if (!await folders.regrant(lease, record, projectPath)) reject('INVALID_INPUT', '无法使用这段对话原来的文件夹。')
      scope.check(lease)
      let room = rooms.get(conversationId)
      if (!room) {
        room = {
          record, messages: [], usage: { status: 'unknown', reason: 'before-first-reply' }, editing: false, failed: false,
          earlierTurns: record.nativeSessionId !== null || record.receipts.length > 0,
        }
        rooms.set(conversationId, room)
      }
      room.released = false
      return room.record
    },
    createConversation(input) {
      return scope.scoped(async lease => {
        checkFields(input, ['providerId', 'billingSourceKind', 'title', 'projectLabel', 'projectFolderId', ...optionFields])
        const id = provider(input.providerId)
        if (input.billingSourceKind !== undefined && input.billingSourceKind !== 'xingmang-account') reject('UNSUPPORTED')
        const title = input.title === undefined ? '新对话' : label(input.title)
        const projectLabel = input.projectLabel == null ? null : label(input.projectLabel)
        if (projectLabel && /[\\/]|^(?:[a-z]:|file:|\.{1,2}$)/i.test(projectLabel)) reject('INVALID_INPUT')
        const selected = changes(id, input)
        const conversationId = scope.nextId()
        const project = take(await folders.resolve(lease, input.projectFolderId, conversationId))
        scope.check(lease)
        const defaults = (await store.read(lease)).defaults[id] ?? null
        scope.check(lease)
        const options = take(await catalog.resolve(lease, id, defaults, selected, project.projectPath))
        const createdAt = scope.now()
        const record: IndexedConversation = {
          ...preferences(options, createdAt), ...project, createdAt, conversationId, providerId: id,
          title, projectLabel, billingSourceKind: 'xingmang-account', receipts: [],
          nativeSessionId: null, activeTurnId: null, lastStopReason: null, lastStopHasProgress: false,
        }
        await store.update(lease, draft => {
          scope.check(lease)
          draft.conversations.push(structuredClone(record))
          for (const item of keepRecords ? draft.conversations.slice(0, -keepRecords) : []) {
            if (item.activeTurnId || (rooms.has(item.conversationId) && !rooms.get(item.conversationId)?.released)) continue
            rooms.delete(item.conversationId)
            draft.conversations.splice(draft.conversations.indexOf(item), 1)
          }
        })
        scope.check(lease)
        const room: ChatRoom = {
          record, messages: [], usage: { status: 'unknown', reason: 'before-first-reply' }, editing: false, failed: false,
        }
        rooms.set(conversationId, room)
        scope.emit({ type: 'conversation-created', sessionRevision: lease.sessionRevision, conversation: describe(lease, room) })
        return detail(lease, room)
      })
    },
    listConversations(input = {}) {
      return scope.scoped(async lease => {
        checkFields(input, ['providerId', 'cursor', 'limit'])
        const { limit = 50, cursor } = input
        if (!Number.isInteger(limit) || limit < 1 || limit > 200 || (cursor !== undefined && !validId(cursor))) reject('INVALID_INPUT')
        const id = input.providerId === undefined ? null : provider(input.providerId)
        const records = [...rooms.values()].filter(room => !id || room.record.providerId === id)
          .sort((a, b) => b.record.updatedAt.localeCompare(a.record.updatedAt) || b.record.conversationId.localeCompare(a.record.conversationId))
        const start = cursor === undefined ? 0 : records.findIndex(room => room.record.conversationId === cursor) + 1
        if (cursor !== undefined && !start) reject('INVALID_INPUT')
        const items = records.slice(start, start + limit).map(room => describe(lease, room))
        const hasMore = start + items.length < records.length
        return { items, hasMore, nextCursor: hasMore ? items[items.length - 1].conversationId : null }
      })
    },
    getConversation(input) {
      return scope.scoped(async lease => {
        checkFields(input, ['conversationId', 'beforeMessageId', 'limit'])
        if (!validId(input.conversationId) || (input.beforeMessageId !== undefined && !validId(input.beforeMessageId))) reject('INVALID_INPUT')
        const room = rooms.get(input.conversationId)
        if (!room) reject('CONVERSATION_NOT_FOUND')
        return detail(lease, room, input.beforeMessageId, input.limit)
      })
    },
    updateConversationOptions(input) {
      return scope.scoped(async lease => {
        checkFields(input, ['conversationId', 'pendingAttachmentIds', ...optionFields])
        if (!validId(input.conversationId)) reject('INVALID_INPUT')
        if (input.pendingAttachmentIds !== undefined && (!Array.isArray(input.pendingAttachmentIds) || input.pendingAttachmentIds.length)) reject('UNSUPPORTED')
        const room = rooms.get(input.conversationId)
        if (!room) reject('CONVERSATION_NOT_FOUND')
        if (busy(input.conversationId) || room.editing) reject('TURN_ALREADY_RUNNING')
        room.editing = true
        try { return await change(lease, room, { ...input }) } finally { room.editing = false }
      })
    },
  }
}
