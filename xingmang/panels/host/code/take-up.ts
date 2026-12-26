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

/**
 * 断掉的那段对话怎么接着做。跟对话页给哪个按钮用同一套算法，两处说的不会不一样。
 * hasProgress 是列表里记着的那一份：重新打开软件以后对话里的内容没有了，只能靠它。
 */
export function decideTakeUp({ detail, outgoing, rechargedBalanceLabel }: Pick<OpenConversation, 'detail' | 'outgoing' | 'rechargedBalanceLabel'>, hasProgress?: boolean): TakeUp {
  if (!detail || detail.activeTurnId !== null || (detail.runState !== 'idle' && detail.runState !== 'failed')) return { kind: 'look' }
  if (outgoing) {
    const { status } = outgoing
    if (status.kind === 'unsent') return { kind: 'resend' }
    return status.kind === 'blocked' && offers({ code: status.code, hasProgress: false }, 'retry') ? { kind: 'resend' } : { kind: 'look' }
  }
  const last = groupTurns(detail.messages).at(-1)
  const { stop } = buildTurn(last ?? { turnId: '', messages: [] }, { active: false, lastStop: detail })
  if (!stop) {
    if (last) return { kind: 'look' }
    // 没记着做没做过事的，说不准，当作做过。
    return { kind: hasProgress === false ? 'retype' : 'continue' }
  }
  const recharged = rechargedBalanceLabel !== undefined && (stop.code === 'INSUFFICIENT_BALANCE' || stop.reason === 'insufficient-balance')
  const action = resumeAction(stop.hasProgress)
  if (!stop.byCustomer && !recharged && !offers(stop, action)) return { kind: 'look' }
  if (action === 'continue') return { kind: 'continue' }
  // 请求已经发出去的，再发一次可能再扣一次钱。那句话写在对话里的卡片上，由客户看过再点。
  if (stop.requestSent) return { kind: 'look' }
  return last?.messages.some(({ role }) => role === 'user') ? { kind: 'retry', turnId: last.turnId } : { kind: 'retype' }
}
