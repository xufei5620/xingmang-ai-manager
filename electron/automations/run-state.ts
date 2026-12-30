import { randomUUID } from 'node:crypto'
import { localSlot, nextRunAt } from './schedule'
import type { AutomationConversationEvent } from './conversation-port'
import type { AutomationState, StoredRun, StoredTask } from './store'
import { CHAT_MODEL_UNAVAILABLE_MESSAGE } from '../ui-bridge/core/chat-contract'
import {
  AUTOMATION_LIMITS,
  type AutomationFailureReason, type AutomationRunView, type AutomationSkipReason, type AutomationTaskView,
} from '../ui-bridge/core/automation-contract'

/** 连着几次没做成就停下等客户。 */
export const MAX_CONSECUTIVE_FAILURES = 3
/** 做过事以后接着做时发的话。对话里前面的内容都在，不用重说一遍。 */
export const CONTINUE_TEXT = '继续'

/** 正在占着 AI，或者马上要占。 */
export function isBusy(run: StoredRun): boolean {
  return run.status === 'queued' || run.status === 'sending' || run.status === 'running'
}

export function isAwaiting(run: StoredRun): boolean {
  return run.status === 'awaiting-answer' || run.status === 'awaiting-confirmation'
}

export function isActive(run: StoredRun): boolean {
  return isBusy(run) || isAwaiting(run)
}

export function replaceRun(state: AutomationState, runId: string, change: (run: StoredRun) => StoredRun): AutomationState {
  return { ...state, runs: state.runs.map((run) => (run.runId === runId ? change(run) : run)) }
}

export function replaceTask(state: AutomationState, taskId: string | null, change: (task: StoredTask) => StoredTask): AutomationState {
  return { ...state, tasks: state.tasks.map((task) => (task.taskId === taskId ? change(task) : task)) }
}

/** 到点了，但上一次还没了结。返回 null 就是可以开始。 */
export function resolveSkipReason(state: AutomationState, taskId: string): AutomationSkipReason | null {
  const own = state.runs.filter((run) => run.taskId === taskId)
  if (own.some(isBusy)) return 'still-running'
  if (own.some(isAwaiting)) return 'awaiting-customer'
  // 旧存档已在载入时补齐计划的暂停状态，不能再让某次执行的历史结果决定调度。
  return state.tasks.some((task) => task.taskId === taskId && task.pause) ? 'paused' : null
}

export function isPaused(run: StoredRun): boolean {
  return run.status === 'paused' || (run.status === 'unconfirmed' && run.pauseReason !== null)
}

export function pauseTask(state: AutomationState, run: StoredRun, reason: NonNullable<StoredTask['pause']>['reason']): AutomationState {
  if (run.trigger === 'trial' || !run.taskId) return state
  return replaceTask(state, run.taskId, (task) => task.pause ? task : { ...task, pause: { id: randomUUID(), reason, runId: run.runId } })
}

/** 旧版的暂停只记在那次执行上。撤销删除还可能只剩失败次数。 */
export function restoreTaskPauses(state: AutomationState): AutomationState {
  let next = state
  for (const task of state.tasks) {
    if (task.pause) continue
    const own = state.runs.filter((run) => run.taskId === task.taskId && run.trigger !== 'trial' && run.status !== 'skipped')
    const held = own.find((run) => isPaused(run) || run.status === 'awaiting-answer')
    if (held) {
      next = pauseTask(next, held, held.status === 'awaiting-answer' ? 'awaiting-answer' : held.pauseReason ?? 'failed-repeatedly')
    } else if (task.failures >= MAX_CONSECUTIVE_FAILURES && own.length) {
      next = pauseTask(next, own[0], 'failed-repeatedly')
      if (own[0].status === 'unconfirmed') {
        next = replaceRun(next, own[0].runId, (item) => ({ ...item, pauseReason: 'failed-repeatedly' }))
      }
    }
  }
  return next
}

/** 仅供「继续计划」。重试更早的记录也可能留下暂停标记，须一起撤销，否则重开时会被当成旧版暂停。 */
export function resumeTask(state: AutomationState, taskId: string, now: Date): AutomationState {
  const next = replaceTask(state, taskId, (task) => ({
    ...clearFailures(task), pause: undefined, after: localSlot(now), before: undefined,
  }))
  return {
    ...next,
    runs: next.runs.map((run) => {
      if (run.taskId !== taskId || run.trigger === 'trial' || !isPaused(run)) return run
      const status = run.status === 'paused' ? run.failureReason ? 'failed' : 'stopped' : run.status
      return { ...run, status, pauseReason: null }
    }),
  }
}

export function describeAutomationPause(run: Pick<StoredRun, 'trigger' | 'status' | 'pauseReason' | 'failureReason'>): string {
  if (run.trigger === 'trial' && run.pauseReason === 'ran-too-long') {
    return run.status === 'unconfirmed' ? '试运行满 1 小时，结果未确认' : '试运行满 1 小时，已停止'
  }
  if (run.status === 'unconfirmed') {
    if (run.pauseReason === 'failed-repeatedly') return '结果未确认，连续 3 次未完成，已暂停'
    if (run.pauseReason === 'ran-too-long') return '结果未确认，运行满 1 小时，已暂停'
    return '结果未确认，请查看'
  }
  if (run.pauseReason !== 'failed-repeatedly') return '已经运行 1 小时，先停下了'
  return run.failureReason === 'model-unavailable'
    ? `连续 3 次未完成，已暂停。${CHAT_MODEL_UNAVAILABLE_MESSAGE}`
    : '连着 3 次没做成，先停下了'
}

export function clearFailures(task: StoredTask): StoredTask {
  return { ...task, failures: 0, failureRunIds: undefined }
}

/** 客户手动再试，连续失败仍从这一次重新算。已经暂停的计划保留原来的编号和原因。 */
export function restartRun(state: AutomationState, run: StoredRun, change: (item: StoredRun) => StoredRun): AutomationState {
  const next = replaceRun(state, run.runId, change)
  return run.trigger === 'trial' ? next : replaceTask(next, run.taskId, clearFailures)
}

/** 一轮未确认时已经计过一次。晚到的停止只扣回这一次，完成则清掉截至这一轮的连续失败。 */
function correctFailures(state: AutomationState, run: StoredRun, completed: boolean): AutomationState {
  if (run.trigger === 'trial' || !run.taskId) return state
  if (run.status !== 'unconfirmed') return completed ? replaceTask(state, run.taskId, clearFailures) : state
  const task = state.tasks.find((item) => item.taskId === run.taskId)
  const ids = task?.failureRunIds ?? []
  const index = ids.indexOf(run.runId)
  if (!task || index < 0) return state
  const failureRunIds = completed ? ids.slice(index + 1) : ids.filter((id) => id !== run.runId)
  const failures = completed ? failureRunIds.length : Math.max(0, task.failures - 1)
  return replaceTask(state, task.taskId, (item) => ({ ...item, failures, failureRunIds }))
}

export function failRun(state: AutomationState, runId: string, failureReason: AutomationFailureReason, endedAt: string): AutomationState {
  const run = state.runs.find((item) => item.runId === runId)
  if (!run) return state
  const task = run.trigger === 'trial' ? undefined : state.tasks.find((item) => item.taskId === run.taskId)
  // 换了账号不是任务做不成，不算进连着没做成的次数。
  const count = task && failureReason !== 'account-switched' && run.status !== 'unconfirmed'
  const paused = failureReason !== 'account-switched' && (count ? task.failures + 1 >= MAX_CONSECUTIVE_FAILURES : isPaused(run))
  const next = count ? replaceTask(state, task.taskId, (item) => ({
    ...item, failures: item.failures + 1, failureRunIds: [...(item.failureRunIds ?? []), runId].slice(-MAX_CONSECUTIVE_FAILURES),
  })) : failureReason === 'account-switched' ? correctFailures(state, run, false) : state
  return replaceRun(paused ? pauseTask(next, run, 'failed-repeatedly') : next, runId, (item) => ({
    ...item,
    status: paused ? 'paused' : 'failed',
    failureReason,
    pauseReason: run.pauseReason ?? (paused ? 'failed-repeatedly' : null),
    settledRequestId: item.requestIds.at(-1),
    pendingUpdateFrom: undefined,
    pendingRequestId: null,
    endedAt,
  }))
}

/** 发出去以后不知道结果。算一次没做成，但不给「重试」，免得客户点一下又做一遍、又扣一次。 */
export function markUnconfirmed(state: AutomationState, runId: string, endedAt: string, sendUncertain = false): AutomationState {
  if (state.runs.some((run) => run.runId === runId && run.status === 'unconfirmed')) return state
  const failed = failRun(state, runId, 'other', endedAt)
  // 暂停的是以后的计划。本轮仍然只能查看，不能因第三次未完成就变成可以重试。
  return replaceRun(failed, runId, (run) => ({
    ...run, status: 'unconfirmed', failureReason: null, hasProgress: true, canRemember: false, settledRequestId: undefined,
    sendUncertain: sendUncertain ? true : run.sendUncertain,
  }))
}

/** 正常收到回答和退出过程中收到回答，用同一套摘要、保密和连续失败计数规则。 */
export function completeRun(
  state: AutomationState, run: StoredRun, text: string, costLabel: string | null, endedAt: string,
): AutomationState {
  return replaceRun(correctFailures(state, run, true), run.runId, (item) => ({
    ...item, status: 'completed', failureReason: null, pauseReason: null, sendUncertain: undefined, pendingUpdateFrom: undefined,
    summary: item.askedSecret ? '' : summarizeAnswer(text), hasProgress: true, pendingRequestId: null,
    costLabel: costLabel ?? item.costLabel, endedAt,
  }))
}

export type TurnReceipt = Extract<AutomationConversationEvent, { type: 'completed' | 'stopped' | 'failed' }>

/** 正常运行、点停止、退出和退出撤回共用同一处判定。确认过的结果不再改写。 */
export function settleTurn(
  state: AutomationState, run: StoredRun, receipt: TurnReceipt, endedAt: string,
  options: { reason?: 'app-restarted' | 'account-switched'; updateFrom?: string; sendUncertain?: boolean; stopRequested?: boolean } = {},
): AutomationState {
  if (!receipt.clientRequestId || receipt.clientRequestId !== run.requestIds.at(-1) || receipt.conversationId !== run.conversationId
    || run.status === 'queued' || (!isActive(run) && run.status !== 'unconfirmed')) return state
  if (receipt.type === 'completed') return completeRun(state, run, receipt.text, receipt.costLabel ?? null, endedAt)
  const sendUncertain = run.sendUncertain || options.sendUncertain
  if (receipt.stillOpen !== false || (receipt.type === 'stopped' && sendUncertain)) {
    return markUnconfirmed(state, run.runId, endedAt, sendUncertain)
  }
  // 只扣除本轮确认未计费的一次。客户在对话里接着聊时沿用已结算的编号，不能再扣一次。
  const unsettled = run.settledRequestId !== receipt.clientRequestId && (run.unbilledCount ?? 0) < run.sentCount
  const refused = receipt.type === 'failed' && receipt.reason === 'insufficient-balance' && !run.hasProgress
  const unbilled = unsettled && !sendUncertain && !receipt.hasProgress && (receipt.requestSent === false || refused)
    ? { unbilledCount: (run.unbilledCount ?? 0) + 1 } : {}
  if (receipt.type === 'failed') {
    const next = replaceRun(state, run.runId, (item) => ({
      ...item, ...unbilled, hasProgress: item.hasProgress || !!receipt.hasProgress, sendUncertain: sendUncertain ? true : undefined,
    }))
    return failRun(next, run.runId, receipt.reason, endedAt)
  }
  const pause = state.tasks.find((task) => task.taskId === run.taskId && task.pause?.runId === run.runId)?.pause
  return replaceRun(correctFailures(state, run, false), run.runId, (original) => {
    const item = { ...original, ...unbilled, settledRequestId: receipt.clientRequestId }
    // 计划的原因可能来自上一次尝试。手动继续后再停止，不是又超时或又有问题要答。
    if (run.pauseReason === 'ran-too-long') {
      return { ...item, status: 'paused', pauseReason: 'ran-too-long', hasProgress: true, pendingUpdateFrom: undefined, endedAt }
    }
    // 「停止本次」已收到关闭回执，结束的是这次提问。以后何时恢复计划仍由客户决定。
    if (!options.stopRequested && pause?.reason === 'awaiting-answer'
      && (run.status === 'awaiting-answer' || (run.status === 'unconfirmed' && options.reason))) {
      return { ...item, status: 'awaiting-answer', pendingRequestId: null, pendingUpdateFrom: undefined, endedAt: null }
    }
    if (options.reason && item.status !== 'unconfirmed') {
      return interruptRun(item, options.reason, endedAt, { confirmed: true, updateFrom: options.updateFrom })
    }
    return {
      ...item, status: 'stopped', failureReason: options.reason ?? null, pauseReason: null, pendingRequestId: null,
      ...(options.updateFrom ? { pendingUpdateFrom: options.updateFrom } : {}),
      hasProgress: item.hasProgress || !!receipt.hasProgress, endedAt,
    }
  })
}

export function interruptRun(
  run: StoredRun, reason: 'app-restarted' | 'account-switched', endedAt: string,
  stop?: { confirmed: boolean; updateFrom?: string },
): StoredRun {
  const stopped = {
    status: 'stopped' as const, failureReason: reason, endedAt, settledRequestId: run.requestIds.at(-1),
    ...(stop?.confirmed && stop.updateFrom ? { pendingUpdateFrom: stop.updateFrom } : {}),
  }
  switch (run.status) {
    case 'queued':
      return { ...run, ...stopped }
    case 'sending':
    case 'running':
      // 只有本轮已确认交出且收到关闭回执，调用方才传 confirmed。
      if (stop?.confirmed) return { ...run, ...stopped, hasProgress: true }
      return { ...run, status: 'unconfirmed', hasProgress: true, endedAt }
    case 'awaiting-confirmation':
    case 'awaiting-answer':
      // 上次重开后一直等客户另发答案的，没有正在等回应的工具。
      if (run.status === 'awaiting-answer' && run.pendingRequestId === null) return run
      // 读回的是上一次写成的记录，不能把缺少收尾结果当成已经停下。
      if (!stop?.confirmed) {
        return { ...run, status: 'unconfirmed', hasProgress: true, pendingRequestId: null, canRemember: false, endedAt }
      }
      // 回答可以另发一条，批准只能交给当时的工具进程。
      if (run.status === 'awaiting-answer') return { ...run, pendingRequestId: null, settledRequestId: stopped.settledRequestId }
      return { ...run, ...stopped, hasProgress: true, pendingRequestId: null }
    default:
      return run
  }
}

/** 撤回退出时还在原进程，安装失败后也会重开旧版。只在首次读回时判断，后续升级不改历史记录。 */
export function reopenRun(run: StoredRun, endedAt: string, currentVersion?: string): StoredRun {
  if (run.sentCount > 0 && (run.status === 'paused' || run.status === 'stopped' || run.status === 'failed'
    || (run.status === 'awaiting-answer' && run.pendingRequestId === null))
    && (!run.settledRequestId || run.settledRequestId !== run.requestIds.at(-1))) {
    // 旧版在收尾超时和第三次结果不明时也曾留下可继续的状态。不能据此认定已关闭。
    return {
      ...run, status: 'unconfirmed', failureReason: null, pendingRequestId: null, canRemember: false,
      hasProgress: true, pendingUpdateFrom: undefined, updateInterrupted: undefined, sendUncertain: true,
    }
  }
  // 旧记录只留下最后一次的原因。只有这一条请求且收到了它的回执，才能从余额不足推断整次都没扣费。
  if ((run.status === 'failed' || run.status === 'paused') && run.failureReason === 'insufficient-balance'
    && run.unbilledCount === undefined && run.sentCount === 1 && run.requestIds.length === 1 && !run.hasProgress && !run.sendUncertain) {
    return { ...run, unbilledCount: 1 }
  }
  if (run.status === 'stopped' && run.pendingUpdateFrom !== undefined) {
    return {
      ...run, pendingUpdateFrom: undefined,
      updateInterrupted: run.pendingUpdateFrom === currentVersion ? true : undefined,
    }
  }
  return interruptRun(run, 'app-restarted', endedAt)
}

/**
 * 用上一份恢复的，最后一次改动不见了，可能正是「领了这一次、已经发出去」那一笔。
 * 所以时间点一律从现在算起，不补跑；排着队的当作可能已经发过，不给重试。
 */
export function settleRestored(state: AutomationState, now: Date): AutomationState {
  const after = localSlot(now)
  return {
    tasks: state.tasks.map((task) => ({ ...task, after, before: undefined })),
    runs: state.runs.map((run) => (run.status === 'queued' ? { ...run, status: 'sending' } : run)),
  }
}

export function resolveResume(run: StoredRun): AutomationRunView['resume'] {
  if (run.sendUncertain) return null
  if (run.status !== 'failed' && run.status !== 'paused' && run.status !== 'stopped') return null
  return run.hasProgress && run.conversationId ? 'continue' : 'retry'
}

/** 回答的第一句，给执行记录那一行用。去掉列表、加粗这些记号，不留换行；只有标题时才用标题。 */
export function summarizeAnswer(text: string): string {
  let heading = ''
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(```|---|\|)/.test(line)) continue
    const plain = line.replace(/^\s*(?:#{1,6}|[-*+>]|\d+[.)])\s+/, '').replace(/\*\*|__|`/g, '').replace(/\p{Cc}/gu, '').trim()
    if (!plain) continue
    const sentence = Array.from(plain.split(/(?<=[。！？])/u)[0].replace(/。$/u, ''))
    const summary = sentence.length > 40 ? `${sentence.slice(0, 40).join('')}…` : sentence.join('')
    if (!/^\s*#/.test(line)) return summary
    heading ||= summary
  }
  return heading
}

export function toRunView(run: StoredRun): AutomationRunView {
  return {
    runId: run.runId,
    taskId: run.taskId,
    title: run.title,
    trigger: run.trigger,
    status: run.status === 'sending' ? 'running' : run.status,
    failureReason: run.failureReason,
    ...(run.status === 'stopped' && run.updateInterrupted ? { updateInterrupted: true as const } : {}),
    pauseReason: run.pauseReason,
    skipReason: run.skipReason,
    summary: run.summary,
    scheduledFor: run.scheduledFor,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    conversationId: run.conversationId,
    folderName: run.folderName,
    requestCount: run.sentCount,
    mayHaveCharged: run.sentCount > (run.unbilledCount ?? 0),
    resume: resolveResume(run),
    pendingRequestId: run.pendingRequestId,
    pendingChange: run.pendingRequestId === null ? null : run.pendingChange ?? null,
    declineOnly: run.pendingRequestId !== null && run.declineOnly === true,
    canRemember: run.canRemember,
    costLabel: run.costLabel,
  }
}

export function needsCustomer(run: StoredRun): boolean {
  // 试运行中的提问和确认仍要处理。超时只结束这一次，不能把历史记录挂成计划的暂停提醒。
  return isAwaiting(run) || (run.trigger !== 'trial' && isPaused(run))
}

export function toTaskView(task: StoredTask, state: AutomationState, now: Date): AutomationTaskView {
  return {
    taskId: task.taskId,
    revision: task.revision,
    templateId: task.templateId,
    title: task.title,
    content: task.content,
    schedule: task.schedule,
    enabled: task.enabled,
    providerId: task.providerId,
    folder: task.folder,
    notifyOnCompletion: task.notifyOnCompletion,
    nextRunAt: task.enabled && !task.pause ? nextRunAt(task.schedule, task.after, now) : null,
    attentionRunId: task.pause?.runId ?? state.runs.find((run) => run.taskId === task.taskId && needsCustomer(run))?.runId ?? null,
    ...(task.pause ? { pause: { id: task.pause.id, reason: task.pause.reason } } : {}),
  }
}

/** 「以后按此处理」存的那一句，单独占一行，撤销时原样去掉。 */
export function rememberedLine(text: string): string | null {
  const plain = text.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim()
  if (!plain || plain.length > AUTOMATION_LIMITS.rememberedLength) return null
  return `\n${plain}${/[。！？.!?]$/u.test(plain) ? '' : '。'}`
}
