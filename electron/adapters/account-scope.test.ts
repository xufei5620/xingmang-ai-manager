import { describe, expect, it, vi } from 'vitest'
import { createNewApiClient } from '../new-api-client'
import { networkAuthenticationMessage, networkFailureMessages } from '../network-failure'
import { requestDiagnosticsOf } from '../request-diagnostics'
import { createSub2ApiRelayBackend } from '../sub2api-relay-backend'
import { accountNetworkReason, toAccountFailure } from './account-scope'

const login = { username: 'member@example.test', password: 'private-password' }
const portal = '<html><title>private-portal</title></html>'

function unreadableProxyReply(message: string): Response {
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) { controller.error(new Error(message)) },
  }), { status: 407 })
}

function expectNetworkGuidance(cause: unknown, proxy: boolean): void {
  const result = toAccountFailure(cause)
  expect(result).toMatchObject({
    ok: false,
    error: { code: 'NETWORK_ERROR', customerMessage: expect.stringContaining('当前网络需要先登录认证，或请求被网络拦截') },
  })
  if (result.ok) throw new Error('Expected a login failure')
  expect(result.error.customerMessage).toBe(networkAuthenticationMessage)
  expect(result.error.customerMessage).toContain('网络设置')
  expect(JSON.stringify(result)).not.toMatch(/private-|example\.test|HTTP|<html>|ERR_/)
  expect(accountNetworkReason(result.error)).toBe(proxy ? 'proxy' : 'intercepted')
}

describe.each(['xm', 'api'] as const)('%s login network authentication', (site) => {
  async function attempt(reply: Response) {
    const fetchImpl = vi.fn(async (_url: string | URL, _init?: RequestInit) => reply)
    const retryOffProxy = vi.fn(async () => false)
    const client = site === 'xm' ? createNewApiClient({ fetchImpl, retryOffProxy })
      : createSub2ApiRelayBackend({ fetchImpl }).client
    const failure = await client.login(login).catch((cause: unknown) => cause)
    expect(failure).toBeInstanceOf(Error)
    expect(client.getSessionState().authenticated).toBe(false)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ redirect: 'manual', credentials: 'omit' })
    return { failure, retryOffProxy }
  }

  it.each([
    ['readable 407', () => new Response('private-proxy', { status: 407 })],
    ['unreadable 407', () => unreadableProxyReply('private-read-error')],
    ['407 stream rejecting without an Error', () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.error('private-stream-failure') },
    }), { status: 407 })],
    ['redirect', () => new Response(null, { status: 302, headers: { Location: 'https://private-portal.example.test/' } })],
    ['HTML success', () => new Response(portal, { headers: { 'content-type': 'text/html' } })],
    ['HTML without a type', () => new Response(portal)],
    ['HTML marked as JSON', () => new Response(portal, { headers: { 'content-type': 'application/json' } })],
    ['HTML 401', () => new Response(portal, { status: 401, headers: { 'content-type': 'text/html' } })],
    ['HTML 403', () => new Response(portal, { status: 403, headers: { 'content-type': 'text/html' } })],
    ['unlabelled 401 portal', () => new Response(portal, { status: 401 })],
    ['unlabelled 403 portal', () => new Response(portal, { status: 403 })],
  ] as const)('offers network settings without replaying a login for %s', async (_label, reply) => {
    const response = reply()
    const { failure, retryOffProxy } = await attempt(response)
    expect(retryOffProxy).not.toHaveBeenCalled()
    expectNetworkGuidance(failure, response.status === 407)
    if (site === 'xm') expect(requestDiagnosticsOf(failure)?.status).toBe(response.status)
  })

  it('preserves the existing proxy decision for a 407 tunnel read failure', async () => {
    const { failure, retryOffProxy } = await attempt(unreadableProxyReply('net::ERR_TUNNEL_CONNECTION_FAILED'))
    expect(retryOffProxy).toHaveBeenCalledTimes(site === 'xm' ? 1 : 0)
    expectNetworkGuidance(failure, true)
  })

  it('keeps explicit refusals and known service outages distinct', async () => {
    const refusal = await attempt(Response.json({ code: 401, success: false }, { status: 401 }))
    expect(toAccountFailure(refusal.failure)).toMatchObject({ error: { code: 'INVALID_CREDENTIALS' } })
    const denied = await attempt(Response.json({ code: 403, success: false, message: 'denied' }, { status: 403 }))
    expect(toAccountFailure(denied.failure)).toMatchObject({ error: { code: site === 'xm' ? 'SERVER_ERROR' : 'NETWORK_ERROR' } })
    expect(JSON.stringify(toAccountFailure(denied.failure))).not.toContain('网络设置')
    for (const response of [
      new Response(portal, { status: 503, headers: { 'content-type': 'text/html' } }),
      new Response(portal, { status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } }),
    ]) {
      const { failure } = await attempt(response)
      expect(toAccountFailure(failure)).toMatchObject({ error: { code: 'SERVER_ERROR', customerMessage: networkFailureMessages.serviceUnavailable } })
    }
  })
})

it('does not call a portal rejection a bad or expired two-factor code', async () => {
  const fetchImpl = vi.fn(async () => new Response(portal, { status: 401, headers: { 'content-type': 'text/html' } }))
  const client = createNewApiClient({ fetchImpl })
  const failure = await client.completeTwoFactorLogin({ code: '123456', flowToken: 'private-flow' }).catch((cause: unknown) => cause)
  expectNetworkGuidance(failure, false)
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})

it('recognizes a portal while verifying the legacy profile before completing login', async () => {
  const paths: string[] = []
  const { client } = createSub2ApiRelayBackend({ fetchImpl: async (url) => {
    paths.push(new URL(url).pathname)
    return paths.length === 1 ? Response.json({ code: 0, data: {
      access_token: 'private-access', token_type: 'Bearer',
      user: { id: 7, username: 'member', email: login.username, status: 'active', balance: 1 },
    } }) : new Response(portal, { status: 403, headers: { 'content-type': 'text/html' } })
  } })
  const failure = await client.login(login).catch((cause: unknown) => cause)
  expect(paths).toEqual(['/api/v1/auth/login', '/api/v1/user/profile'])
  expect(client.getSessionState().authenticated).toBe(false)
  expectNetworkGuidance(failure, false)
})
