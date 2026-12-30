// 不要改这里。这一份抄自 xingmang/core/messages-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiResult, UiUnsubscribe } from './common'

/** 消息从哪一块来。只有真接上的才会出现。 */
export type MessageSource = 'automations' | 'bots' | 'teamwork' | 'groupChat' | 'chat' | 'mail' | 'announcements' | 'diagnostics' | 'settings'

/** waiting 是等客户回答、确认的；处理完就从列表里消失。 */
export type MessageCenterCategory = 'waiting' | 'task' | 'announcement'

/** 点开以后去哪里。 */
export type MessageTarget =
  /** 提示本身已经写明操作位置，点击只标已读。 */
  | { readonly kind: 'notice' }
  | { readonly kind: 'conversation'; readonly conversationId: string }
  | { readonly kind: 'teamwork'; readonly conversationId: string }
  | { readonly kind: 'group-chat'; readonly groupId: string }
  | { readonly kind: 'page'; readonly page: 'automations' | 'bots' | 'agents' }
  | { readonly kind: 'page'; readonly page: 'mail'; readonly reminderId?: string }
  | { readonly kind: 'announcement'; readonly announcementId: string }
  /** 帮助里的「检测修复」。 */
  | { readonly kind: 'diagnosis' }
  /** 设置里的哪一页。 */
  | { readonly kind: 'settings'; readonly section: 'privacy' | 'network' }

export interface MessageCenterItem {
  readonly id: string
  readonly source: MessageSource
  readonly category: MessageCenterCategory
  readonly title: string
  readonly detail: string
  /** ISO 时间。 */
  readonly at: string
  readonly unread: boolean
  readonly target: MessageTarget
}

export interface MessageCenterSnapshot {
  /** 现在有来源的几类，没有来源的不给客户看。 */
  readonly categories: readonly MessageCenterCategory[]
  /** 新的在前。 */
  readonly items: readonly MessageCenterItem[]
  readonly unreadCount: number
}

export type MessageCenterErrorCode = 'READ_FAILED' | 'WRITE_FAILED'

export type MessageCenterEvent =
  | {
      readonly type: 'changed'
      readonly sessionRevision: number
      readonly snapshot: MessageCenterSnapshot
    }
  /** 客户点了桌面通知。要看哪一条用 `takeRequested` 取。 */
  | { readonly type: 'open-requested'; readonly sessionRevision: number }

type Reply = Promise<UiResult<MessageCenterSnapshot, MessageCenterErrorCode>>

/** 消息都从各块现有的记录里来，这里只另外记哪几条读过，不存标题和内容。 */
export interface MessagesDomainService {
  /** 有哪一块上次没读到，这时顺便再读一次。 */
  getSnapshot(): Reply
  /** 已经处理完、不在列表里的，当作读过。 */
  markRead(input: { readonly id: string }): Reply
  markAllRead(): Reply
  /** 客户点桌面通知要看的那一条，取走就没了，已经记成读过。界面收起来重新加载过的，加载好再取也还在。 */
  takeRequested(): Promise<UiResult<{ readonly target: MessageTarget | null }, MessageCenterErrorCode>>
  subscribe(listener: (event: MessageCenterEvent) => void): UiUnsubscribe
}
