/**
 * 点了会打开别处、或者要另一块功能撑着的每一个入口。哪些已经做好，由接主程序的那一层给一份名单。
 * 名单里没有的一律不显示：漏写了是少一个入口，不会变成点了没反应。
 */
export const featureIds = [
  'history',
  'apps',
  'inspiration',
  'automations',
  'skills',
  'coding',
  'canvas',
  'bots',
  'group-chat',
  'mail',
  'phone',
  'agents',
  'messages',
  'recharge',
  'subscription',
  'usage',
  'orders',
  'invite',
  'settings',
  'help',
  'updates',
  'switch-account',
  'teamwork',
  'desktop-control',
  'voice',
] as const

export type FeatureId = typeof featureIds[number]
export type OpenFeatures = ReadonlySet<FeatureId>

/** 首页不在名单里，什么都没开放时也有它。 */
export type SidebarPageId = 'home' | FeatureId

export function isPageOpen(id: SidebarPageId, openFeatures: OpenFeatures): boolean {
  return id === 'home' || openFeatures.has(id)
}
