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
import { unsentRequestFailure } from './relay-line-fetch'

type Road = 'direct' | 'session'

export interface DirectFirstFetchOptions {
  /** Ignores the system proxy: the fetch built into Node. */
  direct: typeof fetch
  /** Follows the system proxy: a Chromium session's fetch. */
  session: typeof fetch
  log?(level: 'info', event: string, message: string, detail: Record<string, unknown>): void
}

/**
 * undici's own connect timeout, and the failures Node reports from connect(). An AggregateError is
 * what Node throws once every address of a host failed to connect; ETIMEDOUT alone would also be
 * a read that timed out on a connection already in use.
 */
function neverConnected(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth += 1) {
    if (current instanceof AggregateError) return true
    const { code, syscall, cause } = current as { code?: unknown; syscall?: unknown; cause?: unknown }
    if (code === 'UND_ERR_CONNECT_TIMEOUT' || syscall === 'connect') return true
    current = cause
  }
  return false
}

function neverLeft(error: unknown): boolean {
  return neverConnected(error) || unsentRequestFailure(error) !== null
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
      if (!replayable || !neverLeft(error)) {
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
      if (signal?.aborted) throw error
      // 两条都没连出去（多半是断网）：照头一条说原因，下次还从它开始。
      if (neverLeft(error)) throw failure
      prefer(other, failure)
      throw error
    }
  }
}
