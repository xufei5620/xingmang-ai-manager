import type { AutomationAiOption, AutomationDomainService, AutomationOverview, AutomationRunView, AutomationTaskView } from '../../core/automation-contract'
import { isUnderway } from '../pages/automations/automation-state'
import type { AutomationActions, AutomationNeed } from '../pages/automations/types'

/** 界面稿里的“今天”。记录的时间都从它往回数，跟在哪一天打开无关。 */
export const sampleNow = new Date(2026, 11, 23, 19, 46)

function moment(day: number, hour: number, minute: number): string {
  return new Date(2026, 11, day, hour, minute).toISOString()
}

export const everythingAvailable: ReadonlySet<AutomationNeed> = new Set(['web', 'image', 'calendar', 'shop', 'payment'])

const aiOptions: ReadonlyArray<AutomationAiOption> = [
  { providerId: 'deepseek', displayName: 'DeepSeek', available: true, unavailableReason: null },
  { providerId: 'codex', displayName: 'Codex', available: true, unavailableReason: null },
  { providerId: 'claude', displayName: 'Claude Code', available: true, unavailableReason: null },
  { providerId: 'grok', displayName: 'Grok', available: false, unavailableReason: '未安装' },
]

const usualTask = {
  revision: 1, templateId: null, enabled: true, providerId: 'deepseek', folder: null, notifyOnCompletion: true, nextRunAt: null, attentionRunId: null,
} satisfies Partial<AutomationTaskView>

const tasks: ReadonlyArray<AutomationTaskView> = [
  { ...usualTask, taskId: 'order', title: '昨日订单检查', content: '检查昨天的订单，筛选待退款和未发货的订单。', schedule: { frequency: 'workdays', time: '08:30' } },
  { ...usualTask, taskId: 'sale', title: '每日销售报表', content: '将昨天的销售数据生成一页报表，并与前一天对比。', schedule: { frequency: 'daily', time: '09:00' } },
  { ...usualTask, taskId: 'photo', title: '备份照片', content: '将手机新照片备份到 E 盘。', schedule: { frequency: 'daily', time: '22:30' } },
  { ...usualTask, taskId: 'price', title: '竞品价格监测', content: '监测 8 家同行的价格，标记变动。', schedule: { frequency: 'weekly', weekday: 5, time: '18:00' }, enabled: false },
]

const usualRun = {
  trigger: 'schedule', status: 'completed', failureReason: null, pauseReason: null, skipReason: null, summary: '', scheduledFor: null, endedAt: null,
  folderName: null, requestCount: 1, resume: null, pendingRequestId: null, pendingChange: null, declineOnly: false,
  canRemember: false, costLabel: null,
} satisfies Partial<AutomationRunView>

const saleRun: AutomationRunView = { ...usualRun, runId: 'run-sale', taskId: 'sale', title: '每日销售报表', startedAt: moment(23, 9, 0), conversationId: 'sales', costLabel: '$0.31' }
const runs: ReadonlyArray<AutomationRunView> = [
  { ...usualRun, runId: 'run-wall', taskId: null, title: '每周壁纸', status: 'awaiting-confirmation', startedAt: moment(23, 19, 40), conversationId: 'wall', pendingRequestId: 'request-1' },
  saleRun,
  { ...usualRun, runId: 'run-order', taskId: 'order', title: '昨日订单检查', summary: '2 笔订单待退款', startedAt: moment(23, 8, 30), conversationId: 'orders', costLabel: '$0.12' },
  { ...usualRun, runId: 'run-night', taskId: null, title: '夜间测试', status: 'paused', pauseReason: 'ran-too-long', startedAt: moment(22, 3, 0), conversationId: 'night', resume: 'continue', costLabel: '$0.52' },
  { ...usualRun, runId: 'run-photo', taskId: 'photo', title: '备份照片', summary: '已备份 86 张', startedAt: moment(22, 22, 30), conversationId: 'photos', costLabel: '$0.04' },
  { ...usualRun, runId: 'run-price', taskId: 'price', title: '竞品价格监测', status: 'failed', failureReason: 'network', startedAt: moment(18, 18, 0), conversationId: 'prices', resume: 'continue', costLabel: '$0.21' },
]

export const sampleOverview: AutomationOverview = { tasks, runs, attentionCount: 2, aiOptions, launchAtLogin: true }

function waitingOverview(waiting: AutomationRunView, extra: ReadonlyArray<AutomationRunView>): AutomationOverview {
  return {
    ...sampleOverview,
    tasks: tasks.map((task) => task.taskId === 'sale' ? { ...task, attentionRunId: waiting.runId } : task),
    runs: runs.flatMap((run) => run.runId === 'run-sale' ? extra : [run]),
  }
}

const askedToday: AutomationRunView = { ...saleRun, status: 'awaiting-answer', costLabel: null, canRemember: true }
const askedYesterday: AutomationRunView = { ...askedToday, startedAt: moment(22, 9, 0) }
const skippedToday: AutomationRunView = {
  ...saleRun, runId: 'run-skipped', status: 'skipped', skipReason: 'awaiting-customer', scheduledFor: moment(23, 9, 0), conversationId: null, costLabel: null, requestCount: 0,
}

export const waitingAnswerOverview = waitingOverview(askedToday, [askedToday])

const skipped = waitingOverview(askedYesterday, [skippedToday])
export const skippedOverview: AutomationOverview = { ...skipped, runs: skipped.runs.flatMap((run) => run.runId === 'run-order' ? [run, askedYesterday] : [run]) }

/** 从左侧栏点进来看到的：开机启动没开，有一次在等着删除文件。 */
export const deletingOverview: AutomationOverview = {
  ...sampleOverview, launchAtLogin: false,
  runs: runs.map((run) => run.runId === 'run-wall' ? { ...run, pendingChange: { action: 'delete', fileName: '旧壁纸.png', fileCount: 1 }, declineOnly: true } : run),
}

export const emptyOverview: AutomationOverview = { ...sampleOverview, tasks: [], runs: [], attentionCount: 0 }

/** 只在内存里记着，点得动、撤得回，不会真的运行任何东西。 */
export function createSampleActions(read: () => AutomationOverview, write: (overview: AutomationOverview) => void): AutomationActions {
  let created = 0
  let removed: AutomationTaskView | undefined
  const trials = new Map<string, string>()
  function changeTasks(change: (current: ReadonlyArray<AutomationTaskView>) => ReadonlyArray<AutomationTaskView>) {
    write({ ...read(), tasks: change(read().tasks) })
  }
  function replaceTask(next: AutomationTaskView) {
    changeTasks((current) => current.map((task) => task.taskId === next.taskId ? next : task))
    return { ok: true, data: next } as const
  }
  function replaceRun(runId: string, change: Partial<AutomationRunView>) {
    const found = read().runs.find((run) => run.runId === runId) ?? { ...saleRun, runId }
    const next = { ...found, ...change }
    write({ ...read(), runs: read().runs.map((run) => run.runId === runId ? next : run) })
    return { ok: true, data: next } as const
  }
  const missing = { ok: false, error: { code: 'TASK_NOT_FOUND', customerMessage: '任务已删除', retryable: false } } as const
  function findTask(taskId: string) {
    return read().tasks.find((task) => task.taskId === taskId)
  }
  function toTask(draft: Parameters<AutomationDomainService['createTask']>[0]['draft'], taskId: string): AutomationTaskView {
    const { folderId, ...rest } = draft
    return { ...usualTask, ...rest, taskId, title: draft.title.trim() || draft.content.trim().slice(0, 8), folder: folderId === null ? null : { folderId, displayName: '店铺资料' } }
  }
  return {
    startOver: async () => {
      write(emptyOverview)
      return { ok: true, data: emptyOverview }
    },
    createTask: async ({ draft }) => {
      const task = toTask(draft, `new-${created += 1}`)
      changeTasks((current) => [...current, task])
      return { ok: true, data: task }
    },
    updateTask: async ({ taskId, draft }) => {
      const task = findTask(taskId)
      return task ? replaceTask({ ...toTask(draft, taskId), enabled: task.enabled, revision: task.revision + 1 }) : missing
    },
    setEnabled: async ({ taskId, enabled }) => {
      const task = findTask(taskId)
      return task ? replaceTask({ ...task, enabled }) : missing
    },
    removeTask: async ({ taskId }) => {
      removed = findTask(taskId)
      changeTasks((current) => current.filter((task) => task.taskId !== taskId))
      return { ok: true, data: null }
    },
    restoreTask: async () => {
      if (!removed) return missing
      const task = removed
      changeTasks((current) => [...current, task])
      return { ok: true, data: task }
    },
    // 跟主进程一样：同一个编号给回同一次，换了编号又还没结束的不收。
    tryTask: async ({ clientRequestId, taskId, draft }) => {
      const known = read().runs.find((run) => run.runId === trials.get(clientRequestId))
      if (known) return { ok: true, data: known }
      if (read().runs.some((run) => run.trigger === 'trial' && run.taskId === taskId && isUnderway(run))) {
        return { ok: false, error: { code: 'ALREADY_RUNNING', customerMessage: '上一次还没结束，请稍后再试。', retryable: true } }
      }
      const run: AutomationRunView = { ...usualRun, runId: `try-${created += 1}`, taskId, title: draft.title.trim() || draft.content.trim().slice(0, 8), trigger: 'trial', status: 'running', startedAt: sampleNow.toISOString(), conversationId: 'trial' }
      trials.set(clientRequestId, run.runId)
      write({ ...read(), runs: [run, ...read().runs] })
      return { ok: true, data: run }
    },
    continueRun: async ({ runId }) => replaceRun(runId, { status: 'running', pauseReason: null, resume: null, requestCount: (read().runs.find((run) => run.runId === runId)?.requestCount ?? 0) + 1 }),
    // 继续过的那一次停不下来，两种结果都点得到。
    stopRun: async ({ runId }) => replaceRun(runId, (read().runs.find((run) => run.runId === runId)?.requestCount ?? 0) > 1
      ? { status: 'unconfirmed', resume: null }
      : { status: 'stopped', resume: 'continue' }),
    declineRequest: async ({ runId }) => replaceRun(runId, { status: 'stopped', pendingRequestId: null, resume: 'continue' }),
    chooseFolder: async () => ({ ok: true, data: { folderId: 'shop', displayName: '店铺资料' } }),
    setLaunchAtLogin: async ({ enabled }) => {
      write({ ...read(), launchAtLogin: enabled })
      return { ok: true, data: null }
    },
  }
}
