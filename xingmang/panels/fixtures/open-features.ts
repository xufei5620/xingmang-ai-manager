import { featureIds, type OpenFeatures } from '../app/features'

/** 全部做完以后的样子。 */
export const allFeatures: OpenFeatures = new Set(featureIds)
/** 界面稿里“先开放”那几张：只有首页、历史对话和充值。 */
export const firstReleaseFeatures: OpenFeatures = new Set(['history', 'recharge', 'switch-account'])
