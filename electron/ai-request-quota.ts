import { classifyChatQuotaError, describeChatQuota } from './native-chat/types'
import { extractRelayErrorDetail, relayQuotaFailureMessages, type RelayQuotaFailure } from './relay-quota-failure'

export type AiRequestQuota = RelayQuotaFailure | 'subscription' | 'unavailable'

// 文字、图片和视频都还有原始回包。和对话页一样，要用当前站点核对整份拒单，
// 不能拿去掉错误码的显示文字判断钱包余额，也不能把上游的原话带给页面。
export function resolveAiRequestQuota(
  status: number,
  payload: unknown,
  backend: 'new-api' | 'sub2api' = 'new-api',
  detail = '',
): { kind: AiRequestQuota; message: string } | null {
  if (![200, 401, 402, 403, 429].includes(status)) return null
  const code = classifyChatQuotaError(status, payload, detail, { siteId: backend === 'sub2api' ? 'api' : 'xm' })
  // 开流后只有历史站复查钱包的明确拒单能当成余额不足。其余保留原来的中断和扣费提示。
  if (status === 200 && code !== 'INSUFFICIENT_BALANCE') return null
  switch (code) {
    case 'INSUFFICIENT_BALANCE': return { kind: 'balance', message: relayQuotaFailureMessages.balance }
    case 'CHAT_ALLOWANCE_LIMIT': return { kind: 'keyLimit', message: relayQuotaFailureMessages.keyLimit }
    case 'TOOL_NOT_CONFIGURED': return { kind: 'keyInvalid', message: relayQuotaFailureMessages.keyInvalid }
    case 'SUBSCRIPTION_LIMIT':
      return { kind: 'subscription', message: describeChatQuota(code, extractRelayErrorDetail(payload)).customerMessage }
    case 'MODEL_TEMPORARILY_UNAVAILABLE':
      // 没有明确原因的 429 仍由各服务说明限流和等待时间。
      return status === 429 ? null : { kind: 'unavailable', message: describeChatQuota(code, '').customerMessage }
    default: return null
  }
}
