import path from 'node:path'
import { redactCommandText } from '../command-runner'
import type { ChatDomainEvent, ChatErrorCode, ChatTurnStopReason } from '../ui-bridge/core/chat-contract'
import {
  CODE_WORKBENCH_LIMITS as limits, type CodeWorkbenchChanges, type CodeWorkbenchConversationState, type CodeWorkbenchDomainEvent,
  type CodeWorkbenchDomainService, type CodeWorkbenchErrorCode, type CodeWorkbenchProviderId, type CodeWorkbenchTask,
} from '../ui-bridge/core/code-workbench-contract'
import type { UiAccountLease, UiDomainError, UiResult } from '../ui-bridge/core/common'
import type { CodeWorkbenchChat } from './chat-host'
import type { ProjectChangesReader } from './git-changes'
import {
  defaultTitle, deriveTitle, isActive, isChangeId, maxTitleLength, maxViewedChanges, projectPathKey, settleLayout, toProject, toSnapshot, toTask,
  type StoredConversation, type StoredProject, type StoredTask, type WorkbenchData, type WorkbenchOwner,
} from './model'
import { WorkbenchReadError, type CodeWorkbenchStore } from './store'

/** 跟 bootstrap/ui-domains/types.ts 的 UiAccountTicket 一样。 */
export interface WorkbenchAccount {
  readonly lease: UiAccountLease
  isCurrent(): boolean
}

export interface CodeWorkbenchServiceOptions {
  readonly chat: CodeWorkbenchChat
  readonly store: CodeWorkbenchStore
  readonly readChanges: ProjectChangesReader
  readonly homeDirectory: string
  /** 没登录、正在换账号时给 null。 */
  captureAccount(): WorkbenchAccount | null
  /** 系统的选择框，取消是 null。 */
  chooseFolder(): Promise<string | null>
  isFolder(folder: string): boolean
  openFolder(folder: string): Promise<void>
  now(): Date
  createId(): string
  /** 等一会再做，返回取消用的函数。 */
  setTimer(callback: () => void, delayMs: number): () => void
  onError(step: 'load' | 'save' | 'changes' | 'folder', error: unknown): void
}

export interface CodeWorkbenchRuntime {
  readonly service: CodeWorkbenchDomainService
  /** 登录好了、换完了、没换成：按现在是谁来，把项目读出来，跟对话服务对一遍还有哪些在做。 */
  followAccount(): Promise<void>
  quiesce(): Promise<void>
  /** 换了人：上一个人的一样都不留在内存里。 */
  forgetAccount(): void
  prepareToQuit(): Promise<void>
  dispose(): void
}

interface ChangesRead {
  readonly stop: AbortController
  readonly result: Promise<CodeWorkbenchChanges>
  /** 读到一半又有人要的，等这一次完了再读一遍，几个人一起等。 */
  next?: Promise<CodeWorkbenchChanges>
}

interface Session {
  readonly owner: WorkbenchOwner
  account: WorkbenchAccount
  data: WorkbenchData | null
  loading: Promise<WorkbenchData> | null
  readonly addingTasks: Map<string, Promise<CodeWorkbenchTask>>
  /** 对话服务已经认得的。true 是以前开的、这次接回来的。 */
  readonly opened: Map<string, boolean>
  readonly reads: Map<string, ChangesRead>
  readonly assigning: Map<string, { providerId: CodeWorkbenchProviderId; opening: Promise<StoredConversation> }>
  version: number
  savedVersion: number
  saving: Promise<void>
  choosing: boolean
}

type Reply<T> = Promise<UiResult<T, CodeWorkbenchErrorCode>>

const progressDelayMs = 400
const maxDetailLength = 120

const messages: Readonly<Record<CodeWorkbenchErrorCode, string>> = {
  PROJECT_NOT_FOUND: '未找到这个项目，请重新打开该页面。',
  PROJECT_BUSY: '项目中有正在进行的对话，请先停止。',
  CONVERSATION_NOT_FOUND: '未找到这段对话。',
  TASK_NOT_FOUND: '未找到这个任务。',
  FOLDER_MISSING: '无法使用该文件夹，可能已被移动或删除。',
  FOLDER_NOT_ALLOWED: '不能使用该文件夹，请选择其他文件夹。',
  LIMIT_REACHED: '数量已达上限，请先清理不再使用的内容。',
  TOOL_UNAVAILABLE: '该 AI 暂时无法使用。',
  OPEN_FAILED: '对话打开失败，请重试。',
  READ_FAILED: '读取失败，请重试。',
  SAVE_FAILED: '保存失败，请检查磁盘空间后重试。',
}

const stopTexts: Readonly<Record<Exclude<ChatTurnStopReason, 'user-stopped'>, string>> = {
  'network-disconnected': '网络中断',
  'tool-exited': 'AI 意外退出',
  'app-restarted': '软件已重新启动',
  'insufficient-balance': '余额不足',
  'context-full': '对话内容已满',
}

const toolCodes: ReadonlySet<ChatErrorCode> = new Set<ChatErrorCode>([
  'TOOL_NOT_INSTALLED', 'TOOL_NOT_CONFIGURED', 'PROVIDER_UNAVAILABLE', 'MODEL_UNAVAILABLE', 'PERMISSION_MODE_REQUIRED', 'UNSUPPORTED',
  'INSUFFICIENT_BALANCE',
])

function fail(code: CodeWorkbenchErrorCode, retryable = false): { readonly ok: false; readonly error: UiDomainError<CodeWorkbenchErrorCode> } {
  return { ok: false, error: { code, customerMessage: messages[code], retryable } }
}

/** 这一步不成时抛的，只在这个文件里接。 */
class Refusal extends Error {
  constructor(readonly error: UiDomainError<CodeWorkbenchErrorCode>) {
    super(error.code)
  }
}

function refuse(code: CodeWorkbenchErrorCode, retryable = false): never {
  throw new Refusal(fail(code, retryable).error)
}

function refuseFolderError(error: unknown): never {
  if (error instanceof Error && 'code' in error && (error.code === 'EACCES' || error.code === 'EPERM')) {
    throw new Refusal({ code: 'FOLDER_NOT_ALLOWED', customerMessage: '没有权限打开该文件夹，请检查权限后重试。', retryable: true })
  }
  refuse('FOLDER_MISSING', true)
}

function refuseChat(error: UiDomainError<ChatErrorCode>): never {
  const { customerMessage, retryable, actionHint } = error
  if (error.code === 'CONVERSATION_NOT_FOUND') refuse('CONVERSATION_NOT_FOUND')
  if (error.code === 'INVALID_INPUT') refuse('FOLDER_MISSING')
  throw new Refusal({
    code: toolCodes.has(error.code) ? 'TOOL_UNAVAILABLE' : 'OPEN_FAILED', customerMessage, retryable, ...(actionHint ? { actionHint } : {}),
  })
}

function clean(text: string | undefined, maximum: number): string | undefined {
  const line = text === undefined ? '' : redactCommandText(text).replace(/\s+/g, ' ').trim()
  return line === '' ? undefined : line.length > maximum ? `${line.slice(0, maximum)}…` : line
}

export function createCodeWorkbench(options: CodeWorkbenchServiceOptions): CodeWorkbenchRuntime {
  const { chat, store, homeDirectory } = options
  const listeners = new Set<(event: CodeWorkbenchDomainEvent) => void>()
  let session: Session | null = null
  let disposed = false
  let cancelProgress: (() => void) | null = null

  function now(): string {
    return options.now().toISOString()
  }

  function current(): Session | null {
    const account = disposed ? null : options.captureAccount()
    if (!account) return null
    const { siteId, userId } = account.lease
    if (session && session.owner.siteId === siteId && session.owner.userId === userId) {
      session.account = account
      return session
    }
    session = {
      owner: { siteId, userId }, account, data: null, loading: null, opened: new Map(), reads: new Map(), assigning: new Map(),
      version: 0, savedVersion: 0, saving: Promise.resolve(), choosing: false,
      addingTasks: new Map(),
    }
    return session
  }

  function isLive(target: Session): boolean {
    return !disposed && session === target && target.account.isCurrent()
  }

  function load(target: Session): Promise<WorkbenchData> {
    if (target.data) return Promise.resolve(target.data)
    target.loading ??= store.read(target.owner).then((data) => {
      target.data = data
      if (reconcile(data)) touch(target)
      return data
    }).finally(() => { target.loading = null })
    return target.loading
  }

  /** 文件里写着在做、对话服务却没有在做的，是断在半路的。反过来的补成在做。 */
  function reconcile(data: WorkbenchData): boolean {
    const running = new Set(chat.getActiveTurns().map(({ conversationId }) => conversationId))
    let changed = false
    for (const conversation of data.projects.flatMap(({ conversations }) => conversations)) {
      if (isActive(conversation) === running.has(conversation.conversationId)) continue
      if (running.has(conversation.conversationId)) settle(conversation, 'running')
      else settle(conversation, 'failed', '已中断')
      changed = true
    }
    return changed
  }

  function settle(conversation: StoredConversation, state: CodeWorkbenchConversationState, detail?: string, hasProgress?: boolean): void {
    conversation.state = state
    conversation.detail = detail
    conversation.approval = undefined
    conversation.hasProgress = hasProgress
  }

  /** 记一笔「改过了」，排队写进文件。几次连着改的，只写最后那一份。 */
  function save(target: Session): Promise<void> {
    const version = target.version += 1
    const run = target.saving.then(async () => {
      if (target.savedVersion >= version || !target.data) return
      const writing = target.version
      await store.write(target.owner, target.data)
      target.savedVersion = writing
    })
    target.saving = run.catch(() => undefined)
    return run
  }

  /** 没人等着结果的保存：没写成记一笔，下一次改动会连它一起写。 */
  function touch(target: Session): void {
    save(target).catch((error: unknown) => options.onError('save', error))
  }

  // 离开智能编程页不会取消主进程的指派。重新打开和收到其他任务的更新时，都要看见同一份等待状态。
  function workspaceSnapshot(data: WorkbenchData, target: Session) {
    const snapshot = toSnapshot(data, homeDirectory)
    if (!target.assigning.size) return snapshot
    const tasks = snapshot.tasks.map((task) => {
      const pending = target.assigning.get(task.taskId)
      return pending && !task.conversationId ? { ...task, assigningTo: pending.providerId } : task
    })
    return { ...snapshot, tasks }
  }

  function emit(target: Session): void {
    if (!target.data || !isLive(target)) return
    cancelProgress?.()
    cancelProgress = null
    const event: CodeWorkbenchDomainEvent = {
      type: 'workspace-changed', sessionRevision: target.account.lease.sessionRevision, snapshot: workspaceSnapshot(target.data, target),
    }
    for (const listener of [...listeners]) listener(event)
  }

  /** 一轮里每做一步都会来一条，攒一攒再发。 */
  function emitSoon(target: Session): void {
    cancelProgress ??= options.setTimer(() => {
      cancelProgress = null
      emit(target)
    }, progressDelayMs)
  }

  function findProject(data: WorkbenchData, projectId: string): StoredProject {
    return data.projects.find((project) => project.projectId === projectId && !project.removed) ?? refuse('PROJECT_NOT_FOUND')
  }

  function findTask(data: WorkbenchData, taskId: string): StoredTask {
    return data.tasks.find((task) => task.taskId === taskId) ?? refuse('TASK_NOT_FOUND')
  }

  /** 客户看不见的不能占着名额：满了就让最久没用过的那个已移除的项目真的离开。 */
  function makeRoom(data: WorkbenchData, isFull: () => boolean): void {
    while (isFull()) {
      const [oldest] = data.projects.filter(({ removed }) => removed).sort((left, right) => left.lastUsedAt.localeCompare(right.lastUsedAt))
      if (!oldest) return
      data.projects.splice(data.projects.indexOf(oldest), 1)
      data.tasks = data.tasks.filter((task) => task.projectId !== oldest.projectId)
    }
  }

  function isListFull(data: WorkbenchData): boolean {
    return data.projects.filter(({ removed }) => !removed).length >= limits.maxProjects
  }

  /** 先把项目读出来再做事；做到一半换了人，结果由公用部分丢掉。 */
  async function using<T>(work: (data: WorkbenchData, target: Session) => T | Promise<T>): Reply<T> {
    const target = current()
    if (!target) return fail('READ_FAILED', true)
    let data: WorkbenchData
    try {
      data = await load(target)
    } catch (error) {
      options.onError('load', error)
      if (error instanceof WorkbenchReadError) {
        const customerMessage = error.code === 'NEWER_VERSION'
          ? '项目列表由更新的版本保存，请更新星芒后再打开。'
          : '项目列表已损坏，找不到可用的备份。原文件已保留，请联系客服协助恢复。'
        return { ok: false, error: { code: 'READ_FAILED', customerMessage, retryable: false } }
      }
      return fail('READ_FAILED', true)
    }
    try {
      return { ok: true, data: await work(data, target) }
    } catch (error) {
      if (error instanceof Refusal) return { ok: false, error: error.error }
      throw error
    }
  }

  /** 改了就存，存不下就改回去：不能让客户以为记住了。 */
  async function commit(target: Session, undo: () => void): Promise<void> {
    try {
      await save(target)
    } catch (error) {
      undo()
      options.onError('save', error)
      refuse('SAVE_FAILED', true)
    }
    emit(target)
  }

  async function startConversation(target: Session, project: StoredProject, providerId: CodeWorkbenchProviderId, task?: StoredTask): Promise<StoredConversation> {
    const title = task ? deriveTitle(task.title) ?? undefined : undefined
    // 对话服务不替客户定权限：客户在首页定过的用那一个，没定过的用这个工具最稳妥的一档，开出来以后格子里能改。
    const options = await chat.getProviderOptions({ providerId })
    if (!options.ok) refuseChat(options.error)
    if (!isLive(target)) refuse('OPEN_FAILED', true)
    const { selectedPermissionMode, permissionSupport } = options.data
    const permissionMode = selectedPermissionMode ?? (permissionSupport.supported ? permissionSupport.defaultMode : undefined)
    const create = async (name?: string) => {
      const folder = await chat.hosted.grantFolder(project.path)
      if (!isLive(target)) refuse('OPEN_FAILED', true)
      if (!folder.ok) refuseChat(folder.error)
      const input = { providerId, permissionMode, projectFolderId: folder.data.folderId }
      return chat.createConversation(name === undefined ? input : { ...input, title: name })
    }
    let created = await create(title)
    // 对话服务对名字查得更细，名字不合适不该让对话开不了。新开一段不花钱，许可要重新拿。
    if (!created.ok && created.error.code === 'INVALID_INPUT' && title !== undefined && isLive(target)) created = await create()
    if (!created.ok) refuseChat(created.error)
    const { conversationId } = created.data
    const time = now()
    const conversation: StoredConversation = {
      conversationId, providerId, title: title ?? defaultTitle, untitled: title === undefined, state: 'idle', createdAt: time, updatedAt: time,
    }
    if (project.conversations.length >= limits.maxConversationsPerProject) dropOldest(project)
    project.conversations.push(conversation)
    project.lastUsedAt = time
    target.opened.set(conversationId, false)
    // 对话和任务一起保存、通知，不能让界面先看到一段没有任务的对话，也不能改掉等待期间勾上的完成状态。
    if (task) Object.assign(task, { providerId, conversationId, updatedAt: time })
    // 对话已经开好了，写不进文件也照样能用，下一次改动会再写。
    touch(target)
    emit(target)
    return conversation
  }

  /** 太多时让最久没动过、又没摆在外面的那段离开列表。对话本身不删，历史里还在。 */
  function dropOldest(project: StoredProject): void {
    const shown = new Set(project.layout?.windowIds)
    const [oldest] = project.conversations.filter((conversation) => !isActive(conversation) && !shown.has(conversation.conversationId))
      .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt))
    if (!oldest) refuse('LIMIT_REACHED')
    project.conversations.splice(project.conversations.indexOf(oldest), 1)
  }

  /** 对话本身已经没有了，这里也不能再列着。指派给它的任务回到待处理。 */
  function forgetConversation(target: Session, project: StoredProject, conversationId: string): void {
    project.conversations = project.conversations.filter((conversation) => conversation.conversationId !== conversationId)
    if (project.layout) project.layout = settleLayout(project.layout, new Set(project.conversations.map((conversation) => conversation.conversationId)))
    for (const task of target.data?.tasks ?? []) {
      if (task.conversationId !== conversationId) continue
      delete task.conversationId
      if (!task.done) delete task.providerId
    }
    target.opened.delete(conversationId)
  }

  function onChatEvent(event: ChatDomainEvent): void {
    if (event.type === 'message-delta' || event.type === 'reasoning-delta') return
    const eventId = 'conversationId' in event ? event.conversationId : event.type === 'conversation-updated' ? event.conversation.conversationId : undefined
    const target = session
    if (eventId === undefined || !target?.data || !isLive(target)) return
    for (const project of target.data.projects) {
      const conversation = project.conversations.find(({ conversationId }) => conversationId === eventId)
      if (conversation) return applyChatEvent(target, project, conversation, event)
    }
  }

  function applyChatEvent(target: Session, project: StoredProject, conversation: StoredConversation, event: ChatDomainEvent): void {
    switch (event.type) {
      case 'turn-started': {
        settle(conversation, 'running')
        const title = conversation.untitled && event.message.role === 'user' ? deriveTitle(event.message.content) : null
        if (title) {
          conversation.title = title
          conversation.untitled = false
        }
        conversation.updatedAt = project.lastUsedAt = now()
        break
      }
      case 'tool-activity':
        if (conversation.state !== 'running') return
        conversation.detail = clean(event.message.activity?.label, maxDetailLength) ?? conversation.detail
        return emitSoon(target)
      case 'conversation-updated': {
        // 对话的名字以对话服务为准：客户在首页改过的，这里跟着改。
        const { title } = event.conversation
        if (title === defaultTitle || title === conversation.title || title.length > maxTitleLength) return
        conversation.title = title
        conversation.untitled = false
        touch(target)
        return emit(target)
      }
      case 'conversation-removed':
        forgetConversation(target, project, conversation.conversationId)
        touch(target)
        return emit(target)
      case 'interactive-request-opened': {
        const { request } = event
        settle(conversation, request.kind === 'permission' ? 'awaiting-approval' : 'awaiting-answer')
        if (request.kind === 'permission') conversation.approval = { requestId: request.requestId, runsCommand: request.approval.kind === 'command' }
        return emit(target)
      }
      case 'interactive-request-resolved':
        if (!isActive(conversation)) return
        settle(conversation, 'running')
        return emit(target)
      case 'turn-completed':
        settle(conversation, 'done')
        break
      case 'turn-stopped': {
        const progress = event.sendUnconfirmed ? undefined : event.hasProgress
        if (event.reason === undefined) settle(conversation, 'stopped')
        else if (event.reason === 'user-stopped') settle(conversation, 'stopped', undefined, progress)
        else settle(conversation, 'failed', stopTexts[event.reason], progress)
        break
      }
      case 'turn-failed': {
        // 失败事件仍会报网络中断。未确认时不存进度，重开后也只允许从列表查看。
        const unconfirmed = event.sendUnconfirmed || event.error.code === 'SEND_UNCONFIRMED'
        settle(conversation, 'failed', clean(event.error.customerMessage, maxDetailLength), unconfirmed ? undefined : event.hasProgress)
        break
      }
      default:
        return
    }
    conversation.updatedAt = now()
    touch(target)
    emit(target)
  }

  function readChanges(target: Session, project: StoredProject): Promise<CodeWorkbenchChanges> {
    const known = target.reads.get(project.projectId)
    if (known) {
      // 正在读的那一次可能已经翻过刚改的文件了，拿它当结果会漏。
      const again = () => isLive(target) && !project.removed ? readChanges(target, project) : refuse('READ_FAILED', true)
      return known.next ??= known.result.then(again, again)
    }
    const stop = new AbortController()
    const result = options.readChanges(project.path, stop.signal).then((changes): CodeWorkbenchChanges => {
      if (changes.status === 'unsupported') return changes
      const viewed = new Set(project.viewedChangeIds)
      return { ...changes, files: changes.files.map((file) => ({ ...file, viewed: viewed.has(file.changeId) })) }
    }).finally(() => target.reads.delete(project.projectId))
    target.reads.set(project.projectId, { stop, result })
    return result
  }

  function stopReads(target: Session): void {
    for (const { stop } of target.reads.values()) stop.abort()
  }

  function requireFolder(folder: string, adding = false): void {
    let available: boolean
    try {
      available = options.isFolder(folder)
    } catch (error) {
      options.onError('folder', error)
      refuseFolderError(error)
    }
    if (!available) refuse(adding ? 'FOLDER_NOT_ALLOWED' : 'FOLDER_MISSING')
  }

  const service: CodeWorkbenchDomainService = {
    getWorkspace: () => using(workspaceSnapshot),

    addProject: () => using(async (data, target) => {
      // 选择框还开着时又点了一次。
      if (target.choosing) return { canceled: true, project: null }
      target.choosing = true
      try {
        const chosen = await options.chooseFolder()
        if (chosen === null || !isLive(target)) return { canceled: true, project: null }
        const folder = path.resolve(chosen)
        requireFolder(folder, true)
        const key = projectPathKey(folder)
        const known = data.projects.find((project) => projectPathKey(project.path) === key)
        if (known) {
          known.lastUsedAt = now()
          known.removed = undefined
          touch(target)
          emit(target)
          return { canceled: false, project: toProject(known, homeDirectory) }
        }
        if (isListFull(data)) refuse('LIMIT_REACHED')
        // 哪些文件夹能交给 AI 由对话服务定（整个磁盘、联接都不行）。先问一次，免得加进来才发现用不了。
        const granted = await chat.hosted.grantFolder(folder)
        if (!isLive(target)) return { canceled: true, project: null }
        if (!granted.ok) refuse('FOLDER_NOT_ALLOWED')
        const project: StoredProject = {
          projectId: options.createId(), path: folder, lastUsedAt: now(), conversations: [], layout: null, viewedChangeIds: [],
        }
        makeRoom(data, () => data.projects.length >= limits.maxProjects)
        data.projects.push(project)
        await commit(target, () => { data.projects.splice(data.projects.indexOf(project), 1) })
        return { canceled: false, project: toProject(project, homeDirectory) }
      } finally {
        target.choosing = false
      }
    }),

    removeProject: ({ projectId }) => using(async (data, target) => {
      const project = findProject(data, projectId)
      if (project.conversations.some(isActive)) refuse('PROJECT_BUSY')
      project.removed = true
      target.reads.get(projectId)?.stop.abort()
      await commit(target, () => { project.removed = undefined })
      return { removed: true }
    }),

    restoreProject: ({ projectId }) => using(async (data, target) => {
      const project = data.projects.find((candidate) => candidate.projectId === projectId) ?? refuse('PROJECT_NOT_FOUND')
      if (!project.removed) return { restored: true }
      // 移除以后又加了别的，列得下才放回来。
      if (isListFull(data)) refuse('LIMIT_REACHED')
      project.removed = undefined
      await commit(target, () => { project.removed = true })
      return { restored: true }
    }),

    createConversation: ({ projectId, providerId }) => using(async (data, target) => {
      const { conversationId } = await startConversation(target, findProject(data, projectId), providerId)
      return { conversationId }
    }),

    openConversation: ({ projectId, conversationId }) => using(async (data, target) => {
      const project = findProject(data, projectId)
      if (!project.conversations.some((conversation) => conversation.conversationId === conversationId)) refuse('CONVERSATION_NOT_FOUND')
      const known = target.opened.get(conversationId)
      if (known !== undefined) return { resumed: known }
      const restored = await chat.hosted.restore(conversationId, project.path)
      if (!restored.ok) {
        // 没打开软件这一页的时候删掉的。
        if (restored.error.code === 'CONVERSATION_NOT_FOUND' && isLive(target)) {
          forgetConversation(target, project, conversationId)
          touch(target)
          emit(target)
        }
        refuseChat(restored.error)
      }
      target.opened.set(conversationId, true)
      return { resumed: true }
    }),

    saveLayout: ({ projectId, layout }) => using(async (data, target) => {
      const project = findProject(data, projectId)
      project.layout = settleLayout(layout, new Set(project.conversations.map(({ conversationId }) => conversationId)))
      // 屏幕上已经是新的摆法了，存不下也不挪回去。
      await save(target).catch((error: unknown) => {
        options.onError('save', error)
        refuse('SAVE_FAILED', true)
      })
      return { saved: true }
    }),

    openFolder: ({ projectId }) => using(async (data) => {
      const project = findProject(data, projectId)
      // 交给系统打开的一定要是文件夹：同一个位置换成了程序，打开就等于运行它。
      requireFolder(project.path)
      try {
        await options.openFolder(project.path)
      } catch (error) {
        options.onError('folder', error)
        refuseFolderError(error)
      }
      return { opened: true }
    }),

    listChanges: ({ projectId }) => using(async (data, target) => {
      const project = findProject(data, projectId)
      requireFolder(project.path)
      try {
        return await readChanges(target, project)
      } catch (error) {
        // 换人、移除项目时是我们自己叫停的。
        if (isLive(target) && !project.removed) options.onError('changes', error)
        return refuse('READ_FAILED', true)
      }
    }),

    setChangeViewed: ({ projectId, changeId, viewed }) => using((data, target) => {
      const project = findProject(data, projectId)
      if (!isChangeId(changeId)) refuse('SAVE_FAILED')
      const others = project.viewedChangeIds.filter((id) => id !== changeId)
      project.viewedChangeIds = viewed ? [...others, changeId].slice(-maxViewedChanges) : others
      touch(target)
      return { viewed }
    }),

    addTask: ({ projectId, title }) => using((data, target) => {
      findProject(data, projectId)
      // 只合并同一项目里还没存完的同名任务。存完后客户仍能再加一条。
      const key = JSON.stringify([projectId, title])
      const pending = target.addingTasks.get(key)
      if (pending) return pending
      makeRoom(data, () => data.tasks.length >= limits.maxTasks)
      if (data.tasks.length >= limits.maxTasks) refuse('LIMIT_REACHED')
      const task: StoredTask = { taskId: options.createId(), projectId, title, done: false, updatedAt: now() }
      data.tasks.unshift(task)
      const saving = commit(target, () => { data.tasks.splice(data.tasks.indexOf(task), 1) })
        .then(() => toTask(task))
        .finally(() => target.addingTasks.delete(key))
      target.addingTasks.set(key, saving)
      return saving
    }),

    setTaskDone: ({ taskId, done }) => using(async (data, target) => {
      const task = findTask(data, taskId)
      const before = { done: task.done, updatedAt: task.updatedAt }
      Object.assign(task, { done, updatedAt: now() })
      await commit(target, () => Object.assign(task, before))
      return toTask(task)
    }),

    assignTask: ({ taskId, providerId }) => using(async (data, target) => {
      const task = findTask(data, taskId)
      const { projectId } = task
      const project = findProject(data, projectId)
      // 迟到的指派不能再开一段，也不能把旧对话当成新开的交给界面填草稿。
      if (task.done || task.conversationId !== undefined) {
        const customerMessage = task.done ? '该任务已完成。' : '该任务已指派，请查看已有对话。'
        throw new Refusal({ code: 'OPEN_FAILED', customerMessage, retryable: false })
      }
      let pending = target.assigning.get(taskId)
      if (pending && pending.providerId !== providerId) {
        throw new Refusal({ code: 'OPEN_FAILED', customerMessage: '该任务正在指派给其他工具，请等待指派结果。', retryable: false })
      }
      if (!pending) {
        const opening = startConversation(target, project, providerId, task).finally(() => {
          target.assigning.delete(taskId)
          // 成功时对话和任务已经一起通知过了。失败也要让重新进入的页面恢复选择。
          if (!task.conversationId) emit(target)
        })
        pending = { providerId, opening }
        target.assigning.set(taskId, pending)
        emit(target)
      }
      const { conversationId } = await pending.opening
      return { projectId, conversationId }
    }),

    subscribe(listener) {
      if (!disposed) listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }

  const unsubscribeChat = chat.subscribe(onChatEvent)

  async function finishSaving(): Promise<void> {
    const target = session
    if (!target) return
    // 上一次没写成的，趁停下来再写一次。
    if (target.data && target.savedVersion < target.version) await save(target).catch((error: unknown) => options.onError('save', error))
    await target.saving
  }

  return {
    service,
    async followAccount() {
      const target = current()
      if (!target) return
      try {
        // 已经读出来的也再对一遍：换登录时对话服务会把在做的都停掉，那时它不发事件。
        const known = target.data !== null
        const data = await load(target)
        if (!isLive(target)) return
        if (known && reconcile(data)) touch(target)
        emit(target)
      } catch (error) {
        options.onError('load', error)
      }
    },
    async quiesce() {
      cancelProgress?.()
      cancelProgress = null
      if (session) stopReads(session)
      await finishSaving()
    },
    forgetAccount() {
      if (session) stopReads(session)
      session = null
    },
    prepareToQuit: finishSaving,
    dispose() {
      if (disposed) return
      disposed = true
      unsubscribeChat()
      cancelProgress?.()
      cancelProgress = null
      if (session) stopReads(session)
      session = null
      listeners.clear()
    },
  }
}
