import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { V2Bridge } from '../../types'
import { groupSessionsByDay, isRowInteractiveTarget, sessionDayBucket, sessionRoleLabel, SessionsPage, sessionsReadFailed, shouldLoadSessionDetail, shouldShowSessionsFilterBar } from './SessionsPage'

describe('SessionsPage refinements', () => {
  it('keeps the tool filter when an unreadable source could explain an empty page', () => {
    expect(shouldShowSessionsFilterBar({
      loading: false, error: '', hasData: true, itemCount: 0, totalCount: 0, provider: 'all', query: '', keyword: '', readFailed: true,
    })).toBe(true)
  })

  it('retries a blocked transcript on opening it and skips only genuine summary-only records', () => {
    expect(shouldLoadSessionDetail({ detailAvailable: false, detailReadFailed: true })).toBe(true)
    expect(shouldLoadSessionDetail({ detailAvailable: false })).toBe(false)
    expect(shouldLoadSessionDetail({ detailAvailable: true })).toBe(true)
  })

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

  it('groups sessions into natural day timeline buckets while preserving order', () => {
    const now = new Date(2026, 11, 10, 15, 30, 0).getTime()
    const today = new Date(2026, 11, 10, 9, 0, 0).getTime()
    const yesterday = new Date(2026, 11, 9, 20, 0, 0).getTime()
    const withinWeek = new Date(2026, 11, 5, 12, 0, 0).toISOString()
    const older = new Date(2026, 10, 15, 12, 0, 0).getTime()
    expect(sessionDayBucket(today, now)).toBe('today')
    expect(sessionDayBucket(yesterday, now)).toBe('yesterday')
    expect(sessionDayBucket(withinWeek, now)).toBe('week')
    expect(sessionDayBucket(older, now)).toBe('older')
    expect(sessionDayBucket(null, now)).toBe('older')
    const grouped = groupSessionsByDay([
      { id: '1', updatedAt: today },
      { id: '2', updatedAt: today },
      { id: '3', updatedAt: yesterday },
      { id: '4', updatedAt: withinWeek },
      { id: '5', updatedAt: older },
    ], now)
    expect(grouped.map((group) => [group.bucket, group.label, group.items.map((item) => item.id)])).toEqual([
      ['today', '今天', ['1', '2']],
      ['yesterday', '昨天', ['3']],
      ['week', '近 7 天', ['4']],
      ['older', '更早', ['5']],
    ])
    expect(sessionRoleLabel('user')).toBe('您')
    expect(sessionRoleLabel('assistant')).toBe('AI')
    expect(sessionRoleLabel('system')).toBe('system')
  })

  it('recognizes interactive SVG icons and menu descendants inside a row so row click does not hijack them', () => {
    const row = {} as EventTarget
    const svgCircleInButton = {
      closest: (selector: string) => (selector.includes('button') ? { tagName: 'BUTTON' } : null),
    } as unknown as EventTarget
    const textInsideMenu = {
      parentElement: {
        closest: (selector: string) => (selector.includes('[role="menuitem"]') ? { role: 'menuitem' } : null),
      },
    } as unknown as EventTarget
    const plainCell = {
      closest: () => null,
    } as unknown as EventTarget
    expect(isRowInteractiveTarget(svgCircleInButton, row)).toBe(true)
    expect(isRowInteractiveTarget(textInsideMenu, row)).toBe(true)
    expect(isRowInteractiveTarget(plainCell, row)).toBe(false)
    expect(isRowInteractiveTarget(row, row)).toBe(false)
    expect(isRowInteractiveTarget(null, row)).toBe(false)
  })
})

describe('sessionsReadFailed', () => {
  function capability(provider: 'claude' | 'codex' | 'gemini' | 'grok', readFailed?: boolean) {
    return {
      provider, available: true, readable: true, readonly: true, source: 'jsonl' as const, reason: '',
      operations: { list: true, detail: true, exportMarkdown: true, archive: false, restore: false },
      ...(readFailed === undefined ? {} : { readFailed }),
    }
  }

  it('speaks up only when a listed tool left records unread, never for the retired Gemini', () => {
    const all = { claude: capability('claude'), codex: capability('codex'), gemini: capability('gemini'), grok: capability('grok') }
    expect(sessionsReadFailed(undefined)).toBe(false)
    expect(sessionsReadFailed(all)).toBe(false)
    expect(sessionsReadFailed({ ...all, gemini: capability('gemini', true) })).toBe(false)
    expect(sessionsReadFailed({ ...all, claude: capability('claude', true) })).toBe(true)
    expect(sessionsReadFailed({ ...all, codex: capability('codex', false) })).toBe(false)
  })
})
