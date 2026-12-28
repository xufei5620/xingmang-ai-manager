import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { postProblemReport } from './sender'
import type { ProblemReport } from './types'

const report: ProblemReport = {
  schema: 1, version: '0.9.58', os: 'windows', code: 'P05-app-auth', day: '20261228', count: 1,
  checks: { auth: 'bad' }, changes: [],
}
const now = new Date('2026-12-28T00:01:00Z')
const options = { dsn: 'https://example123@demo.ingest.sentry.io/123', now: () => now, signal: new AbortController().signal }

describe('problem details', () => {
  it('sends only the typed finding regardless of the original error and private context', async () => {
    await fc.assert(fc.asyncProperty(fc.string({ unit: 'binary' }), async (text) => {
      const context = {
        username: 'person-' + text, path: '/private/' + text, email: text + '@example.invalid', key: 'test-only-' + text,
      }
      const input = { ...report, ...context, error: new Error(JSON.stringify(context)) }
      const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => new Response(null))
      expect(await postProblemReport(input, { ...options, fetchImpl })).toBe('sent')
      const [url, init] = fetchImpl.mock.calls[0]
      const outgoing = JSON.stringify([url, init.headers, ...String(init.body).trim().split('\n').map((line) => JSON.parse(line))])
      for (const field of Object.values(context)) expect(outgoing).not.toContain(JSON.stringify(field).slice(1, -1))
    }))
  })

  it('accepts only a successful response from the configured destination', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 204 }))
    expect(await postProblemReport(report, { ...options, fetchImpl })).toBe('sent')
    const [url, init] = fetchImpl.mock.calls[0]
    expect(new URL(url).pathname).toBe('/api/123/envelope/')
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual', credentials: 'omit', cache: 'no-store' })
    expect(JSON.parse(String(init.body).split('\n')[2]).extra.problem).toEqual(report)
    for (const response of [
      new Response(null, { status: 301 }), new Response(null, { status: 400 }), new Response(null, { status: 503 }),
      Object.defineProperty(new Response(null), 'url', { value: 'https://other.invalid' }),
    ]) {
      expect(await postProblemReport(report, { ...options, fetchImpl: async () => response })).toBe('unknown')
    }
  })

  it('distinguishes offline from ambiguous failures and never retries in the request', async () => {
    for (const [error, outcome] of [
      [new Error('net::ERR_INTERNET_DISCONNECTED'), 'unsent'],
      [new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }), 'unsent'],
      [new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }), 'unknown'],
      [new Error('timeout'), 'unknown'],
    ] as const) {
      const fetchImpl = vi.fn(async () => { throw error })
      expect(await postProblemReport(report, { ...options, fetchImpl })).toBe(outcome)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    }
  })

  it('does not dispatch after revocation or to an invalid destination', async () => {
    const fetchImpl = vi.fn(async () => new Response(null))
    for (const patch of [{ dsn: 'https://invalid.example/' }, { signal: AbortSignal.abort() }]) {
      expect(await postProblemReport(report, { ...options, ...patch, fetchImpl })).toBe('unsent')
    }
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('uses the direct session only for an unreachable proxy while the reservation is still current', async () => {
    const fetchDirect = vi.fn(async (_url: string, _init: RequestInit) => new Response(null))
    const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => { throw new Error('net::ERR_PROXY_CONNECTION_FAILED') })
    const request = { ...options, fetchImpl, fetchDirect, current: () => true }
    expect(await postProblemReport(report, request)).toBe('sent')
    expect(fetchDirect.mock.calls).toEqual(fetchImpl.mock.calls)
    expect(await postProblemReport(report, { ...request, current: () => false })).toBe('unsent')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    fetchImpl.mockRejectedValueOnce(new Error('unexpected net::ERR_PROXY_CONNECTION_FAILED'))
    expect(await postProblemReport(report, request)).toBe('unknown')
    let active = true
    fetchImpl.mockImplementationOnce(async () => {
      active = false
      throw new Error('net::ERR_PROXY_CONNECTION_FAILED')
    })
    expect(await postProblemReport(report, { ...request, current: () => active })).toBe('unsent')
    expect(fetchDirect).toHaveBeenCalledTimes(1)
  })

  it('cancels a stalled request without assuming that it never arrived', async () => {
    vi.useFakeTimers()
    try {
      const fetchImpl = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      }))
      const result = postProblemReport(report, { ...options, fetchImpl })
      await vi.advanceTimersByTimeAsync(8_000)
      expect(await result).toBe('unknown')
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
