import type { ClientRequestConstructorOptions, Session } from 'electron'
import { createFreshConnectionFetch } from './fresh-connection-fetch'
import { createManualRedirectFetch, type ManualRedirectClientRequest } from './manual-redirect-fetch'
import { checkPaymentSubmit } from './payment-submit-check'

export interface ChromiumSessionFetchDependencies {
  request(options: ClientRequestConstructorOptions): ManualRedirectClientRequest
  fromPartition(partition: string): Session
}

/**
 * 主进程交出去的会话 fetch 都从这里来，一个会话只建一份：
 * - net.fetch 碰到 redirect: 'manual' 不交回跳转，直接报「Redirect was cancelled」，账号、AI、探测请求靠拿到
 *   跳转本身认出门户认证、拒绝被带去别的主机，全都看不见它（#1064），所以照 Node 的 fetch 那样交回去
 *   （manual-redirect-fetch.ts）。
 * - POST 这一类会改动服务端的请求另走一条没人用过的新连接，免得 Chromium 自己把它多发一次、多扣一次钱
 *   （fresh-connection-fetch.ts）。备用的会话要留着接着用，所以不能每次调用都新建一份。
 */
export function createChromiumSessionFetch({ request, fromPartition }: ChromiumSessionFetchDependencies): (target: Session) => typeof fetch {
  const known = new WeakMap<Session, typeof fetch>()
  let partitions = 0

  function manualRedirectSessionFetch(target: Session): typeof fetch {
    return createManualRedirectFetch(
      (input, init) => target.fetch(input instanceof URL ? input.href : input, init),
      (options) => {
        // 等代理和新连接准备好时订单可能已改变，换线重发也走这里。
        checkPaymentSubmit(options.method, options.url)
        return request({ ...options, session: target })
      },
    )
  }

  return (target) => {
    let sessionFetch = known.get(target)
    if (!sessionFetch) {
      sessionFetch = createFreshConnectionFetch<Session>({
        base: target,
        // 非 persist: 前缀 = 内存分区，不落盘；分区名只增不复用。
        createLane: () => fromPartition(`xingmang-fresh-connection-${partitions++}`),
        fetchOn: (lane) => manualRedirectSessionFetch(lane ?? target),
      })
      known.set(target, sessionFetch)
    }
    return sessionFetch
  }
}
