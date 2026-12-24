import { afterEach, describe, expect, it, vi } from 'vitest'
import * as payload from '../codex-payload-limit'
import { buildAccountIdentity } from '../account-identity-tracker'
import { createCodexPayloadLimitService, createCodexPayloadNoticeBoard } from '../codex-payload-limit'
import {
  createToolRouteRoutingSnapshot,
  relayProviderBaseUrls,
  relayRouteSiteIds,
  type RelayEndpointId,
  type RelayRouteLine,
  type RelayRoutePreferences,
  type RelayRouteSiteId,
} from '../relay-sites'
import type { RelayRouteHoldResult } from '../relay-route-controller'
import { codexPayloadRouting, startCodexPayloadWatch, type CodexPayloadWatchOptions } from './codex-payload-watch'
import type { ToolRouteFollowRequest } from '../system-service'

afterEach(() => { vi.restoreAllMocks() })

function wiring(options: {
  siteId?: RelayRouteSiteId
  owner?: string
  preferences?: RelayRoutePreferences
  toolLine?: RelayEndpointId | RelayRouteLine
  appLine?: RelayRouteLine
  officialCodex?: boolean
} = {}) {
  const account = { siteId: options.siteId ?? 'solov', owner: options.owner ?? null }
  const toolHold = vi.fn(async (_trigger: string): Promise<RelayRouteHoldResult> => 'switched')
  const appHold = vi.fn(async (_siteId: string, _trigger: string): Promise<RelayRouteHoldResult> => 'switched')
  const followToolRoutes = vi.fn(async (_request: ToolRouteFollowRequest) => ({ rewritten: ['codex' as const] }))
  const runAccountWork = vi.fn((task: () => Promise<boolean>) => task())
  const noteCodexPayloadRestart = vi.fn(async (_stillCurrent?: () => boolean) => true)
  const notifyRelayRouteChanged = vi.fn()
  const notifyHost = vi.fn()
  const clock = { now: 1_800_000_000_000 }
  const notices = createCodexPayloadNoticeBoard(() => clock.now)
  const routes = {
    toolRouteController: { holdDirect: toolHold },
    relayRouteController: { holdDirect: appHold },
    toolRouting: createToolRouteRoutingSnapshot(
      options.preferences ?? { solov: 'auto', 'solov-api': 'auto' },
      () => ({ 'solov-api': options.appLine ?? { line: 'primary', settled: true } }),
      () => options.toolLine ?? 'primary',
    ),
    notifyRelayRouteChanged,
  } as unknown as CodexPayloadWatchOptions['routes']
  const config = {
    readAccountSiteId: () => account.siteId,
    readAccountOwner: () => account.owner,
    runAccountWork,
    routes,
    systemService: {
      followToolRoutes,
      noteCodexPayloadRestart,
      readStoredConfig: () => ({ version: 2, ...(options.officialCodex ? { officialProviders: ['codex'] } : {}) }),
    } as unknown as CodexPayloadWatchOptions['systemService'],
    notices,
    notifyHost,
  }
  return { routing: codexPayloadRouting(config), config, account, toolHold, appHold, followToolRoutes, runAccountWork,
    noteCodexPayloadRestart, notifyRelayRouteChanged, notifyHost, notices, clock }
}

function signedIn(siteId: RelayRouteSiteId, line: RelayRouteLine = { line: 'direct', settled: true }) {
  return wiring({
    siteId, owner: buildAccountIdentity(siteId, 36, 1),
    ...(siteId === 'solov' ? { toolLine: line } : { appLine: line }),
  })
}

function payloadTooLarge(run: ReturnType<typeof wiring>) {
  const service = createCodexPayloadLimitService({
    ...run.routing, readState: () => null, writeState: async () => undefined, now: () => run.clock.now,
  })
  return service.payloadTooLarge({
    sessionId: 'session', url: relayProviderBaseUrls(run.account.siteId).codex, at: run.clock.now, rolloutBytes: 1,
  })
}

function watched(run: ReturnType<typeof wiring>) {
  const readState = vi.fn(() => null)
  const writeState = vi.fn(async () => undefined)
  vi.spyOn(payload, 'createCodexPayloadStateStore').mockReturnValue({ readState, writeState })
  const create = vi.spyOn(payload, 'createCodexRolloutWatcher').mockImplementation(() => ({
    start: vi.fn(), dispose: vi.fn(), flush: vi.fn(), pollNow: vi.fn(),
  }))
  const watch = startCodexPayloadWatch({
    ...run.config, codexHome: 'mock-home', managerDataDirectory: 'mock-data',
    runtimeLog: { log: vi.fn(), exception: vi.fn() } as unknown as CodexPayloadWatchOptions['runtimeLog'],
  })
  const event = { sessionId: 'session', url: relayProviderBaseUrls(run.account.siteId).codex, at: Date.now(), rolloutBytes: 1 }
  return { watch, create, readState, writeState, event }
}

describe('account-bound Codex rollout monitoring', () => {
  it('never opens session storage as a guest, catches up once when ready and ignores stale callbacks', () => {
    const run = wiring()
    const { watch, create, readState, writeState, event } = watched(run)
    watch.setAccount(null)
    expect(create).not.toHaveBeenCalled()
    expect(readState).not.toHaveBeenCalled()
    run.account.owner = 'first'
    watch.setAccount('first')
    watch.setAccount('first')
    expect(create).toHaveBeenCalledTimes(1)
    expect(create.mock.calls[0][0].notBefore).toBeUndefined()
    expect(create.mock.results[0].value.start).toHaveBeenCalledTimes(1)
    watch.setAccount(null)
    expect(create.mock.results[0].value.dispose).toHaveBeenCalledTimes(1)
    watch.setAccount('first')
    expect(create.mock.calls[1][0].notBefore).toBeUndefined()
    const old = create.mock.calls[0][0]
    old.onPayloadTooLarge(event)
    old.onLargeSession?.({ sessionId: 'large', rolloutBytes: payload.codexPayloadNearingBytes })
    expect(run.toolHold).not.toHaveBeenCalled()
    expect(run.notifyHost).not.toHaveBeenCalled()
    expect(writeState).not.toHaveBeenCalled()
    run.account.owner = 'second'
    watch.setAccount('second', event.at + 1)
    expect(create.mock.calls[2][0].notBefore).toBe(event.at + 1)
    expect(readState).toHaveBeenCalledTimes(1)
    watch.dispose()
    create.mock.calls[2][0].onPayloadTooLarge(event)
    watch.setAccount('second')
    expect(create).toHaveBeenCalledTimes(3)
    expect(run.toolHold).not.toHaveBeenCalled()
  })

  it.each(['solov', 'solov-api'] as const)('allows the %s payload switch itself to finish, but cancels a late result after pausing', async (site) => {
    const line: RelayRouteLine = { line: 'primary', settled: true }
    const run = signedIn(site, line)
    const { watch, create, event } = watched(run)
    watch.setAccount(run.account.owner)
    const first = create.mock.calls[0][0]
    first.onPayloadTooLarge(event)
    line.line = 'direct'
    watch.setAccount(run.account.owner)
    await vi.waitFor(() => expect(run.noteCodexPayloadRestart).toHaveBeenCalledTimes(1))
    expect(create).toHaveBeenCalledTimes(1)
    expect(run.runAccountWork).toHaveBeenCalledTimes(1)
    first.onPayloadTooLarge({ ...event, sessionId: 'another' })
    watch.setAccount(null)
    watch.setAccount(run.account.owner)
    await Promise.resolve()
    await Promise.resolve()
    expect(run.followToolRoutes).toHaveBeenCalledTimes(1)
    expect(run.notifyHost).not.toHaveBeenCalled()
    watch.dispose()
  })
})

describe('codex payload watch wiring', () => {
  it('moves the xm tool line and the historical app line', async () => {
    const run = signedIn('solov')
    expect(await run.routing.holdDirect('solov', 'payload-too-large')).toBe('switched')
    expect(run.toolHold).toHaveBeenCalledWith('payload-too-large', expect.any(Function))
    const history = signedIn('solov-api')
    expect(await history.routing.holdDirect('solov-api', 'payload-too-large')).toBe('switched')
    expect(history.appHold).toHaveBeenCalledWith('solov-api', 'payload-too-large', expect.any(Function))
  })

  it('reads the line written into tool configs and whether Codex is on the account', () => {
    const run = wiring({ preferences: { solov: 'auto', 'solov-api': 'auto' }, toolLine: 'direct' })
    expect(run.routing.preference('solov')).toBe('auto')
    expect(wiring({ preferences: { solov: 'primary' } }).routing.preference('solov')).toBe('primary')
    expect(run.routing.toolLine('solov')).toBe('direct')
    expect(run.routing.toolLine('solov-api')).toBe('primary')
    expect(run.routing.codexOnRelay()).toBe(true)
    expect(wiring({ officialCodex: true }).routing.codexOnRelay()).toBe(false)
  })

  describe.each(relayRouteSiteIds)('%s payload follow', (siteId) => {
    it.each(['switched', 'already'] as const)('waits for the Codex write before verifying the saved address on %s', async (result) => {
      const run = signedIn(siteId)
      let finish!: () => void
      const writing = new Promise<void>((resolve) => { finish = resolve })
      // 换线通知可能已先写好，这一轮没有再改也要回读。
      run.followToolRoutes.mockImplementationOnce(async () => {
        await writing
        return { rewritten: [] }
      })
      const following = run.routing.followCodex(siteId, result, () => true)
      expect(run.runAccountWork).toHaveBeenCalledTimes(1)
      expect(run.followToolRoutes).toHaveBeenCalledWith({ reason: 'payload', providers: ['codex'], isCurrent: expect.any(Function) })
      expect(run.noteCodexPayloadRestart).not.toHaveBeenCalled()
      finish()
      expect(await following).toBe(true)
      expect(run.noteCodexPayloadRestart).toHaveBeenCalledTimes(1)
    })

    it('does not treat a switch or rewrite as proof of the saved direct address', async () => {
      const run = signedIn(siteId)
      run.noteCodexPayloadRestart.mockResolvedValueOnce(false)
      expect(await run.routing.followCodex(siteId, 'switched', () => true)).toBe(false)
      expect(run.noteCodexPayloadRestart).toHaveBeenCalledTimes(1)
    })

    it('falls back to a new conversation when following fails', async () => {
      const run = signedIn(siteId)
      run.followToolRoutes.mockRejectedValueOnce(new Error('config busy'))
      await payloadTooLarge(run)
      expect(run.noteCodexPayloadRestart).not.toHaveBeenCalled()
      expect(run.notices.current()?.kind).toBe('unfollowed')
    })

    it('discards a switch from an earlier login of the same account without notifying the new session', async () => {
      const run = signedIn(siteId)
      const switching = payloadTooLarge(run)
      run.account.owner = buildAccountIdentity(siteId, 36, 2)
      await switching
      expect(run.followToolRoutes).not.toHaveBeenCalled()
      expect(run.noteCodexPayloadRestart).not.toHaveBeenCalled()
      expect(run.notifyHost).not.toHaveBeenCalled()
    })

    it('drops a late result after switching accounts or leaving the relay', async () => {
      const run = signedIn(siteId)
      const following = run.routing.followCodex(siteId, 'switched', () => true)
      run.account.owner = buildAccountIdentity(siteId, 37, 2)
      expect(run.followToolRoutes.mock.calls[0][0].isCurrent?.()).toBe(false)
      expect(await following).toBe(false)
      let current = true
      const leaving = run.routing.followCodex(siteId, 'already', () => current)
      current = false
      expect(await leaving).toBe(false)
      expect(run.noteCodexPayloadRestart).not.toHaveBeenCalled()
    })

    it('keeps the account guard live while checking running tools', async () => {
      const run = signedIn(siteId)
      run.noteCodexPayloadRestart.mockImplementationOnce(async (current) => {
        run.account.owner = null
        return current?.() ?? true
      })
      expect(await run.routing.followCodex(siteId, 'already', () => true)).toBe(false)
    })

    it('requires a settled direct line and an identified owner even after a fresh switch', async () => {
      const guest = signedIn(siteId)
      guest.account.owner = null
      for (const run of [
        signedIn(siteId, { line: 'direct', settled: false }),
        signedIn(siteId, { line: 'primary', settled: true }),
        guest,
      ]) {
        expect(await run.routing.followCodex(siteId, 'switched', () => true)).toBe(false)
        expect(run.followToolRoutes).not.toHaveBeenCalled()
        expect(run.noteCodexPayloadRestart).not.toHaveBeenCalled()
      }
    })

    it('rechecks the line after the write finishes', async () => {
      const line: RelayRouteLine = { line: 'direct', settled: true }
      const run = signedIn(siteId, line)
      const following = run.routing.followCodex(siteId, 'switched', () => true)
      expect(run.followToolRoutes).toHaveBeenCalledTimes(1)
      line.line = 'primary'
      expect(await following).toBe(false)
      expect(run.noteCodexPayloadRestart).not.toHaveBeenCalled()
    })
  })

  it('tells who is signed in so a late result can be told apart', () => {
    expect(wiring().routing.accountOwner?.()).toBeNull()
    expect(signedIn('solov').routing.accountOwner?.()).toBe(buildAccountIdentity('solov', 36, 1))
  })

  it('puts a notice up for the window and as a system notification under its id', () => {
    const run = wiring()
    run.routing.notify('locked')
    expect(run.notices.current()).toEqual({ id: run.clock.now, kind: 'locked' })
    expect(run.notifyRelayRouteChanged).toHaveBeenCalledTimes(1)
    expect(run.notifyHost).toHaveBeenCalledWith('locked', String(run.clock.now))
  })
})
