import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeHostedChatPort, type FakeHostedTurn } from '../../native-chat/internal/fake.test-support'
import * as taskRollback from '../../task-rollback'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import type { TeamworkSnapshot } from '../../ui-bridge/core/teamwork-contract'
import { taskRollbackDomain } from '../../ui-bridge/domains/task-rollback'
import { teamworkDomain } from '../../ui-bridge/domains/teamwork'
import { until } from '../../until.test-support'
import { createTaskRollbackRuntime, createTeamworkRuntime } from './teamwork'
import type { UiDomainEnvironment } from './types'

const electron = vi.hoisted(() => ({ showItemInFolder: vi.fn(), trashItem: vi.fn() }))
/** 领域公用的那一个：什么身份走哪条路，在 external-shell.test.ts 里查。 */
const openPath = vi.fn(async (_folder: string) => undefined)
vi.mock('electron', () => ({
  net: { isOnline: () => true }, shell: electron,
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (value: string) => Buffer.from(value), decryptString: (value: Buffer) => value.toString() },
}))
const first: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
let base: string
let folder: string

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-teamwork-domain-')))
  folder = path.join(base, '项目')
  fs.mkdirSync(folder)
})

afterEach(() => fs.rmSync(base, { recursive: true, force: true }))

function fixture(onTurn: (turn: FakeHostedTurn) => void | Promise<void>) {
  let lease: UiAccountLease | null = first
  const chats = createFakeHostedChatPort({ origin: 'teamwork', lease, folders: { picked: { projectPath: folder, displayName: '项目' } }, onTurn })
  let subscribed = 0
  const port = {
    ...chats.port,
    subscribe(listener: Parameters<typeof chats.port.subscribe>[0]) {
      const unsubscribe = chats.port.subscribe(listener)
      subscribed += 1
      return () => {
        unsubscribe()
        subscribed -= 1
      }
    },
    listProviders: async () => ({ ok: true, data: { providers: ['codex', 'claude'].map((id) => ({ id, displayName: id, availability: 'ready', billingSource: { activeSource: 'xingmang-account' } })) } }),
  }
  const environment = {
    platform: 'win32', externalShell: { openPath }, userDataDirectory: base, runtimeLog: { log: vi.fn(), exception: vi.fn() },
    hostedChats: () => ({ port: () => port }), captureAccount: () => lease && { lease, isCurrent: () => true },
    accountSessionReady: Promise.resolve(), hostOptions: { systemService: { windowsExecutionMode: 'same-user' } },
  } as unknown as UiDomainEnvironment
  const teamwork = createTeamworkRuntime(environment)
  const rollback = createTaskRollbackRuntime(environment)
  if (!teamwork || !rollback) throw new Error('not connected')
  async function reach(status: TeamworkSnapshot['status']): Promise<TeamworkSnapshot> {
    return until(async () => {
      const result = await teamwork!.service.getByConversation({ conversationId: 'c' })
      if (!result.ok || result.data?.status !== status) throw new Error(`not ${status}: ${JSON.stringify(result.ok ? result.data?.status : result.error)}`)
      return result.data
    })
  }
  return { chats, teamwork, rollback, log: environment.runtimeLog.log, until: reach, subscribed: () => subscribed, signIn(next: UiAccountLease | null) { lease = next; chats.changeLease(next) } }
}

function finish(turn: FakeHostedTurn, value: unknown): void {
  const id = /\[\[XM-([0-9a-f]+)/.exec(turn.input.text)?.[1] ?? ''
  turn.complete(`[[XM-${id}\n${JSON.stringify(value)}\nXM-${id}]]`)
}

const plan = { title: '周报', main: 1, tasks: [{ title: '甲', goal: '写', requirements: ['写'], steps: ['写'], reads: [], writes: ['甲.md'], after: [], provider: 'codex' }] }
const request = { clientRequestId: 'r', conversationId: 'c', projectId: 'picked', coordinatorProviderId: 'claude', permissionMode: 'ask', text: '写周报' } as const

describe('teamwork domain', () => {
  it('validates follow-up drafts without trimming the text or accepting account fields', () => {
    const { saveFollowUpDraft, listFollowUpDrafts } = teamworkDomain.methods
    expect([saveFollowUpDraft.log, listFollowUpDrafts.log]).toEqual(['secret', 'secret'])
    const draft = { conversationId: 'c', text: '  保留换行\n', clientRequestId: 'request' }
    expect(saveFollowUpDraft.input(draft)).toEqual(draft)
    expect(saveFollowUpDraft.input({ ...draft, unconfirmed: true })).toEqual({ ...draft, unconfirmed: true })
    for (const change of [{ conversationId: '../x' }, { clientRequestId: '' }, { text: null }, { text: 'a'.repeat(20_001) }, { siteId: 'api' }, { unconfirmed: 'yes' }]) {
      expect(() => saveFollowUpDraft.input({ ...draft, ...change })).toThrow()
    }
  })

  it('takes a start draft with a folder id only, never a location', () => {
    const { saveStartDraft, readStartDraft } = teamworkDomain.methods
    expect([saveStartDraft.log, readStartDraft.log]).toEqual(['secret', 'secret'])
    const draft = { clientRequestId: 'request', text: '  保留换行\n', folderId: null }
    expect(saveStartDraft.input(draft)).toEqual(draft)
    expect(saveStartDraft.input({ ...draft, folderId: 'picked', missingFolder: '项目' })).toEqual({ ...draft, folderId: 'picked', missingFolder: '项目' })
    for (const change of [{ folderId: '/Users/a' }, { folderId: undefined }, { clientRequestId: '../x' }, { text: null }, { text: 'a'.repeat(20_001) }, { missingFolder: 3 }, { path: '/tmp' }]) {
      expect(() => saveStartDraft.input({ ...draft, ...change })).toThrow()
    }
  })

  it('brings an unsent start back after a restart, starts in that folder, and forgets it once started', async () => {
    const draft = { clientRequestId: 'r', text: '写周报', folderId: 'picked' }
    const original = fixture(() => undefined)
    const saving = original.teamwork.service.saveStartDraft(draft)
    await original.teamwork.prepareToQuit?.()
    expect(await saving).toMatchObject({ ok: true })
    original.teamwork.dispose?.()
    original.rollback.dispose?.()
    const next = fixture((turn) => finish(turn, plan))
    try {
      expect(await next.teamwork.service.readStartDraft()).toEqual({ ok: true, data: { clientRequestId: 'r', text: '写周报', folder: { folderId: 'picked', name: '项目' } } })
      expect(await next.teamwork.service.create(request)).toMatchObject({ ok: true })
      await next.until('awaiting-start')
      expect(await next.teamwork.service.saveStartDraft(draft)).toMatchObject({ ok: true })
      expect(await next.teamwork.service.readStartDraft()).toEqual({ ok: true, data: null })
    } finally {
      next.teamwork.dispose?.()
      next.rollback.dispose?.()
    }
  })

  it('keeps unsent follow-ups through restart and re-login, isolated by both site and user', async () => {
    const draft = { conversationId: 'c', text: '  下个月的收支\n', clientRequestId: 'new-request' }
    const original = fixture(() => undefined)
    const saving = original.teamwork.service.saveFollowUpDraft(draft)
    await original.teamwork.prepareToQuit?.()
    expect(await saving).toMatchObject({ ok: true })
    original.teamwork.dispose?.()
    original.rollback.dispose?.()
    const next = fixture(() => undefined)
    try {
      for (const other of [{ ...first, userId: 9 }, { ...first, siteId: 'api' as const }]) {
        next.signIn(other)
        expect(await next.teamwork.service.listFollowUpDrafts()).toEqual({ ok: true, data: [] })
      }
      next.signIn({ ...first, sessionRevision: 9 })
      expect(await next.teamwork.service.listFollowUpDrafts()).toEqual({ ok: true, data: [draft] })
      expect(await next.teamwork.service.saveFollowUpDraft({ ...draft, text: '' })).toMatchObject({ ok: true })
      expect(await next.teamwork.service.listFollowUpDrafts()).toEqual({ ok: true, data: [] })
      expect(next.chats.turns).toHaveLength(0)
    } finally {
      next.teamwork.dispose?.()
      next.rollback.dispose?.()
    }
  })

  it('removes only a confirmed teamwork draft, even without a page listening for the receipt', async () => {
    const f = fixture((turn) => finish(turn, plan))
    try {
      const service = f.teamwork.service
      expect(await service.create(request)).toMatchObject({ ok: true })
      const { teamworkId, conversationId } = await f.until('awaiting-start')
      const draft = { conversationId, clientRequestId: 'follow-up', text: '再补充一项' }
      const input = { teamworkId, text: draft.text, clientRequestId: draft.clientRequestId }
      expect(await service.saveFollowUpDraft(draft)).toMatchObject({ ok: true })
      expect(await service.sendMessage({ ...input, teamworkId: 'missing' })).toMatchObject({ ok: false })
      expect(await service.listFollowUpDrafts()).toEqual({ ok: true, data: [draft] })
      expect(await service.sendMessage(input)).toMatchObject({ ok: true })
      expect(await service.listFollowUpDrafts()).toEqual({ ok: true, data: [] })
      await f.until('awaiting-start')
    } finally {
      await f.teamwork.prepareToQuit?.()
      f.teamwork.dispose?.()
      f.rollback.dispose?.()
    }
  })

  it('accepts the explicit pending-note confirmation only for a versioned task without extra input', () => {
    const parse = teamworkDomain.methods.actOnTask.input
    const action = { kind: 'accept-without-note' }
    const target = { teamworkId: 't', taskId: 'a', revision: 3, action }
    expect(parse(target)).toEqual(target)
    expect(() => parse({ ...target, revision: undefined })).toThrow()
    expect(() => parse({ ...target, action: { ...action, reason: '跳过' } })).toThrow()
    expect(() => parse({ ...target, action: { ...action, providerId: 'codex' } })).toThrow()
  })

  it('allows the customer to change only the coordinator when retrying a plan', () => {
    const parse = teamworkDomain.methods.regeneratePlan.input
    const target = { teamworkId: 't', revision: 3 }
    expect(parse(target)).toEqual(target)
    expect(parse({ ...target, coordinatorProviderId: 'codex' })).toEqual({ ...target, coordinatorProviderId: 'codex' })
    for (const coordinatorProviderId of [null, '', 3, '../x']) expect(() => parse({ ...target, coordinatorProviderId })).toThrow()
    for (const extra of [{ folder: 'x' }, { text: 'x' }, { modelId: 'x' }, { revision: -1 }]) expect(() => parse({ ...target, ...extra })).toThrow()
  })

  it('refuses missing, extra and malformed fields', () => {
    const { create, changePlan, actOnTask, respondApproval, showInFolder, stop } = teamworkDomain.methods
    expect(create.input(request)).toEqual(request)
    expect(create.input({ ...request, projectId: null, modelId: 'gpt-5.5', reasoningEffort: 'high' })).toMatchObject({ projectId: null, modelId: 'gpt-5.5', reasoningEffort: 'high' })
    for (const value of [undefined, {}, { ...request, projectId: '../x' }, { ...request, permissionMode: 'root' }, { ...request, text: '' }, { ...request, projectId: undefined }, { ...request, modelId: null }, { ...request, folder: '/x' }]) expect(() => create.input(value)).toThrow()
    const target = { teamworkId: 't', revision: 3 }
    const picture = teamworkDomain.methods.getResultPicture
    expect(picture.input(target)).toEqual(target)
    for (const value of [{}, { teamworkId: 't' }, { ...target, revision: -1 }, { ...target, path: 'index.html' }]) {
      expect(() => picture.input(value)).toThrow()
    }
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
    await until(() => expect(f.chats.turns).toHaveLength(1))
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
    await until(() => expect(f.chats.turns).toHaveLength(1))
    f.teamwork.accountChanged?.({ lease: first, previous: first, userChanged: false })
    expect(f.teamwork.activeWork?.()).toMatchObject([{ count: 1 }])
    f.signIn(null)
    f.teamwork.accountChanged?.({ lease: null, previous: first, userChanged: true })
    f.rollback.accountChanged?.({ lease: null, previous: first, userChanged: true })
    await until(() => expect(f.teamwork.activeWork?.()).toMatchObject([{ count: 0 }]))
    f.signIn({ ...first, sessionRevision: 2 })
    expect((await f.until('plan-failed')).startBlockedReason).toBe('已停止生成任务清单。')
    f.teamwork.dispose?.()
    f.rollback.dispose?.()
  })

  it('opens the folder only while it still is one', async () => {
    const f = fixture((turn) => finish(turn, plan))
    await f.teamwork.service.create(request)
    const { teamworkId } = await f.until('awaiting-start')
    openPath.mockClear()
    expect(await f.teamwork.service.showInFolder({ teamworkId, location: null })).toMatchObject({ ok: true })
    expect(openPath).toHaveBeenCalledWith(folder)
    openPath.mockClear()
    fs.rmdirSync(folder)
    fs.writeFileSync(folder, '不是文件夹')
    expect(await f.teamwork.service.showInFolder({ teamworkId, location: null })).toMatchObject({ ok: false, error: { customerMessage: '没有找到此文件夹' } })
    expect(openPath).not.toHaveBeenCalled()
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
    expect(openPath).not.toHaveBeenCalled()
    f.teamwork.dispose?.()
  })

  it('clears only readable expired tasks on startup and warns without logging private data', async () => {
    const rootDirectory = path.join(base, 'task-rollback')
    const { recorder } = taskRollback.createTaskRollbackService({ rootDirectory, getLease: () => first, trashItem: electron.trashItem })
    await recorder.beginTask({ taskId: 'old', projectId: 'p', conversationId: 'c', folder, title: '旧任务', providerId: 'claude', providerName: 'Claude' })
    await recorder.finishTask('old', 'completed')
    const old = path.join(rootDirectory, 'xm-7', 'old')
    const longAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000)
    fs.utimesSync(path.join(old, 'task.json'), longAgo, longAgo)
    fs.utimesSync(old, longAgo, longAgo)
    for (const [name, text] of [['broken', '{}'], ['future', '{"schemaVersion":2}']]) {
      const directory = path.join(rootDirectory, 'xm-7', name)
      fs.mkdirSync(directory)
      const record = path.join(directory, 'task.json')
      fs.writeFileSync(record, text)
      fs.utimesSync(record, longAgo, longAgo)
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const f = fixture(() => undefined)
    try {
      // 首次只核对记录；磁盘读完、复核定时器挂上以后，才开始拨这五分钟。
      await vi.advanceTimersByTimeAsync(0)
      await f.rollback.service.listTasks()
      await vi.advanceTimersByTimeAsync(299_999)
      expect(fs.existsSync(old)).toBe(true)
      await vi.advanceTimersByTimeAsync(1)
      await f.rollback.service.listTasks()
      expect(fs.existsSync(old)).toBe(false)
      expect(fs.readFileSync(path.join(rootDirectory, 'xm-7', 'broken', 'task.json'), 'utf8')).toBe('{}')
      expect(fs.readFileSync(path.join(rootDirectory, 'xm-7', 'future', 'task.json'), 'utf8')).toBe('{"schemaVersion":2}')
      expect(f.log).toHaveBeenCalledWith('warn', 'main', 'task-rollback.record-skipped', expect.stringContaining('读不到'))
      expect(f.log).toHaveBeenCalledWith('warn', 'main', 'task-rollback.record-skipped', expect.stringContaining('新版'))
      expect(JSON.stringify(vi.mocked(f.log).mock.calls)).not.toMatch(/xm-7|xingmang-teamwork-domain|broken|future/)
    } finally {
      f.rollback.dispose?.()
      f.teamwork.dispose?.()
      vi.useRealTimers()
    }
  })

  it('cancels the pending cleanup check when the runtime is disposed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const f = fixture(() => undefined)
    try {
      await vi.advanceTimersByTimeAsync(0)
      await f.rollback.service.listTasks()
      expect(vi.getTimerCount()).toBeGreaterThan(0)
      f.rollback.dispose?.()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      f.teamwork.dispose?.()
      vi.useRealTimers()
    }
  })

  it('is not there without the chat service', () => {
    const environment = { hostedChats: () => null } as unknown as UiDomainEnvironment
    expect(createTeamworkRuntime(environment)).toBeNull()
    expect(createTaskRollbackRuntime(environment)).toBeNull()
  })
})

describe('teamwork when the update was not installed', () => {
  /** 一轮是在后台发出去的，给它时间发。 */
  async function settle(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }

  /** 做事的第一轮写完文件就停在那里，等准备退出来停它；后面的照常做完。 */
  async function startWorking() {
    let works = 0
    let written = 0
    const f = fixture(async (turn) => {
      const { text } = turn.input
      if (text.startsWith('请把下面这件事拆成')) return finish(turn, plan)
      if (text.startsWith('请检查')) return finish(turn, { passed: true, summary: '好' })
      if (text.startsWith('几项任务都结束了')) return finish(turn, { summary: ['完成。'] })
      const nth = works += 1
      const answer = await turn.askApproval({ writeTargets: [{ absolutePath: file, change: 'create' }] })
      if (answer?.decision === 'allow-once') {
        fs.writeFileSync(file, `第 ${nth} 遍`)
        written = nth
      }
      if (nth > 1) finish(turn, { summary: '写好了' })
    })
    const file = path.join(folder, '甲.md')
    expect(await f.teamwork.service.create(request)).toMatchObject({ ok: true })
    const { teamworkId, revision } = await f.until('awaiting-start')
    await f.teamwork.service.start({ teamworkId, revision })
    await until(() => expect(written).toBe(1))
    expect(f.chats.turns).toHaveLength(2)
    return { ...f, file, teamworkId }
  }

  it('sends nothing while the app is about to quit', async () => {
    const f = fixture((turn) => finish(turn, plan))
    await f.teamwork.prepareToQuit?.()
    const created = await f.teamwork.service.create(request)
    await settle()
    expect({ refused: !created.ok, sent: f.chats.turns.length }).toEqual({ refused: true, sent: 0 })
    f.teamwork.dispose?.()
  })

  it('still hears the AI when the customer starts something after that', async () => {
    const f = fixture((turn) => finish(turn, plan))
    await f.teamwork.prepareToQuit?.()
    await f.teamwork.quitAborted?.()
    expect(await f.teamwork.service.create(request)).toMatchObject({ ok: true })
    expect((await f.until('awaiting-start')).tasks).toMatchObject([{ title: '甲' }])
    expect(f.chats.turns).toHaveLength(1)
    f.teamwork.dispose?.()
  })

  it('leaves what it stopped to the customer, who can carry on to the end', async () => {
    const f = await startWorking()
    await f.teamwork.prepareToQuit?.()
    expect(f.chats.turns[1].settled).toBe('stopped')
    const { revision } = await f.until('stopped')
    expect(await f.teamwork.service.resume({ teamworkId: f.teamworkId, revision })).toMatchObject({ ok: false, error: { code: 'ACTION_NOT_ALLOWED' } })
    await settle()
    expect(f.chats.turns).toHaveLength(2)

    await f.teamwork.quitAborted?.()
    await settle()
    expect(f.chats.turns).toHaveLength(2)
    expect((await f.until('stopped')).tasks).toMatchObject([{ status: 'stopped' }])

    expect(await f.teamwork.service.resume({ teamworkId: f.teamworkId, revision })).toMatchObject({ ok: true })
    await f.until('completed')
    expect(fs.readFileSync(f.file, 'utf8')).toBe('第 2 遍')
    // 拆分、停下的那一轮、接着做、检查、总结，一轮都没多。
    expect(f.chats.turns).toHaveLength(5)
    f.teamwork.dispose?.()
  })

  it('does not bring back the work of the person who was signed in before', async () => {
    const f = await startWorking()
    await f.teamwork.prepareToQuit?.()
    f.signIn({ siteId: 'xm', userId: 8, sessionRevision: 2 })
    await f.teamwork.quiesce?.()
    await f.teamwork.quitAborted?.()
    await settle()
    expect(f.chats.turns).toHaveLength(2)
    expect(await f.teamwork.service.getByConversation({ conversationId: 'c' })).toEqual({ ok: true, data: null })
    expect(await f.teamwork.service.resume({ teamworkId: f.teamworkId, revision: 1 })).toMatchObject({ ok: false, error: { code: 'TEAMWORK_NOT_FOUND' } })
    expect(await f.teamwork.service.create(request)).toMatchObject({ ok: true })
    await f.until('awaiting-start')
    expect(f.chats.turns[2].input.lease.userId).toBe(8)
    f.teamwork.dispose?.()
  })

  it('starts nothing when nobody is signed in any more', async () => {
    const f = await startWorking()
    await f.teamwork.prepareToQuit?.()
    f.signIn(null)
    f.teamwork.accountChanged?.({ lease: null, previous: first, userChanged: true })
    await f.teamwork.quitAborted?.()
    expect(await f.teamwork.service.create(request)).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    await settle()
    expect(f.chats.turns).toHaveLength(2)
    f.teamwork.dispose?.()
  })

  it('holds the files until the app really quits, and then leaves nothing behind', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    try {
      const f = await startWorking()
      f.chats.loseTool()
      const preview = () => f.rollback.service.previewRollback({ taskId: f.teamworkId, scope: 'whole-task' })
      await f.teamwork.prepareToQuit?.()
      expect(await preview()).toMatchObject({ ok: false, error: { code: 'TASK_STILL_RUNNING' } })
      await f.teamwork.quitAborted?.()
      expect(await preview()).toMatchObject({ ok: false, error: { code: 'TASK_STILL_RUNNING' } })
      expect(f.subscribed()).toBe(1)
      await f.teamwork.prepareToQuit?.()
      await f.teamwork.prepareToQuit?.()
      f.teamwork.dispose?.()
      f.rollback.dispose?.()
      await until(async () => expect(await preview()).toMatchObject({ ok: true }))
      expect({ timers: vi.getTimerCount(), subscribed: f.subscribed() }).toEqual({ timers: 0, subscribed: 0 })
      expect(f.chats.turns).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('task rollback domain', () => {
  it.each(['prepareToQuit', 'quiesce'] as const)('%s waits for both file changes and only allows more after resuming', async (leave) => {
    const task = { taskId: 'task', providerId: 'claude', providerName: 'Claude' }
    const file = path.join(folder, '甲.md')
    const { recorder } = taskRollback.createTaskRollbackService({ rootDirectory: path.join(base, 'task-rollback'), getLease: () => first, trashItem: electron.trashItem })
    await recorder.beginTask({ ...task, projectId: 'p', conversationId: 'c', folder, title: '周报' })
    const change = await recorder.prepareWrite({ ...task, kind: 'write', path: '甲.md' })
    if (!change.ok) throw new Error(change.reason)
    fs.writeFileSync(file, '内容')
    await recorder.settleWrite(task.taskId, change.changeId)
    await recorder.finishTask(task.taskId, 'completed')

    const { rollback, teamwork } = fixture(() => undefined)
    const { service } = rollback
    async function whileLeaving<T>(run: () => Promise<T>): Promise<T> {
      // 回收站还没接走文件，记录也还没写完。这时就放行退出会把操作截断。
      let reached!: () => void
      let release!: () => void
      const entered = new Promise<void>((resolve) => { reached = resolve })
      const hold = new Promise<void>((resolve) => { release = resolve })
      electron.trashItem.mockClear().mockImplementationOnce(async (target: string) => {
        reached()
        await hold
        fs.rmSync(target)
      })
      const changing = run()
      await Promise.race([entered, changing])
      expect(electron.trashItem).toHaveBeenCalledOnce()
      let left = false
      const leaving = Promise.resolve(rollback[leave]?.()).then(() => { left = true })
      await new Promise((resolve) => setImmediate(resolve))
      const leftEarly = left
      release()
      const [result] = await Promise.all([changing, leaving])
      expect(leftEarly).toBe(false)
      const code = leave === 'quiesce' ? 'ACCOUNT_SWITCHED' : 'TASK_STILL_RUNNING'
      expect(await service.executeRollback({ taskId: 'missing', scope: 'whole-task', previewId: 'p' })).toMatchObject({ ok: false, error: { code } })
      expect(await service.undoRollback({ taskId: 'missing', rollbackRecordId: 'r' })).toMatchObject({ ok: false, error: { code } })
      if (leave === 'prepareToQuit') await rollback.quitAborted?.()
      else rollback.transitionSettled?.()
      return result
    }
    try {
      const target = { taskId: task.taskId, scope: 'whole-task' as const }
      const preview = await service.previewRollback(target)
      if (!preview.ok) throw new Error(preview.error.code)
      const result = await whileLeaving(() => service.executeRollback({ ...target, previewId: preview.data.previewId, confirmRecycleBinDelete: true }))
      if (!result.ok) throw new Error(result.error.code)
      expect(fs.existsSync(file)).toBe(false)
      fs.writeFileSync(file, '后来自己写的')
      const undo = { taskId: task.taskId, rollbackRecordId: result.data.record.rollbackRecordId }
      expect(await service.undoRollback(undo)).toMatchObject({ ok: true, data: { executed: false, requiresCustomerChoice: true } })
      const restored = await whileLeaving(() => service.undoRollback({
        ...undo,
        customerFileChoices: [{ fileChangeId: change.changeId, decision: 'overwrite' }],
      }))
      expect(restored).toMatchObject({ ok: true, data: { executed: true, outcome: 'all-succeeded' } })
      expect(fs.readFileSync(file, 'utf8')).toBe('内容')
    } finally {
      rollback.dispose?.()
      teamwork.dispose?.()
    }
  })

  it('keeps quit and account changes independent when a write rejects', async () => {
    const parts = taskRollback.createTaskRollbackService({ rootDirectory: path.join(base, 'task-rollback'), getLease: () => first, trashItem: electron.trashItem })
    const failure = new Error('record write failed')
    const undo = vi.spyOn(parts.domain, 'undoRollback').mockRejectedValueOnce(failure)
    const factory = vi.spyOn(taskRollback, 'createTaskRollbackService').mockReturnValueOnce(parts)
    const { rollback, teamwork } = fixture(() => undefined)
    try {
      const restore = () => rollback.service.undoRollback({ taskId: 'missing', rollbackRecordId: 'r' })
      const failed = expect(restore()).rejects.toBe(failure)
      await Promise.all([failed, rollback.prepareToQuit?.(), rollback.quiesce?.()])
      rollback.transitionSettled?.()
      expect(await restore()).toMatchObject({ ok: false, error: { code: 'TASK_STILL_RUNNING' } })
      expect(undo).toHaveBeenCalledOnce()
      await rollback.quitAborted?.()
      expect(await restore()).toMatchObject({ ok: false, error: { code: 'TASK_NOT_FOUND' } })
      expect(undo).toHaveBeenCalledTimes(2)
    } finally {
      factory.mockRestore()
      rollback.dispose?.()
      teamwork.dispose?.()
    }
  })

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
