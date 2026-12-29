import type { FirstRunPendingSendSnapshot } from '../../../core/first-run-contract'
import type { PendingAttachment, PendingMessageView, SendFailure } from './types'

/** 等着的时候又补了一句：并进同一条，装好以后只发一次，也只算一次钱。 */
export function mergePendingText(current: string, addition: string): string {
  const extra = addition.trim()
  if (!extra) return current
  return current.trim() ? `${current.trimEnd()}\n${extra}` : extra
}

/** 文件跟着话一起并进来，同一个文件不重复带。 */
export function mergePendingAttachments(current: ReadonlyArray<string>, additions: ReadonlyArray<string>): string[] {
  return [...new Set([...current, ...additions])]
}

export function readSendFailure(pending: Pick<FirstRunPendingSendSnapshot, 'phase' | 'failureCode' | 'actionHint'>): SendFailure | undefined {
  if (pending.phase !== 'dispatch-failed') return undefined
  if (pending.failureCode === 'DISPATCH_UNCONFIRMED') return 'unconfirmed'
  // 已明确的原因优先，不能被旧的充值提示盖成余额不足。
  if (pending.failureCode === 'CHAT_ALLOWANCE_LIMIT') return 'allowance'
  if (pending.failureCode === 'SUBSCRIPTION_LIMIT') return 'subscription'
  if (pending.failureCode === 'MODEL_TEMPORARILY_UNAVAILABLE') return 'model-temporary'
  if (pending.failureCode === 'TOOL_NOT_CONFIGURED') return 'configuration'
  if (pending.actionHint === 'topup' || pending.failureCode === 'INSUFFICIENT_BALANCE') return 'balance'
  if (pending.failureCode === 'MODEL_UNAVAILABLE') return 'model'
  if (pending.failureCode === 'PERMISSION_MODE_REQUIRED') return 'permission'
  if (pending.failureCode === 'SKILL_UNAVAILABLE' || pending.failureCode === 'SKILL_UNSUPPORTED') return 'skill'
  return pending.failureCode === 'NETWORK_ERROR' ? 'network' : 'service'
}

/** 已经发出去、撤回了、换了账号的，都不再显示成“待发送”。 */
export function readPendingMessage(pending: FirstRunPendingSendSnapshot, attachments: ReadonlyArray<PendingAttachment>): PendingMessageView | undefined {
  if (!pending.draft || pending.phase === 'none' || pending.phase === 'dispatched' || pending.phase === 'withdrawn' || pending.phase === 'discarded-on-account-change') return undefined
  const failure = readSendFailure(pending)
  const wanted = new Set(pending.draft.attachmentIds)
  return {
    text: pending.draft.text,
    attachments: attachments.filter(({ id }) => wanted.has(id)),
    ...(pending.draft.skillIds.length > 0 ? { skillNames: pending.draft.skillIds } : {}),
    ...(failure ? { failure } : {}),
  }
}
