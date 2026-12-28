import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { InvoiceDomainService, InvoiceSubmitInput } from '../../xingmang/core/invoice-contract'
import { createInvoiceAdapter } from './invoice'
import { createInvoiceDefaultsStore } from './invoice-defaults-store'
import type { DocumentToSave } from './save-document'

const passToken = 'desk-pass-0123456789abcdef'
const loginToken = 'login-credential-abcdef'
const now = Date.parse('2026-12-23T12:00:00.000Z')
const pdf = Buffer.from('%PDF-1.7 demo')
const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))) })

interface Call { method: string; path: string; headers: Headers; body: Record<string, unknown> | null }
type Answer = Response | Error | undefined

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}
function fault(status: number, code: string): Response {
  return json(status, { error: { code, message: `服务原文 ${passToken}` } })
}
function order(ref: string, change: Record<string, unknown> = {}) {
  return { origin_ref: ref, available_minor: '10000', held_minor: '0', issued_minor: '0', currency: 'CNY', occurred_at: '2026-12-20T06:32:00Z', status: 'available', ...change }
}
function profile(change: Record<string, unknown> = {}, data: Record<string, unknown> = {}) {
  return { profile_id: 'p-1', revision: 3, data: { profile_kind: 'business', title: '示例工作室', tax_id: '91360200MA0000000X', email: 'demo@example.com', ...data }, ...change }
}
function request(change: Record<string, unknown> = {}) {
  return {
    request_id: 'r-1', customer_ref: 'internal-customer', status: 'pending_review', invoice_type: 'ordinary', amount_minor: '20000', revision: 1, reason: '',
    profile_snapshot: { title: '示例工作室', tax_id: '91360200MA0000000X', email: 'demo@example.com' },
    lines: [{ origin_ref: 'newapi:top_up:4', amount_minor: '10000' }, { origin_ref: 'newapi:top_up:3', amount_minor: '10000' }],
    created_at: '2026-12-23T10:00:00Z', ...change,
  }
}

async function setup(site = 'solov') {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'xingmang-invoice-'))
  directories.push(directory)
  const state = { site, userId: 7, revision: 1, now }
  const server = {
    orders: [order('newapi:top_up:4', { trade_no: 'T4' }), order('newapi:top_up:3', { occurred_at: '2026-12-02T03:10:00Z' })],
    profiles: [profile()],
    requests: [request()],
    minimum: '15000',
    /** 先看这里有没有安排好的答复，没有再照正常的答。 */
    override: (_call: Call): Answer | Promise<Answer> => undefined,
  }
  const calls: Call[] = []
  const fetchMock = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input))
    const call: Call = { method: init.method ?? 'GET', path: url.pathname.replace('/invoice-api/v1/desktop', '') + url.search, headers: new Headers(init.headers), body: init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null }
    calls.push(call)
    const { signal } = init
    const cut = new Promise<never>((_resolve, reject) => { signal?.addEventListener('abort', () => reject(signal.reason), { once: true }) })
    const planned = await Promise.race([server.override(call), cut])
    if (init.signal?.aborted) throw init.signal.reason
    if (planned instanceof Error) throw planned
    if (planned) return planned
    if (call.path === '/session') return json(200, call.method === 'DELETE' ? { ok: true } : { token: passToken, expires_at: new Date(state.now + 43_200_000).toISOString(), platform: 'newapi', user: {} })
    const customerPath = call.path.replace('/invoices/customer', '')
    if (customerPath === '/orders') return json(200, { orders: server.orders, minimum_request_minor: server.minimum })
    if (customerPath === '/profiles') return json(200, { profiles: server.profiles })
    if (customerPath.startsWith('/requests?')) return json(200, { requests: server.requests, next_cursor: 'next' })
    if (customerPath === '/requests/r-1') return json(200, { request: server.requests[0] })
    if (customerPath === '/requests/r-1/document') return new Response(pdf, { status: 200 })
    if (customerPath === '/actions') {
      const params = call.body?.params as Record<string, unknown>
      if (call.body?.action_id === 'invoices.profile.save') return json(200, { run_id: 'x', value: { profile: profile({ revision: 4 }, { email: params.email }) } })
      return json(200, { run_id: 'x', value: { request: request(call.body?.action_id === 'invoices.request.withdraw' ? { status: 'withdrawn', revision: 2 } : {}) } })
    }
    throw new Error(`unexpected ${call.path}`)
  })
  const saved: DocumentToSave[] = []
  const save = vi.fn(async (document: DocumentToSave, canProceed: () => void): Promise<string | null> => {
    canProceed()
    saved.push(document)
    return 'invoice.pdf'
  })
  const authorize = vi.fn()
  const adapter = createInvoiceAdapter({
    client: {
      getActiveSiteId: () => state.site as 'solov',
      getSessionState: () => state.userId ? { authenticated: true, account: { userId: state.userId } as never } : { authenticated: false, account: null },
      getSessionRevision: () => state.revision,
    },
    assertReady: () => {},
    defaults: createInvoiceDefaultsStore(directory),
    save,
    fetch: fetchMock as unknown as typeof fetch,
    authorize: async (call) => {
      authorize()
      return call({ Authorization: `Bearer ${loginToken}` })
    },
    now: () => state.now,
  })
  // 主进程不能引界面接口，放在用例里核对两边长得一样。
  const service: InvoiceDomainService = adapter.service as unknown as InvoiceDomainService
  const actions = () => calls.filter(({ path: called }) => called.endsWith('/actions'))
  return { state, server, calls, actions, adapter, service, saved, save, authorize, fetchMock }
}

const submission: InvoiceSubmitInput = {
  purpose: { kind: 'new' }, clientRequestId: 'submit-1', profileId: 'p-1', expectedProfileRevision: 3, email: 'demo@example.com',
  type: 'ordinary', orderRefs: ['newapi:top_up:4', 'newapi:top_up:3'], expectedAmountMinor: 20_000,
}
function valueOf<T>(result: { ok: true; data: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error))
  return result.data
}

describe('invoice adapter', () => {
  it('reads what can be invoiced, with the minimum the service sets', async () => {
    const { service, server, calls } = await setup()
    server.orders.push(
      order('newapi:subscription_order:9', { trade_no: 'S9', available_minor: '0', held_minor: '9900', status: 'unavailable' }),
      order('newapi:admin_adjust:8', { available_minor: '0', issued_minor: '500', status: 'unavailable' }),
      order('newapi:top_up:2', { available_minor: '-100', status: 'refund_attention' }),
      order('newapi:top_up:1', { currency: 'USD' }),
      order('something:new:1'),
    )
    const overview = valueOf(await service.getOverview())
    expect(overview.minimumMinor).toBe(15_000)
    expect(overview.capabilities).toEqual({ siteId: 'xm', types: ['ordinary'], specialRequiredFields: [], supportsReissue: false, supportsSendToEmail: false, supportsProfileRemoval: false })
    expect(Object.fromEntries(overview.orders.map(({ orderRef, kind, state, amountMinor, topupOrderId }) => [orderRef, [kind, state, amountMinor, topupOrderId]]))).toEqual({
      'newapi:top_up:4': ['topup', 'available', 10_000, 4],
      'newapi:top_up:3': ['topup', 'available', 10_000, 3],
      'newapi:subscription_order:9': ['subscription', 'held', 9_900, null],
      'newapi:admin_adjust:8': ['adjustment', 'issued', 500, null],
      'newapi:top_up:2': ['topup', 'unavailable', 0, 2],
      'newapi:top_up:1': ['topup', 'unavailable', 0, 1],
      'something:new:1': ['other', 'available', 10_000, null],
    })
    expect(overview.profiles[0]).toMatchObject({ id: 'p-1', kind: 'business', title: '示例工作室', address: '', revision: 3 })
    expect(overview.defaults).toEqual({ profileId: 'p-1', email: null, type: 'ordinary' })
    expect(calls.filter(({ path: called }) => called === '/session')).toHaveLength(1)
  })

  it('sends the sign-in once in the body, keeps the pass in memory, and never lets either out', async () => {
    const { service, calls } = await setup()
    const results = [await service.getOverview(), await service.listRequests(), await service.submitRequest(submission)]
    const session = calls.find(({ path: called }) => called === '/session')!
    expect(session.body).toEqual({ access_token: loginToken, user_id: '7' })
    expect(session.headers.has('authorization')).toBe(false)
    for (const call of calls.filter((item) => item !== session)) {
      expect(call.headers.get('authorization')).toBe(`Bearer ${passToken}`)
      expect(JSON.stringify(call.body)).not.toContain(loginToken)
    }
    for (const call of calls) expect(call.headers.has('cookie') || call.headers.has('origin') || call.path.includes(passToken)).toBe(false)
    expect(JSON.stringify(results)).not.toMatch(new RegExp(`${passToken}|${loginToken}|internal-customer`))
  })

  it('exchanges a pass the service no longer accepts once, then gives up', async () => {
    const { service, server, calls } = await setup()
    let refusals = 1
    server.override = ({ path: called }) => called.endsWith('/orders') && refusals-- > 0 ? fault(401, 'DESKTOP_SESSION_INVALID') : undefined
    expect((await service.getOverview()).ok).toBe(true)
    refusals = 9
    expect(await service.getOverview()).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    expect(calls.filter(({ path: called }) => called.endsWith('/orders'))).toHaveLength(4)
  })

  it.each([
    [403, 'DESKTOP_ACCOUNT_UNAVAILABLE', 'ACCOUNT_UNAVAILABLE'],
    [403, 'DESKTOP_IDENTITY_UNSUPPORTED', 'ACCOUNT_UNAVAILABLE'],
    [401, 'DESKTOP_CREDENTIAL_REJECTED', 'UNAUTHENTICATED'],
    [429, 'DESKTOP_SESSION_RATE_LIMITED', 'RATE_LIMITED'],
    [503, 'DESKTOP_UPSTREAM_UNAVAILABLE', 'SERVER_ERROR'],
  ])('explains %i %s in our own words', async (status, code, expected) => {
    const { service, server } = await setup()
    server.override = ({ path: called }) => called === '/session' ? fault(status, code) : undefined
    const result = await service.getOverview()
    expect(result).toMatchObject({ ok: false, error: { code: expected } })
    expect(JSON.stringify(result)).not.toContain('服务原文')
  })

  it('submits whole orders for exactly the amounts the service reports', async () => {
    const { service, actions } = await setup()
    const events: unknown[] = []
    service.subscribe((event) => events.push(event))
    expect(valueOf(await service.submitRequest(submission))).toMatchObject({ id: 'r-1', status: 'pending-review', amountMinor: 20_000 })
    expect(actions().map(({ body }) => body)).toEqual([{ action_id: 'invoices.request.submit', params: {
      idempotency_key: 'submit-1', profile_id: 'p-1', expected_profile_revision: 3, currency: 'CNY',
      origin_refs: ['newapi:top_up:4', 'newapi:top_up:3'], amounts_minor: ['10000', '10000'],
    } }])
    expect(events).toEqual([{ type: 'invoices-changed', sessionRevision: 1 }])
  })

  it.each(['submit-1', 'submit-2'])('handles a second click with id %s only once, including the mailbox change', async (clientRequestId) => {
    const { service, adapter, calls, actions } = await setup()
    const changed = vi.fn()
    service.subscribe(changed)
    const input = { ...submission, email: 'new@example.com' }
    const first = service.submitRequest(input)
    const second = service.submitRequest({ ...input, clientRequestId })
    const count = adapter.submitting()
    const [result, duplicate] = await Promise.all([first, second])
    expect(valueOf(result).id).toBe('r-1')
    expect(duplicate).toEqual(result)
    expect(calls.filter(({ path }) => path.endsWith('/orders'))).toHaveLength(1)
    expect(calls.filter(({ path }) => path.endsWith('/profiles'))).toHaveLength(1)
    expect(actions().map(({ body }) => body?.action_id)).toEqual(['invoices.profile.save', 'invoices.request.submit'])
    expect(actions()[1]?.body?.params).toMatchObject({ idempotency_key: 'submit-1', expected_profile_revision: 4 })
    expect(changed).toHaveBeenCalledTimes(1)
    expect(count).toBe(1)
    expect(adapter.submitting()).toBe(0)
  })

  it('rejects a changed request id payload during preparation without disturbing the first submission', async () => {
    const { service, actions } = await setup()
    const [first, changed] = await Promise.all([
      service.submitRequest(submission),
      service.submitRequest({ ...submission, email: 'other@example.com' }),
    ])
    expect(first.ok).toBe(true)
    expect(changed).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect(actions().map(({ body }) => body?.action_id)).toEqual(['invoices.request.submit'])
  })

  it('allows separate orders to be submitted concurrently', async () => {
    const { service, server, adapter, actions } = await setup()
    server.minimum = '10000'
    const pending = submission.orderRefs.map((ref, index) => service.submitRequest({
      ...submission, clientRequestId: `order-${index}`, orderRefs: [ref], expectedAmountMinor: 10_000,
    }))
    expect(adapter.submitting()).toBe(2)
    expect((await Promise.all(pending)).every((result) => result.ok)).toBe(true)
    expect(actions()).toHaveLength(2)
  })

  it.each([
    ['another total', { expectedAmountMinor: 19_999 }, 'CONFLICT'],
    ['an order that is gone', { orderRefs: ['newapi:top_up:77'], expectedAmountMinor: 10_000 }, 'CONFLICT'],
    ['an older title', { expectedProfileRevision: 2 }, 'CONFLICT'],
    ['too little', { orderRefs: ['newapi:top_up:4'], expectedAmountMinor: 10_000 }, 'BELOW_MINIMUM'],
    ['a special invoice', { type: 'special' as const }, 'UNSUPPORTED'],
    ['a reissue', { purpose: { kind: 'reissue' as const, requestId: 'r-1' } }, 'UNSUPPORTED'],
    ['a resubmit of a request nobody asked to change', { purpose: { kind: 'resubmit' as const, requestId: 'r-1' } }, 'CONFLICT'],
    ['no orders', { orderRefs: [], expectedAmountMinor: 1 }, 'INVALID_INPUT'],
    ['a repeated order', { orderRefs: ['newapi:top_up:4', 'newapi:top_up:4'] }, 'INVALID_INPUT'],
    ['a bad mailbox', { email: 'demo@localhost' }, 'INVALID_INPUT'],
    ['an extra field', { amounts: [1] }, 'INVALID_INPUT'],
  ])('sends nothing for %s', async (_name, change, code) => {
    const { service, actions } = await setup()
    expect(await service.submitRequest({ ...submission, ...change } as InvoiceSubmitInput)).toMatchObject({ ok: false, error: { code } })
    expect(actions()).toEqual([])
  })

  it('resubmits a request sent back for changes', async () => {
    const { service, server, actions } = await setup()
    server.requests = [request({ status: 'needs_changes', reason: '税号不对' })]
    expect((await service.submitRequest({ ...submission, purpose: { kind: 'resubmit', requestId: 'r-1' } })).ok).toBe(true)
    expect(actions()).toHaveLength(1)
  })

  it.each([
    ['the connection drops', () => new TypeError('fetch failed')],
    ['the service breaks', () => fault(500, 'EXECUTION_FAILED')],
    ['the gateway answers with a page', () => new Response('<html>', { status: 200 })],
  ])('never resends by itself when %s, and replays the very same request when asked again', async (_name, answer) => {
    const { service, server, actions } = await setup()
    let broken = true
    server.override = ({ path: called }) => broken && called.endsWith('/actions') ? answer() : undefined
    const events: unknown[] = []
    service.subscribe((event) => events.push(event))
    expect(await service.submitRequest(submission)).toMatchObject({ ok: false, error: { code: 'RESULT_UNKNOWN', retryable: false } })
    expect(actions()).toHaveLength(1)
    expect(events).toHaveLength(1)
    broken = false
    // 那一次其实已经收到了：订单被占住了，照样能拿同一个编号问出结果。
    server.orders = []
    expect(await service.submitRequest({ ...submission, email: 'other@example.com' })).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect((await service.submitRequest(submission)).ok).toBe(true)
    expect(actions()[1]?.body).toEqual(actions()[0]?.body)
  })

  it('replays the original request after both callers lose the submission result', async () => {
    const { service, server, actions } = await setup()
    server.override = ({ body }) => body?.action_id === 'invoices.request.submit' ? new TypeError('fetch failed') : undefined
    const input = { ...submission, email: 'new@example.com' }
    const second = { ...input, clientRequestId: 'submit-2' }
    const results = await Promise.all([service.submitRequest(input), service.submitRequest(second)])
    for (const result of results) expect(result).toMatchObject({ ok: false, error: { code: 'RESULT_UNKNOWN' } })
    expect(actions()).toHaveLength(2)
    server.override = () => undefined
    server.orders = []
    expect((await service.submitRequest({ ...second, expectedProfileRevision: 4 })).ok).toBe(true)
    expect(actions()).toHaveLength(3)
    expect(actions()[2]?.body).toEqual(actions()[1]?.body)
  })

  it('uses the unresolved original when a new and the original request id are retried together', async () => {
    const { service, server, actions } = await setup()
    server.override = ({ body }) => body?.action_id === 'invoices.request.submit' ? new TypeError('fetch failed') : undefined
    expect(await service.submitRequest(submission)).toMatchObject({ ok: false, error: { code: 'RESULT_UNKNOWN' } })
    server.override = () => undefined
    const results = await Promise.all([
      service.submitRequest({ ...submission, clientRequestId: 'reopened' }),
      service.submitRequest(submission),
    ])
    expect(results.every((result) => result.ok)).toBe(true)
    expect(actions()).toHaveLength(2)
    expect(actions()[1]?.body).toEqual(actions()[0]?.body)
  })

  it('keeps the original id bound to the submitted content after a burst of duplicate ids', async () => {
    const { service, server, actions } = await setup()
    server.override = ({ body }) => body?.action_id === 'invoices.request.submit' ? new TypeError('fetch failed') : undefined
    const pending = service.submitRequest(submission)
    const duplicates = Array.from({ length: 60 }, (_, index) => service.submitRequest({ ...submission, clientRequestId: `duplicate-${index}` }))
    const results = await Promise.all([pending, ...duplicates])
    for (const result of results) expect(result).toMatchObject({ ok: false, error: { code: 'RESULT_UNKNOWN' } })
    // 另一份申请不能因为重复的编号占满了记录而挤掉原件。
    expect(await service.submitRequest({ ...submission, clientRequestId: 'other', expectedAmountMinor: 1 })).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect(await service.submitRequest({ ...submission, email: 'changed@example.com' })).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect(actions()).toHaveLength(1)
  })

  it('never evicts an active submission to accept a different one at capacity', async () => {
    const { service, adapter, actions } = await setup()
    const pending = Array.from({ length: 50 }, (_, index) => service.submitRequest({
      ...submission, clientRequestId: `order-${index}`, orderRefs: [`newapi:top_up:${index + 10}`],
    }))
    expect(adapter.submitting()).toBe(50)
    expect(await service.submitRequest(submission)).toMatchObject({ ok: false, error: { code: 'RATE_LIMITED' } })
    await Promise.all(pending)
    expect(adapter.submitting()).toBe(0)
    expect(actions()).toHaveLength(0)
    expect((await service.submitRequest(submission)).ok).toBe(true)
  })

  it('checks afresh after a clear refusal', async () => {
    const { service, server, actions } = await setup()
    server.override = ({ path: called }) => called.endsWith('/actions') ? fault(409, 'CONFLICT') : undefined
    expect(await service.submitRequest(submission)).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    server.orders = []
    expect(await service.submitRequest(submission)).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect(actions()).toHaveLength(1)
  })

  it('stores another mailbox in the title first, and submits against the new version', async () => {
    const { service, server, actions } = await setup()
    let offline = true
    server.override = ({ path: called }) => offline && called.endsWith('/actions') ? new TypeError('fetch failed') : undefined
    const input = { ...submission, email: 'new@example.com' }
    expect(await service.submitRequest(input)).toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR' } })
    offline = false
    expect((await service.submitRequest(input)).ok).toBe(true)
    const bodies = actions().map(({ body }) => body as { action_id: string; params: Record<string, unknown> })
    expect(bodies.map(({ action_id }) => action_id)).toEqual(['invoices.profile.save', 'invoices.profile.save', 'invoices.request.submit'])
    expect(bodies[1]).toEqual(bodies[0])
    expect(bodies[0]?.params).toMatchObject({ profile_id: 'p-1', expected_revision: 3, email: 'new@example.com', tax_id: '91360200MA0000000X' })
    expect(bodies[2]?.params.expected_profile_revision).toBe(4)
  })

  it('goes on with the same submission when the mailbox was stored but the answer was lost', async () => {
    const { service, server, actions } = await setup()
    let lost = true
    server.override = ({ path: called }) => lost && called.endsWith('/actions') ? new TypeError('fetch failed') : undefined
    const input = { ...submission, email: 'new@example.com' }
    expect(await service.submitRequest(input)).toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR' } })
    lost = false
    // 界面重新读过，拿到的是存过邮箱以后的版本。
    expect((await service.submitRequest({ ...input, expectedProfileRevision: 4 })).ok).toBe(true)
    expect(actions()[1]?.body).toEqual(actions()[0]?.body)
    expect(actions()).toHaveLength(3)
  })

  it('stops between two steps when the account changes', async () => {
    const { service, server, state, actions } = await setup()
    server.override = ({ body }) => {
      if (body?.action_id === 'invoices.profile.save') { state.userId = 8; state.revision = 2 }
      return undefined
    }
    expect(await service.submitRequest({ ...submission, email: 'new@example.com' })).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(actions()).toHaveLength(1)
  })

  it('drops the old pass, cuts running requests, and starts over for the next account', async () => {
    const { service, server, state, adapter, calls } = await setup()
    await service.getOverview()
    let release = () => {}
    server.override = ({ path: called }) => called.includes('/requests?') ? new Promise<Answer>((resolve) => { release = () => resolve(undefined) }) : undefined
    const pending = service.listRequests()
    await vi.waitFor(() => expect(calls.some(({ path: called }) => called.includes('/requests?'))).toBe(true))
    state.userId = 8
    state.revision = 2
    adapter.resetForAccountSwitch()
    release()
    expect(await pending).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(calls.filter(({ method }) => method === 'DELETE')).toHaveLength(1)
    server.override = () => undefined
    await service.getOverview()
    expect(calls.filter(({ path: called, method }) => called === '/session' && method === 'POST').map(({ body }) => body?.user_id)).toEqual(['7', '8'])
  })

  it('never shares a pending submission with a new account', async () => {
    const { service, state, server, adapter, actions } = await setup()
    server.override = ({ path }) => path.endsWith('/actions') ? new Promise<Answer>(() => undefined) : undefined
    const first = service.submitRequest(submission)
    await vi.waitFor(() => expect(actions()).toHaveLength(1))
    const duplicate = service.submitRequest(submission)
    state.userId = 8
    state.revision = 2
    adapter.resetForAccountSwitch()
    server.override = () => undefined
    const next = service.submitRequest(submission)
    for (const result of await Promise.all([first, duplicate])) expect(result).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect((await next).ok).toBe(true)
    expect(actions()).toHaveLength(2)
    expect(adapter.submitting()).toBe(0)
  })

  it('cuts a submission that is still waiting so that signing out does not wait for it, and can ask again afterwards', async () => {
    const { service, server, adapter, actions } = await setup()
    server.override = ({ path: called }) => called.endsWith('/actions') ? new Promise<Answer>(() => undefined) : undefined
    const pending = service.submitRequest(submission)
    await vi.waitFor(() => expect(actions()).toHaveLength(1))
    expect(adapter.submitting()).toBe(1)
    adapter.interrupt()
    expect(await pending).toMatchObject({ ok: false, error: { code: 'RESULT_UNKNOWN' } })
    expect(adapter.submitting()).toBe(0)
    server.override = () => undefined
    expect((await service.submitRequest(submission)).ok).toBe(true)
    expect(actions()[1]?.body).toEqual(actions()[0]?.body)
  })

  it('refuses to follow a redirect while carrying the pass', async () => {
    const { service, server } = await setup()
    server.override = ({ path: called }) => called.endsWith('/orders') ? new Response(null, { status: 302, headers: { Location: 'https://example.com' } }) : undefined
    expect(await service.getOverview()).toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR' } })
  })

  it('reports amounts it cannot read instead of showing zero', async () => {
    const { service, server } = await setup()
    server.orders = [order('newapi:top_up:4', { available_minor: 100 })]
    expect(await service.getOverview()).toMatchObject({ ok: false, error: { code: 'SERVER_ERROR' } })
  })

  it('lists requests page by page and shows the reason only where the customer has to act', async () => {
    const { service, server, calls } = await setup()
    server.requests = [
      request({ request_id: 'a', status: 'needs_changes', reason: '税号不对' }),
      request({ request_id: 'b', status: 'pending_review', reason: '内部备注' }),
      request({ request_id: 'c', status: 'issued', invoice_number: '2026001', pdf_ref: 'internal-file', issued_at: '2026-12-23T11:00:00Z', lines: [{ origin_ref: 'newapi:top_up:4' }, { origin_ref: 'newapi:top_up:3', excluded: true }] }),
      request({ request_id: 'd', status: 'archived', invoice_type: 'electronic' }),
    ]
    const page = valueOf(await service.listRequests({ cursor: 'after+1' }))
    expect(calls.at(-1)?.path).toContain('cursor=after%2B1')
    expect(page.nextCursor).toBe('next')
    expect(page.requests.map(({ status, reason, hasDocument, type }) => [status, reason, hasDocument, type])).toEqual([
      ['needs-changes', '税号不对', false, 'ordinary'], ['pending-review', null, false, 'ordinary'], ['issued', null, true, 'ordinary'], ['unknown', null, false, null],
    ])
    expect(page.requests[2]?.orderRefs).toEqual(['newapi:top_up:4'])
    expect(JSON.stringify(page)).not.toContain('internal')
  })

  it('withdraws, and says so when the answer is lost', async () => {
    const { service, server, actions } = await setup()
    const input = { clientRequestId: 'withdraw-1', requestId: 'r-1', expectedRevision: 1 }
    expect(valueOf(await service.withdrawRequest(input)).status).toBe('withdrawn')
    server.override = ({ path: called }) => called.endsWith('/actions') ? new TypeError('fetch failed') : undefined
    expect(await service.withdrawRequest(input)).toMatchObject({ ok: false, error: { code: 'RESULT_UNKNOWN' } })
    expect(actions()).toHaveLength(2)
  })

  it('saves titles, asking a company for its tax number', async () => {
    const { service, actions } = await setup()
    const input = { clientRequestId: 'title-1', kind: 'business' as const, title: ' 示例工作室 ', email: 'demo@example.com' }
    expect(await service.saveProfile(input)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(actions()).toEqual([])
    expect(valueOf(await service.saveProfile({ ...input, taxId: '91360200MA0000000X' })).revision).toBe(4)
    expect((actions()[0]?.body as { params: unknown }).params).toMatchObject({ idempotency_key: 'title-1', title: '示例工作室', profile_kind: 'business' })
  })

  it('writes a document only when it really is one', async () => {
    const { service, server, saved, save } = await setup()
    expect(await service.saveDocument({ requestId: 'r-1' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    server.requests = [request({ status: 'issued', invoice_number: '2026/001', pdf_ref: 'file' })]
    expect(valueOf(await service.saveDocument({ requestId: 'r-1' }))).toEqual({ saved: true, fileName: 'invoice.pdf' })
    expect(saved[0]).toMatchObject({ defaultName: '发票 2026/001', extension: 'pdf', content: pdf })
    save.mockResolvedValueOnce(null)
    expect(valueOf(await service.saveDocument({ requestId: 'r-1' }))).toEqual({ saved: false, reason: 'canceled' })
    server.override = ({ path: called }) => called.endsWith('/document') ? new Response('MZ not an invoice', { status: 200 }) : undefined
    expect(await service.saveDocument({ requestId: 'r-1' })).toMatchObject({ ok: false, error: { code: 'SERVER_ERROR' } })
    expect(save).toHaveBeenCalledTimes(2)
  })

  it('keeps defaults on this computer, apart for each account', async () => {
    const { service, state, adapter, fetchMock } = await setup()
    expect(valueOf(await service.updateDefaults({ profileId: 'p-1', email: 'bill@example.com' }))).toEqual({ profileId: 'p-1', email: 'bill@example.com', type: 'ordinary' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(valueOf(await service.getOverview()).defaults.email).toBe('bill@example.com')
    expect(await service.updateDefaults({ type: 'special' })).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED' } })
    state.userId = 8
    state.revision = 2
    adapter.resetForAccountSwitch()
    expect(valueOf(await service.getOverview()).defaults.email).toBeNull()
  })

  it('offers no reissue, mailing or removal, and nothing when signed out', async () => {
    const { service, state, fetchMock } = await setup()
    expect(await service.sendDocument({ requestId: 'r-1' })).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED' } })
    expect(await service.removeProfile({ profileId: 'p-1', expectedRevision: 3 })).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED' } })
    state.userId = 0
    expect(await service.getOverview()).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
