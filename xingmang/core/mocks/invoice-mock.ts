import { uiErr, uiOk, type UiAccountLease, type UiResult } from '../common'
import type {
  InvoiceCapabilities,
  InvoiceDefaults,
  InvoiceDomainEvent,
  InvoiceDomainService,
  InvoiceErrorCode,
  InvoiceOrder,
  InvoiceProfile,
  InvoiceRequest,
  InvoiceRequestStatus,
  InvoiceSaveProfileInput,
  InvoiceSubmitInput,
} from '../invoice-contract'
import type { MockBillingStateReader } from './billing-mock'

export interface MockInvoiceOptions {
  /** 缺省是只有普通发票，跟现在的开票服务一样。 */
  readonly capabilities?: Partial<Omit<InvoiceCapabilities, 'siteId'>>
}

export interface MockInvoiceController {
  readonly service: InvoiceDomainService
  /** 下一次提交已经收到，但不给回音。 */
  loseNextSubmitResponse(): void
  /** 当作财务审过了。 */
  review(requestId: string, status: InvoiceRequestStatus, change?: Partial<InvoiceRequest>): void
  resetForAccountSwitch(): void
}

const minimumMinor = 10_000
const requestsPerPage = 20
const errorMessages: Readonly<Partial<Record<InvoiceErrorCode, string>>> = {
  UNAUTHENTICATED: '请先登录',
  ACCOUNT_SWITCHED: '账号已切换，请重新操作',
  CONFLICT: '开票信息有变化，请重新确认',
  BELOW_MINIMUM: '未达到最低开票金额',
  NOT_FOUND: '没有找到这条记录',
  UNSUPPORTED: '当前账号不支持此操作',
  RESULT_UNKNOWN: '未收到结果，请先查看开票记录',
}

function fail<T>(code: InvoiceErrorCode): UiResult<T, InvoiceErrorCode> {
  return uiErr(code, errorMessages[code] ?? '操作失败，请重试')
}

function buildOrders(): InvoiceOrder[] {
  const order = (id: number, amountMinor: number, occurredAt: string, change: Partial<InvoiceOrder> = {}): InvoiceOrder => ({
    orderRef: `mock-order-${id}`,
    kind: 'topup',
    state: 'available',
    planTitle: null,
    amountMinor,
    occurredAt,
    tradeNo: `MOCK${id}`,
    topupOrderId: id,
    ...change,
  })
  return [
    order(4, 10_000, '2026-12-20T06:32:00.000Z'),
    order(3, 5_000, '2026-12-02T03:10:00.000Z'),
    order(2, 9_900, '2026-10-28T12:01:00.000Z', { kind: 'subscription', planTitle: '示例套餐', topupOrderId: null }),
    order(1, 0, '2026-10-02T12:01:00.000Z', { state: 'unavailable' }),
  ]
}

function buildProfiles(): InvoiceProfile[] {
  const details = { address: '', phone: '', bankName: '', bankAccount: '', revision: 1, email: 'demo@example.com' }
  return [
    { id: 'mock-profile-business', kind: 'business', title: '示例工作室', taxId: '91360200MA0000000X', ...details },
    { id: 'mock-profile-personal', kind: 'personal', title: '个人', taxId: '', ...details },
  ]
}

export function createMockInvoiceController(state: MockBillingStateReader, options: MockInvoiceOptions = {}): MockInvoiceController {
  const listeners = new Set<(event: InvoiceDomainEvent) => void>()
  let orders = buildOrders()
  let profiles = buildProfiles()
  let requests: InvoiceRequest[] = []
  let defaults: InvoiceDefaults = { profileId: 'mock-profile-business', email: null, type: 'ordinary' }
  let submitted = new Map<string, { readonly fingerprint: string; readonly requestId: string }>()
  let nextId = 1
  let losesNextResponse = false

  function capabilities(): InvoiceCapabilities {
    return {
      types: ['ordinary'],
      specialRequiredFields: [],
      supportsReissue: false,
      supportsSendToEmail: false,
      supportsProfileRemoval: false,
      ...options.capabilities,
      siteId: state.getSiteId(),
    }
  }

  function changed() {
    for (const listener of listeners) listener({ type: 'invoices-changed', sessionRevision: state.getSessionRevision() })
  }

  /** 等一拍再答，这一拍里换了账号就作废。 */
  async function run<T>(work: () => UiResult<T, InvoiceErrorCode>): Promise<UiResult<T, InvoiceErrorCode>> {
    if (!state.getLease()) return fail('UNAUTHENTICATED')
    const revision = state.getSessionRevision()
    await Promise.resolve()
    return revision === state.getSessionRevision() ? work() : fail('ACCOUNT_SWITCHED')
  }

  function setOrders(refs: ReadonlyArray<string>, next: InvoiceOrder['state']) {
    orders = orders.map((order) => refs.includes(order.orderRef) ? { ...order, state: next } : order)
  }

  function replaceRequest(next: InvoiceRequest): InvoiceRequest {
    requests = requests.map((request) => request.id === next.id ? next : request)
    changed()
    return next
  }

  function saveProfile(input: InvoiceSaveProfileInput): UiResult<InvoiceProfile, InvoiceErrorCode> {
    const { clientRequestId: _clientRequestId, expectedRevision, profileId, ...fields } = input
    if (fields.title.trim() === '' || fields.email.trim() === '') return fail('INVALID_INPUT')
    const previous = profiles.find(({ id }) => id === profileId)
    if (profileId !== undefined && !previous) return fail('NOT_FOUND')
    if (previous && previous.revision !== expectedRevision) return fail('CONFLICT')
    const saved: InvoiceProfile = { taxId: '', address: '', phone: '', bankName: '', bankAccount: '', ...fields, id: previous?.id ?? `mock-profile-${nextId++}`, revision: (previous?.revision ?? 0) + 1 }
    profiles = previous ? profiles.map((profile) => profile.id === saved.id ? saved : profile) : [...profiles, saved]
    return uiOk(saved)
  }

  function submit(input: InvoiceSubmitInput): UiResult<InvoiceRequest, InvoiceErrorCode> {
    const { purpose, orderRefs } = input
    const fingerprint = JSON.stringify(input)
    const earlier = submitted.get(input.clientRequestId)
    const earlierRequest = requests.find(({ id }) => id === earlier?.requestId)
    if (earlier) return earlier.fingerprint === fingerprint && earlierRequest ? uiOk(earlierRequest) : fail('CONFLICT')
    if (!capabilities().types.includes(input.type) || (purpose.kind === 'reissue' && !capabilities().supportsReissue)) return fail('UNSUPPORTED')
    const profile = profiles.find(({ id }) => id === input.profileId)
    if (!profile) return fail('NOT_FOUND')
    if (profile.revision !== input.expectedProfileRevision) return fail('CONFLICT')
    if (input.type === 'special' && profile.kind !== 'business') return fail('INVALID_INPUT')
    const picked = orders.filter(({ orderRef }) => orderRefs.includes(orderRef))
    const total = picked.reduce((sum, { amountMinor }) => sum + amountMinor, 0)
    const reusable = purpose.kind !== 'new'
    if (picked.length === 0 || picked.length !== orderRefs.length) return fail('INVALID_INPUT')
    if (picked.some((order) => order.state !== 'available' && !(reusable && order.state !== 'unavailable')) || total !== input.expectedAmountMinor) return fail('CONFLICT')
    if (purpose.kind === 'new' && total < minimumMinor) return fail('BELOW_MINIMUM')
    if (profile.email !== input.email) profiles = profiles.map((other) => other.id === profile.id ? { ...other, email: input.email, revision: other.revision + 1 } : other)
    const created: InvoiceRequest = {
      id: `mock-request-${nextId++}`,
      status: 'pending-review',
      type: input.type,
      title: profile.title,
      taxId: profile.taxId,
      email: input.email,
      amountMinor: total,
      orderRefs,
      invoiceNumber: null,
      hasDocument: false,
      reissueRequested: false,
      reason: null,
      revision: 1,
      createdAt: (state.now?.() ?? new Date()).toISOString(),
      issuedAt: null,
    }
    requests = [created, ...requests.map((request) => purpose.kind === 'reissue' && request.id === purpose.requestId ? { ...request, reissueRequested: true } : request)]
    submitted.set(input.clientRequestId, { fingerprint, requestId: created.id })
    setOrders(orderRefs, 'held')
    changed()
    if (!losesNextResponse) return uiOk(created)
    losesNextResponse = false
    return fail('RESULT_UNKNOWN')
  }

  const service: InvoiceDomainService = {
    getOverview: () => run(() => uiOk({ capabilities: capabilities(), minimumMinor, orders, profiles, defaults })),
    listRequests: (query) => run(() => {
      const start = Number(query?.cursor ?? 0)
      const end = start + requestsPerPage
      return uiOk({ requests: requests.slice(start, end), nextCursor: end < requests.length ? String(end) : null })
    }),
    saveProfile: (input) => run(() => saveProfile(input)),
    removeProfile: ({ profileId, expectedRevision }) => run(() => {
      if (!capabilities().supportsProfileRemoval) return fail('UNSUPPORTED')
      const profile = profiles.find(({ id }) => id === profileId)
      if (!profile) return fail('NOT_FOUND')
      if (profile.revision !== expectedRevision) return fail('CONFLICT')
      profiles = profiles.filter(({ id }) => id !== profileId)
      if (defaults.profileId === profileId) defaults = { ...defaults, profileId: profiles[0]?.id ?? null }
      return uiOk({ removed: true })
    }),
    updateDefaults: (input) => run(() => {
      defaults = { ...defaults, ...input }
      return uiOk(defaults)
    }),
    submitRequest: (input) => run(() => submit(input)),
    withdrawRequest: ({ requestId, expectedRevision }) => run(() => {
      const request = requests.find(({ id }) => id === requestId)
      if (!request) return fail('NOT_FOUND')
      if (request.revision !== expectedRevision || !(request.status === 'pending-review' || request.status === 'approved')) return fail('CONFLICT')
      setOrders(request.orderRefs, 'available')
      return uiOk(replaceRequest({ ...request, status: 'withdrawn', revision: request.revision + 1 }))
    }),
    saveDocument: ({ requestId }) => run(() => requests.some(({ id, hasDocument }) => id === requestId && hasDocument) ? uiOk({ saved: true, fileName: '示例发票.pdf' }) : fail('NOT_FOUND')),
    sendDocument: ({ requestId }) => run(() => {
      if (!capabilities().supportsSendToEmail) return fail('UNSUPPORTED')
      const request = requests.find(({ id }) => id === requestId)
      return request?.hasDocument ? uiOk({ sentTo: request.email }) : fail('NOT_FOUND')
    }),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }

  return {
    service,
    loseNextSubmitResponse() {
      losesNextResponse = true
    },
    review(requestId, status, change = {}) {
      const request = requests.find(({ id }) => id === requestId)
      if (!request) return
      setOrders(request.orderRefs, status === 'issued' ? 'issued' : status === 'rejected' || status === 'voided' ? 'available' : 'held')
      replaceRequest({ ...request, status, revision: request.revision + 1, ...change })
    },
    resetForAccountSwitch() {
      orders = buildOrders()
      profiles = buildProfiles()
      requests = []
      submitted = new Map()
      defaults = { profileId: 'mock-profile-business', email: null, type: 'ordinary' }
      losesNextResponse = false
      const lease: UiAccountLease | null = state.getLease()
      for (const listener of listeners) listener({ type: 'account-scope-reset', sessionRevision: state.getSessionRevision(), lease })
    },
  }
}
