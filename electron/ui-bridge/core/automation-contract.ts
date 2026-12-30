// 不要改这里。这一份抄自 xingmang/core/automation-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiResult, UiUnsubscribe } from './common'

/**
 * 自动任务（M1-06）：到点由星芒主进程新开一条普通对话，把任务内容发过去。
 * 客户点「查看」「回答」进的就是那条对话，历史对话里也有。界面只拿编号和文件夹名字。
 */
export const AUTOMATION_LIMITS = {
  tasks: 50,
  titleLength: 40,
  contentLength: 4_000,
  rememberedLength: 80,
  runs: 300,
} as const

export type AutomationSchedule =
  | { readonly frequency: 'daily' | 'workdays'; readonly time: string }
  | { readonly frequency: 'weekly'; readonly weekday: 1 | 2 | 3 | 4 | 5 | 6 | 7; readonly time: string }
  | { readonly frequency: 'monthly'; readonly day: number; readonly time: string }

export type AutomationErrorCode =
  | 'UNAUTHENTICATED'
  | 'ACCOUNT_SWITCHED'
  | 'INVALID_INPUT'
  | 'TASK_NOT_FOUND'
  | 'RUN_NOT_FOUND'
  | 'LIMIT_REACHED'
  /** 编辑期间任务已经变了，例如在对话里写进了一句。 */
  | 'STALE_REVISION'
  | 'ALREADY_RUNNING'
  | 'NOT_RESUMABLE'
  | 'REQUEST_EXPIRED'
  | 'STORAGE_UNAVAILABLE'
  | 'STORAGE_FAILED'
  /** 任务文件坏了，留着的上一份也打不开。只有客户点「重新开始」才会好。 */
  | 'STORAGE_DAMAGED'
  /** 任务文件是更新版本的星芒写的，这一版读不了。文件没坏，更新以后照常用，不能给「重新开始」。 */
  | 'STORAGE_NEWER'
  | 'OPERATION_FAILED'

export interface AutomationFolder {
  readonly folderId: string
  readonly displayName: string
}

export interface AutomationAiOption {
  readonly providerId: string
  readonly displayName: string
  readonly available: boolean
  readonly unavailableReason: string | null
}

export type AutomationRunStatus =
  /** 已领号，还没发出去：前面的没跑完，或者 60 秒内次数满了。 */
  | 'queued'
  | 'running'
  | 'awaiting-answer'
  | 'awaiting-confirmation'
  | 'completed'
  | 'stopped'
  | 'failed'
  /** 停下等客户点「继续」，没点之前到点不再运行。原因见 pauseReason。 */
  | 'paused'
  /** 发出去了，不知道结果。不自动重发。 */
  | 'unconfirmed'
  | 'skipped'

export const AUTOMATION_QUOTA_FAILURE_MESSAGES = {
  'chat-allowance-limit': '对话密钥额度不足，任务未完成',
  'subscription-limit': '订阅额度暂不可用，任务未完成',
} as const

export type AutomationFailureReason =
  | 'network'
  | 'insufficient-balance'
  | keyof typeof AUTOMATION_QUOTA_FAILURE_MESSAGES
  | 'ai-unavailable'
  | 'model-unavailable'
  | 'ai-busy'
  | 'conversation-in-use'
  | 'tool-exited'
  | 'folder-unavailable'
  | 'app-restarted'
  | 'account-switched'
  | 'other'

export type AutomationPauseReason = 'ran-too-long' | 'failed-repeatedly'

export type AutomationSkipReason = 'still-running' | 'awaiting-customer' | 'paused'

/** 等客户批准的那一项要动哪些文件。 */
export interface AutomationPendingChange {
  /** 几种都有时是 several。 */
  readonly action: 'create' | 'modify' | 'delete' | 'move' | 'several'
  /** 头一个文件的名字，不带文件夹。 */
  readonly fileName: string
  readonly fileCount: number
}

export interface AutomationRunView {
  readonly runId: string
  /** 试运行还没创建的任务时为 null。 */
  readonly taskId: string | null
  readonly title: string
  readonly trigger: 'schedule' | 'catch-up' | 'trial'
  readonly status: AutomationRunStatus
  readonly failureReason: AutomationFailureReason | null
  /** 确认因安装更新而停下，回来时更新没装成。只用于「已停止」的提示，不授权重发。 */
  readonly updateInterrupted?: true
  readonly pauseReason: AutomationPauseReason | null
  readonly skipReason: AutomationSkipReason | null
  /** 完成后回答的第一句；没有就是空字符串。 */
  readonly summary: string
  readonly scheduledFor: string | null
  readonly startedAt: string
  readonly endedAt: string | null
  readonly conversationId: string | null
  /** 这一次用的文件夹。 */
  readonly folderName: string | null
  /** 交给工具的次数，包含工具接单后才被拒绝的请求。 */
  readonly requestCount: number
  /** 这次执行中至少一次可能已扣费。旧版未提供时按请求次数保守提醒。 */
  readonly mayHaveCharged?: boolean
  /** 停下之前做过事给「继续」，什么都没做过给「重试」，不能接着做为 null。 */
  readonly resume: 'continue' | 'retry' | null
  /** 等客户批准的那一项，「拒绝」时带回来。 */
  readonly pendingRequestId: string | null
  /** 要删除、移动的只写那几个，那是只能拒绝的原因。命令、认不准的都是 null。 */
  readonly pendingChange: AutomationPendingChange | null
  /** 等客户批准的那一项只能拒绝：要删除、移动文件，或者看不全它要做什么。 */
  readonly declineOnly: boolean
  /** 对话里的回答能不能写进任务内容。保密内容和批准不能。 */
  readonly canRemember: boolean
  readonly costLabel: string | null
}

export interface AutomationTaskView {
  readonly taskId: string
  readonly revision: number
  /** 从哪条推荐任务来的，用来配图；自己写的为 null。 */
  readonly templateId: string | null
  readonly title: string
  readonly content: string
  readonly schedule: AutomationSchedule
  readonly enabled: boolean
  readonly providerId: string
  /** null 用默认文件夹。 */
  readonly folder: AutomationFolder | null
  /** 已选的编号不在本账号的文件夹清单里，须由客户重新选。 */
  readonly folderUnavailable?: boolean
  readonly notifyOnCompletion: boolean
  readonly nextRunAt: string | null
  /** 停下来等客户的那一次，卡片上的「待回答」点进去就是它。 */
  readonly attentionRunId: string | null
  /** 只恢复以后的计划时用。和继续某次执行分开，即使那一次后来有了结果也保留。 */
  readonly pause?: { readonly id: string; readonly reason: AutomationPauseReason | 'awaiting-answer' }
}

export interface AutomationOverview {
  readonly tasks: readonly AutomationTaskView[]
  /** 最近的在前。 */
  readonly runs: readonly AutomationRunView[]
  /** 左侧栏的数字：待回答、待确认、已暂停。 */
  readonly attentionCount: number
  readonly aiOptions: readonly AutomationAiOption[]
  /** 开机时启动没开，重启电脑后要打开星芒才会运行。读不到为 null，界面不显示那一行。 */
  readonly launchAtLogin: boolean | null
  /** 任务文件坏了，看到的是再上一次保存的，请客户核对。没坏就没有这一项。 */
  readonly restored?: boolean
}

export interface AutomationTaskDraft {
  readonly templateId: string | null
  /** 可以留空，由主进程取任务内容的开头。 */
  readonly title: string
  readonly content: string
  readonly schedule: AutomationSchedule
  readonly providerId: string
  readonly folderId: string | null
  readonly notifyOnCompletion: boolean
}

export type AutomationDomainEvent = {
  readonly type: 'overview-changed'
  /** 是哪一次登录的，换了账号以后晚到的丢掉。 */
  readonly sessionRevision: number
  readonly overview: AutomationOverview
}

type Reply<TData> = Promise<UiResult<TData, AutomationErrorCode>>

export interface AutomationDomainService {
  getOverview(): Reply<AutomationOverview>
  /** 客户看过说明、自己点了「重新开始」才叫：把打不开的旧文件挪到一边，从空的开始。又打得开了就照常用，什么都不动。 */
  startOver(): Reply<AutomationOverview>
  createTask(input: { readonly draft: AutomationTaskDraft }): Reply<AutomationTaskView>
  updateTask(input: { readonly taskId: string; readonly revision: number; readonly draft: AutomationTaskDraft }): Reply<AutomationTaskView>
  /** 停用后不再发起新请求，已发出的这次照常完成。要停止本次用 stopRun。 */
  setEnabled(input: { readonly taskId: string; readonly enabled: boolean; readonly resumePauseId?: string }): Reply<AutomationTaskView>
  removeTask(input: { readonly taskId: string }): Reply<null>
  /** 撤销刚才的删除。 */
  restoreTask(input: { readonly taskId: string }): Reply<AutomationTaskView>
  /** 按眼前填的内容马上跑一次，不保存任务。同一个 clientRequestId 只跑一次。 */
  tryTask(input: { readonly clientRequestId: string; readonly taskId: string | null; readonly draft: AutomationTaskDraft }): Reply<AutomationRunView>
  /** 客户点「继续」「重试」，是一次新的请求，会再计费。 */
  continueRun(input: { readonly clientRequestId: string; readonly runId: string }): Reply<AutomationRunView>
  stopRun(input: { readonly runId: string }): Reply<AutomationRunView>
  /** 只能拒绝。允许要进对话，看过内容再点。 */
  declineRequest(input: { readonly runId: string; readonly requestId: string }): Reply<AutomationRunView>
  /** 「以后按此处理」：把客户看过的那句话加到任务内容末尾。 */
  rememberAnswer(input: { readonly runId: string; readonly text: string }): Reply<AutomationTaskView>
  /** 撤销刚写进去的那一句。 */
  forgetAnswer(input: { readonly runId: string; readonly text: string }): Reply<AutomationTaskView>
  /** 由主进程弹系统的选择框；取消为 null。 */
  chooseFolder(): Reply<AutomationFolder | null>
  setLaunchAtLogin(input: { readonly enabled: boolean }): Reply<null>
  subscribe(listener: (event: AutomationDomainEvent) => void): UiUnsubscribe
}
