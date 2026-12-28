import { localSlot, nextRunAt } from './schedule'
import type { AutomationState, StoredRun, StoredTask } from './store'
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
  return own.some((run) => run.status === 'paused') ? 'paused' : null
}

export function failRun(state: AutomationState, runId: string, failureReason: AutomationFailureReason, endedAt: string): AutomationState {
  const run = state.runs.find((item) => item.runId === runId)
  if (!run) return state
  const task = run.trigger === 'trial' ? undefined : state.tasks.find((item) => item.taskId === run.taskId)
  // 换了账号不是任务做不成，不算进连着没做成的次数。
  const failures = task ? task.failures + (failureReason === 'account-switched' ? 0 : 1) : 0
  const paused = failureReason !== 'account-switched' && failures >= MAX_CONSECUTIVE_FAILURES
  return replaceTask(replaceRun(state, runId, (item) => ({
    ...item,
    status: paused ? 'paused' : 'failed',
    failureReason,
    pauseReason: paused ? 'failed-repeatedly' : null,
    pendingRequestId: null,
    endedAt,
  })), task?.taskId ?? null, (item) => ({ ...item, failures }))
}

/** 发出去以后不知道结果。算一次没做成，但不给「重试」，免得客户点一下又做一遍、又扣一次。 */
export function markUnconfirmed(state: AutomationState, runId: string, endedAt: string): AutomationState {
  const failed = failRun(state, runId, 'other', endedAt)
  return replaceRun(failed, runId, (run) => (run.status === 'paused'
    ? { ...run, hasProgress: true }
    : { ...run, status: 'unconfirmed', failureReason: null, hasProgress: true }))
}

/** 正常收到回答和退出过程中收到回答，用同一套摘要、保密和连续失败计数规则。 */
export function completeRun(
  state: AutomationState, run: StoredRun, text: string, costLabel: string | null, endedAt: string,
): AutomationState {
  return replaceTask(replaceRun(state, run.runId, (item) => ({
    ...item, status: 'completed', summary: item.askedSecret ? '' : summarizeAnswer(text), hasProgress: true, pendingRequestId: null,
    costLabel: costLabel ?? item.costLabel, endedAt,
  })), run.trigger === 'trial' ? null : run.taskId, (task) => ({ ...task, failures: 0 }))
}

export function interruptRun(
  run: StoredRun, reason: 'app-restarted' | 'account-switched', endedAt: string,
  stop?: { confirmed: boolean; updateFrom?: string },
): StoredRun {
  const stopped = {
    status: 'stopped' as const, failureReason: reason, endedAt,
    ...(stop?.confirmed && stop.updateFrom ? { pendingUpdateFrom: stop.updateFrom } : {}),
  }
  switch (run.status) {
    case 'queued':
      return { ...run, ...stopped }
    case 'sending':
    case 'running':
      // 发送还没回音时，即使工具关了也不知道这一单有没有交出去。
      if (run.status === 'running' && stop?.confirmed) return { ...run, ...stopped, hasProgress: true }
      return { ...run, status: 'unconfirmed', hasProgress: true, endedAt }
    case 'awaiting-confirmation':
    case 'awaiting-answer':
      // 上次重开后一直等客户另发答案的，没有正在等回应的工具。
      if (run.status === 'awaiting-answer' && run.pendingRequestId === null) return run
      // 读回的是上一次写成的记录，不能把缺少收尾结果当成已经停下。
      if (reason === 'app-restarted' && !stop?.confirmed) {
        return { ...run, status: 'unconfirmed', hasProgress: true, pendingRequestId: null, canRemember: false, endedAt }
      }
      // 回答可以另发一条，批准只能交给当时的工具进程。
      if (run.status === 'awaiting-answer') return { ...run, pendingRequestId: null }
      return { ...run, ...stopped, hasProgress: true, pendingRequestId: null }
    default:
      return run
  }
}

/** 撤回退出时还在原进程，安装失败后也会重开旧版。只在首次读回时判断，后续升级不改历史记录。 */
export function reopenRun(run: StoredRun, endedAt: string, currentVersion?: string): StoredRun {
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
    resume: resolveResume(run),
    pendingRequestId: run.pendingRequestId,
    pendingChange: run.pendingRequestId === null ? null : run.pendingChange ?? null,
    declineOnly: run.pendingRequestId !== null && run.declineOnly === true,
    canRemember: run.canRemember,
    costLabel: run.costLabel,
  }
}

export function needsCustomer(run: StoredRun): boolean {
  return isAwaiting(run) || run.status === 'paused'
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
    nextRunAt: task.enabled ? nextRunAt(task.schedule, task.after, now) : null,
    attentionRunId: state.runs.find((run) => run.taskId === task.taskId && needsCustomer(run))?.runId ?? null,
  }
}

/** 「以后按此处理」存的那一句，单独占一行，撤销时原样去掉。 */
export function rememberedLine(text: string): string | null {
  const plain = text.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim()
  if (!plain || plain.length > AUTOMATION_LIMITS.rememberedLength) return null
  return `\n${plain}${/[。！？.!?]$/u.test(plain) ? '' : '。'}`
}
