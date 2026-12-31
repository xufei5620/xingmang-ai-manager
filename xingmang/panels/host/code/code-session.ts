import type { AgentsDomainService, AgentsSnapshot, AgentToolId, AgentToolStatus } from '../../../core/agents-contract'
import type { CODE_WORKBENCH_LIMITS, CodeWorkbenchDomainService, CodeWorkbenchProject, CodeWorkbenchProviderId, CodeWorkbenchSnapshot } from '../../../core/code-workbench-contract'
import type { UiResult } from '../../../core/index'
import type { ChangesState } from '../../pages/code/ChangesPanel'
import type { TaskRestoreRetry } from '../../pages/code/TasksPage'
import { openProject, openWindow, type CodeWorkspaceState } from '../../pages/code/workspace-state'
import { createHostActionRunner, type HostActionResult } from '../../pages/shared/host-action'
import type { UiDomainApi } from '../bridge'
import type { ChatSession } from '../chat/chat-session'
import { createObservable, type Observable } from '../observable'
import { createOpenActions } from '../open-actions'
import { findAgentToolId } from '../pages/agents-view'
import { codeActivityOf, toChangesState, toCodeProject, toLayout, toWorkspace } from './code-data'
import { canResendBlocked, decideTakeUp } from './take-up'

export type CodingApi = UiDomainApi<CodeWorkbenchDomainService>
type Installer = Pick<UiDomainApi<AgentsDomainService>, 'getSnapshot' | 'install' | 'subscribe'>

/** 离开编程页后只跟着工作区事件更新入口数字，不保留页面、对话内容或项目路径。 */
export function watchCodeActivity(api: CodingApi, change: (activity: ReturnType<typeof codeActivityOf>) => void): () => void {
  let live = true
  let received = false
  function accept(snapshot: CodeWorkbenchSnapshot) {
    if (!live) return
    received = true
    change(codeActivityOf(snapshot))
  }
  const unsubscribe = api.subscribe(({ snapshot }) => accept(snapshot))
  // 先订阅再取一次。期间来的事件比首读新，首读失败也不影响后续更新。
  void api.getWorkspace().then((result) => {
    if (result.ok && !received) accept(result.data)
  }, () => undefined)
  return () => {
    live = false
    unsubscribe()
  }
}

export type OpenedConversation =
  | { readonly status: 'opening' }
  | { readonly status: 'failed'; readonly text: string }
  /** resumed：能接着聊，但以前的内容还给不出来。 */
  | { readonly status: 'ready'; readonly resumed: boolean }

export interface CodeSessionState {
  readonly status: 'loading' | 'failed' | 'ready'
  readonly workspaceError?: string
  readonly snapshot: CodeWorkbenchSnapshot
  readonly addingTask: boolean
  readonly removingTasks: ReadonlySet<string>
  /** 这次打开以后摆过的。没有的照存着的那一份。 */
  readonly layouts: Readonly<Record<string, CodeWorkspaceState>>
  readonly changes: Readonly<Record<string, ChangesState>>
  readonly opened: Readonly<Record<string, OpenedConversation>>
  readonly assigning: ReadonlySet<string>
  readonly installing?: CodeWorkbenchProviderId
}

export interface CodeSessionOptions {
  readonly chat: Pick<ChatSession, 'open' | 'reload' | 'reloadCatalog' | 'say' | 'retry' | 'resend' | 'setText' | 'getState'>
  now(): Date
  notify(text: string): void
  /** 等一会再做，返回取消用的函数。 */
  setTimer(callback: () => void, delayMs: number): () => void
}

export const emptyCodeState: CodeSessionState = {
  status: 'loading', snapshot: { projects: [], tasks: [] }, layouts: {}, changes: {}, opened: {}, assigning: new Set(),
  addingTask: false, removingTasks: new Set(),
}

const unfinishedMessage = '操作未完成，请重试'
/** 拖窗口、拖分隔条时一秒能变几十次，停下来再存。 */
const saveDelayMs = 600
/** 从别的页面点开一段对话时还不知道能摆几个，先按最多的算；放不下的，画面自己会把它换到看得见的地方。 */
const mostSlots = 4

/** “已受理”还可能在等系统确认。只认选中工具装好的状态，别处已经在装的直接等它。 */
function waitForInstall(agents: Installer, toolId: AgentToolId, signal: AbortSignal): Promise<HostActionResult> {
  return new Promise((resolve) => {
    let phase: 'reading' | 'requested' | 'retrying' | 'installing' | 'finished' = 'reading'
    let latest: AgentToolStatus | undefined
    let awaitingReply = false

    function finish(result: HostActionResult) {
      if (phase === 'finished') return
      phase = 'finished'
      signal.removeEventListener('abort', cancel)
      unsubscribe()
      resolve(result)
    }

    function cancel() { finish({ ok: false, canceled: true }) }
    function fail(message = unfinishedMessage) { finish({ ok: false, message }) }

    async function install(retry: boolean) {
      phase = retry ? 'retrying' : 'requested'
      awaitingReply = true
      try {
        const reply = await agents.install({ toolIds: [toolId] })
        if (!reply.ok) return reply.error.code === 'ACCOUNT_SWITCHED' ? cancel() : fail(reply.error.customerMessage)
        awaitingReply = false
        if (latest?.kind === 'installed') finish({ ok: true })
      } catch {
        fail()
      }
    }

    function inspect(snapshot: AgentsSnapshot) {
      if (phase === 'finished') return
      const status = snapshot.tools.find((tool) => tool.id === toolId)?.status
      latest = status
      if (!status || status.kind === 'unknown') return fail('未能确认工具的安装状态，请稍后重试')
      if (status.kind === 'checking') return
      if (status.kind === 'installed') {
        if (!awaitingReply) finish({ ok: true })
        return
      }
      if (status.kind === 'waiting' || status.kind === 'running') {
        if (status.task !== 'install') return fail('工具正在进行其他操作，请稍后重试')
        phase = 'installing'
        return
      }
      if (status.kind === 'failed') {
        // 重试还没开始前，别家进度带来的整份清单里仍会有上一次的失败。
        const retryable = status.task === 'install' && !status.installed && status.reason !== 'needs-restart'
        if (!retryable || phase === 'installing' || phase === 'requested') return fail(`${status.title}。${status.detail}`)
      }
      if (phase === 'installing') return cancel()
      if (phase === 'reading') void install(status.kind === 'failed')
    }

    const unsubscribe = agents.subscribe((event) => {
      if (event.type === 'snapshot-changed') inspect(event.snapshot)
      else if (event.type === 'notice' && !event.action && event.toolId === toolId && event.tone === 'problem') fail(event.message)
    })
    signal.addEventListener('abort', cancel)
    void agents.getSnapshot().then((reply) => {
      if (latest || phase === 'finished') return
      if (reply.ok) inspect(reply.data)
      else if (reply.error.code === 'ACCOUNT_SWITCHED') cancel()
      else fail(reply.error.customerMessage)
    }, () => { if (!latest) fail() })
  })
}

export type CodeSession = ReturnType<typeof createCodeSession>

/** 切到别的项目或任务清单时接口不变，等着打开、继续的操作却不能跟过去。 */
function createPendingWork() {
  return {
    opening: new Map<string, Promise<boolean>>(),
    resuming: new Set<string>(),
  }
}

// HostApp 为每次登录创建一份 coding 接口。换页只交接尚未填过的任务编号，
// 文字始终取自当前工作区，换账号、退出后不沿用上一次登录的指派。
const pendingDrafts = new WeakMap<CodingApi, Map<string, symbol>>()

// 撤销提示能在离开智能编程后点到。只留重试所需的批次信息，不留旧页面、对话或任务清单。
const retriesByLogin = new WeakMap<CodingApi, Observable<readonly TaskRestoreRetry[]>>()
// 主程序最多保留一份满额清单的撤销记录，连续单删时也不必留下更多入口。
const maxTaskRetries: (typeof CODE_WORKBENCH_LIMITS)['maxTasks'] = 500

export function taskRestoreRetriesOf(api: CodingApi) {
  const known = retriesByLogin.get(api)
  if (known) return known
  const retries = createObservable<readonly TaskRestoreRetry[]>([])
  retriesByLogin.set(api, retries)
  return retries
}

interface Connection {
  readonly api: CodingApi
  readonly drafts: Map<string, symbol>
  /** 指派回执可能早于工作区通知。重新进来后只认主程序清单里的绑定。 */
  readonly assigned: Map<string, string>
  pending: ReturnType<typeof createPendingWork>
}

/** 智能编程这一页的状态。对话里的事都交给对话那一份，这里只管项目、窗口、改动和任务。 */
export function createCodeSession({ chat, now, notify, setTimer }: CodeSessionOptions) {
  const store = createObservable<CodeSessionState>(emptyCodeState)
  const pendingSaves = new Map<string, () => void>()
  /** 每个项目正在等的那一次读改动，只认最后一次，晚到的旧结果不要。 */
  let changeReads = new Map<string, symbol>()
  const additions = createHostActionRunner((busy) => update({ addingTask: busy.size > 0 }))
  let connection: Connection | null = null
  const folders = createOpenActions()
  const assignments = createHostActionRunner((assigning) => update({ assigning }))
  let reads = 0
  let choosing = false
  let starting = false
  let pendingInstall: { providerId: CodeWorkbenchProviderId; projectId?: string; controller: AbortController } | undefined

  function update(change: Partial<CodeSessionState>) {
    store.setState((current) => ({ ...current, ...change }))
  }

  async function ask<T>(run: (coding: CodingApi) => Promise<UiResult<T, string>>, fallback: CodingApi | null = null): Promise<UiResult<T, string>> {
    const unfinished = { ok: false, error: { code: 'NO_ANSWER', customerMessage: unfinishedMessage, retryable: true } } as const
    const coding = connection?.api ?? fallback
    if (!coding) return unfinished
    try {
      return await run(coding)
    } catch {
      return unfinished
    }
  }

  /** 换登录时的不说：换完会重新读，客户不用管。 */
  function take<T>(result: UiResult<T, string>): T | undefined {
    if (result.ok) return result.data
    if (result.error.code !== 'ACCOUNT_SWITCHED') notify(result.error.customerMessage)
    return undefined
  }

  /** 只有底部的首次撤销能提供新批次。再次点击必须在这次登录的失败记录里找得到。 */
  async function restoreTasks(current: Connection, undoId: string, signal?: AbortSignal, firstLabel?: string) {
    if (signal?.aborted || (connection && connection !== current)) return
    const retries = taskRestoreRetriesOf(current.api)
    const previous = retries.getState().find((entry) => entry.undoId === undoId)
    const label = previous?.label ?? firstLabel
    if (!label || previous?.busy) return
    if (previous) retries.setState((items) => items.map((entry) => entry === previous ? { ...entry, busy: true } : entry))

    const reply = await ask(() => current.api.restoreTasks({ undoId }), current.api)
    const expired = signal?.aborted || (connection && connection !== current)
    if (expired || reply.ok || reply.error.code === 'ACCOUNT_SWITCHED' || reply.error.code === 'TASK_NOT_FOUND') {
      if (previous) retries.setState((items) => items.filter((entry) => entry.undoId !== undoId))
      if (!expired && reply.ok && previous) notify('任务已恢复')
      else if (!expired) take(reply)
      return
    }

    // 主程序没写成就保留整批。腾位置本身还会产生新的撤销，不能让它替换原来的入口。
    const { code, customerMessage } = reply.error
    const hint = code === 'PROJECT_NOT_FOUND' ? '原项目回到列表后，可重试恢复。'
      : code === 'LIMIT_REACHED' ? '恢复时空位不够，腾出位置后可重试。'
        : customerMessage
    const retry = { undoId, label, hint, busy: false }
    retries.setState((items) => previous
      ? items.map((entry) => entry.undoId === undoId ? retry : entry)
      : [...items, retry].slice(-maxTaskRetries))
    notify(connection ? hint : '任务未恢复，请到智能编程的任务清单重试。')
  }

  async function reload(): Promise<void> {
    const read = reads += 1
    if (store.getState().status === 'failed') update({ status: 'loading', workspaceError: undefined })
    const result = await ask((coding) => coding.getWorkspace())
    if (read !== reads) return
    if (result.ok) update({ status: 'ready', snapshot: result.data, workspaceError: undefined })
    else if (store.getState().status !== 'ready' && result.error.code !== 'ACCOUNT_SWITCHED') {
      update({ status: 'failed', workspaceError: result.error.code === 'NO_ANSWER' ? undefined : result.error.customerMessage })
    }
  }

  function findProject(projectId: string): CodeWorkbenchProject | undefined {
    return store.getState().snapshot.projects.find((project) => project.projectId === projectId)
  }

  function layoutOf(project: CodeWorkbenchProject): CodeWorkspaceState {
    return store.getState().layouts[project.projectId] ?? (project.layout ? toWorkspace(project.layout) : openProject(toCodeProject(project, now())))
  }

  async function save(projectId: string): Promise<void> {
    pendingSaves.get(projectId)?.()
    pendingSaves.delete(projectId)
    const layout = store.getState().layouts[projectId]
    // 没记住摆法不打扰客户，下一次挪动会再存。
    if (layout) await ask((coding) => coding.saveLayout({ projectId, layout: toLayout(layout) }))
  }

  function setLayout(projectId: string, layout: CodeWorkspaceState) {
    store.setState((current) => ({ ...current, layouts: { ...current.layouts, [projectId]: layout } }))
    pendingSaves.get(projectId)?.()
    pendingSaves.set(projectId, setTimer(() => void save(projectId), saveDelayMs))
  }

  function show(projectId: string, conversationId: string) {
    const project = findProject(projectId)
    if (!project) return
    setLayout(projectId, openWindow(layoutOf(project), conversationId, { slots: mostSlots, conversations: toCodeProject(project, now()).conversations }))
  }

  function noteOpened(conversationId: string, opened: OpenedConversation) {
    store.setState((current) => ({ ...current, opened: { ...current.opened, [conversationId]: opened } }))
  }

  /** 不再等的那几次打开没有结果了。还摆着的那一格重新打开，不能一直停在「正在打开对话」。 */
  function forgetOpening({ opening }: ReturnType<typeof createPendingWork>) {
    if (opening.size === 0) return
    store.setState((current) => ({ ...current, opened: Object.fromEntries(Object.entries(current.opened).filter(([id, { status }]) => status !== 'opening' || !opening.has(id))) }))
  }

  function fillTaskDraft(current: Connection, conversationId: string) {
    if (!current.drafts.size) return
    const taskId = current.assigned.get(conversationId)
    const task = store.getState().snapshot.tasks.find(item => item.conversationId === conversationId || (!item.conversationId && item.taskId === taskId))
    if (!task || !current.drafts.delete(task.taskId)) return
    current.assigned.delete(conversationId)
    // 先打开、先打了字或已经发过的，不用迟到的回执覆盖，也不在下次打开时再填。
    const view = chat.getState().conversations[conversationId]
    if (!view || view.text || view.attachments?.length || view.skills?.length || view.missing?.length || view.outgoing || view.detail?.messages.length) return
    chat.setText(conversationId, task.title)
  }

  /** 读内容之前先请主程序把这段对话接回来。几处同时要，只接一次。 */
  function prepare(projectId: string, conversationId: string): Promise<boolean> {
    if (!connection) return Promise.resolve(false)
    const current = connection
    if (store.getState().opened[conversationId]?.status === 'ready') {
      fillTaskDraft(current, conversationId)
      return Promise.resolve(true)
    }
    const { pending: started } = current
    const { opening } = started
    const known = opening.get(conversationId)
    if (known) return known
    noteOpened(conversationId, { status: 'opening' })
    const run: Promise<boolean> = ask((coding) => coding.openConversation({ projectId, conversationId })).then((result) => {
      if (started !== connection?.pending) return false
      noteOpened(conversationId, result.ok ? { status: 'ready', resumed: result.data.resumed } : { status: 'failed', text: result.error.customerMessage })
      if (!result.ok) {
        // 对话已经删掉的，这一格跟着没了，得说一声。
        if (result.error.code === 'CONVERSATION_NOT_FOUND') notify(result.error.customerMessage)
        return false
      }
      chat.open(conversationId)
      fillTaskDraft(current, conversationId)
      return true
    }).finally(() => {
      if (opening.get(conversationId) === run) opening.delete(conversationId)
    })
    opening.set(conversationId, run)
    return run
  }

  /** 同一时间只打开一个改动面板。关掉或换登录以后，旧内容和还没结束的读、标记一起作废。 */
  function clearChanges() {
    changeReads = new Map()
    if (Object.keys(store.getState().changes).length) update({ changes: {} })
  }

  function putChanges(projectId: string, changes: ChangesState) {
    store.setState((current) => ({ ...current, changes: { ...current.changes, [projectId]: changes } }))
  }

  async function loadChanges(projectId: string): Promise<void> {
    const read = Symbol(projectId)
    changeReads.set(projectId, read)
    const before = store.getState().changes[projectId]
    if (before?.status === 'ready' && before.files.length > 0) putChanges(projectId, { ...before, refreshing: true })
    else putChanges(projectId, { status: 'loading' })
    const result = await ask((coding) => coding.listChanges({ projectId }))
    if (changeReads.get(projectId) !== read) return
    changeReads.delete(projectId)
    if (result.ok) putChanges(projectId, toChangesState(result.data))
    else putChanges(projectId, { status: 'failed', message: result.error.code === 'NO_ANSWER' ? undefined : result.error.customerMessage })
  }

  async function addProject(signal?: AbortSignal): Promise<string | undefined> {
    if (choosing) return undefined
    choosing = true
    const result = await ask((coding) => coding.addProject())
    choosing = false
    if (signal?.aborted) return undefined
    const project = take(result)?.project
    if (!project) return undefined
    // 主程序会再发一份完整的；它还没到时，先让新加的这个出来。
    if (!findProject(project.projectId)) store.setState((current) => ({ ...current, snapshot: { ...current.snapshot, projects: [project, ...current.snapshot.projects] } }))
    return project.projectId
  }

  async function startConversation(projectId: string, providerId: CodeWorkbenchProviderId, signal?: AbortSignal): Promise<string | undefined> {
    // 连点两下只开一格。
    if (starting) return undefined
    starting = true
    const result = await ask((coding) => coding.createConversation({ projectId, providerId }))
    starting = false
    if (signal?.aborted) return undefined
    const conversationId = take(result)?.conversationId
    if (conversationId !== undefined) show(projectId, conversationId)
    return conversationId
  }

  /** 只撤掉“装好后打开”，已经交给主程序的安装照常继续。 */
  function cancelInstallOpen() {
    if (!pendingInstall) return
    pendingInstall.controller.abort()
    pendingInstall = undefined
    update({ installing: undefined })
  }

  async function installAndOpen(projectId: string | undefined, providerId: CodeWorkbenchProviderId, agents: Installer): Promise<string | undefined> {
    const toolId = findAgentToolId(providerId)
    if (!connection || !toolId || (pendingInstall?.providerId === providerId && pendingInstall.projectId === projectId)) return undefined
    cancelInstallOpen()
    const controller = new AbortController()
    const { signal } = controller
    pendingInstall = { providerId, projectId, controller }
    update({ installing: providerId })
    try {
      const result = await waitForInstall(agents, toolId, signal)
      if (signal.aborted) return undefined
      if (!result.ok) {
        if (!result.canceled) notify(result.message ?? unfinishedMessage)
        return undefined
      }
      // 装好程序不等于账号、型号也能用了。沿用对话名单，不能拿安装前的选项开新窗口。
      await chat.reloadCatalog()
      if (signal.aborted) return undefined
      const option = chat.getState().options.find(candidate => candidate.id === providerId)
      if (option?.availability !== 'ready') {
        notify(option?.unavailableReason || '工具暂不可用，请稍后重试')
        return undefined
      }
      const id = projectId ?? await addProject(signal)
      if (!id || signal.aborted || !findProject(id)) return undefined
      const conversation = await startConversation(id, providerId, signal)
      return !signal.aborted && conversation !== undefined ? id : undefined
    } catch {
      if (!signal.aborted) notify(unfinishedMessage)
      return undefined
    } finally {
      if (!signal.aborted) cancelInstallOpen()
    }
  }

  return {
    getState: store.getState,
    subscribe: store.subscribe,
    layoutOf,
    setLayout,
    show,
    prepare,
    reload,
    loadChanges,
    addProject,
    startConversation,
    installAndOpen,
    cancelInstallOpen,
    clearChanges,

    leaveView() {
      if (!connection) return
      forgetOpening(connection.pending)
      connection.pending = createPendingWork()
    },

    /** 接上这一次登录的接口。同一个人重新登录会再来一次，已经打开的不动。 */
    connect(next: CodingApi): () => void {
      folders.reset()
      const drafts = pendingDrafts.get(next) ?? new Map<string, symbol>()
      pendingDrafts.set(next, drafts)
      const started: Connection = { api: next, drafts, assigned: new Map(), pending: createPendingWork() }
      connection = started
      const unsubscribe = next.subscribe(({ snapshot }) => {
        if (started !== connection) return
        // 比正在读的那一份新。
        reads += 1
        update({ status: 'ready', snapshot, workspaceError: undefined })
      })
      void reload()
      return () => {
        unsubscribe()
        if (started !== connection) return
        for (const projectId of [...pendingSaves.keys()]) void save(projectId)
        reads += 1
        cancelInstallOpen()
        forgetOpening(started.pending)
        connection = null
        additions.reset()
        if (store.getState().removingTasks.size) update({ removingTasks: new Set() })
        folders.reset()
        assignments.reset()
        clearChanges()
      }
    },

    /** 移除成了就给一个撤销用的函数。客户离开这一页以后再点撤销也要管用，所以记着当时的接口。 */
    async removeProject(projectId: string): Promise<(() => Promise<void>) | undefined> {
      const coding = connection?.api
      // 刚挪过的窗口先存下来，撤销以后还是那个摆法。
      if (pendingSaves.has(projectId)) await save(projectId)
      if (!take(await ask((current) => current.removeProject({ projectId })))) return undefined
      return async () => { take(await ask((current) => current.restoreProject({ projectId }), coding)) }
    },

    /** 先打开再核对，读不到本轮的结果就让客户自己看。正在接的时候再点不算。 */
    async resume(projectId: string, conversationId: string): Promise<void> {
      const started = connection?.pending
      if (!started || started.resuming.has(conversationId)) return
      const { resuming } = started
      resuming.add(conversationId)
      try {
        const previous = chat.getState().conversations[conversationId]?.detail
        show(projectId, conversationId)
        if (!await prepare(projectId, conversationId) || started !== connection?.pending) return
        const pending = chat.getState().conversations[conversationId]?.outgoing?.status
        const checked = await chat.reload(conversationId)
        // 对话服务切页以后还在。只拦住尚未发出的这一次，不停止已经在回答的对话。
        if (started !== connection?.pending || !checked) return
        if (!checked.ok) return notify(`未能核对最新进度，这次没有发送消息。${checked.customerMessage}`)
        const view = chat.getState().conversations[conversationId]
        if (view?.status !== 'ready') return notify(view?.failedMessage || unfinishedMessage)
        // 对话服务读失败会保留正在显示的旧内容，它不能证明这次仍可继续。
        if (previous && view.detail === previous) return
        // 重读时提示可能刚好消失，不能用这次点击去继续上一次中断的回答。
        if (pending?.kind === 'sending' || (pending?.kind === 'blocked' && !canResendBlocked(pending))) return
        const known = store.getState().snapshot.projects.flatMap(({ conversations }) => conversations).find((entry) => entry.conversationId === conversationId)
        // 点下去时还是“继续”，读完时可能已经变成“查看对话”。旧按钮不能替客户确认再发。
        if ((known?.state === 'failed' || known?.state === 'stopped') && known.hasProgress === undefined) return
        const next = decideTakeUp(view, known?.hasProgress)
        if (next.kind === 'continue') chat.say(conversationId, '继续')
        else if (next.kind === 'retry') chat.retry(conversationId, next.turnId)
        else if (next.kind === 'resend') chat.resend(conversationId)
        else if (next.kind === 'retype') notify('原来的内容无法显示，请重新输入')
      } finally {
        resuming.delete(conversationId)
      }
    },

    openFolder(projectId: string): Promise<void> {
      return folders.open(projectId, async () => {
        const before = store.getState().changes[projectId]
        const result = await ask((coding) => coding.openFolder({ projectId }))
        // 只收走点「打开文件夹」时的那一份，不能盖掉后来重新读到的内容。
        if (before && before === store.getState().changes[projectId] && !result.ok && result.error.code === 'FOLDER_MISSING') {
          changeReads.delete(projectId)
          putChanges(projectId, { status: 'failed', message: result.error.customerMessage })
        }
        return result
      }, notify)
    },

    async setViewed(projectId: string, changeId: string, viewed: boolean): Promise<void> {
      const mark = (value: boolean) => store.setState((current) => {
        const changes = current.changes[projectId]
        if (changes?.status !== 'ready') return current
        return { ...current, changes: { ...current.changes, [projectId]: { ...changes, files: changes.files.map((file) => file.id === changeId ? { ...file, viewed: value } : file) } } }
      })
      mark(viewed)
      // 正在读的那一次可能是点之前的样子，拿来画会把刚点的盖回去：不要了，存好以后重新读。
      const scope = changeReads
      const interrupted = scope.delete(projectId)
      const result = await ask((coding) => coding.setChangeViewed({ projectId, changeId, viewed }))
      if (scope !== changeReads) return
      if (take(result) === undefined) mark(!viewed)
      if (interrupted && !scope.has(projectId) && store.getState().changes[projectId]?.status === 'ready') await loadChanges(projectId)
    },

    async addTask(projectId: string, title: string): Promise<boolean> {
      const coding = connection?.api
      if (!coding) return false
      const result = await additions.run('add', async () => {
        const reply = await coding.addTask({ projectId, title })
        if (reply.ok) return { ok: true }
        if (reply.error.code === 'ACCOUNT_SWITCHED') return { ok: false, canceled: true }
        return { ok: false, message: reply.error.customerMessage }
      }, unfinishedMessage)
      if (result && !result.ok) notify(result.message)
      return result?.ok === true
    },

    async setTaskDone(taskId: string, done: boolean): Promise<void> {
      if (store.getState().removingTasks.has(taskId)) return
      take(await ask((coding) => coding.setTaskDone({ taskId, done })))
    },

    async removeTasks(input: Parameters<CodingApi['removeTasks']>[0], signal?: AbortSignal) {
      const current = connection
      const { snapshot, assigning, removingTasks } = store.getState()
      if (!current || signal?.aborted || removingTasks.size) return undefined
      // 与任务页一样，已移出列表的项目不参与清理。主程序在真正保存前还会再核对。
      const visible = new Set(snapshot.projects.map(({ projectId }) => projectId))
      const selected = snapshot.tasks.filter((task) => visible.has(task.projectId) && (
        'taskId' in input ? task.taskId === input.taskId : task.state === 'done'
      ))
      if (!selected.length || selected.some((task) => task.assigningTo || assigning.has(task.taskId))) return undefined
      update({ removingTasks: new Set(selected.map(({ taskId }) => taskId)) })
      const reply = await ask((coding) => coding.removeTasks(input))
      if (current !== connection) return undefined
      update({ removingTasks: new Set() })
      if (signal?.aborted) return undefined
      const result = take(reply)
      if (!result?.removed) return undefined
      const { undoId, removed } = result
      const first = `“${selected[0].title}”`
      let firstLabel: string | undefined = removed === 1 ? first : `${first}等 ${removed} 项任务`
      return {
        removed,
        async undo(undoSignal?: AbortSignal) {
          const label = firstLabel
          firstLabel = undefined
          await restoreTasks(current, undoId, undoSignal, label)
        },
      }
    },

    async retryTaskRestore(undoId: string, signal?: AbortSignal) {
      if (connection) await restoreTasks(connection, undoId, signal)
    },

    /** 开一段新对话，把任务写进输入框。发不发由客户定。 */
    async assignTask(taskId: string, providerId: CodeWorkbenchProviderId): Promise<string | undefined> {
      const task = store.getState().snapshot.tasks.find((entry) => entry.taskId === taskId)
      const current = connection
      if (!current || task?.state !== 'todo' || task.assigningTo || store.getState().removingTasks.has(taskId)) return undefined
      // 从菜单点下到草稿打开，离开任务页再回来也算同一次。
      const result = await assignments.run<{ ok: true; projectId: string }>(taskId, async () => {
        // 主程序可能先把已绑定的对话通知给新页面，随后才把指派结果交回旧页面。
        const attempt = Symbol()
        current.drafts.set(taskId, attempt)
        const reply = await ask(coding => coding.assignTask({ taskId, providerId }))
        // 旧页面迟到的失败不能撤掉重新指派的那一次。
        if (!reply.ok && current.drafts.get(taskId) === attempt) current.drafts.delete(taskId)
        if (current !== connection || !reply.ok && reply.error.code === 'ACCOUNT_SWITCHED') return { ok: false, canceled: true }
        if (!reply.ok) return { ok: false, message: reply.error.customerMessage }
        const { projectId, conversationId } = reply.data
        if (current.drafts.get(taskId) === attempt) current.assigned.set(conversationId, taskId)
        show(projectId, conversationId)
        await prepare(projectId, conversationId)
        return current === connection ? { ok: true, projectId } : { ok: false, canceled: true }
      }, unfinishedMessage)
      if (result && !result.ok) notify(result.message)
      return result?.ok ? result.projectId : undefined
    },
  }
}
