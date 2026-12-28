import type { CodeWorkbenchDomainService, CodeWorkbenchProject, CodeWorkbenchProviderId, CodeWorkbenchSnapshot } from '../../../core/code-workbench-contract'
import type { UiResult } from '../../../core/index'
import type { ChangesState } from '../../pages/code/ChangesPanel'
import { openProject, openWindow, type CodeWorkspaceState } from '../../pages/code/workspace-state'
import type { UiDomainApi } from '../bridge'
import type { ChatSession } from '../chat/chat-session'
import { createObservable } from '../observable'
import { createOpenActions } from '../open-actions'
import { toChangesState, toCodeProject, toLayout, toWorkspace } from './code-data'
import { decideTakeUp } from './take-up'

export type CodingApi = UiDomainApi<CodeWorkbenchDomainService>

export type OpenedConversation =
  | { readonly status: 'opening' }
  | { readonly status: 'failed'; readonly text: string }
  /** resumed：能接着聊，但以前的内容还给不出来。 */
  | { readonly status: 'ready'; readonly resumed: boolean }

export interface CodeSessionState {
  readonly status: 'loading' | 'failed' | 'ready'
  readonly snapshot: CodeWorkbenchSnapshot
  /** 这次打开以后摆过的。没有的照存着的那一份。 */
  readonly layouts: Readonly<Record<string, CodeWorkspaceState>>
  readonly changes: Readonly<Record<string, ChangesState>>
  readonly opened: Readonly<Record<string, OpenedConversation>>
}

export interface CodeSessionOptions {
  readonly chat: Pick<ChatSession, 'open' | 'reload' | 'say' | 'retry' | 'resend' | 'setText' | 'getState'>
  now(): Date
  notify(text: string): void
  /** 等一会再做，返回取消用的函数。 */
  setTimer(callback: () => void, delayMs: number): () => void
}

export const emptyCodeState: CodeSessionState = {
  status: 'loading', snapshot: { projects: [], tasks: [] }, layouts: {}, changes: {}, opened: {},
}

const unfinishedMessage = '操作未完成，请重试'
/** 拖窗口、拖分隔条时一秒能变几十次，停下来再存。 */
const saveDelayMs = 600
/** 从别的页面点开一段对话时还不知道能摆几个，先按最多的算；放不下的，画面自己会把它换到看得见的地方。 */
const mostSlots = 4

export type CodeSession = ReturnType<typeof createCodeSession>

/** 智能编程这一页的状态。对话里的事都交给对话那一份，这里只管项目、窗口、改动和任务。 */
export function createCodeSession({ chat, now, notify, setTimer }: CodeSessionOptions) {
  const store = createObservable<CodeSessionState>(emptyCodeState)
  const pendingSaves = new Map<string, () => void>()
  const opening = new Map<string, Promise<boolean>>()
  const resuming = new Set<string>()
  /** 指派时要写进输入框的那句话，对话打开了才写得进去。 */
  const drafts = new Map<string, string>()
  /** 每个项目正在等的那一次读改动，只认最后一次，晚到的旧结果不要。 */
  let changeReads = new Map<string, symbol>()
  let api: CodingApi | null = null
  const folders = createOpenActions()
  let reads = 0
  let choosing = false
  let starting = false

  function update(change: Partial<CodeSessionState>) {
    store.setState((current) => ({ ...current, ...change }))
  }

  async function ask<T>(run: (coding: CodingApi) => Promise<UiResult<T, string>>, fallback: CodingApi | null = null): Promise<UiResult<T, string>> {
    const unfinished = { ok: false, error: { code: 'NO_ANSWER', customerMessage: unfinishedMessage, retryable: true } } as const
    const coding = api ?? fallback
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

  async function reload(): Promise<void> {
    const read = reads += 1
    if (store.getState().status === 'failed') update({ status: 'loading' })
    const result = await ask((coding) => coding.getWorkspace())
    if (read !== reads) return
    if (result.ok) update({ status: 'ready', snapshot: result.data })
    else if (store.getState().status !== 'ready' && result.error.code !== 'ACCOUNT_SWITCHED') update({ status: 'failed' })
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

  /** 读内容之前先请主程序把这段对话接回来。几处同时要，只接一次。 */
  function prepare(projectId: string, conversationId: string): Promise<boolean> {
    if (store.getState().opened[conversationId]?.status === 'ready') return Promise.resolve(true)
    const known = opening.get(conversationId)
    if (known) return known
    noteOpened(conversationId, { status: 'opening' })
    const run = ask((coding) => coding.openConversation({ projectId, conversationId })).then((result) => {
      noteOpened(conversationId, result.ok ? { status: 'ready', resumed: result.data.resumed } : { status: 'failed', text: result.error.customerMessage })
      if (!result.ok) {
        // 对话已经删掉的，这一格跟着没了，得说一声。
        if (result.error.code === 'CONVERSATION_NOT_FOUND') notify(result.error.customerMessage)
        return false
      }
      chat.open(conversationId)
      const draft = drafts.get(conversationId)
      drafts.delete(conversationId)
      if (draft !== undefined) chat.setText(conversationId, draft)
      return true
    }).finally(() => opening.delete(conversationId))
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
    else if (result.error.code === 'FOLDER_MISSING') putChanges(projectId, { status: 'failed', text: result.error.customerMessage })
    else putChanges(projectId, { status: 'failed' })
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
    clearChanges,

    /** 接上这一次登录的接口。同一个人重新登录会再来一次，已经打开的不动。 */
    connect(next: CodingApi): () => void {
      folders.reset()
      api = next
      const unsubscribe = next.subscribe(({ snapshot }) => {
        // 比正在读的那一份新。
        reads += 1
        update({ status: 'ready', snapshot })
      })
      void reload()
      return () => {
        unsubscribe()
        for (const projectId of [...pendingSaves.keys()]) void save(projectId)
        reads += 1
        if (api === next) {
          api = null
          folders.reset()
          clearChanges()
        }
      }
    },

    async addProject(): Promise<string | undefined> {
      if (choosing) return undefined
      choosing = true
      const result = await ask((coding) => coding.addProject())
      choosing = false
      const project = take(result)?.project
      if (!project) return undefined
      // 主程序会再发一份完整的；它还没到时，先让新加的这个出来。
      if (!findProject(project.projectId)) store.setState((current) => ({ ...current, snapshot: { ...current.snapshot, projects: [project, ...current.snapshot.projects] } }))
      return project.projectId
    },

    /** 移除成了就给一个撤销用的函数。客户离开这一页以后再点撤销也要管用，所以记着当时的接口。 */
    async removeProject(projectId: string): Promise<(() => Promise<void>) | undefined> {
      const coding = api
      // 刚挪过的窗口先存下来，撤销以后还是那个摆法。
      if (pendingSaves.has(projectId)) await save(projectId)
      if (!take(await ask((current) => current.removeProject({ projectId })))) return undefined
      return async () => { take(await ask((current) => current.restoreProject({ projectId }), coding)) }
    },

    async startConversation(projectId: string, providerId: CodeWorkbenchProviderId): Promise<string | undefined> {
      // 连点两下只开一格。
      if (starting) return undefined
      starting = true
      const conversationId = take(await ask((coding) => coding.createConversation({ projectId, providerId })))?.conversationId
      starting = false
      if (conversationId !== undefined) show(projectId, conversationId)
      return conversationId
    },

    /** 让断在半路的接着做：做过事的说「继续」，没做过事的把原话再发一次。点一次只发一句，正在接的时候再点不算。 */
    async resume(projectId: string, conversationId: string): Promise<void> {
      if (resuming.has(conversationId)) return
      resuming.add(conversationId)
      try {
        show(projectId, conversationId)
        if (!await prepare(projectId, conversationId)) return
        await chat.reload(conversationId)
        const view = chat.getState().conversations[conversationId]
        if (view?.status !== 'ready') return notify(unfinishedMessage)
        const known = store.getState().snapshot.projects.flatMap(({ conversations }) => conversations).find((entry) => entry.conversationId === conversationId)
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
          putChanges(projectId, { status: 'failed', text: result.error.customerMessage })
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
      return take(await ask((coding) => coding.addTask({ projectId, title }))) !== undefined
    },

    async setTaskDone(taskId: string, done: boolean): Promise<void> {
      take(await ask((coding) => coding.setTaskDone({ taskId, done })))
    },

    /** 开一段新对话，把任务写进输入框。发不发由客户定。 */
    async assignTask(taskId: string, providerId: CodeWorkbenchProviderId): Promise<string | undefined> {
      const title = store.getState().snapshot.tasks.find((task) => task.taskId === taskId)?.title
      const assigned = take(await ask((coding) => coding.assignTask({ taskId, providerId })))
      if (!assigned) return undefined
      const { projectId, conversationId } = assigned
      if (title !== undefined) drafts.set(conversationId, title)
      show(projectId, conversationId)
      await prepare(projectId, conversationId)
      return projectId
    },
  }
}
