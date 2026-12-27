import { describe, expect, it } from 'vitest'
import { describePage, enterPage, leavePage, pageBehind, switchPage } from './page-trail'

describe('page trail', () => {
  it('goes back the way the customer came', () => {
    const trail = enterPage(enterPage(switchPage('bots'), 'group-chat'), 'conversation')
    expect(pageBehind(trail)).toBe('group-chat')
    expect(leavePage(leavePage(trail))).toEqual({ current: 'bots', behind: [] })
  })

  it('falls back to the page above when there is no way back', () => {
    expect(pageBehind(switchPage('bots'))).toBe('apps')
    expect(pageBehind(switchPage('work:page-1'))).toBe('apps')
    expect(pageBehind(switchPage('conversation'))).toBe('history')
    expect(['diagnosis', 'logs', 'help-article'].map((id) => pageBehind(switchPage(id)))).toEqual(['help', 'help', 'help'])
    expect(leavePage(switchPage('agents'))).toEqual({ current: 'home', behind: [] })
  })

  it('does not collect the same page twice when customers walk in circles', () => {
    const trail = enterPage(enterPage(switchPage('history'), 'conversation'), 'history')
    expect(trail).toEqual({ current: 'history', behind: [] })
    expect(enterPage(trail, 'history')).toBe(trail)
  })

  it('forgets the way back when the sidebar is used', () => {
    expect(switchPage('skills').behind).toEqual([])
  })

  it('names pages the way the sidebar does', () => {
    expect(describePage('home')).toBe('首页')
    expect(describePage('group-chat')).toBe('AI 群聊')
    expect(describePage('diagnosis')).toBe('检测修复')
    expect(describePage('conversation')).toBe('上一页')
  })
})
