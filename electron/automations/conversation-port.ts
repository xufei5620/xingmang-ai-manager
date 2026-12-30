import type { RealmAccountOwner } from '../realm-account'
import type { UiAccountLease, UiUnsubscribe } from '../ui-bridge/core/common'
import type { AutomationAiOption, AutomationFailureReason, AutomationFolder, AutomationPendingChange } from '../ui-bridge/core/automation-contract'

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
  /** 把以前的对话接上，不发消息，不产生费用。重新打开软件、重新登录以后，要先接上才能发；已经接着的马上返回。 */
  reconnect(input: AutomationReconnectInput): Promise<AutomationReconnectResult>
  /** 同一个 clientRequestId 只会送到 AI 一次。叫它的时候就交出去了，要等的都放在 reconnect 里。 */
  send(input: AutomationSendInput): Promise<AutomationSendResult>
  /** 退出要核实工具已关闭。换人、过期时旧登录可能被拒，仍须等这一轮的回执。 */
  stop(input: AutomationConversationRef & { readonly forQuit?: boolean }): Promise<void | 'unconfirmed'>
  /** 打开软件以后客户自己在这条对话里得到的完整回答；没有为 null。那是客户发的，事件里不报。 */
  readNewAnswer(input: AutomationConversationRef): Promise<string | null>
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

export interface AutomationReconnectInput extends AutomationConversationRef {
  /** 开对话时用的那个：重新打开软件以后，要拿它把对话接回来。 */
  readonly folderId: string | null
}

export type AutomationReconnectResult =
  | { readonly ok: true }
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

/** 停下来的那一刻是什么样。 */
interface AutomationTurnEnd {
  readonly clientRequestId?: string
  /** 出过字、做过事。客户再点时是接着做，不从头来。 */
  readonly hasProgress?: boolean
  /** 工具接单不等于请求已经转发。缺少回执时不能当作没有发出。 */
  readonly requestSent?: boolean
  /** 没能确认工具已经关掉：可能还在写文件、还在扣费。 */
  readonly stillOpen?: boolean
}

export type AutomationConversationEvent = { readonly conversationId: string } & (
  /** clientRequestId 是 null 时，是客户自己在对话里发的。 */
  | { readonly type: 'turn-started'; readonly clientRequestId: string | null }
  /** 出了字或做了一步。 */
  | { readonly type: 'progress' }
  /** 要回答的里面有保密的，canRemember 是 false。 */
  | {
      readonly type: 'waiting'
      readonly kind: 'answer' | 'confirmation'
      readonly requestId: string
      readonly canRemember: boolean
      readonly change?: AutomationPendingChange | null
      readonly declineOnly?: boolean
    }
  /** 问题或批准框已收起。退出时也会收到，不能据此恢复下一次计划。 */
  | { readonly type: 'resolved'; readonly requestId: string }
  | { readonly type: 'completed'; readonly clientRequestId?: string; readonly text: string; readonly costLabel?: string | null; readonly stillOpen?: boolean }
  | ({ readonly type: 'stopped' } & AutomationTurnEnd)
  | ({ readonly type: 'failed'; readonly reason: AutomationFailureReason } & AutomationTurnEnd)
)

export interface AutomationNotice {
  /** 同一件事只提醒一次。 */
  readonly key: string
  readonly kind: 'completed' | 'failed' | 'paused' | 'awaiting-answer' | 'awaiting-confirmation'
  readonly title: string
  readonly body: string
  readonly conversationId: string | null
}

export interface AutomationHostPort {
  notify(notice: AutomationNotice): void
  /** 系统的选择框；取消为 null。 */
  chooseFolder(lease: UiAccountLease): Promise<AutomationFolder | null>
  /** 编号要是这个账号选过的，否则为 null。 */
  resolveFolder(lease: UiAccountLease, folderId: string): Promise<AutomationFolder | null>
  /** 只核对这次登录保存的授权编号，不查磁盘里的文件夹，也不把路径交给页面。 */
  readFolderIds?(lease: UiAccountLease): Promise<ReadonlySet<string>>
  /** 读不到为 null。 */
  readLaunchAtLogin(): Promise<boolean | null>
  writeLaunchAtLogin(enabled: boolean): Promise<void>
}

export function ownerOfLease({ siteId, userId }: UiAccountLease): RealmAccountOwner {
  return { realmId: siteId === 'xm' ? 'xm-account' : 'api-account', userId: String(userId) }
}
