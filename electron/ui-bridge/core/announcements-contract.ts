// 不要改这里。这一份抄自 xingmang/core/announcements-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiResult, UiUnsubscribe } from './common'

/** 公告；`recharge`、`invite` 是还没结束的充值、邀请活动，结束以后变回普通公告。 */
export type AnnouncementKind = 'announcement' | 'recharge' | 'invite'

export interface AnnouncementSummary {
  readonly id: string
  readonly kind: AnnouncementKind
  readonly title: string
  /** 正文第一行，列表里用。 */
  readonly preview: string
  /** ISO 时间；老式系统公告没有。 */
  readonly publishedAt: string | null
  /** 活动截止时间。公告里没写明的给 null，不拿估的当承诺。 */
  readonly endsAt: string | null
  /** 是充值、邀请活动，但已经结束。还没结束的、本来就不是活动的不写。 */
  readonly ended?: true
  readonly unread: boolean
  /** 活动选过「不再提醒」。 */
  readonly muted: boolean
}

export interface AnnouncementSection {
  /** 没有小标题的给 null。 */
  readonly title: string | null
  /** 纯文字，换行就是换行。 */
  readonly text: string
}

export interface AnnouncementDetail {
  readonly announcement: AnnouncementSummary
  readonly sections: readonly AnnouncementSection[]
  /** 公告里官网自己的第一张图，已经下好的 `data:` 地址；没有、下不下来给 null。 */
  readonly image: { readonly url: string; readonly title: string } | null
}

export interface AnnouncementsSnapshot {
  /** 还没读到过一次时是 false，这时列表为空不等于没有公告。 */
  readonly loaded: boolean
  /** 新的在前。 */
  readonly items: readonly AnnouncementSummary[]
  readonly unreadCount: number
  /** 该自己弹出来的那一条；同一条只弹一次，`open` 以后就没有了。 */
  readonly popupId: string | null
}

export type AnnouncementErrorCode = 'READ_FAILED' | 'WRITE_FAILED' | 'NOT_FOUND'

export type PromoReminderChoice = 'today' | 'never'

export interface AnnouncementsDomainEvent {
  readonly type: 'changed'
  readonly sessionRevision: number
  readonly snapshot: AnnouncementsSnapshot
}

export interface AnnouncementsDomainService {
  /** 主进程手上现有的，不等网络。 */
  getSnapshot(): Promise<UiResult<AnnouncementsSnapshot, AnnouncementErrorCode>>
  /** 客户点「重新读取」。 */
  refresh(): Promise<UiResult<AnnouncementsSnapshot, AnnouncementErrorCode>>
  /** 打开一条，同时记成已读。弹窗也走这里。 */
  open(input: { readonly id: string }): Promise<UiResult<AnnouncementDetail, AnnouncementErrorCode>>
  markAllRead(): Promise<UiResult<AnnouncementsSnapshot, AnnouncementErrorCode>>
  /** 活动的「今天不再提醒」「不再提醒」。只管系统通知，列表里照样看得到。 */
  setPromoReminder(input: { readonly id: string; readonly choice: PromoReminderChoice }): Promise<UiResult<AnnouncementsSnapshot, AnnouncementErrorCode>>
  subscribe(listener: (event: AnnouncementsDomainEvent) => void): UiUnsubscribe
}
