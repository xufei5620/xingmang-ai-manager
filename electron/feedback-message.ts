// @renderer-importable: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).

// 「复制给客服」复制出去的那一段（J1）。以前页面自己拼、自己写剪贴板：客户点完要等主进程现生成报告，
// 慢的电脑好几秒，这几秒切去微信等着粘，窗口没了焦点，页面写剪贴板被拒，复制失败、客服窗口也不开。
// 现在拼和写都在主进程（ipc/handlers/runtime-logs.ts），页面只交客户填的那几样；留言类型的说法放这里，
// 页面那一排选项和主进程拼的第一行用同一份，渲染层也就给不了这三样以外的第一行。
import { maskEmailAddresses, redactSecretPatterns } from './redaction-patterns'

export type FeedbackMessageType = 'bug' | 'idea' | 'other'

/** 留言的类型，复制给客服时写在第一行。 */
const feedbackMessageTypeLabels: Readonly<Record<FeedbackMessageType, string>> = {
  bug: '遇到问题',
  idea: '功能建议',
  other: '其他',
}

/** 留言框上那一排选项，次序就是摆的次序。 */
export const feedbackMessageTypes: ReadonlyArray<{ value: FeedbackMessageType; label: string }> = [
  { value: 'bug', label: feedbackMessageTypeLabels.bug },
  { value: 'idea', label: feedbackMessageTypeLabels.idea },
  { value: 'other', label: feedbackMessageTypeLabels.other },
]

export function isFeedbackMessageType(value: unknown): value is FeedbackMessageType {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(feedbackMessageTypeLabels, value)
}

export const missingFeedbackDescription = '隐私检查后未能保留问题内容，请去掉敏感信息后重新描述'

/** 标题、附件和联系方式都不能替代客户写的问题。只剩字段名和遮盖记号时提醒客户换句话写。 */
export function hasFeedbackDescription(description: string): boolean {
  const text = description.trim()
  return !!text && !/^(?:(?:(?:关于\s*)?(?:(?:忘记|找回|重置|修改)?密码|验证码|API Key|密钥)\s*[:：=]\s*)?\[(?:REDACTED(?:_URL|_EMAIL)?|USER|MEDIA|TRUNCATED|已隐去)\][\s，。！？；,;]*)+$/i.test(text)
}

/**
 * v4 第 10 批按问 5：不往服务器提交，客户自己发给客服。类型、客户写的、联系方式、身份行、最近一次出错；
 * 主进程会用本机目录、登录名和当前配置复核整段。这里只依赖两端共用的文本规则（I6）。
 */
export function buildFeedbackMessage(input: {
  type: FeedbackMessageType
  description: string
  contact?: string | undefined
  identity?: string | undefined
  lastFailure?: string | undefined
  report?: string | undefined
  /** 勾了「附带反馈报告」但这次没生成出来：末尾说一句，客服不会当成客户忘了勾。缺省 = 不说。 */
  reportMissing?: boolean
}): string {
  const lines = [`留言反馈 · ${feedbackMessageTypeLabels[input.type]}`, input.description.trim()]
  const contact = input.contact?.trim()
  if (contact) lines.push(`联系方式：${contact}`)
  if (input.identity) lines.push(input.identity)
  if (input.lastFailure) lines.push(input.lastFailure)
  if (input.reportMissing) lines.push('反馈报告：本次未能生成')
  if (input.report) lines.push('', input.report)
  return maskEmailAddresses(redactSecretPatterns(lines.join('\n')))
}
