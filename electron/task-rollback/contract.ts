/**
 * 与 xingmang/core/task-rollback-contract.ts 逐字相同，只有开头这几个公用类型不同：
 * tsconfig.electron.json 的 rootDir 是 electron，主进程不能跨过去导入 xingmang/core。
 * 要改先改那一份，再抄过来；contract.test.ts 会核对。
 */
import type { UiDomainError, UiResult, UiUnsubscribe } from '../native-chat/types'

export type { UiDomainError, UiResult }

export type UiSiteId = 'xm' | 'api'

export interface UiAccountLease {
  readonly siteId: UiSiteId
  readonly userId: number
  readonly sessionRevision: number
}

/**
 * 一键退回与换 AI 检查域的硬上限配置（依据 M1-23 定案）：
 * 单文件 200 MB、全部副本总容量 5 GB、按最旧顺序清理保留 30 天（进行中任务不清）。
 */
export const TASK_ROLLBACK_LIMITS = {
  maxSingleFileBytes: 200 * 1024 * 1024,
  maxTotalBackupBytes: 5 * 1024 * 1024 * 1024,
  retentionDays: 30,
} as const

/** 任务对文件夹内文件产生的四种操作类型。 */
export const TASK_FILE_OPERATIONS = ['created', 'modified', 'moved', 'deleted'] as const

export type TaskFileOperation = (typeof TASK_FILE_OPERATIONS)[number]

/** 文件改动来源：受控文件工具、AI 自带改文件工具，或任务前后扫描到的命令diff。 */
export type TaskFileChangeSource = 'managed-file-tool' | 'ai-native-tool' | 'command-diff-scan'

/** 退回或撤销退回时的可用操作范围。 */
export type TaskRollbackScope = 'whole-task' | 'single-file' | 'retry-failed'

/** 单文件退回或撤销退回未能成功时的显式原因分类。 */
export const TASK_ROLLBACK_FAILURE_REASONS = [
  'file-in-use',
  'permission-denied',
  'insufficient-space',
  'other',
] as const

export type TaskRollbackFailureReason = (typeof TASK_ROLLBACK_FAILURE_REASONS)[number]

/** 整次退回或撤销退回的最终完成情况分类。 */
export const TASK_ROLLBACK_EXECUTION_OUTCOMES = [
  'all-succeeded',
  'partial-succeeded',
  'all-failed',
] as const

export type TaskRollbackExecutionOutcome = (typeof TASK_ROLLBACK_EXECUTION_OUTCOMES)[number]

/** 单个没做成的文件明细与重试能力说明。 */
export interface TaskRollbackFailedFile {
  readonly fileChangeId: string
  readonly displayName: string
  readonly relativeLocation: string
  readonly reasonCode: TaskRollbackFailureReason
  readonly reasonMessage: string
  readonly retryable: boolean
}

/** 无法退回的显式原因分类。 */
export const TASK_ROLLBACK_BLOCK_REASONS = [
  'ran-by-command',
  'outside-folder',
  'external-action-sent',
  'oversized-without-backup',
  'backup-missing-or-expired',
  'task-still-running',
  'already-rolled-back',
  'unsupported-delete-restore',
] as const

export type TaskRollbackBlockReason = (typeof TASK_ROLLBACK_BLOCK_REASONS)[number]

export const TASK_ROLLBACK_COMMAND_UNTRACKED_NOTICE = '这几处由命令改动，退不回来' as const
export const TASK_ROLLBACK_OVERSIZED_NOTICE = '这个文件太大，改了退不回来' as const

export type TaskRollbackErrorCode =
  | 'UNAUTHENTICATED'
  | 'INVALID_INPUT'
  | 'ACCOUNT_SWITCHED'
  | 'TASK_NOT_FOUND'
  | 'FILE_CHANGE_NOT_FOUND'
  | 'TASK_STILL_RUNNING'
  | 'PREVIEW_INVALID_OR_EXPIRED'
  | 'FILE_NOT_ROLLBACKABLE'
  | 'NOTHING_TO_ROLLBACK'
  | 'CUSTOMER_FILE_CHOICE_REQUIRED'
  | 'CASCADE_CONFIRMATION_REQUIRED'
  | 'RECYCLE_BIN_CONFIRMATION_REQUIRED'
  | 'ROLLBACK_RECORD_NOT_FOUND'
  | 'ROLLBACK_CANNOT_BE_UNDONE'
  | 'ROLLBACK_ALREADY_UNDONE'
  | 'CANDIDATE_INVALID_OR_EXPIRED'
  | 'REVIEWER_UNAVAILABLE'
  | 'REVIEW_NOT_FOUND'
  | 'REVIEW_NOT_STOPPABLE'

/** 同一个文件在本任务完成之后又被另一个 AI 任务改动过的记录。 */
export interface TaskFileSubsequentEdit {
  readonly laterTaskId: string
  readonly providerId: string
  readonly providerDisplayName: string
  readonly operation: TaskFileOperation
  readonly changedAt: string
}

/**
 * 单个文件变动项：
 * 界面侧仅持有不透明 fileChangeId 与相对位置展示文案，实际目录定位由主进程核验执行。
 */
export interface TaskRollbackFileItem {
  readonly fileChangeId: string
  readonly displayName: string
  readonly relativeLocation: string
  readonly previousRelativeLocation: string | null
  readonly operation: TaskFileOperation
  readonly executedByProviderId: string
  readonly executedByDisplayName: string
  readonly changeSource: TaskFileChangeSource
  readonly canRollback: boolean
  readonly cannotRollbackCode: TaskRollbackBlockReason | null
  readonly cannotRollbackReason: string | null
  readonly modifiedByCustomerAfterTask: boolean
  readonly customerModifiedNotice: string | null
  readonly modifiedByCustomerAfterRollback: boolean
  readonly customerModifiedAfterRollbackNotice: string | null
  readonly subsequentAiEdits: readonly TaskFileSubsequentEdit[]
  readonly oversizedBackupSkipped: boolean
  readonly sizeBytes: number | null
  readonly rollbackStatus: 'active' | 'rolled-back' | 'restored-after-undo'
  readonly updatedAt: string
}

/** 任务里是否运行过命令及未纳入受控备份的扫描差异汇总。 */
export interface TaskCommandChangeSummary {
  readonly ranCommands: boolean
  readonly commandCount: number
  readonly untrackedDiffCount: number
  readonly notice: string | null
}

/** 明确不可退回的外部动作（如文件夹外改动或已向外部发出的内容）。 */
export interface TaskNonRollbackableExternalItem {
  readonly itemId: string
  readonly kind: 'outside-folder' | 'external-action-sent'
  readonly summary: string
  readonly reason: string
}

/** 任务中断时的真实进度记录（支持停止、闪退、断电后恢复展示）。 */
export interface TaskInterruptionProgress {
  readonly interrupted: boolean
  readonly interruptionReason: 'stopped-by-customer' | 'app-crash-or-power-loss' | 'provider-failed' | null
  readonly completedSteps: number
  readonly totalSteps: number | null
  readonly completedFileCount: number
  readonly plannedFileCount: number | null
  readonly summary: string
}

/** 每次退回动作留下的可反悔记录：退回前主进程会先留一份，用于再退回来。 */
export interface TaskRollbackRecordSummary {
  readonly rollbackRecordId: string
  readonly taskId: string
  readonly scope: TaskRollbackScope
  readonly outcome: TaskRollbackExecutionOutcome
  readonly affectedFileChangeIds: readonly string[]
  readonly skippedFileChangeIds: readonly string[]
  readonly recycleBinFileChangeIds: readonly string[]
  readonly failedFiles: readonly TaskRollbackFailedFile[]
  readonly canRetryFailedFiles: boolean
  readonly canUndoRollback: boolean
  readonly undoUnavailableReason: string | null
  readonly undone: boolean
  readonly undoOutcome: TaskRollbackExecutionOutcome | null
  readonly undoFailedFiles: readonly TaskRollbackFailedFile[]
  readonly canRetryUndoFailedFiles: boolean
  readonly createdAt: string
}

export type TaskReviewVerdict = 'pending' | 'running' | 'passed' | 'needs-changes' | 'failed' | 'stopped'

export type TaskReviewBillingSourceKind = 'xingmang-account' | 'customer-own-credential' | 'official-account'

/** 换 AI 检查列出的具体待改位置与修改建议。 */
export interface TaskReviewIssue {
  readonly issueId: string
  readonly fileChangeId: string | null
  readonly locationLabel: string
  readonly severity: 'must-fix' | 'suggestion'
  readonly summary: string
  readonly suggestion: string
}

/** 单轮 AI 检查结果记录（支持留存多轮并展示最新轮）。 */
export interface TaskReviewRecord {
  readonly reviewId: string
  readonly taskId: string
  readonly round: number
  readonly reviewerProviderId: string
  readonly reviewerDisplayName: string
  readonly billingSourceKind: TaskReviewBillingSourceKind
  readonly verdict: TaskReviewVerdict
  readonly reason: string | null
  readonly issues: readonly TaskReviewIssue[]
  readonly createdAt: string
  readonly completedAt: string | null
}

/** 主进程签发的一次性换 AI 检查可选目标。 */
export interface TaskReviewCandidate {
  readonly candidateId: string
  readonly providerId: string
  readonly displayName: string
  readonly billingSourceKind: TaskReviewBillingSourceKind
  readonly isSameAsTaskExecutor: boolean
  readonly alreadyReviewedThisTask: boolean
  readonly available: boolean
  readonly unavailableReason: string | null
}

export interface TaskRollbackTaskSummary {
  readonly taskId: string
  readonly projectId: string
  readonly conversationId: string
  readonly owner: Readonly<{ siteId: UiSiteId; userId: number }>
  readonly title: string
  readonly executedByProviderId: string
  readonly executedByDisplayName: string
  readonly taskStatus: 'running' | 'completed' | 'interrupted' | 'failed'
  readonly changedFileCount: number
  readonly rollbackableFileCount: number
  readonly hasCustomerEditsAfterTask: boolean
  readonly ranCommands: boolean
  readonly interrupted: boolean
  readonly interruptionSummary: string | null
  readonly canRollbackWholeTask: boolean
  readonly latestReviewVerdict: TaskReviewVerdict | null
  readonly latestReviewerDisplayName: string | null
  readonly updatedAt: string
}

export interface TaskRollbackSnapshot extends TaskRollbackTaskSummary {
  readonly interruptionProgress: TaskInterruptionProgress
  readonly commandSummary: TaskCommandChangeSummary
  readonly files: readonly TaskRollbackFileItem[]
  readonly nonRollbackableExternalItems: readonly TaskNonRollbackableExternalItem[]
  readonly wholeTaskCannotRollbackReason: string | null
  readonly rollbackHistory: readonly TaskRollbackRecordSummary[]
  readonly latestReview: TaskReviewRecord | null
  readonly reviews: readonly TaskReviewRecord[]
}

export interface TaskRollbackTaskListPage {
  readonly items: readonly TaskRollbackTaskSummary[]
  readonly nextCursor: string | null
  readonly hasMore: boolean
}

export interface TaskRollbackListTasksInput {
  readonly projectId?: string
  readonly conversationId?: string
  readonly cursor?: string
  readonly limit?: number
}

export interface TaskRollbackPreviewInput {
  readonly taskId: string
  readonly scope: TaskRollbackScope
  readonly fileChangeId?: string
  readonly rollbackRecordId?: string
  readonly retryFileChangeIds?: readonly string[]
}

export interface TaskRollbackPreviewResult {
  readonly previewId: string
  readonly taskId: string
  readonly scope: TaskRollbackScope
  readonly canProceed: boolean
  readonly rollbackableFiles: readonly TaskRollbackFileItem[]
  readonly nonRollbackableFiles: readonly TaskRollbackFileItem[]
  readonly customerModifiedFiles: readonly TaskRollbackFileItem[]
  readonly cascadedLaterAiFiles: readonly TaskRollbackFileItem[]
  readonly recycleBinFiles: readonly TaskRollbackFileItem[]
  readonly warnings: readonly string[]
  readonly expiresAt: string
}

export interface TaskRollbackCustomerFileChoice {
  readonly fileChangeId: string
  readonly decision: 'overwrite' | 'skip'
}

export interface TaskRollbackExecuteInput {
  readonly taskId: string
  readonly previewId: string
  readonly scope: TaskRollbackScope
  readonly fileChangeId?: string
  readonly rollbackRecordId?: string
  readonly retryFileChangeIds?: readonly string[]
  readonly customerFileChoices?: readonly TaskRollbackCustomerFileChoice[]
  readonly confirmCascadeLaterAiEdits?: boolean
  readonly confirmRecycleBinDelete?: boolean
}

export interface TaskRollbackExecuteResult {
  readonly outcome: TaskRollbackExecutionOutcome
  readonly record: TaskRollbackRecordSummary
  readonly restoredFileChangeIds: readonly string[]
  readonly skippedFileChangeIds: readonly string[]
  readonly recycleBinFileChangeIds: readonly string[]
  readonly failedFiles: readonly TaskRollbackFailedFile[]
  readonly snapshot: TaskRollbackSnapshot
  readonly customerNotice: string
}

export interface TaskUndoRollbackInput {
  readonly taskId: string
  readonly rollbackRecordId: string
  readonly customerFileChoices?: readonly TaskRollbackCustomerFileChoice[]
  readonly retryFileChangeIds?: readonly string[]
}

export type TaskUndoRollbackResult =
  | {
      readonly executed: false
      readonly requiresCustomerChoice: true
      readonly customerModifiedFiles: readonly TaskRollbackFileItem[]
      readonly undoneRecord: TaskRollbackRecordSummary
      readonly snapshot: TaskRollbackSnapshot
      readonly customerNotice: string
    }
  | {
      readonly executed: true
      readonly requiresCustomerChoice: false
      readonly outcome: TaskRollbackExecutionOutcome
      readonly undoneRecord: TaskRollbackRecordSummary
      readonly restoredToPreRollbackFileChangeIds: readonly string[]
      readonly skippedFileChangeIds: readonly string[]
      readonly failedFiles: readonly TaskRollbackFailedFile[]
      readonly customerModifiedFiles: readonly TaskRollbackFileItem[]
      readonly snapshot: TaskRollbackSnapshot
      readonly customerNotice: string
    }

export interface TaskRequestReviewInput {
  readonly taskId: string
  readonly candidateId: string
  readonly focusNote?: string
}

export interface TaskRequestReviewResult {
  readonly review: TaskReviewRecord
  readonly snapshot: TaskRollbackSnapshot
}

export interface TaskStopReviewInput {
  readonly taskId: string
  readonly reviewId: string
}

export interface TaskStopReviewResult {
  readonly review: TaskReviewRecord
  readonly snapshot: TaskRollbackSnapshot
  readonly customerNotice: string
}

export type TaskRollbackDomainEvent =
  | {
      readonly type: 'task-updated'
      readonly sessionRevision: number
      readonly snapshot: TaskRollbackSnapshot
    }
  | {
      readonly type: 'rollback-completed'
      readonly sessionRevision: number
      readonly result: TaskRollbackExecuteResult
    }
  | {
      readonly type: 'rollback-undone'
      readonly sessionRevision: number
      readonly result: Extract<TaskUndoRollbackResult, { readonly executed: true }>
    }
  | {
      readonly type: 'review-updated'
      readonly sessionRevision: number
      readonly taskId: string
      readonly review: TaskReviewRecord
      readonly snapshot: TaskRollbackSnapshot
    }
  | {
      readonly type: 'account-scope-reset'
      readonly sessionRevision: number
      readonly lease: UiAccountLease | null
    }

/**
 * 任务文件一键退回与换 AI 检查结果域接口（M1-23a 契约，共 10 项方法）。
 * 界面侧严禁传入本地绝对目录位置，全部操作只通过不透明任务、文件、预览与可选目标编号及租约核验执行。
 */
export interface TaskRollbackDomainService {
  listTasks(
    input?: TaskRollbackListTasksInput,
  ): Promise<UiResult<TaskRollbackTaskListPage, TaskRollbackErrorCode>>
  getTaskSnapshot(input: {
    readonly taskId: string
  }): Promise<UiResult<TaskRollbackSnapshot, TaskRollbackErrorCode>>
  previewRollback(
    input: TaskRollbackPreviewInput,
  ): Promise<UiResult<TaskRollbackPreviewResult, TaskRollbackErrorCode>>
  executeRollback(
    input: TaskRollbackExecuteInput,
  ): Promise<UiResult<TaskRollbackExecuteResult, TaskRollbackErrorCode>>
  undoRollback(
    input: TaskUndoRollbackInput,
  ): Promise<UiResult<TaskUndoRollbackResult, TaskRollbackErrorCode>>
  listReviewCandidates(input: {
    readonly taskId: string
  }): Promise<UiResult<readonly TaskReviewCandidate[], TaskRollbackErrorCode>>
  requestReview(
    input: TaskRequestReviewInput,
  ): Promise<UiResult<TaskRequestReviewResult, TaskRollbackErrorCode>>
  stopReview(
    input: TaskStopReviewInput,
  ): Promise<UiResult<TaskStopReviewResult, TaskRollbackErrorCode>>
  getReviews(input: {
    readonly taskId: string
  }): Promise<UiResult<readonly TaskReviewRecord[], TaskRollbackErrorCode>>
  subscribe(listener: (event: TaskRollbackDomainEvent) => void): UiUnsubscribe
}
