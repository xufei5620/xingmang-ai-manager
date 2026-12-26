// 不要改这里。这一份抄自 xingmang/core/orchestration-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { ChatPermissionMode } from './chat-contract'
import type { UiAccountLease, UiResult, UiSiteId, UiUnsubscribe } from './common'

/** 单项子任务经主会话自动退回返工的最大次数，超过则交客户拍板。 */
export const ORCHESTRATION_MAX_AUTO_REWORK_ROUNDS = 2 as const

/** 主会话自改行完成正文输出后忘记关闭时，宿主自动提醒的最大次数。 */
export const ORCHESTRATION_MAX_COORDINATOR_SELF_REMINDERS = 1 as const

/** 底层实时文件监控默认跳过的 15 个目录名称。 */
export const ORCHESTRATION_WATCHER_IGNORED_DIRS = [
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.cache',
  'target',
  '.venv',
  '__pycache__',
  '.dart_tool',
  '.gradle',
  '.turbo',
  '.jj',
  '.pytest_cache',
  '.codegraph',
] as const

/** 星芒主进程向主/子会话受控暴露的 5 个专用编排工具名（不开放命令行直调）。 */
export const ORCHESTRATION_DEDICATED_TOOL_NAMES = [
  'submit_task_plan',
  'query_progress',
  'handle_subtask',
  'submit_result',
  'ask_question',
] as const

/** 派活流程中仅限这 6 种需要客户拍板的情况才会停下来等待确认。 */
export const ORCHESTRATION_CUSTOMER_STOP_REASONS = [
  'plan-confirmation',
  'permission-approval',
  'provider-or-billing-switch',
  'fresh-reopen-required',
  'scope-violation-or-collision',
  'rework-limit-reached',
] as const

export const ORCHESTRATION_EXTERNAL_EDIT_NOTICE = '不是这几个任务改的，可能是你或别的软件' as const
export const ORCHESTRATION_PREVIOUS_VERSION_LOST_NOTICE = '这个文件的前一版没留住' as const
export const ORCHESTRATION_COORDINATOR_APPROVAL_ALLOWED = false as const
export const ORCHESTRATION_AUTO_ACCOUNT_SWITCH_ENABLED = false as const

/** 换 AI 续接时按预算携带的上下文字符上限。 */
export const ORCHESTRATION_HANDOFF_BUDGETS = {
  goalMaxChars: 1000,
  dockTaskMaxCount: 20,
  dockTaskItemMaxChars: 120,
  stateHeaderMaxChars: 2000,
  inlineTranscriptMaxChars: 36000,
  singleMessageTrimChars: 8000,
  toolEvidenceMaxChars: 8000,
  evidenceInputMaxChars: 1000,
  evidenceOutputMaxChars: 2000,
  evidenceOverflowMaxEntries: 32,
  evidenceOverflowSliceBytes: 1024,
} as const

export type OrchestrationDedicatedToolName = (typeof ORCHESTRATION_DEDICATED_TOOL_NAMES)[number]
export type OrchestrationCustomerStopReason = (typeof ORCHESTRATION_CUSTOMER_STOP_REASONS)[number]

/** 仅允许星芒内原生聊天与内置终端参与派活/传话，外部独立桌面端一律不出现在可派活名单。 */
export type OrchestrationSessionChannel = 'native-chat' | 'embedded-terminal'

export type OrchestrationBillingSourceKind =
  | 'xingmang-account'
  | 'official-account'
  | 'customer-own-deepseek'
  | 'more-tools-own-account'

export interface OrchestrationBillingSourceInfo {
  readonly kind: OrchestrationBillingSourceKind
  readonly displayName: string
  readonly deductsXingmangBalance: boolean
  readonly billingNote: string
}

export type OrchestrationErrorCode =
  | 'UNAUTHENTICATED'
  | 'INVALID_INPUT'
  | 'ACCOUNT_SWITCHED'
  | 'PROJECT_NOT_FOUND'
  | 'RUN_NOT_FOUND'
  | 'TASK_NOT_FOUND'
  | 'SESSION_NOT_FOUND'
  | 'PLAN_MISSING_REQUIRED_FIELDS'
  | 'OUTSIDE_PROJECT_SCOPE'
  | 'TOOL_NOT_INSTALLED'
  | 'CHANNEL_UNSUPPORTED'
  | 'PREFLIGHT_CONTEXT_CHANGED'
  | 'RECEIPT_INVALID_OR_EXPIRED'
  | 'EXTRA_FILES_REASON_REQUIRED'
  | 'REWORK_LIMIT_REACHED'
  | 'COORDINATOR_APPROVAL_FORBIDDEN'
  | 'COORDINATOR_SELF_ROW_BUSY'
  | 'PERMISSION_CEILING_UNVERIFIED'
  | 'CUSTOMER_CONFIRMATION_REQUIRED'
  | 'AUTO_CLOSE_RACE_UNAPPLIED'
  | 'MESSAGE_NOT_FOUND'
  | 'CANDIDATE_INVALID_OR_EXPIRED'
  | 'FILE_CONFLICT_NOT_FOUND'

export interface OrchestrationProjectSummary {
  readonly projectId: string
  readonly projectName: string
  readonly kind: 'git' | 'folder'
  readonly groupId: string | null
  readonly groupName: string | null
  readonly collapsed: boolean
  readonly supportsGitWorktrees: boolean
  readonly watcherHealth: 'healthy' | 'degraded' | 'unavailable'
  readonly sessions: readonly OrchestrationTargetSession[]
  readonly activeRunIds: readonly string[]
}

export interface OrchestrationTargetSession {
  /** 由主进程直接下发的规范化非空可派活目标编号，界面与提示词严禁自行拼接。 */
  readonly dispatchTargetHandle: string
  readonly sessionId: string
  readonly projectId: string
  readonly title: string
  readonly channel: OrchestrationSessionChannel
  readonly providerId: string
  readonly providerDisplayName: string
  readonly billingSource: OrchestrationBillingSourceInfo
  readonly effectivePermissionCeiling: ChatPermissionMode
  readonly askModeVerifiedForWriteAndMcp: boolean
  readonly busyState: 'idle' | 'busy' | 'closed'
  readonly accountOwner: Readonly<{ siteId: UiSiteId; userId: number }>
  readonly supportsMcpInjection: boolean
  readonly mcpUnavailableReason?: string
}

export interface OrchestrationWriteScope {
  readonly mode: 'readonly' | 'targeted' | 'project-wide'
  /** 相对项目根的文件或目录范围清单。 */
  readonly targetFiles: readonly string[]
  /** 为 false 时仅用范围排冲突；为 true 时严禁修改未列文件。 */
  readonly onlyListedFiles: boolean
}

export type OrchestrationTaskOwnerRole = 'coordinator-self' | 'worker'

export interface OrchestrationTaskPlanItemInput {
  readonly taskId: string
  readonly title: string
  readonly ownerRole: OrchestrationTaskOwnerRole
  readonly providerId: string
  readonly preferredChannel?: OrchestrationSessionChannel
  readonly billingSourceKind?: OrchestrationBillingSourceKind
  readonly goal: string
  readonly requirements: string
  readonly writeScope: OrchestrationWriteScope
  readonly dependsOnTaskIds?: readonly string[]
  readonly targetSessionHandle?: string
}

export type OrchestrationForcedSerialReason =
  | 'file-overlap'
  | 'ignored-directory'
  | 'watcher-degraded'
  | 'provider-serial-only'
  | 'explicit-dependency'
  | 'named-session-occupied'

export interface OrchestrationInstallPrecheck {
  readonly providerId: string
  readonly providerDisplayName: string
  readonly channel: OrchestrationSessionChannel
  readonly installStatus: 'installed' | 'not-installed' | 'community-uninstalled'
  readonly customerNotice?: string
}

export interface OrchestrationTaskPlanItemAnalysis extends OrchestrationTaskPlanItemInput {
  readonly installPrecheck: OrchestrationInstallPrecheck
  readonly billingSource: OrchestrationBillingSourceInfo
  readonly executionMode: 'parallel' | 'serial'
  readonly forcedSerialReasons: readonly OrchestrationForcedSerialReason[]
  readonly waitingForDescription: string | null
  readonly namedExistingSessionLabel: string | null
  readonly effectivePermissionCeiling: ChatPermissionMode
  readonly askPermissionBlockedReason: string | null
}

export interface OrchestrationSubmitTaskPlanInput {
  readonly projectId: string
  readonly runId?: string
  readonly coordinatorSessionHandle: string
  readonly enableGitWorktrees?: boolean
  readonly items: readonly OrchestrationTaskPlanItemInput[]
}

export interface OrchestrationSubmitTaskPlanResult {
  readonly planId: string
  readonly runId: string
  readonly projectId: string
  readonly stopReason: 'plan-confirmation'
  readonly requiresCustomerConfirm: true
  readonly worktreesEnabled: boolean
  readonly items: readonly OrchestrationTaskPlanItemAnalysis[]
  readonly pendingReceipt: OrchestrationHostReceipt
  readonly createdAt: string
}

export interface OrchestrationPlanAdjustment {
  readonly taskId: string
  readonly providerId?: string
  readonly requirements?: string
  readonly targetSessionHandle?: string | null
  readonly onlyListedFiles?: boolean
  readonly removeTask?: boolean
}

export interface OrchestrationConfirmTaskPlanInput {
  readonly runId: string
  readonly planId: string
  readonly receiptId: string
  readonly confirmed: boolean
  readonly adjustments?: readonly OrchestrationPlanAdjustment[]
}

export type OrchestrationDecisionAction =
  | 'approve'
  | 'rework'
  | 'reply-question'
  | 'complete-coordinator-self'
  | 'grant-permission'

/**
 * 宿主按当前等待项构建并强校验的一次性回执，防止普通聊天文字或旧回执误放行写锁。
 */
export interface OrchestrationHostReceipt {
  readonly receiptId: string
  readonly runId: string
  readonly taskId: string
  /** 单轮派单编号：每次开工、返工或重开都由主进程换发新值，交回与回执操作必须对齐当前这一轮。 */
  readonly dispatchId: string
  readonly round: number
  readonly coordinatorSessionId: string
  readonly questionId?: string
  readonly expectedActions: readonly OrchestrationDecisionAction[]
  readonly consumed: boolean
}

/**
 * 客户在界面上对子任务拍板或退回的入参。
 * 界面入口固定代表客户本人；主会话仅通过专用编排工具入口驱动，决定人身份由主进程按调用入口确定，调用方不得自填。
 */
export interface OrchestrationHandleSubtaskDecisionInput {
  readonly receiptId: string
  readonly runId: string
  readonly taskId: string
  /** 当前轮生效的单轮派单编号，对不上本轮一律拒收。 */
  readonly dispatchId: string
  readonly round: number
  readonly coordinatorSessionId: string
  readonly questionId?: string
  readonly action: OrchestrationDecisionAction
  readonly reason?: string
  readonly replyText?: string
  readonly extraFilesReason?: string
}

export interface OrchestrationFileChangeRecord {
  readonly fileId: string
  readonly relativeFile: string
  readonly ownerTaskId: string | null
  readonly inIgnoredDir: boolean
  readonly unlistedInPlan: boolean
  readonly attribution: 'task-record' | 'external-unknown'
  readonly attributionNotice: string | null
  readonly previousVersionStatus: 'preserved' | 'not-tracked-ignored-dir' | 'lost'
  readonly previousVersionNotice: string | null
  readonly customerReReadAfterExternalEdit: boolean
  readonly updatedAt: string
}

export interface OrchestrationClaudeModelFallback {
  readonly fromModelId: string
  readonly toModelId: string
  readonly customerNotice: string
}

export interface OrchestrationWorkerPendingQuestion {
  readonly questionId: string
  readonly dispatchId: string
  readonly round: number
  readonly prompt: string
  readonly stopReason: OrchestrationCustomerStopReason | null
  readonly createdAt: string
}

export type OrchestrationWaitKind =
  | 'permission-approval'
  | 'question'
  | 'fresh-reopen'
  | 'external-edit'
  | 'strict-scope-violation'
  | 'file-collision'
  | 'rework-limit'
  | 'unconfirmed-report'
  | 'coordinator-review'
  | 'dependency-or-lock'
  | 'stopping-unconfirmed'
  | 'preflight-changed'

export type OrchestrationWaitActor = 'customer' | 'coordinator' | 'system'

/** 子任务当前挂起的单项等待条件；全部等待项解除后才能继续往下走。 */
export interface OrchestrationWorkerWait {
  readonly waitId: string
  readonly kind: OrchestrationWaitKind
  readonly waitingFor: OrchestrationWaitActor
  readonly label: string
  readonly receiptId: string | null
  readonly relatedFile?: string
  readonly createdAt: string
}

export interface OrchestrationWorkerNode {
  readonly taskId: string
  /** 当前生效的单轮派单编号：每次开工、返工、重开均会换发新值，交回时必须携带并对齐当前轮。 */
  readonly dispatchId: string
  readonly title: string
  readonly ownerRole: OrchestrationTaskOwnerRole
  readonly providerId: string
  readonly providerDisplayName: string
  readonly billingSource: OrchestrationBillingSourceInfo
  readonly channel: OrchestrationSessionChannel
  readonly permissionCeiling: ChatPermissionMode
  readonly targetSessionHandle: string
  readonly namedExistingSession: boolean
  readonly namedSessionBadge: string | null
  readonly status:
    | 'queued'
    | 'running'
    | 'awaiting-customer'
    | 'awaiting-coordinator-review'
    | 'reworking'
    | 'completed'
    | 'stopped-by-customer'
    | 'stopping-unconfirmed'
    | 'failed'
  readonly currentRound: number
  readonly reworkCount: number
  readonly writeLockHeld: boolean
  readonly waitingForLabel: string | null
  readonly elapsedMs: number
  readonly autoCloseState: 'not-applicable-named-session' | 'active-countdown' | 'retained' | 'closed'
  readonly autoCloseRemainingMs: number | null
  readonly retainedReason: 'customer-kept' | 'customer-intervened' | 'named-session' | null
  readonly formalReportReceived: boolean
  readonly informalFallbackReport: boolean
  readonly reportSummary: string | null
  readonly unconfirmedReportHold: boolean
  readonly claudeModelFallback: OrchestrationClaudeModelFallback | null
  readonly pendingQuestion: OrchestrationWorkerPendingQuestion | null
  readonly pendingReopenConfirm: {
    readonly dispatchId: string
    readonly reason: 'started-fresh' | 'missing-terminal-session-id'
    readonly effectsApplied: false
    readonly customerMessage: string
  } | null
  /** 当前同时挂起的全部等待条件；任一项未解除前均不可恢复推进。 */
  readonly waits: readonly OrchestrationWorkerWait[]
  readonly extraUnlistedFiles: readonly string[]
}

export interface OrchestrationRunSummary {
  readonly runId: string
  readonly projectId: string
  readonly owner: Readonly<{ siteId: UiSiteId; userId: number }>
  readonly coordinatorSessionId: string
  readonly coordinatorSessionHandle: string
  readonly title: string
  readonly status: 'planning' | 'awaiting-plan-confirm' | 'running' | 'awaiting-customer' | 'completed' | 'stopped' | 'failed'
  readonly runningWorkerCount: number
  readonly awaitingCustomerCount: number
  readonly abnormalWorkerCount: number
  readonly expanded: boolean
  readonly coordinatorApprovalsEnabled: false
  readonly automaticAccountSwitching: false
  readonly createdAt: string
  readonly updatedAt: string
}

export interface OrchestrationRunDetail extends OrchestrationRunSummary {
  /** 主会话通过专用工具提交后等待客户确认的任务清单；无需确认或已处理时为 null。 */
  readonly pendingPlan: OrchestrationSubmitTaskPlanResult | null
  readonly workers: readonly OrchestrationWorkerNode[]
  readonly pendingReceipts: readonly OrchestrationHostReceipt[]
  readonly fileChanges: readonly OrchestrationFileChangeRecord[]
  readonly messages: readonly OrchestrationMessageRecord[]
  readonly lastDecisionNotice: string | null
  readonly coordinatorSelfReminderCount: number
  readonly coordinatorSelfNeedsCustomerPrompt: boolean
  readonly allWorkersConfirmedStopped: boolean
  readonly splitLayout: OrchestrationSplitLayoutResult
}

export interface OrchestrationSetProjectCollapsedInput {
  readonly projectId: string
  readonly collapsed: boolean
}

export interface OrchestrationListRunsInput {
  readonly projectId: string
  readonly cursor?: string
  readonly limit?: number
}

export interface OrchestrationRunListPage {
  readonly projectId: string
  readonly items: readonly OrchestrationRunSummary[]
  readonly nextCursor: string | null
  readonly hasMore: boolean
}

export type OrchestrationFileConflictChoice = 'keep-previous' | 'use-incoming'

export interface OrchestrationGetFileConflictVersionsInput {
  readonly runId: string
  readonly fileId: string
}

export interface OrchestrationFileVersionView {
  readonly available: boolean
  readonly content: string | null
  readonly sourceLabel: string
  readonly unavailableNotice: string | null
}

export interface OrchestrationFileConflictVersions {
  readonly runId: string
  readonly fileId: string
  readonly relativeFile: string
  readonly conflictTaskId: string | null
  readonly previousVersionStatus: OrchestrationFileChangeRecord['previousVersionStatus']
  readonly previousVersion: OrchestrationFileVersionView
  readonly incomingVersion: OrchestrationFileVersionView
  readonly resolvedChoice: OrchestrationFileConflictChoice | null
  readonly updatedAt: string
}

export interface OrchestrationResolveFileConflictInput {
  readonly runId: string
  readonly fileId: string
  readonly choice: OrchestrationFileConflictChoice
}

export interface OrchestrationResolveFileConflictResult {
  readonly runId: string
  readonly fileId: string
  readonly relativeFile: string
  readonly choice: OrchestrationFileConflictChoice
  readonly applied: true
  readonly customerNotice: string
  readonly run: OrchestrationRunDetail
}

export interface OrchestrationProgressSnapshot {
  readonly runId: string
  readonly status: OrchestrationRunSummary['status']
  readonly tasks: readonly OrchestrationWorkerNode[]
  readonly activeLocks: readonly Readonly<{ taskId: string; targetFiles: readonly string[]; elapsedMs: number }>[]
  readonly unlistedProjectFileEdits: readonly OrchestrationFileChangeRecord[]
  readonly externalEdits: readonly OrchestrationFileChangeRecord[]
  readonly coordinatorSelfReminderCount: number
  readonly coordinatorSelfNeedsCustomerPrompt: boolean
  readonly snapshotAt: string
}

export interface OrchestrationHandleSubtaskDecisionResult {
  readonly accepted: true
  readonly runId: string
  readonly taskId: string
  /** 本轮（或在 `rework` 时新签发的下一轮）派单编号。 */
  readonly dispatchId: string
  readonly action: OrchestrationDecisionAction
  readonly decidedByLabel: string
  readonly writeLockReleased: boolean
  readonly startedNextTaskIds: readonly string[]
  readonly reworkCount: number
  readonly reworkLimitReached: boolean
  readonly run: OrchestrationRunDetail
}

export type OrchestrationMessageDeliveryState = 'dispatched' | 'queued' | 'delivered' | 'replied' | 'failed'

export type OrchestrationMessageHoldReason =
  | 'busy'
  | 'prompt'
  | 'draft'
  | 'behind-prompt'
  | 'detached'
  | 'asleep'
  | 'failed-turn'
  | 'pointer-only'

/**
 * 传话记录严格按「单条消息 + 精确收件方」实时核对，严禁仅靠短提示或部分消费误报已送达。
 */
export interface OrchestrationMessageRecord {
  readonly messageId: string
  readonly runId: string | null
  readonly taskId: string | null
  readonly recipientHandle: string
  readonly recipientChannel: OrchestrationSessionChannel
  readonly state: OrchestrationMessageDeliveryState
  readonly holdReason: OrchestrationMessageHoldReason | null
  readonly deliveredWholeConfirmed: boolean
  readonly replyText: string | null
  readonly customerReason: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

export interface OrchestrationSendMessageInput {
  readonly projectId: string
  readonly recipientHandle: string
  readonly text: string
  readonly runId?: string
  readonly taskId?: string
}

export interface OrchestrationKeepWorkerOpenResult {
  readonly runId: string
  readonly taskId: string
  readonly autoCloseState: OrchestrationWorkerNode['autoCloseState']
  readonly retainedReason: OrchestrationWorkerNode['retainedReason']
}

export interface OrchestrationInterveneResult {
  readonly runId: string
  readonly taskId: string
  readonly accepted: true
  readonly autoRetained: boolean
  readonly retainedReason: OrchestrationWorkerNode['retainedReason']
}

export interface OrchestrationStopInput {
  readonly runId: string
  readonly taskId?: string
  readonly includeActiveWorkers?: boolean
  readonly stopDispatchOnlyForBorrowedSession?: boolean
}

export interface OrchestrationStopResult {
  readonly runId: string
  readonly stoppedTaskIds: readonly string[]
  readonly unconfirmedTaskIds: readonly string[]
  readonly allWorkersConfirmedStopped: boolean
  readonly originalConversationPreserved: boolean
  readonly coordinatorNotifiedOfWorkerStop: boolean
  readonly customerStatusNotice: string
  readonly run: OrchestrationRunDetail
}

export interface OrchestrationConfirmFreshReopenInput {
  readonly runId: string
  readonly taskId: string
  /** 当前等待重开确认所绑定的单轮派单编号，对不上本轮一律拒收。 */
  readonly dispatchId: string
  readonly confirmed: boolean
}

export interface OrchestrationConfirmFreshReopenResult {
  readonly runId: string
  readonly taskId: string
  /** 确认重开或退回后新签发的单轮派单编号。 */
  readonly dispatchId: string
  readonly startedNewSession: boolean
  readonly preservedOriginalHistory: true
  readonly labeledAsOriginalConversation: false
  readonly customerNotice: string
  readonly run: OrchestrationRunDetail
}

export interface OrchestrationComputeSplitLayoutInput {
  readonly projectId: string
  readonly paneSessionIds: readonly string[]
  readonly availableWidthPx?: number
}

export type OrchestrationSplitNode =
  | {
      readonly kind: 'leaf'
      readonly paneIndex: number
      readonly sessionId: string
      readonly widthRatio: number
      readonly heightRatio: number
    }
  | {
      readonly kind: 'split'
      readonly direction: 'horizontal' | 'vertical'
      readonly ratio: number
      readonly first: OrchestrationSplitNode
      readonly second: OrchestrationSplitNode
    }

export interface OrchestrationSplitLayoutResult {
  readonly projectId: string
  readonly requestedCount: number
  readonly visiblePaneCount: number
  readonly presetLabel: '1-full' | '2-even' | '3-coordinator-left-two-right' | '4-grid' | 'capped-4-with-tabs'
  readonly root: OrchestrationSplitNode | null
  readonly overflowSessionIds: readonly string[]
  readonly narrowPaneWarning: string | null
}

export type OrchestrationInterruptionKind =
  | 'local-network-offline'
  | 'service-unreachable'
  | 'service-busy'
  | 'insufficient-balance'
  | 'no-available-account'
  | 'unknown-error'

export interface OrchestrationGetContinueOptionsInput {
  readonly sessionHandle: string
}

export interface OrchestrationSwitchCandidate {
  /** 主进程针对本次会话当前状态签发的一次性候选标识；过期或已使用即失效报错。 */
  readonly candidateId: string
  readonly providerId: string
  readonly displayName: string
  readonly channel: OrchestrationSessionChannel
  readonly billingSource: OrchestrationBillingSourceInfo
  readonly sourceChangedNotice: string | null
}

export interface OrchestrationContinueOptionsResult {
  readonly sessionHandle: string
  /** 当前中断原因；会话未中断时为 null。 */
  readonly interruptionKind: OrchestrationInterruptionKind | null
  readonly providerId: string
  readonly customerMessage: string | null
  readonly lastStepState: 'confirmed' | 'unconfirmed-no-auto-retry' | null
  readonly lastStepNotice: string | null
  readonly allowRetry: boolean
  readonly allowTopup: boolean
  readonly allowSwitchProvider: boolean
  readonly switchCandidates: readonly OrchestrationSwitchCandidate[]
  readonly autoSwitched: false
}

/** 换 AI 接着做时，界面只提交会话标识、主进程签发的一次性候选标识及请求的权限档位；其余事实全由主进程掌握。 */
export interface OrchestrationProviderSwitchInput {
  readonly sessionHandle: string
  readonly candidateId: string
  readonly requestedPermissionMode: ChatPermissionMode
}

export interface OrchestrationProviderSwitchResult {
  readonly switched: true
  readonly sourceSessionHandle: string
  readonly targetSessionHandle: string
  readonly continuationMode: 'same-conversation' | 'new-session-with-summary'
  readonly channel: OrchestrationSessionChannel
  readonly permissionModeApplied: ChatPermissionMode
  readonly permissionDowngraded: boolean
  readonly billingSegment: Readonly<{
    segmentIndex: number
    providerId: string
    billingSource: OrchestrationBillingSourceInfo
  }>
  readonly budgets: typeof ORCHESTRATION_HANDOFF_BUDGETS
  readonly omittedEarlyHistory: boolean
  readonly terminalContinuationSource: 'transcript-summary' | 'screen-scrollback-only' | 'none'
  readonly threeLayerDisclosure: Readonly<{
    localHistorySummary: string
    modelContextSummary: string
    remoteStateSummary: string
  }>
  readonly droppedItems: readonly string[]
  readonly customerNotice: string
}

export type OrchestrationDomainEvent =
  | {
      readonly type: 'run-updated'
      readonly sessionRevision: number
      readonly run: OrchestrationRunSummary
    }
  | {
      readonly type: 'worker-updated'
      readonly sessionRevision: number
      readonly runId: string
      readonly worker: OrchestrationWorkerNode
    }
  | {
      readonly type: 'message-status-changed'
      readonly sessionRevision: number
      readonly message: OrchestrationMessageRecord
    }
  | {
      readonly type: 'file-change-recorded'
      readonly sessionRevision: number
      readonly runId: string
      readonly record: OrchestrationFileChangeRecord
    }
  | {
      readonly type: 'customer-attention-required'
      readonly sessionRevision: number
      readonly runId: string
      readonly taskId: string
      readonly stopReason: OrchestrationCustomerStopReason
      readonly customerMessage: string
    }
  | {
      readonly type: 'account-scope-reset'
      readonly sessionRevision: number
      readonly lease: UiAccountLease | null
    }

/**
 * 项目列表、主会话派活、传话、冲突双版决断、分屏与换 AI 续接域接口（20 项）。
 * 单轮派单契约：每次开工、返工或重开均换发新的 `dispatchId`，交回及回执操作必须携带并对齐当前这一轮，否则一律拒收。
 */
export interface OrchestrationDomainService {
  listProjects(input?: {
    readonly includeCollapsed?: boolean
  }): Promise<UiResult<readonly OrchestrationProjectSummary[], OrchestrationErrorCode>>
  setProjectCollapsed(
    input: OrchestrationSetProjectCollapsedInput,
  ): Promise<UiResult<OrchestrationProjectSummary, OrchestrationErrorCode>>
  listRuns(input: OrchestrationListRunsInput): Promise<UiResult<OrchestrationRunListPage, OrchestrationErrorCode>>
  getRunDetail(input: {
    readonly runId: string
  }): Promise<UiResult<OrchestrationRunDetail, OrchestrationErrorCode>>
  submitTaskPlan(
    input: OrchestrationSubmitTaskPlanInput,
  ): Promise<UiResult<OrchestrationSubmitTaskPlanResult, OrchestrationErrorCode>>
  confirmTaskPlan(
    input: OrchestrationConfirmTaskPlanInput,
  ): Promise<UiResult<OrchestrationRunDetail, OrchestrationErrorCode>>
  queryProgress(input: {
    readonly runId: string
  }): Promise<UiResult<OrchestrationProgressSnapshot, OrchestrationErrorCode>>
  /** 界面端客户决策入口（固定代表客户本人，决定人身份由主进程按调用入口确定）。 */
  handleSubtaskDecision(
    input: OrchestrationHandleSubtaskDecisionInput,
  ): Promise<UiResult<OrchestrationHandleSubtaskDecisionResult, OrchestrationErrorCode>>
  getFileConflictVersions(
    input: OrchestrationGetFileConflictVersionsInput,
  ): Promise<UiResult<OrchestrationFileConflictVersions, OrchestrationErrorCode>>
  resolveFileConflict(
    input: OrchestrationResolveFileConflictInput,
  ): Promise<UiResult<OrchestrationResolveFileConflictResult, OrchestrationErrorCode>>
  sendMessageToSession(
    input: OrchestrationSendMessageInput,
  ): Promise<UiResult<OrchestrationMessageRecord, OrchestrationErrorCode>>
  getMessageStatus(input: {
    readonly messageId: string
    readonly recipientHandle: string
  }): Promise<UiResult<OrchestrationMessageRecord, OrchestrationErrorCode>>
  keepWorkerOpen(input: {
    readonly runId: string
    readonly taskId: string
    readonly keepOpen: boolean
  }): Promise<UiResult<OrchestrationKeepWorkerOpenResult, OrchestrationErrorCode>>
  interveneInWorker(input: {
    readonly runId: string
    readonly taskId: string
    readonly message: string
  }): Promise<UiResult<OrchestrationInterveneResult, OrchestrationErrorCode>>
  stopRunOrWorker(
    input: OrchestrationStopInput,
  ): Promise<UiResult<OrchestrationStopResult, OrchestrationErrorCode>>
  confirmFreshReopen(
    input: OrchestrationConfirmFreshReopenInput,
  ): Promise<UiResult<OrchestrationConfirmFreshReopenResult, OrchestrationErrorCode>>
  computeSplitLayout(
    input: OrchestrationComputeSplitLayoutInput,
  ): Promise<UiResult<OrchestrationSplitLayoutResult, OrchestrationErrorCode>>
  getContinueOptions(
    input: OrchestrationGetContinueOptionsInput,
  ): Promise<UiResult<OrchestrationContinueOptionsResult, OrchestrationErrorCode>>
  switchProviderContinue(
    input: OrchestrationProviderSwitchInput,
  ): Promise<UiResult<OrchestrationProviderSwitchResult, OrchestrationErrorCode>>
  subscribe(listener: (event: OrchestrationDomainEvent) => void): UiUnsubscribe
}
