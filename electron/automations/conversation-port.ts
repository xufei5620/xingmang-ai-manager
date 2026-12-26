import type { UiUnsubscribe } from '../native-chat/types'
import type { AutomationAiOption, AutomationFailureReason, AutomationFolder, UiAccountLease } from './types'

/**
 * 自动任务对着它写，真的那一份由对话服务的主进程内部入口接上。只在主进程里用。
 * 每次调用都带任务所属的账号和登录代次，跟当前登录对不上就拒绝，算确定没发出去：登录已经换了人、
 * 这边还没收到通知的那一瞬间，也不会用别人的账号发。
 * 自动任务的对话跟客户自己开的一样，进首页的对话列表；权限一律「每次都问」。
 */
export interface AutomationConversationPort {
  listAiOptions(lease: UiAccountLease): Promise<readonly AutomationAiOption[]>
  /** 新开对话，不发消息，不产生费用。 */
  open(input: AutomationOpenInput): Promise<AutomationOpenResult>
  /** 同一个 clientRequestId 只会送到 AI 一次。 */
  send(input: AutomationSendInput): Promise<AutomationSendResult>
  /** 返回时已经停下，不会再继续扣费。登录换了人的，对话服务自己已经全部停下，也算停下。 */
  stop(input: AutomationConversationRef): Promise<void>
  /** 拒绝一项批准；已经不在等了返回 false。 */
  decline(input: AutomationConversationRef & { readonly requestId: string }): Promise<boolean>
  subscribe(listener: (event: AutomationConversationEvent) => void): UiUnsubscribe
}

export interface AutomationConversationRef {
  readonly lease: UiAccountLease
  readonly conversationId: string
}

export interface AutomationOpenInput {
  readonly lease: UiAccountLease
  readonly title: string
  readonly providerId: string
  readonly folderId: string | null
}

export type AutomationOpenResult =
  | { readonly ok: true; readonly conversationId: string; readonly folderName: string | null }
  | { readonly ok: false; readonly reason: AutomationFailureReason }

export interface AutomationSendInput extends AutomationConversationRef {
  readonly clientRequestId: string
  readonly text: string
}

export type AutomationSendResult =
  | { readonly outcome: 'accepted' }
  /** 确定没发出去，不会扣费。 */
  | { readonly outcome: 'not-sent'; readonly reason: AutomationFailureReason }
  | { readonly outcome: 'unknown' }

export type AutomationConversationEvent = { readonly conversationId: string } & (
  /** clientRequestId 是 null 时，是客户自己在对话里发的。 */
  | { readonly type: 'turn-started'; readonly clientRequestId: string | null }
  /** 出了字或做了一步。 */
  | { readonly type: 'progress' }
  | { readonly type: 'waiting'; readonly kind: 'answer' | 'confirmation'; readonly requestId: string; readonly canRemember: boolean }
  /** 客户答了或批准了，AI 接着做。 */
  | { readonly type: 'resolved' }
  | { readonly type: 'completed'; readonly text: string; readonly costLabel?: string | null }
  | { readonly type: 'stopped' }
  | { readonly type: 'failed'; readonly reason: AutomationFailureReason }
)

export interface AutomationNotice {
  readonly kind: 'completed' | 'failed' | 'paused' | 'awaiting-answer' | 'awaiting-confirmation'
  readonly title: string
  readonly body: string
  readonly conversationId: string | null
}

export interface AutomationHostPort {
  notify(notice: AutomationNotice): void
  /** 系统的选择框；取消为 null。 */
  chooseFolder(): Promise<AutomationFolder | null>
  /** 编号要在主进程发过的文件夹里找得到，否则为 null。 */
  resolveFolder(folderId: string): Promise<AutomationFolder | null>
  /** 读不到为 null。 */
  readLaunchAtLogin(): Promise<boolean | null>
  writeLaunchAtLogin(enabled: boolean): Promise<void>
}
