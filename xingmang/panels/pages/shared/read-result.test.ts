import { afterEach, describe, expect, it, vi } from 'vitest'
import { readResult } from './read-result'

describe('readResult', () => {
  afterEach(() => vi.useRealTimers())

  it('times out one stalled query without repeating it or adopting its late result', async () => {
    vi.useFakeTimers()
    let release!: () => void
    const call = vi.fn(() => new Promise<{ ok: true; data: string }>((resolve) => {
      release = () => resolve({ ok: true, data: 'old' })
    }))
    const result = readResult(call)
    await vi.advanceTimersByTimeAsync(15_000)
    release()
    await expect(result).resolves.toMatchObject({ ok: false, error: { code: 'READ_TIMEOUT', retryable: true } })
    expect(call).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('preserves a specific failure and cancels the deadline', async () => {
    vi.useFakeTimers()
    const failure = { ok: false, error: { code: 'NETWORK_ERROR', customerMessage: '请检查代理设置', retryable: true } } as const
    await expect(readResult(async () => failure)).resolves.toBe(failure)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not show exceptions from a broken bridge', async () => {
    vi.useFakeTimers()
    const result = await readResult(() => { throw new Error('private details') })
    expect(result).toMatchObject({ ok: false, error: { customerMessage: '暂时读不到，请稍后重试。' } })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('gives a blank read failure a visible fallback without losing the original action', async () => {
    const result = await readResult(async () => ({
      ok: false, error: { code: 'UNAVAILABLE', customerMessage: '  ', retryable: false, actionHint: 'restart-app' },
    }), '请重新打开星芒')
    expect(result).toEqual({ ok: false, error: { code: 'UNAVAILABLE', customerMessage: '请重新打开星芒', retryable: false, actionHint: 'restart-app' } })
  })
})
