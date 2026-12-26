import path from 'node:path'
import { resolveRelocatedPath } from '../relocated-folders'
import { createNativeChatGuard, type NativeChatGuard } from './guard'
import { createNativeChatCatalog, type NativeChatCatalogDeps } from './service-catalog'
import type {
  ChatDomainService, ChatInteractiveResponseInput, ChatInteractiveResponseResult, ChatProjectFolderRef, ChatSendMessageInput,
} from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { checkRoom, createConversations, type ChatRoom } from './service-conversations'
import { createNativeChatFolders } from './service-folders'
import { createNativeChatIndexStore } from './service-index'
import type { IndexedConversation, NativeChatIndexStore, NativeChatRuntimeFactory } from './service-model'
import { createNativeChatAccountModels, createNativeChatRuntimeFactory, type NativeChatRuntimeDependencies } from './service-runtime'
import { createChatScope, failure, reject, take, validId, type ChatResult } from './service-scope'
import {
  createTurns, type NativeChatActiveTurn, type NativeChatSubmitOutcome, type NativeChatTurnExtras, type NativeChatTurnOrigin,
} from './service-turns'

export type { NativeChatActiveTurn, NativeChatSubmitOutcome, NativeChatTurnOrigin }

/** For `internal/` only. It takes and returns full paths, so nothing here may be offered to a renderer. */
export interface NativeChatHostedAccess {
  submitTurn(input: ChatSendMessageInput, origin: NativeChatTurnOrigin, extras: NativeChatTurnExtras): Promise<NativeChatSubmitOutcome>
  grantFolder(projectPath: string): Promise<ChatResult<ChatProjectFolderRef>>
  /** What the customer has picked, without using the selection up. Carries the full path. */
  inspectFolder(folderId: string | null): Promise<ChatResult<{ projectPath: string; projectFolder: ChatProjectFolderRef }>>
  restore(conversationId: string, projectPath: string | null): Promise<ChatResult<IndexedConversation>>
  respond(input: ChatInteractiveResponseInput, by: { origin: NativeChatTurnOrigin; reason?: string }): Promise<ChatResult<ChatInteractiveResponseResult>>
  /** Both act only on a turn that the same origin has asked for. */
  halt(conversationId: string, origin: NativeChatTurnOrigin): Promise<ChatResult<{ stoppedTurnId: string | null; toolClosed: boolean }>>
  /** Look at the tools afresh the next time somebody asks. Nobody is told, so nothing is opened now. */
  forgetTools(): void
  /** Forgets the messages of a hidden conversation that has been stopped. Its record may go as the list fills up. */
  letGo(conversationId: string): void
  /** Of the last turn only. `unreadable`: there may be one from before this app was started, which only the tool still has. */
  latestAnswer(conversationId: string): Promise<ChatResult<{ text: string; turnId: string } | 'none' | 'unreadable'>>
}

export interface NativeChatService extends ChatDomainService {
  readonly hosted: NativeChatHostedAccess
  getActiveTurnCount(): number
  /** What is still running and who asked for it, for the reminder before quitting. */
  getActiveTurns(): readonly NativeChatActiveTurn[]
  /**
   * The same send as on the home page, for remote control, scheduled tasks,
   * teamwork and group chats. `permissionMode` in the input decides this turn.
   */
  submitTurn(input: ChatSendMessageInput, origin: NativeChatTurnOrigin): Promise<NativeChatSubmitOutcome>
  /** Call after installing, updating or removing a tool, changing its settings, or changing the line. */
  toolsChanged(): Promise<void>
  /** Stop everything and wait. Before quitting or updating the app, call this and then `dispose`. */
  quiesce(): Promise<void>
  /**
   * Call after every sign-in, sign-out and account change. Until then all calls
   * are refused. Renewing the same sign-in must neither call this nor change
   * the lease, or a running answer stops.
   */
  accountSwitched(): Promise<void>
  dispose(): Promise<void>
}

interface Host {
  currentLease(): UiAccountLease | null
  chooseFolder(): Promise<string | null>
}

export type NativeChatServiceOptions = Host & Parameters<typeof createNativeChatAccountModels>[0] &
  Omit<NativeChatRuntimeDependencies, 'resolveGroup' | 'listAccountModels' | 'resolveAttachment'> & {
    /** Conversations that must never show up in the list on the home page keep their own index. */
    hidden?: boolean
  }

// The index holds 2,000 at most. Nobody can tidy up conversations they cannot see.
const hiddenRecords = 1_000

export function createNativeChatService(options: NativeChatServiceOptions): NativeChatService {
  const models = createNativeChatAccountModels(options)
  const root = resolveRelocatedPath(options.userDataPath)
  const ownFolder = (base: string, lease: UiAccountLease, name: string) =>
    path.join(base, 'native-chat', 'v1', lease.siteId, 'user-' + lease.userId, name)
  const hiddenRoot = path.join(root, 'native-chat-hidden')
  return createChatDomain({
    currentLease: options.currentLease,
    chooseFolder: options.chooseFolder,
    store: createNativeChatIndexStore(options.hidden ? hiddenRoot : root),
    keepRecords: options.hidden ? hiddenRecords : undefined,
    listAccountModels: models.listAccountModels,
    createRuntime: createNativeChatRuntimeFactory({
      ...options, ...models, ...(options.hidden ? { codexHome: lease => ownFolder(hiddenRoot, lease, 'codex') } : {}),
    }),
    defaultProjectPath: lease => ownFolder(root, lease, 'workspace'),
  })
}

interface ChatDependencies extends Host {
  store: NativeChatIndexStore
  listAccountModels: NativeChatCatalogDeps['listAccountModels']
  defaultProjectPath(lease: UiAccountLease): string
  createRuntime: NativeChatRuntimeFactory
  keepRecords?: number
  now?: () => string
}

async function unsupported(): Promise<ChatResult<never>> {
  return { ok: false, error: failure('UNSUPPORTED') }
}

export function createChatDomain(deps: ChatDependencies): NativeChatService {
  const { store, createRuntime } = deps
  const scope = createChatScope(deps.currentLease, deps.now)
  const rooms = new Map<string, ChatRoom>()
  const checks = new Set<NativeChatGuard>()
  const folders = createNativeChatFolders({
    store, getLease: scope.getLease, isCurrent: scope.isCurrent,
    defaultProjectPath: deps.defaultProjectPath, chooseFolder: deps.chooseFolder,
  })
  const catalog = createNativeChatCatalog({
    store, now: scope.now, getLease: scope.getLease, isCurrent: scope.isCurrent, emit: scope.emit,
    listAccountModels: deps.listAccountModels, defaultProjectFolder: folders.defaultProjectFolder,
    async verifyProject(lease, entry) {
      const room = rooms.get(entry.conversationId)
      if (!room) return false
      checkRoom(entry, room)
      return folders.verify(lease, entry)
    },
    async readOptions(lease, providerId, projectFolder) {
      scope.check(lease)
      const runtime = createRuntime({ lease, providerId, conversationId: null, isCurrent: () => scope.isCurrent(lease) })
      const guard = createNativeChatGuard(runtime.adapter, { initialSessionRevision: lease.sessionRevision })
      checks.add(guard)
      try {
        return await guard.readOptions({ projectFolder })
      } finally {
        checks.delete(guard)
        await guard.shutdown()
      }
    },
  })
  const turns = createTurns({ scope, rooms, store, catalog, folders, createRuntime })
  const { restore, ...conversations } = createConversations({
    scope, rooms, store, catalog, folders, busy: turns.busy, keepRecords: deps.keepRecords,
  })
  function room(id: string): ChatRoom {
    const found = validId(id) ? rooms.get(id) : undefined
    return found ?? reject('CONVERSATION_NOT_FOUND')
  }
  const hosted: NativeChatHostedAccess = {
    submitTurn: turns.submitTurn, respond: turns.respond,
    grantFolder: projectPath => scope.scoped(async lease => take(folders.grant(lease, projectPath))),
    inspectFolder: folderId => scope.scoped(async lease => take(folders.inspect(lease, folderId))),
    restore: (id, projectPath) => scope.scoped(async lease => {
      if (!validId(id)) reject('INVALID_INPUT')
      return restore(lease, id, projectPath)
    }),
    halt: (id, origin) => scope.scoped(async () => {
      room(id)
      return turns.halt(id, origin)
    }),
    forgetTools: () => catalog.forget(),
    letGo(id) {
      const found = rooms.get(id)
      if (!found || !deps.keepRecords || turns.busy(id)) return
      found.messages = []
      found.released = true
    },
    latestAnswer: id => scope.scoped(async () => {
      const { answer, earlierTurns } = room(id)
      return answer ?? (earlierTurns ? 'unreadable' : 'none')
    }),
  }

  let transition = 0
  let draining: Promise<void> | undefined
  function quiesce(): Promise<void> {
    ++transition
    scope.pause()
    if (!draining) {
      draining = Promise.all([turns.drain(), ...[...checks].map(guard => guard.shutdown())])
        .then(() => undefined).finally(() => { draining = undefined })
    }
    return draining
  }

  return {
    listProviders: catalog.listProviders, getDefaultProvider: catalog.getDefaultProvider,
    setDefaultProvider: catalog.setDefaultProvider, getDefaults: catalog.getDefaults,
    updateDefaults: catalog.updateDefaults, getProviderOptions: catalog.getProviderOptions,
    selectProjectFolder: folders.selectProjectFolder, ...conversations, ...turns.methods,
    subscribe: scope.subscribe, getActiveTurnCount: turns.count, getActiveTurns: turns.list,
    submitTurn: (input, origin) => turns.submitTurn(input, origin), hosted,
    async toolsChanged() {
      catalog.forget()
      const lease = scope.getLease()
      const result = await catalog.listProviders()
      if (lease && result.ok && scope.isCurrent(lease)) {
        scope.emit({ type: 'providers-changed', sessionRevision: lease.sessionRevision, snapshot: result.data })
      }
    },
    quiesce,
    async accountSwitched() {
      const waiting = quiesce()
      const id = transition
      await waiting
      if (transition !== id) return
      scope.settle((next, same) => {
        catalog.forget()
        folders.clear(next)
        if (!same) rooms.clear()
      })
    },
    async dispose() {
      const waiting = quiesce()
      scope.close()
      await waiting
      rooms.clear()
      folders.clear()
    },
    selectAttachments: unsupported, removeAttachment: unsupported,
    getFileChangeDiff: unsupported, openFileChangeInSystemApp: unsupported, revealFileChangeInFolder: unsupported,
    openInNativeApp: unsupported, forkConversationToCli: unsupported, compactContext: unsupported,
    getVoiceInputState: unsupported, downloadVoiceModel: unsupported, cancelVoiceModelDownload: unsupported,
    openSystemMicrophoneSettings: unsupported, startVoiceInput: unsupported, stopVoiceInput: unsupported,
  }
}
