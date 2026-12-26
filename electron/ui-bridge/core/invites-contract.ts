// 不要改这里。这一份抄自 xingmang/core/invites-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiResult, UiUnsubscribe } from './common'

/** 二维码一格一格的样子，从左到右、从上到下，'1' 是深色。由主程序按邀请链接算好。 */
export interface InviteQrModules {
  readonly size: number
  readonly modules: string
}

export interface InviteFriendRecord {
  readonly id: string
  /** 已经打过码的邮箱或用户名。 */
  readonly account: string
  /** 注册时间（ISO），后台没给就是 null。 */
  readonly joinedAt: string | null
  readonly earned: number
}

export interface InvitesSummary {
  readonly accountName: string
  /** 账号余额，金额单位跟左侧栏一样；没读到是 null。 */
  readonly balance: number | null
  readonly code: string | null
  readonly qr: InviteQrModules | null
  /** 后台没给比例就是 null，界面不猜。 */
  readonly rebatePercent: number | null
  readonly invitedCount: number
  /** 人数比上次来看时多了。第一次来看不算。 */
  readonly joinedSinceLastVisit: boolean
  readonly availableReward: number
  readonly totalReward: number
  /** 有的账号后台不给邀请记录，那时是 null。 */
  readonly records: readonly InviteFriendRecord[] | null
  /** 只能一次全部转入。 */
  readonly transferAllOnly: boolean
}

/** 全部转入单独说：主程序按后台给的原数发，不拿显示出来的两位小数当金额。 */
export type InviteTransferInput =
  | { readonly kind: 'all' }
  | { readonly kind: 'amount'; readonly amount: number }

/** PNG 图片的原始字节，界面画好了交过来。 */
export interface InviteImageInput {
  readonly png: Uint8Array
}

export type InvitesErrorCode =
  | 'READ_FAILED'
  | 'NO_INVITE_CODE'
  | 'COPY_FAILED'
  | 'SAVE_FAILED'
  /** 后台明确说没转，可以改了再试。 */
  | 'TRANSFER_REJECTED'
  /** 说不准转没转成。不要自动再发，先重新读取再说。 */
  | 'TRANSFER_UNCERTAIN'

export interface InvitesDomainEvent {
  /** 返利数字可能变了，界面重新读一次。 */
  readonly type: 'summary-changed'
  readonly sessionRevision: number
}

export interface InvitesDomainService {
  getSummary(): Promise<UiResult<InvitesSummary, InvitesErrorCode>>
  /** 一次点击只发一次请求。 */
  transferReward(input: InviteTransferInput): Promise<UiResult<{ readonly transferred: true }, InvitesErrorCode>>
  copyCode(): Promise<UiResult<{ readonly copied: true }, InvitesErrorCode>>
  copyLink(): Promise<UiResult<{ readonly copied: true }, InvitesErrorCode>>
  copyImage(input: InviteImageInput): Promise<UiResult<{ readonly copied: true }, InvitesErrorCode>>
  /** saved 为 false 表示客户自己取消了。 */
  saveImage(input: InviteImageInput): Promise<UiResult<{ readonly saved: boolean }, InvitesErrorCode>>
  subscribe(listener: (event: InvitesDomainEvent) => void): UiUnsubscribe
}
