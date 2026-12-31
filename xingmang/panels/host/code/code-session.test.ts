import { describe, expect, it, vi } from 'vitest'
import type { AgentsDomainEvent, AgentToolId, AgentToolStatus } from '../../../core/agents-contract'
import type { CodeWorkbenchChanges, CodeWorkbenchConversation, CodeWorkbenchDomainEvent, CodeWorkbenchProject, CodeWorkbenchSnapshot } from '../../../core/code-workbench-contract'
import type { OutgoingMessage } from '../../pages/conversation/ConversationPage'
import { createChatSession, type ChatSession } from '../chat/chat-session'
import { createFakeBridge, createFakeConversation, createFakeMessage, createFakeProvider, settle } from '../fake-bridge'
import { blankSnapshot } from '../pages/agents-view'
import { createCodeSession, taskRestoreRetriesOf, watchCodeActivity, type CodingApi } from './code-session'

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
    addTask: vi.fn<CodingApi['addTask']>(async () => refused('SAVE_FAILED', '保存失败')),
    removeTasks: vi.fn<CodingApi['removeTasks']>(async () => ok({ removed: 1, undoId: 'undo-1' })),
    restoreTasks: vi.fn<CodingApi['restoreTasks']>(async () => ok({ restored: 1 })),
    setTaskDone: vi.fn(async () => refused('SAVE_FAILED', '保存失败')),
    assignTask: vi.fn(async () => ok({ projectId: 'shop', conversationId: 'fresh' })),
    subscribe: vi.fn((listener: typeof emit) => { emit = listener; return unsubscribe }),
    ...change,
  } satisfies CodingApi
  const conversations: Record<string, { status: string; detail?: ReturnType<typeof createFakeConversation>; outgoing?: OutgoingMessage }> = {}
  const chat = {
    open: vi.fn((id: string) => { conversations[id] = { status: 'ready', detail: createFakeConversation(id) } }),
    reload: vi.fn<ChatSession['reload']>(async () => ({ ok: true })),
    reloadCatalog: vi.fn(async (): Promise<void> => undefined),
    say: vi.fn(),
    retry: vi.fn(),
    resend: vi.fn(),
    setText: vi.fn(),
    getState: vi.fn(() => ({ conversations, options: ['dsh', 'codex', 'claude'].map((id) => createFakeProvider(id)) }) as never),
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

describe('coding activity outside the workspace', () => {
  it('counts busy conversations across projects and keeps questions separate from approvals', async () => {
    const { api, emit } = createFixture({
      projects: [
        project('shop', [conversation('a', { state: 'running' }), conversation('b', { state: 'awaiting-approval' })]),
        project('docs', [conversation('c', { state: 'awaiting-answer' }), conversation('d', { state: 'running' })]),
      ],
      tasks: [],
    })
    const changed = vi.fn()
    const stop = watchCodeActivity(api, changed)
    await settle()
    expect(changed).toHaveBeenCalledWith({ running: 2, waiting: 2, label: '2 条运行中，1 条待确认，1 条待回答' })
    emit({ projects: [project('shop', [conversation('a', { state: 'stopped' }), conversation('b', { state: 'failed' }), conversation('c')])], tasks: [] })
    expect(changed).toHaveBeenLastCalledWith(undefined)
    stop()
  })

  it('ignores a stale first read and stops listening when the account changes', async () => {
    const { waiting, release } = holdReply()
    const { api, emit, unsubscribe } = createFixture(undefined, {
      getWorkspace: async () => { await waiting; return ok({ projects: [], tasks: [] }) },
    })
    const changed = vi.fn()
    const stop = watchCodeActivity(api, changed)
    emit({ projects: [project('shop', [conversation('a', { state: 'running' })])], tasks: [] })
    release()
    await settle()
    expect(changed).toHaveBeenLastCalledWith({ running: 1, waiting: 0, label: '1 条运行中' })
    stop()
    emit({ projects: [], tasks: [] })
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(changed).toHaveBeenCalledOnce()
  })
})

const installing = { kind: 'running', task: 'install', step: 'install', percent: null, cancellable: true } as const
const installed = { kind: 'installed', version: '1', updateVersion: null } as const

function createInstallFixture(initial: AgentToolStatus = { kind: 'not-installed' }) {
  const fixture = createFixture()
  const stop = fixture.session.connect(fixture.api)
  let emit: (event: AgentsDomainEvent) => void = () => undefined
  const unsubscribe = vi.fn()
  const blank = blankSnapshot('checking')
  let snapshot = { ...blank, tools: blank.tools.map((tool) => ({ ...tool, status: initial })) }
  const agents = {
    getSnapshot: vi.fn(async () => ok(snapshot)),
    install: vi.fn(async () => ok({ accepted: true as const })),
    subscribe: vi.fn((listener: typeof emit) => { emit = listener; return unsubscribe }),
  }
  function change(status: AgentToolStatus, id: AgentToolId = 'deepseek') {
    snapshot = { ...snapshot, tools: snapshot.tools.map((tool) => tool.id === id ? { ...tool, status } : tool) }
    emit({ type: 'snapshot-changed', sessionRevision: 1, snapshot })
  }
  return { ...fixture, agents, stop, unsubscribe, change, event: (event: AgentsDomainEvent) => emit(event) }
}

describe('install and open a coding tool', () => {
  it('waits for the selected tool, verifies chat readiness and opens only one empty conversation', async () => {
    const { session, agents, api, chat, change, unsubscribe, event } = createInstallFixture()
    const first = session.installAndOpen('shop', 'dsh', agents)
    const again = session.installAndOpen('shop', 'dsh', agents)
    await settle()
    expect(agents.install).toHaveBeenCalledExactlyOnceWith({ toolIds: ['deepseek'] })
    expect(session.getState().installing).toBe('dsh')
    change(installing)
    change(installed, 'codex')
    event({ type: 'notice', sessionRevision: 1, toolId: 'deepseek', tone: 'success', message: '已装好' })
    await settle()
    expect(api.createConversation).not.toHaveBeenCalled()
    change(installed)
    change(installed)
    expect(await Promise.all([first, again])).toEqual(['shop', undefined])
    expect(chat.reloadCatalog).toHaveBeenCalledTimes(1)
    expect(api.createConversation).toHaveBeenCalledExactlyOnceWith({ projectId: 'shop', providerId: 'dsh' })
    expect(api.addProject).not.toHaveBeenCalled()
    expect(chat.say).not.toHaveBeenCalled()
    expect(session.getState().installing).toBeUndefined()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('follows an existing install and asks for a project only when the tool is ready', async () => {
    const { session, agents, api, change } = createInstallFixture(installing)
    const run = session.installAndOpen(undefined, 'claude', agents)
    await settle()
    expect(agents.install).not.toHaveBeenCalled()
    expect(api.addProject).not.toHaveBeenCalled()
    change(installed, 'claude')
    expect(await run).toBe('new')
    expect(api.createConversation).toHaveBeenCalledExactlyOnceWith({ projectId: 'new', providerId: 'claude' })
  })

  it('stops on a failed install, allows a retry and does not open after cancellation', async () => {
    const { session, agents, api, notify, change } = createInstallFixture()
    const first = session.installAndOpen(undefined, 'dsh', agents)
    await settle()
    change(installing)
    change({ kind: 'failed', task: 'install', shortLabel: '安装失败', title: '安装失败', detail: '请检查网络' })
    expect(await first).toBeUndefined()
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('请检查网络'))
    const retry = session.installAndOpen(undefined, 'dsh', agents)
    await settle()
    expect(agents.install).toHaveBeenCalledTimes(2)
    change(installing)
    change({ kind: 'not-installed' })
    expect(await retry).toBeUndefined()
    expect(api.addProject).not.toHaveBeenCalled()
    expect(api.createConversation).not.toHaveBeenCalled()
    expect(session.getState().installing).toBeUndefined()
  })

  it('does not retry an install that requires a computer restart', async () => {
    const { session, agents, notify } = createInstallFixture({ kind: 'failed', reason: 'needs-restart', task: 'install', shortLabel: '未完成', title: '未完成', detail: '需要处理' })
    const run = session.installAndOpen('shop', 'codex', agents)
    await settle()
    expect(agents.install).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('需要处理'))
    expect(await run).toBeUndefined()
  })

  it('stops when administrator rights are missing and lets the customer explicitly retry', async () => {
    const { session, agents, change, notify } = createInstallFixture()
    const run = session.installAndOpen('shop', 'codex', agents)
    await settle()
    change(installing, 'codex')
    change({ kind: 'failed', reason: 'administrator-required', task: 'install', shortLabel: '未完成', title: '未完成', detail: '需要管理员账号' }, 'codex')
    expect(await run).toBeUndefined()
    expect(agents.install).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('需要管理员账号'))
    const retry = session.installAndOpen('shop', 'codex', agents)
    await settle()
    expect(agents.install).toHaveBeenCalledTimes(2)
    change(installing, 'codex')
    change(installed, 'codex')
    expect(await retry).toBe('shop')
  })

  it('ends a failed attempt even if no progress was received before the failure', async () => {
    const { session, agents, notify, change } = createInstallFixture()
    const run = session.installAndOpen('shop', 'dsh', agents)
    await settle()
    change({ kind: 'failed', task: 'install', shortLabel: '余额不足', title: '余额不足', detail: '请充值后重试' })
    await settle()
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('请充值后重试'))
    expect(await run).toBeUndefined()
  })

  it('keeps a refusal or a configuration problem from opening a project', async () => {
    const { session, agents, api, notify, change, event } = createInstallFixture()
    agents.install.mockResolvedValueOnce(refused('NOT_SUPPORTED', '暂时无法安装'))
    expect(await session.installAndOpen('shop', 'codex', agents)).toBeUndefined()
    expect(notify).toHaveBeenCalledWith('暂时无法安装')
    const retry = session.installAndOpen('shop', 'codex', agents)
    await settle()
    change(installing, 'codex')
    event({ type: 'notice', sessionRevision: 1, toolId: 'codex', tone: 'problem', message: '账号尚未配置' })
    change(installed, 'codex')
    expect(await retry).toBeUndefined()
    expect(notify).toHaveBeenCalledWith('账号尚未配置')
    expect(api.createConversation).not.toHaveBeenCalled()
  })

  it('requires the refreshed catalog to allow the target even if it is installed', async () => {
    const { session, agents, api, chat, notify } = createInstallFixture(installed)
    chat.getState.mockReturnValue({ options: [createFakeProvider('claude', { availability: 'not-configured' })] } as never)
    expect(await session.installAndOpen('shop', 'claude', agents)).toBeUndefined()
    expect(agents.install).not.toHaveBeenCalled()
    expect(chat.reloadCatalog).toHaveBeenCalledTimes(1)
    expect(api.createConversation).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it('explains why the freshly installed tool cannot open a conversation', async () => {
    const { session, agents, api, chat, notify } = createInstallFixture(installed)
    const unavailableReason = '当前账号与这个工具没有共同可用的模型。'
    chat.getState.mockReturnValue({ options: [createFakeProvider('claude', { availability: 'not-configured', unavailableReason })] } as never)
    expect(await session.installAndOpen('shop', 'claude', agents)).toBeUndefined()
    expect(notify).toHaveBeenCalledExactlyOnceWith(unavailableReason)
    expect(api.createConversation).not.toHaveBeenCalled()
  })

  it('drops late events after leaving the tools page or changing accounts', async () => {
    const { session, agents, api, change, stop, unsubscribe, notify } = createInstallFixture()
    const first = session.installAndOpen('shop', 'dsh', agents)
    await settle()
    session.cancelInstallOpen()
    change(installed)
    expect(await first).toBeUndefined()
    const second = session.installAndOpen('shop', 'claude', agents)
    await settle()
    stop()
    session.connect(api)
    change(installed, 'claude')
    expect(await second).toBeUndefined()
    expect(unsubscribe).toHaveBeenCalledTimes(2)
    expect(api.createConversation).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it('does not open a stale project if the user changes tools while the catalog is refreshing', async () => {
    const { session, agents, api, chat, change } = createInstallFixture()
    let ready = () => {}
    chat.reloadCatalog.mockImplementationOnce(() => new Promise<void>((resolve) => { ready = resolve }))
    const first = session.installAndOpen('shop', 'claude', agents)
    await settle()
    expect(agents.install).toHaveBeenCalledWith({ toolIds: ['claude'] })
    change(installed, 'claude')
    await settle()
    const second = session.installAndOpen('shop', 'codex', agents)
    ready()
    await settle()
    expect(await first).toBeUndefined()
    expect(session.getState().installing).toBe('codex')
    change(installed, 'codex')
    expect(await second).toBe('shop')
    expect(api.createConversation).toHaveBeenCalledExactlyOnceWith({ projectId: 'shop', providerId: 'codex' })
  })
})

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

  it('opens the interrupted conversation without sending a new or repeated message on an empty restart', async () => {
    const { session, api, chat, conversations, layout } = createFixture({
      projects: [project('shop', [conversation('a', { state: 'failed' }), conversation('b', { state: 'failed', hasProgress: true })])], tasks: [],
    })
    session.connect(api)
    await settle()
    chat.open.mockImplementationOnce((id) => {
      conversations[id] = { status: 'ready', detail: createFakeConversation(id, { lastStopReason: 'app-restarted', lastStopHasProgress: true, lastStopRequestSent: true }) }
    })
    for (const id of ['a', 'b']) {
      await session.resume('shop', id)
      expect(layout().focusedId).toBe(id)
      expect(chat.reload).toHaveBeenCalledWith(id)
    }
    expect(chat.say).not.toHaveBeenCalled()
    expect(chat.retry).not.toHaveBeenCalled()
    expect(chat.resend).not.toHaveBeenCalled()
  })

  it.each([
    [true, false], [true, true], [false, false], [false, true],
  ] as const)('takes up only the stopped turn on a double click (missing: %s, progress: %s)', async (missing, progress) => {
    const { session, api, chat, conversations, layout, notify } = createFixture({
      projects: [project('shop', [conversation('a', { state: 'stopped', hasProgress: progress })])], tasks: [],
    })
    session.connect(api)
    await settle()
    const messages = [
      createFakeMessage('m1', 't1', 'user', '写甲的说明'),
      createFakeMessage('m2', 't1', 'assistant', '甲的说明写好了'),
      ...(!missing ? [createFakeMessage('m3', 't2', 'user', '核对乙的字数')] : []),
      {
        ...createFakeMessage('m4', 't2', missing ? 'system' : 'assistant', !missing && progress ? '已核对第一段' : ''),
        status: 'stopped' as const, stopReason: 'user-stopped' as const, hasProgress: progress, requestSent: progress,
        ...(missing && { historyMissing: true as const }),
      },
    ]
    chat.reload.mockImplementationOnce(async () => {
      conversations.a = { status: 'ready', detail: createFakeConversation('a', {
        messages, lastStopReason: 'user-stopped', lastStopHasProgress: progress, lastStopRequestSent: progress,
      }) }
      return { ok: true }
    })
    await Promise.all([session.resume('shop', 'a'), session.resume('shop', 'a')])
    expect(layout().focusedId).toBe('a')
    expect(chat.reload).toHaveBeenCalledExactlyOnceWith('a')
    expect(chat.retry.mock.calls).toEqual(!missing && !progress ? [['a', 't2']] : [])
    expect(chat.say.mock.calls).toEqual(!missing && progress ? [['a', '继续']] : [])
    expect(chat.resend).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it('only opens a stale continue button if the workbench reports an unconfirmed send during reload', async () => {
    const { session, api, chat, conversations, emit } = createFixture({
      projects: [project('shop', [conversation('a', { state: 'failed', hasProgress: true })])], tasks: [],
    })
    session.connect(api)
    await settle()
    const messages = [createFakeMessage('m1', 't1', 'user', '改首页'), createFakeMessage('m2', 't1', 'assistant', '改了导航')]
    chat.reload.mockImplementationOnce(async () => {
      emit({ projects: [project('shop', [conversation('a', { state: 'failed' })])], tasks: [] })
      conversations.a = { status: 'ready', detail: createFakeConversation('a', { messages, lastStopReason: 'network-disconnected', lastStopHasProgress: true }) }
      return { ok: true }
    })
    await session.resume('shop', 'a')
    expect(chat.open).toHaveBeenCalledWith('a')
    expect(chat.say).not.toHaveBeenCalled()
    expect(chat.retry).not.toHaveBeenCalled()
    expect(chat.resend).not.toHaveBeenCalled()
  })

  it.each(['CHAT_ALLOWANCE_LIMIT', 'SUBSCRIPTION_LIMIT', 'MODEL_TEMPORARILY_UNAVAILABLE'] as const)('opens the reason even if a stale button asks to continue after %s', async code => {
    const { session, api, chat, conversations, layout } = createFixture({
      projects: [project('shop', [conversation('a', { state: 'failed', hasProgress: true })])], tasks: [],
    })
    session.connect(api)
    await settle()
    const messages = [
      createFakeMessage('m1', 't1', 'user', '改首页'),
      createFakeMessage('m2', 't1', 'assistant', '改了导航'),
      { ...createFakeMessage('m3', 't1', 'system', ''), status: 'failed' as const, hasProgress: true, requestSent: true, failure: { code, customerMessage: '请先核对原因', retryable: true } },
    ]
    chat.reload.mockImplementationOnce(async () => {
      conversations.a = { status: 'ready', detail: createFakeConversation('a', { messages, lastStopHasProgress: true }) }
      return { ok: true }
    })
    await session.resume('shop', 'a')
    expect(layout().focusedId).toBe('a')
    expect(chat.say).not.toHaveBeenCalled()
    expect(chat.retry).not.toHaveBeenCalled()
    expect(chat.resend).not.toHaveBeenCalled()
  })

  it.each(['CHAT_ALLOWANCE_LIMIT', 'SUBSCRIPTION_LIMIT', 'MODEL_TEMPORARILY_UNAVAILABLE'] as const)('does not resume a previous turn when a pending %s disappears during reload', async code => {
    const { session, api, chat, conversations } = createFixture()
    session.connect(api)
    await settle()
    const messages = [createFakeMessage('m1', 't1', 'user', '改首页'), createFakeMessage('m2', 't1', 'assistant', '改了导航')]
    const detail = createFakeConversation('a', { messages, lastStopReason: 'network-disconnected', lastStopHasProgress: true })
    const outgoing: OutgoingMessage = { text: '改首页', attachments: [], status: { kind: 'blocked', code } }
    chat.open.mockImplementationOnce((id) => { conversations[id] = { status: 'ready', detail, outgoing } })
    chat.reload.mockImplementationOnce(async () => {
      conversations.a = { status: 'ready', detail: { ...detail } }
      return { ok: true }
    })
    await session.resume('shop', 'a')
    expect(chat.say).not.toHaveBeenCalled()
    expect(chat.retry).not.toHaveBeenCalled()
    expect(chat.resend).not.toHaveBeenCalled()
  })

  it('does not act on an unconfirmed send that disappears while reading the conversation', async () => {
    const { session, api, chat, conversations } = createFixture()
    session.connect(api)
    await settle()
    const messages = [createFakeMessage('m1', 't1', 'user', '改首页'), createFakeMessage('m2', 't1', 'assistant', '改了导航')]
    const detail = createFakeConversation('a', { messages, lastStopReason: 'network-disconnected', lastStopHasProgress: true })
    const outgoing: OutgoingMessage = { text: '改首页', attachments: [], status: { kind: 'blocked', code: 'SEND_UNCONFIRMED' } }
    chat.open.mockImplementationOnce((id) => { conversations[id] = { status: 'ready', detail, outgoing } })
    chat.reload.mockImplementationOnce(async () => {
      conversations.a = { status: 'ready', detail: { ...detail } }
      return { ok: true }
    })
    await session.resume('shop', 'a')
    expect(chat.say).not.toHaveBeenCalled()
    expect(chat.retry).not.toHaveBeenCalled()
    expect(chat.resend).not.toHaveBeenCalled()
  })

  it('does not use a previously displayed interruption if reloading leaves the old detail in place', async () => {
    const { session, api, chat, conversations } = createFixture()
    session.connect(api)
    await settle()
    await session.prepare('shop', 'a')
    const messages = [createFakeMessage('m1', 't1', 'user', '改首页'), createFakeMessage('m2', 't1', 'assistant', '改了导航')]
    conversations.a = { status: 'ready', detail: createFakeConversation('a', { messages, lastStopReason: 'network-disconnected', lastStopHasProgress: true }) }
    // A failed refresh intentionally keeps the last readable detail on screen.
    await session.resume('shop', 'a')
    expect(chat.reload).toHaveBeenCalledExactlyOnceWith('a')
    expect(chat.say).not.toHaveBeenCalled()
  })

  it.each([true, false])('explains a failed progress check without sending anything (cached: %s)', async cached => {
    const { session, api, chat, conversations, notify } = createFixture()
    session.connect(api)
    await settle()
    if (cached) await session.prepare('shop', 'a')
    const customerMessage = '登录已过期，请重新登录。'
    chat.reload.mockImplementationOnce(async () => {
      if (!cached) conversations.a = { status: 'failed' }
      return { ok: false, customerMessage } as const
    })
    await session.resume('shop', 'a')
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(customerMessage))
    expect(notify.mock.calls[0][0]).toContain('没有发送')
    expect(chat.say).not.toHaveBeenCalled()
    expect(chat.retry).not.toHaveBeenCalled()
    expect(chat.resend).not.toHaveBeenCalled()
  })

  it('does not use another read to resume a superseded request', async () => {
    const { session, api, chat, conversations, notify } = createFixture()
    session.connect(api)
    await session.prepare('shop', 'a')
    chat.reload.mockImplementationOnce(async () => {
      const messages = [createFakeMessage('m1', 't1', 'user', '查看'), createFakeMessage('m2', 't1', 'assistant', '已打开')]
      conversations.a = { status: 'ready', detail: createFakeConversation('a', { messages, lastStopReason: 'network-disconnected', lastStopHasProgress: true }) }
      return undefined
    })
    await session.resume('shop', 'a')
    expect(chat.say).not.toHaveBeenCalled()
    expect(chat.retry).not.toHaveBeenCalled()
    expect(chat.resend).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it('says continue exactly once per click, and nothing when the conversation cannot be read', async () => {
    const { session, api, chat, conversations, notify } = createFixture()
    session.connect(api)
    await settle()
    chat.open.mockImplementationOnce((id) => {
      const messages = [createFakeMessage('m1', 't1', 'user', '改首页'), createFakeMessage('m2', 't1', 'assistant', '改了导航')]
      conversations[id] = { status: 'ready', detail: createFakeConversation(id, { messages, lastStopReason: 'network-disconnected', lastStopHasProgress: true }) }
    })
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

  it('restores the attachment reminder from the running list without sending or mixing drafts', async () => {
    const { api, notify } = createFixture({
      projects: [project('shop', [conversation('a', { state: 'stopped', hasProgress: false })])], tasks: [],
    })
    const sendMessage = vi.fn(async () => refused('NETWORK_ERROR', '未发送'))
    const { bridge } = createFakeBridge({ chat: {
      sendMessage,
      getConversation: async () => ok(createFakeConversation('a', {
        lastStopReason: 'network-disconnected', lastStopHasProgress: false,
        messages: [{
          ...createFakeMessage('m1', 't1', 'user', '检查截图'), skillIds: ['检查'],
          attachments: [{ attachmentId: 'expired', name: '截图.png', kind: 'image', sizeBytes: 1 }],
        }],
      })),
    } })
    const now = () => new Date(time)
    const chat = createChatSession({ chat: bridge.chat, createId: () => 'unused', now, notify })
    const code = createCodeSession({ chat, now, notify, setTimer: () => () => undefined })
    const disconnect = code.connect(api)
    await settle()
    await code.prepare('shop', 'a')
    chat.setText('a', '下一句')
    await code.resume('shop', 'a')
    expect(chat.getState().conversations.a).toMatchObject({ text: '下一句', skills: [] })
    chat.setText('a', '')
    await code.resume('shop', 'a')
    expect(chat.getState().conversations.a).toMatchObject({
      text: '检查截图', skills: [{ id: '检查' }], missing: [{ kind: 'attachment', name: '截图.png' }],
    })
    chat.send('a')
    expect(sendMessage).not.toHaveBeenCalled()
    disconnect()
  })

  it('assigns once per task until its draft opens, without blocking other tasks', async () => {
    const { session, api, chat } = createFixture({
      projects: [project('shop')], tasks: ['a', 'b'].map((taskId) => ({ taskId, projectId: 'shop', title: taskId, state: 'todo', updatedAt: time })),
    })
    vi.mocked(api.assignTask).mockImplementation(async ({ taskId }) => ok({ projectId: 'shop', conversationId: taskId }))
    let finish!: () => void
    vi.mocked(api.openConversation).mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(ok({ resumed: false })) }))
    session.connect(api)
    await settle()
    const first = session.assignTask('a', 'claude')
    const second = session.assignTask('a', 'codex')
    const other = session.assignTask('b', 'codex')
    await settle()
    const whileOpening = session.assignTask('a', 'claude')
    finish()
    await Promise.all([first, second, other, whileOpening])
    expect(api.assignTask).toHaveBeenCalledTimes(2)
    expect(vi.mocked(api.assignTask).mock.calls).toEqual([[{ taskId: 'a', providerId: 'claude' }], [{ taskId: 'b', providerId: 'codex' }]])
    expect(await second).toBeUndefined()
    expect(await whileOpening).toBeUndefined()
    expect(chat.setText.mock.calls).toEqual([['b', 'b'], ['a', 'a']])
    expect(chat.say).not.toHaveBeenCalled()
  })

  it('blocks a stale menu on re-entry until the pending assignment fails', async () => {
    const projects = [project('shop')]
    const task = { taskId: 't1', projectId: 'shop', title: '改首页', state: 'todo' as const, updatedAt: time }
    const pending = { ...task, assigningTo: 'claude' as const }
    const { session, api, emit, chat } = createFixture({ projects, tasks: [pending] })
    session.connect(api)
    await settle()
    expect(await session.assignTask('t1', 'codex')).toBeUndefined()
    expect(api.assignTask).not.toHaveBeenCalled()
    emit({ projects, tasks: [task] })
    expect(await session.assignTask('t1', 'codex')).toBe('shop')
    expect(api.assignTask).toHaveBeenCalledExactlyOnceWith({ taskId: 't1', providerId: 'codex' })
    expect(chat.say).not.toHaveBeenCalled()
  })

  it('lets a failed assignment be retried but ignores stale clicks on completed or assigned tasks', async () => {
    const task = { taskId: 't1', projectId: 'shop', title: '改首页颜色', state: 'todo' as const, updatedAt: time }
    const projects = [project('shop')]
    const { session, api, emit, notify } = createFixture({ projects, tasks: [task] })
    session.connect(api)
    await settle()
    vi.mocked(api.assignTask).mockResolvedValueOnce(refused('SAVE_FAILED', '保存失败'))
    expect(await session.assignTask('t1', 'claude')).toBeUndefined()
    expect(notify).toHaveBeenCalledExactlyOnceWith('保存失败')
    expect(await session.assignTask('t1', 'claude')).toBe('shop')
    for (const state of ['done', 'running'] as const) {
      emit({ projects, tasks: [{ ...task, state, conversationId: 'fresh', providerId: 'claude' }] })
      expect(await session.assignTask('t1', 'codex')).toBeUndefined()
    }
    expect(api.assignTask).toHaveBeenCalledTimes(2)
  })

  it('drops an assignment reply from the previous sign-in without unlocking the new one', async () => {
    const { session, api, chat, notify } = createFixture({
      projects: [project('shop')], tasks: [{ taskId: 't1', projectId: 'shop', title: '改首页颜色', state: 'todo', updatedAt: time }],
    })
    const replies: Array<(conversationId: string) => void> = []
    vi.mocked(api.assignTask).mockImplementation(() => new Promise((resolve) => {
      replies.push((conversationId) => resolve(ok({ projectId: 'shop', conversationId })))
    }))
    const disconnect = session.connect(api)
    await settle()
    const old = session.assignTask('t1', 'claude')
    disconnect()
    session.connect({ ...api })
    await settle()
    const current = session.assignTask('t1', 'codex')
    replies[0]('old')
    expect(await old).toBeUndefined()
    expect(session.getState().assigning.has('t1')).toBe(true)
    replies[1]('new')
    expect(await current).toBe('shop')
    expect(session.getState().assigning.size).toBe(0)
    expect(chat.setText).toHaveBeenCalledExactlyOnceWith('new', '改首页颜色')
    expect(notify).not.toHaveBeenCalled()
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
    const messages = [createFakeMessage('m1', 't1', 'user', '改首页颜色')]
    if (action === 'say') messages.push(createFakeMessage('m2', 't1', 'assistant', '改了导航'))
    const refresh = () => {
      conversations.a = action === 'resend'
        ? { status: 'ready', detail: createFakeConversation('a'), outgoing: { text: '改首页颜色', attachments: [], status: { kind: 'unsent' } } }
        : { status: 'ready', detail: createFakeConversation('a', { messages, lastStopReason: 'network-disconnected', lastStopHasProgress: action === 'say' }) }
    }
    refresh()
    const reply = holdReply()
    // 每次重新读取都换成新的一份，跟真的对话服务一样。
    chat.reload.mockImplementationOnce(async () => {
      await reply.waiting
      refresh()
      return { ok: true }
    }).mockImplementation(async () => {
      refresh()
      return { ok: true }
    })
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
    const { session, api, chat, conversations, notify } = createFixture()
    const oldReply = holdReply()
    const newReply = holdReply()
    vi.mocked(api.openConversation)
      .mockImplementationOnce(async () => { await oldReply.waiting; return refused('CONVERSATION_NOT_FOUND', '之前的错误') })
      .mockImplementationOnce(async () => { await newReply.waiting; return ok({ resumed: true }) })
    chat.open.mockImplementation((id) => {
      const messages = [createFakeMessage('m1', 't1', 'user', '改首页'), createFakeMessage('m2', 't1', 'assistant', '改了导航')]
      conversations[id] = { status: 'ready', detail: createFakeConversation(id, { messages, lastStopReason: 'network-disconnected', lastStopHasProgress: true }) }
    })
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

  it.each(['signing in again', 'switching views'])('forgets an unfinished opening on %s so its window can open again', async (reason) => {
    const { session, api, chat } = createFixture()
    const reply = holdReply()
    const leave = session.connect(api)
    await settle()
    await session.prepare('shop', 'b')
    chat.open.mockClear()
    vi.mocked(api.openConversation).mockImplementationOnce(async () => { await reply.waiting; return ok({ resumed: false }) })
    const old = session.prepare('shop', 'a')
    if (reason === 'switching views') session.leaveView()
    else {
      leave()
      session.connect({ ...api })
    }
    // 没有结果的那一格不能一直写着「正在打开对话」；打开好的不动。
    expect(session.getState().opened.a).toBeUndefined()
    expect(session.getState().opened.b.status).toBe('ready')
    expect(await session.prepare('shop', 'a')).toBe(true)
    reply.release()
    expect(await old).toBe(false)
    expect(chat.open).toHaveBeenCalledExactlyOnceWith('a')
    expect(session.getState().opened.a.status).toBe('ready')
  })

  it('finishes or reports an assignment after switching views and keeps its words for the conversation', async () => {
    const { session, api, chat, notify } = createFixture({
      projects: [project('shop')], tasks: [{ taskId: 't1', projectId: 'shop', title: '改首页颜色', state: 'todo', updatedAt: time }],
    })
    session.connect(api)
    await settle()
    vi.mocked(api.assignTask).mockResolvedValueOnce(refused('SAVE_FAILED', '保存失败'))
    const failed = session.assignTask('t1', 'claude')
    session.leaveView()
    expect(await failed).toBeUndefined()
    expect(notify).toHaveBeenCalledExactlyOnceWith('保存失败')
    const reply = holdReply()
    vi.mocked(api.openConversation).mockImplementationOnce(async () => { await reply.waiting; return ok({ resumed: false }) })
    const late = session.assignTask('t1', 'claude')
    await settle()
    session.leaveView()
    reply.release()
    expect(await late).toBe('shop')
    expect(chat.setText).not.toHaveBeenCalled()
    expect(await session.prepare('shop', 'fresh')).toBe(true)
    expect(chat.setText).toHaveBeenCalledExactlyOnceWith('fresh', '改首页颜色')
    expect(chat.say).not.toHaveBeenCalled()
  })

  it('does not open a window or schedule a layout save for an assignment received after leaving', async () => {
    const { session, api, chat, timers } = createFixture({
      projects: [project('shop')], tasks: [{ taskId: 't1', projectId: 'shop', title: '改首页颜色', state: 'todo', updatedAt: time }],
    })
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

  it.each(['assignment', 'opening'])('keeps the unsent task across a page remount during %s for this sign-in only', async (step) => {
    const task = { taskId: 't1', projectId: 'shop', title: '改导航', state: 'todo' as const, updatedAt: time }
    const { session, api, chat } = createFixture({ projects: [project('shop')], tasks: [task] })
    const reply = holdReply()
    if (step === 'assignment') {
      vi.mocked(api.assignTask).mockImplementationOnce(async () => {
        await reply.waiting
        return ok({ projectId: 'shop', conversationId: 'fresh' })
      })
    } else {
      vi.mocked(api.openConversation).mockImplementationOnce(async () => {
        await reply.waiting
        return ok({ resumed: false })
      })
    }
    const leave = session.connect(api)
    await settle()
    const assigning = session.assignTask('t1', 'claude')
    await settle()
    leave()
    reply.release()
    expect(await assigning).toBeUndefined()
    expect(chat.open).not.toHaveBeenCalled()
    expect(chat.setText).not.toHaveBeenCalled()
    vi.mocked(api.getWorkspace).mockResolvedValue(ok({
      projects: [project('shop', [conversation('fresh')])],
      tasks: [{ ...task, state: 'running', providerId: 'claude', conversationId: 'fresh' }],
    }))
    const visit = async (coding: CodingApi) => {
      const page = createCodeSession({ chat, now: () => new Date(time), notify: vi.fn(), setTimer: () => () => undefined })
      const disconnect = page.connect(coding)
      await settle()
      expect(await page.prepare('shop', 'fresh')).toBe(true)
      disconnect()
    }
    await visit({ ...api })
    expect(chat.setText).not.toHaveBeenCalled()
    await visit(api)
    await visit(api)
    expect(chat.setText).toHaveBeenCalledExactlyOnceWith('fresh', '改导航')
    expect(chat.say).not.toHaveBeenCalled()
  })

  it.each(['', '我刚写的另一句'])('checks an already open composer when the assignment arrives, preserving "%s"', async (typed) => {
    const task = { taskId: 't1', projectId: 'shop', title: '改导航', state: 'todo' as const, updatedAt: time }
    const { session, api, chat, conversations } = createFixture({ projects: [project('shop')], tasks: [task] })
    const reply = holdReply()
    vi.mocked(api.assignTask).mockImplementationOnce(async () => {
      await reply.waiting
      return ok({ projectId: 'shop', conversationId: 'fresh' })
    })
    session.connect(api)
    await settle()
    const assigning = session.assignTask('t1', 'claude')
    await session.prepare('shop', 'fresh')
    Object.assign(conversations.fresh, { text: typed })
    reply.release()
    expect(await assigning).toBe('shop')
    await session.prepare('shop', 'fresh')
    expect(chat.setText.mock.calls).toEqual(typed ? [] : [['fresh', '改导航']])
    expect(api.openConversation).toHaveBeenCalledOnce()
    expect(chat.say).not.toHaveBeenCalled()
  })

  it('does not lose the new assignment when an earlier failure arrives after re-entry', async () => {
    const task = { taskId: 't1', projectId: 'shop', title: '改导航', state: 'todo' as const, updatedAt: time }
    const { session, api, chat, emit } = createFixture({ projects: [project('shop')], tasks: [task] })
    const failure = holdReply()
    const success = holdReply()
    vi.mocked(api.assignTask)
      .mockImplementationOnce(async () => { await failure.waiting; return refused('OPEN_FAILED', '未能打开') })
      .mockImplementationOnce(async () => { await success.waiting; return ok({ projectId: 'shop', conversationId: 'fresh' }) })
    const leave = session.connect(api)
    await settle()
    const old = session.assignTask('t1', 'claude')
    leave()
    session.connect(api)
    await settle()
    const next = session.assignTask('t1', 'codex')
    failure.release()
    await old
    emit({ projects: [project('shop', [conversation('fresh')])], tasks: [{ ...task, state: 'running', providerId: 'codex', conversationId: 'fresh' }] })
    await session.prepare('shop', 'fresh')
    success.release()
    expect(await next).toBe('shop')
    expect(chat.setText).toHaveBeenCalledExactlyOnceWith('fresh', '改导航')
    expect(chat.say).not.toHaveBeenCalled()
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

  it('submits a new task once, keeps it pending across updates and permits retry after a rejection', async () => {
    const { session, api, notify, emit } = createFixture()
    session.connect(api)
    await settle()
    const add = () => session.addTask('shop', '改首页')
    vi.mocked(api.addTask).mockRejectedValueOnce(new Error('internal'))
    const first = add()
    const repeated = add()
    emit({ projects: [project('shop')], tasks: [] })
    expect(api.addTask).toHaveBeenCalledTimes(1)
    expect(session.getState().addingTask).toBe(true)
    expect(await Promise.all([first, repeated])).toEqual([false, false])
    expect(notify).toHaveBeenCalledExactlyOnceWith('操作未完成，请重试')
    expect(session.getState().addingTask).toBe(false)
    vi.mocked(api.addTask).mockResolvedValueOnce(ok({ taskId: 't1', projectId: 'shop', title: '改首页', state: 'todo' as const, updatedAt: time }))
    expect(await Promise.all([add(), add()])).toEqual([true, false])
    expect(api.addTask).toHaveBeenCalledTimes(2)
    expect(session.getState().addingTask).toBe(false)
  })

  it('ignores an old save result without clearing the next submission after reconnecting', async () => {
    const { session, api, notify } = createFixture()
    const replies: Array<() => void> = []
    vi.mocked(api.addTask).mockImplementation(({ projectId, title }) => new Promise((resolve) => {
      replies.push(() => resolve(ok({ taskId: 't1', projectId, title, state: 'todo' as const, updatedAt: time })))
    }))
    const disconnect = session.connect(api)
    const old = session.addTask('shop', '改首页')
    disconnect()
    session.connect({ ...api })
    const current = session.addTask('shop', '改首页')
    replies[0]()
    expect(await old).toBe(false)
    expect(session.getState().addingTask).toBe(true)
    replies[1]()
    expect(await current).toBe(true)
    expect(session.getState().addingTask).toBe(false)
    expect(notify).not.toHaveBeenCalled()
  })

  it('blocks assignment until the draft opens, releases it on failure and never sends it', async () => {
    const { session, api, chat, notify } = createFixture({
      projects: [project('shop')], tasks: [{ taskId: 't1', projectId: 'shop', title: '改首页', state: 'todo', updatedAt: time }],
    })
    session.connect(api)
    await settle()
    vi.mocked(api.assignTask).mockResolvedValueOnce(refused('OPEN_FAILED', '对话打开失败'))
    const assign = () => session.assignTask('t1', 'claude')
    expect(await Promise.all([assign(), assign()])).toEqual([undefined, undefined])
    expect(notify).toHaveBeenCalledExactlyOnceWith('对话打开失败')
    let finish!: () => void
    vi.mocked(api.openConversation).mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(ok({ resumed: false })) }))
    const current = assign()
    await settle()
    expect(session.getState().assigning.has('t1')).toBe(true)
    const repeated = session.assignTask('t1', 'codex')
    finish()
    expect(await Promise.all([current, repeated])).toEqual(['shop', undefined])
    expect(session.getState().assigning.size).toBe(0)
    expect(api.assignTask).toHaveBeenCalledTimes(2)
    expect(chat.setText).toHaveBeenCalledExactlyOnceWith('fresh', '改首页')
    expect(chat.say).not.toHaveBeenCalled()
  })

  it('does not open or fill a pending draft after disconnecting during preparation', async () => {
    const { session, api, chat, notify } = createFixture({
      projects: [project('shop')], tasks: [{ taskId: 't1', projectId: 'shop', title: '改首页', state: 'todo', updatedAt: time }],
    })
    let finish!: () => void
    vi.mocked(api.openConversation).mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(ok({ resumed: false })) }))
    const disconnect = session.connect(api)
    await settle()
    const old = session.assignTask('t1', 'claude')
    await settle()
    disconnect()
    session.connect({ ...api })
    finish()
    expect(await old).toBeUndefined()
    expect(chat.open).not.toHaveBeenCalled()
    expect(chat.setText).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it('tells the page whether a task was saved', async () => {
    const { session, api, notify } = createFixture()
    session.connect(api)
    await settle()
    expect(await session.addTask('shop', '改首页颜色')).toBe(false)
    expect(notify).toHaveBeenCalledExactlyOnceWith('保存失败')
    vi.mocked(api.addTask).mockResolvedValueOnce(ok({ taskId: 't1', projectId: 'shop', title: '改首页颜色', state: 'todo' as const, updatedAt: time }))
    expect(await session.addTask('shop', '改首页颜色')).toBe(true)
  })

  it('removes a task once, respects workspace events and undoes only that operation after leaving', async () => {
    const task = { taskId: 't1', projectId: 'shop', title: '改首页', state: 'todo' as const, updatedAt: time }
    const projects = [project('shop')]
    const { session, api, emit, notify } = createFixture({ projects, tasks: [task] })
    const disconnect = session.connect(api)
    await settle()
    const first = session.removeTasks({ taskId: 't1' })
    expect(session.getState().removingTasks.has('t1')).toBe(true)
    const again = session.removeTasks({ taskId: 't1' })
    const assigning = session.assignTask('t1', 'claude')
    const done = session.setTaskDone('t1', true)
    emit({ projects, tasks: [] })
    const result = await first
    expect(await again).toBeUndefined()
    expect(await assigning).toBeUndefined()
    expect(api.assignTask).not.toHaveBeenCalled()
    await done
    expect(api.setTaskDone).not.toHaveBeenCalled()
    expect(api.removeTasks).toHaveBeenCalledExactlyOnceWith({ taskId: 't1' })
    expect(session.getState().removingTasks.size).toBe(0)
    expect(session.getState().snapshot.tasks).toEqual([])
    expect(result?.removed).toBe(1)
    disconnect()
    await Promise.all([result?.undo(), result?.undo()])
    expect(api.restoreTasks).toHaveBeenCalledExactlyOnceWith({ undoId: 'undo-1' })
    expect(notify).not.toHaveBeenCalled()
  })

  it('clears only visible completed tasks, reports the saved count and explains an undo failure', async () => {
    const task = { taskId: 'a', projectId: 'shop', title: '改首页', state: 'done' as const, updatedAt: time }
    const projects = [project('shop')]
    const hidden = { ...task, taskId: 'hidden', projectId: 'removed' }
    const { session, api, emit, notify } = createFixture({ projects, tasks: [hidden] })
    session.connect(api)
    await settle()
    expect(await session.removeTasks({ completed: true })).toBeUndefined()
    expect(await session.removeTasks({ taskId: 'hidden' })).toBeUndefined()
    emit({ projects, tasks: [task, { ...task, taskId: 'b' }, { ...task, taskId: 'c', state: 'running' }, hidden] })
    vi.mocked(api.removeTasks).mockResolvedValueOnce(ok({ removed: 2, undoId: 'batch' }))
    const running = session.removeTasks({ completed: true })
    expect(session.getState().removingTasks).toEqual(new Set(['a', 'b']))
    const result = await running
    expect(api.removeTasks).toHaveBeenCalledExactlyOnceWith({ completed: true })
    expect(result?.removed).toBe(2)
    vi.mocked(api.restoreTasks).mockResolvedValueOnce(refused('SAVE_FAILED', '任务恢复失败'))
    await result?.undo()
    expect(api.restoreTasks).toHaveBeenCalledExactlyOnceWith({ undoId: 'batch' })
    expect(notify).toHaveBeenCalledExactlyOnceWith('任务恢复失败')
  })

  it('blocks removal during local and remotely reported assignment and allows retry after failure', async () => {
    const task = { taskId: 'a', projectId: 'shop', title: '改首页', state: 'todo' as const, updatedAt: time }
    const projects = [project('shop')]
    const { session, api, emit, notify } = createFixture({ projects, tasks: [task] })
    session.connect(api)
    await settle()
    const assigning = session.assignTask('a', 'codex')
    expect(await session.removeTasks({ taskId: 'a' })).toBeUndefined()
    await assigning
    emit({ projects, tasks: [{ ...task, assigningTo: 'claude', state: 'done' }] })
    expect(await session.removeTasks({ taskId: 'a' })).toBeUndefined()
    expect(await session.removeTasks({ completed: true })).toBeUndefined()
    expect(api.removeTasks).not.toHaveBeenCalled()
    emit({ projects, tasks: [task] })
    vi.mocked(api.removeTasks).mockResolvedValueOnce(refused('SAVE_FAILED', '没能删除任务'))
    expect(await session.removeTasks({ taskId: 'a' })).toBeUndefined()
    expect(notify).toHaveBeenCalledExactlyOnceWith('没能删除任务')
    expect(await session.removeTasks({ taskId: 'a' })).toBeDefined()
  })

  it.each(['PROJECT_NOT_FOUND', 'LIMIT_REACHED', 'SAVE_FAILED'])('retries the same removal after %s without restoring it twice', async (code) => {
    const task = { taskId: 'a', projectId: 'shop', title: '改首页', state: 'done' as const, updatedAt: time }
    const { session, api } = createFixture({ projects: [project('shop')], tasks: [task] })
    session.connect(api)
    await settle()
    const removal = await session.removeTasks({ completed: true })
    const hold = holdReply()
    vi.mocked(api.restoreTasks).mockResolvedValueOnce(refused(code, '暂时无法恢复')).mockImplementationOnce(async () => {
      await hold.waiting
      return ok({ restored: 1 })
    })
    await removal?.undo()
    const retry = removal?.undo()
    const repeated = removal?.undo()
    hold.release()
    await Promise.all([retry, repeated])
    await removal?.undo()
    expect(vi.mocked(api.restoreTasks).mock.calls).toEqual([[{ undoId: 'undo-1' }], [{ undoId: 'undo-1' }]])
    expect(api.removeTasks).toHaveBeenCalledOnce()
  })

  it('keeps retries separate across batches, page visits and sign-ins, and retires expired batches', async () => {
    const task = { taskId: 'a', projectId: 'shop', title: '改首页', state: 'done' as const, updatedAt: time }
    const { session, api, emit } = createFixture({ projects: [project('shop')], tasks: [task] })
    const leave = session.connect(api)
    await settle()
    const first = await session.removeTasks({ taskId: 'a' })
    emit({ projects: [project('shop')], tasks: [{ ...task, taskId: 'b', title: '改页脚' }] })
    vi.mocked(api.removeTasks).mockResolvedValueOnce(ok({ removed: 1, undoId: 'undo-2' }))
    const second = await session.removeTasks({ taskId: 'b' })
    leave()
    vi.mocked(api.restoreTasks)
      .mockResolvedValueOnce(refused('LIMIT_REACHED', '没有空位'))
      .mockResolvedValueOnce(refused('SAVE_FAILED', '没能保存'))
    await first?.undo()
    await second?.undo()
    const retries = taskRestoreRetriesOf(api)
    expect(retries.getState()).toMatchObject([
      { undoId: 'undo-1', label: '“改首页”' },
      { undoId: 'undo-2', label: '“改页脚”' },
    ])
    const other = createFixture()
    other.session.connect(other.api)
    await other.session.retryTaskRestore('undo-1')
    expect(other.api.restoreTasks).not.toHaveBeenCalled()
    expect(taskRestoreRetriesOf(other.api).getState()).toEqual([])

    const reopened = createFixture()
    reopened.session.connect(api)
    const hold = holdReply()
    vi.mocked(api.restoreTasks).mockImplementationOnce(async () => {
      await hold.waiting
      return ok({ restored: 1 })
    })
    const retry = reopened.session.retryTaskRestore('undo-1')
    expect(retries.getState().map((entry) => entry.busy)).toEqual([true, false])
    const again = reopened.session.retryTaskRestore('undo-1')
    hold.release()
    await Promise.all([retry, again])
    expect(retries.getState().map((entry) => entry.undoId)).toEqual(['undo-2'])
    vi.mocked(api.restoreTasks).mockResolvedValueOnce(refused('TASK_NOT_FOUND', '已失效'))
    await reopened.session.retryTaskRestore('undo-2')
    expect(retries.getState()).toEqual([])
    await reopened.session.retryTaskRestore('undo-2')
    expect(vi.mocked(api.restoreTasks).mock.calls.map(([input]) => input.undoId)).toEqual(['undo-1', 'undo-2', 'undo-1', 'undo-2'])
  })

  it('never reopens a failed retry after the login ends during the request', async () => {
    const task = { taskId: 'a', projectId: 'shop', title: '改首页', state: 'done' as const, updatedAt: time }
    const { session, api, notify } = createFixture({ projects: [project('shop')], tasks: [task] })
    session.connect(api)
    await settle()
    const removal = await session.removeTasks({ taskId: 'a' })
    vi.mocked(api.restoreTasks).mockResolvedValue(refused('SAVE_FAILED', '保存失败'))
    await removal?.undo()
    const login = new AbortController()
    const retry = session.retryTaskRestore('undo-1', login.signal)
    login.abort()
    await retry
    expect(taskRestoreRetriesOf(api).getState()).toEqual([])
    expect(notify).toHaveBeenCalledOnce()
  })

  it('discards a late removal and never sends an old undo to a new sign-in', async () => {
    const task = { taskId: 'a', projectId: 'shop', title: '改首页', state: 'todo' as const, updatedAt: time }
    const { session, api, notify } = createFixture({ projects: [project('shop')], tasks: [task] })
    const disconnect = session.connect(api)
    await settle()
    const saved = await session.removeTasks({ taskId: 'a' })
    const hold = holdReply()
    vi.mocked(api.removeTasks).mockImplementationOnce(async () => {
      await hold.waiting
      return ok({ removed: 1, undoId: 'late' })
    })
    const old = session.removeTasks({ taskId: 'a' })
    disconnect()
    const next = createFixture()
    session.connect(next.api)
    hold.release()
    expect(await old).toBeUndefined()
    await saved?.undo()
    expect(api.restoreTasks).not.toHaveBeenCalled()
    expect(next.api.restoreTasks).not.toHaveBeenCalled()
    expect(session.getState().removingTasks.size).toBe(0)
    expect(notify).not.toHaveBeenCalled()
  })

  it('ignores a late failure when the login ends before the page unmounts', async () => {
    const task = { taskId: 'a', projectId: 'shop', title: '改首页', state: 'todo' as const, updatedAt: time }
    const { session, api, notify } = createFixture({ projects: [project('shop')], tasks: [task] })
    session.connect(api)
    await settle()
    const removal = new AbortController()
    vi.mocked(api.removeTasks).mockRejectedValueOnce(new Error('internal'))
    const failed = session.removeTasks({ taskId: 'a' }, removal.signal)
    removal.abort()
    expect(await failed).toBeUndefined()
    expect(session.getState().removingTasks.size).toBe(0)
    const saved = await session.removeTasks({ taskId: 'a' })
    const restore = new AbortController()
    vi.mocked(api.restoreTasks).mockResolvedValueOnce(refused('SAVE_FAILED', '任务恢复失败'))
    const restoring = saved?.undo(restore.signal)
    restore.abort()
    await restoring
    expect(api.restoreTasks).toHaveBeenCalledOnce()
    expect(notify).not.toHaveBeenCalled()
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

  it('clears stale changes after a failed refresh and explains a missing folder until the next successful read', async () => {
    const { session, api, notify } = createFixture()
    session.connect(api)
    await session.loadChanges('shop')
    expect(session.getState().changes.shop).toMatchObject({ status: 'ready', files: [{ name: 'a.txt' }] })
    const text = '无法使用该文件夹，可能已被移动或删除。'
    vi.mocked(api.listChanges).mockResolvedValueOnce(refused('FOLDER_MISSING', text))
    await session.loadChanges('shop')
    expect(session.getState().changes.shop).toEqual({ status: 'failed', message: text })
    await session.loadChanges('shop')
    expect(session.getState().changes.shop).toMatchObject({ status: 'ready', files: [{ name: 'a.txt' }] })
    vi.mocked(api.listChanges).mockResolvedValueOnce(refused('READ_FAILED', '读取失败'))
    await session.loadChanges('shop')
    expect(session.getState().changes.shop).toEqual({ status: 'failed', message: '读取失败' })
    expect(notify).not.toHaveBeenCalled()
  })

  it('drops a late change read from the previous connection', async () => {
    const { session, api } = createFixture()
    const disconnect = session.connect(api)
    await session.loadChanges('shop')
    const old = session.loadChanges('shop')
    disconnect()
    session.connect(api)
    await old
    expect(session.getState().changes).toEqual({})
  })

  it('removes the diff when opening the folder detects its disappearance, even with an older read pending', async () => {
    const { session, api, notify } = createFixture()
    session.connect(api)
    await session.loadChanges('shop')
    let finish!: () => void
    vi.mocked(api.listChanges).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve(ok({ status: 'ready', truncated: false, files: [] }))
    }))
    const pending = session.loadChanges('shop')
    const text = '无法使用该文件夹，可能已被移动或删除。'
    vi.mocked(api.openFolder).mockResolvedValueOnce(refused('FOLDER_MISSING', text))
    await session.openFolder('shop')
    expect(session.getState().changes.shop).toEqual({ status: 'failed', message: text })
    expect(notify).toHaveBeenCalledExactlyOnceWith(text)
    finish()
    await pending
    expect(session.getState().changes.shop).toEqual({ status: 'failed', message: text })
  })

  it('keeps a newer successful read if a previous attempt to open the folder fails late', async () => {
    const { session, api } = createFixture()
    session.connect(api)
    await session.loadChanges('shop')
    let finish!: () => void
    vi.mocked(api.openFolder).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve(refused('FOLDER_MISSING', '无法使用该文件夹'))
    }))
    const pending = session.openFolder('shop')
    await session.loadChanges('shop')
    finish()
    await pending
    expect(session.getState().changes.shop).toMatchObject({ status: 'ready', files: [{ name: 'a.txt' }] })
  })

  it('does not restart a read or report a late failed mark after the panel closes', async () => {
    const { session, api, notify } = createFixture()
    session.connect(api)
    await session.loadChanges('shop')
    vi.mocked(api.setChangeViewed).mockResolvedValueOnce(refused('SAVE_FAILED', '保存失败'))
    const reading = session.loadChanges('shop')
    const marking = session.setViewed('shop', 'c1', true)
    session.clearChanges()
    await Promise.all([reading, marking])
    expect(session.getState().changes).toEqual({})
    expect(api.listChanges).toHaveBeenCalledTimes(2)
    expect(notify).not.toHaveBeenCalled()
  })

  it('takes back a mark that was not saved and reports a failed first read', async () => {
    const { session, api, notify } = createFixture()
    session.connect(api)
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
    expect(session.getState().changes.site).toEqual({ status: 'failed', message: '读取失败' })
    await session.loadChanges('site')
    expect(session.getState().changes.site.status).toBe('ready')
    expect(session.getState().changes.site).not.toHaveProperty('message')
  })

  it('drops a late failure from the previous connection after the panel requests fresh changes', async () => {
    const { session, api } = createFixture()
    const disconnect = session.connect(api)
    let finish!: () => void
    vi.mocked(api.listChanges).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve(refused('FOLDER_MISSING', '上次连接的错误'))
    }))
    const old = session.loadChanges('shop')
    disconnect()
    const stop = session.connect({ ...api })
    expect(session.getState().changes).toEqual({})
    expect(api.listChanges).toHaveBeenCalledTimes(1)
    await session.loadChanges('shop')
    finish()
    await old
    await settle()
    expect(session.getState().changes.shop.status).toBe('ready')
    expect(api.listChanges).toHaveBeenCalledTimes(2)
    stop()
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
    const message = '读取失败，请重试。'
    vi.mocked(api.getWorkspace).mockResolvedValueOnce(refused('READ_FAILED', message))
    session.connect(api)
    await settle()
    expect(session.getState().status).toBe('failed')
    expect(session.getState().workspaceError).toBe(message)
    const pending = session.reload()
    expect(session.getState().status).toBe('loading')
    expect(session.getState().workspaceError).toBeUndefined()
    await pending
    expect(session.getState().status).toBe('ready')
    expect(session.getState().workspaceError).toBeUndefined()
  })

  it('clears the error on a workspace update and keeps that update after a background failure', async () => {
    const { session, api, emit } = createFixture()
    vi.mocked(api.getWorkspace).mockResolvedValue(refused('READ_FAILED', '无法读取此项目'))
    session.connect(api)
    await settle()
    expect(session.getState().workspaceError).toBe('无法读取此项目')
    const snapshot = { projects: [project('shop')], tasks: [] }
    emit(snapshot)
    await session.reload()
    expect(session.getState()).toMatchObject({ status: 'ready', snapshot })
    expect(session.getState().workspaceError).toBeUndefined()
  })
})
