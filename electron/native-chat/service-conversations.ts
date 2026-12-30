import { redactSecretPatterns } from '../redaction-patterns'
import { followsCompletedAnswer } from './history/transcript'
import type { NativeChatCatalog } from './service-catalog'
import { deepSeekResumeFor, sameChatModel } from './service-catalog-options'
import type {
  ChatConversationDetail,
  ChatConversationSummary,
  ChatCreateConversationInput,
  ChatDomainService,
  ChatProviderOptionsSnapshot,
  ChatUpdateConversationOptionsInput,
  ChatUpdateDefaultsInput,
} from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import type { NativeChatFolders, NativeChatProjectTarget, PreparedProject } from './service-folders'
import type { ChatInheritedStop, IndexedConversation, NativeChatIndex, NativeChatIndexStore, ServicePreferences, ServiceProviderId } from './service-model'
import { settleStaleTurn } from './service-receipts'
import { checkFields, describeUnsent, reject, ServiceFault, take, validId, type ChatScope } from './service-scope'
import { isOtherTurnAfterManualStop, newRoom, type ChatRoom, type ChatRooms } from './service-rooms'
import type { NativeChatDrafts } from './service-drafts'
import type { NativeChatQuestionLog } from './service-question-log'
import { dropOldConversations, inheritedRequests } from './service-index-tidy'
import { nativeChatIndexLimits } from './service-index-codec'
import { customerTitle, titleOf } from './service-text'
import type { ConversationForkSource } from './service-turns'

const titleHint = '名称请填 1 到 60 个字，不要包含密钥。'

export const optionFields = ['modelId', 'reasoningEffort', 'permissionMode', 'interactionMode', 'fastMode']

function projectName(input: unknown): string {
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

// A missing payer is checked against the account at send time. A missing
// model, however, must never be inferred from the tool's current default.
export function needsDeepSeekSelection(record: IndexedConversation): boolean {
  return record.providerId === 'dsh' && record.modelId === null
}

export function checkRoom(entry: IndexedConversation, room: ChatRoom): void {
  const current = room.record
  if (entry.billingSourceKind !== 'xingmang-account' || current.billingSourceKind !== entry.billingSourceKind ||
      current.providerId !== entry.providerId || current.nativeSessionId !== entry.nativeSessionId ||
      current.projectPath !== entry.projectPath || current.projectFolder.folderId !== entry.projectFolder.folderId ||
      current.conversationId !== entry.conversationId || current.permissionMode !== entry.permissionMode ||
      current.modelId !== entry.modelId || current.deepSeekGroupHash !== entry.deepSeekGroupHash || current.reasoningEffort !== entry.reasoningEffort ||
      current.interactionMode !== entry.interactionMode || current.fastMode !== entry.fastMode) reject('BACKEND_GUARD_BLOCKED')
}

function lastTurnAnswered(room: ChatRoom): boolean {
  const last = room.messages.at(-1)
  if (!last || last.failure || last.stopReason) return false
  const { record } = room
  // Claude persists text before the next tool call. After an unclean exit
  // that text alone does not prove the turn finished. A later turn can.
  if (record.providerId === 'claude' && record.lastStopReason === 'app-restarted' && record.receipts.length) {
    const prompts = room.messages.filter(message => message.role === 'user')
    const later = room.earlier === 'none' && !record.retiredRequests
      ? prompts.length > record.receipts.length
      : prompts.some(message => message.turnId === last.turnId && message.createdAt > record.updatedAt)
    if (!later) return false
  }
  if (last.role === 'assistant') return last.status === 'completed' && !!last.content.trim()
  // A trailing step or compaction notice can be on a page of its own.
  // Neither its status nor the mere existence of earlier pages proves a reply.
  if (followsCompletedAnswer(last)) return true
  if (!last.activity && (last.role !== 'system' || last.status !== 'completed' || last.question)) return false
  for (let i = room.messages.length - 2; i >= 0; i--) {
    const message = room.messages[i]
    if (message.turnId !== last.turnId || message.role === 'user') return false
    if (message.role === 'assistant' && message.status === 'completed' && message.content.trim()) return true
  }
  return false
}

function inheritedStops(record: IndexedConversation): ChatInheritedStop[] {
  const stops = [...record.inheritedStops ?? []]
  const sourceId = record.conversationId
  for (const receipt of record.receipts) {
    if (receipt.status === 'pending') continue
    const { turnId, quota, nativeTurnDigest } = receipt
    if (quota && 'turn' in quota.match) {
      const { failure, hasProgress, requestSent } = quota
      stops.push({ sourceId, turnId, nativeTurnDigest: quota.match.turn, failure, hasProgress, requestSent })
    } else if (receipt === record.receipts.at(-1) && nativeTurnDigest) {
      // The summary belongs only to the last local send. Older indexes can
      // have a dispatch warning without reliable evidence for a wallet notice.
      const reason = record.lastStopReason === 'insufficient-balance' ? null : record.lastStopReason
      if (reason || record.lastStopRequestSent) stops.push({
        sourceId, turnId, nativeTurnDigest, reason, hasProgress: record.lastStopHasProgress, requestSent: record.lastStopRequestSent,
      })
    }
  }
  return stops.slice(-nativeChatIndexLimits.inheritedStops)
}

export function describe(lease: UiAccountLease, room: ChatRoom): ChatConversationSummary {
  const r = room.record
  const live = room.live
  const pending = live?.pending()
  // Once history is open it may end with a different turn, e.g. one completed in the tool itself.
  const quota = r.receipts.at(-1)?.quota
  const last = room.messages.at(-1)
  const otherTurn = last && isOtherTurnAfterManualStop(r, last.turnId)
  // A matched stop still belongs on the copied turn. It must not mark an
  // unused copy as failed: the panel requires an idle copy before sending.
  const inherited = r.inheritedStops && !r.receipts.length && last?.requestSent !== undefined ? last : undefined
  // An individual step cannot confirm a quota failure. A work-only turn
  // interrupted outside billing can still have made progress before disconnect.
  const lastStopHasProgress = (!otherTurn && r.lastStopHasProgress) || (!r.activeTurnId && last?.hasProgress === true
    && ((!last.activity && (last.status === 'failed' || last.status === 'stopped'))
      || r.lastStopReason === 'network-disconnected' || r.lastStopReason === 'app-restarted' || r.lastStopReason === 'tool-exited'))
  const expected = lastStopHasProgress && quota?.failure.code === 'INSUFFICIENT_BALANCE'
    ? 'MODEL_TEMPORARILY_UNAVAILABLE' : quota?.failure.code
  // Only the live stream and a matched receipt supply requestSent. A tool's
  // unrelated failure may carry the same generic code after a partial answer.
  const confirmed = quota && !r.activeTurnId && (room.earlier === 'unread'
    || (last?.requestSent !== undefined && last.failure?.code === expected))
  // Codex gaps already have their own ending. A real reply can carry the
  // start time of its turn, even if it finished after the customer stopped.
  // Tools without stable turn IDs still need the cancelled-approval fallback.
  const stoppedLater = r.providerId !== 'codex' && r.lastStopReason === 'user-stopped'
    && last && last.createdAt.slice(0, 19) < r.updatedAt.slice(0, 19)
  const finished = r.lastStopReason && !r.activeTurnId && !stoppedLater && lastTurnAnswered(room)
  const lastStopReason = otherTurn || finished || (r.lastStopReason === 'insufficient-balance' && (!confirmed || expected !== 'INSUFFICIENT_BALANCE'))
    ? null : r.lastStopReason
  return {
    conversationId: r.conversationId, owner: { siteId: lease.siteId, userId: lease.userId },
    providerId: r.providerId, billingSourceKind: r.billingSourceKind, title: r.title, projectLabel: r.projectLabel,
    projectFolder: r.projectFolder, createdAt: r.createdAt, updatedAt: r.updatedAt,
    modelId: r.modelId, reasoningEffort: r.reasoningEffort, permissionMode: r.permissionMode,
    interactionMode: r.interactionMode, fastMode: r.fastMode,
    contextUsage: live?.stream.usage() ?? room.usage,
    activeTurnId: live?.turnId ?? null, hasPendingRequest: !!pending, ...(pending ? { pendingRequestKind: pending.kind } : {}),
    pinned: r.pinned, ...(r.preview ? { lastMessagePreview: r.preview } : {}),
    runState: live ? live.stopping ? 'stopping' : pending ? 'awaiting-answer' : 'running' : room.failed || confirmed ? 'failed' : 'idle',
    lastStopReason: inherited?.stopReason ?? lastStopReason, lastStopHasProgress, lastStopRequestSent: inherited?.requestSent ?? (!otherTurn && r.lastStopRequestSent),
    nativeAppAccess: {
      canForkToCli: false, canOpenNativeDesktopApp: false, storageDirectoryKind: 'unverified',
      nativeDesktopVisibility: 'unverified', nativeCliResumeVisibility: 'unverified',
    },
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
  rooms: ChatRooms
  questions?: NativeChatQuestionLog
  drafts?: NativeChatDrafts
  busy(id: string): boolean
  forkSource(lease: UiAccountLease, room: ChatRoom, reason: ConversationForkSource['reason']): ConversationForkSource
  forkSession(lease: UiAccountLease, conversationId: string, projectFolder: string, sourceId: string, selection: ServicePreferences): Promise<string>
  /** Beyond this number the oldest records go. The tools keep their own. */
  keepRecords: number
}

type Conversations = Pick<ChatDomainService, 'createConversation' | 'listConversations' | 'getConversation' | 'updateConversationOptions'
  | 'updateConversation' | 'removeConversation' | 'resetConversationRecords' | 'forkConversationToCli'>

interface HostedConversations {
  createAutomationConversation: Conversations['createConversation']
  createProjectConversation(target: NativeChatProjectTarget, input: ChatCreateConversationInput): ReturnType<Conversations['createConversation']>
  forkProjectConversation(target: NativeChatProjectTarget, conversationId: string): ReturnType<Conversations['forkConversationToCli']>
  /** Brings a conversation back after a restart, with the folder it was opened with. */
  restore(lease: UiAccountLease, conversationId: string, projectPath: string | null): Promise<IndexedConversation>
}

export function createConversations({
  scope, catalog, store, rooms, folders, busy, questions, drafts, keepRecords, forkSource, forkSession,
}: Dependencies): Conversations & HostedConversations {
  async function opened(lease: UiAccountLease, id: unknown): Promise<ChatRoom> {
    if (!validId(id)) reject('INVALID_INPUT')
    return await rooms.open(lease, id) ?? reject('CONVERSATION_NOT_FOUND')
  }

  /** The notes and the unsent words are of no use to anybody once the conversation has gone. Failing to delete them must not keep it. */
  async function forget(lease: UiAccountLease, ids: readonly string[]): Promise<void> {
    for (const id of ids) rooms.rooms.delete(id)
    if (!ids.length) return
    await questions?.remove(lease, ids).catch(() => undefined)
    await store.quitAnswers?.remove(lease, ids).catch(() => undefined)
    await drafts?.forget(lease, ids)
  }

  async function detail(lease: UiAccountLease, room: ChatRoom, before?: string, limit?: number): Promise<ChatConversationDetail> {
    const page = await rooms.page(lease, room, before, limit)
    return { ...describe(lease, room), ...page, pendingRequest: room.live?.pending() ?? null }
  }

  function insert(draft: NativeChatIndex, record: IndexedConversation, sourceId?: string): string[] {
    draft.conversations.push(structuredClone(record))
    return dropOldConversations(draft, keepRecords, id => {
      const open = rooms.rooms.get(id)
      return id === record.conversationId || id === sourceId || (!!open && !open.released)
    })
  }

  async function change(lease: UiAccountLease, room: ChatRoom, input: ChatUpdateConversationOptionsInput) {
    await folders.confirm(lease, room.record)
    scope.check(lease)
    const r = room.record
    if (needsDeepSeekSelection(r) && input.modelId === undefined) reject('MODEL_UNAVAILABLE')
    const options = take(await catalog.resolve(lease, r.providerId, r, {
      ...changes(r.providerId, input), pendingAttachmentIds: input.pendingAttachmentIds,
    }, r.projectPath, deepSeekResumeFor(r, input.modelId)))
    const patch = preferences(options, scope.now())
    room.record = await store.update(lease, draft => {
      scope.check(lease)
      const entry = indexEntry(draft, r.conversationId)
      checkRoom(entry, room)
      settleStaleTurn(entry, scope.now())
      if (!sameChatModel(entry.providerId, entry.modelId, patch.modelId)) delete entry.deepSeekGroupHash
      Object.assign(entry, patch)
      return structuredClone(entry)
    })
    scope.check(lease)
    updated(scope, lease, room)
    return options
  }

  async function fork(lease: UiAccountLease, room: ChatRoom, prepared?: PreparedProject): Promise<string> {
    const reason = prepared ? 'missing-folder' : 'occupied'
    const source = forkSource(lease, room, reason)
    const original = room.record
    const { projectPath, folderIdentity } = prepared?.project ?? original
    async function confirmTarget() {
      if (!prepared) return folders.confirm(lease, original)
      if (original.projectFolder.isDefaultWorkspace ||
          (projectPath === original.projectPath && folderIdentity === original.folderIdentity) ||
          await folders.verify(lease, original)) reject('BACKEND_GUARD_BLOCKED', '原来的文件夹已可用，请回到原对话继续。')
      scope.check(lease)
      prepared.check()
    }
    function checkSource(index: NativeChatIndex) {
      scope.check(lease)
      const entry = indexEntry(index, original.conversationId)
      checkRoom(entry, room)
      if (entry.activeTurnId || forkSource(lease, room, reason) !== source || entry.folderIdentity !== original.folderIdentity ||
          entry.receipts.at(-1)?.turnId !== original.receipts.at(-1)?.turnId ||
          entry.receipts.at(-1)?.status !== original.receipts.at(-1)?.status) reject('BACKEND_GUARD_BLOCKED')
    }
    const index = await store.read(lease)
    checkSource(index)
    if (prepared) await confirmTarget()
    // A lost response or a failed first read must not turn a second click into another copy.
    if (source.forkedId) {
      const copy = index.conversations.find(item => item.conversationId === source.forkedId)
      if (copy) {
        if (copy.providerId !== original.providerId || copy.nativeSessionId !== source.copy?.nativeSessionId ||
            copy.receipts.length || copy.activeTurnId || busy(copy.conversationId) || rooms.rooms.get(copy.conversationId)?.editing) {
          reject('BACKEND_GUARD_BLOCKED', '接续的对话已在使用，请先在历史对话里查看。原消息还在这里。')
        }
        if (!prepared || (copy.projectPath === projectPath && copy.folderIdentity === folderIdentity)) return copy.conversationId
      }
      // A removed copy or a different, explicitly reselected directory requires its own fork.
      source.forkedId = undefined
      source.copy = undefined
    }
    if (!prepared) await confirmTarget()
    scope.check(lease)
    if (source.copy && (source.copy.projectPath !== projectPath || source.copy.folderIdentity !== folderIdentity)) source.copy = undefined
    const conversationId = source.copy?.conversationId ?? scope.nextId()
    // If only saving the index failed, retry that write, not the tool operation.
    const nativeSessionId = source.nativeSessionId
      ? source.copy?.nativeSessionId ?? await forkSession(lease, conversationId, projectPath, source.nativeSessionId, source.selection ?? original)
      : null
    source.copy = { conversationId, nativeSessionId, projectPath, folderIdentity }
    scope.check(lease)
    await confirmTarget()
    // A non-default grant belongs to one conversation. Give the copy its own
    // binding only after rechecking that the directory is still the same.
    const folder = prepared || original.projectFolder.isDefaultWorkspace ? null : take(folders.grant(lease, original.projectPath))
    const project = prepared?.project ?? take(await folders.resolve(lease, folder?.folderId, conversationId))
    let record: IndexedConversation
    let dropped: string[]
    try {
      if (project.projectPath !== projectPath || (folderIdentity && project.folderIdentity !== folderIdentity)) reject('PROJECT_FOLDER_NOT_FOUND')
      const now = scope.now()
      record = {
        ...original, ...project, ...source.selection, conversationId, nativeSessionId, createdAt: now, updatedAt: now,
        title: nativeSessionId ? titleOf('接续 · ' + original.title) ?? '接续对话' : original.title,
        titleSource: nativeSessionId ? 'message' : original.titleSource, pinned: false,
        receipts: [], retiredRequests: inheritedRequests(original), activeTurnId: null,
        lastStopReason: null, lastStopHasProgress: false, lastStopRequestSent: false,
      }
      delete record.inheritedStops
      if (original.providerId === 'codex' && nativeSessionId) {
        const stops = inheritedStops(original)
        if (stops.length) record.inheritedStops = stops
      }
      if (prepared) delete record.fileChangeProofs
      dropped = await store.update(lease, draft => {
        checkSource(draft)
        prepared?.check()
        if (nativeSessionId && draft.conversations.some(item => item.providerId === 'codex' && item.nativeSessionId?.toLowerCase() === nativeSessionId.toLowerCase())) reject('CONVERSATION_READ_FAILED')
        return insert(draft, record, original.conversationId)
      })
    } catch (error) {
      if (!prepared) folders.release(lease, conversationId)
      throw error
    }
    source.forkedId = conversationId
    scope.check(lease)
    prepared?.bind(conversationId)
    await forget(lease, dropped)
    scope.check(lease)
    const copy = newRoom(record)
    rooms.rooms.set(conversationId, copy)
    scope.emit({ type: 'conversation-created', sessionRevision: lease.sessionRevision, conversation: describe(lease, copy) })
    return conversationId
  }

  async function continueConversation(lease: UiAccountLease, conversationId: string, target?: NativeChatProjectTarget) {
    const room = await opened(lease, conversationId)
    if (busy(conversationId) || room.editing) reject('TURN_ALREADY_RUNNING')
    room.editing = true
    try {
      const forkedSessionRef = await fork(lease, room, target && folders.prepareProject(lease, target))
      return { forked: true as const, forkedSessionRef, originalConversationId: conversationId, originalUnchanged: true as const }
    } finally {
      room.editing = false
    }
  }

  async function create(
    lease: UiAccountLease, input: ChatCreateConversationInput, source?: PreparedProject | 'automation',
  ) {
    const prepared = source === 'automation' ? undefined : source
    checkFields(input, ['providerId', 'billingSourceKind', 'title', 'projectLabel', ...optionFields, ...(prepared ? [] : ['projectFolderId'])])
    const id = provider(input.providerId)
    if (input.billingSourceKind !== undefined && input.billingSourceKind !== 'xingmang-account') reject('UNSUPPORTED')
    const title = input.title === undefined ? '新对话' : customerTitle(input.title) ?? reject('INVALID_INPUT', titleHint)
    const projectLabel = input.projectLabel == null ? null : projectName(input.projectLabel)
    if (projectLabel && /[\\/]|^(?:[a-z]:|file:|\.{1,2}$)/i.test(projectLabel)) reject('INVALID_INPUT')
    const selected = changes(id, input)
    const conversationId = scope.nextId()
    const project = prepared?.project ?? take(await folders.resolve(lease, input.projectFolderId, conversationId))
    let record: IndexedConversation
    let dropped: string[]
    try {
      scope.check(lease)
      const defaults = (await store.read(lease)).defaults[id] ?? null
      scope.check(lease)
      prepared?.check()
      const origin = source === 'automation' ? source : undefined
      const options = take(await catalog.resolve(lease, id, defaults, selected, project.projectPath, origin))
      const createdAt = scope.now()
      record = {
        ...preferences(options, createdAt), ...project, createdAt, conversationId, providerId: id,
        title, titleSource: input.title === undefined ? 'default' : 'customer', pinned: false, preview: null, projectLabel, billingSourceKind: 'xingmang-account', receipts: [], retiredRequests: '', skillTurns: [],
        nativeSessionId: null, activeTurnId: null, lastStopReason: null, lastStopHasProgress: false, lastStopRequestSent: false,
      }
      dropped = await store.update(lease, draft => {
        scope.check(lease)
        prepared?.check()
        return insert(draft, record)
      })
    } catch (error) {
      // The network may have been down. Nobody should have to pick the folder again for that.
      if (!prepared) folders.release(lease, conversationId)
      throw error instanceof ServiceFault ? new ServiceFault(describeUnsent(error.detail)) : error
    }
    scope.check(lease)
    prepared?.bind(conversationId)
    await forget(lease, dropped)
    scope.check(lease)
    const room = newRoom(record)
    rooms.rooms.set(conversationId, room)
    scope.emit({ type: 'conversation-created', sessionRevision: lease.sessionRevision, conversation: describe(lease, room) })
    return detail(lease, room)
  }

  return {
    createAutomationConversation(input) {
      return scope.scoped(lease => create(lease, input, 'automation'))
    },
    createProjectConversation(target, input) {
      return scope.scoped(lease => create(lease, input, folders.prepareProject(lease, target)))
    },
    forkProjectConversation(target, conversationId) {
      return scope.scoped(lease => continueConversation(lease, conversationId, target))
    },
    async restore(lease, conversationId, projectPath) {
      const record = indexEntry(await store.read(lease), conversationId)
      scope.check(lease)
      if (!await folders.regrant(lease, record, projectPath)) reject('INVALID_INPUT', '无法使用这段对话原来的文件夹。')
      scope.check(lease)
      const room = await opened(lease, conversationId)
      room.released = false
      return room.record
    },
    forkConversationToCli(input) {
      return scope.scoped(lease => {
        checkFields(input, ['conversationId'])
        return continueConversation(lease, input.conversationId)
      })
    },
    createConversation(input) {
      return scope.scoped(lease => create(lease, input))
    },
    listConversations(input = {}) {
      return scope.scoped(async lease => {
        checkFields(input, ['providerId', 'cursor', 'limit'])
        const { limit = 50, cursor } = input
        if (!Number.isInteger(limit) || limit < 1 || limit > 200 || (cursor !== undefined && !validId(cursor))) reject('INVALID_INPUT')
        const id = input.providerId === undefined ? null : provider(input.providerId)
        const records = (await rooms.settle(lease)).filter(record => !id || record.providerId === id)
          .map(record => rooms.rooms.get(record.conversationId) ?? newRoom(record))
          .sort((a, b) => Number(b.record.pinned) - Number(a.record.pinned) || b.record.updatedAt.localeCompare(a.record.updatedAt)
            || b.record.conversationId.localeCompare(a.record.conversationId))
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
        const { beforeMessageId: before } = input
        if (before !== undefined && (typeof before !== 'string' || !before || before.length > 512)) reject('INVALID_INPUT')
        const room = await opened(lease, input.conversationId)
        return detail(lease, room, before, input.limit)
      })
    },
    updateConversationOptions(input) {
      return scope.scoped(async lease => {
        checkFields(input, ['conversationId', 'pendingAttachmentIds', ...optionFields])
        const room = await opened(lease, input.conversationId)
        if (busy(input.conversationId) || room.editing) reject('TURN_ALREADY_RUNNING')
        room.editing = true
        try { return await change(lease, room, { ...input }) } finally { room.editing = false }
      })
    },
    updateConversation(input) {
      return scope.scoped(async lease => {
        checkFields(input, ['conversationId', 'title', 'pinned'])
        const { pinned } = input
        const title = input.title === undefined ? undefined : customerTitle(input.title) ?? reject('INVALID_INPUT', titleHint)
        if (pinned !== undefined && typeof pinned !== 'boolean') reject('INVALID_INPUT')
        const room = await opened(lease, input.conversationId)
        // Neither is part of a turn, so this may happen in the middle of one.
        const patch = { ...(title === undefined ? {} : { title, titleSource: 'customer' as const }), ...(pinned === undefined ? {} : { pinned }) }
        await store.update(lease, draft => {
          scope.check(lease)
          Object.assign(indexEntry(draft, input.conversationId), patch)
        })
        Object.assign(room.record, patch)
        updated(scope, lease, room)
        return describe(lease, room)
      })
    },
    removeConversation(input) {
      return scope.scoped(async lease => {
        checkFields(input, ['conversationId'])
        const { conversationId } = input
        const room = await opened(lease, conversationId)
        if (busy(conversationId) || room.editing) reject('TURN_ALREADY_RUNNING', '正在回答，请先停止再移除。')
        room.editing = true
        try {
          await store.update(lease, draft => {
            scope.check(lease)
            draft.conversations.splice(draft.conversations.indexOf(indexEntry(draft, conversationId)), 1)
          })
        } finally {
          room.editing = false
        }
        await forget(lease, [conversationId])
        if (scope.isCurrent(lease)) scope.emit({ type: 'conversation-removed', sessionRevision: lease.sessionRevision, conversationId })
        return { conversationId, removed: true as const }
      })
    },
    resetConversationRecords() {
      return scope.scoped(async lease => {
        const reset = await store.reset(lease, async () => {
          scope.check(lease)
          await drafts?.keepForReset(lease)
          scope.check(lease)
        })
        if (!reset) reject('INVALID_INPUT', '对话列表可以正常打开，不需要重新开始。')
        rooms.rooms.clear()
        catalog.forget()
        return { reset: true as const }
      })
    },
  }
}
