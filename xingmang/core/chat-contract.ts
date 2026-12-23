import type { UiAccountLease, UiDomainError, UiResult, UiSiteId, UiUnsubscribe } from './common'

/**
 * 原生对话可选权限档位（与底层工作台能力一一对应，具体支持子集由各工具在运行时返回）。
 */
export const CHAT_PERMISSION_MODES = ['ask', 'accept-edits', 'auto', 'full-access'] as const

export type ChatPermissionMode = (typeof CHAT_PERMISSION_MODES)[number]

export type ChatPermissionSupport =
  | {
      readonly supported: true
      readonly modes: readonly ChatPermissionMode[]
      readonly defaultMode: ChatPermissionMode
    }
  | { readonly supported: false }

/**
 * 原生对话交互方式（与权限档位正交；切换 default <-> plan 不得改写 permissionMode）。
 */
export const CHAT_INTERACTION_MODES = ['default', 'plan'] as const

export type ChatInteractionMode = (typeof CHAT_INTERACTION_MODES)[number]

export type ChatInteractionModeSupport =
  | {
      readonly supported: true
      readonly modes: readonly ChatInteractionMode[]
      readonly defaultMode: ChatInteractionMode
    }
  | { readonly supported: false }

export interface ChatReasoningEffortOption {
  readonly id: string
  readonly displayName: string
  readonly isDefault?: boolean
}

export interface ChatModelOption {
  readonly id: string
  readonly displayName: string
  readonly isDefault: boolean
  readonly supportsReasoningEffort: boolean
  /** 当 supportsReasoningEffort 为 false 时缺省，界面不显示思考强度选择项。 */
  readonly reasoningEfforts?: readonly ChatReasoningEffortOption[]
  readonly defaultReasoningEffort?: string
}

export type ChatProviderAvailability =
  | 'ready'
  | 'not-installed'
  | 'not-configured'
  | 'unsupported-on-platform'
  | 'unavailable'

export type ChatNativeAppVisibilityStatus = 'visible' | 'resume-by-id-only' | 'not-visible' | 'unverified'

export interface ChatNativeAppAccessInfo {
  /** tool-native-home 表示使用工具自身默认记录目录；source-isolated 表示按来源分目录。 */
  readonly storageDirectoryKind: 'tool-native-home' | 'source-isolated'
  readonly nativeDesktopVisibility: ChatNativeAppVisibilityStatus
  readonly nativeCliResumeVisibility: ChatNativeAppVisibilityStatus
  /** 明确为“复制一份”在命令行继续聊，原对话保持不变。 */
  readonly canForkToCli: boolean
  readonly canOpenNativeDesktopApp: boolean
  readonly nativeDesktopUnavailableReason?: string
  readonly forkToCliUnavailableReason?: string
  /** 工具自身桌面端不区分星芒账号时的诚实说明。 */
  readonly crossAccountNote?: string
}

export interface ChatProviderOption {
  /** 厂商标识由后端按运行时探测结果动态给出，不写死字面量联合以支持逐家实测开放。 */
  readonly id: string
  readonly displayName: string
  readonly homepageFeatured: boolean
  readonly availability: ChatProviderAvailability
  readonly unavailableReason?: string
  readonly models: readonly ChatModelOption[]
  readonly permissionSupport: ChatPermissionSupport
  readonly interactionModeSupport: ChatInteractionModeSupport
  readonly nativeAppAccess: ChatNativeAppAccessInfo
}

export interface ChatProviderCatalogSnapshot {
  readonly lease: UiAccountLease | null
  readonly providers: readonly ChatProviderOption[]
  readonly defaultProviderId: string | null
  readonly missingDefaultProviderNotice: ChatMissingDefaultNotice | null
  readonly refreshedAt: string
}

export interface ChatDefaultProviderSnapshot {
  readonly defaultProviderId: string | null
  readonly missingNotice: ChatMissingDefaultNotice | null
  readonly updatedAt: string
}

export interface ChatProviderOptionsSnapshot {
  readonly providerId: string
  readonly availability: ChatProviderAvailability
  readonly models: readonly ChatModelOption[]
  readonly selectedModelId: string | null
  readonly selectedReasoningEffort: string | null
  readonly permissionSupport: ChatPermissionSupport
  readonly selectedPermissionMode: ChatPermissionMode | null
  readonly interactionModeSupport: ChatInteractionModeSupport
  readonly selectedInteractionMode: ChatInteractionMode | null
  readonly nativeAppAccess: ChatNativeAppAccessInfo
}

export type ChatMissingDefaultField = 'provider' | 'model' | 'reasoningEffort' | 'permissionMode' | 'interactionMode'

export interface ChatMissingDefaultNotice {
  readonly field: ChatMissingDefaultField
  readonly previousValue: string
  /** 权限档位失效回落时绝不静默提权至高于 ask。 */
  readonly fallbackValue: string | null
  readonly customerMessage: string
}

export interface ChatConversationDefaultsSnapshot {
  readonly providerId: string
  readonly modelId: string | null
  readonly reasoningEffort: string | null
  readonly permissionMode: ChatPermissionMode | null
  readonly interactionMode: ChatInteractionMode | null
  readonly missingNotices: readonly ChatMissingDefaultNotice[]
  readonly updatedAt: string
}

/**
 * 局部更新指定对话工具的默认配置：
 * - 字段省略或为 `undefined` 时：保留原有保存值（含未解决的失效提醒，不静默替换）；
 * - 字段显式传入 `null` 时：清除该字段自定义覆写并恢复工具默认，同时清除该字段失效提醒；
 * - 不允许出现报成功却保留旧值的情况，任意字段值非法时整体拒绝写入并返回错误。
 */
export interface ChatUpdateDefaultsInput {
  readonly providerId: string
  readonly modelId?: string | null
  readonly reasoningEffort?: string | null
  readonly permissionMode?: ChatPermissionMode | null
  readonly interactionMode?: ChatInteractionMode | null
}

export interface ChatContextUsageBreakdownRow {
  readonly name: string
  readonly tokens: number
  readonly percentage: number
  readonly deferred?: true
}

/**
 * 三态上下文占用信息：
 * - unknown：尚无上下文上限或用量数据；
 * - window-only：仅已知窗口上限但未上报用量，不提供百分比；
 * - known：已知已用 token、窗口上限与占比。
 */
export type ChatContextUsage =
  | {
      readonly status: 'unknown'
      readonly reason: 'before-first-reply' | 'provider-unreported'
    }
  | {
      readonly status: 'window-only'
      readonly windowTokens: number
      readonly reason: 'before-first-reply' | 'usage-unreported'
    }
  | {
      readonly status: 'known'
      readonly usedTokens: number
      readonly windowTokens: number
      readonly percentage: number
      readonly estimated: boolean
      readonly critical: boolean
      readonly breakdown: readonly ChatContextUsageBreakdownRow[]
    }

export interface ChatPermissionPromptRequest {
  readonly kind: 'permission'
  readonly requestId: string
  readonly conversationId: string
  readonly turnId: string
  readonly sessionRevision: number
  readonly toolName: string
  readonly summary?: string
  readonly allowAlwaysSupported: boolean
  readonly createdAt: string
}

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
}

export interface ChatQuestionPromptRequest {
  readonly kind: 'question'
  readonly requestId: string
  readonly conversationId: string
  readonly turnId: string
  readonly sessionRevision: number
  readonly questions: readonly ChatQuestionItem[]
  readonly replyAsMessage?: true
  readonly createdAt: string
}

export type ChatInteractiveRequest = ChatPermissionPromptRequest | ChatQuestionPromptRequest

export type ChatInteractiveResponseInput =
  | {
      readonly kind: 'permission'
      readonly conversationId: string
      readonly requestId: string
      readonly decision: 'allow-once' | 'allow-always' | 'deny'
      readonly sessionRevision?: number
    }
  | {
      readonly kind: 'question'
      readonly conversationId: string
      readonly requestId: string
      readonly answers: Readonly<Record<string, readonly string[]>>
      readonly freeTextNote?: string
      readonly sessionRevision?: number
    }

export type ChatConversationRunState = 'idle' | 'running' | 'awaiting-answer' | 'stopping' | 'failed'

export interface ChatInteractiveResponseResult {
  readonly conversationId: string
  readonly requestId: string
  readonly accepted: true
  readonly runState: ChatConversationRunState
}

export type ChatMessageRole = 'user' | 'assistant' | 'tool' | 'reasoning' | 'system'

/** 附件由主进程暂存后以引用标识传递，不接收渲染层随意传入的本地绝对路径。 */
export interface ChatMessageAttachmentInput {
  readonly attachmentId: string
  readonly name: string
  readonly kind: 'image' | 'text' | 'file'
  readonly sizeBytes: number
}

export type ChatErrorCode =
  | 'UNAUTHENTICATED'
  | 'ACCOUNT_SWITCHED'
  | 'INVALID_INPUT'
  | 'INSUFFICIENT_BALANCE'
  | 'BACKEND_GUARD_BLOCKED'
  | 'TOOL_NOT_INSTALLED'
  | 'TOOL_NOT_CONFIGURED'
  | 'PROVIDER_UNAVAILABLE'
  | 'MODEL_UNAVAILABLE'
  | 'EFFORT_UNSUPPORTED'
  | 'PERMISSION_MODE_UNSUPPORTED'
  | 'INTERACTION_MODE_UNSUPPORTED'
  | 'CONVERSATION_NOT_FOUND'
  | 'TURN_ALREADY_RUNNING'
  | 'TURN_NOT_RUNNING'
  | 'TURN_MISMATCH'
  | 'INTERACTIVE_REQUEST_EXPIRED'
  | 'CONTEXT_FULL'
  | 'NETWORK_ERROR'
  | 'PROVIDER_RESPONSE_FAILED'
  | 'NATIVE_OPEN_UNSUPPORTED'
  | 'UNSUPPORTED'

export interface ChatMessageRecord {
  readonly messageId: string
  readonly turnId: string
  readonly role: ChatMessageRole
  readonly content: string
  readonly createdAt: string
  readonly status: 'streaming' | 'completed' | 'stopped' | 'failed'
  readonly toolName?: string
  readonly failure?: UiDomainError<ChatErrorCode>
}

export interface ChatConversationSummary {
  readonly conversationId: string
  readonly owner: Readonly<{ siteId: UiSiteId; userId: number }>
  readonly providerId: string
  readonly title: string
  readonly projectLabel: string | null
  readonly runState: ChatConversationRunState
  readonly activeTurnId: string | null
  readonly modelId: string | null
  readonly reasoningEffort: string | null
  readonly permissionMode: ChatPermissionMode | null
  readonly interactionMode: ChatInteractionMode | null
  readonly contextUsage: ChatContextUsage
  readonly hasPendingRequest: boolean
  readonly nativeAppAccess: ChatNativeAppAccessInfo
  readonly createdAt: string
  readonly updatedAt: string
}

export interface ChatConversationDetail extends ChatConversationSummary {
  readonly messages: readonly ChatMessageRecord[]
  readonly pendingRequest: ChatInteractiveRequest | null
}

export interface ChatConversationListPage {
  readonly items: readonly ChatConversationSummary[]
  readonly nextCursor: string | null
  readonly hasMore: boolean
}

export interface ChatCreateConversationInput {
  readonly providerId: string
  readonly title?: string
  readonly modelId?: string
  readonly reasoningEffort?: string | null
  readonly permissionMode?: ChatPermissionMode
  readonly interactionMode?: ChatInteractionMode
  readonly projectLabel?: string | null
}

export interface ChatUpdateConversationOptionsInput {
  readonly conversationId: string
  readonly modelId?: string
  readonly reasoningEffort?: string | null
  readonly permissionMode?: ChatPermissionMode
  readonly interactionMode?: ChatInteractionMode
}

export interface ChatSendMessageInput {
  readonly conversationId: string
  readonly text: string
  readonly attachments?: readonly ChatMessageAttachmentInput[]
  readonly modelId?: string
  readonly reasoningEffort?: string | null
  readonly permissionMode?: ChatPermissionMode
  readonly interactionMode?: ChatInteractionMode
}

export interface ChatBlockedDecision {
  readonly code:
    | 'UNAUTHENTICATED'
    | 'INSUFFICIENT_BALANCE'
    | 'BACKEND_GUARD_BLOCKED'
    | 'TOOL_NOT_INSTALLED'
    | 'TOOL_NOT_CONFIGURED'
  readonly customerMessage: string
  readonly actionHint: NonNullable<UiDomainError['actionHint']>
}

export type ChatSendMessageResult =
  | {
      readonly accepted: true
      readonly conversationId: string
      readonly turnId: string
      readonly userMessageId: string
    }
  | {
      readonly accepted: false
      readonly blocked: ChatBlockedDecision
    }

export interface ChatStopTurnResult {
  readonly conversationId: string
  readonly stoppedTurnId: string | null
  readonly runState: ChatConversationRunState
}

export type ChatOpenInNativeAppResult =
  | {
      readonly opened: true
      readonly target: 'native-desktop-app'
      readonly nativeSessionRef: string
      readonly note?: string
    }
  | {
      readonly opened: false
      readonly reasonCode: 'NOT_INSTALLED' | 'UNSUPPORTED' | 'UNVERIFIED' | 'SESSION_NOT_READY'
      readonly customerMessage: string
    }

export type ChatForkToCliResult =
  | {
      readonly forked: true
      readonly forkedSessionRef: string
      readonly originalConversationId: string
      readonly originalUnchanged: true
      readonly note?: string
    }
  | {
      readonly forked: false
      readonly reasonCode: 'NOT_INSTALLED' | 'UNSUPPORTED' | 'UNVERIFIED' | 'SESSION_NOT_READY'
      readonly customerMessage: string
    }

export type ChatDomainEvent =
  | { readonly type: 'providers-changed'; readonly sessionRevision: number; readonly snapshot: ChatProviderCatalogSnapshot }
  | { readonly type: 'default-provider-changed'; readonly sessionRevision: number; readonly snapshot: ChatDefaultProviderSnapshot }
  | { readonly type: 'defaults-changed'; readonly sessionRevision: number; readonly defaults: ChatConversationDefaultsSnapshot }
  | { readonly type: 'conversation-created'; readonly sessionRevision: number; readonly conversation: ChatConversationSummary }
  | { readonly type: 'conversation-updated'; readonly sessionRevision: number; readonly conversation: ChatConversationSummary }
  | {
      readonly type: 'turn-started'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly turnId: string
      readonly message: ChatMessageRecord
    }
  | {
      readonly type: 'message-delta'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly turnId: string
      readonly messageId: string
      readonly delta: string
    }
  | {
      readonly type: 'reasoning-delta'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly turnId: string
      readonly messageId: string
      readonly delta: string
    }
  | {
      readonly type: 'tool-activity'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly turnId: string
      readonly message: ChatMessageRecord
    }
  | {
      readonly type: 'context-usage-updated'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly contextUsage: ChatContextUsage
    }
  | {
      readonly type: 'interactive-request-opened'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly request: ChatInteractiveRequest
    }
  | {
      readonly type: 'interactive-request-resolved'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly requestId: string
    }
  | {
      readonly type: 'turn-completed'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly turnId: string
      readonly message: ChatMessageRecord
      readonly contextUsage: ChatContextUsage
    }
  | {
      readonly type: 'turn-stopped'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly turnId: string
      readonly partialMessageId?: string
    }
  | {
      readonly type: 'turn-failed'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly turnId: string
      readonly error: UiDomainError<ChatErrorCode>
    }
  | { readonly type: 'account-scope-reset'; readonly sessionRevision: number; readonly lease: UiAccountLease | null }

export interface ChatDomainService {
  listProviders(input?: { readonly includeUnverified?: boolean }): Promise<UiResult<ChatProviderCatalogSnapshot, ChatErrorCode>>
  getDefaultProvider(): Promise<UiResult<ChatDefaultProviderSnapshot, ChatErrorCode>>
  setDefaultProvider(input: { readonly providerId: string }): Promise<UiResult<ChatDefaultProviderSnapshot, ChatErrorCode>>
  getProviderOptions(input: {
    readonly providerId: string
    readonly conversationId?: string
  }): Promise<UiResult<ChatProviderOptionsSnapshot, ChatErrorCode>>
  getDefaults(input: { readonly providerId: string }): Promise<UiResult<ChatConversationDefaultsSnapshot, ChatErrorCode>>
  updateDefaults(input: ChatUpdateDefaultsInput): Promise<UiResult<ChatConversationDefaultsSnapshot, ChatErrorCode>>
  listConversations(input?: {
    readonly providerId?: string
    readonly cursor?: string
    readonly limit?: number
  }): Promise<UiResult<ChatConversationListPage, ChatErrorCode>>
  getConversation(input: { readonly conversationId: string }): Promise<UiResult<ChatConversationDetail, ChatErrorCode>>
  createConversation(input: ChatCreateConversationInput): Promise<UiResult<ChatConversationDetail, ChatErrorCode>>
  updateConversationOptions(
    input: ChatUpdateConversationOptionsInput,
  ): Promise<UiResult<ChatProviderOptionsSnapshot, ChatErrorCode>>
  sendMessage(input: ChatSendMessageInput): Promise<UiResult<ChatSendMessageResult, ChatErrorCode>>
  stopTurn(input: { readonly conversationId: string; readonly turnId?: string }): Promise<UiResult<ChatStopTurnResult, ChatErrorCode>>
  respondInteractiveRequest(
    input: ChatInteractiveResponseInput,
  ): Promise<UiResult<ChatInteractiveResponseResult, ChatErrorCode>>
  openInNativeApp(input: {
    readonly conversationId: string
  }): Promise<UiResult<ChatOpenInNativeAppResult, ChatErrorCode>>
  forkConversationToCli(input: {
    readonly conversationId: string
  }): Promise<UiResult<ChatForkToCliResult, ChatErrorCode>>
  subscribe(listener: (event: ChatDomainEvent) => void): UiUnsubscribe
}
