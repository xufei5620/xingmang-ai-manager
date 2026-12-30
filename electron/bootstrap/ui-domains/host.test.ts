import type { IpcMainInvokeEvent } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAccountWorkGate } from '../../account-work-gate'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import { platformSystemService } from '../../platform/system-service-bridge'
import { uiDomainListChannel } from '../../ui-bridge/domains/define'
import { exampleDomain, exampleLease, type ExampleItem } from '../../ui-bridge/domains/example.test-support'
import type { UiBridgeMainWindow, UiBridgeTargetFrame } from '../../ui-bridge/registrar'
import { createExampleRuntime, type ExampleOwner, type ExampleStore } from './example.test-support'
import { createUiDomainsHost, type UiDomainsHost } from './host'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

vi.mock('../../platform/system-service-bridge', () => ({ platformSystemService: vi.fn(() => null) }))
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() }, shell: {} }))

const listChannel = 'xingmang-ui:example.listItems'
const addChannel = 'xingmang-ui:example.addItem'
const helpChannel = 'xingmang-ui:example.getHelpText'
const eventChannel = 'xingmang-ui:example.event'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function createFixture(overrides: {
  store?: Partial<ExampleStore>
  extra?: (runtime: UiDomainRuntime<object>, environment: UiDomainEnvironment) => UiDomainRuntime<object>
  factories?: Parameters<typeof createUiDomainsHost>[0]['factories']
  extraFactories?: Parameters<typeof createUiDomainsHost>[0]['factories']
  definitions?: Parameters<typeof createUiDomainsHost>[0]['definitions']
  accountSessionReady?: Promise<void>
  resolveConversationWorkspace?: UiDomainEnvironment['resolveConversationWorkspace']
  window?: { isVisible(): boolean; isMinimized(): boolean; isFocused(): boolean }
} = {}) {
  let lease: UiAccountLease | null = exampleLease()
  let switching = false
  const written: Array<ExampleOwner & { title: string }> = []
  const store: ExampleStore = {
    read: async (owner) => written.filter((item) => item.siteId === owner.siteId && item.userId === owner.userId).map(({ title }) => ({ id: title, title })),
    async add({ siteId, userId }, title) {
      written.push({ siteId, userId, title })
      return { id: title, title }
    },
    ...overrides.store,
  }
  const frame: UiBridgeTargetFrame = { url: 'http://127.0.0.1:5173/index.html', detached: false, isDestroyed: () => false, send: vi.fn() }
  const mainWindow: UiBridgeMainWindow = {
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, getURL: () => frame.url, mainFrame: frame },
    ...overrides.window,
  }
  const notifyCustomer = vi.fn<UiDomainEnvironment['notifyCustomer']>(() => 'requested')
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>()
  const runtimeLog = { log: vi.fn(), exception: vi.fn() }
  const accountWork = createAccountWorkGate({
    assertReady() { if (switching) throw new Error('账号正在切换，请稍后重试') },
    revision: () => lease?.sessionRevision ?? 0,
  })
  let environment!: UiDomainEnvironment
  const host: UiDomainsHost = createUiDomainsHost({
    userDataDirectory: '/data',
    platform: 'linux',
    runtimeLog,
    accountWork,
    accountSessionReady: overrides.accountSessionReady ?? Promise.resolve(),
    readAccountLease: () => lease,
    mainWindow: () => mainWindow as never,
    showMainWindow: vi.fn(),
    systemService: {} as never,
      nativeChat: null,
      resolveConversationWorkspace: overrides.resolveConversationWorkspace,
      whenChatReady: async () => undefined,
      hostedChats: () => null,
    launch: { currentVersion: '1.0.0', hadPriorRun: false, installedRelease: { justUpdated: false, previousVersion: null, notes: null } },
    accountClient: {} as never,
    hostOptions: {} as never,
    authorizeAccountRequest: vi.fn(),
    billing: {} as never,
    currentBusiness: (() => ({})) as never,
    notify: vi.fn(),
    notifyCustomer,
    sessionFetch: vi.fn(),
    routedRelayFetch: vi.fn(),
    unattendedModel: () => null,
    windowsExecution: { mode: 'same-user' },
    remoteFeatures: { isOff: () => false, assertOn: () => undefined, subscribe: () => () => undefined },
    support: {} as never,
    urlPolicy: { rendererRoot: '/repo/dist-panels', devServerUrl: 'http://127.0.0.1:5173/' },
    ipcMain: { handle: (channel, handler) => { handlers.set(channel, handler) }, removeHandler: (channel) => { handlers.delete(channel) } },
    definitions: overrides.definitions ?? { example: exampleDomain },
    quiesceTimeoutMs: 20,
    factories: overrides.factories ?? {
      example: (given) => {
        environment = given
        const runtime = createExampleRuntime(given, store)
        return overrides.extra?.(runtime, given) ?? runtime
      },
      ...overrides.extraFactories,
    },
  })
  const sender = { ...mainWindow.webContents }
  const trusted = { sender: mainWindow.webContents, senderFrame: frame } as unknown as IpcMainInvokeEvent
  const foreign = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent
  return {
    host,
    handlers,
    frame,
    written,
    runtimeLog,
    notifyCustomer,
    foreign,
    environment: () => environment,
    call: async (channel: string, ...args: unknown[]) => handlers.get(channel)!(trusted, ...args),
    beginSwitch() {
      switching = true
      // 真的账号服务一开始换就把代次加一，密码输错也算（realm-account-service.ts 的 transition）。
      if (lease) lease = { ...lease, sessionRevision: lease.sessionRevision + 1 }
      host.beginQuiesce()
    },
    finishSwitch(next: UiAccountLease | null) {
      lease = next
      switching = false
      host.onAccountChanged()
      host.onTransitionSettled()
    },
    setLease(next: UiAccountLease | null) { lease = next },
  }
}

afterEach(() => { vi.useRealTimers() })

describe('1.0 UI domains host', () => {
  it('serves a domain end to end: list, call, and event', async () => {
    const fixture = createFixture()
    expect(await fixture.call(uiDomainListChannel)).toEqual({ ok: true, data: { ready: ['example'], failed: [] } })
    expect(await fixture.call(addChannel, 1, { title: '甲' })).toEqual({ ok: true, data: { id: '甲', title: '甲' } })
    expect(await fixture.call(listChannel, 1)).toEqual({ ok: true, data: [{ id: '甲', title: '甲' }] })
    fixture.host.onOnline()
    await vi.waitFor(() => expect(fixture.frame.send).toHaveBeenCalledExactlyOnceWith(eventChannel, {
      type: 'items-changed', sessionRevision: 1, items: [{ id: '甲', title: '甲' }],
    }))
    fixture.host.dispose()
    expect(fixture.handlers.size).toBe(0)
  })

  it('hands the conversation folder lookup on to the domains', async () => {
    // 漏传时每个领域自己的用例都照样绿，只有真客户端里从对话点「打开原版」才打不开（M88）。
    const resolveConversationWorkspace = vi.fn(async () => '/project/talk')
    let given: UiDomainEnvironment | undefined
    const fixture = createFixture({ resolveConversationWorkspace, extra(runtime, environment) { given = environment; return runtime } })
    expect(await given?.resolveConversationWorkspace?.('talk-1', 'claude')).toBe('/project/talk')
    fixture.host.dispose()
  })

  it('refuses senders other than the main frame of the main window', async () => {
    const fixture = createFixture()
    expect(() => fixture.handlers.get(addChannel)!(fixture.foreign, 1, { title: '甲' })).toThrow('已拒绝')
    expect(() => fixture.handlers.get(uiDomainListChannel)!(fixture.foreign)).toThrow('已拒绝')
    expect(fixture.written).toEqual([])
  })

  it('never lets a write sent from the previous account land in the next one', async () => {
    const fixture = createFixture()
    const switched = { ok: false, error: { code: 'ACCOUNT_SWITCHED', retryable: false } }

    // 切到一半点下去的：还没换成，也不做。
    fixture.beginSwitch()
    expect(await fixture.call(addChannel, 1, { title: '途中' })).toMatchObject(switched)
    // 换好以后旧页面才发出来的：带的是上一次登录的代次。
    fixture.finishSwitch(exampleLease(8, 2))
    expect(await fixture.call(addChannel, 1, { title: '晚到' })).toMatchObject(switched)
    expect(fixture.written).toEqual([])

    expect(await fixture.call(addChannel, 2, { title: '新账号' })).toMatchObject({ ok: true })
    expect(fixture.written).toEqual([{ siteId: 'xm', userId: 8, title: '新账号' }])
  })

  it('checks the sign-in after the restored session is ready, not when the click arrived', async () => {
    const ready = deferred<void>()
    const fixture = createFixture({ accountSessionReady: ready.promise })
    const pending = fixture.call(addChannel, 1, { title: '早点的' })
    fixture.setLease(exampleLease(9, 5))
    ready.resolve()
    expect(await pending).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(fixture.written).toEqual([])
  })

  it('discards a result that comes back after the account changed', async () => {
    const reading = deferred<readonly ExampleItem[]>()
    const fixture = createFixture({ store: { read: () => reading.promise } })
    const pending = fixture.call(listChannel, 1)
    fixture.host.onOnline()
    fixture.beginSwitch()
    await fixture.host.quiesced()
    fixture.setLease(exampleLease(8, 2))
    reading.resolve([{ id: 'old', title: '上一个人的' }])
    expect(await pending).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(fixture.frame.send).not.toHaveBeenCalled()
  })

  it('drops account events that carry another or no sign-in revision', () => {
    let emit!: (event: unknown) => void
    const fixture = createFixture({
      extra: (runtime) => ({ ...runtime, service: { ...runtime.service, subscribe: (listener: typeof emit) => { emit = listener; return () => undefined } } }),
    })
    emit({ type: 'items-changed', sessionRevision: 0, items: [] })
    emit({ type: 'items-changed', sessionRevision: 2, items: [] })
    emit({ type: 'items-changed', items: [] })
    expect(fixture.frame.send).not.toHaveBeenCalled()
    emit({ type: 'items-changed', sessionRevision: 1, items: [] })
    expect(fixture.frame.send).toHaveBeenCalledOnce()
    fixture.setLease(null)
    emit({ type: 'items-changed', sessionRevision: 1, items: [] })
    expect(fixture.frame.send).toHaveBeenCalledOnce()
  })

  it('requires sign-in unless the method opts out', async () => {
    const fixture = createFixture()
    fixture.setLease(null)
    expect(await fixture.call(listChannel, null)).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    expect(await fixture.call(listChannel, 1)).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    expect(await fixture.call(helpChannel, null)).toEqual({ ok: true, data: '示例说明' })
  })

  it.each([
    [], ['1'], [-1], [1.5], [undefined, { title: '甲' }], [1], [1, null], [1, { title: '' }], [1, { title: '甲', path: '/etc' }], [1, { title: '甲' }, 'extra'],
  ].map((args) => ({ args })))('rejects malformed input $args without calling the service', async ({ args }) => {
    const fixture = createFixture()
    expect(await fixture.call(addChannel, ...args)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(fixture.written).toEqual([])
  })

  it('keeps input and thrown details out of both the answer and the log', async () => {
    const fixture = createFixture({ store: { add: async () => { throw new Error('ENOENT /home/someone/private sk-abc') } } })
    const result = await fixture.call(addChannel, 1, { title: '私密标题' })
    expect(result).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE', retryable: false } })
    const said = JSON.stringify([result, fixture.runtimeLog.log.mock.calls, fixture.runtimeLog.exception.mock.calls])
    expect(said).not.toContain('私密标题')
    expect(said).not.toContain('sk-abc')
    expect(said).not.toContain('/home/someone')
  })

  it('records what kind of error a method hit, never its text', async () => {
    const broken = Object.assign(new Error('/home/someone/private'), { code: 'EACCES' })
    const fixture = createFixture({ extra: (runtime) => ({ ...runtime, service: { ...runtime.service, listItems: async () => { throw broken } } }) })
    await fixture.call(listChannel, 1)
    const said = JSON.stringify(fixture.runtimeLog.log.mock.calls)
    expect(said).toContain('EACCES')
    expect(said).not.toContain('/home/someone')
  })

  it('tells the interface about a domain that failed to start, but not about one that is missing or not offered', async () => {
    const boom = vi.fn((): null => { throw new Error('boom') })
    // 只有出错没起来的才报给界面。没登记的、说好了先不开放的不报，不然会冒出一个不该有的入口。
    for (const { factories, failed } of [{ factories: {}, failed: [] }, { factories: { example: () => null }, failed: [] }, { factories: { example: boom }, failed: ['example'] }]) {
      const fixture = createFixture({ factories })
      expect(await fixture.call(uiDomainListChannel)).toEqual({ ok: true, data: { ready: [], failed } })
      expect(await fixture.call(listChannel, 1)).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
      fixture.host.dispose()
    }
    expect(boom).toHaveBeenCalledOnce()
  })

  it('refuses a runtime that is not in the domain registry', () => {
    expect(() => createFixture({ factories: { stray: () => null } })).toThrow('stray')
  })

  it('stops waiting for a domain that will not quiesce, and voids its ticket from the first moment', async () => {
    const fixture = createFixture({ extra: (runtime) => ({ ...runtime, quiesce: () => new Promise(() => undefined) }) })
    const ticket = fixture.environment().captureAccount()!
    expect(ticket.isCurrent()).toBe(true)
    fixture.beginSwitch()
    expect(ticket.isCurrent()).toBe(false)
    expect(fixture.environment().captureAccount()).toBeNull()
    await fixture.host.quiesced()
    expect(fixture.runtimeLog.log).toHaveBeenCalledWith('warn', 'main', 'ui-domain.slow', expect.any(String), { step: 'quiesce', domains: 'example' })
    fixture.finishSwitch(exampleLease(8, 2))
    expect(ticket.isCurrent()).toBe(false)
    expect(fixture.environment().captureAccount()?.lease.userId).toBe(8)
  })

  it.each([
    { name: 'a wrong password', settle: [exampleLease(7, 2)], current: true },
    { name: 'the same person signing in again', settle: [exampleLease(7, 3)], current: true },
    { name: 'signing out', settle: [null], current: false },
    { name: 'signing out and the same person signing back in', settle: [null, exampleLease(7, 4)], current: false },
    { name: 'someone else and back', settle: [exampleLease(8, 3), exampleLease(7, 4)], current: false },
  ])('after $name, work started earlier is still current: $current', ({ settle, current }) => {
    const fixture = createFixture()
    const ticket = fixture.environment().captureAccount()!
    for (const next of settle) {
      fixture.beginSwitch()
      expect(ticket.isCurrent()).toBe(false)
      fixture.finishSwitch(next)
    }
    expect(ticket.isCurrent()).toBe(current)
    // 接着做的，发事件要用现在的代次；作废的，留着原来那一份。
    expect(ticket.lease).toEqual(current ? settle.at(-1) : exampleLease(7, 1))
  })

  it('switches off only the domain whose subscribe throws, in the main process too', async () => {
    let lateListener: ((event: unknown) => void) | undefined
    const online = vi.fn()
    const dispose = vi.fn()
    const fixture = createFixture({
      definitions: { example: exampleDomain, broken: { ...exampleDomain, id: 'broken' } },
      extraFactories: { broken: () => ({ service: { listItems: async () => ({ ok: true, data: [] }), subscribe: (listener: (event: unknown) => void) => { lateListener = listener; throw new Error('boom') } }, online, dispose }) },
    })
    expect(await fixture.call(uiDomainListChannel)).toEqual({ ok: true, data: { ready: ['example'], failed: ['broken'] } })
    expect(await fixture.call(listChannel, 1)).toEqual({ ok: true, data: [] })
    expect(await fixture.call('xingmang-ui:broken.listItems', 1)).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
    expect(fixture.runtimeLog.exception).toHaveBeenCalledWith('ipc', 'ui-domains.subscribe-failed', expect.any(Error), { domain: 'broken' })
    // 客户没有入口去停它，所以后台那一半也要停掉，登记到一半加上的监听不能再往界面送。
    expect(dispose).toHaveBeenCalledOnce()
    fixture.host.onOnline()
    expect(online).not.toHaveBeenCalled()
    vi.mocked(fixture.frame.send).mockClear()
    lateListener?.({ type: 'items-changed', sessionRevision: 1, items: [] })
    expect(fixture.frame.send).not.toHaveBeenCalled()
  })

  it('passes a ready media folder only to the current account outside transitions', () => {
    const folderReady = vi.fn()
    const f = createFixture({ extra: (runtime) => ({ ...runtime, folderReady }) })
    const notify = () => f.environment().mediaFolderReady?.(exampleLease().userId)
    f.environment().mediaFolderReady?.(exampleLease().userId + 1)
    expect(folderReady).not.toHaveBeenCalled()
    notify()
    expect(folderReady).toHaveBeenCalledOnce()
    f.beginSwitch()
    notify()
    f.host.dispose()
    notify()
    expect(folderReady).toHaveBeenCalledOnce()
  })

  it('tells domains whether the person changed', () => {
    const accountChanged = vi.fn()
    const fixture = createFixture({ extra: (runtime) => ({ ...runtime, accountChanged }) })
    fixture.setLease(exampleLease(7, 2))
    fixture.host.onAccountChanged()
    fixture.finishSwitch(null)
    expect(accountChanged.mock.calls.map(([change]) => change)).toEqual([
      { lease: exampleLease(7, 2), previous: exampleLease(7, 1), userChanged: false },
      { lease: null, previous: exampleLease(7, 2), userChanged: true },
    ])
  })

  it('isolates a throwing domain from the rest of the host lifecycle', async () => {
    const fail = () => { throw new Error('boom') }
    const fixture = createFixture({
      extra: (runtime) => ({ ...runtime, quiesce: fail, accountChanged: fail, transitionSettled: fail, online: fail, toolNoticed: fail, rendererReleased: fail, activeWork: fail, prepareToQuit: fail, quitAborted: fail, dispose: fail }),
    })
    fixture.beginSwitch()
    await fixture.host.quiesced()
    fixture.finishSwitch(exampleLease(8, 2))
    fixture.host.onOnline()
    fixture.host.onToolNotice()
    fixture.host.onRendererReleased()
    expect(fixture.host.activeWork()).toEqual([])
    await fixture.host.prepareToQuit()
    fixture.host.resumeAfterAbortedQuit(async () => undefined)
    await vi.waitFor(() => expect(fixture.runtimeLog.exception.mock.lastCall?.[3]).toMatchObject({ step: 'quit-aborted' }))
    fixture.host.dispose()
    expect(fixture.runtimeLog.exception.mock.calls.map(([, , , detail]) => detail.step)).toEqual([
      'quiesce', 'account-changed', 'transition-settled', 'online', 'tool-notice', 'renderer-released', 'active-work', 'prepare-to-quit', 'quit-aborted', 'dispose',
    ])
  })

  it('lets the others go on when one never finishes stopping for an update that was called off, and names that one in the log', async () => {
    const back: string[] = []
    const quits: Record<string, () => Promise<void>> = {
      stuck: () => new Promise(() => undefined),
      quick: async () => undefined,
      broken: async () => { throw new Error('boom') },
    }
    const ids = Object.keys(quits)
    const fixture = createFixture({
      definitions: Object.fromEntries(ids.map((id) => [id, { ...exampleDomain, id }])),
      factories: Object.fromEntries(ids.map((id) => [id, (given: UiDomainEnvironment) => ({
        ...createExampleRuntime(given, { read: async () => [], add: async (_owner, title) => ({ id: title, title }) }),
        prepareToQuit: quits[id],
        quitAborted: () => { back.push(id) },
      })])),
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const quitting = fixture.host.prepareToQuit()
      await vi.advanceTimersByTimeAsync(2_000)
      await quitting
      fixture.host.resumeAfterAbortedQuit(async () => undefined)
      await vi.advanceTimersByTimeAsync(3_600_000)
    } finally {
      vi.useRealTimers()
    }
    expect(back).toEqual(['quick', 'broken'])
    expect(fixture.runtimeLog.log.mock.calls.filter(([, , code]) => code === 'ui-domain.slow')).toEqual([
      ['warn', 'main', 'ui-domain.slow', expect.any(String), { step: 'prepare-to-quit', domains: 'stuck' }],
    ])
    fixture.host.dispose()
  })

  it('answers a long job at once and stops it when the account changes', async () => {
    const first = deferred<ExampleItem>()
    const added: string[] = []
    const fixture = createFixture({ store: { add: (_owner, title) => { added.push(title); return first.promise } } })
    expect(await fixture.call('xingmang-ui:example.startImport', 1, { titles: ['甲', '乙'] })).toEqual({ ok: true, data: { started: true } })
    expect(fixture.host.activeWork()).toEqual([{ label: '示例导入', count: 1, mayCost: true }])
    fixture.beginSwitch()
    first.resolve({ id: '甲', title: '甲' })
    await fixture.host.quiesced()
    fixture.finishSwitch(exampleLease(8, 3))
    expect(added).toEqual(['甲'])
    expect(fixture.host.activeWork()).toEqual([])
  })

  it.each([
    { name: 'delivers it when the login did not change', next: exampleLease(7, 2), delivered: true },
    { name: 'drops it for someone else', next: exampleLease(8, 3), delivered: false },
  ])('keeps a result finished during a switch and $name', async ({ next, delivered }) => {
    const first = deferred<ExampleItem>()
    const item = { id: '甲', title: '甲' }
    const fixture = createFixture({ store: { read: async () => [], add: () => first.promise } })
    await fixture.call('xingmang-ui:example.startImport', 1, { titles: ['甲'] })
    fixture.beginSwitch()
    first.resolve(item)
    await fixture.host.quiesced()
    fixture.finishSwitch(next)
    const sent = vi.mocked(fixture.frame.send).mock.calls.filter(([, event]) => (event as { items: unknown[] }).items.length > 0)
    expect(sent).toEqual(delivered ? [[eventChannel, { type: 'import-finished', sessionRevision: 2, items: [item] }]] : [])
  })

  it('reports only work that is really running', async () => {
    const saving = deferred<ExampleItem>()
    const fixture = createFixture({ store: { add: () => saving.promise } })
    expect(fixture.host.activeWork()).toEqual([])
    const pending = fixture.call(addChannel, 1, { title: '甲' })
    await vi.waitFor(() => expect(fixture.host.activeWork()).toEqual([{ label: '示例保存', count: 1, mayCost: false }]))
    saving.resolve({ id: '甲', title: '甲' })
    await pending
    expect(fixture.host.activeWork()).toEqual([])
  })

  it('raises no notice of a kind the customer turned off, and only that kind', () => {
    const { environment, notifyCustomer } = createFixture()
    const { notifyCustomer: raise } = environment()
    const settings = { getState: () => ({ preferences: { notifications: { task: false, cliTrouble: true } } }) }
    vi.mocked(platformSystemService).mockReturnValue(settings as unknown as ReturnType<typeof platformSystemService>)
    expect(raise({ key: 'a', kind: 'task', title: '日报', body: '已完成' })).toBe('ignored')
    expect(raise({ key: 'b', kind: 'cliTrouble', title: '日报', body: '未完成' })).toBe('requested')
    expect(raise({ key: 'c', title: '邮件提醒', body: '今天到期' })).toBe('requested')
    // The system settings are not there before the first window is.
    vi.mocked(platformSystemService).mockReturnValue(null)
    expect(raise({ key: 'd', kind: 'task', title: '日报', body: '已完成' })).toBe('requested')
    expect(notifyCustomer.mock.calls.map(([{ key }]) => key)).toEqual(['b', 'c', 'd'])
  })

  it('never lets a notice that cannot be shown break the work it is about', () => {
    const { environment, notifyCustomer, runtimeLog } = createFixture({ window: { isVisible: () => false, isMinimized: () => false, isFocused: () => false } })
    notifyCustomer.mockImplementation(() => { throw new Error('no notification service') })
    expect(environment().notifyWhenAway({ key: 'a', kind: 'install', title: 'Codex 已安装', body: '请返回星芒开始使用。' })).toBe('failed')
    expect(runtimeLog.exception).toHaveBeenCalledWith('main', 'desktop-notice.failed', expect.any(Error), { key: 'a' })
  })

  it('holds back a notice only while the customer is looking at the main window', () => {
    const state = { visible: true, minimized: false, focused: true }
    const { environment, notifyCustomer } = createFixture({
      window: { isVisible: () => state.visible, isMinimized: () => state.minimized, isFocused: () => state.focused },
    })
    const raise = () => environment().notifyWhenAway({ key: 'a', title: 'Codex 已完成', body: '请返回星芒查看结果。' })
    expect(raise()).toBe('ignored')
    expect(notifyCustomer).not.toHaveBeenCalled()
    for (const away of [{ focused: false }, { minimized: true }, { visible: false }]) {
      Object.assign(state, { visible: true, minimized: false, focused: true }, away)
      expect(raise()).toBe('requested')
    }
    expect(notifyCustomer).toHaveBeenCalledTimes(3)
  })

  it('reads and writes the launch-at-login switch through the system settings', async () => {
    const fixture = createFixture()
    await fixture.call(listChannel, 1)
    const { readLaunchAtLogin, writeLaunchAtLogin } = fixture.environment()
    await expect(readLaunchAtLogin()).resolves.toBeNull()
    await expect(writeLaunchAtLogin(true)).rejects.toThrow('当前运行环境不能设置开机自动启动。')

    const setStartup = vi.fn(async () => undefined)
    const startup = { supported: true, requested: true }
    vi.mocked(platformSystemService).mockReturnValue({ getState: () => ({ startup }), setStartup } as unknown as ReturnType<typeof platformSystemService>)
    await expect(readLaunchAtLogin()).resolves.toBe(true)
    await writeLaunchAtLogin(false)
    expect(setStartup).toHaveBeenCalledWith(false)
    startup.supported = false
    await expect(readLaunchAtLogin()).resolves.toBeNull()
  })
})
