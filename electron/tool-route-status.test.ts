import { describe, expect, it, vi } from 'vitest'
import { buildToolRouteReport, createToolRouteStatusBoard, toolRouteHijackNoticeTtlMs } from './tool-route-status'
import type { ToolRouteSnapshot } from './tool-route-controller'

function snapshot(overrides: Partial<ToolRouteSnapshot> = {}): ToolRouteSnapshot {
  return { line: 'direct', automatic: true, serverSwitching: false, outage: null, lastChange: null, ...overrides }
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

describe('createToolRouteStatusBoard', () => {
  it('shows nothing while the tool line is fine and a quiet line while the server is switching', () => {
    const board = createToolRouteStatusBoard({ appReachable: async () => true, changed: vi.fn() })
    expect(board.status(snapshot())).toBeUndefined()
    expect(board.status(snapshot({ serverSwitching: true }))).toEqual({ serverSwitching: true })
  })

  it('publishes current failures independently of the notice and only enriches the matching round', async () => {
    const changed = vi.fn()
    let clock = 1_000
    const board = createToolRouteStatusBoard({ appReachable: async () => true, changed, now: () => clock })
    const down = snapshot({ outage: { reason: 'certificate', since: 900 } })
    board.update(down)
    expect(board.status(down)?.outage).toEqual({ id: 1_000, reason: 'certificate', appReachable: false })

    board.notice({ kind: 'outage', reason: 'certificate' })
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1))
    expect(board.status(down)).toEqual({ outage: { id: 1_000, reason: 'certificate', appReachable: true } })

    clock = 2_000
    board.update(down)
    expect(changed).toHaveBeenCalledTimes(1)
    expect(board.status(down)?.outage).toEqual({ id: 2_000, reason: 'certificate', appReachable: false })
    board.update(snapshot())
    expect(board.status(snapshot())).toBeUndefined()
    clock = 3_000
    board.update(down)
    expect(board.status(down)?.outage).toEqual({ id: 3_000, reason: 'certificate', appReachable: false })
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('drops a reachability answer that comes back after the lines recovered', async () => {
    const changed = vi.fn()
    const answer = deferred<boolean>()
    const board = createToolRouteStatusBoard({ appReachable: () => answer.promise, changed })
    board.update(snapshot({ outage: { reason: 'reset', since: 1 } }))
    board.notice({ kind: 'outage', reason: 'reset' })
    board.update(snapshot())
    answer.resolve(true)
    await answer.promise
    await Promise.resolve()
    expect(changed).not.toHaveBeenCalled()
    expect(board.status(snapshot({ outage: { reason: 'reset', since: 1 } }))).toBeUndefined()
  })

  it('counts an unanswerable reachability check as the app not connecting either', async () => {
    const changed = vi.fn()
    const board = createToolRouteStatusBoard({ appReachable: async () => { throw new Error('offline') }, changed, now: () => 5 })
    board.update(snapshot({ outage: { reason: 'dns', since: 1 } }))
    board.notice({ kind: 'outage', reason: 'dns' })
    await new Promise(resolve => setImmediate(resolve))
    expect(changed).not.toHaveBeenCalled()
    expect(board.status(snapshot({ outage: { reason: 'dns', since: 1 } }))).toEqual({ outage: { id: 5, reason: 'dns', appReachable: false } })
  })

  it('rejects stale health from a muted repeat or another cause even with a frozen clock', async () => {
    for (const reason of ['reset', 'dns'] as const) {
      const answer = deferred<boolean>()
      const changed = vi.fn()
      const board = createToolRouteStatusBoard({ appReachable: () => answer.promise, changed, now: () => 7 })
      board.update(snapshot({ outage: { reason: 'reset', since: 1 } }))
      board.notice({ kind: 'outage', reason: 'reset' })
      const next = snapshot({ outage: { reason, since: 1 } })
      board.update(next)
      answer.resolve(true)
      await new Promise(resolve => setImmediate(resolve))
      expect(board.status(next)?.outage).toEqual({ id: 7, reason, appReachable: false })
      expect(changed).not.toHaveBeenCalled()
    }
  })

  it('keeps the hijack notice for half an hour', () => {
    const changed = vi.fn()
    let clock = 10_000
    const board = createToolRouteStatusBoard({ appReachable: async () => true, changed, now: () => clock })
    board.notice({ kind: 'hijack', line: 'direct' })
    expect(changed).toHaveBeenCalledTimes(1)
    expect(board.status(snapshot({ line: 'primary' }))).toEqual({ hijack: { id: 10_000, line: 'direct' } })
    clock += toolRouteHijackNoticeTtlMs
    expect(board.status(snapshot({ line: 'primary' }))).toBeUndefined()
  })

  it('says which line was pointed elsewhere, so a hijacked line 1 is not reported as line 2', () => {
    const board = createToolRouteStatusBoard({ appReachable: async () => true, changed: vi.fn(), now: () => 10_000 })
    board.notice({ kind: 'hijack', line: 'primary' })
    expect(board.status(snapshot({ line: 'direct' }))).toEqual({ hijack: { id: 10_000, line: 'primary' } })
  })
})

describe('buildToolRouteReport', () => {
  // 本地时间 1 月 3 日 08:00，和诊断那边换线时间的测法一样。
  const at = new Date(2026, 0, 3, 8, 0).getTime()

  it('reports the line, why it last changed and that nothing was read yet', () => {
    expect(buildToolRouteReport({
      snapshot: snapshot({ line: 'primary', lastChange: { from: 'direct', to: 'primary', reason: 'failed', trigger: 'check:reset', at } }),
      lastStatus: null,
      probes: {},
    })).toEqual({
      toolLine: '线路1',
      toolLineMode: '自动',
      toolLastChange: '1月3日 08:00，线路2没连上，改走线路1',
      toolLastChangeTrigger: 'check:reset',
      routeStatusFile: '还没读过',
    })
  })

  it('names a recovery, a fixed line, the server switching and an outage', () => {
    expect(buildToolRouteReport({
      snapshot: snapshot({ automatic: false, serverSwitching: true, outage: { reason: 'dns', since: at }, lastChange: { from: 'primary', to: 'direct', reason: 'recovered', at } }),
      lastStatus: { at, status: null },
      probes: { direct: { ok: false, kind: 'dns', at }, primary: { ok: true, at } },
    })).toEqual({
      toolLine: '线路2',
      toolLineMode: '固定',
      toolLastChange: '1月3日 08:00，线路2恢复稳定，换回线路2',
      toolServerSwitching: '是',
      toolOutage: 'dns',
      routeStatusFile: '1月3日 08:00 读不到',
      toolProbeLosAngeles: '1月3日 08:00 没通（dns）',
      toolProbeCf: '1月3日 08:00 通',
    })
  })

  it('takes only the incident state and the entry code from the status file, never an address', () => {
    const report = buildToolRouteReport({
      snapshot: snapshot(),
      lastStatus: {
        at,
        status: {
          updatedAt: null,
          incident: { line: 'direct', state: 'switching', since: null },
          lines: { direct: { target: 'hkg', proxied: false, healthy: true, legitIps: ['192.0.2.10'] } },
          hkEnabled: false,
          hkRecommended: false,
        },
      },
      probes: {},
    })
    expect(report).toMatchObject({ routeStatusFile: '1月3日 08:00 读得到', routeStatusIncident: 'switching', routeStatusDirectTarget: 'hkg' })
    expect(JSON.stringify(report)).not.toContain('192.0.2.10')
  })
})
