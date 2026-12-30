import type {
  ChatContextUsage, ChatErrorCode, ChatInteractiveRequest, ChatMessageRecord, ChatPermissionMode,
  ChatPermissionPromptRequest, ChatProviderCatalogSnapshot, ChatProviderOptionsSnapshot, ChatQuestionPromptRequest, ChatTurnStopReason,
} from '../../ui-bridge/core/chat-contract'
import type { UiAccountLease, UiDomainError, UiResult } from '../../ui-bridge/core/common'
import type { NativeChatHoldUntil } from '../service'

/**
 * The entrance for features of the main process that hold conversations of
 * their own: teamwork, group chats, scheduled tasks and remote control. They
 * never start a tool or see a key. Nothing here may be handed to a renderer:
 * `writeTargets` carries full paths.
 *
 * Conversations of scheduled tasks and remote control are ordinary ones and
 * show up in the list on the home page. Teamwork and group chats keep theirs
 * in a separate index and never show up there.
 */
export type HostedChatOrigin = 'remote' | 'automation' | 'teamwork' | 'group'
export type HostedChatProviderId = 'dsh' | 'codex' | 'claude'

/**
 * `ask-every-write` asks before every single write and before every command
 * that could do more than read. It exists because the `ask` of Codex writes
 * inside the project without asking. The other two providers already behave
 * that way under `ask`. With Codex, a command that only reads runs without a
 * question on Linux and macOS, where nothing else gets through; on Windows
 * every command is asked for, also one that only reads. The customer's
 * connectors and hooks are left out for the turn, and no command can be given
 * further input once it runs.
 */
export type HostedChatPermission = 'ask-every-write' | ChatPermissionMode

export type HostedChatError = UiDomainError<ChatErrorCode>
export type HostedChatResult<T> = UiResult<T, ChatErrorCode>

/**
 * The account a task belongs to, on every call. Read it when the task is
 * created or resumed, never right before the call: a lease that no longer is
 * the one signed in is refused, and nothing is sent.
 */
interface Owned {
  readonly lease: UiAccountLease
}

interface OwnedConversation extends Owned {
  readonly conversationId: string
}

export interface HostedChatOpenInput extends Owned {
  readonly providerId: HostedChatProviderId
  /** Full path of an existing folder on this computer. `null` uses the default workspace of the home page. */
  readonly projectPath: string | null
  readonly title?: string
  readonly permission: HostedChatPermission
  readonly modelId?: string
  readonly reasoningEffort?: string | null
}

export interface HostedChatResumeInput extends OwnedConversation {
  /** Must be the folder the conversation was opened with, or `null` for the default workspace. */
  readonly projectPath: string | null
}

/** PNG, JPEG or WebP, told by its content. At most 8 per message and 2 MB each. */
export interface HostedChatImage {
  readonly bytes: Uint8Array
}

export interface HostedChatSendInput extends OwnedConversation {
  /**
   * Letters, digits and hyphens, at most 64. Save it before calling. The same
   * number with the same content never starts a second turn. For the last few
   * the answer is what became of it, for older ones it is `unknown`. The
   * numbers of about 80,000 messages are kept for each account.
   */
  readonly clientRequestId: string
  readonly text: string
  /** For this turn only. It is not written back to the settings of the conversation. */
  readonly permission: HostedChatPermission
  readonly images?: readonly HostedChatImage[]
}

/**
 * `not-sent`: certainly nothing has left. `unknown`: it may have arrived and
 * been charged, so never send it again on your own; let the customer decide.
 */
export type HostedChatSendResult =
  | { readonly outcome: 'accepted'; readonly turnId: string }
  | { readonly outcome: 'not-sent' | 'unknown'; readonly error: HostedChatError }

export interface HostedChatStopResult {
  readonly stoppedTurnId: string | null
  /**
   * Without `true` the tool may still be writing. With it, the tool and what it
   * runs are gone, except on Windows for a program that an allowed command has
   * left behind before it ended. So look at the files again before relying on them.
   */
  readonly toolClosed: boolean
}

export interface HostedChatApprovalInput extends OwnedConversation {
  readonly requestId: string
  readonly decision: 'allow-once' | 'deny'
  /** Told to the AI together with a denial, at most 2000 characters. */
  readonly reason?: string
}

export interface HostedChatAnswerInput extends OwnedConversation {
  readonly requestId: string
  readonly answers: Readonly<Record<string, readonly string[]>>
  readonly freeTextAnswers?: Readonly<Record<string, string>>
  readonly unanswered?: boolean
}

export type HostedChatLatestAnswer =
  /** `turnId` is null when the answer was read from the tool's own record after a restart. */
  | { readonly status: 'found'; readonly text: string; readonly turnId: string | null }
  | { readonly status: 'none' }
  /** The record exists but cannot be read. Do not treat this as an empty answer. */
  | { readonly status: 'unreadable' }

/**
 * Exactly one file that a request wants to write. A request for anything else
 * (commands, deletions, renames) or with details that are cut short or cannot
 * be confirmed has no targets at all, and can only be denied or asked about.
 */
export interface HostedChatWriteTarget {
  readonly absolutePath: string
  readonly change: 'create' | 'modify'
}

/**
 * Every file that a request touches, deletions and renames included. Such a
 * request can still only be denied: this is for naming the files, or for doing
 * the same thing yourself after the customer has agreed.
 */
export type HostedChatFileChange = HostedChatWriteTarget
  | { readonly absolutePath: string; readonly change: 'delete' }
  | { readonly absolutePath: string; readonly change: 'move'; readonly movedTo: string }

interface EventScope {
  readonly origin: HostedChatOrigin
  readonly sessionRevision: number
  readonly conversationId: string
}

interface TurnScope extends EventScope {
  readonly turnId: string
  /** The number given to `send`. Events can arrive before `send` returns. */
  readonly clientRequestId: string
}

interface InterruptedTurn extends TurnScope {
  readonly toolClosed: boolean
  readonly reason: ChatTurnStopReason | null
  readonly hasProgress: boolean
  readonly requestSent?: boolean
  /** Without a receipt, hasProgress may only be preventing an automatic replay. */
  readonly sendUnconfirmed?: true
}

/**
 * A port hears only of the turns that it has sent itself. Every turn that has
 * started ends with exactly one of `completed`, `stopped` and `failed`, once
 * its tool has been closed. `toolClosed: false` means that it could not be
 * proven gone and may still be writing.
 */
export type HostedChatEvent =
  | (TurnScope & { readonly type: 'turn-started' })
  | (TurnScope & { readonly type: 'text' | 'reasoning'; readonly messageId: string; readonly delta: string })
  /** `requestId` while this step waits for the answer to that request. */
  | (TurnScope & { readonly type: 'step'; readonly message: ChatMessageRecord; readonly requestId?: string })
  | (TurnScope & {
      readonly type: 'approval-opened'
      /** `approval.complete === false` means the content is incomplete: only a denial is accepted. */
      readonly request: ChatPermissionPromptRequest
      readonly writeTargets: readonly HostedChatWriteTarget[] | null
      /** `null` if it touches no files, or not all of them are certain. Commands never have any. */
      readonly fileChanges: readonly HostedChatFileChange[] | null
    })
  | (TurnScope & { readonly type: 'question-opened'; readonly request: ChatQuestionPromptRequest })
  | (TurnScope & { readonly type: 'request-closed'; readonly requestId: string; readonly confirmed?: boolean })
  | (TurnScope & { readonly type: 'completed'; readonly toolClosed: boolean; readonly answer: string; readonly contextUsage: ChatContextUsage })
  | (InterruptedTurn & { readonly type: 'stopped' })
  | (InterruptedTurn & { readonly type: 'failed'; readonly error: HostedChatError })
  /** All turns are stopped and earlier leases are refused from here on. */
  | { readonly type: 'account-reset'; readonly origin: HostedChatOrigin; readonly lease: UiAccountLease | null }

export interface HostedChatPort {
  readonly origin: HostedChatOrigin
  listProviders(input: Owned): Promise<HostedChatResult<ChatProviderCatalogSnapshot>>
  getProviderOptions(input: Owned & { readonly providerId: HostedChatProviderId; readonly modelId?: string }): Promise<HostedChatResult<ChatProviderOptionsSnapshot>>
  /**
   * The folder behind an id that the customer has picked on the home page, or
   * the default workspace for `null`. The selection stays usable, but it runs
   * out after half an hour: keep the path, and hand it to `open`. The path must
   * not leave the main process.
   */
  inspectFolder(input: Owned & { readonly folderId: string | null }): Promise<HostedChatResult<{ readonly projectPath: string; readonly displayName: string }>>
  /**
   * An id for a folder that the customer picked earlier and that the main
   * process has kept, so that it can be shown as chosen again. Never pass on a
   * path from the renderer. Fails when the folder is gone.
   */
  grantFolder(input: Owned & { readonly projectPath: string }): Promise<HostedChatResult<{ readonly folderId: string; readonly displayName: string }>>
  /** Starts no tool and sends nothing. */
  open(input: HostedChatOpenInput): Promise<HostedChatResult<{ readonly conversationId: string }>>
  /** Needed once per conversation after the app has been restarted. Sends nothing. */
  resume(input: HostedChatResumeInput): Promise<HostedChatResult<{
    readonly conversationId: string
    /** What the last turn left behind if it did not finish. */
    readonly lastStopReason: ChatTurnStopReason | null
    readonly lastStopHasProgress: boolean
  }>>
  /** Resolves once the tool has taken the message, not when the answer is complete. Never repeats a message itself. */
  send(input: HostedChatSendInput): Promise<HostedChatSendResult>
  /** Resolves when the tool is gone. Also succeeds when nothing was running. */
  stop(input: OwnedConversation): Promise<HostedChatResult<HostedChatStopResult>>
  getPendingRequest(input: OwnedConversation): Promise<HostedChatResult<ChatInteractiveRequest | null>>
  respondApproval(input: HostedChatApprovalInput): Promise<HostedChatResult<{ readonly requestId: string }>>
  respondQuestion(input: HostedChatAnswerInput): Promise<HostedChatResult<{ readonly requestId: string }>>
  /** Of the last turn only: `none` if it has failed or was stopped, even if one before it had an answer. */
  readLatestAnswer(input: OwnedConversation): Promise<HostedChatResult<HostedChatLatestAnswer>>
  /** Stops a running turn and lets go of the conversation. Records stay; `resume` brings it back. */
  close(input: OwnedConversation): Promise<HostedChatResult<HostedChatStopResult>>
  /** Turns of this origin that are still running. */
  getActiveTurnCount(): number
  subscribe(listener: (event: HostedChatEvent) => void): () => void
}

/** Kept by the composition root. Each feature is given only the port of its own origin. */
export interface HostedChats {
  port(origin: HostedChatOrigin): HostedChatPort
  /** Everything that runs, the home page included, for the reminder before quitting or changing the account. */
  getActiveTurnCount(): number
  /**
   * Take no new message from anybody, the home page included, while something is
   * being stopped. A changed account lets go, unless it is held until released.
   */
  holdNewTurns(until?: NativeChatHoldUntil): () => void
  quiesce(): Promise<void>
  /**
   * Pass what `accountSwitched` of the home page's service returned: nobody may
   * hear of the new account before its half is ready as well.
   */
  accountSwitched(homeSwitched: Promise<void>): Promise<void>
  toolsChanged(): void
  dispose(): Promise<void>
}
