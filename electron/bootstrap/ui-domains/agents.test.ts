import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createAgentsRuntime } from './agents'
import type { UiDomainEnvironment } from './types'

const state = vi.hoisted(() => ({
  focus: new Set<(event?: unknown, window?: object) => void>(),
  confirmSwitch: undefined as (() => Promise<boolean>) | undefined,
  run: vi.fn(),
  inspectImage: vi.fn(),
  desktop: vi.fn(),
  terminal: vi.fn(),
  confirm: vi.fn(),
  order: [] as string[],
}))

vi.mock('electron', () => ({
  app: {
    runningUnderARM64Translation: true,
    on: (_event: string, listener: () => void) => { state.focus.add(listener) },
    removeListener: (_event: string, listener: () => void) => { state.focus.delete(listener) },
  },
  shell: {}, dialog: { showMessageBox: state.confirm },
}))
vi.mock('../../agents/host-operations', () => ({
  createHostOperations: (_options: unknown, _ready: unknown, confirmSwitch: typeof state.confirmSwitch) => {
    state.confirmSwitch = confirmSwitch
    state.order.push('bound')
    return { run: state.run, imageSkill: { inspect: state.inspectImage }, confirmNewLaunchWorkspace: state.confirm, assertInstallAccount: vi.fn(), dispose: () => { state.order.push('unbound') } }
  },
}))
vi.mock('../../agents/deepseek-terminal', () => ({ launchDeepSeekTerminal: state.terminal }))
vi.mock('../../windows-processor', () => ({ inspectWindowsProcessorArchitecture: async () => 'x64' }))
vi.mock('../../external-client-runtime', () => ({
  createDeepSeekDesktopClient: () => ({ locate: async () => ({ path: 'D:\\Apps\\DeepSeek Harness.exe', version: '0.4.0-rc.2' }), launch: state.desktop }),
}))

async function flush(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await Promise.resolve()
}

function createFixture(withTool = false, platform: NodeJS.Platform = 'win32', resolveConversationWorkspace?: () => Promise<string | null>) {
  let restored!: () => void
  const main = { webContents: { isDestroyed: () => false, send: vi.fn() } }
  const launch = vi.fn(async (_work, start) => start({ version: '0.3.0-rc.4' }))
  const enqueue = vi.fn(async start => start())
  const release = vi.fn()
  const cliInstalled = vi.fn(async () => false)
  const scanSystem = vi.fn(async () => ({
    clis: { claude: { installed: true, uninstall: { available: true } } }, desktopApps: {},
  }))
  const setup = {
    start: vi.fn(() => { state.order.push('started') }), accountChanged: vi.fn(), networkRecovered: vi.fn(), foreground: vi.fn(), whenReady: vi.fn(), subscriptionChanged: vi.fn(),
  }
  const billing = new Set<(event: unknown) => void>()
  const runtime = createAgentsRuntime({
    platform,
    userDataDirectory: path.resolve('fixture-user-data'),
    accountSessionReady: new Promise<void>((resolve) => { restored = resolve }),
    systemService: { accountToolSetup: setup, scanSystem, workbenchInstall: { installed: cliInstalled }, readStoredConfig: () => ({}), harnessRuntime: { inspect: async () => ({ ready: false }), launch }, enqueueDeepSeekDesktopLaunch: enqueue },
    hostOptions: {
      externalShell: { openPath: vi.fn() },
      providerRoots: { userHome: path.resolve('fixture-user-data'), codexHome: path.resolve('fixture-user-data/.codex') },
    },
    billing: { service: { subscribe: (listener: (event: unknown) => void) => { billing.add(listener); return () => { billing.delete(listener) } } } },
    resolveConversationWorkspace,
    captureAccount: () => withTool ? { lease: { siteId: 'xm', userId: 7, sessionRevision: 1 }, isCurrent: () => true } : null,
    accountWork: { queue: () => ({ release, isCurrent: () => true }) },
    mainWindow: () => withTool ? main : null,
    runtimeLog: { log: vi.fn(), exception: vi.fn() },
  } as unknown as UiDomainEnvironment)
  return {
    runtime, setup, billing, main, cliInstalled, scanSystem, launch, enqueue, release, restored: () => restored(),
    subscribed: (...rows: { id: number; groupName?: string; amountUsed?: number }[]) => {
      for (const listener of billing) listener({ type: 'subscription-changed', sessionRevision: 1, subscription: { activeSubscriptions: rows } })
    },
    accountReset: () => { for (const listener of billing) listener({ type: 'account-scope-reset', sessionRevision: 2, lease: null }) },
  }
}

beforeEach(() => {
  state.focus.clear()
  state.run.mockReset()
  state.inspectImage.mockReset()
  state.desktop.mockReset()
  state.terminal.mockReset()
  state.confirm.mockReset()
  state.order = []
})

describe('agents runtime', () => {
  it('updates the paused image reminder after cleanup without a manual recheck', async () => {
    state.inspectImage.mockResolvedValue('another')
    const { runtime, scanSystem } = createFixture(true)
    try {
      await runtime.service.getSnapshot()
      await vi.waitFor(async () => expect(await runtime.service.getSnapshot()).toMatchObject({ data: { imageSkillAccount: 'another' } }))
      state.inspectImage.mockResolvedValue('paused')
      runtime.toolNoticed?.()
      await vi.waitFor(async () => expect(await runtime.service.getSnapshot()).toMatchObject({ data: { imageSkillAccount: 'paused' } }))
      expect(scanSystem).toHaveBeenCalledOnce()
    } finally {
      runtime.dispose?.()
    }
  })

  it('routes the DeepSeek desktop and original terminal through separate queues and honors the workspace guard', async () => {
    const { runtime, launch, enqueue, release, main } = createFixture(true, 'darwin')
    const service = runtime.service
    await service.launch({ toolId: 'deepseek-desktop' })
    await vi.waitFor(() => expect(state.desktop).toHaveBeenCalledOnce())
    expect(enqueue).toHaveBeenCalledOnce()
    expect(launch).not.toHaveBeenCalled()
    state.run.mockResolvedValue('/')
    state.confirm.mockResolvedValueOnce(null).mockResolvedValueOnce('/Users/test/Projects/chosen')
    await service.launch({ toolId: 'deepseek' })
    await vi.waitFor(() => expect(state.confirm).toHaveBeenCalledWith(main.webContents, '/'))
    await flush()
    expect(launch).not.toHaveBeenCalled()
    await service.launch({ toolId: 'deepseek' })
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce())
    expect(launch).toHaveBeenCalledOnce()
    expect(state.terminal).toHaveBeenCalledWith({ version: '0.3.0-rc.4' }, expect.objectContaining({
      workspace: '/Users/test/Projects/chosen', windowsExecutionMode: 'trusted-only', platform: 'darwin',
    }))
    runtime.dispose?.()
  })

  it('checks the folder of the conversation once more after the queue, right before the terminal gets it', async () => {
    for (const last of ['/Users/test/Projects/talk', '/Users/test/Projects/other']) {
      state.terminal.mockClear()
      const resolve = vi.fn(async () => resolve.mock.calls.length < 3 ? '/Users/test/Projects/talk' : last)
      const { runtime, launch, release } = createFixture(true, 'darwin', resolve)
      state.confirm.mockResolvedValueOnce('/Users/test/Projects/talk')
      await runtime.service.launch({ toolId: 'deepseek', conversationId: 'talk-1' })
      await vi.waitFor(() => expect(release).toHaveBeenCalledOnce())
      expect(launch).toHaveBeenCalledOnce()
      expect(resolve.mock.calls).toEqual(Array(3).fill(['talk-1', 'dsh']))
      expect(state.terminal).toHaveBeenCalledTimes(last.endsWith('talk') ? 1 : 0)
      runtime.dispose?.()
    }
  })

  it('asks in the main window and treats closing the other-account prompt as cancellation', async () => {
    const { runtime, main, setup } = createFixture(true)
    setup.whenReady.mockResolvedValue({ status: 'ready' })
    state.run.mockImplementation(async (channel: string) => {
      if (channel === 'config:get') return { providers: { claude: { hasApiKey: true, matchesRelay: true, configurationOwnership: 'unknown', usesAnotherAccount: true } } }
      if (channel === 'workspace:choose') return '/project'
      return undefined
    })
    state.confirm.mockResolvedValue({ response: 2 })
    const done = new Promise<void>(resolve => runtime.service.subscribe(event => {
      if (event.type !== 'snapshot-changed') resolve()
    }))
    expect(await runtime.service.launch({ toolId: 'claude' })).toMatchObject({ ok: true })
    await done
    expect(state.confirm).toHaveBeenCalledExactlyOnceWith(main, expect.objectContaining({
      message: 'Claude Code 正在使用另一个账号',
      detail: expect.stringContaining('工具换了账号或来源后会重新询问'),
      buttons: ['换成当前账号并打开', '照旧打开', '取消'],
      defaultId: 2, cancelId: 2,
    }))
    expect(state.run.mock.calls.map(([name]) => name)).not.toContain('cli:launch')
    runtime.dispose?.()
  })

  it('requires a deliberate choice to start charging the account instead of DeepSeek', async () => {
    const { runtime, main } = createFixture(true)
    expect(state.confirmSwitch).toBeTypeOf('function')
    state.confirm.mockResolvedValueOnce({ response: 0 }).mockResolvedValueOnce({ response: 1 })
    expect(await state.confirmSwitch!()).toBe(false)
    expect(state.confirm).toHaveBeenCalledWith(main, expect.objectContaining({
      buttons: ['取消', '切换到星芒账号'], defaultId: 0, cancelId: 0,
      detail: expect.stringMatching(/DeepSeek.*星芒余额/),
    }))
    expect(await state.confirmSwitch!()).toBe(true)
    runtime.dispose?.()
  })

  it('starts writing keys once, only after the saved session is back and the ports are bound', async () => {
    const fixture = createFixture()
    await flush()
    expect(fixture.setup.start).not.toHaveBeenCalled()
    fixture.restored()
    await flush()
    expect(state.order).toEqual(['bound', 'started'])
  })

  it('tells the key setup about a new account, a settled switch, the network and the window coming back', () => {
    const { runtime, setup } = createFixture()
    runtime.accountChanged?.({ lease: null, previous: null, userChanged: true })
    runtime.transitionSettled?.()
    expect(setup.accountChanged).toHaveBeenCalledTimes(2)
    runtime.online?.()
    expect(setup.networkRecovered).toHaveBeenCalledTimes(1)
    for (const listener of state.focus) listener()
    expect(setup.foreground).toHaveBeenCalledTimes(1)
    expect(runtime.activeWork?.()).toEqual([{ label: '工具安装', count: 0, mayCost: false, keepsRunning: 0 }])
  })

  it('checks a delegated uninstall only on main window focus with the read-only CLI lookup', async () => {
    state.run.mockImplementation(async (channel: string) => channel === 'cli:uninstall' ? { outcome: 'delegated' } : undefined)
    const { runtime, main, cliInstalled, scanSystem } = createFixture(true)
    const service = runtime.service
    await service.getSnapshot()
    await vi.waitFor(async () => {
      const snapshot = await service.getSnapshot()
      expect(snapshot.ok && snapshot.data.tools.find(({ id }) => id === 'claude')?.canUninstall).toBe(true)
    })
    await service.uninstall({ toolId: 'claude' })
    await vi.waitFor(() => expect(runtime.activeWork?.()[0].count).toBe(0))
    await new Promise(setImmediate)
    scanSystem.mockClear()
    state.run.mockClear()
    for (const listener of state.focus) listener({}, {})
    expect(cliInstalled).not.toHaveBeenCalled()
    for (const listener of state.focus) listener({}, main)
    await flush()
    const snapshot = await service.getSnapshot()
    expect(snapshot.ok && snapshot.data.tools.find(({ id }) => id === 'claude')?.status.kind).toBe('not-installed')
    expect(cliInstalled.mock.calls).toEqual([['claude']])
    expect(scanSystem).not.toHaveBeenCalled()
    expect(state.run).not.toHaveBeenCalled()
    runtime.dispose?.()
  })

  it('checks the tool keys again when a subscription starts or ends, not when it is merely used', () => {
    const { setup, subscribed, accountReset } = createFixture()
    subscribed()
    expect(setup.subscriptionChanged).not.toHaveBeenCalled()
    subscribed({ id: 7, groupName: 'plan', amountUsed: 0 })
    expect(setup.subscriptionChanged).toHaveBeenCalledTimes(1)
    subscribed({ id: 7, groupName: 'plan', amountUsed: 3 })
    expect(setup.subscriptionChanged).toHaveBeenCalledTimes(1)
    subscribed()
    expect(setup.subscriptionChanged).toHaveBeenCalledTimes(2)
    subscribed({ id: 7, groupName: 'plan' })
    accountReset()
    subscribed({ id: 7, groupName: 'plan' })
    expect(setup.subscriptionChanged).toHaveBeenCalledTimes(4)
  })

  it('leaves no listener behind, and does not start writing after it was taken down', async () => {
    const { runtime, setup, restored, billing } = createFixture()
    runtime.dispose?.()
    restored()
    await flush()
    expect(setup.start).not.toHaveBeenCalled()
    expect(state.focus.size).toBe(0)
    expect(billing.size).toBe(0)
    expect(state.order).toEqual(['bound', 'unbound'])
  })
})
