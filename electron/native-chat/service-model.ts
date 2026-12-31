import type { NativeChatAttachmentResolver } from './attachments'
import type { QuitAnswers } from './service-quit-answer'
import type { NativeChatProviderAdapter, StoredQuotaFailure } from './types'
import type {
  ChatBillingSourceKind,
  ChatInteractionMode,
  ChatPermissionMode,
  ChatProjectFolderRef,
  ChatTurnStopReason,
} from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'

export type ServiceProviderId = 'dsh' | 'codex' | 'claude'

/** A scoped lookup for the original model of one native DeepSeek session. Never sent over IPC. */
export interface DeepSeekResume {
  readonly modelId: string
  readonly deepSeekGroupHash?: string
  /** The only offer at the last lookup, not an explicit choice or a saved payer. */
  readonly requireSingleDeepSeekGroup?: boolean
}

export interface ServicePreferences {
  modelId: string | null
  reasoningEffort: string | null
  permissionMode: ChatPermissionMode | null
  interactionMode: ChatInteractionMode | null
  fastMode: boolean | null
  updatedAt: string
}

// Requests are scoped by account and conversation. Never store the prompt or native response.
export interface ChatSendReceipt {
  requestId: string
  digest: string
  turnId: string
  userMessageId: string
  status: 'pending' | 'accepted' | 'interrupted'
  /** Matches a running or interrupted Codex turn without storing the tool's own ID. */
  nativeTurnDigest?: string
  /** Retired along with the receipt. The original tool error never belongs here. */
  quota?: ChatQuotaReceipt
}

export interface ChatQuotaReceipt {
  failure: StoredQuotaFailure
  /** Codex keeps the turn ID. Other tools renumber turns, so also require the exact dispatch window. */
  match: { turn: string } | { question: string; startedAt: string; endedAt: string }
  hasProgress: boolean
  requestSent: boolean
}

/** Read-only Codex history. The source ID is the salt for the native turn digest, never a lookup or a grant. */
export type ChatInheritedStop = {
  sourceId: string
  turnId: string
  nativeTurnDigest: string
  hasProgress: boolean
  requestSent: boolean
} & ({ failure: StoredQuotaFailure } | { reason: Exclude<ChatTurnStopReason, 'insufficient-balance'> | null })

/** The tool keeps this nowhere, or as words the customer never wrote. `turnId` is the tool's own number. */
export interface ChatSkillTurn {
  turnId: string
  skillIds: string[]
}

export interface IndexedConversation extends ServicePreferences {
  /** Only the payer of the last accepted DeepSeek model, never a credential or an authorization. */
  deepSeekGroupHash?: string
  conversationId: string
  nativeSessionId: string | null
  providerId: ServiceProviderId
  billingSourceKind: ChatBillingSourceKind
  title: string
  /** Where the title comes from. Only a title nobody has chosen may be replaced by one made up from the first message. */
  titleSource: 'default' | 'message' | 'customer'
  pinned: boolean
  /** The last thing said, shortened and without secrets, so that the list needs no history. */
  preview: string | null
  projectLabel: string | null
  projectFolder: ChatProjectFolderRef
  projectPath: string
  /** Tells the original folder from another one put in its place. Older records may have no identity. */
  folderIdentity: string | null
  createdAt: string
  activeTurnId: string | null
  lastStopReason: ChatTurnStopReason | null
  lastStopHasProgress: boolean
  /** Something of the last turn was handed to the site, so it may have been charged. */
  lastStopRequestSent: boolean
  receipts: ChatSendReceipt[]
  /** Independent of send receipts: a copied ending must never answer a replay or reserve a request. */
  inheritedStops?: ChatInheritedStop[]
  /** Short fingerprints of accepted numbers whose receipts are gone, oldest first and run together. */
  retiredRequests: string
  /** The messages that went out with skills, oldest first. */
  skillTurns: ChatSkillTurn[]
  /** SHA-256 digests only, oldest first. Never store file names or contents here. */
  fileChangeProofs?: string[]
}

export interface NativeChatIndex {
  defaultProviderId: ServiceProviderId | null
  defaults: Partial<Record<ServiceProviderId, ServicePreferences>>
  conversations: IndexedConversation[]
}

export interface NativeChatIndexStore {
  /** Only persistent stores have a directory for unfinished answers. */
  readonly quitAnswers?: QuitAnswers
  read(lease: UiAccountLease): Promise<NativeChatIndex>
  update<T>(lease: UiAccountLease, change: (draft: NativeChatIndex) => T): Promise<T>
  /** Only for records that cannot be read: puts them aside under another name. False if they can be read after all. */
  reset(lease: UiAccountLease, beforeReset?: () => Promise<void>): Promise<boolean>
}

export interface NativeChatRuntime {
  adapter: NativeChatProviderAdapter
  beginTurn(input: {
    requestId: string
    modelId: string | null
    deepSeekGroupHash?: string
    /** An older session remembers the model, but not which group paid for it. */
    requireSingleDeepSeekGroup?: boolean
  }): Promise<void | { deepSeekGroupHash: string }>
  endTurn(requestId: string): void
  /** Whether anything of this turn has been handed to the site. Never reset. */
  hasForwarded(): boolean
  /** Size of the last request handed to the site, 0 for none. */
  lastRequestBytes?(): number
  getSensitiveValues(): readonly string[]
}

export type NativeChatRuntimeFactory = (input: {
  providerId: ServiceProviderId
  lease: UiAccountLease
  conversationId: string | null
  deepSeekResume?: DeepSeekResume
  isCurrent: () => boolean
  /** Application context only. Never prepend to the customer's message or put in receipts. */
  workspaceNotice?: string
  /** Application context only, like the notice above. Codex alone forgets an answer that was cut short. */
  unfinishedAnswer?: string
  /** Ask before every single write, also where `ask` would let the tool write inside the project. */
  askBeforeEveryWrite?: boolean
  /** For images that the main process hands over together with this turn. */
  resolveAttachment?: NativeChatAttachmentResolver
}) => NativeChatRuntime
