import os from 'node:os'
import path from 'node:path'
import { createPendingActions } from '../pending-actions'
import { resolveRelocatedPath } from '../relocated-folders'
import { resolveCliCommand } from '../tool-installation'
import { resolveHarnessDirectories } from '../harness-directories'
import { createClaudeToolMemory, type ClaudeToolKnowledge } from './claude'
import { createNativeChatGuard, type NativeChatGuard, type NativeChatGuardOptions } from './guard'
import { createNativeChatAttachments, type NativeChatAttachmentHost } from './service-attachments'
import { createNativeChatCatalog, type NativeChatCatalogDeps } from './service-catalog'
import type {
  ChatConversationDetail,
  ChatConversationSummary,
  ChatCreateConversationInput,
  ChatDomainService,
  ChatInteractiveResponseInput,
  ChatInteractiveResponseResult,
  ChatMessageRecord,
  ChatProjectFolderRef,
  ChatSendMessageInput,
} from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { checkRoom, createConversations, describe } from './service-conversations'
import { buildConversationMarkdown, exportFileName } from './service-export'
import { createChatFileMethods } from './service-files'
import { createNativeChatFolders, type NativeChatProjectTarget } from './service-folders'
import { createNativeChatHistoryReader } from './history'
import { buildHistoryPathScope } from './history/transcript'
import { createNativeChatIndexStore, nativeChatIndexLimits } from './service-index'
import { createDraftMethods, createNativeChatDrafts, type ListNativeDrafts, type NativeChatDrafts } from './service-drafts'
import { createNativeChatQuestionLog, type NativeChatQuestionLog } from './service-question-log'
import { createRooms, type ChatRoom, type NativeChatHistory } from './service-rooms'
import type { IndexedConversation, NativeChatIndexStore, NativeChatRuntimeFactory, ServiceProviderId } from './service-model'
import { createNativeChatAccountModels, createNativeChatRuntimeFactory, deepSeekAccount, type NativeChatRuntimeDependencies } from './service-runtime'
import { checkFields, createChatScope, failure, reject, sameOwner, take, validId, type ChatResult } from './service-scope'
import {
  createTurns, type NativeChatActiveTurn, type NativeChatHoldUntil, type NativeChatSubmitOutcome, type NativeChatTurnExtras, type NativeChatTurnOrigin,
} from './service-turns'
import type { NativeChatTiming } from './types'

export type { NativeChatActiveTurn, NativeChatHoldUntil, NativeChatSubmitOutcome, NativeChatTurnOrigin }
export type { ChooseDeepSeekGroup } from './service-runtime-groups'

/** Main process only. It takes and returns full paths, so nothing here may be offered to a renderer. */
export interface NativeChatHostedAccess {
  createAutomationConversation: ChatDomainService['createConversation']
  submitTurn(input: ChatSendMessageInput, origin: NativeChatTurnOrigin, extras: NativeChatTurnExtras): Promise<NativeChatSubmitOutcome>
  grantFolder(projectPath: string): Promise<ChatResult<ChatProjectFolderRef>>
  /** What the customer has picked, without using the selection up. Carries the full path. */
  inspectFolder(folderId: string | null): Promise<ChatResult<{ projectPath: string; projectFolder: ChatProjectFolderRef }>>
  checkProjectFolder(target: NativeChatProjectTarget): Promise<ChatResult<{ available: boolean }>>
  openProjectFolder(target: NativeChatProjectTarget): Promise<ChatResult<{ opened: true }>>
  createProjectConversation(target: NativeChatProjectTarget, input: ChatCreateConversationInput): Promise<ChatResult<ChatConversationDetail>>
  forkProjectConversation(target: NativeChatProjectTarget, conversationId: string): ReturnType<ChatDomainService['forkConversationToCli']>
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

/** The home page has no button for reading the list again, so a list that was read offline must not wait much longer than this. */
export const providerFillGapMs = 2 * 60_000

export interface NativeChatService extends ChatDomainService {
  readonly listDrafts: ListNativeDrafts
  readonly hosted: NativeChatHostedAccess
  getActiveTurnCount(): number
  /** What is still running and who asked for it, for the reminder before quitting. */
  getActiveTurns(): readonly NativeChatActiveTurn[]
  /** The same in-memory evidence as the list, without opening or reading a conversation. */
  getLoadedConversationState(lease: UiAccountLease, conversationId: string): Pick<ChatConversationSummary, 'runState' | 'lastStopReason'> | undefined
  /** A local receipt to look up on the next launch. Never a request to resume the tool. */
  getUnfinishedHomeTurn(): { conversationId: string; turnId: string } | null
  /** 主进程还有临时附件。是否还在草稿里由界面确认。 */
  hasPendingAttachments(): boolean
  /**
   * The same send as on the home page, for remote control, scheduled tasks,
   * teamwork and group chats. `permissionMode` in the input decides this turn.
   */
  submitTurn(input: ChatSendMessageInput, origin: NativeChatTurnOrigin): Promise<NativeChatSubmitOutcome>
  /**
   * Which tool the customer picked and which one the newest conversation used,
   * each null if there is none. `getDefaultProvider` also answers with a tool
   * that nobody picked.
   */
  getProviderHistory(): Promise<ChatResult<{ chosen: ServiceProviderId | null; newest: ServiceProviderId | null }>>
  /** Call after installing, updating or removing a tool, changing its settings, or changing the line. */
  toolsChanged(): Promise<void>
  /** Call when the site can be reached again. Reads the list once more; tools that did answer are not started again. */
  refreshProviders(): Promise<void>
  /**
   * Call whenever the site has just answered something else. Does nothing unless the list
   * lacks the models of the account, and then only once in `providerFillGapMs`.
   */
  fillProviders(): Promise<void>
  /**
   * Take no new message while something else is still being stopped, or it would
   * be stopped, and paid for, right after. Running answers go on. Call the result
   * to let go; `accountSwitched` lets go as well, unless it is held until released.
   */
  holdNewTurns(until?: NativeChatHoldUntil): () => void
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
  chooseFolder(confirmWorkspace?: string): Promise<string | null>
  /** Shows a folder in the file manager of the system. */
  openFolder?(directory: string, windowsExecutionMode?: NativeChatRuntimeDependencies['windowsExecutionMode']): Promise<void>
  openFile?(file: string, windowsExecutionMode?: NativeChatRuntimeDependencies['windowsExecutionMode']): Promise<void>
  revealFile?(file: string): void | Promise<void>
  /** Shows the save dialog and writes the file. False if the customer changed their mind. */
  saveExport?(fileName: string, markdown: string): Promise<boolean>
  /** Without it no files can be added to a message. */
  attachments?: NativeChatAttachmentHost
}

export type NativeChatServiceOptions = Host & Parameters<typeof createNativeChatAccountModels>[0] &
  Omit<NativeChatRuntimeDependencies, 'resolveGroup' | 'selectDeepSeekGroup' | 'listAccountModels' | 'resolveAttachment' | 'claudeTools'> & {
    /** Conversations that must never show up in the list on the home page keep their own index. */
    hidden?: boolean
    /** Where the DeepSeek tool keeps its conversations. Without it they cannot be read back. */
    deepSeekStateDirectory?: string
    /** History reason codes and redacted tool diagnostics. */
    log?: (event: string, detail: { readonly providerId: string; readonly reason: string }) => void
  }

// The home page and the hidden conversations use the same copy of the tool.
const claudeTools = createClaudeToolMemory<ClaudeToolKnowledge>()

// Nobody can tidy up conversations they cannot see.
const hiddenRecords = 1_000

// Teamwork and group chats share the attribution choice, never the customer's prompt.
function hiddenClaudePreferences(read: NativeChatServiceOptions['readClaudePreferences']) {
  if (!read) return undefined
  return () => ({ hidesCommitAttribution: read().hidesCommitAttribution })
}

/** The customer's own folder of the DeepSeek tool, where its conversations are kept. */
function deepSeekHome(userDataPath: string, lease: UiAccountLease, isCurrent: () => boolean): string | undefined {
  try {
    const { sessionsDirectory } = resolveHarnessDirectories({ userDataPath, isCurrent, ...deepSeekAccount(lease) })
    return path.dirname(sessionsDirectory)
  } catch {
    return undefined
  }
}

export function createNativeChatService(options: NativeChatServiceOptions): NativeChatService {
  const models = createNativeChatAccountModels(options)
  const root = resolveRelocatedPath(options.userDataPath)
  const ownFolder = (base: string, lease: UiAccountLease, name: string) =>
    path.join(base, 'native-chat', 'v1', lease.siteId, 'user-' + lease.userId, name)
  const hiddenRoot = path.join(root, 'native-chat-hidden')
  const codexHome = (lease: UiAccountLease) => ownFolder(hiddenRoot, lease, 'codex')
  const userHome = os.homedir()
  const history: NativeChatHistory = (lease, input) => createNativeChatHistoryReader({
    codex: {
      userHome, isPackaged: options.isPackaged,
      env: options.hidden ? { ...process.env, CODEX_HOME: codexHome(lease) } : process.env,
      resolveCommand: () => resolveCliCommand('codex', process.env, options.windowsExecutionMode),
      windowsExecutionMode: options.windowsExecutionMode,
    },
    claude: { userHome, env: process.env },
    ...(options.deepSeekStateDirectory ? { deepseek: {
      userHome, stateDir: options.deepSeekStateDirectory,
      sharedHomeDir: deepSeekHome(options.userDataPath, lease, () => sameOwner(lease, options.currentLease())),
    } } : {}),
    log: options.log,
  }).read(input)
  return createChatDomain({
    currentLease: options.currentLease, chooseFolder: options.chooseFolder, saveExport: options.saveExport,
    openFolder: options.openFolder && (directory => options.openFolder!(directory, options.windowsExecutionMode)),
    openFile: options.openFile && (file => options.openFile!(file, options.windowsExecutionMode)),
    revealFile: options.revealFile,
    attachments: options.attachments, history,
    questions: createNativeChatQuestionLog(options.hidden ? hiddenRoot : root), homeFolder: userHome,
    drafts: options.hidden ? undefined : createNativeChatDrafts(root),
    // Where a program of lower trust could edit the records, only a fresh
    // choice in a dialog may open a folder again.
    rememberFolders: options.windowsExecutionMode === 'same-user' || process.platform !== 'win32',
    store: createNativeChatIndexStore(options.hidden ? hiddenRoot : root),
    keepRecords: options.hidden ? hiddenRecords : undefined,
    listAccountModels: models.listAccountModels, selectDeepSeekGroup: models.selectDeepSeekGroup,
    createRuntime: createNativeChatRuntimeFactory({
      ...options, ...models, claudeTools,
      ...(options.hidden ? { codexHome, readClaudePreferences: hiddenClaudePreferences(options.readClaudePreferences) } : {}),
    }),
    forgetTool: (id) => { if (!id || id === 'claude') claudeTools.forget() },
    onTiming: options.onTiming, log: options.log,
    defaultProjectPath: lease => ownFolder(root, lease, 'workspace'),
  })
}

interface ChatDependencies extends Host {
  store: NativeChatIndexStore
  listAccountModels: NativeChatCatalogDeps['listAccountModels']
  selectDeepSeekGroup?: NativeChatRuntimeDependencies['selectDeepSeekGroup']
  defaultProjectPath(lease: UiAccountLease): string
  createRuntime: NativeChatRuntimeFactory
  keepRecords?: number
  history?: NativeChatHistory
  questions?: NativeChatQuestionLog
  drafts?: NativeChatDrafts
  rememberFolders?: boolean
  homeFolder?: string
  now?: () => string
  forgetTool?: NativeChatCatalogDeps['forgetTool']
  onTiming?: (timing: NativeChatTiming) => void
  log?: NativeChatServiceOptions['log']
}

async function unsupported(): Promise<ChatResult<never>> {
  return { ok: false, error: failure('UNSUPPORTED') }
}

export function createChatDomain(deps: ChatDependencies): NativeChatService {
  const { store, createRuntime } = deps
  const scope = createChatScope(deps.currentLease, deps.now)
  const exportOnce = createPendingActions()
  const attachments = createNativeChatAttachments(scope, deps.attachments)
  const checks = new Set<NativeChatGuard>()
  function openLog(providerId: ServiceProviderId): NativeChatGuardOptions['log'] {
    if (!deps.log) return
    return (_level, event, message) => {
      // Only the guard's redacted message. Neither the raw error nor its detail object is safe to log.
      if (!event.startsWith('native-chat.open-session.') && event !== 'native-chat.read-options.failed') return
      try { deps.log?.(event, { providerId, reason: message.slice(0, 2048) }) } catch { /* Keep the original error. */ }
    }
  }
  const folders = createNativeChatFolders({
    store, getLease: scope.getLease, isCurrent: scope.isCurrent,
    defaultProjectPath: deps.defaultProjectPath, chooseFolder: deps.chooseFolder,
    rememberFolders: deps.rememberFolders,
  })
  const catalog = createNativeChatCatalog({
    store, now: scope.now, getLease: scope.getLease, isCurrent: scope.isCurrent, emit: scope.emit,
    attachments, forgetTool: deps.forgetTool, listAccountModels: deps.listAccountModels, defaultProjectFolder: folders.defaultProjectFolder, log: deps.log,
    async verifyProject(lease, entry) {
      const room = await rooms.open(lease, entry.conversationId)
      if (!room) return false
      checkRoom(entry, room)
      return folders.verify(lease, entry)
    },
    async readOptions(lease, providerId, projectFolder, deepSeekResume) {
      scope.check(lease)
      const runtime = createRuntime({ lease, providerId, conversationId: null, deepSeekResume, isCurrent: () => scope.isCurrent(lease) })
      const guard = createNativeChatGuard(runtime.adapter, { initialSessionRevision: lease.sessionRevision, log: openLog(providerId) })
      checks.add(guard)
      try {
        return await guard.readOptions({ projectFolder })
      } finally {
        checks.delete(guard)
        await guard.shutdown()
      }
    },
  })
  const { questions, drafts } = deps
  const rooms = createRooms({ scope, store, history: deps.history, questions, busy: id => turns.busy(id) })
  const turns = createTurns({
    scope, rooms, store, catalog, folders, createRuntime, questions, attachments, openLog, onTiming: deps.onTiming,
    selectDeepSeekGroup: deps.selectDeepSeekGroup,
    onUnrecognizedApproval(providerId, reason) {
      try { deps.log?.('native-chat.approval.unrecognized', { providerId, reason }) } catch { /* The card must still open. */ }
    },
  })
  const { restore, createAutomationConversation, createProjectConversation, forkProjectConversation, ...conversations } = createConversations({
    scope, rooms, store, catalog, folders, questions, drafts, busy: turns.busy, forkSource: turns.forkSource,
    async forkSession(lease, conversationId, projectFolder, sourceId, selection) {
      // No beginTurn: the copy must never acquire a credential or be able to ask the model.
      const runtime = createRuntime({ lease, providerId: 'codex', conversationId, isCurrent: () => scope.isCurrent(lease) })
      const guard = createNativeChatGuard(runtime.adapter, {
        initialSessionRevision: lease.sessionRevision, getSensitiveValues: runtime.getSensitiveValues, log: openLog('codex'),
      })
      checks.add(guard)
      try {
        const { modelId, reasoningEffort, permissionMode, interactionMode } = selection
        const opened = take(await guard.openOrResumeSession({
          projectFolder, modelId, reasoningEffort, permissionMode, interactionMode, sessionRevision: lease.sessionRevision,
          forkFromNativeSessionId: sourceId,
        }))
        if (opened.resumed || !validId(opened.nativeSessionId) || opened.nativeSessionId === sourceId) reject('CONVERSATION_READ_FAILED')
        if (opened.permissionMode !== permissionMode) reject('PERMISSION_MODE_UNSUPPORTED')
        if (opened.modelId && opened.modelId !== modelId) reject('MODEL_UNAVAILABLE')
        return opened.nativeSessionId
      } finally {
        // Release the new writer before handing the new conversation to the regular send path.
        const closed = await guard.shutdown().finally(() => checks.delete(guard))
        if (!closed.ok || !closed.data.closed) reject('BACKEND_GUARD_BLOCKED')
      }
    },
    keepRecords: deps.keepRecords ?? nativeChatIndexLimits.conversations,
  })
  function room(id: string): ChatRoom {
    const found = validId(id) ? rooms.rooms.get(id) : undefined
    return found ?? reject('CONVERSATION_NOT_FOUND')
  }
  async function openFolder(directory: string) {
    if (!deps.openFolder) reject('UNSUPPORTED')
    try {
      await deps.openFolder(directory)
    } catch {
      reject('BACKEND_GUARD_BLOCKED', '文件夹没有打开，请重试。')
    }
    return { opened: true as const }
  }
  const hosted: NativeChatHostedAccess = {
    submitTurn: turns.submitTurn, respond: turns.respond,
    grantFolder: projectPath => scope.scoped(async lease => take(folders.grant(lease, projectPath))),
    inspectFolder: folderId => scope.scoped(async lease => take(folders.inspect(lease, folderId))),
    checkProjectFolder: target => scope.scoped(async lease => ({ available: folders.inspectProject(lease, target) !== null })),
    openProjectFolder: target => scope.scoped(lease => openFolder(folders.inspectProject(lease, target) ?? reject('PROJECT_FOLDER_NOT_FOUND'))),
    createAutomationConversation, createProjectConversation, forkProjectConversation,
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
      const found = rooms.rooms.get(id)
      if (!found || !deps.keepRecords || turns.busy(id)) return
      found.messages = []
      found.earlier = found.record.nativeSessionId ? 'unread' : 'none'
      found.anchor = null
      found.since = undefined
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
      draining = Promise.all([turns.drain(), rooms.stopReading(), ...[...checks].map(guard => guard.shutdown())])
        .then(() => undefined).finally(() => { draining = undefined })
    }
    // Every time, also while an earlier call is still waiting for replies to stop.
    return Promise.all([draining, drafts?.flush()]).then(() => undefined)
  }

  let filledAt: number | null = null
  let listings = 0
  /** Only the newest read speaks: an older one may have set out before the site could be reached. */
  async function announceProviders(): Promise<void> {
    const own = ++listings
    const lease = scope.getLease()
    const result = await catalog.listProviders()
    if (own === listings && lease && result.ok && scope.isCurrent(lease)) {
      scope.emit({ type: 'providers-changed', sessionRevision: lease.sessionRevision, snapshot: result.data })
    }
  }

  return {
    listProviders: catalog.listProviders, getDefaultProvider: catalog.getDefaultProvider,
    setDefaultProvider: catalog.setDefaultProvider, getDefaults: catalog.getDefaults,
    updateDefaults: catalog.updateDefaults, getProviderOptions: catalog.getProviderOptions,
    selectProjectFolder: folders.selectProjectFolder, ...conversations, ...turns.methods, ...createDraftMethods(scope, store, folders, drafts),
    ...createChatFileMethods({ scope, rooms, folders, store, openFolder: deps.openFolder, openFile: deps.openFile, revealFile: deps.revealFile }),
    exportConversation: input => scope.scoped(async lease => {
      checkFields(input, ['conversationId'])
      const { saveExport } = deps
      if (!saveExport) reject('UNSUPPORTED')
      const { conversationId } = input
      if (!validId(conversationId)) reject('CONVERSATION_NOT_FOUND')
      const key = JSON.stringify([lease.siteId, lease.userId, lease.sessionRevision, conversationId])
      return exportOnce(key, async () => {
        const opened = await rooms.open(lease, conversationId)
        if (!opened) reject('CONVERSATION_NOT_FOUND')
        const all: ChatMessageRecord[] = []
        let before: string | undefined
        do {
          const { messages, historyPagination } = await rooms.page(lease, opened, before, 200)
          all.unshift(...messages)
          before = historyPagination?.nextBeforeMessageId ?? undefined
          if (all.length > 20_000) reject('CONVERSATION_READ_FAILED', '这段对话过长，暂时无法导出。')
        } while (before)
        scope.check(lease)
        const { title, projectPath } = opened.record
        const markdown = buildConversationMarkdown(title, all, buildHistoryPathScope([projectPath], deps.homeFolder ?? os.homedir()))
        return { canceled: !await saveExport(exportFileName(title), markdown) }
      }, () => reject('BACKEND_GUARD_BLOCKED', '正在导出这段对话，请稍等。'))
    }),
    subscribe: scope.subscribe, getActiveTurnCount: turns.count, getActiveTurns: turns.list,
    getLoadedConversationState(lease, conversationId) {
      const owner = scope.getOwner()
      if (!sameOwner(owner, lease) || owner?.sessionRevision !== lease.sessionRevision) return
      const loaded = rooms.rooms.get(conversationId)
      if (!loaded) return
      const { runState, lastStopReason } = describe(lease, loaded)
      return { runState, lastStopReason }
    },
    getUnfinishedHomeTurn: turns.unfinishedHomeTurn,
    hasPendingAttachments: attachments.hasPendingAttachments,
    submitTurn: (input, origin) => turns.submitTurn(input, origin), hosted,
    getProviderHistory: () => scope.scoped(async lease => {
      const { defaultProviderId, conversations } = await store.read(lease)
      scope.check(lease)
      const newest = conversations.reduce<(typeof conversations)[number] | null>(
        (found, item) => found && found.updatedAt >= item.updatedAt ? found : item, null,
      )
      return { chosen: defaultProviderId, newest: newest?.providerId ?? null }
    }),
    async toolsChanged() {
      catalog.forget()
      await announceProviders()
    },
    async refreshProviders() {
      catalog.forgetUnanswered()
      await announceProviders()
    },
    async fillProviders() {
      const lease = scope.getLease()
      if (!lease || !catalog.lacksAccountModels()) return
      const elapsed = filledAt === null ? providerFillGapMs : Date.now() - filledAt
      // A clock that was set back counts as time gone by, or the list would stay as it is until then.
      if (elapsed >= 0 && elapsed < providerFillGapMs) return
      filledAt = Date.now()
      // Asking a tool means starting it, so ask the account first whether that is of any use yet.
      if (!await catalog.accountAnswers(lease) || !scope.isCurrent(lease)) return
      catalog.forgetUnanswered()
      await announceProviders()
    },
    holdNewTurns: turns.hold,
    quiesce,
    async accountSwitched() {
      const waiting = quiesce()
      const id = transition
      await waiting
      if (transition !== id) return
      scope.settle((next, same) => {
        turns.accountSwitched()
        catalog.forget()
        folders.clear(next)
        if (!same) {
          rooms.rooms.clear()
          attachments.clear()
        }
      })
    },
    async dispose() {
      const waiting = quiesce()
      scope.close()
      await waiting
      // Something may have been typed while the replies were being stopped.
      await drafts?.flush()
      rooms.rooms.clear()
      folders.clear()
      attachments.clear()
    },
    ...attachments.methods,
    openInNativeApp: unsupported, compactContext: unsupported,
    getVoiceInputState: unsupported, downloadVoiceModel: unsupported, cancelVoiceModelDownload: unsupported,
    openSystemMicrophoneSettings: unsupported, startVoiceInput: unsupported, stopVoiceInput: unsupported,
  }
}
