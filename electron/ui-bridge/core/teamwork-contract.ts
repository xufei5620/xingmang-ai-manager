// 不要改这里。这一份抄自 xingmang/core/teamwork-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { ChatPermissionMode, ChatQuestionItem } from './chat-contract'
import type { UiAccountLease, UiResult, UiSiteId, UiUnsubscribe } from './common'

/**
 * 多 AI 分工：客户只跟主 AI 说话，主进程负责派活、排队、检查和换人。
 * 界面只持有编号，不传本地路径。
 * 文件清单、撤销和恢复不在这里，走 task-rollback-contract.ts，两边用同一个 teamworkId 当 taskId。
 */
export const TEAMWORK_LIMITS = {
  maxTasks: 8,
  maxAutoReworkRounds: 2,
  fileWaitTimeoutMs: 10 * 60 * 1000,
  maxTextPreviewBytes: 131_072, // 128 KiB
} as const

export type TeamworkErrorCode =
  | 'UNAUTHENTICATED'
  | 'PROJECT_NOT_FOUND'
  | 'ACCOUNT_SWITCHED'
  | 'INVALID_INPUT'
  | 'TEAMWORK_NOT_FOUND'
  | 'TASK_NOT_FOUND'
  /** 清单、批准或状态已经变了，界面要按最新的重画。 */
  | 'STALE_REVISION'
  | 'PLAN_INCOMPLETE'
  | 'PROVIDER_UNAVAILABLE'
  | 'REVIEWER_UNAVAILABLE'
  | 'INSUFFICIENT_BALANCE'
  | 'REQUEST_EXPIRED'
  | 'ACTION_NOT_ALLOWED'
  | 'STORAGE_FAILED'
  | 'FILE_NOT_FOUND'

export type TeamworkBillingSource = 'xingmang-account' | 'official-account' | 'customer-own-credential'

export interface TeamworkProviderChoice {
  readonly providerId: string
  readonly displayName: string
  readonly isCoordinator: boolean
  readonly recommended: boolean
  readonly available: boolean
  /** 能不能领任务、能不能检查别人的；写文件前不会先问的那一家只能当主 AI。 */
  readonly canWork: boolean
  readonly canReview: boolean
  /** 「未安装」「暂不可用」这类短词；可用时为 null。 */
  readonly unavailableLabel: string | null
  readonly billingSource: TeamworkBillingSource
}

export type TeamworkTaskStatus =
  | 'waiting'
  | 'running'
  | 'awaiting-approval'
  | 'awaiting-answer'
  | 'checking'
  | 'reworking'
  | 'interrupted'
  /** 自动退回到上限、检查结论读不出、文件互相等待这类，要客户决定。 */
  | 'needs-decision'
  | 'stopped'
  | 'skipped'
  | 'completed'

export type TeamworkStepStatus = 'waiting' | 'running' | 'awaiting-customer' | 'failed' | 'completed'

export interface TeamworkTaskStep {
  readonly stepId: string
  readonly title: string
  readonly status: TeamworkStepStatus
}

export type TeamworkArtifactKind = 'spreadsheet' | 'document' | 'web-page' | 'image' | 'folder' | 'file'

export interface TeamworkArtifact {
  readonly fileChangeId: string | null
  readonly displayName: string
  /** 在文件夹里的位置，指给客户看时带回来。 */
  readonly location: string
  readonly kind: TeamworkArtifactKind
  readonly exists: boolean
}

export interface TeamworkReviewRound {
  readonly reviewId: string
  readonly round: number
  readonly reviewerProviderId: string
  readonly verdict: 'running' | 'passed' | 'returned' | 'unreadable' | 'failed'
  readonly summary: string | null
}

export type TeamworkInterruptionKind =
  | 'local-network-offline'
  | 'service-unreachable'
  | 'service-busy'
  | 'conversation-in-use'
  | 'insufficient-balance'
  | 'no-available-account'
  | 'model-unavailable'
  | 'tool-not-installed'
  | 'tool-not-configured'
  | 'subscription-limit'
  | 'chat-allowance-limit'
  | 'response-failed'
  | 'tool-exited'
  | 'app-restarted'
  | 'unknown-error'

export interface TeamworkInterruption {
  readonly kind: TeamworkInterruptionKind
  readonly customerMessage: string
  /** 这一轮做没做过事，主进程说了算；做过的只能继续，不能从头重试。 */
  readonly hasProgress: boolean
  /** 整组停止后处理卡会收起，顶栏继续前仍需提示上一次可能已扣费。 */
  readonly mayHaveCharged?: boolean
  readonly allowTopup: boolean
  /** 只列能用的；余额不足时只列不扣星芒余额的，没有就是空的。 */
  readonly switchChoices: readonly TeamworkProviderChoice[]
}

export type TeamworkDecisionKind = 'rework-limit' | 'review-unreadable' | 'review-denied' | 'file-conflict' | 'session-lost' | 'backup-failed' | 'round-limit' | 'text-missing'

export interface TeamworkTask {
  readonly taskId: string
  readonly title: string
  /** 从 1 开始；同一个数字的同时做。 */
  readonly stage: number
  readonly providerId: string
  /** 主 AI 建议的那一家，客户换过以后还标着「推荐」。 */
  readonly suggestedProviderId: string
  readonly reviewerProviderId: string | null
  readonly status: TeamworkTaskStatus
  readonly statusLabel: string
  /** 停在做还是停在检查：做的能换 AI，检查的能换谁来查或直接采用。 */
  readonly phase: 'work' | 'review'
  readonly steps: readonly TeamworkTaskStep[]
  readonly artifact: TeamworkArtifact | null
  /** 做完时说的一句。 */
  readonly resultSummary: string | null
  /** 完成这一项时的回答正文，保留换行。截断时末尾有提示；旧记录或没有正文时省略。 */
  readonly resultText?: string
  /** 有未获同意的操作时，文件实况优先于 AI 的说法。 */
  readonly executionNotice?: string
  readonly customerNote: string | null
  /** 已经落实的补充仍留在记录里，只有未落实的才需要在直接采用前提醒。 */
  readonly hasPendingNote?: boolean
  readonly reviews: readonly TeamworkReviewRound[]
  readonly interruption: TeamworkInterruption | null
  readonly decision: { readonly kind: TeamworkDecisionKind; readonly customerMessage: string } | null
  readonly contextOmitted: boolean
  /** 命令改了什么没有逐个核对时写明，不能当成已经查过。 */
  readonly uncheckedNotice: string | null
}

export type TeamworkApprovalKind = 'write' | 'delete' | 'command' | 'oversized-file' | 'other'

export type TeamworkApprovalChoice = 'allow-once' | 'deny' | 'edit-copy'

export interface TeamworkApproval {
  readonly approvalId: string
  readonly taskId: string
  readonly providerId: string
  readonly kind: TeamworkApprovalKind
  readonly title: string
  readonly detail: string | null
  readonly fileNames: readonly string[]
  /** 命令原文；不是命令时为 null。 */
  readonly command: string | null
  readonly canUndo: boolean
  /** 内容不完整时只有 deny。 */
  readonly choices: readonly TeamworkApprovalChoice[]
}

export interface TeamworkQuestion {
  readonly questionId: string
  readonly taskId: string
  readonly providerId: string
  readonly questions: readonly ChatQuestionItem[]
}

export type TeamworkEntry =
  | { readonly entryId: string; readonly kind: 'customer-message'; readonly text: string }
  | { readonly entryId: string; readonly kind: 'coordinator-message'; readonly text: string }
  | { readonly entryId: string; readonly kind: 'task-completed'; readonly taskId: string }
  | { readonly entryId: string; readonly kind: 'task-returned'; readonly taskId: string; readonly reason: string }
  | { readonly entryId: string; readonly kind: 'question-answered'; readonly taskId: string; readonly skipped: boolean; readonly questions: readonly ChatQuestionItem[]; readonly answerLabels: readonly string[] }
  | { readonly entryId: string; readonly kind: 'notice'; readonly icon: 'deleted' | 'kept' | 'copied' | 'skipped' | 'switched' | 'retried'; readonly text: string }

export type TeamworkStatus =
  | 'planning'
  | 'awaiting-start'
  | 'running'
  | 'awaiting-customer'
  | 'stopped'
  | 'summarizing'
  | 'completed'
  | 'plan-failed'

export interface TeamworkSnapshot {
  readonly teamworkId: string
  readonly conversationId: string
  readonly owner: Readonly<{ siteId: UiSiteId; userId: number }>
  /** 每变一次加一。改清单和点「开始」时带回来，对不上就拒收；做起来以后变得勤，其余操作看那一项当下的状态。 */
  readonly revision: number
  readonly title: string
  /** 客户最开始说的那句话。 */
  readonly request: string
  readonly folderName: string
  readonly status: TeamworkStatus
  /** 结果还在本次分工里，存档失败后暂停新派发，已有的工作可以继续交回。 */
  readonly savePending?: boolean
  /** 主 AI 正在处理或回话：先不能再发，能停。都做完以后又问一句时，status 还是 completed，只能看这里。 */
  readonly coordinatorBusy?: boolean
  readonly coordinatorProviderId: string
  /** 最近列清单时被拒绝的主 AI 不作为下一组分工的默认选择。 */
  readonly coordinatorRejected?: boolean
  /** 这组里被拒绝后还没成功列出清单的各家，只用来排除默认选择。 */
  readonly rejectedCoordinatorIds?: ReadonlyArray<string>
  /** 只表示这次失败的清单可能已扣费，不代表确认扣费。 */
  readonly planMayHaveCharged?: boolean
  readonly permissionMode: ChatPermissionMode
  readonly reviewEnabled: boolean
  /** 只有一家能用时为 false。 */
  readonly reviewAvailable: boolean
  readonly providers: readonly TeamworkProviderChoice[]
  readonly tasks: readonly TeamworkTask[]
  /** 开始以前客户去掉的，可以加回来。 */
  readonly removedTasks: readonly { readonly taskId: string; readonly title: string }[]
  /**
   * 点「开始」就等于同意写入的文件，由主进程核对过再给，写的是在文件夹里的位置，和会新建还是会改动原有的。
   * 只对这个 revision 有效；没写明的不在里面，做到时照样每次问。
   */
  readonly consentedFiles: readonly { readonly location: string; readonly change: 'create' | 'modify' }[]
  /** 还不能开始的原因；能开始时为 null。 */
  readonly startBlockedReason: string | null
  readonly approvals: readonly TeamworkApproval[]
  readonly questions: readonly TeamworkQuestion[]
  readonly entries: readonly TeamworkEntry[]
  readonly summary: readonly string[]
  /** 成果里最主要的那一份在哪一项。 */
  readonly primaryTaskId: string | null
  readonly updatedAt: string
}

export interface TeamworkTarget {
  readonly teamworkId: string
  readonly revision: number
}

/** 隔离窗口截出的图片，不把网页或本地地址交给界面。 */
export interface TeamworkResultPicture {
  readonly url: string
  readonly width: number
  readonly height: number
}

/** 只读的主成果正文。只在查看结果时返回，不随分工记录或事件传递。 */
export interface TeamworkTextPreview {
  readonly name: string
  readonly format: 'markdown' | 'text'
  readonly text: string
}

export type TeamworkResultPreview = TeamworkResultPicture | TeamworkTextPreview

export interface TeamworkTaskTarget extends TeamworkTarget {
  readonly taskId: string
}

export interface TeamworkPlanChange extends TeamworkTarget {
  readonly providerByTaskId?: Readonly<Record<string, string>>
  readonly removeTaskIds?: readonly string[]
  readonly restoreTaskIds?: readonly string[]
  readonly reviewEnabled?: boolean
}

export type TeamworkTaskAction =
  | { readonly kind: 'switch-provider'; readonly providerId: string }
  /** 有没有做过事由主进程判断，界面按 hasProgress 写「继续」或「重试」。 */
  | { readonly kind: 'resume' }
  | { readonly kind: 'skip' }
  | { readonly kind: 'accept' }
  | { readonly kind: 'accept-without-note' }
  | { readonly kind: 'return'; readonly reason: string }
  | { readonly kind: 'review-again'; readonly providerId: string }

export type TeamworkEvent =
  | { readonly type: 'teamwork-updated'; readonly sessionRevision: number; readonly snapshot: TeamworkSnapshot }
  | { readonly type: 'account-scope-reset'; readonly sessionRevision: number; readonly lease: UiAccountLease | null }

type TeamworkReply = Promise<UiResult<TeamworkSnapshot, TeamworkErrorCode>>

/** 记录里的一条。最近动过的在前。 */
export interface TeamworkListItem {
  readonly teamworkId: string
  readonly conversationId: string
  readonly title: string
  readonly status: TeamworkStatus
  readonly coordinatorProviderId: string
  readonly coordinatorRejected?: boolean
  readonly rejectedCoordinatorIds?: ReadonlyArray<string>
  readonly folderName: string
  readonly updatedAt: string
  /** 停下来等客户、或者做完了，是哪一次：时间变了不变，又停下来、又做完才换一个。消息中心靠它分辨读没读过，还在做的不写。 */
  readonly stopId?: string
}

export interface TeamworkFollowUpDraft {
  readonly conversationId: string
  readonly clientRequestId: string
  readonly text: string
  /** 上次没收到回执，恢复时仍要先提醒核对。 */
  readonly unconfirmed?: true
}

/** 「多 AI 分工」那一页写了一半、还没开始的，一个账号一份，跟首页的输入框分开。 */
export interface TeamworkStartDraft {
  /** 开成以后，晚到的同一份不再存下来。 */
  readonly clientRequestId: string
  readonly text: string
  /** 上次选好的工作文件夹。主进程自己记着位置，编号每次登录另给。 */
  readonly folder: { readonly folderId: string; readonly name: string } | null
  /** 上次选的文件夹现在打不开了，只剩名字，要客户重新选。 */
  readonly missingFolder?: string
}

export type TeamworkStartDraftInput = Omit<TeamworkStartDraft, 'folder'> & { readonly folderId: string | null }

/** 草稿留在本机，不交给派活服务。 */
export interface TeamworkUiService extends TeamworkDomainService {
  /** 没有写了一半的是 null。 */
  readStartDraft(): Promise<UiResult<TeamworkStartDraft | null, TeamworkErrorCode>>
  /** 字清空了就是清掉。 */
  saveStartDraft(input: TeamworkStartDraftInput): Promise<UiResult<null, TeamworkErrorCode>>
  listFollowUpDrafts(): Promise<UiResult<readonly TeamworkFollowUpDraft[], TeamworkErrorCode>>
  saveFollowUpDraft(input: TeamworkFollowUpDraft): Promise<UiResult<null, TeamworkErrorCode>>
}

export interface TeamworkDomainService {
  /** 在首页打开「多 AI 分工」以后发的第一句：主 AI 只列清单，不改文件。同一个 clientRequestId 只发一次。 */
  create(input: {
    readonly clientRequestId: string
    readonly conversationId: string
    /** 首页选的文件夹；没选就是 null，用默认的工作文件夹。 */
    readonly projectId: string | null
    readonly coordinatorProviderId: string
    /** 首页给主 AI 选的模型和思考强度，只有这一家照用。没写就按它自己的默认。 */
    readonly modelId?: string
    readonly reasoningEffort?: string
    readonly permissionMode: ChatPermissionMode
    readonly text: string
  }): TeamworkReply
  /** 客户点了才再列一次。指定另一家时，用它自己的默认模型重新列原来的要求。 */
  regeneratePlan(input: TeamworkTarget & { readonly coordinatorProviderId?: string }): TeamworkReply
  getByConversation(input: { readonly conversationId: string }): Promise<UiResult<TeamworkSnapshot | null, TeamworkErrorCode>>
  /** 当前账号的全部分工，不发任何请求。 */
  list(): Promise<UiResult<readonly TeamworkListItem[], TeamworkErrorCode>>
  /** 开始前改清单，不发任何请求。 */
  changePlan(input: TeamworkPlanChange): TeamworkReply
  /** revision 必须是客户点下去那一刻看到的那一份，同意的文件以那一份为准。 */
  start(input: TeamworkTarget): TeamworkReply
  /** 跟主 AI 说一句；同一个 clientRequestId 只发一次。 */
  sendMessage(input: { readonly teamworkId: string; readonly clientRequestId: string; readonly text: string }): TeamworkReply
  respondApproval(input: { readonly teamworkId: string; readonly approvalId: string; readonly choice: TeamworkApprovalChoice }): TeamworkReply
  respondQuestion(input: {
    readonly teamworkId: string
    readonly questionId: string
    readonly answers?: Readonly<Record<string, readonly string[]>>
    readonly freeTextAnswers?: Readonly<Record<string, string>>
    readonly skipped?: boolean
  }): TeamworkReply
  actOnTask(input: TeamworkTaskTarget & { readonly action: TeamworkTaskAction }): TeamworkReply
  /** 都做完以后又问的那一句，只停那一句，status 仍是 completed；其余时候整组停下。 */
  stop(input: { readonly teamworkId: string }): TeamworkReply
  /** 在电脑自己的文件夹窗口里指给客户看，不替客户打开。location 是文件在文件夹里的位置，null 就打开整个文件夹。 */
  showInFolder(input: { readonly teamworkId: string; readonly location: string | null }): Promise<UiResult<null, TeamworkErrorCode>>
  /** 沿用原通道，只看当前版本的网页截图或文档正文。不能预览时返回 null。 */
  getResultPicture(input: TeamworkTarget): Promise<UiResult<TeamworkResultPreview | null, TeamworkErrorCode>>
  /** 重新保存只接着派原先没发出的工作，不重试已中断的任务。 */
  resume(input: TeamworkTarget & { readonly retrySave?: true }): TeamworkReply
  subscribe(listener: (event: TeamworkEvent) => void): UiUnsubscribe
}
