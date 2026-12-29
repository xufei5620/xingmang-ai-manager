import { classifyChatQuotaError, describeChatQuota, pointsUpstream } from './native-chat/types'
import { extractRelayErrorDetail, relayQuotaFailureMessages, type RelayQuotaFailure } from './relay-quota-failure'

export type AiRequestQuota = RelayQuotaFailure | 'subscription' | 'unavailable'

// 画布决定要不要显示充值入口时，只认在收到拒单时核实过的分类。
export class AiRequestQuotaError extends Error {
  readonly quota: AiRequestQuota

  constructor({ kind, message }: { kind: AiRequestQuota; message: string }) {
    super(message)
    this.quota = kind
  }
}

function isUpstreamQuotaLimit(payload: unknown, detail: string): boolean {
  const text = `${extractRelayErrorDetail(payload)} ${detail}`
  return pointsUpstream(text, payload) && /quota[_ ](?:exceeded|exhausted)|额度(?:已)?(?:耗尽|用完)|欠费/i.test(text)
}

// 文字、图片和视频都还有原始回包。和对话页一样，要用当前站点核对整份拒单，
// 不能拿去掉错误码的显示文字判断钱包余额，也不能把上游的原话带给页面。
export function resolveAiRequestQuota(
  status: number,
  payload: unknown,
  backend: 'new-api' | 'sub2api' = 'new-api',
  detail = '',
): { kind: AiRequestQuota; message: string } | null {
  if (![200, 401, 402, 403, 429].includes(status)) return null
  // 429 也可能明确写了上游额度用完。只有普通限流才沿用各服务的等待时间。
  const code = classifyChatQuotaError(status, payload, detail, { siteId: backend === 'sub2api' ? 'api' : 'xm' })
    ?? (status === 429 && isUpstreamQuotaLimit(payload, detail) ? 'MODEL_TEMPORARILY_UNAVAILABLE' : null)
  // 开流后只有历史站复查钱包的明确拒单能当成余额不足。其余保留原来的中断和扣费提示。
  if (status === 200 && code !== 'INSUFFICIENT_BALANCE') return null
  switch (code) {
    case 'INSUFFICIENT_BALANCE': return { kind: 'balance', message: relayQuotaFailureMessages.balance }
    case 'CHAT_ALLOWANCE_LIMIT': return { kind: 'keyLimit', message: relayQuotaFailureMessages.keyLimit }
    case 'TOOL_NOT_CONFIGURED': return { kind: 'keyInvalid', message: relayQuotaFailureMessages.keyInvalid }
    case 'SUBSCRIPTION_LIMIT':
      return { kind: 'subscription', message: describeChatQuota(code, extractRelayErrorDetail(payload)).customerMessage }
    case 'MODEL_TEMPORARILY_UNAVAILABLE':
      return { kind: 'unavailable', message: describeChatQuota(code, '').customerMessage }
    default: return null
  }
}
