import { createRoot } from 'react-dom/client'
// 跟正式入口一样放在最前面：各页面的样式要盖得住它。
import '../styles/index.css'
import type { CodeWorkbenchConversation, CodeWorkbenchDomainEvent, CodeWorkbenchProject, CodeWorkbenchTask } from '../../core/code-workbench-contract'
import type { ChatConversationDetail, ChatDomainEvent, ChatInteractiveRequest } from '../../core/index'
import { createFakeBridge, createFakeCatalog, createFakeConversation, createFakeMessage, createFakeProvider } from '../host/fake-bridge'
import { HostApp } from '../host/HostApp'
import type { XingmangUiBridgeApi } from '../host/bridge'
import type { CodingApi } from '../host/code/code-session'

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
      /** 发出去的每一句。 */
      sent: Array<{ readonly conversationId: string; readonly text: string }>
      restored: string[]
      folders: string[]
      ask(conversationId: string): void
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
let changed: readonly string[] = ['src/首页.tsx', 'README.md']
const viewed = new Set<string>()

function ok<T>(data: T) {
  return { ok: true, data } as const
}

function missing() {
  return { ok: false, error: { code: 'CONVERSATION_NOT_FOUND', customerMessage: '未找到这段对话。', retryable: false } } as const
}

function commit() {
  sessionStorage.setItem(key, JSON.stringify(saved))
  const snapshot = structuredClone({ projects: [...saved.projects].sort((first, second) => second.lastUsedAt.localeCompare(first.lastUsedAt)), tasks: saved.tasks })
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

const fake = createFakeBridge({
  chat: {
    listProviders: async () => ok(createFakeCatalog([createFakeProvider('codex'), createFakeProvider('claude'), createFakeProvider('dsh', { displayName: 'DeepSeek Harness', availability: 'not-installed' })])),
    listConversations: async () => ok({ items: [], nextCursor: null, hasMore: false }),
    getConversation: async ({ conversationId }) => {
      const detail = known.has(conversationId) ? details.get(conversationId) : undefined
      return detail ? ok(structuredClone(detail)) : missing()
    },
    sendMessage: async ({ conversationId, text, clientRequestId }) => {
      const detail = details.get(conversationId)
      if (!detail) return missing()
      const turnId = `turn-${window.codeHost.sent.push({ conversationId, text })}`
      const message = createFakeMessage(`${turnId}-user`, turnId, 'user', text)
      details.set(conversationId, { ...detail, runState: 'running', activeTurnId: turnId, messages: [...detail.messages, message] })
      emitChat({ type: 'turn-started', sessionRevision: 1, conversationId, turnId, message })
      patch(conversationId, { state: 'running', title: text.slice(0, 40) })
      return ok({ accepted: true as const, clientRequestId, turnId, userMessageId: message.messageId }) as never
    },
    stopTurn: async ({ conversationId }) => {
      const detail = details.get(conversationId)
      if (!detail?.activeTurnId) return missing()
      const turnId = detail.activeTurnId
      details.set(conversationId, { ...detail, runState: 'idle', activeTurnId: null })
      emitChat({ type: 'turn-stopped', sessionRevision: 1, conversationId, turnId, reason: 'user-stopped', hasProgress: false })
      patch(conversationId, { state: 'stopped', detail: undefined })
      return ok({ stoppedTurnId: turnId }) as never
    },
    respondInteractiveRequest: async ({ conversationId, requestId }) => {
      const detail = details.get(conversationId)
      if (detail) details.set(conversationId, { ...detail, runState: 'running', pendingRequest: null })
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
  getWorkspace: async () => ok(structuredClone({ projects: saved.projects, tasks: saved.tasks })),
  addProject: async () => {
    const name = ['小店官网', '订单表格'][saved.projects.length] ?? `项目 ${saved.projects.length + 1}`
    const project: CodeWorkbenchProject = { projectId: `project-${saved.projects.length + 1}`, name, folderLabel: `文档\\${name}`, conversations: [], layout: null, lastUsedAt: new Date().toISOString() }
    saved.projects.push(project)
    commit()
    return ok({ canceled: false, project })
  },
  removeProject: async () => ok({ removed: true }),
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
    const task: CodeWorkbenchTask = { taskId: `task-${saved.tasks.length + 1}`, projectId, title, state: 'todo', updatedAt: time }
    saved.tasks = [task, ...saved.tasks]
    commit()
    return ok(task)
  },
  setTaskDone: async ({ taskId, done }) => {
    saved.tasks = saved.tasks.map((task) => task.taskId === taskId ? { ...task, state: done ? 'done' : task.conversationId ? 'running' : 'todo' } : task)
    commit()
    return ok(saved.tasks.find((task) => task.taskId === taskId)!)
  },
  assignTask: async ({ taskId, providerId }) => {
    const task = saved.tasks.find((candidate) => candidate.taskId === taskId)!
    const conversationId = create(task.projectId, providerId, task.title)
    saved.tasks = saved.tasks.map((candidate) => candidate === task ? { ...task, state: 'running', providerId, conversationId } : candidate)
    commit()
    return ok({ projectId: task.projectId, conversationId })
  },
  subscribe(listener) {
    codeListeners.add(listener)
    return () => { codeListeners.delete(listener) }
  },
}

window.codeHost = {
  sent: [],
  restored: [],
  folders: [],
  ask(conversationId) {
    const detail = details.get(conversationId)
    if (!detail?.activeTurnId) return
    const request = {
      kind: 'permission', requestId: 'request-1', conversationId, turnId: detail.activeTurnId, sessionRevision: 1, toolName: 'shell', allowAlwaysSupported: false, createdAt: time,
      approval: { kind: 'command', command: 'npm install', files: [], folderName: '小店官网', trashDisposition: 'unknown', queuePosition: 1, queueTotal: 1, showCommandReasons: [], complete: true },
    } as ChatInteractiveRequest
    details.set(conversationId, { ...detail, pendingRequest: request })
    emitChat({ type: 'interactive-request-opened', sessionRevision: 1, conversationId, request })
    patch(conversationId, { state: 'awaiting-approval', approval: { requestId: 'request-1', command: 'npm install' } })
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
  domains: { list: async () => ok(['coding']), forSession: () => ({ coding }) },
} as unknown as XingmangUiBridgeApi

createRoot(document.getElementById('root')!).render(<HostApp bridge={bridge} />)
