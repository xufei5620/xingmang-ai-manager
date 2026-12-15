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

const { HealthPage, collectConnectionRows, createConnectionsLoader, healthCheckSteps, healthSupportDraft } = await import('./HealthPage')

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

// #2375 B28：「带着检查结果找客服」以前把「可选」那组（没装的可选工具）和「未配置」的连接都列成异常，
// 只用 Claude Code 的客户一点，草稿里就是一串「Grok CLI（需留意）」「Python（需留意）」「Grok CLI：尚未…」。
describe('HealthPage support draft', () => {
  const probe = {
    provider: 'claude' as const,
    siteId: 'solov',
    endpoint: null,
    model: null,
    detail: null,
    status: null,
    durationMs: 5,
    checkedAt: '2026-12-15T00:00:00Z',
    nextStep: '',
  }
  const optional = [
    { code: 'CLI_CLAUDE', title: 'Claude Code', state: 'pass', details: { installed: true } },
    { code: 'CLI_GROK', title: 'Grok CLI', state: 'warn', details: { installed: false } },
    { code: 'PROVIDER_GROK', title: 'Grok CLI 连接设置', state: 'warn', details: { exists: false } },
    { code: 'RUNTIME_PYTHON', title: 'Python', state: 'warn', details: { installed: false } },
  ]
  const unconfigured = { name: 'Codex CLI', error: null, result: { ...probe, provider: 'codex' as const, ok: false, layer: 'unconfigured' as const, summary: '尚未为 Codex CLI 写入星芒配置' } }
  const working = { name: 'Claude Code', error: null, result: { ...probe, ok: true, layer: 'network' as const, summary: '连接正常' } }

  it('leaves optional tools that are not installed and connections never set up out of the faults', () => {
    expect(healthSupportDraft(optional, [working, unconfigured])).toBe('我刚在「检查」页完成检查，需要协助排查以下情况：\n完整检查项目均显示正常。')
  })

  it('keeps what needs handling, failed connections and checks that did not finish', () => {
    const draft = healthSupportDraft([
      ...optional,
      { code: 'RUNTIME_NODE', title: 'Node.js', state: 'fail', details: { installed: false } },
      { code: 'PROVIDER_CLAUDE', title: 'Claude Code 连接设置', state: 'warn', details: { exists: false } },
    ], [
      working,
      unconfigured,
      { name: 'Claude Code', error: null, result: { ...probe, ok: false, layer: 'credential' as const, summary: '密钥已失效' } },
      { name: 'WorkBuddy', error: null, result: null },
      { name: 'Grok CLI', error: '检测超时', result: null },
    ])
    expect(draft).toBe([
      '我刚在「检查」页完成检查，需要协助排查以下情况：',
      '异常或待处理检查项：',
      '· Node.js（待处理）',
      '· Claude Code 连接设置（需留意）',
      '连接自检异常：',
      '· Claude Code：密钥已失效',
      '· WorkBuddy：自检未完成',
      '· Grok CLI：检测超时',
    ].join('\n'))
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
