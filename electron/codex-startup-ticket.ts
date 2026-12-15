import { readBoundedResponseText } from './bounded-response'
import type { CodexStartupTicket } from './codex-desktop-startup-route'
import { parseCodexStartupTicket } from './new-api-client'
import { isJsonContentType } from './network-failure'
import { relayEndpointOrigin } from './relay-sites'

/**
 * Codex 中文启动通道的通行票按当前账号的站去要（codex-desktop-startup-route.ts 第 1 条）。
 *
 * - 星芒账号：账号客户端自己的那个（new-api-client.ts 的 issueCodexStartupTicket），票只认星芒站的通道。
 * - 历史账号（2026-12-14 yoyo「历史代取赶进」）：历史站那边另开一套同样的服务，接口路径、回答的样子跟星芒站一样，
 *   认的是历史账号的登录（项目文件「Codex中文保持/历史站代取-服务端要求与客户端改法-1214.md」第二节）。
 *   登录借 realm-account-service.ts 的 withServiceAuthorization，sub2api-relay-backend.ts 不改；票只认历史站的通道。
 * - 历史站的服务还没上线时（404、回网页、连不上、超时）这里抛错，Codex 照旧走「立刻失败」那一路，跟以前一样。
 *
 * 登录凭证只发往历史站这一个写死的接口，拒绝跳转；票和凭证都不进日志（I3、I13）。
 */
export const codexStartupTicketPath = '/api/xingmang-tunnel/v1/ticket'

const noTunnelMessage = '当前账号没有 Codex 中文启动通道'
const historyTicketTimeoutMs = 4_000
const maximumTicketResponseBytes = 4 * 1024
const redirectStatuses = new Set([301, 302, 303, 307, 308])

/** 历史站代取服务的地址。按默认线路写，这会儿走哪条线路由请求那一层换（relay-line-fetch.ts）。 */
export function historyCodexStartupTicketUrl(): string {
  const origin = relayEndpointOrigin('solov-api', 'primary')
  if (!origin) throw new Error(noTunnelMessage)
  return new URL(codexStartupTicketPath, origin).href
}

export type HistoryCodexStartupTicketReply =
  | { kind: 'issued'; ticket: CodexStartupTicket }
  | { kind: 'rejected' }
  | { kind: 'unavailable'; reason: string }

/**
 * 读历史站代取服务的回答。只认约定里的样子：200 + JSON 的 { success: true, data: { ticket, expires_in } }；
 * 401 是没认出这次登录（调用方续一次再问）；别的一律算服务不可用。理由只写固定的字，不抄服务回的话。
 */
export function parseHistoryCodexStartupTicketReply(status: number, contentType: string | null, bodyText: string): HistoryCodexStartupTicketReply {
  if (status === 401) return { kind: 'rejected' }
  if (status !== 200) return { kind: 'unavailable', reason: `HTTP ${status}` }
  if (!isJsonContentType(contentType)) return { kind: 'unavailable', reason: '回答不是代取服务的格式' }
  let payload: unknown = null
  try { payload = JSON.parse(bodyText) } catch { return { kind: 'unavailable', reason: '回答不是代取服务的格式' } }
  const record = payload !== null && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : null
  if (record?.success !== true) return { kind: 'unavailable', reason: '代取服务这次没有发票' }
  try {
    return { kind: 'issued', ticket: { ...parseCodexStartupTicket(record.data), siteId: 'solov-api' } }
  } catch {
    return { kind: 'unavailable', reason: '凭证格式无效' }
  }
}

export interface HistoryCodexStartupTicketRequest {
  /** 借来的登录头（Authorization），只发往 historyCodexStartupTicketUrl。 */
  headers: Readonly<Record<string, string>>
  fetch: typeof fetch
  timeoutMs?: number
}

/** 问一次历史站的代取服务。连不上、超时、被转走、回得不对都算不可用（不抛）。 */
export async function requestHistoryCodexStartupTicket(request: HistoryCodexStartupTicketRequest): Promise<HistoryCodexStartupTicketReply> {
  const url = historyCodexStartupTicketUrl()
  const timeout = AbortSignal.timeout(request.timeoutMs ?? historyTicketTimeoutMs)
  try {
    const response = await request.fetch(url, {
      method: 'POST',
      headers: { Accept: 'application/json', ...request.headers },
      redirect: 'manual',
      credentials: 'omit',
      cache: 'no-store',
      signal: timeout,
    })
    // 换线路时请求那一层把回答的地址改回要的那个（relay-line-fetch.ts 的 asRequested），那时地址是空的。
    if (response.type === 'opaqueredirect' || redirectStatuses.has(response.status) || (response.url && response.url !== url)) {
      await response.body?.cancel().catch(() => undefined)
      return { kind: 'unavailable', reason: '回答被转到了别的地址' }
    }
    const contentType = response.headers.get('content-type')
    // 服务没上线时回的多半是一整张网页，不读它。
    if ((response.status !== 200 && response.status !== 401) || (response.status === 200 && !isJsonContentType(contentType))) {
      await response.body?.cancel().catch(() => undefined)
      return parseHistoryCodexStartupTicketReply(response.status, contentType, '')
    }
    const text = await readBoundedResponseText(response, maximumTicketResponseBytes, 'Codex 中文启动凭证', { guard: { signal: timeout } })
    return parseHistoryCodexStartupTicketReply(response.status, contentType, text)
  } catch (error) {
    return { kind: 'unavailable', reason: timeout.aborted ? '超时' : error instanceof Error ? error.message.slice(0, 120) : '连不上' }
  }
}

export interface CodexStartupTicketIssuerOptions {
  /** 星芒账号的账号客户端换票（new-api-client.ts）；历史账号的客户端没有这个方法。 */
  star?: () => Promise<{ ticket: string; expiresInSeconds: number }>
  /**
   * 把当前登录借给这一次请求（realm-account-service.ts 的 withServiceAuthorization）。那边说不认时它续一次
   * 再问；借不了（没登录、正在换账号）就抛。
   */
  authorize<T>(call: (headers: Readonly<Record<string, string>>) => Promise<T>, rejected: (result: T) => boolean): Promise<T>
  /** 历史站那一问用的请求：跟着线路走、没走通不报给线路那边（network-routes.ts 的 codexStartupTicketFetch）。 */
  fetch: typeof fetch
  timeoutMs?: number
}

/** 按当前账号的站换一张票，票上记着是哪个站发的（通道地址跟着它走）。没有通道、没换到都抛错。 */
export async function issueCodexStartupTicketFor(siteId: string, options: CodexStartupTicketIssuerOptions): Promise<CodexStartupTicket> {
  if (siteId === 'solov') {
    if (!options.star) throw new Error(noTunnelMessage)
    const issued = await options.star()
    return { ticket: issued.ticket, expiresInSeconds: issued.expiresInSeconds, siteId: 'solov' }
  }
  if (siteId !== 'solov-api') throw new Error(noTunnelMessage)
  const reply = await options.authorize(
    (headers) => requestHistoryCodexStartupTicket({ headers, fetch: options.fetch, timeoutMs: options.timeoutMs }),
    (result) => result.kind === 'rejected',
  )
  if (reply.kind === 'issued') return reply.ticket
  if (reply.kind === 'rejected') throw new Error('Codex 中文启动凭证没拿到：没认出当前登录')
  throw new Error(`Codex 中文启动凭证没拿到：${reply.reason}`)
}
