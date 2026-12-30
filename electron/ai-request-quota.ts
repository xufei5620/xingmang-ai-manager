import {
  chatGroupUnavailableMessage, classifyChatQuotaError, classifyChatRequestFailure, describeChatQuota,
  NATIVE_CHAT_CUSTOMER_MESSAGES, pointsUpstream,
} from './native-chat/types'
import { extractRelayErrorDetail, modelProbeFailurePrefix, relayQuotaFailureMessages, type RelayQuotaFailure } from './relay-quota-failure'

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

type Backend = 'new-api' | 'sub2api'
interface ModelProbeFailure {
  readonly kind: AiRequestQuota | 'group' | 'empty'
  readonly message: string
  readonly stopped?: boolean
}

const unavailable: ModelProbeFailure = { kind: 'unavailable', message: NATIVE_CHAT_CUSTOMER_MESSAGES.MODEL_TEMPORARILY_UNAVAILABLE }
const groupUnavailable: ModelProbeFailure = { kind: 'group', message: chatGroupUnavailableMessage }
const invalidKey: ModelProbeFailure = { kind: 'keyInvalid', message: relayQuotaFailureMessages.keyInvalid }
const modelProbeFailures = new WeakMap<Error, { backend: Backend; failure: ModelProbeFailure | null }>()

// Only an explicit credential refusal can trigger the account-list check
// before replacement. "API key has an invalid IP restriction" does not qualify.
function explicitKeyRefusal(text: string): ModelProbeFailure | null {
  if (/(?:api[ _]?key|token|密钥|令牌)(?:[ _]+(?:is |has been )?disabled\b|(?:已被?|被)?(?:停用|禁用|状态不可用))/i.test(text)) {
    return { ...invalidKey, stopped: true }
  }
  if (/disabled|停用|禁用|状态不可用/i.test(text)) return unavailable
  if (/(?:密钥|令牌)(?:已被?|被)?(?:无效|失效|过期|撤销|不存在)|(?:无效|失效|过期)的?(?:密钥|令牌)/.test(text)
    || /(?:api[ _]?key|token)(?: is| has been)?[ _](?:invalid|expired|revoked)\b|(?:invalid|expired|revoked)[ _](?:api[ _]?key|token)\b/i.test(text)) {
    return invalidKey
  }
  return null
}

function classifyModelProbeFailure(status: number, payload: unknown, backend: Backend, detail = ''): ModelProbeFailure | null {
  const text = detail || extractRelayErrorDetail(payload)
  // A group name can itself contain a phrase like "invalid api key".
  if (status === 403 && classifyChatRequestFailure(status, text)?.code === 'MODEL_UNAVAILABLE') return groupUnavailable
  const quota = resolveAiRequestQuota(status, payload, backend, detail)
  if (quota?.kind === 'keyLimit' || quota?.kind === 'subscription') {
    // The period or prepayment reason can live only in the code/type. Preserve
    // its fixed wording here, while the full response is still available.
    const code = quota.kind === 'keyLimit' ? 'CHAT_ALLOWANCE_LIMIT' : 'SUBSCRIPTION_LIMIT'
    const { customerMessage } = describeChatQuota(code, text)
    return customerMessage === NATIVE_CHAT_CUSTOMER_MESSAGES[code] ? quota : { kind: quota.kind, message: customerMessage }
  }
  if (status !== 401 && status !== 403) return quota?.kind === 'keyInvalid' ? unavailable : quota
  if (quota && quota.kind !== 'keyInvalid') return quota
  if (pointsUpstream(text, payload)) return unavailable
  return explicitKeyRefusal(text) ?? quota
}

// The config UI still needs the bounded probe message. Keep only the safe,
// site-bound decision alongside the original error, never the response body.
export function noteModelProbeFailure(error: Error, status: number, payload: unknown, backend: Backend): Error {
  const failure = classifyModelProbeFailure(status, payload, backend)
  modelProbeFailures.set(error, { backend, failure })
  return error
}

export function carryModelProbeFailure(source: unknown, target: Error): Error {
  const noted = source instanceof Error && modelProbeFailures.get(source)
  if (noted) modelProbeFailures.set(target, noted)
  return target
}

export function modelProbeFailure(error: unknown, backend?: Backend, source?: 'model-service'): ModelProbeFailure | null {
  const noted = error instanceof Error && modelProbeFailures.get(error)
  if (noted) return noted.backend === backend ? noted.failure : unavailable
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  if (message.startsWith('当前账号不可使用分组') || message === chatGroupUnavailableMessage) return groupUnavailable
  if (message === '当前 API Key 没有返回可用模型') return { kind: 'empty', message: NATIVE_CHAT_CUSTOMER_MESSAGES.MODEL_UNAVAILABLE }
  const wrapped = message.startsWith(modelProbeFailurePrefix)
  if (!wrapped && source !== 'model-service') return null
  const probe = wrapped ? /^\s*(\d{3})(?!\d)/.exec(message.slice(modelProbeFailurePrefix.length)) : /^(?:服务)?返回\s*(\d{3})(?!\d)/.exec(message)
  // A wrapped or legacy error has lost the envelope. Text alone cannot confirm a wallet refusal.
  if (probe) return classifyModelProbeFailure(Number(probe[1]), undefined, backend ?? 'new-api', message)
  if (!wrapped && !pointsUpstream(message, undefined) && !/\d|分组|group\b/i.test(message)) return explicitKeyRefusal(message)
  return null
}
