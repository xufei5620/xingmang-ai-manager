import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { backgroundWorkActive } from '../../background-work'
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

const { HealthPage, collectConnectionRows, createConnectionsLoader, healthCheckSteps } = await import('./HealthPage')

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

  it('discards an old connection result after a configuration revision without running a new probe', async () => {
    const { markDiagnosticsStale } = await import('../app/environment-status')
    const pending = deferred<string[]>()
    const collect = vi.fn(() => pending.promise)
    const apply = vi.fn()
    const running = createConnectionsLoader({ collect, apply }).load()
    markDiagnosticsStale()
    pending.resolve(['stale'])
    await running
    expect(apply).not.toHaveBeenCalled()
    expect(collect).toHaveBeenCalledTimes(1)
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
      // Grok is not installed: the connection check skips it instead of reporting it as unconfigured.
      scanSystem: async () => ({
        clis: { claude: { installed: true }, codex: { installed: true }, grok: { installed: false } },
      }) as unknown as Awaited<ReturnType<V2Bridge['scanSystem']>>,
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
    expect(rows.some((row) => row.id === 'grok')).toBe(false)
  })

  it('listens for account changes while mounted and does not hold the window open when idle', () => {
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

    // Only a running paid check keeps the window from being released; an idle page must not.
    expect(backgroundWorkActive()).toBe(false)
    expect(sessionListeners).toHaveLength(1)
    sessionListeners[0]?.()
    expect(backgroundWorkActive()).toBe(false)

    for (const cleanup of cleanups) cleanup()
    expect(unsubscribed).toBe(true)
  })
})

describe('HealthPage verdict card and scanning state', () => {
  it('shows the scanning stepper card with shiny status text while the first check is running', () => {
    const html = renderToStaticMarkup(createElement(HealthPage, { api: {} as V2Bridge }))
    expect(html).toContain('data-testid="health-scanning"')
    expect(html).toContain('v2-health-shiny-text')
    expect(html).toContain('正在检查运行环境与网络连接…')
    for (const item of healthCheckSteps) expect(html).toContain(item.label)
  })

  it('shows a high-trust green health badge when all diagnostic items pass', () => {
    const html = renderToStaticMarkup(
      createElement(HealthPage, {
        api: {} as V2Bridge,
        initialReport: {
          version: 1,
          generatedAt: '2026-12-10T10:00:00.000Z',
          durationMs: 1,
          counts: { pass: 2, warn: 0, fail: 0, error: 0 },
          items: [
            { code: 'XINGMANG_NETWORK', title: '星芒服务连接', state: 'pass', summary: '连接正常', durationMs: 1 },
            { code: 'CERTIFICATE_TRUST', title: '安全证书', state: 'pass', summary: '正常', durationMs: 1 },
          ],
        },
      }),
    )
    expect(html).toContain('data-testid="health-summary"')
    expect(html).toContain('<strong>检查完成：全部正常</strong>')
    expect(html).toContain('data-testid="health-verdict-ok"')
    expect(html).toContain('检查通过，可正常使用')
    expect(html).not.toContain('data-testid="health-jump-problem"')
  })

  it('shows a red problem verdict and direct anchor jump button when issues exist', () => {
    const html = renderToStaticMarkup(
      createElement(HealthPage, {
        api: {} as V2Bridge,
        initialReport: {
          version: 1,
          generatedAt: '2026-12-10T10:00:00.000Z',
          durationMs: 1,
          counts: { pass: 1, warn: 0, fail: 1, error: 0 },
          items: [
            { code: 'CLI_CODEX', title: 'Codex CLI', state: 'fail', summary: 'Codex CLI 无法启动', durationMs: 1 },
            { code: 'XINGMANG_NETWORK', title: '星芒服务连接', state: 'pass', summary: '连接正常', durationMs: 1 },
          ],
        },
      }),
    )
    expect(html).toContain('<strong>检查完成：1 项需要处理</strong>')
    expect(html).toContain('data-testid="health-verdict-problem"')
    expect(html).toContain('发现 1 项异常')
    expect(html).toContain('data-testid="health-jump-problem"')
    expect(html).toContain('查看异常项')
  })
})
