import { readBoundedResponseBytes } from '../bounded-response'
import { isRecord } from '../input-guards'
import { invoiceDocumentMaxBytes } from '../invoice-portal-window'

export type InvoiceFailureKind = 'signed-out' | 'account-unavailable' | 'rejected' | 'conflict' | 'not-found' | 'rate-limited' | 'network' | 'server'

/** message 只写我们自己的话：服务返回的原文、地址和令牌都不带出来。 */
export class InvoiceApiError extends Error {
  constructor(
    readonly kind: InvoiceFailureKind,
    /** 请求已经发出去、服务那边做没做说不准。 */
    readonly mayHaveHappened = false,
  ) {
    super(`开票请求失败：${kind}`)
    this.name = 'InvoiceApiError'
  }
}

export interface InvoiceApiOptions {
  origin: string
  userId: number
  fetch: typeof fetch
  /** 把当前登录借给一次请求；那边说不认时由它续一次再问。凭据不留在这里。 */
  authorize<T>(call: (headers: Readonly<Record<string, string>>) => Promise<T>, rejected: (result: T) => boolean): Promise<T>
  now?(): number
  timeoutMs?: number
}

interface Reply {
  status: number
  bytes: Buffer
  /** 不是 JSON（入口自己挡下来的）时是 null。 */
  json: Record<string, unknown> | null
  code: string
}
interface Pass { token: string; expiresAt: number }

const answerLimit = 4 * 1024 * 1024
const apiPath = '/invoice-api/v1/desktop'
/** 快到期的不再拿去用，免得发到一半过期。 */
const expiryMarginMs = 60_000
const label = '开票服务'

const failureByCode: Readonly<Record<string, InvoiceFailureKind>> = {
  DESKTOP_CREDENTIAL_REJECTED: 'signed-out',
  DESKTOP_SESSION_INVALID: 'signed-out',
  DESKTOP_ACCOUNT_UNAVAILABLE: 'account-unavailable',
  DESKTOP_IDENTITY_UNSUPPORTED: 'account-unavailable',
  SESSION_PLATFORM_MISMATCH: 'account-unavailable',
  PERMISSION_DENIED: 'account-unavailable',
  CONFLICT: 'conflict',
  INVALID_PARAMS: 'rejected',
}

function resolveFailure({ status, code }: Reply): InvoiceFailureKind {
  if (Object.hasOwn(failureByCode, code)) return failureByCode[code]!
  if (status === 429) return 'rate-limited'
  if (status === 409) return 'conflict'
  if (status === 404) return 'not-found'
  if (status === 400) return 'rejected'
  return 'server'
}

function parseJson(bytes: Buffer): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(bytes.toString('utf8'))
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

function readPass(reply: Reply): Pass {
  const token = reply.json?.token
  const expiresAt = typeof reply.json?.expires_at === 'string' ? Date.parse(reply.json.expires_at) : Number.NaN
  if (typeof token !== 'string' || !/^[\x21-\x7e]{16,4096}$/.test(token) || !Number.isFinite(expiresAt)) throw new InvoiceApiError('server')
  return { token, expiresAt }
}

/** 一个账号一份。开票服务的令牌只在这个闭包的内存里，不落盘、不进日志、不交给调用方。 */
export function createInvoiceApi({ origin, userId, fetch: request, authorize, now = Date.now, timeoutMs = 20_000 }: InvoiceApiOptions) {
  const base = new URL(origin)
  if (base.protocol !== 'https:' || base.username || base.password) throw new Error('开票服务地址不正确')
  const closing = new AbortController()
  let pass: Pass | null = null
  let exchanging: Promise<Pass> | null = null

  async function send(path: string, init: { method: 'GET' | 'POST' | 'DELETE'; token?: string; body?: unknown; limit?: number; closing?: true }): Promise<Reply> {
    const writes = init.method === 'POST'
    if (closing.signal.aborted && !init.closing) throw new InvoiceApiError('signed-out')
    try {
      const response = await request(new URL(`${apiPath}${path}`, base.origin), {
        method: init.method,
        headers: {
          Accept: 'application/json',
          ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(init.token === undefined ? {} : { Authorization: `Bearer ${init.token}` }),
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        credentials: 'omit',
        // 带着令牌的请求跳到哪里都不行。
        redirect: 'manual',
        signal: init.closing ? AbortSignal.timeout(timeoutMs) : AbortSignal.any([closing.signal, AbortSignal.timeout(timeoutMs)]),
      })
      const moved = response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)
        || (response.url !== '' && new URL(response.url).origin !== base.origin)
      if (moved) throw new InvoiceApiError('network', writes)
      const bytes = await readBoundedResponseBytes(response, response.ok ? init.limit ?? answerLimit : answerLimit, label)
      const json = parseJson(bytes)
      const code = isRecord(json?.error) && typeof json.error.code === 'string' ? json.error.code : ''
      return { status: response.status, bytes, json, code }
    } catch (error) {
      if (error instanceof InvoiceApiError) throw error
      // 等不到、断在半路、回得太长，都不知道那边收没收到。
      throw new InvoiceApiError('network', writes)
    }
  }

  async function exchange(): Promise<Pass> {
    const reply = await authorize((headers) => {
      const credential = /^Bearer (\S+)$/.exec(headers.Authorization ?? '')?.[1]
      if (!credential) throw new InvoiceApiError('signed-out')
      return send('/session', { method: 'POST', body: { access_token: credential, user_id: String(userId) } })
    }, ({ status, code }) => status === 401 && code === 'DESKTOP_CREDENTIAL_REJECTED')
    if (reply.status !== 200) throw new InvoiceApiError(resolveFailure(reply))
    return readPass(reply)
  }
  function getPass(): Promise<Pass> {
    if (pass && pass.expiresAt - now() > expiryMarginMs) return Promise.resolve(pass)
    exchanging ??= exchange()
      .then((next) => { pass = next; return next }, (error: unknown) => {
        // 换令牌本身不改任何东西，断在哪里都能放心再来。
        throw error instanceof InvoiceApiError ? new InvoiceApiError(error.kind) : error
      })
      .finally(() => { exchanging = null })
    return exchanging
  }

  async function call(path: string, init: { method: 'GET' | 'POST'; body?: unknown; limit?: number }): Promise<Reply> {
    let current = await getPass()
    let reply = await send(path, { ...init, token: current.token })
    if (reply.status === 401) {
      // 没认出令牌就是什么都没做，换一次再发是安全的；还不认就停。
      if (pass === current) pass = null
      current = await getPass()
      reply = await send(path, { ...init, token: current.token })
    }
    if (reply.status === 200) return reply
    const kind = resolveFailure(reply)
    throw new InvoiceApiError(kind, init.method === 'POST' && kind === 'server')
  }
  function readObject({ json }: Reply, mayHaveHappened: boolean): Record<string, unknown> {
    if (!json) throw new InvoiceApiError('server', mayHaveHappened)
    return json
  }

  return {
    async get(path: string): Promise<Record<string, unknown>> {
      return readObject(await call(`/invoices/customer${path}`, { method: 'GET' }), false)
    },
    async getDocument(requestId: string): Promise<Buffer> {
      const reply = await call(`/invoices/customer/requests/${encodeURIComponent(requestId)}/document`, { method: 'GET', limit: invoiceDocumentMaxBytes })
      return reply.bytes
    },
    async act(actionId: string, params: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
      const { value } = readObject(await call('/invoices/customer/actions', { method: 'POST', body: { action_id: actionId, params } }), true)
      if (!isRecord(value)) throw new InvoiceApiError('server', true)
      return value
    },
    /** 换账号、退出时调。正在发的一律断开；令牌顺手请服务作废，作废不成也会自己过期。 */
    close() {
      const last = pass
      pass = null
      closing.abort()
      if (last) void send('/session', { method: 'DELETE', token: last.token, closing: true }).catch(() => undefined)
    },
  }
}

export type InvoiceApi = ReturnType<typeof createInvoiceApi>
