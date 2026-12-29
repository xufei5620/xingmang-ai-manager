import { ChatKeyDisabledError, chatKeyDisabledMessage } from '../new-api-client'
import { modelProbeFailurePrefix } from '../relay-quota-failure'
import { classifyNetworkFailure, networkFailureCode, networkFailureMessages } from '../network-failure'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { ServiceFault } from './service-scope'
import { mapErrorToNativeChatError, NativeChatAdapterError, type NativeChatErrorCode, type NativeChatQuotaContext } from './types'

/** The model is still available. A fresh send can ask again without changing the draft. */
export class DeepSeekGroupChoiceRequired extends ServiceFault {
  constructor() {
    super({
      code: 'MODEL_TEMPORARILY_UNAVAILABLE', actionHint: 'choose-other-payment', retryable: false,
      customerMessage: '还没有确认这段对话的付款分组，消息没有发出。请重新发送并选择分组。',
    })
  }
}

export function runtimeError(code: NativeChatErrorCode): NativeChatAdapterError {
  const safe = mapErrorToNativeChatError({ code })
  return new NativeChatAdapterError(code, safe.customerMessage, {
    retryable: safe.retryable, actionHint: safe.actionHint,
  })
}

/**
 * Whether this computer has no network at all. A name that cannot be resolved or a refused
 * connection can just as well be the other side, and switching networks is over in a moment.
 */
function isOffline(error: unknown): boolean {
  if (classifyNetworkFailure(error) !== 'offline') return false
  const noted = error && typeof error === 'object' && 'failureCode' in error ? error.failureCode : undefined
  return (noted ?? networkFailureCode(error)) !== 'ERR_NETWORK_CHANGED'
}

// No raw backend message, cause, status payload, group name or storage warning
// may survive this boundary, even on an explicitly customerSafe error.
export function safeAccountError(error: unknown, quotaContext?: NativeChatQuotaContext): NativeChatAdapterError {
  if (error instanceof ChatKeyDisabledError) {
    return new NativeChatAdapterError('TOOL_NOT_CONFIGURED', chatKeyDisabledMessage, {
      customerMessage: chatKeyDisabledMessage, retryable: false, actionHint: 'configure-tool',
    })
  }
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  if (code === 'STALE' || code === 'BUSY' || /账号(?:刚刚|已)切换/.test(message)) return runtimeError('ACCOUNT_SWITCHED')
  if (code === 'SIGNED_OUT' || code === 'UNAUTHORIZED' || /请先登录|登录已失效|请重新登录/.test(message)) {
    return runtimeError('UNAUTHENTICATED')
  }
  if (isOffline(error)) {
    // Also the message of the error: whoever wraps it once more has to recognise it.
    return new NativeChatAdapterError('NETWORK_ERROR', networkFailureMessages.offline, {
      customerMessage: networkFailureMessages.offline, retryable: true, actionHint: 'retry',
    })
  }
  if (/当前账号不可使用分组/.test(message)) return runtimeError('TOOL_NOT_CONFIGURED')
  const start = message.indexOf(modelProbeFailurePrefix)
  const probe = start < 0 ? null : /^\s*(\d{3})(?!\d)/.exec(message.slice(start + modelProbeFailurePrefix.length))
  const normalized = mapErrorToNativeChatError(probe ? { statusCode: Number(probe[1]), message } : error,
    { fallbackCode: 'PROVIDER_UNAVAILABLE', quotaContext })
  if (normalized.code === 'CHAT_ALLOWANCE_LIMIT' || normalized.code === 'SUBSCRIPTION_LIMIT') {
    return new NativeChatAdapterError(normalized.code, normalized.customerMessage, normalized)
  }
  return runtimeError(normalized.code)
}

export function assertRuntimeLease(currentLease: () => UiAccountLease | null, lease: UiAccountLease): void {
  let current: UiAccountLease | null
  try {
    current = currentLease()
  } catch {
    throw runtimeError('ACCOUNT_SWITCHED')
  }
  if (!current) throw runtimeError('UNAUTHENTICATED')
  if ((lease.siteId !== 'xm' && lease.siteId !== 'api')
    || !Number.isSafeInteger(lease.userId) || lease.userId <= 0
    || !Number.isSafeInteger(lease.sessionRevision) || lease.sessionRevision < 0
    || current.siteId !== lease.siteId || current.userId !== lease.userId
    || current.sessionRevision !== lease.sessionRevision) {
    throw runtimeError('ACCOUNT_SWITCHED')
  }
}
