import type { LoadState } from '../shared/load-state'
import type { SupportDraft, SupportMessage, SupportRequest, SupportTopic } from './types'

export const supportPlaceholders: Readonly<Record<SupportTopic, string>> = {
  problem: '操作步骤与出现的问题',
  billing: '订单号、付款时间与金额',
  suggestion: '希望增加或改进的功能',
}

export function buildSupportDraft(request: SupportRequest): SupportDraft {
  return { ...request, includeReport: true }
}

/** 开关开着、报告也真的生成出来了，才会一起复制。 */
export function buildSupportMessage(draft: SupportDraft, report: LoadState<string> | undefined): SupportMessage {
  return {
    topic: draft.topic,
    text: draft.text.trim(),
    report: draft.includeReport && report?.status === 'ready' ? report.data : null,
    screenshotId: draft.screenshot?.id ?? null,
  }
}

/** 只写真的放进剪贴板的东西，客户照着这句话去粘贴。 */
export function describeCopied(message: SupportMessage, screenshotIncluded: boolean): string {
  const included = [message.report !== null && '诊断报告', message.screenshotId !== null && screenshotIncluded && '截图'].filter(Boolean).join('和')
  const lead = `在客服对话中粘贴发送${included ? `，${included}已包含在内` : ''}`
  return message.screenshotId !== null && !screenshotIncluded ? `${lead}。截图没能一起复制，请在对话中另外发送` : lead
}
