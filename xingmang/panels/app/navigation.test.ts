import { describe, expect, it } from 'vitest'
import { defaultPinnedAppIds, pinnedSidebarApps } from './navigation'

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
