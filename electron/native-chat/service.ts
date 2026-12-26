import path from 'node:path'
import { resolveRelocatedPath } from '../relocated-folders'
import { createNativeChatGuard, type NativeChatGuard } from './guard'
import { createNativeChatCatalog, type NativeChatCatalogDeps } from './service-catalog'
import type { ChatDomainService, UiAccountLease } from './service-contract'
import { checkRoom, createConversations, type ChatRoom } from './service-conversations'
import { createNativeChatFolders } from './service-folders'
import { createNativeChatIndexStore } from './service-index'
import type { NativeChatIndexStore, NativeChatRuntimeFactory } from './service-model'
import { createNativeChatAccountModels, createNativeChatRuntimeFactory, type NativeChatRuntimeDependencies } from './service-runtime'
import { createChatScope, failure, type ChatResult } from './service-scope'
import { createTurns } from './service-turns'

export interface NativeChatService extends ChatDomainService {
  getActiveTurnCount(): number
  quiesce(): Promise<void>
  accountSwitched(): Promise<void>
  dispose(): Promise<void>
}

interface Host {
  currentLease(): UiAccountLease | null
  chooseFolder(): Promise<string | null>
}

export type NativeChatServiceOptions = Host & Parameters<typeof createNativeChatAccountModels>[0] &
  Omit<NativeChatRuntimeDependencies, 'resolveGroup' | 'listAccountModels' | 'resolveAttachment'>

export function createNativeChatService(options: NativeChatServiceOptions): NativeChatService {
  const models = createNativeChatAccountModels(options)
  const root = resolveRelocatedPath(options.userDataPath)
  return createChatDomain({
    currentLease: options.currentLease,
    chooseFolder: options.chooseFolder,
    store: createNativeChatIndexStore(root),
    listAccountModels: models.listAccountModels,
    createRuntime: createNativeChatRuntimeFactory({ ...options, ...models }),
    defaultProjectPath: lease => path.join(root, 'native-chat', 'v1', lease.siteId, 'user-' + lease.userId, 'workspace'),
  })
}

interface ChatDependencies extends Host {
  store: NativeChatIndexStore
  listAccountModels: NativeChatCatalogDeps['listAccountModels']
  defaultProjectPath(lease: UiAccountLease): string
  createRuntime: NativeChatRuntimeFactory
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
  const conversations = createConversations({ scope, rooms, store, catalog, folders, busy: turns.busy })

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
    subscribe: scope.subscribe, getActiveTurnCount: turns.count,
    quiesce,
    async accountSwitched() {
      const waiting = quiesce()
      const id = transition
      await waiting
      if (transition !== id) return
      scope.settle((next, same) => {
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
