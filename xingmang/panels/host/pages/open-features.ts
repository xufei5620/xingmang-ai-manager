import type { FeatureId, OpenFeatures } from '../../app/features'
import { settingsFeatures, type HostSettingsPage } from '../settings/define'
import type { HostPage } from './define'

/** 四个最早的领域不走 domains 名单，它们的入口写在这里。 */
const firstBatchFeatures: readonly FeatureId[] = ['history', 'recharge']

export function resolveOpenFeatures(pages: readonly HostPage[], settingsPages: readonly HostSettingsPage[] = [], canSwitchAccount = false): OpenFeatures {
  const features = new Set<FeatureId>([...(canSwitchAccount ? ['switch-account' as const] : []), ...firstBatchFeatures, ...pages.map(({ id }) => id), ...settingsFeatures(settingsPages)])
  return Object.assign(features, {
    settingsSections: new Set(settingsPages.filter((page) => !page.failed).map(({ section }) => section)),
    unavailableSettings: new Set(settingsPages.flatMap((page) => page.unavailableSettings ?? [])),
  })
}
