import { describe, expect, it, vi } from 'vitest'
import type { CodeWorkbenchChanges, CodeWorkbenchConversation, CodeWorkbenchDomainEvent, CodeWorkbenchProject, CodeWorkbenchSnapshot } from '../../../core/code-workbench-contract'
import type { OutgoingMessage } from '../../pages/conversation/ConversationPage'
import { createFakeConversation, createFakeMessage, settle } from '../fake-bridge'
import { createCodeSession, type CodingApi } from './code-session'

const time = '2026-12-26T00:00:00.000Z'

function conversation(conversationId: string, change: Partial<CodeWorkbenchConversation> = {}): CodeWorkbenchConversation {
  return { conversationId, providerId: 'codex', title: conversationId, state: 'done', createdAt: time, updatedAt: time, ...change }
}

function project(projectId: string, conversations: readonly CodeWorkbenchConversation[] = [], layout: CodeWorkbenchProject['layout'] = null): CodeWorkbenchProject {
  return { projectId, name: projectId, folderLabel: projectId, conversations, layout, lastUsedAt: time }
}

function ok<T>(data: T) {
  return { ok: true, data } as const
}

function refused(code: string, customerMessage: string) {
  return { ok: false, error: { code, customerMessage, retryable: false } } as never
}

function holdReply() {
  let release!: () => void
  const waiting = new Promise<void>((resolve) => { release = resolve })
  return { waiting, release }
}

function createFixture(snapshot: CodeWorkbenchSnapshot = { projects: [project('shop', [conversation('a'), conversation('b')])], tasks: [] }, change: Partial<CodingApi> = {}) {
  let emit: (event: CodeWorkbenchDomainEvent) => void = () => undefined
  const unsubscribe = vi.fn()
  const api = {
    getWorkspace: vi.fn(async () => ok(snapshot)),
    addProject: vi.fn(async () => ok({ canceled: false, project: project('new') })),
    removeProject: vi.fn(async () => ok({ removed: true as const })),
    restoreProject: vi.fn(async () => ok({ restored: true as const })),
    createConversation: vi.fn(async () => ok({ conversationId: 'fresh' })),
    openConversation: vi.fn(async () => ok({ resumed: false })),
    saveLayout: vi.fn(async () => ok({ saved: true as const })),
    openFolder: vi.fn(async () => ok({ opened: true as const })),
    listChanges: vi.fn(async (): Promise<ReturnType<typeof ok<CodeWorkbenchChanges>>> => ok({ status: 'ready', truncated: false, files: [{ changeId: 'c1', name: 'a.txt', kind: 'modified', added: 1, removed: 0, lines: [], viewed: false }] })),
    setChangeViewed: vi.fn(async ({ viewed }: { readonly viewed: boolean }) => ok({ viewed })),
    addTask: vi.fn(async () => refused('SAVE_FAILED', '保存失败')),
    setTaskDone: vi.fn(async () => refused('SAVE_FAILED', '保存失败')),
    assignTask: vi.fn(async () => ok({ projectId: 'shop', conversationId: 'fresh' })),
    subscribe: vi.fn((listener: typeof emit) => { emit = listener; return unsubscribe }),
    ...change,
  } satisfies CodingApi
  const conversations: Record<string, { status: string; detail?: ReturnType<typeof createFakeConversation>; outgoing?: OutgoingMessage }> = {}
  const chat = {
    open: vi.fn((id: string) => { conversations[id] = { status: 'ready', detail: createFakeConversation(id) } }),
    reload: vi.fn(async (): Promise<void> => undefined),
    say: vi.fn(),
    retry: vi.fn(),
    resend: vi.fn(),
    setText: vi.fn(),
    getState: () => ({ conversations }) as never,
  }
  const timers = new Set<() => void>()
  const notify = vi.fn()
  const session = createCodeSession({
    chat, notify, now: () => new Date(time),
    setTimer(callback) {
      timers.add(callback)
      return () => { timers.delete(callback) }
    },
  })
  return {
    session, api, chat, conversations, notify, timers, unsubscribe,
    emit: (next: CodeWorkbenchSnapshot) => emit({ type: 'workspace-changed', sessionRevision: 1, snapshot: next }),
    runTimers() {
      for (const callback of [...timers]) {
        timers.delete(callback)
        callback()
      }
    },
    layout: (projectId = 'shop') => session.layoutOf(session.getState().snapshot.projects.find((candidate) => candidate.projectId === projectId)!),
  }
}

describe('coding page session', () => {
  it('opens a project folder once until completion and drops an error after reconnecting', async () => {
    const { session, api, notify } = createFixture()
    const disconnect = session.connect(api)
    const first = session.openFolder('shop')
    const repeated = session.openFolder('shop')
    const other = session.openFolder('other')
    await Promise.all([first, repeated, other])
    expect(api.openFolder).toHaveBeenCalledTimes(2)
    await session.openFolder('shop')
    expect(api.openFolder).toHaveBeenCalledTimes(3)
    disconnect()
    const fail = session.connect({ ...api, openFolder: async () => refused('SAVE_FAILED', '上次连接的错误') })
    const old = session.openFolder('shop')
    fail()
    const stop = session.connect(api)
    await Promise.all([old, session.openFolder('shop')])
    expect(api.openFolder).toHaveBeenCalledTimes(4)
    expect(notify).not.toHaveBeenCalled()
    stop()
  })

  it('starts from the saved windows, and from the unfinished conversations when nothing was saved', async () => {
    const saved = { windowIds: ['b'], panel: 'changes' as const, panelWidth: 400 }
    const { session, api, layout } = createFixture({
      projects: [project('shop', [conversation('a'), conversation('b')], saved), project('site', [conversation('c'), conversation('d', { state: 'running' }), conversation('e', { state: 'awaiting-approval' })])], tasks: [],
    })
    session.connect(api)
    await settle()
    expect(layout()).toMatchObject(saved)
    expect(layout('site').windowIds).toEqual(['e', 'd'])
  })

  it('saves the windows once after the last change, and right away when the page closes', async () => {
    const { session, api, runTimers, timers } = createFixture()
    const disconnect = session.connect(api)
    await settle()
    for (const panelWidth of [400.4, 410, 420.6]) session.setLayout('shop', { windowIds: ['a'], views: {}, panel: 'web', panelWidth })
    expect(api.saveLayout).not.toHaveBeenCalled()
    runTimers()
    expect(vi.mocked(api.saveLayout).mock.calls).toEqual([[{ projectId: 'shop', layout: { windowIds: ['a'], panelWidth: 421 } }]])
    session.setLayout('shop', { windowIds: ['b'], views: {} })
    disconnect()
    expect(api.saveLayout).toHaveBeenLastCalledWith({ projectId: 'shop', layout: { windowIds: ['b'] } })
    expect(timers.size).toBe(0)
  })

  it('takes a new conversation into the windows, and shows why one could not be opened', async () => {
    const { session, api, layout, notify } = createFixture()
    session.connect(api)
    await settle()
    expect(await Promise.all([session.startConversation('shop', 'claude'), session.startConversation('shop', 'claude')])).toEqual(['fresh', undefined])
    expect(api.createConversation).toHaveBeenCalledTimes(1)
    expect(layout()).toMatchObject({ windowIds: ['a', 'fresh'], focusedId: 'fresh' })
    vi.mocked(api.createConversation).mockResolvedValueOnce(refused('TOOL_UNAVAILABLE', '尚未安装 Codex'))
    expect(await session.startConversation('shop', 'codex')).toBeUndefined()
    expect(notify).toHaveBeenCalledExactlyOnceWith('尚未安装 Codex')
  })

  it('hands an old conversation back to the conversation service once before anything is read', async () => {
    const { session, api, chat } = createFixture()
    vi.mocked(api.openConversation).mockResolvedValue(ok({ resumed: true }))
    session.connect(api)
    expect(await Promise.all([session.prepare('shop', 'a'), session.prepare('shop', 'a')])).toEqual([true, true])
    expect(api.openConversation).toHaveBeenCalledTimes(1)
    expect(chat.open).toHaveBeenCalledExactlyOnceWith('a')
    expect(session.getState().opened.a).toEqual({ status: 'ready', resumed: true })

    vi.mocked(api.openConversation).mockResolvedValueOnce(refused('FOLDER_MISSING', '无法使用该文件夹'))
    expect(await session.prepare('shop', 'b')).toBe(false)
    expect(session.getState().opened.b).toEqual({ status: 'failed', text: '无法使用该文件夹' })
    expect(chat.open).toHaveBeenCalledTimes(1)
    expect(await session.prepare('shop', 'b')).toBe(true)
  })

  it('says continue exactly once per click, and nothing when the conversation cannot be read', async () => {
    const { session, api, chat, conversations, notify } = createFixture()
    session.connect(api)
    await settle()
    await Promise.all([session.resume('shop', 'a'), session.resume('shop', 'a')])
    expect(chat.say.mock.calls).toEqual([['a', '继续']])
    chat.open.mockImplementation((id) => { conversations[id] = { status: 'failed' } })
    await session.resume('shop', 'b')
    vi.mocked(api.openConversation).mockResolvedValueOnce(refused('FOLDER_MISSING', '无法使用该文件夹'))
    await session.resume('shop', 'c')
    expect(chat.say).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it('sends the last words again when nothing had been done, and says so when they are gone', async () => {
    const { session, api, chat, conversations, notify } = createFixture({ projects: [project('shop', [conversation('a', { state: 'failed', hasProgress: false }), conversation('b', { state: 'failed', hasProgress: false })])], tasks: [] })
    session.connect(api)
    await settle()
    const asked = createFakeMessage('m1', 't1', 'user', '把首页改成蓝色')
    chat.open.mockImplementationOnce((id) => { conversations[id] = { status: 'ready', detail: createFakeConversation(id, { messages: [asked], lastStopReason: 'network-disconnected', lastStopHasProgress: false }) } })
    await Promise.all([session.resume('shop', 'a'), session.resume('shop', 'a')])
    expect(chat.retry.mock.calls).toEqual([['a', 't1']])
    expect(notify).not.toHaveBeenCalled()
    await session.resume('shop', 'b')
    expect(notify).toHaveBeenCalledExactlyOnceWith('原来的内容无法显示，请重新输入')
    expect(chat.say).not.toHaveBeenCalled()
    expect(chat.retry).toHaveBeenCalledTimes(1)
  })

  it('does not open or resume a conversation after leaving while it is being restored', async () => {
    const { session, api, chat, notify } = createFixture()
    const leave = session.connect(api)
    await settle()
    const old = session.resume('shop', 'a')
    expect(api.openConversation).toHaveBeenCalledOnce()
    leave()
    await old
    expect(chat.open).not.toHaveBeenCalled()
    expect(chat.reload).not.toHaveBeenCalled()
    expect(chat.say).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it.each(['say', 'retry', 'resend'] as const)('drops a pending %s on leaving during reload and waits for another click', async (action) => {
    const { session, api, chat, conversations, notify } = createFixture()
    const leave = session.connect(api)
    await session.prepare('shop', 'a')
    if (action === 'retry') {
      conversations.a.detail = createFakeConversation('a', {
        messages: [createFakeMessage('m1', 't1', 'user', '改首页颜色')],
        lastStopReason: 'network-disconnected', lastStopHasProgress: false,
      })
    }
    if (action === 'resend') conversations.a.outgoing = { text: '改首页颜色', attachments: [], status: { kind: 'unsent' } }
    const reply = holdReply()
    chat.reload.mockReturnValueOnce(reply.waiting)
    const old = session.resume('shop', 'a')
    await settle()
    expect(chat.reload).toHaveBeenCalledExactlyOnceWith('a')
    leave()
    const leaveAgain = session.connect(api)
    reply.release()
    await old
    expect(chat.say).not.toHaveBeenCalled()
    expect(chat.retry).not.toHaveBeenCalled()
    expect(chat.resend).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
    await session.resume('shop', 'a')
    leaveAgain()
    expect(chat[action]).toHaveBeenCalledOnce()
  })

  it('lets a new visit resume the same conversation while an old opening is still pending', async () => {
    const { session, api, chat, notify } = createFixture()
    const oldReply = holdReply()
    const newReply = holdReply()
    vi.mocked(api.openConversation)
      .mockImplementationOnce(async () => { await oldReply.waiting; return refused('CONVERSATION_NOT_FOUND', '之前的错误') })
      .mockImplementationOnce(async () => { await newReply.waiting; return ok({ resumed: true }) })
    const leave = session.connect(api)
    await settle()
    const old = session.resume('shop', 'a')
    leave()
    session.connect(api)
    const current = session.resume('shop', 'a')
    expect(api.openConversation).toHaveBeenCalledTimes(2)
    oldReply.release()
    await old
    expect(notify).not.toHaveBeenCalled()
    expect(session.getState().opened.a.status).toBe('opening')
    const duplicate = session.resume('shop', 'a')
    const opening = session.prepare('shop', 'a')
    newReply.release()
    await Promise.all([current, duplicate, opening])
    expect(api.openConversation).toHaveBeenCalledTimes(2)
    expect(chat.say).toHaveBeenCalledExactlyOnceWith('a', '继续')
  })

  it('does not open a window or schedule a layout save for an assignment received after leaving', async () => {
    const { session, api, chat, timers } = createFixture()
    const leave = session.connect(api)
    await settle()
    const old = session.assignTask('t1', 'claude')
    leave()
    session.connect(api)
    expect(await old).toBeUndefined()
    expect(timers.size).toBe(0)
    expect(api.openConversation).not.toHaveBeenCalled()
    expect(chat.open).not.toHaveBeenCalled()
  })

  it('does not overwrite the composer if an assigned conversation opens after leaving', async () => {
    const { session, api, chat, timers } = createFixture({
      projects: [project('shop')], tasks: [{ taskId: 't1', projectId: 'shop', title: '改首页颜色', state: 'todo', updatedAt: time }],
    })
    const reply = holdReply()
    vi.mocked(api.openConversation).mockImplementationOnce(async () => { await reply.waiting; return ok({ resumed: false }) })
    const leave = session.connect(api)
    await settle()
    const old = session.assignTask('t1', 'claude')
    await settle()
    expect(api.openConversation).toHaveBeenCalledOnce()
    leave()
    session.connect(api)
    reply.release()
    expect(await old).toBeUndefined()
    expect(chat.open).not.toHaveBeenCalled()
    expect(timers.size).toBe(0)
    await session.prepare('shop', 'fresh')
    expect(chat.setText).not.toHaveBeenCalled()
  })

  it('writes an assigned task into the composer without sending it', async () => {
    const { session, api, chat, layout } = createFixture({
      projects: [project('shop')], tasks: [{ taskId: 't1', projectId: 'shop', title: '改首页颜色', state: 'todo', updatedAt: time }],
    })
    session.connect(api)
    await settle()
    expect(await session.assignTask('t1', 'claude')).toBe('shop')
    expect(layout().focusedId).toBe('fresh')
    expect(chat.setText).toHaveBeenCalledExactlyOnceWith('fresh', '改首页颜色')
    expect(chat.say).not.toHaveBeenCalled()
  })

  it('still writes the assigned task once the conversation opens on a later try, and only then', async () => {
    const { session, api, chat } = createFixture({
      projects: [project('shop')], tasks: [{ taskId: 't1', projectId: 'shop', title: '改首页颜色', state: 'todo', updatedAt: time }],
    })
    vi.mocked(api.openConversation).mockResolvedValueOnce(refused('FOLDER_MISSING', '无法使用该文件夹'))
    session.connect(api)
    await settle()
    expect(await session.assignTask('t1', 'claude')).toBe('shop')
    expect(session.getState().opened.fresh).toEqual({ status: 'failed', text: '无法使用该文件夹' })
    expect(chat.setText).not.toHaveBeenCalled()
    expect(await session.prepare('shop', 'fresh')).toBe(true)
    await session.prepare('shop', 'fresh')
    expect(chat.setText).toHaveBeenCalledExactlyOnceWith('fresh', '改首页颜色')
  })

  it('tells the page whether a task was saved', async () => {
    const { session, api, notify } = createFixture()
    session.connect(api)
    await settle()
    expect(await session.addTask('shop', '改首页颜色')).toBe(false)
    expect(notify).toHaveBeenCalledExactlyOnceWith('保存失败')
    vi.mocked(api.addTask).mockResolvedValueOnce(ok({ taskId: 't1', projectId: 'shop', title: '改首页颜色', state: 'todo', updatedAt: time }) as never)
    expect(await session.addTask('shop', '改首页颜色')).toBe(true)
  })

  it('takes a removal back with the windows as they were, also after the page was left', async () => {
    const { session, api, notify } = createFixture()
    const disconnect = session.connect(api)
    await settle()
    session.setLayout('shop', { windowIds: ['b'], views: {} })
    const undo = await session.removeProject('shop')
    expect(api.saveLayout).toHaveBeenCalledExactlyOnceWith({ projectId: 'shop', layout: { windowIds: ['b'] } })
    expect(vi.mocked(api.saveLayout).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(api.removeProject).mock.invocationCallOrder[0])
    disconnect()
    await undo?.()
    expect(api.restoreProject).toHaveBeenCalledExactlyOnceWith({ projectId: 'shop' })
    expect(notify).not.toHaveBeenCalled()
  })

  it('offers no undo when a project was not removed, and says why', async () => {
    const { session, api, notify } = createFixture(undefined, { removeProject: async () => refused('PROJECT_BUSY', '项目里还有对话在进行') })
    session.connect(api)
    await settle()
    expect(await session.removeProject('shop')).toBeUndefined()
    expect(notify).toHaveBeenCalledExactlyOnceWith('项目里还有对话在进行')
  })

  it('keeps the changes on screen when a later reading fails, and takes back a mark that was not saved', async () => {
    const { session, api, notify } = createFixture()
    session.connect(api)
    await session.loadChanges('shop')
    vi.mocked(api.listChanges).mockResolvedValueOnce(refused('READ_FAILED', '读取失败'))
    await session.loadChanges('shop')
    const viewed = () => {
      const changes = session.getState().changes.shop
      return changes.status === 'ready' && changes.files[0].viewed
    }
    expect(viewed()).toBe(false)
    const marking = session.setViewed('shop', 'c1', true)
    expect(viewed()).toBe(true)
    await marking
    expect(viewed()).toBe(true)
    vi.mocked(api.setChangeViewed).mockResolvedValueOnce(refused('PROJECT_NOT_FOUND', '未找到这个项目'))
    await session.setViewed('shop', 'c1', false)
    expect(viewed()).toBe(true)
    expect(notify).toHaveBeenCalledExactlyOnceWith('未找到这个项目')

    vi.mocked(api.listChanges).mockResolvedValueOnce(refused('READ_FAILED', '读取失败'))
    await session.loadChanges('site')
    expect(session.getState().changes.site).toEqual({ status: 'failed' })
  })

  it('draws only the last reading of the changes, and reads again when a mark was made meanwhile', async () => {
    const { session, api } = createFixture()
    session.connect(api)
    const file = (viewed: boolean) => ({ changeId: 'c1', name: 'a.txt', kind: 'modified' as const, added: 1, removed: 0, lines: [], viewed })
    const answers: Array<(files: ReturnType<typeof file>[]) => void> = []
    vi.mocked(api.listChanges).mockImplementation(() => new Promise((resolve) => { answers.push((files) => resolve(ok({ status: 'ready', truncated: false, files }))) }))
    const names = () => {
      const changes = session.getState().changes.shop
      return changes.status === 'ready' ? changes.files.map(({ id, viewed }) => [id, viewed]) : changes.status
    }
    void session.loadChanges('shop')
    void session.loadChanges('shop')
    expect(names()).toBe('loading')
    answers[1]([file(false)])
    await settle()
    answers[0]([])
    await settle()
    expect(names()).toEqual([['c1', false]])

    void session.loadChanges('shop')
    const marking = session.setViewed('shop', 'c1', true)
    await settle()
    answers[2]([file(false)])
    await settle()
    expect(names()).toEqual([['c1', true]])
    answers[3]([file(true)])
    await marking
    expect(names()).toEqual([['c1', true]])
    expect(answers).toHaveLength(4)
  })

  it('never lets an older reading replace a newer event, and stays quiet while the sign-in changes', async () => {
    let answer!: (value: ReturnType<typeof ok<CodeWorkbenchSnapshot>>) => void
    const { session, api, emit, notify, unsubscribe } = createFixture(undefined, {
      getWorkspace: () => new Promise((resolve) => { answer = resolve }), addTask: async () => refused('ACCOUNT_SWITCHED', '登录已变化'),
    })
    const disconnect = session.connect(api)
    emit({ projects: [project('newer')], tasks: [] })
    answer(ok({ projects: [project('older')], tasks: [] }))
    await settle()
    expect(session.getState().snapshot.projects.map(({ projectId }) => projectId)).toEqual(['newer'])
    await session.addTask('newer', '一件事')
    expect(notify).not.toHaveBeenCalled()
    disconnect()
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('offers to read again when the projects could not be read', async () => {
    const { session, api } = createFixture()
    vi.mocked(api.getWorkspace).mockResolvedValueOnce(refused('READ_FAILED', '读取失败'))
    session.connect(api)
    await settle()
    expect(session.getState().status).toBe('failed')
    await session.reload()
    expect(session.getState().status).toBe('ready')
  })
})
