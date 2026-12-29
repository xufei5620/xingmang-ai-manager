import type {
  ChatErrorCode,
  ChatMessageAttachmentInput,
  NativeChatResult,
  UiDomainError,
} from '../types'

/**
 * 与 xingmang/core/chat-contract.ts 的对话记录类型保持同构：electron/ 的生产代码受 rootDir 约束不能导入
 * xingmang/core/*，两边是否一致由 history.test.ts 里的双向类型等价检查守着。
 */
export type HistoryActivityKind =
  | 'thinking'
  | 'read-file'
  | 'list-directory'
  | 'search'
  | 'command'
  | 'edit-file'
  | 'web'
  | 'connector'
  | 'subagent'
  | 'other'

export type HistoryActivityStatus = 'running' | 'completed' | 'failed' | 'denied' | 'stopped'

export interface HistorySubagentRef {
  readonly subagentId: string
  readonly displayName: string
  readonly taskSummary: string
  readonly status?: HistoryActivityStatus
}

export interface HistoryActivityRecord {
  readonly activityId: string
  readonly sequence: number
  readonly kind: HistoryActivityKind
  readonly status: HistoryActivityStatus
  readonly label?: string
  readonly awaitingApproval?: true
  readonly durationMs?: number
  readonly fileNames?: readonly string[]
  readonly command?: string
  readonly output?: string
  readonly outputTruncated?: boolean
  readonly connectorName?: string
  readonly subagent?: HistorySubagentRef
}

export type HistoryFileChangeKind = 'added' | 'modified' | 'deleted' | 'renamed'

export interface HistoryFileChangeItem {
  readonly changeId: string
  readonly relativePath: string
  readonly previousRelativePath?: string
  readonly kind: HistoryFileChangeKind
  readonly linesAdded?: number
  readonly linesRemoved?: number
  readonly isText: boolean
  readonly diffAvailable: boolean
  readonly hasLaterUnconfirmedEdit?: true
  readonly fileActionUnavailable?: true
  readonly outsideProjectFolder: boolean
  readonly systemOpenable?: boolean
  readonly sizeBytes?: number
}

export interface HistoryTurnFileChanges {
  readonly turnId: string
  readonly items: readonly HistoryFileChangeItem[]
  readonly totalCount: number
  readonly complete: boolean
}

export type HistoryTurnStopReason =
  | 'user-stopped'
  | 'network-disconnected'
  | 'tool-exited'
  | 'app-restarted'
  | 'insufficient-balance'
  | 'context-full'

export interface HistoryMessageRecord {
  readonly messageId: string
  readonly turnId: string
  readonly role: 'user' | 'assistant' | 'tool' | 'reasoning' | 'system'
  readonly content: string
  readonly skillIds?: readonly string[]
  readonly attachments?: readonly ChatMessageAttachmentInput[]
  readonly createdAt: string
  readonly status: 'streaming' | 'completed' | 'stopped' | 'failed'
  readonly toolName?: string
  readonly activity?: HistoryActivityRecord
  readonly fileChanges?: HistoryTurnFileChanges
  readonly stopReason?: HistoryTurnStopReason
  readonly hasProgress?: boolean
  readonly failure?: UiDomainError<ChatErrorCode>
}

export const NATIVE_CHAT_HISTORY_PROVIDER_IDS = ['codex', 'claude', 'deepseek'] as const

export type NativeChatHistoryProviderId = (typeof NATIVE_CHAT_HISTORY_PROVIDER_IDS)[number]

export interface NativeChatHistoryReadInput {
  readonly providerId: string
  /** openOrResumeSession 返回的编号。 */
  readonly nativeSessionId: string
  /** 这条对话所在的项目文件夹，必须跟工具自己的记录对得上，对不上按读不到处理。 */
  readonly projectFolder: string
  readonly beforeMessageId?: string
  /** 1 到 200，缺省 50，跟 chat.getConversation 一致。 */
  readonly limit?: number
  readonly signal?: AbortSignal
}

export interface NativeChatHistoryPage {
  /** 从旧到新。 */
  readonly messages: readonly HistoryMessageRecord[]
  readonly hasEarlier: boolean
  readonly nextBeforeMessageId: string | null
  /** 记录里有坏掉、过长或认不出的内容，读回来的不是全部。 */
  readonly incomplete: boolean
  readonly title: string | null
  readonly modelId: string | null
  readonly updatedAt: string | null
}

export interface NativeChatHistoryReader {
  read(input: NativeChatHistoryReadInput): Promise<NativeChatResult<NativeChatHistoryPage>>
}

/** 各家读法交给统一入口的内容：分页、脱敏后的消息都已就绪，只差切页。 */
export interface NativeChatHistoryTranscript {
  readonly messages: readonly HistoryMessageRecord[]
  /** 只读了最近几页时为 true：更早的还在工具那边。 */
  readonly earlierOmitted: boolean
  readonly incomplete: boolean
  readonly title: string | null
  readonly modelId: string | null
  readonly updatedAt: string | null
}

export interface NativeChatHistorySourceInput {
  readonly nativeSessionId: string
  readonly projectFolder: string
  readonly signal?: AbortSignal
  /** 已经读到的消息够不够切出这一页；够了就不必再往前读。 */
  readonly isEnough: (messages: readonly HistoryMessageRecord[]) => boolean
}

export type NativeChatHistorySource = (input: NativeChatHistorySourceInput) => Promise<NativeChatHistoryTranscript>
