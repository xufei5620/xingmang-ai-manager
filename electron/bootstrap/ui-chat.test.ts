import { describe, expect, it, vi } from 'vitest'
import type { InstallationQueueSnapshot } from '../installation-queue'
import type { NativeChatService } from '../native-chat/service'
import { createUiChatHost } from './ui-chat'

function createHarness() {
  let queue: ((snapshot: InstallationQueueSnapshot) => void) | undefined
  let route: (() => void) | undefined
  const service = {
    toolsChanged: vi.fn(async () => undefined), getActiveTurnCount: () => 3,
    quiesce: vi.fn(async () => undefined), accountSwitched: vi.fn(async () => undefined), dispose: vi.fn(async () => undefined),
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
  it('reads the tools again when an installation finishes, not when one starts', () => {
    const { queue, service } = createHarness()
    queue('install:claude')
    queue('install:claude', 'install:codex')
    expect(service.toolsChanged).not.toHaveBeenCalled()
    queue('install:codex')
    expect(service.toolsChanged).toHaveBeenCalledTimes(1)
    queue()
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
})
