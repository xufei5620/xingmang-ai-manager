import { extractRelayErrorDetail } from './relay-quota-failure'

// 有的渠道只给错误码，有的只在消息里说。这里只判断已明确失败的请求，不把原文交给界面。
const moderationPattern = /content_policy_violation|moderation_blocked|rejected by (?:the )?moderation|safety system|safety_violations?|content[_ ]policy|content[_ ]filter|sensitive[_ ]words?|敏感词|安全审核|内容[^。]{0,8}(?:违规|不合规)|审核(?:未|不|没)通过|(?:未|没)通过(?:内容)?审核/i

export function isMediaModerationRefusal(payload: unknown, detail: string): boolean {
  return moderationPattern.test(detail) || moderationPattern.test(extractRelayErrorDetail(payload))
}
