import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createAgentsRuntime } from './agents'
import type { UiDomainEnvironment } from './types'

const state = vi.hoisted(() => ({
  focus: new Set<() => void>(),
  order: [] as string[],
}))

vi.mock('electron', () => ({
  app: {
    on: (_event: string, listener: () => void) => { state.focus.add(listener) },
    removeListener: (_event: string, listener: () => void) => { state.focus.delete(listener) },
  },
  shell: {},
}))
vi.mock('../../agents/host-operations', () => ({
  createHostOperations: () => {
    state.order.push('bound')
    return { run: vi.fn(), assertInstallAccount: vi.fn(), dispose: () => { state.order.push('unbound') } }
  },
}))

async function flush(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await Promise.resolve()
}

function createFixture() {
  let restored!: () => void
  const setup = {
    start: vi.fn(() => { state.order.push('started') }), accountChanged: vi.fn(), networkRecovered: vi.fn(), foreground: vi.fn(), whenReady: vi.fn(),
  }
  const runtime = createAgentsRuntime({
    platform: 'win32',
    accountSessionReady: new Promise<void>((resolve) => { restored = resolve }),
    systemService: { accountToolSetup: setup, scanSystem: vi.fn(), readStoredConfig: () => ({}), harnessRuntime: {} },
    hostOptions: { externalShell: { openPath: vi.fn() } },
    captureAccount: () => null,
    accountWork: { queue: vi.fn() },
    mainWindow: () => null,
    runtimeLog: { log: vi.fn(), exception: vi.fn() },
  } as unknown as UiDomainEnvironment)
  return { runtime, setup, restored: () => restored() }
}

beforeEach(() => {
  state.focus.clear()
  state.order = []
})

describe('agents runtime', () => {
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
    expect(runtime.activeWork?.()).toEqual([{ label: '工具安装', count: 0 }])
  })

  it('leaves no listener behind, and does not start writing after it was taken down', async () => {
    const { runtime, setup, restored } = createFixture()
    runtime.dispose?.()
    restored()
    await flush()
    expect(setup.start).not.toHaveBeenCalled()
    expect(state.focus.size).toBe(0)
    expect(state.order).toEqual(['bound', 'unbound'])
  })
})
