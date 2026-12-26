import { describe, expect, it, vi } from 'vitest'
import { InstallationQueue, resolveInstallationQueueClaims, type InstallationQueueSnapshot } from '../installation-queue'
import type { NativeChatService } from '../native-chat/service'
import { createUiChatHost } from './ui-chat'

function createHarness() {
  let queue: ((snapshot: InstallationQueueSnapshot) => void) | undefined
  let route: (() => void) | undefined
  const service = {
    toolsChanged: vi.fn(async () => undefined), getActiveTurnCount: () => 3,
    holdNewTurns: vi.fn(() => vi.fn()), quiesce: vi.fn(async () => undefined), accountSwitched: vi.fn(async () => undefined), dispose: vi.fn(async () => undefined),
  }
  const onError = vi.fn()
  const host = createUiChatHost({
    service: service as unknown as NativeChatService,
    onInstallationQueueChange: (listener) => { queue = listener; return () => { queue = undefined } },
    onRouteChange: (listener) => { route = listener; return () => { route = undefined } },
    onError,
  })
  return { host, service, onError, queue: (...activeKeys: string[]) => queue?.({ activeKeys, pendingKeys: [] }), route: () => route?.() }
}

describe('ui chat host', () => {
  it('reads the tools again when an installation finishes, not when one starts', async () => {
    const { queue, service } = createHarness()
    queue('install:claude')
    queue('install:claude', 'install:codex')
    expect(service.toolsChanged).not.toHaveBeenCalled()
    queue('install:codex')
    expect(service.toolsChanged).toHaveBeenCalledTimes(1)
    await Promise.resolve()
    queue()
    await vi.waitFor(() => expect(service.toolsChanged).toHaveBeenCalledTimes(2))
  })

  it('does not read again because of the queue entries its own reading makes', async () => {
    const installs = new InstallationQueue({ claimsOf: resolveInstallationQueueClaims })
    let sequence = 0
    const toolsChanged = vi.fn(async () => {
      sequence += 1
      await installs.enqueue(`cli:launch:harness:${sequence}`, async () => undefined)
      await installs.enqueue(`cli:configure:harness:${sequence}`, async () => undefined)
      await installs.enqueue(`extension:claude:${sequence}`, async () => undefined)
    })
    const service = { toolsChanged, dispose: async () => undefined } as unknown as NativeChatService
    const host = createUiChatHost({ service, onInstallationQueueChange: (listener) => installs.onChange(listener), onRouteChange: () => () => undefined, onError: vi.fn() })
    await installs.enqueue('cli:install:codex', async () => undefined)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(toolsChanged).toHaveBeenCalledTimes(1)
    await host.dispose()
  })

  it('reads once more at most for changes that arrive while it is reading', async () => {
    const { route, service } = createHarness()
    const answers: Array<() => void> = []
    service.toolsChanged.mockImplementation(() => new Promise((resolve) => { answers.push(() => resolve(undefined)) }))
    route()
    route()
    route()
    expect(service.toolsChanged).toHaveBeenCalledTimes(1)
    answers[0]()
    await vi.waitFor(() => expect(service.toolsChanged).toHaveBeenCalledTimes(2))
    answers[1]()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(service.toolsChanged).toHaveBeenCalledTimes(2)
  })

  it('reads the tools again after the line changes and reports a failure', async () => {
    const { onError, route, service } = createHarness()
    service.toolsChanged.mockRejectedValue(new Error('gone'))
    route()
    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce())
  })

  it('stops listening before the service is thrown away', async () => {
    const { host, queue, route, service } = createHarness()
    expect(host.getActiveTurnCount()).toBe(3)
    await host.dispose()
    queue('install:claude')
    queue()
    route()
    expect(service.toolsChanged).not.toHaveBeenCalled()
    expect(service.dispose).toHaveBeenCalledOnce()
  })

  describe('whenReady', () => {
    async function isReady(host: ReturnType<typeof createUiChatHost>): Promise<boolean> {
      return await Promise.race([host.whenReady().then(() => true), new Promise<boolean>((resolve) => { setImmediate(() => resolve(false)) })])
    }

    it('waits for the first sign-in, then answers at once', async () => {
      const { host } = createHarness()
      const waited = host.whenReady()
      expect(await isReady(host)).toBe(false)
      await host.accountSwitched()
      await waited
      expect(await isReady(host)).toBe(true)
    })

    it('is not ready from the moment new messages are held or answers are stopped until the account is settled', async () => {
      const { host, service } = createHarness()
      await host.accountSwitched()
      host.holdNewTurns()
      expect(await isReady(host)).toBe(false)
      const stopping = host.quiesce()
      expect(await isReady(host)).toBe(false)
      await stopping
      expect(await isReady(host)).toBe(false)
      let finish = (): void => undefined
      service.accountSwitched.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(undefined) }))
      // 没换成的那次收场时也走这里。
      const settled = host.accountSwitched()
      expect(await isReady(host)).toBe(false)
      finish()
      await settled
      expect(await isReady(host)).toBe(true)
    })

    it('stays closed when another change starts before the previous one has settled', async () => {
      const { host, service } = createHarness()
      let finish = (): void => undefined
      service.accountSwitched.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(undefined) }))
      const first = host.accountSwitched()
      void host.quiesce()
      finish()
      await first
      expect(await isReady(host)).toBe(false)
    })

    it('opens again when new messages are let go without a change, but not once answers were stopped', async () => {
      const { host } = createHarness()
      await host.accountSwitched()
      host.holdNewTurns()()
      expect(await isReady(host)).toBe(true)
      const letGo = host.holdNewTurns()
      await host.quiesce()
      letGo()
      expect(await isReady(host)).toBe(false)
    })
  })
})
