import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeNativeChatAdapter, type FakeNativeChatAdapter } from '../../native-chat/fake-adapter.test-support'
import { connectHostedChats } from '../../native-chat/internal/hosted-chats'
import { createChatDomain } from '../../native-chat/service'
import { createNativeChatIndexStore } from '../../native-chat/service-index'
import type { UiAccountLease, UiResult } from '../../ui-bridge/core/common'
import { createGroupChatRuntime } from './group-chat'
import { createTaskRollbackRuntime, createTeamworkRuntime } from './teamwork'
import type { UiDomainEnvironment } from './types'

vi.mock('electron', () => ({ dialog: {}, net: { isOnline: () => true }, shell: {}, safeStorage: {} }))

const lease: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
const plan = { title: '周报', main: 1, tasks: [{ title: '甲', goal: '写', requirements: ['写'], steps: ['写'], reads: [], writes: ['甲.md'], after: [], provider: 'codex' }] }
let base: string
let cleanups: (() => Promise<void>)[]

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-quit-')))
  cleanups = []
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
})

afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups) await cleanup()
  fs.rmSync(base, { recursive: true, force: true })
})

function data<TData>(result: UiResult<TData, string>): TData {
  if (!result.ok) throw new Error(`${result.error.code} ${result.error.customerMessage}`)
  return result.data
}

/**
 * 对话服务用真的，只有最里面的工具是假的。准备退出时对话先停，领域这时去叫停一律不答；
 * 别处用的假对话一直都答，看不出这一段。
 */
async function fixture() {
  const project = path.join(base, '项目')
  fs.mkdirSync(project)
  const sent: string[] = []
  const tools = new Map<string, FakeNativeChatAdapter>()
  function createDomain(folder: string) {
    return createChatDomain({
      currentLease: () => lease,
      store: createNativeChatIndexStore(path.join(base, folder)),
      chooseFolder: async () => project,
      listAccountModels: async () => ['fake-model-standard'],
      defaultProjectPath: () => path.join(base, 'workspace'),
      createRuntime({ providerId, conversationId }) {
        const adapter = createFakeNativeChatAdapter({
          providerId: providerId === 'dsh' ? 'deepseek' : providerId,
          onSendMessage({ text }) {
            sent.push(providerId)
            if (!text.startsWith('请把下面这件事拆成')) return { deltas: [], delayMs: 24 * 60 * 60 * 1000 }
            const id = /\[\[XM-([0-9a-f]+)/.exec(text)?.[1] ?? ''
            const answer = `[[XM-${id}\n${JSON.stringify(plan)}\nXM-${id}]]`
            return { deltas: [answer], completionText: answer }
          },
        })
        const open = adapter.openOrResumeSession
        adapter.openOrResumeSession = async (request) => ({
          ...await open({ ...request, nativeSessionId: request.nativeSessionId ?? `native-${conversationId}` }), resumed: !!request.nativeSessionId,
        })
        if (conversationId) tools.set(providerId, adapter)
        return { adapter, beginTurn: async () => undefined, endTurn: () => undefined, hasForwarded: () => true, getSensitiveValues: () => [] }
      },
    })
  }
  const home = createDomain('home')
  const chats = connectHostedChats({ currentLease: () => lease, home, hidden: createDomain('hidden') })
  const environment = {
    platform: 'win32', externalShell: { openPath: async () => undefined }, userDataDirectory: base, runtimeLog: { log: vi.fn(), exception: vi.fn() },
    hostedChats: () => chats, captureAccount: () => ({ lease, isCurrent: () => true }), readAccountLease: () => lease, mainWindow: () => null,
    accountSessionReady: Promise.resolve(),
    hostOptions: { documentsDirectory: () => path.join(base, 'documents'), chatAttachments: { pick: async () => [], readDataUri: async () => '' } },
  } as unknown as UiDomainEnvironment
  const teamwork = createTeamworkRuntime(environment)
  const rollback = createTaskRollbackRuntime(environment)
  const group = createGroupChatRuntime(environment, { pictures: { draw: async () => null as never, dispose: () => undefined }, home: base, stopTimeoutMs: 300 })
  if (!teamwork || !rollback || !group) throw new Error('not connected')

  async function openChats(): Promise<void> {
    const settled = home.accountSwitched()
    await Promise.all([settled, chats.accountSwitched(settled)])
  }
  await openChats()
  let letGo: (() => void) | undefined

  /** 先后跟 ui-services 准备退出时一样。 */
  async function prepareToQuit(): Promise<void> {
    letGo ??= chats.holdNewTurns('released')
    const quitting = Promise.all([home.quiesce(), chats.quiesce(), teamwork!.prepareToQuit?.(), group!.prepareToQuit?.()])
    // 没回音的要等到时间到；写盘又是真的，所以一边走假时间一边让真的写完。
    let done = false
    void quitting.finally(() => { done = true })
    await vi.waitFor(() => expect(done).toBe(true), { timeout: 5_000, interval: 5 })
    await quitting
  }

  async function abortQuit(): Promise<void> {
    letGo?.()
    letGo = undefined
    await openChats()
    await teamwork!.quitAborted?.()
    await group!.quitAborted?.()
  }

  cleanups.push(async () => {
    await Promise.all([teamwork.prepareToQuit?.(), group.prepareToQuit?.()])
    teamwork.dispose?.()
    rollback.dispose?.()
    group.dispose?.()
    await chats.dispose()
    await home.dispose()
  })
  return { home, sent, tools, teamwork, rollback, group, prepareToQuit, abortQuit }
}

function readMembers(f: Awaited<ReturnType<typeof fixture>>) {
  return f.group.service.getSnapshot().then((snapshot) => data(snapshot).groups[0].members.map(({ providerId, state }) => [providerId, state]))
}

describe('quitting after the chat has stopped answering', () => {
  it('gives the files of a teamwork back soon after the app stays open', async () => {
    const f = await fixture()
    const { folder } = data(await f.home.selectProjectFolder({}))
    const request = { clientRequestId: 'r', conversationId: 'c', projectId: folder!.folderId, coordinatorProviderId: 'claude', permissionMode: 'ask', text: '写周报' } as const
    data(await f.teamwork.service.create(request))
    const read = async () => data(await f.teamwork.service.getByConversation({ conversationId: 'c' }))!
    await vi.waitFor(async () => expect((await read()).status).toBe('awaiting-start'), { timeout: 5_000, interval: 5 })
    const { teamworkId, revision } = await read()
    data(await f.teamwork.service.start({ teamworkId, revision }))
    await vi.waitFor(() => expect(f.sent).toEqual(['claude', 'codex']), { timeout: 5_000, interval: 5 })
    async function isHeld(): Promise<boolean> {
      const preview = await f.rollback.service.previewRollback({ taskId: teamworkId, scope: 'whole-task' })
      return !preview.ok && preview.error.code === 'TASK_STILL_RUNNING'
    }

    await f.prepareToQuit()
    expect(await read()).toMatchObject({ status: 'stopped', tasks: [{ status: 'stopped' }] })
    // 对话停着，文件夹和 AI 都查不到；要说现在不行，不能说没找到文件夹。
    expect(await f.teamwork.service.create({ ...request, conversationId: 'd' })).toMatchObject({ ok: false, error: { code: 'ACTION_NOT_ALLOWED' } })
    // 等安装程序的二十秒里问过几次，都没人答，不能当成已经关掉。
    await vi.advanceTimersByTimeAsync(20_000)
    expect(await isHeld()).toBe(true)
    await f.abortQuit()
    expect(await isHeld()).toBe(true)
    await vi.advanceTimersByTimeAsync(2_000)
    await vi.waitFor(async () => expect(await isHeld()).toBe(false), { timeout: 5_000, interval: 5 })
    expect(f.sent).toEqual(['claude', 'codex'])

    const { revision: latest } = await read()
    data(await f.teamwork.service.resume({ teamworkId, revision: latest }))
    await vi.waitFor(() => expect(f.sent).toEqual(['claude', 'codex', 'codex']), { timeout: 5_000, interval: 5 })
  })

  it('does not leave a member of a group stopping for ever', async () => {
    const f = await fixture()
    const { groupId } = data(await f.group.service.start({ clientRequestId: 'request-1', text: '写口号', providerIds: ['codex', 'claude'], folder: { kind: 'new' }, attachments: [] }))
    await vi.waitFor(() => expect(f.sent).toHaveLength(2), { timeout: 5_000, interval: 5 })
    // 关不掉，也结束不了：没法说它已经停下。另一家可能还没来得及说收到，对话那边也不会再来一声。
    const claude = f.tools.get('claude')!
    claude.setCloseReturnsFalse(true)
    claude.setForceTerminateError(new Error('还在'))
    await f.prepareToQuit()
    expect((await readMembers(f))[1]).toEqual(['claude', 'stopping'])
    claude.setCloseReturnsFalse(false)
    claude.setForceTerminateError(null)
    await f.abortQuit()
    await vi.waitFor(async () => expect(await readMembers(f)).toEqual([['codex', 'stopped'], ['claude', 'stopped']]), { timeout: 5_000, interval: 5 })
    expect(f.sent).toHaveLength(2)

    data(await f.group.service.resume({ groupId, providerId: 'claude', clientRequestId: 'request-2' }))
    await vi.waitFor(() => expect(f.sent).toHaveLength(3), { timeout: 5_000, interval: 5 })
  })
})
