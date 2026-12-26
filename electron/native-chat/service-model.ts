import type { NativeChatAttachmentResolver } from './attachments'
import type { NativeChatProviderAdapter } from './types'
import type {
  ChatBillingSourceKind,
  ChatInteractionMode,
  ChatPermissionMode,
  ChatProjectFolderRef,
  ChatTurnStopReason,
} from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'

export type ServiceProviderId = 'dsh' | 'codex' | 'claude'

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
}

export interface IndexedConversation extends ServicePreferences {
  conversationId: string
  nativeSessionId: string | null
  providerId: ServiceProviderId
  billingSourceKind: ChatBillingSourceKind
  title: string
  projectLabel: string | null
  projectFolder: ChatProjectFolderRef
  projectPath: string
  createdAt: string
  activeTurnId: string | null
  lastStopReason: ChatTurnStopReason | null
  lastStopHasProgress: boolean
  receipts: ChatSendReceipt[]
}

export interface NativeChatIndex {
  defaultProviderId: ServiceProviderId | null
  defaults: Partial<Record<ServiceProviderId, ServicePreferences>>
  conversations: IndexedConversation[]
}

export interface NativeChatIndexStore {
  read(lease: UiAccountLease): Promise<NativeChatIndex>
  update<T>(lease: UiAccountLease, change: (draft: NativeChatIndex) => T): Promise<T>
}

export interface NativeChatRuntime {
  adapter: NativeChatProviderAdapter
  beginTurn(input: { requestId: string; modelId: string | null }): Promise<void>
  endTurn(requestId: string): void
  /** Whether anything of this turn has been handed to the site. Never reset. */
  hasForwarded(): boolean
  getSensitiveValues(): readonly string[]
}

export type NativeChatRuntimeFactory = (input: {
  providerId: ServiceProviderId
  lease: UiAccountLease
  conversationId: string | null
  isCurrent: () => boolean
  /** Ask before every single write, also where `ask` would let the tool write inside the project. */
  askBeforeEveryWrite?: boolean
  /** For images that the main process hands over together with this turn. */
  resolveAttachment?: NativeChatAttachmentResolver
}) => NativeChatRuntime
