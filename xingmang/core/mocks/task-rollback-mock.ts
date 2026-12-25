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
  type TaskRollbackDomainEvent,
  type TaskRollbackDomainService,
  type TaskRollbackErrorCode,
  type TaskRollbackExecuteInput,
  type TaskRollbackExecuteResult,
  type TaskRollbackFileItem,
  type TaskRollbackListTasksInput,
  type TaskRollbackPreviewInput,
  type TaskRollbackPreviewResult,
  type TaskRollbackRecordSummary,
  type TaskRollbackSnapshot,
  type TaskRollbackTaskListPage,
  type TaskRollbackTaskSummary,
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

export interface MockTaskRollbackStateReader {
  getLease(): UiAccountLease | null
  getSiteId(): UiSiteId
  getSessionRevision(): number
  now?(): Date
}

interface InternalRollbackHistoryEntry {
  summary: TaskRollbackRecordSummary
  readonly preRollbackByFileId: Readonly<
    Record<
      string,
      {
        readonly canRollback: boolean
        readonly cannotRollbackCode: TaskRollbackFileItem['cannotRollbackCode']
        readonly cannotRollbackReason: string | null
        readonly rollbackStatus: TaskRollbackFileItem['rollbackStatus']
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
}

interface IssuedRollbackPreview {
  readonly previewId: string
  readonly ownerSlotId: string
  readonly sessionRevision: number
  readonly taskId: string
  readonly scope: 'whole-task' | 'single-file'
  readonly fileChangeId: string | null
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

export interface MockTaskRollbackController {
  readonly service: TaskRollbackDomainService
  resetStateForAccountSwitch(previousRevision: number): void
  broadcastAccountReset(lease: UiAccountLease | null, targetRevision: number): void
  upsertSyntheticTask(snapshot: TaskRollbackSnapshot): void
  setReviewerOutcome(providerId: string, outcome: ReviewerOutcomeOverride | null): void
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
    rollbackHistory: state.rollbackHistory.map((entry) => ({
      ...entry.summary,
      affectedFileChangeIds: [...entry.summary.affectedFileChangeIds],
      skippedFileChangeIds: [...entry.summary.skippedFileChangeIds],
      recycleBinFileChangeIds: [...entry.summary.recycleBinFileChangeIds],
    })),
    latestReview,
    reviews: state.reviews.map(cloneReviewRecord),
  }
}

function createSeedTasksForSlot(siteId: UiSiteId, userId: number, nowIso: string): InternalTaskState[] {
  const owner = { siteId, userId } as const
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
    files: [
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
        subsequentAiEdits: [],
        oversizedBackupSkipped: false,
        sizeBytes: 18_432,
        rollbackStatus: 'active',
        updatedAt: nowIso,
      },
    ],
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
  }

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
    files: [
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
        subsequentAiEdits: [],
        oversizedBackupSkipped: false,
        sizeBytes: 2_560,
        rollbackStatus: 'active',
        updatedAt: nowIso,
      },
    ],
    nonRollbackableExternalItems: [],
    rollbackHistory: [],
    reviews: [],
    updatedAt: nowIso,
    mutationVersion: 1,
  }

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
    files: [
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
        subsequentAiEdits: [],
        oversizedBackupSkipped: false,
        sizeBytes: 1_536,
        rollbackStatus: 'active',
        updatedAt: nowIso,
      },
    ],
    nonRollbackableExternalItems: [],
    rollbackHistory: [],
    reviews: [],
    updatedAt: nowIso,
    mutationVersion: 1,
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

  function nowIso(): string {
    return (reader.now?.() ?? new Date()).toISOString()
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

  function invalidateCandidatesForTask(slotId: string, taskId: string): void {
    for (const entry of reviewCandidatesById.values()) {
      if (entry.ownerSlotId === slotId && entry.taskId === taskId) {
        entry.consumed = true
      }
    }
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
      if (!input || !isNonEmptyString(input.taskId) || (input.scope !== 'whole-task' && input.scope !== 'single-file')) {
        return uiErr('INVALID_INPUT', '退回预览参数无效。')
      }
      if (input.scope === 'single-file' && !isNonEmptyString(input.fileChangeId)) {
        return uiErr('INVALID_INPUT', '单文件退回必须指定文件改动编号。')
      }
      const task = findTask(auth.lease, input.taskId)
      if (!task) {
        return uiErr('TASK_NOT_FOUND', '未找到对应的任务记录。')
      }
      if (task.taskStatus === 'running') {
        return uiErr('TASK_STILL_RUNNING', '该任务还在运行中，请先停止或等它做完后再退回。')
      }

      let targetFiles: TaskRollbackFileItem[]
      if (input.scope === 'single-file') {
        const match = task.files.find((file) => file.fileChangeId === input.fileChangeId)
        if (!match) {
          return uiErr('FILE_CHANGE_NOT_FOUND', '未找到对应的文件改动记录。')
        }
        if (!match.canRollback || match.rollbackStatus === 'rolled-back') {
          return uiErr('FILE_NOT_ROLLBACKABLE', match.cannotRollbackReason ?? '该文件当前无法退回。')
        }
        targetFiles = [match]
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

      const previewId = `rb-prev-${++previewSeq}`
      previewsById.set(previewId, {
        previewId,
        ownerSlotId: auth.slotId,
        sessionRevision: auth.lease.sessionRevision,
        taskId: task.taskId,
        scope: input.scope,
        fileChangeId: input.scope === 'single-file' ? input.fileChangeId! : null,
        taskMutationVersion: task.mutationVersion,
        rollbackableIds: rollbackableFiles.map((file) => file.fileChangeId),
        customerModifiedIds: customerModifiedFiles.map((file) => file.fileChangeId),
        cascadedLaterAiIds: cascadedLaterAiFiles.map((file) => file.fileChangeId),
        recycleBinIds: recycleBinFiles.map((file) => file.fileChangeId),
        consumed: false,
      })

      const expiresAt = new Date((reader.now?.() ?? new Date()).getTime() + 5 * 60_000).toISOString()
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
        || (input.scope !== 'whole-task' && input.scope !== 'single-file')
      ) {
        return uiErr('INVALID_INPUT', '执行退回参数无效。')
      }
      if (input.scope === 'single-file' && !isNonEmptyString(input.fileChangeId)) {
        return uiErr('INVALID_INPUT', '单文件退回必须指定文件改动编号。')
      }

      const issued = previewsById.get(input.previewId)
      if (
        !issued
        || issued.consumed
        || issued.ownerSlotId !== auth.slotId
        || issued.sessionRevision !== auth.lease.sessionRevision
        || issued.taskId !== input.taskId
        || issued.scope !== input.scope
        || issued.fileChangeId !== (input.scope === 'single-file' ? input.fileChangeId : null)
      ) {
        return uiErr('PREVIEW_INVALID_OR_EXPIRED', '退回确认凭证已过期或与当前账号不符，请重新预览。', {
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
        return uiErr('PREVIEW_INVALID_OR_EXPIRED', '文件状态刚刚有变化，请重新预览后再退回。', {
          retryable: true,
          actionHint: 'retry',
        })
      }

      const customerChoices = new Map<string, 'overwrite' | 'skip'>()
      if (input.customerFileChoices !== undefined) {
        if (!Array.isArray(input.customerFileChoices)) {
          return uiErr('INVALID_INPUT', '手动修改文件的处理选择格式无效。')
        }
        for (const item of input.customerFileChoices) {
          if (
            !item
            || !isNonEmptyString(item.fileChangeId)
            || (item.decision !== 'overwrite' && item.decision !== 'skip')
            || customerChoices.has(item.fileChangeId)
          ) {
            return uiErr('INVALID_INPUT', '手动修改文件的处理选择存在重复或无效项。')
          }
          customerChoices.set(item.fileChangeId, item.decision)
        }
      }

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

      const recycleBinFiles = toRestore.filter((file) => file.operation === 'created')
      if (recycleBinFiles.length > 0 && input.confirmRecycleBinDelete !== true) {
        return uiErr(
          'RECYCLE_BIN_CONFIRMATION_REQUIRED',
          '本次退回会将任务新建的文件移入系统回收站，请先点头确认。',
        )
      }

      // 所有前置校验全过再消费凭证与落盘记录（失败绝不消耗用户刚开的合法预览凭证）。
      issued.consumed = true
      const ts = nowIso()
      const restoreIds = new Set(toRestore.map((file) => file.fileChangeId))
      const preRollbackByFileId: Record<
        string,
        {
          readonly canRollback: boolean
          readonly cannotRollbackCode: TaskRollbackFileItem['cannotRollbackCode']
          readonly cannotRollbackReason: string | null
          readonly rollbackStatus: TaskRollbackFileItem['rollbackStatus']
        }
      > = {}

      task.files = task.files.map((file) => {
        if (!restoreIds.has(file.fileChangeId)) return file
        preRollbackByFileId[file.fileChangeId] = {
          canRollback: file.canRollback,
          cannotRollbackCode: file.cannotRollbackCode,
          cannotRollbackReason: file.cannotRollbackReason,
          rollbackStatus: file.rollbackStatus,
        }
        return {
          ...file,
          canRollback: false,
          cannotRollbackCode: 'already-rolled-back',
          cannotRollbackReason: '该改动已退回，如需恢复可在退回历史里撤销本次退回。',
          rollbackStatus: 'rolled-back',
          updatedAt: ts,
        }
      })

      const affectedFileChangeIds = toRestore.map((file) => file.fileChangeId)
      const recycleBinFileChangeIds = recycleBinFiles.map((file) => file.fileChangeId)
      const recordSummary: TaskRollbackRecordSummary = {
        rollbackRecordId: `rb-rec-${++rollbackRecordSeq}`,
        taskId: task.taskId,
        scope: input.scope,
        affectedFileChangeIds,
        skippedFileChangeIds,
        recycleBinFileChangeIds,
        canUndoRollback: true,
        undoUnavailableReason: null,
        undone: false,
        createdAt: ts,
      }
      task.rollbackHistory.push({ summary: recordSummary, preRollbackByFileId })
      task.updatedAt = ts
      task.mutationVersion += 1

      const snapshot = toTaskSnapshot(task)
      const result: TaskRollbackExecuteResult = {
        record: {
          ...recordSummary,
          affectedFileChangeIds: [...recordSummary.affectedFileChangeIds],
          skippedFileChangeIds: [...recordSummary.skippedFileChangeIds],
          recycleBinFileChangeIds: [...recordSummary.recycleBinFileChangeIds],
        },
        restoredFileChangeIds: affectedFileChangeIds,
        skippedFileChangeIds,
        recycleBinFileChangeIds,
        snapshot,
        customerNotice:
          recycleBinFileChangeIds.length > 0
            ? `已退回 ${affectedFileChangeIds.length} 项文件改动（其中 ${recycleBinFileChangeIds.length} 个新建文件已移入系统回收站，退前副本已保留）。`
            : `已退回 ${affectedFileChangeIds.length} 项文件改动，退前副本已保留以供撤销退回。`,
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

      const ts = nowIso()
      const affected = new Set(historyEntry.summary.affectedFileChangeIds)
      task.files = task.files.map((file) => {
        if (!affected.has(file.fileChangeId)) return file
        const prior = historyEntry.preRollbackByFileId[file.fileChangeId]
        return {
          ...file,
          canRollback: prior ? prior.canRollback : true,
          cannotRollbackCode: prior ? prior.cannotRollbackCode : null,
          cannotRollbackReason: prior ? prior.cannotRollbackReason : null,
          rollbackStatus: 'restored-after-undo',
          updatedAt: ts,
        }
      })

      historyEntry.summary = {
        ...historyEntry.summary,
        canUndoRollback: false,
        undoUnavailableReason: '本次退回已被撤销，已按退前副本恢复。',
        undone: true,
      }
      task.updatedAt = ts
      task.mutationVersion += 1

      const snapshot = toTaskSnapshot(task)
      const result: TaskUndoRollbackResult = {
        undoneRecord: {
          ...historyEntry.summary,
          affectedFileChangeIds: [...historyEntry.summary.affectedFileChangeIds],
          skippedFileChangeIds: [...historyEntry.summary.skippedFileChangeIds],
          recycleBinFileChangeIds: [...historyEntry.summary.recycleBinFileChangeIds],
        },
        restoredToPreRollbackFileChangeIds: [...historyEntry.summary.affectedFileChangeIds],
        snapshot,
        customerNotice: `已撤销退回并将 ${historyEntry.summary.affectedFileChangeIds.length} 项文件恢复至退回前留存的副本状态。`,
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
        return uiErr('CANDIDATE_INVALID_OR_EXPIRED', '当前检查候选项已过期或不属于该任务，请重新打开列表选择。', {
          retryable: true,
          actionHint: 'retry',
        })
      }

      const override = reviewerOverrides.get(candidate.providerId)
      if (override?.available === false) {
        return uiErr('REVIEWER_UNAVAILABLE', override.unavailableReason ?? '所选检查 AI 当前不可用，请换另一家。')
      }

      candidate.consumed = true
      const ts = nowIso()
      const round = task.reviews.length + 1
      const firstRollbackableFile = task.files.find((file) => file.canRollback) ?? task.files[0] ?? null
      const defaultVerdict: TaskReviewVerdict =
        override?.verdict
        ?? (candidate.providerId !== task.executedByProviderId ? 'passed' : 'needs-changes')
      const defaultReason =
        override?.reason
        ?? (defaultVerdict === 'passed'
          ? `${candidate.displayName} 复核通过，文件改动与任务目标一致，可放心保留。`
          : `${candidate.displayName} 建议再补一处核对后再确认通过。`)
      const defaultIssues: readonly TaskReviewIssue[] =
        override?.issues
        ?? (defaultVerdict === 'needs-changes' && firstRollbackableFile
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
        completedAt: ts,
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
        files: snapshot.files.map(cloneFileItem),
        nonRollbackableExternalItems: snapshot.nonRollbackableExternalItems.map((item) => ({ ...item })),
        rollbackHistory: snapshot.rollbackHistory.map((summary) => ({
          summary: {
            ...summary,
            affectedFileChangeIds: [...summary.affectedFileChangeIds],
            skippedFileChangeIds: [...summary.skippedFileChangeIds],
            recycleBinFileChangeIds: [...summary.recycleBinFileChangeIds],
          },
          preRollbackByFileId: {},
        })),
        reviews: snapshot.reviews.map(cloneReviewRecord),
        updatedAt: snapshot.updatedAt,
        mutationVersion: 1,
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
  }
}
