import { describe, expect, it } from 'vitest'
import { backLabelForPage, isBackShortcut, pushNavigationHistory, resolveBackTarget } from './useAppNavigation'

describe('useAppNavigation helpers', () => {
  it('formats real-source account back labels and keeps home as 回首页', () => {
    expect(backLabelForPage('home')).toBe('回首页')
    expect(backLabelForPage('account')).toBe('回首页')
    expect(backLabelForPage('chat')).toBe('返回创作')
    expect(backLabelForPage('extensions')).toBe('返回插件')
    expect(backLabelForPage('settings')).toBe('返回设置')
    expect(backLabelForPage('health')).toBe('返回检查')
    expect(backLabelForPage('tutorial')).toBe('返回教程')
  })

  it('pushes distinct pages onto the history stack and bounds stack depth', () => {
    expect(pushNavigationHistory([], 'home', 'home')).toEqual([])
    expect(pushNavigationHistory([], 'home', 'extensions')).toEqual(['home'])
    expect(pushNavigationHistory(['home', 'extensions'], 'settings', 'account', 2)).toEqual(['extensions', 'settings'])
  })

  it('pops the nearest enterable page and skips inaccessible entries', () => {
    expect(resolveBackTarget(['home', 'chat', 'account'], (id) => id !== 'account' && id !== 'chat')).toEqual({
      target: 'home',
      rest: [],
    })
    expect(resolveBackTarget(['home', 'extensions', 'settings'], () => true)).toEqual({
      target: 'settings',
      rest: ['home', 'extensions'],
    })
    expect(resolveBackTarget([], () => true)).toEqual({ target: null, rest: [] })
  })

  it('matches platform back shortcuts without colliding with modified keys', () => {
    expect(isBackShortcut({ key: 'ArrowLeft', altKey: true, metaKey: false, ctrlKey: false, shiftKey: false }, false)).toBe(true)
    expect(isBackShortcut({ key: 'ArrowLeft', altKey: true, metaKey: false, ctrlKey: false, shiftKey: false }, true)).toBe(false)
    expect(isBackShortcut({ key: 'ArrowLeft', altKey: true, metaKey: false, ctrlKey: true, shiftKey: false }, false)).toBe(false)
    expect(isBackShortcut({ key: '[', code: 'BracketLeft', altKey: false, metaKey: true, ctrlKey: false, shiftKey: false }, true)).toBe(true)
    expect(isBackShortcut({ key: '【', code: 'BracketLeft', altKey: false, metaKey: true, ctrlKey: false, shiftKey: false }, true)).toBe(true)
    expect(isBackShortcut({ key: '[', code: 'BracketLeft', altKey: false, metaKey: true, ctrlKey: false, shiftKey: false }, false)).toBe(false)
  })
})
