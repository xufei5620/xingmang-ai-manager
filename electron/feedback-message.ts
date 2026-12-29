// @renderer-importable: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).

// 「复制给客服」复制出去的那一段（J1）。以前页面自己拼、自己写剪贴板：客户点完要等主进程现生成报告，
// 慢的电脑好几秒，这几秒切去微信等着粘，窗口没了焦点，页面写剪贴板被拒，复制失败、客服窗口也不开。
// 现在拼和写都在主进程（ipc/handlers/runtime-logs.ts），页面只交客户填的那几样；留言类型的说法放这里，
// 页面那一排选项和主进程拼的第一行用同一份，渲染层也就给不了这三样以外的第一行。
import { isSensitiveFieldName, maskEmailAddresses, redactSecretPatterns } from './redaction-patterns'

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

// 主目录本身也会被换成 ~。「忘记密码~」仍能留下前面的求助；
// 「忘记密码：账号 …」里的冒号随邮箱字段一起去掉，避免把求助当作密码赋值。
const feedbackMask = /\[(?:REDACTED(?:_URL|_EMAIL)?|USER|MEDIA|TRUNCATED|IP|ABSOLUTE_PATH|CODEX_HOME|已隐去)\]|\[文件\](?:\.[a-z0-9]{1,8})?|%USERPROFILE%|(?:：[ \t]*账号[ \t]+)?[\p{L}\p{N}._%+-]\*{3}@[\p{L}\p{N}.-]+|\*{3,}|~/iu
const feedbackHeading = /^(?:(?:问题|留言|反馈)(?:描述|内容|标题|反馈)?|描述|联系方式|标题|遇到问题|充值与账单|功能建议|其他)$/
const contactHeading = /^(?:(?:用户|客户|登录|注册|绑定|联系)?(?:电子)?(?:邮箱(?:地址)?|账号|账户|手机(?:号(?:码)?)?|电话(?:号码)?)|e[-_ ]?mail(?:[ _-]?address)?|(?:phone|mobile)(?:[ _-]?number)?|account)$/i
const credentialHeading = /^(?:(?:用户|客户|账号|账户|设备|手机|短信|邮件|邮箱|登录|注册|安全|身份|动态|图形|(?:忘记|找回|重置|修改)(?:密码)?|确认|重复|当前|原|新|旧|API ?)(?:的)?)*(?:验证码|密码|授权码|令牌|密钥|API Key|Access Token|Refresh Token|Basic)$/i
const englishCredentialHeading = /^(?:(?:verification|auth(?:orization)?|login|recovery) code|(?:user|current|new|old|login) password|(?:api|auth|bearer|id) token)$/i
const credentialRequest = /^(?:忘记|找回|重置|修改)(?:(?:登录)?密码|密钥)$/

/** 标题、附件和联系方式都不能替代客户写的问题。只剩字段名和遮盖记号时提醒客户换句话写。 */
export function hasFeedbackDescription(description: string): boolean {
  const parts = description.split(feedbackMask)
  if (parts.length === 1) return !!description.trim()
  for (const part of parts) {
    // 保留紧跟本句的赋值符。「忘记密码，邮箱：…」里只有邮箱是字段名。
    for (const clause of part.match(/[^\r\n，。！？；、,;!?：:=&·]+[：:=]?/g) ?? []) {
      const label = clause.match(/[\p{L}\p{N}]+(?:[_.-][\p{L}\p{N}]+)*/gu)?.join(' ').replace(/^(?:关于|有关|我的)\s*/, '')
      if (!label || feedbackHeading.test(label) || contactHeading.test(label)) continue
      if (credentialRequest.test(label) && !/[：:=]$/.test(clause)) return true
      if (credentialHeading.test(label) || englishCredentialHeading.test(label)) continue
      // 字段名规则按后缀匹配。只用它识别单个标识符，不能把「收不到验证码」或英文句子也当成字段名。
      if (/^[\w.-]+$/.test(label) && isSensitiveFieldName(label)) continue
      return true
    }
  }
  return false
}

/** 两种留言都把正文紧接在第一行标题后。整段再次脱敏后，不能在附件或错误记录里找同样的字来算成功。 */
export function retainsFeedbackDescription(message: string, description: string): boolean {
  const start = message.indexOf('\n') + 1
  const end = start + description.length
  return start > 0 && message.startsWith(description, start) && (end === message.length || message[end] === '\n')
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
