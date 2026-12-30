import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeChat } from '../../code-workbench/fake-chat.test-support'
import { activeRelocatedFolderPolicy, configureRelocatedFolderAccess, setRelocatedFolderPolicy } from '../../relocated-folders'
import type { UiAccountLease, UiResult } from '../../ui-bridge/core/common'
import type { CodexRemoteWindowsExecution } from '../codex-remote'
import { createCodingRuntime } from './coding'

const electron = vi.hoisted(() => ({
  showOpenDialog: vi.fn(), openPath: vi.fn(async (_folder: string) => ''), brokered: vi.fn(async (_folder: string) => undefined),
}))
vi.mock('electron', () => ({
  dialog: { showOpenDialog: electron.showOpenDialog }, shell: { openPath: electron.openPath }, safeStorage: {},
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
  it('uses the same verified directory for a relocated selection, a repeat pick and opening', async () => {
    const home = path.join(root, 'home')
    const moved = path.join(root, 'moved')
    const desktop = path.join(home, 'Desktop')
    fs.mkdirSync(home)
    fs.mkdirSync(path.join(moved, 'site'), { recursive: true })
    fs.symlinkSync(moved, desktop, 'junction')
    setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget: target => target === moved })
    const { runtime } = createFixture()
    electron.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [path.join(desktop, 'site')] })
    const first = take(await runtime.service.addProject()).project!
    electron.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [path.join(moved, 'site')] })
    const second = take(await runtime.service.addProject()).project!
    expect(second.projectId).toBe(first.projectId)
    take(await runtime.service.openFolder({ projectId: first.projectId }))
    expect(electron.openPath).toHaveBeenCalledWith(path.join(moved, 'site'))
    await runtime.quiesce?.()
    runtime.dispose?.()
  })

  it.runIf(process.platform === 'win32')('normalizes an extended drive path before matching an existing project', async () => {
    const { runtime } = createFixture()
    const first = take(await runtime.service.addProject()).project!
    electron.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [path.toNamespacedPath(project)] })
    expect(take(await runtime.service.addProject()).project?.projectId).toBe(first.projectId)
    await runtime.quiesce?.()
    runtime.dispose?.()
  })

  it('refuses an unreadable selection before persisting it and distinguishes later permission loss', async () => {
    const { runtime } = createFixture()
    const denied = { ok: false, error: { code: 'FOLDER_NOT_ALLOWED', customerMessage: expect.stringContaining('权限') } }
    const block = () => vi.spyOn(fs, 'opendirSync').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }) })
    const initial = block()
    try {
      expect(await runtime.service.addProject()).toMatchObject(denied)
      expect(take(await runtime.service.getWorkspace()).projects).toEqual([])
    } finally {
      initial.mockRestore()
    }
    const { projectId } = take(await runtime.service.addProject()).project!
    const later = block()
    try {
      expect(await runtime.service.listChanges({ projectId })).toMatchObject(denied)
      expect(await runtime.service.openFolder({ projectId })).toMatchObject(denied)
      expect(electron.openPath).not.toHaveBeenCalled()
    } finally {
      later.mockRestore()
      await runtime.quiesce?.()
      runtime.dispose?.()
    }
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
    expect(await runtime.service.openFolder({ projectId })).toMatchObject({
      ok: false, error: { code: 'FOLDER_NOT_ALLOWED', customerMessage: expect.stringContaining('权限') },
    })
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
