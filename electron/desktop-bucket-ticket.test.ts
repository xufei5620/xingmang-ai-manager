import { describe, expect, it, vi } from 'vitest'
import { DesktopBucketUnavailableError, desktopPackageBucketOrigin } from './desktop-package-bucket'
import {
  createDesktopBucketTicketSigner, DesktopBucketAccessDeniedByServiceError, desktopBucketTicketServiceUrls,
  parseDesktopBucketTicketReply, requestDesktopBucketTicket, type DesktopBucketTicketReply,
} from './desktop-bucket-ticket'

// Nothing here reaches the ticket service or the bucket: every request goes to a fake fetch.
const key = 'xingmang/offline/claude/windows-x64/sha256-abc/Claude-x64.msix'
const otherKey = 'chatgpt/windows-x64/26.1003.4512.0/ChatGPT-x64.msix'
const now = Date.parse('2026-12-14T00:00:00.000Z')
const later = new Date(now + 6 * 3600_000).toISOString()

function signedUrl(objectKey: string, signature = 'sig'): string {
  return `${desktopPackageBucketOrigin}/${objectKey}?q-sign-algorithm=sha1&q-ak=AKID&q-sign-time=1%3B2&q-key-time=1%3B2&q-header-list=host&q-url-param-list=&q-signature=${signature}`
}

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
}

function issued(keys: readonly string[], signature = 'sig', expiresAt = later): Response {
  return jsonResponse(200, { expiresAt, urls: Object.fromEntries(keys.map((objectKey) => [objectKey, signedUrl(objectKey, signature)])) })
}

describe('desktop bucket ticket replies', () => {
  it('reads the issued urls for exactly the keys asked for', () => {
    const reply = parseDesktopBucketTicketReply(200, JSON.stringify({ expiresAt: later, urls: { [key]: signedUrl(key), extra: 'ignored' } }), [key], now)
    expect(reply).toEqual({ kind: 'issued', expiresAt: Date.parse(later), urls: new Map([[key, signedUrl(key)]]) })
  })

  it('reads the two refusals the service promises', () => {
    expect(parseDesktopBucketTicketReply(401, '{"code":"login-required"}', [key], now)).toEqual({ kind: 'rejected', code: 'login-required' })
    expect(parseDesktopBucketTicketReply(402, '{"code":"balance-empty"}', [key], now)).toEqual({ kind: 'rejected', code: 'balance-empty' })
  })

  it.each([
    ['a 401 without the agreed code', 401, '{"code":"other"}'],
    ['a 402 without a body', 402, ''],
    ['a missing service', 404, '<html>Not Found</html>'],
    ['a rate limit', 429, '{"code":"rate-limited"}'],
    ['unset secrets', 503, '{"code":"account-unavailable"}'],
    ['a body that is not JSON', 200, 'not json'],
    ['an array', 200, '[]'],
    ['no expiry', 200, JSON.stringify({ urls: { [key]: signedUrl(key) } })],
    ['an expiry in the past', 200, JSON.stringify({ expiresAt: new Date(now - 1000).toISOString(), urls: { [key]: signedUrl(key) } })],
    ['no urls', 200, JSON.stringify({ expiresAt: later })],
    ['a missing key', 200, JSON.stringify({ expiresAt: later, urls: { [otherKey]: signedUrl(otherKey) } })],
    ['a url that is not text', 200, JSON.stringify({ expiresAt: later, urls: { [key]: 42 } })],
    ['an oversized url', 200, JSON.stringify({ expiresAt: later, urls: { [key]: `${signedUrl(key)}${'a'.repeat(4096)}` } })],
  ] as const)('treats %s as the service being unavailable', (_label, status, body) => {
    expect(parseDesktopBucketTicketReply(status, body, [key], now).kind).toBe('unavailable')
  })
})

describe('desktop bucket ticket requests', () => {
  it('posts the keys with the lent headers to the fixed address and refuses redirects', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => issued([key]))
    const reply = await requestDesktopBucketTicket({
      url: desktopBucketTicketServiceUrls.xm, headers: { Authorization: 'Bearer token', 'New-Api-User': '42' }, keys: [key], fetch, now: () => now,
    })
    expect(reply.kind).toBe('issued')
    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, init] = fetch.mock.calls[0]
    expect(url).toBe('https://docs-new.solov.cc/api/bucket-ticket')
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual', credentials: 'omit', cache: 'no-store', body: JSON.stringify({ keys: [key] }) })
    const headers = new Headers(init?.headers)
    expect(headers.get('authorization')).toBe('Bearer token')
    expect(headers.get('new-api-user')).toBe('42')
    expect(headers.get('content-type')).toBe('application/json')
  })

  it('uses the history site address for the history package', () => {
    expect(desktopBucketTicketServiceUrls).toEqual({ xm: 'https://docs-new.solov.cc/api/bucket-ticket', api: 'https://docs-sub.solov.cc/api/bucket-ticket' })
  })

  it('never sends the credentials anywhere else', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => issued([key]))
    await expect(requestDesktopBucketTicket({ url: 'https://docs-new.solov.cc.evil.example/api/bucket-ticket', headers: { Authorization: 'Bearer token' }, keys: [key], fetch }))
      .rejects.toThrow('不在允许的范围内')
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([
    ['a redirect status', async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/' } })],
    ['an opaque redirect', async () => Object.defineProperty(new Response(null, { status: 200 }), 'type', { value: 'opaqueredirect' })],
    ['a response from another address', async () => Object.defineProperty(issued([key]), 'url', { value: 'https://evil.example/api/bucket-ticket' })],
    ['a network failure', async () => { throw new TypeError('fetch failed') }],
    ['an oversized body', async () => new Response('x'.repeat(65 * 1024), { status: 200 })],
  ] as const)('reports %s as unavailable instead of throwing', async (_label, respond) => {
    const fetch = vi.fn<typeof globalThis.fetch>(respond)
    const reply = await requestDesktopBucketTicket({ url: desktopBucketTicketServiceUrls.api, headers: { Authorization: 'Bearer token' }, keys: [key], fetch })
    expect(reply.kind).toBe('unavailable')
  })

  it('judges the expiry by the service clock when the computer clock runs hours ahead', async () => {
    // 客户电脑的钟快了 8 小时，服务发的是 6 小时的地址：按服务回答里的时间算还剩 6 小时，折成本机的钟记下。
    const skewed = now + 8 * 3600_000
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(
      JSON.stringify({ expiresAt: later, urls: { [key]: signedUrl(key) } }),
      { status: 200, headers: { 'content-type': 'application/json', date: new Date(now).toUTCString() } },
    ))
    const reply = await requestDesktopBucketTicket({ url: desktopBucketTicketServiceUrls.xm, headers: {}, keys: [key], fetch, now: () => skewed })
    expect(reply).toEqual({ kind: 'issued', expiresAt: skewed + 6 * 3600_000, urls: new Map([[key, signedUrl(key)]]) })
  })

  it('still refuses an expiry the service clock already passed, whatever the computer clock says', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(
      JSON.stringify({ expiresAt: later, urls: { [key]: signedUrl(key) } }),
      { status: 200, headers: { 'content-type': 'application/json', date: new Date(now + 7 * 3600_000).toUTCString() } },
    ))
    const reply = await requestDesktopBucketTicket({ url: desktopBucketTicketServiceUrls.xm, headers: {}, keys: [key], fetch, now: () => now })
    expect(reply.kind).toBe('unavailable')
  })

  it('gives up after the time limit', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>((_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    }))
    const reply = await requestDesktopBucketTicket({ url: desktopBucketTicketServiceUrls.xm, headers: {}, keys: [key], fetch, timeoutMs: 20 })
    expect(reply).toEqual({ kind: 'unavailable', reason: '临时地址服务超时' })
  })

  it('passes the customer\'s cancel through', async () => {
    const controller = new AbortController()
    const fetch = vi.fn<typeof globalThis.fetch>((_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    }))
    const reply = requestDesktopBucketTicket({ url: desktopBucketTicketServiceUrls.xm, headers: {}, keys: [key], fetch, signal: controller.signal })
    controller.abort(new Error('下载已取消'))
    await expect(reply).rejects.toThrow('下载已取消')
  })
})

interface SignerHarness {
  fetch: ReturnType<typeof vi.fn<typeof globalThis.fetch>>
  scope: { current: string | null }
  clock: { current: number }
  unavailable: string[]
  /** The next loans fail with these, as when the account is switching. */
  lendFailures: Error[]
  /** What the signer told the account side counts as "the service did not recognise this login". */
  rejectedChecks: Array<(result: DesktopBucketTicketReply) => boolean>
  signer: ReturnType<typeof createDesktopBucketTicketSigner>
}

function signerHarness(respond: (keys: string[], call: number) => Response | Promise<Response>, site: 'xm' | 'api' = 'xm'): SignerHarness {
  const scope = { current: 'xm:42' as string | null }
  const clock = { current: now }
  const unavailable: string[] = []
  const lendFailures: Error[] = []
  const rejectedChecks: Array<(result: DesktopBucketTicketReply) => boolean> = []
  let calls = 0
  const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
    calls += 1
    const body = JSON.parse(String(init?.body)) as { keys: string[] }
    return respond(body.keys, calls)
  })
  // Mirrors withServiceAuthorization: lend the login, and on a rejection renew it once and ask again.
  async function authorize<T>(call: (headers: Readonly<Record<string, string>>) => Promise<T>, rejected: (result: T) => boolean): Promise<T> {
    rejectedChecks.push(rejected as unknown as (result: DesktopBucketTicketReply) => boolean)
    const failure = lendFailures.shift()
    if (failure) throw failure
    const result = await call({ Authorization: 'Bearer first' })
    if (!rejected(result)) return result
    return call({ Authorization: 'Bearer renewed' })
  }
  const signer = createDesktopBucketTicketSigner({
    site, fetch, accountScope: () => scope.current, authorize, now: () => clock.current, onUnavailable: (reason) => unavailable.push(reason),
  })
  return { fetch, scope, clock, unavailable, lendFailures, rejectedChecks, signer }
}

describe('desktop bucket ticket signer', () => {
  it('asks once per file and reuses the url until it is close to expiry', async () => {
    const harness = signerHarness((keys, call) => issued(keys, `sig-${call}`))
    await expect(harness.signer.signedUrlFor(key, { renew: false })).resolves.toBe(signedUrl(key, 'sig-1'))
    await expect(harness.signer.signedUrlFor(key, { renew: false })).resolves.toBe(signedUrl(key, 'sig-1'))
    expect(harness.fetch).toHaveBeenCalledTimes(1)
    expect(harness.fetch.mock.calls[0][0]).toBe(desktopBucketTicketServiceUrls.xm)

    harness.clock.current = now + 5.6 * 3600_000
    await expect(harness.signer.signedUrlFor(key, { renew: false })).resolves.toBe(signedUrl(key, 'sig-2'))
    expect(harness.fetch).toHaveBeenCalledTimes(2)
  })

  it('forgets the old account URLs when another account requests a file', async () => {
    const harness = signerHarness((keys, call) => issued(keys, `sig-${call}`))
    await harness.signer.signedUrlFor(key, { renew: false })
    harness.scope.current = 'xm:43'
    await harness.signer.signedUrlFor(otherKey, { renew: false })
    harness.scope.current = 'xm:42'

    await expect(harness.signer.signedUrlFor(key, { renew: false })).resolves.toBe(signedUrl(key, 'sig-3'))
    expect(harness.fetch).toHaveBeenCalledTimes(3)
  })

  it('evicts the least recently used URL after 256 distinct files', async () => {
    const harness = signerHarness((keys, call) => issued(keys, `sig-${call}`))
    const read = (index: number) => harness.signer.signedUrlFor(`${key}-${index}`, { renew: false })
    for (let index = 0; index < 256; index++) await read(index)
    await read(0)
    await read(256)

    await expect(read(0)).resolves.toBe(signedUrl(`${key}-0`, 'sig-1'))
    await expect(read(1)).resolves.toBe(signedUrl(`${key}-1`, 'sig-258'))
    expect(harness.fetch).toHaveBeenCalledTimes(258)
  })

  it('keeps using the bucket on a computer whose clock runs hours ahead', async () => {
    // 服务的钟是 now，客户电脑的钟快了 8 小时；服务发的是 6 小时的地址。
    const harness = signerHarness((keys) => {
      const response = issued(keys)
      response.headers.set('date', new Date(now).toUTCString())
      return response
    })
    harness.clock.current = now + 8 * 3600_000
    await expect(harness.signer.signedUrlFor(key, { renew: false })).resolves.toBe(signedUrl(key))
    // 本机的钟又走了 5 小时：服务那边还剩 1 小时，比 30 分钟的余量多，照旧用记着的那个。
    harness.clock.current += 5 * 3600_000
    await expect(harness.signer.signedUrlFor(key, { renew: false })).resolves.toBe(signedUrl(key))
    expect(harness.fetch).toHaveBeenCalledTimes(1)
    expect(harness.unavailable).toEqual([])
  })

  it('asks the history site for the history package', async () => {
    const harness = signerHarness((keys) => issued(keys), 'api')
    await harness.signer.signedUrlFor(key, { renew: false })
    expect(harness.fetch.mock.calls[0][0]).toBe(desktopBucketTicketServiceUrls.api)
  })

  it('drops the remembered url when the bucket refused it', async () => {
    const harness = signerHarness((keys, call) => issued(keys, `sig-${call}`))
    await harness.signer.signedUrlFor(key, { renew: false })
    await expect(harness.signer.signedUrlFor(key, { renew: true })).resolves.toBe(signedUrl(key, 'sig-2'))
    expect(harness.fetch).toHaveBeenCalledTimes(2)
  })

  it('shares one request between downloads of the same file', async () => {
    let release: (response: Response) => void = () => undefined
    const harness = signerHarness(() => new Promise<Response>((resolve) => { release = resolve }))
    const first = harness.signer.signedUrlFor(key, { renew: false })
    const second = harness.signer.signedUrlFor(key, { renew: false })
    await vi.waitFor(() => expect(harness.fetch).toHaveBeenCalledTimes(1))
    release(issued([key]))
    await expect(Promise.all([first, second])).resolves.toEqual([signedUrl(key), signedUrl(key)])
  })

  it('lets one download stop without failing the other waiting on the same request', async () => {
    let release: (response: Response) => void = () => undefined
    const harness = signerHarness(() => new Promise<Response>((resolve) => { release = resolve }))
    const controller = new AbortController()
    const stopped = harness.signer.signedUrlFor(key, { renew: false, signal: controller.signal })
    const kept = harness.signer.signedUrlFor(key, { renew: false })
    await vi.waitFor(() => expect(harness.fetch).toHaveBeenCalledTimes(1))
    controller.abort(new Error('下载已取消'))
    await expect(stopped).rejects.toThrow('下载已取消')
    release(issued([key]))
    await expect(kept).resolves.toBe(signedUrl(key))
  })

  it('falls back to the public address while the service is not there, and asks again later', async () => {
    const harness = signerHarness((keys, call) => call === 1 ? new Response('Not Found', { status: 404 }) : issued(keys))
    await expect(harness.signer.signedUrlFor(key, { renew: false })).resolves.toBeNull()
    await expect(harness.signer.signedUrlFor(otherKey, { renew: false })).resolves.toBeNull()
    expect(harness.fetch).toHaveBeenCalledTimes(1)
    expect(harness.unavailable).toEqual(['HTTP 404'])

    harness.clock.current = now + 5 * 60_000 + 1
    await expect(harness.signer.signedUrlFor(otherKey, { renew: false })).resolves.toBe(signedUrl(otherKey))
    expect(harness.fetch).toHaveBeenCalledTimes(2)
  })

  it('keeps the bucket closed when the service says there is no login or no balance', async () => {
    for (const [status, code] of [[401, 'login-required'], [402, 'balance-empty']] as const) {
      const harness = signerHarness(() => jsonResponse(status, { code }))
      const failure = await harness.signer.signedUrlFor(key, { renew: false }).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(DesktopBucketAccessDeniedByServiceError)
      expect(failure).toBeInstanceOf(DesktopBucketUnavailableError)
      expect((failure as DesktopBucketAccessDeniedByServiceError).code).toBe(code)
    }
  })

  it('lets the account side renew the login once when the service did not recognise it', async () => {
    const harness = signerHarness((keys, call) => call === 1 ? jsonResponse(401, { code: 'login-required' }) : issued(keys))
    await expect(harness.signer.signedUrlFor(key, { renew: false })).resolves.toBe(signedUrl(key))
    expect(new Headers(harness.fetch.mock.calls[1][1]?.headers).get('authorization')).toBe('Bearer renewed')
    const rejected = harness.rejectedChecks[0]
    expect(rejected({ kind: 'rejected', code: 'login-required' })).toBe(true)
    expect(rejected({ kind: 'rejected', code: 'balance-empty' })).toBe(false)
    expect(rejected({ kind: 'unavailable', reason: 'HTTP 503' })).toBe(false)
  })

  it('does not use the bucket without a login', async () => {
    const harness = signerHarness((keys) => issued(keys))
    harness.scope.current = null
    await expect(harness.signer.signedUrlFor(key, { renew: false })).rejects.toBeInstanceOf(DesktopBucketUnavailableError)
    expect(harness.fetch).not.toHaveBeenCalled()
  })

  it('throws away an answer that arrived after the account changed', async () => {
    let release: (response: Response) => void = () => undefined
    const harness = signerHarness(() => new Promise<Response>((resolve) => { release = resolve }))
    const asked = harness.signer.signedUrlFor(key, { renew: false })
    await vi.waitFor(() => expect(harness.fetch).toHaveBeenCalledTimes(1))
    harness.scope.current = 'xm:43'
    release(issued([key]))
    await expect(asked).rejects.toThrow('换了账号')
  })

  it('does not hand one account\'s url to the next', async () => {
    const harness = signerHarness((keys, call) => issued(keys, `sig-${call}`))
    await harness.signer.signedUrlFor(key, { renew: false })
    harness.scope.current = 'xm:43'
    await expect(harness.signer.signedUrlFor(key, { renew: false })).resolves.toBe(signedUrl(key, 'sig-2'))
  })

  it('treats a login it cannot borrow as the service being unavailable', async () => {
    const harness = signerHarness((keys) => issued(keys))
    harness.lendFailures.push(new Error('正在切换账号'))
    await expect(harness.signer.signedUrlFor(key, { renew: false })).resolves.toBeNull()
    expect(harness.unavailable[0]).toContain('正在切换账号')
    expect(harness.fetch).not.toHaveBeenCalled()
  })
})
