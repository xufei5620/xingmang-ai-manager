import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { CanvasRunPreflight } from '../runtime/run-preflight'
import type { CanvasRunQuoteView } from '../runtime/run-quote'
import { RunPreflight } from './RunPreflight'

// 运行前检查「本次最多产生 N 次付费生成」后面接「预计约 $x」（桌面仓画布完善第 2b 条第 2 步）。

const preflight: CanvasRunPreflight = {
  scope: { kind: 'all' }, selectedNodeIds: ['image'], groups: ['图片模型'], models: ['gpt-image-2'],
  items: [{ nodeId: 'image', kind: 'image-generate', action: 'execute', paid: true, requestCount: 3, group: '图片模型', model: 'gpt-image-2' }],
  requestCount: 3, cacheHitCount: 0, skippedCount: 0, blockedCount: 0, paidRequestCount: 3, imageRequestCount: 3, videoRequestCount: 0,
  textRequestCount: 0, webSearchRequestCount: 0, risk: 'warning', warnings: ['本次最多产生 3 次付费生成；已发出但未返回结果的请求不会自动重发'], canStart: true,
}

function markup(quote?: CanvasRunQuoteView | null) {
  return renderToStaticMarkup(createElement(RunPreflight, { preflight, quote, onCancel: vi.fn(), onConfigure: vi.fn(), onLocateNode: vi.fn(), onConfirm: vi.fn() }))
}

describe('run preflight quote', () => {
  it('follows the paid count with the estimate', () => {
    const html = markup({ state: 'ready', quote: { estimateUsd: 0.18, pricedRequests: 3, unknownRequests: 0, approximate: false } })
    expect(html).toContain('本次最多产生 3 次付费生成，<span class="run-preflight-quote" title="按您账号的价目和分组倍率估算的最高费用，实际扣费以账号用量记录为准" aria-live="polite">预计约 $0.18</span>。输入与上次相同的节点将沿用上次结果，不会产生扣费。')
  })

  it('says it is working, or that the price is unknown, and keeps the old sentence where the host has no price list', () => {
    expect(markup({ state: 'loading' })).toContain('>正在算预计多少钱</span>。')
    expect(markup({ state: 'ready', quote: { estimateUsd: 0, pricedRequests: 0, unknownRequests: 3, approximate: false } })).toContain('>价格暂未获取</span>。')
    expect(markup(null)).toContain('本次最多产生 3 次付费生成。输入与上次相同的节点将沿用上次结果，不会产生扣费。')
    expect(markup()).not.toContain('run-preflight-quote')
  })

  it('asks for prices only where the host offers them', () => {
    const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8')
    expect(app).toContain('const runQuote = useCanvasRunQuote(runPreflight, hostEntryPoints.quote)')
    expect(app).toContain('quote={runQuote}')
  })
})
