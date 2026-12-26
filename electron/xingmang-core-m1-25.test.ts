import { describe, expect, it } from 'vitest'
import type { UiAccountLease } from '../xingmang/core'
import type { InvoiceDomainEvent, InvoiceSubmitInput } from '../xingmang/core/invoice-contract'
import { createMockInvoiceController, type MockInvoiceOptions } from '../xingmang/core/mocks/invoice-mock'
import { createMockUsageController, type MockUsageOptions } from '../xingmang/core/mocks/usage-mock'

function createState() {
  const state = { signedIn: true, revision: 1 }
  const lease = { siteId: 'xm', userId: 7, sessionRevision: 1 } as UiAccountLease
  return {
    state,
    reader: {
      getScenario: () => 'ready' as const,
      getLease: () => state.signedIn ? lease : null,
      getSiteId: () => 'xm' as const,
      getSessionRevision: () => state.revision,
      now: () => new Date('2026-12-23T12:00:00.000Z'),
    },
  }
}

function createInvoices(options?: MockInvoiceOptions) {
  const { state, reader } = createState()
  return { state, ...createMockInvoiceController(reader, options) }
}

function createUsage(options?: MockUsageOptions) {
  const { state, reader } = createState()
  return { state, ...createMockUsageController(reader, options) }
}

const submission: InvoiceSubmitInput = {
  purpose: { kind: 'new' },
  clientRequestId: 'submit-1',
  profileId: 'mock-profile-business',
  expectedProfileRevision: 1,
  email: 'demo@example.com',
  type: 'ordinary',
  orderRefs: ['mock-order-4', 'mock-order-3'],
  expectedAmountMinor: 15_000,
}

describe('xingmang/core M1-25 invoice contract', () => {
  it('offers only ordinary invoices and no optional actions unless the server says so', async () => {
    const overview = await createInvoices().service.getOverview()
    expect(overview).toMatchObject({ ok: true, data: { capabilities: { types: ['ordinary'], supportsReissue: false, supportsSendToEmail: false, supportsProfileRemoval: false }, defaults: { type: 'ordinary' } } })
  })

  it('waits for review after a submission and holds the orders until it is withdrawn', async () => {
    const { service } = createInvoices()
    const created = await service.submitRequest(submission)
    expect(created).toMatchObject({ ok: true, data: { status: 'pending-review', amountMinor: 15_000, invoiceNumber: null, hasDocument: false } })
    if (!created.ok) return
    const held = await service.getOverview()
    expect(held.ok && held.data.orders.filter(({ state }) => state === 'held')).toHaveLength(2)
    const withdrawn = await service.withdrawRequest({ clientRequestId: 'withdraw-1', requestId: created.data.id, expectedRevision: 1 })
    expect(withdrawn).toMatchObject({ ok: true, data: { status: 'withdrawn' } })
    const released = await service.getOverview()
    expect(released.ok && released.data.orders.some(({ state }) => state === 'held')).toBe(false)
  })

  it('creates one request when a submission whose answer was lost is sent again with the same id', async () => {
    const { service, loseNextSubmitResponse } = createInvoices()
    loseNextSubmitResponse()
    expect(await service.submitRequest(submission)).toMatchObject({ ok: false, error: { code: 'RESULT_UNKNOWN' } })
    const again = await service.submitRequest(submission)
    const listed = await service.listRequests()
    expect(listed.ok && listed.data.requests).toHaveLength(1)
    expect(again.ok && listed.ok && again.data.id === listed.data.requests[0]?.id).toBe(true)
    expect(await service.submitRequest({ ...submission, email: 'other@example.com' })).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
  })

  it.each([
    ['BELOW_MINIMUM', { orderRefs: ['mock-order-3'], expectedAmountMinor: 5_000 }],
    ['CONFLICT', { expectedAmountMinor: 14_999 }],
    ['CONFLICT', { expectedProfileRevision: 2 }],
    ['CONFLICT', { orderRefs: ['mock-order-4', 'mock-order-1'], expectedAmountMinor: 10_000 }],
    ['UNSUPPORTED', { type: 'special' }],
    ['UNSUPPORTED', { purpose: { kind: 'reissue', requestId: 'x' } }],
    ['NOT_FOUND', { profileId: 'gone' }],
  ] as const)('refuses with %s and submits nothing', async (code, change) => {
    const { service } = createInvoices()
    expect(await service.submitRequest({ ...submission, ...change })).toMatchObject({ ok: false, error: { code } })
    expect(await service.listRequests()).toMatchObject({ ok: true, data: { requests: [] } })
  })

  it('stores a changed email in the profile together with the submission', async () => {
    const { service } = createInvoices()
    await service.submitRequest({ ...submission, email: 'new@example.com' })
    const overview = await service.getOverview()
    expect(overview.ok && overview.data.profiles[0]).toMatchObject({ email: 'new@example.com', revision: 2 })
  })

  it('drops an answer that arrives after switching accounts and announces the reset', async () => {
    const { service, state, resetForAccountSwitch } = createInvoices()
    const events: InvoiceDomainEvent[] = []
    const stop = service.subscribe((event) => events.push(event))
    const late = service.submitRequest(submission)
    state.revision = 2
    expect(await late).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    resetForAccountSwitch()
    expect(events).toMatchObject([{ type: 'account-scope-reset', sessionRevision: 2 }])
    stop()
    resetForAccountSwitch()
    expect(events).toHaveLength(1)
    state.signedIn = false
    expect(await service.getOverview()).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
  })
})

describe('xingmang/core M1-25 usage contract', () => {
  const span = { from: '2026-12-01', to: '2026-12-23' }

  it('lists requests only until conversations can be matched', async () => {
    const { service } = createUsage()
    expect(await service.listConversations({ span, page: 1, pageSize: 20 })).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED' } })
    expect(await service.listRequests({ span, page: 1, pageSize: 2 })).toMatchObject({ ok: true, data: { total: 7, conversationCount: null, requests: [{ recordId: '7' }, { recordId: '6' }] } })
  })

  it('keeps every total equal to the sum of the matching requests', async () => {
    const { service } = createUsage({ supportsConversations: true })
    const [overview, requests, conversations] = await Promise.all([
      service.getOverview({ span }),
      service.listRequests({ span, page: 1, pageSize: 20 }),
      service.listConversations({ span, page: 1, pageSize: 20 }),
    ])
    if (!overview.ok || !requests.ok || !conversations.ok) throw new Error('mock should answer')
    const total = requests.data.requests.reduce((sum, { amount }) => sum + amount, 0)
    const add = (rows: ReadonlyArray<{ amount: number }>) => rows.reduce((sum, { amount }) => sum + amount, 0)
    expect([overview.data.totalAmount, add(overview.data.daily), add(overview.data.bySource), add(overview.data.byModel), requests.data.totalAmount, conversations.data.totalAmount, add(conversations.data.conversations)]).toEqual(Array(7).fill(total))
  })

  it('never guesses where an unmatched request belongs or what it was charged to', async () => {
    const page = await createUsage().service.listRequests({ span, billing: 'unknown', page: 1, pageSize: 20 })
    expect(page.ok && page.data.requests).toMatchObject([{ origin: 'unmatched', conversationId: null, conversationTitle: null, billing: { kind: 'unknown' } }])
  })

  it('drops an answer that arrives after switching accounts', async () => {
    const { service, state } = createUsage()
    const late = service.getOverview({ span })
    state.revision = 2
    expect(await late).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
  })
})
