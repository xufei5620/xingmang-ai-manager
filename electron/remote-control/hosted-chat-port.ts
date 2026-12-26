import type { UiAccountLease, UiDomainError, UiResult } from '../ui-bridge/core/common'

// 对话服务的内部入口还没合进来，这里先照它的接口抄一份最小的，只有类型。
// 合进来以后删掉这个文件，改成 import '../native-chat/internal/types'；这里没有多写它没有的东西。

export type HostedChatProviderId = 'dsh' | 'codex' | 'claude'
export type HostedChatPermission = 'ask-every-write'
export type HostedChatError = UiDomainError<string>
export type HostedChatResult<T> = UiResult<T, string>

interface Owned {
  readonly lease: UiAccountLease
}

interface OwnedConversation extends Owned {
  readonly conversationId: string
}

export interface HostedChatOpenInput extends Owned {
  readonly providerId: HostedChatProviderId
  readonly projectPath: string | null
  readonly title?: string
  readonly permission: HostedChatPermission
}

export interface HostedChatImage {
  readonly bytes: Uint8Array
}

export interface HostedChatSendInput extends OwnedConversation {
  readonly clientRequestId: string
  readonly text: string
  readonly permission: HostedChatPermission
  readonly images?: readonly HostedChatImage[]
}

export type HostedChatSendResult =
  | { readonly outcome: 'accepted'; readonly turnId: string }
  | { readonly outcome: 'not-sent' | 'unknown'; readonly error: HostedChatError }

export interface HostedChatStopResult {
  readonly stoppedTurnId: string | null
  readonly toolClosed: boolean
}

export type HostedChatLatestAnswer =
  | { readonly status: 'found'; readonly text: string; readonly turnId: string | null }
  | { readonly status: 'none' | 'unreadable' }

export interface HostedApprovalFile {
  readonly displayName: string
  readonly outsideProjectFolder: boolean
}

export interface HostedApprovalDetails {
  readonly kind:
    | 'command' | 'edit-file' | 'delete-file' | 'ambiguous-delete' | 'network' | 'external-folder' | 'connector' | 'other'
  readonly aiPurpose?: string
  readonly command?: string
  readonly files: readonly HostedApprovalFile[]
  readonly folderName?: string
  readonly networkHost?: string
  readonly trashDisposition: 'trash' | 'permanent' | 'unknown'
  readonly showCommandReasons: ReadonlyArray<{ readonly code: string; readonly commandCount?: number }>
  readonly complete: boolean
}

export interface HostedApprovalRequest {
  readonly requestId: string
  readonly approval: HostedApprovalDetails
}

export interface HostedQuestion {
  readonly id: string
  readonly question: string
  readonly multiSelect: boolean
  readonly options: ReadonlyArray<{ readonly label: string; readonly description?: string }>
  readonly allowFreeText?: boolean
  readonly secretInput?: boolean
}

export interface HostedQuestionRequest {
  readonly requestId: string
  readonly questions: readonly HostedQuestion[]
}

export interface HostedChatWriteTarget {
  readonly absolutePath: string
  readonly change: 'create' | 'modify'
}

export type HostedStopReason =
  | 'user-stopped' | 'network-disconnected' | 'tool-exited' | 'app-restarted' | 'insufficient-balance' | 'context-full'

interface TurnScope {
  readonly conversationId: string
  readonly turnId: string
  /** `send` 时给的编号。事件可能比 `send` 的回应先到。 */
  readonly clientRequestId: string
}

export type HostedChatEvent =
  | (TurnScope & { readonly type: 'turn-started' | 'text' | 'reasoning' | 'step' })
  | (TurnScope & {
      readonly type: 'approval-opened'
      readonly request: HostedApprovalRequest
      readonly writeTargets: readonly HostedChatWriteTarget[] | null
    })
  | (TurnScope & { readonly type: 'question-opened'; readonly request: HostedQuestionRequest })
  | (TurnScope & { readonly type: 'request-closed'; readonly requestId: string })
  | (TurnScope & { readonly type: 'completed'; readonly toolClosed: boolean; readonly answer: string })
  | (TurnScope & { readonly type: 'stopped'; readonly toolClosed: boolean; readonly reason: HostedStopReason | null; readonly hasProgress: boolean })
  | (TurnScope & { readonly type: 'failed'; readonly toolClosed: boolean; readonly error: HostedChatError; readonly reason: HostedStopReason | null; readonly hasProgress: boolean })
  | { readonly type: 'account-reset'; readonly lease: UiAccountLease | null }

export interface HostedProviderEntry {
  readonly id: string
  readonly displayName: string
  readonly availability: string
  readonly unavailableReason?: string
}

export interface HostedChatPort {
  listProviders(input: Owned): Promise<HostedChatResult<{ readonly providers: readonly HostedProviderEntry[] }>>
  open(input: HostedChatOpenInput): Promise<HostedChatResult<{ readonly conversationId: string }>>
  resume(input: OwnedConversation & { readonly projectPath: string | null }): Promise<HostedChatResult<{ readonly conversationId: string }>>
  send(input: HostedChatSendInput): Promise<HostedChatSendResult>
  stop(input: OwnedConversation): Promise<HostedChatResult<HostedChatStopResult>>
  respondApproval(input: OwnedConversation & {
    readonly requestId: string
    readonly decision: 'allow-once' | 'deny'
    readonly reason?: string
  }): Promise<HostedChatResult<{ readonly requestId: string }>>
  respondQuestion(input: OwnedConversation & {
    readonly requestId: string
    readonly answers: Readonly<Record<string, readonly string[]>>
    readonly freeTextAnswers?: Readonly<Record<string, string>>
  }): Promise<HostedChatResult<{ readonly requestId: string }>>
  readLatestAnswer(input: OwnedConversation): Promise<HostedChatResult<HostedChatLatestAnswer>>
  subscribe(listener: (event: HostedChatEvent) => void): () => void
}
