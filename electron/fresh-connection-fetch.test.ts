import { describe, expect, it, vi } from 'vitest'
import { createFreshConnectionFetch, proxyRulesFromResolution, type ConnectionLaneSession } from './fresh-connection-fetch'

// 服务器到底收到几次由真的 Electron 数（e2e/fresh-connection-smoke.mjs）；这里只钉住借用连接会话的规矩。
type Listener = (details: { id: number }) => void

function fakeLane(resolution = 'DIRECT') {
  const listeners: { headers?: Listener; completed?: Listener; failed?: Listener } = {}
  return {
    session: {
      resolveProxy: vi.fn(async () => resolution),
      setProxy: vi.fn(async () => undefined),
      closeAllConnections: vi.fn(async () => undefined),
      webRequest: {
        onSendHeaders: (listener: Listener) => { listeners.headers = listener },
        onCompleted: (listener: Listener) => { listeners.completed = listener },
        onErrorOccurred: (listener: Listener) => { listeners.failed = listener },
      },
    } satisfies ConnectionLaneSession,
    listeners,
  }
}

function setup(options: { base?: () => Promise<string>; lane?: string } = {}) {
  const lanes: ReturnType<typeof fakeLane>[] = []
  const sent: Array<{ lane: number; url: string }> = []
  let answer: () => Promise<Response> = async () => new Response('ok')
  const call = createFreshConnectionFetch<ConnectionLaneSession>({
    base: { resolveProxy: options.base ?? (async () => 'DIRECT') },
    createLane: () => {
      const lane = fakeLane(options.lane)
      lanes.push(lane)
      return lane.session
    },
    fetchOn: (target) => async (input) => {
      sent.push({ lane: target ? lanes.findIndex(({ session }) => session === target) : -1, url: String(input) })
      return answer()
    },
  })
  return { call, lanes, sent, answerWith: (next: () => Promise<Response>) => { answer = next } }
}

const url = 'https://example.test/v1/chat/completions'
const post = { method: 'POST', body: '{}' }

describe('createFreshConnectionFetch', () => {
  it('leaves reads on the session they came from', async () => {
    const { call, sent, lanes } = setup()
    await call(url)
    await call(url, { method: 'HEAD' })
    expect(sent.map(({ lane }) => lane)).toEqual([-1, -1])
    expect(lanes).toHaveLength(0)
  })

  it('uses the new proxy for the first read even if the first network operation still sees the old route', async () => {
    let route = 'DIRECT'
    const { call, sent, answerWith } = setup({ base: async () => {
      const previous = route
      route = 'PROXY new:8080'
      return previous
    } })
    answerWith(async () => new Response(route))
    expect(await (await call(url)).text()).toBe('PROXY new:8080')
    expect(sent).toEqual([{ lane: -1, url }])
  })

  it('sends the first paid POST once via the new route when the first proxy lookup is stale', async () => {
    const base = vi.fn(async () => 'DIRECT').mockResolvedValueOnce('PROXY old:8080')
    const { call, sent, lanes } = setup({ base, lane: 'PROXY old:8080' })
    await call(url, post)
    expect(lanes[0].session.setProxy).toHaveBeenLastCalledWith({ mode: 'direct' })
    expect(sent).toEqual([{ lane: 0, url }])
  })

  it('cancels a read during proxy resolution without sending it later', async () => {
    let release!: (route: string) => void
    const pending = new Promise<string>((resolve) => { release = resolve })
    const { call, sent } = setup({ base: () => pending })
    const controller = new AbortController()
    const reading = call(new Request(url, { method: 'HEAD', signal: controller.signal }))
    controller.abort()
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
    release('DIRECT')
    await pending
    expect(sent).toHaveLength(0)
  })

  it('closes old connections before every write, whatever case the method is in', async () => {
    const { call, sent, lanes } = setup()
    await call(url, { method: 'post' })
    await call(new Request(url, post))
    expect(sent.every(({ lane }) => lane >= 0)).toBe(true)
    expect(lanes[0].session.closeAllConnections).toHaveBeenCalledTimes(1)
    expect(lanes[1].session.closeAllConnections).toHaveBeenCalledTimes(1)
  })

  it('never shares a lane whose answer is still coming in, and takes it back once it is over', async () => {
    const { call, sent, lanes } = setup()
    await call(url, post)
    lanes[0].listeners.headers?.({ id: 7 })
    await call(url, post)
    expect(sent.map(({ lane }) => lane)).toEqual([0, 1])
    lanes[0].listeners.completed?.({ id: 7 })
    await call(url, post)
    expect(sent.map(({ lane }) => lane)).toEqual([0, 1, 0])
  })

  it('does not free a lane for a late event of the request before', async () => {
    const { call, sent, lanes, answerWith } = setup()
    answerWith(async () => {
      lanes[0].listeners.headers?.({ id: 1 })
      throw new Error('net::ERR_ABORTED')
    })
    await expect(call(url, post)).rejects.toThrow('ERR_ABORTED')
    answerWith(async () => new Response('ok'))
    await call(url, post)
    lanes[0].listeners.failed?.({ id: 1 })
    lanes[0].listeners.headers?.({ id: 2 })
    lanes[0].listeners.failed?.({ id: 1 })
    await call(url, post)
    expect(sent.map(({ lane }) => lane)).toEqual([0, 0, 1])
  })

  it('sends nothing when it is stopped while still working out the proxy', async () => {
    let resolveBase: (value: string) => void = () => undefined
    const { call, sent, lanes } = setup({ base: () => new Promise((resolve) => { resolveBase = resolve }) })
    const controller = new AbortController()
    const pending = call(url, { ...post, signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    resolveBase('DIRECT')
    await vi.waitFor(() => expect(lanes[0].session.closeAllConnections).toHaveBeenCalled())
    expect(sent).toHaveLength(0)
  })

  it('sends nothing when the old connections could not be closed', async () => {
    const { call, sent, lanes } = setup()
    await call(url, post)
    lanes[0].listeners.headers?.({ id: 1 })
    lanes[0].listeners.completed?.({ id: 1 })
    lanes[0].session.closeAllConnections.mockRejectedValueOnce(new Error('network service gone'))
    await expect(call(url, post)).rejects.toThrow('network service gone')
    expect(sent).toHaveLength(1)
  })

  it('only touches the proxy when the lane would leave a different way', async () => {
    const same = setup()
    await same.call(url, post)
    expect(same.lanes[0].session.setProxy).not.toHaveBeenCalled()

    const direct = setup({ lane: 'PROXY dead:1' })
    await direct.call(url, post)
    expect(direct.lanes[0].session.setProxy.mock.calls).toEqual([[{ mode: 'system' }], [{ mode: 'direct' }]])

    const proxied = setup({ base: async () => 'PROXY a:1;DIRECT' })
    await proxied.call(url, post)
    expect(proxied.lanes[0].session.setProxy).toHaveBeenLastCalledWith({ proxyRules: 'http://a:1,direct://', proxyBypassRules: '<-loopback>' })
  })

  it('refuses to send around a proxy it cannot follow', async () => {
    const { call, sent } = setup({ base: async () => 'QUIC q:1' })
    await expect(call(url, post)).rejects.toThrow('Unsupported proxy')
    expect(sent).toHaveLength(0)
  })
})

describe('proxyRulesFromResolution', () => {
  it('keeps every hop in order', () => {
    expect(proxyRulesFromResolution('PROXY a:1; HTTPS b:2;SOCKS c:3;SOCKS5 [::1]:4;DIRECT')).toBe('http://a:1,https://b:2,socks4://c:3,socks5://[::1]:4,direct://')
  })

  it('does not drop a hop it cannot translate', () => {
    expect(proxyRulesFromResolution('QUIC a:1;DIRECT')).toBeNull()
    expect(proxyRulesFromResolution('PROXY')).toBeNull()
    expect(proxyRulesFromResolution('')).toBeNull()
  })
})
