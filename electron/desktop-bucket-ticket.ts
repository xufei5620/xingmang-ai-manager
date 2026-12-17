import type { PackageSite } from './package-site'
import { DesktopBucketUnavailableError, desktopBucketResponseTime, type DesktopBucketObjectSigner } from './desktop-package-bucket'
import { raceAbort, readBoundedResponseText } from './bounded-response'

/**
 * 存储桶临时地址（yoyo 2026-12-13「桶那边也要有凭证，避免被人通过这个接口下载」）。
 *
 * 桶最后会改成只有清单（*.json）公开，安装包要带签名才下得动。签名由教程站上的小服务发：星芒拿当前登录的
 * 凭证去问，服务替我们核账号、核余额，有余额才发 6 小时的临时地址。接口约定在项目文件「存储桶上锁/
 * 临时地址服务约定.md」第一节，教程仓库 codex-tutorial-cn 那边是同一份。
 *
 * - 按包定站：星芒站那套只问 docs-new，历史站那套只问 docs-sub（两站互不认对方账号，package-site.ts）。
 * - 服务说没登录（401）、余额为 $0（402）：这次不走桶，抛 DesktopBucketAccessDeniedByServiceError，调用方照旧改走官方。
 * - 服务还没上线（404、连不上、超时、503、429、回得不对）：过渡期照旧用公开地址（signedUrlFor 回 null）；
 *   桶上锁以后公开地址 403，各调用方自然换回官方那几路。这样不用等服务、密钥、锁桶的先后。
 * - 凭证只发给这两个写死的地址，拒绝重定向，不记日志；服务那边也不存不记（约定第一节）。
 */
export const desktopBucketTicketServiceUrls: Readonly<Record<PackageSite, string>> = Object.freeze({
  xm: 'https://docs-new.solov.cc/api/bucket-ticket',
  api: 'https://docs-sub.solov.cc/api/bucket-ticket',
})

const ticketTimeoutMs = 10_000
const maximumTicketResponseBytes = 64 * 1024
/** 临时地址还剩不到这么久就重新要：一个大包在慢网下要下好一阵，别用快过期的那个开头。 */
const ticketRenewMarginMs = 30 * 60_000
/** 服务没上线时多久再问一次：不上线的那段时间里，每个文件、每次续传都去问一遍没有意义。 */
const unavailableRetryMs = 5 * 60_000
/** 临时地址缓存条数上限，避免长时间运行和切换账号时无限增长。 */
const maxIssuedTicketCacheEntries = 256
const redirectStatuses = new Set([301, 302, 303, 307, 308])

/** 服务明说这个账号不能从桶里下（没登录、余额为 $0）：这次不走桶，跟本机查出来的那种同一个处理。 */
export class DesktopBucketAccessDeniedByServiceError extends DesktopBucketUnavailableError {
  constructor(readonly code: 'login-required' | 'balance-empty') {
    super(code === 'login-required' ? '临时地址服务没认出当前登录，不从存储桶下载' : '临时地址服务说当前账号余额为 $0，不从存储桶下载')
    this.name = 'DesktopBucketAccessDeniedByServiceError'
  }
}

export type DesktopBucketTicketReply =
  /** expiresAt：parseDesktopBucketTicketReply 给的是服务的钟；requestDesktopBucketTicket 交出去前折成本机的钟。 */
  | { kind: 'issued'; expiresAt: number; urls: ReadonlyMap<string, string> }
  | { kind: 'rejected'; code: 'login-required' | 'balance-empty' }
  | { kind: 'unavailable'; reason: string }

/**
 * 读服务的回答。只认约定里的样子：200 带 expiresAt 和每个 key 的地址（地址本身由 desktop-package-bucket.ts 的
 * validateSignedDesktopBucketUrl 再核），401 / 402 带固定的 code；别的一律算服务不可用。
 */
export function parseDesktopBucketTicketReply(status: number, bodyText: string, keys: readonly string[], now: number): DesktopBucketTicketReply {
  let payload: unknown = null
  try { payload = bodyText ? JSON.parse(bodyText) : null } catch { payload = null }
  const record = payload !== null && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : null
  if (status === 401 && record?.code === 'login-required') return { kind: 'rejected', code: 'login-required' }
  if (status === 402 && record?.code === 'balance-empty') return { kind: 'rejected', code: 'balance-empty' }
  if (status !== 200) return { kind: 'unavailable', reason: `HTTP ${status}${typeof record?.code === 'string' ? ` ${record.code.slice(0, 40)}` : ''}` }
  const expiresAt = typeof record?.expiresAt === 'string' ? Date.parse(record.expiresAt) : Number.NaN
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return { kind: 'unavailable', reason: '临时地址的有效期不对' }
  const urls = record?.urls
  if (urls === null || typeof urls !== 'object' || Array.isArray(urls)) return { kind: 'unavailable', reason: '回答里没有临时地址' }
  const issued = new Map<string, string>()
  for (const key of keys) {
    const value: unknown = Reflect.get(urls, key)
    if (typeof value !== 'string' || value.length > 4096) return { kind: 'unavailable', reason: '回答里少了要的文件' }
    issued.set(key, value)
  }
  return { kind: 'issued', expiresAt, urls: issued }
}

export interface DesktopBucketTicketRequest {
  url: string
  headers: Readonly<Record<string, string>>
  keys: readonly string[]
  fetch: typeof fetch
  signal?: AbortSignal | null
  timeoutMs?: number
  now?: () => number
}

/**
 * 问一次服务。连不上、超时、被转走、回得太长都算服务不可用（不抛），客户点的取消原样抛出。
 * 凭证在 headers 里，只发往 desktopBucketTicketServiceUrls 里的两个地址之一。
 */
export async function requestDesktopBucketTicket(request: DesktopBucketTicketRequest): Promise<DesktopBucketTicketReply> {
  if (!Object.values(desktopBucketTicketServiceUrls).includes(request.url)) throw new Error('临时地址服务的地址不在允许的范围内')
  const now = request.now ?? Date.now
  const timeout = AbortSignal.timeout(request.timeoutMs ?? ticketTimeoutMs)
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout
  try {
    const response = await request.fetch(request.url, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...request.headers },
      body: JSON.stringify({ keys: request.keys }),
      redirect: 'manual',
      credentials: 'omit',
      cache: 'no-store',
      signal,
    })
    if (response.type === 'opaqueredirect' || redirectStatuses.has(response.status) || (response.url && response.url !== request.url)) {
      await response.body?.cancel().catch(() => undefined)
      return { kind: 'unavailable', reason: '临时地址服务的回答被转到了别的地址' }
    }
    const text = await readBoundedResponseText(response, maximumTicketResponseBytes, '临时地址', { guard: { signal } })
    // 有效期是服务那边的钟写的，客户电脑的钟可能差好几个小时（时区手调、主板电池没电）：按服务回答带的时间核，
    // 再折成本机的钟记下。直接拿本机的钟比，钟快过 6 小时的电脑每一把都当过期，桶上锁以后这些客户就永远下不动。
    const localNow = now()
    const serverNow = desktopBucketResponseTime(response, () => localNow)
    const reply = parseDesktopBucketTicketReply(response.status, text, request.keys, serverNow)
    return reply.kind === 'issued' ? { ...reply, expiresAt: localNow + (reply.expiresAt - serverNow) } : reply
  } catch (error) {
    if (request.signal?.aborted) throw request.signal.reason ?? new Error('下载已取消')
    return { kind: 'unavailable', reason: timeout.aborted ? '临时地址服务超时' : error instanceof Error ? error.message.slice(0, 120) : '临时地址服务连不上' }
  }
}

export interface DesktopBucketTicketSignerOptions {
  site: PackageSite
  /** 当前登录的是谁（站点加 userId），没登录给 null。换了人，记着的临时地址作废。 */
  accountScope(): string | null
  /**
   * 把当前登录的凭证借给这一次请求（realm-account-service.ts 的 withServiceAuthorization）。
   * 那边说凭证不对时它会续一次再问；借不了（没登录、正在换账号）就抛。
   */
  authorize<T>(call: (headers: Readonly<Record<string, string>>) => Promise<T>, rejected: (result: T) => boolean): Promise<T>
  fetch: typeof fetch
  now?: () => number
  timeoutMs?: number
  /** 服务那边没走通、改用公开地址时说一声（只进日志，不带凭证和地址）。 */
  onUnavailable?(reason: string): void
}

/**
 * 主进程里只有一个：按账号、按文件记着要来的临时地址，快过期或被桶拒了才重新要；同一个文件同时来的几问共用一次。
 * 服务没上线时 5 分钟内不再问，直接用公开地址。
 */
export function createDesktopBucketTicketSigner(options: DesktopBucketTicketSignerOptions): DesktopBucketObjectSigner {
  const now = options.now ?? Date.now
  const serviceUrl = desktopBucketTicketServiceUrls[options.site]
  const issued = new Map<string, { scope: string; url: string; expiresAt: number }>()
  const pending = new Map<string, Promise<string | null>>()
  let unavailableUntil: { scope: string; until: number } | null = null

  function pruneIssuedCache(currentScope: string): void {
    const currentNow = now()
    for (const [key, entry] of issued) {
      if (entry.scope !== currentScope || entry.expiresAt - currentNow <= ticketRenewMarginMs) {
        issued.delete(key)
      }
    }
    while (issued.size >= maxIssuedTicketCacheEntries) {
      const oldest = issued.keys().next().value
      if (oldest === undefined) break
      issued.delete(oldest)
    }
  }

  // 同一个文件同时来的几问共用这一次，所以这一次不跟着哪一个下载的「停止」走（只受 10 秒上限管）；
  // 各自的停止在 signedUrlFor 里各等各的。
  async function ask(scope: string, key: string): Promise<string | null> {
    let reply: DesktopBucketTicketReply
    try {
      reply = await options.authorize(
        (headers) => requestDesktopBucketTicket({ url: serviceUrl, headers, keys: [key], fetch: options.fetch, timeoutMs: options.timeoutMs, now }),
        (result) => result.kind === 'rejected' && result.code === 'login-required',
      )
    } catch (error) {
      reply = { kind: 'unavailable', reason: `借不到当前登录：${error instanceof Error ? error.message.slice(0, 80) : '未知原因'}` }
    }
    // 问的这一阵换了人或退出了：问到的是上一个账号的，不算数，这次不走桶。
    if (options.accountScope() !== scope) throw new DesktopBucketUnavailableError('要临时地址的途中换了账号')
    if (reply.kind === 'rejected') throw new DesktopBucketAccessDeniedByServiceError(reply.code)
    if (reply.kind === 'unavailable') {
      unavailableUntil = { scope, until: now() + unavailableRetryMs }
      options.onUnavailable?.(reply.reason)
      return null
    }
    const url = reply.urls.get(key)
    if (!url) return null
    const cacheKey = `${scope}\n${key}`
    issued.delete(cacheKey)
    pruneIssuedCache(scope)
    issued.set(cacheKey, { scope, url, expiresAt: reply.expiresAt })
    return url
  }

  return {
    async signedUrlFor(key, { renew, signal }) {
      const scope = options.accountScope()
      // 本机已经查过有余额才会走到这里（desktopBucketObjectsAllowed）；这一下没登录多半是刚退出，这次不走桶。
      if (!scope) throw new DesktopBucketUnavailableError('当前没有登录，不从存储桶下载')
      const cacheKey = `${scope}\n${key}`
      if (renew) issued.delete(cacheKey)
      const cached = issued.get(cacheKey)
      if (cached && cached.expiresAt - now() > ticketRenewMarginMs) {
        issued.delete(cacheKey)
        issued.set(cacheKey, cached)
        return cached.url
      }
      if (cached) issued.delete(cacheKey)
      if (!renew && unavailableUntil?.scope === scope && now() < unavailableUntil.until) return null
      let asked = pending.get(cacheKey)
      if (!asked) {
        const started = ask(scope, key).finally(() => { if (pending.get(cacheKey) === started) pending.delete(cacheKey) })
        pending.set(cacheKey, started)
        asked = started
      }
      return signal ? raceAbort(asked, signal) : asked
    },
  }
}
