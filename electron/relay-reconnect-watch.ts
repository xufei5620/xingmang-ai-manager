/**
 * 星芒断过一次、又连上了，叫一声，让各页把断的时候没读到的重读一遍。
 *
 * 只看电脑自己说在不在线不够：断得短，或者只是路由器往外那一段断了，电脑从头到尾都说自己在线，首页就一直
 * 写着「暂时无法连接」。这里看的是本来就要发的请求和健康检查，自己不发请求，也不设定时器。
 */
import { classifyNetworkFailure } from './network-failure'
import { relayAnswerMayRedirect, relayLineFailureAnswer, relayLineFailureReason } from './relay-line-fetch'
import { relayEndpointForUrl, type RelayRouteSiteId } from './relay-sites'

/**
 * 叫过一声以后至少隔这么久才叫下一声。最近一小时里叫过几次，就翻几番：有一个接口隔一会儿就失败一次、别的都
 * 好好的时候，不至于每次都把所有页面重读一遍。叫过的满一小时就不算了，安静一阵又回到半分钟。
 */
export const reconnectQuietMs = 30_000
export const maximumReconnectQuietMs = 30 * 60_000
export const reconnectMemoryMs = 60 * 60_000

interface SiteState {
  down: boolean
  /** 最近一小时里哪几个时刻叫过，从早到晚。 */
  announced: number[]
}

export interface RelayReconnectWatch {
  /** 包在换线路重发的外面：两条线路都没走通才算没连上。 */
  observe(fetchImpl: typeof fetch, options?: { abortMeansNoAnswer?: boolean }): typeof fetch
  /** 健康检查通过了。没断过的时候什么也不做。 */
  reached(siteId: RelayRouteSiteId): void
  /** 刚刚已经叫各页重读过了，之前断过的不用再叫。 */
  clear(): void
  subscribe(listener: (siteId: RelayRouteSiteId) => void): () => void
}

export function createRelayReconnectWatch(now: () => number = Date.now, onListenerError: (error: unknown) => void = () => undefined): RelayReconnectWatch {
  const sites = new Map<RelayRouteSiteId, SiteState>()
  const listeners = new Set<(siteId: RelayRouteSiteId) => void>()

  function stateOf(siteId: RelayRouteSiteId): SiteState {
    let state = sites.get(siteId)
    if (!state) {
      state = { down: false, announced: [] }
      sites.set(siteId, state)
    }
    return state
  }

  function withinQuiet(state: SiteState, at: number): boolean {
    // 时钟往回拨了，拨之前叫的都不算：不然改一次系统时间就再也不叫了。
    state.announced = state.announced.filter((time) => time <= at && at - time < reconnectMemoryMs)
    const last = state.announced.at(-1)
    return last !== undefined && at - last < Math.min(reconnectQuietMs * 2 ** (state.announced.length - 1), maximumReconnectQuietMs)
  }

  function lost(siteId: RelayRouteSiteId): void {
    stateOf(siteId).down = true
  }

  function reached(siteId: RelayRouteSiteId): void {
    const state = sites.get(siteId)
    // 还没到时候就先留着，等下一次请求走通再叫。
    if (!state?.down) return
    const at = now()
    if (withinQuiet(state, at)) return
    state.down = false
    state.announced.push(at)
    for (const listener of [...listeners]) {
      // 这一声是夹在客户的请求中间叫的：听的人出了错，不能把已经成功的那次请求变成失败，也不能连累别的听的人。
      try {
        listener(siteId)
      } catch (error) {
        onListenerError(error)
      }
    }
  }

  return {
    observe(fetchImpl, options = {}) {
      return async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : null
        const siteId = url === null ? undefined : relayEndpointForUrl(url)?.siteId
        if (url === null || !siteId) return fetchImpl(input, init)
        let response: Response
        try {
          response = await fetchImpl(input, init)
        } catch (error) {
          // 客户自己点了停止的不算；账号请求只会因为等到时限才中止，那就是没连上。
          const gaveUp = options.abortMeansNoAnswer === true && init?.signal?.aborted === true
          if (gaveUp || relayLineFailureReason(error) !== null || classifyNetworkFailure(error) === 'proxy') lost(siteId)
          throw error
        }
        if (relayLineFailureAnswer(response, relayAnswerMayRedirect(url)) !== null) lost(siteId)
        else reached(siteId)
        return response
      }
    },
    reached,
    clear() {
      for (const state of sites.values()) state.down = false
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
