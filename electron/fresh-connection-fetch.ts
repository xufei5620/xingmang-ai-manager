/**
 * 会改动服务端的请求（POST 这一类）每次都从新建的连接发出去（#2562 的 A4-1）。
 *
 * Chromium resends a request by itself when it went out on a kept-alive
 * connection and the server closed that connection before answering
 * (HttpNetworkTransaction::ShouldResendRequest, net/http). It does not look at
 * the method, and neither net.fetch nor net.request reports it: a chat, image
 * or video POST the server had already read in full was sent, and could be
 * charged, twice. Reproduced on Electron 45.7.0. The rule only applies to
 * reused connections and there is no switch for it, so the way out is a
 * connection nobody used before.
 *
 * Closing a session's connections also cuts the answers still streaming on it,
 * so writes do not run on the caller's session. They borrow a "lane": an
 * in-memory session that carries exactly one request at a time. Before the
 * request goes out the lane's leftover connections are closed; the lane goes
 * back only once Chromium says that request is over, body included. Lanes are
 * kept and reused, because Electron never destroys a session.
 *
 * All writes, not only the ones known to be charged: a second "create order" or
 * "create key" is just as wrong, and a new charged endpoint is covered without
 * anyone having to remember this file. The price is one connection setup per
 * write. Nothing here resends anything.
 *
 * A new connection is not enough over HTTP/2 or QUIC, where Chromium also
 * resends after a failed PING or a protocol error. main.ts turns both off for
 * the whole process, because neither can be turned off per session.
 */
import { raceAbort } from './bounded-response'

interface FinishedRequestDetails { id: number }

/** What this module needs from an Electron Session. */
export interface ConnectionLaneSession {
  resolveProxy(url: string): Promise<string>
  setProxy(config: { mode: 'direct' | 'system' } | { proxyRules: string; proxyBypassRules: string }): Promise<void>
  closeAllConnections(): Promise<void>
  webRequest: {
    onSendHeaders(listener: (details: FinishedRequestDetails) => void): void
    onCompleted(listener: (details: FinishedRequestDetails) => void): void
    onErrorOccurred(listener: (details: FinishedRequestDetails) => void): void
  }
}

export interface FreshConnectionFetchDependencies<S extends ConnectionLaneSession> {
  /** The session the caller asked for: reads keep running on it, and writes follow its proxy. */
  base: Pick<ConnectionLaneSession, 'resolveProxy'>
  /** A new in-memory session of its own, never one that anything else uses. */
  createLane(): S
  fetchOn(target: S | null): typeof fetch
}

interface Lane<S> {
  session: S
  fetch: typeof fetch
  /** Chromium's number for the request now on this lane; null until its headers go out. */
  requestId: number | null
  /** Set while the lane is lent out. */
  release: (() => void) | null
}

const readMethods: ReadonlySet<string> = new Set(['GET', 'HEAD'])
const proxySchemes: Readonly<Record<string, string>> = { PROXY: 'http', HTTP: 'http', HTTPS: 'https', SOCKS: 'socks4', SOCKS4: 'socks4', SOCKS5: 'socks5' }

/**
 * Turns resolveProxy's answer ("PROXY a:1;SOCKS5 b:2;DIRECT") into proxyRules that try the
 * same hops in the same order. Null when a hop is of a kind this does not know.
 */
export function proxyRulesFromResolution(resolution: string): string | null {
  const hops = resolution.split(';').map((hop) => hop.trim()).filter(Boolean)
  const rules = hops.map((hop) => {
    const [kind = '', address = ''] = hop.split(/\s+/)
    if (kind.toUpperCase() === 'DIRECT') return 'direct://'
    const scheme = proxySchemes[kind.toUpperCase()]
    return scheme && address ? `${scheme}://${address}` : null
  })
  return rules.length > 0 && rules.every((rule) => rule !== null) ? rules.join(',') : null
}

/**
 * Makes the lane leave the machine the way the base session does. Asked for every request
 * instead of mirroring each setProxy call: the base session is switched between the system
 * proxy and direct in more than one place, and a place that forgot the lanes would send
 * charged requests down a dead proxy. Most customers match on the first comparison.
 */
async function prepareLane(lane: ConnectionLaneSession, base: Pick<ConnectionLaneSession, 'resolveProxy'>, url: string, signal: AbortSignal | null): Promise<void> {
  await waitForProxyChange(base, url)
  // The idle lane may itself follow a changed system proxy. Drain it before comparing routes.
  await lane.closeAllConnections()
  signal?.throwIfAborted()
  const wanted = await base.resolveProxy(url)
  async function matches(): Promise<boolean> {
    return await lane.resolveProxy(url) === wanted
  }
  if (await matches()) return
  // Following the system again first: it keeps later changes to the system proxy without another round.
  await lane.setProxy({ mode: 'system' })
  await lane.closeAllConnections()
  if (await matches()) return
  const proxyRules = proxyRulesFromResolution(wanted)
  if (proxyRules === null) throw new Error(`Unsupported proxy for a new connection: ${wanted.split(/\s/, 1)[0]}`)
  // Chromium skips the proxy for loopback addresses unless told not to; the base session already decided that.
  await lane.setProxy(proxyRules === 'direct://' ? { mode: 'direct' } : { proxyRules, proxyBypassRules: '<-loopback>' })
  await lane.closeAllConnections()
}

// Electron can acknowledge setProxy before the network service applies it (CI #2726, #2736).
// Even the first lookup can still report the previous route. Use it only as a round trip:
// reads then let Chromium pick the route, writes ask again before configuring their lane.
// Never close the shared session's connections: that would cut unrelated streams and downloads.
async function waitForProxyChange(base: Pick<ConnectionLaneSession, 'resolveProxy'>, url: string): Promise<void> {
  await base.resolveProxy(url)
}

export function createFreshConnectionFetch<S extends ConnectionLaneSession>(dependencies: FreshConnectionFetchDependencies<S>): typeof fetch {
  const readFetch = dependencies.fetchOn(null)
  const idle: Lane<S>[] = []

  function createLane(): Lane<S> {
    const session = dependencies.createLane()
    const lane: Lane<S> = { session, fetch: dependencies.fetchOn(session), requestId: null, release: null }
    session.webRequest.onSendHeaders(({ id }) => { lane.requestId = id })
    // A late event of an earlier, aborted request must not free the lane under the request now on it.
    function finished({ id }: FinishedRequestDetails): void {
      if (id === lane.requestId) lane.release?.()
    }
    session.webRequest.onCompleted(finished)
    session.webRequest.onErrorOccurred(finished)
    return lane
  }

  async function write(url: string, input: string | URL | Request, init: RequestInit | undefined, signal: AbortSignal | null): Promise<Response> {
    signal?.throwIfAborted()
    const lane = idle.pop() ?? createLane()
    let released = false
    function release(): void {
      if (released) return
      released = true
      lane.release = null
      lane.requestId = null
      idle.push(lane)
    }
    const prepared = prepareLane(lane.session, dependencies.base, url, signal)
    try {
      // Working out the proxy can take a while (WPAD, a slow PAC script); a stop must not wait for it.
      await (signal ? raceAbort(prepared, signal) : prepared)
      signal?.throwIfAborted()
    } catch (error) {
      // Stopped halfway: the lane may still be changing its proxy, so nobody else gets it before that ends.
      void prepared.then(release, release)
      throw error
    }
    try {
      // Only from here on: an event that arrived earlier belongs to whoever had the lane before.
      lane.requestId = null
      lane.release = release
      return await lane.fetch(input, init)
    } catch (error) {
      release()
      throw error
    }
  }

  return async (input, init) => {
    const request = input instanceof Request ? input : null
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase()
    const url = request ? request.url : String(input)
    const signal = init?.signal ?? request?.signal ?? null
    if (!readMethods.has(method)) return write(url, input, init, signal)
    signal?.throwIfAborted()
    const ready = waitForProxyChange(dependencies.base, url)
    await (signal ? raceAbort(ready, signal) : ready)
    signal?.throwIfAborted()
    return readFetch(input, init)
  }
}
