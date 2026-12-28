import { resolveInvoiceDocumentType, resolveInvoicePortalTarget } from '../invoice-portal-window'
import { isRecord } from '../input-guards'
import type { RelayBackendClient } from '../relay-backend'
import { createBillingScope, type BillingLease } from './billing-scope'
import { createInvoiceApi, InvoiceApiError, type InvoiceApi, type InvoiceApiOptions } from './invoice-api'
import type { InvoiceDefaults, InvoiceDefaultsStore } from './invoice-defaults-store'
import { invoiceCurrency, parseInvoiceOrder, parseInvoiceProfile, parseInvoiceRequest, parseList, parseMinor, type InvoiceProfile, type InvoiceRequest } from './invoice-records'
import { DocumentSaveError, type DocumentSaver } from './save-document'

const messages = {
  UNAUTHENTICATED: '登录已失效，请重新登录。',
  ACCOUNT_SWITCHED: '账号已切换，请重新查看。',
  ACCOUNT_UNAVAILABLE: '这个账号不能开票，请联系客服。',
  INVALID_INPUT: '请检查填写的开票信息。',
  UNSUPPORTED: '暂不支持这项操作。',
  CONFLICT: '开票信息有变化，请重新确认后再提交。',
  BELOW_MINIMUM: '未达到最低开票金额。',
  NOT_FOUND: '没有找到这条开票记录。',
  RATE_LIMITED: '操作太频繁，请稍后再试。',
  RESULT_UNKNOWN: '未收到结果，请先查看开票记录。',
  SAVE_FAILED: '文件没能保存，请换个位置再试。',
  NETWORK_ERROR: '网络连接失败，请检查网络后重试。',
  SERVER_ERROR: '开票服务暂时不可用，请稍后重试。',
}
type Code = keyof typeof messages
type Result<T> = { ok: true; data: T } | { ok: false; error: { code: Code; customerMessage: string; retryable: boolean } }

class InvoiceError extends Error {
  constructor(readonly code: Code) { super(messages[code]) }
}
function reject(code: Code): never { throw new InvoiceError(code) }

type InvoiceClient = Pick<RelayBackendClient, 'getActiveSiteId' | 'getSessionState' | 'getSessionRevision'>
type InvoiceEvent =
  | { type: 'invoices-changed'; sessionRevision: number }
  | { type: 'account-scope-reset'; sessionRevision: number; lease: BillingLease | null }

export interface InvoiceAdapterOptions extends Pick<InvoiceApiOptions, 'fetch' | 'authorize' | 'now' | 'timeoutMs'> {
  client: InvoiceClient
  assertReady(): void
  defaults: InvoiceDefaultsStore
  save: DocumentSaver
}

interface ProfileInput {
  clientRequestId: string
  profileId?: string
  expectedRevision?: number
  kind: InvoiceProfile['kind']
  title: string
  taxId: string
  email: string
  address: string
  phone: string
  bankName: string
  bankAccount: string
}
interface SubmitInput {
  resubmits: string | null
  clientRequestId: string
  profileId: string
  expectedProfileRevision: number
  email: string
  orderRefs: string[]
  expectedAmountMinor: number
}
/** 一次提交要发的东西，第一次就定死。没收到结果再点时原样再发，服务端认得出是同一次。 */
interface Submission {
  profileChange: Record<string, unknown> | null
  request: Record<string, unknown>
}
interface SubmissionAttempt {
  ids: Set<string>
  fingerprint: string
  pending?: Promise<InvoiceRequest>
  prepared?: Submission
}

const requestsPerPage = 20
const maximumOrders = 100
const maximumSubmissions = 50

function readObject(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!isRecord(value) || Object.keys(value).some((key) => !allowed.includes(key))) return reject('INVALID_INPUT')
  return value
}
function readText(value: unknown, required: boolean): string {
  if (value === undefined && !required) return ''
  if (typeof value !== 'string' || [...value].length > 320 || /[\u0000\r\n]/.test(value)) return reject('INVALID_INPUT')
  const text = value.trim()
  return required && text === '' ? reject('INVALID_INPUT') : text
}
function readEmail(value: unknown): string {
  const email = readText(value, true)
  return email.length <= 254 && /^[\x21-\x7e]+$/.test(email) && /^[^\s@"(),:;<>[\\\]]+@[^\s@"(),:;<>[\\\]]+\.[^\s@"(),:;<>[\\\].]+$/.test(email) ? email : reject('INVALID_INPUT')
}
function readId(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z0-9:._-]{1,200}$/.test(value) ? value : reject('INVALID_INPUT')
}
function readClientRequestId(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(value) ? value : reject('INVALID_INPUT')
}
function readRevision(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : reject('INVALID_INPUT')
}

function readProfileInput(input: unknown): ProfileInput {
  const value = readObject(input, ['clientRequestId', 'profileId', 'expectedRevision', 'kind', 'title', 'taxId', 'email', 'address', 'phone', 'bankName', 'bankAccount'])
  if (value.kind !== 'business' && value.kind !== 'personal') return reject('INVALID_INPUT')
  if ((value.profileId === undefined) !== (value.expectedRevision === undefined)) return reject('INVALID_INPUT')
  return {
    clientRequestId: readClientRequestId(value.clientRequestId),
    ...(value.profileId === undefined ? {} : { profileId: readId(value.profileId), expectedRevision: readRevision(value.expectedRevision) }),
    kind: value.kind,
    title: readText(value.title, true),
    taxId: readText(value.taxId, value.kind === 'business'),
    email: readEmail(value.email),
    address: readText(value.address, false),
    phone: readText(value.phone, false),
    bankName: readText(value.bankName, false),
    bankAccount: readText(value.bankAccount, false),
  }
}
function toProfileParams({ clientRequestId, profileId, expectedRevision, kind, title, taxId, email, address, phone, bankName, bankAccount }: ProfileInput) {
  return {
    idempotency_key: clientRequestId,
    ...(profileId === undefined ? {} : { profile_id: profileId, expected_revision: expectedRevision }),
    profile_kind: kind, title, tax_id: taxId, email, address, phone, bank_name: bankName, bank_account: bankAccount,
  }
}

function readSubmitInput(input: unknown): SubmitInput {
  const value = readObject(input, ['purpose', 'clientRequestId', 'profileId', 'expectedProfileRevision', 'email', 'type', 'orderRefs', 'expectedAmountMinor'])
  const purpose = readObject(value.purpose, ['kind', 'requestId'])
  if (value.type !== 'ordinary' && value.type !== 'special') return reject('INVALID_INPUT')
  if (purpose.kind !== 'new' && purpose.kind !== 'resubmit' && purpose.kind !== 'reissue') return reject('INVALID_INPUT')
  // 现在只开普通发票，也不能重开。界面不给入口，这里再拦一道。
  if (value.type === 'special' || purpose.kind === 'reissue') return reject('UNSUPPORTED')
  if (!Array.isArray(value.orderRefs) || value.orderRefs.length === 0 || value.orderRefs.length > maximumOrders) return reject('INVALID_INPUT')
  const orderRefs = value.orderRefs.map(readId)
  if (new Set(orderRefs).size !== orderRefs.length) return reject('INVALID_INPUT')
  return {
    resubmits: purpose.kind === 'resubmit' ? readId(purpose.requestId) : null,
    clientRequestId: readClientRequestId(value.clientRequestId),
    profileId: readId(value.profileId),
    expectedProfileRevision: readRevision(value.expectedProfileRevision),
    email: readEmail(value.email),
    orderRefs,
    expectedAmountMinor: readRevision(value.expectedAmountMinor),
  }
}
function readDefaultsChange(input: unknown): Partial<InvoiceDefaults> {
  const value = readObject(input, ['profileId', 'email', 'type'])
  if (value.type !== undefined && value.type !== 'ordinary') return reject(value.type === 'special' ? 'UNSUPPORTED' : 'INVALID_INPUT')
  return {
    ...(value.profileId === undefined ? {} : { profileId: value.profileId === null ? null : readId(value.profileId) }),
    ...(value.email === undefined ? {} : { email: value.email === null ? null : readEmail(value.email) }),
    ...(value.type === undefined ? {} : { type: value.type }),
  }
}

function resolveCode(error: unknown): Code {
  if (error instanceof InvoiceError) return error.code
  if (error instanceof DocumentSaveError) return 'SAVE_FAILED'
  if (!(error instanceof InvoiceApiError)) return 'SERVER_ERROR'
  if (error.mayHaveHappened) return 'RESULT_UNKNOWN'
  switch (error.kind) {
    case 'signed-out': return 'UNAUTHENTICATED'
    case 'account-unavailable': return 'ACCOUNT_UNAVAILABLE'
    case 'rejected': return 'INVALID_INPUT'
    case 'conflict': return 'CONFLICT'
    case 'not-found': return 'NOT_FOUND'
    case 'rate-limited': return 'RATE_LIMITED'
    case 'network': return 'NETWORK_ERROR'
    case 'server': return 'SERVER_ERROR'
  }
}

/**
 * 开票。每一张都由客户自己点提交，这里没有任何定时或自动提交；没收到结果也不自己再发。
 * 金额一律以开票服务返回的为准，客户看到的合计跟提交这一刻的不一样就停下来。
 */
export function createInvoiceAdapter({ client, assertReady, defaults: defaultsStore, save, ...network }: InvoiceAdapterOptions) {
  // 开票只跟开票服务来往，不算账号工作：换账号不等它，直接断开。
  const scope = createBillingScope(client, assertReady, { run: (operation) => operation() })
  const listeners = new Set<(event: InvoiceEvent) => void>()
  const submissions = new Set<SubmissionAttempt>()
  let open: { account: string; api: InvoiceApi } | null = null

  let submitting = 0
  function closeApi() {
    open?.api.close()
    open = null
  }
  function getApi(lease: BillingLease): InvoiceApi {
    scope.check(lease)
    const account = JSON.stringify([lease.siteId, lease.userId, lease.sessionRevision])
    if (open?.account === account) return open.api
    closeApi()
    const target = resolveInvoicePortalTarget(client.getActiveSiteId?.() ?? '')
    if (!target) return reject('UNSUPPORTED')
    const api = createInvoiceApi({ origin: target.origin, userId: lease.userId, ...network })
    open = { account, api }
    return api
  }
  /** 每次来回之后都核对账号，换了就不往下走。 */
  async function step<T>(lease: BillingLease, work: (api: InvoiceApi) => Promise<T>): Promise<T> {
    const value = await work(getApi(lease))
    scope.check(lease)
    return value
  }

  function emit(event: InvoiceEvent) {
    for (const listener of [...listeners]) {
      try { listener(structuredClone(event)) } catch { /* 观察者不能改变已经提交的结果。 */ }
    }
  }
  function changed({ sessionRevision }: BillingLease) {
    emit({ type: 'invoices-changed', sessionRevision })
  }

  async function run<T>(work: (lease: BillingLease) => Promise<T>): Promise<Result<T>> {
    let failure: unknown
    const result = await scope.run(async (lease) => {
      try { return await work(lease) } catch (error) { failure = error; throw error }
    }, true)
    if (result.ok) return result
    const code: Code = result.error.code === 'ACCOUNT_SWITCHED' || result.error.code === 'UNAUTHENTICATED' ? result.error.code : resolveCode(failure)
    return { ok: false, error: { code, customerMessage: messages[code], retryable: code === 'NETWORK_ERROR' || code === 'SERVER_ERROR' } }
  }

  async function readOrders(lease: BillingLease) {
    const answer = await step(lease, (api) => api.get('/orders'))
    return { orders: parseList(answer.orders, parseInvoiceOrder), minimumMinor: Math.max(0, parseMinor(answer.minimum_request_minor)) }
  }
  async function readProfiles(lease: BillingLease): Promise<InvoiceProfile[]> {
    return parseList((await step(lease, (api) => api.get('/profiles'))).profiles, parseInvoiceProfile)
  }
  async function readRequest(lease: BillingLease, requestId: string): Promise<InvoiceRequest> {
    const { request } = await step(lease, (api) => api.get(`/requests/${encodeURIComponent(requestId)}`))
    if (!isRecord(request)) throw new InvoiceApiError('server')
    return parseInvoiceRequest(request)
  }
  /** 动作已经做成，只是回来的样子认不出，也不能说成失败。 */
  function readActed<T>(value: unknown, parse: (value: Record<string, unknown>) => T): T {
    try {
      if (isRecord(value)) return parse(value)
    } catch { /* 下面统一按没收到结果说。 */ }
    throw new InvoiceApiError('server', true)
  }

  /** 第一次点提交时照最新的订单和抬头核对一遍，跟客户看到的不一样就停下，不悄悄改。 */
  async function prepareSubmission(lease: BillingLease, input: SubmitInput): Promise<Submission> {
    const [{ orders, minimumMinor }, profiles, earlier] = await Promise.all([
      readOrders(lease),
      readProfiles(lease),
      input.resubmits === null ? null : readRequest(lease, input.resubmits),
    ])
    if (earlier && earlier.status !== 'needs-changes') return reject('CONFLICT')
    const profile = profiles.find(({ id }) => id === input.profileId)
    if (!profile || profile.revision !== input.expectedProfileRevision) return reject('CONFLICT')
    const picked = input.orderRefs.map((ref) => orders.find(({ orderRef }) => orderRef === ref))
    if (picked.some((order) => order?.state !== 'available')) return reject('CONFLICT')
    const amounts = picked.map((order) => order?.amountMinor ?? 0)
    const total = amounts.reduce((sum, amount) => sum + amount, 0)
    if (total !== input.expectedAmountMinor) return reject('CONFLICT')
    if (total < minimumMinor) return reject('BELOW_MINIMUM')
    const { id, revision, ...fields } = profile
    return {
      profileChange: profile.email === input.email ? null : toProfileParams({ ...fields, email: input.email, profileId: id, expectedRevision: revision, clientRequestId: `${input.clientRequestId}-email` }),
      request: {
        idempotency_key: input.clientRequestId,
        profile_id: id,
        expected_profile_revision: revision,
        currency: invoiceCurrency,
        origin_refs: input.orderRefs,
        amounts_minor: amounts.map(String),
      },
    }
  }

  function submit(lease: BillingLease, input: SubmitInput): Promise<InvoiceRequest> {
    const account = [lease.siteId, lease.userId, lease.sessionRevision]
    const key = JSON.stringify([account, input.clientRequestId])
    // 抬头的版本不算内容：上一次可能已经把邮箱存进去、版本加了一，只是没收到回话。
    // 再点时照旧发原来那一份；抬头真被改过的话，开票服务会按版本拦下。
    const { expectedProfileRevision: _revision, clientRequestId: _id, ...content } = input
    const fingerprint = JSON.stringify([account, content])
    const attempts = [...submissions]
    const known = attempts.find((item) => item.ids.has(key))
    if (known && known.fingerprint !== fingerprint) return reject('CONFLICT')
    // 先登记再核对订单。重开页面可能换了编号，仍在途或没收到结果的同一份申请要沿用原来的请求。
    const matching = known ?? attempts.find((item) => item.fingerprint === fingerprint)
    if (!matching && submissions.size >= maximumSubmissions) {
      const oldest = attempts.find((item) => !item.pending)
      if (!oldest) return reject('RATE_LIMITED')
      submissions.delete(oldest)
    }
    // 每份申请只占一个位置。重复点击带来的其他编号不能挤掉原编号。
    const attempt: SubmissionAttempt = matching ?? { fingerprint, ids: new Set() }
    if (attempt.ids.size < maximumSubmissions) attempt.ids.add(key)
    if (attempt.pending) return attempt.pending
    submissions.add(attempt)
    submitting += 1
    attempt.pending = Promise.resolve().then(() => submitOnce(lease, input, attempt)).finally(() => {
      submitting -= 1
      attempt.pending = undefined
      if (!attempt.prepared) submissions.delete(attempt)
    })
    return attempt.pending
  }

  async function submitOnce(lease: BillingLease, input: SubmitInput, attempt: SubmissionAttempt): Promise<InvoiceRequest> {
    const submission = attempt.prepared ??= await prepareSubmission(lease, input)
    try {
      if (submission.profileChange) {
        const change = submission.profileChange
        const saved = await step(lease, async (api) => {
          // 邮箱没存上时发票一定还没提交，说成网络不好、可以再点，不说成“未收到结果”。
          try { return await api.act('invoices.profile.save', change) } catch (error) {
            throw error instanceof InvoiceApiError ? new InvoiceApiError(error.kind) : error
          }
        })
        const { revision } = readProfileResult(saved)
        submission.request = { ...submission.request, expected_profile_revision: revision }
        submission.profileChange = null
      }
      const value = await step(lease, (api) => api.act('invoices.request.submit', submission.request))
      const request = readActed(value.request, parseInvoiceRequest)
      attempt.prepared = undefined
      changed(lease)
      return request
    } catch (error) {
      // 明确没办成的，下次点要重新核对；说不准的留着，再点时发的还是同一份。
      const unsure = error instanceof InvoiceApiError && (error.mayHaveHappened || error.kind === 'network' || error.kind === 'server')
      if (!unsure && scope.active(lease)) attempt.prepared = undefined
      if (error instanceof InvoiceApiError && error.mayHaveHappened && scope.active(lease)) changed(lease)
      throw error
    }
  }
  function readProfileResult(value: Record<string, unknown>): InvoiceProfile {
    return readActed(isRecord(value.profile) ? value.profile : value, parseInvoiceProfile)
  }

  const service = {
    getOverview: () => run(async (lease) => {
      const [{ orders, minimumMinor }, profiles, stored] = await Promise.all([readOrders(lease), readProfiles(lease), defaultsStore.read(lease)])
      const known = profiles.some(({ id }) => id === stored.profileId)
      return {
        capabilities: {
          siteId: lease.siteId, types: ['ordinary' as const], specialRequiredFields: [],
          supportsReissue: false, supportsSendToEmail: false, supportsProfileRemoval: false,
        },
        minimumMinor,
        orders: orders.sort((left, right) => right.occurredAt.localeCompare(left.occurredAt)),
        profiles,
        defaults: { profileId: known ? stored.profileId : profiles[0]?.id ?? null, email: stored.email, type: 'ordinary' as const },
      }
    }),
    listRequests: (query?: unknown) => run(async (lease) => {
      const { cursor } = readObject(query ?? {}, ['cursor'])
      if (cursor !== undefined && (typeof cursor !== 'string' || cursor === '' || cursor.length > 1_024)) return reject('INVALID_INPUT')
      const params = new URLSearchParams({ limit: String(requestsPerPage), ...(cursor === undefined ? {} : { cursor }) })
      const answer = await step(lease, (api) => api.get(`/requests?${params}`))
      return {
        requests: parseList(answer.requests, parseInvoiceRequest),
        nextCursor: typeof answer.next_cursor === 'string' && answer.next_cursor !== '' ? answer.next_cursor : null,
      }
    }),
    saveProfile: (input: unknown) => run(async (lease) => {
      const params = toProfileParams(readProfileInput(input))
      return readProfileResult(await step(lease, (api) => api.act('invoices.profile.save', params)))
    }),
    removeProfile: () => run<never>(async () => reject('UNSUPPORTED')),
    updateDefaults: (input: unknown) => run(async (lease) => {
      const change = readDefaultsChange(input)
      return { ...await defaultsStore.update(lease, change), type: 'ordinary' as const }
    }),
    submitRequest: (input: unknown) => run((lease) => submit(lease, readSubmitInput(input))),
    withdrawRequest: (input: unknown) => run(async (lease) => {
      const value = readObject(input, ['clientRequestId', 'requestId', 'expectedRevision'])
      const params = { idempotency_key: readClientRequestId(value.clientRequestId), request_id: readId(value.requestId), expected_revision: readRevision(value.expectedRevision) }
      const answer = await step(lease, (api) => api.act('invoices.request.withdraw', params))
      changed(lease)
      return readActed(answer.request, parseInvoiceRequest)
    }),
    saveDocument: (input: unknown) => run(async (lease) => {
      const requestId = readId(readObject(input, ['requestId']).requestId)
      const { hasDocument, invoiceNumber } = await readRequest(lease, requestId)
      if (!hasDocument) return reject('NOT_FOUND')
      const content = await step(lease, (api) => api.getDocument(requestId))
      // 按文件开头认类型，认不出的不往客户电脑上写。
      const type = resolveInvoiceDocumentType(content)
      if (!type) throw new InvoiceApiError('server')
      const fileName = await save({
        defaultName: invoiceNumber ? `发票 ${invoiceNumber}` : '发票',
        extension: type === 'jpeg' ? 'jpg' : type,
        typeLabel: '发票',
        content,
      }, () => scope.check(lease))
      return fileName === null ? { saved: false as const, reason: 'canceled' as const } : { saved: true as const, fileName }
    }),
    sendDocument: () => run<never>(async () => reject('UNSUPPORTED')),
    subscribe(listener: (event: InvoiceEvent) => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }

  return {
    service,
    submitting: () => submitting,
    /** 要换账号了：正在发的一律断开，不让退出登录陪着等。没换成的话下次用时重新连。 */
    interrupt: closeApi,
    /** 换账号、登录、退出时由宿主调。 */
    resetForAccountSwitch() {
      closeApi()
      submissions.clear()
      emit({ type: 'account-scope-reset', sessionRevision: scope.revision(), lease: scope.current() })
    },
    dispose() {
      closeApi()
      submissions.clear()
      listeners.clear()
      scope.dispose()
    },
  }
}
