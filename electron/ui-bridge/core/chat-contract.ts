// 不要改这里。这一份抄自 xingmang/core/chat-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiAccountLease, UiDomainError, UiPlatformId, UiResult, UiSiteId, UiSupportLevel, UiUnsubscribe } from './common'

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

export type ChatFastModeState = 'off' | 'cooldown' | 'on'

/** 快速档能力：由工具与模型共同决定；不支持的工具返回 supported: false，界面不展示入口。 */
export type ChatFastModeSupport =
  | {
      readonly supported: true
      readonly defaultEnabled: boolean
      readonly perModel: true
    }
  | { readonly supported: false }

/** 手动压缩上下文能力：不支持的工具返回 supported: false，界面不展示入口。 */
export type ChatCompactionSupport =
  | {
      readonly supported: true
      readonly supportsCustomInstructions: boolean
    }
  | { readonly supported: false }

/** 首页语音输入 5 态：没下载、下载中、没有麦克风权限、可以用、正在听。 */
export const CHAT_VOICE_INPUT_STATES = [
  'not-downloaded',
  'downloading',
  'no-microphone-permission',
  'ready',
  'listening',
] as const

export type ChatVoiceInputState = (typeof CHAT_VOICE_INPUT_STATES)[number]

/** 首页与新对话内置默认工具标识，显式指定而不依赖列表排序。 */
export const CHAT_BUILTIN_DEFAULT_PROVIDER_ID = 'dsh' as const

export interface ChatReasoningEffortOption {
  readonly id: string
  readonly displayName: string
  readonly isDefault?: boolean
}

export interface ChatModelOption {
  readonly id: string
  readonly displayName: string
  readonly isDefault: boolean
  /** 为 false 时仅支持文字输入，不允许添加图片或带图发送。 */
  readonly supportsImages: boolean
  /** 模型上下文窗口总大小，由底层工具动态读取；未获取到时不返回，绝不写死。 */
  readonly contextWindowTokens?: number
  readonly supportsReasoningEffort: boolean
  /** 当 supportsReasoningEffort 为 false 时缺省，界面不显示思考强度选择项。 */
  readonly reasoningEfforts?: readonly ChatReasoningEffortOption[]
  readonly defaultReasoningEffort?: string
  /** 当前模型是否支持快速档；不支持快速档的厂商可缺省或为 false。 */
  readonly supportsFastMode?: boolean
}

export type ChatProviderAvailability =
  | 'ready'
  | 'not-installed'
  | 'not-configured'
  | 'unsupported-on-platform'
  | 'unavailable'

export type ChatNativeAppVisibilityStatus = 'visible' | 'resume-by-id-only' | 'not-visible' | 'unverified'

export interface ChatNativeAppAccessInfo {
  /** tool-native-home 表示使用工具自身默认记录目录；source-isolated 表示按来源分目录；unverified 表示待真机核实。 */
  readonly storageDirectoryKind: 'tool-native-home' | 'source-isolated' | 'unverified'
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

/** 计费与额度扣费来源类型（绝不包含明文凭据）。 */
export type ChatBillingSourceKind = 'xingmang-account' | 'customer-own-credential'

export interface ChatProviderBillingSourceOption {
  readonly kind: ChatBillingSourceKind
  readonly displayName: string
  readonly configured: boolean
  readonly available: boolean
  /** 接入核实状态：已接入为 supported，待实测核实为 unverified，当前账号不可用为 unsupported。 */
  readonly supportStatus: UiSupportLevel
}

export interface ChatProviderBillingSourceInfo {
  readonly activeSource: ChatBillingSourceKind | null
  readonly ownCredentialConfigured: boolean
  readonly availableSources: readonly ChatProviderBillingSourceOption[]
}

/** 原生对话发送时附带已选技能的能力声明（技能列表查询将在第二批接入）。 */
export type ChatSkillInvocationSupport =
  | {
      readonly supported: true
      readonly invocationPrefix: '/' | '$'
      readonly maxSkillsPerMessage: number
    }
  | {
      readonly supported: false
      readonly unsupportedReason: string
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
  readonly fastModeSupport: ChatFastModeSupport
  readonly compactionSupport: ChatCompactionSupport
  readonly skillSupport: ChatSkillInvocationSupport
  readonly billingSource: ChatProviderBillingSourceInfo
  readonly nativeAppAccess: ChatNativeAppAccessInfo
}

export type ChatAttachmentKind = 'image' | 'text' | 'file'
export type ChatAttachmentSource = 'dialog' | 'paste' | 'drop'

/** 一次最多交几个、单个多大以内才连内容一起交。再大的只交开头几个字节，由主进程说原因。 */
export const chatDropLimits = { files: 32, fileBytes: 20 * 1024 * 1024, headBytes: 16 } as const

/** 客户拖进输入框的一个文件。只有名字、大小和内容，没有它在电脑上的位置。 */
export interface ChatDroppedFile {
  readonly name: string
  readonly sizeBytes: number
  readonly bytes: Uint8Array
}

export interface ChatAttachmentLimits {
  readonly maxCount: number
  readonly maxSingleFileBytes: number
  readonly maxTotalBytes: number
  readonly allowedKinds: readonly ChatAttachmentKind[]
}

export interface ChatStagedAttachmentDraft {
  readonly name: string
  readonly kind: ChatAttachmentKind
  readonly mimeType?: string
  readonly sizeBytes: number
}

export interface ChatSelectAttachmentsInput {
  readonly source?: ChatAttachmentSource
  readonly conversationId?: string
  readonly providerId?: string
  readonly modelId?: string
  readonly existingAttachmentIds?: readonly string[]
  readonly allowedKinds?: readonly ChatAttachmentKind[]
  readonly items?: readonly ChatStagedAttachmentDraft[]
  /** 只跟 `source: 'drop'` 一起写。 */
  readonly files?: readonly ChatDroppedFile[]
  readonly simulateCancel?: boolean
}

export interface ChatSelectAttachmentsResult {
  readonly canceled: boolean
  readonly added: readonly ChatMessageAttachmentInput[]
  readonly limits: ChatAttachmentLimits
  /** 一起选的里面有几个没加上时，是哪一个、为什么，直接给客户看。一个都没加上算失败，不走这里。 */
  readonly skippedReason?: string
}

export interface ChatRemoveAttachmentInput {
  readonly attachmentId: string
  readonly conversationId?: string
}

export interface ChatRemoveAttachmentResult {
  readonly attachmentId: string
  readonly removed: true
}

export interface ChatAttachmentCompatibilityWarning {
  readonly code: 'IMAGES_UNSUPPORTED_BY_MODEL'
  readonly modelId: string
  readonly incompatibleAttachmentIds: readonly string[]
  readonly customerMessage: string
}

export interface ChatProjectFolderRef {
  readonly folderId: string
  readonly displayName: string
  readonly isDefaultWorkspace: boolean
}

export interface ChatSelectProjectFolderInput {
  readonly conversationId?: string
  readonly simulatedDisplayName?: string
  readonly simulateCancel?: boolean
}

export interface ChatSelectProjectFolderResult {
  readonly canceled: boolean
  readonly folder: ChatProjectFolderRef | null
}

export interface ChatProviderCatalogSnapshot {
  readonly lease: UiAccountLease | null
  readonly providers: readonly ChatProviderOption[]
  readonly defaultProviderId: string | null
  readonly missingDefaultProviderNotice: ChatMissingDefaultNotice | null
  readonly attachmentLimits: ChatAttachmentLimits
  readonly defaultProjectFolder: ChatProjectFolderRef
  readonly refreshedAt: string
}

/**
 * 默认对话工具状态快照。
 *
 * 约定：
 * - 内置默认工具为显式常量 `dsh`（DeepSeek），仅当其未安装（`not-installed`）时仍保持为默认；
 * - 若客户显式指定了默认工具（包括通过 `setDefaultProvider` 指定的仍在完整目录中的非首页推荐工具），一律以客户所选为准；
 * - 若未指定过默认工具，且当前账号未提供 DeepSeek 型号也未填写自有凭据（`not-configured`），
 *   则自动改用当前请求视图（由 `includeUnverified` 控制）中第一家可用工具并附带说明，同时 DeepSeek 仍保留在列表内供填写自有凭据；
 * - 自动回落严格仅从当前请求视图可见的工具列表中选取，无可用项时 `defaultProviderId` 与 `fallbackValue` 均为 `null`。
 */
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
  readonly fastModeSupport: ChatFastModeSupport
  readonly selectedFastMode: boolean | null
  readonly fastModeState?: ChatFastModeState
  readonly compactionSupport: ChatCompactionSupport
  readonly skillSupport: ChatSkillInvocationSupport
  readonly attachmentLimits: ChatAttachmentLimits
  readonly attachmentWarnings: readonly ChatAttachmentCompatibilityWarning[]
  readonly nativeAppAccess: ChatNativeAppAccessInfo
}

export type ChatMissingDefaultField =
  | 'provider'
  | 'model'
  | 'reasoningEffort'
  | 'permissionMode'
  | 'interactionMode'
  | 'fastMode'

export interface ChatMissingDefaultNotice {
  readonly field: ChatMissingDefaultField
  readonly previousValue: string
  /** 权限档位失效回落时绝不静默提权至高于 ask；无 ask 时回落为 null 留空由客户重选。 */
  readonly fallbackValue: string | null
  readonly customerMessage: string
}

export interface ChatConversationDefaultsSnapshot {
  readonly providerId: string
  readonly modelId: string | null
  readonly reasoningEffort: string | null
  readonly permissionMode: ChatPermissionMode | null
  readonly interactionMode: ChatInteractionMode | null
  readonly fastMode: boolean | null
  readonly missingNotices: readonly ChatMissingDefaultNotice[]
  readonly attachmentWarnings: readonly ChatAttachmentCompatibilityWarning[]
  readonly updatedAt: string
}

/**
 * 局部更新指定对话工具的默认配置：
 * - 字段省略或为 `undefined` 时：保留原有保存值（含未解决的失效提醒，不静默替换）；
 * - 字段显式传入 `null` 时：清除该字段自定义覆写并恢复工具默认，同时清除该字段失效提醒；
 * - 切换为不支持图片的模型时，若传入 `pendingAttachmentIds` 中包含图片，仅返回兼容性提醒且不静默丢弃附件；
 * - 不允许出现报成功却保留旧值的情况，任意字段值非法时整体拒绝写入并返回错误。
 */
export interface ChatUpdateDefaultsInput {
  readonly providerId: string
  readonly modelId?: string | null
  readonly reasoningEffort?: string | null
  readonly permissionMode?: ChatPermissionMode | null
  readonly interactionMode?: ChatInteractionMode | null
  readonly fastMode?: boolean | null
  readonly pendingAttachmentIds?: readonly string[]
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
      readonly excludesSubagents?: boolean
      readonly breakdown: readonly ChatContextUsageBreakdownRow[]
    }

export const CHAT_ACTIVITY_KINDS = [
  'thinking',
  'read-file',
  'list-directory',
  'search',
  'command',
  'edit-file',
  'web',
  'connector',
  'subagent',
  'other',
] as const

export type ChatActivityKind = (typeof CHAT_ACTIVITY_KINDS)[number]

export const CHAT_ACTIVITY_STATUSES = ['running', 'completed', 'failed', 'denied', 'stopped'] as const

export type ChatActivityStatus = (typeof CHAT_ACTIVITY_STATUSES)[number]

export interface ChatSubagentRef {
  readonly subagentId: string
  readonly displayName: string
  readonly taskSummary: string
  readonly status?: ChatActivityStatus
}

export interface ChatActivityRecord {
  readonly activityId: string
  readonly sequence: number
  readonly kind: ChatActivityKind
  readonly status: ChatActivityStatus
  readonly label?: string
  readonly awaitingApproval?: true
  readonly durationMs?: number
  readonly fileNames?: readonly string[]
  readonly command?: string
  readonly output?: string
  readonly outputTruncated?: boolean
  readonly connectorName?: string
  /** 在 `subagent` 步骤里表示该子智能体自身；在其他步骤里表示该步骤归属于哪个子智能体。 */
  readonly subagent?: ChatSubagentRef
}

export const CHAT_FILE_CHANGE_KINDS = ['added', 'modified', 'deleted', 'renamed'] as const

export type ChatFileChangeKind = (typeof CHAT_FILE_CHANGE_KINDS)[number]

export const CHAT_FILE_CHANGE_SCAN_LIMITS = {
  maxScannedFiles: 20_000,
  maxDiffPreviewBytes: 256 * 1024,
  maxDiffPreviewLines: 2_000,
} as const

/** 允许直接调用系统默认软件打开的只读文件后缀白名单（常见文档、表格、演示、图片、音视频及纯文本），与主进程共享，不在白名单内的改动文件一律降级为在文件夹中定位。 */
export const CHAT_SYSTEM_OPEN_ALLOWED_EXTENSIONS = [
  '.txt',
  '.md',
  '.markdown',
  '.log',
  '.csv',
  '.tsv',
  '.json',
  '.yaml',
  '.yml',
  '.ini',
  '.conf',
  '.rtf',
  '.pdf',
  '.doc',
  '.docx',
  '.odt',
  '.xls',
  '.xlsx',
  '.ods',
  '.ppt',
  '.pptx',
  '.odp',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.ico',
  '.tif',
  '.tiff',
  '.heic',
  '.heif',
  '.avif',
  '.mp3',
  '.wav',
  '.m4a',
  '.aac',
  '.ogg',
  '.oga',
  '.opus',
  '.flac',
  '.mp4',
  '.mov',
  '.webm',
  '.mkv',
  '.avi',
  '.m4v',
] as const

export function isSafeSystemOpenFileName(relativeName: string): boolean {
  if (typeof relativeName !== 'string') return false
  const normalized = relativeName.replaceAll('\\', '/').trim()
  if (!normalized || normalized.endsWith('/') || normalized.includes('..') || normalized.includes('\0')) {
    return false
  }
  const baseName = normalized.split('/').pop() ?? ''
  const dotIndex = baseName.lastIndexOf('.')
  if (dotIndex <= 0) return false
  const extension = baseName.slice(dotIndex).toLowerCase()
  return (CHAT_SYSTEM_OPEN_ALLOWED_EXTENSIONS as readonly string[]).includes(extension)
}

export interface ChatFileChangeItem {
  readonly changeId: string
  /** 项目文件夹内的文件放相对位置；当 `outsideProjectFolder === true` 时仅放文件名，绝不放完整目录位置。 */
  readonly relativePath: string
  readonly previousRelativePath?: string
  readonly kind: ChatFileChangeKind
  readonly linesAdded?: number
  readonly linesRemoved?: number
  readonly isText: boolean
  /** 若为 `false`（例如靠命令前后扫描发现、没有改前内容的文件），界面不展开对比，直接用系统软件打开或定位文件夹。 */
  readonly diffAvailable: boolean
  /** 本轮的对比仍可查看，但后续修改记录不全，不能拿它代表最新改动。 */
  readonly hasLaterUnconfirmedEdit?: true
  /** 没有可用的打开或定位操作，已保存的文字对比仍可查看。 */
  readonly fileActionUnavailable?: true
  /** 主进程按共用名单给出的按钮提示。真正打开前仍须核对文件。 */
  readonly systemOpenable?: boolean
  readonly outsideProjectFolder: boolean
  readonly sizeBytes?: number
}

export interface ChatTurnFileChanges {
  readonly turnId: string
  readonly items: readonly ChatFileChangeItem[]
  readonly totalCount: number
  readonly complete: boolean
}

export interface ChatFileChangeRefInput {
  readonly conversationId: string
  readonly changeId: string
}

export interface ChatFileChangeDiffResult {
  readonly conversationId: string
  readonly changeId: string
  readonly relativePath: string
  readonly previousRelativePath?: string
  readonly kind: ChatFileChangeKind
  readonly diffText: string
  readonly truncated: boolean
  readonly linesAdded?: number
  readonly linesRemoved?: number
}

export interface ChatOpenFileChangeResult {
  readonly conversationId: string
  readonly changeId: string
  readonly action: 'opened-in-system-app' | 'revealed-in-folder'
  readonly customerMessage?: string
}

export interface ChatRevealFileChangeResult {
  readonly conversationId: string
  readonly changeId: string
  readonly revealed: true
}

export const CHAT_APPROVAL_KINDS = [
  'command',
  'edit-file',
  'delete-file',
  'ambiguous-delete',
  'network',
  'external-folder',
  'connector',
  'other',
] as const

export type ChatApprovalKind = (typeof CHAT_APPROVAL_KINDS)[number]

export const CHAT_TRASH_DISPOSITIONS = ['trash', 'permanent', 'unknown'] as const

export type ChatTrashDisposition = (typeof CHAT_TRASH_DISPOSITIONS)[number]

export interface ChatApprovalFileItem {
  readonly displayName: string
  readonly sizeBytes?: number
  readonly outsideProjectFolder: boolean
  /** 工具说是新建，但这个位置已经有文件，同意以后会盖掉它。 */
  readonly overwritesExisting?: true
  /** 一次请求里又删又改又挪时，每个文件各是哪一种；没有这一项就按卡片的 `kind`。 */
  readonly change?: 'edit' | 'delete' | 'move'
  /** `change` 是 `move` 时，挪到项目文件夹里的哪里。那里已经有文件时带 `overwritesExisting`。 */
  readonly movedToName?: string
  /** 与 `getFileChangeDiff` 共用同一行数与字节上限的只读改动预览；是否被截短由 `previewDiffTruncated` 标出。 */
  readonly previewDiff?: string
  readonly previewDiffTruncated?: boolean
}

export type ChatApprovalShowCommandReason =
  | { readonly code: 'missing-purpose' }
  | { readonly code: 'chained-commands'; readonly commandCount: number }
  | { readonly code: 'requires-elevation' }
  | { readonly code: 'outside-project-folder' }
  | { readonly code: 'ambiguous-delete' }
  /** 看不出这条命令会做什么：直接展开命令原文，不加标签也行。 */
  | { readonly code: 'unrecognized-command' }

export interface ChatApprovalDetails {
  readonly kind: ChatApprovalKind
  readonly aiPurpose?: string
  readonly command?: string
  readonly files: readonly ChatApprovalFileItem[]
  readonly folderName?: string
  readonly folderHoverLabel?: string
  /** 当 `kind === 'network'` 时必填纯主机名；缺失或为空视为内容不完整，仅可拒绝。 */
  readonly networkHost?: string
  readonly connectorName?: string
  readonly trashDisposition: ChatTrashDisposition
  readonly subagent?: ChatSubagentRef
  readonly queuePosition: number
  readonly queueTotal: number
  /** 为空数组时可折叠命令；非空时须直接展开命令原文并逐条展示对应提示标签。 */
  readonly showCommandReasons: readonly ChatApprovalShowCommandReason[]
  /** 命令与文件清单等审批详情是否完整；仅当为 `true` 时允许「允许一次」，其余仅可拒绝。 */
  readonly complete: boolean
}

export const CHAT_PLAN_DECISIONS = ['continue-refining', 'start-execution'] as const

export type ChatPlanDecision = (typeof CHAT_PLAN_DECISIONS)[number]

export const CHAT_TURN_STOP_REASONS = [
  'user-stopped',
  'network-disconnected',
  'tool-exited',
  'app-restarted',
  'insufficient-balance',
  'context-full',
] as const

export type ChatTurnStopReason = (typeof CHAT_TURN_STOP_REASONS)[number]

export interface ChatPermissionPromptRequest {
  readonly kind: 'permission'
  readonly requestId: string
  readonly conversationId: string
  readonly turnId: string
  readonly sessionRevision: number
  readonly toolName: string
  readonly summary?: string
  readonly allowAlwaysSupported: boolean
  readonly approval: ChatApprovalDetails
  readonly createdAt: string
}

export const CHAT_QUESTION_LIMITS = {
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
  /** 是否允许客户自行输入文字回答。 */
  readonly allowFreeText?: boolean
  /** 私密输入标记：界面输入时遮罩展示，不进日志也不进对话记录。 */
  readonly secretInput?: boolean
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

export interface ChatPlanPromptRequest {
  readonly kind: 'plan'
  readonly requestId: string
  readonly conversationId: string
  readonly turnId: string
  readonly sessionRevision: number
  readonly title?: string
  readonly planMarkdown: string
  readonly summary?: string
  readonly createdAt: string
}

export type ChatInteractiveRequest = ChatPermissionPromptRequest | ChatQuestionPromptRequest | ChatPlanPromptRequest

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
      /** 按题号存放客户选中的选项标签；若 answers 与 freeTextAnswers 中均未包含某个题号，即表示该题未回答（客户端跳过单题时留空该题号，适配器须如实告知工具未回答，不得代选推荐项或默认值）。 */
      readonly answers: Readonly<Record<string, readonly string[]>>
      readonly freeTextNote?: string
      /** 整组问题均未回答（仅当组内不存在 required: true 必答题时允许；含必答题时传入会被拒绝；为 true 时 answers 与 freeTextAnswers 必须为空）。 */
      readonly unanswered?: boolean
      /** 按题号存放客户自行输入的文字回答（仅用于允许自由输入的题目；若 answers 与 freeTextAnswers 中均未包含某个题号即表示该题未回答；单选题不可同时提交选项与自由输入，多选题允许同时提交）。 */
      readonly freeTextAnswers?: Readonly<Record<string, string>>
      readonly sessionRevision?: number
    }
  | {
      readonly kind: 'plan'
      readonly conversationId: string
      readonly requestId: string
      readonly decision: ChatPlanDecision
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

/** 附件由主进程暂存后以引用标识传递，不接收或透传任何本地目录位置。 */
export interface ChatMessageAttachmentInput {
  readonly attachmentId: string
  readonly name: string
  readonly kind: ChatAttachmentKind
  readonly mimeType?: string
  readonly sizeBytes: number
}

export const CHAT_CONVERSATION_IN_USE_MESSAGE = '这段对话正在 Codex 里打开着，请完全退出 Codex 后再试。'
export const CHAT_MODEL_UNAVAILABLE_MESSAGE = '这个模型暂时用不了，换一个模型试试'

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
  /** 选好的技能在发送之前被移除、停用或改名了。这一条没有发出去，也没有扣费。 */
  | 'SKILL_UNAVAILABLE'
  | 'CONVERSATION_NOT_FOUND'
  | 'CONVERSATION_IN_USE'
  | 'CONVERSATION_READ_FAILED'
  /** 本机的对话列表打不开。原样留着，客户可以用 `resetConversationRecords` 保留旧文件、重新开始。 */
  | 'CONVERSATION_RECORDS_UNREADABLE'
  /** 项目文件夹被改名、移走或删掉了，或者要由客户重新选一次。 */
  | 'PROJECT_FOLDER_NOT_FOUND'
  /** 说不准这一条有没有发出去，可能已经扣费。不自动再发，由客户先核对对话内容。 */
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

export interface ChatMessageRecord {
  readonly messageId: string
  readonly turnId: string
  readonly role: ChatMessageRole
  readonly content: string
  readonly skillIds?: readonly string[]
  readonly attachments?: readonly ChatMessageAttachmentInput[]
  readonly createdAt: string
  readonly status: 'streaming' | 'completed' | 'stopped' | 'failed'
  readonly toolName?: string
  readonly activity?: ChatActivityRecord
  /** 该轮消息附带的文件改动清单，与同类轮次结束事件携带的是同一份数据。 */
  readonly fileChanges?: ChatTurnFileChanges
  readonly stopReason?: ChatTurnStopReason
  /** 本轮记录未能从工具读回。只能手动继续，不能把防重发标记当作内容已找回。 */
  readonly historyMissing?: true
  /** 该轮结束前是否已产生实质进展（做过一步或出过任意字含思考）；老记录缺省时界面按 `true` 处理。 */
  readonly hasProgress?: boolean
  /** 中止或失败之前，这一轮有没有发出过请求；为 `true` 时可能已经扣费，再发一次要先告诉客户。 */
  readonly requestSent?: boolean
  readonly failure?: UiDomainError<ChatErrorCode>
  /** `role === 'system'` 时的一次提问与回答，按时间排在原来的位置。 */
  readonly question?: ChatQuestionRecord
}

export const CHAT_QUESTION_RECORD_STATES = ['answered', 'unanswered', 'expired'] as const

export type ChatQuestionRecordState = (typeof CHAT_QUESTION_RECORD_STATES)[number]

export interface ChatQuestionRecordItem {
  readonly question: string
  readonly header?: string
  /** 选中的选项标签。 */
  readonly selected: readonly string[]
  readonly freeText?: string
  /** 标了保密的题：只说明填没填，内容不保存。 */
  readonly secretFilled?: boolean
}

export interface ChatQuestionRecord {
  readonly requestId: string
  readonly state: ChatQuestionRecordState
  readonly items: readonly ChatQuestionRecordItem[]
}

export interface ChatConversationSummary {
  readonly conversationId: string
  readonly owner: Readonly<{ siteId: UiSiteId; userId: number }>
  readonly providerId: string
  readonly billingSourceKind: ChatBillingSourceKind
  readonly title: string
  readonly projectLabel: string | null
  readonly projectFolder: ChatProjectFolderRef
  readonly runState: ChatConversationRunState
  readonly activeTurnId: string | null
  readonly modelId: string | null
  readonly reasoningEffort: string | null
  readonly permissionMode: ChatPermissionMode | null
  readonly interactionMode: ChatInteractionMode | null
  readonly fastMode: boolean | null
  readonly contextUsage: ChatContextUsage
  readonly hasPendingRequest: boolean
  /** `hasPendingRequest` 为真时必给。 */
  readonly pendingRequestKind?: ChatInteractiveRequest['kind']
  /** 最近一句话，最多 80 个字、没有换行、密钥已遮住；没有就不给。 */
  readonly lastMessagePreview?: string
  readonly pinned?: boolean
  readonly lastStopReason?: ChatTurnStopReason | null
  /** 最近一次中止或失败的轮次在结束前是否已产生实质进展；老记录缺省时界面按 `true` 处理。 */
  readonly lastStopHasProgress?: boolean
  /** 同 `ChatMessageRecord.requestSent`，说的是最近一次中止或失败的轮次。 */
  readonly lastStopRequestSent?: boolean
  readonly nativeAppAccess: ChatNativeAppAccessInfo
  readonly createdAt: string
  readonly updatedAt: string
}

export interface ChatGetConversationInput {
  readonly conversationId: string
  readonly beforeMessageId?: string
  readonly limit?: number
}

export interface ChatConversationHistoryPagination {
  readonly hasEarlier: boolean
  readonly nextBeforeMessageId: string | null
}

export interface ChatConversationDetail extends ChatConversationSummary {
  readonly messages: readonly ChatMessageRecord[]
  readonly pendingRequest: ChatInteractiveRequest | null
  readonly historyPagination?: ChatConversationHistoryPagination
  /** AI 正在写哪一类步骤的内容。界面按 `turn-preparing` 自己记，主程序不给。 */
  readonly preparing?: ChatActivityKind
}

export interface ChatConversationListPage {
  readonly items: readonly ChatConversationSummary[]
  /** 只查上次退出打断的对话时有，关闭提示须带回同一轮的编号。 */
  readonly unfinishedTurnId?: string
  readonly nextCursor: string | null
  readonly hasMore: boolean
}

export interface ChatListProjectsInput {
  /** 省略时合并当前账号下所有工具的对话，供搜索使用。 */
  readonly providerId?: string
  /** 只能接着同一次工具筛选翻页。 */
  readonly cursor?: string
  /** 默认 50 个项目，最多 200 个。 */
  readonly limit?: number
}

export interface ChatProjectSummary {
  /** 同一账号各工具共用的项目编号。使用时由主程序重新核对当前目录。 */
  readonly projectId: string
  readonly displayName: string
  /** 仅在显示名重复时提供上一级目录名，不含路径。 */
  readonly parentName?: string
  /** 仅在指定工具的一栏置顶，合并搜索仍按最近时间。 */
  readonly pinned: boolean
  readonly isDefaultWorkspace: boolean
  readonly conversationCount: number
  /** 筛选后最近一条对话的更新时间。 */
  readonly updatedAt: string
  /** 与 listConversations 的结果按编号关联，不按可能重名的显示名关联。 */
  readonly conversationIds: readonly string[]
}

export interface ChatProjectListPage {
  readonly items: readonly ChatProjectSummary[]
  readonly nextCursor: string | null
  readonly hasMore: boolean
}

export type ChatOpenProjectFolderInput =
  | {
      readonly folderId: string
      /** 对话页带上本段的编号。首页刚选好文件夹时还没有对话。 */
      readonly conversationId?: string
      readonly projectId?: never
    }
  | { readonly projectId: string; readonly folderId?: never; readonly conversationId?: never }

export interface ChatToolColumnPreferences {
  readonly collapsed: boolean
  readonly order: 'project' | 'time'
}

/** 只提交本次改动的项，收起和排序可以分别保存。 */
export interface ChatUpdateToolColumnPreferencesInput {
  readonly providerId: string
  readonly collapsed?: boolean
  readonly order?: ChatToolColumnPreferences['order']
}

export type ChatUpdateProjectInput =
  | { readonly projectId: string; readonly action: 'rename'; readonly displayName: string | null }
  | { readonly projectId: string; readonly action: 'pin'; readonly providerId: string; readonly pinned: boolean }
  | { readonly projectId: string; readonly action: 'remove'; readonly providerId: string }

export function isChatProjectDisplayName(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 256 || /[\\/\x00-\x1f\x7f-\x9f\p{Bidi_Control}\u2028\u2029\ufffd\ud800-\udfff]/u.test(value)) return false
  const name = value.trim()
  return name.length > 0 && name.length <= 80 && !/^(?:[a-z]:|file:|\.{1,2}$)/i.test(name)
    && !/\b(?:sk-|gh[pousr]_|AKIA|Bearer\s+)/i.test(name)
}

// Only the host and mock hold this state. Folder aliases are opaque group IDs,
// never paths, grants, or permission to reopen an old native session elsewhere.
export interface ChatProjectPreference {
  displayName?: string
  pinned?: string[]
  removed?: Record<string, string[]>
  linked?: { ids: string[]; displayName: string; currentId?: string }
}

type ProjectMember = Pick<ChatConversationSummary, 'providerId' | 'conversationId' | 'updatedAt' | 'projectFolder'>

export function groupChatProjects<T extends ProjectMember>(
  records: readonly T[],
  projectIdFor: (record: T) => string,
  preferences: Readonly<Record<string, ChatProjectPreference>>,
): Map<string, T[]> {
  const links = new Map<string, string>()
  for (const [id, settings] of Object.entries(preferences)) {
    for (const linked of settings.linked?.ids ?? []) links.set(linked, id)
  }
  const groups = new Map<string, T[]>()
  for (const record of records) {
    const id = projectIdFor(record)
    const projectId = links.get(id) ?? id
    const group = groups.get(projectId)
    if (group) group.push(record)
    else groups.set(projectId, [record])
  }
  return groups
}

/** 移除记住当时的对话编号。旧对话收到回答、更新时间变化都不算新建。 */
export function applyChatProjectUpdate(
  preferences: Record<string, ChatProjectPreference>,
  members: readonly ProjectMember[],
  input: ChatUpdateProjectInput,
): boolean {
  if (!members.length) return false
  const settings = preferences[input.projectId] ?? {}
  if (input.action === 'rename') {
    if (members[0].projectFolder.isDefaultWorkspace) return false
    if (input.displayName === null) delete settings.displayName
    else if (isChatProjectDisplayName(input.displayName)) settings.displayName = input.displayName.trim()
    else return false
  } else {
    const { providerId } = input
    const ids = members.filter(item => item.providerId === providerId).map(item => item.conversationId)
    if (!ids.length) return false
    const pins = new Set(settings.pinned)
    if (input.action === 'remove') {
      settings.removed = { ...settings.removed, [providerId]: ids }
      pins.delete(providerId)
    } else if (input.action === 'pin' && typeof input.pinned === 'boolean') {
      // 旧版可能同时存了置顶和移除。置顶后即使再取消置顶，也不能恢复旧的移除记录。
      if (settings.removed && (input.pinned || pins.has(providerId))) {
        delete settings.removed[providerId]
        if (!Object.keys(settings.removed).length) delete settings.removed
      }
      if (input.pinned) pins.add(providerId)
      else pins.delete(providerId)
    } else return false
    if (pins.size) settings.pinned = [...pins]
    else delete settings.pinned
  }
  if (Object.keys(settings).length) preferences[input.projectId] = settings
  else delete preferences[input.projectId]
  return true
}

/** 主程序和预览共用分页规则。先按工具隐藏整组、置顶，再分页。 */
export function buildChatProjectPage<T extends ProjectMember>(
  records: readonly T[],
  { providerId, cursor, limit = 50 }: ChatListProjectsInput,
  projectIdFor: (record: T) => string,
  preferences: Readonly<Record<string, ChatProjectPreference>> = {},
  parentNameFor?: (projectId: string, record: T) => string | undefined,
): ChatProjectListPage | null {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) return null
  const filtered = records.filter(record => providerId === undefined || record.providerId === providerId)
  const projects: ChatProjectSummary[] = []
  const names = new Set<string>()
  const repeated = new Set<string>()
  const representatives = new Map<string, T>()
  for (const [projectId, group] of groupChatProjects(filtered, projectIdFor, preferences)) {
    const settings = preferences[projectId]
    const hidden = new Set<string>()
    for (const [tool, ids] of Object.entries(settings?.removed ?? {})) {
      if (settings?.pinned?.includes(tool)) continue
      const removed = new Set(ids)
      if (!group.some(item => item.providerId === tool && !removed.has(item.conversationId))) hidden.add(tool)
    }
    const visible = group.filter(item => !hidden.has(item.providerId))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || b.conversationId.localeCompare(a.conversationId))
    if (!visible.length) continue
    const { displayName, isDefaultWorkspace } = visible[0].projectFolder
    const name = isDefaultWorkspace ? '未选择文件夹' : settings?.displayName ?? settings?.linked?.displayName ?? displayName
    if (parentNameFor && !isDefaultWorkspace) {
      if (names.has(name)) repeated.add(name)
      names.add(name)
      representatives.set(projectId, visible[0])
    }
    projects.push({
      projectId, isDefaultWorkspace,
      displayName: name,
      pinned: providerId !== undefined && !!settings?.pinned?.includes(providerId),
      updatedAt: visible[0].updatedAt, conversationCount: visible.length, conversationIds: visible.map(item => item.conversationId),
    })
  }
  projects.sort((a, b) => Number(b.pinned) - Number(a.pinned)
    || Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || b.conversationIds[0].localeCompare(a.conversationIds[0]))
  const pageCursor = (item: ChatProjectSummary) => (providerId ?? 'all') + '.' + item.projectId
  const start = cursor === undefined ? 0 : projects.findIndex(item => pageCursor(item) === cursor) + 1
  if (cursor !== undefined && !start) return null
  // 同名的另一项可能在下一页，也可能被此工具隐藏，按筛选后、分页前的整份清单判断。
  const items = projects.slice(start, start + limit).map(item => {
    const member = representatives.get(item.projectId)
    if (!member || !repeated.has(item.displayName)) return item
    const parentName = parentNameFor?.(item.projectId, member)
    return parentName ? { ...item, parentName } : item
  })
  const hasMore = start + items.length < projects.length
  return { items, hasMore, nextCursor: hasMore ? pageCursor(items[items.length - 1]) : null }
}

export const CHAT_PROJECT_CONVERSATION_FIELDS: readonly string[] = [
  'projectId', 'providerId', 'billingSourceKind', 'title', 'modelId', 'reasoningEffort',
  'permissionMode', 'interactionMode', 'fastMode', 'projectLabel',
] satisfies (keyof ChatCreateConversationInput)[]

export interface ChatCreateConversationInput {
  readonly providerId: string
  readonly billingSourceKind?: ChatBillingSourceKind
  readonly title?: string
  readonly modelId?: string
  readonly reasoningEffort?: string | null
  readonly permissionMode?: ChatPermissionMode
  readonly interactionMode?: ChatInteractionMode
  readonly fastMode?: boolean
  readonly projectLabel?: string | null
  readonly projectFolderId?: string | null
  /** 主窗口在已有项目中新建时使用。与刚选的 projectFolderId 只能传一个。 */
  readonly projectId?: string
}

export interface ChatUpdateConversationOptionsInput {
  readonly conversationId: string
  readonly modelId?: string
  readonly reasoningEffort?: string | null
  readonly permissionMode?: ChatPermissionMode
  readonly interactionMode?: ChatInteractionMode
  readonly fastMode?: boolean
  readonly pendingAttachmentIds?: readonly string[]
}

export const CHAT_CONVERSATION_TITLE_MAX_LENGTH = 60

/** 只改星芒列表里的名字，不改工具自己的记录；客户改过以后不再被自动取的标题盖掉。 */
export interface ChatUpdateConversationInput {
  readonly conversationId: string
  /** 只关闭这一轮的首页提示，不能与改名或置顶一起用。 */
  readonly dismissUnfinishedTurnId?: string
  readonly title?: string
  readonly pinned?: boolean
}

export interface ChatRemoveConversationResult {
  readonly conversationId: string
  readonly removed: true
}

export interface ChatExportConversationResult {
  readonly canceled: boolean
}

export interface ChatResetConversationRecordsResult {
  readonly reset: true
}

export interface ChatSendMessageInput {
  readonly conversationId: string
  /**
   * 这一条的发送编号：1 到 64 个字符，只许字母、数字和 `-`，页面用 `crypto.randomUUID()` 生成。
   * 编号跟着输入框里那份草稿走，没收到「已接受」之前再点发送还用同一个；改过正文、附件、选项，或点「重试」「继续」才换新的。
   * 同一个对话里编号相同、内容也相同时不再发，返回当时那一轮；编号相同、内容不同返回 `INVALID_INPUT`；
   * 说不准上一次有没有送到时返回 `SEND_UNCONFIRMED`，由客户先核对对话内容，不自动再发。
   */
  readonly clientRequestId: string
  readonly text: string
  /** 界面选中的技能标识列表（不带前缀，由后端按工具规则转换发送写法）。 */
  readonly skillIds?: readonly string[]
  readonly attachments?: readonly ChatMessageAttachmentInput[]
  readonly modelId?: string
  readonly reasoningEffort?: string | null
  readonly permissionMode?: ChatPermissionMode
  readonly interactionMode?: ChatInteractionMode
  readonly fastMode?: boolean
}

export interface ChatCompactContextInput {
  readonly conversationId: string
  readonly instructions?: string
}

export interface ChatCompactContextResult {
  readonly conversationId: string
  readonly compacted: true
  readonly tokensBefore: number | null
  readonly tokensAfter: number | null
  readonly contextUsage: ChatContextUsage
  readonly summaryMessageId: string
  readonly customerMessage: string
}

export interface ChatVoiceInputSnapshot {
  readonly state: ChatVoiceInputState
  readonly modelSizeBytes: number
  readonly modelSizeLabel: string
  readonly downloadProgressPercent?: number
  readonly partialTranscript?: string
  readonly customerMessage: string
}

export interface ChatDownloadVoiceModelResult {
  readonly snapshot: ChatVoiceInputSnapshot
}

export interface ChatCancelVoiceModelDownloadResult {
  readonly cancelled: boolean
  readonly snapshot: ChatVoiceInputSnapshot
}

export interface ChatOpenSystemMicrophoneSettingsResult {
  readonly opened: boolean
  readonly platform: UiPlatformId
  readonly customerMessage: string
}

export interface ChatStartVoiceInputInput {
  readonly conversationId?: string
}

export interface ChatStartVoiceInputResult {
  readonly snapshot: ChatVoiceInputSnapshot
}

export interface ChatStopVoiceInputInput {
  readonly cancel?: boolean
}

export interface ChatStopVoiceInputResult {
  readonly snapshot: ChatVoiceInputSnapshot
  readonly transcript: string
  readonly cancelled: boolean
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
      /** 星芒里接着聊的新对话编号。工具自己的编号不传给界面。 */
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
  /** 只通知重新读这一条所在的列表，不携带工具的会话编号、问题或回答。 */
  | { readonly type: 'conversation-status-changed'; readonly sessionRevision: number; readonly conversationId: string }
  | { readonly type: 'providers-changed'; readonly sessionRevision: number; readonly snapshot: ChatProviderCatalogSnapshot }
  | { readonly type: 'default-provider-changed'; readonly sessionRevision: number; readonly snapshot: ChatDefaultProviderSnapshot }
  | { readonly type: 'defaults-changed'; readonly sessionRevision: number; readonly defaults: ChatConversationDefaultsSnapshot }
  | { readonly type: 'conversation-created'; readonly sessionRevision: number; readonly conversation: ChatConversationSummary }
  | { readonly type: 'conversation-updated'; readonly sessionRevision: number; readonly conversation: ChatConversationSummary }
  /** 问过什么、怎么答的已经记下，`message.question` 必有。 */
  | {
      readonly type: 'question-recorded'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly turnId: string
      readonly message: ChatMessageRecord
    }
  | { readonly type: 'conversation-removed'; readonly sessionRevision: number; readonly conversationId: string }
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
  /**
   * AI 正在写下一步要做的内容，例如一份很长的文件，写完才会有对应的 `tool-activity`。
   * 只用来告诉客户在做什么：不算做过的步骤，不进记录，重新读对话时没有。
   */
  | {
      readonly type: 'turn-preparing'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly turnId: string
      readonly kind: ChatActivityKind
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
      readonly fileChanges?: ChatTurnFileChanges
    }
  | {
      readonly type: 'turn-stopped'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly turnId: string
      readonly partialMessageId?: string
      readonly reason?: ChatTurnStopReason
      readonly fileChanges?: ChatTurnFileChanges
      readonly hasProgress: boolean
      readonly requestSent?: boolean
      /** 没收到发送回执。hasProgress 可能只用于防止重发，不能据此续跑。 */
      readonly sendUnconfirmed?: true
    }
  | {
      readonly type: 'turn-failed'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly turnId: string
      readonly error: UiDomainError<ChatErrorCode>
      readonly stopReason?: ChatTurnStopReason
      readonly fileChanges?: ChatTurnFileChanges
      readonly hasProgress: boolean
      readonly requestSent?: boolean
      /** 保留原来的失败原因，同时说明这次发送没有得到确认。 */
      readonly sendUnconfirmed?: true
    }
  | {
      readonly type: 'voice-input-state-changed'
      readonly sessionRevision: number
      readonly snapshot: ChatVoiceInputSnapshot
    }
  | {
      readonly type: 'voice-input-transcript'
      readonly sessionRevision: number
      readonly text: string
      readonly final: boolean
    }
  | { readonly type: 'account-scope-reset'; readonly sessionRevision: number; readonly lease: UiAccountLease | null }

/** 跟着那段字一起选好、这里留不住的一样东西。只有种类和给客户看的名字，没有位置。 */
export interface ChatDraftExtra {
  readonly kind: 'attachment' | 'skill' | 'folder'
  readonly name: string
}

/** 被占用挡下的那一句。另有草稿时两段字分开，已放回输入框时只需记选择，模型为 null 就必须先重选。 */
export interface ChatDraftContinuation extends Pick<ChatConversationDefaultsSnapshot, 'modelId' | 'reasoningEffort' | 'permissionMode' | 'interactionMode' | 'fastMode'> {
  readonly retryText?: string
  readonly retryExtras?: readonly ChatDraftExtra[]
}

/** 较早被占用挡下或还没确认送达的一句。放弃重试后仍保留原话，供客户复制。 */
export interface ChatHeldQuestion extends ChatDraftContinuation {
  readonly retryText: string
  readonly dismissed?: boolean
  /** 送达情况不明，只能复制或移除，不能重试。和 dismissed 不能同时为真。 */
  readonly unconfirmed?: boolean
}

/** 输入框里还没发出去的字。附件、文件夹、技能本身不在里面，只记当时带着哪几样，下次好说要重新选。 */
export interface ChatDraft {
  /** null 是首页的输入框。 */
  readonly conversationId: string | null
  readonly text: string
  /** 仅首页恢复时两段合起来超长才有。原稿仍在 text，另存的新字与原稿之间显示一个换行。 */
  readonly homeOverflow?: string
  /** `text` 当时带着的。没有就不写。 */
  readonly extras?: readonly ChatDraftExtra[]
  /** 已经交出去、说不准到没到的那一句。没有就不写。 */
  readonly unconfirmedText?: string
  /** `unconfirmedText` 当时带着的。没有就不写。 */
  readonly unconfirmedExtras?: readonly ChatDraftExtra[]
  /** 交出去之前，客户在这段对话最后已经连着说过几遍一样的话。没说过就不写。下次多出来一遍，才算这一句到了。 */
  readonly unconfirmedRepeats?: number
  readonly continuation?: ChatDraftContinuation
  /** 输入框里的接续草稿用自己的选项，不跟着另一句正在发送或等待重试的话走。 */
  readonly forkDraftChoice?: Omit<ChatDraftContinuation, 'retryText' | 'retryExtras'>
  /** 只在对话里保存，和当前正在处理的那一句分开。 */
  readonly heldQuestions?: readonly ChatHeldQuestion[]
}

/** 这些字是谁的。换账号时晚到的一次保存，凭它才不会记到新账号名下。 */
export type ChatDraftOwner = Pick<UiAccountLease, 'siteId' | 'userId'>

export interface ChatDraftsSnapshot {
  readonly owner: ChatDraftOwner
  /** 首页草稿的项目仍在且已核对时，给这次登录一份新的选择。null 表示没有，旧主程序不回这一项。 */
  readonly homeFolder?: ChatProjectFolderRef | null
  /** 一段最多存多少个字。再长就不存，由界面当场说明，不截短。 */
  readonly maxTextLength: number
  /** 旧主程序不收第二段，不能拿空稿替代。 */
  readonly supportsHomeOverflow?: boolean
  readonly drafts: readonly ChatDraft[]
  /** 文件被占用或剩余容量不够读全的那几段，null 是首页。读到以前不要交那一处的新字，免得盖掉。没有就不写。 */
  readonly unread?: readonly (string | null)[]
  /** 有几段还没写进这台电脑，现在关掉就没了。都写进去了就不写。 */
  readonly notWritten?: boolean
}

export interface ChatSaveDraftInput extends ChatDraft {
  readonly owner: ChatDraftOwner
  /** 只传本次选中的临时编号。主程序不会把它当成下一次登录的许可。 */
  readonly homeFolderId?: string
  /** 换文件夹时两份存档互相核对。新稿存妥前旧稿仍然完整，存妥后旧处只留这里的字和选择。 */
  readonly folderMove?: { readonly from: string } | { readonly to: string; readonly text: string; readonly extras?: readonly ChatDraftExtra[] }
}

export interface ChatSaveDraftResult {
  readonly kept: boolean
  /** 没留住的原因：存满了，或者写不进这台电脑。 */
  readonly problem?: 'no-room' | 'not-written'
  /** `not-written` 时系统说得清的原因：磁盘满了，或者文件不让改，多半是别的程序正占着。说不清就不写。 */
  readonly cause?: 'disk-full' | 'in-use'
}

export interface ChatDomainService {
  listProviders(input?: { readonly includeUnverified?: boolean }): Promise<UiResult<ChatProviderCatalogSnapshot, ChatErrorCode>>
  /**
   * 获取当前账号的默认对话工具状态；传入 `includeUnverified` 可控制自动选中/自动回落候选池的视图范围。
   */
  getDefaultProvider(input?: {
    readonly includeUnverified?: boolean
  }): Promise<UiResult<ChatDefaultProviderSnapshot, ChatErrorCode>>
  /**
   * 显式设置当前账号的默认对话工具；允许显式选择完整可用目录中的非首页推荐工具，
   * 该显式选择在该工具未从完整目录移除前会被保留。
   */
  setDefaultProvider(input: { readonly providerId: string }): Promise<UiResult<ChatDefaultProviderSnapshot, ChatErrorCode>>
  getProviderOptions(input: {
    readonly providerId: string
    readonly conversationId?: string
    readonly pendingAttachmentIds?: readonly string[]
  }): Promise<UiResult<ChatProviderOptionsSnapshot, ChatErrorCode>>
  getDefaults(input: { readonly providerId: string }): Promise<UiResult<ChatConversationDefaultsSnapshot, ChatErrorCode>>
  updateDefaults(input: ChatUpdateDefaultsInput): Promise<UiResult<ChatConversationDefaultsSnapshot, ChatErrorCode>>
  selectAttachments(input?: ChatSelectAttachmentsInput): Promise<UiResult<ChatSelectAttachmentsResult, ChatErrorCode>>
  removeAttachment(input: ChatRemoveAttachmentInput): Promise<UiResult<ChatRemoveAttachmentResult, ChatErrorCode>>
  selectProjectFolder(
    input?: ChatSelectProjectFolderInput,
  ): Promise<UiResult<ChatSelectProjectFolderResult, ChatErrorCode>>
  /** 在系统的文件管理器里打开客户选好的文件夹。只收编号，位置由主程序自己找，也不还给界面。按项目打开由主窗口那一层先接走。 */
  openProjectFolder(input: Extract<ChatOpenProjectFolderInput, { readonly folderId: string }>): Promise<UiResult<{ readonly opened: true }, ChatErrorCode>>
  /** 这个账号上次没发出去的字。按账号保存在本机。目录读不了时报 `CONVERSATION_READ_FAILED`，个别草稿暂时读不了见 `unread`。 */
  listDrafts(): Promise<UiResult<ChatDraftsSnapshot, ChatErrorCode>>
  /** 每改一次叫一次，由主程序攒着写盘。文字、选择的名称和待处理的问题都空了才清掉。`no-room` 时不写入这次修改，保留上一份完整草稿。 */
  saveDraft(input: ChatSaveDraftInput): Promise<UiResult<ChatSaveDraftResult, ChatErrorCode>>
  listConversations(input?: {
    /** 只查首页的一个入口，不分页、不按工具筛选。 */
    readonly unfinishedOnly?: true
    readonly providerId?: string
    readonly cursor?: string
    readonly limit?: number
  }): Promise<UiResult<ChatConversationListPage, ChatErrorCode>>
  getConversation(input: ChatGetConversationInput): Promise<UiResult<ChatConversationDetail, ChatErrorCode>>
  getFileChangeDiff(input: ChatFileChangeRefInput): Promise<UiResult<ChatFileChangeDiffResult, ChatErrorCode>>
  openFileChangeInSystemApp(input: ChatFileChangeRefInput): Promise<UiResult<ChatOpenFileChangeResult, ChatErrorCode>>
  revealFileChangeInFolder(input: ChatFileChangeRefInput): Promise<UiResult<ChatRevealFileChangeResult, ChatErrorCode>>
  createConversation(input: ChatCreateConversationInput): Promise<UiResult<ChatConversationDetail, ChatErrorCode>>
  updateConversationOptions(
    input: ChatUpdateConversationOptionsInput,
  ): Promise<UiResult<ChatProviderOptionsSnapshot, ChatErrorCode>>
  updateConversation(input: ChatUpdateConversationInput): Promise<UiResult<ChatConversationSummary, ChatErrorCode>>
  /** 只从星芒的列表里移除，工具自己的记录不动；正在回答的不能移除。 */
  removeConversation(input: { readonly conversationId: string }): Promise<UiResult<ChatRemoveConversationResult, ChatErrorCode>>
  /** 主进程弹保存框，存成 Markdown：只有问和答、每个步骤一行，没有思考过程、命令输出和完整路径。 */
  exportConversation(input: { readonly conversationId: string }): Promise<UiResult<ChatExportConversationResult, ChatErrorCode>>
  /** 只在返回过 `CONVERSATION_RECORDS_UNREADABLE` 时可用：旧文件改名留在原处，从空列表重新开始。 */
  resetConversationRecords(): Promise<UiResult<ChatResetConversationRecordsResult, ChatErrorCode>>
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
    /** 仅在原项目目录失效后使用，必须和主程序刚核实过的新位置一致。 */
    readonly replacementId?: string
  }): Promise<UiResult<ChatForkToCliResult, ChatErrorCode>>
  compactContext(input: ChatCompactContextInput): Promise<UiResult<ChatCompactContextResult, ChatErrorCode>>
  getVoiceInputState(): Promise<UiResult<ChatVoiceInputSnapshot, ChatErrorCode>>
  downloadVoiceModel(): Promise<UiResult<ChatDownloadVoiceModelResult, ChatErrorCode>>
  cancelVoiceModelDownload(): Promise<UiResult<ChatCancelVoiceModelDownloadResult, ChatErrorCode>>
  openSystemMicrophoneSettings(): Promise<UiResult<ChatOpenSystemMicrophoneSettingsResult, ChatErrorCode>>
  startVoiceInput(input?: ChatStartVoiceInputInput): Promise<UiResult<ChatStartVoiceInputResult, ChatErrorCode>>
  stopVoiceInput(input?: ChatStopVoiceInputInput): Promise<UiResult<ChatStopVoiceInputResult, ChatErrorCode>>
  subscribe(listener: (event: ChatDomainEvent) => void): UiUnsubscribe
}

export interface ChatStatusInput {
  readonly providerId?: string
  /** 只匹配标题、列表摘要和文件夹显示名，不打开对话正文。 */
  readonly query?: string
}

export interface ChatMarkReadInput {
  readonly conversationId: string
  /** 从该条状态原样带回，重新登录后旧标记失效。 */
  readonly readSessionId: string
  /** 原样带回看到的那一版。期间又有回答时不清掉新提示。 */
  readonly answeredAt: string | null
}

export interface ChatConversationStatus {
  readonly conversationId: string
  readonly readSessionId: string
  readonly providerId: string
  /** 只认该工具对这一条的占用证据。未知时不要显示占用标记。 */
  readonly nativeState: 'open' | 'closed' | 'unknown'
  /** 只打开应用首页不算能打开这条对话。 */
  readonly canOpenInNativeApp: boolean
  readonly readAt: string | null
  readonly answeredAt: string | null
  /** null 表示读不到，不能当作已读。 */
  readonly unread: boolean | null
}

export interface ChatToolInstallation {
  readonly providerId: string
  /** null 表示没有可靠的检测结果。 */
  readonly installed: boolean | null
  readonly desktopInstalled: boolean | null
}

export interface ChatToolStatus extends ChatToolInstallation {
  readonly attention: {
    readonly conversationId: string
    readonly kind: 'pending' | 'unfinished' | 'running'
  } | null
}

export interface ChatStatusSnapshot {
  readonly items: readonly ChatConversationStatus[]
  /** 每家最急的一条不受搜索条件影响。 */
  readonly tools: readonly ChatToolStatus[]
}

type StatusRecord = ChatConversationStatus & Pick<ChatConversationSummary,
  'title' | 'updatedAt' | 'projectFolder' | 'lastMessagePreview' | 'runState' | 'lastStopReason' | 'hasPendingRequest'>

/** 工具可以只报告结束，没有留下可以查看的回答。 */
export function hasCompletedChatAnswer(message: ChatMessageRecord, changes?: ChatTurnFileChanges): boolean {
  return message.role === 'assistant' && message.status === 'completed' && (
    !!message.content.trim() || !!message.attachments?.length
    || [message.fileChanges, changes].some(files => files?.turnId === message.turnId && files.items.length > 0)
  )
}

function attentionKind(record: StatusRecord): NonNullable<ChatToolStatus['attention']>['kind'] | null {
  if (record.hasPendingRequest || record.runState === 'awaiting-answer') return 'pending'
  if (record.runState === 'running' || record.runState === 'stopping') return 'running'
  if (record.runState === 'failed' || (record.lastStopReason && record.lastStopReason !== 'user-stopped')) return 'unfinished'
  return null
}

/** 预览与主程序都从完整列表选出每家最急的一件，同级取最近的一条。 */
export function buildChatStatus(
  records: readonly StatusRecord[],
  installations: readonly ChatToolInstallation[],
  { providerId, query }: ChatStatusInput,
): ChatStatusSnapshot {
  const priority = { pending: 3, unfinished: 2, running: 1 }
  const attention = new Map<string, NonNullable<ChatToolStatus['attention']>>()
  const needle = query?.trim().toLowerCase()
  const items: ChatConversationStatus[] = []
  for (const record of [...records].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.conversationId.localeCompare(a.conversationId))) {
    const { conversationId, readSessionId, nativeState, canOpenInNativeApp, readAt, answeredAt, unread } = record
    const kind = attentionKind(record)
    const previous = attention.get(record.providerId)
    if (kind && (!previous || priority[kind] > priority[previous.kind])) attention.set(record.providerId, { conversationId, kind })
    if (providerId !== undefined && providerId !== record.providerId) continue
    if (needle && ![record.title, record.lastMessagePreview, record.projectFolder.displayName]
      .some(value => value?.toLowerCase().includes(needle))) continue
    items.push({ conversationId, providerId: record.providerId, readSessionId, nativeState, canOpenInNativeApp, readAt, answeredAt, unread })
  }
  return { items, tools: installations.map(tool => ({ ...tool, attention: attention.get(tool.providerId) ?? null })) }
}

/** 只在主窗口提供项目和对话状态。内部托管的对话不进入这个列表。 */
export interface ChatBridgeService extends ChatDomainService {
  listProjects(input?: ChatListProjectsInput): Promise<UiResult<ChatProjectListPage, ChatErrorCode>>
  openProjectFolder(input: ChatOpenProjectFolderInput): Promise<UiResult<{ readonly opened: true }, ChatErrorCode>>
  /** 展开时按需查一次，结果不代替真正使用时的核对。 */
  /** 用旧对话查询时只查能否接续到已重选的目录。只带回标识，不公开磁盘位置。 */
  getProjectFolderStatus(input: { readonly projectId: string } | { readonly conversationId: string }): Promise<UiResult<{ readonly available: boolean; readonly replacementId?: string }, ChatErrorCode>>
  getToolColumnPreferences(input: { readonly providerId: string }): Promise<UiResult<ChatToolColumnPreferences, ChatErrorCode>>
  updateToolColumnPreferences(input: ChatUpdateToolColumnPreferencesInput): Promise<UiResult<ChatToolColumnPreferences, ChatErrorCode>>
  getConversationStatus(input?: ChatStatusInput): Promise<UiResult<ChatStatusSnapshot, ChatErrorCode>>
  markConversationRead(input: ChatMarkReadInput): Promise<UiResult<{ readonly marked: boolean }, ChatErrorCode>>
  /** 改名各工具共用，传 null 恢复文件夹名。移除只隐藏当前工具的项目，不删除对话。 */
  updateProject(input: ChatUpdateProjectInput): Promise<UiResult<{ readonly updated: true }, ChatErrorCode>>
  /** 只用系统选择框确认新目录。返回的临时选择可交给新对话，旧对话的目录和授权均不变。 */
  reselectProjectFolder(input: { readonly projectId: string }): Promise<UiResult<ChatSelectProjectFolderResult, ChatErrorCode>>
}
