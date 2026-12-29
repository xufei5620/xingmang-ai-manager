/**
 * 首页对话这类会扣费的请求怎么连出去（X-181 查出来的 X-182）：先用 Node 自己的 fetch 直接连，它从来不看
 * 系统代理，代理软件坏了、没开都不碍事。只许经代理上网的公司网络里直接连不出去，登录、余额走 Chromium 都
 * 正常，偏偏对话发不出去；安全软件换过证书的电脑也一样，Node 不认系统里装的证书。这时改走 Chromium 那条路
 * （跟着系统代理、认系统证书，POST 每次用新连接，见 fresh-connection-fetch.ts）。
 *
 * One message must reach the server once, because it is charged once. A failed
 * request goes out again on the other road only when it provably never left:
 * the name did not resolve, no connection was made, the certificate was
 * refused, or the proxy would not carry it. After anything vaguer (a reset, a
 * redirect, silence) the error goes back to the caller, and only the customer's
 * next request takes the other road.
 */
import { networkFailureCode } from './network-failure'

type Road = 'direct' | 'session'

export interface DirectFirstFetchOptions {
  /** Ignores the system proxy: the fetch built into Node. */
  direct: typeof fetch
  /** Follows the system proxy: a Chromium session's fetch. */
  session: typeof fetch
  log?(level: 'info', event: string, message: string, detail: Record<string, unknown>): void
}

/**
 * Not relay-line-fetch.ts's table: that one reads the code alone, and EHOSTUNREACH, ENETUNREACH or
 * ENETDOWN also ends a connection already in use, when Wi-Fi drops or a VPN is switched while the
 * answer is on its way. So here the failure has to say that it happened while connecting.
 */
const unsentDirectCodes: ReadonlySet<string> = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT',
  // Node checks the certificate before it hands the connection over for writing.
  'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_UNTRUSTED', 'HOSTNAME_MISMATCH',
  'ERR_TLS_CERT_ALTNAME_INVALID',
])

/** Chromium names no system call, so a code it also uses for a connection in use (ERR_ADDRESS_UNREACHABLE, ERR_INTERNET_DISCONNECTED) is left out. */
const unsentSessionCodes: ReadonlySet<string> = new Set([
  'ERR_NAME_NOT_RESOLVED', 'ERR_NAME_RESOLUTION_FAILED', 'ERR_CONNECTION_REFUSED', 'ERR_CONNECTION_TIMED_OUT',
  'ERR_PROXY_CONNECTION_FAILED', 'ERR_TUNNEL_CONNECTION_FAILED',
])

function neverLeftDirectly(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth += 1) {
    // What Node throws once every address of a host failed to connect.
    if (current instanceof AggregateError) return true
    const { code, syscall, cause } = current as { code?: unknown; syscall?: unknown; cause?: unknown }
    if (syscall === 'connect' || (typeof code === 'string' && unsentDirectCodes.has(code))) return true
    current = cause
  }
  return false
}

function neverLeft(road: Road, error: unknown): boolean {
  if (road === 'direct') return neverLeftDirectly(error)
  const code = networkFailureCode(error)
  return code !== null && (unsentSessionCodes.has(code) || code.startsWith('ERR_CERT_'))
}

export function createDirectFirstFetch({ direct, session, log }: DirectFirstFetchOptions): typeof fetch {
  let preferred: Road = 'direct'

  function prefer(road: Road, error: unknown): void {
    if (preferred === road) return
    preferred = road
    try {
      log?.('info', 'chat.road.changed', road === 'session' ? '直接连没走通，对话改为跟随系统代理' : '跟随系统代理没走通，对话改回直接连', {
        failureCode: networkFailureCode(error),
      })
    } catch { /* 记日志失败不影响请求 */ }
  }

  return async (input, init) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : null)
    // 正文是流的发出去就没了，没法再发一次。
    const replayable = !(input instanceof Request) && !(init?.body instanceof ReadableStream)
    const first = preferred
    const other: Road = first === 'direct' ? 'session' : 'direct'

    function send(road: Road): Promise<Response> {
      return road === 'direct' ? direct(input, init) : session(input, init)
    }

    let failure: unknown
    try {
      return await send(first)
    } catch (error) {
      // 客户点了停止、等到了时限：说明不了哪条路不通。
      if (signal?.aborted) throw error
      if (!replayable || !neverLeft(first, error)) {
        prefer(other, error)
        throw error
      }
      failure = error
    }
    try {
      const response = await send(other)
      prefer(other, failure)
      return response
    } catch (error) {
      // 两条都没走通，多半是断网：下次还从头一条开始。这一条也没连出去就照头一条说原因，说不清的照它自己的说。
      throw !signal?.aborted && neverLeft(other, error) ? failure : error
    }
  }
}
