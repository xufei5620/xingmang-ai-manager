import { describe, expect, it, vi } from 'vitest'
import { InstallationQueue, resolveInstallationQueueClaims, type InstallationQueueSnapshot } from '../installation-queue'
import type { HostedChats } from '../native-chat/internal/types'
import type { NativeChatService } from '../native-chat/service'
import { createUiChatHost } from './ui-chat'

function createHarness() {
  let queue: ((snapshot: InstallationQueueSnapshot) => void) | undefined
  let route: (() => void) | undefined
  const service = {
    toolsChanged: vi.fn(async () => undefined), getActiveTurns: () => ['home', 'automation', 'home', 'remote'].map((origin) => ({ conversationId: 'c', origin })),
    quiesce: vi.fn(async () => undefined), accountSwitched: vi.fn(async () => undefined), dispose: vi.fn(async () => undefined),
  }
  const hosted = {
    toolsChanged: vi.fn(), quiesce: vi.fn(async () => undefined), dispose: vi.fn(async () => undefined),
    accountSwitched: vi.fn(async (_home: Promise<void>) => undefined),
  }
  const onError = vi.fn()
  const host = createUiChatHost({
    service: service as unknown as NativeChatService,
    hostedChats: hosted as unknown as HostedChats,
    onInstallationQueueChange: (listener) => { queue = listener; return () => { queue = undefined } },
    onRouteChange: (listener) => { route = listener; return () => { route = undefined } },
    onError,
  })
  return { host, service, hosted, onError, queue: (...activeKeys: string[]) => queue?.({ activeKeys, pendingKeys: [] }), route: () => route?.() }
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
    const hostedChats = { toolsChanged: () => undefined, dispose: async () => undefined } as unknown as HostedChats
    const host = createUiChatHost({ service, hostedChats, onInstallationQueueChange: (listener) => installs.onChange(listener), onRouteChange: () => () => undefined, onError: vi.fn() })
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
    const { host, hosted, queue, route, service } = createHarness()
    // What the others have asked for is told by them.
    expect(host.getActiveTurnCount()).toBe(2)
    await host.dispose()
    queue('install:claude')
    queue()
    route()
    expect(service.toolsChanged).not.toHaveBeenCalled()
    expect(service.dispose).toHaveBeenCalledOnce()
    expect(hosted.toolsChanged).not.toHaveBeenCalled()
    expect(hosted.dispose).toHaveBeenCalledOnce()
  })

  it('takes the entrance of the other features along when it stops and changes the account', async () => {
    const { host, hosted, route, service } = createHarness()
    route()
    expect(hosted.toolsChanged).toHaveBeenCalledOnce()
    await host.quiesce()
    expect(hosted.quiesce).toHaveBeenCalledOnce()
    await host.accountSwitched()
    expect(hosted.accountSwitched).toHaveBeenCalledWith(service.accountSwitched.mock.results[0]?.value)
  })
})
