import { isNetworkAuthenticationResponse, networkAuthenticationMessage } from '../network-failure'
import {
  classifyRelayQuotaFailure,
  classifySub2apiBillingFailure,
  extractRelayErrorDetail,
  matchRelayQuotaFailureMessage,
  relayQuotaFailureMessages,
} from '../relay-quota-failure'
import { CHAT_CONVERSATION_IN_USE_MESSAGE } from '../ui-bridge/core/chat-contract'

/**
 * 与 xingmang/core/common.ts 及 xingmang/core/chat-contract.ts 保持同构一致：
 * 受 tsconfig.electron.json rootDir=electron 约束，electron/ 生产文件不可跨 rootDir 导入 xingmang/core/*；
 * 与 ../../xingmang/core/chat-contract 的严格双向类型等价性与运行时一致性由 native-chat-contract.test.ts
 * 在 tsconfig.electron.test.json（rootDir=.）下编译期与单测期双重守卫。
 */
export type UiActionHint =
  | 'sign-in'
  | 'topup'
  | 'install-tool'
  | 'configure-tool'
  | 'choose-other-payment'
  | 'retry'
  | 'continue'
  | 'restart-app'
  | 'none'

export interface UiDomainError<TCode extends string = string> {
  readonly code: TCode
  readonly customerMessage: string
  /** 仅表示换个时间或网络恢复后有可能成功，严禁据此自动重发；对话页给出「继续」还是「重试」按钮以该轮的 `hasProgress` 为准。 */
  readonly retryable: boolean
  readonly actionHint?: UiActionHint
}

export type UiResult<TData, TCode extends string = string> =
  | { readonly ok: true; readonly data: TData }
  | { readonly ok: false; readonly error: UiDomainError<TCode> }

export type UiUnsubscribe = () => void

export const NATIVE_CHAT_PERMISSION_MODES = [
  'ask',
  'accept-edits',
  'auto',
  'full-access',
] as const

export type ChatPermissionMode = (typeof NATIVE_CHAT_PERMISSION_MODES)[number]

export type ChatPermissionSupport =
  | {
      readonly supported: true
      readonly modes: readonly ChatPermissionMode[]
      readonly defaultMode: ChatPermissionMode
    }
  | { readonly supported: false }

export const NATIVE_CHAT_INTERACTION_MODES = [
  'default',
  'plan',
] as const

export type ChatInteractionMode = (typeof NATIVE_CHAT_INTERACTION_MODES)[number]

export type ChatInteractionModeSupport =
  | {
      readonly supported: true
      readonly modes: readonly ChatInteractionMode[]
      readonly defaultMode: ChatInteractionMode
    }
  | { readonly supported: false }

export type ChatAttachmentKind = 'image' | 'text' | 'file'

export interface ChatMessageAttachmentInput {
  readonly attachmentId: string
  readonly name: string
  readonly kind: ChatAttachmentKind
  readonly mimeType?: string
  readonly sizeBytes: number
}

export type ChatErrorCode =
  | 'UNAUTHENTICATED'
  | 'ACCOUNT_SWITCHED'
  | 'INVALID_INPUT'
  | 'INSUFFICIENT_BALANCE'
  | 'CHAT_ALLOWANCE_LIMIT'
  | 'SUBSCRIPTION_LIMIT'
  | 'MODEL_TEMPORARILY_UNAVAILABLE'
  | 'BACKEND_GUARD_BLOCKED'
  | 'TOOL_NOT_INSTALLED'
  | 'TOOL_NOT_CONFIGURED'
  | 'PROVIDER_UNAVAILABLE'
  | 'MODEL_UNAVAILABLE'
  | 'EFFORT_UNSUPPORTED'
  | 'PERMISSION_MODE_UNSUPPORTED'
  | 'PERMISSION_MODE_REQUIRED'
  | 'INTERACTION_MODE_UNSUPPORTED'
  | 'FAST_MODE_UNSUPPORTED'
  | 'COMPACTION_UNSUPPORTED'
  | 'COMPACTION_INSTRUCTIONS_UNSUPPORTED'
  | 'COMPACTION_FAILED'
  | 'VOICE_MODEL_NOT_DOWNLOADED'
  | 'VOICE_MODEL_DOWNLOADING'
  | 'MICROPHONE_PERMISSION_DENIED'
  | 'VOICE_INPUT_UNAVAILABLE'
  | 'VOICE_ALREADY_LISTENING'
  | 'VOICE_NOT_LISTENING'
  | 'ATTACHMENT_IMAGES_UNSUPPORTED'
  | 'ATTACHMENT_LIMIT_EXCEEDED'
  | 'ATTACHMENT_NOT_FOUND'
  | 'SKILL_UNSUPPORTED'
  | 'SKILL_UNAVAILABLE'
  | 'CONVERSATION_NOT_FOUND'
  | 'CONVERSATION_IN_USE'
  | 'CONVERSATION_READ_FAILED'
  | 'CONVERSATION_RECORDS_UNREADABLE'
  | 'PROJECT_FOLDER_NOT_FOUND'
  | 'SEND_UNCONFIRMED'
  | 'FILE_CHANGE_NOT_FOUND'
  | 'FILE_CHANGE_NOT_TEXT'
  | 'FILE_CHANGE_DELETED'
  | 'FILE_CHANGE_DIFF_UNAVAILABLE'
  | 'TOOL_EXITED'
  | 'APP_RESTARTED'
  | 'TURN_ALREADY_RUNNING'
  | 'TURN_NOT_RUNNING'
  | 'TURN_MISMATCH'
  | 'INTERACTIVE_REQUEST_EXPIRED'
  | 'CONTEXT_FULL'
  | 'NETWORK_ERROR'
  | 'PROVIDER_RESPONSE_FAILED'
  | 'NATIVE_OPEN_UNSUPPORTED'
  | 'UNSUPPORTED'

export const NATIVE_CHAT_APPROVAL_DECISIONS = ['allow-once', 'deny'] as const

export type NativeChatApprovalDecision = (typeof NATIVE_CHAT_APPROVAL_DECISIONS)[number]

export type NativeChatErrorCode = ChatErrorCode

export interface NativeChatNormalizedError extends UiDomainError<NativeChatErrorCode> {
  /** 映射至 xingmang/core/chat-contract.ts 标准 ChatErrorCode。 */
  readonly chatErrorCode: ChatErrorCode
}

export type NativeChatResult<TData> =
  | { readonly ok: true; readonly data: TData }
  | { readonly ok: false; readonly error: NativeChatNormalizedError }

export const NATIVE_CHAT_QUESTION_LIMITS = {
  maxQuestions: 8,
  maxOptionsPerQuestion: 20,
  maxTextLength: 2_000,
} as const

export interface ChatQuestionOption {
  readonly label: string
  readonly description?: string
  readonly recommended?: true
}

export interface ChatQuestionItem {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly multiSelect: boolean
  readonly required?: true
  readonly options: readonly ChatQuestionOption[]
  readonly allowFreeText?: boolean
  readonly secretInput?: boolean
}

export const NATIVE_CHAT_EVENT_TYPES = [
  'turn-started',
  'text-delta',
  'message-ended',
  'action-started',
  'action-completed',
  'approval-requested',
  'question-requested',
  'usage',
  'turn-completed',
  'turn-failed',
  'disconnected',
] as const

export type NativeChatEventType = (typeof NATIVE_CHAT_EVENT_TYPES)[number]

export type NativeChatAccessScopeKind =
  | 'ask-each-time'
  | 'workspace-only'
  | 'workspace-and-approved'
  | 'unconstrained-machine'
  | 'none'

/**
 * 各权限档位的真实读写边界说明，供 DeepSeek / Claude / Codex 等实现按实测与源码依据声明。
 */
export interface NativeChatPermissionBoundaryEntry {
  readonly mode: ChatPermissionMode
  readonly readScope: NativeChatAccessScopeKind
  readonly readScopeDescription: string
  readonly writeScope: NativeChatAccessScopeKind
  readonly writeScopeDescription: string
  /** 实测或源码依据引用，例如具体实现文件或真机验收编号。 */
  readonly evidenceRef: string
  /** 当读写范围可能越出当前项目目录时的诚实风险提示；受限时为 null。 */
  readonly unconstrainedWarning: string | null
}

export const DEFAULT_UNCONSTRAINED_READ_WARNING = '可能读到这台电脑上的其他文件'

export const DEFAULT_UNCONSTRAINED_WRITE_WARNING = '可能读写这台电脑上的其他文件'

export interface NativeChatEffortOption {
  readonly id: string
  readonly displayName: string
  readonly isDefault?: boolean
}

export interface NativeChatModelOption {
  readonly id: string
  readonly displayName: string
  readonly isDefault: boolean
  readonly supportsImages: boolean
  /** 必须由工具动态读取；读取不到时必须为 null 或 undefined，绝不硬编码假值。 */
  readonly contextWindowTokens?: number | null
  readonly supportsReasoningEffort: boolean
  /** 必须由工具动态读取；不支持或读取不到时为 null 或 undefined，绝不硬编码假值。 */
  readonly reasoningEfforts?: readonly NativeChatEffortOption[] | null
  readonly defaultReasoningEffort?: string | null
}

/**
 * One stretch of the wait between pressing send and the first word. `find` to
 * `launch` are of the tool itself; `prepare` and `open` contain them.
 */
export type NativeChatTimingStep = 'find' | 'version' | 'models' | 'launch' | 'prepare' | 'open' | 'first-output'

/** For the log. Never add anything that comes from the customer, the project or the site. */
export interface NativeChatTiming {
  readonly providerId: string
  readonly step: NativeChatTimingStep
  readonly milliseconds: number
}

export interface NativeChatReadOptionsInput {
  readonly projectFolder?: string
  readonly modelId?: string | null
  readonly refresh?: boolean
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export interface NativeChatProviderOptions {
  readonly providerId: string
  readonly models: readonly NativeChatModelOption[]
  readonly defaultModelId: string | null
  /** 当前/默认模型的思考强度选项；无法读取时必须为 null 或 undefined。 */
  readonly effortOptions?: readonly NativeChatEffortOption[] | null
  readonly defaultEffort?: string | null
  /** 当前/默认模型的上下文窗口大小；无法读取时必须为 null 或 undefined。 */
  readonly contextWindowTokens?: number | null
  readonly permissionModes: readonly ChatPermissionMode[]
  readonly defaultPermissionMode: ChatPermissionMode | null
  readonly permissionBoundaries?: readonly NativeChatPermissionBoundaryEntry[]
  readonly interactionModeSupport: ChatInteractionModeSupport
  readonly supportsPlanMode: boolean
}

export interface NativeChatOpenOrResumeSessionInput {
  readonly projectFolder: string
  readonly modelId?: string | null
  readonly reasoningEffort?: string | null
  readonly permissionMode?: ChatPermissionMode | null
  /** 来自持久化记录或设置的已保存权限档位；缺失或失效时严格回落到每次询问档位。 */
  readonly storedPermissionMode?: unknown
  readonly interactionMode?: ChatInteractionMode | null
  /** 可选已有会话编号，用于续接工具自身既有对话。 */
  readonly nativeSessionId?: string | null
  /** Only for an explicit Codex fork. Resuming the source instead would write to the wrong conversation. */
  readonly forkFromNativeSessionId?: string
  readonly sessionRevision?: number
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export interface NativeChatAdapterOpenOrResumeSessionInput {
  readonly projectFolder: string
  readonly modelId?: string | null
  readonly reasoningEffort?: string | null
  readonly permissionMode: ChatPermissionMode
  readonly interactionMode?: ChatInteractionMode | null
  readonly nativeSessionId?: string | null
  readonly forkFromNativeSessionId?: string
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export interface NativeChatSessionHandle {
  readonly nativeSessionId: string
  readonly resumed: boolean
  readonly projectFolder?: string
  readonly modelId?: string | null
  readonly reasoningEffort?: string | null
  readonly permissionMode?: ChatPermissionMode
  readonly interactionMode?: ChatInteractionMode | null
}

export interface NativeChatSendMessageInput {
  /** 必填非空幂等请求编号；相同请求编号全局最多向上游执行一次。 */
  readonly requestId: string
  readonly nativeSessionId: string
  readonly text: string
  readonly turnId?: string
  readonly modelId?: string | null
  readonly reasoningEffort?: string | null
  readonly permissionMode?: ChatPermissionMode | null
  /** 来自持久化记录或设置的已保存权限档位；缺失或失效时严格回落到每次询问档位。 */
  readonly storedPermissionMode?: unknown
  readonly interactionMode?: ChatInteractionMode | null
  readonly attachments?: readonly ChatMessageAttachmentInput[]
  readonly skillIds?: readonly string[]
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export interface NativeChatAdapterSendMessageInput {
  readonly requestId: string
  readonly nativeSessionId: string
  readonly text: string
  readonly turnId?: string
  readonly modelId?: string | null
  readonly reasoningEffort?: string | null
  readonly permissionMode: ChatPermissionMode
  readonly interactionMode?: ChatInteractionMode | null
  readonly attachments?: readonly ChatMessageAttachmentInput[]
  readonly skillIds?: readonly string[]
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export interface NativeChatAdapterSendMessageResult {
  readonly requestId: string
  readonly nativeSessionId: string
  readonly turnId: string
  readonly accepted: boolean
}

export type NativeChatSendMessageResult =
  | {
      readonly accepted: true
      readonly requestId: string
      readonly nativeSessionId: string
      readonly turnId: string
      readonly modelId: string | null
      readonly reasoningEffort: string | null
      readonly permissionMode: ChatPermissionMode
      readonly interactionMode: ChatInteractionMode | null
      /** 当缺失或失效的权限档位退回默认安全档时记录原来的请求/存储值。 */
      readonly requestedPermissionMode?: string | null
      readonly deduplicated?: boolean
    }
  | {
      readonly accepted: false
      readonly reason: 'stopped' | 'turn-already-running'
      readonly code: 'TURN_NOT_RUNNING' | 'TURN_ALREADY_RUNNING' | 'ACCOUNT_SWITCHED'
      readonly requestId: string
      readonly nativeSessionId: string
      readonly turnId?: string
      readonly customerMessage: string
      readonly modelId?: string | null
      readonly reasoningEffort?: string | null
      readonly permissionMode?: ChatPermissionMode
      readonly interactionMode?: ChatInteractionMode | null
      readonly requestedPermissionMode?: string | null
      readonly deduplicated?: boolean
    }

export interface NativeChatStopTurnInput {
  readonly nativeSessionId: string
  readonly turnId?: string
  readonly requestId?: string
  readonly reason?: string
  readonly timeoutMs?: number
}

export interface NativeChatStopTurnResult {
  readonly nativeSessionId: string
  readonly stoppedTurnId: string | null
  readonly abortedUpstream: boolean
  readonly stopped?: boolean
  readonly forced?: boolean
  readonly timedOut?: boolean
  readonly customerMessage?: string
}

export interface NativeChatRespondApprovalInput {
  readonly nativeSessionId: string
  readonly approvalId: string
  readonly decision: NativeChatApprovalDecision
  readonly turnId?: string
  readonly reason?: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface NativeChatRespondApprovalResult {
  readonly approvalId: string
  readonly decision: NativeChatApprovalDecision
  readonly accepted: boolean
}

export interface NativeChatRespondQuestionInput {
  readonly nativeSessionId: string
  readonly questionId: string
  readonly turnId?: string
  /** 按题号存放选中选项标签；若 answers 与 freeTextAnswers 中均未包含某个题号，即表示该题未回答，底层工具接入须如实告知工具未回答，不得代填推荐项或默认值。 */
  readonly answers?: Readonly<Record<string, readonly string[]>>
  /** 按题号存放自行输入的文字；若 answers 与 freeTextAnswers 中均未包含某个题号即表示该题未回答（单选题不可同时提交选项与自由输入，多选题允许同时提交）。 */
  readonly freeTextAnswers?: Readonly<Record<string, string>>
  /** 整组未回答（客户侧仅在组内无必答题时允许传入，守卫超限自动退回时亦会携带；一题未答且未传时由守卫自动补为 true）。 */
  readonly unanswered?: boolean
  readonly reason?: string
  readonly signal?: AbortSignal
}

export interface NativeChatRespondQuestionResult {
  readonly questionId: string
  readonly accepted: boolean
  readonly unanswered: boolean
}

export interface NativeChatCloseOptions {
  readonly nativeSessionId?: string
  readonly timeoutMs?: number
  readonly reason?: 'close' | 'shutdown' | 'account-switched' | 'stop-timeout'
}

export interface NativeChatCloseResult {
  readonly closed: boolean
  readonly forced: boolean
  readonly timedOut: boolean
  readonly customerMessage?: string
}

export interface NativeChatAccountSwitchOptions {
  readonly timeoutMs?: number
}

export interface NativeChatAccountSwitchResult {
  readonly sessionRevision: number
  readonly closedSessionIds: readonly string[]
  readonly unclosedSessionIds: readonly string[]
  readonly forcedSessionIds: readonly string[]
  readonly timedOut: boolean
  readonly forced: boolean
  readonly customerMessage?: string
}

/**
 * 令牌用量信息。不可用字段必须省略或保持 undefined，绝不以 0 冒充；
 * 若整份用量均不可用，则不得发送 usage 事件或 turn-completed.usage。
 */
export interface NativeChatTokenUsage {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly totalTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly contextWindowTokens?: number | null
}

export interface NativeChatTurnStartedEvent {
  readonly type: 'turn-started'
  readonly nativeSessionId: string
  readonly turnId: string
  readonly requestId?: string
  readonly modelId?: string | null
  readonly permissionMode?: ChatPermissionMode
  readonly interactionMode?: ChatInteractionMode | null
  readonly timestamp?: string
}

export interface NativeChatTextDeltaEvent {
  readonly type: 'text-delta'
  readonly nativeSessionId: string
  readonly turnId: string
  readonly requestId?: string
  readonly delta: string
  readonly channel?: 'text' | 'reasoning'
  readonly timestamp?: string
}

/** What the AI says next is a message of its own, although no step came in between. */
export interface NativeChatMessageEndedEvent {
  readonly type: 'message-ended'
  readonly nativeSessionId: string
  readonly turnId: string
  readonly requestId?: string
  readonly timestamp?: string
}

export interface NativeChatActionStartedEvent {
  readonly type: 'action-started'
  readonly nativeSessionId: string
  readonly turnId: string
  readonly requestId?: string
  readonly actionId: string
  readonly actionType: string
  readonly title: string
  readonly toolName?: string
  readonly server?: string
  readonly arguments?: unknown
  readonly detailsTruncated?: boolean
  readonly timestamp?: string
}

export interface NativeChatActionCompletedEvent {
  readonly type: 'action-completed'
  readonly nativeSessionId: string
  readonly turnId: string
  readonly requestId?: string
  readonly actionId: string
  readonly actionType: string
  readonly title?: string
  readonly toolName?: string
  readonly status: 'completed' | 'failed' | 'canceled'
  readonly output?: unknown
  readonly error?: string
  readonly detailsTruncated?: boolean
  readonly timestamp?: string
}

export interface NativeChatApprovalRequestedEvent {
  readonly type: 'approval-requested'
  readonly nativeSessionId: string
  readonly turnId?: string
  readonly requestId?: string
  readonly approvalId: string
  /** The announced action this is about, when the tool says so. */
  readonly actionId?: string
  readonly toolName: string
  readonly summary: string
  readonly server?: string
  readonly arguments?: unknown
  /** A helper asks, not the main AI: its number in this turn, from 1. */
  readonly subagentNumber?: number
  readonly detailsTruncated?: boolean
  readonly allowedDecisions: readonly NativeChatApprovalDecision[]
  readonly timestamp?: string
}

export interface NativeChatQuestionRequestedEvent {
  readonly type: 'question-requested'
  readonly nativeSessionId: string
  readonly turnId?: string
  readonly requestId?: string
  readonly questionId: string
  readonly questions: readonly ChatQuestionItem[]
  readonly replyAsMessage?: true
  readonly timestamp?: string
}

export interface NativeChatUsageEvent {
  readonly type: 'usage'
  readonly nativeSessionId: string
  readonly turnId?: string
  readonly requestId?: string
  readonly usage: NativeChatTokenUsage
  readonly timestamp?: string
}

export interface NativeChatTurnCompletedEvent {
  readonly type: 'turn-completed'
  readonly nativeSessionId: string
  readonly turnId: string
  readonly requestId?: string
  readonly text?: string
  /** `text` is the last message alone. Without it, it may as well be the whole turn over again. */
  readonly lastMessageOnly?: true
  readonly usage?: NativeChatTokenUsage
  readonly stopReason?: string
  readonly timestamp?: string
}

export interface NativeChatTurnFailedEvent {
  readonly type: 'turn-failed'
  readonly nativeSessionId: string
  readonly turnId?: string
  readonly requestId?: string
  readonly error: NativeChatNormalizedError
  readonly timestamp?: string
}

/** 对话后端入站断连事件；`reason` 仅用于主进程诊断日志，守卫层向渲染层转发前会剥离并保证附带规范化 `error`。 */
export interface NativeChatAdapterDisconnectedEvent {
  readonly type: 'disconnected'
  readonly nativeSessionId: string
  readonly turnId?: string
  readonly requestId?: string
  /** 仅输入使用，不会转发到守卫订阅端。 */
  readonly reason?: string
  readonly error?: NativeChatNormalizedError
  readonly timestamp?: string
}

/** 守卫出站断连事件：不含原始 `reason`，必带集中规范化中文 `error`。 */
export interface NativeChatDisconnectedEvent {
  readonly type: 'disconnected'
  readonly nativeSessionId: string
  readonly turnId?: string
  readonly requestId?: string
  readonly error: NativeChatNormalizedError
  readonly timestamp?: string
}

export type NativeChatAdapterEvent =
  | NativeChatTurnStartedEvent
  | NativeChatTextDeltaEvent
  | NativeChatMessageEndedEvent
  | NativeChatActionStartedEvent
  | NativeChatActionCompletedEvent
  | NativeChatApprovalRequestedEvent
  | NativeChatQuestionRequestedEvent
  | NativeChatUsageEvent
  | NativeChatTurnCompletedEvent
  | NativeChatTurnFailedEvent
  | NativeChatAdapterDisconnectedEvent

export type NativeChatGuardEvent =
  | NativeChatTurnStartedEvent
  | NativeChatTextDeltaEvent
  | NativeChatMessageEndedEvent
  | NativeChatActionStartedEvent
  | NativeChatActionCompletedEvent
  | NativeChatApprovalRequestedEvent
  | NativeChatQuestionRequestedEvent
  | NativeChatUsageEvent
  | NativeChatTurnCompletedEvent
  | NativeChatTurnFailedEvent
  | NativeChatDisconnectedEvent

export interface NativeChatProviderAdapter {
  readonly providerId: string
  readOptions(input?: NativeChatReadOptionsInput): Promise<NativeChatProviderOptions>
  openOrResumeSession(input: NativeChatAdapterOpenOrResumeSessionInput): Promise<NativeChatSessionHandle>
  sendMessage(input: NativeChatAdapterSendMessageInput): Promise<NativeChatAdapterSendMessageResult>
  stopTurn(input: NativeChatStopTurnInput): Promise<NativeChatStopTurnResult>
  respondApproval(input: NativeChatRespondApprovalInput): Promise<NativeChatRespondApprovalResult>
  respondQuestion(input: NativeChatRespondQuestionInput): Promise<NativeChatRespondQuestionResult>
  close(options?: NativeChatCloseOptions): Promise<NativeChatCloseResult | void>
  forceTerminate(options?: NativeChatCloseOptions): Promise<void> | void
  subscribe(listener: (event: NativeChatAdapterEvent) => void): UiUnsubscribe
}

export class NativeChatAdapterError extends Error {
  readonly code: NativeChatErrorCode | string
  readonly customerMessage?: string
  readonly retryable: boolean
  readonly actionHint?: UiActionHint
  readonly statusCode?: number
  readonly kind?: string | null
  readonly cause?: unknown

  constructor(
    code: NativeChatErrorCode | string,
    message: string,
    options: {
      readonly customerMessage?: string
      readonly retryable?: boolean
      readonly actionHint?: UiActionHint
      readonly statusCode?: number
      readonly kind?: string | null
      readonly cause?: unknown
    } = {},
  ) {
    super(message)
    this.name = 'NativeChatAdapterError'
    this.code = code
    if (options.customerMessage !== undefined) this.customerMessage = options.customerMessage
    this.retryable = options.retryable ?? false
    if (options.actionHint !== undefined) this.actionHint = options.actionHint
    if (options.statusCode !== undefined) this.statusCode = options.statusCode
    if (options.kind !== undefined) this.kind = options.kind
    if (options.cause !== undefined) this.cause = options.cause
  }
}

const CHAT_ERROR_CODE_EXHAUSTIVE: Record<ChatErrorCode, true> = {
  UNAUTHENTICATED: true,
  ACCOUNT_SWITCHED: true,
  INVALID_INPUT: true,
  INSUFFICIENT_BALANCE: true,
  CHAT_ALLOWANCE_LIMIT: true,
  SUBSCRIPTION_LIMIT: true,
  MODEL_TEMPORARILY_UNAVAILABLE: true,
  BACKEND_GUARD_BLOCKED: true,
  TOOL_NOT_INSTALLED: true,
  TOOL_NOT_CONFIGURED: true,
  PROVIDER_UNAVAILABLE: true,
  MODEL_UNAVAILABLE: true,
  EFFORT_UNSUPPORTED: true,
  PERMISSION_MODE_UNSUPPORTED: true,
  PERMISSION_MODE_REQUIRED: true,
  INTERACTION_MODE_UNSUPPORTED: true,
  FAST_MODE_UNSUPPORTED: true,
  COMPACTION_UNSUPPORTED: true,
  COMPACTION_INSTRUCTIONS_UNSUPPORTED: true,
  COMPACTION_FAILED: true,
  VOICE_MODEL_NOT_DOWNLOADED: true,
  VOICE_MODEL_DOWNLOADING: true,
  MICROPHONE_PERMISSION_DENIED: true,
  VOICE_INPUT_UNAVAILABLE: true,
  VOICE_ALREADY_LISTENING: true,
  VOICE_NOT_LISTENING: true,
  ATTACHMENT_IMAGES_UNSUPPORTED: true,
  ATTACHMENT_LIMIT_EXCEEDED: true,
  ATTACHMENT_NOT_FOUND: true,
  SKILL_UNSUPPORTED: true,
  SKILL_UNAVAILABLE: true,
  CONVERSATION_NOT_FOUND: true,
  CONVERSATION_IN_USE: true,
  CONVERSATION_READ_FAILED: true,
  CONVERSATION_RECORDS_UNREADABLE: true,
  PROJECT_FOLDER_NOT_FOUND: true,
  SEND_UNCONFIRMED: true,
  FILE_CHANGE_NOT_FOUND: true,
  FILE_CHANGE_NOT_TEXT: true,
  FILE_CHANGE_DELETED: true,
  FILE_CHANGE_DIFF_UNAVAILABLE: true,
  TOOL_EXITED: true,
  APP_RESTARTED: true,
  TURN_ALREADY_RUNNING: true,
  TURN_NOT_RUNNING: true,
  TURN_MISMATCH: true,
  INTERACTIVE_REQUEST_EXPIRED: true,
  CONTEXT_FULL: true,
  NETWORK_ERROR: true,
  PROVIDER_RESPONSE_FAILED: true,
  NATIVE_OPEN_UNSUPPORTED: true,
  UNSUPPORTED: true,
}

const UPSTREAM_CODE_TO_CHAT_ERROR: Readonly<Record<string, ChatErrorCode>> = {
  privilegeRejected: 'BACKEND_GUARD_BLOCKED',
  bundleMissing: 'TOOL_NOT_INSTALLED',
  executableInvalid: 'TOOL_NOT_INSTALLED',
  pathUnsafe: 'INVALID_INPUT',
  workerStartFailed: 'PROVIDER_UNAVAILABLE',
  workerCrashed: 'PROVIDER_UNAVAILABLE',
  workerTimeout: 'NETWORK_ERROR',
  workerDisposed: 'PROVIDER_UNAVAILABLE',
  workerSuspended: 'PROVIDER_UNAVAILABLE',
  accountSwitched: 'ACCOUNT_SWITCHED',
  invalidRequest: 'INVALID_INPUT',
  internalError: 'PROVIDER_RESPONSE_FAILED',
  modelProviderNotConfigured: 'TOOL_NOT_CONFIGURED',
  contextWindowExceeded: 'CONTEXT_FULL',
  context_length_exceeded: 'CONTEXT_FULL',
  usageLimitExceeded: 'MODEL_TEMPORARILY_UNAVAILABLE',
  insufficient_quota: 'MODEL_TEMPORARILY_UNAVAILABLE',
  insufficient_user_quota: 'MODEL_TEMPORARILY_UNAVAILABLE',
  insufficientBalance: 'MODEL_TEMPORARILY_UNAVAILABLE',
  unauthorized: 'UNAUTHENTICATED',
  authentication_error: 'UNAUTHENTICATED',
  invalid_api_key: 'TOOL_NOT_CONFIGURED',
  INVALID_API_KEY: 'TOOL_NOT_CONFIGURED',
  API_KEY_DISABLED: 'TOOL_NOT_CONFIGURED',
  API_KEY_EXPIRED: 'TOOL_NOT_CONFIGURED',
  modelNotFound: 'MODEL_UNAVAILABLE',
  model_not_found: 'MODEL_UNAVAILABLE',
  turnAlreadyRunning: 'TURN_ALREADY_RUNNING',
  turn_already_running: 'TURN_ALREADY_RUNNING',
  turnNotRunning: 'TURN_NOT_RUNNING',
  turn_not_running: 'TURN_NOT_RUNNING',
  turnMismatch: 'TURN_MISMATCH',
  turn_mismatch: 'TURN_MISMATCH',
  approvalExpired: 'INTERACTIVE_REQUEST_EXPIRED',
  approval_expired: 'INTERACTIVE_REQUEST_EXPIRED',
  interactive_request_expired: 'INTERACTIVE_REQUEST_EXPIRED',
  permissionModeUnsupported: 'PERMISSION_MODE_UNSUPPORTED',
  interactionModeUnsupported: 'INTERACTION_MODE_UNSUPPORTED',
  effortUnsupported: 'EFFORT_UNSUPPORTED',
  ENOENT: 'TOOL_NOT_INSTALLED',
  EACCES: 'BACKEND_GUARD_BLOCKED',
  EPERM: 'BACKEND_GUARD_BLOCKED',
  ECONNREFUSED: 'NETWORK_ERROR',
  ECONNRESET: 'NETWORK_ERROR',
  ETIMEDOUT: 'NETWORK_ERROR',
  ESOCKETTIMEDOUT: 'NETWORK_ERROR',
  ENOTFOUND: 'NETWORK_ERROR',
  EAI_AGAIN: 'NETWORK_ERROR',
  EHOSTUNREACH: 'NETWORK_ERROR',
  ENETUNREACH: 'NETWORK_ERROR',
  EPIPE: 'NETWORK_ERROR',
  ABORT_ERR: 'TURN_NOT_RUNNING',
}

/**
 * 面向客户展示的集中中文错误文案表；禁止泄露上游英文原文、路径或内部技术词。
 */
export const NATIVE_CHAT_CUSTOMER_MESSAGES: Readonly<Record<NativeChatErrorCode, string>> = {
  UNAUTHENTICATED: '当前账号未登录或登录已过期，请重新登录后再试。',
  ACCOUNT_SWITCHED: '当前账号已切换，当前对话已失效，请重新打开。',
  INVALID_INPUT: '操作未完成，请重试。',
  INSUFFICIENT_BALANCE: relayQuotaFailureMessages.balance,
  CHAT_ALLOWANCE_LIMIT: '对话密钥的额度上限已用完，请在「设置 › API Key」中选择「改额度」调高上限。',
  SUBSCRIPTION_LIMIT: '订阅额度暂不可用，请检查订阅或调整扣费顺序。',
  MODEL_TEMPORARILY_UNAVAILABLE: '这个模型暂时用不了，换一个模型试试',
  BACKEND_GUARD_BLOCKED: '当前操作未通过安全校验或策略拦截，无法继续执行。',
  TOOL_NOT_INSTALLED: '当前对话工具尚未安装或缺少运行文件，请先完成安装。',
  TOOL_NOT_CONFIGURED: '当前对话工具尚未完成配置，请检查当前账号配置或自有凭据。',
  PROVIDER_UNAVAILABLE: '当前对话服务暂不可用，请稍后再试。',
  MODEL_UNAVAILABLE: '所选模型当前不可用，请重新选择受支持的模型。',
  EFFORT_UNSUPPORTED: '所选思考强度不被当前模型支持，请更换选项。',
  PERMISSION_MODE_UNSUPPORTED: '当前工具不支持所选权限档位，请重新选择受支持的权限档位。',
  PERMISSION_MODE_REQUIRED: '当前工具不支持「每次询问」权限档位，请先选择受支持的权限档位后再发送。',
  INTERACTION_MODE_UNSUPPORTED: '当前工具不支持所选交互方式。',
  FAST_MODE_UNSUPPORTED: '当前工具或所选模型不支持快速档，请切换到支持快速档的模型。',
  COMPACTION_UNSUPPORTED: '当前工具暂不支持手动压缩上下文。',
  COMPACTION_INSTRUCTIONS_UNSUPPORTED: '当前工具暂不支持在压缩上下文时附带自定义指令，请清空指令后再试。',
  COMPACTION_FAILED: '上下文压缩失败，请稍后重试。',
  VOICE_MODEL_NOT_DOWNLOADED: '本地离线语音模型尚未下载，请先下载模型后再开始语音输入。',
  VOICE_MODEL_DOWNLOADING: '本地离线语音模型正在下载中，请等待下载完成。',
  MICROPHONE_PERMISSION_DENIED: '未获得麦克风访问权限，请先开启权限后再使用语音输入。',
  VOICE_INPUT_UNAVAILABLE: '当前无法启动语音输入，请稍后重试。',
  VOICE_ALREADY_LISTENING: '当前已在语音输入中，请先结束本轮听写。',
  VOICE_NOT_LISTENING: '当前未在进行语音输入。',
  ATTACHMENT_IMAGES_UNSUPPORTED: '当前所选模型仅支持纯文字输入，无法附带图片发送。',
  ATTACHMENT_LIMIT_EXCEEDED: '附带文件数量或体积超出工具限制。',
  ATTACHMENT_NOT_FOUND: '指定的附件不存在或已失效，请重新添加。',
  SKILL_UNSUPPORTED: '当前对话工具不支持以该方式附带技能。',
  SKILL_UNAVAILABLE: '没有找到所选的技能，可能已被移除、停用或改名。这条消息没有发出去，请重新选择技能。',
  CONVERSATION_NOT_FOUND: '对话已关闭，请重新打开。',
  CONVERSATION_IN_USE: CHAT_CONVERSATION_IN_USE_MESSAGE,
  CONVERSATION_READ_FAILED: '对话内容读取失败，请重新读取。',
  CONVERSATION_RECORDS_UNREADABLE: '本机的对话列表无法打开，可以保留旧文件并重新开始。',
  PROJECT_FOLDER_NOT_FOUND: '找不到这段对话的工作文件夹，可能已改名、移走或删除。请恢复原来的文件夹，或新建对话。',
  SEND_UNCONFIRMED: '未能确认上一次发送的结果，请先核对对话内容。',
  FILE_CHANGE_NOT_FOUND: '未找到对应的文件改动记录。',
  FILE_CHANGE_NOT_TEXT: '该文件不是纯文本格式，请在系统中打开查看。',
  FILE_CHANGE_DELETED: '该文件已被删除，无法查看或打开。',
  FILE_CHANGE_DIFF_UNAVAILABLE: '该文件的改动暂无对比内容，可直接用系统软件打开查看。',
  TOOL_EXITED: '当前对话工具已退出，未完成的部分需要手动继续。',
  APP_RESTARTED: '软件已退出过，未完成的部分需要手动继续。',
  TURN_ALREADY_RUNNING: '正在回答上一条消息，请等待完成或先停止。',
  TURN_NOT_RUNNING: '当前没有正在回答的内容。',
  TURN_MISMATCH: '当前回答状态已变化，请重试。',
  INTERACTIVE_REQUEST_EXPIRED: '这项操作已处理或已过期。',
  CONTEXT_FULL: '当前对话上下文长度已达模型上限，请精简内容或新建对话。',
  NETWORK_ERROR: '网络连接异常或请求超时，请检查网络后重试。',
  PROVIDER_RESPONSE_FAILED: '回答中断，请稍后重试。',
  NATIVE_OPEN_UNSUPPORTED: '当前平台或工具暂不支持直接打开原生桌面应用。',
  UNSUPPORTED: '当前工具暂不支持该操作。',
}

/**
 * Every message sends the whole conversation again, pictures included. Once
 * that is over what the loopback relay takes, no later message gets through
 * either, so this must not ask the customer to try again.
 */
export const conversationTooLargeMessage = '这个对话里的图片或内容太多，已经无法继续发送。请新建对话继续。'
export const chatGroupUnavailableMessage = '当前账号不能使用这个分组，请换一个分组或模型后重试。'

/**
 * The most our local gateways take in one request. The whole conversation,
 * pictures included, goes out again with every request, tool steps too.
 * Public limits in December 2026: Claude 128 MB (32 MB on Microsoft Foundry),
 * DeepSeek 48 MB, OpenAI 512 MB, new-api 128 MB unless configured otherwise.
 * Stay at the smallest; whoever takes less answers 413, which is handled.
 */
export const nativeChatRequestLimitBytes = 32 * 1024 * 1024

export const NATIVE_CHAT_GUARD_MESSAGES = {
  operationFailedRetry: '操作未完成，请重试。',
  serviceClosed: '当前对话服务已关闭，无法继续操作。',
  invalidSessionOptions: '操作未完成，请重试。',
  emptyProjectFolder: '操作未完成，请重试。',
  oldRevisionBlocked: '当前账号已切换，请重新打开对话后再试。',
  emptyRequestId: '操作未完成，请重试。',
  emptySessionId: '操作未完成，请重试。',
  invalidMessageText: '操作未完成，请重试。',
  emptyModelId: '当前未选择有效模型，请重新选择受支持的模型。',
  unsupportedModel: '当前工具不支持所选模型，请重新选择。',
  imagesUnsupportedByModel: '当前所选模型仅支持文字输入，无法附带图片。',
  unsupportedEffort: '当前模型不支持所选思考强度。',
  unsupportedPermissionMode: '当前工具不支持所选权限档位，请重新选择受支持的权限档位。',
  permissionModeRequired: NATIVE_CHAT_CUSTOMER_MESSAGES.PERMISSION_MODE_REQUIRED,
  unsupportedInteractionMode: '当前工具不支持所选交互方式。',
  missingUpstreamSessionId: '对话未能成功打开，请重试。',
  mismatchedUpstreamPermission: '实际权限与所选不一致，已关闭这个对话，请重新选择权限。',
  staleRequestAcrossAccount: '当前账号已切换，请重新发送消息。',
  duplicateRequestAcrossSession: '操作未完成，请重试。',
  stoppedBeforeUpstream: '已停止，这条消息没有继续执行。',
  stoppedDuringSend: '已停止，这条消息没有继续执行。',
  stoppingInProgress: '正在停止，请稍候。',
  forceTerminateFailed: '未能停止，请退出星芒后重新打开。',
  turnAlreadyRunning: NATIVE_CHAT_CUSTOMER_MESSAGES.TURN_ALREADY_RUNNING,
  turnNotRunning: NATIVE_CHAT_CUSTOMER_MESSAGES.TURN_NOT_RUNNING,
  conversationNotFound: NATIVE_CHAT_CUSTOMER_MESSAGES.CONVERSATION_NOT_FOUND,
  invalidStopInput: '操作未完成，请重试。',
  invalidApprovalInput: '操作未完成，请重试。',
  emptyApprovalIds: '操作未完成，请重试。',
  allowAlwaysUnsupported: '当前操作仅支持单次允许或拒绝，不支持始终允许。',
  invalidApprovalDecision: '操作未完成，请重试。',
  disallowedApprovalDecision: '当前工具未提供该确认选项，请重新选择允许或拒绝。',
  approvalExpired: NATIVE_CHAT_CUSTOMER_MESSAGES.INTERACTIVE_REQUEST_EXPIRED,
  questionExpired: NATIVE_CHAT_CUSTOMER_MESSAGES.INTERACTIVE_REQUEST_EXPIRED,
  questionAnswerRequired: '请先回答必答题。',
  questionInvalidChoice: '所选答案不在可选项范围内，请重新选择。',
  questionSingleSelectOnly: '该问题仅支持单选，请只选择一项。',
  questionSingleSelectExclusive: '单选题只能选择一项或自行输入文字，不能同时提交。',
  questionFreeTextUnsupported: '该问题不支持自行输入，请从可选项中选择。',
  questionFreeTextTooLong: '输入内容超出长度上限，请精简后再试。',
} as const

const DEFAULT_ACTION_HINT_BY_CODE: Readonly<Partial<Record<NativeChatErrorCode, UiActionHint>>> = {
  UNAUTHENTICATED: 'sign-in',
  INSUFFICIENT_BALANCE: 'topup',
  CHAT_ALLOWANCE_LIMIT: 'configure-tool',
  SUBSCRIPTION_LIMIT: 'choose-other-payment',
  MODEL_TEMPORARILY_UNAVAILABLE: 'retry',
  TOOL_NOT_INSTALLED: 'install-tool',
  TOOL_NOT_CONFIGURED: 'configure-tool',
  PERMISSION_MODE_REQUIRED: 'configure-tool',
  COMPACTION_FAILED: 'retry',
  VOICE_INPUT_UNAVAILABLE: 'retry',
  NETWORK_ERROR: 'retry',
  PROVIDER_RESPONSE_FAILED: 'retry',
  CONVERSATION_READ_FAILED: 'retry',
  CONVERSATION_IN_USE: 'retry',
  TOOL_EXITED: 'continue',
  APP_RESTARTED: 'continue',
}

const RETRYABLE_ERROR_CODES = new Set<NativeChatErrorCode>([
  'MODEL_TEMPORARILY_UNAVAILABLE',
  'CONVERSATION_IN_USE',
  'NETWORK_ERROR',
  'PROVIDER_RESPONSE_FAILED',
  'PROVIDER_UNAVAILABLE',
  'COMPACTION_FAILED',
  'VOICE_INPUT_UNAVAILABLE',
  'CONVERSATION_READ_FAILED',
])

export function isPermissionMode(value: unknown): value is ChatPermissionMode {
  return typeof value === 'string' && NATIVE_CHAT_PERMISSION_MODES.includes(value as ChatPermissionMode)
}

export function isInteractionMode(value: unknown): value is ChatInteractionMode {
  return typeof value === 'string' && NATIVE_CHAT_INTERACTION_MODES.includes(value as ChatInteractionMode)
}

export function isChatErrorCode(value: unknown): value is ChatErrorCode {
  return typeof value === 'string' && Object.hasOwn(CHAT_ERROR_CODE_EXHAUSTIVE, value)
}

export function isNativeChatErrorCode(value: unknown): value is NativeChatErrorCode {
  return isChatErrorCode(value)
}

function mapHttpStatusToChatErrorCode(statusCode: number): ChatErrorCode | null {
  if (isNetworkAuthenticationResponse(statusCode)) return 'NETWORK_ERROR'
  if (statusCode === 401) return 'UNAUTHENTICATED'
  if (statusCode === 402) return 'MODEL_TEMPORARILY_UNAVAILABLE'
  if (statusCode === 403) return 'BACKEND_GUARD_BLOCKED'
  if (statusCode === 404) return 'MODEL_UNAVAILABLE'
  if (statusCode === 408 || statusCode === 502 || statusCode === 503 || statusCode === 504) return 'NETWORK_ERROR'
  if (statusCode === 413) return 'ATTACHMENT_LIMIT_EXCEEDED'
  if (statusCode === 429 || statusCode >= 500) return 'PROVIDER_RESPONSE_FAILED'
  if (statusCode >= 400) return 'INVALID_INPUT'
  return null
}

export interface NativeChatQuotaContext {
  readonly siteId: 'xm' | 'api'
  readonly keyTail?: string
  /** Only a recent reading of this account can contradict a wallet refusal. */
  readonly hasBalance?: boolean
}

type QuotaPeriod = '每日' | '每周' | '每月' | `${number}小时`

// Only these choices may cross a restart. Never store a provider message,
// account balance or credential in the conversation index.
export type StoredQuotaFailure =
  | { code: 'INSUFFICIENT_BALANCE' | 'MODEL_TEMPORARILY_UNAVAILABLE' }
  | { code: 'CHAT_ALLOWANCE_LIMIT'; reason?: 'remaining' | QuotaPeriod; keyTail?: string }
  | { code: 'SUBSCRIPTION_LIMIT'; reason?: 'inactive' | 'exhausted' | QuotaPeriod }

function isQuotaPeriod(value: unknown): value is QuotaPeriod {
  return typeof value === 'string' && /^(?:[1-9]\d{0,2}小时|每日|每周|每月)$/.test(value)
}

function quotaPeriod(text: string): QuotaPeriod | undefined {
  const period = /([1-9]\d{0,2}小时|每日|每周|每月)限额已用完/.exec(text)?.[1]
  if (isQuotaPeriod(period)) return period
  if (/daily usage limit exceeded/i.test(text)) return '每日'
  if (/weekly usage limit exceeded/i.test(text)) return '每周'
  if (/monthly usage limit exceeded/i.test(text)) return '每月'
  return undefined
}

export function toStoredQuotaFailure(
  { code, customerMessage }: Pick<NativeChatNormalizedError, 'code' | 'customerMessage'>,
): StoredQuotaFailure | undefined {
  if (code === 'INSUFFICIENT_BALANCE' || code === 'MODEL_TEMPORARILY_UNAVAILABLE') return { code }
  if (code === 'CHAT_ALLOWANCE_LIMIT') {
    const keyTail = /^对话密钥（尾号 ([A-Za-z0-9_-]{4})）/.exec(customerMessage)?.[1]
    const reason = customerMessage.includes('剩余额度不足') ? 'remaining' : quotaPeriod(customerMessage)
    return { code, ...(keyTail && { keyTail }), ...(reason && { reason }) }
  }
  if (code === 'SUBSCRIPTION_LIMIT') {
    const reason = customerMessage.includes('没有生效的订阅') ? 'inactive'
      : customerMessage.includes('订阅额度已用完') ? 'exhausted' : quotaPeriod(customerMessage)
    return { code, ...(reason && { reason }) }
  }
  return undefined
}

function quotaFailure(failure: StoredQuotaFailure): NativeChatNormalizedError {
  const { code } = failure
  let customerMessage = NATIVE_CHAT_CUSTOMER_MESSAGES[code]
  let actionHint = DEFAULT_ACTION_HINT_BY_CODE[code]
  if (failure.code === 'CHAT_ALLOWANCE_LIMIT') {
    const key = failure.keyTail ? `对话密钥（尾号 ${failure.keyTail}）` : '对话密钥'
    if (isQuotaPeriod(failure.reason)) {
      customerMessage = `${key}的${failure.reason}限额已用完，下一周期开始时自动恢复。`
      actionHint = 'retry'
    } else if (failure.reason === 'remaining') {
      customerMessage = `${key}的剩余额度不足以支付本次请求，请在「设置 › API Key」中选择「改额度」调高上限。`
    } else {
      customerMessage = customerMessage.replace('对话密钥', key)
    }
  } else if (failure.code === 'SUBSCRIPTION_LIMIT') {
    if (failure.reason === 'inactive') customerMessage = '没有生效的订阅，请检查订阅或调整扣费顺序。'
    if (failure.reason === 'exhausted') customerMessage = '订阅额度已用完，请检查订阅或调整扣费顺序。'
    if (isQuotaPeriod(failure.reason)) customerMessage = `订阅的${failure.reason}限额已用完，下一周期开始时自动恢复。`
  }
  return { code, chatErrorCode: code, customerMessage, retryable: RETRYABLE_ERROR_CODES.has(code), actionHint }
}

export function restoreQuotaFailure(value: unknown): NativeChatNormalizedError | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'code')) return
  const { code, reason, keyTail } = value as Record<string, unknown>
  const keys = Object.keys(value)
  if (code === 'INSUFFICIENT_BALANCE' || code === 'MODEL_TEMPORARILY_UNAVAILABLE') {
    if (keys.length === 1) return quotaFailure({ code })
  } else if (code === 'CHAT_ALLOWANCE_LIMIT') {
    if (keys.some(key => key !== 'code' && key !== 'reason' && key !== 'keyTail')) return
    if (keyTail !== undefined && (typeof keyTail !== 'string' || !/^[A-Za-z0-9_-]{4}$/.test(keyTail))) return
    if (reason === undefined || reason === 'remaining' || isQuotaPeriod(reason)) return quotaFailure({ code, reason, keyTail })
  } else if (code === 'SUBSCRIPTION_LIMIT') {
    if (keys.some(key => key !== 'code' && key !== 'reason')) return
    if (reason === undefined || reason === 'inactive' || reason === 'exhausted' || isQuotaPeriod(reason)) return quotaFailure({ code, reason })
  }
  return undefined
}

// Recover the same safe choice across the gateway, adapter and guard, even
// after the original payload was discarded. Only render our own sentences.
export function describeChatQuota(
  code: NativeChatErrorCode,
  detail: string,
  context?: NativeChatQuotaContext,
  previous?: string,
): NativeChatNormalizedError {
  if (code === 'TOOL_NOT_CONFIGURED') {
    return { code, chatErrorCode: code, customerMessage: relayQuotaFailureMessages.keyInvalid, retryable: false, actionHint: 'retry' }
  }
  if (code === 'INSUFFICIENT_BALANCE' && !context?.hasBalance) return quotaFailure({ code })
  if (code === 'CHAT_ALLOWANCE_LIMIT') {
    const tail = context?.keyTail ?? /^对话密钥（尾号 ([A-Za-z0-9_-]{4})）/.exec(previous ?? '')?.[1]
    const keyTail = tail && /^[A-Za-z0-9_-]{4}$/.test(tail) ? tail : undefined
    const reason = quotaPeriod(detail) ?? (/pre_consume_token_quota_failed|token quota is not enough|剩余额度不足|令牌额度不足/i.test(detail) ? 'remaining' : undefined)
    return quotaFailure({ code, reason, keyTail })
  }
  if (code === 'SUBSCRIPTION_LIMIT') {
    const reason = /no active subscription|没有生效的订阅|订阅已失效/i.test(detail) ? 'inactive'
      : quotaPeriod(detail) ?? (/订阅额度已用完|subscription[_ ](?:quota|limit)[_ ](?:exceeded|exhausted)/i.test(detail) ? 'exhausted' : undefined)
    return quotaFailure({ code, reason })
  }
  return quotaFailure({ code: 'MODEL_TEMPORARILY_UNAVAILABLE' })
}

export function pointsUpstream(text: string, payload: unknown): boolean {
  const marker = /上游|渠道|供应商|服务商|(?:^|[^a-z0-9])(?:upstream|provider|channel)s?(?:[^a-z0-9]|$)/i
  if (marker.test(text)) return true
  // The outer error type can contradict an otherwise exact nested refusal.
  if (!payload || typeof payload !== 'object' || !('error' in payload)) return false
  const { type, code, message } = payload as Record<string, unknown>
  return [type, code, message].some(value => typeof value === 'string' && marker.test(value))
}

// Native failure frames can be all we have if the gateway has no record.
function nativeHttpStatus(payload: unknown): number | undefined {
  if (!payload || typeof payload !== 'object') return
  if ('apiErrorStatus' in payload && typeof payload.apiErrorStatus === 'number') return payload.apiErrorStatus
  const info = 'codexErrorInfo' in payload && payload.codexErrorInfo
  if (!info || typeof info !== 'object' || !('httpConnectionFailed' in info)) return
  const failed = info.httpConnectionFailed
  if (failed && typeof failed === 'object' && 'httpStatusCode' in failed && typeof failed.httpStatusCode === 'number') {
    return failed.httpStatusCode
  }
}

// A relay can append an unrelated upstream refusal to its own error. Accept
// only the wallet sentence, its amount fields and the site's request ID.
function isXmWalletMessage(message: string): boolean {
  const [reason, remaining, required, extra] = message.split(/[,，]/, 4).map(part => part.trim())
  if (reason !== '用户额度不足' && reason !== '预扣费额度失败') return false
  if (remaining === undefined) return true
  if (reason === '预扣费额度失败' && remaining === '用户额度不足' && required === undefined) return true
  if (!/^(?:用户)?剩余额度[:：]\s*[$＄]?-?\d+(?:\.\d+)?$/.test(remaining)) return false
  return required === undefined || (reason === '预扣费额度失败' && extra === undefined
    && /^需要预扣费额度[:：]\s*[$＄]?\d+(?:\.\d+)?$/.test(required))
}

// A code in an outer wrapper, a quoted code in the message, or a translated
// sentence alone is not evidence that the customer's wallet was refused.
function confirmsWalletRefusal(
  site: NativeChatQuotaContext['siteId'] | undefined,
  status: number | undefined,
  payload: unknown,
): boolean {
  if (!site || (status !== 403 && status !== 200) || !payload || typeof payload !== 'object' || Array.isArray(payload)) return false
  const outer = payload as Record<string, unknown>
  const source = outer.error ?? outer
  if (typeof source !== 'object' || Array.isArray(source)) return false
  const { code, message, type } = source as Record<string, unknown>
  if (typeof message !== 'string') return false
  // A second error type can refer to a key or subscription even when the
  // nested code and message agree. Only accept the site's own envelope.
  const siteType = site === 'xm' ? 'new_api_error' : 'billing_error'
  for (const value of [type, outer.type]) {
    if (value != null && value !== 'error' && value !== siteType && value !== code) return false
  }
  if (source !== outer) {
    if (outer.code != null && outer.code !== code) return false
    // A gateway record can repeat the exact detail it extracted from this same envelope.
    if (typeof outer.message === 'string' && outer.message.trim()
        && outer.message !== message && outer.message !== extractRelayErrorDetail(payload)) return false
  }
  if (site === 'api' && type === 'billing_error') {
    // This check also runs after queue heartbeats. Its type is the only
    // identifier on the historical site's normal two-field envelope.
    return (code == null || code === 'INSUFFICIENT_BALANCE') && classifySub2apiBillingFailure(payload) === 'balance'
  }
  if (status !== 403) return false
  if (site === 'api') return code === 'INSUFFICIENT_BALANCE' && /^insufficient account balance$/i.test(message.trim())
  // The Claude envelope drops the new-api code. Its type must be on the
  // refusal itself, and only the two original wallet messages qualify.
  const detail = message.trim().replace(/\(request id: [\w-]{1,128}\)$/i, '').trimEnd()
  const original = isXmWalletMessage(detail)
  if (code == null) return type === 'new_api_error' && original
  return code === 'insufficient_user_quota' && (original || /^user quota is not enough$/i.test(detail))
}

// A relay can forward the model provider's own billing error verbatim. Only the
// billing dialect of the active site may direct the customer to top up. In
// particular, new-api shares one code between wallets and subscriptions.
export function classifyChatQuotaError(
  statusCode: number | undefined,
  payload: unknown,
  detail: string,
  context?: NativeChatQuotaContext,
): NativeChatErrorCode | null {
  statusCode ??= nativeHttpStatus(payload)
  const text = [extractRelayErrorDetail(payload), detail].filter(Boolean).join(' ')
  const unavailable = 'MODEL_TEMPORARILY_UNAVAILABLE'
  const wallet = context?.hasBalance ? unavailable : 'INSUFFICIENT_BALANCE'
  const known = matchRelayQuotaFailureMessage(text)
  // The general classifier treats a bare 402 as a wallet refusal. For chat we
  // need the actual evidence in the response, even when delivered inside SSE.
  const kind = known ?? classifyRelayQuotaFailure(statusCode === 401 ? 401 : 403, text)
  const subscription = /订阅额度不足|订阅额度已用完|未配置订阅|no active subscription|subscription[_ ](?:quota|limit)[_ ](?:exceeded|exhausted)/i.test(text)
  const billing = /billing_error/i.test(text)
  const ambiguous = /insufficient[_ ]?(?:balance|quota)|usageLimitExceeded|exceeded your current quota|余额不足|额度不足/i.test(text)
  // A forwarded refusal can quote our own wording, even on HTTP 403.
  // Heartbeats are special: only the historical site's own billing recheck
  // can still reject a request after the HTTP stream opened.
  if (statusCode === 402) return unavailable
  if (kind || subscription || billing || ambiguous) {
    if (pointsUpstream(text, payload)) return unavailable
    if (kind === 'keyInvalid' && statusCode === 200) return unavailable
    if (statusCode === 200 && (context?.siteId !== 'api' || !billing)) return unavailable
    if (statusCode !== undefined && ![200, 401, 403, 429].includes(statusCode)) return unavailable
  }
  // new-api also uses insufficient_user_quota for a subscription. Its own
  // subscription wording is actionable unless a wallet refusal contradicts it.
  if (kind === 'balance' || classifySub2apiBillingFailure(payload) === 'balance') {
    if (subscription) {
      return /用户额度不足|预扣费额度失败|user quota is not enough|insufficient[_ ](?:account )?balance/i.test(text)
        ? unavailable : 'SUBSCRIPTION_LIMIT'
    }
    return confirmsWalletRefusal(context?.siteId, statusCode, payload) ? wallet : unavailable
  }
  if (kind === 'keyLimit') return 'CHAT_ALLOWANCE_LIMIT'
  if (kind === 'keyInvalid') return 'TOOL_NOT_CONFIGURED'
  if (subscription) return 'SUBSCRIPTION_LIMIT'
  if (context?.siteId === 'api' && billing) {
    if (/api key\s*(?:\d+小时|每日|每周|每月)?限额已用完/i.test(text)) return 'CHAT_ALLOWANCE_LIMIT'
    if (/(?:daily|weekly|monthly) usage limit exceeded/i.test(text)) return 'SUBSCRIPTION_LIMIT'
  }
  if (ambiguous || billing) return unavailable
  return null
}

const contextOverflow = /context_length_exceeded|context length|context window|maximum context|too many tokens|prompt is too long|上下文(?:长度)?(?:过长|超出|已满)/i
const groupDenied = /无权访问.{0,128}分组|分组.{0,128}已被弃用|(?:unauthorized|not authorized|no permission) to access (?:the )?group\b|group .{1,128} has been deprecated|token_group_(?:forbidden|deprecated)/i

// A payload limit applies even when the tool tries to send the history for
// compaction. A model's context limit, by contrast, may allow compaction.
export function classifyChatRequestFailure(
  status: number | undefined,
  detail: string,
): Pick<NativeChatNormalizedError, 'code' | 'customerMessage'> | undefined {
  if (status === 413) return { code: 'ATTACHMENT_LIMIT_EXCEEDED', customerMessage: conversationTooLargeMessage }
  // Claude's result frame only retains the safe sentence from the gateway.
  if (status === 403 && (detail === chatGroupUnavailableMessage || groupDenied.test(detail))) {
    return { code: 'MODEL_UNAVAILABLE', customerMessage: chatGroupUnavailableMessage }
  }
  if (status === 503 && /无可用(?:的)?渠道|no available channel/i.test(detail)) {
    return { code: 'MODEL_TEMPORARILY_UNAVAILABLE', customerMessage: NATIVE_CHAT_CUSTOMER_MESSAGES.MODEL_TEMPORARILY_UNAVAILABLE }
  }
  if (status === 404) return { code: 'MODEL_UNAVAILABLE', customerMessage: NATIVE_CHAT_CUSTOMER_MESSAGES.MODEL_UNAVAILABLE }
  if ((status === 400 || status === 200 || status === undefined) && contextOverflow.test(detail)) {
    return { code: 'CONTEXT_FULL', customerMessage: NATIVE_CHAT_CUSTOMER_MESSAGES.CONTEXT_FULL }
  }
}

function inferSpecificChatErrorCodeFromMessage(message: string): ChatErrorCode | null {
  const lower = message.toLowerCase()
  if (!lower.trim()) return null
  if (lower.includes('account switched') || lower.includes('session revision') || lower.includes('账号已切换')) {
    return 'ACCOUNT_SWITCHED'
  }
  if (contextOverflow.test(message)) return 'CONTEXT_FULL'
  const quota = classifyChatQuotaError(undefined, undefined, message)
  if (quota) return quota
  if (
    lower.includes('unauthorized')
    || lower.includes('authentication')
    || lower.includes('not authenticated')
    || lower.includes('未登录')
  ) {
    return 'UNAUTHENTICATED'
  }
  if (lower.includes('not installed') || lower.includes('enoent') || lower.includes('尚未安装')) {
    return 'TOOL_NOT_INSTALLED'
  }
  if (
    lower.includes('not configured')
    || lower.includes('missing api key')
    || lower.includes('invalid api key')
    || lower.includes('尚未完成配置')
  ) {
    return 'TOOL_NOT_CONFIGURED'
  }
  if (
    lower.includes('timeout')
    || lower.includes('timed out')
    || lower.includes('econnrefused')
    || lower.includes('econnreset')
    || lower.includes('enotfound')
    || lower.includes('network')
    || lower.includes('fetch failed')
    || lower.includes('socket hang up')
  ) {
    return 'NETWORK_ERROR'
  }
  return null
}

function inferChatErrorCodeFromMessage(message: string): ChatErrorCode {
  return inferSpecificChatErrorCodeFromMessage(message) ?? 'PROVIDER_RESPONSE_FAILED'
}

export function mapToChatErrorCode(
  codeOrError: unknown,
  fallbackMessage?: string,
): ChatErrorCode {
  if (isChatErrorCode(codeOrError)) {
    return codeOrError
  }
  if (typeof codeOrError === 'string') {
    const trimmed = codeOrError.trim()
    if (isChatErrorCode(trimmed)) return trimmed
    if (Object.hasOwn(UPSTREAM_CODE_TO_CHAT_ERROR, trimmed)) {
      return UPSTREAM_CODE_TO_CHAT_ERROR[trimmed]!
    }
    if (fallbackMessage) {
      const fromFallback = inferSpecificChatErrorCodeFromMessage(fallbackMessage)
      if (fromFallback) return fromFallback
    }
    return trimmed ? inferChatErrorCodeFromMessage(trimmed) : 'PROVIDER_RESPONSE_FAILED'
  }
  if (typeof codeOrError === 'number' && Number.isFinite(codeOrError)) {
    return mapHttpStatusToChatErrorCode(codeOrError) ?? 'PROVIDER_RESPONSE_FAILED'
  }
  if (fallbackMessage) {
    return inferChatErrorCodeFromMessage(fallbackMessage)
  }
  return 'PROVIDER_RESPONSE_FAILED'
}

export interface MapErrorToNativeChatOptions {
  readonly fallbackCode?: NativeChatErrorCode
  readonly redact?: (text: string) => string
  readonly quotaContext?: NativeChatQuotaContext
  /** The redacted envelope is evidence only. It cannot set a UI message or action. */
  readonly quotaPayload?: unknown
  readonly inStream?: boolean
}

export function mapErrorToNativeChatError(
  error: unknown,
  options: MapErrorToNativeChatOptions = {},
): NativeChatNormalizedError {
  const redact = options.redact ?? ((value: string) => value)
  let rawCode: unknown
  let rawKind: string | null = null
  let statusCode: number | undefined
  let rawMessage = ''
  let explicitCustomerMessage: string | undefined
  let explicitRetryable: boolean | undefined
  let explicitActionHint: UiActionHint | undefined

  if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>
    rawCode = rec.code
    if (typeof rec.kind === 'string') rawKind = rec.kind
    if (typeof rec.statusCode === 'number' && Number.isFinite(rec.statusCode)) {
      statusCode = rec.statusCode
    } else if (typeof rec.status === 'number' && Number.isFinite(rec.status)) {
      statusCode = rec.status
    }
    if (
      (error instanceof NativeChatAdapterError || rec.customerSafe === true)
      && typeof rec.customerMessage === 'string'
      && rec.customerMessage.trim()
    ) {
      explicitCustomerMessage = rec.customerMessage.trim()
    } else if (typeof rec.customerMessage === 'string' && rec.customerMessage.trim()
      && (rec.code === 'PERMISSION_MODE_REQUIRED' || rec.customerMessage === conversationTooLargeMessage
        || (rec.code === 'MODEL_UNAVAILABLE' && rec.customerMessage === chatGroupUnavailableMessage))) {
      explicitCustomerMessage = rec.customerMessage.trim()
    }
    if (typeof rec.message === 'string' && rec.message.trim()) {
      rawMessage = rec.message
    }
    if (typeof rec.retryable === 'boolean') {
      explicitRetryable = rec.retryable
    }
    if (typeof rec.actionHint === 'string') {
      explicitActionHint = rec.actionHint as UiActionHint
    }
  } else if (typeof error === 'string') {
    rawMessage = error
  }

  // The adapter, guard and service can normalize the same failure in turn.
  // Keep the adapter's decision after the original site and payload are gone.
  // Keep only our fixed network guidance, never the portal text or its URL.
  if ((statusCode !== undefined && !options.inStream && isNetworkAuthenticationResponse(statusCode))
    || (rawCode === 'NETWORK_ERROR' && (rawMessage === networkAuthenticationMessage
      || (error && typeof error === 'object' && 'customerMessage' in error && error.customerMessage === networkAuthenticationMessage)))) {
    return {
      code: 'NETWORK_ERROR', chatErrorCode: 'NETWORK_ERROR', customerMessage: networkAuthenticationMessage,
      retryable: explicitRetryable ?? true, actionHint: 'retry',
    }
  }
  const classified = rawCode === 'CHAT_ALLOWANCE_LIMIT' || rawCode === 'SUBSCRIPTION_LIMIT'
    || rawCode === 'MODEL_TEMPORARILY_UNAVAILABLE' || rawCode === 'INSUFFICIENT_BALANCE' ? rawCode : null
  const payload = options.quotaPayload ?? error
  const nested = payload && typeof payload === 'object' && 'error' in payload
  const normalized = !nested && !options.inStream && statusCode === undefined && !rawMessage
    && (classified !== 'INSUFFICIENT_BALANCE' || !options.quotaContext
      || (error && typeof error === 'object' && 'chatErrorCode' in error && error.chatErrorCode === classified))
  // A missing configuration shares this code. Only carry our exact key refusal through the guard.
  if (normalized && rawCode === 'TOOL_NOT_CONFIGURED' && error && typeof error === 'object'
    && 'chatErrorCode' in error && error.chatErrorCode === rawCode
    && 'customerMessage' in error && error.customerMessage === relayQuotaFailureMessages.keyInvalid) {
    explicitCustomerMessage = relayQuotaFailureMessages.keyInvalid
  }
  const quota = classified && (error instanceof NativeChatAdapterError || normalized)
    ? classified
    : classifyChatQuotaError(options.inStream ? 200 : statusCode, payload, [rawMessage, rawKind].filter(Boolean).join(' '), options.quotaContext)
  if (quota) {
    const previous = error && typeof error === 'object' && 'chatErrorCode' in error
      && error.chatErrorCode === quota && 'customerMessage' in error && typeof error.customerMessage === 'string'
      ? error.customerMessage : undefined
    const trusted = previous ?? (error instanceof NativeChatAdapterError ? explicitCustomerMessage : undefined)
    const detail = trusted ?? [rawMessage, extractRelayErrorDetail(payload)].join(' ')
    const failure = describeChatQuota(quota, detail, options.quotaContext, trusted)
    return { ...failure, customerMessage: redact(failure.customerMessage).trim() || failure.customerMessage }
  }

  let code: NativeChatErrorCode
  let chatErrorCode: ChatErrorCode

  const inferredFromMessage =
    inferSpecificChatErrorCodeFromMessage(rawMessage)
    ?? (typeof rawCode === 'string' ? inferSpecificChatErrorCodeFromMessage(rawCode) : null)

  const rejection = statusCode !== undefined || options.inStream
    ? classifyChatRequestFailure(statusCode, rawMessage)
    : undefined
  if (rejection && (!isChatErrorCode(rawCode) || rawCode === rejection.code)) {
    code = rejection.code
    chatErrorCode = code
    explicitCustomerMessage = rejection.customerMessage
  } else if (isChatErrorCode(rawCode)) {
    code = rawCode
    chatErrorCode = rawCode
  } else if (rawKind && Object.hasOwn(UPSTREAM_CODE_TO_CHAT_ERROR, rawKind)) {
    chatErrorCode = UPSTREAM_CODE_TO_CHAT_ERROR[rawKind]!
    code = chatErrorCode
  } else if (typeof rawCode === 'string' && Object.hasOwn(UPSTREAM_CODE_TO_CHAT_ERROR, rawCode)) {
    chatErrorCode = UPSTREAM_CODE_TO_CHAT_ERROR[rawCode]!
    code = chatErrorCode
  } else if (options.inStream && (inferredFromMessage === 'CONTEXT_FULL' || inferredFromMessage === 'NETWORK_ERROR')) {
    code = inferredFromMessage
    chatErrorCode = code
  } else if (statusCode !== undefined) {
    chatErrorCode = mapHttpStatusToChatErrorCode(statusCode) ?? 'PROVIDER_RESPONSE_FAILED'
    code = chatErrorCode
  } else if (inferredFromMessage !== null) {
    code = inferredFromMessage
    chatErrorCode = inferredFromMessage
  } else if (options.fallbackCode) {
    code = options.fallbackCode
    chatErrorCode = mapToChatErrorCode(options.fallbackCode, rawMessage)
  } else {
    chatErrorCode = 'PROVIDER_RESPONSE_FAILED'
    code = chatErrorCode
  }

  // 上游原始错误消息绝不直接透传给客户；仅采用集中中文文案或显式受控客户文案。
  const candidateMessage = explicitCustomerMessage ?? NATIVE_CHAT_CUSTOMER_MESSAGES[code]
  const sanitizedMessage = redact(candidateMessage).trim() || NATIVE_CHAT_CUSTOMER_MESSAGES[code]
  const retryable = explicitRetryable ?? RETRYABLE_ERROR_CODES.has(code)
  const actionHint = explicitActionHint ?? DEFAULT_ACTION_HINT_BY_CODE[code]

  return {
    code,
    chatErrorCode,
    customerMessage: sanitizedMessage,
    retryable,
    ...(actionHint !== undefined ? { actionHint } : {}),
  }
}

export function toChatUiError(error: NativeChatNormalizedError): UiDomainError<ChatErrorCode> {
  return {
    code: error.chatErrorCode,
    // 再次发送时会先核对，可能沿用已有密钥。这里还不知道核对结果。
    customerMessage: error.chatErrorCode === 'TOOL_NOT_CONFIGURED' && error.customerMessage === relayQuotaFailureMessages.keyInvalid
      ? '当前账号的密钥已失效，重新发送时会重新核对密钥' : error.customerMessage,
    retryable: error.retryable,
    ...(error.actionHint !== undefined ? { actionHint: error.actionHint } : {}),
  }
}

export function normalizePermissionBoundaryEntry(
  entry: NativeChatPermissionBoundaryEntry,
): NativeChatPermissionBoundaryEntry {
  const readUnconstrained = entry.readScope === 'unconstrained-machine'
  const writeUnconstrained = entry.writeScope === 'unconstrained-machine'
  let warning = entry.unconstrainedWarning?.trim() || null
  if (!warning && (readUnconstrained || writeUnconstrained)) {
    warning = writeUnconstrained ? DEFAULT_UNCONSTRAINED_WRITE_WARNING : DEFAULT_UNCONSTRAINED_READ_WARNING
  }
  return {
    ...entry,
    unconstrainedWarning: warning,
  }
}
