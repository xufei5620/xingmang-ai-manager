import { describe, expect, it, vi } from 'vitest'
import {
  historyCodexStartupTicketUrl,
  issueCodexStartupTicketFor,
  parseHistoryCodexStartupTicketReply,
  requestHistoryCodexStartupTicket,
  type CodexStartupTicketIssuerOptions,
} from './codex-startup-ticket'

const issuedTicket = 'H'.repeat(48)
const accessToken = 'history-access-token-value'
const ticketUrl = 'https://api.solov.cc/api/xingmang-tunnel/v1/ticket'

function jsonResponse(status: number, body: unknown, init: { url?: string } = {}): Response {
  const response = new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } })
  if (init.url !== undefined) Object.defineProperty(response, 'url', { value: init.url })
  return response
}

function issuedBody(expiresIn = 120) {
  return { success: true, message: '', data: { ticket: issuedTicket, expires_in: expiresIn } }
}

function directAuthorize<T>(call: (headers: Readonly<Record<string, string>>) => Promise<T>): Promise<T> {
  return call({ Authorization: `Bearer ${accessToken}` })
}

describe('historyCodexStartupTicketUrl', () => {
  it('points at the history site default line only', () => {
    expect(historyCodexStartupTicketUrl()).toBe(ticketUrl)
  })
})

describe('parseHistoryCodexStartupTicketReply', () => {
  it('accepts the agreed envelope and marks the ticket as issued by the history site', () => {
    expect(parseHistoryCodexStartupTicketReply(200, 'application/json', JSON.stringify(issuedBody(90)))).toEqual({
      kind: 'issued', ticket: { ticket: issuedTicket, expiresInSeconds: 90, siteId: 'solov-api' },
    })
  })

  it('treats 401 as a rejected sign-in so the caller renews once', () => {
    expect(parseHistoryCodexStartupTicketReply(401, 'application/json', '{"code":401}')).toEqual({ kind: 'rejected' })
  })

  it.each([
    [404, 'text/html', '<html></html>', 'HTTP 404'],
    [503, 'application/json', '{"success":false}', 'HTTP 503'],
    [200, 'text/html; charset=utf-8', '<!doctype html><div id="app"></div>', '回答不是代取服务的格式'],
    [200, 'application/json', 'not json', '回答不是代取服务的格式'],
    [200, 'application/json', '{"success":false,"message":"关了"}', '代取服务这次没有发票'],
    [200, 'application/json', '{"code":0,"data":{"ticket":"x"}}', '代取服务这次没有发票'],
    [200, 'application/json', JSON.stringify({ success: true, data: { ticket: 'short', expires_in: 120 } }), '凭证格式无效'],
    [200, 'application/json', JSON.stringify({ success: true, data: { ticket: issuedTicket, expires_in: 3600 } }), '凭证格式无效'],
  ])('reports status %i %s as unavailable without echoing the server text', (status, contentType, body, reason) => {
    const reply = parseHistoryCodexStartupTicketReply(status, contentType, body)
    expect(reply).toEqual({ kind: 'unavailable', reason })
  })
})

describe('requestHistoryCodexStartupTicket', () => {
  it('posts the borrowed sign-in to the fixed address without following redirects', async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse(200, issuedBody()))

    const reply = await requestHistoryCodexStartupTicket({ headers: { Authorization: `Bearer ${accessToken}` }, fetch })

    expect(reply).toMatchObject({ kind: 'issued', ticket: { ticket: issuedTicket, siteId: 'solov-api' } })
    expect(fetch).toHaveBeenCalledTimes(1)
    const [input, init] = fetch.mock.calls[0]
    expect(input).toBe(ticketUrl)
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual', credentials: 'omit', cache: 'no-store' })
    expect(init?.headers).toMatchObject({ Authorization: `Bearer ${accessToken}`, Accept: 'application/json' })
    expect(init?.signal).toBeInstanceOf(AbortSignal)
  })

  it('accepts the answer from the other line, which the line layer hands back with an empty address', async () => {
    const fetch = vi.fn(async () => jsonResponse(200, issuedBody(), { url: '' }))
    await expect(requestHistoryCodexStartupTicket({ headers: {}, fetch })).resolves.toMatchObject({ kind: 'issued' })
  })

  it.each([
    ['a redirect status', () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } })],
    ['an opaque redirect', () => { const response = new Response(null, { status: 200 }); Object.defineProperty(response, 'type', { value: 'opaqueredirect' }); return response }],
    ['an answer from another address', () => jsonResponse(200, issuedBody(), { url: 'https://elsewhere.example/api/xingmang-tunnel/v1/ticket' })],
  ])('refuses %s', async (_label, answer) => {
    const fetch = vi.fn(async () => answer())
    await expect(requestHistoryCodexStartupTicket({ headers: {}, fetch })).resolves.toEqual({ kind: 'unavailable', reason: '回答被转到了别的地址' })
  })

  it('does not read a web page answered while the service is not live', async () => {
    const cancel = vi.fn(async () => undefined)
    const page = new Response('<html>'.repeat(10_000), { status: 200, headers: { 'content-type': 'text/html' } })
    const body = page.body
    if (!body) throw new Error('expected a body')
    Object.defineProperty(body, 'cancel', { value: cancel })
    const fetch = vi.fn(async () => page)

    await expect(requestHistoryCodexStartupTicket({ headers: {}, fetch })).resolves.toEqual({ kind: 'unavailable', reason: '回答不是代取服务的格式' })
    expect(cancel).toHaveBeenCalled()
  })

  it('reports an oversized answer as unavailable', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ success: true, data: { pad: 'x'.repeat(8 * 1024) } }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }))
    const reply = await requestHistoryCodexStartupTicket({ headers: {}, fetch })
    expect(reply.kind).toBe('unavailable')
  })

  it('gives up after its own time limit', async () => {
    const fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
    }))
    await expect(requestHistoryCodexStartupTicket({ headers: {}, fetch, timeoutMs: 20 })).resolves.toEqual({ kind: 'unavailable', reason: '超时' })
  })

  it('reports a network failure as unavailable', async () => {
    const fetch = vi.fn(async () => { throw new TypeError('fetch failed') })
    await expect(requestHistoryCodexStartupTicket({ headers: {}, fetch })).resolves.toEqual({ kind: 'unavailable', reason: 'fetch failed' })
  })
})

describe('issueCodexStartupTicketFor', () => {
  function options(overrides: Partial<CodexStartupTicketIssuerOptions> = {}): CodexStartupTicketIssuerOptions {
    return {
      authorize: directAuthorize,
      fetch: vi.fn(async () => jsonResponse(200, issuedBody())),
      ...overrides,
    }
  }

  it('asks the star account client for a star-site ticket and never touches the history service', async () => {
    const star = vi.fn(async () => ({ ticket: 'S'.repeat(48), expiresInSeconds: 120 }))
    const fetch = vi.fn()
    const authorize = vi.fn()

    await expect(issueCodexStartupTicketFor('solov', options({ star, fetch, authorize }))).resolves.toEqual({
      ticket: 'S'.repeat(48), expiresInSeconds: 120, siteId: 'solov',
    })
    expect(fetch).not.toHaveBeenCalled()
    expect(authorize).not.toHaveBeenCalled()
  })

  it('asks the history service with the borrowed history sign-in', async () => {
    const fetch = vi.fn(async () => jsonResponse(200, issuedBody()))
    const star = vi.fn()

    await expect(issueCodexStartupTicketFor('solov-api', options({ fetch, star }))).resolves.toEqual({
      ticket: issuedTicket, expiresInSeconds: 120, siteId: 'solov-api',
    })
    expect(star).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledWith(ticketUrl, expect.objectContaining({ headers: expect.objectContaining({ Authorization: `Bearer ${accessToken}` }) }))
  })

  it('lets the sign-in loan renew once on 401 and retry', async () => {
    const answers = [jsonResponse(401, { code: 401 }), jsonResponse(200, issuedBody())]
    const sentAuthorization: string[] = []
    const renewingFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = init?.headers
      if (headers && !Array.isArray(headers) && !(headers instanceof Headers)) sentAuthorization.push(String(headers.Authorization))
      const next = answers.shift()
      if (!next) throw new Error('unexpected request')
      return next
    })
    async function authorize<T>(call: (headers: Readonly<Record<string, string>>) => Promise<T>, rejected: (result: T) => boolean): Promise<T> {
      const first = await call({ Authorization: 'Bearer old' })
      return rejected(first) ? call({ Authorization: 'Bearer renewed' }) : first
    }

    await expect(issueCodexStartupTicketFor('solov-api', options({ fetch: renewingFetch, authorize }))).resolves.toMatchObject({ siteId: 'solov-api' })
    expect(sentAuthorization).toEqual(['Bearer old', 'Bearer renewed'])
  })

  it('throws a plain reason, without the sign-in or the server text, when the history service is not live', async () => {
    const fetch = vi.fn(async () => new Response('<html>page</html>', { status: 404, headers: { 'content-type': 'text/html' } }))
    const error = await issueCodexStartupTicketFor('solov-api', options({ fetch })).catch((caught: unknown) => caught)

    if (!(error instanceof Error)) throw new Error('expected an error')
    expect(error.message).toBe('Codex 中文启动凭证没拿到：HTTP 404')
    expect(error.message).not.toContain(accessToken)
  })

  it('throws when the history sign-in is still not recognised after renewal', async () => {
    const fetch = vi.fn(async () => jsonResponse(401, { code: 401 }))
    await expect(issueCodexStartupTicketFor('solov-api', options({ fetch }))).rejects.toThrow('没认出当前登录')
  })

  it('passes on a failed sign-in loan', async () => {
    const authorize = vi.fn(async () => { throw new Error('当前没有可用的历史账号登录') })
    await expect(issueCodexStartupTicketFor('solov-api', options({ authorize }))).rejects.toThrow('当前没有可用的历史账号登录')
  })

  it.each(['', 'other-site', 'solov '])('has no tunnel for site %j', async (siteId) => {
    const fetch = vi.fn()
    await expect(issueCodexStartupTicketFor(siteId, options({ fetch, star: vi.fn() }))).rejects.toThrow('当前账号没有 Codex 中文启动通道')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('has no star tunnel without the star client method', async () => {
    await expect(issueCodexStartupTicketFor('solov', options())).rejects.toThrow('当前账号没有 Codex 中文启动通道')
  })
})
