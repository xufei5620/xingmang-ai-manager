import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeChat } from '../../code-workbench/fake-chat.test-support'
import { createCodeWorkbenchStore } from '../../code-workbench/store'
import { activeRelocatedFolderPolicy, configureRelocatedFolderAccess, setRelocatedFolderPolicy } from '../../relocated-folders'
import { CODE_WORKBENCH_LIMITS } from '../../ui-bridge/core/code-workbench-contract'
import type { UiAccountLease, UiResult } from '../../ui-bridge/core/common'
import type { CodexRemoteWindowsExecution } from '../codex-remote'
import { createCodingRuntime } from './coding'

const electron = vi.hoisted(() => ({
  showMessageBox: vi.fn(),
  showOpenDialog: vi.fn(), openPath: vi.fn(async (_folder: string) => ''), brokered: vi.fn(async (_folder: string) => undefined),
}))
vi.mock('electron', () => ({
  dialog: { showOpenDialog: electron.showOpenDialog, showMessageBox: electron.showMessageBox }, shell: { openPath: electron.openPath }, safeStorage: {},
}))

// 交给资源管理器的那条路在用例里不真的打开，只记下来；直接开的走假的 shell。
vi.mock('../../system-shell', async (importActual) => {
  const { createExternalShellLauncher } = await importActual<typeof import('../../system-shell')>()
  return {
    createExternalShellLauncher: (options: { platform?: NodeJS.Platform } = {}) => (options.platform
      ? createExternalShellLauncher(options) : { openPath: electron.brokered, openExternal: vi.fn() }),
  }
})

const initialPolicy = activeRelocatedFolderPolicy()
let root: string
let project: string

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-coding-domain-')))
  project = path.join(root, 'shop')
  fs.mkdirSync(project)
  electron.showOpenDialog.mockReset().mockResolvedValue({ canceled: false, filePaths: [project] })
  electron.showMessageBox.mockReset()
  electron.openPath.mockClear()
  electron.brokered.mockClear()
})

afterEach(async () => {
  setRelocatedFolderPolicy(initialPolicy)
  await fs.promises.rm(root, { recursive: true, force: true })
})

function take<T>(result: UiResult<T>): T {
  if (!result.ok) throw new Error(result.error.code)
  return result.data
}

const ordinary: CodexRemoteWindowsExecution = { mode: 'same-user', highIntegrity: false }

function createFixture(nativeChat: unknown = createFakeChat().chat, windowsExecution = ordinary) {
  let lease: UiAccountLease | null = { siteId: 'xm', userId: 7, sessionRevision: 1 }
  const runtimeLog = { log: vi.fn(), exception: vi.fn() }
  const runtime = createCodingRuntime({
    userDataDirectory: path.join(root, 'data'),
    platform: 'win32',
    windowsExecution,
    runtimeLog,
    accountSessionReady: Promise.resolve(),
    captureAccount: () => lease && { lease, isCurrent: () => true },
    mainWindow: () => ({}) as never,
    nativeChat: nativeChat as never,
  })
  return { runtime: runtime!, runtimeLog, setLease(next: UiAccountLease | null) { lease = next } }
}

describe('coding domain runtime', () => {
  describe.each(['projects', 'tasks'] as const)('at capacity for %s', (full) => {
    it.each(['春季', '秋季'])('identifies %s before reclaiming a project under equivalent parent names', async (older) => {
      const store = createCodeWorkbenchStore(path.join(root, 'data'))
      const owner = { siteId: 'xm', userId: 7 } as const
      const lastUsedAt = '2026-12-02T00:00:00.000Z'
      const base = { lastUsedAt, conversations: [], layout: null, viewedChangeIds: [] }
      const archived = [
        { projectId: 'spring', season: '春季', folder: 'Café' },
        { projectId: 'autumn', season: '秋季', folder: 'Cafe\u0301' },
      ].map(({ projectId, season, folder }) => ({
        ...base, projectId, path: path.join(root, season, folder, '官网'), removed: true,
        lastUsedAt: season === older ? '2026-12-01T00:00:00.000Z' : lastUsedAt,
      }))
      const [target, kept] = older === '春季' ? archived : [archived[1], archived[0]]
      const label = path.join(older, older === '春季' ? 'Café' : 'Cafe\u0301', '官网')
      const listed = Array.from({ length: full === 'projects' ? CODE_WORKBENCH_LIMITS.maxProjects - 2 : 1 }, (_, index) => ({
        ...base, projectId: `p-${index}`, path: path.join(root, `p-${index}`),
      }))
      const projects = [...archived, ...listed]
      const tasks = Array.from({ length: full === 'tasks' ? CODE_WORKBENCH_LIMITS.maxTasks : 2 }, (_, index) => ({
        taskId: `t-${index}`, projectId: archived[index]?.projectId ?? 'p-0', title: `待办${index}`, done: false, updatedAt: lastUsedAt,
      }))
      await store.write(owner, { projects, tasks })
      const { runtime } = createFixture()
      const add = () => full === 'projects' ? runtime.service.addProject() : runtime.service.addTask({ projectId: 'p-0', title: '新任务' })
      electron.showMessageBox.mockResolvedValueOnce({ response: 0 }).mockResolvedValueOnce({ response: 1 })
      const canceled = await add()
      if (full === 'projects') expect(canceled).toMatchObject({ ok: true, data: { canceled: true, project: null } })
      else expect(canceled).toMatchObject({ ok: false, error: { code: 'LIMIT_REACHED' } })
      expect(electron.showMessageBox).toHaveBeenCalledExactlyOnceWith({}, expect.objectContaining({
        defaultId: 0, cancelId: 0, message: expect.stringContaining(`「${label}」`),
        detail: expect.stringContaining('1 条任务，其中 1 条未完成'),
      }))
      expect(await store.read(owner)).toEqual({ projects, tasks })
      expect(await add()).toMatchObject({ ok: true })
      expect(electron.showMessageBox).toHaveBeenCalledTimes(2)
      expect(electron.showMessageBox.mock.calls[1][1]).toEqual(electron.showMessageBox.mock.calls[0][1])
      await runtime.quiesce?.()
      runtime.dispose?.()
      const saved = await store.read(owner)
      expect(saved.projects.filter((item) => item.removed)).toEqual([kept])
      expect(saved.tasks.filter((task) => task.projectId === kept.projectId)).toEqual(tasks.filter((task) => task.projectId === kept.projectId))
      expect(saved.tasks.some((task) => task.projectId === target.projectId)).toBe(false)
    })
  })

  it('shows the short folder label for a namesake and leaves both projects intact on cancel', async () => {
    const store = createCodeWorkbenchStore(path.join(root, 'data'))
    const owner = { siteId: 'xm', userId: 7 } as const
    const lastUsedAt = '2026-12-02T00:00:00.000Z'
    const listed = { projectId: 'new', path: project, lastUsedAt, conversations: [], layout: null, viewedChangeIds: [] }
    const projects = [
      listed,
      { ...listed, projectId: 'a', path: path.join(os.homedir(), '官网'), removed: true, lastUsedAt: '2026-12-01T00:00:00.000Z' },
      { ...listed, projectId: 'b', path: path.join(root, 'work', '官网'), removed: true },
    ]
    const tasks = Array.from({ length: CODE_WORKBENCH_LIMITS.maxTasks }, (_, index) => ({
      taskId: `t-${index}`, projectId: index === 0 ? 'a' : index === 1 ? 'b' : 'new', title: '内部任务', done: false, updatedAt: lastUsedAt,
    }))
    await store.write(owner, { projects, tasks })
    const { runtime } = createFixture()
    electron.showMessageBox.mockResolvedValueOnce({ response: 0 })
    expect(await runtime.service.addTask({ projectId: 'new', title: '新任务' })).toMatchObject({ ok: false })
    await runtime.quiesce?.()
    runtime.dispose?.()
    expect(electron.showMessageBox).toHaveBeenCalledExactlyOnceWith({}, expect.objectContaining({
      defaultId: 0, cancelId: 0, message: expect.stringContaining(`「个人文件夹${path.sep}官网」`),
      detail: expect.stringContaining('1 条任务，其中 1 条未完成'),
    }))
    expect(await store.read(owner)).toEqual({ projects, tasks })
  })

  it('defaults to cancel and identifies the removed project and unfinished count before reclaiming it', async () => {
    const store = createCodeWorkbenchStore(path.join(root, 'data'))
    const lastUsedAt = new Date().toISOString()
    const listed = { projectId: 'new', path: project, lastUsedAt, conversations: [], layout: null, viewedChangeIds: [] }
    await store.write({ siteId: 'xm', userId: 7 }, {
      projects: [listed, { ...listed, projectId: 'old', path: path.join(root, 'archive'), removed: true }],
      tasks: Array.from({ length: CODE_WORKBENCH_LIMITS.maxTasks }, (_, index) => ({
        taskId: `t-${index}`, projectId: index < 3 ? 'old' : 'new', title: '要保留的字', done: index === 1, updatedAt: lastUsedAt,
      })),
    })
    const { runtime } = createFixture()
    const add = () => runtime.service.addTask({ projectId: 'new', title: '新任务' })
    electron.showMessageBox.mockResolvedValueOnce({ response: 0 }).mockResolvedValueOnce({ response: 1 })
    expect(await add()).toMatchObject({ ok: false })
    expect(electron.showMessageBox).toHaveBeenCalledExactlyOnceWith({}, expect.objectContaining({
      defaultId: 0, cancelId: 0, buttons: ['取消', '清理并继续'],
      message: expect.stringContaining('archive'), detail: expect.stringMatching(/3 条任务.*2 条未完成/),
    }))
    expect(JSON.stringify(electron.showMessageBox.mock.calls)).not.toContain('要保留的字')
    take(await add())
    expect(take(await runtime.service.getWorkspace()).tasks[0].title).toBe('新任务')
    await runtime.quiesce?.()
    runtime.dispose?.()
  })

  it('stays unavailable in the classic interface, which has no conversation service', () => {
    expect(createFixture(null).runtime).toBeNull()
    expect(createFixture().runtime).not.toBeNull()
  })

  it('adds a chosen folder, writes it under this account, and opens it again', async () => {
    const { runtime } = createFixture()
    const { project: added } = take(await runtime.service.addProject())
    expect(electron.showOpenDialog).toHaveBeenCalledWith({}, { title: '选择工作文件夹', properties: ['openDirectory', 'createDirectory'] })
    expect(added?.name).toBe('shop')
    expect(fs.existsSync(path.join(root, 'data', 'code-workbench', 'v1', 'xm', 'user-7', 'workspace.json'))).toBe(true)
    take(await runtime.service.openFolder({ projectId: added!.projectId }))
    expect(electron.openPath).toHaveBeenCalledWith(project)

    await fs.promises.rm(project, { recursive: true, force: true })
    fs.writeFileSync(project, 'no longer a folder')
    expect(await runtime.service.openFolder({ projectId: added!.projectId })).toMatchObject({ ok: false, error: { code: 'FOLDER_MISSING' } })
    expect(electron.openPath).toHaveBeenCalledTimes(1)
    await runtime.quiesce?.()
    runtime.dispose?.()
  })

  it.each<[string, CodexRemoteWindowsExecution, 'directly' | 'through the shell of the customer']>([
    ['an ordinary start', ordinary, 'directly'],
    ['run as administrator', { mode: 'trusted-only', highIntegrity: true }, 'through the shell of the customer'],
    ['not knowing whether it runs as administrator', { mode: 'same-user' }, 'through the shell of the customer'],
  ])('opens the folder without passing on administrator rights: %s', async (_name, execution, how) => {
    const { runtime } = createFixture(undefined, execution)
    const { projectId } = take(await runtime.service.addProject()).project!
    expect(take(await runtime.service.openFolder({ projectId }))).toEqual({ opened: true })
    const [used, unused] = how === 'directly' ? [electron.openPath, electron.brokered] : [electron.brokered, electron.openPath]
    expect(used).toHaveBeenCalledExactlyOnceWith(project)
    expect(unused).not.toHaveBeenCalled()
    await runtime.quiesce?.()
    runtime.dispose?.()
  })

  it('reads changes only while the app runs with ordinary permission', async () => {
    execFileSync('git', ['-C', project, 'init', '--quiet'])
    fs.writeFileSync(path.join(project, 'a.txt'), 'a\n')
    const { runtime } = createFixture()
    const { projectId } = take(await runtime.service.addProject()).project!
    setRelocatedFolderPolicy(null)
    expect(take(await runtime.service.listChanges({ projectId }))).toEqual({ status: 'unsupported', reason: 'elevated' })
    configureRelocatedFolderAccess('same-user', { geteuid: () => 501 })
    expect(take(await runtime.service.listChanges({ projectId }))).toMatchObject({ status: 'ready', files: [{ name: 'a.txt', kind: 'added' }] })
    await runtime.quiesce?.()
    runtime.dispose?.()
  })

  it('never writes a folder name into the log', async () => {
    const { runtime, runtimeLog } = createFixture()
    const { projectId } = take(await runtime.service.addProject()).project!
    electron.openPath.mockRejectedValueOnce(Object.assign(new Error(`cannot open ${project}`), { code: 'EACCES' }))
    expect(await runtime.service.openFolder({ projectId })).toMatchObject({ ok: false })
    expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'main', 'coding.step-failed', expect.any(String), { step: 'folder', error: 'Error EACCES' })
    expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain('shop')
    await runtime.quiesce?.()
    runtime.dispose?.()
  })

  // 点「重启并安装」没装成：对话停了，又不发事件，正在写的那条不能一直显示进行中。
  it('shows what was stopped by a quit that was called off as interrupted, and takes the next job', async () => {
    const { chat, controls } = createFakeChat()
    const { runtime } = createFixture(chat)
    const { projectId } = take(await runtime.service.addProject()).project!
    const { conversationId } = take(await runtime.service.createConversation({ projectId, providerId: 'codex' }))
    const states = async () => take(await runtime.service.getWorkspace()).projects[0].conversations.map(({ state, detail }) => [state, detail])
    controls.start(conversationId, '做个首页')
    expect(await states()).toEqual([['running', undefined]])
    await runtime.prepareToQuit?.()
    controls.active.clear()
    await runtime.quitAborted?.()
    await vi.waitFor(async () => expect(await states()).toEqual([['failed', '已中断']]))
    controls.start(conversationId, '接着做')
    expect(await states()).toEqual([['running', undefined]])
    controls.finish('turn-completed', conversationId, { message: { content: '好了' } })
    await runtime.quiesce?.()
    runtime.dispose?.()
  })

  it('forgets the projects of the person who left', async () => {
    const { runtime, setLease } = createFixture()
    take(await runtime.service.addProject())
    const previous: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
    const lease: UiAccountLease = { siteId: 'xm', userId: 8, sessionRevision: 2 }
    const events = vi.fn()
    runtime.service.subscribe(events)
    await runtime.quiesce?.()
    setLease(lease)
    runtime.accountChanged?.({ lease, previous, userChanged: true })
    runtime.transitionSettled?.()
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith({ type: 'workspace-changed', sessionRevision: 2, snapshot: { projects: [], tasks: [] } }))
    runtime.dispose?.()
  })
})
