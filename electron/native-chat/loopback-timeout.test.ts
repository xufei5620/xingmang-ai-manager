import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createLoopbackRequestTimeout,
  DEFAULT_LOOPBACK_CONNECT_TIMEOUT_MS,
  DEFAULT_LOOPBACK_IDLE_TIMEOUT_MS,
} from './loopback-timeout'

describe('createLoopbackRequestTimeout', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('defaults both connect and idle timeouts to 180 seconds', () => {
    expect(DEFAULT_LOOPBACK_CONNECT_TIMEOUT_MS).toBe(180_000)
    expect(DEFAULT_LOOPBACK_IDLE_TIMEOUT_MS).toBe(180_000)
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
