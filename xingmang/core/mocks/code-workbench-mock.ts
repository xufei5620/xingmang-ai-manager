import type { ChatDomainEvent, ChatDomainService } from '../chat-contract'
import { CODE_WORKBENCH_LIMITS as limits } from '../code-workbench-contract'
import type {
  CodeWorkbenchChanges, CodeWorkbenchConversation, CodeWorkbenchDomainEvent, CodeWorkbenchDomainService, CodeWorkbenchErrorCode,
  CodeWorkbenchLayout, CodeWorkbenchProject, CodeWorkbenchProviderId, CodeWorkbenchSnapshot, CodeWorkbenchTask,
} from '../code-workbench-contract'
import { uiErr, uiOk, type UiAccountLease, type UiResult } from '../common'

export interface MockCodeWorkbenchStateReader {
  getLease(): UiAccountLease | null
  now(): Date
  /** 每一格就是一段普通对话，跟首页用同一份假的对话服务。 */
  readonly chat: Pick<ChatDomainService, 'createConversation' | 'getProviderOptions' | 'subscribe'>
}

export interface MockCodeWorkbenchController {
  readonly service: CodeWorkbenchDomainService
  /** 下一次选文件夹时客户选了哪个，null 是取消。没排的照示例文件夹往下轮。 */
  chooseNext(folderName: string | null): void
  setChanges(changes: CodeWorkbenchChanges): void
  /** 换了登录：每个人的项目分开放，把现在这个人的发一遍。 */
  broadcastAccountReset(): void
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] }
type MockConversation = Mutable<CodeWorkbenchConversation>
type MockProject = Mutable<Omit<CodeWorkbenchProject, 'conversations'>> & { conversations: MockConversation[]; removed: boolean }
type MockTask = Mutable<CodeWorkbenchTask> & { readonly sequence: number }

interface Space {
  projects: MockProject[]
  tasks: MockTask[]
}

const sampleFolders = ['陶艺课预约', '小店官网', '订单表格']

const sampleChanges: CodeWorkbenchChanges = {
  status: 'ready',
  truncated: false,
  files: [
    {
      changeId: 'change-1', name: 'src/首页.tsx', kind: 'modified', added: 1, removed: 1, viewed: false,
      lines: [{ kind: 'removed', number: 12, text: '  <h1>陶艺课</h1>' }, { kind: 'added', number: 12, text: '  <h1>陶艺课预约</h1>' }],
    },
    { changeId: 'change-2', name: '说明.md', kind: 'added', added: 1, removed: 0, viewed: false, lines: [{ kind: 'added', number: 1, text: '# 使用说明' }] },
  ],
}

function err(code: CodeWorkbenchErrorCode, customerMessage: string): UiResult<never, CodeWorkbenchErrorCode> {
  return uiErr(code, customerMessage)
}

function isActive({ state }: MockConversation): boolean {
  return state === 'running' || state === 'awaiting-approval' || state === 'awaiting-answer'
}

function toTask({ sequence: _sequence, ...task }: MockTask): CodeWorkbenchTask {
  return task
}

/** 智能编程的假后端：项目、窗口、任务记在内存里，对话走假的对话服务，不碰真的文件夹。 */
export function createMockCodeWorkbenchService({ getLease, now, chat }: MockCodeWorkbenchStateReader): MockCodeWorkbenchController {
  const spaces = new Map<string, Space>()
  const removals = new Map<string, { owner: Space; sessionRevision: number; tasks: MockTask[] }>()
  const listeners = new Set<(event: CodeWorkbenchDomainEvent) => void>()
  const chosen: Array<string | null> = []
  const viewed = new Set<string>()
  let changes = sampleChanges
  let nextId = 0

  function space(): Space {
    const lease = getLease()
    const slot = lease ? `${lease.siteId}:${lease.userId}` : 'signed-out'
    const known = spaces.get(slot) ?? { projects: [], tasks: [] }
    spaces.set(slot, known)
    return known
  }

  function toProject({ removed: _removed, ...project }: MockProject): CodeWorkbenchProject {
    return structuredClone(project)
  }

  function snapshot(): CodeWorkbenchSnapshot {
    const { projects, tasks } = space()
    const listed = projects.filter(({ removed }) => !removed)
    const ids = new Set(listed.map(({ projectId }) => projectId))
    return {
      projects: listed.map(toProject).sort((left, right) => right.lastUsedAt.localeCompare(left.lastUsedAt)),
      tasks: tasks.filter(({ projectId }) => ids.has(projectId)).map(toTask),
    }
  }

  function emit(): void {
    const lease = getLease()
    if (!lease) return
    for (const listener of [...listeners]) listener({ type: 'workspace-changed', sessionRevision: lease.sessionRevision, snapshot: snapshot() })
  }

  function findProject(projectId: string): MockProject | undefined {
    return space().projects.find((project) => project.projectId === projectId && !project.removed)
  }

  const noProject = err('PROJECT_NOT_FOUND', '未找到这个项目，请重新打开该页面。')
  const noTask = err('TASK_NOT_FOUND', '未找到这个任务。')
  const taskLimit = err('LIMIT_REACHED', '任务数量已达上限，请先清理不再使用的任务。')
  const assigning = err('PROJECT_BUSY', '正在指派任务，请稍后重试。')

  async function open(project: MockProject, providerId: CodeWorkbenchProviderId, title?: string): Promise<UiResult<{ readonly conversationId: string }, CodeWorkbenchErrorCode>> {
    const options = await chat.getProviderOptions({ providerId })
    if (!options.ok) return err('TOOL_UNAVAILABLE', options.error.customerMessage)
    const { selectedPermissionMode, permissionSupport } = options.data
    const permissionMode = selectedPermissionMode ?? (permissionSupport.supported ? permissionSupport.defaultMode : undefined)
    const created = await chat.createConversation({ providerId, permissionMode, ...(title === undefined ? {} : { title }) })
    if (!created.ok) return err('TOOL_UNAVAILABLE', created.error.customerMessage)
    const { conversationId } = created.data
    const time = now().toISOString()
    project.conversations.push({ conversationId, providerId, title: title ?? '新对话', state: 'idle', createdAt: time, updatedAt: time })
    project.lastUsedAt = time
    emit()
    return uiOk({ conversationId })
  }

  function onChatEvent(event: ChatDomainEvent): void {
    if (!('conversationId' in event)) return
    const conversation = space().projects.flatMap(({ conversations }) => conversations).find(({ conversationId }) => conversationId === event.conversationId)
    if (!conversation) return
    if (event.type === 'turn-started') {
      Object.assign(conversation, { state: 'running', hasProgress: undefined, title: conversation.title === '新对话' ? event.message.content.slice(0, 40) : conversation.title })
    } else if (event.type === 'interactive-request-opened') {
      const { request } = event
      conversation.state = request.kind === 'permission' ? 'awaiting-approval' : 'awaiting-answer'
      if (request.kind === 'permission') conversation.approval = { requestId: request.requestId, runsCommand: request.approval.kind === 'command' }
    } else if (event.type === 'interactive-request-resolved') {
      Object.assign(conversation, { state: 'running', approval: undefined })
    } else if (event.type === 'turn-completed') {
      Object.assign(conversation, { state: 'done', approval: undefined })
    } else if (event.type === 'turn-stopped' || event.type === 'turn-failed') {
      const stopped = event.type === 'turn-stopped' && (event.reason === undefined || event.reason === 'user-stopped')
      Object.assign(conversation, { state: stopped ? 'stopped' : 'failed', approval: undefined, hasProgress: event.hasProgress })
    } else {
      return
    }
    conversation.updatedAt = now().toISOString()
    emit()
  }

  chat.subscribe(onChatEvent)

  const service: CodeWorkbenchDomainService = {
    async getWorkspace() {
      return uiOk(snapshot())
    },
    async addProject() {
      const { projects } = space()
      const next = chosen.shift()
      if (next === null) return uiOk({ canceled: true, project: null })
      const name = next ?? sampleFolders[projects.length % sampleFolders.length]
      const time = now().toISOString()
      const known = projects.find((project) => project.name === name)
      if (known) Object.assign(known, { removed: false, lastUsedAt: time })
      const project = known ?? { projectId: `project-${nextId += 1}`, name, folderLabel: `文档 · ${name}`, conversations: [], layout: null, lastUsedAt: time, removed: false }
      if (!known) projects.push(project)
      emit()
      return uiOk({ canceled: false, project: toProject(project) })
    },
    async removeProject({ projectId }) {
      const project = findProject(projectId)
      if (!project) return noProject
      if (space().tasks.some((task) => task.projectId === projectId && task.assigningTo)) return assigning
      if (project.conversations.some(isActive)) return err('PROJECT_BUSY', '项目中有正在进行的对话，请先停止。')
      project.removed = true
      emit()
      return uiOk({ removed: true })
    },
    async restoreProject({ projectId }) {
      const project = space().projects.find((candidate) => candidate.projectId === projectId)
      if (!project) return noProject
      project.removed = false
      emit()
      return uiOk({ restored: true })
    },
    async createConversation({ projectId, providerId }) {
      const project = findProject(projectId)
      return project ? open(project, providerId) : noProject
    },
    async openConversation({ projectId, conversationId }) {
      const project = findProject(projectId)
      if (!project) return noProject
      if (!project.conversations.some((conversation) => conversation.conversationId === conversationId)) return err('CONVERSATION_NOT_FOUND', '未找到这段对话。')
      return uiOk({ resumed: false })
    },
    async saveLayout({ projectId, layout }) {
      const project = findProject(projectId)
      if (!project) return noProject
      project.layout = structuredClone<CodeWorkbenchLayout>(layout)
      return uiOk({ saved: true })
    },
    async openFolder({ projectId }) {
      return findProject(projectId) ? uiOk({ opened: true }) : noProject
    },
    async listChanges({ projectId }) {
      if (!findProject(projectId)) return noProject
      return uiOk(changes.status === 'unsupported' ? changes : { ...changes, files: changes.files.map((file) => ({ ...file, viewed: viewed.has(`${projectId}:${file.changeId}`) })) })
    },
    async setChangeViewed({ projectId, changeId, viewed: value }) {
      if (!findProject(projectId)) return noProject
      if (value) viewed.add(`${projectId}:${changeId}`)
      else viewed.delete(`${projectId}:${changeId}`)
      return uiOk({ viewed: value })
    },
    async addTask({ projectId, title }) {
      if (!findProject(projectId)) return noProject
      const { tasks } = space()
      if (tasks.length >= limits.maxTasks) return taskLimit
      nextId += 1
      const task: MockTask = { taskId: `task-${nextId}`, sequence: nextId, projectId, title: title.trim(), state: 'todo', updatedAt: now().toISOString() }
      tasks.unshift(task)
      emit()
      return uiOk(toTask(task))
    },
    async setTaskDone({ taskId, done }) {
      const task = space().tasks.find((candidate) => candidate.taskId === taskId)
      if (!task) return noTask
      if (!findProject(task.projectId)) return noProject
      Object.assign(task, { state: done ? 'done' : task.conversationId ? 'running' : 'todo', updatedAt: now().toISOString() })
      emit()
      return uiOk(toTask(task))
    },
    async removeTasks(input) {
      const lease = getLease()
      if (!lease || Object.keys(input).length !== 1) return noTask
      const owner = space()
      const listed = new Set(owner.projects.filter((project) => !project.removed).map((project) => project.projectId))
      const tasks = owner.tasks.filter((task) => listed.has(task.projectId)
        && ('taskId' in input ? task.taskId === input.taskId : input.completed === true && task.state === 'done'))
      if (!tasks.length) return noTask
      if (tasks.some((task) => task.assigningTo)) return assigning
      const selected = new Set(tasks)
      owner.tasks = owner.tasks.filter((task) => !selected.has(task))
      const undoId = `undo-${nextId += 1}`
      removals.set(undoId, { owner, sessionRevision: lease.sessionRevision, tasks })
      // 按整批淘汰，不能让一次撤销只找回部分任务。
      let count = 0
      for (const [id, batch] of [...removals].reverse()) {
        count += batch.tasks.length
        if (count > limits.maxTasks) removals.delete(id)
      }
      emit()
      return uiOk({ removed: tasks.length, undoId })
    },
    async restoreTasks({ undoId }) {
      const batch = removals.get(undoId)
      if (!batch || batch.owner !== space() || batch.sessionRevision !== getLease()?.sessionRevision) return noTask
      const { owner, tasks } = batch
      if (owner.tasks.length + tasks.length > limits.maxTasks) return taskLimit
      if (tasks.some((task) => !findProject(task.projectId))) return noProject
      // 完成或指派都会改变更新时间，按添加顺序才能保留撤销期间新加的任务和其他批次的位置。
      owner.tasks = [...owner.tasks, ...tasks].sort((left, right) => right.sequence - left.sequence)
      removals.delete(undoId)
      emit()
      return uiOk({ restored: tasks.length })
    },
    async assignTask({ taskId, providerId }) {
      const task = space().tasks.find((candidate) => candidate.taskId === taskId)
      if (!task) return noTask
      const project = findProject(task.projectId)
      if (!project) return noProject
      if (task.assigningTo) return assigning
      task.assigningTo = providerId
      try {
        const opened = await open(project, providerId, task.title)
        if (!opened.ok) return opened
        Object.assign(task, { state: 'running', providerId, conversationId: opened.data.conversationId, updatedAt: now().toISOString() })
        return uiOk({ projectId: project.projectId, conversationId: opened.data.conversationId })
      } finally {
        delete task.assigningTo
        emit()
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }

  return {
    service,
    chooseNext(folderName) { chosen.push(folderName) },
    setChanges(next) { changes = next },
    broadcastAccountReset() {
      removals.clear()
      emit()
    },
  }
}
