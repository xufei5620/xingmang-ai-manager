// 不要改这里。这一份抄自 xingmang/core/companion-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { ChatQuestionPromptRequest } from './chat-contract'
import type { UiAccountLease, UiResult, UiUnsubscribe } from './common'

/** Bot 域（代码里统一叫 companion）。界面只拿编号和显示名，拿不到本机完整路径。 */
export const COMPANION_LIMITS = {
  maxCompanions: 20,
  maxNameLength: 20,
  maxDescriptionLength: 200,
  maxRequestLength: 120,
  maxMemories: 200,
  maxMemoryLength: 80,
  maxTopics: 10,
  maxTopicLength: 20,
  maxSites: 20,
  maxSourceFiles: 20,
  maxTidyFiles: 500,
  maxTidyFolders: 12,
} as const

export type CompanionKind = 'news' | 'tidy' | 'custom'
export type CompanionAvatar = 'owl' | 'crane' | 'pink' | 'mail' | 'news' | 'tidy'

/** 直接请求模型，不启动各家的命令行工具，所以写型号系列，不写 Codex、Claude Code。 */
export type CompanionAiFamily = 'deepseek' | 'gpt' | 'claude' | 'grok' | 'gemini'

export interface CompanionAiOption {
  readonly family: CompanionAiFamily
  readonly displayName: string
  readonly available: boolean
  readonly unavailableReason: string | null
}

export type CompanionSchedule =
  | { readonly frequency: 'daily' | 'workdays'; readonly time: string }
  | { readonly frequency: 'weekly'; readonly weekday: 1 | 2 | 3 | 4 | 5 | 6 | 7; readonly time: string }
  | { readonly frequency: 'monthly'; readonly day: number; readonly time: string }

export type CompanionState =
  | 'setup-required'
  | 'idle'
  | 'queued'
  | 'running'
  | 'save-pending'
  | 'awaiting-answer'
  | 'awaiting-confirmation'
  | 'stopped'
  | 'paused'

/** 为什么停在这里。customer 是客户点的停止，其余要客户处理。 */
export type CompanionStopReason =
  | 'customer'
  | 'insufficient-balance'
  | 'subscription-limit'
  | 'failed-repeatedly'
  | 'ran-too-long'
  | 'ai-unavailable'
  | 'folder-unavailable'
  | 'result-unknown'

export type CompanionRunOutcome =
  | 'completed'
  | 'completed-late'
  | 'few-results'
  | 'awaiting-answer'
  | 'awaiting-confirmation'
  | 'stopped'
  | 'failed'
  | 'skipped-still-running'
  | 'skipped-awaiting-customer'

export interface CompanionMemory {
  readonly memoryId: string
  readonly text: string
}

export interface CompanionFolder {
  readonly folderId: string
  /** 只有最后两级，例如“店里 > 销售表”。 */
  readonly displayName: string
  readonly allowed: boolean
}

export interface CompanionSourceFile {
  readonly fileId: string
  readonly name: string
  readonly sizeBytes: number
  readonly selected: boolean
  readonly unsupportedReason: string | null
}

/**
 * 能读的网站只有客户自己加的这些，和它们自己的页面。读哪几页在读文件之前就定好，
 * AI 的回答、文件和网页里写的地址都不能决定去读哪里。
 */
export interface CompanionSite {
  readonly siteId: string
  readonly name: string
  readonly address: string
}

export interface CompanionProgress {
  readonly steps: readonly string[]
  readonly completedSteps: number
  /** 正在做的这一步，例如“正在读取第 3 张表”。 */
  readonly currentLabel: string
}

export interface CompanionSummary {
  readonly companionId: string
  readonly kind: CompanionKind
  readonly name: string
  readonly avatar: CompanionAvatar
  readonly state: CompanionState
  /** 客户暂停了后续自动运行。眼前这一次仍可能在运行或等客户处理。 */
  readonly schedulePaused?: boolean
  readonly stopReason: CompanionStopReason | null
  /** 现在怎么样，例如“整理方案待确认”，主进程写好。 */
  readonly statusLabel: string
  readonly needsCustomer: boolean
  /** 待处理那一行的话，例如“将 40 个文件整理到 5 个文件夹”。不用客户处理时是 null。 */
  readonly attentionText: string | null
  /** 待保存的表格和新文件可能同时存在。只有本次明确询问新文件时，总览才能给出授权按钮。 */
  readonly attentionKind?: 'save-output' | 'new-files'
  /** 勾选以后才出现的文件。没点允许之前不读内容、不发给 AI，本次照旧按已选的跑。 */
  readonly newFiles: readonly CompanionSourceFile[]
  /** 单选且不超过三项时，列表和桌面通知上能直接答；这样答的只算这一次。 */
  readonly quickQuestion: ChatQuestionPromptRequest | null
  /** 眼前的结果、提问属于哪一次运行，消息中心用它写时间。还没运行过是 null。 */
  readonly lastRun?: CompanionRunRecord | null
  /** 这一次停下来等客户：等着的时候编号不变，又停下来就换一个，消息中心靠它分辨读没读过。since 说不准的是 null，例如发现了新文件。 */
  readonly waiting?: { readonly id: string; readonly since: string | null } | null
}

export interface CompanionRunRecord {
  readonly runId: string
  readonly companionId: string
  readonly outcome: CompanionRunOutcome
  readonly scheduledFor: string | null
  readonly startedAt: string | null
  readonly summary: string
  /** 文件整理：这一次搬动过、还能全部放回去。runId 就是 restoreTidyPlan 要的 planId。 */
  readonly restorable?: true
  /** 停下以后客户点过「继续」，这一次运行后来又接着做了。只在总览的最近运行里有。 */
  readonly continued?: true
}

/** 结果只能用这几种格子拼，界面照格子画，AI 不能给网页代码。钱数由程序算好再放进来。 */
export type CompanionResultBlock =
  | { readonly type: 'title'; readonly title: string; readonly value: string | null }
  | { readonly type: 'headline'; readonly label: string; readonly value: string; readonly parts: readonly { readonly label: string; readonly value: string }[] }
  | { readonly type: 'bars'; readonly items: readonly { readonly label: string; readonly value: number; readonly text: string }[] }
  | { readonly type: 'table'; readonly columns: readonly string[]; readonly rows: readonly (readonly string[])[] }
  | { readonly type: 'exercises'; readonly items: readonly string[] }
  | { readonly type: 'text'; readonly text: string }

export interface CompanionCustomResult {
  readonly kind: 'custom'
  readonly blocks: readonly CompanionResultBlock[]
  readonly outputFiles: readonly { readonly fileId: string; readonly name: string; readonly unsaved?: true }[]
  readonly printable: boolean
}

export interface CompanionNewsItem {
  readonly itemId: string
  readonly topic: string
  readonly title: string
  readonly summary: string
  /** 程序在原文里逐字找到过的那一句。 */
  readonly quote: string
  readonly sourceName: string
  readonly reduced: boolean
}

export interface CompanionNewsResult {
  readonly kind: 'news'
  readonly date: string
  readonly checkedCount: number
  readonly items: readonly CompanionNewsItem[]
}

export interface CompanionTidyFile {
  readonly fileId: string
  readonly name: string
  readonly sizeBytes: number
  /** null 是暂不整理。 */
  readonly targetFolderId: string | null
  readonly reason: string | null
}

export interface CompanionTidyPlan {
  readonly kind: 'tidy'
  readonly planId: string
  /** 每次编辑、开始整理或还原都加一，确认或补存时带回眼前这一版。 */
  readonly revision: number
  /** save-pending 表示文件操作已停止，当前记录仍需保存。 */
  readonly phase: 'awaiting-confirmation' | 'moving' | 'moved' | 'restoring' | 'restored' | 'save-pending'
  readonly folders: readonly { readonly folderId: string; readonly name: string }[]
  readonly files: readonly CompanionTidyFile[]
  readonly processedCount: number
  readonly notMoved: readonly { readonly fileId: string; readonly name: string; readonly reason: string }[]
  readonly notRestored: readonly { readonly fileId: string; readonly name: string; readonly reason: string }[]
  /** 超过一次能整理的数量时，还剩多少个没列进来。 */
  readonly remainingCount: number
}

export type CompanionResult = CompanionCustomResult | CompanionNewsResult | CompanionTidyPlan

export interface CompanionDetail extends CompanionSummary {
  readonly description: string
  readonly schedule: CompanionSchedule
  /** 预设的自动运行开关，与暂停和开机启动互相独立。 */
  readonly scheduleEnabled?: boolean
  /** 旧版无法确认用户曾主动设置定时，等待用户自行开启。 */
  readonly scheduleNeedsConfirmation?: boolean
  /** 选中目录最近一次清点的可整理文件数。读不到时不猜成零。 */
  readonly tidyFileCount?: number | null
  /** 一个能整理的都没有，是因为这几个刚改动过、这一次先不碰。没有这种情况就不带。 */
  readonly tidyRecentCount?: number
  readonly nextRunAt: string | null
  readonly ai: CompanionAiFamily
  readonly aiOptions: readonly CompanionAiOption[]
  readonly folder: CompanionFolder | null
  readonly files: readonly CompanionSourceFile[]
  /** 自定义 Bot 的文件夹已授权时，只有清点成功的空列表才表示没有文件。 */
  readonly fileScan?: 'pending' | 'failed' | 'ready'
  readonly webAllowed: boolean
  /** 只有自己建的用；资讯的来源在 news 里。 */
  readonly sites: readonly CompanionSite[]
  readonly memories: readonly CompanionMemory[]
  readonly news: {
    readonly topics: readonly string[]
    readonly sites: readonly CompanionSite[]
    readonly recommendedSources: { readonly available: boolean; readonly enabled: boolean }
  } | null
  readonly question: ChatQuestionPromptRequest | null
  /** 重新打开软件以后还没答的，按钮写“回答并继续”。 */
  readonly questionRestored: boolean
  /** 停下时也留着，用来说明停在哪一步。 */
  readonly progress: CompanionProgress | null
  /** 停下来的补充说明，例如“已核对 5 张表中的 3 张”。只是这一次没做成的，写停在哪一步、为什么。 */
  readonly stopDetail: string | null
  /** 眼前的结果或提问属于哪一次运行；history 里不重复列。 */
  readonly currentRun: CompanionRunRecord | null
  /** result 是更早那一次做的，最近这一次没做成。at 是那一次的时间，查不到写 null。 */
  readonly olderResult: { readonly at: string | null } | null
  /** 文件整理还没选文件夹时能直接选的位置。数不出来写 null。 */
  readonly tidyPlaces: readonly { readonly place: 'downloads' | 'desktop'; readonly fileCount: number | null }[]
  readonly result: CompanionResult | null
  readonly history: readonly CompanionRunRecord[]
}

export interface CompanionOverview {
  readonly sessionRevision: number
  /** 只传数量。来自更高版本的单独计数，不算进 unreadable。 */
  readonly unreadable?: number
  readonly newerVersion?: number
  readonly companions: readonly CompanionSummary[]
  readonly needsCustomerCount: number
  readonly recentRuns: readonly CompanionRunRecord[]
  readonly suggestedKinds: readonly ('mail' | 'news' | 'tidy')[]
  /** 没开“开机自动启动”时为 false：重启电脑后没打开星芒，到点就不会运行。 */
  readonly runsWithoutOpening: boolean
  /** 新建到一半的那一份。离开这一页再回来，靠它接着配置、停止试运行。 */
  readonly draft?: CompanionDraft | null
}

export interface CompanionDraft {
  readonly draftId: string
  readonly revision: number
  readonly phase: 'writing' | 'configuring' | 'trying' | 'reviewing' | 'failed'
  /** 客户写的那句话，生成配置没成时要放回输入框。 */
  readonly request: string
  readonly failedAt: 'writing' | 'trying' | null
  readonly name: string
  readonly avatar: CompanionAvatar
  readonly description: string
  readonly schedule: CompanionSchedule
  readonly ai: CompanionAiFamily
  readonly aiOptions: readonly CompanionAiOption[]
  /** 选中的那一家刚说用不了时，下一次先换成这一家。刚说过用不了的都不在里面。 */
  readonly nextAi?: CompanionAiFamily
  readonly needsFolder: boolean
  readonly folder: CompanionFolder | null
  readonly files: readonly CompanionSourceFile[]
  readonly webAllowed: boolean
  readonly sites: readonly CompanionSite[]
  readonly progress: CompanionProgress | null
  readonly result: CompanionCustomResult | null
  readonly failureMessage: string | null
  /** 最近一次生成配置或试运行停下的原因，供界面选择下一步。 */
  readonly stopReason?: CompanionStopReason | null
}

export type CompanionErrorCode =
  | 'UNAUTHENTICATED'
  | 'ACCOUNT_SWITCHED'
  | 'INVALID_INPUT'
  | 'COMPANION_NOT_FOUND'
  | 'LIMIT_REACHED'
  | 'MEMORY_FULL'
  | 'STALE_REVISION'
  | 'ALREADY_RUNNING'
  | 'REQUEST_NOT_FOUND'
  | 'AI_UNAVAILABLE'
  | 'INSUFFICIENT_BALANCE'
  | 'FOLDER_NOT_ALLOWED'
  | 'FOLDER_UNAVAILABLE'
  | 'SITE_NOT_ALLOWED'
  | 'SECURE_STORAGE_UNAVAILABLE'
  | 'FEATURE_OFF'
  | 'OPERATION_FAILED'

type Reply<TData> = Promise<UiResult<TData, CompanionErrorCode>>
interface Target { readonly companionId: string }
/** 会花钱的动作都带编号：同一个编号到达两次，只算一次。 */
interface PaidAction { readonly clientRequestId: string }

export type CompanionDomainEvent =
  | { readonly type: 'overview-changed'; readonly sessionRevision: number; readonly overview: CompanionOverview }
  | { readonly type: 'companion-changed'; readonly sessionRevision: number; readonly detail: CompanionDetail }
  | { readonly type: 'draft-changed'; readonly sessionRevision: number; readonly draft: CompanionDraft }
  | { readonly type: 'account-scope-reset'; readonly sessionRevision: number; readonly lease: UiAccountLease | null }

export interface CompanionDomainService {
  getOverview(): Reply<CompanionOverview>
  /** 只存「描述 Bot 的任务」里的字。没点生成时不建 Bot，也不调用 AI。 */
  getRequestDraft(): Reply<string | null>
  saveRequestDraft(input: { readonly text: string }): Reply<null>
  getCompanion(input: Target): Reply<CompanionDetail>

  /** 预览或继续设置一个预设。设置完成才加入列表，不用 AI。邮件助手由邮件应用自己管。 */
  addPreset(input: { readonly kind: 'news' | 'tidy' }): Reply<CompanionDetail>

  /** ai 是客户在生成配置没成以后亲自换的那一家。不带就用默认的。 */
  describeDraft(input: PaidAction & { readonly request: string; readonly ai?: CompanionAiFamily }): Reply<CompanionDraft>
  updateDraft(input: {
    readonly draftId: string
    readonly revision: number
    readonly name?: string
    readonly avatar?: CompanionAvatar
    readonly description?: string
    readonly schedule?: CompanionSchedule
    readonly ai?: CompanionAiFamily
    readonly folderAllowed?: boolean
    readonly selectedFileIds?: readonly string[]
    readonly webAllowed?: boolean
    readonly removeSiteId?: string
    readonly addSite?: string
  }): Reply<CompanionDraft>
  chooseDraftFolder(input: { readonly draftId: string; readonly revision: number }): Reply<CompanionDraft>
  tryDraft(input: PaidAction & { readonly draftId: string; readonly revision: number; readonly feedback?: string }): Reply<CompanionDraft>
  enableDraft(input: { readonly draftId: string; readonly revision: number }): Reply<CompanionDetail>
  /** 还没启用时，试运行做出来的东西也能先打开、打印。 */
  openDraftOutput(input: { readonly draftId: string; readonly fileId: string }): Reply<null>
  printDraft(input: { readonly draftId: string }): Reply<null>
  /** 停下试运行，配置和上一次满意的结果都留着。正在生成配置的用 discardDraft。 */
  stopDraft(input: { readonly draftId: string }): Reply<CompanionDraft>
  /** 点生成后又改过或清空了输入框时，重读当前草稿，不能用旧配置里的原话盖掉它。 */
  discardDraft(input: { readonly draftId: string }): Reply<null | { readonly useSavedRequest: true }>

  updateSettings(input: Target & {
    /** 由主进程打开系统选择框。换过文件夹后，原来勾选的同名文件不再算数。 */
    readonly chooseFolder?: true
    readonly folderId?: string
    readonly selectedFileIds?: readonly string[]
    readonly schedule?: CompanionSchedule
    readonly scheduleEnabled?: boolean
    readonly ai?: CompanionAiFamily
    readonly folderAllowed?: boolean
    readonly webAllowed?: boolean
    readonly removeSiteId?: string
    readonly addSite?: string
  }): Reply<CompanionDetail>
  updateNewsSettings(input: Target & {
    readonly topics?: readonly string[]
    readonly recommendedSourcesEnabled?: boolean
    readonly removeSiteId?: string
    readonly addSite?: string
  }): Reply<CompanionDetail>
  /** 只选择和清点。保留请求编号用来去重，运行另走 runNow。 */
  chooseTidyFolder(input: Target & { readonly clientRequestId: string; readonly place: 'downloads' | 'desktop' | 'other' }): Reply<CompanionDetail>

  runNow(input: Target & PaidAction): Reply<CompanionDetail>
  /** 重新保存只带当前待办编号，不能退回到会请求 AI 的继续操作。 */
  continueRun(input: Target & (PaidAction | { readonly saveAnswerId: string })): Reply<CompanionDetail>
  stopRun(input: Target): Reply<CompanionDetail>
  pause(input: Target): Reply<CompanionDetail>
  resume(input: Target): Reply<CompanionDetail>
  remove(input: Target): Reply<{ readonly undoToken: string }>
  undoRemove(input: { readonly undoToken: string }): Reply<CompanionDetail>

  answerQuestion(input: Target & PaidAction & {
    readonly requestId: string
    readonly answers: Readonly<Record<string, readonly string[]>>
    readonly freeTextAnswers?: Readonly<Record<string, string>>
    readonly unanswered?: boolean
    /** 客户打开“以后按此处理”并看过的那句话，不传就是只算这一次。 */
    readonly remember?: string
  }): Reply<CompanionDetail>
  decideNewFiles(input: Target & { readonly fileIds: readonly string[]; readonly decision: 'allow' | 'ignore' }): Reply<CompanionDetail>

  /** 编辑用 memoryId。restoreId 只补写缺少的编号，撤销用原编号，手动添加用本次新编号。都不传时由主进程生成。 */
  saveMemory(input: Target & { readonly memoryId?: string; readonly restoreId?: string; readonly text: string }): Reply<CompanionDetail>
  removeMemory(input: Target & { readonly memoryId: string }): Reply<CompanionDetail>
  setNewsItemReduced(input: Target & { readonly itemId: string; readonly reduced: boolean }): Reply<CompanionDetail>
  openNewsSource(input: Target & { readonly itemId: string }): Reply<null>

  updateTidyPlan(input: Target & {
    readonly planId: string
    readonly revision: number
    readonly moveFile?: { readonly fileId: string; readonly targetFolderId: string | null }
    readonly renameFolder?: { readonly folderId: string; readonly name: string }
  }): Reply<CompanionDetail>
  confirmTidyPlan(input: Target & { readonly planId: string; readonly revision: number }): Reply<CompanionDetail>
  /** 默认只继续整理 notMoved 里的文件，不用 AI。带 saveRevision 时只补存这一版的记录，过期也不能移动文件。 */
  continueTidyPlan(input: Target & { readonly planId: string; readonly saveRevision?: number }): Reply<CompanionDetail>
  restoreTidyPlan(input: Target & { readonly planId: string }): Reply<CompanionDetail>

  /** 不传 fileId 就是打开输出文件夹。 */
  openOutput(input: Target & { readonly fileId?: string }): Reply<null>
  openTidyFolder(input: Target & { readonly folderId?: string }): Reply<null>
  printResult(input: Target & { readonly runId: string }): Reply<null>
  subscribe(listener: (event: CompanionDomainEvent) => void): UiUnsubscribe
}
