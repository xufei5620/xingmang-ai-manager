// 不要改这里。这一份抄自 xingmang/core/payment-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { BillingErrorCode } from './billing-contract'
import type { UiResult, UiUnsubscribe } from './common'

/**
 * waiting：付款窗口开着。
 * confirming：窗口关了，或者软件重启过，主进程正在查这一单。
 * crediting：服务器说钱已经收到，正在入账。不能再付一次。
 * unconfirmed：查了一段时间服务器还没说结果，客户可以自己再查。
 * review：服务器入账没成，或者分不清钱收没收到，要客服核对。不能说没扣款，也不能让客户重新付。
 * 只有服务器明确说了，才会是 success、failed、expired。
 */
export type PaymentStage = 'waiting' | 'confirming' | 'crediting' | 'unconfirmed' | 'review' | 'success' | 'failed' | 'expired'

export interface PaymentPrice {
  readonly amount: number
  readonly currency: string
}

export interface PaymentSnapshot {
  /** 订单号。用余额买套餐没收到结果的那一次没有订单号，这里是内部编号（methodType 是 balance），不要给客户看。 */
  readonly tradeNo: string
  readonly kind: 'topup' | 'subscription'
  readonly stage: PaymentStage
  /** 看到的这一次状态。即使同一单又变回同名状态，旧确认也不再生效。 */
  readonly statusRevision: number
  /** 已建单，等客户核对后才开付款页。报价为空表示需要先看上一单的新结果。 */
  readonly confirmation?: { readonly quoted: PaymentPrice | null }
  /** 付款方式的编号，跟充值信息里的 type 是同一个；没有的话写渠道名。 */
  readonly methodType: string
  readonly methodName: string
  /** 这一单要付多少，以服务器下单时给的为准。没给就是 null，不猜。 */
  readonly payable: PaymentPrice | null
  /** 充值时选的数。 */
  readonly topupAmount: number | null
  /** 按服务器规则算出的到账数，单位是余额的原始美元数。 */
  readonly creditedUsd: number | null
  /** 到账数里有多少是送的，按下单那一刻的规则算，跟到账数同一个单位。没有赠送、说不准、旧记录里没记的，都不写。 */
  readonly bonusUsd?: number
  readonly planId: number | null
  readonly planTitle: string | null
  readonly createdAt: string
  /** 服务器说的付款期限，没说就是 null。 */
  readonly expiresAt: string | null
  /** 能不能回到这一单原来的付款页。软件重启过就不能了。 */
  readonly canReopen: boolean
  /** 同一账号暂不支付、还可找回原报价的其他订单号。只能先核对，不能凭此开窗。 */
  readonly otherConfirmableTradeNos?: readonly string[]
  /** 客户看过、自己关掉的。重启以后不再弹出来。后来发现钱可能已经收到，会变回 false。 */
  readonly acknowledged: boolean
}

export type PaymentDomainEvent =
  /** payment 是 null 说明换了账号，界面要收起上一个账号的付款。 */
  { readonly type: 'payment-changed'; readonly sessionRevision: number; readonly payment: PaymentSnapshot | null }

/** 本机原件已保留，核对订单后只确认这一次损坏，不替任何订单确认收款或发起支付。 */
export interface PaymentHistoryReview {
  readonly historyReview: string
}

/** 跟着一笔付款走到底。下单仍在充值和订阅的接口里，这里只查和重新打开，永远不会另下一单。 */
export interface PaymentDomainService {
  /** 当前账号最近一笔还没看完结果的付款。软件重启后第一次读，会接着查上次没有结果的那一单。 */
  getCurrent(): Promise<UiResult<PaymentSnapshot | null, BillingErrorCode> & { readonly error?: Partial<PaymentHistoryReview> }>
  /** 立刻去服务器查一次。 */
  check(input: { readonly tradeNo: string }): Promise<UiResult<PaymentSnapshot, BillingErrorCode>>
  /** 先查一次，确实没付才回到同一单的付款页。只有看过差异、点了确认才传 confirm。 */
  reopen(input: { readonly tradeNo: string; readonly confirm?: true }): Promise<UiResult<PaymentSnapshot, BillingErrorCode>>
  /**
   * 客户看过这一单了。有结果的就此收起；还没结果的仍在后台查，同时允许客户另下一单。
   * 没调用之前，上一单没有结果就不能再下单。钱可能已经收到的（crediting、review），关掉弹窗不要调，
   * 客户明确说要再付一次才调。
   */
  acknowledge(input: Pick<PaymentSnapshot, 'tradeNo' | 'stage' | 'statusRevision'> | PaymentHistoryReview): Promise<UiResult<{ readonly acknowledged: true }, BillingErrorCode>>
  subscribe(listener: (event: PaymentDomainEvent) => void): UiUnsubscribe
}
