import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { IpcRegistrationOptions } from '../ipc'
import type { TrustedIpcHandler } from '../ipc/trusted-handler'
import { createHostOperations } from './host-operations'

const state = vi.hoisted(() => ({
  handlers: {} as Record<string, (...args: never[]) => unknown>,
  stopped: [] as string[],
  clipboardDisposed: 0,
  launchProject: vi.fn(),
}))

interface FakeContext { registerTrustedHandler(channel: string, handler: TrustedIpcHandler): void }

function registrar(channels: readonly string[], stop?: string) {
  return (context: FakeContext) => {
    for (const channel of channels) context.registerTrustedHandler(channel, ((...args: never[]) => state.handlers[channel]?.(...args)) as TrustedIpcHandler)
    return () => { if (stop) state.stopped.push(stop) }
  }
}

vi.mock('../ipc/handlers/context', () => ({
  createIpcHandlerContext: (input: object) => ({ ...input, assertInstallAccount: vi.fn(), sensitiveClipboard: { dispose: () => { state.clipboardDisposed += 1 } } }),
}))
vi.mock('../ipc/handlers/config', () => ({ registerConfigHandlers: registrar(['config:get', 'config:save'], 'config') }))
vi.mock('../ipc/handlers/external-clients', () => ({ registerExternalClientHandlers: registrar([]) }))
vi.mock('../ipc/handlers/launch', () => ({
  registerLaunchHandlers(context: FakeContext) {
    registrar(['cli:launch'])(context)
    return { launchProject: state.launchProject }
  },
}))
vi.mock('../ipc/handlers/antigravity', () => ({ registerAntigravityHandlers: registrar([], 'antigravity') }))
vi.mock('../ipc/handlers/tools', () => ({ registerToolHandlers: registrar(['cli:install']) }))
vi.mock('../ipc/handlers/account-keys', () => ({ registerAccountKeyHandlers: registrar([], 'keys') }))

const target = { isDestroyed: () => false, send: vi.fn() }

function createFixture(ready: Promise<void> = Promise.resolve(), extra: object = {}) {
  const run = vi.fn(async (task: () => Promise<unknown>) => task())
  const operations = createHostOperations({ accountWork: { run }, ...extra } as unknown as IpcRegistrationOptions, ready)
  return { operations, run }
}

beforeEach(() => {
  state.handlers = {}
  state.stopped = []
  state.clipboardDisposed = 0
  state.launchProject.mockReset()
})

describe('host operations', () => {
  it('restores the account before handing a fixed project to the host-only launch flow', async () => {
    let restored!: () => void
    const fixture = createFixture(new Promise<void>((resolve) => { restored = resolve }))
    const project = { workspace: '/test/project', verify: vi.fn() }
    state.launchProject.mockResolvedValue({ declined: true })
    const launch = fixture.operations.launchProject!('codex-desktop', 'restart', target, project)
    await Promise.resolve()
    expect(state.launchProject).not.toHaveBeenCalled()
    restored()
    await expect(launch).resolves.toEqual({ declined: true })
    expect(state.launchProject).toHaveBeenCalledWith({ sender: target }, 'codex-desktop', 'restart', project)
    expect(fixture.run).not.toHaveBeenCalled()
    fixture.operations.dispose()
    await expect(fixture.operations.launchProject!('codex', 'open', target, project)).rejects.toThrow()
    expect(state.launchProject).toHaveBeenCalledTimes(1)
  })

  it('runs the existing handler with the caller as the progress target, inside the account gate', async () => {
    const seen = vi.fn(() => 'saved')
    state.handlers['config:save'] = seen
    const fixture = createFixture()
    expect(await fixture.operations.run('config:save', [{ provider: 'codex' }], target)).toBe('saved')
    expect(seen).toHaveBeenCalledWith({ sender: target }, { provider: 'codex' })
    expect(fixture.run).toHaveBeenCalledTimes(1)
  })

  it('waits for the saved session before touching anything that belongs to an account', async () => {
    let restored!: () => void
    const seen = vi.fn()
    state.handlers['config:save'] = seen
    const fixture = createFixture(new Promise<void>((resolve) => { restored = resolve }))
    const pending = fixture.operations.run('config:save', [], target)
    await Promise.resolve()
    expect(seen).not.toHaveBeenCalled()
    restored()
    await pending
    expect(seen).toHaveBeenCalledTimes(1)
  })

  it('refuses a channel it does not carry instead of guessing', async () => {
    const fixture = createFixture()
    await expect(fixture.operations.run('config:reveal-api-key', [], target)).rejects.toThrow('没有登记')
  })

  it('takes down every binding it made, and never the clipboard it was handed', async () => {
    const own = createFixture()
    own.operations.dispose()
    expect(state.stopped).toEqual(['config', 'antigravity', 'keys'])
    expect(state.clipboardDisposed).toBe(1)
    await expect(own.operations.run('config:get', [], target)).rejects.toThrow('没有登记')
    createFixture(undefined, { sensitiveClipboard: {} }).operations.dispose()
    expect(state.clipboardDisposed).toBe(1)
  })
})
