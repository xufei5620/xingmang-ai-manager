import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { net, powerMonitor, session } from 'electron'
import { unsentRequestFailure } from '../relay-line-fetch'
import { createRelayReconnectWatch } from '../relay-reconnect-watch'
import { createToolRouteRoutingSnapshot, relayEndpointForUrl, type RelayEndpointId } from '../relay-sites'
import type { RuntimeLogStore } from '../runtime-log'
import type { ToolRouteFollowRequest } from '../system-service'
import { createNetworkRoutes, startToolRouteFollowing, type NetworkRoutesOptions } from './network-routes'

function fakeSession() {
  return {
    setProxy: vi.fn(async () => undefined),
    resolveProxy: vi.fn(async () => 'DIRECT'),
  }
}

vi.mock('electron', () => {
  const defaultSession = fakeSession()
  return {
    app: { isPackaged: true },
    net: { isOnline: vi.fn(() => true) },
    powerMonitor: { on: vi.fn(), off: vi.fn() },
    session: { defaultSession, fromPartition: vi.fn(() => fakeSession()) },
  }
})

const directories: string[] = []
const disposers: Array<() => void> = []

beforeEach(() => {
  vi.mocked(session.fromPartition).mockClear()
  vi.mocked(powerMonitor.on).mockClear()
})

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function offline(): Promise<Response> {
  throw new TypeError('offline in tests')
}

function create(overrides: Partial<NetworkRoutesOptions> = {}, answer: typeof fetch = offline) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-network-routes-'))
  directories.push(root)
  // Every request the routes make goes through the session fetch handed in
  // here, so nothing in these tests reaches a real account site.
  const sessionFetch = vi.fn<typeof fetch>(answer)
  const chromiumSessionFetch = vi.fn<NetworkRoutesOptions['chromiumSessionFetch']>(() => sessionFetch as unknown as typeof fetch)
  const log = vi.fn<RuntimeLogStore['log']>()
  const routes = createNetworkRoutes({
    managerDataDirectory: root,
    startupLogSite: 'solov',
    settingsStore: { read: () => ({}) as ReturnType<NetworkRoutesOptions['settingsStore']['read']> },
    runtimeLog: { log, exception: vi.fn() } as unknown as RuntimeLogStore,
    chromiumSessionFetch,
    readStoredConfig: () => ({ relaySiteId: 'solov' }),
    accelerationRunning: async () => false,
    onProxyBypassEnded: vi.fn(),
    onRelayRouteChanged: vi.fn(),
    readAccountSiteId: () => 'solov',
    ...overrides,
  })
  disposers.push(() => {
    routes.unsubscribeRelayRoute()
    routes.relayRouteController.dispose()
    routes.toolRouteController.dispose()
  })
  return { routes, chromiumSessionFetch, sessionFetch, log }
}

describe('network routes', () => {
  it.each(['solov', 'solov-api'] as const)('logs only the package site %s at startup without narrowing the routes', (site) => {
    const readAccountSiteId = vi.fn(() => { throw new Error('account not ready') })
    const { routes, log } = create({ startupLogSite: site, readAccountSiteId })
    const lines = { solov: { line: 'direct', settled: true }, 'solov-api': { line: 'primary', settled: false } }
    expect(log.mock.calls.filter(([, , event]) => event === 'relay.route.active')).toEqual([
      ['info', 'config', 'relay.route.active', '本次运行用的连接线路', {
        preferences: { [site]: 'auto' }, lines: { [site]: lines[site] },
      }],
      ['info', 'config', 'relay.route.active', '本次运行写进工具配置的线路', {
        kind: 'tool', lines: { [site]: lines[site].line },
      }],
    ])
    expect(readAccountSiteId).not.toHaveBeenCalled()
    expect(routes.relayRouting.preferences).toEqual({ solov: 'auto', 'solov-api': 'auto' })
    expect(routes.relayRouting.lines()).toEqual(lines)
    expect(routes.toolRouting.lines()).toEqual({ solov: { line: 'direct', settled: false }, 'solov-api': lines['solov-api'] })
  })

  it('checks the computer before each generation and never marks a lost reply as unsent', async () => {
    const { routes, sessionFetch } = create({}, async () => { throw new Error('net::ERR_INTERNET_DISCONNECTED') })
    const generate = () => routes.routedRelayFetch('https://xm.solov.cc/v1/images/generations', { method: 'POST', body: '{}' })
    const posts = () => sessionFetch.mock.calls.filter(([, init]) => init?.method === 'POST')

    vi.mocked(net.isOnline).mockReturnValueOnce(false)
    expect(await generate().catch(unsentRequestFailure)).toBe('offline')
    expect(posts()).toHaveLength(0)

    vi.mocked(net.isOnline).mockReturnValueOnce(true)
    expect(await generate().catch(unsentRequestFailure)).toBeNull()
    expect(posts()).toHaveLength(1)
  })

  it('retries a stalled system proxy setup and does not dispatch the expired fetch', async () => {
    vi.useFakeTimers()
    const { routes, sessionFetch } = create()
    const system = vi.mocked(session.fromPartition).mock.results[1].value
    let release!: () => void
    system.setProxy.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve }))
    const expired = expect(routes.systemProxyFetch('https://fixture.invalid')).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(10001)
    await expired
    await expect(routes.resolveSystemProxy('https://fixture.invalid')).resolves.toBe('DIRECT')
    release()
    await Promise.resolve()
    expect(system.setProxy).toHaveBeenCalledTimes(2)
    expect(sessionFetch.mock.calls.some(([url]) => String(url).includes('fixture.invalid'))).toBe(false)
  })

  it('builds its own sessions for the direct and system-proxy paths and fetches only through them', () => {
    const globalFetch = vi.spyOn(globalThis, 'fetch')
    const { chromiumSessionFetch } = create()
    expect(vi.mocked(session.fromPartition).mock.calls.map(([partition]) => partition)).toEqual(['xingmang-site-direct', 'xingmang-system-proxy'])
    expect(chromiumSessionFetch.mock.calls.map(([target]) => target)).toEqual([
      session.defaultSession,
      ...vi.mocked(session.fromPartition).mock.results.map((result) => result.value),
    ])
    expect(globalFetch).not.toHaveBeenCalled()
  })

  it('sends a chat message on the session only when it cannot connect directly, without the cookies of the session', async () => {
    const globalFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('direct'))
    const { routes, sessionFetch } = create({}, async () => new Response('session'))
    const url = 'https://xm.solov.cc/v1/messages'
    function chatRequests() {
      return sessionFetch.mock.calls.filter(([input]) => String(input) === url)
    }
    expect(await (await routes.chatFetch(url, { method: 'POST', body: 'hi' })).text()).toBe('direct')
    expect(chatRequests()).toHaveLength(0)
    globalFetch.mockRejectedValueOnce(new TypeError('fetch failed', { cause: Object.assign(new Error('no'), { code: 'ENOTFOUND' }) }))
    expect(await (await routes.chatFetch(url, { method: 'POST', body: 'hi' })).text()).toBe('session')
    expect(chatRequests()).toEqual([[url, { method: 'POST', body: 'hi', credentials: 'omit' }]])
  })

  it('hands a route change to the main window event handler only', () => {
    const onRelayRouteChanged = vi.fn()
    const onProxyBypassEnded = vi.fn()
    const { routes } = create({ onRelayRouteChanged, onProxyBypassEnded })
    routes.notifyRelayRouteChanged()
    expect(onRelayRouteChanged).toHaveBeenCalledTimes(1)
    expect(onProxyBypassEnded).not.toHaveBeenCalled()
  })

  // 0.2.22 性能体检第 11 条：只用星芒账号时不查历史账号的站。
  it('checks only the xm site at startup, and the historical site once it is asked to', async () => {
    const { routes, sessionFetch } = create()
    function sitesAsked(): string[] {
      return [...new Set(sessionFetch.mock.calls.map(([input]) => relayEndpointForUrl(String(input))?.siteId ?? 'other'))]
    }
    await vi.waitFor(() => expect(sitesAsked()).toEqual(['solov']))
    for (let turn = 0; turn < 8; turn++) await new Promise((resolve) => setImmediate(resolve))
    expect(sitesAsked()).toEqual(['solov'])
    routes.relayRouteController.ensureWatching('solov-api')
    await vi.waitFor(() => expect(sitesAsked()).toEqual(['solov', 'solov-api']))
  })

  it('tells the main window about a route change only on the site of the current account', async () => {
    const answer: typeof fetch = async () => new Response('{"success":true}', { headers: { 'content-type': 'application/json' } })
    for (const accountSiteId of ['solov', 'solov-api']) {
      const onRelayRouteChanged = vi.fn()
      const { routes } = create({ onRelayRouteChanged, readAccountSiteId: () => accountSiteId }, answer)
      routes.relayRouteController.ensureWatching('solov-api')
      await vi.waitFor(() => expect(routes.relayRouteController.lines()['solov-api']).toEqual({ line: 'primary', settled: true }))
      expect(onRelayRouteChanged).toHaveBeenCalledTimes(accountSiteId === 'solov-api' ? 1 : 0)
    }
  })

  it('reads the latest route status through a getter that starts out empty', () => {
    const { routes } = create()
    expect(routes.latestRouteStatus()).toBeNull()
  })

  it('keeps the provisional xm tool line out of the selected configuration target', () => {
    const { routes } = create()
    expect(routes.toolRouting.lines().solov).toEqual({ line: 'direct', settled: false })
    expect(routes.toolRouting.selection('solov')).toBeUndefined()
    const snapshot = routes.toolRouteController.snapshot()
    vi.spyOn(routes.toolRouteController, 'snapshot').mockReturnValue({ ...snapshot, settled: true })
    expect(routes.toolRouting.selection('solov')).toBe('direct')
  })
})

describe('coming back to the relay', () => {
  const accountUrl = 'https://xm.solov.cc/api/user/self'

  function connect(siteId = 'solov') {
    const network = { up: true }
    const answer: typeof fetch = async () => {
      if (!network.up) throw new TypeError('net::ERR_NAME_NOT_RESOLVED')
      return new Response('{"success":true}', { headers: { 'content-type': 'application/json' } })
    }
    const { routes } = create({ readAccountSiteId: () => siteId }, answer)
    // 工具线路那一套探测自己建连接，不经过上面那个假的。
    vi.spyOn(routes.toolRouteController, 'start').mockImplementation(() => undefined)
    vi.spyOn(routes.toolRouteController, 'recheck').mockImplementation(() => undefined)
    const onOnline = vi.fn()
    const handles = startToolRouteFollowing(routes, {
      systemService: { antigravity: { follow: vi.fn(async () => undefined) } } as never,
      readAccountSiteId: () => siteId, readAccountOwner: () => null, runAccountWork: (task) => task(), onFollowError: vi.fn(), onOnline,
    })
    disposers.push(() => { clearInterval(handles.routeOnlineTimer); handles.unsubscribeToolRoutes() })
    return { routes, network, onOnline, handles }
  }

  // 断得短，或者只是路由器往外那一段断了：电脑从头到尾都说自己在线。
  it('asks the pages to read again once requests go through after failing, although the computer never said it was offline', async () => {
    const { routes, network, onOnline } = connect()
    expect((await routes.routedAccountFetch(accountUrl)).ok).toBe(true)
    network.up = false
    await expect(routes.routedAccountFetch(accountUrl)).rejects.toThrow()
    expect(onOnline).not.toHaveBeenCalled()
    network.up = true
    await routes.routedAccountFetch(accountUrl)
    expect(onOnline).toHaveBeenCalledTimes(1)
    for (let turn = 0; turn < 3; turn++) await routes.routedAccountFetch(accountUrl)
    expect(onOnline).toHaveBeenCalledTimes(1)
  })

  it('counts the health check that was running anyway, even while no page is asking for anything', async () => {
    const { routes, network, onOnline } = connect()
    network.up = false
    await expect(routes.routedRelayFetch('https://xm.solov.cc/v1/models')).rejects.toThrow()
    network.up = true
    routes.relayRouteController.recheck('manual')
    await vi.waitFor(() => expect(onOnline).toHaveBeenCalledTimes(1))
  })

  it('ignores the site nobody is signed in to, and stops after shutdown', async () => {
    const other = connect('solov-api')
    other.network.up = false
    await expect(other.routes.routedAccountFetch(accountUrl)).rejects.toThrow()
    other.network.up = true
    await other.routes.routedAccountFetch(accountUrl)
    expect(other.onOnline).not.toHaveBeenCalled()

    const closed = connect()
    closed.network.up = false
    await expect(closed.routes.routedAccountFetch(accountUrl)).rejects.toThrow()
    closed.handles.unsubscribeToolRoutes()
    closed.network.up = true
    await closed.routes.routedAccountFetch(accountUrl)
    expect(closed.onOnline).not.toHaveBeenCalled()
  })

  it('reads again only once when the computer itself also noticed it was offline', async () => {
    const { routes, network, onOnline, handles } = connect()
    network.up = false
    await expect(routes.routedAccountFetch(accountUrl)).rejects.toThrow()
    network.up = true
    handles.onRouteResume()
    await routes.routedAccountFetch(accountUrl)
    expect(onOnline).toHaveBeenCalledTimes(1)
  })
})

describe('tool route following', () => {
  function follow(siteId = 'solov', settled = true) {
    let owner: string | null = 'owner'
    let tool = { line: 'direct' as RelayEndpointId, settled }
    let historical = { line: 'primary' as RelayEndpointId, settled }
    let listener: ((snapshot: typeof tool & { lastChange?: { reason: string } }) => void) | undefined
    let applicationListener: ((siteId: string) => void) | undefined
    const unsubscribe = vi.fn()
    const unsubscribeApplication = vi.fn()
    const routes = {
      relayRouteController: {
        subscribe: vi.fn((next: typeof applicationListener) => { applicationListener = next; return unsubscribeApplication }),
        lastChange: vi.fn(() => ({ reason: 'health-failed' })),
      },
      toolRouteController: {
        line: () => tool.line,
        snapshot: () => tool,
        subscribe: vi.fn((next: typeof listener) => { listener = next; return unsubscribe }),
        start: vi.fn(),
      },
      toolRouteStatusBoard: { update: vi.fn() },
      toolRouting: createToolRouteRoutingSnapshot({}, () => ({ 'solov-api': historical }), () => tool),
      notifyRelayRouteChanged: vi.fn(),
      recheckRoutes: vi.fn(),
      relayReconnect: createRelayReconnectWatch(),
    }
    const followToolRoutes = vi.fn(async (_request: ToolRouteFollowRequest): Promise<void> => undefined)
    const followExternalClientRoutesNow = vi.fn(async (_isCurrent: () => boolean): Promise<void> => undefined)
    const runAccountWork = vi.fn((task: () => Promise<void>) => task())
    const onFollowError = vi.fn()
    const onReadyAccount = vi.fn()
    const followAntigravity = vi.fn(async () => undefined)
    const handles = startToolRouteFollowing(routes as unknown as Parameters<typeof startToolRouteFollowing>[0], {
      systemService: { followToolRoutes, followExternalClientRoutesNow, antigravity: { follow: followAntigravity } } as never,
      readAccountSiteId: () => siteId,
      readAccountOwner: () => owner,
      runAccountWork,
      onFollowError,
      onReadyAccount,
    })
    disposers.push(() => clearInterval(handles.routeOnlineTimer))
    const queue = handles.toolRouteFollowing
    return {
      routes, handles, queue, followToolRoutes, followExternalClientRoutesNow, runAccountWork, onFollowError,
      followAntigravity, unsubscribe, unsubscribeApplication, onReadyAccount,
      activate() { queue.setAccount(owner); queue.setReady() },
      setLiveAccount(next: string | null, site = siteId) { owner = next; siteId = site },
      emit(snapshot: { line: RelayEndpointId, settled?: boolean, lastChange?: { reason: string } }) {
        tool = { line: snapshot.line, settled: snapshot.settled ?? true }
        listener?.({ ...snapshot, ...tool })
      },
      emitApplication(changed: string, line: RelayEndpointId = 'direct', confirmed = true) {
        if (changed === 'solov-api') historical = { line, settled: confirmed }
        applicationListener?.(changed)
      },
    }
  }

  it('listens for line changes before it starts checking tool routes', () => {
    const { routes, handles, unsubscribe, unsubscribeApplication } = follow()
    const [subscribed] = routes.toolRouteController.subscribe.mock.invocationCallOrder
    const [started] = routes.toolRouteController.start.mock.invocationCallOrder
    const [applicationSubscribed] = routes.relayRouteController.subscribe.mock.invocationCallOrder
    expect(subscribed).toBeLessThan(started)
    expect(applicationSubscribed).toBeLessThan(started)
    handles.unsubscribeToolRoutes()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    expect(unsubscribeApplication).toHaveBeenCalledTimes(1)
  })

  it('has Antigravity follow the tool line for an xm account, only when the line changes', () => {
    const { followAntigravity, emit, emitApplication } = follow()
    emit({ line: 'direct' })
    expect(followAntigravity).not.toHaveBeenCalled()
    emit({ line: 'primary', lastChange: { reason: 'unreachable' } })
    expect(followAntigravity.mock.calls).toEqual([['route-changed']])
    // xm 账号的 Antigravity 跟的是工具线路，应用线路换了不算。
    emitApplication('solov')
    expect(followAntigravity).toHaveBeenCalledTimes(1)
  })

  it('has Antigravity follow the application line for a history account, and only for its own site', () => {
    const { followAntigravity, emit, emitApplication } = follow('solov-api')
    // 历史账号不走工具线路。
    emit({ line: 'primary', lastChange: { reason: 'unreachable' } })
    emitApplication('solov')
    expect(followAntigravity).not.toHaveBeenCalled()
    emitApplication('solov-api')
    expect(followAntigravity.mock.calls).toEqual([['route-changed']])
  })

  it('rewrites tool configs only when the line changes, and says whether it changed because of a fault', async () => {
    const { routes, queue, activate, followToolRoutes, emit } = follow()
    activate()
    await queue.whenIdle()
    followToolRoutes.mockClear()
    emit({ line: 'direct' })
    await queue.whenIdle()
    expect(followToolRoutes).not.toHaveBeenCalled()
    emit({ line: 'primary', lastChange: { reason: 'unreachable' } })
    await queue.whenIdle()
    emit({ line: 'direct', lastChange: { reason: 'recovered' } })
    await queue.whenIdle()
    emit({ line: 'primary', lastChange: { reason: 'failed' } })
    await queue.whenIdle()
    // Codex 对话太大换的线路由那边只提示 Codex 重开，这里不说「连不上换了」。
    emit({ line: 'direct', lastChange: { reason: 'payload-too-large' } })
    await queue.whenIdle()
    expect(followToolRoutes.mock.calls.map(([{ reason, fault }]) => ({ reason, fault }))).toEqual([
      { reason: 'route-changed', fault: true },
      { reason: 'route-changed', fault: false },
      { reason: 'route-changed', fault: true },
      { reason: 'route-changed', fault: false },
    ])
    expect(routes.toolRouteStatusBoard.update).toHaveBeenCalledTimes(5)
    expect(routes.notifyRelayRouteChanged).toHaveBeenCalledTimes(5)
  })

  it('waits for recovery and account binding even if a tool line changes before either is ready', async () => {
    const f = follow()
    f.emit({ line: 'primary' })
    expect(f.followToolRoutes).not.toHaveBeenCalled()
    f.queue.setAccount('owner')
    await f.queue.whenIdle()
    expect(f.runAccountWork).not.toHaveBeenCalled()
    f.queue.setReady()
    f.queue.setReady()
    f.queue.setAccount('owner')
    await f.queue.whenIdle()
    expect(f.runAccountWork).toHaveBeenCalledTimes(1)
    expect(f.followToolRoutes).toHaveBeenCalledWith(expect.objectContaining({ reason: 'startup' }))
    expect(f.followExternalClientRoutesNow).toHaveBeenCalledTimes(1)
    expect(f.routes.notifyRelayRouteChanged).toHaveBeenCalledTimes(1)
  })

  it.each(['solov', 'solov-api'])('waits for a real account and the first settled line on %s, regardless of window state', async (site) => {
    const f = follow(site, false)
    f.setLiveAccount(null)
    f.queue.setReady()
    f.handles.onRouteResume()
    await f.queue.whenIdle()
    expect(f.runAccountWork).not.toHaveBeenCalled()
    // A late successful restore can have the same site and line as the unauthenticated default.
    f.setLiveAccount('restored')
    f.queue.setAccount('restored')
    f.emitApplication('solov')
    if (site === 'solov') f.emitApplication('solov-api')
    else f.emit({ line: 'primary' })
    await f.queue.whenIdle()
    expect(f.runAccountWork).not.toHaveBeenCalled()
    if (site === 'solov') f.emit({ line: 'direct' })
    else f.emitApplication('solov-api', 'primary')
    await f.queue.whenIdle()
    expect(f.followToolRoutes).toHaveBeenCalledTimes(1)
    expect(f.followExternalClientRoutesNow).toHaveBeenCalledTimes(1)
    expect(f.followAntigravity).toHaveBeenCalledTimes(1)
    if (site === 'solov') f.emit({ line: 'primary', lastChange: { reason: 'failed' } })
    else f.emitApplication('solov-api', 'direct')
    await f.queue.whenIdle()
    expect(f.followToolRoutes).toHaveBeenLastCalledWith(expect.objectContaining({ reason: 'route-changed', fault: true }))
    expect(f.followExternalClientRoutesNow).toHaveBeenCalledTimes(2)
  })

  it('coalesces duplicate checks and replays only the latest line after a running follow', async () => {
    const f = follow()
    let release!: () => void
    f.followToolRoutes.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve }))
    f.activate()
    await Promise.resolve()
    const first = f.followToolRoutes.mock.calls[0][0].isCurrent!
    expect(first()).toBe(true)
    f.handles.onRouteResume()
    f.queue.setAccount('owner')
    f.emit({ line: 'primary', lastChange: { reason: 'failed' } })
    f.emit({ line: 'direct', lastChange: { reason: 'recovered' } })
    f.handles.onRouteResume()
    expect(first()).toBe(false)
    expect(f.runAccountWork).toHaveBeenCalledTimes(1)
    release()
    await f.queue.whenIdle()
    expect(f.runAccountWork).toHaveBeenCalledTimes(2)
    expect(f.followToolRoutes).toHaveBeenLastCalledWith(expect.objectContaining({ reason: 'route-changed', fault: false }))
    expect(f.followExternalClientRoutesNow).toHaveBeenCalledTimes(1)
    expect(f.followExternalClientRoutesNow.mock.calls[0][0]()).toBe(true)
  })

  it('runs a waiting payload follow right after the round in progress, ahead of every queued check', async () => {
    const f = follow()
    const order: string[] = []
    let release!: () => void
    f.followToolRoutes.mockImplementationOnce(async () => {
      order.push('first start')
      await new Promise<void>((resolve) => { release = resolve })
      order.push('first end')
    })
    f.followToolRoutes.mockImplementation(async (request) => { order.push(request.reason) })
    f.activate()
    await Promise.resolve()
    f.emit({ line: 'primary', lastChange: { reason: 'payload-too-large' } })
    const payload = f.queue.runPayload(async () => { order.push('payload'); return true })
    expect(order).toEqual(['first start'])
    release()
    expect(await payload).toBe(true)
    await f.queue.whenIdle()
    expect(order).toEqual(['first start', 'first end', 'payload', 'route-changed'])
  })

  it('still queues a wake recheck while only a payload follow is running', async () => {
    const f = follow()
    f.activate()
    await f.queue.whenIdle()
    f.followToolRoutes.mockClear()
    let release!: () => void
    const payload = f.queue.runPayload(async () => { await new Promise<void>((resolve) => { release = resolve }); return true })
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    f.handles.onRouteResume()
    expect(f.followToolRoutes).not.toHaveBeenCalled()
    release()
    await payload
    await f.queue.whenIdle()
    expect(f.followToolRoutes).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: 'resume' }))
  })

  it('drops waiting payload follows with the account and hands a failure back without stopping the queue', async () => {
    const f = follow()
    const never = vi.fn(async () => true)
    expect(await f.queue.runPayload(never)).toBe(false)
    f.activate()
    const waiting = f.queue.runPayload(never)
    f.queue.setAccount(null)
    expect(await waiting).toBe(false)
    f.queue.setAccount('owner')
    await expect(f.queue.runPayload(async () => { throw new Error('config busy') })).rejects.toThrow('config busy')
    await f.queue.whenIdle()
    expect(f.followToolRoutes).toHaveBeenCalled()
    f.handles.unsubscribeToolRoutes()
    expect(await f.queue.runPayload(never)).toBe(false)
    expect(never).not.toHaveBeenCalled()
  })

  it('checks the already confirmed history line once when a stalled restore finally promotes the account', async () => {
    const f = follow('solov-api', false)
    f.setLiveAccount(null)
    f.queue.setAccount(null)
    f.queue.setReady()
    f.emitApplication('solov-api', 'primary')
    await f.queue.whenIdle()
    expect(f.runAccountWork).not.toHaveBeenCalled()
    f.setLiveAccount('restored')
    f.queue.setAccount('restored') // onChanged
    f.queue.setAccount('restored') // onTransitionSettled
    await f.queue.whenIdle()
    expect(f.runAccountWork).toHaveBeenCalledTimes(1)
    expect(f.followToolRoutes).toHaveBeenCalledWith(expect.objectContaining({ reason: 'startup' }))
    expect(f.followExternalClientRoutesNow).toHaveBeenCalledTimes(1)
    expect(f.routes.notifyRelayRouteChanged).not.toHaveBeenCalled()
  })

  it.each(['solov', 'solov-api'])('keeps the payload watch asleep until %s is ready and alive across its own switch', async (site) => {
    const f = follow(site, false)
    f.queue.setAccount('owner')
    f.queue.setReady()
    expect(f.onReadyAccount).not.toHaveBeenCalled()
    if (site === 'solov') f.emit({ line: 'primary' })
    else f.emitApplication('solov-api', 'primary')
    await f.queue.whenIdle()
    expect(f.onReadyAccount.mock.calls.map(([owner]) => owner)).toEqual(['owner'])
    if (site === 'solov') f.emit({ line: 'direct', lastChange: { reason: 'payload-too-large' } })
    else f.emitApplication('solov-api', 'direct')
    await f.queue.whenIdle()
    expect(f.onReadyAccount.mock.calls.map(([owner]) => owner)).toEqual(['owner'])
    f.queue.setAccount(null)
    expect(f.onReadyAccount.mock.calls.map(([owner]) => owner)).toEqual(['owner', null])
    f.queue.setAccount('owner')
    f.handles.unsubscribeToolRoutes()
    expect(f.onReadyAccount.mock.calls.map(([owner]) => owner)).toEqual(['owner', null, 'owner', null])
  })

  it('dates the playback boundary from the new login even if neither account had a route yet', async () => {
    vi.useFakeTimers()
    const f = follow('solov', false)
    f.activate()
    f.queue.setAccount(null)
    vi.setSystemTime(10_000)
    f.setLiveAccount('second')
    f.queue.setAccount('second')
    expect(f.onReadyAccount).not.toHaveBeenCalled()
    vi.setSystemTime(20_000)
    f.emit({ line: 'direct' })
    await f.queue.whenIdle()
    expect(f.onReadyAccount.mock.calls).toEqual([['second', 10_000]])
  })

  it('invalidates previous owners, pending work and delayed callbacks across transitions and shutdown', async () => {
    const f = follow()
    f.activate()
    await f.queue.whenIdle()
    const first = f.followExternalClientRoutesNow.mock.calls[0][0]
    f.queue.setAccount(null)
    expect(first()).toBe(false)
    f.emit({ line: 'primary' })
    f.setLiveAccount('new', 'solov-api')
    f.queue.setAccount('new')
    await f.queue.whenIdle()
    expect(f.followToolRoutes).toHaveBeenCalledTimes(2)
    const second = f.followExternalClientRoutesNow.mock.calls[1][0]
    expect(second()).toBe(true)
    f.handles.onRouteResume()
    f.handles.unsubscribeToolRoutes()
    expect(second()).toBe(false)
    f.queue.setAccount('new')
    await f.queue.whenIdle()
    expect(f.followToolRoutes).toHaveBeenCalledTimes(2)
  })

  it('drops deferred work during an outage and rechecks the same line when it is confirmed again', async () => {
    const f = follow()
    f.activate()
    await f.queue.whenIdle()
    const current = f.followExternalClientRoutesNow.mock.calls[0][0]
    f.emit({ line: 'direct', settled: false })
    f.handles.onRouteResume()
    await f.queue.whenIdle()
    expect(current()).toBe(false)
    expect(f.runAccountWork).toHaveBeenCalledTimes(1)
    f.emit({ line: 'direct' })
    await f.queue.whenIdle()
    expect(current()).toBe(false)
    expect(f.runAccountWork).toHaveBeenCalledTimes(2)
  })

  it('cancels an in-flight follow even when the same account signs back in on the same line', async () => {
    const f = follow()
    let release!: () => void
    f.followToolRoutes.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve }))
    f.activate()
    await Promise.resolve()
    const first = f.followToolRoutes.mock.calls[0][0].isCurrent!
    f.queue.setAccount(null)
    f.queue.setAccount('owner')
    expect(first()).toBe(false)
    release()
    await f.queue.whenIdle()
    expect(f.runAccountWork).toHaveBeenCalledTimes(2)
    expect(f.followExternalClientRoutesNow).toHaveBeenCalledTimes(1)
    expect(f.followExternalClientRoutesNow.mock.calls[0][0]()).toBe(true)
  })

  it('checks live identity again before entering account work and before the desktop step', async () => {
    const f = follow()
    f.activate()
    f.setLiveAccount(null)
    await f.queue.whenIdle()
    expect(f.runAccountWork).not.toHaveBeenCalled()
    f.setLiveAccount('other')
    f.followToolRoutes.mockImplementationOnce(async () => f.setLiveAccount('third'))
    f.queue.setAccount('other')
    await f.queue.whenIdle()
    expect(f.followToolRoutes).toHaveBeenCalledTimes(1)
    expect(f.followExternalClientRoutesNow).not.toHaveBeenCalled()
  })

  it('continues with desktop checks after a CLI failure and accepts another wake without losing the guard', async () => {
    const f = follow()
    const error = new Error('mock write')
    f.followToolRoutes.mockRejectedValueOnce(error)
    f.activate()
    await f.queue.whenIdle()
    const current = f.followExternalClientRoutesNow.mock.calls[0][0]
    expect(f.onFollowError).toHaveBeenCalledWith(error)
    f.handles.onRouteResume()
    f.handles.onRouteResume()
    await f.queue.whenIdle()
    expect(f.followToolRoutes).toHaveBeenCalledTimes(2)
    expect(f.followExternalClientRoutesNow).toHaveBeenCalledTimes(2)
    expect(current()).toBe(true)
  })

  it('leaves the renderer alone for a history account unless the line changed', () => {
    const { routes, emit } = follow('solov-api')
    emit({ line: 'direct' })
    expect(routes.notifyRelayRouteChanged).not.toHaveBeenCalled()
    emit({ line: 'primary' })
    expect(routes.notifyRelayRouteChanged).toHaveBeenCalledTimes(1)
  })

  it('rechecks routes on wake and when the network comes back', async () => {
    vi.useFakeTimers()
    vi.mocked(net.isOnline).mockReturnValue(false)
    const { routes, handles, queue, activate, followToolRoutes } = follow()
    activate()
    await queue.whenIdle()
    expect(powerMonitor.on).toHaveBeenCalledWith('resume', handles.onRouteResume)
    handles.onRouteResume()
    await queue.whenIdle()
    expect(routes.recheckRoutes).toHaveBeenLastCalledWith('resume')

    vi.mocked(net.isOnline).mockReturnValue(true)
    vi.advanceTimersByTime(15_000)
    await queue.whenIdle()
    expect(routes.recheckRoutes).toHaveBeenLastCalledWith('network')
    vi.advanceTimersByTime(15_000)
    expect(routes.recheckRoutes).toHaveBeenCalledTimes(2)
    expect(followToolRoutes.mock.calls.map(([request]) => request.reason)).toEqual(['startup', 'resume', 'network'])
  })
})
