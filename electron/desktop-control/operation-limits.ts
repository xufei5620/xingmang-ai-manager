/**
 * 看着它，也别让它没完没了：每一步都是一次对话请求，要用掉额度。到了就停下来问一声，
 * 客户点“继续”再给同样多。
 */
export const operationLimits = {
  /** 连着做这么久、这么多步，停下来问。 */
  runMs: 30 * 60_000,
  actions: 200,
  /** 看图比读控件贵，单独数。 */
  pictures: 60,
  /** 连着这么多次没做成，不再试。 */
  failures: 3,
  /** 请求允许、提交前确认，过了就当不同意（docs/1.0/06 第 5.2 节）。 */
  answerMs: 10 * 60_000,
  /** 暂停这么久没人点继续就结束。 */
  pausedMs: 10 * 60_000,
  /** 问的那句话出来以后这么久之内点的不算：客户本来想点的是原来在那里的按钮。 */
  settleMs: 400,
} as const

/** 从开始，或者从客户上一次点“继续”算起。 */
export interface OperationUsage {
  readonly runningMs: number
  readonly actions: number
  readonly pictures: number
  readonly failuresInRow: number
}

export type OperationBudget = 'go' | 'ask-customer' | 'give-up'

export function evaluateOperationBudget(usage: OperationUsage): OperationBudget {
  if (usage.failuresInRow >= operationLimits.failures) return 'give-up'
  return usage.runningMs >= operationLimits.runMs || usage.actions >= operationLimits.actions || usage.pictures >= operationLimits.pictures ? 'ask-customer' : 'go'
}

/** 回答来得对不对：是不是现在问的这一句、有没有点得太快、有没有过期。 */
export function acceptsAnswer(
  asked: { readonly id: string, readonly shownAt: number }, answeredId: string, now: number,
  { settleMs, answerMs }: { readonly settleMs: number, readonly answerMs: number } = operationLimits,
): boolean {
  const waited = now - asked.shownAt
  return asked.id === answeredId && waited >= settleMs && waited < answerMs
}
