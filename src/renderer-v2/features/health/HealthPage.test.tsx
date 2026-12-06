import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { backgroundWorkActive, useBackgroundWork } from '../../background-work'
import type { V2Bridge } from '../../types'

interface RecordedEffect {
  effect: () => void | (() => void)
  deps: readonly unknown[] | undefined
}

const recordedEffects = vi.hoisted(() => [] as RecordedEffect[])

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useEffect(effect: RecordedEffect['effect'], deps?: readonly unknown[]) {
      recordedEffects.push({ effect, deps })
    },
  }
})

const { HealthPage, collectConnectionRows, createConnectionsLoader } = await import('./HealthPage')

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

describe('HealthPage connection check request guard and background work', () => {
  beforeEach(() => {
    recordedEffects.length = 0
  })

  it('keeps newer post-rewrite connection results when an earlier slow check finishes late', async () => {
    const applied: string[][] = []
    const slow = deferred<string[]>()
    const fast = deferred<string[]>()
    let round = 0
    const loader = createConnectionsLoader({
      collect: () => (++round === 1 ? slow.promise : fast.promise),
      apply: (rows) => { applied.push(rows) },
    })

    const initialCheck = loader.load()
    const afterRewrite = loader.load()
    fast.resolve(['claude:ok'])
    await afterRewrite
    slow.resolve(['claude:stale-bad-key'])
    await initialCheck

    expect(applied).toEqual([['claude:ok']])
  })

  it('drops an in-flight connection check when the account session changes', async () => {
    const applied: string[][] = []
    const inFlight = deferred<string[]>()
    const loader = createConnectionsLoader({
      collect: () => inFlight.promise,
      apply: (rows) => { applied.push(rows) },
    })

    const running = loader.load()
    loader.invalidate()
    inFlight.resolve(['claude:previous-account'])
    await running

    expect(applied).toEqual([])
  })

  it('isolates per-tool failures and omits uninstalled external clients in collectConnectionRows', async () => {
    const okCheck = {
      provider: 'claude' as const,
      siteId: 'solov',
      ok: true,
      layer: 'network' as const,
      summary: '连接正常',
      endpoint: null,
      model: 'claude-sonnet-5',
      detail: null,
      status: 200,
      durationMs: 12,
      checkedAt: '2026-12-07T00:00:00Z',
      nextStep: '',
    }
    const rows = await collectConnectionRows({
      checkProviderConnection: async (provider) => {
        if (provider === 'codex') throw new Error('Codex 检测超时')
        return { ...okCheck, provider }
      },
      scanExternalClients: async () => [],
      checkExternalClientConnection: async (tool) => ({
        tool,
        siteId: 'solov',
        installed: tool === 'workbuddy',
        ok: true,
        layer: 'network',
        summary: '连接正常',
        endpoint: null,
        model: null,
        detail: null,
        status: 200,
        durationMs: 8,
        checkedAt: '2026-12-07T00:00:00Z',
        nextStep: '',
      }),
    })

    expect(rows.find((row) => row.id === 'claude')?.result?.ok).toBe(true)
    expect(rows.find((row) => row.id === 'codex')?.error).toBe('Codex 检测超时')
    expect(rows.some((row) => row.id === 'workbuddy')).toBe(true)
    expect(rows.some((row) => row.id === 'claudeDesktop')).toBe(false)
  })

  it('wires HealthPage to background work and invalidates in-flight checks on account change', () => {
    const sessionListeners: Array<() => void> = []
    let unsubscribed = false
    const api = {
      runDiagnostics: () => new Promise(() => undefined),
      scanSystem: () => new Promise(() => undefined),
      getPlatformCapabilities: () => new Promise(() => undefined),
      onAccountSessionChanged: (listener: () => void) => {
        sessionListeners.push(listener)
        return () => { unsubscribed = true }
      },
    } as unknown as V2Bridge

    renderToStaticMarkup(createElement(HealthPage, { api }))
    const cleanups = recordedEffects
      .map((entry) => entry.effect())
      .filter((cleanup): cleanup is () => void => typeof cleanup === 'function')

    // Idle mount must not pin the renderer open, while an active paid check does.
    expect(backgroundWorkActive()).toBe(false)
    expect(sessionListeners).toHaveLength(1)
    sessionListeners[0]?.()

    recordedEffects.length = 0
    function BusyProbe({ busy }: { busy: boolean }) {
      useBackgroundWork('health-paid-check', busy)
      return null
    }
    renderToStaticMarkup(createElement(BusyProbe, { busy: true }))
    const busyCleanups = recordedEffects
      .map((entry) => entry.effect())
      .filter((cleanup): cleanup is () => void => typeof cleanup === 'function')
    expect(backgroundWorkActive()).toBe(true)

    for (const cleanup of busyCleanups) cleanup()
    expect(backgroundWorkActive()).toBe(false)

    for (const cleanup of cleanups) cleanup()
    expect(unsubscribed).toBe(true)
  })
})
