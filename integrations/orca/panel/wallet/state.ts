import type {
  AccountBalance,
  AccountSessionState,
  AccountTopupAmountQuote,
  AccountTopupInfo,
  AccountTopupOrdersPage,
  AccountUsageQuery,
  AccountUsageRecord,
  XingmangApi,
} from '../../../../electron/ipc-contract'
import { usageDateRange } from '../../../../electron/usage-date-range'
import { accountScope, accountSiteId, accountSupports } from '../../../../src/renderer-v2/account-context'
import { localSpendDays } from '../../../../src/renderer-v2/features/account/account-center'
import { paymentMethodLabel } from '../../../../src/renderer-v2/features/account/payment-method-label'
import { describeTopupTier, formatAmount, isQuotableAmount } from '../../../../src/renderer-v2/features/account/topup-tier'
import { usageMoney } from '../../../../src/renderer-v2/features/account/usage-detail-view'

export type WalletApi = Pick<XingmangApi,
  | 'getAccountSession'
  | 'getAccountBalance'
  | 'getAccountUsage'
  | 'getAccountTopupInfo'
  | 'quoteAccountTopupAmount'
  | 'createAccountTopupPayment'
  | 'getAccountTopupOrders'
> & Partial<Pick<XingmangApi, 'onAccountPaymentWindowTerminal'>>
export type WalletOrder = AccountTopupOrdersPage['orders'][number]
export type WalletMethod = AccountTopupInfo['paymentMethods'][number]
export type UsageDays = 1 | 7 | 30
export const pageSize = 10

export function buildUsageQuery(session: AccountSessionState, days: UsageDays, page: number, now = new Date()): AccountUsageQuery {
  const start = localSpendDays(now, days)[0].start
  if (accountSiteId(session) === 'solov-api') {
    const { endDate: startDate, timezone } = usageDateRange({}, new Date(start))
    return { ...usageDateRange({ startDate, timezone }, now), page, pageSize }
  }
  return { startTimestamp: Math.floor(start / 1000), endTimestamp: Math.floor(now.getTime() / 1000), page, pageSize }
}

// business-common 同时加载原版全局样式，Orca 只共享不带样式的格式化模块。
export function walletDollars(value: number | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  const amount = Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return `${value < 0 && amount !== '0.00' ? '-' : ''}$${amount}`
}

export function quotaCost(quota: number | undefined, balance?: AccountBalance): string {
  if (typeof quota !== 'number' || !Number.isFinite(quota) || !balance || !Number.isFinite(balance.quotaPerUnit) || balance.quotaPerUnit <= 0) return '—'
  const amount = quota / balance.quotaPerUnit
  return amount !== 0 && Math.abs(amount) < 0.01 ? usageMoney(amount) : walletDollars(amount)
}

export function usageRow(record: Pick<AccountUsageRecord, 'type' | 'quota'>, balance?: AccountBalance) {
  const labels: Record<number, string> = { 1: '充值', 2: '成功', 3: '管理', 4: '系统', 5: '失败', 6: '退款', 7: '登录' }
  const charged = record.type === 2 || (record.type === 5 && record.quota > 0)
  return {
    status: record.type === 5 && !charged ? '失败，未扣费' : labels[record.type] ?? '未知',
    cost: charged ? quotaCost(record.quota, balance) : '—',
  }
}

export function orderTitle(order: WalletOrder, historical: boolean): string {
  // 订阅付款回调也会写进星芒充值表，amount 为 0。历史订单的档位是当时的人民币金额。
  if (!historical && /^(SUBUSR|sub_ref_|WAFFO_PANCAKE_SUB-)/.test(order.tradeNo.trim())) return '开通订阅'
  return `充值 ${historical ? '¥' : '$'}${formatAmount(order.amount)}`
}

export function orderMoney(order: WalletOrder): string {
  if (!Number.isFinite(order.money) || order.money <= 0) return '—'
  const channel = (order.paymentProvider || order.paymentMethod).trim()
  const yuan = /^(epay|alipay|wxpay|wechat|wechatpay|qqpay)$/i.test(channel)
  return `${yuan ? '¥' : ''}${order.money.toFixed(2)}`
}

export function topupMethods(info: AccountTopupInfo): WalletMethod[] {
  if (!info.onlineTopupEnabled || !info.paymentComplianceConfirmed) return []
  // 订阅专用渠道不能拿余额充值的试算结果下单。隐藏的渠道已经由主进程过滤。
  return info.paymentMethods.filter((method) => method.provider === 'epay' && method.type.trim() && method.type.length <= 64)
}

export function topupMinimum(info: AccountTopupInfo, method: WalletMethod): number {
  return Math.max(1, Math.ceil(info.minTopup), Math.ceil(method.minTopup))
}

export function topupValue(text: string, minimum: number): number | null {
  const value = Number(text)
  return /^\d+$/.test(text) && isQuotableAmount(value, minimum) ? value : null
}

export function sameWallet(session: AccountSessionState, scope: string): boolean {
  return Boolean(session.authenticated && session.account && accountScope(session) === scope && accountSupports(session, 'supportsBilling'))
}

export interface WalletQuote {
  amount: number
  paymentMethod: string
  methodLabel: string
  payableAmount: number
  credited: string
  paid: string
  bonus: string | null
  multiplier?: number
  discount?: number
  termsVersion: string | null
}

export function buildWalletQuote(info: AccountTopupInfo, quote: AccountTopupAmountQuote, amount: number, paymentMethod: string): WalletQuote | null {
  const method = topupMethods(info).find((entry) => entry.type === paymentMethod)
  if (!method || !isQuotableAmount(amount, topupMinimum(info, method))) return null
  if (quote.amount !== amount || !Number.isFinite(quote.payableAmount) || quote.payableAmount < 0.01) return null
  const multiplier = info.creditMultiplier
  if (multiplier !== undefined && (!Number.isFinite(multiplier) || multiplier <= 0)) return null
  const tier = describeTopupTier({ amount, quote: quote.payableAmount, discounts: info.discounts, provider: method.provider, creditMultiplier: multiplier })
  if (!tier.paid) return null
  return {
    amount, paymentMethod, methodLabel: paymentMethodLabel(method), payableAmount: quote.payableAmount,
    credited: tier.credited, paid: tier.paid, bonus: tier.bonus, multiplier,
    discount: info.discounts[String(amount)], termsVersion: info.paymentComplianceTermsVersion,
  }
}
