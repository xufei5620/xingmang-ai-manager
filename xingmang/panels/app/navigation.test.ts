import { describe, expect, it } from 'vitest'
import { isPageOpen } from './features'
import { defaultPinnedAppIds, pinnedSidebarApps } from './navigation'
import type { SidebarApp } from './types'

function pinnedIds(pinned: ReadonlyArray<string>, activeId: string) {
  return pinnedSidebarApps(pinned, activeId).map(({ id }) => id)
}

describe('apps in the sidebar', () => {
  it('keeps the order the customer chose', () => {
    expect(pinnedIds(['mail', 'coding'], 'home')).toEqual(['mail', 'coding'])
    expect(pinnedIds(defaultPinnedAppIds, 'canvas')).toEqual(defaultPinnedAppIds)
  })

  it('shows an open app that is not pinned at the end, and only while it is open', () => {
    expect(pinnedIds(defaultPinnedAppIds, 'phone')).toEqual([...defaultPinnedAppIds, 'phone'])
    expect(pinnedIds(defaultPinnedAppIds, 'home')).not.toContain('phone')
    expect(pinnedIds([], 'phone')).toEqual(['phone'])
  })

  it('ignores ids that are not apps', () => {
    expect(pinnedIds(['coding', 'removed-app'], 'recharge')).toEqual(['coding'])
  })
})

describe('works in the sidebar', () => {
  const ledger: SidebarApp = { id: 'work:ledger', label: '记账小工具', icon: 'wallet', background: '#f3ead8', color: '#22375a' }

  it('lists a pinned work among the apps, in the order the customer chose', () => {
    expect(pinnedSidebarApps(['bots', 'work:ledger', 'mail'], 'bots', [ledger]).map(({ id }) => id)).toEqual(['bots', 'work:ledger', 'mail'])
  })

  it('drops a pinned work that no longer exists', () => {
    expect(pinnedSidebarApps(['bots', 'work:gone'], 'bots', [ledger]).map(({ id }) => id)).toEqual(['bots'])
  })

  it('shows works only while the app centre that manages them is open', () => {
    expect(isPageOpen('work:ledger', new Set(['apps']))).toBe(true)
    expect(isPageOpen('work:ledger', new Set(['coding']))).toBe(false)
  })
})
