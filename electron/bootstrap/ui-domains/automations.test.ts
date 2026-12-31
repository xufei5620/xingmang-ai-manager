import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { safeStorage } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAccountWorkGate } from '../../account-work-gate'
import { ownerOfLease } from '../../automations/conversation-port'
import { createAutomationStore } from '../../automations/store'
import * as automations from '../../automations/service'
import { attachRendererDelivery, detachRendererDelivery } from '../../platform/renderer-delivery-bridge'
import type { CustomerNotification } from '../../desktop-notifications'
import { createFakeNativeChatAdapter } from '../../native-chat/fake-adapter.test-support'
import { createFakeHostedChatPort } from '../../native-chat/internal/fake.test-support'
import { connectHostedChats } from '../../native-chat/internal/hosted-chats'
import type { HostedChats } from '../../native-chat/internal/types'
import { createChatDomain } from '../../native-chat/service'
import { createNativeChatIndexStore } from '../../native-chat/service-index'
import { failure } from '../../native-chat/service-scope'
import { accountRealms } from '../../realm-account'
import { createRealmAccountService } from '../../realm-account-service'
import { createSessionRealmAccountVault } from '../../realm-account-vault'
import type { AutomationDomainEvent, AutomationTaskDraft } from '../../ui-bridge/core/automation-contract'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import { automationsDomain } from '../../ui-bridge/domains/automations'
import { until } from '../../until.test-support'
import { createAutomationsRuntime } from './automations'
import { createUiDomainsHost } from './host'
import type { UiDomainEnvironment, UiDomainHostParts } from './types'
import { resolveUnattendedParts } from './unattended'

const picked = vi.hoisted(() => ({ canceled: false, filePaths: [] as string[] }))
vi.mock('electron', () => ({
  dialog: { showOpenDialog: async () => picked },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() }, shell: {},
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (text: string) => Buffer.from(Buffer.from(text).toString('hex')),
    decryptString: (data: Buffer) => Buffer.from(data.toString(), 'hex').toString(),
  },
}))

const alice: UiAccountLease = { siteId: 'xm', userId: 1, sessionRevision: 1 }
const bob: UiAccountLease = { siteId: 'xm', userId: 2, sessionRevision: 2 }
const number = '00000000-0000-4000-8000-000000000001'
const draft: AutomationTaskDraft = {
  templateId: null, title: '日报', content: '做日报', schedule: { frequency: 'daily', time: '09:00' },
  providerId: 'codex', folderId: null, notifyOnCompletion: true,
}
const directories: string[] = []

function createDirectory(): string {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-automations-')))
  directories.push(directory)
  return directory
}

const unused = (() => { throw new Error('unused') }) as never

function createHostParts(parts: Partial<UiDomainHostParts> = {}): UiDomainHostParts {
  return {
    userDataDirectory: parts.userDataDirectory ?? createDirectory(),
    platform: process.platform,
    runtimeLog: { log: vi.fn(), exception: vi.fn() },
    accountWork: unused, accountSessionReady: Promise.resolve(), readAccountLease: () => null, mainWindow: () => null,
    showMainWindow: unused, systemService: unused, nativeChat: null, resolveConversationWorkspace: undefined, whenChatReady: unused, hostedChats: () => null, launch: unused, accountClient: unused,
    hostOptions: unused, authorizeAccountRequest: unused, unattendedModel: () => null, windowsExecution: { mode: 'same-user' }, remoteFeatures: unused,
    support: unused, billing: unused, currentBusiness: unused, notify: unused, sessionFetch: unused, routedRelayFetch: unused,
    notifyCustomer: () => 'requested',
    ...parts,
  }
}

/** 自动任务只拿自己那一个入口，别的都不该碰。 */
function hosted(chats: ReturnType<typeof createFakeHostedChatPort>): HostedChats {
  return {
    port(origin: string) {
      expect(origin).toBe('automation')
      return chats.port
    },
  } as HostedChats
}

function createRuntime(userDataDirectory: string) {
  const environment: UiDomainEnvironment = {
    ...createHostParts({ userDataDirectory }),
    captureAccount: () => ({ lease: alice, isCurrent: () => true }),
    readLaunchAtLogin: async () => null,
    writeLaunchAtLogin: async () => undefined,
    notifyWhenAway: unused, externalShell: { openPath: unused, openExternal: unused }, messageSources: unused, connectedDomainIds: unused, readAppActivity: unused,
  }
  return { runtime: createAutomationsRuntime(environment) }
}

async function createFixture(extras: Partial<UiDomainEnvironment> = {}, userDataDirectory = createDirectory(), initial: UiAccountLease = alice) {
  let lease: UiAccountLease | null = initial
  const chats = createFakeHostedChatPort({ origin: 'automation', lease })
  const notices: CustomerNotification[] = []
  const log = vi.fn()
  const environment: UiDomainEnvironment = {
    ...createHostParts({
      userDataDirectory,
      runtimeLog: { log, exception: vi.fn() },
      notifyCustomer(notice) {
        notices.push(notice)
        return 'requested'
      },
    }),
    captureAccount: () => (lease ? { lease, isCurrent: () => true } : null),
    readLaunchAtLogin: async () => null,
    writeLaunchAtLogin: async () => { throw new Error('当前运行环境不能设置开机自动启动。') },
    hostedChats: () => hosted(chats),
    notifyWhenAway: unused, externalShell: { openPath: unused, openExternal: unused }, messageSources: unused, connectedDomainIds: unused, readAppActivity: unused,
    ...extras,
  }
  const runtime = createAutomationsRuntime(environment)
  await until(async () => expect((await runtime.service.getOverview()).ok).toBe(true))
  return {
    runtime, environment, chats, notices, log, userDataDirectory,
    async tasks() {
      const reply = await runtime.service.getOverview()
      if (!reply.ok) throw new Error(reply.error.customerMessage)
      return reply.data
    },
    expire() {
      const previous = lease
      lease = null
      chats.changeLease(null)
      // 续期被拒时只报账号变化，不走主动切换的 quiesce 和 transitionSettled。
      runtime.accountChanged?.({ lease, previous, userChanged: previous !== null })
    },
    async switchTo(next: UiAccountLease | null, stopChat?: () => Promise<void>) {
      await runtime.quiesce?.()
      await stopChat?.()
      lease = next
      chats.accountSwitched(next)
      runtime.accountChanged?.({ lease: next, previous: alice, userChanged: true })
      runtime.transitionSettled?.()
    },
    renew(next: UiAccountLease) {
      lease = next
      chats.changeLease(next)
      runtime.accountChanged?.({ lease: next, previous: alice, userChanged: false })
    },
    /** 停着的时候会叫到它的都来一遍：联网、睡醒、密码输错没换成、续期。哪一样都不该把它叫起来。 */
    async knock() {
      runtime.online?.()
      runtime.resumed?.()
      await runtime.quiesce?.()
      runtime.transitionSettled?.()
      await new Promise((resolve) => { setImmediate(resolve) })
      expect((await runtime.service.getOverview()).ok).toBe(false)
      runtime.accountChanged?.({ lease, previous: lease, userChanged: false })
      await new Promise((resolve) => { setImmediate(resolve) })
      expect((await runtime.service.getOverview()).ok).toBe(false)
    },
  }
}

/**
 * 假时钟上还挂着哪些定时器，各是哪里定的。`vi.getTimerCount()` 只说多了几个，
 * 同一个文件里前面的用例收尾晚了、定到这一条的钟上来，也认不出来。
 */
function traceTimers(): () => string[] {
  const pending = new Map<unknown, string>()
  const { setTimeout: start, clearTimeout: stop } = globalThis
  vi.stubGlobal('setTimeout', (callback: (...values: unknown[]) => void, delayMs?: number, ...values: unknown[]) => {
    const timer = start(() => {
      pending.delete(timer)
      callback(...values)
    }, delayMs)
    pending.set(timer, `${delayMs} ms ${new Error().stack?.split('\n').slice(2, 8).map((line) => line.trim()).join(' < ')}`)
    return timer
  })
  vi.stubGlobal('clearTimeout', (timer?: Parameters<typeof stop>[0]) => {
    pending.delete(timer)
    stop(timer)
  })
  return () => [...pending.values()]
}

/** 对话那边还有几份在听。 */
function countListeners({ port }: ReturnType<typeof createFakeHostedChatPort>): () => number {
  const subscribe = port.subscribe.bind(port)
  let count = 0
  vi.spyOn(port, 'subscribe').mockImplementation((listener) => {
    count += 1
    const unsubscribe = subscribe(listener)
    return () => {
      count -= 1
      unsubscribe()
    }
  })
  return () => count
}

afterEach(async () => {
  for (const directory of directories.splice(0)) await fs.promises.rm(directory, { recursive: true, force: true })
})

describe('automations runtime', () => {
  it('routes a paused task through interruption preferences and ignores its click after account changes', async () => {
    const factory = vi.spyOn(automations, 'createAutomationService')
    const held: (() => void)[] = []
    const hold = (_key: string, send: () => void) => { held.push(send) }
    const open = vi.fn()
    let current = true
    attachRendererDelivery(hold, open)
    const fixture = await createFixture({ captureAccount: () => ({ lease: alice, isCurrent: () => current }) })
    try {
      const { host } = factory.mock.calls[0][0]
      for (const kind of ['paused', 'failed', 'completed', 'awaiting-answer', 'awaiting-confirmation'] as const) {
        host.notify({ key: kind, kind, title: '日报', body: '查看任务', conversationId: null })
      }
      expect(fixture.notices.map((notice) => notice.kind)).toEqual(['cliTrouble', 'cliTrouble', 'task', 'task', 'task'])
      fixture.notices[0].onClick?.()
      fixture.notices[2].onClick?.()
      expect(held).toHaveLength(2)
      held[0]()
      current = false
      held[1]()
      fixture.notices[1].onClick?.()
      expect(held).toHaveLength(2)
      expect(open.mock.calls).toEqual([['automations']])
    } finally {
      detachRendererDelivery(hold)
      factory.mockRestore()
      await fixture.runtime.dispose?.()
    }
  })

  it('runs a trial in the chosen folder without showing its path, and reports it as running', async () => {
    const fixture = await createFixture()
    const { service } = fixture.runtime
    const shop = path.join(fixture.userDataDirectory, '店里')
    picked.filePaths = [shop]
    const folder = await service.chooseFolder()
    if (!folder.ok || !folder.data) throw new Error('no folder')
    const events: AutomationDomainEvent[] = []
    service.subscribe((event) => events.push(event))
    await service.tryTask({ clientRequestId: number, taskId: null, draft: { ...draft, folderId: folder.data.folderId } })
    await until(() => expect(fixture.chats.turns).toHaveLength(1))
    expect(fixture.chats.opened()[0].projectPath).toBe(shop)
    expect(fixture.runtime.activeWork?.()).toEqual([{ label: '自动任务', count: 1, mayCost: true }])
    fixture.chats.turns[0].complete('做好了')
    await until(() => expect(events.at(-1)?.overview.runs[0]).toMatchObject({ status: 'completed', summary: '做好了', folderName: '店里' }))
    expect(events.at(-1)?.sessionRevision).toBe(1)
    expect(JSON.stringify([events, folder, fixture.log.mock.calls])).not.toContain(fixture.userDataDirectory)
    expect(fixture.runtime.activeWork?.()).toEqual([{ label: '自动任务', count: 0, mayCost: true }])
    expect(fixture.notices).toMatchObject([{ kind: 'task', title: '日报', body: '已完成' }])
  })

  it('reports lost folder grants per task and requires a new choice even for the same display name', async () => {
    const fixture = await createFixture()
    const { service } = fixture.runtime
    const file = path.join(fixture.userDataDirectory, 'automations', 'v1', 'xm-account', 'user-1', 'folders.dat')
    try {
      picked.filePaths = [path.join(fixture.userDataDirectory, '原来', '店里')]
      const first = await service.chooseFolder()
      if (!first.ok || !first.data) throw new Error('no folder')
      const original = { ...draft, folderId: first.data.folderId }
      const created = await service.createTask({ draft: original })
      if (!created.ok) throw new Error('no task')
      const { taskId, revision } = created.data
      expect(await service.createTask({ draft: { ...original, title: '另一个' } })).toMatchObject({ ok: true })
      fs.writeFileSync(file, 'broken')
      expect((await fixture.tasks()).tasks.map(task => task.folderUnavailable)).toEqual([true, true])
      expect(fs.readFileSync(file, 'utf8')).toBe('broken')
      picked.filePaths = [path.join(fixture.userDataDirectory, '现在', '店里')]
      const next = await service.chooseFolder()
      if (!next.ok || !next.data) throw new Error('no folder')
      expect(next.data.folderId).not.toBe(first.data.folderId)
      expect(fs.readFileSync(file + '.damaged', 'utf8')).toBe('broken')
      expect(await service.updateTask({ taskId, revision, draft: { ...draft, folderId: next.data.folderId } })).toMatchObject({ ok: true })
      const overview = await fixture.tasks()
      expect(overview.tasks.filter(task => task.folderUnavailable).map(task => task.title)).toEqual(['另一个'])
      expect(JSON.stringify(overview)).not.toContain(fixture.userDataDirectory)
      expect(fixture.chats.turns).toHaveLength(0)
    } finally {
      picked.filePaths = []
      await fixture.runtime.prepareToQuit?.()
      fixture.runtime.dispose?.()
    }
  })

  it('stops the work of the previous account and writes nothing of it into the next one', async () => {
    const fixture = await createFixture()
    const { service } = fixture.runtime
    await service.createTask({ draft })
    await service.tryTask({ clientRequestId: number, taskId: null, draft })
    await until(() => expect(fixture.chats.turns).toHaveLength(1))
    const events: AutomationDomainEvent[] = []
    service.subscribe((event) => events.push(event))
    await fixture.switchTo(bob)
    fixture.chats.turns[0].complete('晚到的')
    await until(async () => expect(await fixture.tasks()).toMatchObject({ tasks: [], runs: [] }))
    expect(events.filter(({ sessionRevision }) => sessionRevision === 2).every(({ overview }) => overview.runs.length === 0)).toBe(true)
    await fixture.switchTo({ ...alice, sessionRevision: 3 })
    await until(async () => expect(await fixture.tasks()).toMatchObject({ tasks: [{ title: '日报' }], runs: [{ status: 'stopped' }] }))
  })

  it.each(['xm', 'api'] as const)('returns the new account or its version error on the very first read after switching from %s', async siteId => {
    const owner = { ...alice, siteId }
    const next: UiAccountLease = { ...alice, sessionRevision: 2, siteId: siteId === 'xm' ? 'api' : 'xm' }
    const fixture = await createFixture({}, createDirectory(), owner)
    const { service } = fixture.runtime
    const { realmId, userId } = ownerOfLease(next)
    const folder = path.join(fixture.userDataDirectory, 'automations', 'v1', realmId, `user-${userId}`)
    fs.mkdirSync(folder, { recursive: true })
    const newer = safeStorage.encryptString(JSON.stringify({ version: 2, realmId, userId })).toString('base64')
    const file = path.join(folder, 'state.dat')
    fs.writeFileSync(file, newer)
    try {
      await service.tryTask({ taskId: null, draft, clientRequestId: number })
      await until(() => expect(fixture.chats.turns).toHaveLength(1))
      await fixture.switchTo(next)
      expect(await service.getOverview()).toMatchObject({
        ok: false, error: { code: 'STORAGE_NEWER', customerMessage: expect.stringContaining('请更新星芒 AI') },
      })
      expect(fs.readFileSync(file, 'utf8')).toBe(newer)
      await fixture.switchTo({ ...owner, sessionRevision: 3 })
      expect(await service.getOverview()).toMatchObject({ ok: true, data: { runs: [{ title: draft.title, requestCount: 1 }] } })
      expect(fixture.chats.turns).toHaveLength(1)
    } finally {
      await fixture.runtime.prepareToQuit?.()
      fixture.runtime.dispose?.()
    }
  })

  it('opens the next account without waiting for a missing receipt once the switch has settled', async () => {
    const fixture = await createFixture()
    const { service } = fixture.runtime
    const trial = await service.tryTask({ clientRequestId: number, taskId: null, draft })
    if (!trial.ok) throw new Error(trial.error.customerMessage)
    await until(() => expect(fixture.chats.turns).toHaveLength(1))
    fixture.chats.changeLease(null)
    // 不发最后的停止回执，模拟这一次没有可以匹配的轮次。
    const reset = vi.spyOn(fixture.chats, 'accountSwitched').mockImplementation(fixture.chats.changeLease)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await fixture.switchTo(bob)
      await until(async () => expect((await fixture.tasks()).runs).toEqual([]))
      reset.mockRestore()
      await fixture.switchTo({ ...alice, sessionRevision: 3 })
      await until(async () => expect((await fixture.tasks()).runs).toMatchObject([
        { runId: trial.data.runId, status: 'unconfirmed', resume: null },
      ]))
      expect(fixture.chats.turns).toHaveLength(1)
    } finally {
      vi.useRealTimers()
      await fixture.runtime.prepareToQuit?.()
      fixture.runtime.dispose?.()
    }
  })

  it('goes on after the same customer renews the sign-in or a switch falls through', async () => {
    const fixture = await createFixture()
    const { service } = fixture.runtime
    await service.tryTask({ clientRequestId: number, taskId: null, draft })
    await until(() => expect(fixture.chats.turns).toHaveLength(1))
    fixture.renew({ ...alice, sessionRevision: 4 })
    expect(fixture.runtime.activeWork?.()).toEqual([{ label: '自动任务', count: 1, mayCost: true }])
    const { runs } = await fixture.tasks()
    expect(await service.stopRun({ runId: runs[0].runId })).toMatchObject({ ok: true })
    expect(fixture.chats.turns[0].settled).toBe('stopped')
    await fixture.runtime.quiesce?.()
    expect((await service.getOverview()).ok).toBe(false)
    fixture.runtime.transitionSettled?.()
    await until(async () => expect((await service.getOverview()).ok).toBe(true))
  })

  it.each([
    ['expiry', 'xm'], ['switch after completion', 'xm'], ['switch while running', 'xm'], ['switch while running', 'api'],
  ] as const)('keeps the hosted receipt on %s (%s)', async (action, siteId) => {
    const owner = { ...alice, siteId }
    const running = action === 'switch while running'
    let lease: UiAccountLease | null = owner
    const root = createDirectory()
    let closing = false
    let sent = 0
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    function domain(folder: string) {
      return createChatDomain({
        currentLease: () => lease,
        store: createNativeChatIndexStore(path.join(root, folder)),
        chooseFolder: async () => null,
        listAccountModels: async () => ['fake-model-standard'],
        defaultProjectPath: () => path.join(root, 'workspace'),
        createRuntime({ providerId, conversationId }) {
          const adapter = createFakeNativeChatAdapter({
            providerId: providerId === 'dsh' ? 'deepseek' : providerId,
            onSendMessage() {
              sent += 1
              if (running && sent === 1) return { deltas: [], delayMs: 15_000 }
              return { deltas: ['日报完成'], completionText: '日报完成' }
            },
          })
          const close = adapter.close
          adapter.close = async (options) => {
            if (conversationId && sent) {
              closing = true
              await hold
            }
            return close(options)
          }
          return { adapter, beginTurn: async () => {}, endTurn: () => {}, hasForwarded: () => true, getSensitiveValues: () => [] }
        },
      })
    }
    const home = domain('home')
    const chats = connectHostedChats({ currentLease: () => lease, home, hidden: domain('hidden') })
    const fixture = await createFixture({ hostedChats: () => chats }, root, owner)
    const { service } = fixture.runtime
    async function switchTo(next: UiAccountLease) {
      // 账号服务先换代次。和主窗口一样，等各领域都停下才能叫对话收尾。
      if (!lease) throw new Error('expected an active account')
      lease = { ...lease, sessionRevision: next.sessionRevision }
      await fixture.switchTo(next, async () => {
        const stopped = Promise.all([home.quiesce(), chats.quiesce()])
        release()
        await stopped
        lease = next
        await chats.accountSwitched(home.accountSwitched())
      })
    }
    try {
      const trial = await service.tryTask({ clientRequestId: number, taskId: null, draft })
      if (!trial.ok) throw new Error(trial.error.customerMessage)
      if (running) {
        // 概览把发送中也显示成运行中，等真正接下这一轮再换人。
        const store = createAutomationStore({ userDataPath: root, storage: safeStorage })
        await until(async () => expect((await store.read(ownerOfLease(owner))).runs[0].status).toBe('running'))
      } else await until(() => expect(closing).toBe(true))
      if (action === 'expiry') {
        lease = null
        fixture.expire()
        const stopped = Promise.all([home.quiesce(), chats.quiesce()])
        release()
        await stopped
        lease = { ...owner, sessionRevision: 2 }
        await chats.accountSwitched(home.accountSwitched())
        await fixture.switchTo(lease)
      } else {
        await switchTo({ ...bob, siteId })
        await until(async () => expect((await fixture.tasks()).runs).toEqual([]))
        await switchTo({ ...owner, sessionRevision: 3 })
        await until(async () => expect((await fixture.tasks()).runs).toHaveLength(1))
        expect(fixture.notices).toEqual([])
        expect(sent).toBe(1)
      }
      if (running) {
        expect((await fixture.tasks()).runs[0]).toMatchObject({
          runId: trial.data.runId, status: 'stopped', resume: 'continue', requestCount: 1,
        })
        const request = { runId: trial.data.runId, clientRequestId: 'continue' }
        expect(await service.continueRun(request)).toMatchObject({ ok: true })
        expect(await service.continueRun(request)).toMatchObject({ ok: true })
        await until(async () => expect((await fixture.tasks()).runs[0]).toMatchObject({
          status: 'completed', summary: '日报完成', resume: null, requestCount: 2,
        }))
        expect(sent).toBe(2)
        return
      }
      await until(async () => expect((await fixture.tasks()).runs).toHaveLength(1))
      expect(await fixture.tasks()).toMatchObject({
        runs: [{ status: 'completed', summary: '日报完成', resume: null, requestCount: 1 }],
      })
      expect(await service.continueRun({ runId: trial.data.runId, clientRequestId: 'again' }))
        .toMatchObject({ ok: false, error: { code: 'NOT_RESUMABLE' } })
      expect(sent).toBe(1)
    } finally {
      release()
      await fixture.runtime.prepareToQuit?.()
      fixture.runtime.dispose?.()
      await chats.dispose()
      await home.dispose()
    }
  })

  it('stops the scheduler on expiry alone and runs only the next slot after signing back in', async () => {
    const fixture = await createFixture()
    const { runtime, chats, notices } = fixture
    const open = vi.spyOn(chats.port, 'open')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: new Date(2026, 11, 26, 8) })
    try {
      expect(await runtime.service.createTask({ draft })).toMatchObject({ ok: true })
      fixture.expire()
      fixture.expire()
      runtime.online?.()
      runtime.resumed?.()
      await vi.advanceTimersByTimeAsync(26 * 3_600_000)
      expect(open).not.toHaveBeenCalled()
      expect(await runtime.service.getOverview()).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
      expect(vi.getTimerCount()).toBe(0)

      const renewed = { ...alice, sessionRevision: 3 }
      await fixture.switchTo(renewed)
      await until(async () => expect((await runtime.service.getOverview()).ok).toBe(true))
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await fixture.tasks()).toMatchObject({ tasks: [{ title: draft.title, enabled: true }], runs: [] })
      expect(notices).toEqual([])
      expect(open).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(23 * 3_600_000 + 4 * 60_000)
      await until(() => expect(chats.turns).toHaveLength(1))
      expect(chats.turns[0].input.lease).toEqual(renewed)
      expect(open).toHaveBeenCalledOnce()
    } finally {
      await runtime.prepareToQuit?.()
      vi.useRealTimers()
    }
  })

  it.each([
    ['xm-account', 'xm'], ['api-account', 'api'], ['api-account', 'xm'],
  ] as const)('scopes a rejected %s startup to its own site on %s sign-in', async (realmId, siteId) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: new Date(2026, 11, 26, 7) })
    const signedIn = { ...alice, siteId }
    const fixture = await createFixture({}, createDirectory(), signedIn)
    try {
      expect(await fixture.runtime.service.createTask({ draft })).toMatchObject({ ok: true })
      await fixture.runtime.prepareToQuit?.()
      fixture.runtime.dispose?.()
      vi.setSystemTime(new Date(2026, 11, 26, 7, 15))
      const vault = createSessionRealmAccountVault()
      await vault.activate({
        version: 2, realmId, userId: '1', username: 'owner', origin: accountRealms[realmId].origin,
        credential: realmId === 'xm-account' ? { kind: 'new-api', cookies: ['session=test'] }
          : { kind: 'sub2api', accessToken: 'test-access', refreshToken: 'test-refresh', expiresAt: null },
      })
      const realmAccounts = createRealmAccountService({
        vault, quiesce: async () => {},
        createClient: () => ({ client: unused, restore: async () => false, getSavedAccount: () => null }),
      })
      expect(await realmAccounts.restoreActive()).toBe(false)
      const hostOptions = { ...fixture.environment.hostOptions, realmAccounts }
      vi.setSystemTime(new Date(2026, 11, 26, 10))
      const reopened = await createFixture({ hostOptions }, fixture.userDataDirectory, signedIn)
      try {
        await vi.advanceTimersByTimeAsync(60_000)
        if (realmId === 'api-account' && siteId === 'xm') {
          // 同一编号的星芒账号这次只是关机，正常补跑。
          await until(() => expect(reopened.chats.turns).toHaveLength(1))
        } else {
          const store = createAutomationStore({ userDataPath: fixture.userDataDirectory, storage: safeStorage })
          const saved = await store.read({ realmId, userId: '1' })
          expect(saved.tasks[0].after).toBe('2026-12-26 10:00')
          expect(saved.runs).toHaveLength(0)
          await vi.advanceTimersByTimeAsync(23 * 3_600_000 + 3 * 60_000)
          await until(() => expect(reopened.chats.turns).toHaveLength(1))
          expect((await reopened.tasks()).runs).toMatchObject([{ trigger: 'schedule' }])
        }
      } finally {
        await reopened.runtime.prepareToQuit?.()
        reopened.runtime.dispose?.()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('remembers an expired schedule across a restart without replaying a missed turn', async () => {
    const fixture = await createFixture()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: new Date(2026, 11, 26, 8) })
    try {
      await fixture.runtime.service.createTask({ draft })
      fixture.expire()
      await fixture.runtime.prepareToQuit?.()
      fixture.runtime.dispose?.()
      vi.setSystemTime(new Date(2026, 11, 26, 10))
      const reopened = await createFixture({}, fixture.userDataDirectory)
      const open = vi.spyOn(reopened.chats.port, 'open')
      await vi.advanceTimersByTimeAsync(60_000)
      await reopened.runtime.prepareToQuit?.()
      expect(open).not.toHaveBeenCalled()
      expect(reopened.chats.turns).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('runs once at the next time after a wrong password, with the sign-in of now', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: new Date(2026, 11, 26, 8, 0) })
    try {
      let lease: UiAccountLease = alice
      const chats = createFakeHostedChatPort({ origin: 'automation', lease })
      let runtime!: ReturnType<typeof createAutomationsRuntime>
      const host = createUiDomainsHost({
        ...createHostParts({
          accountWork: createAccountWorkGate({ assertReady: () => undefined, revision: () => lease.sessionRevision }),
          readAccountLease: () => lease,
          hostedChats: () => hosted(chats),
        }),
        urlPolicy: { rendererRoot: '/repo/dist-panels' },
        definitions: { automations: automationsDomain },
        factories: {
          automations(environment) {
            runtime = createAutomationsRuntime(environment)
            return runtime
          },
        },
      })
      const { service } = runtime
      await until(async () => expect((await service.getOverview()).ok).toBe(true))
      expect(await service.createTask({ draft })).toMatchObject({ ok: true })
      // 真的账号服务一开始换就把代次加一，密码输错也算。没换成时只叫这两下，不报换了人。
      lease = { ...alice, sessionRevision: 2 }
      chats.changeLease(lease)
      host.beginQuiesce()
      await host.quiesced()
      expect((await service.getOverview()).ok).toBe(false)
      host.onTransitionSettled()
      await until(async () => expect(await service.getOverview()).toMatchObject({ ok: true, data: { tasks: [{ title: '日报' }], runs: [] } }))
      expect(chats.turns).toHaveLength(0)

      // 每个任务会往后错开几分钟，不全挤在整点。
      await vi.advanceTimersByTimeAsync(3_600_000 + 4 * 60_000)
      await until(() => expect(chats.turns).toHaveLength(1))
      expect(chats.turns[0].input.lease).toEqual(lease)
      chats.turns[0].complete('做好了')
      await until(async () => expect(await service.getOverview()).toMatchObject({ data: { runs: [{ status: 'completed' }] } }))
      await vi.advanceTimersByTimeAsync(12 * 3_600_000)
      expect(chats.turns).toHaveLength(1)
      await host.prepareToQuit()
      host.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends nothing before the entrance to the conversations is there, and shows only the settings this computer has', async () => {
    const without = await createFixture({ hostedChats: () => null })
    expect(await without.tasks()).toMatchObject({ aiOptions: [], launchAtLogin: null })
    expect(await without.runtime.service.setLaunchAtLogin({ enabled: true })).toMatchObject({ ok: false, error: { code: 'OPERATION_FAILED' } })
    await without.runtime.service.tryTask({ clientRequestId: number, taskId: null, draft })
    await until(async () => expect((await without.tasks()).runs).toMatchObject([{ status: 'failed', failureReason: 'ai-unavailable', requestCount: 0 }]))

    let enabled = false
    const withIt = await createFixture({ readLaunchAtLogin: async () => enabled, writeLaunchAtLogin: async (next) => { enabled = next } })
    expect(await withIt.runtime.service.setLaunchAtLogin({ enabled: true })).toMatchObject({ ok: true })
    expect((await withIt.tasks()).launchAtLogin).toBe(true)
  })

  it('waits its turn behind the other features that send without anyone watching', async () => {
    const fixture = await createFixture()
    const { limiter } = resolveUnattendedParts(fixture.environment)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'], now: new Date(2026, 11, 26, 8, 0) })
    try {
      await fixture.runtime.service.createTask({ draft })
      await vi.advanceTimersByTimeAsync(3_600_000)
      // 任务最晚会往后错开 4 分钟，这 5 份把头 5 分钟都占满。
      const others = Array.from({ length: 5 }, () => limiter.acquire({ units: 12 }))
      const acquire = vi.spyOn(limiter, 'acquire')
      await vi.advanceTimersByTimeAsync(4 * 60_000 + 30_000)
      await Promise.all(others)
      await until(() => expect(acquire).toHaveBeenCalledOnce())
      expect(fixture.chats.turns).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(60_000)
      await until(() => expect(fixture.chats.turns).toHaveLength(1))
      await fixture.runtime.prepareToQuit?.()
    } finally {
      vi.useRealTimers()
    }
  })

  it('makes up a slot slept through half a minute after waking up, when the network is back', async () => {
    const fixture = await createFixture()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: new Date(2026, 11, 26, 8, 0) })
    try {
      await fixture.runtime.service.createTask({ draft })
      await vi.advanceTimersByTimeAsync(1_000)
      vi.setSystemTime(new Date(2026, 11, 26, 10, 0))
      fixture.runtime.resumed?.()
      await vi.advanceTimersByTimeAsync(29_000)
      expect(fixture.chats.turns).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1_000)
      await until(() => expect(fixture.chats.turns).toHaveLength(1))
      await fixture.runtime.prepareToQuit?.()
    } finally {
      vi.useRealTimers()
    }
  })

  it('never brings a task back to life that was turned off or deleted, even if the file breaks right afterwards', async () => {
    for (const action of ['turned off', 'deleted'] as const) {
      const fixture = await createFixture()
      const { service } = fixture.runtime
      const kept = await service.createTask({ draft: { ...draft, title: '留着的' } })
      const created = await service.createTask({ draft })
      if (!kept.ok || !created.ok) throw new Error('not created')
      const { taskId } = created.data
      expect(await (action === 'deleted' ? service.removeTask({ taskId }) : service.setEnabled({ taskId, enabled: false }))).toMatchObject({ ok: true })
      await fixture.runtime.prepareToQuit?.()
      const [file] = await fs.promises.readdir(fixture.userDataDirectory, { recursive: true })
        .then((names) => names.filter((name) => path.basename(name) === 'state.dat'))
      fs.writeFileSync(path.join(fixture.userDataDirectory, file), 'broken')

      const reopened = await createFixture({}, fixture.userDataDirectory)
      const overview = await reopened.tasks()
      expect(overview.restored).toBe(true)
      expect(overview.tasks.map(({ title, enabled }) => [title, enabled])).toEqual(
        action === 'deleted' ? [['留着的', true]] : [['留着的', true], ['日报', false]],
      )
      await reopened.runtime.prepareToQuit?.()
    }
  })

  it('leaves every file as it is while a newer version owns the tasks, whatever the customer does', async () => {
    const fixture = await createFixture()
    await fixture.runtime.service.createTask({ draft })
    await fixture.runtime.prepareToQuit?.()
    const folder = path.join(fixture.userDataDirectory, 'automations', 'v1', 'xm-account', 'user-1')
    const readFolder = () => fs.readdirSync(folder).sort().map((name) => [name, fs.readFileSync(path.join(folder, name), 'utf8')])
    const file = path.join(folder, 'state.dat')
    const ours = fs.readFileSync(file, 'utf8')
    const saved = JSON.parse(safeStorage.decryptString(Buffer.from(ours, 'base64')))
    fs.writeFileSync(file, safeStorage.encryptString(JSON.stringify({ ...saved, version: 2, tasks: { list: saved.tasks } })).toString('base64'))
    const before = readFolder()

    const { runtime } = createRuntime(fixture.userDataDirectory)
    const { service } = runtime
    await until(async () => expect(await service.getOverview()).toMatchObject({ ok: false, error: { code: 'STORAGE_NEWER' } }))
    for (const reply of [
      await service.startOver(), await service.createTask({ draft }), await service.tryTask({ clientRequestId: number, taskId: null, draft }),
    ]) expect(reply).toMatchObject({ ok: false, error: { code: 'STORAGE_NEWER', customerMessage: expect.stringContaining('请更新星芒 AI') } })
    await runtime.prepareToQuit?.()
    expect(readFolder()).toEqual(before)

    // 换上读得懂它的版本，什么都还在。
    fs.writeFileSync(file, ours)
    const updated = await createFixture({}, fixture.userDataDirectory)
    expect(await updated.tasks()).toMatchObject({ tasks: [{ title: '日报', content: '做日报' }] })
    expect((await updated.tasks()).restored).toBeUndefined()
  })

  it('leaves no timer behind after quitting', async () => {
    const fixture = await createFixture()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await fixture.runtime.service.createTask({ draft })
      fixture.runtime.resumed?.()
      expect(vi.getTimerCount()).toBeGreaterThan(0)
      await fixture.runtime.prepareToQuit?.()
      fixture.runtime.dispose?.()
      fixture.runtime.transitionSettled?.()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

/** 点了「重启并安装」，新版本没装上，星芒还开着。 */
describe('automations after a quit that was called off', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  function updateHost(currentVersion = '1.0.0', step: 'installing' | 'ready' | 'countdown' = 'installing'): Partial<UiDomainEnvironment> {
    return {
      launch: { currentVersion, hadPriorRun: true, installedRelease: { justUpdated: false, previousVersion: null, notes: null } },
      hostOptions: {
        updaterService: { getState: () => ({
          currentVersion, phase: 'downloaded', installHandoffLocked: step !== 'ready',
          launchInstallNotice: step === 'countdown' ? { installAt: Date.now() + 10_000 } : null,
        }) },
      } as UiDomainEnvironment['hostOptions'],
    }
  }

  it('marks a pending approval when the customer chooses to install on exit before the installer locks', async () => {
    const first = await createFixture(updateHost('1.0.0', 'ready'))
    await first.runtime.service.tryTask({ taskId: null, draft, clientRequestId: number })
    await until(() => expect(first.chats.turns).toHaveLength(1))
    void first.chats.turns[0].askApproval()
    await until(async () => expect((await first.tasks()).runs[0].status).toBe('awaiting-confirmation'))
    await first.runtime.prepareToQuit?.({ reason: 'install-update' })
    first.runtime.dispose?.()
    const next = await createFixture(updateHost('1.0.0', 'ready'), first.userDataDirectory)
    expect((await next.tasks()).runs).toMatchObject([
      { status: 'stopped', updateInterrupted: true, resume: 'continue', pendingRequestId: null, requestCount: 1 },
    ])
    expect(next.chats.turns).toHaveLength(0)
    await next.runtime.prepareToQuit?.()
  })

  it('includes a scheduled task that came due while the quit prompt was open', async () => {
    const first = await openAt(8, 59, updateHost('1.0.0', 'ready'))
    await first.runtime.service.createTask({ draft })
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    await until(async () => expect((await first.tasks()).runs[0]).toMatchObject({ trigger: 'schedule', status: 'running' }))
    await first.runtime.prepareToQuit?.({ reason: 'install-update' })
    first.runtime.dispose?.()
    const next = await createFixture(updateHost('1.0.0', 'ready'), first.userDataDirectory)
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect((await next.tasks()).runs).toMatchObject([{ status: 'stopped', updateInterrupted: true, resume: 'continue' }])
    expect(next.chats.turns).toHaveLength(0)
    await next.runtime.prepareToQuit?.()
  })

  it('does not label a later ordinary quit while the Mac updater keeps its lock for a retry', async () => {
    const first = await createFixture({ ...updateHost(), platform: 'darwin' })
    const { service } = first.runtime
    await service.tryTask({ taskId: null, draft, clientRequestId: number })
    await until(async () => expect((await first.tasks()).runs[0].status).toBe('running'))
    await first.runtime.prepareToQuit?.({ reason: 'install-update' })
    await first.runtime.quitAborted?.()
    await until(async () => expect((await first.tasks()).runs[0].updateInterrupted).toBe(true))
    await service.tryTask({ taskId: null, draft, clientRequestId: 'second' })
    await until(async () => expect((await first.tasks()).runs[0].status).toBe('running'))
    await first.runtime.prepareToQuit?.({ reason: 'quit' })
    first.runtime.dispose?.()
    const next = await createFixture(updateHost('1.0.0', 'ready'), first.userDataDirectory)
    const [ordinary, install] = (await next.tasks()).runs
    expect(ordinary.status).toBe('stopped')
    expect(ordinary).not.toHaveProperty('updateInterrupted')
    expect(install.updateInterrupted).toBe(true)
    expect(next.chats.turns).toHaveLength(0)
    await next.runtime.prepareToQuit?.()
  })

  it.each(['ACCOUNT_SWITCHED', 'UNAUTHENTICATED', 'CONVERSATION_NOT_FOUND'] as const)(
    'keeps an interrupted approval view-only when stop returns %s', async (code) => {
      const { runtime, chats, tasks } = await createFixture(updateHost())
      await runtime.service.tryTask({ taskId: null, draft, clientRequestId: number })
      await until(() => expect(chats.turns).toHaveLength(1))
      void chats.turns[0].askApproval()
      await until(async () => expect((await tasks()).runs[0].status).toBe('awaiting-confirmation'))
      vi.spyOn(chats.port, 'stop').mockResolvedValue({ ok: false, error: failure(code) })
      await runtime.prepareToQuit?.({ reason: 'install-update' })
      await runtime.quitAborted?.()
      await until(async () => expect((await runtime.service.getOverview()).ok).toBe(true))
      const [run] = (await tasks()).runs
      expect(run).toMatchObject({ status: 'unconfirmed', resume: null, pendingRequestId: null })
      expect(run).not.toHaveProperty('updateInterrupted')
      expect(await runtime.service.continueRun({ clientRequestId: 'resume', runId: run.runId }))
        .toMatchObject({ ok: false, error: { code: 'NOT_RESUMABLE' } })
      expect(chats.turns).toHaveLength(1)
      await runtime.prepareToQuit?.()
    },
  )

  it('marks only the runs actually stopped for a cancelled install, and continues once on request', async () => {
    const { runtime, tasks, chats } = await openAt(8, 0, updateHost())
    const { service } = runtime
    const task = await service.createTask({ draft })
    if (!task.ok) throw new Error(task.error.customerMessage)
    await service.tryTask({ taskId: null, draft, clientRequestId: number })
    await until(() => expect(chats.turns).toHaveLength(1))
    // 同一文件夹里第二条还在排队。两条都要等客户点头，排队的不能算已经发过。
    await service.tryTask({ taskId: task.data.taskId, draft, clientRequestId: '00000000-0000-4000-8000-000000000002' })
    await Promise.all([runtime.prepareToQuit?.({ reason: 'install-update' }), runtime.prepareToQuit?.({ reason: 'install-update' })])
    expect((await service.getOverview()).ok).toBe(false)
    expect(chats.turns).toHaveLength(1)
    await runtime.quitAborted?.()
    await until(async () => expect((await service.getOverview()).ok).toBe(true))
    const [queued, running] = (await tasks()).runs
    expect(queued).toMatchObject({ status: 'stopped', updateInterrupted: true, requestCount: 0, summary: '' })
    expect(running).toMatchObject({ status: 'stopped', updateInterrupted: true, resume: 'continue', requestCount: 1, summary: '' })
    await vi.advanceTimersByTimeAsync(30 * 60_000)
    expect(chats.turns).toHaveLength(1)
    const go = { runId: running.runId, clientRequestId: '00000000-0000-4000-8000-000000000003' }
    const replies = await Promise.all([service.continueRun(go), service.continueRun(go)])
    expect(replies.map(({ ok }) => ok)).toEqual([true, true])
    await until(() => expect(chats.turns).toHaveLength(2))
    expect(chats.turns.map(({ input }) => input.text)).toEqual([draft.content, '继续'])
    expect((await tasks()).runs[1]).not.toHaveProperty('updateInterrupted')
    chats.turns[1].complete('完成')
    await until(async () => expect((await tasks()).runs[1].status).toBe('completed'))
    // 没点继续的那次试运行不补发。另一个原本没到点的计划仍按时执行。
    await vi.advanceTimersByTimeAsync(35 * 60_000)
    await until(() => expect(chats.turns).toHaveLength(3))
    expect((await tasks()).runs).toMatchObject([
      { trigger: 'schedule', taskId: task.data.taskId, requestCount: 1 },
      { runId: queued.runId, status: 'stopped', requestCount: 0 },
      { runId: running.runId, status: 'completed', requestCount: 2 },
    ])
    await runtime.prepareToQuit?.()
  })

  it.each([
    ['failed install', 'installing', '1.0.0', true],
    ['successful install', 'installing', '1.0.1', false],
    ['normal exit with a download ready', 'ready', '1.0.0', false],
    ['normal exit during the countdown', 'countdown', '1.0.0', false],
  ] as const)('remembers the right stop reason after a %s without resending', async (_name, step, nextVersion, interrupted) => {
    const first = await createFixture(updateHost('1.0.0', step))
    await first.runtime.service.tryTask({ taskId: null, draft, clientRequestId: number })
    await until(() => expect(first.chats.turns).toHaveLength(1))
    await first.runtime.prepareToQuit?.({ reason: step === 'installing' ? 'install-update' : 'quit' })
    first.runtime.dispose?.()
    const next = await createFixture(updateHost(nextVersion, 'ready'), first.userDataDirectory)
    const [run] = (await next.tasks()).runs
    expect(run).toMatchObject({ status: 'stopped', requestCount: 1, resume: 'continue' })
    if (interrupted) expect(run).toMatchObject({ updateInterrupted: true })
    else expect(run).not.toHaveProperty('updateInterrupted')
    expect(next.chats.turns).toHaveLength(0)
    await next.runtime.prepareToQuit?.()
  })

  it.each(['running', 'awaiting-confirmation'])('keeps an uncertain stop view-only after an update while %s', async (status) => {
    const { runtime, tasks, chats } = await createFixture(updateHost())
    await runtime.service.tryTask({ clientRequestId: number, taskId: null, draft })
    await until(() => expect(chats.turns).toHaveLength(1))
    if (status === 'awaiting-confirmation') void chats.turns[0].askApproval()
    await until(async () => expect((await tasks()).runs[0].status).toBe(status))
    chats.loseTool()
    await runtime.prepareToQuit?.({ reason: 'install-update' })
    await runtime.quitAborted?.()
    await until(async () => expect((await runtime.service.getOverview()).ok).toBe(true))
    const [run] = (await tasks()).runs
    expect(run).toMatchObject({ status: 'unconfirmed', resume: null, pendingRequestId: null })
    expect(run).not.toHaveProperty('updateInterrupted')
    expect(await runtime.service.continueRun({ clientRequestId: '00000000-0000-4000-8000-000000000004', runId: run.runId }))
      .toMatchObject({ ok: false, error: { code: 'NOT_RESUMABLE' } })
    expect(chats.turns).toHaveLength(1)
    await runtime.prepareToQuit?.()
  })

  async function openAt(hour: number, minute = 0, extras: Partial<UiDomainEnvironment> = {}) {
    const fixture = await createFixture(extras)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: new Date(2026, 11, 26, hour, minute) })
    return { ...fixture, timers: traceTimers() }
  }

  it('runs on time again, sent nothing in between, and makes up once what came due in between', async () => {
    const { runtime, chats, knock, timers } = await openAt(8)
    const { service } = runtime
    const events: AutomationDomainEvent[] = []
    service.subscribe((event) => events.push(event))
    await service.createTask({ draft })
    await runtime.prepareToQuit?.()
    await knock()
    expect(chats.turns).toHaveLength(0)
    expect(timers()).toEqual([])
    events.length = 0
    await runtime.quitAborted?.()
    await until(async () => expect(await service.getOverview()).toMatchObject({ ok: true, data: { tasks: [{ title: '日报' }], runs: [] } }))
    // 页面不用重新打开也会跟上。
    await until(() => expect(events.at(-1)?.overview.tasks).toMatchObject([{ title: '日报' }]))
    await vi.advanceTimersByTimeAsync(3_600_000 + 4 * 60_000)
    await until(() => expect(chats.turns).toHaveLength(1))
    chats.turns[0].complete('做好了')
    await until(() => expect(events.at(-1)?.overview.runs).toMatchObject([{ status: 'completed' }]))

    vi.setSystemTime(new Date(2026, 11, 27, 8, 59))
    await runtime.prepareToQuit?.()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    await knock()
    expect(chats.turns).toHaveLength(1)
    await runtime.quitAborted?.()
    // 从盘上读回来才排得上补做的那次。没读完就把钟拨过去，那一分钟就白拨了。
    await until(async () => expect((await service.getOverview()).ok).toBe(true))
    await vi.advanceTimersByTimeAsync(60_000)
    await until(() => expect(chats.turns).toHaveLength(2))
    chats.turns[1].complete('补上了')
    await vi.advanceTimersByTimeAsync(12 * 3_600_000)
    expect(chats.turns).toHaveLength(2)
    await runtime.prepareToQuit?.()
  })

  it('remembers expiry while suspended if quitting is called off', async () => {
    const fixture = await openAt(8)
    const { runtime, chats } = fixture
    try {
      await runtime.service.createTask({ draft })
      await runtime.prepareToQuit?.()
      fixture.expire()
      await vi.advanceTimersByTimeAsync(2 * 3_600_000)
      runtime.quitAborted?.()
      await fixture.switchTo({ ...alice, sessionRevision: 3 })
      await until(async () => expect((await runtime.service.getOverview()).ok).toBe(true))
      const store = createAutomationStore({ userDataPath: fixture.userDataDirectory, storage: safeStorage })
      const saved = await store.read({ realmId: 'xm-account', userId: '1' })
      expect(saved.tasks[0].after).toBe('2026-12-26 10:00')
      await vi.advanceTimersByTimeAsync(60_000)
      await runtime.prepareToQuit?.()
      expect(chats.turns).toHaveLength(0)
    } finally {
      runtime.dispose?.()
    }
  })

  it('leaves the run it stopped to the customer', async () => {
    const { runtime, chats, tasks } = await openAt(8)
    const { service } = runtime
    await service.createTask({ draft: { ...draft, schedule: { frequency: 'daily', time: '20:00' } } })
    await service.tryTask({ clientRequestId: number, taskId: null, draft })
    await until(() => expect(chats.turns).toHaveLength(1))
    await Promise.all([runtime.prepareToQuit?.(), runtime.prepareToQuit?.()])
    expect(chats.turns[0].settled).toBe('stopped')
    await runtime.quitAborted?.()
    await until(async () => expect(await service.getOverview()).toMatchObject({ ok: true, data: { runs: [{ status: 'stopped', failureReason: 'app-restarted', resume: 'continue' }] } }))
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(chats.turns).toHaveLength(1)
    const { runs } = await tasks()
    expect(await service.continueRun({ clientRequestId: '00000000-0000-4000-8000-000000000002', runId: runs[0].runId })).toMatchObject({ ok: true })
    await until(() => expect(chats.turns).toHaveLength(2))
    await runtime.prepareToQuit?.()
  })

  it('goes on only for whoever is signed in by then', async () => {
    const { runtime, chats, switchTo, timers } = await openAt(8)
    const { service } = runtime
    await service.createTask({ draft })
    await runtime.prepareToQuit?.()
    await switchTo(null)
    await runtime.quitAborted?.()
    await vi.advanceTimersByTimeAsync(2 * 3_600_000)
    expect(await service.getOverview()).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    expect(chats.turns).toHaveLength(0)
    expect(timers()).toEqual([])

    await runtime.prepareToQuit?.()
    await switchTo(bob)
    expect((await service.getOverview()).ok).toBe(false)
    await runtime.quitAborted?.()
    await until(async () => expect(await service.getOverview()).toMatchObject({ ok: true, data: { tasks: [] } }))
    await runtime.prepareToQuit?.()
  })

  it('stops for good when the customer really quits afterwards', async () => {
    const { runtime, chats, knock, timers } = await openAt(8)
    const listening = countListeners(chats)
    const onEvent = vi.fn()
    runtime.service.subscribe(onEvent)
    await runtime.service.createTask({ draft })
    await runtime.prepareToQuit?.()
    await runtime.quitAborted?.()
    await until(async () => expect((await runtime.service.getOverview()).ok).toBe(true))
    expect(timers()).not.toEqual([])
    expect(listening()).toBe(1)

    await runtime.prepareToQuit?.()
    runtime.dispose?.()
    onEvent.mockClear()
    await knock()
    await runtime.quitAborted?.()
    await vi.advanceTimersByTimeAsync(2 * 3_600_000)
    expect((await runtime.service.getOverview()).ok).toBe(false)
    expect(timers()).toEqual([])
    expect(listening()).toBe(0)
    expect(onEvent).not.toHaveBeenCalled()
    expect(chats.turns).toHaveLength(0)
  })
})
