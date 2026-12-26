import type { FeatureId, OpenFeatures } from '../../app/features'
import type { HostPage } from './define'

/** 四个最早的领域不走 domains 名单，它们的入口写在这里。 */
const firstBatchFeatures: readonly FeatureId[] = ['history', 'recharge']

export function resolveOpenFeatures(pages: readonly HostPage[]): OpenFeatures {
  return new Set([...firstBatchFeatures, ...pages.map(({ id }) => id)])
}
