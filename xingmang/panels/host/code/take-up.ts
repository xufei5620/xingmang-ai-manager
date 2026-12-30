import type { ChatErrorCode } from '../../../core/chat-contract'
import { buildTurn, groupTurns } from '../../pages/conversation/transcript'
import { describeStop, resumeAction, type NoticeActionId, type StopCause } from '../../pages/conversation/stop-notice'
import type { OpenConversation } from '../chat/chat-session'

export type TakeUp =
  /** 做过事的，说一句「继续」。 */
  | { readonly kind: 'continue' }
  /** 什么都没做的，把客户那句话再发一次。 */
  | { readonly kind: 'retry'; readonly turnId: string }
  /** 根本没发出去的那一句，用原来的编号再发。 */
  | { readonly kind: 'resend' }
  /** 该重来一次，可是客户原来的话已经给不出来了。 */
  | { readonly kind: 'retype' }
  /** 要先充值、装工具，说不准发没发出去，或者再发可能再扣一次钱：打开给客户看，由对话里的那张卡片说。 */
  | { readonly kind: 'look' }

function offers(cause: Omit<StopCause, 'providerName'>, action: NoticeActionId): boolean {
  return describeStop({ ...cause, providerName: '' }).actions.some(({ id }) => id === action)
}

// 对话里的兜底卡片也有按钮，但从列表点进来还没看过提示，不能把未知错误当成可以再发。
const resumableErrors: ReadonlySet<ChatErrorCode> = new Set([
  'NETWORK_ERROR', 'APP_RESTARTED', 'TOOL_EXITED', 'PROVIDER_UNAVAILABLE', 'PROVIDER_RESPONSE_FAILED',
  'INSUFFICIENT_BALANCE',
])

// 额度、订阅、分组和模型的下一步得由客户看过原因再选，卡片上有按钮也不能从列表代点。
export function canResendBlocked({ code, customerMessage }: { code: ChatErrorCode; customerMessage?: string }): boolean {
  return resumableErrors.has(code) && offers({ code, customerMessage, hasProgress: false }, 'retry')
}

/** 列表记的进度只能用来提示重新输入。是否能接着做，要看刚读回来的最后一轮。 */
export function decideTakeUp({ detail, outgoing, rechargedBalanceLabel }: Pick<OpenConversation, 'detail' | 'outgoing' | 'rechargedBalanceLabel'>, hasProgress?: boolean): TakeUp {
  if (!detail || detail.activeTurnId !== null || (detail.runState !== 'idle' && detail.runState !== 'failed')) return { kind: 'look' }
  if (outgoing) {
    const { status } = outgoing
    if (status.kind === 'unsent') return { kind: 'resend' }
    return status.kind === 'blocked' && canResendBlocked(status) ? { kind: 'resend' } : { kind: 'look' }
  }
  const last = groupTurns(detail.messages).at(-1)
  const { stop, user } = buildTurn(last ?? { turnId: '', messages: [] }, { active: false, lastStop: detail })
  if (!stop) return { kind: !last && hasProgress === false && !detail.lastStopRequestSent ? 'retype' : 'look' }
  // 本轮整段缺失时，列表里的进度和上一轮的回答都不能证明可以接着做。
  if (stop.historyMissing) return { kind: 'look' }
  if (stop.code ? !resumableErrors.has(stop.code) : !stop.reason) return { kind: 'look' }
  const recharged = rechargedBalanceLabel !== undefined && (stop.code === 'INSUFFICIENT_BALANCE' || stop.reason === 'insufficient-balance')
  const action = resumeAction(stop.hasProgress)
  if (!stop.byCustomer && !recharged && !offers(stop, action)) return { kind: 'look' }
  const requestSent = stop.requestSent || detail.lastStopRequestSent
  if (action === 'continue') {
    if (!last) return { kind: 'look' }
    // 工具只记下问题时也会补一条空回复，继承整轮防重发的标记。只有缺少整轮记录的
    // 旧版失败消息，才单独采信它自己明确记下的进度。
    const worked = last.messages.some(message => {
      if (message.activity) return true
      if (message.role !== 'assistant' && message.role !== 'reasoning') return false
      if (message.content.trim()) return true
      return user && message.failure && message.hasProgress && detail.lastStopHasProgress === undefined
    })
    // 直接点停止时，批准过的步骤可能没写进记录。发出后尚未确认的不能走这里。
    const stoppedByCustomer = user && stop.reason === 'user-stopped' && !requestSent
    return { kind: worked || stoppedByCustomer ? 'continue' : 'look' }
  }
  // 请求已经发出去的，再发一次可能再扣一次钱。那句话写在对话里的卡片上，由客户看过再点。
  if (requestSent) return { kind: 'look' }
  return user ? { kind: 'retry', turnId: user.turnId } : { kind: 'retype' }
}
