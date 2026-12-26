import { supportKeyRequest, supportPaymentRequest, supportScreenshotSample } from '../fixtures/help'
import type { SupportDraft } from '../pages/help/types'
import type { PreviewScenario } from './scenarios'

/** 帮助与客服、检测修复、运行日志共用一份：它们在同一组示例数据上来回跳。 */
export interface SupportScenario {
  query?: string
  articleId?: string
  imageServiceSlow?: boolean
  /** 一打开就在的“联系客服”弹窗。 */
  draft?: SupportDraft
  /** 停在检测到第几项，不往下走。 */
  runningAt?: number
  allFixed?: boolean
}

export const helpScenarios = {
  帮助与客服1_首页: { startId: 'help' },
  帮助与客服2_搜索问题: { startId: 'help', support: { query: '连不上网' } },
  帮助与客服3_解决步骤: { startId: 'help-article', support: { articleId: 'api-key' } },
  帮助与客服4_服务异常: { startId: 'help', support: { imageServiceSlow: true } },
  帮助与客服5_联系客服: { startId: 'help', support: { draft: { ...supportPaymentRequest, includeReport: true } } },
  帮助与客服5_联系客服_诊断报告: { startId: 'help', support: { draft: { ...supportKeyRequest, includeReport: true, screenshot: supportScreenshotSample } }, open: '预览' },
  帮助与客服5_联系客服_已复制: { startId: 'help', support: { draft: { ...supportPaymentRequest, includeReport: true } }, open: '复制并联系客服' },
  帮助与客服_深色: { startId: 'help', theme: 'dark' },
} satisfies Readonly<Record<string, PreviewScenario>>
