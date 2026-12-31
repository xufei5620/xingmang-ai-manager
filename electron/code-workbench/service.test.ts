import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { CODE_WORKBENCH_LIMITS as limits, type CodeWorkbenchDomainEvent } from '../ui-bridge/core/code-workbench-contract'
import type { UiAccountLease, UiResult } from '../ui-bridge/core/common'
import { createFakeChat } from './fake-chat.test-support'
import type { ProjectChanges } from './git-changes'
import { emptyWorkbench, parseWorkbench, serializeWorkbench, type WorkbenchData, type WorkbenchOwner } from './model'
import { createCodeWorkbench, type CodeWorkbenchServiceOptions } from './service'
import type { CodeWorkbenchStore } from './store'

const home = path.join(os.tmpdir(), 'home', 'someone')
const shop = path.join(home, 'Documents', '小店')
const site = path.resolve(os.tmpdir(), 'work', '官网')

function createMemoryStore() {
  const files = new Map<string, string>()
  const state = { files, failing: false, writes: 0 }
  const store: CodeWorkbenchStore = {
    async read({ siteId, userId }) {
      const content = files.get(`${siteId}:${userId}`)
      return content === undefined ? emptyWorkbench() : parseWorkbench(JSON.parse(content)) ?? emptyWorkbench()
    },
    async write({ siteId, userId }: WorkbenchOwner, data: WorkbenchData) {
      if (state.failing) throw new Error('disk full')
      state.writes += 1
      files.set(`${siteId}:${userId}`, JSON.stringify(serializeWorkbench(data)))
    },
  }
  return { store, ...state, state }
}

function take<T>(result: UiResult<T>): T {
  if (!result.ok) throw new Error(result.error.code)
  return result.data
}

function createFixture(shared: { disk?: ReturnType<typeof createMemoryStore>; fake?: ReturnType<typeof createFakeChat> } = {}) {
  const disk = shared.disk ?? createMemoryStore()
  const fake = shared.fake ?? createFakeChat()
  let lease: UiAccountLease | null = { siteId: 'xm', userId: 7, sessionRevision: 1 }
  let switching = false
  let epoch = 0
  let nextId = 0
  let clock = Date.parse('2026-12-26T00:00:00.000Z')
  const timers = new Set<() => void>()
  const events: CodeWorkbenchDomainEvent[] = []
  const folders: Array<string | null> = []
  const options: CodeWorkbenchServiceOptions = {
    chat: fake.chat,
    store: disk.store,
    readChanges: vi.fn(async (): Promise<ProjectChanges> => ({ status: 'ready', files: [], truncated: false })),
    homeDirectory: home,
    captureAccount() {
      if (switching || !lease) return null
      const captured = lease
      const started = epoch
      return { get lease() { return lease ?? captured }, isCurrent: () => !switching && started === epoch }
    },
    chooseFolder: vi.fn(async () => folders.shift() ?? null),
    confirmCleanup: vi.fn(async () => true),
    isFolder: () => true,
    openFolder: vi.fn(async () => undefined),
    now: () => new Date(clock += 1_000),
    createId: () => `id-${nextId += 1}`,
    setTimer(callback) {
      timers.add(callback)
      return () => { timers.delete(callback) }
    },
    onError: vi.fn(),
  }
  const runtime = createCodeWorkbench(options)
  runtime.service.subscribe((event) => events.push(event))
  return {
    ...runtime, options, disk, fake, events, timers, folders,
    runTimers() {
      for (const callback of [...timers]) {
        timers.delete(callback)
        callback()
      }
    },
    async addProject(folder = shop) {
      folders.push(folder)
      return take(await runtime.service.addProject()).project!
    },
    async open(projectId: string, providerId: 'dsh' | 'codex' | 'claude' = 'codex') {
      return take(await runtime.service.createConversation({ projectId, providerId })).conversationId
    },
    async workspace() {
      return take(await runtime.service.getWorkspace())
    },
    beginSwitch() { switching = true },
    /** 换没换人照公用部分的算法：换了人才加一。 */
    async finishSwitch(next: UiAccountLease | null) {
      const changed = next?.userId !== lease?.userId || next?.siteId !== lease?.siteId
      lease = next
      if (changed) {
        epoch += 1
        runtime.forgetAccount()
      }
      switching = false
      await runtime.followAccount()
    },
  }
}

describe('code workbench projects', () => {
  it('keeps canonically equivalent folder paths distinct in the project list and on disk', async () => {
    const fixture = createFixture()
    const paths = [path.join(home, 'Café'), path.join(home, 'Cafe\u0301')]
    const first = await fixture.addProject(paths[0])
    const second = await fixture.addProject(paths[1])
    expect(second.projectId).not.toBe(first.projectId)
    const data = await fixture.disk.store.read({ siteId: 'xm', userId: 7 })
    expect(data.projects.map((project) => project.path)).toEqual(paths)
  })

  it('adds the chosen folder once, without ever handing out its full path', async () => {
    const fixture = createFixture()
    const project = await fixture.addProject()
    expect(project).toMatchObject({ name: '小店', folderLabel: `文档${path.sep}小店`, conversations: [], layout: null })
    expect((await fixture.addProject()).projectId).toBe(project.projectId)
    const other = await fixture.addProject(site)
    expect(other.folderLabel).toBe(`work${path.sep}官网`)
    expect(take(await fixture.service.addProject())).toEqual({ canceled: true, project: null })

    const workspace = await fixture.workspace()
    expect(workspace.projects.map(({ name }) => name)).toEqual(['官网', '小店'])
    expect(JSON.stringify([workspace, fixture.events])).not.toContain(JSON.stringify(path.dirname(shop)).slice(1, -1))
  })

  it('does not add a folder the conversation service would refuse', async () => {
    const fixture = createFixture()
    fixture.fake.refusedFolders.add(shop)
    fixture.folders.push(shop)
    expect(await fixture.service.addProject()).toMatchObject({ ok: false, error: { code: 'FOLDER_NOT_ALLOWED' } })
    expect((await fixture.workspace()).projects).toEqual([])
  })

  it('takes a project back out when it could not be saved, and opens one folder dialog at a time', async () => {
    const fixture = createFixture()
    fixture.disk.state.failing = true
    fixture.folders.push(shop)
    expect(await fixture.service.addProject()).toMatchObject({ ok: false, error: { code: 'SAVE_FAILED' } })
    expect((await fixture.workspace()).projects).toEqual([])
    fixture.disk.state.failing = false

    let choose!: (folder: string | null) => void
    vi.mocked(fixture.options.chooseFolder).mockImplementationOnce(() => new Promise((resolve) => { choose = resolve }))
    const first = fixture.service.addProject()
    await Promise.resolve()
    await Promise.resolve()
    expect(take(await fixture.service.addProject())).toEqual({ canceled: true, project: null })
    choose(shop)
    expect(take(await first).project?.name).toBe('小店')
    expect(fixture.options.chooseFolder).toHaveBeenCalledTimes(2)
  })

  it('removes a project from the list only when nothing in it is still running', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const conversationId = await fixture.open(projectId)
    take(await fixture.service.addTask({ projectId, title: '改首页' }))
    fixture.fake.start(conversationId, '开始')
    expect(await fixture.service.removeProject({ projectId })).toMatchObject({ ok: false, error: { code: 'PROJECT_BUSY' } })
    fixture.fake.finish('turn-completed', conversationId)
    take(await fixture.service.removeProject({ projectId }))
    expect(await fixture.workspace()).toEqual({ projects: [], tasks: [] })
    for (const answer of [fixture.service.removeProject({ projectId }), fixture.service.openFolder({ projectId }), fixture.service.openConversation({ projectId, conversationId }), fixture.service.addTask({ projectId, title: '别的' })]) {
      expect(await answer).toMatchObject({ ok: false, error: { code: 'PROJECT_NOT_FOUND' } })
    }
  })

  it('takes a removal back with everything that was in the project, also after a restart or when its folder is chosen again', async () => {
    const first = createFixture()
    const { projectId } = await first.addProject()
    const other = await first.addProject(site)
    const conversationId = await first.open(projectId)
    take(await first.service.addTask({ projectId, title: '改首页' }))
    take(await first.service.saveLayout({ projectId, layout: { windowIds: [conversationId], panel: 'changes' } }))
    const before = await first.workspace()
    const events = first.events.length
    take(await first.service.removeProject({ projectId }))
    expect((await first.workspace()).projects.map((project) => project.projectId)).toEqual([other.projectId])
    take(await first.service.restoreProject({ projectId }))
    expect(await first.workspace()).toEqual(before)
    expect(first.events.slice(events).map(({ snapshot }) => snapshot.projects.length)).toEqual([1, 2])
    expect(take(await first.service.restoreProject({ projectId }))).toEqual({ restored: true })
    expect(await first.service.restoreProject({ projectId: 'nobody' })).toMatchObject({ ok: false, error: { code: 'PROJECT_NOT_FOUND' } })

    take(await first.service.removeProject({ projectId }))
    await first.prepareToQuit()
    first.fake.restart()
    const second = createFixture({ disk: first.disk, fake: first.fake })
    expect((await second.workspace()).projects).toHaveLength(1)
    expect((await second.addProject()).projectId).toBe(projectId)
    const { projects, tasks } = await second.workspace()
    expect(projects.find((project) => project.projectId === projectId)).toMatchObject({ conversations: [{ conversationId }], layout: { windowIds: [conversationId] } })
    expect(tasks).toMatchObject([{ title: '改首页' }])
  })

  it('leaves a project in the list when its removal could not be saved', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    fixture.disk.state.failing = true
    expect(await fixture.service.removeProject({ projectId })).toMatchObject({ ok: false, error: { code: 'SAVE_FAILED' } })
    expect((await fixture.workspace()).projects).toHaveLength(1)
  })

  it('never lets removed projects use up what a customer may still add', async () => {
    const fixture = createFixture()
    const folder = (index: number) => path.join(home, `p${index}`)
    const ids: string[] = []
    for (let index = 0; index < limits.maxProjects; index += 1) ids.push((await fixture.addProject(folder(index))).projectId)
    fixture.folders.push(shop)
    expect(await fixture.service.addProject()).toMatchObject({ ok: false, error: { code: 'LIMIT_REACHED' } })
    take(await fixture.service.removeProject({ projectId: ids[1] }))
    take(await fixture.service.removeProject({ projectId: ids[0] }))
    await fixture.addProject()
    // 只让出最久没用的那一个，另一个还能撤销。
    expect(await fixture.service.restoreProject({ projectId: ids[0] })).toMatchObject({ ok: false, error: { code: 'PROJECT_NOT_FOUND' } })
    take(await fixture.service.restoreProject({ projectId: ids[1] }))
    expect((await fixture.workspace()).projects).toHaveLength(limits.maxProjects)
    take(await fixture.service.removeProject({ projectId: ids[1] }))
    await fixture.addProject(site)
    expect(await fixture.service.restoreProject({ projectId: ids[1] })).toMatchObject({ ok: false })
  })

  it('opens the folder itself and never something that took its place', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    take(await fixture.service.openFolder({ projectId }))
    expect(fixture.options.openFolder).toHaveBeenCalledWith(shop)
    Object.assign(fixture.options, { isFolder: () => false })
    expect(await fixture.service.openFolder({ projectId })).toMatchObject({ ok: false, error: { code: 'FOLDER_MISSING' } })
    expect(await fixture.service.listChanges({ projectId })).toMatchObject({ ok: false, error: { code: 'FOLDER_MISSING' } })
    expect(fixture.options.openFolder).toHaveBeenCalledTimes(1)
  })
})

describe('code workbench conversations', () => {
  it('opens several conversations in the folder of the project, asking for the folder again each time', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const ids = await Promise.all([fixture.open(projectId, 'codex'), fixture.open(projectId, 'claude'), fixture.open(projectId, 'dsh')])
    expect(new Set(ids).size).toBe(3)
    expect(fixture.fake.created.map(({ folder }) => folder)).toEqual([shop, shop, shop])
    expect((await fixture.workspace()).projects[0].conversations).toMatchObject([
      { providerId: 'codex', title: '新对话', state: 'idle' }, { providerId: 'claude' }, { providerId: 'dsh' },
    ])
  })

  it('names a conversation after the first message and follows what it is doing', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const id = await fixture.open(projectId)
    const state = async () => (await fixture.workspace()).projects[0].conversations[0]

    fixture.fake.start(id, '\n把首页改成蓝色\n再加一个按钮')
    expect(await state()).toMatchObject({ title: '把首页改成蓝色', state: 'running' })
    fixture.fake.emit({ type: 'interactive-request-opened', sessionRevision: 1, conversationId: id, request: { kind: 'permission', requestId: 'r1', approval: { kind: 'command', command: 'npm install' } } } as never)
    expect(await state()).toMatchObject({ state: 'awaiting-approval', approval: { requestId: 'r1', runsCommand: true } })
    expect(JSON.stringify(fixture.events)).not.toContain('npm install')
    fixture.fake.emit({ type: 'interactive-request-resolved', sessionRevision: 1, conversationId: id, requestId: 'r1' })
    expect(await state()).not.toHaveProperty('approval')
    fixture.fake.emit({ type: 'interactive-request-opened', sessionRevision: 1, conversationId: id, request: { kind: 'question', requestId: 'r2' } } as never)
    expect(await state()).toMatchObject({ state: 'awaiting-answer' })
    fixture.fake.finish('turn-completed', id)
    expect(await state()).toMatchObject({ state: 'done' })

    fixture.fake.start(id, '第二句')
    expect(await state()).toMatchObject({ title: '把首页改成蓝色', state: 'running' })
    expect(await state()).not.toHaveProperty('hasProgress')
    fixture.fake.finish('turn-stopped', id, { reason: 'user-stopped' })
    expect(await state()).toMatchObject({ state: 'stopped', hasProgress: true })
    fixture.fake.finish('turn-stopped', id, { reason: 'insufficient-balance', hasProgress: false })
    expect(await state()).toMatchObject({ state: 'failed', detail: '余额不足', hasProgress: false })
    fixture.fake.finish('turn-failed', id, { error: { code: 'NETWORK_ERROR', customerMessage: '网络连接中断', retryable: true } })
    expect(await state()).toMatchObject({ state: 'failed', detail: '网络连接中断' })
  })

  it('leaves a stop without a known reason for the customer to check', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const id = await fixture.open(projectId)
    fixture.fake.start(id, '写一份说明')
    fixture.fake.finish('turn-stopped', id, { hasProgress: true })
    expect((await fixture.workspace()).projects[0].conversations[0]).not.toHaveProperty('hasProgress')
  })

  it('keeps the reason but offers no action if a turn stops before the send receipt', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const id = await fixture.open(projectId)
    fixture.fake.start(id, '写一份说明')
    fixture.fake.finish('turn-stopped', id, { reason: 'network-disconnected', sendUnconfirmed: true })
    const [entry] = (await fixture.workspace()).projects[0].conversations
    expect(entry).toMatchObject({ state: 'failed', detail: '网络中断' })
    expect(entry).not.toHaveProperty('hasProgress')
  })

  it('does not offer a paid action for an unconfirmed send even after reloading the project', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const id = await fixture.open(projectId)
    fixture.fake.start(id, '写一份说明')
    fixture.fake.finish('turn-failed', id, { error: { code: 'SEND_UNCONFIRMED', customerMessage: '请先核对对话内容', retryable: false }, hasProgress: true, requestSent: true })
    const [entry] = (await fixture.workspace()).projects[0].conversations
    expect(entry).toMatchObject({ state: 'failed', detail: '请先核对对话内容' })
    expect(entry).not.toHaveProperty('hasProgress')
    await fixture.prepareToQuit()
    fixture.dispose()
    fixture.fake.restart()
    const again = createFixture({ disk: fixture.disk, fake: fixture.fake })
    await again.followAccount()
    expect((await again.workspace()).projects[0].conversations[0]).not.toHaveProperty('hasProgress')
  })

  it('follows a name that was changed on the home page, and lets go of a conversation that was removed there', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const task = take(await fixture.service.addTask({ projectId, title: '改首页' }))
    const { conversationId } = take(await fixture.service.assignTask({ taskId: task.taskId, providerId: 'claude' }))
    const other = await fixture.open(projectId)
    take(await fixture.service.saveLayout({ projectId, layout: { windowIds: [conversationId, other], focusedId: conversationId } }))
    const rename = (title: string) => fixture.fake.emit({ type: 'conversation-updated', sessionRevision: 1, conversation: { conversationId, title } } as never)
    rename('首页换颜色')
    rename('新对话')
    expect((await fixture.workspace()).projects[0].conversations[0].title).toBe('首页换颜色')

    fixture.fake.emit({ type: 'conversation-removed', sessionRevision: 1, conversationId })
    const { projects, tasks } = await fixture.workspace()
    expect(projects[0]).toMatchObject({ conversations: [{ conversationId: other }], layout: { windowIds: [other] } })
    expect(projects[0].layout).not.toHaveProperty('focusedId')
    expect(tasks[0]).toMatchObject({ taskId: task.taskId, state: 'todo' })
    expect(tasks[0]).not.toHaveProperty('conversationId')
  })

  it('lets go of a conversation that turns out to be gone when it is opened after a restart', async () => {
    const first = createFixture()
    const { projectId } = await first.addProject()
    const ids = [await first.open(projectId), await first.open(projectId)]
    await first.prepareToQuit()
    first.fake.restart()
    first.fake.forget(ids[0])
    const second = createFixture({ disk: first.disk, fake: first.fake })
    expect(await second.service.openConversation({ projectId, conversationId: ids[0] })).toMatchObject({ ok: false, error: { code: 'CONVERSATION_NOT_FOUND' } })
    expect((await second.workspace()).projects[0].conversations.map(({ conversationId }) => conversationId)).toEqual([ids[1]])
  })

  it('gathers the steps of a turn into one event and ignores conversations of other pages', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const id = await fixture.open(projectId)
    fixture.fake.start(id, '开始')
    fixture.events.length = 0
    const step = (label: string, conversationId = id) => fixture.fake.emit({ type: 'tool-activity', sessionRevision: 1, conversationId, turnId: 't1', message: { activity: { label } } } as never)
    step('读取文件')
    step('修改文件')
    step('别处的一步', 'elsewhere')
    expect(fixture.events).toEqual([])
    expect(fixture.timers.size).toBe(1)
    fixture.runTimers()
    expect(fixture.events).toHaveLength(1)
    expect(fixture.events[0].snapshot.projects[0].conversations[0].detail).toBe('修改文件')
  })

  it('opens with the permission the customer chose for this AI, or else the most careful one', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    await fixture.open(projectId)
    fixture.fake.controls.savedPermission = 'full-access'
    await fixture.open(projectId)
    expect(fixture.fake.created).toMatchObject([{ permissionMode: 'ask' }, { permissionMode: 'full-access' }])
  })

  it('passes on why an AI cannot be used, and never keeps a conversation that was not opened', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    fixture.fake.controls.refuseCreate = { ok: false, error: { code: 'TOOL_NOT_INSTALLED', customerMessage: '尚未安装 Codex', retryable: false, actionHint: 'install-tool' } }
    expect(await fixture.service.createConversation({ projectId, providerId: 'codex' })).toEqual({
      ok: false, error: { code: 'TOOL_UNAVAILABLE', customerMessage: '尚未安装 Codex', retryable: false, actionHint: 'install-tool' },
    })
    fixture.fake.controls.refuseCreate = null
    fixture.fake.refusedFolders.add(shop)
    expect(await fixture.service.createConversation({ projectId, providerId: 'codex' })).toMatchObject({ ok: false, error: { code: 'FOLDER_MISSING' } })
    expect((await fixture.workspace()).projects[0].conversations).toEqual([])
  })
})

describe('code workbench after a restart', () => {
  it('still has the projects, conversations and window layout, and hands each conversation back before it is read', async () => {
    const first = createFixture()
    const { projectId } = await first.addProject()
    const [left, right] = [await first.open(projectId, 'codex'), await first.open(projectId, 'claude')]
    take(await first.service.saveLayout({ projectId, layout: { windowIds: [right, left, 'someone-else', left], focusedId: 'someone-else', maximizedId: left, panel: 'changes', panelWidth: 420 } }))
    first.fake.start(left, '做到一半')
    first.fake.start(right, '做完的')
    first.fake.finish('turn-completed', right)
    await first.prepareToQuit()
    first.dispose()
    first.fake.restart()

    const second = createFixture({ disk: first.disk, fake: first.fake })
    await second.followAccount()
    const [project] = (await second.workspace()).projects
    expect(project.layout).toEqual({ windowIds: [right, left], maximizedId: left, panel: 'changes', panelWidth: 420 })
    expect(project.conversations).toMatchObject([{ title: '做到一半', state: 'failed', detail: '已中断' }, { title: '做完的', state: 'done' }])
    expect(second.fake.rooms.size).toBe(0)

    expect(take(await second.service.openConversation({ projectId, conversationId: left }))).toEqual({ resumed: true })
    expect([...second.fake.rooms]).toEqual([left])
    const restore = vi.spyOn(second.fake.chat.hosted, 'restore')
    expect(take(await second.service.openConversation({ projectId, conversationId: left }))).toEqual({ resumed: true })
    expect(restore).not.toHaveBeenCalled()
    const fresh = await second.open(projectId)
    expect(take(await second.service.openConversation({ projectId, conversationId: fresh }))).toEqual({ resumed: false })
  })

  it('explains a conversation or folder that is gone', async () => {
    const first = createFixture()
    const { projectId } = await first.addProject()
    const id = await first.open(projectId)
    await first.prepareToQuit()
    first.dispose()
    first.fake.restart()
    const second = createFixture({ disk: first.disk, fake: first.fake })
    second.fake.refusedFolders.add(shop)
    expect(await second.service.openConversation({ projectId, conversationId: id })).toMatchObject({ ok: false, error: { code: 'FOLDER_MISSING' } })
    expect(await second.service.openConversation({ projectId, conversationId: 'nobody' })).toMatchObject({ ok: false, error: { code: 'CONVERSATION_NOT_FOUND' } })
    const other = createFixture({ disk: first.disk })
    expect(await other.service.openConversation({ projectId, conversationId: id })).toMatchObject({ ok: false, error: { code: 'CONVERSATION_NOT_FOUND' } })
  })

  it('writes the newest state once however many changes come in a row', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const id = await fixture.open(projectId)
    await fixture.prepareToQuit()
    const before = fixture.disk.state.writes
    await Promise.all([400, 410, 420, 430].map((panelWidth) => fixture.service.saveLayout({ projectId, layout: { windowIds: [id], panelWidth } })))
    expect(fixture.disk.state.writes - before).toBeLessThanOrEqual(2)
    expect(JSON.parse(fixture.disk.files.get('xm:7')!).projects[0].layout.panelWidth).toBe(430)
  })
})

describe('code workbench changes', () => {
  it('remembers which changes were looked at until their content changes', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const file = (changeId: string) => ({ changeId, name: 'a.txt', kind: 'modified' as const, added: 1, removed: 0, lines: [] })
    vi.mocked(fixture.options.readChanges).mockResolvedValue({ status: 'ready', truncated: false, files: [file('one'), file('two')] })
    take(await fixture.service.setChangeViewed({ projectId, changeId: 'one', viewed: true }))
    expect(take(await fixture.service.listChanges({ projectId }))).toMatchObject({ files: [{ viewed: true }, { viewed: false }] })
    take(await fixture.service.setChangeViewed({ projectId, changeId: 'one', viewed: false }))
    expect(take(await fixture.service.listChanges({ projectId }))).toMatchObject({ files: [{ viewed: false }, { viewed: false }] })
  })

  it('starts another reading for whoever asks while one is on its way, one for all of them', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    let answer!: (changes: ProjectChanges) => void
    vi.mocked(fixture.options.readChanges).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    const early = fixture.service.listChanges({ projectId })
    await vi.waitFor(() => expect(answer).toBeDefined())
    vi.mocked(fixture.options.readChanges).mockResolvedValue({ status: 'ready', truncated: true, files: [] })
    const late = [fixture.service.listChanges({ projectId }), fixture.service.listChanges({ projectId })]
    await Promise.resolve()
    expect(fixture.options.readChanges).toHaveBeenCalledTimes(1)
    answer({ status: 'ready', truncated: false, files: [] })
    expect(take(await early)).toMatchObject({ truncated: false })
    for (const result of await Promise.all(late)) expect(take(result)).toMatchObject({ truncated: true })
    expect(fixture.options.readChanges).toHaveBeenCalledTimes(2)
  })

  it('says so when a reading fails, without the reason of the system', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    vi.mocked(fixture.options.readChanges).mockImplementationOnce(async () => { throw new Error('C:\\secret') })
    expect(await fixture.service.listChanges({ projectId })).toEqual({ ok: false, error: { code: 'READ_FAILED', customerMessage: '读取失败，请重试。', retryable: true } })
    expect(take(await fixture.service.listChanges({ projectId }))).toMatchObject({ status: 'ready' })
  })
})

function fullWorkbench(full: 'projects' | 'tasks') {
  const fixture = createFixture()
  const time = '2026-12-26T00:00:00.000Z'
  const current = { projectId: 'current', path: shop, lastUsedAt: time, conversations: [], viewedChangeIds: [], layout: null }
  const archive = {
    ...current, projectId: 'old', path: site, removed: true, viewedChangeIds: ['important'],
    layout: { windowIds: ['history'] },
    conversations: [{ conversationId: 'history', providerId: 'codex', title: '记录', untitled: false, state: 'done', createdAt: time, updatedAt: time }],
  }
  const projects = [archive, current, ...Array.from({ length: full === 'projects' ? limits.maxProjects - 2 : 0 }, (_, index) =>
    ({ ...current, projectId: `p-${index}`, path: path.join(home, `p-${index}`) }))]
  const tasks = Array.from({ length: full === 'tasks' ? limits.maxTasks : 3 }, (_, index) => ({
    taskId: `task-${index}`, projectId: index < 3 ? 'old' : 'current', title: `任务${index}`, done: index === 2, updatedAt: time,
    ...(index === 1 ? { providerId: 'codex', conversationId: 'history' } : {}),
  }))
  fixture.disk.files.set('xm:7', JSON.stringify({ projects, tasks }))
  const add = () => {
    if (full === 'tasks') return fixture.service.addTask({ projectId: 'current', title: '新任务' })
    fixture.folders.push(path.join(home, 'new'))
    return fixture.service.addProject()
  }
  return { ...fixture, add, archive, tasks }
}

describe.each(['tasks', 'projects'] as const)('code workbench at capacity: %s', (full) => {
  it.each([
    { level: 'project name', suffix: ['Cafe\u0301'], shown: ['Cafe\u0301'] },
    { level: 'ancestor', suffix: ['Cafe\u0301', '客户', '官网'], shown: ['…', '客户', '官网'] },
  ])('looks past a canonically equivalent $level when naming the cleanup target', async ({ suffix, shown }) => {
    const fixture = fullWorkbench(full)
    const data = await fixture.disk.store.read({ siteId: 'xm', userId: 7 })
    data.projects[0] = { ...data.projects[0], path: path.join(home, '春季', ...suffix) }
    data.projects[1] = { ...data.projects[1], path: path.join(home, '秋季', 'Café', ...suffix.slice(1)) }
    fixture.disk.files.set('xm:7', JSON.stringify(data))
    vi.mocked(fixture.options.confirmCleanup!).mockResolvedValueOnce(false)

    await fixture.add()
    expect(fixture.disk.state.writes).toBe(0)
    expect(fixture.options.confirmCleanup).toHaveBeenCalledExactlyOnceWith({
      name: path.join('春季', ...shown), tasks: 3, unfinished: 2,
    })
    expect(await fixture.add()).toMatchObject({ ok: true })
    expect(fixture.disk.state.writes).toBe(1)
  })

  it.each(['east', 'west'])('identifies the older %s folder even when both parent names match', async (older) => {
    const fixture = fullWorkbench(full)
    const owner = { siteId: 'xm', userId: 7 } as const
    const data = await fixture.disk.store.read(owner)
    const archived = ['east', 'west'].map((region) => ({
      ...data.projects[0], projectId: `p-${region}`, path: path.join(home, region, '客户', '官网'),
      lastUsedAt: region === older ? '2026-12-01T00:00:00.000Z' : '2026-12-02T00:00:00.000Z',
      conversations: [], layout: null,
    }))
    data.projects = [...archived, ...data.projects.slice(1, limits.maxProjects - 1)]
    data.tasks = data.tasks.map((task, index) => ({
      ...task, projectId: archived[index]?.projectId ?? 'current', conversationId: undefined,
    }))
    fixture.disk.files.set('xm:7', JSON.stringify(data))

    expect(await fixture.add()).toMatchObject({ ok: true })
    expect(fixture.options.confirmCleanup).toHaveBeenCalledExactlyOnceWith({
      name: path.join(older, '客户', '官网'), tasks: 1, unfinished: 1,
    })
    const saved = await fixture.disk.store.read(owner)
    const other = older === 'east' ? 'p-west' : 'p-east'
    expect(saved.projects.filter((project) => project.removed).map((project) => project.projectId)).toEqual([other])
    expect(saved.tasks.filter((task) => task.projectId !== 'current').map((task) => task.projectId)).toEqual([other])
  })

  it.each([
    { nested: [], shown: [] },
    { nested: ['照片', '客户'], shown: ['…', '客户'] },
  ])('distinguishes a folder named like the home label above $nested', async ({ nested, shown }) => {
    const fixture = fullWorkbench(full)
    const data = await fixture.disk.store.read({ siteId: 'xm', userId: 7 })
    data.projects[0] = { ...data.projects[0], path: path.join(home, '个人文件夹', ...nested, '官网') }
    data.projects[1] = { ...data.projects[1], path: path.join(home, ...nested, '官网') }
    fixture.disk.files.set('xm:7', JSON.stringify(data))
    expect(await fixture.add()).toMatchObject({ ok: true })
    expect(fixture.options.confirmCleanup).toHaveBeenCalledExactlyOnceWith({
      name: path.join('个人文件夹', '个人文件夹', ...shown, '官网'), tasks: 3, unfinished: 2,
    })
  })

  it('keeps the whole removed project after a failed write and the next successful save', async () => {
    const fixture = fullWorkbench(full)
    fixture.disk.state.failing = true
    expect(await fixture.add()).toMatchObject({ ok: false, error: { code: 'SAVE_FAILED' } })
    fixture.disk.state.failing = false
    take(await fixture.service.saveLayout({ projectId: 'current', layout: { windowIds: [] } }))
    const saved = JSON.parse(fixture.disk.files.get('xm:7')!)
    expect(saved.projects[0]).toMatchObject(fixture.archive)
    expect(saved.tasks).toEqual(fixture.tasks)
    take(await fixture.service.restoreProject({ projectId: 'old' }))
    expect((await fixture.workspace()).tasks.slice(0, 3).map(({ state }) => state)).toEqual(['todo', 'running', 'done'])
  })

  it('asks once for the exact unfinished count and leaves the archive intact on cancel', async () => {
    const fixture = fullWorkbench(full)
    const confirm = vi.fn(async () => false)
    fixture.options.confirmCleanup = confirm
    const answer = await fixture.add()
    expect(confirm).toHaveBeenCalledExactlyOnceWith({ name: '官网', tasks: 3, unfinished: 2 })
    if (full === 'projects') expect(answer).toMatchObject({ ok: true, data: { canceled: true, project: null } })
    else expect(answer.ok).toBe(false)
    expect(fixture.disk.state.writes).toBe(0)
    take(await fixture.service.restoreProject({ projectId: 'old' }))
    expect((await fixture.workspace()).tasks).toHaveLength(fixture.tasks.length)
  })

  it('reclaims only the agreed project and persists the addition in the same write', async () => {
    const fixture = fullWorkbench(full)
    expect(await fixture.add()).toMatchObject({ ok: true })
    expect(fixture.options.confirmCleanup).toHaveBeenCalledExactlyOnceWith({ name: '官网', tasks: 3, unfinished: 2 })
    expect(fixture.disk.state.writes).toBe(1)
    const reopened = createFixture({ disk: fixture.disk })
    expect(await reopened.service.restoreProject({ projectId: 'old' })).toMatchObject({ ok: false, error: { code: 'PROJECT_NOT_FOUND' } })
    const { projects, tasks } = await reopened.workspace()
    if (full === 'tasks') {
      expect(tasks).toHaveLength(limits.maxTasks - 2)
      expect(tasks[0].title).toBe('新任务')
    } else {
      expect(projects).toHaveLength(limits.maxProjects)
      expect(projects.some(({ name }) => name === 'new')).toBe(true)
    }
  })

  it('does not reclaim a project restored during confirmation', async () => {
    const fixture = fullWorkbench(full)
    fixture.options.confirmCleanup = async () => {
      take(await fixture.service.restoreProject({ projectId: 'old' }))
      return true
    }
    expect(await fixture.add()).toMatchObject({ ok: false, error: { code: 'LIMIT_REACHED' } })
    expect((await fixture.workspace()).tasks).toHaveLength(fixture.tasks.length)
  })

  it('does not reuse a cleanup confirmation after switching accounts', async () => {
    const fixture = fullWorkbench(full)
    fixture.options.confirmCleanup = async () => {
      fixture.beginSwitch()
      await fixture.finishSwitch({ siteId: 'api', userId: 7, sessionRevision: 2 })
      return true
    }
    await fixture.add()
    expect(fixture.disk.state.writes).toBe(0)
    expect(await fixture.workspace()).toEqual({ projects: [], tasks: [] })
  })
})

it('distinguishes the removed project from a namesake just selected in the folder picker', async () => {
  const fixture = fullWorkbench('projects')
  fixture.folders.push(path.join(home, '官网'))
  const added = take(await fixture.service.addProject())
  expect(added.project?.folderLabel).toBe(path.join('个人文件夹', '官网'))
  expect(fixture.options.confirmCleanup).toHaveBeenCalledExactlyOnceWith({
    name: path.join('work', '官网'), tasks: 3, unfinished: 2,
  })
})

describe('code workbench task cleanup', () => {
  it('restores separate batches in any order without sorting by completion time', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const add = async (title: string) => take(await fixture.service.addTask({ projectId, title }))
    const oldest = await add('旧任务')
    const middle = await add('中间的任务')
    await add('第三项')
    take(await fixture.service.setTaskDone({ taskId: oldest.taskId, done: true }))
    const original = await fixture.workspace()
    const first = take(await fixture.service.removeTasks({ completed: true }))
    const second = take(await fixture.service.removeTasks({ taskId: middle.taskId }))
    const latest = await add('新任务')
    take(await fixture.service.restoreTasks({ undoId: first.undoId }))
    take(await fixture.service.restoreTasks({ undoId: second.undoId }))
    expect((await fixture.workspace()).tasks).toEqual([latest, ...original.tasks])
  })

  it('does not show or save a pending deletion when another save follows a failed write', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const task = take(await fixture.service.addTask({ projectId, title: '待处理' }))
    let reject!: (error: Error) => void
    vi.spyOn(fixture.disk.store, 'write').mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail }))
    const removal = fixture.service.removeTasks({ taskId: task.taskId })
    await vi.waitFor(() => expect(reject).toBeDefined())
    const reading = await fixture.workspace()
    const saving = fixture.service.saveLayout({ projectId, layout: { windowIds: [] } })
    reject(new Error('disk full'))
    expect(await removal).toMatchObject({ ok: false, error: { code: 'SAVE_FAILED' } })
    take(await saving)
    expect(reading.tasks).toEqual([task])
    expect((await createFixture({ disk: fixture.disk }).workspace()).tasks).toEqual([task])
  })

  it('releases capacity on an all-visible full list without purging an unrelated empty project', async () => {
    const fixture = fullWorkbench('tasks')
    const saved = JSON.parse(fixture.disk.files.get('xm:7')!)
    saved.tasks = fixture.tasks.map((task) => ({ ...task, projectId: 'current' }))
    fixture.disk.files.set('xm:7', JSON.stringify(saved))
    expect(await fixture.add()).toMatchObject({ ok: false, error: { code: 'LIMIT_REACHED', customerMessage: expect.stringContaining('清理已完成') } })
    expect(fixture.options.confirmCleanup).not.toHaveBeenCalled()
    expect(fixture.disk.state.writes).toBe(0)
    const { removed } = take(await fixture.service.removeTasks({ completed: true }))
    expect(removed).toBe(1)
    expect(await fixture.add()).toMatchObject({ ok: true })
    expect((await fixture.workspace()).tasks).toHaveLength(limits.maxTasks)
    take(await fixture.service.restoreProject({ projectId: 'old' }))
  })

  it('removes just one assigned task without closing its conversation and restores it once', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const { taskId } = take(await fixture.service.addTask({ projectId, title: '留住对话' }))
    await fixture.service.assignTask({ taskId, providerId: 'codex' })
    const before = await fixture.workspace()
    const { undoId, removed } = take(await fixture.service.removeTasks({ taskId }))
    expect(removed).toBe(1)
    expect(fixture.events.at(-1)?.snapshot).toEqual({ projects: before.projects, tasks: [] })
    expect(take(await fixture.service.restoreTasks({ undoId }))).toEqual({ restored: 1 })
    expect(await fixture.service.restoreTasks({ undoId })).toMatchObject({ ok: false, error: { code: 'TASK_NOT_FOUND' } })
    expect(await createFixture({ disk: fixture.disk }).workspace()).toEqual(before)
  })

  it('never resurrects a conversation removed while its task was waiting for undo', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const { taskId } = take(await fixture.service.addTask({ projectId, title: '留住任务' }))
    const { conversationId } = take(await fixture.service.assignTask({ taskId, providerId: 'codex' }))
    const { undoId } = take(await fixture.service.removeTasks({ taskId }))
    fixture.fake.emit({ type: 'conversation-removed', sessionRevision: 1, conversationId })
    take(await fixture.service.restoreTasks({ undoId }))
    const [task] = (await fixture.workspace()).tasks
    expect(task.state).toBe('todo')
    expect(task.conversationId).toBeUndefined()
    expect(task.providerId).toBeUndefined()
  })

  it('rejects cleanup while assigning and consumes an undo id only once on a double click', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const { taskId } = take(await fixture.service.addTask({ projectId, title: '改首页' }))
    const opening = fixture.service.assignTask({ taskId, providerId: 'claude' })
    const removal = fixture.service.removeTasks({ taskId })
    const hiding = fixture.service.removeProject({ projectId })
    expect(await removal).toMatchObject({ ok: false, error: { code: 'PROJECT_BUSY' } })
    expect(await hiding).toMatchObject({ ok: false, error: { code: 'PROJECT_BUSY' } })
    take(await opening)
    const { undoId } = take(await fixture.service.removeTasks({ taskId }))
    const replies = await Promise.all([fixture.service.restoreTasks({ undoId }), fixture.service.restoreTasks({ undoId })])
    expect(replies.map((reply) => reply.ok)).toEqual([true, false])
    expect((await fixture.workspace()).tasks).toHaveLength(1)
  })

  it('keeps a whole cleanup available until the missing project returns and persists it exactly once', async () => {
    const { service, workspace, addProject, disk } = createFixture()
    const first = await addProject(shop)
    const second = await addProject(site)
    for (const project of [first, second]) {
      const { taskId } = take(await service.addTask({ projectId: project.projectId, title: project.name }))
      take(await service.setTaskDone({ taskId, done: true }))
    }
    const pending = take(await service.addTask({ projectId: second.projectId, title: '待办' }))
    const before = await workspace()
    const { undoId } = take(await service.removeTasks({ completed: true }))
    take(await service.removeProject({ projectId: first.projectId }))
    expect(await service.restoreTasks({ undoId })).toMatchObject({ ok: false, error: { code: 'PROJECT_NOT_FOUND' } })
    expect((await workspace()).tasks).toEqual([pending])
    take(await service.restoreProject({ projectId: first.projectId }))
    expect(take(await service.restoreTasks({ undoId }))).toEqual({ restored: 2 })
    expect(await service.restoreTasks({ undoId })).toMatchObject({ ok: false, error: { code: 'TASK_NOT_FOUND' } })
    expect((await createFixture({ disk }).workspace()).tasks).toEqual(before.tasks)
  })

  it('clears only visible completed tasks and restores their order without losing later additions', async () => {
    const fixture = fullWorkbench('tasks')
    const { service } = fixture
    take(await service.setTaskDone({ taskId: 'task-3', done: true }))
    take(await service.setTaskDone({ taskId: 'task-5', done: true }))
    const before = await fixture.workspace()
    expect(await service.removeTasks({ taskId: 'task-2' })).toMatchObject({ ok: false })
    const { undoId, removed } = take(await service.removeTasks({ completed: true }))
    expect(removed).toBe(2)
    const tasks = (await fixture.workspace()).tasks
    expect(tasks).toEqual(before.tasks.filter(({ state }) => state !== 'done'))
    const added = take(await service.addTask({ projectId: 'current', title: '新任务' }))
    expect(await service.restoreTasks({ undoId })).toMatchObject({ ok: false, error: { code: 'LIMIT_REACHED' } })
    expect(fixture.options.confirmCleanup).not.toHaveBeenCalled()
    take(await service.removeTasks({ taskId: 'task-4' }))
    expect(take(await service.restoreTasks({ undoId }))).toEqual({ restored: 2 })
    expect((await fixture.workspace()).tasks).toEqual([added, ...before.tasks.filter(({ taskId }) => taskId !== 'task-4')])
    take(await service.restoreProject({ projectId: 'old' }))
    expect((await fixture.workspace()).tasks.find(({ taskId }) => taskId === 'task-2')?.state).toBe('done')
  })

  it('keeps both the list and undo available after failed writes, but never across logins', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const { taskId } = take(await fixture.service.addTask({ projectId, title: '待办' }))
    const before = await fixture.workspace()
    fixture.disk.state.failing = true
    expect(await fixture.service.removeTasks({ taskId })).toMatchObject({ ok: false, error: { code: 'SAVE_FAILED' } })
    expect(await fixture.workspace()).toEqual(before)
    fixture.disk.state.failing = false
    const { undoId } = take(await fixture.service.removeTasks({ taskId }))
    fixture.disk.state.failing = true
    expect(await fixture.service.restoreTasks({ undoId })).toMatchObject({ ok: false, error: { code: 'SAVE_FAILED' } })
    expect((await fixture.workspace()).tasks).toEqual([])
    fixture.disk.state.failing = false
    take(await fixture.service.restoreTasks({ undoId }))
    expect(await fixture.workspace()).toEqual(before)
    const next = take(await fixture.service.removeTasks({ taskId }))
    fixture.disk.files.set('api:7', fixture.disk.files.get('xm:7')!)
    await fixture.finishSwitch({ siteId: 'api', userId: 7, sessionRevision: 2 })
    expect(await fixture.service.restoreTasks({ undoId: next.undoId })).toMatchObject({ ok: false })
    expect((await fixture.workspace()).tasks).toEqual([])
  })
})

describe('code workbench tasks', () => {
  it('saves a repeated submission once and allows deliberate additions after it finishes', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const other = await fixture.addProject(site)
    const input = { projectId, title: '改首页' }
    const add = () => fixture.service.addTask(input)
    const [first, repeated, otherTitle, otherProject] = await Promise.all([
      add(), add(), fixture.service.addTask({ projectId, title: '改导航' }), fixture.service.addTask({ ...input, projectId: other.projectId }),
    ])
    expect(repeated).toEqual(first)
    expect(new Set([take(first).taskId, take(otherTitle).taskId, take(otherProject).taskId]).size).toBe(3)
    expect((await fixture.workspace()).tasks).toHaveLength(3)
    expect(take(await add()).taskId).not.toEqual(take(first).taskId)
    expect((await createFixture({ disk: fixture.disk }).workspace()).tasks).toHaveLength(4)
  })

  it('rolls a failed submission back once and accepts a retry with the same title', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const write = vi.spyOn(fixture.disk.store, 'write')
    const add = () => fixture.service.addTask({ projectId, title: '改首页' })
    fixture.disk.state.failing = true
    const [first, repeated] = await Promise.all([add(), add()])
    expect(first).toMatchObject({ ok: false, error: { code: 'SAVE_FAILED' } })
    expect(repeated).toEqual(first)
    expect(write).toHaveBeenCalledTimes(1)
    expect((await fixture.workspace()).tasks).toEqual([])
    fixture.disk.state.failing = false
    const task = take(await add())
    expect((await fixture.workspace()).tasks).toEqual([task])
  })

  it('keeps overlapping submissions with the same project and title separate across accounts', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    fixture.disk.files.set('api:7', fixture.disk.files.get('xm:7')!)
    const write = fixture.disk.store.write
    let release!: () => void
    vi.spyOn(fixture.disk.store, 'write').mockImplementationOnce(async (owner, data) => {
      await new Promise<void>((resolve) => { release = resolve })
      await write(owner, data)
    })
    const add = () => fixture.service.addTask({ projectId, title: '改首页' })
    const first = add()
    await vi.waitFor(() => expect(release).toBeDefined())
    fixture.beginSwitch()
    await fixture.finishSwitch({ siteId: 'api', userId: 7, sessionRevision: 2 })
    const current = add()
    release()
    const task = take(await current)
    expect(task.taskId).not.toBe(take(await first).taskId)
    expect((await fixture.workspace()).tasks).toEqual([task])
  })

  it('does not use a late folder grant to assign a task after changing accounts', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const { taskId } = take(await fixture.service.addTask({ projectId, title: '改首页' }))
    const { hosted } = fixture.fake.chat
    const grant = hosted.grantFolder
    let release!: () => void
    vi.spyOn(hosted, 'grantFolder').mockImplementationOnce(async (folder) => {
      const granted = await grant(folder)
      await new Promise<void>((resolve) => { release = resolve })
      return granted
    })
    const first = fixture.service.assignTask({ taskId, providerId: 'codex' })
    await vi.waitFor(() => expect(release).toBeDefined())
    fixture.beginSwitch()
    await fixture.finishSwitch({ siteId: 'api', userId: 7, sessionRevision: 2 })
    release()
    expect(await first).toMatchObject({ ok: false, error: { code: 'OPEN_FAILED' } })
    expect(fixture.fake.created).toHaveLength(0)
    expect((await fixture.workspace()).tasks).toEqual([])
  })

  it('opens one draft per task even when retried after a rejected assignment', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const { taskId } = take(await fixture.service.addTask({ projectId, title: '改首页' }))
    const open = vi.spyOn(fixture.fake.chat, 'createConversation')
    const assign = () => fixture.service.assignTask({ taskId, providerId: 'codex' })
    fixture.fake.controls.refuseCreate = { ok: false, error: { code: 'TOOL_NOT_INSTALLED', customerMessage: '尚未安装 Codex', retryable: false } }
    const [failure, repeated] = await Promise.all([assign(), assign()])
    expect(failure).toMatchObject({ ok: false, error: { code: 'TOOL_UNAVAILABLE' } })
    expect(repeated).toEqual(failure)
    expect(open).toHaveBeenCalledTimes(1)
    fixture.fake.controls.refuseCreate = null
    const [first, second, changed] = await Promise.all([assign(), assign(), fixture.service.assignTask({ taskId, providerId: 'claude' })])
    expect(second).toEqual(first)
    expect(changed).toMatchObject({ ok: false, error: { code: 'OPEN_FAILED', customerMessage: expect.stringContaining('指派') } })
    expect(await assign()).toMatchObject({ ok: false, error: { code: 'OPEN_FAILED' } })
    expect(fixture.fake.created).toHaveLength(1)
    expect((await fixture.workspace()).tasks).toMatchObject([{ taskId, providerId: 'codex', conversationId: take(first).conversationId }])
  })

  it('opens a conversation for a task without sending anything, and keeps it until it is ticked off', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const { taskId } = take(await fixture.service.addTask({ projectId, title: '改首页颜色' }))
    fixture.events.length = 0
    const { conversationId } = take(await fixture.service.assignTask({ taskId, providerId: 'claude' }))
    expect(fixture.fake.created).toMatchObject([{ providerId: 'claude', title: '改首页颜色' }])
    expect(fixture.events).toMatchObject([
      { snapshot: { projects: [{ conversations: [] }], tasks: [{ taskId, state: 'todo', assigningTo: 'claude' }] } },
      { snapshot: { projects: [{ conversations: [{ conversationId }] }], tasks: [{ taskId, conversationId }] } },
    ])
    expect((await fixture.workspace()).tasks).toMatchObject([{ state: 'running', providerId: 'claude', conversationId }])
    expect(take(await fixture.service.setTaskDone({ taskId, done: true })).state).toBe('done')
    expect(take(await fixture.service.setTaskDone({ taskId, done: false })).state).toBe('running')
    expect(await fixture.service.setTaskDone({ taskId: 'nobody', done: true })).toMatchObject({ ok: false, error: { code: 'TASK_NOT_FOUND' } })
  })

  it('shares an in-flight assignment by task while opening other tasks independently', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const { taskId } = take(await fixture.service.addTask({ projectId, title: '改首页' }))
    const other = take(await fixture.service.addTask({ projectId, title: '改导航' }))
    const [first, duplicate, changed, second] = await Promise.all([
      fixture.service.assignTask({ taskId, providerId: 'claude' }),
      fixture.service.assignTask({ taskId, providerId: 'claude' }),
      fixture.service.assignTask({ taskId, providerId: 'codex' }),
      fixture.service.assignTask({ taskId: other.taskId, providerId: 'codex' }),
    ])
    expect(duplicate).toEqual(first)
    expect(changed).toMatchObject({ ok: false, error: { code: 'OPEN_FAILED', customerMessage: expect.stringContaining('指派') } })
    expect(take(first).conversationId).not.toBe(take(second).conversationId)
    expect(fixture.fake.created).toHaveLength(2)
    await fixture.prepareToQuit()
    const { projects, tasks } = await createFixture({ disk: fixture.disk }).workspace()
    expect(tasks).toMatchObject([
      { taskId: other.taskId, providerId: 'codex', conversationId: take(second).conversationId },
      { taskId, providerId: 'claude', conversationId: take(first).conversationId },
    ])
    expect(projects[0].conversations).toHaveLength(2)
  })

  it.each([false, true])('reports the pending provider to a returning page and releases it after failure=%s', async (fails) => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const task = take(await fixture.service.addTask({ projectId, title: '改首页' }))
    const { taskId } = task
    const { chat } = fixture.fake
    const readOptions = chat.getProviderOptions
    let release!: () => void
    const hold = new Promise<void>((resolve) => { release = resolve })
    const options = vi.spyOn(chat, 'getProviderOptions').mockImplementationOnce(async (input) => {
      await hold
      return readOptions(input)
    })
    if (fails) fixture.fake.controls.refuseCreate = { ok: false, error: { code: 'TOOL_NOT_INSTALLED', customerMessage: '尚未安装 Claude Code', retryable: false } }
    const first = fixture.service.assignTask({ taskId, providerId: 'claude' })
    await vi.waitFor(() => expect(options).toHaveBeenCalledOnce())
    const waiting = await fixture.workspace()
    const changed = fixture.service.assignTask({ taskId, providerId: 'codex' })
    const same = fixture.service.assignTask({ taskId, providerId: 'claude' })
    const fromDisk = await createFixture({ disk: fixture.disk }).workspace()
    release()
    const reply = await first
    expect(waiting.tasks).toEqual([{ ...task, assigningTo: 'claude' }])
    expect(fromDisk.tasks).toEqual([task])
    expect(await changed).toMatchObject({ ok: false, error: { code: 'OPEN_FAILED', customerMessage: expect.stringContaining('指派') } })
    expect(await same).toEqual(reply)
    expect(options).toHaveBeenCalledOnce()
    expect(fixture.events.at(-1)?.snapshot.tasks).toEqual((await fixture.workspace()).tasks)
    expect(fixture.events.at(-1)?.snapshot.tasks[0]).not.toHaveProperty('assigningTo')
    if (fails) {
      expect(reply).toMatchObject({ ok: false, error: { code: 'TOOL_UNAVAILABLE' } })
      expect((await fixture.workspace()).tasks).toEqual([task])
      fixture.fake.controls.refuseCreate = null
      take(await fixture.service.assignTask({ taskId, providerId: 'codex' }))
    } else {
      expect(reply.ok).toBe(true)
    }
    expect(fixture.fake.created).toMatchObject([{ providerId: fails ? 'codex' : 'claude' }])
  })

  it('refuses a later assignment until the original conversation is gone', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const { taskId } = take(await fixture.service.addTask({ projectId, title: '改首页' }))
    const { conversationId } = take(await fixture.service.assignTask({ taskId, providerId: 'claude' }))
    expect(await fixture.service.assignTask({ taskId, providerId: 'codex' })).toMatchObject({ ok: false, error: { code: 'OPEN_FAILED' } })
    expect(fixture.fake.created).toHaveLength(1)
    expect((await fixture.workspace()).tasks).toMatchObject([{ taskId, conversationId, providerId: 'claude' }])
    fixture.fake.emit({ type: 'conversation-removed', sessionRevision: 1, conversationId })
    expect(take(await fixture.service.assignTask({ taskId, providerId: 'codex' })).conversationId).not.toBe(conversationId)
  })

  it('leaves a completed task alone until the customer reopens it', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const { taskId } = take(await fixture.service.addTask({ projectId, title: '改首页' }))
    const done = take(await fixture.service.setTaskDone({ taskId, done: true }))
    expect(await fixture.service.assignTask({ taskId, providerId: 'claude' })).toMatchObject({ ok: false, error: { code: 'OPEN_FAILED' } })
    expect(fixture.fake.created).toEqual([])
    expect((await fixture.workspace()).tasks).toEqual([done])
    take(await fixture.service.setTaskDone({ taskId, done: false }))
    take(await fixture.service.assignTask({ taskId, providerId: 'claude' }))
  })

  it('keeps a task checked off when it was completed while its conversation was opening', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const { taskId } = take(await fixture.service.addTask({ projectId, title: '改首页' }))
    const assigning = fixture.service.assignTask({ taskId, providerId: 'claude' })
    take(await fixture.service.setTaskDone({ taskId, done: true }))
    const { conversationId } = take(await assigning)
    expect((await fixture.workspace()).tasks).toMatchObject([{ taskId, state: 'done', conversationId }])
  })

  it('releases a failed assignment so that the next attempt can succeed', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const { taskId } = take(await fixture.service.addTask({ projectId, title: '改首页' }))
    const open = vi.spyOn(fixture.fake.chat, 'createConversation')
    fixture.fake.controls.refuseCreate = { ok: false, error: { code: 'TOOL_NOT_INSTALLED', customerMessage: '尚未安装 Codex', retryable: false } }
    const assign = () => fixture.service.assignTask({ taskId, providerId: 'codex' })
    const [first, duplicate] = await Promise.all([assign(), assign()])
    expect(first).toMatchObject({ ok: false, error: { code: 'TOOL_UNAVAILABLE' } })
    expect(duplicate).toEqual(first)
    expect(open).toHaveBeenCalledTimes(1)
    fixture.fake.controls.refuseCreate = null
    take(await assign())
    expect(fixture.fake.created).toHaveLength(1)
  })

  it('still opens the conversation when the task text cannot be used as its name', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const { taskId } = take(await fixture.service.addTask({ projectId, title: '名字不合适' }))
    take(await fixture.service.assignTask({ taskId, providerId: 'codex' }))
    expect(fixture.fake.created).toMatchObject([{ title: undefined }])
  })
})

describe('code workbench account changes', () => {
  it('does not share an in-flight assignment with the same task id on another account', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const { taskId } = take(await fixture.service.addTask({ projectId, title: '改首页' }))
    fixture.disk.files.set('api:7', fixture.disk.files.get('xm:7')!)
    const { chat } = fixture.fake
    const readOptions = chat.getProviderOptions
    let started!: () => void
    const reading = new Promise<void>((resolve) => { started = resolve })
    let release!: () => void
    vi.spyOn(chat, 'getProviderOptions').mockImplementationOnce(async (input) => {
      started()
      await new Promise<void>((resolve) => { release = resolve })
      return readOptions(input)
    })
    const first = fixture.service.assignTask({ taskId, providerId: 'claude' })
    await reading
    fixture.beginSwitch()
    await fixture.finishSwitch({ siteId: 'api', userId: 7, sessionRevision: 2 })
    const second = fixture.service.assignTask({ taskId, providerId: 'codex' })
    release()
    expect(await first).toMatchObject({ ok: false })
    expect(await second).toMatchObject({ ok: true })
    expect(fixture.fake.created).toMatchObject([{ providerId: 'codex' }])
  })

  it('keeps each account to its own projects', async () => {
    const fixture = createFixture()
    await fixture.addProject()
    fixture.beginSwitch()
    expect(await fixture.service.getWorkspace()).toMatchObject({ ok: false })
    await fixture.quiesce()
    fixture.events.length = 0
    await fixture.finishSwitch({ siteId: 'api', userId: 7, sessionRevision: 2 })
    expect(fixture.events).toEqual([{ type: 'workspace-changed', sessionRevision: 2, snapshot: { projects: [], tasks: [] } }])
    await fixture.addProject(site)
    fixture.beginSwitch()
    await fixture.finishSwitch({ siteId: 'xm', userId: 7, sessionRevision: 3 })
    expect((await fixture.workspace()).projects.map(({ name }) => name)).toEqual(['小店'])
  })

  it('writes and reports nothing for the next account when a folder is chosen too late', async () => {
    const fixture = createFixture()
    let choose!: (folder: string | null) => void
    vi.mocked(fixture.options.chooseFolder).mockImplementationOnce(() => new Promise((resolve) => { choose = resolve }))
    const adding = fixture.service.addProject()
    await vi.waitFor(() => expect(choose).toBeTypeOf('function'))
    fixture.beginSwitch()
    await fixture.finishSwitch({ siteId: 'xm', userId: 8, sessionRevision: 2 })
    fixture.events.length = 0
    choose(shop)
    expect(take(await adding)).toEqual({ canceled: true, project: null })
    expect(fixture.events).toEqual([])
    expect((await fixture.workspace()).projects).toEqual([])
    expect([...fixture.disk.files.keys()]).toEqual([])
  })

  it('stops reading changes, and marks what the conversation service stopped when the same person signs in again', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const id = await fixture.open(projectId)
    fixture.fake.start(id, '开始')
    let signal!: AbortSignal
    vi.mocked(fixture.options.readChanges).mockImplementationOnce((_, given) => {
      signal = given
      return new Promise((_resolve, reject) => given.addEventListener('abort', () => reject(new Error('stopped'))))
    })
    const reading = fixture.service.listChanges({ projectId })
    await vi.waitFor(() => expect(signal).toBeDefined())
    fixture.beginSwitch()
    await fixture.quiesce()
    expect(signal.aborted).toBe(true)
    expect(await reading).toMatchObject({ ok: false })
    expect(fixture.options.onError).not.toHaveBeenCalled()

    fixture.fake.active.clear()
    await fixture.finishSwitch({ siteId: 'xm', userId: 7, sessionRevision: 2 })
    expect(fixture.events.at(-1)).toMatchObject({ sessionRevision: 2, snapshot: { projects: [{ conversations: [{ state: 'failed', detail: '已中断' }] }] } })
  })

  it('never opens a folder of the person who left for the next one', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const { chat } = fixture.fake
    const readOptions = chat.getProviderOptions
    chat.getProviderOptions = async (input) => {
      fixture.beginSwitch()
      await fixture.finishSwitch({ siteId: 'xm', userId: 8, sessionRevision: 2 })
      return readOptions(input)
    }
    expect(await fixture.service.createConversation({ projectId, providerId: 'codex' })).toMatchObject({ ok: false })
    expect(fixture.fake.created).toEqual([])
    expect((await fixture.workspace()).projects).toEqual([])
  })

  it('does nothing while signed out and leaves nothing behind once disposed', async () => {
    const fixture = createFixture()
    const { projectId } = await fixture.addProject()
    const id = await fixture.open(projectId)
    fixture.fake.start(id, '开始')
    fixture.fake.emit({ type: 'tool-activity', sessionRevision: 1, conversationId: id, turnId: 't1', message: { activity: { label: '一步' } } } as never)
    expect(fixture.timers.size).toBe(1)
    fixture.dispose()
    expect(fixture.timers.size).toBe(0)
    expect(fixture.fake.listeners.size).toBe(0)
    fixture.events.length = 0
    fixture.fake.finish('turn-completed', id)
    expect(fixture.events).toEqual([])

    const signedOut = createFixture()
    signedOut.beginSwitch()
    await signedOut.finishSwitch(null)
    expect(await signedOut.service.getWorkspace()).toMatchObject({ ok: false })
    expect(await signedOut.service.createConversation({ projectId, providerId: 'codex' })).toMatchObject({ ok: false })
    expect(signedOut.fake.created).toEqual([])
  })
})
