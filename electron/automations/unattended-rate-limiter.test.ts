import { describe, expect, it, vi } from 'vitest'
import { createUnattendedRateLimiter } from './unattended-rate-limiter'

function createFixture() {
  let current = 0
  let timer: { callback: () => void; at: number } | null = null
  const limiter = createUnattendedRateLimiter({
    now: () => current,
    setTimer(callback, delayMs) {
      const own = { callback, at: current + delayMs }
      timer = own
      return () => { if (timer === own) timer = null }
    },
  })
  return {
    limiter,
    async advance(ms: number) {
      const target = current + ms
      while (timer && timer.at <= target) {
        const { callback, at } = timer
        timer = null
        current = at
        callback()
      }
      current = target
      await Promise.resolve()
    },
  }
}

describe('unattended rate limiter', () => {
  it('lets twelve through and queues the thirteenth until the window moves', async () => {
    const { limiter, advance } = createFixture()
    const onQueued = vi.fn()
    for (let index = 0; index < 12; index += 1) await limiter.acquire({ onQueued })
    expect(onQueued).not.toHaveBeenCalled()
    const granted = vi.fn()
    void limiter.acquire({ onQueued }).then(granted)
    expect(onQueued).toHaveBeenCalledTimes(1)
    await advance(59_999)
    expect(granted).not.toHaveBeenCalled()
    await advance(1)
    expect(granted).toHaveBeenCalledTimes(1)
  })

  it('counts a batch by its size and keeps the order', async () => {
    const { limiter, advance } = createFixture()
    const order: string[] = []
    await limiter.acquire({ units: 8 })
    void limiter.acquire({ units: 8 }).then(() => order.push('large'))
    void limiter.acquire().then(() => order.push('small'))
    await advance(0)
    expect(order).toEqual([])
    await advance(60_000)
    expect(order).toEqual(['large', 'small'])
  })

  it('lets the next one through when the one ahead is cancelled', async () => {
    const { limiter, advance } = createFixture()
    await limiter.acquire({ units: 8 })
    const controller = new AbortController()
    const cancelled = limiter.acquire({ units: 8, signal: controller.signal })
    const granted = vi.fn()
    void limiter.acquire().then(granted)
    controller.abort(new Error('stopped'))
    await expect(cancelled).rejects.toThrow('stopped')
    await advance(0)
    expect(granted).toHaveBeenCalledTimes(1)
  })

  it('keeps the place in the queue when showing the wait fails', async () => {
    const { limiter, advance } = createFixture()
    await limiter.acquire({ units: 12 })
    const order: string[] = []
    const shown = limiter.acquire({ units: 12, onQueued: () => { throw new Error('window closed') } }).then(() => order.push('first'))
    void limiter.acquire().then(() => order.push('second'))
    await advance(60_000)
    await shown
    expect(order).toEqual(['first'])
    await advance(60_000)
    expect(order).toEqual(['first', 'second'])
  })

  it('rejects a signal that is already aborted and sizes it could never grant', async () => {
    const { limiter } = createFixture()
    await expect(limiter.acquire({ signal: AbortSignal.abort(new Error('gone')) })).rejects.toThrow('gone')
    await expect(limiter.acquire({ units: 13 })).rejects.toThrow(RangeError)
    await expect(limiter.acquire({ units: 0 })).rejects.toThrow(RangeError)
  })
})
