import { createRoot } from 'react-dom/client'
// 跟正式入口一样放在最前面：各页面的样式要盖得住它。
import '../styles/index.css'
import type { AgentsDomainEvent, AgentToolId, AgentToolStatus } from '../../core/agents-contract'
import { CODE_WORKBENCH_LIMITS, type CodeWorkbenchConversation, type CodeWorkbenchDomainEvent, type CodeWorkbenchProject, type CodeWorkbenchTask } from '../../core/code-workbench-contract'
import type { ChatConversationDetail, ChatDomainEvent, ChatInteractiveRequest } from '../../core/index'
import { createFakeBridge, createFakeCatalog, createFakeConversation, createFakeMessage, createFakeProvider } from '../host/fake-bridge'
import { HostApp } from '../host/HostApp'
import type { UiWindowActivity, XingmangUiBridgeApi } from '../host/bridge'
import type { CodingApi } from '../host/code/code-session'
import { blankSnapshot } from '../host/pages/agents-view'

// 用真的 HostApp 和智能编程页，主程序那一边是假的：项目和窗口怎么摆记在 sessionStorage 里，
// 刷新网页就当作关掉软件再打开——项目还在，正在做的断了，对话内容给不出来。
type SavedProject = Omit<CodeWorkbenchProject, 'conversations'> & { conversations: readonly CodeWorkbenchConversation[] }

interface Saved {
  projects: SavedProject[]
  tasks: CodeWorkbenchTask[]
  next: number
}

declare global {
  interface Window {
    codeHost: {
      activity: UiWindowActivity[]
      /** 发出去的每一句。 */
      sent: Array<{ readonly conversationId: string; readonly text: string }>
      restored: string[]
      folders: string[]
      /** 答过的每一条批准。 */
      answers: Array<{ readonly requestId: string; readonly decision: string }>
      removed: string[]
      installs: AgentToolId[]
      finishInstall(success: boolean): void
      /** 别处点的安装，或者轮到了。 */
      reportInstall(status: AgentToolStatus): void
      /** 打开以后，存不进东西。 */
      failSaves: boolean
      failAssignment: boolean
      /** quiet：主程序那边已经换了一条，界面还没收到。 */
      ask(conversationId: string, requestId?: string, quiet?: boolean): void
      release(): void
      holdNextRead: boolean
      releaseRead?(): void
      finish(conversationId: string, text?: string): void
      setChanges(names: readonly string[]): void
    }
  }
}

const key = 'code-host-preview'
const time = new Date().toISOString()
const saved: Saved = JSON.parse(sessionStorage.getItem(key) ?? 'null') ?? { projects: [], tasks: [], next: 1 }
for (const project of saved.projects) {
  project.conversations = project.conversations.map((entry) => ['running', 'awaiting-approval'].includes(entry.state) ? { ...entry, state: 'failed', detail: '已中断', approval: undefined } : entry)
}
const details = new Map<string, ChatConversationDetail>()
const known = new Set<string>()
const codeListeners = new Set<(event: CodeWorkbenchDomainEvent) => void>()
const assigning = new Map<string, CodeWorkbenchConversation['providerId']>()
const taskOrder = saved.tasks.map(({ taskId }) => taskId)
const removedTasks = new Map<string, CodeWorkbenchTask[]>()
let changed: readonly string[] = ['src/首页.tsx', 'README.md']
const viewed = new Set<string>()
/** 移除的只是不再列出来。 */
const hidden = new Map<string, SavedProject>()
/** 批准过、已经动过手的那几轮。 */
const worked = new Set<string>()
let release: () => void = () => undefined
/** Claude Code 装着但开不了。 */
const claudeDown = new URLSearchParams(location.search).has('claude-down')
const slowRead = new URLSearchParams(location.search).has('slow')
const slowAssign = new URLSearchParams(location.search).has('slow-assign')
const released = slowRead || slowAssign ? new Promise<void>((resolve) => { release = resolve }) : Promise.resolve()

function ok<T>(data: T) {
  return { ok: true, data } as const
}

function refused(code: 'SAVE_FAILED' | 'PROJECT_NOT_FOUND' | 'OPEN_FAILED' | 'LIMIT_REACHED' | 'TASK_NOT_FOUND', customerMessage: string) {
  return { ok: false, error: { code, customerMessage, retryable: true } } as const
}

function missing() {
  return { ok: false, error: { code: 'CONVERSATION_NOT_FOUND', customerMessage: '未找到这段对话。', retryable: false } } as const
}

function currentTasks() {
  return saved.tasks.map((task) => {
    const assigningTo = assigning.get(task.taskId)
    return assigningTo ? { ...task, assigningTo } : task
  })
}

function commit() {
  sessionStorage.setItem(key, JSON.stringify(saved))
  const snapshot = structuredClone({ projects: [...saved.projects].sort((first, second) => second.lastUsedAt.localeCompare(first.lastUsedAt)), tasks: currentTasks() })
  for (const listener of codeListeners) listener({ type: 'workspace-changed', sessionRevision: 1, snapshot })
}

function patch(conversationId: string, change: Partial<CodeWorkbenchConversation>) {
  for (const project of saved.projects) {
    project.conversations = project.conversations.map((entry) => entry.conversationId === conversationId ? { ...entry, ...change, updatedAt: new Date().toISOString() } : entry)
  }
  commit()
}

function create(projectId: string, providerId: CodeWorkbenchConversation['providerId'], title = '新对话'): string {
  const conversationId = `chat-${saved.next}`
  saved.next += 1
  const project = saved.projects.find((candidate) => candidate.projectId === projectId)
  if (!project) throw new Error('no project')
  project.conversations = [...project.conversations, { conversationId, providerId, title, state: 'idle', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }]
  known.add(conversationId)
  details.set(conversationId, createFakeConversation(conversationId, { providerId, title, projectFolder: { folderId: projectId, displayName: project.name, isDefaultWorkspace: false } }))
  commit()
  return conversationId
}

const installListeners = new Set<(event: AgentsDomainEvent) => void>()
let deepseek: AgentToolStatus = { kind: 'not-installed' }

function toolSnapshot() {
  const blank = blankSnapshot('checking')
  return { ...blank, tools: blank.tools.map((tool) => tool.id === 'deepseek' ? { ...tool, status: deepseek } : tool) }
}

function reportInstall(status: AgentToolStatus) {
  deepseek = status
  for (const listener of installListeners) listener({ type: 'snapshot-changed', sessionRevision: 1, snapshot: toolSnapshot() })
}

const agents = {
  getSnapshot: async () => ok(toolSnapshot()),
  install: async ({ toolIds }: { toolIds: readonly AgentToolId[] }) => {
    window.codeHost.installs.push(...toolIds)
    reportInstall({ kind: 'running', task: 'install', step: 'install', cancellable: true, percent: null })
    return ok({ accepted: true })
  },
  subscribe(listener: (event: AgentsDomainEvent) => void) {
    installListeners.add(listener)
    return () => { installListeners.delete(listener) }
  },
}

const fake = createFakeBridge({
  window: {
    reportReady: async (activity) => {
      window.codeHost.activity.push(activity)
      return ok({ recorded: true as const })
    },
  },
  chat: {
    listProviders: async () => ok(createFakeCatalog([createFakeProvider('codex'), createFakeProvider('claude', claudeDown ? { availability: 'not-configured' } : {}), createFakeProvider('dsh', { displayName: 'DeepSeek Harness', availability: deepseek.kind === 'installed' ? 'ready' : 'not-installed' })])),
    listConversations: async () => ok({ items: [], nextCursor: null, hasMore: false }),
    listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 200_000, drafts: [] }),
    saveDraft: async () => ok({ kept: true }),
    getConversation: async ({ conversationId }) => {
      const detail = known.has(conversationId) ? details.get(conversationId) : undefined
      if (window.codeHost.holdNextRead) {
        window.codeHost.holdNextRead = false
        await new Promise<void>((resolve) => { window.codeHost.releaseRead = resolve })
        delete window.codeHost.releaseRead
      }
      return detail ? ok(structuredClone(detail)) : missing()
    },
    sendMessage: async ({ conversationId, text, clientRequestId }) => {
      const detail = details.get(conversationId)
      if (!detail) return missing()
      const turnId = `turn-${window.codeHost.sent.push({ conversationId, text })}`
      const message = createFakeMessage(`${turnId}-user`, turnId, 'user', text)
      details.set(conversationId, { ...detail, runState: 'running', activeTurnId: turnId, lastStopReason: null, lastStopHasProgress: false, messages: [...detail.messages, message] })
      emitChat({ type: 'turn-started', sessionRevision: 1, conversationId, turnId, message })
      patch(conversationId, { state: 'running', hasProgress: undefined, title: text.slice(0, 40) })
      return ok({ accepted: true as const, clientRequestId, turnId, userMessageId: message.messageId }) as never
    },
    stopTurn: async ({ conversationId }) => {
      const detail = details.get(conversationId)
      if (!detail?.activeTurnId) return missing()
      const turnId = detail.activeTurnId
      const hasProgress = worked.has(turnId)
      details.set(conversationId, { ...detail, runState: 'idle', activeTurnId: null, lastStopReason: 'user-stopped', lastStopHasProgress: hasProgress })
      emitChat({ type: 'turn-stopped', sessionRevision: 1, conversationId, turnId, reason: 'user-stopped', hasProgress })
      patch(conversationId, { state: 'stopped', detail: undefined, approval: undefined, hasProgress })
      return ok({ stoppedTurnId: turnId }) as never
    },
    respondInteractiveRequest: async (input) => {
      const { conversationId, requestId } = input
      const decision = input.kind === 'permission' ? input.decision : ''
      window.codeHost.answers.push({ requestId, decision })
      const detail = details.get(conversationId)
      if (detail?.pendingRequest?.requestId !== requestId) return { ok: false, error: { code: 'INTERACTIVE_REQUEST_EXPIRED', customerMessage: '这次确认已过期', retryable: false } } as const
      if (decision === 'allow-once' && detail.activeTurnId) worked.add(detail.activeTurnId)
      details.set(conversationId, { ...detail, runState: 'running', pendingRequest: null })
      emitChat({ type: 'interactive-request-resolved', sessionRevision: 1, conversationId, requestId })
      patch(conversationId, { state: 'running', approval: undefined })
      return ok({ accepted: true }) as never
    },
  },
})

function emitChat(event: ChatDomainEvent) {
  fake.emit.chat(event)
}

const coding: CodingApi = {
  getWorkspace: async () => {
    if (slowRead) await released
    return ok(structuredClone({ projects: saved.projects, tasks: currentTasks() }))
  },
  addProject: async () => {
    const name = ['小店官网', '订单表格'][saved.projects.length] ?? `项目 ${saved.projects.length + 1}`
    const project: CodeWorkbenchProject = { projectId: `project-${saved.projects.length + 1}`, name, folderLabel: `文档\\${name}`, conversations: [], layout: null, lastUsedAt: new Date().toISOString() }
    saved.projects.push(project)
    commit()
    return ok({ canceled: false, project })
  },
  removeProject: async ({ projectId }) => {
    const project = saved.projects.find((candidate) => candidate.projectId === projectId)
    if (!project) return refused('PROJECT_NOT_FOUND', '未找到这个项目')
    hidden.set(projectId, project)
    window.codeHost.removed.push(projectId)
    saved.projects = saved.projects.filter((candidate) => candidate !== project)
    commit()
    return ok({ removed: true })
  },
  restoreProject: async ({ projectId }) => {
    const project = hidden.get(projectId)
    if (!project) return refused('PROJECT_NOT_FOUND', '未找到这个项目')
    hidden.delete(projectId)
    saved.projects.push(project)
    commit()
    return ok({ restored: true })
  },
  createConversation: async ({ projectId, providerId }) => ok({ conversationId: create(projectId, providerId) }),
  openConversation: async ({ conversationId }) => {
    if (known.has(conversationId)) return ok({ resumed: window.codeHost.restored.includes(conversationId) })
    const project = saved.projects.find(({ conversations }) => conversations.some((entry) => entry.conversationId === conversationId))
    const entry = project?.conversations.find((candidate) => candidate.conversationId === conversationId)
    if (!project || !entry) return missing()
    known.add(conversationId)
    window.codeHost.restored.push(conversationId)
    details.set(conversationId, createFakeConversation(conversationId, { providerId: entry.providerId, title: entry.title, projectFolder: { folderId: project.projectId, displayName: project.name, isDefaultWorkspace: false } }))
    return ok({ resumed: true })
  },
  saveLayout: async ({ projectId, layout }) => {
    saved.projects = saved.projects.map((project) => project.projectId === projectId ? { ...project, layout } : project)
    sessionStorage.setItem(key, JSON.stringify(saved))
    return ok({ saved: true })
  },
  openFolder: async ({ projectId }) => {
    window.codeHost.folders.push(projectId)
    return ok({ opened: true })
  },
  listChanges: async () => ok({
    status: 'ready', truncated: false,
    files: changed.map((name) => ({ changeId: name, name, kind: 'modified' as const, added: 1, removed: 1, viewed: viewed.has(name), lines: [{ kind: 'removed' as const, number: 1, text: '旧的一行' }, { kind: 'added' as const, number: 1, text: '新的一行' }] })),
  }),
  setChangeViewed: async ({ changeId, viewed: value }) => {
    if (value) viewed.add(changeId)
    else viewed.delete(changeId)
    return ok({ viewed: value })
  },
  addTask: async ({ projectId, title }) => {
    if (window.codeHost.failSaves) return refused('SAVE_FAILED', '保存失败，请重试')
    const task: CodeWorkbenchTask = { taskId: crypto.randomUUID(), projectId, title, state: 'todo', updatedAt: time }
    taskOrder.unshift(task.taskId)
    saved.tasks = [task, ...saved.tasks]
    commit()
    return ok(task)
  },
  setTaskDone: async ({ taskId, done }) => {
    saved.tasks = saved.tasks.map((task) => task.taskId === taskId ? { ...task, state: done ? 'done' : task.conversationId ? 'running' : 'todo' } : task)
    commit()
    return ok(saved.tasks.find((task) => task.taskId === taskId)!)
  },
  removeTasks: async (input) => {
    if (window.codeHost.failSaves) return refused('SAVE_FAILED', '删除失败，请重试')
    const projects = new Set(saved.projects.map(({ projectId }) => projectId))
    const removed = saved.tasks.filter((task) => projects.has(task.projectId) && (
      'taskId' in input ? task.taskId === input.taskId : task.state === 'done'
    ))
    if (!removed.length || removed.some(({ taskId }) => assigning.has(taskId))) return refused('SAVE_FAILED', '暂时无法删除任务')
    const undoId = crypto.randomUUID()
    removedTasks.set(undoId, removed)
    saved.tasks = saved.tasks.filter((task) => !removed.includes(task))
    commit()
    return ok({ removed: removed.length, undoId })
  },
  restoreTasks: async ({ undoId }) => {
    const tasks = removedTasks.get(undoId)
    if (!tasks) return refused('TASK_NOT_FOUND', '未找到这个任务。')
    if (saved.tasks.length + tasks.length > CODE_WORKBENCH_LIMITS.maxTasks) return refused('LIMIT_REACHED', '数量已达上限，请先清理不再使用的内容。')
    const listed = new Set(saved.projects.map(({ projectId }) => projectId))
    if (tasks.some((task) => !listed.has(task.projectId))) return refused('PROJECT_NOT_FOUND', '未找到这个项目，请重新打开该页面。')
    if (window.codeHost.failSaves) return refused('SAVE_FAILED', '任务恢复失败')
    removedTasks.delete(undoId)
    saved.tasks = [...saved.tasks, ...tasks].sort((a, b) => taskOrder.indexOf(a.taskId) - taskOrder.indexOf(b.taskId))
    commit()
    return ok({ restored: tasks.length })
  },
  assignTask: async ({ taskId, providerId }) => {
    if (slowAssign) {
      assigning.set(taskId, providerId)
      commit()
      await released
      if (window.codeHost.failAssignment) {
        window.codeHost.failAssignment = false
        assigning.delete(taskId)
        commit()
        return refused('OPEN_FAILED', '对话打开失败，请重试。')
      }
    }
    const task = saved.tasks.find((candidate) => candidate.taskId === taskId)!
    const conversationId = create(task.projectId, providerId, task.title)
    assigning.delete(taskId)
    saved.tasks = saved.tasks.map((candidate) => candidate === task ? { ...task, state: task.state === 'done' ? 'done' : 'running', providerId, conversationId } : candidate)
    commit()
    return ok({ projectId: task.projectId, conversationId })
  },
  subscribe(listener) {
    codeListeners.add(listener)
    return () => { codeListeners.delete(listener) }
  },
}

window.codeHost = {
  activity: [],
  sent: [],
  restored: [],
  folders: [],
  answers: [],
  removed: [],
  installs: [],
  reportInstall,
  finishInstall(success) {
    reportInstall(success
      ? { kind: 'installed', version: '1', updateVersion: null }
      : { kind: 'failed', task: 'install', shortLabel: '安装失败', title: '安装失败', detail: '请检查网络' })
  },
  failSaves: false,
  failAssignment: false,
  holdNextRead: false,
  release: () => release(),
  ask(conversationId, requestId = 'request-1', quiet = false) {
    const detail = details.get(conversationId)
    if (!detail?.activeTurnId) return
    const request = {
      kind: 'permission', requestId, conversationId, turnId: detail.activeTurnId, sessionRevision: 1, toolName: 'shell', allowAlwaysSupported: false, createdAt: time,
      approval: { kind: 'command', command: 'npm install', files: [], folderName: '小店官网', trashDisposition: 'unknown', queuePosition: 1, queueTotal: 1, showCommandReasons: [], complete: true },
    } as ChatInteractiveRequest
    details.set(conversationId, { ...detail, pendingRequest: request })
    if (quiet) return
    emitChat({ type: 'interactive-request-opened', sessionRevision: 1, conversationId, request })
    patch(conversationId, { state: 'awaiting-approval', approval: { requestId, runsCommand: true } })
  },
  finish(conversationId, text = '做好了') {
    const detail = details.get(conversationId)
    if (!detail?.activeTurnId) return
    const turnId = detail.activeTurnId
    const message = createFakeMessage(`${turnId}-answer`, turnId, 'assistant', text)
    details.set(conversationId, { ...detail, runState: 'idle', activeTurnId: null, messages: [...detail.messages, message] })
    emitChat({ type: 'turn-completed', sessionRevision: 1, conversationId, turnId, message, contextUsage: { status: 'unknown', reason: 'before-first-reply' } })
    patch(conversationId, { state: 'done', detail: undefined })
  },
  setChanges(names) { changed = names },
}

const bridge = {
  ...fake.bridge,
  domains: { list: async () => ok({ ready: ['coding', 'agents'], failed: [] }), forSession: () => ({ coding, agents }) },
} as unknown as XingmangUiBridgeApi

createRoot(document.getElementById('root')!).render(<HostApp bridge={bridge} />)
