import type { Session } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { createChromiumSessionFetch } from './chromium-session-fetch'
import { createNewApiClient } from './new-api-client'
import { createRelayLineFetch } from './relay-line-fetch'
import { createSub2ApiRelayBackend } from './sub2api-relay-backend'

// No network: reaching the injected request factory is already a write attempt.
function transport(prepare: () => Promise<void>, send: () => never) {
  const session = {
    resolveProxy: async () => 'DIRECT',
    closeAllConnections: prepare,
    webRequest: { onSendHeaders: vi.fn(), onCompleted: vi.fn(), onErrorOccurred: vi.fn() },
  } as unknown as Session
  const request = vi.fn(send)
  const chromium = createChromiumSessionFetch({ request, fromPartition: () => session })(session)
  const routed = createRelayLineFetch({
    route: () => ({ line: 'direct', automatic: true }), reportFailure: vi.fn(), subscribe: () => () => {},
  }, chromium)
  return { request, routed }
}

async function account(site: 'xm' | 'api', send: typeof fetch) {
  const user = { id: 7, username: 'user', email: 'same@example.test', status: 'active', balance: 10 }
  const data = { user, access_token: 'fixture', token_type: 'Bearer' }
  const client = site === 'xm' ? createNewApiClient({
    fetchImpl: async (url, init) => String(url).endsWith('/api/user/login')
      ? Response.json({ success: true, data }) : send(url, init),
  }) : createSub2ApiRelayBackend({
    fetchImpl: async (url, init) => {
      if (url.endsWith('/auth/login')) return Response.json({ code: 0, data })
      if (url.endsWith('/user/profile')) return Response.json({ code: 0, data: user })
      return send(url, init)
    },
  }).client
  await client.login({ username: 'same@example.test', password: 'fixture' })
  return client
}

describe('payment checks at the Chromium request boundary', () => {
  it.each([
    ['xm', 'topup'], ['xm', 'subscription'], ['xm', 'balance'], ['api', 'topup'], ['api', 'subscription'],
  ] as const)('stops a stale %s %s after preparing a fresh connection and preserves the refusal', async (site, kind) => {
    let changed = false
    const stop = new Error('previous order changed')
    const beforeOrder = () => { if (changed) throw stop }
    const { request, routed } = transport(async () => { changed = true }, () => { throw new Error('sent') })
    const client = await account(site, routed)
    const pending = kind === 'balance' ? client.purchaseSubscriptionWithBalance(3, beforeOrder)
      : kind === 'topup' ? client.createTopupPayment({ amount: 10, paymentMethod: 'alipay' }, beforeOrder)
        : client.createSubscriptionPayment({ planId: 3, provider: 'epay', paymentMethod: 'alipay' }, beforeOrder)
    await expect(pending).rejects.toBe(stop)
    expect(request).not.toHaveBeenCalled()
  })

  it.each(['xm', 'api'] as const)('rechecks the %s subscription on the fallback line before sending it', async site => {
    let changed = false
    const stop = new Error('previous order changed')
    const { request, routed } = transport(async () => {}, () => {
      changed = true
      throw new Error('net::ERR_NAME_NOT_RESOLVED')
    })
    const client = await account(site, routed)
    const input = { planId: 3, provider: 'epay', paymentMethod: 'alipay' } as const
    await expect(client.createSubscriptionPayment(input, () => { if (changed) throw stop })).rejects.toBe(stop)
    expect(request).toHaveBeenCalledOnce()
  })

  it('keeps a concurrent payment on the same site independent of the blocked request', async () => {
    let release!: () => void
    let pending!: () => void
    const started = new Promise<void>(resolve => { pending = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    const prepare = vi.fn(async () => {}).mockImplementationOnce(async () => { pending(); await gate })
    const reached = new Error('sent')
    const { request, routed } = transport(prepare, () => { throw reached })
    const client = await account('xm', routed)
    let changed = false
    const stop = new Error('previous order changed')
    const blocked = client.purchaseSubscriptionWithBalance(3, () => { if (changed) throw stop })
    await started
    changed = true
    try {
      await expect(client.purchaseSubscriptionWithBalance(4)).rejects.toBe(reached)
    } finally { release() }
    await expect(blocked).rejects.toBe(stop)
    expect(request).toHaveBeenCalledOnce()
  })
})
