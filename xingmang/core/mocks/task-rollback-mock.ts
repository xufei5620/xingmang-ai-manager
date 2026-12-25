import {
  TASK_ROLLBACK_COMMAND_UNTRACKED_NOTICE,
  type TaskCommandChangeSummary,
  type TaskInterruptionProgress,
  type TaskNonRollbackableExternalItem,
  type TaskRequestReviewInput,
  type TaskRequestReviewResult,
  type TaskReviewBillingSourceKind,
  type TaskReviewCandidate,
  type TaskReviewIssue,
  type TaskReviewRecord,
  type TaskReviewVerdict,
  type TaskRollbackCustomerFileChoice,
  type TaskRollbackDomainEvent,
  type TaskRollbackDomainService,
  type TaskRollbackErrorCode,
  type TaskRollbackExecuteInput,
  type TaskRollbackExecuteResult,
  type TaskRollbackExecutionOutcome,
  type TaskRollbackFailedFile,
  type TaskRollbackFailureReason,
  type TaskRollbackFileItem,
  type TaskRollbackListTasksInput,
  type TaskRollbackPreviewInput,
  type TaskRollbackPreviewResult,
  type TaskRollbackRecordSummary,
  type TaskRollbackScope,
  type TaskRollbackSnapshot,
  type TaskRollbackTaskListPage,
  type TaskRollbackTaskSummary,
  type TaskStopReviewInput,
  type TaskStopReviewResult,
  type TaskUndoRollbackInput,
  type TaskUndoRollbackResult,
} from '../task-rollback-contract'
import {
  uiErr,
  uiOk,
  type UiAccountLease,
  type UiResult,
  type UiSiteId,
  type UiUnsubscribe,
} from '../common'

const ROLLBACK_PREVIEW_TTL_MS = 5 * 60_000

const FAILURE_DEFAULT_MESSAGES: Readonly<Record<TaskRollbackFailureReason, string>> = {
  'file-in-use': '文件正被其他软件占用，请先关闭相关软件后再试。',
  'permission-denied': '没有修改这个文件的权限，请检查权限后再试。',
  'insufficient-space': '磁盘剩余空间不够，请清理空间后再试。',
  other: '文件处理未能完成，请稍后再试。',
}

export interface MockTaskRollbackStateReader {
  getLease(): UiAccountLease | null
  getSiteId(): UiSiteId
  getSessionRevision(): number
  now?(): Date
}

interface InternalFileFailureConfig {
  readonly reasonCode: TaskRollbackFailureReason
  readonly reasonMessage: string
  readonly retryable: boolean
  readonly applyTo: 'rollback' | 'undo' | 'both'
}

interface InternalRollbackHistoryEntry {
  summary: TaskRollbackRecordSummary
  remainingUndoFileIds: string[]
  accumulatedUndoRestoredIds: string[]
  accumulatedUndoSkippedIds: string[]
  readonly preRollbackByFileId: Readonly<
    Record<
      string,
      {
        readonly canRollback: boolean
        readonly cannotRollbackCode: TaskRollbackFileItem['cannotRollbackCode']
        readonly cannotRollbackReason: string | null
        readonly rollbackStatus: TaskRollbackFileItem['rollbackStatus']
        readonly preRollbackContent: string
      }
    >
  >
}

interface InternalTaskState {
  readonly taskId: string
  readonly projectId: string
  readonly conversationId: string
  readonly owner: Readonly<{ siteId: UiSiteId; userId: number }>
  title: string
  executedByProviderId: string
  executedByDisplayName: string
  taskStatus: 'running' | 'completed' | 'interrupted' | 'failed'
  interruptionProgress: TaskInterruptionProgress
  commandSummary: TaskCommandChangeSummary
  files: TaskRollbackFileItem[]
  nonRollbackableExternalItems: TaskNonRollbackableExternalItem[]
  rollbackHistory: InternalRollbackHistoryEntry[]
  reviews: TaskReviewRecord[]
  updatedAt: string
  mutationVersion: number
  readonly simulatedFileContents: Map<string, string>
  readonly fileFailures: Map<string, InternalFileFailureConfig>
}

interface IssuedRollbackPreview {
  readonly previewId: string
  readonly ownerSlotId: string
  readonly sessionRevision: number
  readonly taskId: string
  readonly scope: TaskRollbackScope
  readonly fileChangeId: string | null
  readonly rollbackRecordId: string | null
  readonly retryFileChangeIds: readonly string[] | null
  readonly expiresAtMs: number
  readonly taskMutationVersion: number
  readonly rollbackableIds: readonly string[]
  readonly customerModifiedIds: readonly string[]
  readonly cascadedLaterAiIds: readonly string[]
  readonly recycleBinIds: readonly string[]
  consumed: boolean
}

interface IssuedReviewCandidate {
  readonly candidateId: string
  readonly ownerSlotId: string
  readonly sessionRevision: number
  readonly taskId: string
  readonly providerId: string
  readonly displayName: string
  readonly billingSourceKind: TaskReviewBillingSourceKind
  consumed: boolean
}

interface ReviewerOutcomeOverride {
  readonly available?: boolean
  readonly unavailableReason?: string | null
  readonly verdict?: TaskReviewVerdict
  readonly reason?: string | null
  readonly issues?: readonly TaskReviewIssue[]
}

export interface MockFileOperationFailureOptions {
  readonly reasonCode: TaskRollbackFailureReason
  readonly reasonMessage?: string
  readonly retryable?: boolean
  readonly applyTo?: 'rollback' | 'undo' | 'both'
}

export interface MockLateReviewDeliveryInput {
  readonly taskId: string
  readonly reviewId: string
  readonly sessionRevision?: number
  readonly verdict: 'passed' | 'needs-changes' | 'failed'
  readonly reason?: string | null
  readonly issues?: readonly TaskReviewIssue[]
}

export interface MockTaskRollbackController {
  readonly service: TaskRollbackDomainService
  resetStateForAccountSwitch(previousRevision: number): void
  broadcastAccountReset(lease: UiAccountLease | null, targetRevision: number): void
  upsertSyntheticTask(snapshot: TaskRollbackSnapshot): void
  setReviewerOutcome(providerId: string, outcome: ReviewerOutcomeOverride | null): void
  markFileModifiedByCustomerAfterRollback(
    taskId: string,
    fileChangeId: string,
    contentLabel?: string,
    notice?: string,
  ): void
  getSimulatedFileContent(taskId: string, fileChangeId: string): string | null
  setFileOperationFailure(
    taskId: string,
    fileChangeId: string,
    failure: MockFileOperationFailureOptions | null,
  ): void
  deliverLateReviewResult(input: MockLateReviewDeliveryInput): boolean
}

const DEFAULT_REVIEWERS: ReadonlyArray<{
  readonly providerId: string
  readonly displayName: string
  readonly billingSourceKind: TaskReviewBillingSourceKind
}> = [
  { providerId: 'claude', displayName: 'Claude Code', billingSourceKind: 'xingmang-account' },
  { providerId: 'codex', displayName: 'Codex CLI', billingSourceKind: 'xingmang-account' },
  { providerId: 'dsh', displayName: 'DeepSeek', billingSourceKind: 'xingmang-account' },
]

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function slotIdentifier(lease: UiAccountLease): string {
  return `${lease.siteId}:${lease.userId}`
}

function cloneFailedFiles(items: readonly TaskRollbackFailedFile[]): TaskRollbackFailedFile[] {
  return items.map((item) => ({ ...item }))
}

function cloneRecordSummary(summary: TaskRollbackRecordSummary): TaskRollbackRecordSummary {
  return {
    ...summary,
    affectedFileChangeIds: [...summary.affectedFileChangeIds],
    skippedFileChangeIds: [...summary.skippedFileChangeIds],
    recycleBinFileChangeIds: [...summary.recycleBinFileChangeIds],
    failedFiles: cloneFailedFiles(summary.failedFiles),
    undoFailedFiles: cloneFailedFiles(summary.undoFailedFiles),
  }
}

function classifyExecutionOutcome(succeededCount: number, failedCount: number): TaskRollbackExecutionOutcome {
  if (failedCount === 0) return 'all-succeeded'
  if (succeededCount > 0) return 'partial-succeeded'
  return 'all-failed'
}

function arraysEqual(left: readonly string[] | null, right: readonly string[] | null): boolean {
  if (left === null && right === null) return true
  if (left === null || right === null || left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

function createInitialFileContents(files: readonly TaskRollbackFileItem[]): Map<string, string> {
  const contents = new Map<string, string>()
  for (const file of files) {
    contents.set(file.fileChangeId, `task-output:${file.relativeLocation}`)
  }
  return contents
}

function cloneFileItem(file: TaskRollbackFileItem): TaskRollbackFileItem {
  return {
    ...file,
    subsequentAiEdits: file.subsequentAiEdits.map((edit) => ({ ...edit })),
  }
}

function cloneReviewRecord(review: TaskReviewRecord): TaskReviewRecord {
  return {
    ...review,
    issues: review.issues.map((issue) => ({ ...issue })),
  }
}

function computeWholeTaskRollbackState(state: InternalTaskState): {
  readonly rollbackableCount: number
  readonly canRollbackWholeTask: boolean
  readonly wholeTaskCannotRollbackReason: string | null
} {
  if (state.taskStatus === 'running') {
    return {
      rollbackableCount: 0,
      canRollbackWholeTask: false,
      wholeTaskCannotRollbackReason: '任务还在运行中，请先停止或等待完成后再退回。',
    }
  }
  const activeRollbackable = state.files.filter(
    (file) => file.canRollback && file.rollbackStatus !== 'rolled-back',
  )
  if (activeRollbackable.length === 0) {
    const anyRolledBack = state.files.some((file) => file.rollbackStatus === 'rolled-back')
    return {
      rollbackableCount: 0,
      canRollbackWholeTask: false,
      wholeTaskCannotRollbackReason: anyRolledBack
        ? '本次任务可退回的文件改动已全部退回，可在历史记录里点撤销退回。'
        : '当前任务没有可自动退回的文件改动。',
    }
  }
  return {
    rollbackableCount: activeRollbackable.length,
    canRollbackWholeTask: true,
    wholeTaskCannotRollbackReason: null,
  }
}

function toTaskSummary(state: InternalTaskState): TaskRollbackTaskSummary {
  const { rollbackableCount, canRollbackWholeTask } = computeWholeTaskRollbackState(state)
  const latestReview = state.reviews.length > 0 ? state.reviews[state.reviews.length - 1] : null
  return {
    taskId: state.taskId,
    projectId: state.projectId,
    conversationId: state.conversationId,
    owner: { ...state.owner },
    title: state.title,
    executedByProviderId: state.executedByProviderId,
    executedByDisplayName: state.executedByDisplayName,
    taskStatus: state.taskStatus,
    changedFileCount: state.files.length,
    rollbackableFileCount: rollbackableCount,
    hasCustomerEditsAfterTask: state.files.some(
      (file) => file.canRollback && file.rollbackStatus !== 'rolled-back' && file.modifiedByCustomerAfterTask,
    ),
    ranCommands: state.commandSummary.ranCommands,
    interrupted: state.interruptionProgress.interrupted,
    interruptionSummary: state.interruptionProgress.interrupted ? state.interruptionProgress.summary : null,
    canRollbackWholeTask,
    latestReviewVerdict: latestReview?.verdict ?? null,
    latestReviewerDisplayName: latestReview?.reviewerDisplayName ?? null,
    updatedAt: state.updatedAt,
  }
}

function toTaskSnapshot(state: InternalTaskState): TaskRollbackSnapshot {
  const summary = toTaskSummary(state)
  const { wholeTaskCannotRollbackReason } = computeWholeTaskRollbackState(state)
  const latestReview = state.reviews.length > 0 ? cloneReviewRecord(state.reviews[state.reviews.length - 1]) : null
  return {
    ...summary,
    interruptionProgress: { ...state.interruptionProgress },
    commandSummary: { ...state.commandSummary },
    files: state.files.map(cloneFileItem),
    nonRollbackableExternalItems: state.nonRollbackableExternalItems.map((item) => ({ ...item })),
    wholeTaskCannotRollbackReason,
    rollbackHistory: state.rollbackHistory.map((entry) => cloneRecordSummary(entry.summary)),
    latestReview,
    reviews: state.reviews.map(cloneReviewRecord),
  }
}

function createSeedTasksForSlot(siteId: UiSiteId, userId: number, nowIso: string): InternalTaskState[] {
  const owner = { siteId, userId } as const
  const task1Files: TaskRollbackFileItem[] = [
    {
      fileChangeId: 'fc-created-1',
      displayName: 'report-summary.md',
      relativeLocation: 'docs/report-summary.md',
      previousRelativeLocation: null,
      operation: 'created',
      executedByProviderId: 'claude',
      executedByDisplayName: 'Claude Code',
      changeSource: 'managed-file-tool',
      canRollback: true,
      cannotRollbackCode: null,
      cannotRollbackReason: null,
      modifiedByCustomerAfterTask: false,
      customerModifiedNotice: null,
      modifiedByCustomerAfterRollback: false,
      customerModifiedAfterRollbackNotice: null,
      subsequentAiEdits: [],
      oversizedBackupSkipped: false,
      sizeBytes: 12_480,
      rollbackStatus: 'active',
      updatedAt: nowIso,
    },
    {
      fileChangeId: 'fc-modified-customer-1',
      displayName: 'pricing-rules.json',
      relativeLocation: 'config/pricing-rules.json',
      previousRelativeLocation: null,
      operation: 'modified',
      executedByProviderId: 'claude',
      executedByDisplayName: 'Claude Code',
      changeSource: 'managed-file-tool',
      canRollback: true,
      cannotRollbackCode: null,
      cannotRollbackReason: null,
      modifiedByCustomerAfterTask: true,
      customerModifiedNotice: '你在任务完成后又手动修改过该文件，请决定保留自己的版本还是覆盖退回。',
      modifiedByCustomerAfterRollback: false,
      customerModifiedAfterRollbackNotice: null,
      subsequentAiEdits: [],
      oversizedBackupSkipped: false,
      sizeBytes: 4_200,
      rollbackStatus: 'active',
      updatedAt: nowIso,
    },
    {
      fileChangeId: 'fc-modified-cascade-1',
      displayName: 'welcome-copy.md',
      relativeLocation: 'docs/welcome-copy.md',
      previousRelativeLocation: null,
      operation: 'modified',
      executedByProviderId: 'claude',
      executedByDisplayName: 'Claude Code',
      changeSource: 'ai-native-tool',
      canRollback: true,
      cannotRollbackCode: null,
      cannotRollbackReason: null,
      modifiedByCustomerAfterTask: false,
      customerModifiedNotice: null,
      modifiedByCustomerAfterRollback: false,
      customerModifiedAfterRollbackNotice: null,
      subsequentAiEdits: [
        {
          laterTaskId: 'task-followup-2',
          providerId: 'codex',
          providerDisplayName: 'Codex CLI',
          operation: 'modified',
          changedAt: nowIso,
        },
      ],
      oversizedBackupSkipped: false,
      sizeBytes: 8_192,
      rollbackStatus: 'active',
      updatedAt: nowIso,
    },
    {
      fileChangeId: 'fc-moved-1',
      displayName: 'old-guide.md',
      relativeLocation: 'archive/old-guide.md',
      previousRelativeLocation: 'docs/old-guide.md',
      operation: 'moved',
      executedByProviderId: 'claude',
      executedByDisplayName: 'Claude Code',
      changeSource: 'managed-file-tool',
      canRollback: true,
      cannotRollbackCode: null,
      cannotRollbackReason: null,
      modifiedByCustomerAfterTask: false,
      customerModifiedNotice: null,
      modifiedByCustomerAfterRollback: false,
      customerModifiedAfterRollbackNotice: null,
      subsequentAiEdits: [],
      oversizedBackupSkipped: false,
      sizeBytes: 6_144,
      rollbackStatus: 'active',
      updatedAt: nowIso,
    },
    {
      fileChangeId: 'fc-deleted-1',
      displayName: 'legacy-draft.txt',
      relativeLocation: 'drafts/legacy-draft.txt',
      previousRelativeLocation: null,
      operation: 'deleted',
      executedByProviderId: 'claude',
      executedByDisplayName: 'Claude Code',
      changeSource: 'managed-file-tool',
      canRollback: true,
      cannotRollbackCode: null,
      cannotRollbackReason: null,
      modifiedByCustomerAfterTask: false,
      customerModifiedNotice: null,
      modifiedByCustomerAfterRollback: false,
      customerModifiedAfterRollbackNotice: null,
      subsequentAiEdits: [],
      oversizedBackupSkipped: false,
      sizeBytes: 2_048,
      rollbackStatus: 'active',
      updatedAt: nowIso,
    },
    {
      fileChangeId: 'fc-command-1',
      displayName: 'generated-index.json',
      relativeLocation: 'build/generated-index.json',
      previousRelativeLocation: null,
      operation: 'modified',
      executedByProviderId: 'claude',
      executedByDisplayName: 'Claude Code',
      changeSource: 'command-diff-scan',
      canRollback: false,
      cannotRollbackCode: 'ran-by-command',
      cannotRollbackReason: TASK_ROLLBACK_COMMAND_UNTRACKED_NOTICE,
      modifiedByCustomerAfterTask: false,
      customerModifiedNotice: null,
      modifiedByCustomerAfterRollback: false,
      customerModifiedAfterRollbackNotice: null,
      subsequentAiEdits: [],
      oversizedBackupSkipped: false,
      sizeBytes: 18_432,
      rollbackStatus: 'active',
      updatedAt: nowIso,
    },
  ]

  const task1: InternalTaskState = {
    taskId: 'task-rollback-demo-1',
    projectId: 'proj-alpha',
    conversationId: 'conv-alpha-1',
    owner,
    title: '重构结算说明页并整理旧草稿',
    executedByProviderId: 'claude',
    executedByDisplayName: 'Claude Code',
    taskStatus: 'completed',
    interruptionProgress: {
      interrupted: false,
      interruptionReason: null,
      completedSteps: 4,
      totalSteps: 4,
      completedFileCount: 6,
      plannedFileCount: 6,
      summary: '已完成全部 4 步，共记录 6 项文件夹内改动（其中 5 项可退回，1 项由命令生成退不回来）。',
    },
    commandSummary: {
      ranCommands: true,
      commandCount: 2,
      untrackedDiffCount: 1,
      notice: TASK_ROLLBACK_COMMAND_UNTRACKED_NOTICE,
    },
    files: task1Files,
    nonRollbackableExternalItems: [
      {
        itemId: 'ext-1',
        kind: 'outside-folder',
        summary: '导出一份成品到选定项目文件夹之外',
        reason: '文件夹外面的东西不在退回备份范围内，无法自动退回。',
      },
      {
        itemId: 'ext-2',
        kind: 'external-action-sent',
        summary: '发送了一则外部群聊通知',
        reason: '已经发出的外部内容无法撤回，退不回来。',
      },
    ],
    rollbackHistory: [],
    reviews: [
      {
        reviewId: 'rev-seed-1',
        taskId: 'task-rollback-demo-1',
        round: 1,
        reviewerProviderId: 'codex',
        reviewerDisplayName: 'Codex CLI',
        billingSourceKind: 'xingmang-account',
        verdict: 'needs-changes',
        reason: '整体结构清晰，但定价规则说明与欢迎文案存在 2 处细节需要补充确认。',
        issues: [
          {
            issueId: 'iss-1',
            fileChangeId: 'fc-modified-customer-1',
            locationLabel: 'config/pricing-rules.json',
            severity: 'must-fix',
            summary: '缺少旧套餐展示折算边界说明',
            suggestion: '补一条与原计费展示规则对齐的字段说明，防止前端误读为空值。',
          },
          {
            issueId: 'iss-2',
            fileChangeId: 'fc-modified-cascade-1',
            locationLabel: 'docs/welcome-copy.md',
            severity: 'suggestion',
            summary: '首屏提示语句偏长',
            suggestion: '建议精简为一句话直达引导，方便客户一眼看清。',
          },
        ],
        createdAt: nowIso,
        completedAt: nowIso,
      },
    ],
    updatedAt: nowIso,
    mutationVersion: 1,
    simulatedFileContents: createInitialFileContents(task1Files),
    fileFailures: new Map(),
  }

  const task2Files: TaskRollbackFileItem[] = [
    {
      fileChangeId: 'fc-int-1',
      displayName: 'product-notes.md',
      relativeLocation: 'docs/product-notes.md',
      previousRelativeLocation: null,
      operation: 'modified',
      executedByProviderId: 'codex',
      executedByDisplayName: 'Codex CLI',
      changeSource: 'managed-file-tool',
      canRollback: true,
      cannotRollbackCode: null,
      cannotRollbackReason: null,
      modifiedByCustomerAfterTask: false,
      customerModifiedNotice: null,
      modifiedByCustomerAfterRollback: false,
      customerModifiedAfterRollbackNotice: null,
      subsequentAiEdits: [],
      oversizedBackupSkipped: false,
      sizeBytes: 5_120,
      rollbackStatus: 'active',
      updatedAt: nowIso,
    },
    {
      fileChangeId: 'fc-int-2',
      displayName: 'media-catalog.json',
      relativeLocation: 'docs/media-catalog.json',
      previousRelativeLocation: null,
      operation: 'created',
      executedByProviderId: 'codex',
      executedByDisplayName: 'Codex CLI',
      changeSource: 'managed-file-tool',
      canRollback: true,
      cannotRollbackCode: null,
      cannotRollbackReason: null,
      modifiedByCustomerAfterTask: false,
      customerModifiedNotice: null,
      modifiedByCustomerAfterRollback: false,
      customerModifiedAfterRollbackNotice: null,
      subsequentAiEdits: [],
      oversizedBackupSkipped: false,
      sizeBytes: 2_560,
      rollbackStatus: 'active',
      updatedAt: nowIso,
    },
  ]

  const task2: InternalTaskState = {
    taskId: 'task-rollback-interrupted-2',
    projectId: 'proj-alpha',
    conversationId: 'conv-alpha-2',
    owner,
    title: '批量整理产品说明与图片索引',
    executedByProviderId: 'codex',
    executedByDisplayName: 'Codex CLI',
    taskStatus: 'interrupted',
    interruptionProgress: {
      interrupted: true,
      interruptionReason: 'app-crash-or-power-loss',
      completedSteps: 3,
      totalSteps: 5,
      completedFileCount: 2,
      plannedFileCount: 4,
      summary: '中断前已完成 3 / 5 步、完成 2 / 4 个文件改动；改动清单与退回副本均已完整保留。',
    },
    commandSummary: {
      ranCommands: false,
      commandCount: 0,
      untrackedDiffCount: 0,
      notice: null,
    },
    files: task2Files,
    nonRollbackableExternalItems: [],
    rollbackHistory: [],
    reviews: [],
    updatedAt: nowIso,
    mutationVersion: 1,
    simulatedFileContents: createInitialFileContents(task2Files),
    fileFailures: new Map(),
  }

  const task3Files: TaskRollbackFileItem[] = [
    {
      fileChangeId: 'fc-run-1',
      displayName: 'intro-draft.md',
      relativeLocation: 'docs/intro-draft.md',
      previousRelativeLocation: null,
      operation: 'modified',
      executedByProviderId: 'dsh',
      executedByDisplayName: 'DeepSeek',
      changeSource: 'managed-file-tool',
      canRollback: false,
      cannotRollbackCode: 'task-still-running',
      cannotRollbackReason: '任务正在运行中，请先停止或等待完成后再退回。',
      modifiedByCustomerAfterTask: false,
      customerModifiedNotice: null,
      modifiedByCustomerAfterRollback: false,
      customerModifiedAfterRollbackNotice: null,
      subsequentAiEdits: [],
      oversizedBackupSkipped: false,
      sizeBytes: 1_536,
      rollbackStatus: 'active',
      updatedAt: nowIso,
    },
  ]

  const task3: InternalTaskState = {
    taskId: 'task-rollback-running-3',
    projectId: 'proj-alpha',
    conversationId: 'conv-alpha-3',
    owner,
    title: '生成新版介绍文档草稿（运行中）',
    executedByProviderId: 'dsh',
    executedByDisplayName: 'DeepSeek',
    taskStatus: 'running',
    interruptionProgress: {
      interrupted: false,
      interruptionReason: null,
      completedSteps: 1,
      totalSteps: 3,
      completedFileCount: 1,
      plannedFileCount: 3,
      summary: '当前正在执行第 2 / 3 步，已完成 1 个文件写入。',
    },
    commandSummary: {
      ranCommands: false,
      commandCount: 0,
      untrackedDiffCount: 0,
      notice: null,
    },
    files: task3Files,
    nonRollbackableExternalItems: [],
    rollbackHistory: [],
    reviews: [],
    updatedAt: nowIso,
    mutationVersion: 1,
    simulatedFileContents: createInitialFileContents(task3Files),
    fileFailures: new Map(),
  }

  return [task1, task2, task3]
}

export function createMockTaskRollbackService(reader: MockTaskRollbackStateReader): MockTaskRollbackController {
  const listeners = new Set<(event: TaskRollbackDomainEvent) => void>()
  const tasksBySlot = new Map<string, InternalTaskState[]>()
  const previewsById = new Map<string, IssuedRollbackPreview>()
  const reviewCandidatesById = new Map<string, IssuedReviewCandidate>()
  const reviewerOverrides = new Map<string, ReviewerOutcomeOverride>()

  let previewSeq = 0
  let rollbackRecordSeq = 0
  let reviewCandidateSeq = 0
  let reviewSeq = 0

  function nowMs(): number {
    return (reader.now?.() ?? new Date()).getTime()
  }

  function nowIso(): string {
    return new Date(nowMs()).toISOString()
  }

  function emit(event: TaskRollbackDomainEvent): void {
    for (const listener of [...listeners]) {
      if (event.type !== 'account-scope-reset' && event.sessionRevision !== reader.getSessionRevision()) {
        return
      }
      listener(event)
    }
  }

  function requireCurrentLease(): { readonly ok: true; readonly lease: UiAccountLease; readonly slotId: string } | {
    readonly ok: false
    readonly error: UiResult<never, TaskRollbackErrorCode>
  } {
    const lease = reader.getLease()
    if (!lease || lease.siteId !== reader.getSiteId() || lease.sessionRevision !== reader.getSessionRevision()) {
      return {
        ok: false,
        error: uiErr('UNAUTHENTICATED', '请先登录后再使用任务退回与结果检查。', { actionHint: 'sign-in' }),
      }
    }
    return { ok: true, lease, slotId: slotIdentifier(lease) }
  }

  function ensureTasksForSlot(lease: UiAccountLease): InternalTaskState[] {
    const id = slotIdentifier(lease)
    let list = tasksBySlot.get(id)
    if (!list) {
      list = createSeedTasksForSlot(lease.siteId, lease.userId, nowIso())
      tasksBySlot.set(id, list)
    }
    return list
  }

  function findTask(lease: UiAccountLease, taskId: string): InternalTaskState | null {
    return ensureTasksForSlot(lease).find((task) => task.taskId === taskId) ?? null
  }

  function findTaskInActiveSlot(taskId: string): InternalTaskState | null {
    const lease = reader.getLease()
    if (!lease) return null
    return findTask(lease, taskId)
  }

  function invalidateCandidatesForTask(slotId: string, taskId: string): void {
    for (const entry of reviewCandidatesById.values()) {
      if (entry.ownerSlotId === slotId && entry.taskId === taskId) {
        entry.consumed = true
      }
    }
  }

  function parseCustomerChoices(
    rawChoices: readonly TaskRollbackCustomerFileChoice[] | undefined,
  ):
    | { readonly ok: true; readonly map: Map<string, 'overwrite' | 'skip'> }
    | { readonly ok: false; readonly error: UiResult<never, TaskRollbackErrorCode> } {
    const map = new Map<string, 'overwrite' | 'skip'>()
    if (rawChoices === undefined) {
      return { ok: true, map }
    }
    if (!Array.isArray(rawChoices)) {
      return {
        ok: false,
        error: uiErr('INVALID_INPUT', '手动修改文件的处理选择格式无效。'),
      }
    }
    for (const item of rawChoices) {
      if (
        !item
        || !isNonEmptyString(item.fileChangeId)
        || (item.decision !== 'overwrite' && item.decision !== 'skip')
        || map.has(item.fileChangeId)
      ) {
        return {
          ok: false,
          error: uiErr('INVALID_INPUT', '手动修改文件的处理选择存在重复或无效项。'),
        }
      }
      map.set(item.fileChangeId, item.decision)
    }
    return { ok: true, map }
  }

  function parseRetryIds(
    rawIds: readonly string[] | undefined,
  ):
    | { readonly ok: true; readonly ids: readonly string[] | null }
    | { readonly ok: false; readonly error: UiResult<never, TaskRollbackErrorCode> } {
    if (rawIds === undefined) {
      return { ok: true, ids: null }
    }
    if (!Array.isArray(rawIds) || rawIds.length === 0) {
      return {
        ok: false,
        error: uiErr('INVALID_INPUT', '重试文件列表不能为空且必须为有效编号列表。'),
      }
    }
    const seen = new Set<string>()
    const normalized: string[] = []
    for (const id of rawIds) {
      if (!isNonEmptyString(id) || seen.has(id)) {
        return {
          ok: false,
          error: uiErr('INVALID_INPUT', '重试文件列表中存在无效或重复编号。'),
        }
      }
      seen.add(id)
      normalized.push(id)
    }
    return { ok: true, ids: normalized }
  }

  const service: TaskRollbackDomainService = {
    async listTasks(input?: TaskRollbackListTasksInput) {
      const auth = requireCurrentLease()
      if (!auth.ok) return auth.error
      if (input !== undefined && (typeof input !== 'object' || input === null || Array.isArray(input))) {
        return uiErr('INVALID_INPUT', '任务列表查询参数无效。')
      }
      const limit = input?.limit ?? 20
      if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 100) {
        return uiErr('INVALID_INPUT', '单页条数必须为 1 到 100 的整数。')
      }
      let offset = 0
      if (input?.cursor !== undefined) {
        if (!/^\d+$/.test(input.cursor)) {
          return uiErr('INVALID_INPUT', '分页游标格式无效。')
        }
        offset = Number.parseInt(input.cursor, 10)
      }
      let tasks = ensureTasksForSlot(auth.lease)
      if (input?.projectId !== undefined) {
        if (!isNonEmptyString(input.projectId)) return uiErr('INVALID_INPUT', '项目编号无效。')
        tasks = tasks.filter((task) => task.projectId === input.projectId)
      }
      if (input?.conversationId !== undefined) {
        if (!isNonEmptyString(input.conversationId)) return uiErr('INVALID_INPUT', '对话编号无效。')
        tasks = tasks.filter((task) => task.conversationId === input.conversationId)
      }
      const slice = tasks.slice(offset, offset + limit)
      const nextOffset = offset + slice.length
      const hasMore = nextOffset < tasks.length
      const page: TaskRollbackTaskListPage = {
        items: slice.map(toTaskSummary),
        nextCursor: hasMore ? String(nextOffset) : null,
        hasMore,
      }
      return uiOk(page)
    },

    async getTaskSnapshot(input) {
      const auth = requireCurrentLease()
      if (!auth.ok) return auth.error
      if (!input || !isNonEmptyString(input.taskId)) {
        return uiErr('INVALID_INPUT', '请提供有效的任务编号。')
      }
      const task = findTask(auth.lease, input.taskId)
      if (!task) {
        return uiErr('TASK_NOT_FOUND', '未找到对应的任务记录。')
      }
      return uiOk(toTaskSnapshot(task))
    },

    async previewRollback(input: TaskRollbackPreviewInput) {
      const auth = requireCurrentLease()
      if (!auth.ok) return auth.error
      if (
        !input
        || !isNonEmptyString(input.taskId)
        || (input.scope !== 'whole-task' && input.scope !== 'single-file' && input.scope !== 'retry-failed')
      ) {
        return uiErr('INVALID_INPUT', '退回预览参数无效。')
      }
      if (input.scope === 'single-file' && !isNonEmptyString(input.fileChangeId)) {
        return uiErr('INVALID_INPUT', '单文件退回必须指定文件改动编号。')
      }
      if (input.scope === 'retry-failed' && !isNonEmptyString(input.rollbackRecordId)) {
        return uiErr('INVALID_INPUT', '重试失败文件时必须指定退回记录编号。')
      }
      const retryParsed = parseRetryIds(input.retryFileChangeIds)
      if (!retryParsed.ok) return retryParsed.error

      const task = findTask(auth.lease, input.taskId)
      if (!task) {
        return uiErr('TASK_NOT_FOUND', '未找到对应的任务记录。')
      }
      if (task.taskStatus === 'running') {
        return uiErr('TASK_STILL_RUNNING', '该任务还在运行中，请先停止或等它做完后再退回。')
      }

      let targetFiles: TaskRollbackFileItem[]
      let normalizedRetryIds: readonly string[] | null = null
      if (input.scope === 'single-file') {
        const match = task.files.find((file) => file.fileChangeId === input.fileChangeId)
        if (!match) {
          return uiErr('FILE_CHANGE_NOT_FOUND', '未找到对应的文件改动记录。')
        }
        if (!match.canRollback || match.rollbackStatus === 'rolled-back') {
          return uiErr('FILE_NOT_ROLLBACKABLE', match.cannotRollbackReason ?? '该文件当前无法退回。')
        }
        targetFiles = [match]
      } else if (input.scope === 'retry-failed') {
        const historyEntry = task.rollbackHistory.find(
          (entry) => entry.summary.rollbackRecordId === input.rollbackRecordId,
        )
        if (!historyEntry) {
          return uiErr('ROLLBACK_RECORD_NOT_FOUND', '未找到对应的退回记录。')
        }
        const retryableFailed = historyEntry.summary.failedFiles.filter((file) => file.retryable)
        if (retryableFailed.length === 0) {
          return uiErr('NOTHING_TO_ROLLBACK', '这次退回记录里没有可重试的失败文件。')
        }
        const retryableSet = new Set(retryableFailed.map((file) => file.fileChangeId))
        if (retryParsed.ids !== null) {
          for (const id of retryParsed.ids) {
            if (!retryableSet.has(id)) {
              return uiErr('INVALID_INPUT', '指定重试的文件不在本次可重试的失败清单中。')
            }
          }
          normalizedRetryIds = retryParsed.ids
        } else {
          normalizedRetryIds = retryableFailed.map((file) => file.fileChangeId)
        }
        const targetIdSet = new Set(normalizedRetryIds)
        targetFiles = task.files.filter((file) => targetIdSet.has(file.fileChangeId))
      } else {
        targetFiles = task.files
      }

      const rollbackableFiles = targetFiles.filter(
        (file) => file.canRollback && file.rollbackStatus !== 'rolled-back',
      )
      const nonRollbackableFiles = targetFiles.filter(
        (file) => !file.canRollback || file.rollbackStatus === 'rolled-back',
      )
      if (rollbackableFiles.length === 0) {
        return uiErr('NOTHING_TO_ROLLBACK', '本次没有可退回的文件改动。')
      }

      const customerModifiedFiles = rollbackableFiles.filter((file) => file.modifiedByCustomerAfterTask)
      const cascadedLaterAiFiles = rollbackableFiles.filter((file) => file.subsequentAiEdits.length > 0)
      const recycleBinFiles = rollbackableFiles.filter((file) => file.operation === 'created')

      const warnings: string[] = []
      if (task.commandSummary.ranCommands && task.commandSummary.untrackedDiffCount > 0) {
        warnings.push(task.commandSummary.notice ?? TASK_ROLLBACK_COMMAND_UNTRACKED_NOTICE)
      }
      if (customerModifiedFiles.length > 0) {
        warnings.push(`有 ${customerModifiedFiles.length} 个文件在你完成任务后又被手动改过，需逐个确认保留还是覆盖。`)
      }
      if (cascadedLaterAiFiles.length > 0) {
        warnings.push(`有 ${cascadedLaterAiFiles.length} 个文件后续又被其他 AI 改过，只退回这一项会把后续 AI 的改动一起撤销。`)
      }
      if (recycleBinFiles.length > 0) {
        warnings.push(`将新建的 ${recycleBinFiles.length} 个文件移入系统回收站，请确认后执行。`)
      }
      if (task.nonRollbackableExternalItems.length > 0 && input.scope === 'whole-task') {
        warnings.push(`另有 ${task.nonRollbackableExternalItems.length} 项文件夹外操作或已发出内容无法退回。`)
      }

      const expiresAtMs = nowMs() + ROLLBACK_PREVIEW_TTL_MS
      const previewId = `rb-prev-${++previewSeq}`
      previewsById.set(previewId, {
        previewId,
        ownerSlotId: auth.slotId,
        sessionRevision: auth.lease.sessionRevision,
        taskId: task.taskId,
        scope: input.scope,
        fileChangeId: input.scope === 'single-file' ? input.fileChangeId! : null,
        rollbackRecordId: input.scope === 'retry-failed' ? input.rollbackRecordId! : null,
        retryFileChangeIds: normalizedRetryIds,
        expiresAtMs,
        taskMutationVersion: task.mutationVersion,
        rollbackableIds: rollbackableFiles.map((file) => file.fileChangeId),
        customerModifiedIds: customerModifiedFiles.map((file) => file.fileChangeId),
        cascadedLaterAiIds: cascadedLaterAiFiles.map((file) => file.fileChangeId),
        recycleBinIds: recycleBinFiles.map((file) => file.fileChangeId),
        consumed: false,
      })

      const expiresAt = new Date(expiresAtMs).toISOString()
      const previewResult: TaskRollbackPreviewResult = {
        previewId,
        taskId: task.taskId,
        scope: input.scope,
        canProceed: true,
        rollbackableFiles: rollbackableFiles.map(cloneFileItem),
        nonRollbackableFiles: nonRollbackableFiles.map(cloneFileItem),
        customerModifiedFiles: customerModifiedFiles.map(cloneFileItem),
        cascadedLaterAiFiles: cascadedLaterAiFiles.map(cloneFileItem),
        recycleBinFiles: recycleBinFiles.map(cloneFileItem),
        warnings,
        expiresAt,
      }
      return uiOk(previewResult)
    },

    async executeRollback(input: TaskRollbackExecuteInput) {
      const auth = requireCurrentLease()
      if (!auth.ok) return auth.error
      if (
        !input
        || !isNonEmptyString(input.taskId)
        || !isNonEmptyString(input.previewId)
        || (input.scope !== 'whole-task' && input.scope !== 'single-file' && input.scope !== 'retry-failed')
      ) {
        return uiErr('INVALID_INPUT', '执行退回参数无效。')
      }
      if (input.scope === 'single-file' && !isNonEmptyString(input.fileChangeId)) {
        return uiErr('INVALID_INPUT', '单文件退回必须指定文件改动编号。')
      }
      if (input.scope === 'retry-failed' && !isNonEmptyString(input.rollbackRecordId)) {
        return uiErr('INVALID_INPUT', '重试失败文件时必须指定退回记录编号。')
      }
      const retryParsed = parseRetryIds(input.retryFileChangeIds)
      if (!retryParsed.ok) return retryParsed.error

      const issued = previewsById.get(input.previewId)
      const currentMs = nowMs()
      let retryMismatch = false
      if (issued && issued.scope === 'retry-failed') {
        if (input.rollbackRecordId !== issued.rollbackRecordId) {
          retryMismatch = true
        } else if (retryParsed.ids !== null && !arraysEqual(retryParsed.ids, issued.retryFileChangeIds)) {
          retryMismatch = true
        }
      }

      if (
        !issued
        || issued.consumed
        || currentMs >= issued.expiresAtMs
        || issued.ownerSlotId !== auth.slotId
        || issued.sessionRevision !== auth.lease.sessionRevision
        || issued.taskId !== input.taskId
        || issued.scope !== input.scope
        || issued.fileChangeId !== (input.scope === 'single-file' ? input.fileChangeId : null)
        || retryMismatch
      ) {
        return uiErr('PREVIEW_INVALID_OR_EXPIRED', '这份确认已经过期，请重新查看要退回的文件。', {
          retryable: true,
          actionHint: 'retry',
        })
      }

      const task = findTask(auth.lease, input.taskId)
      if (!task) {
        return uiErr('TASK_NOT_FOUND', '未找到对应的任务记录。')
      }
      if (task.taskStatus === 'running') {
        return uiErr('TASK_STILL_RUNNING', '任务还在运行中，请先停止或等它做完后再退回。')
      }
      if (task.mutationVersion !== issued.taskMutationVersion) {
        return uiErr('PREVIEW_INVALID_OR_EXPIRED', '文件状态刚刚有变化，请重新查看要退回的文件。', {
          retryable: true,
          actionHint: 'retry',
        })
      }

      const parsedChoices = parseCustomerChoices(input.customerFileChoices)
      if (!parsedChoices.ok) return parsedChoices.error
      const customerChoices = parsedChoices.map

      for (const customerFileId of issued.customerModifiedIds) {
        if (!customerChoices.has(customerFileId)) {
          return uiErr(
            'CUSTOMER_FILE_CHOICE_REQUIRED',
            '存在你在任务后自己改过的文件，请先逐个选择「保留我的修改」还是「退回覆盖」。',
          )
        }
      }

      const rollbackableTargetSet = new Set(issued.rollbackableIds)
      const targetFiles = input.scope === 'single-file'
        ? task.files.filter((file) => file.fileChangeId === input.fileChangeId)
        : input.scope === 'retry-failed'
          ? task.files.filter((file) => rollbackableTargetSet.has(file.fileChangeId))
          : task.files

      if (input.scope === 'single-file' && targetFiles.length === 0) {
        return uiErr('FILE_CHANGE_NOT_FOUND', '未找到对应的文件改动记录。')
      }
      if (input.scope === 'single-file' && (!targetFiles[0].canRollback || targetFiles[0].rollbackStatus === 'rolled-back')) {
        return uiErr('FILE_NOT_ROLLBACKABLE', targetFiles[0].cannotRollbackReason ?? '该文件无法退回。')
      }

      const toRestore: TaskRollbackFileItem[] = []
      const skippedFileChangeIds: string[] = []
      for (const file of targetFiles) {
        if (!rollbackableTargetSet.has(file.fileChangeId)) {
          skippedFileChangeIds.push(file.fileChangeId)
          continue
        }
        if (file.modifiedByCustomerAfterTask && customerChoices.get(file.fileChangeId) === 'skip') {
          skippedFileChangeIds.push(file.fileChangeId)
          continue
        }
        toRestore.push(file)
      }

      if (toRestore.length === 0) {
        return uiErr('NOTHING_TO_ROLLBACK', '所有可退文件均选择了保留现状，没有可执行的退回操作。')
      }

      const cascadeFiles = toRestore.filter((file) => file.subsequentAiEdits.length > 0)
      if (cascadeFiles.length > 0 && input.confirmCascadeLaterAiEdits !== true) {
        return uiErr(
          'CASCADE_CONFIRMATION_REQUIRED',
          '有文件后续又被其他 AI 改过，只退回这一项会把后续 AI 的改动一起抹掉，请先确认后再执行。',
        )
      }

      const recycleBinCandidates = toRestore.filter((file) => file.operation === 'created')
      if (recycleBinCandidates.length > 0 && input.confirmRecycleBinDelete !== true) {
        return uiErr(
          'RECYCLE_BIN_CONFIRMATION_REQUIRED',
          '本次退回会将任务新建的文件移入系统回收站，请先点头确认。',
        )
      }

      // 所有前置校验全过再消费本次确认并执行落盘（校验失败不消耗确认）。
      issued.consumed = true
      const ts = nowIso()

      const succeededIds = new Set<string>()
      const failedFiles: TaskRollbackFailedFile[] = []
      const preRollbackByFileId: Record<
        string,
        {
          readonly canRollback: boolean
          readonly cannotRollbackCode: TaskRollbackFileItem['cannotRollbackCode']
          readonly cannotRollbackReason: string | null
          readonly rollbackStatus: TaskRollbackFileItem['rollbackStatus']
          readonly preRollbackContent: string
        }
      > = {}

      for (const file of toRestore) {
        const failure = task.fileFailures.get(file.fileChangeId)
        if (failure && (failure.applyTo === 'rollback' || failure.applyTo === 'both')) {
          failedFiles.push({
            fileChangeId: file.fileChangeId,
            displayName: file.displayName,
            relativeLocation: file.relativeLocation,
            reasonCode: failure.reasonCode,
            reasonMessage: failure.reasonMessage,
            retryable: failure.retryable,
          })
        } else {
          succeededIds.add(file.fileChangeId)
        }
      }

      task.files = task.files.map((file) => {
        if (!succeededIds.has(file.fileChangeId)) return file
        preRollbackByFileId[file.fileChangeId] = {
          canRollback: file.canRollback,
          cannotRollbackCode: file.cannotRollbackCode,
          cannotRollbackReason: file.cannotRollbackReason,
          rollbackStatus: file.rollbackStatus,
          preRollbackContent: task.simulatedFileContents.get(file.fileChangeId) ?? `task-output:${file.relativeLocation}`,
        }
        task.simulatedFileContents.set(file.fileChangeId, `rolled-back:${file.relativeLocation}`)
        return {
          ...file,
          canRollback: false,
          cannotRollbackCode: 'already-rolled-back',
          cannotRollbackReason: '该改动已退回，如需恢复可在退回历史里撤销本次退回。',
          rollbackStatus: 'rolled-back',
          updatedAt: ts,
        }
      })

      if (succeededIds.size > 0) {
        for (const prevEntry of task.rollbackHistory) {
          if (prevEntry.summary.failedFiles.length === 0) continue
          const remaining = prevEntry.summary.failedFiles.filter((item) => !succeededIds.has(item.fileChangeId))
          prevEntry.summary = {
            ...prevEntry.summary,
            failedFiles: remaining,
            canRetryFailedFiles: remaining.some((item) => item.retryable),
          }
        }
      }

      const affectedFileChangeIds = toRestore
        .filter((file) => succeededIds.has(file.fileChangeId))
        .map((file) => file.fileChangeId)
      const recycleBinFileChangeIds = recycleBinCandidates
        .filter((file) => succeededIds.has(file.fileChangeId))
        .map((file) => file.fileChangeId)
      const outcome = classifyExecutionOutcome(affectedFileChangeIds.length, failedFiles.length)
      const canUndoRollback = affectedFileChangeIds.length > 0

      const recordSummary: TaskRollbackRecordSummary = {
        rollbackRecordId: `rb-rec-${++rollbackRecordSeq}`,
        taskId: task.taskId,
        scope: input.scope,
        outcome,
        affectedFileChangeIds,
        skippedFileChangeIds,
        recycleBinFileChangeIds,
        failedFiles: cloneFailedFiles(failedFiles),
        canRetryFailedFiles: failedFiles.some((item) => item.retryable),
        canUndoRollback,
        undoUnavailableReason: canUndoRollback ? null : '本次没有成功退回任何文件，无需撤销。',
        undone: false,
        undoOutcome: null,
        undoFailedFiles: [],
        canRetryUndoFailedFiles: false,
        createdAt: ts,
      }

      task.rollbackHistory.push({
        summary: recordSummary,
        remainingUndoFileIds: [...affectedFileChangeIds],
        accumulatedUndoRestoredIds: [],
        accumulatedUndoSkippedIds: [],
        preRollbackByFileId,
      })
      task.updatedAt = ts
      task.mutationVersion += 1

      let customerNotice: string
      if (outcome === 'all-failed') {
        customerNotice = `本次有 ${failedFiles.length} 个文件未能退回，请查看原因处理后单独再试。`
      } else if (outcome === 'partial-succeeded') {
        customerNotice = `已退回 ${affectedFileChangeIds.length} 个文件，另有 ${failedFiles.length} 个文件没做成，处理后可对失败项单独再试。`
      } else if (recycleBinFileChangeIds.length > 0) {
        customerNotice = `已退回 ${affectedFileChangeIds.length} 项文件改动（其中 ${recycleBinFileChangeIds.length} 个新建文件已移入系统回收站，退前副本已保留）。`
      } else {
        customerNotice = `已退回 ${affectedFileChangeIds.length} 项文件改动，退前副本已保留以供撤销退回。`
      }

      const snapshot = toTaskSnapshot(task)
      const result: TaskRollbackExecuteResult = {
        outcome,
        record: cloneRecordSummary(recordSummary),
        restoredFileChangeIds: affectedFileChangeIds,
        skippedFileChangeIds,
        recycleBinFileChangeIds,
        failedFiles: cloneFailedFiles(failedFiles),
        snapshot,
        customerNotice,
      }
      emit({ type: 'rollback-completed', sessionRevision: auth.lease.sessionRevision, result })
      emit({ type: 'task-updated', sessionRevision: auth.lease.sessionRevision, snapshot })
      return uiOk(result)
    },

    async undoRollback(input: TaskUndoRollbackInput) {
      const auth = requireCurrentLease()
      if (!auth.ok) return auth.error
      if (!input || !isNonEmptyString(input.taskId) || !isNonEmptyString(input.rollbackRecordId)) {
        return uiErr('INVALID_INPUT', '请提供有效的任务编号与退回记录编号。')
      }
      const parsedChoices = parseCustomerChoices(input.customerFileChoices)
      if (!parsedChoices.ok) return parsedChoices.error
      const retryParsed = parseRetryIds(input.retryFileChangeIds)
      if (!retryParsed.ok) return retryParsed.error

      const task = findTask(auth.lease, input.taskId)
      if (!task) {
        return uiErr('TASK_NOT_FOUND', '未找到对应的任务记录。')
      }
      const historyEntry = task.rollbackHistory.find(
        (entry) => entry.summary.rollbackRecordId === input.rollbackRecordId,
      )
      if (!historyEntry) {
        return uiErr('ROLLBACK_RECORD_NOT_FOUND', '未找到对应的退回记录。')
      }
      if (historyEntry.summary.undone) {
        return uiErr('ROLLBACK_ALREADY_UNDONE', '这次退回已经撤销过，不能重复撤销。')
      }
      if (!historyEntry.summary.canUndoRollback) {
        return uiErr(
          'ROLLBACK_CANNOT_BE_UNDONE',
          historyEntry.summary.undoUnavailableReason ?? '这次退回的退前副本不可用，无法撤销。',
        )
      }

      const remainingSet = new Set(historyEntry.remainingUndoFileIds)
      let undoTargetIds: string[]
      if (retryParsed.ids !== null) {
        const retryableUndoSet = new Set(
          historyEntry.summary.undoFailedFiles.filter((file) => file.retryable).map((file) => file.fileChangeId),
        )
        for (const id of retryParsed.ids) {
          if (!retryableUndoSet.has(id) || !remainingSet.has(id)) {
            return uiErr('INVALID_INPUT', '指定重试的文件不在本次可重试的撤销失败清单中。')
          }
        }
        undoTargetIds = [...retryParsed.ids]
      } else {
        undoTargetIds = [...historyEntry.remainingUndoFileIds]
      }

      const targetIdSet = new Set(undoTargetIds)
      const targetFiles = task.files.filter((file) => targetIdSet.has(file.fileChangeId))
      const customerModifiedFiles = targetFiles.filter((file) => file.modifiedByCustomerAfterRollback)
      const customerChoices = parsedChoices.map

      const missingChoiceFiles = customerModifiedFiles.filter((file) => !customerChoices.has(file.fileChangeId))
      if (missingChoiceFiles.length > 0) {
        return uiOk({
          executed: false,
          requiresCustomerChoice: true,
          customerModifiedFiles: customerModifiedFiles.map(cloneFileItem),
          undoneRecord: cloneRecordSummary(historyEntry.summary),
          snapshot: toTaskSnapshot(task),
          customerNotice: '有文件在退回后又被你手动改过，请逐个选择「保留我的修改」还是「覆盖恢复」，未选前不会改动任何文件。',
        })
      }

      const toRestoreFiles: TaskRollbackFileItem[] = []
      const skippedFileChangeIds: string[] = []
      for (const file of targetFiles) {
        if (file.modifiedByCustomerAfterRollback && customerChoices.get(file.fileChangeId) === 'skip') {
          skippedFileChangeIds.push(file.fileChangeId)
          continue
        }
        toRestoreFiles.push(file)
      }

      if (toRestoreFiles.length === 0 && historyEntry.accumulatedUndoRestoredIds.length === 0) {
        return uiErr('NOTHING_TO_ROLLBACK', '所有文件都选择了保留你的改动，没有需要覆盖恢复的文件。')
      }

      const ts = nowIso()
      const succeededRestoreIds = new Set<string>()
      const failedFiles: TaskRollbackFailedFile[] = []

      for (const file of toRestoreFiles) {
        const failure = task.fileFailures.get(file.fileChangeId)
        if (failure && (failure.applyTo === 'undo' || failure.applyTo === 'both')) {
          failedFiles.push({
            fileChangeId: file.fileChangeId,
            displayName: file.displayName,
            relativeLocation: file.relativeLocation,
            reasonCode: failure.reasonCode,
            reasonMessage: failure.reasonMessage,
            retryable: failure.retryable,
          })
        } else {
          succeededRestoreIds.add(file.fileChangeId)
        }
      }

      task.files = task.files.map((file) => {
        if (!succeededRestoreIds.has(file.fileChangeId)) return file
        const prior = historyEntry.preRollbackByFileId[file.fileChangeId]
        task.simulatedFileContents.set(
          file.fileChangeId,
          prior ? prior.preRollbackContent : `task-output:${file.relativeLocation}`,
        )
        return {
          ...file,
          canRollback: prior ? prior.canRollback : true,
          cannotRollbackCode: prior ? prior.cannotRollbackCode : null,
          cannotRollbackReason: prior ? prior.cannotRollbackReason : null,
          modifiedByCustomerAfterRollback: false,
          customerModifiedAfterRollbackNotice: null,
          rollbackStatus: 'restored-after-undo',
          updatedAt: ts,
        }
      })

      const restoredIdsThisCall = toRestoreFiles
        .filter((file) => succeededRestoreIds.has(file.fileChangeId))
        .map((file) => file.fileChangeId)

      const settledThisCall = new Set([...restoredIdsThisCall, ...skippedFileChangeIds])
      historyEntry.remainingUndoFileIds = historyEntry.remainingUndoFileIds.filter((id) => !settledThisCall.has(id))
      for (const id of restoredIdsThisCall) {
        if (!historyEntry.accumulatedUndoRestoredIds.includes(id)) {
          historyEntry.accumulatedUndoRestoredIds.push(id)
        }
      }
      for (const id of skippedFileChangeIds) {
        if (!historyEntry.accumulatedUndoSkippedIds.includes(id)) {
          historyEntry.accumulatedUndoSkippedIds.push(id)
        }
      }

      // 合并仍在等待重试的其他未完成失败文件（例如部分指定 retryFileChangeIds 时保留另一项失败项）。
      const failedIdSetThisCall = new Set(failedFiles.map((item) => item.fileChangeId))
      const carriedFailedFiles = historyEntry.summary.undoFailedFiles.filter(
        (item) => historyEntry.remainingUndoFileIds.includes(item.fileChangeId) && !failedIdSetThisCall.has(item.fileChangeId),
      )
      const activeUndoFailedFiles = [...failedFiles, ...carriedFailedFiles]
      const outcome = classifyExecutionOutcome(restoredIdsThisCall.length, activeUndoFailedFiles.length)
      const allSettled = historyEntry.remainingUndoFileIds.length === 0

      historyEntry.summary = {
        ...historyEntry.summary,
        canUndoRollback: !allSettled,
        undoUnavailableReason: allSettled ? '本次退回已被撤销，已按退前副本恢复。' : null,
        undone: allSettled,
        undoOutcome: allSettled ? 'all-succeeded' : outcome,
        undoFailedFiles: cloneFailedFiles(activeUndoFailedFiles),
        canRetryUndoFailedFiles: activeUndoFailedFiles.some((item) => item.retryable),
      }
      task.updatedAt = ts
      task.mutationVersion += 1

      let customerNotice: string
      if (outcome === 'all-failed') {
        customerNotice = `本次撤销退回有 ${activeUndoFailedFiles.length} 个文件未能恢复，请查看原因处理后再试。`
      } else if (outcome === 'partial-succeeded') {
        customerNotice = `已恢复 ${restoredIdsThisCall.length} 个文件，另有 ${activeUndoFailedFiles.length} 个文件没做成，处理后可对失败项单独再试。`
      } else if (skippedFileChangeIds.length > 0) {
        customerNotice = `已恢复 ${restoredIdsThisCall.length} 项文件至退前状态，已按你的选择跳过 ${skippedFileChangeIds.length} 个手改文件。`
      } else {
        customerNotice = `已撤销退回并将 ${restoredIdsThisCall.length} 项文件恢复至退回前留存的副本状态。`
      }

      const snapshot = toTaskSnapshot(task)
      const result: Extract<TaskUndoRollbackResult, { readonly executed: true }> = {
        executed: true,
        requiresCustomerChoice: false,
        outcome,
        undoneRecord: cloneRecordSummary(historyEntry.summary),
        restoredToPreRollbackFileChangeIds: restoredIdsThisCall,
        skippedFileChangeIds,
        failedFiles: cloneFailedFiles(activeUndoFailedFiles),
        customerModifiedFiles: customerModifiedFiles.map(cloneFileItem),
        snapshot,
        customerNotice,
      }
      emit({ type: 'rollback-undone', sessionRevision: auth.lease.sessionRevision, result })
      emit({ type: 'task-updated', sessionRevision: auth.lease.sessionRevision, snapshot })
      return uiOk(result)
    },

    async listReviewCandidates(input) {
      const auth = requireCurrentLease()
      if (!auth.ok) return auth.error
      if (!input || !isNonEmptyString(input.taskId)) {
        return uiErr('INVALID_INPUT', '请提供有效的任务编号。')
      }
      const task = findTask(auth.lease, input.taskId)
      if (!task) {
        return uiErr('TASK_NOT_FOUND', '未找到对应的任务记录。')
      }

      invalidateCandidatesForTask(auth.slotId, task.taskId)
      const reviewedIds = new Set(task.reviews.map((review) => review.reviewerProviderId))

      const candidates: TaskReviewCandidate[] = DEFAULT_REVIEWERS.map((entry) => {
        const override = reviewerOverrides.get(entry.providerId)
        const available = override?.available ?? true
        const unavailableReason = available ? null : (override?.unavailableReason ?? '该 AI 当前不可用于复查。')
        const candidateId = `rv-cand-${++reviewCandidateSeq}`
        reviewCandidatesById.set(candidateId, {
          candidateId,
          ownerSlotId: auth.slotId,
          sessionRevision: auth.lease.sessionRevision,
          taskId: task.taskId,
          providerId: entry.providerId,
          displayName: entry.displayName,
          billingSourceKind: entry.billingSourceKind,
          consumed: false,
        })
        return {
          candidateId,
          providerId: entry.providerId,
          displayName: entry.displayName,
          billingSourceKind: entry.billingSourceKind,
          isSameAsTaskExecutor: entry.providerId === task.executedByProviderId,
          alreadyReviewedThisTask: reviewedIds.has(entry.providerId),
          available,
          unavailableReason,
        }
      })
      return uiOk(candidates)
    },

    async requestReview(input: TaskRequestReviewInput) {
      const auth = requireCurrentLease()
      if (!auth.ok) return auth.error
      if (!input || !isNonEmptyString(input.taskId) || !isNonEmptyString(input.candidateId)) {
        return uiErr('INVALID_INPUT', '发起检查参数无效。')
      }
      const task = findTask(auth.lease, input.taskId)
      if (!task) {
        return uiErr('TASK_NOT_FOUND', '未找到对应的任务记录。')
      }
      const candidate = reviewCandidatesById.get(input.candidateId)
      if (
        !candidate
        || candidate.consumed
        || candidate.ownerSlotId !== auth.slotId
        || candidate.sessionRevision !== auth.lease.sessionRevision
        || candidate.taskId !== task.taskId
      ) {
        return uiErr('CANDIDATE_INVALID_OR_EXPIRED', '这个 AI 现在不能用来检查，请重新选择。', {
          retryable: true,
          actionHint: 'retry',
        })
      }

      const override = reviewerOverrides.get(candidate.providerId)
      if (override?.available === false) {
        return uiErr('REVIEWER_UNAVAILABLE', override.unavailableReason ?? '这个 AI 现在不能用来检查，请重新选择。')
      }

      candidate.consumed = true
      const ts = nowIso()
      const round = task.reviews.length + 1
      const firstRollbackableFile = task.files.find((file) => file.canRollback) ?? task.files[0] ?? null
      const defaultVerdict: TaskReviewVerdict =
        override?.verdict
        ?? (candidate.providerId !== task.executedByProviderId ? 'passed' : 'needs-changes')
      const inFlight = defaultVerdict === 'pending' || defaultVerdict === 'running'
      const defaultReason =
        override?.reason
        ?? (defaultVerdict === 'pending'
          ? '正在等待开始检查，停止后不会继续使用额度。'
          : defaultVerdict === 'running'
            ? `${candidate.displayName} 正在检查这次任务改动。`
            : defaultVerdict === 'passed'
              ? `${candidate.displayName} 复核通过，文件改动与任务目标一致，可放心保留。`
              : defaultVerdict === 'stopped'
                ? '已手动停止这次检查。'
                : `${candidate.displayName} 建议再补一处核对后再确认通过。`)
      const defaultIssues: readonly TaskReviewIssue[] =
        override?.issues
        ?? (!inFlight && defaultVerdict === 'needs-changes' && firstRollbackableFile
          ? [
              {
                issueId: `iss-gen-${reviewSeq + 1}`,
                fileChangeId: firstRollbackableFile.fileChangeId,
                locationLabel: firstRollbackableFile.relativeLocation,
                severity: 'must-fix',
                summary: input.focusNote?.trim()
                  ? `重点核对未闭环（${input.focusNote.trim()}）`
                  : '边界检查仍建议补齐一次',
                suggestion: '补充对应内容后可再次点选另一家 AI 复核。',
              },
            ]
          : [])

      const review: TaskReviewRecord = {
        reviewId: `rev-${++reviewSeq}`,
        taskId: task.taskId,
        round,
        reviewerProviderId: candidate.providerId,
        reviewerDisplayName: candidate.displayName,
        billingSourceKind: candidate.billingSourceKind,
        verdict: defaultVerdict,
        reason: defaultReason,
        issues: defaultIssues.map((issue) => ({ ...issue })),
        createdAt: ts,
        completedAt: inFlight ? null : ts,
      }
      task.reviews.push(review)
      task.updatedAt = ts
      task.mutationVersion += 1

      const snapshot = toTaskSnapshot(task)
      const result: TaskRequestReviewResult = {
        review: cloneReviewRecord(review),
        snapshot,
      }
      emit({
        type: 'review-updated',
        sessionRevision: auth.lease.sessionRevision,
        taskId: task.taskId,
        review: cloneReviewRecord(review),
        snapshot,
      })
      emit({ type: 'task-updated', sessionRevision: auth.lease.sessionRevision, snapshot })
      return uiOk(result)
    },

    async stopReview(input: TaskStopReviewInput) {
      const auth = requireCurrentLease()
      if (!auth.ok) return auth.error
      if (!input || !isNonEmptyString(input.taskId) || !isNonEmptyString(input.reviewId)) {
        return uiErr('INVALID_INPUT', '请提供有效的任务编号与检查记录编号。')
      }
      const task = findTask(auth.lease, input.taskId)
      if (!task) {
        return uiErr('TASK_NOT_FOUND', '未找到对应的任务记录。')
      }
      const idx = task.reviews.findIndex((review) => review.reviewId === input.reviewId)
      if (idx < 0) {
        return uiErr('REVIEW_NOT_FOUND', '未找到对应的检查记录。')
      }
      const existing = task.reviews[idx]
      if (existing.verdict !== 'pending' && existing.verdict !== 'running') {
        return uiErr('REVIEW_NOT_STOPPABLE', '这次检查已经结束或已经停止，无法再停止。')
      }

      const ts = nowIso()
      const stoppedReview: TaskReviewRecord = {
        ...existing,
        verdict: 'stopped',
        reason: '已手动停止这次检查。',
        issues: [],
        completedAt: ts,
      }
      task.reviews[idx] = stoppedReview
      task.updatedAt = ts
      task.mutationVersion += 1

      const snapshot = toTaskSnapshot(task)
      const result: TaskStopReviewResult = {
        review: cloneReviewRecord(stoppedReview),
        snapshot,
        customerNotice: '已停止这次 AI 检查，不算通过也不算不通过。',
      }
      emit({
        type: 'review-updated',
        sessionRevision: auth.lease.sessionRevision,
        taskId: task.taskId,
        review: cloneReviewRecord(stoppedReview),
        snapshot,
      })
      emit({ type: 'task-updated', sessionRevision: auth.lease.sessionRevision, snapshot })
      return uiOk(result)
    },

    async getReviews(input) {
      const auth = requireCurrentLease()
      if (!auth.ok) return auth.error
      if (!input || !isNonEmptyString(input.taskId)) {
        return uiErr('INVALID_INPUT', '请提供有效的任务编号。')
      }
      const task = findTask(auth.lease, input.taskId)
      if (!task) {
        return uiErr('TASK_NOT_FOUND', '未找到对应的任务记录。')
      }
      return uiOk(task.reviews.map(cloneReviewRecord))
    },

    subscribe(listener) {
      listeners.add(listener)
      const unsubscribe: UiUnsubscribe = () => {
        listeners.delete(listener)
      }
      return unsubscribe
    },
  }

  return {
    service,
    resetStateForAccountSwitch(previousRevision) {
      for (const preview of previewsById.values()) {
        if (preview.sessionRevision === previousRevision) preview.consumed = true
      }
      for (const candidate of reviewCandidatesById.values()) {
        if (candidate.sessionRevision === previousRevision) candidate.consumed = true
      }
    },
    broadcastAccountReset(lease, targetRevision) {
      for (const listener of [...listeners]) {
        listener({ type: 'account-scope-reset', sessionRevision: targetRevision, lease })
      }
    },
    upsertSyntheticTask(snapshot) {
      const slotId = `${snapshot.owner.siteId}:${snapshot.owner.userId}`
      let list = tasksBySlot.get(slotId)
      if (!list) {
        list = createSeedTasksForSlot(snapshot.owner.siteId, snapshot.owner.userId, nowIso())
        tasksBySlot.set(slotId, list)
      }
      const clonedFiles = snapshot.files.map(cloneFileItem)
      const state: InternalTaskState = {
        taskId: snapshot.taskId,
        projectId: snapshot.projectId,
        conversationId: snapshot.conversationId,
        owner: { ...snapshot.owner },
        title: snapshot.title,
        executedByProviderId: snapshot.executedByProviderId,
        executedByDisplayName: snapshot.executedByDisplayName,
        taskStatus: snapshot.taskStatus,
        interruptionProgress: { ...snapshot.interruptionProgress },
        commandSummary: { ...snapshot.commandSummary },
        files: clonedFiles,
        nonRollbackableExternalItems: snapshot.nonRollbackableExternalItems.map((item) => ({ ...item })),
        rollbackHistory: snapshot.rollbackHistory.map((summary) => ({
          summary: cloneRecordSummary(summary),
          remainingUndoFileIds: [...summary.affectedFileChangeIds],
          accumulatedUndoRestoredIds: [],
          accumulatedUndoSkippedIds: [],
          preRollbackByFileId: {},
        })),
        reviews: snapshot.reviews.map(cloneReviewRecord),
        updatedAt: snapshot.updatedAt,
        mutationVersion: 1,
        simulatedFileContents: createInitialFileContents(clonedFiles),
        fileFailures: new Map(),
      }
      const existingIndex = list.findIndex((item) => item.taskId === snapshot.taskId)
      if (existingIndex >= 0) {
        state.mutationVersion = list[existingIndex].mutationVersion + 1
        list[existingIndex] = state
      } else {
        list.unshift(state)
      }
    },
    setReviewerOutcome(providerId, outcome) {
      if (outcome === null) {
        reviewerOverrides.delete(providerId)
      } else {
        reviewerOverrides.set(providerId, outcome)
      }
    },
    markFileModifiedByCustomerAfterRollback(taskId, fileChangeId, contentLabel, notice) {
      const task = findTaskInActiveSlot(taskId)
      if (!task) {
        throw new Error(`Task not found in active slot: ${taskId}`)
      }
      const idx = task.files.findIndex((file) => file.fileChangeId === fileChangeId)
      if (idx < 0) {
        throw new Error(`File change not found: ${fileChangeId}`)
      }
      const ts = nowIso()
      task.files[idx] = {
        ...task.files[idx],
        modifiedByCustomerAfterRollback: true,
        customerModifiedAfterRollbackNotice:
          notice ?? '你在退回后又手动改过这个文件，请决定保留自己的改动还是覆盖恢复。',
        updatedAt: ts,
      }
      task.simulatedFileContents.set(
        fileChangeId,
        contentLabel ?? `customer-after-rollback:${task.files[idx].relativeLocation}`,
      )
      task.updatedAt = ts
      task.mutationVersion += 1
    },
    getSimulatedFileContent(taskId, fileChangeId) {
      const task = findTaskInActiveSlot(taskId)
      if (!task) return null
      return task.simulatedFileContents.get(fileChangeId) ?? null
    },
    setFileOperationFailure(taskId, fileChangeId, failure) {
      const task = findTaskInActiveSlot(taskId)
      if (!task) {
        throw new Error(`Task not found in active slot: ${taskId}`)
      }
      if (failure === null) {
        task.fileFailures.delete(fileChangeId)
        return
      }
      task.fileFailures.set(fileChangeId, {
        reasonCode: failure.reasonCode,
        reasonMessage: failure.reasonMessage ?? FAILURE_DEFAULT_MESSAGES[failure.reasonCode],
        retryable: failure.retryable ?? true,
        applyTo: failure.applyTo ?? 'both',
      })
    },
    deliverLateReviewResult(input) {
      const lease = reader.getLease()
      if (!lease || lease.siteId !== reader.getSiteId()) return false
      if (input.sessionRevision !== undefined && input.sessionRevision !== reader.getSessionRevision()) {
        return false
      }
      const task = findTask(lease, input.taskId)
      if (!task) return false
      const idx = task.reviews.findIndex((review) => review.reviewId === input.reviewId)
      if (idx < 0) return false
      const existing = task.reviews[idx]
      if (existing.verdict !== 'pending' && existing.verdict !== 'running') {
        return false
      }
      const ts = nowIso()
      const updatedReview: TaskReviewRecord = {
        ...existing,
        verdict: input.verdict,
        reason: input.reason ?? existing.reason,
        issues: input.issues ? input.issues.map((issue) => ({ ...issue })) : [],
        completedAt: ts,
      }
      task.reviews[idx] = updatedReview
      task.updatedAt = ts
      task.mutationVersion += 1
      const snapshot = toTaskSnapshot(task)
      const rev = reader.getSessionRevision()
      emit({
        type: 'review-updated',
        sessionRevision: rev,
        taskId: task.taskId,
        review: cloneReviewRecord(updatedReview),
        snapshot,
      })
      emit({ type: 'task-updated', sessionRevision: rev, snapshot })
      return true
    },
  }
}
