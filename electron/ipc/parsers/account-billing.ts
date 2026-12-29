// 充值、订单、邀请额度和订阅支付的入参。
import { isRecord } from '../../input-guards'
import type {
  NewApiAffiliateTransferInput,
  NewApiBillingPreference,
  NewApiSubscriptionPaymentInput,
  NewApiTopupAmountInput,
  NewApiTopupOrdersQuery,
  NewApiTopupPaymentInput,
} from '../../new-api-client'
import { optionalString, requiredString } from './common'

export function parsePositiveSafeInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label}格式错误`)
  }
  return value
}

export function parseAccountTopupAmountInput(value: unknown): NewApiTopupAmountInput {
  if (!isRecord(value)) throw new Error('充值金额信息格式错误')
  return { amount: parsePositiveSafeInteger(value.amount, '充值数量') }
}

export function parseAccountTopupPaymentInput(value: unknown): NewApiTopupPaymentInput {
  if (!isRecord(value)) throw new Error('充值支付信息格式错误')
  if (Object.keys(value).some((key) => key !== 'amount' && key !== 'paymentMethod')) {
    throw new Error('充值支付信息包含未知字段')
  }
  return {
    ...parseAccountTopupAmountInput(value),
    paymentMethod: requiredString(value.paymentMethod, '支付方式', 64),
  }
}

// 经典界面的报价仅用于向客户核对。账号服务和 1.0 桥仍只接受原来的两个下单字段。
export function parseAccountTopupCheckoutInput(value: unknown): { order: NewApiTopupPaymentInput; shownPayable: number | null } {
  if (!isRecord(value)) throw new Error('充值支付信息格式错误')
  const { shownPayable = null, ...order } = value
  if (shownPayable !== null && (typeof shownPayable !== 'number' || !Number.isFinite(shownPayable)
    || shownPayable <= 0 || shownPayable > Number.MAX_SAFE_INTEGER / 100 || Number(shownPayable.toFixed(2)) !== shownPayable)) {
    throw new Error('充值报价格式错误')
  }
  return { order: parseAccountTopupPaymentInput(order), shownPayable }
}

export function parseAccountTopupOrdersQuery(value: unknown): NewApiTopupOrdersQuery {
  if (value === undefined) return {}
  if (!isRecord(value)) throw new Error('订单查询参数格式错误')
  const page = value.page
  if (page !== undefined && (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 || page > 1_000_000)) {
    throw new Error('订单页码格式错误')
  }
  const pageSize = value.pageSize
  if (pageSize !== undefined && (typeof pageSize !== 'number' || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100)) {
    throw new Error('订单分页大小格式错误')
  }
  return {
    page: page as number | undefined,
    pageSize: pageSize as number | undefined,
    keyword: parseTopupOrdersKeyword(value.keyword),
  }
}

// 只有空白的搜索词当没填（F4）：输入法下按一下空格就是全角空格，以前在这里抛「订单搜索词格式错误」，
// 订单列表变成读失败。只是先去空白再判断有没有填，长度照旧按原样算、不放宽。
function parseTopupOrdersKeyword(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length <= 128 && !value.trim()) return undefined
  return optionalString(value, '订单搜索词', 128)
}

// 历史账号的返利是按美元记的（1 个单位 = 1 美元），按比例算出来常带小数，后台又只收和可转返利
// 一分不差的全额，所以这一种放开到「有限正数」，原值照转（余额 F4，yoyo 2026-11-13 亲手同意放宽）。
// 星芒账号的额度是整数单位，照旧只收正整数。
export function parseAccountAffiliateTransferInput(value: unknown, sub2Api = false): NewApiAffiliateTransferInput {
  if (!isRecord(value)) throw new Error('邀请额度转余额信息格式错误')
  if (!sub2Api) return { quota: parsePositiveSafeInteger(value.quota, '邀请额度') }
  const quota = value.quota
  if (typeof quota !== 'number' || !Number.isFinite(quota) || quota <= 0) throw new Error('邀请额度格式错误')
  return { quota }
}

const accountBillingPreferences = new Set<NewApiBillingPreference>([
  'subscription_first',
  'wallet_first',
  'subscription_only',
  'wallet_only',
])

export function parseAccountBillingPreference(value: unknown): NewApiBillingPreference {
  if (typeof value !== 'string' || !accountBillingPreferences.has(value as NewApiBillingPreference)) {
    throw new Error('订阅扣费顺序格式错误')
  }
  return value as NewApiBillingPreference
}

export function parseAccountSubscriptionPaymentInput(value: unknown): NewApiSubscriptionPaymentInput {
  if (!isRecord(value)) throw new Error('订阅支付信息格式错误')
  if (Object.keys(value).some((key) => !['planId', 'provider', 'paymentMethod'].includes(key))) {
    throw new Error('订阅支付信息包含未知字段')
  }
  const provider = value.provider
  if (provider !== 'epay' && provider !== 'stripe' && provider !== 'creem' && provider !== 'waffo-pancake') {
    throw new Error('订阅支付渠道格式错误')
  }
  const paymentMethod = optionalString(value.paymentMethod, '订阅支付方式', 64)
  if (provider === 'epay' && !paymentMethod) throw new Error('订阅支付方式不能为空')
  if (provider !== 'epay' && paymentMethod !== undefined) throw new Error('当前订阅支付渠道不接受支付方式参数')
  return { planId: parsePositiveSafeInteger(value.planId, '订阅方案 ID'), provider, paymentMethod }
}
