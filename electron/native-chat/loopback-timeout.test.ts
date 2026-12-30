import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createLoopbackRequestTimeout,
  DEFAULT_LOOPBACK_CONNECT_TIMEOUT_MS,
  DEFAULT_LOOPBACK_IDLE_TIMEOUT_MS,
} from './loopback-timeout'

describe('createLoopbackRequestTimeout', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it.each(['connect', 'idle'] as const)('gives the %s phase its recovery window after sleep', (phase) => {
    vi.useFakeTimers()
    let sleep = 0
    const now = performance.now.bind(performance)
    vi.spyOn(performance, 'now').mockImplementation(() => now() + sleep)
    const onTimeout = vi.fn()
    const ctrl = createLoopbackRequestTimeout({ onTimeout })
    if (phase === 'idle') ctrl.onHeadersReceived()
    vi.advanceTimersByTime(165_000)
    sleep += 3_600_000
    vi.advanceTimersByTime(15_000)
    expect(ctrl.signal.aborted).toBe(false)
    vi.advanceTimersByTime(179_999)
    expect(ctrl.isTimedOut()).toBe(false)
    vi.advanceTimersByTime(1)
    expect(onTimeout).toHaveBeenCalledExactlyOnceWith(phase)
    expect(ctrl.signal.aborted).toBe(true)
    ctrl.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('defaults both connect and idle timeouts to 180 seconds', () => {
    expect(DEFAULT_LOOPBACK_CONNECT_TIMEOUT_MS).toBe(180_000)
    expect(DEFAULT_LOOPBACK_IDLE_TIMEOUT_MS).toBe(180_000)
  })

  it('measures the full idle window from the last chunk even between clock readings', () => {
    vi.useFakeTimers()
    const ctrl = createLoopbackRequestTimeout()
    ctrl.onHeadersReceived()
    vi.advanceTimersByTime(1_001)
    ctrl.onChunk()
    vi.advanceTimersByTime(179_999)
    expect(ctrl.signal.aborted).toBe(false)
    vi.advanceTimersByTime(1)
    expect(ctrl.getTimedOutPhase()).toBe('idle')
    ctrl.dispose()
  })

  it('aborts with connect phase when response headers never arrive', () => {
    vi.useFakeTimers()
    const ctrl = createLoopbackRequestTimeout({ connectTimeoutMs: 40, idleTimeoutMs: 80 })
    expect(ctrl.isTimedOut()).toBe(false)
    expect(ctrl.getTimedOutPhase()).toBeNull()

    vi.advanceTimersByTime(39)
    expect(ctrl.signal.aborted).toBe(false)

    vi.advanceTimersByTime(1)
    expect(ctrl.signal.aborted).toBe(true)
    expect(ctrl.isTimedOut()).toBe(true)
    expect(ctrl.getTimedOutPhase()).toBe('connect')
    ctrl.dispose()
  })

  it('survives total duration well beyond both connectTimeoutMs and idleTimeoutMs while chunks keep arriving', () => {
    vi.useFakeTimers()
    const ctrl = createLoopbackRequestTimeout({ connectTimeoutMs: 50, idleTimeoutMs: 60 })

    vi.advanceTimersByTime(40)
    ctrl.onHeadersReceived()

    // 每次间隔 40ms 持续喂入分片，累计 40 + 40*6 = 280ms（远超 connect=50ms 与 idle=60ms），绝不中断
    for (let i = 0; i < 6; i += 1) {
      vi.advanceTimersByTime(40)
      expect(ctrl.signal.aborted).toBe(false)
      ctrl.onChunk()
    }
    expect(ctrl.isTimedOut()).toBe(false)

    // 停止喂入达到 60ms 后触发空闲超时
    vi.advanceTimersByTime(59)
    expect(ctrl.signal.aborted).toBe(false)
    vi.advanceTimersByTime(1)
    expect(ctrl.signal.aborted).toBe(true)
    expect(ctrl.isTimedOut()).toBe(true)
    expect(ctrl.getTimedOutPhase()).toBe('idle')
    ctrl.dispose()
  })

  it('propagates parent AbortSignal without marking request timed out', () => {
    vi.useFakeTimers()
    const parent = new AbortController()
    const ctrl = createLoopbackRequestTimeout({
      connectTimeoutMs: 100,
      idleTimeoutMs: 100,
      parentSignal: parent.signal,
    })

    parent.abort(new Error('client cancelled'))
    expect(ctrl.signal.aborted).toBe(true)
    expect(ctrl.isTimedOut()).toBe(false)
    expect(ctrl.getTimedOutPhase()).toBeNull()
    ctrl.dispose()
  })
})
