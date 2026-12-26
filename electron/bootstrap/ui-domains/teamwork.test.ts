import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeHostedChatPort, type FakeHostedTurn } from '../../native-chat/internal/fake.test-support'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import type { TeamworkSnapshot } from '../../ui-bridge/core/teamwork-contract'
import { taskRollbackDomain } from '../../ui-bridge/domains/task-rollback'
import { teamworkDomain } from '../../ui-bridge/domains/teamwork'
import type { CodexRemoteWindowsExecution } from '../codex-remote'
import { createTaskRollbackRuntime, createTeamworkRuntime } from './teamwork'
import type { UiDomainEnvironment } from './types'

const electron = vi.hoisted(() => ({ showItemInFolder: vi.fn(), openPath: vi.fn(async (_folder: string) => ''), trashItem: vi.fn() }))
const brokered = vi.hoisted(() => vi.fn(async (_folder: string) => undefined))
vi.mock('electron', () => ({ net: { isOnline: () => true }, shell: electron, safeStorage: {} }))
// 交给资源管理器的那条路在用例里不真的打开，只记下来；直接开的走假的 shell。
vi.mock('../../system-shell', async (importActual) => {
  const { createExternalShellLauncher } = await importActual<typeof import('../../system-shell')>()
  return { createExternalShellLauncher: (options: { platform?: NodeJS.Platform } = {}) => options.platform ? createExternalShellLauncher(options) : { openPath: brokered, openExternal: vi.fn() } }
})

const first: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
let base: string
let folder: string

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-teamwork-domain-')))
  folder = path.join(base, '项目')
  fs.mkdirSync(folder)
})

afterEach(() => fs.rmSync(base, { recursive: true, force: true }))

function fixture(onTurn: (turn: FakeHostedTurn) => void | Promise<void>, windowsExecution: CodexRemoteWindowsExecution = { mode: 'same-user', highIntegrity: false }) {
  let lease: UiAccountLease | null = first
  const chats = createFakeHostedChatPort({ origin: 'teamwork', lease, folders: { picked: { projectPath: folder, displayName: '项目' } }, onTurn })
  const port = {
    ...chats.port,
    listProviders: async () => ({ ok: true, data: { providers: ['codex', 'claude'].map((id) => ({ id, displayName: id, availability: 'ready', billingSource: { activeSource: 'xingmang-account' } })) } }),
  }
  const environment = {
    platform: 'win32', windowsExecution, userDataDirectory: base, runtimeLog: { log: vi.fn(), exception: vi.fn() },
    hostedChats: () => ({ port: () => port }), captureAccount: () => lease && { lease, isCurrent: () => true },
    accountSessionReady: Promise.resolve(), hostOptions: {},
  } as unknown as UiDomainEnvironment
  const teamwork = createTeamworkRuntime(environment)
  const rollback = createTaskRollbackRuntime(environment)
  if (!teamwork || !rollback) throw new Error('not connected')
  async function until(status: TeamworkSnapshot['status']): Promise<TeamworkSnapshot> {
    return vi.waitFor(async () => {
      const result = await teamwork!.service.getByConversation({ conversationId: 'c' })
      if (!result.ok || result.data?.status !== status) throw new Error(`not ${status}`)
      return result.data
    }, { timeout: 5_000, interval: 5 })
  }
  return { chats, teamwork, rollback, until, signIn(next: UiAccountLease | null) { lease = next; chats.changeLease(next) } }
}

function finish(turn: FakeHostedTurn, value: unknown): void {
  const id = /\[\[XM-([0-9a-f]+)/.exec(turn.input.text)?.[1] ?? ''
  turn.complete(`[[XM-${id}\n${JSON.stringify(value)}\nXM-${id}]]`)
}

const plan = { title: '周报', main: 1, tasks: [{ title: '甲', goal: '写', requirements: ['写'], steps: ['写'], reads: [], writes: ['甲.md'], after: [], provider: 'codex' }] }
const request = { clientRequestId: 'r', conversationId: 'c', projectId: 'picked', coordinatorProviderId: 'claude', permissionMode: 'ask', text: '写周报' } as const

describe('teamwork domain', () => {
  it('refuses missing, extra and malformed fields', () => {
    const { create, changePlan, actOnTask, respondApproval, showInFolder, stop } = teamworkDomain.methods
    expect(create.input(request)).toEqual(request)
    expect(create.input({ ...request, projectId: null, modelId: 'gpt-5.5', reasoningEffort: 'high' })).toMatchObject({ projectId: null, modelId: 'gpt-5.5', reasoningEffort: 'high' })
    for (const value of [undefined, {}, { ...request, projectId: '../x' }, { ...request, permissionMode: 'root' }, { ...request, text: '' }, { ...request, projectId: undefined }, { ...request, modelId: null }, { ...request, folder: '/x' }]) expect(() => create.input(value)).toThrow()
    const target = { teamworkId: 't', revision: 3 }
    expect(changePlan.input({ ...target, providerByTaskId: { a: 'codex' }, reviewEnabled: false })).toMatchObject({ ...target, providerByTaskId: { a: 'codex' }, reviewEnabled: false })
    for (const value of [target.teamworkId, { ...target, revision: -1 }, { ...target, providerByTaskId: ['codex'] }, { ...target, removeTaskIds: 'a' }, { ...target, writes: ['x'] }]) expect(() => changePlan.input(value)).toThrow()
    expect(actOnTask.input({ ...target, taskId: 'a', action: { kind: 'return', reason: '缺一页' } })).toMatchObject({ action: { kind: 'return', reason: '缺一页' } })
    for (const action of [undefined, { kind: 'delete' }, { kind: 'skip', providerId: 'codex' }, { kind: 'return' }, { kind: 'switch-provider' }]) expect(() => actOnTask.input({ ...target, taskId: 'a', action })).toThrow()
    expect(() => respondApproval.input({ teamworkId: 't', approvalId: 'a', choice: 'allow-always' })).toThrow()
    expect(() => showInFolder.input({ teamworkId: 't' })).toThrow()
    expect(() => stop.input({ teamworkId: 't', force: true })).toThrow()
  })

  it('undoes what a teamwork wrote, through the same record', async () => {
    const f = fixture(async (turn) => {
      const { text } = turn.input
      if (text.startsWith('请把下面这件事拆成')) return finish(turn, plan)
      if (text.startsWith('请检查')) return finish(turn, { passed: true, summary: '好' })
      if (text.startsWith('几项任务都结束了')) return finish(turn, { summary: ['完成。'] })
      const target = path.join(folder, '甲.md')
      const answer = await turn.askApproval({ writeTargets: [{ absolutePath: target, change: 'create' }] })
      if (answer?.decision === 'allow-once') fs.writeFileSync(target, '内容')
      return finish(turn, { summary: '写好了' })
    })
    expect(await f.teamwork.service.create(request)).toMatchObject({ ok: true })
    const { teamworkId, revision } = await f.until('awaiting-start')
    expect(f.teamwork.activeWork?.()).toEqual([{ label: '多 AI 分工', count: 0, mayCost: true }])
    await f.teamwork.service.start({ teamworkId, revision })
    await f.until('completed')
    const tasks = await f.rollback.service.listTasks({ conversationId: 'c' })
    if (!tasks.ok) throw new Error('no tasks')
    const [{ taskId }] = tasks.data.items
    const preview = await f.rollback.service.previewRollback({ taskId, scope: 'whole-task' })
    if (!preview.ok) throw new Error('no preview')
    electron.trashItem.mockImplementation(async (file: string) => fs.rmSync(file))
    expect(await f.rollback.service.executeRollback({ taskId, previewId: preview.data.previewId, scope: 'whole-task', confirmRecycleBinDelete: true })).toMatchObject({ ok: true })
    expect(fs.existsSync(path.join(folder, '甲.md'))).toBe(false)
    await f.teamwork.prepareToQuit?.()
  })

  it('stops the paid work when the account changes, and keeps it from the next one', async () => {
    const f = fixture(() => undefined)
    await f.teamwork.service.create(request)
    await vi.waitFor(() => expect(f.chats.turns).toHaveLength(1))
    expect(f.teamwork.activeWork?.()).toMatchObject([{ count: 1 }])
    f.signIn({ siteId: 'xm', userId: 8, sessionRevision: 2 })
    await f.teamwork.quiesce?.()
    expect(f.teamwork.activeWork?.()).toMatchObject([{ count: 0 }])
    expect(await f.teamwork.service.getByConversation({ conversationId: 'c' })).toEqual({ ok: true, data: null })
    expect(f.chats.turns).toHaveLength(1)
    f.teamwork.dispose?.()
  })

  it('stops when the login runs out, which no transition announces', async () => {
    const f = fixture(() => undefined)
    await f.teamwork.service.create(request)
    await vi.waitFor(() => expect(f.chats.turns).toHaveLength(1))
    f.teamwork.accountChanged?.({ lease: first, previous: first, userChanged: false })
    expect(f.teamwork.activeWork?.()).toMatchObject([{ count: 1 }])
    f.signIn(null)
    f.teamwork.accountChanged?.({ lease: null, previous: first, userChanged: true })
    f.rollback.accountChanged?.({ lease: null, previous: first, userChanged: true })
    await vi.waitFor(() => expect(f.teamwork.activeWork?.()).toMatchObject([{ count: 0 }]))
    f.signIn({ ...first, sessionRevision: 2 })
    expect((await f.until('plan-failed')).startBlockedReason).toBe('已停止生成任务清单。')
    f.teamwork.dispose?.()
    f.rollback.dispose?.()
  })

  it('opens the folder only while it still is one', async () => {
    const f = fixture((turn) => finish(turn, plan))
    await f.teamwork.service.create(request)
    const { teamworkId } = await f.until('awaiting-start')
    electron.openPath.mockClear()
    expect(await f.teamwork.service.showInFolder({ teamworkId, location: null })).toMatchObject({ ok: true })
    expect(electron.openPath).toHaveBeenCalledWith(folder)
    electron.openPath.mockClear()
    fs.rmdirSync(folder)
    fs.writeFileSync(folder, '不是文件夹')
    expect(await f.teamwork.service.showInFolder({ teamworkId, location: null })).toMatchObject({ ok: false, error: { customerMessage: '没有找到此文件夹' } })
    expect(electron.openPath).not.toHaveBeenCalled()
    // 核对过以后、打开之前才被换掉的，也不打开。
    fs.rmSync(folder)
    fs.mkdirSync(folder)
    const lstat = vi.spyOn(fs.promises, 'lstat').mockResolvedValue(fs.lstatSync(__filename))
    try {
      expect(await f.teamwork.service.showInFolder({ teamworkId, location: null })).toMatchObject({ ok: false })
      expect(lstat).toHaveBeenCalledWith(folder)
    } finally {
      lstat.mockRestore()
    }
    expect(electron.openPath).not.toHaveBeenCalled()
    f.teamwork.dispose?.()
  })

  it.each<[string, CodexRemoteWindowsExecution, boolean]>([
    ['an ordinary start', { mode: 'same-user', highIntegrity: false }, true],
    ['run as administrator', { mode: 'trusted-only', highIntegrity: true }, false],
    ['not knowing whether it runs as administrator', { mode: 'same-user' }, false],
  ])('chooses how to open the folder: %s', async (_name, execution, direct) => {
    const f = fixture((turn) => finish(turn, plan), execution)
    await f.teamwork.service.create(request)
    const { teamworkId } = await f.until('awaiting-start')
    electron.openPath.mockClear()
    brokered.mockClear()
    expect(await f.teamwork.service.showInFolder({ teamworkId, location: null })).toMatchObject({ ok: true })
    const [used, unused] = direct ? [electron.openPath, brokered] : [brokered, electron.openPath]
    expect(used).toHaveBeenCalledExactlyOnceWith(folder)
    expect(unused).not.toHaveBeenCalled()
    f.teamwork.dispose?.()
  })

  it('clears old copies once the login is restored, and only logs a failure', async () => {
    const old = path.join(base, 'task-rollback', 'xm-7', 'old')
    fs.mkdirSync(old, { recursive: true })
    fs.writeFileSync(path.join(old, 'task.json'), '{}')
    const longAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000)
    fs.utimesSync(path.join(old, 'task.json'), longAgo, longAgo)
    fs.utimesSync(old, longAgo, longAgo)
    const f = fixture(() => undefined)
    await vi.waitFor(() => expect(fs.existsSync(old)).toBe(false))
    f.rollback.dispose?.()
  })

  it('is not there without the chat service', () => {
    const environment = { hostedChats: () => null } as unknown as UiDomainEnvironment
    expect(createTeamworkRuntime(environment)).toBeNull()
    expect(createTaskRollbackRuntime(environment)).toBeNull()
  })
})

describe('task rollback domain', () => {
  it('refuses missing, extra and malformed fields', () => {
    const { listTasks, previewRollback, executeRollback, undoRollback, requestReview } = taskRollbackDomain.methods
    expect(listTasks.input(undefined)).toBeUndefined()
    expect(listTasks.input({ limit: 100 })).toMatchObject({ limit: 100 })
    for (const limit of [0, 101]) expect(() => listTasks.input({ limit })).toThrow()
    expect(previewRollback.input({ taskId: 't', scope: 'whole-task' })).toMatchObject({ taskId: 't', scope: 'whole-task' })
    for (const value of [undefined, { taskId: 't' }, { taskId: 't', scope: 'disk' }, { taskId: 't', scope: 'whole-task', path: '/x' }]) expect(() => previewRollback.input(value)).toThrow()
    for (const value of [{ taskId: 't', scope: 'whole-task' }, { taskId: 't', scope: 'whole-task', previewId: 'p', customerFileChoices: [{ fileChangeId: 'f', decision: 'force' }] }, { taskId: 't', scope: 'whole-task', previewId: 'p', confirmRecycleBinDelete: 1 }]) expect(() => executeRollback.input(value)).toThrow()
    expect(() => undoRollback.input({ taskId: 't' })).toThrow()
    expect(() => requestReview.input({ taskId: 't', candidateId: 'c', prompt: 'x' })).toThrow()
  })
})
