import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { V2Bridge } from '../../types'
import { SessionsPage, shouldShowSessionsFilterBar } from './SessionsPage'

describe('SessionsPage refinements', () => {
  it('uses the shared .xm-checkbox class on the search-content toggle', () => {
    const html = renderToStaticMarkup(createElement(SessionsPage, { api: {} as V2Bridge }))
    expect(html).toMatch(/<input type="checkbox" class="xm-checkbox"[^>]*data-testid="sessions-search-content"/)
  })

  it('hides the filter bar only when loaded with zero total records and no active filters', () => {
    expect(shouldShowSessionsFilterBar({
      loading: false, error: '', hasData: true, itemCount: 0, totalCount: 0, provider: 'all', query: '', keyword: '',
    })).toBe(false)
    expect(shouldShowSessionsFilterBar({
      loading: false, error: '', hasData: true, itemCount: 0, totalCount: null, provider: 'all', query: '', keyword: '',
    })).toBe(false)
    // 加载中、有数据、已筛选或已输入搜索词时都保留筛选栏。
    expect(shouldShowSessionsFilterBar({
      loading: true, error: '', hasData: false, itemCount: 0, totalCount: null, provider: 'all', query: '', keyword: '',
    })).toBe(true)
    expect(shouldShowSessionsFilterBar({
      loading: false, error: '', hasData: true, itemCount: 2, totalCount: 2, provider: 'all', query: '', keyword: '',
    })).toBe(true)
    expect(shouldShowSessionsFilterBar({
      loading: false, error: '', hasData: true, itemCount: 0, totalCount: 3, provider: 'codex', query: '', keyword: '',
    })).toBe(true)
    expect(shouldShowSessionsFilterBar({
      loading: false, error: '', hasData: true, itemCount: 0, totalCount: 0, provider: 'all', query: '测试', keyword: '测试',
    })).toBe(true)
  })
})
