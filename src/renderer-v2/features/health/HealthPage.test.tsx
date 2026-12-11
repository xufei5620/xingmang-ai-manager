import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { V2Bridge } from '../../types'
import { healthCheckSteps, HealthPage } from './HealthPage'

describe('HealthPage verdict card and scanning state', () => {
  it('shows the scanning stepper card with shiny status text while the first check is running', () => {
    const html = renderToStaticMarkup(createElement(HealthPage, { api: {} as V2Bridge }))
    expect(html).toContain('data-testid="health-scanning"')
    expect(html).toContain('v2-health-shiny-text')
    expect(html).toContain('正在全面体检系统环境与网络连接…')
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
    expect(html).toContain('系统环境健康 · 可顺畅使用')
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
    expect(html).toContain('直达处理')
  })
})
