import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RelayRouteConclusions } from './relay-route-controller'
import type { RelayEndpointId, RelayRoutePreference } from './relay-sites'
import { parseRouteStatus, type RouteStatus } from './route-status-file'
import {
  createToolRouteController,
  createToolRouteStateStore,
  parseToolRouteState,
  toolRouteCooldownMs,
  toolRouteFailureProbeGapMs,
  toolRouteHongKongAssignable,
  toolRouteIncidentWaitMs,
  toolRouteLegitimateAddresses,
  toolRouteMinSwitchGapMs,
  toolRouteRecheckIntervalMs,
  toolRouteRecoveryProbeIntervalMs,
  toolRouteRecoveryStreak,
  toolRouteSameEntrance,
  type ToolRouteNotice,
  type ToolRouteProbeResult,
  type ToolRouteSnapshot,
  type ToolRouteStoredState,
} from './tool-route-controller'

// RFC 5737 documentation addresses only; none of them is a real xm entrance.
const legitDirect = '192.0.2.10'
const foreign = '203.0.113.50'
const fakeIp = '198.18.0.7'
const cloudflare = '104.16.1.1'
const hourMs = 60 * 60_000
const dayMs = 24 * hourMs
const startedAt = 1_800_000_000_000

const directories: string[] = []

afterEach(() => {
  while (directories.length) fs.rmSync(directories.pop() as string, { recursive: true, force: true })
})

function pass(addresses: string[] = [legitDirect]): ToolRouteProbeResult {
  return { ok: true, addresses }
}

function fail(kind: ToolRouteProbeResult['kind'] = 'timeout', addresses: string[] = [legitDirect]): ToolRouteProbeResult {
  return { ok: false, kind, addresses }
}

function status(overrides: Record<string, unknown> = {}): RouteStatus {
  const parsed = parseRouteStatus(JSON.stringify({
    v: 1,
    updated_at: '2026-10-08T00:00:00Z',
    incident: { line: null, state: 'none', since: null },
    lines: { direct: { target: 'lax', proxied: false, healthy: true, legit_ips: [legitDirect] } },
    hk_enabled: false,
    hk_recommended: false,
    ...overrides,
  }))
  if (!parsed) throw new Error('fixture status did not parse')
  return parsed
}

interface FakeTimer {
  callback: () => void
  dueAt: number
  order: number
}

interface HarnessOptions {
  preference?: RelayRoutePreference
  /** Defaults to a machine that already settled on Los Angeles; null is a fresh install. */
  stored?: ToolRouteStoredState | null
  legacy?: RelayRouteConclusions
  status?: RouteStatus | null
  clock?: number
  /** What the installed image skill script says about Hong Kong addresses; left out = the dependency is not wired. */
  skillSupportsHongKong?: boolean
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve))
}

function harness(options: HarnessOptions = {}) {
  let clock = options.clock ?? startedAt
  let order = 0
  const results: Record<RelayEndpointId, ToolRouteProbeResult> = { direct: pass(), primary: pass([cloudflare]) }
  const probes: RelayEndpointId[] = []
  const statusReads: boolean[] = []
  const timers = new Set<FakeTimer>()
  const writes: ToolRouteStoredState[] = []
  const notices: ToolRouteNotice[] = []
  const snapshots: ToolRouteSnapshot[] = []
  const events: Array<{ event: string; detail: Record<string, unknown> }> = []
  const routeStatus = { current: options.status === undefined ? null : options.status }
  let hongKongSkillChecks = 0
  const controller = createToolRouteController({
    preference: options.preference ?? 'auto',
    readState: () => options.stored === undefined ? { line: 'direct', failures: {}, notices: {} } : options.stored,
    writeState: async (value) => { writes.push(value) },
    readLegacyConclusions: () => options.legacy ?? { lines: {}, changes: {} },
    probe: async (line) => {
      probes.push(line)
      return results[line]
    },
    readStatus: async ({ fresh }) => {
      statusReads.push(fresh)
      return routeStatus.current
    },
    ...(options.skillSupportsHongKong === undefined ? {} : {
      skillSupportsHongKong: () => {
        hongKongSkillChecks++
        return options.skillSupportsHongKong === true
      },
    }),
    notify: (notice) => { notices.push(notice) },
    schedule(callback, delayMs) {
      const timer = { callback, dueAt: clock + delayMs, order: order++ }
      timers.add(timer)
      return () => { timers.delete(timer) }
    },
    now: () => clock,
    log: (_level, event, _message, detail) => { events.push({ event, detail }) },
  })
  controller.subscribe((value) => { snapshots.push(value) })
  return {
    controller,
    results,
    probes,
    statusReads,
    timers,
    writes,
    notices,
    snapshots,
    routeStatus,
    hongKongSkillChecks: () => hongKongSkillChecks,
    now: () => clock,
    advance(ms: number) { clock += ms },
    events: (event: string) => events.filter((entry) => entry.event === event).map((entry) => entry.detail),
    pendingDelays: () => [...timers].sort((a, b) => a.dueAt - b.dueAt || a.order - b.order).map((timer) => timer.dueAt - clock),
    async fireNext() {
      const [timer] = [...timers].sort((a, b) => a.dueAt - b.dueAt || a.order - b.order)
      if (!timer) throw new Error('no timer pending')
      timers.delete(timer)
      clock = Math.max(clock, timer.dueAt)
      timer.callback()
      await settle()
    },
    async fireUntil(predicate: () => boolean, limit = 50) {
      for (let step = 0; step < limit && !predicate(); step++) await this.fireNext()
      if (!predicate()) throw new Error('condition never reached')
    },
  }
}

type Harness = ReturnType<typeof harness>

async function failDirectThreeRounds(run: Harness): Promise<void> {
  run.results.direct = fail('timeout')
  run.controller.start()
  await settle()
  for (let round = 1; round < 3; round++) {
    expect(run.pendingDelays()[0]).toBe(toolRouteFailureProbeGapMs)
    await run.fireNext()
  }
}

describe('tool route controller', () => {
  it('starts on the stored tool line and only probes when the preference is auto', async () => {
    const stored = harness({ stored: { line: 'primary', failures: {}, notices: {} } })
    expect(stored.controller.line()).toBe('primary')
    const fixed = harness({ preference: 'primary' })
    fixed.controller.start()
    fixed.controller.recheck('manual')
    fixed.controller.reportFailure('ERR_CONNECTION_RESET')
    await settle()
    expect(fixed.controller.snapshot()).toMatchObject({ line: 'primary', settled: true, automatic: false, lastChange: null })
    expect(fixed.probes).toEqual([])
    expect(fixed.writes).toEqual([])
    expect(harness({ preference: 'direct' }).controller.line()).toBe('direct')
  })

  it('takes the app line conclusion on the first run after upgrading and does not pull a recent fallback back to Los Angeles', async () => {
    const run = harness({
      stored: null,
      legacy: {
        lines: { solov: 'primary' },
        changes: { solov: { from: 'direct', to: 'primary', reason: 'health-failed', at: startedAt - hourMs } },
      },
    })
    expect(run.controller.line()).toBe('primary')
    await settle()
    expect(run.writes[0]).toMatchObject({ line: 'primary', failures: { direct: [startedAt - hourMs] } })
    run.controller.start()
    await settle()
    expect(run.controller.line()).toBe('primary')
    expect(run.snapshots).toEqual([])

    // 两条一起查时当场换下来的（#1053）一样算洛杉矶刚没连上过。
    const onTheSpot = harness({
      stored: null,
      legacy: {
        lines: { solov: 'primary' },
        changes: { solov: { from: 'direct', to: 'primary', reason: 'line-down', trigger: 'network', at: startedAt - hourMs } },
      },
    })
    await settle()
    expect(onTheSpot.writes[0]).toMatchObject({ line: 'primary', failures: { direct: [startedAt - hourMs] } })
  })

  it('ignores an old app line change and defaults to Los Angeles without any conclusion', async () => {
    const old = harness({
      stored: null,
      legacy: { lines: { solov: 'primary' }, changes: { solov: { from: 'direct', to: 'primary', reason: 'health-failed', at: startedAt - 8 * dayMs } } },
    })
    await settle()
    expect(old.writes[0]).toEqual({ line: 'primary', failures: {}, notices: {} })
    const fresh = harness({ stored: null })
    expect(fresh.controller.line()).toBe('direct')
    await settle()
    // Nothing checked yet, so nothing is stored: quitting now leaves the next launch a fresh install too (#963).
    expect(fresh.writes).toEqual([])
    fresh.controller.start()
    await settle()
    expect(fresh.probes).toEqual(['direct'])
    expect(fresh.writes).toEqual([{ line: 'direct', failures: {}, notices: {} }])
    expect(fresh.controller.snapshot().lastChange).toBeNull()
  })

  it('falls back to CF on the first failure on a fresh install when CF answers', async () => {
    const run = harness({ stored: null })
    run.results.direct = fail('timeout')
    run.controller.start()
    await settle()
    expect(run.probes).toEqual(['direct', 'primary'])
    expect(run.controller.line()).toBe('primary')
    expect(run.controller.snapshot().lastChange).toMatchObject({ from: 'direct', to: 'primary', reason: 'failed', trigger: 'startup' })
    expect(run.writes).toEqual([expect.objectContaining({ line: 'primary', failures: { direct: [startedAt] } })])
    expect(run.notices).toEqual([])
  })

  it('reports the first conclusion even when the provisional direct line stays the same', async () => {
    const run = harness({ stored: null })
    expect(run.controller.snapshot().settled).toBe(false)
    run.controller.start()
    await settle()
    expect(run.snapshots).toEqual([expect.objectContaining({ line: 'direct', settled: true, lastChange: null })])
    run.controller.recheck('network')
    await settle()
    expect(run.snapshots).toHaveLength(1)
  })

  it('also settles the provisional line if the first successful probe ends an incident wait', async () => {
    const run = harness({ stored: null, status: status({ incident: { line: 'direct', state: 'switching', since: null } }) })
    run.results.direct = fail()
    run.controller.start()
    await settle()
    expect(run.controller.snapshot()).toMatchObject({ settled: false, serverSwitching: true })
    run.results.direct = pass()
    await run.fireNext()
    expect(run.snapshots.at(-1)).toMatchObject({ line: 'direct', settled: true, serverSwitching: false })
    expect(run.writes).toEqual([{ line: 'direct', failures: {}, notices: {} }])
  })

  it('keeps checking at the usual pace without a notice while both lines are down on a fresh install', async () => {
    const run = harness({ stored: null })
    run.results.direct = fail('dns', [])
    run.results.primary = fail('dns', [])
    run.controller.start()
    await settle()
    expect(run.controller.line()).toBe('direct')
    expect(run.controller.snapshot().outage).toBeNull()
    expect(run.pendingDelays()[0]).toBe(toolRouteFailureProbeGapMs)
    await run.fireNext()
    expect(run.notices).toEqual([])
    await run.fireNext()
    // Three rounds down, as before the fresh-install shortcut: now it is a real outage.
    expect(run.controller.snapshot().outage).toMatchObject({ reason: 'dns' })
    expect(run.notices).toEqual([{ kind: 'outage', reason: 'dns' }])
    expect(run.probes.filter((line) => line === 'primary')).toHaveLength(3)
    // Persisting the notice throttle must not promote an untested default to a confirmed line on restart.
    const saved = parseToolRouteState(JSON.stringify({ version: 1, ...run.writes.at(-1) }))
    expect(saved?.notices.outage?.dns).toBe(run.now())
    expect(harness({ stored: saved }).controller.snapshot().settled).toBe(false)

    // Still no conclusion, so CF answering on the next round switches straight away.
    run.results.primary = pass([cloudflare])
    await run.fireNext()
    expect(run.controller.line()).toBe('primary')
    expect(run.controller.snapshot().outage).toBeNull()
    expect(run.controller.snapshot().settled).toBe(true)
    expect(harness({ stored: run.writes.at(-1) }).controller.snapshot().settled).toBe(true)
  })

  it('waits for three failed rounds again once a fresh install has a conclusion', async () => {
    const run = harness({ stored: null })
    run.controller.start()
    await settle()
    expect(run.writes).toHaveLength(1)
    run.results.direct = fail('timeout')
    run.controller.recheck('manual')
    await settle()
    expect(run.controller.line()).toBe('direct')
    expect(run.probes).toEqual(['direct', 'direct'])
    expect(run.pendingDelays()[0]).toBe(toolRouteFailureProbeGapMs)
  })

  it('downgrades to CF after three failed rounds fifteen seconds apart when the status file is unavailable', async () => {
    const run = harness()
    await failDirectThreeRounds(run)
    expect(run.controller.line()).toBe('primary')
    expect(run.controller.snapshot().lastChange).toMatchObject({ from: 'direct', to: 'primary', reason: 'failed', trigger: 'startup' })
    expect(run.statusReads).toContain(true)
    expect(run.writes.at(-1)).toMatchObject({ line: 'primary', failures: { direct: [run.now()] } })
    expect(run.snapshots.at(-1)).toMatchObject({ line: 'primary', serverSwitching: false, outage: null })
    expect(run.notices).toEqual([])
  })

  it('does not count a slow but progressing probe as a failure', async () => {
    const run = harness()
    run.results.direct = fail('slow')
    run.controller.start()
    await settle()
    expect(run.pendingDelays()).toEqual([toolRouteRecheckIntervalMs])
    run.controller.recheck('manual')
    await settle()
    run.controller.recheck('manual')
    await settle()
    expect(run.controller.line()).toBe('direct')
  })

  it('treats one certificate failure on a foreign address as hijack and notices it at most once a week', async () => {
    const run = harness({ status: status() })
    run.results.direct = fail('certificate', [foreign])
    run.controller.start()
    await settle()
    expect(run.controller.snapshot().lastChange).toMatchObject({ to: 'primary', reason: 'hijack' })
    expect(run.notices).toEqual([{ kind: 'hijack', line: 'direct' }])
    expect(run.writes.at(-1)?.notices.hijack).toBe(run.now())

    const later = harness({ status: status(), stored: { ...run.writes.at(-1)!, line: 'direct' }, clock: run.now() + dayMs })
    later.results.direct = fail('certificate', [foreign])
    later.controller.start()
    await settle()
    expect(later.controller.line()).toBe('primary')
    expect(later.notices).toEqual([])
  })

  it('asks for a DNS fix, not just another network, when the hijacked line has nowhere to go', async () => {
    // 10-25 customer Mac: Cloudflare's address was pointed at an impostor too, so the hijack had no
    // line to fall back to.
    const run = harness({ status: status() })
    run.results.direct = fail('certificate', [foreign])
    run.results.primary = fail('certificate', [foreign])
    run.controller.start()
    await settle()
    expect(run.controller.line()).toBe('direct')
    expect(run.controller.snapshot().outage).toEqual({ reason: 'hijack', since: run.now() })
    expect(run.notices).toEqual([{ kind: 'outage', reason: 'hijack' }])
    expect(run.events('relay.route.unreachable')).toEqual([{ kind: 'tool', line: 'direct', reason: 'hijack', trigger: 'startup' }])
    expect(run.writes.at(-1)?.notices.outage).toEqual({ hijack: run.now() })
    expect(parseToolRouteState(JSON.stringify({ version: 1, ...run.writes.at(-1) }))?.notices.outage).toEqual({ hijack: run.now() })
  })

  it('reports a hijacked line 1 as line 1 when it moves to line 2', async () => {
    const run = harness({ status: status(), stored: { line: 'primary', failures: {}, notices: {} } })
    run.results.primary = fail('certificate', [foreign])
    run.controller.start()
    await settle()
    expect(run.controller.snapshot().lastChange).toMatchObject({ from: 'primary', to: 'direct', reason: 'hijack' })
    expect(run.notices).toEqual([{ kind: 'hijack', line: 'primary' }])
  })

  it('never judges hijack without legitimate addresses or behind a local proxy takeover', async () => {
    const unknown = harness({ status: null })
    unknown.results.direct = fail('certificate', [foreign])
    unknown.controller.start()
    await settle()
    expect(unknown.controller.line()).toBe('direct')
    expect(unknown.statusReads).toEqual([false, true])

    const proxied = harness({ status: status() })
    proxied.results.direct = fail('certificate', [fakeIp])
    proxied.controller.start()
    await settle()
    expect(proxied.controller.line()).toBe('direct')
    expect(proxied.events('relay.route.check-failed')[0]).toMatchObject({ label: 'proxy', failure: 'certificate' })
  })

  it('keeps the certificate the far end presented for the report and logs it without the address', async () => {
    const run = harness({ status: status() })
    const fingerprint256 = Array.from({ length: 32 }, () => 'AB').join(':')
    const presented = { address: legitDirect, issuer: 'CN=Some Firewall CA', subject: 'CN=xm-direct.solov.cc', fingerprint256, verifyError: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' }
    expect(run.controller.certificateFailure()).toBeNull()
    run.results.direct = { ...fail('certificate'), certificates: [presented] }
    run.controller.start()
    await settle()
    const [logged] = run.events('relay.route.check-failed')
    expect(logged).toMatchObject({ label: 'normal', failure: 'certificate', certificates: [{ issuer: presented.issuer, subject: presented.subject, fingerprint256, verifyError: presented.verifyError }] })
    expect(JSON.stringify(logged)).not.toContain(legitDirect)
    expect(run.controller.certificateFailure()).toEqual({ line: 'direct', at: startedAt, label: 'normal', certificates: [presented] })

    // A later pass leaves the last sighting in place, and a copy handed out cannot change it.
    run.results.direct = pass()
    await run.fireNext()
    const kept = run.controller.certificateFailure()
    expect(kept?.certificates).toEqual([presented])
    if (kept) Object.assign(kept.certificates[0], { address: foreign })
    expect(run.controller.certificateFailure()?.certificates[0].address).toBe(legitDirect)
  })

  it('records a certificate seen while probing the higher line without a label', async () => {
    const run = harness({ stored: { line: 'primary', failures: { direct: [startedAt - hourMs] }, notices: {} } })
    run.results.direct = { ...fail('certificate'), certificates: [{ address: legitDirect, issuer: 'CN=Other', subject: 'CN=x', fingerprint256: Array.from({ length: 32 }, () => 'CD').join(':'), verifyError: null }] }
    run.controller.start()
    await settle()
    await run.fireUntil(() => run.probes.includes('direct'))
    expect(run.controller.certificateFailure()).toMatchObject({ line: 'direct', certificates: [{ issuer: 'CN=Other', verifyError: null }] })
    expect(run.controller.certificateFailure()?.label).toBeUndefined()
  })

  it('waits five minutes from the first failure during a server incident and then only falls back to CF', async () => {
    const run = harness({ status: status({ incident: { line: 'direct', state: 'switching', since: '2026-10-08T00:00:00Z' } }) })
    const firstFailure = run.now()
    await failDirectThreeRounds(run)
    expect(run.controller.line()).toBe('direct')
    expect(run.controller.snapshot().serverSwitching).toBe(true)
    expect(run.snapshots.at(-1)).toMatchObject({ serverSwitching: true })
    expect(run.pendingDelays()[0]).toBe(firstFailure + toolRouteIncidentWaitMs - run.now())
    await run.fireNext()
    expect(run.now()).toBe(firstFailure + toolRouteIncidentWaitMs)
    expect(run.controller.snapshot()).toMatchObject({ line: 'primary', serverSwitching: false })
    expect(run.controller.snapshot().lastChange).toMatchObject({ reason: 'incident' })
  })

  it('clears the server switching line when the incident wait ends with every line down', async () => {
    const run = harness({ status: status({ incident: { line: 'direct', state: 'switched', since: null } }) })
    run.results.primary = fail('reset', [cloudflare])
    await failDirectThreeRounds(run)
    expect(run.controller.snapshot().serverSwitching).toBe(true)
    await run.fireNext()
    expect(run.controller.line()).toBe('direct')
    expect(run.snapshots.at(-1)).toMatchObject({ serverSwitching: false, outage: { reason: 'unreachable' } })
    await run.fireUntil(() => run.snapshots.filter((value) => value.serverSwitching).length === 2)
    await run.fireUntil(() => run.events('relay.route.unreachable').length === 2)
    expect(run.snapshots.at(-1)).toMatchObject({ serverSwitching: false })
    expect(run.controller.snapshot().serverSwitching).toBe(false)
  })

  it('keeps the current line when it is only slow after the incident wait', async () => {
    const run = harness({ status: status({ incident: { line: 'direct', state: 'switching', since: null } }) })
    await failDirectThreeRounds(run)
    run.results.direct = fail('slow')
    await run.fireNext()
    expect(run.controller.snapshot()).toMatchObject({ line: 'direct', serverSwitching: false, lastChange: null })
    expect(run.writes.at(-1)?.failures.direct).toBeUndefined()
  })

  it('keeps the current line when it recovers during the incident wait', async () => {
    const run = harness({ status: status({ incident: { line: 'direct', state: 'suspected', since: null } }) })
    await failDirectThreeRounds(run)
    run.results.direct = pass()
    await run.fireNext()
    expect(run.controller.snapshot()).toMatchObject({ line: 'direct', serverSwitching: false })
    expect(run.pendingDelays()).toEqual([toolRouteRecheckIntervalMs])
  })

  it('goes straight back up to Los Angeles when CF fails and Los Angeles already passes, cooldown or not', async () => {
    const run = harness({ stored: { line: 'primary', failures: { direct: [startedAt - 10 * 60_000, startedAt - 5 * 60_000] }, notices: {} } })
    run.results.primary = fail('reset', [cloudflare])
    run.controller.start()
    await settle()
    await run.fireUntil(() => run.controller.line() === 'direct', 3)
    expect(run.controller.snapshot().lastChange).toMatchObject({ from: 'primary', to: 'direct', reason: 'failed' })
    expect(run.writes.at(-1)?.failures.primary).toEqual([run.now()])
  })

  it('does not switch to a target that failed this round and reports the outage once a day until it recovers', async () => {
    const run = harness()
    run.results.primary = fail('reset', [cloudflare])
    run.results.direct = fail('reset')
    run.controller.start()
    await settle()
    await run.fireNext()
    await run.fireNext()
    expect(run.controller.line()).toBe('direct')
    expect(run.controller.snapshot().outage).toEqual({ reason: 'reset', since: run.now() })
    expect(run.notices).toEqual([{ kind: 'outage', reason: 'reset' }])
    await run.fireUntil(() => run.events('relay.route.unreachable').length === 2)
    expect(run.notices).toHaveLength(1)
    run.results.direct = pass()
    await run.fireNext()
    expect(run.controller.snapshot().outage).toBeNull()
    expect(run.snapshots.at(-1)?.outage).toBeNull()
  })

  it('blames security software only for a certificate failure, not for a handshake the network broke', async () => {
    async function outageFor(kind: ToolRouteProbeResult['kind']) {
      const run = harness()
      run.results.direct = fail(kind)
      run.results.primary = fail(kind, [cloudflare])
      run.controller.start()
      await settle()
      await run.fireUntil(() => run.notices.length > 0)
      return { outage: run.controller.snapshot().outage?.reason, notices: run.notices }
    }

    // The probe already trusts the system roots, so software that installed its own root passes; a
    // handshake that dies half way (EPROTO, ERR_SSL_*) is the network, the same as a reset.
    expect(await outageFor('tls')).toEqual({ outage: 'reset', notices: [{ kind: 'outage', reason: 'reset' }] })
    expect(await outageFor('certificate')).toEqual({ outage: 'certificate', notices: [{ kind: 'outage', reason: 'certificate' }] })
  })

  it('holds a second switch until five minutes after the previous one', async () => {
    const run = harness({ stored: { line: 'primary', failures: { direct: [startedAt - hourMs] }, notices: {} } })
    run.controller.start()
    await settle()
    await run.fireUntil(() => run.controller.line() === 'direct')
    const switchedAt = run.now()
    run.results.direct = fail('timeout')
    run.controller.reportFailure('ERR_CONNECTION_RESET')
    await settle()
    await run.fireNext()
    await run.fireNext()
    expect(run.controller.line()).toBe('direct')
    expect(run.events('relay.route.held')).toHaveLength(1)
    await run.fireUntil(() => run.controller.line() === 'primary')
    expect(run.now() - switchedAt).toBeGreaterThanOrEqual(toolRouteMinSwitchGapMs)
  })

  it('maps seven-day failure counts to the four cooldown tiers', () => {
    expect([0, 1, 2, 3, 4, 9].map(toolRouteCooldownMs)).toEqual([0, 0, hourMs, 6 * hourMs, 24 * hourMs, 24 * hourMs])
  })

  it('waits out the wall clock cooldown across restarts before probing the higher line again', async () => {
    const lastFailure = startedAt - 20 * 60_000
    const run = harness({ stored: { line: 'primary', failures: { direct: [startedAt - 2 * dayMs, lastFailure] }, notices: {} } })
    run.controller.start()
    await settle()
    expect(run.probes).toEqual(['primary'])
    expect(run.pendingDelays()).toEqual([toolRouteRecheckIntervalMs, lastFailure + hourMs - startedAt])
  })

  it('switches back only after six consecutive passes two minutes apart and starts over after a miss', async () => {
    const run = harness({ stored: { line: 'primary', failures: { direct: [startedAt - 2 * hourMs] }, notices: {} } })
    run.results.direct = pass()
    run.controller.start()
    await settle()
    const recoveryProbes = () => run.probes.filter((line) => line === 'direct').length
    await run.fireUntil(() => recoveryProbes() === 3)
    run.results.direct = fail('timeout')
    await run.fireUntil(() => recoveryProbes() === 4)
    run.results.direct = pass()
    const restartedAt = run.now()
    await run.fireUntil(() => run.controller.line() === 'direct')
    expect(recoveryProbes()).toBe(4 + toolRouteRecoveryStreak)
    expect(run.now() - restartedAt).toBe(toolRouteRecoveryStreak * toolRouteRecoveryProbeIntervalMs)
    expect(run.controller.snapshot().lastChange).toMatchObject({ reason: 'recovered', trigger: 'scheduled' })
    expect(run.writes.at(-1)?.failures.primary).toBeUndefined()
  })

  it('returns within thirty seconds of startup when the higher line has no recent failures', async () => {
    const run = harness({ stored: { line: 'primary', failures: {}, notices: {} } })
    run.controller.start()
    await settle()
    await run.fireUntil(() => run.controller.line() === 'direct')
    expect(run.now() - startedAt).toBeLessThan(30_000)
    expect(run.controller.snapshot().lastChange).toMatchObject({ reason: 'recovered', trigger: 'startup' })

    const missed = harness({ stored: { line: 'primary', failures: {}, notices: {} } })
    missed.results.direct = fail('timeout')
    missed.controller.start()
    await settle()
    expect(missed.pendingDelays()).toEqual([toolRouteRecoveryProbeIntervalMs, toolRouteRecheckIntervalMs])
  })

  it('does not climb back on quit', async () => {
    const run = harness({ stored: { line: 'primary', failures: {}, notices: {} } })
    run.controller.start()
    await settle()
    run.controller.dispose()
    expect(run.timers.size).toBe(0)
    expect(run.controller.line()).toBe('primary')
  })

  it('restarts the recovery streak after the computer wakes up', async () => {
    const run = harness({ stored: { line: 'primary', failures: { direct: [startedAt - 2 * hourMs] }, notices: {} } })
    run.controller.start()
    await settle()
    const recoveryProbes = () => run.probes.filter((line) => line === 'direct').length
    await run.fireUntil(() => recoveryProbes() === toolRouteRecoveryStreak - 1)
    run.controller.recheck('resume')
    await settle()
    await run.fireUntil(() => recoveryProbes() === toolRouteRecoveryStreak)
    expect(run.controller.line()).toBe('primary')
  })

  it('treats a failure stamped in the future as happening now so the cooldown is not cut short', async () => {
    const run = harness({ stored: { line: 'primary', failures: { direct: [startedAt - hourMs, startedAt + 5 * hourMs] }, notices: {} } })
    run.controller.start()
    await settle()
    expect(run.pendingDelays()).toEqual([toolRouteRecheckIntervalMs, hourMs])
  })

  it('rate-limits failures reported by tool checks to one round per thirty seconds', async () => {
    const run = harness()
    run.controller.reportFailure('ERR_CONNECTION_RESET')
    await settle()
    run.controller.reportFailure('ERR_CONNECTION_RESET')
    await settle()
    expect(run.probes).toEqual(['direct'])
    run.advance(30_000)
    run.controller.reportFailure('bad trigger with spaces')
    await settle()
    expect(run.probes).toEqual(['direct', 'direct'])
  })

  it('dedupes Los Angeles and Hong Kong by resolved entrance except for DNS and SNI failures', () => {
    expect(toolRouteSameEntrance(fail('timeout', [legitDirect]), pass([legitDirect]))).toBe(true)
    expect(toolRouteSameEntrance(fail('timeout', [legitDirect]), pass([foreign]))).toBe(false)
    expect(toolRouteSameEntrance(fail('dns', [legitDirect]), pass([legitDirect]))).toBe(false)
    expect(toolRouteSameEntrance(fail('reset', [legitDirect]), pass([legitDirect]))).toBe(false)
    expect(toolRouteSameEntrance(fail('timeout', []), pass([]))).toBe(false)
  })

  it('never assigns Hong Kong in the first batch even when the status file recommends it', () => {
    const recommended = status({ hk_enabled: true, hk_recommended: true })
    expect(toolRouteHongKongAssignable({ status: recommended, incident: false, skillSupportsHongKong: true })).toBe(false)
    expect(toolRouteHongKongAssignable({ status: null, incident: false, skillSupportsHongKong: true })).toBe(false)
  })

  it('asks the Hong Kong rule when downgrading and skips Hong Kong while its switch is off', async () => {
    // Every condition except the switch says yes: the status file recommends Hong Kong, no incident, the
    // skill script supports it. The downgrade has to go through toolRouteHongKongAssignable (H5) and,
    // with the switch still off, never probe Hong Kong.
    const run = harness({ status: status({ hk_enabled: true, hk_recommended: true }), skillSupportsHongKong: true })
    await failDirectThreeRounds(run)
    expect(run.hongKongSkillChecks()).toBeGreaterThan(0)
    expect(run.probes).toEqual(['direct', 'direct', 'direct', 'primary'])
    expect(run.controller.line()).toBe('primary')
    expect(run.controller.snapshot().lastChange).toMatchObject({ from: 'direct', to: 'primary', reason: 'failed' })
  })

  it('picks legitimate addresses per line from the status file', () => {
    expect(toolRouteLegitimateAddresses('primary', null)).toEqual({ cloudflare: true })
    expect(toolRouteLegitimateAddresses('direct', null)).toBeNull()
    expect(toolRouteLegitimateAddresses('direct', status())).toEqual({ cloudflare: false, ips: [legitDirect] })
    const proxied = status({ lines: { direct: { target: 'cf', proxied: true, healthy: true, legit_ips: [] } } })
    expect(toolRouteLegitimateAddresses('direct', proxied)).toEqual({ cloudflare: true })
  })

  describe('moving to Los Angeles for a Codex conversation too large for CF', () => {
    it('drops the payload probe if its account changed before the result came back', async () => {
      const run = harness({ stored: { line: 'primary', failures: {}, notices: {} } })
      let current = true
      const switching = run.controller.holdDirect('payload-too-large', () => current)
      current = false
      expect(await switching).toBe('fixed')
      expect(run.controller.line()).toBe('primary')
      expect(run.snapshots).toEqual([])
      expect(run.writes).toEqual([])
    })

    it('switches on one passing check without waiting out the cooldown and records no failure for CF', async () => {
      const lastFailure = startedAt - 20 * 60_000
      const run = harness({ stored: { line: 'primary', failures: { direct: [startedAt - 2 * dayMs, lastFailure] }, notices: {} } })
      run.controller.start()
      await settle()
      run.probes.length = 0
      expect(await run.controller.holdDirect('payload-too-large')).toBe('switched')
      await settle()
      expect(run.probes).toEqual(['direct'])
      expect(run.controller.line()).toBe('direct')
      expect(run.controller.snapshot().lastChange).toEqual({
        from: 'primary', to: 'direct', reason: 'payload-too-large', trigger: 'payload-too-large', at: startedAt,
      })
      expect(run.snapshots.at(-1)?.line).toBe('direct')
      expect(run.writes.at(-1)?.failures.primary).toBeUndefined()
      expect(run.events('relay.route.changed').at(-1)).toMatchObject({ from: 'primary', to: 'direct', reason: 'payload-too-large', trigger: 'payload-too-large' })
      expect(run.events('relay.route.changed').at(-1)).not.toHaveProperty('failures7d')
      // 洛杉矶上照旧定时查：自己连不上还按原来的规矩退回 CF。
      expect(run.pendingDelays()).toEqual([toolRouteRecheckIntervalMs])
    })

    it('does not wait five minutes after the previous switch', async () => {
      const run = harness()
      await failDirectThreeRounds(run)
      expect(run.controller.line()).toBe('primary')
      run.results.direct = pass()
      expect(await run.controller.holdDirect('payload-too-large')).toBe('switched')
      expect(run.controller.line()).toBe('direct')
    })

    it('still falls back to CF when Los Angeles itself goes down afterwards', async () => {
      const run = harness({ stored: { line: 'primary', failures: { direct: [startedAt - 2 * dayMs, startedAt - 20 * 60_000] }, notices: {} } })
      await run.controller.holdDirect('payload-too-large')
      run.controller.start()
      await settle()
      run.results.direct = fail('timeout')
      run.advance(toolRouteMinSwitchGapMs)
      run.controller.reportFailure('ERR_CONNECTION_RESET')
      await settle()
      await run.fireUntil(() => run.controller.line() === 'primary')
      expect(run.controller.snapshot().lastChange).toMatchObject({ from: 'direct', to: 'primary', reason: 'failed' })
    })

    it('reports Los Angeles as already in use, unreachable, or the line as fixed without switching', async () => {
      const already = harness()
      expect(await already.controller.holdDirect('payload-too-large')).toBe('already')
      expect(already.probes).toEqual([])

      const down = harness({ stored: { line: 'primary', failures: {}, notices: {} } })
      down.results.direct = fail('reset')
      expect(await down.controller.holdDirect('payload-too-large')).toBe('unreachable')
      await settle()
      expect(down.controller.line()).toBe('primary')
      expect(down.writes).toEqual([])

      for (const preference of ['primary', 'direct'] as const) {
        const fixed = harness({ preference, stored: { line: 'primary', failures: {}, notices: {} } })
        expect(await fixed.controller.holdDirect('payload-too-large')).toBe('fixed')
        expect(fixed.probes).toEqual([])
      }
      const quit = harness({ stored: { line: 'primary', failures: {}, notices: {} } })
      quit.controller.dispose()
      expect(await quit.controller.holdDirect('payload-too-large')).toBe('fixed')
    })

    it('records a trigger that is not a plain code under a fixed name', async () => {
      const run = harness({ stored: { line: 'primary', failures: {}, notices: {} } })
      await run.controller.holdDirect('C:\\Users\\someone')
      expect(run.controller.snapshot().lastChange?.trigger).toBe('payload')
    })

    it('keeps the reason through the state file and an older version drops only that last change', () => {
      const lastChange = { from: 'primary', to: 'direct', reason: 'payload-too-large', trigger: 'payload-too-large', at: startedAt } as const
      expect(parseToolRouteState(JSON.stringify({ version: 1, line: 'direct', failures: {}, notices: {}, lastChange }))).toEqual({
        line: 'direct', failures: {}, notices: {}, lastChange,
      })
    })
  })
})

describe('tool route state store', () => {
  function temporaryFile(): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-tool-route-'))
    directories.push(directory)
    return path.join(directory, 'tool-route-state.json')
  }

  it('round-trips the state in its own file', async () => {
    const file = temporaryFile()
    const store = createToolRouteStateStore(file)
    expect(store.readState()).toBeNull()
    const value: ToolRouteStoredState = {
      line: 'primary',
      failures: { direct: [startedAt - 2, startedAt - 1] },
      lastChange: { from: 'direct', to: 'primary', reason: 'failed', trigger: 'scheduled', at: startedAt - 1 },
      notices: { hijack: startedAt - 3, outage: { reset: startedAt - 4 } },
    }
    await store.writeState(value)
    expect(store.readState()).toEqual(value)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ version: 1, line: 'primary' })
    expect(fs.readdirSync(path.dirname(file))).toEqual(['tool-route-state.json'])
  })

  it('treats a damaged or foreign file as missing', () => {
    const file = temporaryFile()
    const store = createToolRouteStateStore(file)
    fs.writeFileSync(file, '{not json')
    expect(store.readState()).toBeNull()
    fs.writeFileSync(file, JSON.stringify({ version: 2, line: 'direct' }))
    expect(store.readState()).toBeNull()
    fs.writeFileSync(file, JSON.stringify({ version: 1, line: 'direct-hk' }))
    expect(store.readState()).toBeNull()
    fs.writeFileSync(file, JSON.stringify({ version: 1, line: 'direct', padding: 'x'.repeat(9 * 1024) }))
    expect(store.readState()).toBeNull()
    expect(() => createToolRouteStateStore('relative.json')).toThrow('工具线路状态必须使用绝对路径。')
  })

  it('drops unknown lines, reasons and addresses and caps failure records', () => {
    const parsed = parseToolRouteState(JSON.stringify({
      version: 1,
      line: 'direct',
      address: legitDirect,
      failures: { direct: Array.from({ length: 30 }, (_, index) => startedAt - index), 'direct-hk': [startedAt], primary: ['x', -1] },
      lastChange: { from: 'direct', to: 'direct-hk', reason: 'failed', at: startedAt },
      notices: { hijack: 'soon', outage: { reset: startedAt, other: startedAt } },
    }))
    expect(parsed).toEqual({
      line: 'direct',
      failures: { direct: Array.from({ length: 16 }, (_, index) => startedAt - 15 + index) },
      notices: { outage: { reset: startedAt } },
    })
  })
})
