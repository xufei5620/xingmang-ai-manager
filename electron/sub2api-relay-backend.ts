import { KeyQuotaReadError, type RelayBackendCapabilities, type RelayBackendClient } from './relay-backend'
import { sub2ApiPayable } from './sub2api-billing-check'
import { withPaymentSubmitCheck } from './payment-submit-check'
import type {
  NewApiAccountKeyCreateInput, NewApiAccountProfile, NewApiAccountProfileDetail,
  NewApiCliKeyResult, NewApiProvisionCliKeyInput,
  NewApiTopupInfo, NewApiTopupOrdersPage, NewApiTopupOrder,
  NewApiSubscriptionPlan, NewApiSubscriptionSelf, NewApiSubscription, NewApiSubscriptionCheckout,
  NewApiAccountUsagePage, NewApiAccountUsageRecord, NewApiAccountDashboardData,
  NewApiAccountUsageQuery, NewApiAffiliateTransferInput, SubscriptionQuotaPeriod,
} from './new-api-client'
import { usageDateRange } from './usage-date-range'
import { parseUsageBillingSource } from './usage-pricing-parser'
import { sub2ApiManagedCliKeyProfiles } from './catalog'
import { managedKeyQuotaExhaustedMessage, resolveHistoricalKeyTotal, sub2ApiManagedKeyStoppedMessage } from './account-key-quota'
import { summarizeKeySecret } from './key-secret-summary'
import { sub2ApiAnnouncementNotice } from './sub2api-announcements'
import { isRealmRecord, parseRealmSavedAccount, RealmAccountError, type RealmSavedAccount } from './realm-account'
import {
  createSub2ApiAccountClient, createSub2ApiSessionExecutor,
  Sub2ApiIdentityError,
  type Sub2ApiAccountClientOptions, type Sub2ApiGroupSummary, type Sub2ApiKeySummary,
  type Sub2ApiProfile, type Sub2ApiSessionExecutor,
} from './sub2api-account-client'

export interface Sub2ApiRelayBackendOptions extends Sub2ApiAccountClientOptions {
  /** Main process only. Persist these credentials encrypted; never expose through IPC. */
  onSessionChange?: (saved: RealmSavedAccount | null) => void
  /** Persist a restored candidate's rotated credential without activating it. */
  onCredentialRotation?: (saved: RealmSavedAccount) => void | Promise<void>
}

export interface Sub2ApiRelayBackend {
  readonly client: RelayBackendClient
  restore(saved: RealmSavedAccount): Promise<boolean>
  getSavedAccount(): RealmSavedAccount | null
}

export const sub2ApiRelayCapabilities: Readonly<RelayBackendCapabilities> = Object.freeze({
  supportsRegistration: false, supportsPasswordReset: false,
  supportsKeyManagement: true, supportsUsage: true, supportsBilling: true,
  supportsSubscriptions: true, supportsProfileUpdate: true,
  supportsSubscriptionPreference: false, supportsSubscriptionPayment: true, supportsSubscriptionBalancePurchase: false,
  supportsDashboard: true, supportsDashboardTrends: false, supportsTasks: false,
  supportsSessionManagement: false, supportsAutoKeyProvision: true, supportsAccountSession: true,
})

interface Session {
  saved: RealmSavedAccount
  account: NewApiAccountProfile
  executor: Sub2ApiSessionExecutor
  noticeSnapshot: { id: string; ids: Set<string>; unreadIds: Set<string>; revision: number } | null
  noticeRequest: number
}
interface Scope { entry: Session; revision: number }

function accountProfile(profile: Sub2ApiProfile): NewApiAccountProfile {
  // Shared DTO names are legacy. Sub2API amounts are native USD throughout;
  // quotaPerUnit=1 in status/balance ensures no new-api 500000 conversion.
  return { userId: Number(profile.userId), username: profile.username, group: null,
    role: profile.role === 'admin' ? 100 : profile.role === 'user' ? 1 : null,
    quota: profile.balance, usedQuota: null }
}

function detailProfile(profile: Sub2ApiProfile): NewApiAccountProfileDetail {
  // Usage/referral counters are unavailable in this adapter; their UI blocks
  // are disabled by capabilities and must not present these placeholders.
  return { userId: Number(profile.userId), username: profile.username, displayName: profile.username,
    email: profile.email, group: null, quota: profile.balance, usedQuota: 0, requestCount: 0,
    affCode: null, affCount: 0, affQuota: 0, affHistoryQuota: 0, affRebateRatePercent: 0, invitees: [] }
}

async function unsupported(): Promise<never> { throw new RealmAccountError('UNSUPPORTED') }
function positiveId(value: number): string {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RealmAccountError('INVALID')
  return String(value)
}
function keyName(value: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 100 || /[\u0000-\u001f\u007f]/.test(value)) throw new RealmAccountError('INVALID')
  return value.trim()
}

function record(value: unknown): Record<string, any> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {} }
function num(value: unknown, fallback = 0): number { return typeof value === 'number' && Number.isFinite(value) ? value : fallback }
function amount(value: unknown): number | null { return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null }
function requiredAmount(value: unknown): number { const parsed = amount(value); if (parsed === null) throw new RealmAccountError('PROTOCOL'); return parsed }
function str(value: unknown, fallback = ''): string { return typeof value === 'string' ? value : fallback }
function maskedEmail(value: unknown): string { const email = str(value); const at = email.indexOf('@'); if (at <= 1) return email ? '***' : ''; const local = email.slice(0, at); return `${local.slice(0, 1)}***${local.slice(-1)}${email.slice(at)}` }
function iso(value: unknown): string { const d = typeof value === 'string' ? Date.parse(value) : NaN; return Number.isFinite(d) ? new Date(d).toISOString() : '' }
function parseUsage(payload: unknown): NewApiAccountUsagePage {
  const p = record(payload)
  if (!Array.isArray(p.items)) throw new RealmAccountError('PROTOCOL')
  const items = p.items
  const amount = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
  const count = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
  const label = (value: unknown, limit = 256): string => str(value).slice(0, limit)
  const records: NewApiAccountUsageRecord[] = items.slice(0, 100).map((value) => {
    const x = record(value)
    const group = record(x.group)
    const totalCost = amount(x.total_cost)
    const actualCost = amount(x.actual_cost)
    return {
      id: count(x.id), createdAt: iso(x.created_at), type: 2, modelName: label(x.model),
      promptTokens: count(x.input_tokens), completionTokens: count(x.output_tokens),
      quota: actualCost ?? totalCost ?? 0, isStream: x.stream === true,
      tokenName: label(record(x.api_key).name), group: label(group.name),
      useTimeSeconds: (amount(x.duration_ms) ?? 0) / 1000,
      content: '', requestId: label(x.request_id, 512), upstreamRequestId: '',
      details: {
        cacheTokens: count(x.cache_read_tokens), cacheCreationTokens: count(x.cache_creation_tokens),
        cacheCreationTokens5m: count(x.cache_creation_5m_tokens), cacheCreationTokens1h: count(x.cache_creation_1h_tokens),
        firstResponseTimeMs: amount(x.first_token_ms), reasoningEffort: label(x.reasoning_effort, 32),
        modelRatio: null, completionRatio: null, modelPrice: null, groupRatio: amount(x.rate_multiplier),
        userGroupRatio: null, cacheRatio: null, cacheCreationRatio: null, cacheCreationRatio5m: null,
        cacheCreationRatio1h: null, billingMode: label(x.billing_mode, 64), matchedTier: '',
        upstreamModelName: '', streamStatus: null,
        // Native user UsageLog costs are USD amounts, not token unit prices.
        // Keep standard cost separate from the amount billed to this user;
        // historical/missing fields must not be presented as free usage.
        costs: {
          input: amount(x.input_cost), output: amount(x.output_cost), cacheRead: amount(x.cache_read_cost),
          cacheCreation: amount(x.cache_creation_cost), total: totalCost, actual: actualCost,
          imageInput: amount(x.image_input_cost), imageOutput: amount(x.image_output_cost),
        },
        ...parseUsageBillingSource(
          x.billing_type === 0 ? 'balance' : x.billing_type === 1 ? 'subscription' : null,
          record(record(x.subscription).group).name, group.name,
        ),
        longContextBillingApplied: typeof x.long_context_billing_applied === 'boolean' ? x.long_context_billing_applied : null,
        serviceTier: label(x.service_tier, 64), imageInputTokens: count(x.image_input_tokens),
        imageOutputTokens: count(x.image_output_tokens), imageCount: count(x.image_count), imageSize: label(x.image_size, 64),
        // Do not copy the source object: API key secrets, internal accounts,
        // upstream models and billing tiers belong to admin-only DTO fields.
        // The user API has no unit-price/tier snapshot; do not infer one.
      },
    }
  })
  const s = record(p.stats); return { page: num(p.page, 1), pageSize: num(p.page_size, 20), total: num(p.total, records.length), records, stats: { quota: num(s.total_actual_cost ?? s.total_cost), rpm: num(s.rpm), tpm: num(s.tpm) } }
}
function currencyCode(value: unknown): string | null {
  return typeof value === 'string' && /^[a-zA-Z]{3}$/.test(value) ? value.toUpperCase() : null
}

function parseTopupInfo(payload: unknown): NewApiTopupInfo {
  const p = record(payload)
  const paymentMethods = Object.entries(record(p.methods)).filter(([, value]) => record(value).available !== false).map(([type, value]) => {
    const x = record(value)
    return { name: str(x.display_name, type), type, provider: 'epay' as const, color: null, icon: null, minTopup: num(x.single_min), currency: currencyCode(x.currency) }
  })
  const rawOptions = Array.isArray(p.amount_options) ? p.amount_options.filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0) : []
  const amountOptions = rawOptions.length ? rawOptions.slice(0, 12) : [10, 20, 50, 100, 200, 500, 1000, 2000, 5000]
  const unknownFrom = creditUnknownFrom(p, paymentMethods)
  return {
    onlineTopupEnabled: Boolean(p.payment_enabled ?? paymentMethods.length), stripeTopupEnabled: false,
    creemTopupEnabled: false, waffoPancakeTopupEnabled: false, redemptionEnabled: true,
    paymentComplianceConfirmed: true, paymentComplianceTermsVersion: null, paymentMethods,
    minTopup: num(p.global_min ?? p.min_amount), amountOptions, discounts: {}, topupLink: null,
    rechargeFeeRate: num(p.recharge_fee_rate), creditMultiplier: creditMultiplier(p.balance_recharge_multiplier),
    ...(unknownFrom === null ? {} : { creditUnknownFrom: unknownFrom }),
  }
}
// 对照 Wei-Shaw/sub2api c14f577 的 payment_recharge_bonus.go：配了阶梯以后，够得上档位的金额会多送余额或少收钱，
// 档位以下的不受影响。读不懂的档位当作从 0 起都说不准。
function creditUnknownFrom(p: Record<string, unknown>, methods: NewApiTopupInfo['paymentMethods']): number | null {
  const multiplier = num(p.balance_recharge_multiplier)
  const feeRate = p.recharge_fee_rate === undefined ? 0 : num(p.recharge_fee_rate, -1)
  if (multiplier <= 0 || multiplier > 100 || feeRate < 0 || feeRate > 100) return 0
  // 试算没有渠道参数，须有可用渠道且每个都明确按人民币收款。渠道名不能证明币种。
  if (!methods.length || methods.some(method => method.currency !== 'CNY')) return 0
  const tiers = p.recharge_bonus_tiers
  if (tiers === undefined || tiers === null) return null
  if (!Array.isArray(tiers)) return 0
  const starts = tiers.map(record).filter((tier) => tier.bonus_percent !== 0).map((tier) => typeof tier.min_amount === 'number' && Number.isFinite(tier.min_amount) ? Math.max(0, tier.min_amount) : 0)
  return starts.length ? Math.min(...starts) : null
}

// 保留旧版返回的默认倍数，无法确认的档位由 creditUnknownFrom 标记。
function creditMultiplier(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 100 ? value : 1
}
// amount 是档位或到账金额，不是扣款。只认同一笔订单报出的实付和币种。
function orderPrice(order: Record<string, unknown>) {
  const currency = currencyCode(order.currency)
  const paid = amount(order.pay_amount)
  return currency && paid !== null && paid > 0 && Number(paid.toFixed(2)) === paid ? { amount: paid, currency } : null
}

// 充值和订阅走同一张下单接口，回来的也是同一种支付信息。
function orderCheckout(payload: Record<string, unknown>): Extract<NewApiSubscriptionCheckout, { kind: 'url' | 'qrcode' }> {
  const tradeNo = str(payload.out_trade_no) || null
  const expiresAt = iso(payload.expires_at) || null
  const payable = orderPrice(payload)
  const payUrl = str(payload.pay_url)
  if (payUrl) return { kind: 'url', url: payUrl, tradeNo, expiresAt, ...(payable ? { payable } : {}) }
  const qrCode = str(payload.qr_code)
  if (qrCode) {
    const qr = { kind: 'qrcode' as const, code: qrCode, tradeNo, expiresAt }
    if (payable) return { ...qr, ...payable, payable }
    // 缺字段才显示待确认。非法字段仍交给支付窗口的原校验拦截。
    const paid = num(payload.pay_amount)
    const currency = str(payload.currency)
    if ((payload.pay_amount != null && (paid <= 0 || paid > 1_000_000))
      || (payload.currency != null && !currencyCode(currency))) {
      return { ...qr, amount: 0, currency: '' }
    }
    return { ...qr, priceUnknown: true }
  }
  throw new Error('账号服务未返回支付地址，请稍后重试或联系客服')
}
function orderStatus(value: unknown): NewApiTopupOrder['status'] {
  const raw = str(value).toUpperCase()
  // The provider may have accepted payment before balance fulfillment finishes.
  if (raw === 'COMPLETED') return 'success'
  if (raw === 'PENDING' || raw === 'PAID' || raw === 'RECHARGING') return 'pending'
  if (raw === 'FAILED' || raw === 'CANCELLED') return 'failed'
  if (raw === 'EXPIRED') return 'expired'
  return 'unknown'
}
// 收款和到账是两步：到账那一步出错，这边的订单一样写成 FAILED，光看它分不出钱收没收到。
function orderSettlement(value: unknown): NewApiTopupOrder['settlement'] {
  const raw = str(value).toUpperCase()
  if (raw === 'PAID' || raw === 'RECHARGING') return 'processing'
  return raw === 'FAILED' ? 'review' : undefined
}
// 对照 Wei-Shaw/sub2api 270eac6 和 c14f577 的 payment/types.go。REFUND_FAILED 是没退成，钱还在商家那边，
// 会不会再退说不准，不归进来，照旧当作待确认。
function orderRefund(value: unknown): NewApiTopupOrder['refund'] {
  const raw = str(value).toUpperCase()
  if (raw === 'REFUND_REQUESTED' || raw === 'REFUNDING' || raw === 'REFUND_PENDING') return 'refunding'
  if (raw === 'PARTIALLY_REFUNDED') return 'partially-refunded'
  return raw === 'REFUNDED' ? 'refunded' : undefined
}
function orderKind(value: unknown): NewApiTopupOrder['kind'] {
  return value === 'balance' || value === 'subscription' ? value : undefined
}
function parseOrders(payload: unknown): NewApiTopupOrdersPage {
  const p = record(payload)
  const items = Array.isArray(p.items) ? p.items : []
  const orders = items.slice(0, 100).map((v) => {
    const x = record(v)
    const settlement = orderSettlement(x.status)
    const refund = orderRefund(x.status)
    const kind = orderKind(x.order_type)
    return {
      id: num(x.id), amount: num(x.amount), money: num(x.pay_amount), paidCurrency: orderPrice(x)?.currency ?? null,
      tradeNo: str(x.out_trade_no), paymentMethod: str(x.payment_type), paymentProvider: str(x.payment_type),
      createdAt: iso(x.created_at), completedAt: iso(x.completed_at) || null, status: orderStatus(x.status),
      ...(settlement ? { settlement } : {}), ...(refund ? { refund } : {}), ...(kind ? { kind } : {}),
    }
  })
  return { page: num(p.page, 1), pageSize: num(p.page_size, 10), total: num(p.total, orders.length), orders }
}
function parsePlans(payload: unknown): NewApiSubscriptionPlan[] {
  if (!Array.isArray(payload)) throw new RealmAccountError('PROTOCOL')
  const plans: NewApiSubscriptionPlan[] = []
  for (const value of payload.slice(0, 100)) {
    if (!isRealmRecord(value)) continue
    const id = value.id
    const price = value.price
    const validityDays = value.validity_days
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) continue
    if (typeof price !== 'number' || !Number.isFinite(price) || price < 0) continue
    if (typeof validityDays !== 'number' || !Number.isFinite(validityDays) || validityDays <= 0) continue
    const rawUnit = str(value.validity_unit, 'day').toLowerCase()
    const durationUnit = rawUnit.startsWith('month') ? 'month' : 'day'
    const durationValue = rawUnit.startsWith('week') ? validityDays * 7 : validityDays
    if (!Number.isFinite(durationValue) || durationValue <= 0 || durationValue > Number.MAX_SAFE_INTEGER) continue
    plans.push({
      id,
      title: str(value.name, '订阅套餐'),
      subtitle: str(value.description),
      priceAmount: price === 0 ? 0 : price,
      currency: str(value.currency, 'USD'),
      durationUnit,
      durationValue,
      customSeconds: 0,
      allowBalancePay: false,
      allowWalletOverflow: false,
      maxPurchasePerUser: 0,
      totalAmount: null,
      upgradeGroup: str(value.group_name),
      downgradeGroup: '',
      quotaResetPeriod: 'never',
      quotaResetCustomSeconds: 0,
      stripePriceId: null,
      creemProductId: null,
      waffoPancakeProductId: null,
    })
  }
  return plans
}
function parseSubscriptionSelf(payload: unknown): NewApiSubscriptionSelf {
  if (!Array.isArray(payload)) throw new RealmAccountError('PROTOCOL')
  const all: NewApiSubscription[] = payload.slice(0, 200).map((value) => {
    const x = record(value)
    const group = record(x.group)
    const quotaPeriods = (['daily', 'weekly', 'monthly'] as const).map((period): SubscriptionQuotaPeriod => {
      const rawLimit = group[`${period}_limit_usd`]
      const limit = amount(rawLimit)
      return { period, limit: limit !== null && limit > 0 ? limit : null,
        limitState: rawLimit === null || limit === 0 ? 'unlimited' : limit !== null ? 'limited' : 'unknown',
        used: amount(x[`${period}_usage_usd`]), windowStartedAt: iso(x[`${period}_window_start`]) || null }
    })
    return { id: num(x.id), planId: num(x.group_id), groupName: str(group.name).slice(0, 256), status: str(x.status), source: 'sub2api',
      amountTotal: null, amountUsed: null, quotaPeriods, startedAt: iso(x.starts_at), endsAt: iso(x.expires_at), nextResetAt: null }
  })
  return { billingPreference: null, activeSubscriptions: all.filter((subscription) => subscription.status === 'active'), allSubscriptions: all }
}

function usageQuery(input: NewApiAccountUsageQuery, now: number) {
  const supported = new Set(['page', 'pageSize', 'modelName', 'startDate', 'endDate', 'timezone', 'apiKeyId', 'groupId', 'billingType'])
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new RealmAccountError('INVALID')
  for (const [key, value] of Object.entries(input)) {
    if (!supported.has(key) && value !== undefined && value !== '') throw new RealmAccountError('UNSUPPORTED')
  }
  for (const [value, maximum] of [[input.page, Number.MAX_SAFE_INTEGER], [input.pageSize, 100], [input.apiKeyId, Number.MAX_SAFE_INTEGER], [input.groupId, Number.MAX_SAFE_INTEGER]]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > maximum!)) throw new RealmAccountError('INVALID')
  }
  if (input.billingType !== undefined && input.billingType !== 0 && input.billingType !== 1) throw new RealmAccountError('INVALID')
  if (input.modelName !== undefined && (typeof input.modelName !== 'string' || input.modelName.length > 256)) throw new RealmAccountError('INVALID')
  let dateRange: ReturnType<typeof usageDateRange>
  try { dateRange = usageDateRange(input, new Date(now)) } catch { throw new RealmAccountError('INVALID') }
  return { dateRange, query: { page: input.page, page_size: input.pageSize, model: input.modelName,
    start_date: dateRange.startDate, end_date: dateRange.endDate, timezone: dateRange.timezone,
    api_key_id: input.apiKeyId, group_id: input.groupId, billing_type: input.billingType } }
}

/** Complete RelayBackendClient implementation for the explicitly selected api realm. */
export function createSub2ApiRelayBackend(options: Sub2ApiRelayBackendOptions): Sub2ApiRelayBackend {
  const native = createSub2ApiAccountClient(options)
  const now = options.now ?? Date.now
  const signal = new AbortController().signal
  let active: Session | null = null
  let revision = 0
  let provisionTail: Promise<unknown> = Promise.resolve()

  function changed(): void { options.onSessionChange?.(active?.saved ?? null) }
  function capture(): Scope {
    if (!active) throw new RealmAccountError('SIGNED_OUT')
    return { entry: active, revision }
  }
  function assertCurrent(scope: Scope): void {
    if (active !== scope.entry || revision !== scope.revision) throw new RealmAccountError('STALE')
  }
  function clear(scope: Scope): void {
    assertCurrent(scope)
    revision += 1
    active = null
    changed()
  }
  function install(saved: RealmSavedAccount, profile: Sub2ApiProfile): void {
    const entry: Session = { saved, account: accountProfile(profile), executor: undefined!, noticeSnapshot: null, noticeRequest: 0 }
    let refreshRevision = revision
    function assertRotationOwner(): void {
      if (active !== entry || revision !== refreshRevision) throw new RealmAccountError('STALE')
    }
    const refreshBackend = { restore: async (...args: Parameters<typeof native.restore>) => {
      refreshRevision = revision
      assertRotationOwner()
      try {
        const restored = await native.restore(...args)
        assertRotationOwner()
        return restored
      } catch (error) {
        assertRotationOwner()
        // Refresh validates newly issued credentials. A malformed refresh
        // cannot leave an unverified credential active, unlike a content error.
        if (error instanceof RealmAccountError && error.code === 'PROTOCOL') throw new Sub2ApiIdentityError()
        throw error
      }
    } }
    entry.executor = createSub2ApiSessionExecutor(saved, refreshBackend, { onSessionChange: async (rotated) => {
      assertRotationOwner()
      entry.saved = rotated
      await options.onCredentialRotation?.(rotated)
      assertRotationOwner()
      changed()
    } })
    active = entry
    changed()
  }

  async function call<T>(scope: Scope, operation: (saved: RealmSavedAccount, signal: AbortSignal) => Promise<T>, write = false): Promise<T> {
    assertCurrent(scope)
    try {
      const result = await scope.entry.executor.executeWithRefresh(async (saved, abort) => {
        assertCurrent(scope)
        try { return await operation(saved, abort) } catch (error) {
          // Do not start a refresh from an obsolete request's late 401.
          assertCurrent(scope)
          throw error
        }
      }, signal, { retryOnUnauthorized: !write })
      assertCurrent(scope)
      return result.value
    } catch (error) {
      assertCurrent(scope)
      // Announcement, usage and other business DTO/size failures only fail
      // their request. Revoke a session only for identity or auth failures.
      if (error instanceof Sub2ApiIdentityError) clear(scope)
      if (error instanceof RealmAccountError && error.code === 'UNAUTHORIZED') {
        if (write) {
          // A definitive 401 can refresh the next operation, but the write
          // itself is never replayed after an uncertain server outcome.
          try { await scope.entry.executor.refresh(signal) } catch (refreshError) {
            assertCurrent(scope)
            if (refreshError instanceof RealmAccountError && (refreshError.code === 'UNAUTHORIZED' || refreshError.code === 'PROTOCOL')) clear(scope)
            throw refreshError
          }
        } else clear(scope)
      }
      throw error
    }
  }

  function submitOrder(scope: Scope, order: Record<string, unknown>, beforeOrder?: () => void) {
    return call(scope, (saved, abort) => {
      // 等登录续期期间，上一笔也可能已经到账。
      beforeOrder?.()
      const send = () => native.createPaymentOrder(saved, order, abort)
      return beforeOrder ? withPaymentSubmitCheck(new URL('/api/v1/payment/orders', saved.origin), beforeOrder, send) : send()
    }, true)
  }

  async function groups(scope: Scope): Promise<Sub2ApiGroupSummary[]> {
    return (await call(scope, (saved, abort) => native.listGroups(saved, abort))).filter((group) => group.status === 'active')
  }
  async function resolveGroup(scope: Scope, name: string): Promise<Sub2ApiGroupSummary> {
    if (typeof name !== 'string' || !name || name.length > 256) throw new RealmAccountError('INVALID')
    const matches = (await groups(scope)).filter((group) => group.name === name)
    if (matches.length !== 1) throw new Error('分组不存在、不可用或名称重复，请确认账号可用分组')
    return matches[0]
  }
  async function allKeys(scope: Scope): Promise<Sub2ApiKeySummary[]> {
    const result: Sub2ApiKeySummary[] = []
    const seen = new Set<string>()
    for (let page = 1; page <= 1000; page += 1) {
      const batch = await call(scope, (saved, abort) => native.listKeys(saved, page, 100, abort))
      for (const key of batch.items) {
        if (seen.has(key.id)) throw new RealmAccountError('PROTOCOL')
        seen.add(key.id)
        result.push(key)
      }
      if (result.length >= batch.total) return result
      if (!batch.items.length) throw new RealmAccountError('PROTOCOL')
    }
    throw new Error('账号 API Key 数量超过安全分页上限')
  }
  function usable(key: Sub2ApiKeySummary): boolean {
    return key.status === 'active' && (!key.expiresAt || Date.parse(key.expiresAt) > now())
      && (!key.quota || key.quota > (key.quotaUsed ?? 0))
  }
  function exhaustedCap(key: Sub2ApiKeySummary): boolean {
    return key.quota > 0 && (key.status === 'quota_exhausted' || (key.quotaUsed ?? 0) >= key.quota)
  }
  // Disabled or expired on the web: as deliberate a stop as a used-up cap.
  // Upstream never flips an expired key's status by itself; it stays
  // 'active' and the gateway rejects it on expires_at (APIKey.IsExpired), so
  // the date is read too, on the same boundary usable() drops it at.
  function stoppedOnWeb(key: Sub2ApiKeySummary): boolean {
    return key.status === 'inactive' || key.status === 'expired'
      || (key.status === 'active' && !!key.expiresAt && !(Date.parse(key.expiresAt) > now()))
  }
  async function reveal(scope: Scope, key: Sub2ApiKeySummary): Promise<NewApiCliKeyResult> {
    return { id: Number(key.id), name: key.name, key: await call(scope, (saved, abort) => native.revealKey(saved, key.id, abort)) }
  }
  function keySettings(input: NewApiAccountKeyCreateInput): { name: string; quota: number; expiresAt: string; expiresInDays?: number } {
    const name = keyName(input.name)
    if (typeof input.unlimitedQuota !== 'boolean' || typeof input.remainQuota !== 'number' || !Number.isFinite(input.remainQuota)
      || input.remainQuota < 0 || input.remainQuota > Number.MAX_SAFE_INTEGER || !Number.isSafeInteger(input.expiredTime)
      || (input.expiredTime !== -1 && input.expiredTime * 1000 <= now())) throw new RealmAccountError('INVALID')
    if (!input.unlimitedQuota && input.remainQuota === 0) throw new Error('限额必须大于 0；0 表示不限额')
    const expiresAt = input.expiredTime === -1 ? '' : new Date(input.expiredTime * 1000).toISOString()
    return { name, quota: input.unlimitedQuota ? 0 : input.remainQuota, expiresAt,
      ...(expiresAt ? { expiresInDays: Math.ceil((input.expiredTime * 1000 - now()) / 86400000) } : {}) }
  }
  async function create(scope: Scope, input: NewApiAccountKeyCreateInput, group: Sub2ApiGroupSummary): Promise<Sub2ApiKeySummary> {
    const settings = keySettings(input)
    const created = await call(scope, (saved, abort) => native.createKey(saved, {
      name: settings.name, groupId: group.id, quota: settings.quota,
      ...(settings.expiresInDays === undefined ? {} : { expiresInDays: settings.expiresInDays }),
    }, abort), true)
    if (settings.expiresAt) {
      // Create accepts whole days only. Update applies the precise user date.
      return call(scope, (saved, abort) => native.updateKey(saved, created.id, {
        name: settings.name, groupId: group.id, quota: settings.quota, expiresAt: settings.expiresAt,
      }, abort), true)
    }
    return created
  }

  const client: RelayBackendClient = {
    capabilities: sub2ApiRelayCapabilities,
    getActiveSiteId: () => 'solov-api',
    getStatus: async () => {
      const settings = await native.getPublicSettings(signal)
      return { systemName: settings.siteName, version: '', setupComplete: true, quotaPerUnit: 1,
        quotaDisplayType: 'USD', usdExchangeRate: 1, registerEnabled: false, passwordRegisterEnabled: false,
        emailVerificationEnabled: false, turnstileCheckEnabled: settings.turnstileEnabled }
    },
    getNotice: async () => {
      const scope = capture()
      const request = ++scope.entry.noticeRequest
      scope.entry.noticeSnapshot = null
      const entries = await call(scope, (saved, abort) => native.listAnnouncements(saved, abort))
      if (request !== scope.entry.noticeRequest) throw new RealmAccountError('STALE')
      const notice = sub2ApiAnnouncementNotice(entries)
      scope.entry.noticeSnapshot = notice ? { id: notice.id, ids: new Set(entries.map((entry) => entry.id)),
        unreadIds: new Set(entries.filter((entry) => entry.readAt === null).map((entry) => entry.id)), revision: scope.revision } : null
      return notice
    },
    markNoticeRead: async (id, entryId) => {
      if (typeof id !== 'string' || !/^sub2api-[a-f0-9]{64}$/.test(id)
        || typeof entryId !== 'string' || !/^[1-9]\d{0,15}$/.test(entryId) || !Number.isSafeInteger(Number(entryId))) throw new RealmAccountError('INVALID')
      const scope = capture()
      const snapshot = scope.entry.noticeSnapshot
      if (!snapshot || snapshot.id !== id || snapshot.revision !== scope.revision) throw new RealmAccountError('STALE')
      if (!snapshot.ids.has(entryId)) throw new RealmAccountError('INVALID')
      if (!snapshot.unreadIds.has(entryId)) return
      await call(scope, (saved, abort) => native.markAnnouncementRead(saved, entryId, abort), true)
      if (scope.entry.noticeSnapshot !== snapshot) throw new RealmAccountError('STALE')
      snapshot.unreadIds.delete(entryId)
    },
    getLegalDocument: unsupported, sendEmailVerification: unsupported, sendPasswordResetEmail: unsupported,
    resetPassword: unsupported, register: unsupported,
    login: async (input) => {
      const attempt = ++revision
      const candidate = await native.authenticate({ identifier: input.username, password: input.password,
        ...(input.turnstileToken === undefined ? {} : { turnstileToken: input.turnstileToken }) }, signal)
      if (revision !== attempt) throw new RealmAccountError('STALE')
      const profile = await native.getProfile(candidate, signal)
      if (revision !== attempt) throw new RealmAccountError('STALE')
      install(candidate, profile)
      return { account: { ...active!.account }, accessExpiresAt: candidate.credential.kind === 'sub2api' && candidate.credential.expiresAt
        ? new Date(candidate.credential.expiresAt).toISOString() : null }
    },
    logout: () => { revision += 1; active = null; changed() },
    getSessionState: () => ({ authenticated: active !== null, account: active ? { ...active.account } : null }),
    getSessionRevision: () => revision,
    getBalance: async () => {
      const scope = capture()
      const balance = await call(scope, (saved, abort) => native.getBalance(saved, abort))
      const amount = Number(balance.amount)
      scope.entry.account.quota = amount
      return { quota: amount, usedQuota: 0, quotaPerUnit: 1, quotaDisplayType: 'USD', usdExchangeRate: 1, displayAmount: amount }
    },
    getProfile: async () => {
      const scope = capture()
      const profile = await call(scope, (saved, abort) => native.getProfile(saved, abort))
      scope.entry.account = accountProfile(profile)
      const detail = detailProfile(profile)
      let affiliate: Record<string, any> = {}
      try { affiliate = record(await call(scope, (saved, abort) => native.getAffiliate(saved, abort))) } catch { /* affiliate module may be disabled */ }
      const invitees = Array.isArray(affiliate.invitees) ? affiliate.invitees.slice(0, 100).map((entry) => { const item = record(entry); return { userId: num(item.user_id), email: maskedEmail(item.email), username: str(item.username), createdAt: iso(item.created_at) || null, totalRebate: num(item.total_rebate) } }) : []
      return { ...detail, affCode: str(affiliate.aff_code) || null, affCount: num(affiliate.aff_count), affQuota: num(affiliate.aff_quota), affHistoryQuota: num(affiliate.aff_history_quota), affRebateRatePercent: num(affiliate.effective_rebate_rate_percent), invitees }
    },
    updateDisplayName: async (input) => {
      const scope = capture()
      const profile = await call(scope, (saved, abort) => native.updateProfile(saved, { username: input.displayName }, abort), true)
      scope.entry.account = accountProfile(profile)
      scope.entry.saved = parseRealmSavedAccount({ ...scope.entry.saved, username: profile.username })
      changed()
      return { updated: true }
    },
    listUsableGroups: async () => {
      const available = await groups(capture())
      const names = available.map((group) => group.name)
      return available.filter((group) => names.indexOf(group.name) === names.lastIndexOf(group.name))
        .map((group) => ({ name: group.name, description: group.platform, ratio: group.rateMultiplier ?? '', platform: group.platform }))
    },
    listKeys: async (input = {}) => {
      const scope = capture()
      const page = input.page ?? 1
      const pageSize = input.pageSize ?? 20
      const batch = await call(scope, (saved, abort) => native.listKeys(saved, page, pageSize, abort))
      const available = await groups(scope)
      return { page, pageSize, total: batch.total, keys: batch.items.map((key) => ({
        id: Number(key.id), name: key.name, maskedKey: key.maskedKey ?? '••••••••',
        group: available.find((group) => group.id === key.groupId)?.name ?? '',
        status: { active: 1, inactive: 2, expired: 3, quota_exhausted: 4 }[key.status],
        remainQuota: Math.max(0, key.quota - (key.quotaUsed ?? 0)), unlimitedQuota: key.quota === 0,
        usedQuota: key.quotaUsed ?? 0, createdAt: key.createdAt ?? '', expiredAt: key.expiresAt ?? null, accessedAt: key.lastUsedAt ?? null,
      })) }
    },
    identifyKey: async (secret) => {
      const fingerprint = summarizeKeySecret(secret).keyFingerprint
      if (!fingerprint) return null
      const scope = capture()
      const matches = (await allKeys(scope)).filter((key) => key.keyFingerprint === fingerprint)
      if (matches.length !== 1) return null
      const key = matches[0]
      const available = await groups(scope)
      const matchedGroup = available.find((group) => group.id === key.groupId)
      if (!matchedGroup || available.filter((group) => group.name === matchedGroup.name).length !== 1) return null
      return { id: Number(key.id), name: key.name, group: matchedGroup.name }
    },
    revealKey: async (id) => call(capture(), (saved, abort) => native.revealKey(saved, positiveId(id), abort)),
    revokeKey: async (id) => call(capture(), (saved, abort) => native.revokeKey(saved, positiveId(id), abort), true),
    createKey: async (input) => {
      const scope = capture()
      await create(scope, input, await resolveGroup(scope, input.group))
    },
    updateKey: async (input) => {
      const scope = capture()
      const settings = keySettings(input)
      const id = positiveId(input.id)
      const group = await resolveGroup(scope, input.group)
      const existing = await call(scope, (saved, abort) => native.getKey(saved, id, abort))
      if (existing.quotaUsed === undefined && !input.unlimitedQuota) throw new RealmAccountError('PROTOCOL')
      await call(scope, (saved, abort) => native.updateKey(saved, id, { name: settings.name, groupId: group.id,
        quota: input.unlimitedQuota ? 0 : settings.quota + existing.quotaUsed!, expiresAt: settings.expiresAt, ipRules: existing.ipRules }, abort), true)
    },
    changeKeyQuota: async (input, assertAccount) => {
      if (!input || !Number.isSafeInteger(input.id) || input.id <= 0 || typeof input.unlimitedQuota !== 'boolean'
        || !Number.isFinite(input.remainQuota) || (input.unlimitedQuota ? input.remainQuota !== 0 : input.remainQuota <= 0)) return 'refused'
      const { remainQuota, unlimitedQuota } = input
      const id = String(input.id)
      const scope = capture()
      const read = () => call(scope, (saved, abort) => native.getKey(saved, id, abort, 'require-quota'))
      assertAccount()
      const before = await read().catch((cause: unknown) => {
        assertAccount()
        if (cause instanceof RealmAccountError && cause.code === 'PROTOCOL') return null
        if (cause instanceof RealmAccountError && ['NETWORK', 'TIMEOUT', 'UNAVAILABLE'].includes(cause.code)) throw new KeyQuotaReadError(cause)
        throw cause
      })
      assertAccount()
      if (!before || before.quotaUsed === undefined) return 'refused'
      // quota 和 quota_used 都是 decimal(20,8)。有限额舍入到 0 在本站会变成不限。
      const quota = unlimitedQuota ? 0 : resolveHistoricalKeyTotal(remainQuota, before.quotaUsed)
      if (quota === null) return 'refused'
      const exhausted = before.status === 'quota_exhausted'
      let submitted = false
      try {
        await call(scope, (saved, abort) => {
          assertAccount()
          // 服务端扩容时自动解除 quota_exhausted，不检查日期。已经过期的这类记录不能安全地只改额度。
          if (exhausted && before.expiresAt && Date.parse(before.expiresAt) <= now()) return Promise.resolve()
          submitted = true
          return native.updateKeyQuota(saved, id, { quota, ipRules: before.ipRules }, abort)
        }, true)
      } catch (error) {
        if (!submitted) throw error
        assertAccount()
        return 'unconfirmed'
      }
      assertAccount()
      if (!submitted) return 'refused'
      const after = await read().catch(() => null)
      assertAccount()
      if (!after || after.quota !== quota) return 'unconfirmed'
      if (!exhausted || after.status === 'inactive' || after.status === 'expired') return 'saved'
      return usable(after) ? 'enabled' : 'needs-enable'
    },
    changePassword: async (input) => {
      const scope = capture()
      await call(scope, (saved, abort) => native.changePassword(saved, { oldPassword: input.originalPassword, newPassword: input.newPassword }, abort), true)
      // Sub2API increments TokenVersion and revokes all tokens on password change.
      clear(scope)
      return { changed: true }
    },
    provisionCliKey: async (input: NewApiProvisionCliKeyInput = {}) => {
      const scope = capture()
      const captured = { ...input }
      const pending = provisionTail.then(async () => {
        assertCurrent(scope)
        const groupName = captured.group ?? sub2ApiManagedCliKeyProfiles.codex.group
        const name = keyName(captured.name ?? sub2ApiManagedCliKeyProfiles.codex.keyName)
        const group = await resolveGroup(scope, groupName)
        const sameName = (await allKeys(scope)).filter((key) => key.name === name && key.groupId === group.id)
        // fresh: a revoked key's limits carry over, so an unlimited sibling must not be reused.
        const existing = captured.fresh ? undefined : sameName.filter(usable).sort((a, b) => Number(b.id) - Number(a.id))[0]
        // A used-up per-key cap is a deliberate limit: a fresh unlimited key
        // under the same name would silently lift it, and so would falling
        // back to an older usable sibling. Only a key newer than the cap wins.
        if (captured.unlimitedQuota !== false && sameName.some((key) => exhaustedCap(key)
          && (!existing || Number(key.id) > Number(existing.id)))) throw new Error(managedKeyQuotaExhaustedMessage)
        // 网页上停用了、到期了的那把也不拿一把不限额、永不过期的新 Key 顶上（星芒账号那边是
        // new-api-client.ts 的 hasStoppedCliKey，0.2.24 深查 D3）。只认比要复用的那把更新的：
        // 停用以后又签过一把、或者在网页上重新启用了的，照旧接着用；被删掉的不在列表里，照旧重签。
        // fresh 是撤销一把在用的 Key 以后照抄原限制换新，那把是用户自己撤的；对话那把归
        // chat-credential-coordinator.ts 管。
        if (!captured.fresh && captured.purpose !== 'chat' && sameName.some((key) => stoppedOnWeb(key)
          && (!existing || Number(key.id) > Number(existing.id)))) throw new Error(sub2ApiManagedKeyStoppedMessage)
        const key = existing ?? await create(scope, { name, group: groupName, remainQuota: captured.remainQuota ?? 0,
          unlimitedQuota: captured.unlimitedQuota ?? true, expiredTime: captured.expiredTime ?? -1 }, group)
        return reveal(scope, key)
      })
      provisionTail = pending.catch(() => undefined)
      return pending
    },
    getTopupInfo: async () => parseTopupInfo(await call(capture(), (saved, abort) => native.getPaymentCheckoutInfo(saved, abort))),
    quoteTopupAmount: async (input) => {
      if (!Number.isSafeInteger(input.amount) || input.amount <= 0) throw new RealmAccountError('INVALID')
      const raw = record(await call(capture(), (saved, abort) => native.getPaymentCheckoutInfo(saved, abort)))
      const payableAmount = sub2ApiPayable(input.amount, num(raw.recharge_fee_rate))
      return { amount: input.amount, payableAmount }
    },
    createTopupPayment: async (input, beforeOrder) => {
      if (!Number.isSafeInteger(input.amount) || input.amount <= 0 || typeof input.paymentMethod !== 'string' || !input.paymentMethod.trim()) throw new RealmAccountError('INVALID')
      const scope = capture()
      const amount = input.amount
      const paymentMethod = input.paymentMethod.trim()
      // Sub2API applies its balance multiplier and fee when creating the order.
      // Send the user's amount unchanged and keep this write in the captured account.
      const payload = record(await submitOrder(scope, {
        amount, payment_type: paymentMethod, order_type: 'balance', is_mobile: false,
      }, beforeOrder))
      return orderCheckout(payload)
    },
    listTopupOrders: async (input = {}) => parseOrders(await call(capture(), (saved, abort) => native.listPaymentOrders(saved, { page: input.page, page_size: input.pageSize, keyword: input.keyword }, abort))),
    getTopupOrderStatus: async (tradeNo) => {
      const scope = capture()
      // Idempotent reconciliation can be retried after an authenticated 401 refresh.
      const order = await call(scope, (saved, abort) => native.verifyPaymentOrder(saved, tradeNo, abort))
      return orderStatus(order.status)
    },
    getTopupOrderProgress: async (tradeNo) => {
      const scope = capture()
      const order = await call(scope, (saved, abort) => native.verifyPaymentOrder(saved, tradeNo, abort))
      return orderSettlement(order.status) ?? orderStatus(order.status)
    },
    redeemTopupCode: async (code) => {
      const value = record(await call(capture(), (saved, abort) => native.redeemCode(saved, code, abort), true))
      const type = value.type
      if (type !== 'balance' && type !== 'subscription' && type !== 'concurrency') throw new RealmAccountError('PROTOCOL')
      if (typeof value.value !== 'number' || !Number.isFinite(value.value)) throw new RealmAccountError('PROTOCOL')
      // The native endpoint has already committed the redemption, including
      // subscription/concurrency changes and signed balance adjustments.
      return { type, quotaAdded: type === 'balance' ? value.value : 0 }
    }, transferAffiliateQuota: async (_input: NewApiAffiliateTransferInput) => {
      const scope = capture()
      const detail = record(await call(scope, (saved, abort) => native.getAffiliate(saved, abort)))
      const available = num(detail.aff_quota)
      if (!Number.isFinite(_input.quota) || Math.abs(_input.quota - available) > 1e-9) {
        throw new Error('返利只能一次性全部转入，请使用当前可转余额')
      }
      await call(scope, (saved, abort) => native.transferAffiliate(saved, abort), true)
    },
    listSubscriptionPlans: async () => parsePlans(await call(capture(), (saved, abort) => native.listSubscriptionPlans(saved, abort))),
    getSubscriptionSelf: async () => parseSubscriptionSelf(await call(capture(), (saved, abort) => native.getSubscriptions(saved, 'all', abort))),
    updateSubscriptionPreference: unsupported,
    createSubscriptionPayment: async (input, beforeOrder) => {
      // 历史账号只有一种在线支付（与充值同一张下单接口，按 order_type 区分），
      // 价格由服务端按套餐算，所以这里只带套餐和支付方式，不带金额。
      if (!Number.isSafeInteger(input.planId) || input.planId <= 0 || input.provider !== 'epay'
        || typeof input.paymentMethod !== 'string' || !input.paymentMethod.trim()) throw new RealmAccountError('INVALID')
      const planId = input.planId
      const paymentMethod = input.paymentMethod.trim()
      const payload = record(await submitOrder(capture(), {
        plan_id: planId, payment_type: paymentMethod, order_type: 'subscription', is_mobile: false,
      }, beforeOrder))
      return orderCheckout(payload)
    },
    purchaseSubscriptionWithBalance: unsupported,
    getUsage: async (input = {}) => {
      const scope = capture()
      const { query, dateRange } = usageQuery(input, now())
      const [rows, stats] = await Promise.all([
        call(scope, (saved, abort) => native.getUsage(saved, query, abort)),
        call(scope, (saved, abort) => native.getUsageStats(saved, query, abort)),
      ])
      const page = parseUsage(rows)
      const s = record(stats)
      page.stats = { quota: requiredAmount(s.total_actual_cost), rpm: amount(s.rpm), tpm: amount(s.tpm) }
      page.dateRange = dateRange
      return page
    },
    getDashboard: async () => {
      const payload = record(await call(capture(), (saved, abort) => native.getDashboard(saved, {}, abort)))
      return { startTimestamp: 0, endTimestamp: Math.floor(now() / 1000), buckets: [], models: [], quota: requiredAmount(payload.total_actual_cost), count: requiredAmount(payload.total_requests), tokens: requiredAmount(payload.total_tokens), discardedCount: 0, coverage: 'all-time-summary' } as NewApiAccountDashboardData
    },
    getTasks: unsupported,
    listLoginSessions: unsupported, revokeLoginSession: unsupported, revokeOtherLoginSessions: unsupported,
    // Cookie envelopes are never accepted here. Main uses restore(RealmSavedAccount).
    restoreSession: unsupported, switchSession: unsupported,
  }

  return Object.freeze({ client: Object.freeze(client), getSavedAccount: () => active?.saved ?? null,
    restore: async (input: RealmSavedAccount) => {
      const saved = parseRealmSavedAccount(input)
      if (saved.realmId !== 'api-account' || saved.credential.kind !== 'sub2api') throw new RealmAccountError('INVALID')
      const attempt = ++revision
      try {
        const candidate = await native.restore(saved, signal, async (rotated) => {
          if (revision !== attempt) throw new RealmAccountError('STALE')
          await options.onCredentialRotation?.(rotated)
          if (revision !== attempt) throw new RealmAccountError('STALE')
        })
        if (revision !== attempt) throw new RealmAccountError('STALE')
        const profile = await native.getProfile(candidate, signal)
        if (revision !== attempt) throw new RealmAccountError('STALE')
        install(candidate, profile)
        return true
      } catch (error) {
        if (revision !== attempt) throw new RealmAccountError('STALE')
        if (error instanceof RealmAccountError && error.code === 'UNAUTHORIZED') return false
        throw error
      }
    },
  })
}
