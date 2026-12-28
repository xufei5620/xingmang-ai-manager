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
export interface OpenFeatures extends ReadonlySet<FeatureId> {
  /** 外观、账号等共用 settings。接入主程序时还要按实际开放的页筛选。 */
  readonly settingsSections?: ReadonlySet<string>
  readonly unavailableSettings?: ReadonlySet<string>
}

/** 首页不在名单里，什么都没开放时也有它。 */
export type SidebarPageId = 'home' | FeatureId

/** 客户自己的作品也能放进左侧栏，编号前面加 `work:`，跟自带的页面分开。 */
export type WorkPageId = `work:${string}`
export type SidebarAppId = SidebarPageId | WorkPageId

export function isWorkPage(id: string): id is WorkPageId {
  return id.startsWith('work:')
}

/** 作品在应用中心里管，应用中心没开放就不显示。 */
export function isPageOpen(id: SidebarAppId, openFeatures: OpenFeatures): boolean {
  if (isWorkPage(id)) return openFeatures.has('apps')
  return id === 'home' || openFeatures.has(id)
}
