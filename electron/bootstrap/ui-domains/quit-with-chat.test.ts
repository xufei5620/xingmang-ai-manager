import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAccountWorkGate } from '../../account-work-gate'
import { createFakeNativeChatAdapter, type FakeNativeChatAdapter } from '../../native-chat/fake-adapter.test-support'
import { connectHostedChats } from '../../native-chat/internal/hosted-chats'
import { createChatDomain } from '../../native-chat/service'
import { createNativeChatIndexStore } from '../../native-chat/service-index'
import type { UiAccountLease, UiResult } from '../../ui-bridge/core/common'
import { automationsDomain } from '../../ui-bridge/domains/automations'
import { groupChatDomain } from '../../ui-bridge/domains/group-chat'
import { taskRollbackDomain } from '../../ui-bridge/domains/task-rollback'
import { teamworkDomain } from '../../ui-bridge/domains/teamwork'
import { until } from '../../until.test-support'
import { createUiChatHost } from '../ui-chat'
import { createUiServicesHost, resolveUiShellSelection, type UiServicesHostOptions } from '../ui-services'
import { createAutomationsRuntime } from './automations'
import { createGroupChatRuntime } from './group-chat'
import { createUiDomainsHost } from './host'
import { createTaskRollbackRuntime, createTeamworkRuntime } from './teamwork'

const saved = vi.hoisted(() => ({ status: '' }))
vi.mock('electron', () => ({
  ipcMain: { handle: () => undefined, removeHandler: () => undefined },
  dialog: {}, net: { isOnline: () => true }, shell: {},
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (text: string) => {
      if (text.includes('"tasks":') && text.includes('"runs":')) saved.status = JSON.parse(text).runs[0]?.status
      return Buffer.from(text)
    },
    decryptString: (data: Buffer) => data.toString(),
  },
}))

const lease: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
const plan = { title: '周报', main: 1, tasks: [{ title: '甲', goal: '写', requirements: ['写'], steps: ['写'], reads: [], writes: ['甲.md'], after: [], provider: 'codex' }] }
const unclosedNotice = '未能确认程序已完全停止，继续前请先查看文件。'
let base: string
let cleanups: (() => Promise<void>)[]

beforeEach(() => {
  saved.status = ''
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
 * 从 ui-services 一直到对话服务都用真的，只有最里面的工具是假的。准备退出时对话先停，领域这时去叫停
 * 一律不答；别处用的假对话一直都答，看不出这一段。
 */
async function openApp() {
  const project = path.join(base, '项目')
  fs.mkdirSync(project)
  const sent: string[] = []
  const tools = new Map<string, FakeNativeChatAdapter>()
  /** 打开得慢、要等到这个承诺兑现才打开好的那几家。 */
  const slow = new Map<string, Promise<void>>()
  const opening: string[] = []
  /** 图片要等到 opened 兑现才读完。 */
  const picture = { reading: 0, opened: Promise.resolve() }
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
        adapter.openOrResumeSession = async (request) => {
          if (conversationId) opening.push(providerId)
          await slow.get(providerId)
          return { ...await open({ ...request, nativeSessionId: request.nativeSessionId ?? `native-${conversationId}` }), resumed: !!request.nativeSessionId }
        }
        if (conversationId) tools.set(providerId, adapter)
        return { adapter, beginTurn: async () => undefined, endTurn: () => undefined, hasForwarded: () => true, getSensitiveValues: () => [] }
      },
    })
  }
  const home = createDomain('home')
  const hostedChats = connectHostedChats({ currentLease: () => lease, home, hidden: createDomain('hidden') })
  const chat = createUiChatHost({ service: home, hostedChats, onInstallationQueueChange: () => () => undefined, onRouteChange: () => () => undefined, onError: vi.fn() })
  let teamwork!: ReturnType<typeof createTeamworkRuntime>
  let rollback!: ReturnType<typeof createTaskRollbackRuntime>
  let group!: ReturnType<typeof createGroupChatRuntime>
  let automations!: ReturnType<typeof createAutomationsRuntime>
  const runtimeLog = { log: vi.fn(), exception: vi.fn() }
  const accountWork = createAccountWorkGate({ assertReady: () => undefined, revision: () => lease.sessionRevision })
  const accountSessionReady = Promise.resolve()
  const host = createUiServicesHost({
    uiShell: {
      ...resolveUiShellSelection({ isPackaged: false, metadata: { xingmangUi: '1.0', xingmangLocalBuild: true }, env: {}, userDataDirectory: base, appRootDirectory: base, mainDirectory: base }),
      activeUi: '1.0',
    },
    userDataDirectory: base, urlPolicy: { rendererRoot: base, packagedBaseUrl: 'xingmang://app/' }, runtimeLog,
    mainWindow: () => null, isRendererReleased: () => false, readTheme: () => 'light', platform: 'win32', accountWork, accountSessionReady, assertReady: () => undefined,
    accountClient: { getSessionState: () => ({ authenticated: true, account: { userId: lease.userId } }), getSessionRevision: () => lease.sessionRevision, getActiveSiteId: () => 'solov' },
    billingAdapterFactory: () => ({ service: { subscribe: () => () => undefined }, onSessionChanged() {}, suspendPayment() {}, resumePayment() {}, startBalanceRefresh() {}, setForeground() {}, onOnline() {}, dispose() {} }) as never,
    registerBridge: () => () => undefined, retrySignIn: async () => false, onAccountBalance() {}, onRendererActivity() {}, chat,
    domains: {
      runtimeLog, accountWork, accountSessionReady, userDataDirectory: base, platform: 'win32', mainWindow: () => null,
      launch: { currentVersion: '1.0.0' },
      readAccountLease: () => lease, hostedChats: () => hostedChats, whenChatReady: chat.whenReady,
      windowsExecution: { mode: 'same-user', highIntegrity: false },
      hostOptions: { externalShell: {}, documentsDirectory: () => path.join(base, 'documents'), chatAttachments: { pick: async () => [], readDataUri: async () => {
        picture.reading += 1
        await picture.opened
        return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
      } } },
    },
    createDomains: (options: Parameters<typeof createUiDomainsHost>[0]) => createUiDomainsHost({
      ...options,
      definitions: { teamwork: teamworkDomain, taskRollback: taskRollbackDomain, groupChat: groupChatDomain, automations: automationsDomain },
      factories: {
        automations: (environment) => automations = createAutomationsRuntime(environment),
        teamwork: (environment) => teamwork = createTeamworkRuntime(environment),
        taskRollback: (environment) => rollback = createTaskRollbackRuntime(environment),
        groupChat: (environment) => group = createGroupChatRuntime(environment, { pictures: { draw: async () => null as never, dispose: () => undefined }, home: base, stopTimeoutMs: 300 }),
      },
    }),
  } as unknown as UiServicesHostOptions)
  if (!teamwork || !rollback || !group || !automations) throw new Error('not connected')
  await chat.whenReady()

  async function prepareToQuit(): Promise<void> {
    // 没回音的要等到时间到；写盘又是真的，所以一边走假时间一边让真的写完。
    let done = false
    const quitting = host.prepareToQuit().finally(() => { done = true })
    await until(() => expect(done).toBe(true))
    await quitting
  }

  /** 撤回以后不能自己发，要看的是「没有」：把后台该做的都等完，再过一个钟头。 */
  async function anHourLater(): Promise<void> {
    await chat.whenReady()
    for (let minute = 0; minute < 60; minute += 1) {
      await vi.advanceTimersByTimeAsync(60_000)
      await new Promise((resolve) => setImmediate(resolve))
    }
  }

  cleanups.push(async () => {
    await host.prepareToQuit()
    host.dispose()
    await chat.dispose()
  })
  return { host, home, sent, tools, slow, opening, picture, prepareToQuit, anHourLater, teamwork: teamwork.service, rollback: rollback.service, group: group.service, automations: automations.service }
}

type OpenApp = Awaited<ReturnType<typeof openApp>>

async function startTeamwork({ home, sent, slow, opening, teamwork, rollback }: OpenApp) {
  // 发出去以后再记一次账，才是 AI 说收到了。
  let accepted = false
  teamwork.subscribe(() => { accepted = sent.length === 2 })
  const { folder } = data(await home.selectProjectFolder({}))
  const request = { clientRequestId: 'r', conversationId: 'c', projectId: folder!.folderId, coordinatorProviderId: 'claude', permissionMode: 'ask', text: '写周报' } as const
  data(await teamwork.create(request))
  const read = async () => data(await teamwork.getByConversation({ conversationId: 'c' }))!
  await until(async () => expect((await read()).status).toBe('awaiting-start'))
  const { teamworkId, revision } = await read()
  data(await teamwork.start({ teamworkId, revision }))
  await until(() => slow.has('codex') ? expect(opening).toContain('codex') : expect({ sent, accepted }).toEqual({ sent: ['claude', 'codex'], accepted: true }))
  return {
    request, read, teamworkId,
    notices: async () => (await read()).entries.filter((entry) => entry.kind === 'notice' && entry.text === unclosedNotice).length,
    async isHeld() {
      const preview = await rollback.previewRollback({ taskId: teamworkId, scope: 'whole-task' })
      return !preview.ok && preview.error.code === 'TASK_STILL_RUNNING'
    },
  }
}

async function readMembers({ group }: OpenApp) {
  return data(await group.getSnapshot()).groups[0].members.map(({ providerId, state }) => [providerId, state])
}

describe('quitting for an update that is called off, with the real chat', () => {
  it.each([true, false])('reports the actual automation stop when chat shuts down at the same time (closed=%s)', async (closed) => {
    const app = await openApp()
    const { automations, host, sent } = app
    await until(async () => expect((await automations.getOverview()).ok).toBe(true))
    data(await automations.tryTask({
      clientRequestId: 'first', taskId: null,
      draft: {
        templateId: null, title: '日报', content: '做日报', schedule: { frequency: 'daily', time: '09:00' },
        providerId: 'codex', folderId: null, notifyOnCompletion: false,
      },
    }))
    await until(() => expect(sent).toEqual(['codex']))
    // 界面把「正在交给工具」也显示成运行中，退出前要等这次发送确实被接收。
    await until(() => expect(saved.status).toBe('running'))
    const tool = app.tools.get('codex')!
    if (!closed) {
      tool.setCloseReturnsFalse(true)
      tool.setForceTerminateError(new Error('还在'))
    }
    await host.prepareToQuit('install-update')
    host.resumeAfterAbortedQuit()
    await app.anHourLater()
    await until(async () => expect((await automations.getOverview()).ok).toBe(true))
    const [run] = data(await automations.getOverview()).runs
    expect(sent).toEqual(['codex'])
    if (closed) {
      expect(run).toMatchObject({ status: 'stopped', updateInterrupted: true, resume: 'continue' })
      data(await automations.continueRun({ runId: run.runId, clientRequestId: 'second' }))
      await until(() => expect(sent).toEqual(['codex', 'codex']))
    } else {
      expect(run).toMatchObject({ status: 'unconfirmed', resume: null })
      expect(run).not.toHaveProperty('updateInterrupted')
      expect(await automations.continueRun({ runId: run.runId, clientRequestId: 'second' }))
        .toMatchObject({ ok: false, error: { code: 'NOT_RESUMABLE' } })
      expect(sent).toEqual(['codex'])
    }
  })

  it('stops a teamwork without a false warning, sends nothing by itself, and lets the customer carry on', async () => {
    const app = await openApp()
    const { request, read, teamworkId, notices, isHeld } = await startTeamwork(app)

    await app.prepareToQuit()
    expect(await read()).toMatchObject({ status: 'stopped', tasks: [{ status: 'stopped' }] })
    // 对话停着，文件夹和 AI 都查不到；要说现在不行，不能说没找到文件夹。
    expect(await app.teamwork.create({ ...request, conversationId: 'd' })).toMatchObject({ ok: false, error: { code: 'ACTION_NOT_ALLOWED' } })
    app.host.onOnline()
    app.host.onResumed()
    await vi.advanceTimersByTimeAsync(20_000)
    // 工具是对话那边关掉的，它说了才算；不用等撤回。
    await until(async () => expect(await isHeld()).toBe(false))
    expect(app.sent).toEqual(['claude', 'codex'])

    app.host.resumeAfterAbortedQuit()
    await app.anHourLater()
    expect(app.sent).toEqual(['claude', 'codex'])
    expect({ status: (await read()).status, notices: await notices() }).toEqual({ status: 'stopped', notices: 0 })

    const { revision } = await read()
    data(await app.teamwork.resume({ teamworkId, revision }))
    await until(() => expect(app.sent).toEqual(['claude', 'codex', 'codex']))
  })

  it('sends nothing for a tool that was still opening, and asks once the chat is back how it ended', async () => {
    const app = await openApp()
    let opened = (): void => undefined
    app.slow.set('codex', new Promise((resolve) => { opened = resolve }))
    const { read, notices, isHeld } = await startTeamwork(app)
    const quitting = app.prepareToQuit()
    opened()
    await quitting
    await vi.advanceTimersByTimeAsync(20_000)
    // 没发出去的，对话那边不会再来一声，只能撤回以后去问；没问到以前文件先占着。
    expect({ held: await isHeld(), sent: app.sent }).toEqual({ held: true, sent: ['claude'] })
    app.host.resumeAfterAbortedQuit()
    await until(async () => {
      await vi.advanceTimersByTimeAsync(100)
      expect(await isHeld()).toBe(false)
    })
    await app.anHourLater()
    expect({ status: (await read()).status, notices: await notices(), sent: app.sent }).toEqual({ status: 'stopped', notices: 0, sent: ['claude'] })
  })

  it('still warns when the tool really could not be closed, and keeps the files', async () => {
    const app = await openApp()
    const { notices, isHeld } = await startTeamwork(app)
    const codex = app.tools.get('codex')!
    codex.setCloseReturnsFalse(true)
    codex.setForceTerminateError(new Error('还在'))
    await app.prepareToQuit()
    app.host.resumeAfterAbortedQuit()
    await app.anHourLater()
    expect({ notices: await notices(), held: await isHeld(), sent: app.sent }).toEqual({ notices: 1, held: true, sent: ['claude', 'codex'] })
  })

  it('never sends a group message by itself whose picture was still being read', async () => {
    const app = await openApp()
    let finishReading = (): void => undefined
    app.picture.opened = new Promise((resolve) => { finishReading = resolve })
    const picture = { attachmentId: 'picture-1', kind: 'image', name: '图片 1', sizeBytes: 70 } as const
    const { groupId } = data(await app.group.start({ clientRequestId: 'request-1', text: '写口号', providerIds: ['codex'], folder: { kind: 'new' }, attachments: [picture] }))
    await until(() => expect(app.picture.reading).toBe(1))
    await app.prepareToQuit()
    app.host.resumeAfterAbortedQuit()
    await app.anHourLater()
    finishReading()
    // 从读完到发出去要走好几步真的读写，得给真的时间，走假时间没有用。
    const readingOver = performance.now() + 500
    while (performance.now() < readingOver) await new Promise((resolve) => setImmediate(resolve))
    await app.anHourLater()
    expect(app.sent).toEqual([])
    const [member] = data(await app.group.getSnapshot()).groups[0].members
    expect(member).toMatchObject({ state: 'interrupted', failure: null })

    // 确定没发出去，继续就是把那句话和图片重新发一次。
    data(await app.group.resume({ groupId, providerId: 'codex', clientRequestId: 'request-2' }))
    await until(() => expect(app.sent).toEqual(['codex']))
    expect(app.picture.reading).toBe(2)
  })

  it('does not leave a member of a group stopping for ever', async () => {
    const app = await openApp()
    const { groupId } = data(await app.group.start({ clientRequestId: 'request-1', text: '写口号', providerIds: ['codex', 'claude'], folder: { kind: 'new' }, attachments: [] }))
    await until(() => expect(app.sent).toHaveLength(2))
    // 关不掉，也结束不了：没法说它已经停下。另一家可能还没来得及说收到，对话那边也不会再来一声。
    const claude = app.tools.get('claude')!
    claude.setCloseReturnsFalse(true)
    claude.setForceTerminateError(new Error('还在'))
    await app.prepareToQuit()
    expect((await readMembers(app))[1]).toEqual(['claude', 'stopping'])
    claude.setCloseReturnsFalse(false)
    claude.setForceTerminateError(null)
    app.host.resumeAfterAbortedQuit()
    await until(async () => expect(await readMembers(app)).toEqual([['codex', 'stopped'], ['claude', 'stopped']]))
    await app.anHourLater()
    expect(app.sent).toHaveLength(2)

    data(await app.group.resume({ groupId, providerId: 'claude', clientRequestId: 'request-2' }))
    await until(() => expect(app.sent).toHaveLength(3))
  })
})
