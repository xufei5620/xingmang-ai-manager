import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { readBoundedResponseText } from './bounded-response'
import { BillingRejection, type BillingRejectionCode } from './billing-rejection'
import { withPaymentSubmitCheck } from './payment-submit-check'
import { sanitizeUpstreamDetail } from './command-runner'
import { accountKeyEnableExpiredMessage, accountKeyEnableUsedUpMessage, managedKeyQuotaExhaustedMessage, managedKeyStoppedMessage } from './account-key-quota'
import { accountKeyNameMaxBytes, accountKeyNameTooLongMessage, buildAccountKeyName, utf8Length } from './catalog'
import { resolveChineseServerMessage } from './new-api-messages'
import { classifyNetworkFailure, isNetworkAuthenticationFailure, isNetworkAuthenticationResponse, isProxyAuthFailure, isServiceUnavailableResponse, networkAuthenticationMessage, networkFailureCode, networkFailureMessages, proxyAuthRequiredMessage, proxyAuthRequiredStatus, type NetworkFailureReason } from './network-failure'
import type { KeyQuotaChangeInput, KeyQuotaChangeResult, RelayBackendCapabilities, RelayBackendClient, RelayNotice, RelayNoticeBulletin, RelayNoticeBulletinType, RelayNoticeReadMode } from './relay-backend'
import { KeyQuotaReadError } from './relay-backend'
import { relaySites } from './relay-sites'
import { carryRequestDiagnostics, noteRequestDiagnostics, requestDiagnosticsOf, responseDiagnostics, type RequestDiagnostics } from './request-diagnostics'
import { parseNewApiUsagePricing, parseUsageBillingSource } from './usage-pricing-parser'
import type { NewApiAccountUsagePricingTier, NewApiAccountUsageUnitPrices } from './usage-pricing-parser'
import { isRecord } from './input-guards'
export type { NewApiAccountUsagePricingTier, NewApiAccountUsageUnitPrices } from './usage-pricing-parser'

// xm.solov.cc runs QuantumNous/new-api (rc.22, custom branch). Most endpoints
// wrap their payload as { success, message, data } -- confirmed for the CLI
// token endpoints by docs/RECON-new-api.md section C.1 ("响应只有 success，
// 不返回 id/key") and assumed uniformly for the rest per that project's own
// convention. The public /api/notice endpoint is a documented legacy
// exception and is validated by unwrapPublicNotice below. Treat all other
// unexpected shapes as a hard error rather than guessing.

// Exported so other main-process modules that need this exact host (the
// canvas window's host bridge injects it as the canvas app's own relay
// baseUrl -- see canvas-window.ts) never have to duplicate the literal.
// Derived from the site registry's solov entry (T2 precedent, W3) rather
// than a duplicated literal: solov is guaranteed to declare accountBaseUrl
// -- it is the one relay-sites.ts entry with accountBackend: 'new-api' --
// but the field is typed optional on RelaySite for persisted-config
// compatibility, so the `?? ` fallback below exists purely to stay
// type-safe; it is unreachable in practice.
export const defaultBaseUrl = relaySites.find((site) => site.id === 'solov')?.accountBaseUrl
  ?? 'https://xm.solov.cc'
const defaultTimeoutMs = 10_000
const defaultMaxResponseBytes = 512 * 1024
// The relay's public notice is authored as a self-contained rich document.
// It currently includes inline CSS and a few embedded raster assets, so it is
// materially larger than ordinary JSON API responses. Keep this allowance
// separate from the 512 KB cap used by authenticated/business endpoints.
const noticeMaxResponseBytes = 4 * 1024 * 1024
const noticeMaxContentLength = 4 * 1024 * 1024
// 公告比别的接口大得多（服务端压过以后仍有约 400 KB），直连下行只有几十 KB/s 的客户 10 秒下不完：
// 给它单独一个更长的时限，让它慢慢下完（#941 第 4 节）。
const noticeTimeoutMs = 60_000
// 定时那一路（跟着每分钟的余额刷新）还没读到过公告时，隔这么久才再读一次：以前没读下来的每分钟
// 都从头全量下一遍，慢的网络上每次下到一半超时，一分钟后再来（#941 第 4 节）。
const noticeRetryIntervalMs = 10 * 60 * 1_000
const redirectStatuses = new Set([301, 302, 303, 307, 308])
// 退出登录时顺手告诉服务端「这台设备不用了」。这一下只是尽力而为：联不上、
// 超时、服务报错都不影响本机退出，所以等得比普通请求短得多，也不需要读多大的应答。
const serverLogoutTimeoutMs = 3_000
const serverLogoutMaxResponseBytes = 16 * 1024
// 续期没等到回话时补续的那一次（refreshAllowingLostAnswer）：先等这么一下再发。服务器换了凭据以后，
// 旧凭据只在 30 秒内还认（rc.44 service/auth_token.go 的 RefreshReplayWindow），所以从第一次发出算起
// 最晚这么久还没发出补续就不补了，留 10 秒给它走到服务器。
const defaultLostRefreshRetryDelayMs = 2_000
const lostRefreshRetryLatestMs = 20_000

const statusPath = '/api/status'
// Callers that arrive together (focus, login, a balance tick) share one read.
// Pacing belongs to the renderer's balance store, the single scheduler.
const sharedStatusReuseMs = 20 * 1_000
// 开机恢复登录刚读过一遍 /api/user/self，首页余额卡紧跟着又要余额：这么短的时间里
// 就用恢复时那一份，不再读第二遍（性能体检第 10 条）。只给紧跟着的那一次余额用。
const restoredProfileReuseMs = 10 * 1_000
// Opening the notice center reuses the timeline the balance refresh already
// brought in, and reads /api/status itself only when that copy is this old.
const timelineStaleMs = 5 * 60 * 1_000
const verificationPath = '/api/verification'
const registerPath = '/api/user/register'
const loginPath = '/api/user/login'
const loginTwoFactorPath = '/api/user/login/2fa'
const refreshPath = '/api/user/auth/refresh'
const serverLogoutPath = '/api/user/auth/logout'
const selfPath = '/api/user/self'
const logSelfPath = '/api/log/self'
const logSelfStatPath = '/api/log/self/stat'
const dataSelfPath = '/api/data/self'
const taskSelfPath = '/api/task/self'
const tokenCollectionPath = '/api/token/'
const userGroupsPath = '/api/user/self/groups'
const userModelsPath = '/api/user/models'
const pricingPath = '/api/pricing'
// The price list carries every model the account may use with its pricing
// fields and descriptions; a few hundred models stay far below this.
const maximumPricingResponseBytes = 4 * 1024 * 1024
const maximumPricingModels = 2_000
const maximumPricingGroups = 64
const topupInfoPath = '/api/user/topup/info'
const topupAmountPath = '/api/user/amount'
const topupPaymentPath = '/api/user/pay'
const stripeTopupPaymentPath = '/api/user/stripe/pay'
const topupOrdersPath = '/api/user/topup/self'
const recentTopupsPageSize = 100
const redemptionPath = '/api/user/topup'
// 星芒服务器上「只代取 Codex 启动时那一个请求」的小服务（issue #977）发通行票的地方。它不是 new-api 的
// 接口：反向代理把 /api/xingmang-tunnel/ 这个前缀转给那个服务；还没部署时这里落到 new-api 自己的 JSON 404。
const codexStartupTicketPath = '/api/xingmang-tunnel/v1/ticket'
const codexStartupTicketMaxResponseBytes = 4 * 1024
const affiliateTransferPath = '/api/user/aff_transfer'
const subscriptionPlansPath = '/api/subscription/plans'
const subscriptionSelfPath = '/api/subscription/self'
const subscriptionPreferencePath = '/api/subscription/self/preference'
const subscriptionBalancePaymentPath = '/api/subscription/balance/pay'
const subscriptionPaymentPaths = Object.freeze({
  epay: '/api/subscription/epay/pay',
  stripe: '/api/subscription/stripe/pay',
  creem: '/api/subscription/creem/pay',
  'waffo-pancake': '/api/subscription/waffo-pancake/pay',
})
const loginSessionsPath = '/api/user/sessions'
const securityVerifyPath = '/api/verify'
// service/security_verification.go VerificationScopePasswordChange.
const passwordChangeScope = 'account.password.change'
const legalDocumentPaths = {
  'user-agreement': '/api/user-agreement',
  'privacy-policy': '/api/privacy-policy',
} as const
const resetPasswordEmailPath = '/api/reset_password'
const resetPasswordPath = '/api/user/reset'

function tokenKeyPath(id: number): string {
  return `/api/token/${id}/key`
}

function tokenIdPath(id: number): string {
  return `/api/token/${id}`
}

function loginSessionPath(sid: string): string {
  return `${loginSessionsPath}/${encodeURIComponent(sid)}`
}

export type NewApiFetch = (input: string | URL, init?: RequestInit) => Promise<Response>

export interface NewApiClientOptions {
  baseUrl?: string
  fetchImpl?: NewApiFetch
  timeoutMs?: number
  maxResponseBytes?: number
  // Fired synchronously every time the in-memory session is established,
  // rotated, or cleared -- login, logout, a silent 401 refresh-and-retry, and
  // restoreSession() all funnel through the same setSession() choke point, so
  // this keeps the active on-disk encrypted copy in sync, regardless of which
  // caller (the main window's account:* handlers, or the canvas window's own
  // token provisioning -- both can share one client instance) triggered the
  // change. Receives null on logout or a failed silent-refresh-and-retry.
  // Fire-and-forget by design: a disk hiccup persisting the session must
  // never fail the account operation that triggered it (I13/I8 territory
  // belongs to the host app, not this network client).
  onSessionChange?: (persistable: NewApiPersistableSession | null) => void
  // Main process only. Await durable updates to an already-saved account
  // after refresh rotates its cookie, including restore candidates whose
  // subsequent /self validation can fail. This must never activate a user.
  // `previous` is the credential this refresh presented: the host saves the
  // replacement only over that one, so a late refresh of an older login can
  // never overwrite a newer login of the same user.
  onCredentialRotation?: (persistable: NewApiPersistableSession, previous: NewApiPersistableSession) => void | Promise<void>
  /** 主进程退出前等续期结果落库，不能只等发请求或只等写盘。 */
  runRefresh?<T>(refresh: () => Promise<T>): Promise<T>
  // Main process only. Asked once after a request fails at the network layer
  // (timeout, proxy, connection failure): resolve true when the host has just
  // taken this client's requests off a system proxy that stopped forwarding,
  // or found that a proxy which refused the request was only restarting and
  // answers again, so the same request is worth one more try. The host owns
  // the proxy decision (and which session the next request goes through);
  // this client only decides which failures may be replayed safely.
  retryOffProxy?: (failure: NewApiRetryOffProxyFailure) => Promise<boolean>
  // Main process only. The few session events a feedback report needs to
  // explain a sign-out: a refresh whose answer was lost and the catch-up that
  // followed, and the login ending because the server refused it. Details
  // carry request labels, status codes, server codes and request ids only,
  // never a credential (I13).
  log?(level: 'info' | 'warn', event: string, message: string, detail: Record<string, unknown>): void
  // 续期没等到回话、补续之前等多久（毫秒，0 到 10000）。只给测试缩短用。
  lostRefreshRetryDelayMs?: number
}

export interface NewApiRetryOffProxyFailure {
  reason: NetworkFailureReason
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  /** Date.now() when the failed attempt was sent. */
  startedAt: number
}

export interface NewApiAccountStatus {
  systemName: string
  version: string
  setupComplete: boolean
  quotaPerUnit: number
  quotaDisplayType: string
  usdExchangeRate: number
  registerEnabled: boolean
  passwordRegisterEnabled: boolean
  emailVerificationEnabled: boolean
  turnstileCheckEnabled: boolean
}

export type NewApiLegalDocumentKind = keyof typeof legalDocumentPaths

export interface NewApiLegalDocument {
  kind: NewApiLegalDocumentKind
  markdown: string
  fetchedAt: string
}

export interface NewApiUsableGroup {
  name: string
  description: string
  ratio: number | string
  /** Upstream the group routes to. Only the Sub2API realm reports it; new-api has no such field. */
  platform?: string
}

export interface NewApiAccountProfile {
  userId: number
  username: string
  group: string | null
  role: number | null
  quota: number | null
  usedQuota: number | null
}

// Despite the field's name, new-api's Login handler matches it against
// *either* a real username or an email address: model.User.ValidateAndFill
// does `DB.Where("username = ? OR email = ?", username, username)` (read
// directly from QuantumNous/new-api's model/user.go), and the official web
// frontend labels the same field "Username or Email"
// (web/src/features/auth/sign-in/components/user-auth-form.tsx). So callers
// (LoginDialog.tsx) may put either kind of value in this field.
export interface NewApiLoginInput {
  username: string
  password: string
  turnstileToken?: string
}

export interface NewApiTwoFactorLoginInput {
  flowToken: string
  code: string
}

// RECON (docs/RECON-new-api.md section A) confirms /api/user/register wants
// username *and* email as separate fields. An earlier revision defaulted
// username to the email address, which broke real registration attempts:
// new-api enforces uniqueness on username independently of email (confirmed
// against QuantumNous/new-api's model.User struct tag --
// Username string `gorm:"unique;index" validate:"max=20"` -- and
// controller/user.go's Register handler, which rejects a collision with
// i18n key user.exists, "Username already exists..."), so two different
// people whose emails both happen to get used as a username, or the same
// person retrying after an interrupted attempt, collide on a field the user
// never chose or saw. RegisterDialog.tsx now collects a real, distinct
// username, so this is required rather than derived.
export interface NewApiRegisterInput {
  email: string
  password: string
  /** Present when the service reports email verification is enabled. */
  verificationCode?: string
  username: string
  affCode?: string
}

// POST /api/user/reset's wire shape (PasswordResetRequest in
// controller/misc.go): email plus the opaque token embedded in the emailed
// reset link's `token=` query parameter. Deliberately has no password field
// -- see resetPassword()'s own comment below for why: new-api generates the
// new password itself and hands it back in the response.
//
// Read directly from QuantumNous/new-api's upstream `main` branch (commit
// pushed 2026-08-09), the same methodology already used for
// NewApiRegisterInput above, not yet exercised against the live xm.solov.cc
// instance. The same version-drift caveat RECON already flags applies here
// too (docs/RECON-new-api.md section C.5 -- the production instance is
// pinned to a customized rc.22 branch that can differ from upstream): if
// that branch turns out to accept a client-chosen password, this type and
// resetPassword() both need revisiting.
export interface NewApiResetPasswordInput {
  email: string
  token: string
}

// Safe to cross the IPC boundary: no access_token, no refresh cookie.
export interface NewApiLoginResult {
  account: NewApiAccountProfile
  accessExpiresAt: string | null
}

/**
 * Codex 启动通道的通行票（codex-desktop-startup-route.ts）。只在主进程里用，从不跨 IPC、不进日志：
 * 拿着它的人在有效期内能开那条只通 ab.chatgpt.com 的通道。
 */
export interface NewApiCodexStartupTicket {
  ticket: string
  expiresInSeconds: number
}

export interface NewApiSessionState {
  authenticated: boolean
  account: NewApiAccountProfile | null
}

export interface NewApiBalance {
  quota: number
  usedQuota: number
  quotaPerUnit: number
  quotaDisplayType: string
  usdExchangeRate: number
  displayAmount: number
}

// GET /api/user/self's full DTO for the 个人中心 (account center) profile tab
// (W4a). Deliberately a *separate* type from NewApiAccountProfile above
// rather than an extension of it: that type's shape is load-bearing for
// login/session/balance call sites and their existing tests, and this one
// exists purely to carry the richer read-only fields those flows never
// needed. Confirmed field-for-field against QuantumNous/new-api's
// buildSelfUserData (controller/user.go) -- read at both the `main` branch
// and the exact v1.0.0-rc.22 / v1.0.0-rc.24 tags (byte-identical across all
// three), the latter two bracketing xm.solov.cc's own pinned version.
// Excludes every field buildSelfUserData returns that this app has no use
// for yet (github_id/discord_id/oidc_id/wechat_id/telegram_id/linux_do_id,
// setting, stripe_customer, sidebar_modules, permissions) and the
// commission-history fields (aff_quota/aff_history_quota) the 邀请 tab
// deliberately defers to a later wave -- I3-style minimal surface, not an
// oversight.
export interface NewApiAccountProfileDetail {
  userId: number
  username: string
  displayName: string | null
  email: string | null
  group: string | null
  quota: number
  usedQuota: number
  requestCount: number
  affCode: string | null
  /** Number of users this account has referred -- shown on the 邀请 tab. */
  affCount: number
  /** Pending referral quota that can be transferred into wallet balance. */
  affQuota: number
  /** Lifetime referral quota earned by this account. */
  affHistoryQuota: number
  /** Effective referral rebate rate, in percent. */
  affRebateRatePercent?: number
  /** Referred users visible to the account owner. */
  invitees?: Array<{ userId: number; email: string; username: string; createdAt: string | null; totalRebate: number }>
}

export interface NewApiTopupPaymentMethod {
  name: string
  type: string
  provider: 'epay' | 'stripe' | 'creem' | 'waffo' | 'waffo-pancake'
  color: string | null
  icon: string | null
  minTopup: number
  /** 仅历史站。付款前用本次读到的币种跟先前显示的规则核对。 */
  currency?: string | null
}

export interface NewApiTopupInfo {
  onlineTopupEnabled: boolean
  stripeTopupEnabled: boolean
  creemTopupEnabled: boolean
  waffoPancakeTopupEnabled: boolean
  redemptionEnabled: boolean
  paymentComplianceConfirmed: boolean
  paymentComplianceTermsVersion: string | null
  paymentMethods: NewApiTopupPaymentMethod[]
  minTopup: number
  amountOptions: number[]
  discounts: Record<string, number>
  // Set only by accounts whose tiers are the amount paid: the balance credited is
  // amount × creditMultiplier. Absent = the tier is the amount credited (new-api).
  creditMultiplier?: number
  /** 历史站在同一份规则里给出的手续费率。 */
  rechargeFeeRate?: number
  /** 从这个金额起，按倍数算不出准确的实付或到账。缺省 = 都算得准。 */
  creditUnknownFrom?: number
  topupLink: string | null
}

export interface NewApiTopupAmountInput {
  amount: number
}

export interface NewApiTopupAmountQuote {
  amount: number
  payableAmount: number
}

export interface NewApiTopupPaymentInput extends NewApiTopupAmountInput {
  paymentMethod: string
}

export interface NewApiPaymentFormField {
  name: string
  value: string
}

export interface NewApiPaymentForm {
  action: string
  allowedOrigin: string
  method: 'POST'
  fields: NewApiPaymentFormField[]
  tradeNo: string | null
}

/** Stripe 充值只有付款链接。tradeNo 是 null = 没认出是哪一单，查不了结果，不能打开付款页。 */
export type NewApiStripeTopupCheckout = Extract<NewApiSubscriptionCheckout, { kind: 'url' }>

export interface NewApiTopupOrdersQuery {
  page?: number
  pageSize?: number
  keyword?: string
}

export type NewApiTopupOrderStatus = 'pending' | 'success' | 'failed' | 'expired' | 'unknown'

/**
 * 付款状态之外，把「没付成」和「付了但没到账」分开。
 * processing：钱已收到，正在入账。review：入账没成或分不清收没收到钱，不能当成没付。
 */
export type PaymentOrderProgress = NewApiTopupOrderStatus | 'processing' | 'review'

export interface NewApiTopupOrder {
  id: number
  amount: number
  money: number
  /** 历史站每笔订单自己的实付币种。实付资料不完整时为 null。 */
  paidCurrency?: string | null
  tradeNo: string
  paymentMethod: string
  paymentProvider: string
  createdAt: string
  completedAt: string | null
  status: NewApiTopupOrderStatus
  /** 收款和到账分两步的账号才有：钱收到了、还没到账的停在哪一步。缺省 = 没有要另外说明的。 */
  settlement?: 'processing' | 'review'
  /** 退款走到哪一步，只有历史账号会给。这时 status 仍是 unknown，旧界面照旧。 */
  refund?: 'refunding' | 'partially-refunded' | 'refunded'
  /** 充值还是买套餐，只有历史账号会给。 */
  kind?: 'balance' | 'subscription'
}

export interface NewApiTopupOrdersPage {
  page: number
  pageSize: number
  total: number
  orders: NewApiTopupOrder[]
}

export interface NewApiRedemptionResult {
  quotaAdded: number
  type?: 'balance' | 'subscription' | 'concurrency'
}

export interface NewApiAffiliateTransferInput {
  quota: number
}

export interface NewApiSubscriptionPlan {
  id: number
  title: string
  subtitle: string
  priceAmount: number
  currency: string
  durationUnit: 'year' | 'month' | 'day' | 'hour' | 'custom'
  durationValue: number
  customSeconds: number
  allowBalancePay: boolean
  allowWalletOverflow: boolean
  maxPurchasePerUser: number
  totalAmount: number | null
  upgradeGroup: string
  downgradeGroup: string
  quotaResetPeriod: 'never' | 'daily' | 'weekly' | 'monthly' | 'custom'
  quotaResetCustomSeconds: number
  stripePriceId: string | null
  creemProductId: string | null
  waffoPancakeProductId: string | null
}

export type NewApiBillingPreference =
  | 'subscription_first'
  | 'wallet_first'
  | 'subscription_only'
  | 'wallet_only'

export type NewApiSubscriptionPaymentProvider = 'epay' | 'stripe' | 'creem' | 'waffo-pancake'

export interface NewApiSubscriptionPaymentInput {
  planId: number
  provider: NewApiSubscriptionPaymentProvider
  paymentMethod?: string
}

export interface CheckoutPayable {
  amount: number
  currency: string
}

export type NewApiSubscriptionCheckout =
  | {
      kind: 'form'
      form: NewApiPaymentForm
      tradeNo: string | null
      expiresAt: string | null
    }
  | {
      kind: 'url'
      url: string
      tradeNo: string | null
      expiresAt: string | null
      payable?: CheckoutPayable
    }
  // Only the history-account backend answers some channels (WeChat Native)
  // with a code to scan; new-api subscription checkout never does.
  | ({
      kind: 'qrcode'
      code: string
      tradeNo: string | null
      expiresAt: string | null
    } & (
      | { amount: number; currency: string; payable?: CheckoutPayable; priceUnknown?: never }
      | { priceUnknown: true; amount?: never; currency?: never; payable?: never }
    ))

export interface SubscriptionQuotaPeriod {
  period: 'daily' | 'weekly' | 'monthly'
  limit: number | null
  limitState: 'limited' | 'unlimited' | 'unknown'
  used: number | null
  windowStartedAt: string | null
}

export interface NewApiSubscription {
  id: number
  planId: number
  status: string
  source: string
  amountTotal: number | null
  amountUsed: number | null
  /** Independent concurrent USD limits, never summed into a lifetime quota. */
  quotaPeriods?: SubscriptionQuotaPeriod[]
  groupName?: string
  startedAt: string
  endsAt: string
  nextResetAt: string | null
}

export interface NewApiSubscriptionSelf {
  billingPreference: NewApiBillingPreference | null
  /** 展示用的默认值不能用来推断本次扣费来源。 */
  billingDataIncomplete?: true
  activeSubscriptions: NewApiSubscription[]
  allSubscriptions: NewApiSubscription[]
}

export interface NewApiSubscriptionPurchaseResult {
  purchased: true
}

export interface NewApiDisplayNameUpdateInput {
  displayName: string
}

export interface NewApiProfileUpdateResult {
  updated: true
}

export interface NewApiLoginSession {
  sid: string
  current: boolean
  loginMethod: string
  ip: string
  userAgent: string
  createdAt: string
  lastActiveAt: string
  expiresAt: string
}

export interface NewApiRevokeLoginSessionResult {
  revokedSid: string
  current: boolean
}

export interface NewApiRevokeOtherLoginSessionsResult {
  revokedCount: number
}

export interface NewApiAccountUsageQuery {
  /** 1-based; matches new-api's `p` query parameter. */
  page?: number
  /** Server clamps to 100 regardless of what is sent (common/page_info.go). */
  pageSize?: number
  type?: number
  startTimestamp?: number
  endTimestamp?: number
  modelName?: string
  tokenName?: string
  group?: string
  requestId?: string
  upstreamRequestId?: string
  /** Sub2API: inclusive calendar dates interpreted in the explicit IANA timezone. */
  startDate?: string
  endDate?: string
  timezone?: string
  apiKeyId?: number
  groupId?: number
  billingType?: 0 | 1
  /**
   * 只要合计（/api/log/self/stat），不查明细那一页：首页余额卡只用 `stats.quota`，
   * 明细那一下在服务端还要把日志总条数数一遍（性能体检第 10 条）。返回的页里
   * records 为空、total 为 0，只有 stats 是真的。只有星芒账号认它。
   */
  statsOnly?: boolean
  /**
   * 只要明细那一页，不要合计：画布跑完按请求号对实扣（画布完善第 2b 条第 3 步）只看明细，
   * 合计那一下白白把这段时间的日志再加一遍。返回的页里 stats 全是 0。只有星芒账号认它。
   */
  recordsOnly?: boolean
  /** 同步出图按响应号核账。缺页、丢行或金额不明确时，不用列表展示的缺省值。 */
  requireCompleteRequest?: boolean
}

export interface NewApiAccountUsageStreamStatus {
  status: string
  endReason: string
  errorCount: number
  endError: string
  errors: string[]
}

export interface NewApiAccountUsageDetails {
  cacheTokens: number
  cacheCreationTokens: number
  cacheCreationTokens5m: number
  cacheCreationTokens1h: number
  firstResponseTimeMs: number | null
  reasoningEffort: string
  modelRatio: number | null
  completionRatio: number | null
  modelPrice: number | null
  groupRatio: number | null
  userGroupRatio: number | null
  cacheRatio: number | null
  cacheCreationRatio: number | null
  cacheCreationRatio5m: number | null
  cacheCreationRatio1h: number | null
  billingMode: string
  matchedTier: string
  upstreamModelName: string
  streamStatus: NewApiAccountUsageStreamStatus | null
  /** USD per million tokens, before group/user ratios; absent when unavailable. */
  unitPrices?: NewApiAccountUsageUnitPrices
  pricingTiers?: NewApiAccountUsagePricingTier[]
  /** Server-reported cost components in USD, not token unit prices. */
  costs?: {
    input: number | null
    output: number | null
    cacheRead: number | null
    cacheCreation: number | null
    total: number | null
    actual: number | null
    imageInput?: number | null
    imageOutput?: number | null
  }
  billingType?: 'balance' | 'subscription' | null
  /** Only for a subscription charge. Sub2API reports its group name instead of a plan title. */
  subscriptionPlanTitle?: string
  longContextBillingApplied?: boolean | null
  serviceTier?: string
  imageInputTokens?: number
  imageOutputTokens?: number
  imageCount?: number
  imageSize?: string
}

// One row of GET /api/log/self's `items` array. This remains an explicit
// customer-facing whitelist: `other` itself, channel/admin data, IP and audit
// fields never cross IPC.
export interface NewApiAccountUsageRecord {
  id: number
  /** ISO 8601, converted from the wire's Unix-seconds Log.CreatedAt. */
  createdAt: string
  /** Log.Type: 0 unknown, 1 topup, 2 consume, 3 manage, 4 system, 5 error, 6 refund, 7 login. */
  type: number
  modelName: string
  promptTokens: number
  completionTokens: number
  /** Integer quota units, same convention as NewApiBalance.quota. */
  quota: number
  isStream: boolean
  tokenName: string
  group: string
  useTimeSeconds: number
  content: string
  requestId: string
  upstreamRequestId: string
  details: NewApiAccountUsageDetails
}

export interface NewApiAccountUsageStats {
  quota: number
  rpm: number | null
  tpm: number | null
}

export interface NewApiAccountUsagePage {
  page: number
  pageSize: number
  total: number
  records: NewApiAccountUsageRecord[]
  stats: NewApiAccountUsageStats
  dateRange?: { startDate: string; endDate: string; timezone: string }
}

export interface NewApiAccountDashboardQuery {
  startTimestamp: number
  endTimestamp: number
  /** 跨度再长也按小时分桶，调用方自己按本地日合。缺省按跨度定：一天以内按小时，更长按 UTC 日。 */
  hourly?: boolean
}

// Parsed row is kept as an internal intermediate so malformed upstream rows
// can be discarded before they reach the aggregate. It is exported only for
// parser tests; NewApiAccountDashboardData never exposes this shape.
export interface NewApiAccountDashboardRecord {
  createdAt: number
  modelName: string
  tokenUsed: number
  count: number
  quota: number
}

export interface NewApiAccountDashboardMetric {
  quota: number
  count: number
  tokens: number
}

export interface NewApiAccountDashboardBucket extends NewApiAccountDashboardMetric {
  timestamp: number
  models: Record<string, NewApiAccountDashboardMetric>
}

export interface NewApiAccountDashboardModelTotal extends NewApiAccountDashboardMetric {
  model: string
}

// Customer-facing aggregate for GET /api/data/self. The upstream row also
// contains user identity fields; only bounded chart dimensions and metrics
// cross IPC. Keeping aggregation here prevents the renderer from retaining a
// large raw response and makes the IPC payload deterministic.
export interface NewApiAccountDashboardData {
  startTimestamp: number
  endTimestamp: number
  buckets: NewApiAccountDashboardBucket[]
  models: NewApiAccountDashboardModelTotal[]
  quota: number
  count: number
  tokens: number
  discardedCount: number
  /** Summary-only results are all-time, independent of the requested interval. */
  coverage?: 'range' | 'all-time-summary'
}

export interface NewApiAccountTaskQuery {
  page?: number
  pageSize?: number
  platform?: string
  taskId?: string
  status?: string
  action?: string
  startTimestamp?: number
  endTimestamp?: number
}

// Customer-facing whitelist for GET /api/task/self. The wire record also
// contains user_id, channel_id, username, data and arbitrary properties; none
// of those fields cross IPC. Only the two documented model-name properties
// are extracted below.
export interface NewApiAccountTaskRecord {
  id: number
  taskId: string
  platform: string
  group: string
  quota: number
  action: string
  status: string
  failReason: string
  resultUrl: string
  submitAt: string
  startAt: string
  finishAt: string
  progress: string
  originModelName: string
  upstreamModelName: string
}

export interface NewApiAccountTaskPage {
  page: number
  pageSize: number
  total: number
  tasks: NewApiAccountTaskRecord[]
}

export interface NewApiAccountKeysQuery {
  /** 1-based; matches new-api's `p` query parameter, same convention as NewApiAccountUsageQuery. */
  page?: number
  /** Server clamps to 100 regardless of what is sent (common/page_info.go). */
  pageSize?: number
  /**
   * Name/group filter for the key page's search (#495). Never sent to either
   * backend: the IPC handler walks every page and filters in the main process
   * (account-key-quota.ts searchAccountKeys), so listKeys ignores it.
   */
  keyword?: string
}

// One row of GET /api/token/'s `items` array (model.Token, model/token.go),
// confirmed field-for-field against QuantumNous/new-api's controller/token.go
// (GetAllTokens/DeleteToken handlers) and model/token.go at both the `main`
// branch and the exact v1.0.0-rc.24 tag xm.solov.cc is pinned to
// (byte-identical between the two for every field read here).
//
// Deliberately a strict metadata whitelist -- I3. The wire response also
// carries user_id/model_limits_enabled/model_limits/allow_ips/
// cross_group_retry, none of which the list view needs. The `key` field is
// accepted only when it matches new-api's exact long-key mask shape; an
// accidental plaintext response is discarded before this DTO crosses IPC.
export interface NewApiAccountKey {
  id: number
  name: string
  /** Server-masked display value; never the full plaintext secret. */
  maskedKey: string
  group: string
  /** common.TokenStatus* (model/token.go): 1 enabled, 2 disabled, 3 expired, 4 exhausted. */
  status: number
  remainQuota: number
  unlimitedQuota: boolean
  usedQuota: number
  /** ISO 8601, converted from the wire's Unix-seconds Token.CreatedTime. */
  createdAt: string
  /** ISO 8601, or null when the wire's Token.ExpiredTime is the "never expires" sentinel (-1) or otherwise non-positive. */
  expiredAt: string | null
  /** ISO 8601, or null when the wire's Token.AccessedTime is its zero value (never used yet). */
  accessedAt: string | null
}

export interface NewApiAccountKeysPage {
  page: number
  pageSize: number
  total: number
  keys: NewApiAccountKey[]
}

// 个人中心 Key 管理的「添加」入参(老板需求 2026-08-10)。字段对齐
// POST /api/token/ (controller/token.go AddToken, rc.24):名称服务端上限
// 50 字符;remainQuota 是 quota 单位(美元换算由渲染层用 quotaPerUnit 完成,
// 与余额显示同一来源);expiredTime 为 Unix 秒,-1 = 永不过期(服务端哨兵)。
export interface NewApiAccountKeyCreateInput {
  name: string
  group: string
  remainQuota: number
  unlimitedQuota: boolean
  expiredTime: number
}

export interface NewApiAccountKeyUpdateInput extends NewApiAccountKeyCreateInput {
  id: number
}

export interface NewApiChangePasswordInput {
  originalPassword: string
  newPassword: string
}

/**
 * Where a password change stands, reported to the caller that keeps 记住密码
 * in step (ipc/handlers/account.ts, N6) every time it moves. 'unconfirmed':
 * the change went out and no definite answer came back, so the server may
 * well have stored the new password already. 'refused': the server answered
 * that it stored nothing. 'changed': the server answered that it stored the
 * new password -- which stays true even if this call still fails afterwards
 * because the login moved on. No report at all: the change never went out.
 */
export type NewApiPasswordChangeOutcome = 'unconfirmed' | 'refused' | 'changed'

// Deliberately minimal -- I3. The server's actual response to a successful
// password change carries a fresh access_token (see
// parseChangePasswordResponseData's comment for what that is for); it must
// never cross the IPC boundary into the renderer, so this is the only field
// worth exposing here.
export interface NewApiChangePasswordResult {
  /** Always true when this promise resolves -- a failed change rejects instead of resolving false. */
  changed: true
}

export interface NewApiProvisionCliKeyInput {
  name?: string
  group?: string
  remainQuota?: number
  unlimitedQuota?: boolean
  expiredTime?: number
  /**
   * Always create a new key with exactly these settings instead of reusing a
   * usable one in the group. Used when a revoked key's limits must carry over
   * to its replacement: reusing an unlimited sibling would drop them.
   */
  fresh?: boolean
  /**
   * AI 对话签的 Key 叫「用户名-分组-对话」，跟同分组命令行工具的「用户名-分组」分开，额度上限互不牵连
   * （yoyo 10-16 选的）。缺省 = 命令行工具或画图技能的 Key。
   */
  purpose?: 'chat'
  /**
   * Keys whose plaintext this machine already holds in its encrypted cache.
   * When the key picked for reuse below is one of them, its cached plaintext is
   * returned instead of revealing it again: POST /api/token/:id/key sits behind
   * CriticalRateLimit, shared per client IP with login and session refresh (see
   * listGroupModels). The pick itself still comes from the fresh listing, so a
   * key disabled, used up or replaced on the web is never handed back from the
   * cache. 缺省 = 照旧取明文。
   */
  knownKeys?: readonly NewApiKnownCliKey[]
}

export interface NewApiKnownCliKey {
  id: number
  key: string
}

// The plaintext key is meant to flow straight into a CLI config write (I3
// same-origin principle); this client never persists it itself.
export interface NewApiCliKeyResult {
  id: number
  name: string
  key: string
}

// Extends RelayBackendClient (relay-backend.ts) -- this is the first (and
// today, only) relay backend implementation, so createNewApiClient() below
// hands back an object satisfying both. The three methods declared only here
// (isAuthenticated/refreshAccessToken/getPersistableSession) have no caller
// outside this file and its own tests, so they stay off the shared contract
// per relay-backend.ts's own "add a method only once a real consumer needs
// it" rule.
export interface NewApiClientService extends RelayBackendClient {
  getStatus(): Promise<NewApiAccountStatus>
  getLegalDocument(kind: NewApiLegalDocumentKind): Promise<NewApiLegalDocument>
  // Public, unauthenticated endpoint that /api/user/register's
  // verification_code field depends on -- see register() below. Resolves on
  // success and rejects with the server's own (already sanitized) message
  // otherwise, the same as register().
  sendEmailVerification(email: string): Promise<void>
  // Public, unauthenticated endpoint (GET /api/reset_password) that always
  // resolves the same way whether or not the address has an account --
  // confirmed directly from QuantumNous/new-api's SendPasswordResetEmail
  // handler (see this method's own implementation comment for the exact
  // mechanism). Anti-enumeration: a caller can never learn from this call
  // alone whether an email is registered.
  sendPasswordResetEmail(email: string): Promise<void>
  // Public, unauthenticated endpoint (POST /api/user/reset) that completes a
  // reset started by sendPasswordResetEmail above. NOT a "choose your own
  // password" call -- see NewApiResetPasswordInput's and this method's own
  // implementation comment for why: the server verifies the emailed token
  // and, on success, generates and returns a brand-new password itself.
  resetPassword(input: NewApiResetPasswordInput): Promise<NewApiResetPasswordResult>
  register(input: NewApiRegisterInput): Promise<void>
  login(input: NewApiLoginInput): Promise<NewApiLoginResult>
  // Second step after login() threw NewApiTwoFactorRequiredError.
  completeTwoFactorLogin(input: NewApiTwoFactorLoginInput): Promise<NewApiLoginResult>
  // Local only: drops the in-memory session and nothing else. Saved-account
  // switching and discarded login/restore candidates call this too, and those
  // credentials must stay valid on the server -- see endServerSession below.
  logout(): void
  // Best-effort POST /api/user/auth/logout for the explicit "退出登录" only.
  // Never rejects and never touches the local session; see the implementation.
  endServerSession(): Promise<void>
  // Same best-effort revocation for a stored credential this client does not
  // hold: the realm service ends a same-account session a fresh login just
  // replaced. Never rejects and never touches this client's own session.
  endPersistedServerSession(persisted: NewApiPersistableSession): Promise<void>
  isAuthenticated(): boolean
  getSessionState(): NewApiSessionState
  getBalance(): Promise<NewApiBalance>
  getTopupInfo(): Promise<NewApiTopupInfo>
  quoteTopupAmount(input: NewApiTopupAmountInput): Promise<NewApiTopupAmountQuote>
  createTopupPayment(input: NewApiTopupPaymentInput, beforeOrder?: () => void): Promise<NewApiPaymentForm | NewApiStripeTopupCheckout>
  listTopupOrders(input?: NewApiTopupOrdersQuery): Promise<NewApiTopupOrdersPage>
  redeemTopupCode(code: string): Promise<NewApiRedemptionResult>
  transferAffiliateQuota(input: NewApiAffiliateTransferInput): Promise<void>
  listSubscriptionPlans(): Promise<NewApiSubscriptionPlan[]>
  getSubscriptionSelf(): Promise<NewApiSubscriptionSelf>
  updateSubscriptionPreference(preference: NewApiBillingPreference): Promise<NewApiBillingPreference>
  createSubscriptionPayment(input: NewApiSubscriptionPaymentInput, beforeOrder?: () => void): Promise<NewApiSubscriptionCheckout>
  purchaseSubscriptionWithBalance(planId: number, beforeOrder?: () => void): Promise<NewApiSubscriptionPurchaseResult>
  // GET /api/user/self, parsed into the richer NewApiAccountProfileDetail DTO
  // for the 个人中心 profile/邀请 tabs (W4a). Deliberately does *not* also call
  // GET /api/status the way getBalance() above does: that would duplicate a
  // network round trip just to recompute a USD conversion this method's
  // callers can already get for free from the existing getBalance() result
  // (both ultimately read the same /api/user/self quota/used_quota fields).
  getProfile(): Promise<NewApiAccountProfileDetail>
  updateDisplayName(input: NewApiDisplayNameUpdateInput): Promise<NewApiProfileUpdateResult>
  // GET /api/log/self, paginated. `input` omitted or with omitted fields
  // falls back to new-api's own server-side defaults (page 1, page size 10 --
  // common/page_info.go's GetPageQuery).
  getUsage(input?: NewApiAccountUsageQuery): Promise<NewApiAccountUsagePage>
  // GET /api/data/self, scoped server-side to the authenticated user.
  getDashboard(input: NewApiAccountDashboardQuery): Promise<NewApiAccountDashboardData>
  // GET /api/task/self, scoped server-side to the authenticated user.
  getTasks(input?: NewApiAccountTaskQuery): Promise<NewApiAccountTaskPage>
  // GET /api/token/, paginated exactly like getUsage above (same
  // common/page_info.go PageInfo envelope). Feeds the 个人中心 Key 管理 tab
  // (W4b) -- see NewApiAccountKey's own doc comment for the I3 field
  // whitelist this applies on the way out.
  listKeys(input?: NewApiAccountKeysQuery): Promise<NewApiAccountKeysPage>
  listUsableGroups(): Promise<NewApiUsableGroup[]>
  // GET /api/user/models?group= (controller/user.go GetUserModels, rc.44):
  // the models one group enables, read with the login session rather than a
  // key. chat-credential-coordinator.ts lists the chat menu with it.
  listGroupModels(group: string): Promise<string[]>
  // GET /api/pricing with the login session: per-model prices and this
  // account's group ratios. canvas-price-snapshot.ts prices 「预计约 $x」 with it.
  getModelPricing(): Promise<NewApiModelPricing>
  revealKey(id: number): Promise<string>
  // DELETE /api/token/:id. Destructive and immediate: any CLI config or
  // canvas session currently holding this key's plaintext stops working the
  // instant this resolves -- there is no undo. Scoped server-side to the
  // caller's own tokens (DeleteTokenById takes the authenticated userId,
  // controller/token.go), so an id belonging to another account fails rather
  // than silently no-op-ing. Plaintext reveal is a separate, explicit IPC
  // action; this destructive path remains guarded by confirm-before-revoke.
  revokeKey(id: number): Promise<void>
  // POST /api/token/ (AddToken). Response carries only {success,message} --
  // no id, no key (RECON 坑1) -- so the caller refreshes the list to see the
  // new row; nothing here needs the id.
  createKey(input: NewApiAccountKeyCreateInput): Promise<void>
  // GET /api/token/:id then PUT /api/token/ -- read-modify-write, NOT a
  // partial patch: rc.24's UpdateToken (controller/token.go) overwrites
  // name/expired_time/remain_quota/unlimited_quota/model_limits_enabled/
  // model_limits/allow_ips/group/cross_group_retry wholesale from the
  // request body, so every field this app does not edit must be read first
  // and sent back verbatim -- otherwise a simple rename would silently wipe
  // the key's model limits and group. Verified against the exact
  // v1.0.0-rc.24 tag xm.solov.cc is pinned to.
  updateKey(input: NewApiAccountKeyUpdateInput): Promise<void>
  // PUT /api/token/?status_only=true with {id, status: 1} -- the request the
  // web's own 令牌管理 「启用」 sends. With status_only, UpdateToken
  // (controller/token.go, checked against the v1.0.0-rc.44 and rc.51 tags)
  // copies nothing but status onto the stored record, so unlike updateKey no
  // other field has to be read back and resent. It reads the record first all
  // the same, for a different reason -- see enableKey's own comment.
  enableKey(id: number): Promise<void>
  // POST /api/verify (the original password for a one-time proof), then
  // PUT /api/user/self with {password, original_password} and that proof in
  // X-Security-Proof -- rc.40, which xm.solov.cc runs, refuses the PUT without
  // it; rc.24 did not ask. Read from v1.0.0-rc.40 and rc.44
  // (controller/user.go's UpdateSelf handler, middleware/
  // secure_verification.go's RequireSecurityProof, service/auth_session.go's
  // AdvanceCurrentSessionToUserVersion). See
  // parseChangePasswordResponseData's own comment for exactly what happens
  // to *this* session afterward (short version: it keeps working, no
  // re-login needed) versus every *other* session (signed out immediately,
  // new-api's own security response to a password change). onOutcome hears
  // where the change itself stands (NewApiPasswordChangeOutcome).
  changePassword(input: NewApiChangePasswordInput, onOutcome?: (outcome: NewApiPasswordChangeOutcome) => void): Promise<NewApiChangePasswordResult>
  listLoginSessions(): Promise<NewApiLoginSession[]>
  revokeLoginSession(sid: string): Promise<NewApiRevokeLoginSessionResult>
  revokeOtherLoginSessions(): Promise<NewApiRevokeOtherLoginSessionsResult>
  provisionCliKey(input?: NewApiProvisionCliKeyInput): Promise<NewApiCliKeyResult>
  // Main-process-only. Asks the xm tunnel service (not new-api) for a pass the
  // Codex startup tunnel presents; see issueCodexStartupTicket below for why a
  // refusal there never signs the account out.
  issueCodexStartupTicket(): Promise<NewApiCodexStartupTicket>
  // Main-process-only. Lends the two auth headers of the current session to
  // one request to another Xingmang service (the bucket download ticket
  // service, desktop-bucket-ticket.ts). When that service rejects them it is
  // treated as an expired access token: refreshed once and asked again; a
  // second rejection is returned as is and never signs the account out.
  withServiceAuthorization<T>(call: (headers: Readonly<Record<string, string>>) => Promise<T>, rejected: (result: T) => boolean): Promise<T>
  // Exchanges the captured refresh cookie for a new access_token. Every
  // authenticated call already retries through this same path once on a 401
  // (see withSession below); exposed directly too for a caller that wants to
  // proactively refresh ahead of a call it knows is coming.
  refreshAccessToken(): Promise<void>
  // Main-process-only (never serialize across IPC -- see
  // NewApiPersistableSession's own doc comment). Lets a host app (main.ts)
  // read out what to persist right after login, independent of the
  // onSessionChange push hook -- e.g. to do an initial write without having
  // to thread the callback through every call site.
  getPersistableSession(): NewApiPersistableSession | null
  /** Main-process-only ownership intent revision, including pending login/switch attempts. */
  getSessionRevision(): number
  // Re-establishes a session from a persisted {userId, cookies} pair captured
  // by a previous run (a saved login from the account vault), by spending the
  // refresh cookie for a fresh access_token and then re-fetching the profile
  // (a persisted session never carries a profile snapshot -- see
  // NewApiPersistableSession). Resolves false -- session stays unauthenticated,
  // caller should discard the saved login -- when the credential is
  // definitively dead (server says 401, or the input fails basic shape
  // checks). Rethrows for anything else (network/timeout/unexpected server
  // response), so a caller can tell "this credential is gone" apart from
  // "couldn't reach the server this time" and keep the login for a later retry
  // in the latter case (task requirement: 恢复失败/过期一律干净降级为未登录，
  // 不报错卡启动 -- "failed" and "expired" are handled differently on purpose).
  // No-ops (returns true) if a session already exists.
  restoreSession(persisted: NewApiPersistableSession): Promise<boolean>
  /** Validates a saved target before replacing the active account. Failure preserves it. */
  switchSession(persisted: NewApiPersistableSession): Promise<boolean>
}

// Thrown when the server responds 401 on an authenticated call. Kept
// distinguishable from generic failures so a caller (or a future silent-
// refresh loop) can special-case "session is gone" from "request failed".
export class NewApiAuthenticationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NewApiAuthenticationError'
  }
}

// 服务器回 401 时是哪个请求、回的 code（AUTH_SESSION_REVOKED、AUTH_TOKEN_EXPIRED 这类），只给「登录结束」
// 那一行日志用。挂在 WeakMap 里不加字段，理由同 request-diagnostics.ts：错误会交给渲染层、被测试按字段比对。
const authRefusals = new WeakMap<NewApiAuthenticationError, { request: string; code: string | null }>()

// code 是服务器回的，外部可控：认得出的短串才记，免得往日志里塞任意内容。
const serverCodePattern = /^[A-Z][A-Z0-9_]{0,63}$/

function authRefusal(label: string, envelope: Record<string, unknown> | null, message: string): NewApiAuthenticationError {
  const error = new NewApiAuthenticationError(message)
  const code = envelope && typeof envelope.code === 'string' && serverCodePattern.test(envelope.code) ? envelope.code : null
  authRefusals.set(error, { request: label, code })
  return error
}

/** Only emitted by the password login endpoint after a definitive rejection. */
export class NewApiLoginRejectedError extends NewApiAuthenticationError {
  constructor() {
    super('账号或密码错误，请检查后重试')
    this.name = 'NewApiLoginRejectedError'
  }
}

// 渲染层按这几句原文认出两步验证的各个分支（electron 不 import src，那边有意重复一份）。
// 第一句与改造前抛的原文一字不差：旧界面（已冻结）照旧只看到这句报错。
export const twoFactorRequiredMessage = '此账号需要双重验证，请先完成验证'
export const twoFactorUnsupportedMessage = '此账号需要双重验证，客户端暂不支持这种验证方式'
export const twoFactorExpiredMessage = '验证已超时，请重新输入密码登录'
export const twoFactorInvalidCodeMessage = '验证码错误或已过期，请输入验证器中的最新验证码后重试'
export const twoFactorRateLimitedMessage = '尝试过于频繁，请稍后重试'

// 只读数据的那几样（用量看板、调用明细、异步任务、密钥列表）续期成功后还被回 401 时上屏的话。
// 不能带「401」「请重新登录」「登录已过期」：渲染层按这些字把它认成登录失效，又叫人去重新登录。
export const readRefusedAfterRefreshMessage = '服务器拒绝了该项查询，但登录仍然有效，无需重新登录。请稍后重试；如仍无法查询，请在「反馈与客服」页将报告发送给客服。'

/**
 * Password accepted, second factor still owed. The flow token is the only
 * thing that can finish this login, so it lives in a private field: neither
 * the message, JSON.stringify nor a structured-clone across IPC carries it.
 */
export class NewApiTwoFactorRequiredError extends Error {
  readonly #flowToken: string
  readonly expiresAt: number
  constructor(flowToken: string, expiresAt: number) {
    super(twoFactorRequiredMessage)
    this.name = 'NewApiTwoFactorRequiredError'
    this.#flowToken = flowToken
    this.expiresAt = expiresAt
  }
  get flowToken(): string { return this.#flowToken }
}

/** The server no longer knows the flow token: the password step must be redone. */
export class NewApiTwoFactorExpiredError extends Error {
  constructor() {
    super(twoFactorExpiredMessage)
    this.name = 'NewApiTwoFactorExpiredError'
  }
}

/**
 * 受限网络（校园网常见）下的失败不再统一冒一句「请求失败」：reason 是排查用的
 * 分类，message 已经是能直接上屏的中文，detail 只是给日志留一句现场。summary 缺省
 * 照 reason 那句；同一类里要换说法的（代理要账号密码）由调用方给。
 */
export class NewApiNetworkError extends Error {
  constructor(readonly reason: NetworkFailureReason, detail?: string, summary: string = networkFailureMessages[reason], readonly failureCode: string | null = null) {
    super(detail ? `${summary}（${detail}）` : summary)
    this.name = 'NewApiNetworkError'
  }
}

// 读完了 407 或 401/403 认证页，找回密码时不能因为改了提示就自动再发一次临时密码。
// 只有状态码还不够，正文中途断开的重试规则不变。
export class NewApiLoginAuthResponseError extends NewApiNetworkError {
  constructor(reason: 'proxy' | 'intercepted') {
    super(reason, undefined, networkAuthenticationMessage)
  }
}

export class NewApiSessionChangedError extends Error {
  constructor() {
    super('账号已切换，本次请求结果已丢弃，请重试')
    this.name = 'NewApiSessionChangedError'
  }
}

class NewApiCredentialPersistenceError extends Error {
  constructor() {
    super('登录凭据已更新，但安全存储保存失败，请重试')
    this.name = 'NewApiCredentialPersistenceError'
  }
}

interface InternalSession {
  accessToken: string
  userId: number
  cookies: string[]
  profile: NewApiAccountProfile
}

// UNLIKE every other exported type in this file, this one must never cross
// the IPC boundary into the renderer (it carries the refresh cookie, which is
// as sensitive as a password -- I3/I13). It exists purely for a same-process
// caller (main.ts, via onSessionChange/getPersistableSession/restoreSession)
// to persist and restore the long-lived credential; the access token is
// deliberately excluded because it is short-lived and cheaply re-derived from
// this via a refresh call (docs/RECON-new-api.md section D).
export interface NewApiPersistableSession {
  userId: number
  cookies: string[]
}

interface RequestContext {
  fetchImpl: NewApiFetch
  timeoutMs: number
  maxResponseBytes: number
  origin: string
  retryOffProxy?: (failure: NewApiRetryOffProxyFailure) => Promise<boolean>
}

interface PerformRequestInit {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  /** 仅用于区分网络认证网页与业务拒绝，不发给服务器。 */
  networkHint?: 'login' | 'models'
  /** 充值和订阅在排队、续期或线路切换后重验。不能随请求发送。 */
  beforeOrder?: () => void
  headers?: Record<string, string>
  body?: unknown
  maxResponseBytes?: number
  // 缺省按 method 算：GET 发两次和发一次一样，其余不算。发验证码、发重置邮件虽然是
  // GET，服务端每收到一次就记一个新码、寄一封信，新码顶掉上一封的（rc.24 的
  // common/verification.go 按邮箱只留最后一个），所以这两个标 false。不标的话，经
  // 代理超时后会自动直连再发一次，客户收到两封，填了先到的那封却报验证码不对。
  idempotent?: boolean
}

interface NewApiRawResponse {
  status: number
  ok: boolean
  payload: unknown
  headers: Headers
  /** 走的线路、状态码、请求编号：读回应时出的错挂上它，日志记得出服务器回了什么（request-diagnostics.ts）。 */
  diagnostics: RequestDiagnostics
}

function asString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

function asFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function asOptionalFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function validateBaseUrl(value: string): URL {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error('New-Api 服务地址格式无效')
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
    throw new Error('New-Api 服务地址必须是不含凭据的 https 地址')
  }
  return parsed
}

function safeOrigin(value: string): string | null {
  try {
    return new URL(value).origin
  } catch {
    return null
  }
}

// New-Api requires both headers on every authenticated call. Sending only
// Authorization still comes back 401, which is easy to misdiagnose as an
// expired session instead of a client bug (docs/RECON-new-api.md 坑2).
// Building both from the same session object makes that class of bug
// impossible rather than merely tested-against.
function isPersistableSessionShape(persisted: NewApiPersistableSession): boolean {
  return isRecord(persisted) && Number.isSafeInteger(persisted.userId) && persisted.userId > 0
    && Array.isArray(persisted.cookies) && persisted.cookies.length > 0 && persisted.cookies.length <= 16
    && persisted.cookies.every((cookie) => typeof cookie === 'string' && cookie.length > 0 && cookie.length <= 4096 && !/[\r\n\u0000]/.test(cookie))
    && Buffer.byteLength(persisted.cookies.join('; '), 'utf8') <= 16 * 1024
}

function buildAuthHeaders(session: InternalSession): Record<string, string> {
  return {
    Authorization: `Bearer ${session.accessToken}`,
    'New-Api-User': String(session.userId),
  }
}

// 只有这几类失败可能是「系统代理活着但不转发」：超时、代理本身连不上、连接被断。
// 证书、门户拦截、解析不出地址、服务不可用都与走不走代理无关，改直连也不会好，
// 而 tls 那一类更不能拿换线路去「绕」。
const proxyRetryReasons: ReadonlySet<NetworkFailureReason> = new Set(['timeout', 'proxy', 'refused'])

// A plain read can always be replayed. Anything that does something -- a
// login, a key creation, a payment, or one of the GETs that sends an email --
// is replayed only when the proxy itself refused the tunnel, i.e. the request
// provably never reached the service: after a timeout or a reset mid-flight it
// may already have happened, and sending it again could do it twice. Those
// still take the requests off the proxy, so the user's next attempt goes
// through.
function mayReplayOffProxy(init: PerformRequestInit, reason: NetworkFailureReason): boolean {
  return (init.idempotent ?? init.method === 'GET') || reason === 'proxy'
}

// 续期请求可能已经到了服务器、凭据已经换了，只是回话没到手的几种失败：等满了没回、连接半路断了、
// 网关或服务自己回了 5xx（rc.44 换完凭据再出错也回 500）。解析不出地址、证书不对、被门户拦下、代理
// 没放行的根本没送到；服务回了 401、429 这类话的，是收到了也答了。这些都不补续。
const lostAnswerReasons: ReadonlySet<NetworkFailureReason> = new Set(['timeout', 'refused', 'serviceUnavailable'])

function refreshAnswerMayBeLost(error: unknown): boolean {
  if (error instanceof NewApiNetworkError) return lostAnswerReasons.has(error.reason)
  if (error instanceof NewApiAuthenticationError) return false
  const status = requestDiagnosticsOf(error)?.status
  return status !== undefined && status >= 500
}

// 日志里给一次续期失败的分类：网络那一类按 reason，服务回了话的按状态码。
function refreshFailureKind(error: unknown): string {
  if (error instanceof NewApiNetworkError) return error.reason
  if (error instanceof NewApiAuthenticationError) return 'unauthorized'
  const status = requestDiagnosticsOf(error)?.status
  return status !== undefined ? `http-${status}` : 'other'
}

async function performRequest(
  ctx: RequestContext,
  pathName: string,
  init: PerformRequestInit,
  label: string,
): Promise<NewApiRawResponse> {
  const startedAt = Date.now()
  try {
    return await performRequestOnce(ctx, pathName, init, label)
  } catch (error) {
    if (!ctx.retryOffProxy || !(error instanceof NewApiNetworkError) || !proxyRetryReasons.has(error.reason)) throw error
    const reason = error.reason
    const direct = await ctx.retryOffProxy({ reason, method: init.method, startedAt }).catch(() => false)
    if (!direct || !mayReplayOffProxy(init, reason)) throw error
    return performRequestOnce(ctx, pathName, init, label)
  }
}

async function performRequestOnce(
  ctx: RequestContext,
  pathName: string,
  init: PerformRequestInit,
  label: string,
): Promise<NewApiRawResponse> {
  init.beforeOrder?.()
  const url = new URL(pathName, ctx.origin)
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), ctx.timeoutMs)
  timeout.unref?.()
  // 连回应都没拿到时只有按线路发请求那一层挂在原始失败上的线路，换成下面的中文错误时带过去。
  let diagnostics: RequestDiagnostics | null = null
  try {
    const send = () => ctx.fetchImpl(url, {
      method: init.method,
      headers: {
        Accept: 'application/json',
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      // The client owns its refresh cookie explicitly. Never mix it with the
      // Electron session cookie jar when the host supplies net.fetch.
      credentials: 'omit',
      // Manual redirects, then reject outright below. None of these endpoints
      // ever legitimately redirect; silently following one could repoint an
      // authenticated request (bearing the session token) at another host.
      redirect: 'manual',
      signal: controller.signal,
    })
    const response = await (init.beforeOrder ? withPaymentSubmitCheck(url, init.beforeOrder, send) : send())
    diagnostics = responseDiagnostics(response)
    if (response.url) {
      const responseOrigin = safeOrigin(response.url)
      if (responseOrigin !== ctx.origin) {
        throw new NewApiNetworkError('intercepted', `${label}请求被重定向到不受信任的地址`)
      }
    }
    // redirect:'manual' 下，真实的 3xx 按 fetch 规范会被过滤成 opaqueredirect：
    // status 0、body 为空、url 也是空串，所以上面按状态码和按 url 的两道检查都
    // 看不见它。漏掉这一条，校园网门户的那次 302 最后会变成一句「服务返回
    // HTTP 0」——既说不清原因，也谈不上拒绝重定向。
    if (response.type === 'opaqueredirect' || redirectStatuses.has(response.status)) {
      throw new NewApiNetworkError('intercepted', `${label}请求被重定向，已拒绝`)
    }
    const bodyText = await readBoundedResponseText(
      response,
      init.maxResponseBytes ?? ctx.maxResponseBytes,
      label,
    )
    let payload: unknown = null
    if (bodyText) {
      try {
        payload = JSON.parse(bodyText)
      } catch {
        payload = null
      }
    }
    // 认证网页的 401 不能当成密码错误或登录过期。已知的服务防护页仍按服务不可用处理。
    if (init.networkHint && response.status !== proxyAuthRequiredStatus
      && !isRecord(payload) && isNetworkAuthenticationResponse(response.status, response.headers.get('content-type'), bodyText)) {
      if (isServiceUnavailableResponse({ status: response.status, headers: response.headers, json: false, bodyText })) {
        throw new NewApiNetworkError('serviceUnavailable', `HTTP ${response.status}`)
      }
      if (init.networkHint === 'login' && (response.status === 401 || response.status === 403)) {
        throw new NewApiLoginAuthResponseError('intercepted')
      }
      throw new NewApiNetworkError('intercepted')
    }
    return { status: response.status, ok: response.ok, payload, headers: response.headers, diagnostics }
  } catch (cause) {
    // 流也能直接抛字符串，诊断表只能挂在对象上。把原值留在 cause，照旧按它判断能否重发。
    const error = init.networkHint && diagnostics?.status === proxyAuthRequiredStatus && (typeof cause !== 'object' || cause === null)
      ? new Error('响应读取失败', { cause }) : cause
    noteRequestDiagnostics(error, diagnostics)
    if (error instanceof NewApiNetworkError) throw error
    if (error instanceof Error && error.name === 'AbortError') {
      throw carryRequestDiagnostics(error, new NewApiNetworkError('timeout', `${label}请求超时`))
    }
    // 认不出来的失败按原样抛：上游自己写的中文错误比一句猜出来的「网络问题」有用。
    const reason = classifyNetworkFailure(error)
    if (reason) throw carryRequestDiagnostics(error, new NewApiNetworkError(reason, `${label}请求失败`, proxyAuthSummary(reason, error, diagnostics), networkFailureCode(error)))
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

/**
 * 代理要账号密码时换的那句（D32）。走 https 时代理回的 407 先当回应交出来，读正文才报
 * ERR_TUNNEL_CONNECTION_FAILED，错误本身跟「代理回绝了这个地址」分不开，所以也看这次回应的状态码。
 * 归类不动，还是 proxy：改不改直连、重不重发照旧。
 */
function proxyAuthSummary(reason: NetworkFailureReason, error: unknown, diagnostics: RequestDiagnostics | null): string | undefined {
  if (reason !== 'proxy') return undefined
  return diagnostics?.status === proxyAuthRequiredStatus || isProxyAuthFailure(error) ? proxyAuthRequiredMessage : undefined
}

// 登录和模型查询都在原有直连、重发判断结束后统一提示，读完的 407 不再触发额外请求。
async function performLoginOrModelRequest(
  ctx: RequestContext, pathName: string, init: PerformRequestInit, label: string,
): Promise<NewApiRawResponse> {
  const networkHint = pathName === loginPath || pathName === loginTwoFactorPath ? 'login' : 'models'
  let raw: NewApiRawResponse
  try {
    raw = await performRequest(ctx, pathName, { ...init, networkHint }, label)
  } catch (cause) {
    if (cause instanceof NewApiLoginAuthResponseError) throw cause
    const proxy = requestDiagnosticsOf(cause)?.status === proxyAuthRequiredStatus || isProxyAuthFailure(cause)
    if (!proxy && !isNetworkAuthenticationFailure(cause)) throw cause
    throw carryRequestDiagnostics(cause, new NewApiNetworkError(proxy ? 'proxy' : 'intercepted', undefined,
      networkAuthenticationMessage, cause instanceof NewApiNetworkError ? cause.failureCode : null))
  }
  if (raw.status !== proxyAuthRequiredStatus) return raw
  const error = networkHint === 'login' ? new NewApiLoginAuthResponseError('proxy')
    : new NewApiNetworkError('proxy', undefined, networkAuthenticationMessage)
  noteRequestDiagnostics(error, raw.diagnostics)
  throw error
}

/**
 * 维护、网关挂掉、防护层弹验证页时，服务回的是 5xx 或一张网页。以前这些都落进
 * 「xx失败，服务返回 HTTP 503」，渲染层再按字面把它猜成别的事；这里直接给出
 * 「服务暂时不可用」那一类，调用方（启动时恢复登录、登录框、账号页）据此知道
 * 这不是凭据的问题。detail 只放状态码和服务自己的原话，不放 label：label 里的
 * 「登录」二字会让渲染层的兜底正则把它认回「登录失效」。
 */
function assertServiceAvailable(raw: NewApiRawResponse, detail: string): void {
  if (isServiceUnavailableResponse({ status: raw.status, json: isRecord(raw.payload), headers: raw.headers })) {
    // 服务自己在 JSON 里说了原因（「维护中」）就带上，那比状态码更有用。
    throw new NewApiNetworkError('serviceUnavailable', detail ? `HTTP ${raw.status}：${detail}` : `HTTP ${raw.status}`)
  }
}

/** 读回应时出的错（服务回了错误、格式不对）都挂上这一次的线路、状态码和请求编号，再往外抛。 */
function withRequestDiagnostics<T>(raw: NewApiRawResponse, read: () => T): T {
  try {
    return read()
  } catch (error) {
    noteRequestDiagnostics(error, raw.diagnostics)
    throw error
  }
}

// 服务器说的那句给人看的话：rc.43 起 message 一律是英文，带着 message_key 的换成
// 上游自己的中文（new-api-messages.ts）；认不出的 key、老版本服务器照旧用 message。
// 只用来上屏和记日志；按原话判断是哪种失败的地方（登录被拒、两步验证）仍看英文原句。
function displayServerMessage(envelope: Record<string, unknown> | null, fallback: string): string {
  return (envelope && resolveChineseServerMessage(envelope)) ?? fallback
}

// A generic "Redemption failed, please try again later" doesn't establish that
// the code is invalid. Match only explicit refusals on their own write route,
// never an exception message or a reply that also carries a possible receipt.
function matchesBillingRejection(code: BillingRejectionCode, envelope: Record<string, unknown>): boolean {
  const message = envelope.message
  if (envelope.success !== false || envelope.data != null || typeof message !== 'string') return false
  if (code === 'AFFILIATE_TRANSFER_REJECTED' && envelope.message_key === 'Minimum transfer quota is {{min}}!') {
    const min = isRecord(envelope.message_params) ? envelope.message_params.min : null
    // new-api rc.53 model/user.go passes logger.FormatQuota to common.Message.
    // Keep the exact display string. Never parse it as a transferable balance.
    const known = typeof min === 'number' ? Number.isFinite(min) && min > 0
      : typeof min === 'string' && min.length <= 32
        && /^(?:[1-9]\d*|\p{Sc}(?:0|[1-9]\d*)\.\d{6})$/u.test(min) && /[1-9]/.test(min)
    return known && message === `Minimum transfer quota is ${min}!`
  }
  if (envelope.message_key !== undefined && envelope.message_key !== message) return false
  switch (code) {
    case 'REDEMPTION_INVALID':
      return message === '兑换码无效或已使用' || message === '充值码无效或已被使用' || message === '兑换码无效或已被使用。'
    case 'AFFILIATE_TRANSFER_REJECTED':
      return message === 'Invitation quota is insufficient!' || message === '邀请额度不足！'
    case 'INSUFFICIENT_BALANCE':
      return message === 'Insufficient balance' || message === '余额不足'
  }
}

function unwrapEnvelope(raw: NewApiRawResponse, label: string, secrets: readonly string[], rejection?: BillingRejectionCode): unknown {
  return withRequestDiagnostics(raw, () => readEnvelope(raw, label, secrets, rejection))
}

function readEnvelope(raw: NewApiRawResponse, label: string, secrets: readonly string[], rejection?: BillingRejectionCode): unknown {
  const envelope = isRecord(raw.payload) ? raw.payload : null
  const serverMessage = envelope && typeof envelope.message === 'string' ? envelope.message : ''
  const detail = sanitizeUpstreamDetail(displayServerMessage(envelope, serverMessage), secrets)
  if (raw.status === 401) {
    throw authRefusal(label, envelope, detail || '登录状态已失效，请重新登录')
  }
  assertServiceAvailable(raw, detail)
  if (!envelope) {
    // HTTP 成功却不是 JSON，最常见的来源是门户认证页把响应换掉了；真的服务出错
    // 时状态码不会是 2xx，走的是下面那条带 HTTP 码的分支。
    if (raw.ok) throw new NewApiNetworkError('intercepted', `${label}返回的不是有效 JSON`)
    throw new Error(detail || `${label}失败，服务返回 HTTP ${raw.status}`)
  }
  if (!raw.ok || envelope.success !== true) {
    const message = detail || `${label}失败，服务返回 HTTP ${raw.status}`
    if (rejection && raw.ok && raw.status === 200 && matchesBillingRejection(rejection, envelope)) {
      throw new BillingRejection(rejection, message)
    }
    throw new Error(message)
  }
  return envelope.data
}

// Verified against new-api controller/user.go Login, common/gin.go
// ApiErrorI18n and i18n/locales/{zh-CN,en,zh-TW}.yaml (rc.24 and the supplied
// new-api-main source). Config, database and captcha failures ALSO return
// HTTP 200 + success:false; they must never authorize another login attempt.
const loginRejectionMessages = new Set([
  'user.username_or_password_error',
  '用户名或密码错误，或用户已被封禁',
  'Username or password is incorrect, or user has been banned',
  '使用者名或密碼錯誤，或使用者已被封禁',
])

// 登录被服务端按「设备数 / 频率」拦下来时的中文说法。new-api 这几种拒绝只回
// HTTP 状态码 + code + 一句英文状态名（Conflict / Too Many Requests），以前前者
// 落到「请稍后重试」——可一直重试也不会好，用户还登不进去，没法自己去清理。
// 渲染层 renderer-v2 的 account-errors.ts 按同样的字认它们（electron 不 import
// src，同 T12 的有意重复）。文案里不出现网址或站点名。
export const loginSessionLimitMessage = '该账号同时登录的设备过多，暂时无法登录。如其他电脑或浏览器上仍登录着该账号，请在其个人中心「账号安全」中将不再使用的设备下线后重新登录；如均无法登录，请联系客服。'
export const loginIssuanceLimitMessage = '该账号近 24 小时内登录次数过多，请数小时后重试。'
export const loginRateLimitedMessage = '登录过于频繁，请稍后重试。'

// Verified against QuantumNous/new-api v1.0.0-rc.24 service/auth_session.go
// (authSessionErrorCode, createLoginSession) and middleware/rate-limit.go:
// 409 AUTH_SESSION_LIMIT once 50 unexpired sessions are live; 429
// AUTH_SESSION_ISSUANCE_LIMIT after 100 sessions created in 24 hours; and the
// route's CriticalRateLimit answers a bare 429 with an empty body.
function loginLimitMessage(raw: NewApiRawResponse, envelope: Record<string, unknown> | null): string | null {
  const code = envelope && typeof envelope.code === 'string' ? envelope.code : ''
  if (raw.status === 409 && code === 'AUTH_SESSION_LIMIT') return loginSessionLimitMessage
  if (raw.status === 429) return code === 'AUTH_SESSION_ISSUANCE_LIMIT' ? loginIssuanceLimitMessage : loginRateLimitedMessage
  return null
}

function unwrapLoginEnvelope(raw: NewApiRawResponse, secrets: readonly string[]): unknown {
  const envelope = isRecord(raw.payload) ? raw.payload : null
  if (raw.status === 401 || (raw.ok && envelope?.success === false
    && typeof envelope.message === 'string' && loginRejectionMessages.has(envelope.message))) {
    throw new NewApiLoginRejectedError()
  }
  const limited = loginLimitMessage(raw, envelope)
  if (limited) throw new Error(limited)
  const data = unwrapEnvelope(raw, '账号登录', secrets)
  const challenge = parseTwoFactorChallenge(data)
  if (challenge) throw challenge
  return data
}

// Longest a flow token is honoured locally, whatever expires_at claims.
// rc.24 controller/user.go Login issues it for 5 minutes.
export const twoFactorFlowTtlMs = 5 * 60_000

/**
 * rc.24 (controller/user.go Login) answers a 2FA account with
 * `{require_2fa, flow_token, expires_at}`. Upstream main renamed it to
 * `{require_verification, flow_token, expires_at, methods:[{method, available}]}`
 * (service/login_verification.go LoginChallenge) and still completes a
 * `2fa` method at POST /api/user/login/2fa. Production has not moved yet, so
 * the second shape is read from upstream source only. A challenge the
 * client cannot finish (only passkey/email offered, or no flow token) keeps
 * the old "go to the website" outcome instead of a dead code prompt.
 */
export function parseTwoFactorChallenge(data: unknown, now = Date.now()): Error | null {
  if (!isRecord(data) || (data.require_2fa !== true && data.require_verification !== true)) return null
  if (data.require_verification === true && data.require_2fa !== true && Array.isArray(data.methods)
    && !data.methods.some((entry) => isRecord(entry) && entry.method === '2fa' && entry.available !== false)) {
    return new Error(twoFactorUnsupportedMessage)
  }
  const flowToken = typeof data.flow_token === 'string' ? data.flow_token : ''
  if (!flowToken || flowToken.length > 512 || /[^\x21-\x7e]/.test(flowToken)) return new Error(twoFactorUnsupportedMessage)
  const claimed = typeof data.expires_at === 'number' && Number.isFinite(data.expires_at) ? data.expires_at * 1000 : Infinity
  return new NewApiTwoFactorRequiredError(flowToken, Math.min(now + twoFactorFlowTtlMs, claimed))
}

// rc.24 controller/twofa.go Verify2FALogin answers every failure as HTTP 200
// `success:false` with a fixed Chinese message; model/twofa.go adds the
// lockout text. The flow survives a wrong code (ConsumeAuthFlow runs only
// after a match), so only the "会话已过期" family ends the second step.
function unwrapTwoFactorLoginEnvelope(raw: NewApiRawResponse, secrets: readonly string[]): unknown {
  const envelope = isRecord(raw.payload) ? raw.payload : null
  if (raw.status === 429) throw new Error(twoFactorRateLimitedMessage)
  if (raw.ok && envelope?.success === false) {
    const message = typeof envelope.message === 'string' ? envelope.message : ''
    if (/过期|重新登录|expired/i.test(message)) throw new NewApiTwoFactorExpiredError()
    if (/锁定|频繁|locked|too many/i.test(message)) throw new Error(twoFactorRateLimitedMessage)
    if (/验证码|备用码|code/i.test(message)) throw new Error(twoFactorInvalidCodeMessage)
  }
  return unwrapEnvelope(raw, '两步验证登录', secrets)
}

/**
 * `/api/notice` is a public, legacy endpoint on the relay. Unlike the newer
 * API handlers it currently returns `{ data: ... }` without a `success`
 * boolean. Keep that compatibility local to this endpoint so a permissive
 * shape cannot weaken validation for account, billing, or key calls.
 */
function unwrapPublicNotice(raw: NewApiRawResponse): unknown {
  return withRequestDiagnostics(raw, () => readPublicNotice(raw))
}

function readPublicNotice(raw: NewApiRawResponse): unknown {
  const envelope = isRecord(raw.payload) ? raw.payload : null
  const serverMessage = envelope && typeof envelope.message === 'string' ? envelope.message : ''
  const detail = sanitizeUpstreamDetail(displayServerMessage(envelope, serverMessage), [])
  if (raw.status === 401) throw new NewApiAuthenticationError(detail || '公告读取未授权')
  assertServiceAvailable(raw, detail)
  if (!raw.ok) throw new Error(detail || `公告读取失败，服务返回 HTTP ${raw.status}`)
  if (!envelope || !Object.prototype.hasOwnProperty.call(envelope, 'data')) {
    throw new Error('公告读取返回的不是有效数据')
  }
  const hasSuccessFlag = Object.prototype.hasOwnProperty.call(envelope, 'success')
  if (hasSuccessFlag && envelope.success !== true) throw new Error(detail || '公告读取失败')
  // Some older deployments omit `success` but still use `message: error` for
  // an HTTP-200 failure. Accept an omitted flag only when the message is empty
  // or the conventional success marker; otherwise do not turn an error body
  // into a visible announcement.
  if (!hasSuccessFlag && serverMessage && serverMessage.toLowerCase() !== 'success') {
    throw new Error(detail && detail.toLowerCase() !== 'error' ? detail : '公告读取失败')
  }
  return envelope.data
}

interface LegacyBusinessEnvelope {
  data: unknown
  url: unknown
}

// The older billing handlers predate common.ApiSuccess and return
// {message:'success', data, url} without a success boolean. Keep that
// compatibility isolated to the two confirmed endpoints instead of making
// the ordinary envelope parser accept ambiguous shapes globally.
function unwrapLegacyBusinessEnvelope(
  raw: NewApiRawResponse,
  label: string,
  secrets: readonly string[],
): LegacyBusinessEnvelope {
  return withRequestDiagnostics(raw, () => readLegacyBusinessEnvelope(raw, label, secrets))
}

function readLegacyBusinessEnvelope(
  raw: NewApiRawResponse,
  label: string,
  secrets: readonly string[],
): LegacyBusinessEnvelope {
  const envelope = isRecord(raw.payload) ? raw.payload : null
  const message = envelope && typeof envelope.message === 'string' ? envelope.message : ''
  const dataMessage = envelope && typeof envelope.data === 'string' ? envelope.data : ''
  const detail = sanitizeUpstreamDetail(displayServerMessage(envelope, message === 'error' ? dataMessage : message), secrets)
  if (raw.status === 401) {
    throw authRefusal(label, envelope, detail || '登录状态已失效，请重新登录')
  }
  assertServiceAvailable(raw, detail)
  if (!envelope) {
    throw new Error(raw.ok ? `${label}返回的不是有效 JSON` : (detail || `${label}失败，服务返回 HTTP ${raw.status}`))
  }
  const succeeded = envelope.success === true || message.toLowerCase() === 'success'
  if (!raw.ok || !succeeded) {
    throw new Error(detail || `${label}失败，服务返回 HTTP ${raw.status}`)
  }
  return { data: envelope.data, url: envelope.url }
}

function parseJsonArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (typeof value !== 'string' || value.length > 256 * 1024) return []
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function readJsonRecord(value: unknown): Record<string, unknown> | null {
  if (isRecord(value)) return value
  if (typeof value !== 'string' || value.length > 256 * 1024) return null
  try {
    const parsed: unknown = JSON.parse(value)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function parseJsonRecord(value: unknown): Record<string, unknown> {
  return readJsonRecord(value) ?? {}
}

function finiteNumberFromWire(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string' || !value.trim()) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function safeIntegerFromWire(value: unknown): number | null {
  const parsed = finiteNumberFromWire(value)
  return parsed !== null && Number.isSafeInteger(parsed) ? parsed : null
}

function unixSecondsToIso(value: unknown): string | null {
  const seconds = finiteNumberFromWire(value)
  if (seconds === null || seconds <= 0) return null
  const milliseconds = seconds * 1_000
  if (!Number.isFinite(milliseconds)) return null
  try {
    return new Date(milliseconds).toISOString()
  } catch {
    return null
  }
}

function parseHttpsUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim() || value.length > 2_048) return null
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return null
  }
  if (
    parsed.protocol !== 'https:'
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.hash !== ''
  ) return null
  return parsed.href
}

function parseCheckoutHttpsUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim() || value.length > 4_096) return null
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') return null
    return parsed.href
  } catch {
    return null
  }
}

const billingPreferences = new Set<NewApiBillingPreference>([
  'subscription_first',
  'wallet_first',
  'subscription_only',
  'wallet_only',
])

function normalizeBillingPreference(value: unknown): NewApiBillingPreference {
  return typeof value === 'string' && billingPreferences.has(value as NewApiBillingPreference)
    ? value as NewApiBillingPreference
    : 'subscription_first'
}

function paymentProvider(type: string): NewApiTopupPaymentMethod['provider'] {
  if (type === 'stripe') return 'stripe'
  if (type === 'creem') return 'creem'
  if (type === 'waffo') return 'waffo'
  if (type === 'waffo_pancake') return 'waffo-pancake'
  return 'epay'
}

export function parseTopupInfo(payload: unknown): NewApiTopupInfo {
  if (!isRecord(payload)) throw new Error('充值配置响应格式异常')
  const paymentMethods: NewApiTopupPaymentMethod[] = []
  for (const entry of parseJsonArray(payload.pay_methods).slice(0, 32)) {
    if (!isRecord(entry)) continue
    const name = asString(entry.name, '').trim().slice(0, 80)
    const type = asString(entry.type, '').trim().slice(0, 64)
    if (!name || !type) continue
    const minTopup = safeIntegerFromWire(entry.min_topup) ?? 0
    paymentMethods.push({
      name,
      type,
      provider: paymentProvider(type),
      color: typeof entry.color === 'string' && entry.color.length <= 32 ? entry.color : null,
      icon: parseHttpsUrl(entry.icon),
      minTopup: Number.isFinite(minTopup) && minTopup >= 0 ? minTopup : 0,
    })
  }
  const amountOptions = parseJsonArray(payload.amount_options)
    .slice(0, 64)
    .map(safeIntegerFromWire)
    .filter((value): value is number => value !== null && value > 0)
  const discounts: Record<string, number> = {}
  for (const [key, value] of Object.entries(parseJsonRecord(payload.discount)).slice(0, 128)) {
    const amount = finiteNumberFromWire(key)
    const ratio = finiteNumberFromWire(value)
    if (amount === null || amount <= 0 || ratio === null || ratio <= 0 || ratio > 10) continue
    discounts[String(amount)] = ratio
  }
  const minTopup = safeIntegerFromWire(payload.min_topup) ?? 0
  return {
    onlineTopupEnabled: asBoolean(payload.enable_online_topup, false),
    stripeTopupEnabled: asBoolean(payload.enable_stripe_topup, false),
    creemTopupEnabled: asBoolean(payload.enable_creem_topup, false),
    waffoPancakeTopupEnabled: asBoolean(payload.enable_waffo_pancake_topup, false),
    redemptionEnabled: asBoolean(payload.enable_redemption, false),
    paymentComplianceConfirmed: asBoolean(payload.payment_compliance_confirmed, false),
    paymentComplianceTermsVersion: typeof payload.payment_compliance_terms_version === 'string'
      && payload.payment_compliance_terms_version.length <= 128
      ? payload.payment_compliance_terms_version
      : null,
    paymentMethods,
    minTopup: minTopup >= 0 ? minTopup : 0,
    amountOptions,
    discounts,
    topupLink: parseHttpsUrl(payload.topup_link),
  }
}

export function parseTopupAmountQuote(payload: unknown, amount: number): NewApiTopupAmountQuote {
  const payableAmount = finiteNumberFromWire(payload)
  if (payableAmount === null || payableAmount < 0.01) throw new Error('充值金额试算响应格式异常')
  return { amount, payableAmount }
}

export function parsePaymentForm(payload: LegacyBusinessEnvelope): NewApiPaymentForm {
  const action = parseHttpsUrl(payload.url)
  if (!action) throw new Error('支付地址格式异常，已取消打开')
  const fieldsRecord = isRecord(payload.data) ? payload.data : null
  if (!fieldsRecord) throw new Error('支付表单响应格式异常')
  const entries = Object.entries(fieldsRecord)
  if (entries.length === 0 || entries.length > 64) throw new Error('支付表单字段数量异常')
  const fields: NewApiPaymentFormField[] = []
  let totalLength = 0
  for (const [name, rawValue] of entries) {
    if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(name)) throw new Error('支付表单字段名称异常')
    const value = typeof rawValue === 'string'
      ? rawValue
      : typeof rawValue === 'number' && Number.isFinite(rawValue) ? String(rawValue) : null
    if (value === null || value.length > 4_096) throw new Error('支付表单字段内容异常')
    totalLength += name.length + value.length
    if (totalLength > 64 * 1024) throw new Error('支付表单内容超过安全上限')
    fields.push({ name, value })
  }
  const tradeNo = fields.find((field) => field.name === 'out_trade_no')?.value ?? null
  return {
    action,
    allowedOrigin: new URL(action).origin,
    method: 'POST',
    fields,
    tradeNo: tradeNo && tradeNo.length <= 255 ? tradeNo : null,
  }
}

/** 认单用的订单。普通订单列表会跳过坏行，这里不能跳，还要带上订单归谁。 */
export interface StripeTopupCandidate extends NewApiTopupOrder {
  userId: number | null
}

// 新增或写坏的渠道（包括夹了不可见字符的 Stripe）都不能用来排除一笔新单。
const otherTopupChannels = new Set([
  'epay', 'alipay', 'wxpay', 'wechat', 'wechatpay', 'creem', 'waffo', 'waffo_pancake', 'waffo-pancake',
])

function isClearlyOtherTopup(order: StripeTopupCandidate): boolean {
  const channels = [order.paymentProvider, order.paymentMethod]
    .map((value) => value.trim().toLowerCase())
    .filter((name) => name && name !== 'unknown')
  return channels.length > 0 && channels.every((name) => otherTopupChannels.has(name))
}

/** 最近一页订单。不是要的那一页、条数对不上、有坏行、有重号都回 null：看不全就不能说哪一笔是新的。 */
export function parseRecentTopups(payload: unknown): StripeTopupCandidate[] | null {
  if (!isRecord(payload) || !Array.isArray(payload.items)) return null
  if (finiteNumberFromWire(payload.page) !== 1 || finiteNumberFromWire(payload.page_size) !== recentTopupsPageSize) return null
  const total = finiteNumberFromWire(payload.total)
  if (total === null || payload.items.length !== Math.min(total, recentTopupsPageSize)) return null
  const orders: StripeTopupCandidate[] = []
  for (const item of payload.items) {
    // 展示时截短的渠道名可能只剩前导空白或半个单词，认单必须看全。
    const order = parseFullTopupOrder(item)
    if (!order || !isRecord(item)) return null
    orders.push({ ...order, userId: finiteNumberFromWire(item.user_id) })
  }
  if (new Set(orders.map(({ id }) => id)).size !== orders.length) return null
  if (new Set(orders.map(({ tradeNo }) => tradeNo)).size !== orders.length) return null
  return orders
}

/**
 * Stripe 下单只回付款链接、不回单号，只能拿下单前后的订单对一对。服务端先存订单再回链接，所以自己
 * 那笔一定在里面；正好多出一笔、处处对得上才算认出来。猜错了会去查别的单，客户就可能付两次。
 * 单号以 stripe_ 开头的服务端版本，单号由链接里的付款会话编号算出，照样算一遍核对。
 */
export function findNewStripeTopup(
  before: readonly StripeTopupCandidate[],
  after: readonly StripeTopupCandidate[],
  expected: { userId: number; amount: number; url: string },
): string | null {
  // 两次里编号和单号的对应关系变了，就说不准哪些是旧单。
  const tradeNos = new Map(before.map(({ id, tradeNo }) => [id, tradeNo]))
  const ids = new Map(before.map(({ id, tradeNo }) => [tradeNo, id]))
  if (after.some(({ id, tradeNo }) => (tradeNos.get(id) ?? tradeNo) !== tradeNo || (ids.get(tradeNo) ?? id) !== id)) return null
  const latestId = Math.max(0, ...before.map(({ id }) => id))
  // 只有写明是别的渠道的才跳过；分不清渠道的那一行可能正是自己这笔。
  const added = after.filter((order) => order.id > latestId && !isClearlyOtherTopup(order))
  if (added.length !== 1) return null
  const [order] = added
  if (order.paymentProvider !== 'stripe' || order.paymentMethod !== 'stripe') return null
  if (order.userId !== expected.userId || order.amount !== expected.amount || order.status !== 'pending') return null
  // 单号不完整，打开了付款页也查不到结果。ref_ 后面是 SHA-1，40 位十六进制。
  if (/^ref_[0-9a-f]{40}$/u.test(order.tradeNo)) return order.tradeNo
  const session = /\/(cs_[A-Za-z0-9_]+)$/u.exec(new URL(expected.url).pathname)?.[1]
  if (!session) return null
  const derived = `stripe_${createHash('sha256').update(session).digest('hex').slice(0, 32)}`
  return order.tradeNo === derived ? order.tradeNo : null
}

export function parseAccountStatus(payload: unknown): NewApiAccountStatus {
  if (!isRecord(payload)) throw new Error('账号服务状态响应格式异常')
  return {
    systemName: asString(payload.system_name, ''),
    version: asString(payload.version, ''),
    setupComplete: asBoolean(payload.setup, true),
    // 0 is a deliberately invalid sentinel, never a guessed conversion rate:
    // callers that divide by this must check it themselves (RECON 坑4 -
    // "不能硬编码"). Silently falling back to a remembered/observed value
    // would look correct while quietly mis-converting a live balance.
    quotaPerUnit: asFiniteNumber(payload.quota_per_unit, 0),
    quotaDisplayType: asString(payload.quota_display_type, ''),
    usdExchangeRate: asFiniteNumber(payload.usd_exchange_rate, 0),
    registerEnabled: asBoolean(payload.register_enabled, false),
    passwordRegisterEnabled: asBoolean(payload.password_register_enabled, false),
    emailVerificationEnabled: asBoolean(payload.email_verification, false),
    turnstileCheckEnabled: asBoolean(payload.turnstile_check, false),
  }
}

// new-api validates these when an admin saves them (content ≤ 500, extra
// ≤ 100, RFC 3339 publishDate, ≤ 100 entries), but a direct database edit
// skips that. These looser caps only bound what we are willing to render.
const bulletinMaxProcessed = 100
const bulletinMaxShown = 20
const bulletinMaxContentLength = 2_000
const bulletinMaxExtraLength = 500
const bulletinTypes = new Set<RelayNoticeBulletinType>(['default', 'ongoing', 'success', 'warning', 'error'])

function isBulletinType(value: unknown): value is RelayNoticeBulletinType {
  return typeof value === 'string' && bulletinTypes.has(value as RelayNoticeBulletinType)
}

/**
 * `announcements` from GET /api/status (「控制台 → 内容 → 公告」). Absent
 * whenever the admin switched the panel off. new-api stores no id, so the id
 * hashes the publish time: fixing a typo keeps everyone's read state, and
 * only a new publish time counts as a new announcement.
 */
export function parseNoticeBulletins(payload: unknown, origin: string): RelayNoticeBulletin[] {
  if (!isRecord(payload) || !Array.isArray(payload.announcements)) return []
  const parsed: Array<RelayNoticeBulletin & { time: number }> = []
  const dates = new Set<string>()
  for (const item of payload.announcements.slice(0, bulletinMaxProcessed)) {
    if (!isRecord(item) || typeof item.content !== 'string' || typeof item.publishDate !== 'string') continue
    if (item.extra !== undefined && item.extra !== null && typeof item.extra !== 'string') continue
    const content = item.content.trim()
    const extra = typeof item.extra === 'string' ? item.extra.trim() : ''
    const publishedAt = item.publishDate.trim()
    const time = publishedAt.length <= 64 ? Date.parse(publishedAt) : Number.NaN
    if (!content || content.length > bulletinMaxContentLength || extra.length > bulletinMaxExtraLength || !Number.isFinite(time)) continue
    // Two entries with the same publish time would otherwise share an id.
    const key = dates.has(publishedAt) ? `${publishedAt}\n${content}` : publishedAt
    dates.add(publishedAt)
    const id = `newapi-${createHash('sha256').update(`${origin}\nannouncement\n${key}`).digest('hex')}`
    parsed.push({ id, content, extra, publishedAt, type: isBulletinType(item.type) ? item.type : 'default', time })
  }
  return parsed
    .sort((left, right) => right.time - left.time)
    .slice(0, bulletinMaxShown)
    .map(({ time: _time, ...bulletin }) => bulletin)
}

export function parseAccountProfile(payload: unknown): NewApiAccountProfile {
  const data = isRecord(payload) ? payload : null
  const userId = data ? asFiniteNumber(data.id, Number.NaN) : Number.NaN
  const username = data ? asString(data.username, '') : ''
  if (!data || !Number.isInteger(userId) || userId <= 0 || !username) {
    throw new Error('账号信息响应格式异常')
  }
  const group = typeof data.group === 'string' && data.group ? data.group : null
  return {
    userId,
    username,
    group,
    role: typeof data.role === 'number' && Number.isFinite(data.role) ? data.role : null,
    quota: asOptionalFiniteNumber(data.quota),
    usedQuota: asOptionalFiniteNumber(data.used_quota),
  }
}

// Same envelope shape as parseAccountProfile above (buildSelfUserData's
// output), just picking out the wider field set NewApiAccountProfileDetail
// needs. Kept as an independent function rather than layered on top of
// parseAccountProfile so neither one's guard/field set has to compromise for
// the other's callers.
export function parseAccountProfileDetail(payload: unknown): NewApiAccountProfileDetail {
  const data = isRecord(payload) ? payload : null
  const userId = data ? asFiniteNumber(data.id, Number.NaN) : Number.NaN
  const username = data ? asString(data.username, '') : ''
  if (!data || !Number.isInteger(userId) || userId <= 0 || !username) {
    throw new Error('账号资料响应格式异常')
  }
  return {
    userId,
    username,
    displayName: typeof data.display_name === 'string' && data.display_name ? data.display_name : null,
    email: typeof data.email === 'string' && data.email ? data.email : null,
    group: typeof data.group === 'string' && data.group ? data.group : null,
    quota: asOptionalFiniteNumber(data.quota) ?? 0,
    usedQuota: asOptionalFiniteNumber(data.used_quota) ?? 0,
    requestCount: asOptionalFiniteNumber(data.request_count) ?? 0,
    affCode: typeof data.aff_code === 'string' && data.aff_code ? data.aff_code : null,
    affCount: asOptionalFiniteNumber(data.aff_count) ?? 0,
    affQuota: asOptionalFiniteNumber(data.aff_quota) ?? 0,
    affHistoryQuota: asOptionalFiniteNumber(data.aff_history_quota) ?? 0,
    ...(asOptionalFiniteNumber(data.effective_rebate_rate_percent) === null ? {} : { affRebateRatePercent: asOptionalFiniteNumber(data.effective_rebate_rate_percent)! }),
    ...(Array.isArray(data.invitees) ? { invitees: [] } : {}),
  }
}

function parseFullTopupOrder(payload: unknown): NewApiTopupOrder | null {
  if (!isRecord(payload)) return null
  const id = finiteNumberFromWire(payload.id)
  const tradeNo = asString(payload.trade_no, '').trim()
  if (id === null || !Number.isInteger(id) || id <= 0 || !tradeNo || tradeNo.length > 255) return null
  const rawStatus = asString(payload.status, '')
  const status: NewApiTopupOrderStatus = ['pending', 'success', 'failed', 'expired'].includes(rawStatus)
    ? rawStatus as NewApiTopupOrderStatus
    : 'unknown'
  return {
    id,
    amount: finiteNumberFromWire(payload.amount) ?? 0,
    money: finiteNumberFromWire(payload.money) ?? 0,
    tradeNo,
    paymentMethod: asString(payload.payment_method, ''),
    paymentProvider: asString(payload.payment_provider, ''),
    createdAt: unixSecondsToIso(payload.create_time) ?? '',
    completedAt: unixSecondsToIso(payload.complete_time),
    status,
  }
}

export function parseTopupOrder(payload: unknown): NewApiTopupOrder | null {
  const order = parseFullTopupOrder(payload)
  if (!order) return null
  return {
    ...order,
    paymentMethod: order.paymentMethod.slice(0, 64),
    paymentProvider: order.paymentProvider.slice(0, 64),
  }
}

export function parseTopupOrdersPage(payload: unknown): NewApiTopupOrdersPage {
  if (!isRecord(payload)) throw new Error('充值订单响应格式异常')
  const orders: NewApiTopupOrder[] = []
  const items = Array.isArray(payload.items) ? payload.items.slice(0, 100) : []
  for (const entry of items) {
    const order = parseTopupOrder(entry)
    if (order) orders.push(order)
  }
  return {
    page: finiteNumberFromWire(payload.page) ?? 1,
    pageSize: finiteNumberFromWire(payload.page_size) ?? 10,
    total: finiteNumberFromWire(payload.total) ?? 0,
    orders,
  }
}

const subscriptionDurationUnits = new Set(['year', 'month', 'day', 'hour', 'custom'])
const subscriptionResetPeriods = new Set(['never', 'daily', 'weekly', 'monthly', 'custom'])

export function parseSubscriptionPlan(payload: unknown): NewApiSubscriptionPlan | null {
  if (!isRecord(payload) || !isRecord(payload.plan)) return null
  const plan = payload.plan
  const id = finiteNumberFromWire(plan.id)
  const title = asString(plan.title, '').trim()
  const priceAmount = plan.price_amount
  const durationUnit = asString(plan.duration_unit, '')
  const quotaResetPeriod = asString(plan.quota_reset_period, 'never')
  if (
    id === null
    || !Number.isSafeInteger(id)
    || id <= 0
    || !title
    || title.length > 128
    || typeof priceAmount !== 'number'
    || !Number.isFinite(priceAmount)
    || priceAmount < 0
    || !subscriptionDurationUnits.has(durationUnit)
    || !subscriptionResetPeriods.has(quotaResetPeriod)
  ) return null
  return {
    id,
    title,
    subtitle: asString(plan.subtitle, '').slice(0, 255),
    priceAmount: priceAmount === 0 ? 0 : priceAmount,
    currency: asString(plan.currency, 'USD').slice(0, 8),
    durationUnit: durationUnit as NewApiSubscriptionPlan['durationUnit'],
    durationValue: finiteNumberFromWire(plan.duration_value) ?? 0,
    customSeconds: finiteNumberFromWire(plan.custom_seconds) ?? 0,
    allowBalancePay: asBoolean(plan.allow_balance_pay, true),
    allowWalletOverflow: asBoolean(plan.allow_wallet_overflow, true),
    maxPurchasePerUser: finiteNumberFromWire(plan.max_purchase_per_user) ?? 0,
    totalAmount: finiteNumberFromWire(plan.total_amount),
    upgradeGroup: asString(plan.upgrade_group, '').slice(0, 64),
    downgradeGroup: asString(plan.downgrade_group, '').slice(0, 64),
    quotaResetPeriod: quotaResetPeriod as NewApiSubscriptionPlan['quotaResetPeriod'],
    quotaResetCustomSeconds: finiteNumberFromWire(plan.quota_reset_custom_seconds) ?? 0,
    stripePriceId: typeof plan.stripe_price_id === 'string' && plan.stripe_price_id.length <= 128
      ? plan.stripe_price_id.trim() || null
      : null,
    creemProductId: typeof plan.creem_product_id === 'string' && plan.creem_product_id.length <= 128
      ? plan.creem_product_id.trim() || null
      : null,
    waffoPancakeProductId: typeof plan.waffo_pancake_product_id === 'string'
      && plan.waffo_pancake_product_id.length <= 128
      ? plan.waffo_pancake_product_id.trim() || null
      : null,
  }
}

export function parseSubscriptionPlans(payload: unknown): NewApiSubscriptionPlan[] {
  if (!Array.isArray(payload)) throw new Error('订阅方案响应格式异常')
  const plans: NewApiSubscriptionPlan[] = []
  for (const entry of payload.slice(0, 100)) {
    const plan = parseSubscriptionPlan(entry)
    if (plan) plans.push(plan)
  }
  return plans
}

function parseSubscriptionFields(payload: unknown): NewApiSubscription | null {
  if (!isRecord(payload) || !isRecord(payload.subscription)) return null
  const subscription = payload.subscription
  const id = finiteNumberFromWire(subscription.id)
  const planId = finiteNumberFromWire(subscription.plan_id)
  if (
    id === null
    || !Number.isInteger(id)
    || id <= 0
    || planId === null
    || !Number.isInteger(planId)
    || planId <= 0
  ) return null
  return {
    id,
    planId,
    status: asString(subscription.status, '').slice(0, 32),
    source: asString(subscription.source, '').slice(0, 32),
    amountTotal: finiteNumberFromWire(subscription.amount_total),
    amountUsed: finiteNumberFromWire(subscription.amount_used),
    startedAt: unixSecondsToIso(subscription.start_time) ?? '',
    endsAt: unixSecondsToIso(subscription.end_time) ?? '',
    nextResetAt: unixSecondsToIso(subscription.next_reset_time),
  }
}

function withSubscriptionDefaults(subscription: NewApiSubscription): NewApiSubscription {
  return { ...subscription, amountTotal: subscription.amountTotal ?? 0, amountUsed: subscription.amountUsed ?? 0 }
}

export function parseSubscription(payload: unknown): NewApiSubscription | null {
  const subscription = parseSubscriptionFields(payload)
  return subscription && withSubscriptionDefaults(subscription)
}

function parseSubscriptionCollection(payload: unknown): NewApiSubscription[] {
  if (!Array.isArray(payload)) return []
  const subscriptions: NewApiSubscription[] = []
  for (const entry of payload.slice(0, 200)) {
    const subscription = parseSubscriptionFields(entry)
    if (subscription) subscriptions.push(subscription)
  }
  return subscriptions
}

const rawSubscriptionQuotaScope = new AsyncLocalStorage<{ active: boolean }>()

export async function withRawNewApiSubscriptionQuotas<T>(run: () => Promise<T>): Promise<T> {
  const scope = { active: true }
  try {
    return await rawSubscriptionQuotaScope.run(scope, run)
  } finally {
    scope.active = false
  }
}

export function parseSubscriptionSelf(payload: unknown): NewApiSubscriptionSelf {
  if (!isRecord(payload)) throw new Error('当前订阅响应格式异常')
  const billingPreference = normalizeBillingPreference(payload.billing_preference)
  const active = parseSubscriptionCollection(payload.subscriptions)
  // 被过滤或截断的订阅也可能参与扣费。先检查原始额度，避免把缺失的总额当成明确的不限额。
  const incomplete = billingPreference !== payload.billing_preference
    || !Array.isArray(payload.subscriptions)
    || active.length !== payload.subscriptions.length
    || active.some((item) => !item.status.trim() || !item.startedAt || !item.endsAt
      || item.amountTotal === null || item.amountTotal < 0
      || item.amountUsed === null || item.amountUsed < 0)
  const project = rawSubscriptionQuotaScope.getStore()?.active === true
    ? (item: NewApiSubscription) => item
    : withSubscriptionDefaults
  return {
    billingPreference,
    ...(incomplete ? { billingDataIncomplete: true } : {}),
    activeSubscriptions: active.map(project),
    allSubscriptions: parseSubscriptionCollection(payload.all_subscriptions).map(project),
  }
}

export function parseSubscriptionCheckout(
  provider: NewApiSubscriptionPaymentProvider,
  envelope: LegacyBusinessEnvelope,
): NewApiSubscriptionCheckout {
  if (provider === 'epay') {
    const form = parsePaymentForm(envelope)
    return { kind: 'form', form, tradeNo: form.tradeNo, expiresAt: null }
  }

  const data = isRecord(envelope.data) ? envelope.data : null
  if (!data) throw new Error('订阅支付响应格式异常')
  const rawUrl = provider === 'stripe' ? data.pay_link : data.checkout_url
  const url = parseCheckoutHttpsUrl(rawUrl)
  if (!url) throw new Error('订阅支付地址格式异常，已取消打开')
  const rawTradeNo = data.order_id
  const tradeNo = typeof rawTradeNo === 'string' && rawTradeNo.length <= 255
    ? rawTradeNo
    : null
  const rawExpiresAt = data.expires_at
  const expiresAt = typeof rawExpiresAt === 'string'
    && rawExpiresAt.length <= 128
    && Number.isFinite(Date.parse(rawExpiresAt))
    ? new Date(rawExpiresAt).toISOString()
    : null
  return { kind: 'url', url, tradeNo, expiresAt }
}

const loginSessionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function parseLoginSession(payload: unknown): NewApiLoginSession | null {
  if (!isRecord(payload)) return null
  const sid = asString(payload.sid, '').trim()
  if (!loginSessionIdPattern.test(sid)) return null
  return {
    sid,
    current: asBoolean(payload.current, false),
    loginMethod: asString(payload.login_method, '').slice(0, 64),
    ip: asString(payload.ip, '').slice(0, 128),
    userAgent: asString(payload.user_agent, '').slice(0, 512),
    createdAt: unixSecondsToIso(payload.created_at) ?? '',
    lastActiveAt: unixSecondsToIso(payload.last_active_at) ?? '',
    expiresAt: unixSecondsToIso(payload.expires_at) ?? '',
  }
}

export function parseLoginSessions(payload: unknown): NewApiLoginSession[] {
  if (!Array.isArray(payload)) throw new Error('登录设备响应格式异常')
  const sessions: NewApiLoginSession[] = []
  for (const entry of payload.slice(0, 100)) {
    const sessionEntry = parseLoginSession(entry)
    if (sessionEntry) sessions.push(sessionEntry)
  }
  return sessions
}

export function validateLoginSessionId(value: string): string {
  const sid = value.trim()
  if (!loginSessionIdPattern.test(sid)) throw new Error('登录会话 ID 格式错误')
  return sid
}

function boundedUsageString(value: unknown, maxLength: number): string {
  return asString(value, '').trim().slice(0, maxLength)
}

function nonNegativeUsageNumber(value: unknown): number {
  const parsed = finiteNumberFromWire(value)
  return parsed !== null && parsed >= 0 ? parsed : 0
}

function parseAccountUsageStreamStatus(value: unknown): NewApiAccountUsageStreamStatus | null {
  if (!isRecord(value)) return null
  return {
    status: boundedUsageString(value.status, 32),
    endReason: boundedUsageString(value.end_reason, 128),
    errorCount: nonNegativeUsageNumber(value.error_count),
    endError: boundedUsageString(value.end_error, 512),
    errors: Array.isArray(value.errors)
      ? value.errors
        .filter((entry): entry is string => typeof entry === 'string')
        .slice(0, 8)
        .map((entry) => entry.slice(0, 256))
      : [],
  }
}

export function parseAccountUsageDetails(value: unknown): NewApiAccountUsageDetails {
  const other = parseJsonRecord(value)
  const source = other.billing_source
  return {
    cacheTokens: nonNegativeUsageNumber(other.cache_tokens),
    cacheCreationTokens: nonNegativeUsageNumber(other.cache_creation_tokens),
    cacheCreationTokens5m: nonNegativeUsageNumber(other.cache_creation_tokens_5m),
    cacheCreationTokens1h: nonNegativeUsageNumber(other.cache_creation_tokens_1h),
    firstResponseTimeMs: asOptionalFiniteNumber(other.frt),
    reasoningEffort: boundedUsageString(other.reasoning_effort, 32),
    modelRatio: asOptionalFiniteNumber(other.model_ratio),
    completionRatio: asOptionalFiniteNumber(other.completion_ratio),
    modelPrice: asOptionalFiniteNumber(other.model_price),
    groupRatio: asOptionalFiniteNumber(other.group_ratio),
    userGroupRatio: asOptionalFiniteNumber(other.user_group_ratio),
    cacheRatio: asOptionalFiniteNumber(other.cache_ratio),
    cacheCreationRatio: asOptionalFiniteNumber(other.cache_creation_ratio),
    cacheCreationRatio5m: asOptionalFiniteNumber(other.cache_creation_ratio_5m),
    cacheCreationRatio1h: asOptionalFiniteNumber(other.cache_creation_ratio_1h),
    billingMode: boundedUsageString(other.billing_mode, 64),
    matchedTier: boundedUsageString(other.matched_tier, 128),
    upstreamModelName: boundedUsageString(other.upstream_model_name, 128),
    streamStatus: parseAccountUsageStreamStatus(other.stream_status),
    ...parseUsageBillingSource(
      source === 'wallet' ? 'balance' : source === 'subscription' ? 'subscription' : null,
      other.subscription_plan_title,
    ),
    ...parseNewApiUsagePricing(other),
  }
}

// One entry of GET /api/log/self's `items` array. Unlike most parse*
// functions in this file, a malformed individual row is dropped rather than
// thrown on -- one bad row (e.g. a future server-side field type change)
// should degrade the usage list by one row, not blank the whole page.
export function parseAccountUsageRecord(payload: unknown): NewApiAccountUsageRecord | null {
  if (!isRecord(payload)) return null
  const id = asFiniteNumber(payload.id, Number.NaN)
  if (!Number.isInteger(id) || id <= 0) return null
  const createdAtSeconds = payload.created_at
  const createdAt = typeof createdAtSeconds === 'number' && Number.isFinite(createdAtSeconds)
    ? new Date(createdAtSeconds * 1000).toISOString()
    : ''
  return {
    id,
    createdAt,
    type: asFiniteNumber(payload.type, 0),
    modelName: asString(payload.model_name, ''),
    promptTokens: asFiniteNumber(payload.prompt_tokens, 0),
    completionTokens: asFiniteNumber(payload.completion_tokens, 0),
    quota: asFiniteNumber(payload.quota, 0),
    isStream: asBoolean(payload.is_stream, false),
    tokenName: boundedUsageString(payload.token_name, 128),
    group: boundedUsageString(payload.group, 128),
    useTimeSeconds: nonNegativeUsageNumber(payload.use_time),
    content: boundedUsageString(payload.content, 2_000),
    requestId: boundedUsageString(payload.request_id, 128),
    upstreamRequestId: boundedUsageString(payload.upstream_request_id, 256),
    details: parseAccountUsageDetails(payload.other),
  }
}

function assertCompleteRequestUsage(data: unknown, page: NewApiAccountUsagePage, userId: number, requestId?: string): void {
  // Log ids are display positions. A second page cannot be joined reliably, and
  // filtering malformed rows or defaulting a missing quota to zero loses evidence.
  if (!requestId || !isRecord(data) || data.page !== 1 || !Array.isArray(data.items)
    || data.total !== data.items.length || data.total !== page.records.length || data.total > 100
    || !Number.isSafeInteger(data.page_size) || page.pageSize < data.total || page.pageSize < 1
    || data.items.some((row) => {
      if (!isRecord(row) || row.request_id !== requestId || (row.user_id !== undefined && row.user_id !== userId)
        || !Number.isSafeInteger(row.quota) || Number(row.quota) < 0 || !Number.isSafeInteger(row.type)) return true
      const other = row.other == null || row.other === '' ? {} : readJsonRecord(row.other)
      return !other || Boolean(row.task_id || other.task_id)
    })) {
    throw new Error('这次请求的用量明细不完整，请稍后再查。')
  }
}

export function parseAccountUsageStats(payload: unknown): NewApiAccountUsageStats {
  const data = isRecord(payload) ? payload : {}
  return {
    quota: nonNegativeUsageNumber(data.quota),
    rpm: nonNegativeUsageNumber(data.rpm),
    tpm: nonNegativeUsageNumber(data.tpm),
  }
}

// GET /api/log/self's envelope data -- common.PageInfo (common/page_info.go)
// with its Items field populated from model.GetUserLogs. page/page_size/total
// default to new-api's own GetPageQuery defaults (page 1, page size 10) if
// somehow absent, so a malformed pagination header degrades to "page 1 of
// whatever came back" instead of throwing away a page of real usage data.
export function parseAccountUsagePage(
  payload: unknown,
  stats: NewApiAccountUsageStats = { quota: 0, rpm: 0, tpm: 0 },
): NewApiAccountUsagePage {
  const data = isRecord(payload) ? payload : null
  const items = data && Array.isArray(data.items) ? data.items : []
  const records: NewApiAccountUsageRecord[] = []
  for (const entry of items) {
    const record = parseAccountUsageRecord(entry)
    if (record) records.push(record)
  }
  return {
    page: data ? asFiniteNumber(data.page, 1) : 1,
    pageSize: data ? asFiniteNumber(data.page_size, 10) : 10,
    total: data ? asFiniteNumber(data.total, 0) : 0,
    records,
    stats,
  }
}

export function parseAccountDashboardRecord(payload: unknown): NewApiAccountDashboardRecord | null {
  if (!isRecord(payload)) return null
  const createdAt = safeIntegerFromWire(payload.created_at)
  if (createdAt === null || createdAt <= 0) return null
  const modelName = asString(payload.model_name, '').trim().slice(0, 128) || '未知模型'
  return {
    createdAt,
    modelName,
    tokenUsed: nonNegativeUsageNumber(payload.token_used),
    count: nonNegativeUsageNumber(payload.count),
    quota: nonNegativeUsageNumber(payload.quota),
  }
}

export function parseAccountDashboardData(
  payload: unknown,
  query: NewApiAccountDashboardQuery,
): NewApiAccountDashboardData {
  const entries = Array.isArray(payload) ? payload : []
  const maxRows = 20_000
  const discardedCount = Math.max(0, entries.length - maxRows)
  // 用量账单的「24 小时」从 24 小时前所在的整点问起（new-api 的看板行只记到整点，起点落在半点上
  // 最早那一小时整行不回，#1093 第 4 条），跨度最多 24 小时 59 分 59 秒，仍要按小时分桶画图。
  const { hourly, ...range } = query
  const bucketSeconds = hourly || Math.max(0, query.endTimestamp - query.startTimestamp) <= 25 * 60 * 60
    ? 60 * 60
    : 24 * 60 * 60
  const buckets = new Map<number, NewApiAccountDashboardBucket>()
  const modelTotals = new Map<string, NewApiAccountDashboardModelTotal>()
  let quota = 0
  let count = 0
  let tokens = 0

  // Bound the number of rows before parsing and aggregating. The response has
  // already been bounded by performRequest's byte limit, but this guard keeps
  // a permissive upstream from expanding renderer-facing state without limit.
  for (const entry of entries.slice(0, maxRows)) {
    const record = parseAccountDashboardRecord(entry)
    if (!record) continue
    const timestamp = Math.floor(record.createdAt / bucketSeconds) * bucketSeconds
    const bucket = buckets.get(timestamp) ?? {
      timestamp,
      quota: 0,
      count: 0,
      tokens: 0,
      // Model names come from the server verbatim. A plain object would hand
      // keys such as "__proto__" or "constructor" a shared built-in, and the
      // += below would then write onto it for the whole main process.
      models: Object.create(null) as Record<string, NewApiAccountDashboardMetric>,
    }
    const bucketModel = bucket.models[record.modelName] ?? { quota: 0, count: 0, tokens: 0 }
    bucketModel.quota += record.quota
    bucketModel.count += record.count
    bucketModel.tokens += record.tokenUsed
    bucket.models[record.modelName] = bucketModel
    bucket.quota += record.quota
    bucket.count += record.count
    bucket.tokens += record.tokenUsed
    buckets.set(timestamp, bucket)

    const model = modelTotals.get(record.modelName) ?? {
      model: record.modelName,
      quota: 0,
      count: 0,
      tokens: 0,
    }
    model.quota += record.quota
    model.count += record.count
    model.tokens += record.tokenUsed
    modelTotals.set(record.modelName, model)
    quota += record.quota
    count += record.count
    tokens += record.tokenUsed
  }

  return {
    ...range,
    buckets: [...buckets.values()].sort((left, right) => left.timestamp - right.timestamp),
    models: [...modelTotals.values()].sort((left, right) => (
      right.quota - left.quota
      || right.count - left.count
      || left.model.localeCompare(right.model)
    )),
    quota,
    count,
    tokens,
    discardedCount,
  }
}

export function parseAccountTaskRecord(payload: unknown): NewApiAccountTaskRecord | null {
  if (!isRecord(payload)) return null
  const id = asFiniteNumber(payload.id, Number.NaN)
  if (!Number.isSafeInteger(id) || id <= 0) return null
  const properties = parseJsonRecord(payload.properties)
  return {
    id,
    taskId: boundedUsageString(payload.task_id, 256),
    platform: boundedUsageString(payload.platform, 64),
    group: boundedUsageString(payload.group, 128),
    quota: nonNegativeUsageNumber(payload.quota),
    action: boundedUsageString(payload.action, 64),
    status: boundedUsageString(payload.status, 32),
    failReason: boundedUsageString(payload.fail_reason, 2_000),
    resultUrl: boundedUsageString(payload.result_url, 2_048),
    submitAt: unixSecondsToIso(payload.submit_time) ?? '',
    startAt: unixSecondsToIso(payload.start_time) ?? '',
    finishAt: unixSecondsToIso(payload.finish_time) ?? '',
    progress: boundedUsageString(payload.progress, 32),
    originModelName: boundedUsageString(properties.origin_model_name, 128),
    upstreamModelName: boundedUsageString(properties.upstream_model_name, 128),
  }
}

export function parseAccountTaskPage(payload: unknown): NewApiAccountTaskPage {
  const data = isRecord(payload) ? payload : null
  const items = data && Array.isArray(data.items) ? data.items : []
  const tasks: NewApiAccountTaskRecord[] = []
  for (const entry of items) {
    const task = parseAccountTaskRecord(entry)
    if (task) tasks.push(task)
  }
  return {
    page: data ? asFiniteNumber(data.page, 1) : 1,
    pageSize: data ? asFiniteNumber(data.page_size, 10) : 10,
    total: data ? asFiniteNumber(data.total, 0) : 0,
    tasks,
  }
}

// One entry of GET /api/token/'s `items` array. Mirrors
// parseAccountUsageRecord's own "drop a malformed row instead of failing the
// whole page" posture -- one bad token row should shrink the Key 管理 list by
// one row, not blank it entirely.
//
// I3: this function's field list is a hand-picked whitelist, not a spread or
// a generic mapper -- it must stay that way even if model.Token grows new
// fields upstream. The key parser is fail-closed: only MaskTokenKey's
// 4 + 10 asterisks + 4 shape is allowed through, never a full secret.
function parseMaskedTokenKey(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  const withoutPrefix = trimmed.startsWith('sk-') ? trimmed.slice(3) : trimmed
  return /^[A-Za-z0-9]{4}\*{10}[A-Za-z0-9]{4}$/.test(withoutPrefix)
    ? `sk-${withoutPrefix}`
    : ''
}

// 编辑不能用列表的展示默认值。已用量只供读回核对，缺失时不能假定为零。
function quotaChangeRecord(data: unknown, id: number, owner: number) {
  if (!isRecord(data) || data.id !== id || (data.user_id !== undefined && data.user_id !== owner)
    || typeof data.status !== 'number' || ![1, 2, 3, 4].includes(data.status)
    || typeof data.name !== 'string' || typeof data.group !== 'string'
    || typeof data.expired_time !== 'number' || !Number.isSafeInteger(data.expired_time)
    || (data.expired_time !== -1 && data.expired_time <= 0)
    || typeof data.remain_quota !== 'number' || !Number.isSafeInteger(data.remain_quota)
    || typeof data.unlimited_quota !== 'boolean' || typeof data.model_limits_enabled !== 'boolean'
    || typeof data.model_limits !== 'string' || (typeof data.allow_ips !== 'string' && data.allow_ips !== null)
    || typeof data.cross_group_retry !== 'boolean') return null
  return {
    id, status: data.status, name: data.name, group: data.group, expired_time: data.expired_time,
    used_quota: typeof data.used_quota === 'number' && Number.isSafeInteger(data.used_quota) && data.used_quota >= 0 ? data.used_quota : null,
    remain_quota: data.remain_quota, unlimited_quota: data.unlimited_quota,
    model_limits_enabled: data.model_limits_enabled, model_limits: data.model_limits,
    allow_ips: data.allow_ips, cross_group_retry: data.cross_group_retry,
  }
}

type QuotaChangeRecord = NonNullable<ReturnType<typeof quotaChangeRecord>>

function matchesQuotaReadback(before: QuotaChangeRecord, after: QuotaChangeRecord, remaining: number, unlimited: boolean): boolean {
  if (after.unlimited_quota !== unlimited || after.name !== before.name || after.group !== before.group
    || after.expired_time !== before.expired_time || after.allow_ips !== before.allow_ips
    || after.model_limits_enabled !== before.model_limits_enabled || after.model_limits !== before.model_limits
    || after.cross_group_retry !== before.cross_group_retry) return false
  if (unlimited || after.remain_quota === remaining) return true
  // 写完到读回之间还可能消费。只认已用量刚好增加的那一笔；比较差值，以免合计超出安全整数。
  return after.remain_quota >= 0 && after.remain_quota < remaining
    && before.used_quota !== null && after.used_quota !== null
    && after.used_quota - before.used_quota === remaining - after.remain_quota
}

export function parseAccountKey(payload: unknown): NewApiAccountKey | null {
  if (!isRecord(payload)) return null
  const id = asFiniteNumber(payload.id, Number.NaN)
  if (!Number.isInteger(id) || id <= 0) return null
  const createdSeconds = payload.created_time
  const createdAt = typeof createdSeconds === 'number' && Number.isFinite(createdSeconds)
    ? new Date(createdSeconds * 1000).toISOString()
    : ''
  const expiredSeconds = payload.expired_time
  const expiredAt = typeof expiredSeconds === 'number' && Number.isFinite(expiredSeconds) && expiredSeconds > 0
    ? new Date(expiredSeconds * 1000).toISOString()
    : null
  const accessedSeconds = payload.accessed_time
  const accessedAt = typeof accessedSeconds === 'number' && Number.isFinite(accessedSeconds) && accessedSeconds > 0
    ? new Date(accessedSeconds * 1000).toISOString()
    : null
  return {
    id,
    name: asString(payload.name, ''),
    maskedKey: parseMaskedTokenKey(payload.key),
    group: asString(payload.group, ''),
    status: asFiniteNumber(payload.status, 0),
    remainQuota: asFiniteNumber(payload.remain_quota, 0),
    unlimitedQuota: asBoolean(payload.unlimited_quota, false),
    usedQuota: asFiniteNumber(payload.used_quota, 0),
    createdAt,
    expiredAt,
    accessedAt,
  }
}

// GET /api/user/models's data: service.GetGroupsEnabledModels, a plain
// []string of model names (rc.44 controller/user.go GetUserModels).
export function parseGroupModels(payload: unknown): string[] {
  if (!Array.isArray(payload)) throw new Error('分组模型响应格式异常')
  return [...new Set(payload.flatMap((entry) => {
    if (typeof entry !== 'string') return []
    const model = entry.trim()
    return model && model.length <= 200 ? [model] : []
  }))]
}

export interface NewApiModelPrice {
  model: string
  /** 1: one price per call (modelPrice, US dollars at group ratio 1); 0: priced by tokens. */
  quotaType: number
  modelPrice: number
  /** Billed by an expression or a billing plugin, so modelPrice is not what a call costs. */
  expressionPriced: boolean
  /** Token-priced models: input price as a ratio (1 = US$2 per million tokens at group ratio 1). Left out when the entry had none. */
  modelRatio?: number
  /** Output tokens cost this many times the input price. */
  completionRatio?: number
  /** The groups that enable the model (`all` means every usable group), as the site lists them. */
  groups?: string[]
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

export interface NewApiModelPricing {
  models: NewApiModelPrice[]
  /** The ratio this account pays in each usable group, group-to-group ratios applied. */
  groupRatios: Record<string, number>
}

// GET /api/pricing (controller/pricing.go GetPricing): `data` is []model.Pricing
// filtered to the account's usable groups, and `group_ratio` sits next to it at
// the top level with the account's group-to-group ratios already applied when
// the request is authenticated. An entry this does not understand is skipped,
// not fatal: the canvas then shows 价格暂未获取 for that model.
export function parseModelPricing(data: unknown, payload: unknown): NewApiModelPricing {
  if (!Array.isArray(data)) throw new Error('价目响应格式异常')
  const models: NewApiModelPrice[] = []
  const seen = new Set<string>()
  for (const entry of data.slice(0, maximumPricingModels)) {
    if (!isRecord(entry) || typeof entry.model_name !== 'string') continue
    const model = entry.model_name.trim()
    if (!model || model.length > 200 || /[\x00-\x1F\x7F]/.test(model) || seen.has(model)) continue
    if (typeof entry.quota_type !== 'number' || !Number.isFinite(entry.quota_type)) continue
    if (typeof entry.model_price !== 'number' || !Number.isFinite(entry.model_price)) continue
    seen.add(model)
    const expressionPriced = (typeof entry.billing_expr === 'string' && entry.billing_expr.trim() !== '')
      || (typeof entry.billing_mode === 'string' && entry.billing_mode.trim() !== '')
      || (Array.isArray(entry.billing_plugin_variants) && entry.billing_plugin_variants.length > 0)
    const modelRatio = nonNegativeNumber(entry.model_ratio)
    const completionRatio = nonNegativeNumber(entry.completion_ratio)
    const groups = Array.isArray(entry.enable_groups)
      ? [...new Set(entry.enable_groups.slice(0, maximumPricingGroups).flatMap((group) => (
        typeof group === 'string' && group.trim() && group.length <= 128 && !/[\x00-\x1F\x7F]/.test(group) ? [group.trim()] : []
      )))]
      : undefined
    models.push({
      model, quotaType: entry.quota_type, modelPrice: entry.model_price, expressionPriced,
      ...(modelRatio === undefined ? {} : { modelRatio }),
      ...(completionRatio === undefined ? {} : { completionRatio }),
      ...(groups ? { groups } : {}),
    })
  }
  const groupRatios: Record<string, number> = {}
  const rawRatios = isRecord(payload) && isRecord(payload.group_ratio) ? payload.group_ratio : {}
  for (const [group, ratio] of Object.entries(rawRatios).slice(0, maximumPricingModels)) {
    if (!group.trim() || group.length > 128 || /[\x00-\x1F\x7F]/.test(group)) continue
    if (typeof ratio === 'number' && Number.isFinite(ratio) && ratio >= 0) groupRatios[group] = ratio
  }
  return { models, groupRatios }
}

export function parseUsableGroups(payload: unknown): NewApiUsableGroup[] {
  if (!isRecord(payload)) throw new Error('可用分组响应格式异常')
  return Object.entries(payload).flatMap(([name, raw]) => {
    if (!name.trim()) return []
    if (typeof raw === 'string') {
      return [{ name, description: raw.trim() || name, ratio: 1 }]
    }
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return [{ name, description: name, ratio: raw }]
    }
    if (!isRecord(raw)) return []
    const ratio = raw.ratio
    return [{
      name,
      description: asString(raw.desc, name),
      ratio: typeof ratio === 'number' || typeof ratio === 'string' ? ratio : 1,
    }]
  }).sort((left, right) => {
    if (left.name === 'default') return -1
    if (right.name === 'default') return 1
    return left.name.localeCompare(right.name, 'zh-CN')
  })
}

// GET /api/token/'s envelope data -- the same common.PageInfo
// (common/page_info.go) shape as GET /api/log/self, confirmed directly from
// GetAllTokens (controller/token.go): pageInfo.SetTotal(...) /
// pageInfo.SetItems(...) then common.ApiSuccess(c, pageInfo). Defaults mirror
// parseAccountUsagePage's for the same reason -- a malformed pagination
// header degrades to "page 1 of whatever came back" instead of discarding a
// page of real key data.
export function parseAccountKeysPage(payload: unknown): NewApiAccountKeysPage {
  const data = isRecord(payload) ? payload : null
  const items = data && Array.isArray(data.items) ? data.items : []
  const keys: NewApiAccountKey[] = []
  for (const entry of items) {
    const key = parseAccountKey(entry)
    if (key) keys.push(key)
  }
  return {
    page: data ? asFiniteNumber(data.page, 1) : 1,
    pageSize: data ? asFiniteNumber(data.page_size, 10) : 10,
    total: data ? asFiniteNumber(data.total, 0) : 0,
    keys,
  }
}

function normalizeExpiresAt(value: unknown): string | null {
  if (typeof value === 'string' && value) return value
  if (typeof value === 'number' && Number.isFinite(value)) {
    // new-api reports epoch seconds for *_time fields elsewhere in the API;
    // treat this the same way rather than assuming milliseconds.
    return new Date(value * 1000).toISOString()
  }
  return null
}

export interface NewApiRawLoginData {
  accessToken: string
  accessExpiresAt: string | null
  account: NewApiAccountProfile
}

export function parseLoginResponseData(payload: unknown): NewApiRawLoginData {
  if (!isRecord(payload)) throw new Error('登录响应格式异常')
  const accessToken = asString(payload.access_token, '')
  if (!accessToken) throw new Error('登录响应缺少访问令牌')
  return {
    accessToken,
    accessExpiresAt: normalizeExpiresAt(payload.access_expires_at),
    account: parseAccountProfile(payload.user),
  }
}

const codexStartupTicketPattern = /^[A-Za-z0-9_-]{32,128}$/

export function parseCodexStartupTicket(payload: unknown): NewApiCodexStartupTicket {
  const data = isRecord(payload) ? payload : null
  const ticket = data && typeof data.ticket === 'string' ? data.ticket : ''
  const expiresIn = data ? data.expires_in : undefined
  if (!codexStartupTicketPattern.test(ticket)
    || typeof expiresIn !== 'number' || !Number.isInteger(expiresIn) || expiresIn < 10 || expiresIn > 600) {
    throw new Error('Codex 中文启动凭证格式无效')
  }
  return { ticket, expiresInSeconds: expiresIn }
}

export interface NewApiRawRefreshData {
  accessToken: string
  accessExpiresAt: string | null
}

export function parseRefreshResponseData(payload: unknown): NewApiRawRefreshData {
  const data = isRecord(payload) ? payload : null
  const accessToken = data ? asString(data.access_token, '') : ''
  if (!accessToken) throw new Error('续期响应缺少访问令牌')
  return { accessToken, accessExpiresAt: normalizeExpiresAt(data?.access_expires_at) }
}

export interface NewApiResetPasswordResult {
  newPassword: string
}

// Unlike every other envelope this file unwraps, ResetPassword's success
// `data` field is the freshly generated password itself -- a bare string,
// not an object (controller/misc.go: `"data": password`). Guards against a
// missing/blank value rather than assuming the shape, the same defensive
// posture as every other parse* function here.
export function parseResetPasswordResponseData(payload: unknown): NewApiResetPasswordResult {
  if (typeof payload !== 'string' || !payload.trim()) {
    throw new Error('重置密码响应格式异常，未返回新密码')
  }
  return { newPassword: payload }
}

export interface NewApiRawChangePasswordData {
  accessToken: string
  accessExpiresAt: string | null
}

// PUT /api/user/self's success envelope when a password change actually
// happened (controller/user.go's UpdateSelf, the `if updatePassword {...}`
// branch) is *not* the plain {success,message} every other write in this
// file returns -- it hands back a fresh AuthBundle {access_token, token_type,
// access_expires_at, session}, because the access token this same request
// was authenticated with is about to become stale the instant this call
// commits (service/auth_session.go's AdvanceCurrentSessionToUserVersion bumps
// this *session's* stored auth-version counter to match the just-changed
// password, but deliberately does not rotate the refresh-token secret --
// only *other* sessions get revoked (RevokeOtherUserSessions), current-caller
// excluded). Practically: the desktop app's already-captured refresh cookie
// keeps working unchanged; only the access_token needs to be swapped in for
// this session to keep making authenticated calls without a spurious 401.
// Confirmed identical between the `main` branch and the exact v1.0.0-rc.24
// tag xm.solov.cc is pinned to (byte-for-byte, both the handler and the
// service function it calls).
//
// Returns null instead of throwing on a missing/malformed bundle: by the
// time this is called, envelope.success was already true, so the password
// itself genuinely changed -- a parse hiccup here must not fail the whole
// operation. changePassword()'s caller just skips the optimistic in-place
// session update in that case; the next authenticated call in this session
// would 401 against the superseded access token and self-heal via the
// ordinary silent-refresh path (withSession/retryAfterSilentRefresh), since
// -- per the paragraph above -- the refresh cookie was never invalidated.
export function parseChangePasswordResponseData(payload: unknown): NewApiRawChangePasswordData | null {
  if (!isRecord(payload)) return null
  const accessToken = asString(payload.access_token, '')
  if (!accessToken) return null
  return { accessToken, accessExpiresAt: normalizeExpiresAt(payload.access_expires_at) }
}

// POST /api/verify's success data (service/security_verification.go
// SecurityProof). Only proof_token matters: it is spent on the very next
// request, and the server accepts it once. Null rather than a thrown error on
// a missing token: the change then goes out without a proof and the server's
// own refusal ("需要安全验证") is what the user reads -- the same as before
// this check existed, with no wording of ours in between.
function parseSecurityProofToken(payload: unknown): string | null {
  if (!isRecord(payload)) return null
  return asString(payload.proof_token, '') || null
}

// rc.24's own Chinese for a wrong current password (i18n
// user.original_password_error), which account-errors.ts already turns into
// "原密码错误，请重新输入". rc.40 says it in English with a code instead, in
// two places: the security check (SECURITY_VERIFICATION_FAILED -- with the
// password method a wrong password is its only cause, since xm.solov.cc does
// not encrypt passwords in transit) and, should the password change between
// the check and the change, UpdateSelf itself (CURRENT_PASSWORD_INVALID).
const originalPasswordRejectedMessage = '原密码错误'
const originalPasswordRejectedCodes = new Set(['SECURITY_VERIFICATION_FAILED', 'CURRENT_PASSWORD_INVALID'])

function isOriginalPasswordRejected(raw: NewApiRawResponse): boolean {
  const envelope = isRecord(raw.payload) ? raw.payload : null
  return envelope !== null && envelope.success !== true
    && typeof envelope.code === 'string' && originalPasswordRejectedCodes.has(envelope.code)
}

function unwrapPasswordChangeEnvelope(raw: NewApiRawResponse, secrets: readonly string[]): unknown {
  return withRequestDiagnostics(raw, () => {
    if (isOriginalPasswordRejected(raw)) throw new Error(originalPasswordRejectedMessage)
    return readEnvelope(raw, '修改密码', secrets)
  })
}

// Whether the reply to PUT /api/user/self proves the new password was NOT
// stored. Read from v1.0.0-rc.44 controller/user.go UpdateSelf: every check
// that runs before model.ChangeUserPassword stores it (input, the step-up
// proof, the current password, the password policy) refuses with new-api's
// own JSON under 500 -- code-less, or a writeSecurityOperationError code that
// is not AUTH_*. What can still fail after the store (PublishUserAuthCache,
// AdvanceCurrentSessionToUserVersion) leaves through writeAuthSessionError as
// an AUTH_* code with 401/409/429/500, and the auth middleware refuses with
// the same AUTH_* codes before the handler even runs, so an AUTH_* refusal
// proves nothing either way. A 4xx that is not JSON at all is the rate
// limiter or a gateway turning the request away before new-api saw it. A 5xx,
// a 2xx that is not new-api's JSON, or no reply at all may have come back
// after the password was already changed (N6).
function passwordChangeRefusedBeforeStore(raw: NewApiRawResponse): boolean {
  const envelope = isRecord(raw.payload) ? raw.payload : null
  if (!envelope) return raw.status >= 400 && raw.status < 500
  if (envelope.success === true || raw.status >= 500) return false
  return !(typeof envelope.code === 'string' && envelope.code.startsWith('AUTH_'))
}

// Captures every Set-Cookie the server sent, stripped down to bare
// "name=value" pairs (attributes like Path/HttpOnly/SameSite dropped). The
// main process has no browser cookie jar (RECON 坑3), so this is the only
// record of the refresh cookie; it is replayed verbatim on refresh rather
// than assuming a specific cookie name, since RECON never confirmed one.
export function extractSessionCookies(headers: Headers): string[] {
  return headers.getSetCookie()
    .map((entry) => entry.split(';', 1)[0].trim())
    .filter((entry) => entry.length > 0 && entry.includes('='))
}

// The bare cookie *value* -- the part after "=" -- is exactly as sensitive as
// the refresh cookie itself (I13). If a misbehaving backend, proxy, or WAF
// ever echoed the Cookie header (or a fragment of it) back into a response's
// JSON `message` field, unwrapEnvelope's redaction previously had no idea the
// value was secret and would let it straight through into the thrown Error's
// .message -- which two call sites then log verbatim: registerTrustedHandler
// folds every failed account:* IPC call's error.message into the runtime log
// (ipc.ts), and main.ts logs a failed startup restore (restoreActive in
// realm-account-service.ts) through runtimeLog.exception, which copies
// error.message into the entry's `message` and keeps the error, cause
// included, under an `error` key, and runtime-log.ts's key-name-based
// sanitizeValue redacts neither. Both land in the persisted runtime.jsonl
// and, from there, in a user's feedback export. Keeping just the value rather
// than the whole "name=value" pair still redacts the pair when both appear
// together (the value substring is found and blanked out either way), while
// also catching the value alone if a response echoes it without the cookie's
// name.
function cookieValueSecrets(cookies: readonly string[]): string[] {
  return cookies
    .map((entry) => entry.slice(entry.indexOf('=') + 1))
    .filter((value) => value.length > 0)
}

export function computeBalanceDisplay(quota: number, quotaPerUnit: number): number {
  if (!Number.isFinite(quotaPerUnit) || quotaPerUnit <= 0) {
    throw new Error('无法获取余额换算比例，请稍后重试')
  }
  return quota / quotaPerUnit
}

export function buildCliKeyName(prefix = 'xingmang-desktop'): string {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12)
  return `${prefix}-${Date.now().toString(36)}-${suffix}`.slice(0, 128)
}

function collectionEntries(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload
  if (!isRecord(payload)) return []
  for (const key of ['items', 'records', 'tokens', 'data']) {
    if (Array.isArray(payload[key])) return payload[key] as unknown[]
  }
  return []
}

// The listing only carries the server's mask of each secret (first 4, ten
// stars, last 4: MaskTokenKey in model/token.go, unchanged from rc.24 to
// main). A cached plaintext is handed back only when it agrees with the mask
// of the very record picked for reuse, so an entry that is not that key's
// secret -- the other site's key under a colliding id, a damaged cache -- falls
// back to a reveal instead of being written into a tool. A mask this parser
// does not recognize falls back the same way.
export function knownCliKeyForRecord(
  payload: unknown,
  match: NewApiExistingCliKeyMatch,
  knownKeys: readonly NewApiKnownCliKey[] | undefined,
): string | null {
  const known = knownKeys?.find((entry) => entry.id === match.id)?.key
  if (typeof known !== 'string' || !/^sk-\S{8,509}$/.test(known)) return null
  const record = collectionEntries(payload).find((entry) => isRecord(entry) && entry.id === match.id)
  const masked = isRecord(record) ? parseMaskedTokenKey(record.key) : ''
  const secret = known.slice(3)
  return masked && masked === `sk-${secret.slice(0, 4)}**********${secret.slice(-4)}` ? known : null
}

// Step 2 of the CLI-key three-call flow (RECON 坑1): POST /api/token/ never
// returns the new record's id, so it has to be found again by the unique
// name buildCliKeyName() generated for it. A managed name is stable, so older
// keys can share it: the one just created is the highest id.
export function findCliKeyIdByName(payload: unknown, name: string): number | null {
  let newest: number | null = null
  for (const entry of collectionEntries(payload)) {
    if (!isRecord(entry)) continue
    if (asString(entry.name, '') !== name) continue
    const id = entry.id
    if (typeof id === 'number' && Number.isInteger(id) && id > 0 && (newest === null || id > newest)) newest = id
  }
  return newest
}

export interface NewApiExistingCliKeyMatch {
  id: number
  name: string
}

const chatKeyNameSuffix = '对话'

export const chatKeyDisabledMessage = '对话用的 API Key 被你停用了'

export class ChatKeyDisabledError extends Error {
  constructor() {
    super(chatKeyDisabledMessage)
    this.name = 'ChatKeyDisabledError'
  }
}

// 分组名很长时，50 字节一截「-对话」就没了，可能跟同组工具那把同名：这种不用，照旧用随机的 xingmang-chat-*。
function buildChatKeyName(username: string, group: string): string | null {
  const name = buildAccountKeyName(username, group, chatKeyNameSuffix)
  return name?.endsWith(`-${chatKeyNameSuffix}`) ? name : null
}

// AI 对话签过的 Key 叫什么：#1106 起是「用户名-分组-对话」，更早是随机的 xingmang-chat-*，
// 历史账号那套固定叫 xingmang-chat。对话缓存里不是这几种的，是以前按分组复用拿到的工具那把（#1077）。
export function isChatKeyName(name: string, username: string, group: string): boolean {
  return name === buildChatKeyName(username, group) || /^xingmang-chat(?:-|$)/.test(name)
}

// 本机没有缓存时也要尊重停用。只有能证明可用的那把更新，才能越过同组对话的停用记录。
function hasDisabledChatKey(records: readonly unknown[], group: string, isChatName: (name: string) => boolean, usableId = 0): boolean {
  return records.some((entry) => {
    if (!isRecord(entry) || entry.group !== group || entry.status !== 2 || !isChatName(asString(entry.name, ''))) return false
    const id = entry.id
    return typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || id >= usableId
  })
}

// reusable: which names this caller may take over. Matching on group alone
// handed the AI chat the tool key of the same group and wrote keys the user
// made by hand on the web into the CLIs (#1077).
export function findNewestUsableCliKeyByGroup(
  payload: unknown,
  group: string,
  reusable: (name: string) => boolean,
  nowSeconds = Math.floor(Date.now() / 1_000),
): NewApiExistingCliKeyMatch | null {
  let best: NewApiExistingCliKeyMatch | null = null
  for (const entry of collectionEntries(payload)) {
    if (!isRecord(entry) || asString(entry.group, '') !== group) continue
    const name = asString(entry.name, '')
    if (!reusable(name)) continue
    if (asFiniteNumber(entry.status, 0) !== 1) continue
    const expiredTime = asFiniteNumber(entry.expired_time, -1)
    if (expiredTime !== -1 && expiredTime <= nowSeconds) continue
    const unlimitedQuota = entry.unlimited_quota === true
    const remainQuota = asFiniteNumber(entry.remain_quota, 0)
    if (!unlimitedQuota && remainQuota <= 0) continue
    // A key limited to some models or source IPs on the web would break a CLI
    // outright, so it is passed over; a revoked key's replacement does not
    // copy these two limits either.
    if (entry.model_limits_enabled === true || asString(entry.allow_ips, '').trim()) continue
    const id = entry.id
    if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) continue
    if (!best || id > best.id) best = { id, name }
  }
  return best
}

// A key this app issued for a tool whose per-key limit is used up (the
// 按工具分账 cap). Its existence means someone deliberately capped this tool:
// creating a fresh unlimited key under the same name would silently lift that
// cap, so provisioning stops instead. Expired or disabled keys are not this.
// newerThanId: a usable key under the same name that is newer than every
// used-up cap is the user's own later reset and may be reused; an older one
// is not -- reusing it would fall back past the newest cap (#475). Records
// without a readable id are counted, so an unreadable listing never lifts a cap.
// names: every name this one key has gone by -- keys issued before the
// username-group naming still carry the old fixed name, and their caps hold.
export function hasExhaustedCappedCliKey(payload: unknown, names: readonly string[], group: string, newerThanId = 0): boolean {
  for (const entry of collectionEntries(payload)) {
    if (!isRecord(entry) || !names.includes(asString(entry.name, '')) || asString(entry.group, '') !== group) continue
    if (entry.unlimited_quota === true) continue
    const id = entry.id
    if (typeof id === 'number' && Number.isInteger(id) && id > 0 && id <= newerThanId) continue
    const status = asFiniteNumber(entry.status, 0)
    if (status === 4 || (status === 1 && asFiniteNumber(entry.remain_quota, 0) <= 0)) return true
  }
  return false
}

// A key this app issued for a tool that the user disabled or let expire on
// the web (0.2.24 深查 D3). Like a used-up cap it is a deliberate stop: a
// fresh unlimited, never-expiring key under the same name would silently undo
// it, and so would falling back to an older usable sibling, so provisioning
// stops instead. newerThanId: a usable key newer than the stopped one (the
// user re-enabled it, or one was issued in its place before this check
// existed) is reused as before. A key deleted on the web is gone from the
// listing, and one left behind by a group rename sits in the old group, so
// both still get a fresh key (#1074). The server only flips an expired key to
// status 3 once it next sees it in use (model/token.go ValidateUserToken), so
// the expiry is read too, on the same boundary findNewestUsableCliKeyByGroup
// skips it at. Records without a readable id are counted, as above.
export function hasStoppedCliKey(
  payload: unknown,
  names: readonly string[],
  group: string,
  newerThanId = 0,
  nowSeconds = Math.floor(Date.now() / 1_000),
): boolean {
  for (const entry of collectionEntries(payload)) {
    if (!isRecord(entry) || !names.includes(asString(entry.name, '')) || asString(entry.group, '') !== group) continue
    const id = entry.id
    if (typeof id === 'number' && Number.isInteger(id) && id > 0 && id <= newerThanId) continue
    const status = asFiniteNumber(entry.status, 0)
    const expiredTime = asFiniteNumber(entry.expired_time, -1)
    if (status === 2 || status === 3 || (status === 1 && expiredTime !== -1 && expiredTime <= nowSeconds)) return true
  }
  return false
}

export function parseCliKeySecret(payload: unknown): string | null {
  const data = isRecord(payload) ? payload : null
  const candidate = data && typeof data.key === 'string'
    ? data.key
    : typeof payload === 'string' ? payload : null
  if (!candidate?.trim()) return null
  const trimmed = candidate.trim()
  return trimmed.startsWith('sk-') ? trimmed : `sk-${trimmed}`
}

/**
 * Lets one piece of work hold a client's login alone. changePassword is the
 * only exclusive user; every other authenticated request is shared.
 */
export interface SessionRequestGate {
  /** Waits while an exclusive piece of work is queued or running, then runs alongside the other shared ones. */
  shared<T>(work: () => Promise<T>): Promise<T>
  /** Holds new shared work back at once, waits for the shared work already running, then runs alone. */
  exclusive<T>(work: () => Promise<T>): Promise<T>
}

// Why a password change must run alone (rc.44 controller/user.go UpdateSelf):
// the server changes the password and bumps the user's auth version, then
// sends the security notification mail synchronously, and only after that
// advances this login to the new version. Any request carrying this login's
// credential in between answers 401; the silent refresh that follows finds
// the version mismatch and revokes the whole login (service/auth_session.go
// RefreshLoginSession -> user_security_changed). The password has still
// changed, but the change request itself then fails because its login is
// gone. 2026-10-27 a customer resetting their password lost the login this
// way: the balance read the app starts right after signing in landed in that
// gap, and the app went on to remember the temporary password.
//
// Writer-preferring on purpose: once a change is queued, new shared work
// waits behind it, so a steady trickle of reads can neither keep the change
// from starting nor slip in while it runs, and when that work does start it
// reads the access token the change handed back instead of 401-ing on the
// superseded one and spending a refresh. Shared work never nests inside other
// shared work in this client (helpers such as loadUsableGroups take the
// session they are given), which is what keeps the drain from waiting on
// itself.
export function createSessionRequestGate(): SessionRequestGate {
  let running = 0
  let drained: Array<() => void> = []
  let held: Promise<void> | null = null
  async function shared<T>(work: () => Promise<T>): Promise<T> {
    while (held) await held
    running += 1
    try { return await work() }
    finally {
      running -= 1
      if (running === 0) {
        const waiting = drained
        drained = []
        for (const resolve of waiting) resolve()
      }
    }
  }
  async function exclusive<T>(work: () => Promise<T>): Promise<T> {
    while (held) await held
    let release = (): void => undefined
    const hold = new Promise<void>((resolve) => { release = resolve })
    held = hold
    try {
      if (running > 0) await new Promise<void>((resolve) => { drained.push(resolve) })
      return await work()
    } finally {
      if (held === hold) held = null
      release()
    }
  }
  return { shared, exclusive }
}

// new-api (this module) is the first relay backend and, per AGENTS.md's
// multi-backend plan, currently the only one -- so every flag is true. See
// relay-backend.ts's RelayBackendCapabilities for what a future backend
// flipping one of these to false would mean for the renderer.
const newApiCapabilities: RelayBackendCapabilities = {
  supportsRegistration: true,
  supportsPasswordReset: true,
  supportsKeyManagement: true,
  supportsUsage: true,
  supportsBilling: true,
  supportsSubscriptions: true,
  supportsSubscriptionPreference: true,
  supportsSubscriptionPayment: true,
  supportsSubscriptionBalancePurchase: true,
  supportsDashboard: true,
  supportsDashboardTrends: true,
  supportsTasks: true,
  supportsPriceList: true,
  supportsProfileUpdate: true,
  supportsSessionManagement: true,
  supportsAutoKeyProvision: true,
  supportsAccountSession: true,
}

export function createNewApiClient(options: NewApiClientOptions = {}): NewApiClientService {
  const origin = validateBaseUrl(options.baseUrl ?? defaultBaseUrl).origin
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    throw new TypeError('New-Api 客户端超时必须是 1 到 120000 毫秒的整数')
  }
  const maxResponseBytes = options.maxResponseBytes ?? defaultMaxResponseBytes
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new TypeError('New-Api 客户端响应上限必须是正整数')
  }
  const lostRefreshRetryDelayMs = options.lostRefreshRetryDelayMs ?? defaultLostRefreshRetryDelayMs
  if (!Number.isInteger(lostRefreshRetryDelayMs) || lostRefreshRetryDelayMs < 0 || lostRefreshRetryDelayMs > 10_000) {
    throw new TypeError('New-Api 客户端补续等待必须是 0 到 10000 毫秒的整数')
  }
  const ctx: RequestContext = {
    fetchImpl: options.fetchImpl ?? fetch,
    timeoutMs,
    maxResponseBytes,
    origin,
    retryOffProxy: options.retryOffProxy,
  }

  const legalDocumentCache = new Map<NewApiLegalDocumentKind, { expiresAt: number; value: NewApiLegalDocument }>()
  // GET /api/status is the one request that is repeated on a timer: it
  // carries the conversion rate the balance needs and the dashboard
  // announcement timeline. The relay operator once counted ~3,000 hits a day
  // from a single machine, so every consumer goes through this one read and
  // the renderer's balance store decides how often it happens.
  let sharedStatus: { fetchedAt: number; data: unknown } | null = null
  let sharedStatusInFlight: Promise<unknown> | null = null
  // The last timeline a successful read produced. A failed read keeps it, so a
  // network blip neither empties the list nor brings old entries back unread.
  let timeline: { fetchedAt: number; bulletins: RelayNoticeBulletin[] } | null = null
  const readSharedStatus = (label: string): Promise<unknown> => {
    if (sharedStatus && Date.now() - sharedStatus.fetchedAt < sharedStatusReuseMs) return Promise.resolve(sharedStatus.data)
    if (sharedStatusInFlight) return sharedStatusInFlight
    const request = (async () => {
      try {
        const data = unwrapEnvelope(await performRequest(ctx, statusPath, { method: 'GET' }, label), label, [])
        const fetchedAt = Date.now()
        sharedStatus = { fetchedAt, data }
        timeline = { fetchedAt, bulletins: parseNoticeBulletins(data, origin) }
        return data
      } finally {
        sharedStatusInFlight = null
      }
    })()
    sharedStatusInFlight = request
    return request
  }
  let lastNotice: string | null = null
  // 上一次去读公告是什么时候（读成没读成都算），没读成的原因，和正在读的那一次。
  let noticeReadAt: number | null = null
  let noticeFailure: unknown = null
  let noticeInFlight: Promise<string> | null = null

  let session: InternalSession | null = null
  // The profile restoreSession() just read, kept for the balance read that
  // follows it. setSession() drops it, so a token rotation, login, switch or
  // sign-out in between always sends that balance read to the server.
  let restoredProfile: { owner: InternalSession; readAt: number } | null = null
  let ownerGeneration = 0
  let authAttemptGeneration = 0
  const sessionOwners = new WeakMap<InternalSession, number>()
  let refreshInFlight: { current: InternalSession; promise: Promise<InternalSession> } | null = null
  const runRefresh = options.runRefresh ?? (<T>(refresh: () => Promise<T>) => refresh())
  // Every request that carries this login's credential goes through here; see
  // createSessionRequestGate for why a password change has to run alone.
  const requestGate = createSessionRequestGate()
  // 这次登录最近一次续期没等到回话、也没补续成：哪一刻发的、怎么失败的、补续发没发。登录结束那一行日志
  // 带上它，看得出是不是旧凭据过了 30 秒才又拿去用。续期成功、换了登录都清掉。
  let lostRefresh: { sentAt: number; failure: string; retried: boolean } | null = null

  const log = (level: 'info' | 'warn', event: string, message: string, detail: Record<string, unknown>): void => {
    try { options.log?.(level, event, message, detail) } catch { /* 记日志失败不影响登录 */ }
  }

  // Every reassignment of `session` funnels through here so onSessionChange
  // (the active-session notification hook) can never be
  // forgotten at a new call site -- see its doc comment in
  // NewApiClientOptions for why that matters.
  const setSession = (next: InternalSession | null, replaceOwner = true): void => {
    if (replaceOwner) {
      ownerGeneration += 1
      authAttemptGeneration += 1
      lostRefresh = null
    }
    restoredProfile = null
    session = next
    if (next) sessionOwners.set(next, ownerGeneration)
    options.onSessionChange?.(
      next ? { userId: next.userId, cookies: [...next.cookies] } : null,
    )
  }

  const requireSession = (): InternalSession => {
    if (!session) throw new Error('请先登录星芒账号')
    return session
  }

  const assertCurrentOwner = (current: InternalSession): void => {
    if (!session || sessionOwners.get(current) !== ownerGeneration) throw new NewApiSessionChangedError()
  }

  const authHeaders = (current: InternalSession): Record<string, string> => {
    assertCurrentOwner(current)
    return buildAuthHeaders(current)
  }

  const isCurrentAuthAttempt = (attempt: number, owner: number): boolean => (
    attempt === authAttemptGeneration && owner === ownerGeneration
  )

  const assertAuthAttempt = (attempt: number, owner: number): void => {
    if (!isCurrentAuthAttempt(attempt, owner)) throw new NewApiSessionChangedError()
  }

  const assertResultOwner = (current: InternalSession, allowSessionClear: boolean): void => {
    if (allowSessionClear && session === null && ownerGeneration === (sessionOwners.get(current) ?? -2) + 1) return
    assertCurrentOwner(current)
  }

  // Shared by refreshAccessToken, restoreSession, and withSession's own
  // silent-retry below. Deliberately does *not* go through withSession
  // itself: withSession's retry path calls this to recover from a 401, and
  // if the refresh endpoint could itself somehow answer 401, routing through
  // withSession here would recurse into another retry attempt instead of
  // failing cleanly.
  const performRefresh = async (current: InternalSession): Promise<InternalSession> => {
    // No cookie means this session can never be refreshed: that is as final
    // as a 401 from the refresh endpoint, so it must end the login too.
    if (current.cookies.length === 0) throw new NewApiAuthenticationError('没有可用的登录凭据用于续期，请重新登录')
    const raw = await performRequest(
      ctx,
      refreshPath,
      { method: 'POST', headers: { Cookie: current.cookies.join('; ') } },
      '登录状态续期',
    )
    const data = parseRefreshResponseData(unwrapEnvelope(
      raw,
      '登录状态续期',
      [current.accessToken, ...cookieValueSecrets(current.cookies)],
    ))
    const newCookies = extractSessionCookies(raw.headers)
    return {
      ...current,
      accessToken: data.accessToken,
      cookies: newCookies.length > 0 ? newCookies : current.cookies,
    }
  }

  // 续期请求到了服务器、凭据也换了，回话却丢在路上（等满了没回、连接半路断了、网关回了 5xx），手里就
  // 还是旧凭据。服务器只在换完以后 30 秒内还认它，照样发回同一把新凭据（rc.44 model/user_session.go 的
  // RotateUserSessionRefresh）；过了 30 秒再拿去就当被盗，整个登录当场作废。下一次续期常在几分钟后，网络
  // 一抖客户就会被退出来。所以这里在 30 秒内拿同一份旧凭据补续一次：服务器没换过的照常换，换过的
  // 发回同一把。只补一次；同时要续期的请求共用 refreshCurrentSession 的这一次，不会并发续期。等的这一下
  // 里登录换了、退了，就不补。开机恢复不走这里，它有自己的补试（realm-account-service.ts 的
  // restoreAllowingOneTimeout）。
  const refreshAllowingLostAnswer = async (current: InternalSession): Promise<InternalSession> => {
    const sentAt = Date.now()
    const started = performance.now()
    try {
      const refreshed = await performRefresh(current)
      lostRefresh = null
      return refreshed
    } catch (error) {
      if (!refreshAnswerMayBeLost(error)) throw error
      const failure = refreshFailureKind(error)
      await new Promise<void>((resolve) => { setTimeout(resolve, lostRefreshRetryDelayMs) })
      if (session !== current) throw error
      const elapsedMs = Date.now() - sentAt
      // 睡眠时单调时钟可能停走，系统时间又可能被校准。任一计时超限或系统时间倒退就不补发。
      if (elapsedMs < 0 || elapsedMs > lostRefreshRetryLatestMs || performance.now() - started > lostRefreshRetryLatestMs) {
        lostRefresh = { sentAt, failure, retried: false }
        log('warn', 'session.refresh.lost', '续期没等到回话，已过补续时限，这次不补', { failure, elapsedMs })
        throw error
      }
      try {
        const refreshed = await performRefresh(current)
        lostRefresh = null
        log('info', 'session.refresh.retried', '续期没等到回话，补续成功', { failure, elapsedMs })
        return refreshed
      } catch (retryError) {
        if (session === current) lostRefresh = { sentAt, failure, retried: true }
        log('warn', 'session.refresh.retried', '续期没等到回话，补续也没成', { failure, elapsedMs, retryFailure: refreshFailureKind(retryError) })
        throw retryError
      }
    }
  }

  // 服务器不认这次登录、本机跟着结束登录时记一行：以前不记，反馈报告里只看得到前后几次失败，看不出为什么
  // 结束。记的是先被拒的是哪个请求（trigger）、最后拒掉登录的是哪个请求、服务器回的状态码、code 和请求
  // 编号，以及之前有没有续期没等到回话。不记任何凭据（I13）。要在 setSession(null) 之前调，它会清掉 lostRefresh。
  const logSessionEnded = (trigger: NewApiAuthenticationError | null, refusal: NewApiAuthenticationError): void => {
    const refused = authRefusals.get(refusal)
    log('warn', 'session.ended', '服务器不认这次登录了，本机已结束登录', {
      trigger: trigger ? authRefusals.get(trigger)?.request ?? null : null,
      refusedBy: refused?.request ?? null,
      code: refused?.code ?? null,
      message: refusal.message,
      ...requestDiagnosticsOf(refusal),
      ...(lostRefresh ? {
        lostRefreshAgoMs: Date.now() - lostRefresh.sentAt,
        lostRefreshFailure: lostRefresh.failure,
        lostRefreshRetried: lostRefresh.retried,
      } : {}),
    })
  }

  const persistRotation = async (refreshed: InternalSession, previous: InternalSession): Promise<void> => {
    try {
      await options.onCredentialRotation?.({ userId: refreshed.userId, cookies: [...refreshed.cookies] },
        { userId: previous.userId, cookies: [...previous.cookies] })
    } catch {
      // Callback errors may include storage contents. Never surface them.
      throw new NewApiCredentialPersistenceError()
    }
  }

  // Token rotation keeps the same owner. One refresh is shared by concurrent
  // requests, and an older response can never replace a newer credential.
  const refreshCurrentSession = async (current: InternalSession): Promise<InternalSession> => {
    assertCurrentOwner(current)
    if (session !== current) return requireSession()
    if (refreshInFlight?.current === current) return refreshInFlight.promise
    const promise = runRefresh(async () => {
      try {
        const refreshed = await refreshAllowingLostAnswer(current)
        assertCurrentOwner(current)
        if (session !== current) return requireSession()
        try { await persistRotation(refreshed, current) } catch (error) {
          assertCurrentOwner(current)
          // The server has consumed the old cookie. Keep the replacement in
          // memory even when the OS could not save it, without changing owner.
          if (session === current) setSession(refreshed, false)
          throw error
        }
        assertCurrentOwner(current)
        if (session === current) setSession(refreshed, false)
        return requireSession()
      } catch (error) {
        assertCurrentOwner(current)
        if (error instanceof NewApiCredentialPersistenceError) throw error
        if (session !== current) return requireSession()
        throw error
      }
    })
    refreshInFlight = { current, promise }
    try { return await promise }
    finally { if (refreshInFlight?.promise === promise) refreshInFlight = null }
  }

  // Runs at most one silent refresh-and-retry after a 401 (docs/RECON-new-api.md
  // section D: "401 时凭 refresh cookie 静默续期"). Bounded to exactly one
  // attempt by construction -- this function does not call itself, and the
  // retried run() is only ever invoked once -- so a session that is well and
  // truly dead fails fast instead of looping. If the refresh endpoint itself
  // rejects the credential, or the retried call 401s again even with a fresh
  // access_token, the session is cleared and the *original* 401 is what the
  // caller sees.
  //
  // Any other refresh failure keeps the session, same as refreshAccessToken
  // below. The access token expires every 15 minutes, so this path runs all
  // day; the refresh route shares an IP-keyed rate limit with login (a campus
  // NAT hits HTTP 429 easily), and a timeout, a 5xx or maintenance says
  // nothing about the refresh cookie. Clearing here used to sign people out
  // and drop the account from the vault on a network blip. The refresh error
  // is rethrown so callers classify it as unreachable, not as expired.
  //
  // keepSessionOnRefusal: the read-only data endpoints (dashboard, usage log,
  // task log, key list) say nothing about the login itself. When the refresh
  // endpoint has just accepted the cookie and the retried call still answers
  // 401, that one endpoint is refusing this account, not the login ending.
  // Clearing there signed people out every time they opened 用量账单, and
  // signing in again could never help. Only that request fails; a login that
  // really is dead is caught by the next refresh, which clears as before.
  const retryAfterSilentRefresh = async <T>(
    failedSession: InternalSession,
    run: (current: InternalSession) => Promise<T>,
    originalError: NewApiAuthenticationError,
    allowSessionClear: boolean,
    keepSessionOnRefusal: boolean,
  ): Promise<T> => {
    let refreshed: InternalSession
    try {
      refreshed = await refreshCurrentSession(failedSession)
    } catch (error) {
      assertCurrentOwner(failedSession)
      if (error instanceof NewApiCredentialPersistenceError) throw error
      if (!(error instanceof NewApiAuthenticationError)) throw error
      if (session === failedSession) {
        logSessionEnded(originalError, error)
        setSession(null)
      }
      throw originalError
    }
    try {
      const result = await run(refreshed)
      assertResultOwner(refreshed, allowSessionClear && isRecord(result) && result.current === true)
      return result
    } catch (retryError) {
      assertCurrentOwner(refreshed)
      if (retryError instanceof NewApiAuthenticationError) {
        if (keepSessionOnRefusal) throw carryRequestDiagnostics(retryError, new Error(readRefusedAfterRefreshMessage))
        if (session === refreshed) {
          logSessionEnded(originalError, retryError)
          setSession(null)
        }
      }
      throw retryError
    }
  }

  // Ungated body of withSession. Only changePassword calls it directly, from
  // inside its own exclusive hold.
  const runWithSession = async <T>(
    run: (current: InternalSession) => Promise<T>,
    allowSessionClear = false,
    keepSessionOnRefusal = false,
  ): Promise<T> => {
    const current = requireSession()
    try {
      const result = await run(current)
      assertResultOwner(current, allowSessionClear && isRecord(result) && result.current === true)
      return result
    } catch (error) {
      assertCurrentOwner(current)
      if (!(error instanceof NewApiAuthenticationError)) throw error
      return await retryAfterSilentRefresh(current, run, error, allowSessionClear, keepSessionOnRefusal)
    }
  }

  // The session is read after the gate opens, not before: work that waited
  // out a password change must use the access token the change handed back.
  const withSession = <T>(
    run: (current: InternalSession) => Promise<T>,
    allowSessionClear = false,
    keepSessionOnRefusal = false,
  ): Promise<T> => requestGate.shared(() => runWithSession(run, allowSessionClear, keepSessionOnRefusal))

  // getUsage, getDashboard, getTasks and listKeys: a 401 that survives a
  // successful refresh fails only that read (retryAfterSilentRefresh).
  const withReadSession = <T>(run: (current: InternalSession) => Promise<T>): Promise<T> => withSession(run, false, true)

  const getStatus = async (): Promise<NewApiAccountStatus> => {
    const raw = await performRequest(ctx, statusPath, { method: 'GET' }, '账号服务状态查询')
    return parseAccountStatus(unwrapEnvelope(raw, '账号服务状态查询', []))
  }

  const readNoticeText = async (): Promise<string> => {
    const raw = await performRequest(
      { ...ctx, timeoutMs: Math.max(ctx.timeoutMs, noticeTimeoutMs) },
      '/api/notice',
      { method: 'GET', maxResponseBytes: noticeMaxResponseBytes },
      '公告读取',
    )
    const data = unwrapPublicNotice(raw)
    if (data === null || data === undefined || data === '') return ''
    if (typeof data !== 'string' || data.length > noticeMaxContentLength) throw new Error('公告内容格式无效或超出上限')
    return data.trim()
  }

  // 同一时刻只下一份：打开公告和定时那一路撞在一起时共用这一次。
  const fetchNoticeText = (): Promise<string> => {
    noticeInFlight ??= (async () => {
      try {
        const text = await readNoticeText()
        lastNotice = text
        noticeFailure = null
        return text
      } catch (error) {
        noticeFailure = error
        throw error
      } finally {
        noticeReadAt = Date.now()
        noticeInFlight = null
      }
    })()
    return noticeInFlight
  }

  // `cached` is the renderer's periodic check that follows each balance
  // refresh: it must not add requests of its own, so it reuses the last
  // /api/notice text and the timeline that refresh just stored. With no text
  // yet (the last read failed), it reads again at most every
  // noticeRetryIntervalMs and repeats the last failure in between.
  const readNotice = async (mode?: RelayNoticeReadMode): Promise<string> => {
    if (mode !== 'cached') return fetchNoticeText()
    if (lastNotice !== null) return lastNotice
    if (noticeInFlight) return noticeInFlight
    const since = noticeReadAt === null ? null : Date.now() - noticeReadAt
    if (since !== null && since >= 0 && since < noticeRetryIntervalMs && noticeFailure !== null) throw noticeFailure
    return fetchNoticeText()
  }

  const getNotice = async (mode?: RelayNoticeReadMode): Promise<RelayNotice | null> => {
    const text = await readNotice(mode)
    if (!timeline || Date.now() - timeline.fetchedAt >= timelineStaleMs) {
      // The timeline is an addition; its failure must never hide the system
      // notice or show up as an announcement error.
      await readSharedStatus('公告读取').catch(() => undefined)
    }
    const bulletins = timeline?.bulletins ?? []
    if (!text && !bulletins.length) return null
    // The id stays the system notice's own digest whenever there is one: its
    // saved read state is keyed by it.
    const identity = text || bulletins.map((bulletin) => bulletin.id).join('\n')
    return {
      id: createHash('sha256').update(`${origin}\n${identity}`).digest('hex'),
      text,
      ...(bulletins.length ? { bulletins } : {}),
    }
  }


  const getLegalDocument = async (kind: NewApiLegalDocumentKind): Promise<NewApiLegalDocument> => {
    const pathName = legalDocumentPaths[kind]
    if (!pathName) throw new Error('未知的法律文档类型')
    const cached = legalDocumentCache.get(kind)
    if (cached && cached.expiresAt > Date.now()) return cached.value
    const raw = await performRequest(ctx, pathName, { method: 'GET' }, '法律文档读取')
    const data = unwrapEnvelope(raw, '法律文档读取', [])
    if (typeof data !== 'string' || !data.trim()) throw new Error('法律文档暂未配置')
    const value = { kind, markdown: data.trim(), fetchedAt: new Date().toISOString() }
    legalDocumentCache.set(kind, { expiresAt: Date.now() + 10 * 60 * 1_000, value })
    return value
  }

  // Confirmed against this instance's own new-api source (rc.22 custom
  // branch, commit 823e263): GET /api/verification, target address as a
  // plain `email` query parameter, no request body. Public like getStatus
  // above -- no Authorization/New-Api-User headers -- and this instance runs
  // with turnstile_check=false, so no turnstile parameter either (unlike
  // login's optional turnstileToken). Success is decided by the envelope's
  // `success` field via the shared unwrapEnvelope, not the HTTP status: a
  // request that reaches the per-IP rate limit (30s / 2 sends) comes back as
  // HTTP 429 with its own {success:false, message}, and an unconfigured SMTP
  // relay or an already-registered address both come back as plain HTTP 200
  // + {success:false, message} -- unwrapEnvelope already treats both the same
  // as any other failure, so there is nothing bespoke to special-case here.
  const sendEmailVerification = async (email: string): Promise<void> => {
    const trimmed = email.trim().toLowerCase()
    if (!trimmed) throw new Error('请输入邮箱地址')
    const raw = await performRequest(
      ctx,
      `${verificationPath}?email=${encodeURIComponent(trimmed)}`,
      { method: 'GET', idempotent: false },
      '发送邮箱验证码',
    )
    unwrapEnvelope(raw, '发送邮箱验证码', [])
  }

  // Confirmed against QuantumNous/new-api's own source (controller/misc.go's
  // SendPasswordResetEmail handler -- see NewApiResetPasswordInput's own
  // comment for the version-drift caveat that applies here too): GET
  // /api/reset_password, target address as a plain `email` query parameter,
  // same shape as sendEmailVerification above. Unlike sendEmailVerification
  // though (which can legitimately fail with "email already registered" --
  // useful feedback during registration), this handler unconditionally
  // returns {success:true} whether or not the address has an account:
  // model.GetUniqueUserByEmail only gates whether an email actually gets
  // sent, never the response. So unwrapEnvelope's ordinary failure path
  // below only ever fires for a genuine transport/validation/rate-limit
  // problem -- never to confirm or deny that an email exists. Anti-
  // enumeration by construction, not by any check this client performs.
  const sendPasswordResetEmail = async (email: string): Promise<void> => {
    const trimmed = email.trim().toLowerCase()
    if (!trimmed) throw new Error('请输入邮箱地址')
    const raw = await performRequest(
      ctx,
      `${resetPasswordEmailPath}?email=${encodeURIComponent(trimmed)}`,
      { method: 'GET', idempotent: false },
      '发送密码重置邮件',
    )
    unwrapEnvelope(raw, '发送密码重置邮件', [])
  }

  // POST /api/user/reset. NOT a "submit your own new password" call despite
  // the feature being named "reset password" -- confirmed directly from
  // controller/misc.go's ResetPassword handler and its PasswordResetRequest
  // wire type ({Email, Token}, no password field at all): the server
  // generates a fresh random password the instant the token verifies and
  // hands it back in the response body (parseResetPasswordResponseData
  // above). `token` is the opaque value sendPasswordResetEmail embedded in
  // the emailed link's `token=` query parameter (a full UUID with dashes
  // stripped, not a short human-typed code like sendEmailVerification's),
  // checked server-side with a plain string-equality lookup against
  // whatever was last generated for this email, 10-minute validity. Redacts
  // the token from any failure message the same way register() redacts its
  // password/verificationCode (I13) -- it is exactly as sensitive as a
  // password, since possessing it is sufficient to complete the reset.
  const resetPassword = async (input: NewApiResetPasswordInput): Promise<NewApiResetPasswordResult> => {
    const email = input.email.trim().toLowerCase()
    const token = input.token.trim()
    if (!email) throw new Error('请输入邮箱地址')
    if (!token) throw new Error('请输入重置码')
    const raw = await performRequest(
      ctx,
      resetPasswordPath,
      { method: 'POST', body: { email, token } },
      '重置密码',
    )
    return parseResetPasswordResponseData(unwrapEnvelope(raw, '重置密码', [token]))
  }

  // RECON never exercised /api/user/register against the live instance
  // (read-only recon, no writes), but this task's follow-up research read
  // QuantumNous/new-api's own controller/user.go Register handler directly:
  // on success it replies `c.JSON(http.StatusOK, gin.H{"success": true,
  // "message": ""})` -- no token, no session, no user object -- matching the
  // official web frontend (web/src/features/auth/sign-up/components/
  // sign-up-form.tsx), which shows a success toast and redirects to sign-in
  // rather than auto-logging in. Still resolves to void rather than parsing
  // an assumed `data` shape: the customized xm.solov.cc branch could in
  // principle add fields, and nothing here needs them. The caller (App.tsx)
  // is expected to route the user to LoginDialog instead of chaining an
  // automatic login the server was never going to hand a session for.
  const register = async (input: NewApiRegisterInput): Promise<void> => {
    const email = input.email.trim()
    const password = input.password
    const verificationCode = input.verificationCode?.trim() ?? ''
    const username = input.username.trim()
    if (!email) throw new Error('请输入邮箱地址')
    if (!password) throw new Error('请输入密码')
    if (!username) throw new Error('请输入用户名')
    const body: Record<string, unknown> = {
      username,
      password,
      email,
    }
    if (verificationCode) body.verification_code = verificationCode
    const affCode = input.affCode?.trim()
    if (affCode) body.aff_code = affCode
    const raw = await performRequest(ctx, registerPath, { method: 'POST', body }, '账号注册')
    unwrapEnvelope(raw, '账号注册', [password, ...(verificationCode ? [verificationCode] : [])])
  }

  const login = async (input: NewApiLoginInput): Promise<NewApiLoginResult> => {
    const username = input.username.trim()
    const password = input.password
    if (!username || !password) throw new Error('请输入用户名和密码')
    const attempt = ++authAttemptGeneration
    const owner = ownerGeneration
    const body: Record<string, unknown> = { username, password }
    if (input.turnstileToken) body.turnstile = input.turnstileToken
    const secrets = [password, ...(input.turnstileToken ? [input.turnstileToken] : [])]
    let raw: NewApiRawResponse
    try { raw = await performLoginOrModelRequest(ctx, loginPath, { method: 'POST', body }, '账号登录') }
    catch (error) { assertAuthAttempt(attempt, owner); throw error }
    if (!isCurrentAuthAttempt(attempt, owner)) {
      endAbandonedLogin(raw, () => parseLoginResponseData(unwrapLoginEnvelope(raw, secrets)))
      throw new NewApiSessionChangedError()
    }
    const data = withRequestDiagnostics(raw, () => parseLoginResponseData(unwrapLoginEnvelope(raw, secrets)))
    const cookies = extractSessionCookies(raw.headers)
    setSession({ accessToken: data.accessToken, userId: data.account.userId, cookies, profile: data.account })
    // Strip accessToken before it ever leaves the main process (I3/I13).
    const result = { account: data.account, accessExpiresAt: data.accessExpiresAt }
    // 登上了也记走的哪条线路：同一个人先在直连上登不上、换 CF 登上了，客服要分得出来（三线路 7b）。
    noteRequestDiagnostics(result, raw.diagnostics)
    return result
  }

  // POST /api/user/login/2fa (rc.24 router/api-router.go:74, CriticalRateLimit,
  // no Turnstile). A match runs the same setupLogin as the password route, so
  // the reply and the refresh cookie are handled exactly like login() above.
  const completeTwoFactorLogin = async (input: NewApiTwoFactorLoginInput): Promise<NewApiLoginResult> => {
    const code = input.code.trim()
    if (!code) throw new Error(twoFactorInvalidCodeMessage)
    const attempt = ++authAttemptGeneration
    const owner = ownerGeneration
    const body = { code, flow_token: input.flowToken }
    let raw: NewApiRawResponse
    try { raw = await performLoginOrModelRequest(ctx, loginTwoFactorPath, { method: 'POST', body }, '两步验证登录') }
    catch (error) { assertAuthAttempt(attempt, owner); throw error }
    if (!isCurrentAuthAttempt(attempt, owner)) {
      endAbandonedLogin(raw, () => parseLoginResponseData(unwrapTwoFactorLoginEnvelope(raw, [code, input.flowToken])))
      throw new NewApiSessionChangedError()
    }
    const data = withRequestDiagnostics(raw, () => parseLoginResponseData(unwrapTwoFactorLoginEnvelope(raw, [code, input.flowToken])))
    const cookies = extractSessionCookies(raw.headers)
    setSession({ accessToken: data.accessToken, userId: data.account.userId, cookies, profile: data.account })
    const result = { account: data.account, accessExpiresAt: data.accessExpiresAt }
    noteRequestDiagnostics(result, raw.diagnostics)
    return result
  }

  const logout = (): void => {
    setSession(null)
  }

  // Verified against QuantumNous/new-api v1.0.0-rc.24 (router/api-router.go,
  // controller/auth_session.go AuthLogout, middleware/auth_origin.go): the
  // route is POST /api/user/auth/logout, outside UserAuth. A parseable Bearer
  // access token revokes that token's login session (plus the refresh cookie
  // when it names the same session); an expired one falls through to the
  // refresh-cookie path, which revokes by the cookie alone. Sending both
  // therefore covers a session whose 15-minute access token has lapsed.
  // New-Api-User is ignored there, but is sent anyway via buildAuthHeaders so a
  // customized branch that wraps the route in UserAuth still accepts it. Its
  // SessionCookieOriginGuard applies exactly as it does to the refresh call,
  // which already sends the same Origin-less request shape.
  //
  // Without this, every sign-out left the server session alive for its full
  // 30-day TTL; at 50 live sessions the server answers every new login with
  // 409 AUTH_SESSION_LIMIT, and the user can no longer sign in anywhere to
  // clean them up.
  //
  // Captures the session synchronously, before the first await, so the caller
  // may clear local state right after starting this. Resolves, never rejects:
  // a network failure, timeout or server error must not block a sign-out, and
  // swallowing the error also keeps anything the server echoed out of logs.
  const endServerSession = async (): Promise<void> => {
    const current = session
    if (!current) return
    const headers: Record<string, string> = { ...buildAuthHeaders(current) }
    if (current.cookies.length > 0) headers.Cookie = current.cookies.join('; ')
    await postServerLogout(headers)
  }

  // 0.2.25 总单第 72 项（11-18 复核 D25）: a login answered after this attempt
  // was abandoned -- the account service stopped waiting and dropped this
  // client, or a newer login or sign-out took over -- has still opened a
  // session on the server. Nobody will ever hold its credentials, so it would
  // sit there for its full 30-day TTL and count toward the 50-session limit
  // (AUTH_SESSION_LIMIT). End it once with its own credentials, never the
  // current session's, and never touch local state or onSessionChange.
  // Aborting the request instead would not help: an abort cannot prove the
  // server never created the session, and it throws away the only answer
  // that names it. A refused or unreadable answer opened nothing to end.
  const endAbandonedLogin = (raw: NewApiRawResponse, read: () => NewApiRawLoginData): void => {
    let late: NewApiRawLoginData
    try { late = read() } catch { return }
    const cookies = extractSessionCookies(raw.headers)
    const headers: Record<string, string> = {
      ...buildAuthHeaders({ accessToken: late.accessToken, userId: late.account.userId, cookies, profile: late.account }),
    }
    if (cookies.length > 0) headers.Cookie = cookies.join('; ')
    log('info', 'session.login.abandoned', '登录的回话来晚了，这次登录已经不用：服务器上刚开的这个登录当场注销', {})
    void postServerLogout(headers)
  }

  // A stored record carries only {userId, cookies}: no access token, so the
  // server takes the refresh-cookie path above and revokes by the cookie alone.
  const endPersistedServerSession = async (persisted: NewApiPersistableSession): Promise<void> => {
    if (!isPersistableSessionShape(persisted)) return
    await postServerLogout({ 'New-Api-User': String(persisted.userId), Cookie: persisted.cookies.join('; ') })
  }

  const postServerLogout = async (headers: Record<string, string>): Promise<void> => {
    try {
      await performRequest(
        { ...ctx, timeoutMs: Math.min(ctx.timeoutMs, serverLogoutTimeoutMs) },
        serverLogoutPath,
        { method: 'POST', headers, maxResponseBytes: serverLogoutMaxResponseBytes },
        '退出登录',
      )
    } catch {
      // Best effort only; the local sign-out has already been decided.
    }
  }

  const isAuthenticated = (): boolean => session !== null

  const getSessionState = (): NewApiSessionState => ({
    authenticated: session !== null,
    account: session?.profile ?? null,
  })

  // 恢复时读到的那一份只给一次：取了就清掉，之后的余额（定时、回到前台、付完款）都去问服务器。
  const takeRestoredProfile = (current: InternalSession): NewApiAccountProfile | null => {
    const entry = restoredProfile
    restoredProfile = null
    if (!entry || entry.owner !== current || entry.owner.profile.quota === null) return null
    const age = Date.now() - entry.readAt
    return age >= 0 && age < restoredProfileReuseMs ? entry.owner.profile : null
  }

  const getBalance = (): Promise<NewApiBalance> => withSession(async (current) => {
    const restored = takeRestoredProfile(current)
    const [statusData, selfRaw] = await Promise.all([
      readSharedStatus('账号余额查询'),
      restored ? null : performRequest(ctx, selfPath, { method: 'GET', headers: authHeaders(current) }, '账号余额查询'),
    ])
    const status = parseAccountStatus(statusData)
    const profile = selfRaw ? parseAccountProfile(unwrapEnvelope(selfRaw, '账号余额查询', [current.accessToken])) : restored
    if (profile === null || profile.quota === null) throw new Error('账号余额查询失败，服务未返回余额')
    return {
      quota: profile.quota,
      usedQuota: profile.usedQuota ?? 0,
      quotaPerUnit: status.quotaPerUnit,
      quotaDisplayType: status.quotaDisplayType,
      usdExchangeRate: status.usdExchangeRate,
      displayAmount: computeBalanceDisplay(profile.quota, status.quotaPerUnit),
    }
  })

  const getTopupInfo = (): Promise<NewApiTopupInfo> => withSession(async (current) => {
    const raw = await performRequest(
      ctx,
      topupInfoPath,
      { method: 'GET', headers: authHeaders(current) },
      '充值配置查询',
    )
    return parseTopupInfo(unwrapEnvelope(raw, '充值配置查询', [current.accessToken]))
  })

  function validateTopupAmount(amount: number): number {
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('充值数量格式错误')
    return amount
  }

  const quoteTopupAmount = (input: NewApiTopupAmountInput): Promise<NewApiTopupAmountQuote> => (
    withSession(async (current) => {
      const amount = validateTopupAmount(input.amount)
      const raw = await performRequest(
        ctx,
        topupAmountPath,
        { method: 'POST', body: { amount }, headers: authHeaders(current) },
        '充值金额试算',
      )
      const envelope = unwrapLegacyBusinessEnvelope(raw, '充值金额试算', [current.accessToken])
      return parseTopupAmountQuote(envelope.data, amount)
    })
  )

  const createEpayTopup = (input: NewApiTopupPaymentInput, beforeOrder?: () => void): Promise<NewApiPaymentForm> => (
    withSession(async (current) => {
      const amount = validateTopupAmount(input.amount)
      const paymentMethod = input.paymentMethod.trim()
      if (!paymentMethod || paymentMethod.length > 64) throw new Error('支付方式格式错误')
      const raw = await performRequest(
        ctx,
        topupPaymentPath,
        {
          method: 'POST',
          beforeOrder,
          body: { amount, payment_method: paymentMethod },
          headers: authHeaders(current),
        },
        '充值订单创建',
      )
      return parsePaymentForm(unwrapLegacyBusinessEnvelope(
        raw,
        '充值订单创建',
        [current.accessToken],
      ))
    })
  )

  const listTopupOrders = (input: NewApiTopupOrdersQuery = {}): Promise<NewApiTopupOrdersPage> => (
    withSession(async (current) => {
      const params = new URLSearchParams()
      if (input.page !== undefined) {
        if (!Number.isSafeInteger(input.page) || input.page < 1 || input.page > 1_000_000) {
          throw new Error('订单页码格式错误')
        }
        params.set('p', String(input.page))
      }
      if (input.pageSize !== undefined) {
        if (!Number.isSafeInteger(input.pageSize) || input.pageSize < 1 || input.pageSize > 100) {
          throw new Error('订单分页大小格式错误')
        }
        params.set('page_size', String(input.pageSize))
      }
      const keyword = input.keyword?.trim() ?? ''
      if (keyword.length > 128) throw new Error('订单搜索词不能超过 128 个字符')
      if (keyword) params.set('keyword', keyword)
      const query = params.toString()
      const raw = await performRequest(
        ctx,
        query ? `${topupOrdersPath}?${query}` : topupOrdersPath,
        { method: 'GET', headers: authHeaders(current) },
        '充值订单查询',
      )
      return parseTopupOrdersPage(unwrapEnvelope(raw, '充值订单查询', [current.accessToken]))
    })
  )

  const readRecentTopups = (): Promise<{ userId: number; orders: StripeTopupCandidate[] | null }> => (
    withSession(async (current) => {
      const raw = await performRequest(
        ctx,
        `${topupOrdersPath}?p=1&page_size=${recentTopupsPageSize}`,
        { method: 'GET', headers: authHeaders(current) },
        '充值订单查询',
      )
      return { userId: current.userId, orders: parseRecentTopups(unwrapEnvelope(raw, '充值订单查询', [current.accessToken])) }
    })
  )

  const createStripeTopup = async (
    input: NewApiTopupPaymentInput,
    beforeOrder?: () => void,
  ): Promise<NewApiStripeTopupCheckout> => {
    const amount = validateTopupAmount(input.amount)
    // 先读一次再下单：读不到、读不全就到此为止，这时还没有订单。
    const before = await readRecentTopups()
    if (!before.orders) throw new Error('充值订单响应格式异常')
    const checkout = await withSession(async (current) => {
      if (current.userId !== before.userId) throw new NewApiSessionChangedError()
      const raw = await performRequest(
        ctx,
        stripeTopupPaymentPath,
        { method: 'POST', beforeOrder, body: { amount, payment_method: 'stripe' }, headers: authHeaders(current) },
        '充值订单创建',
      )
      return parseSubscriptionCheckout('stripe', unwrapLegacyBusinessEnvelope(raw, '充值订单创建', [current.accessToken]))
    })
    if (checkout.kind !== 'url') throw new Error('充值支付响应格式异常')
    // 订单已经建好，读不到也不能重下，当作没认出来。
    const after = await readRecentTopups().catch(() => null)
    const tradeNo = after?.orders && after.userId === before.userId
      ? findNewStripeTopup(before.orders, after.orders, { userId: before.userId, amount, url: checkout.url })
      : null
    return { ...checkout, tradeNo }
  }

  const createTopupPayment = async (
    input: NewApiTopupPaymentInput,
    beforeOrder?: () => void,
  ): Promise<NewApiPaymentForm | NewApiStripeTopupCheckout> => (
    paymentProvider(input.paymentMethod.trim()) === 'stripe'
      ? createStripeTopup(input, beforeOrder)
      : createEpayTopup(input, beforeOrder)
  )

  const redeemTopupCode = (value: string): Promise<NewApiRedemptionResult> => (
    withSession(async (current) => {
      const code = value.trim()
      if (!code || code.length > 256) throw new Error('兑换码格式错误')
      const raw = await performRequest(
        ctx,
        redemptionPath,
        { method: 'POST', body: { key: code }, headers: authHeaders(current) },
        '兑换码兑换',
      )
      const quotaAdded = finiteNumberFromWire(unwrapEnvelope(
        raw,
        '兑换码兑换',
        [current.accessToken, code],
        'REDEMPTION_INVALID',
      ))
      if (quotaAdded === null || !Number.isSafeInteger(quotaAdded) || quotaAdded < 0) {
        throw new Error('兑换码响应格式异常')
      }
      return { quotaAdded }
    })
  )

  const transferAffiliateQuota = (input: NewApiAffiliateTransferInput): Promise<void> => (
    withSession(async (current) => {
      if (!Number.isSafeInteger(input.quota) || input.quota <= 0) throw new Error('邀请额度格式错误')
      const raw = await performRequest(
        ctx,
        affiliateTransferPath,
        { method: 'POST', body: { quota: input.quota }, headers: authHeaders(current) },
        '邀请额度转余额',
      )
      unwrapEnvelope(raw, '邀请额度转余额', [current.accessToken], 'AFFILIATE_TRANSFER_REJECTED')
    })
  )

  const listSubscriptionPlans = (): Promise<NewApiSubscriptionPlan[]> => (
    withSession(async (current) => {
      const raw = await performRequest(
        ctx,
        subscriptionPlansPath,
        { method: 'GET', headers: authHeaders(current) },
        '订阅方案查询',
      )
      return parseSubscriptionPlans(unwrapEnvelope(raw, '订阅方案查询', [current.accessToken]))
    })
  )

  const getSubscriptionSelf = (): Promise<NewApiSubscriptionSelf> => (
    withSession(async (current) => {
      const raw = await performRequest(
        ctx,
        subscriptionSelfPath,
        { method: 'GET', headers: authHeaders(current) },
        '当前订阅查询',
      )
      return parseSubscriptionSelf(unwrapEnvelope(raw, '当前订阅查询', [current.accessToken]))
    })
  )

  const updateSubscriptionPreference = (
    preference: NewApiBillingPreference,
  ): Promise<NewApiBillingPreference> => withSession(async (current) => {
    if (!billingPreferences.has(preference)) throw new Error('订阅扣费顺序格式错误')
    const raw = await performRequest(
      ctx,
      subscriptionPreferencePath,
      {
        method: 'PUT',
        body: { billing_preference: preference },
        headers: authHeaders(current),
      },
      '订阅扣费顺序更新',
    )
    const payload = unwrapEnvelope(raw, '订阅扣费顺序更新', [current.accessToken])
    if (!isRecord(payload)) throw new Error('订阅扣费顺序响应格式异常')
    return normalizeBillingPreference(payload.billing_preference)
  })

  const createSubscriptionPayment = (
    input: NewApiSubscriptionPaymentInput,
    beforeOrder?: () => void,
  ): Promise<NewApiSubscriptionCheckout> => withSession(async (current) => {
    if (!Number.isSafeInteger(input.planId) || input.planId <= 0) throw new Error('订阅方案 ID 格式错误')
    if (!Object.prototype.hasOwnProperty.call(subscriptionPaymentPaths, input.provider)) {
      throw new Error('订阅支付渠道格式错误')
    }
    const body: Record<string, unknown> = { plan_id: input.planId }
    if (input.provider === 'epay') {
      const method = input.paymentMethod?.trim() ?? ''
      if (!method || method.length > 64) throw new Error('订阅支付方式格式错误')
      body.payment_method = method
    } else if (input.paymentMethod !== undefined) {
      throw new Error('当前订阅支付渠道不接受支付方式参数')
    }
    const raw = await performRequest(
      ctx,
      subscriptionPaymentPaths[input.provider],
      { method: 'POST', beforeOrder, body, headers: authHeaders(current) },
      '订阅支付订单创建',
    )
    const envelope = unwrapLegacyBusinessEnvelope(
      raw,
      '订阅支付订单创建',
      [current.accessToken],
    )
    return parseSubscriptionCheckout(input.provider, envelope)
  })

  const purchaseSubscriptionWithBalance = (planId: number, beforeOrder?: () => void): Promise<NewApiSubscriptionPurchaseResult> => (
    withSession(async (current) => {
      if (!Number.isSafeInteger(planId) || planId <= 0) throw new Error('订阅方案 ID 格式错误')
      const raw = await performRequest(
        ctx,
        subscriptionBalancePaymentPath,
        { method: 'POST', beforeOrder, body: { plan_id: planId }, headers: authHeaders(current) },
        '余额购买订阅',
      )
      // 回了 200 却没说成没成，钱可能已经扣了，按没收到结果算，不能当成被拒绝。
      if (raw.ok && isRecord(raw.payload) && typeof raw.payload.success !== 'boolean') {
        throw new NewApiNetworkError('intercepted', '余额购买订阅返回的内容不完整')
      }
      unwrapEnvelope(raw, '余额购买订阅', [current.accessToken], 'INSUFFICIENT_BALANCE')
      return { purchased: true }
    })
  )

  const getProfile = (): Promise<NewApiAccountProfileDetail> => withSession(async (current) => {
    const raw = await performRequest(
      ctx,
      selfPath,
      { method: 'GET', headers: authHeaders(current) },
      '账号资料查询',
    )
    return parseAccountProfileDetail(unwrapEnvelope(raw, '账号资料查询', [current.accessToken]))
  })

  const updateDisplayName = (input: NewApiDisplayNameUpdateInput): Promise<NewApiProfileUpdateResult> => (
    withSession(async (current) => {
      const displayName = input.displayName.trim()
      if (displayName.length > 20) throw new Error('显示名称不能超过 20 个字符')
      const raw = await performRequest(
        ctx,
        selfPath,
        {
          method: 'PUT',
          // UpdateSelf treats this as an overwrite DTO. Preserve username so
          // a display-name-only edit can never blank the login identifier.
          body: { username: current.profile.username, display_name: displayName },
          headers: authHeaders(current),
        },
        '账号资料更新',
      )
      unwrapEnvelope(raw, '账号资料更新', [current.accessToken])
      return { updated: true }
    })
  )

  const getUsage = (input: NewApiAccountUsageQuery = {}): Promise<NewApiAccountUsagePage> => (
    withReadSession(async (current) => {
      if (['startDate', 'endDate', 'timezone', 'apiKeyId', 'groupId', 'billingType'].some((key) => input[key as keyof NewApiAccountUsageQuery] !== undefined)) {
        throw new TypeError('当前账号不支持这些用量筛选条件')
      }
      const params = new URLSearchParams()
      if (Number.isInteger(input.page) && (input.page as number) >= 1) {
        params.set('p', String(input.page))
      }
      if (Number.isInteger(input.pageSize) && (input.pageSize as number) >= 1) {
        params.set('page_size', String(input.pageSize))
      }
      if (input.type !== undefined) params.set('type', String(input.type))
      if (input.startTimestamp !== undefined) params.set('start_timestamp', String(input.startTimestamp))
      if (input.endTimestamp !== undefined) params.set('end_timestamp', String(input.endTimestamp))
      if (input.modelName) params.set('model_name', input.modelName)
      if (input.tokenName) params.set('token_name', input.tokenName)
      if (input.group) params.set('group', input.group)
      if (input.requestId) params.set('request_id', input.requestId)
      if (input.upstreamRequestId) params.set('upstream_request_id', input.upstreamRequestId)
      const listQuery = params.toString()
      const statParams = new URLSearchParams(params)
      statParams.delete('p')
      statParams.delete('page_size')
      statParams.delete('request_id')
      statParams.delete('upstream_request_id')
      const statQuery = statParams.toString()
      if (input.recordsOnly) {
        const listRaw = await performRequest(
          ctx,
          listQuery ? `${logSelfPath}?${listQuery}` : logSelfPath,
          { method: 'GET', headers: authHeaders(current) },
          '用量明细查询',
        )
        const data = unwrapEnvelope(listRaw, '用量明细查询', [current.accessToken])
        const page = parseAccountUsagePage(data, { quota: 0, rpm: null, tpm: null })
        if (input.requireCompleteRequest) assertCompleteRequestUsage(data, page, current.userId, input.requestId)
        return page
      }
      if (input.statsOnly) {
        const statRaw = await performRequest(
          ctx,
          statQuery ? `${logSelfStatPath}?${statQuery}` : logSelfStatPath,
          { method: 'GET', headers: authHeaders(current) },
          '用量统计查询',
        )
        const stats = parseAccountUsageStats(unwrapEnvelope(statRaw, '用量统计查询', [current.accessToken]))
        return { page: 1, pageSize: 0, total: 0, records: [], stats }
      }
      const [listRaw, statRaw] = await Promise.all([
        performRequest(
          ctx,
          listQuery ? `${logSelfPath}?${listQuery}` : logSelfPath,
          { method: 'GET', headers: authHeaders(current) },
          '用量明细查询',
        ),
        performRequest(
          ctx,
          statQuery ? `${logSelfStatPath}?${statQuery}` : logSelfStatPath,
          { method: 'GET', headers: authHeaders(current) },
          '用量统计查询',
        ),
      ])
      const stats = parseAccountUsageStats(unwrapEnvelope(statRaw, '用量统计查询', [current.accessToken]))
      return parseAccountUsagePage(
        unwrapEnvelope(listRaw, '用量明细查询', [current.accessToken]),
        stats,
      )
    })
  )

  const getDashboard = (input: NewApiAccountDashboardQuery): Promise<NewApiAccountDashboardData> => (
    withReadSession(async (current) => {
      const params = new URLSearchParams({
        start_timestamp: String(input.startTimestamp),
        end_timestamp: String(input.endTimestamp),
      })
      const raw = await performRequest(
        ctx,
        `${dataSelfPath}?${params.toString()}`,
        { method: 'GET', headers: authHeaders(current) },
        '数据看板查询',
      )
      return parseAccountDashboardData(
        unwrapEnvelope(raw, '数据看板查询', [current.accessToken]),
        input,
      )
    })
  )

  const getTasks = (input: NewApiAccountTaskQuery = {}): Promise<NewApiAccountTaskPage> => (
    withReadSession(async (current) => {
      const params = new URLSearchParams()
      if (Number.isInteger(input.page) && (input.page as number) >= 1) params.set('p', String(input.page))
      if (Number.isInteger(input.pageSize) && (input.pageSize as number) >= 1) params.set('page_size', String(input.pageSize))
      if (input.platform) params.set('platform', input.platform)
      if (input.taskId) params.set('task_id', input.taskId)
      if (input.status) params.set('status', input.status)
      if (input.action) params.set('action', input.action)
      if (input.startTimestamp !== undefined) params.set('start_timestamp', String(input.startTimestamp))
      if (input.endTimestamp !== undefined) params.set('end_timestamp', String(input.endTimestamp))
      const query = params.toString()
      const raw = await performRequest(
        ctx,
        query ? `${taskSelfPath}?${query}` : taskSelfPath,
        { method: 'GET', headers: authHeaders(current) },
        '任务日志查询',
      )
      return parseAccountTaskPage(unwrapEnvelope(raw, '任务日志查询', [current.accessToken]))
    })
  )

  const listKeys = (input: NewApiAccountKeysQuery = {}): Promise<NewApiAccountKeysPage> => (
    withReadSession(async (current) => {
      const params = new URLSearchParams()
      if (Number.isInteger(input.page) && (input.page as number) >= 1) {
        params.set('p', String(input.page))
      }
      if (Number.isInteger(input.pageSize) && (input.pageSize as number) >= 1) {
        params.set('page_size', String(input.pageSize))
      }
      const query = params.toString()
      const raw = await performRequest(
        ctx,
        query ? `${tokenCollectionPath}?${query}` : tokenCollectionPath,
        { method: 'GET', headers: authHeaders(current) },
        '密钥列表查询',
      )
      return parseAccountKeysPage(unwrapEnvelope(raw, '密钥列表查询', [current.accessToken]))
    })
  )

  const loadUsableGroups = async (current: InternalSession): Promise<NewApiUsableGroup[]> => {
    const raw = await performLoginOrModelRequest(
      ctx,
      userGroupsPath,
      { method: 'GET', headers: authHeaders(current) },
      '可用分组查询',
    )
    return parseUsableGroups(unwrapEnvelope(raw, '可用分组查询', [current.accessToken]))
  }

  const listUsableGroups = (): Promise<NewApiUsableGroup[]> => withSession(loadUsableGroups)

  // Signing a key costs one POST /api/token/:id/key, which sits behind
  // CriticalRateLimit: per client IP, 20 per 20 minutes by default, shared
  // with login, the 15-minute session refresh, logout and top-up orders
  // (rc.44 router/api-router.go). Listing a group's models this way only
  // passes the global /api limit, so a menu covering every group never spends
  // that budget. GetUserModels answers [] for a group the account cannot use.
  const listGroupModels = (groupInput: string): Promise<string[]> => withReadSession(async (current) => {
    const group = groupInput.trim()
    if (!group || group.length > 128 || /[\x00-\x1F\x7F]/.test(group)) throw new Error('分组格式错误')
    const raw = await performLoginOrModelRequest(
      ctx,
      `${userModelsPath}?${new URLSearchParams({ group }).toString()}`,
      { method: 'GET', headers: authHeaders(current) },
      '分组模型查询',
    )
    return parseGroupModels(unwrapEnvelope(raw, '分组模型查询', [current.accessToken]))
  })

  // Signed in, so the answer carries this account's usable groups and its own
  // group ratios rather than the anonymous defaults. Read-only and cached by
  // the caller (canvas-price-snapshot.ts).
  const getModelPricing = (): Promise<NewApiModelPricing> => withReadSession(async (current) => {
    const raw = await performRequest(
      ctx,
      pricingPath,
      { method: 'GET', headers: authHeaders(current), maxResponseBytes: maximumPricingResponseBytes },
      '价目读取',
    )
    return parseModelPricing(unwrapEnvelope(raw, '价目读取', [current.accessToken]), raw.payload)
  })

  const revealKey = (id: number): Promise<string> => withSession(async (current) => {
    if (!Number.isInteger(id) || id <= 0) throw new Error('密钥 ID 格式错误')
    const raw = await performRequest(
      ctx,
      tokenKeyPath(id),
      { method: 'POST', headers: authHeaders(current) },
      '密钥明文读取',
    )
    const key = parseCliKeySecret(unwrapEnvelope(raw, '密钥明文读取', [current.accessToken]))
    if (!key) throw new Error('密钥明文读取失败，请重试')
    return key
  })

  const revokeKey = (id: number): Promise<void> => (
    withSession(async (current) => {
      // Defense in depth: ipc/parsers/account-keys.ts's parseAccountRevokeKeyId already rejects
      // anything unsafe before it reaches here, but this client is also
      // callable directly by other main-process code and its own tests, so
      // the guard belongs here too rather than solely at the IPC boundary
      // (I5) -- id goes straight into a URL path segment below.
      if (!Number.isInteger(id) || id <= 0) throw new Error('密钥 ID 格式错误')
      const raw = await performRequest(
        ctx,
        tokenIdPath(id),
        { method: 'DELETE', headers: authHeaders(current) },
        '密钥撤销',
      )
      unwrapEnvelope(raw, '密钥撤销', [current.accessToken])
    })
  )

  // Shared guards for createKey/updateKey -- same defense-in-depth posture
  // as revokeKey above (I5: this client is callable outside the IPC layer).
  // AddToken/UpdateToken cap the name at 50 UTF-8 bytes (Go len), not 50
  // characters: a 17-character Chinese name is 51 bytes and the server
  // refuses it (ZW-1), so count what the server counts.
  function validateKeyEditorInput(input: NewApiAccountKeyCreateInput): { name: string; group: string } {
    const name = input.name.trim()
    if (!name) throw new Error('请输入密钥名称')
    if (utf8Length(name) > accountKeyNameMaxBytes) throw new Error(accountKeyNameTooLongMessage)
    const group = input.group.trim()
    if (!group || group.length > 128) throw new Error('请选择有效分组')
    if (!input.unlimitedQuota && (!Number.isInteger(input.remainQuota) || input.remainQuota < 0)) {
      throw new Error('额度格式错误')
    }
    if (!Number.isInteger(input.expiredTime) || (input.expiredTime !== -1 && input.expiredTime <= 0)) {
      throw new Error('过期时间格式错误')
    }
    return { name, group }
  }

  const assertUsableGroup = async (current: InternalSession, group: string): Promise<void> => {
    const groups = await loadUsableGroups(current)
    if (!groups.some((entry) => entry.name === group)) throw new Error(`当前账号不可使用分组「${group}」`)
  }

  const createKey = (input: NewApiAccountKeyCreateInput): Promise<void> => (
    withSession(async (current) => {
      const { name, group } = validateKeyEditorInput(input)
      await assertUsableGroup(current, group)
      const body = {
        name,
        group,
        remain_quota: input.unlimitedQuota ? 0 : input.remainQuota,
        unlimited_quota: input.unlimitedQuota,
        expired_time: input.expiredTime,
      }
      const raw = await performRequest(
        ctx,
        tokenCollectionPath,
        { method: 'POST', body, headers: authHeaders(current) },
        '密钥创建',
      )
      unwrapEnvelope(raw, '密钥创建', [current.accessToken])
    })
  )

  const updateKey = (input: NewApiAccountKeyUpdateInput): Promise<void> => (
    withSession(async (current) => {
      if (!Number.isInteger(input.id) || input.id <= 0) throw new Error('密钥 ID 格式错误')
      const { name, group } = validateKeyEditorInput(input)
      await assertUsableGroup(current, group)
      // UpdateToken 是整体覆盖(见 NewApiClientService.updateKey 的注释):
      // 先 GET 当前记录,把本次不编辑的字段原样回填。record.key(掩码)
      // 按 I3 纪律绝不读取,也不进 PUT body(服务端本就不从请求读 Key)。
      const currentRaw = await performRequest(
        ctx,
        tokenIdPath(input.id),
        { method: 'GET', headers: authHeaders(current) },
        '密钥读取',
      )
      const existing = unwrapEnvelope(currentRaw, '密钥读取', [current.accessToken])
      if (!isRecord(existing)) throw new Error('密钥详情数据不完整，已取消更新')
      const preservationFieldsValid = (
        typeof existing.remain_quota === 'number'
        && Number.isFinite(existing.remain_quota)
        && typeof existing.model_limits_enabled === 'boolean'
        && typeof existing.model_limits === 'string'
        && (typeof existing.allow_ips === 'string' || existing.allow_ips === null)
        && typeof existing.cross_group_retry === 'boolean'
      )
      if (!preservationFieldsValid) throw new Error('密钥详情数据不完整，已取消更新')
      const body = {
        id: input.id,
        name,
        expired_time: input.expiredTime,
        remain_quota: input.unlimitedQuota
          ? existing.remain_quota
          : input.remainQuota,
        unlimited_quota: input.unlimitedQuota,
        model_limits_enabled: existing.model_limits_enabled,
        model_limits: existing.model_limits,
        allow_ips: existing.allow_ips,
        group,
        cross_group_retry: group === 'auto' && existing.cross_group_retry,
      }
      const raw = await performRequest(
        ctx,
        tokenCollectionPath,
        { method: 'PUT', body, headers: authHeaders(current) },
        '密钥更新',
      )
      unwrapEnvelope(raw, '密钥更新', [current.accessToken])
    })
  )

  const changeKeyQuota = async (input: KeyQuotaChangeInput, assertCurrent: () => void): Promise<KeyQuotaChangeResult> => {
    if (!input || !Number.isSafeInteger(input.id) || input.id <= 0 || typeof input.unlimitedQuota !== 'boolean'
      || !Number.isSafeInteger(input.remainQuota) || (input.unlimitedQuota ? input.remainQuota !== 0 : input.remainQuota <= 0)) return 'refused'
    const { id, remainQuota, unlimitedQuota } = input
    // 首次读取遇到 401 时，续期在回调外执行。把这段也计入写前读取，读到结果即结束。
    let readingBeforeWrite = false
    return withReadSession(async (current): Promise<KeyQuotaChangeResult> => {
      const read = async () => {
        const raw = await performRequest(ctx, tokenIdPath(id), { method: 'GET', headers: authHeaders(current) }, '密钥读取')
        if (raw.ok && isRecord(raw.payload) && raw.payload.success !== true) return null
        return quotaChangeRecord(unwrapEnvelope(raw, '密钥读取', [current.accessToken]), id, current.userId)
      }
      // 只有写入前的读取能走登录续期重试。写入和后续确认都必须就地收口，不能让一次 401 重跑整个操作。
      const write = async (path: string, body: object): Promise<'saved' | 'refused' | 'unconfirmed'> => {
        assertCurrent()
        const raw = await performRequestOnce(ctx, path, { method: 'PUT', body, headers: authHeaders(current) }, '密钥更新').catch(() => null)
        assertCurrent()
        if (!raw || !raw.ok || !isRecord(raw.payload)) return 'unconfirmed'
        if (raw.payload.success === false) return 'refused'
        return raw.payload.success === true ? 'saved' : 'unconfirmed'
      }
      assertCurrent()
      readingBeforeWrite = true
      const before = await read()
      readingBeforeWrite = false
      assertCurrent()
      if (!before) return 'refused'
      const { status, used_quota: _used, ...fields } = before
      const result = await write(tokenCollectionPath, {
        ...fields, remain_quota: unlimitedQuota ? fields.remain_quota : remainQuota, unlimited_quota: unlimitedQuota,
      })
      if (result !== 'saved') return result
      const after = await read().catch(() => null)
      assertCurrent()
      if (!after || !matchesQuotaReadback(before, after, remainQuota, unlimitedQuota)) return 'unconfirmed'
      const expired = (seconds: number) => seconds !== -1 && seconds <= Math.floor(Date.now() / 1000)
      if (!after.unlimited_quota && after.remain_quota <= 0) return 'saved'
      if (status !== 4 || after.status === 2 || after.status === 3 || expired(fields.expired_time) || expired(after.expired_time)) return 'saved'
      if (after.status === 1) return 'enabled'
      // 通用 enableKey 也能开启用户手动停用的密钥。这里只接受两次读取都仍为额度用完。
      if (await write(`${tokenCollectionPath}?status_only=true`, { id, status: 1 }) !== 'saved') return 'needs-enable'
      const final = await read().catch(() => null)
      assertCurrent()
      return final?.status === 1 && matchesQuotaReadback(after, final, after.remain_quota, unlimitedQuota)
        && !expired(final.expired_time) && (final.unlimited_quota || final.remain_quota > 0)
        ? 'enabled' : 'needs-enable'
    }).catch((cause: unknown) => {
      // 续期成功后查询仍被拒绝，诊断里也有 401，但登录仍有效，且尚未发送 PUT。
      if (!readingBeforeWrite || cause instanceof NewApiAuthenticationError || cause instanceof NewApiSessionChangedError
        || cause instanceof NewApiCredentialPersistenceError) throw cause
      assertCurrent()
      throw new KeyQuotaReadError(cause)
    })
  }

  const disableKey = (id: number, assertCurrent: () => void): Promise<void> => (
    withSession(async (current) => {
      if (!Number.isSafeInteger(id) || id <= 0) throw new Error('密钥 ID 格式错误')
      assertCurrent()
      // 与网页的停用相同，只写状态。回应丢失时让客户核对列表，不覆盖之后的手动启用。
      const raw = await performRequestOnce(ctx, `${tokenCollectionPath}?status_only=true`,
        { method: 'PUT', body: { id, status: 2 }, headers: authHeaders(current) }, '密钥停用')
      assertCurrent()
      if (!raw.ok || !isRecord(raw.payload) || raw.payload.success !== true) throw new Error('未能确认是否停用，请刷新列表后核对')
    })
  )

  // The server refuses an enable only while the key is still marked expired
  // (status 3) or used up (status 4) AND is still past its expiry / out of
  // quota. A key someone disabled (status 2) after its expiry or quota had
  // already run out is switched back on without complaint, and the relay
  // flips it straight back the first time it is used (model/token.go
  // ValidateUserToken) -- reporting 「已启用」 for that would send the customer
  // off with a key that still does not work. So both conditions are checked
  // here first, on the same Unix-seconds boundary hasStoppedCliKey uses, and
  // the customer is told what to change before trying again. Status 1 can
  // also be stale until first use, so it only skips the write.
  const enableKey = (id: number): Promise<void> => (
    withSession(async (current) => {
      if (!Number.isInteger(id) || id <= 0) throw new Error('密钥 ID 格式错误')
      const currentRaw = await performRequest(
        ctx,
        tokenIdPath(id),
        { method: 'GET', headers: authHeaders(current) },
        '密钥读取',
      )
      const existing = unwrapEnvelope(currentRaw, '密钥读取', [current.accessToken])
      if (
        !isRecord(existing)
        || typeof existing.status !== 'number'
        || typeof existing.expired_time !== 'number'
        || typeof existing.remain_quota !== 'number'
        || typeof existing.unlimited_quota !== 'boolean'
      ) {
        throw new Error('未能获取该密钥的当前状态，暂未启用。请稍后重试。')
      }
      if (existing.expired_time !== -1 && existing.expired_time <= Math.floor(Date.now() / 1_000)) {
        throw new Error(accountKeyEnableExpiredMessage)
      }
      if (!existing.unlimited_quota && existing.remain_quota <= 0) throw new Error(accountKeyEnableUsedUpMessage)
      if (existing.status === 1) return
      const raw = await performRequest(
        ctx,
        `${tokenCollectionPath}?status_only=true`,
        { method: 'PUT', body: { id, status: 1 }, headers: authHeaders(current) },
        '密钥启用',
      )
      unwrapEnvelope(raw, '密钥启用', [current.accessToken])
    })
  )

  // Runs alone on this login (createSessionRequestGate): nothing else may
  // reach the server between the change and the server moving this login to
  // the new auth version.
  const changePassword = (
    input: NewApiChangePasswordInput,
    onOutcome?: (outcome: NewApiPasswordChangeOutcome) => void,
  ): Promise<NewApiChangePasswordResult> => requestGate.exclusive(() => {
    // A 401 on the change is retried after a silent refresh. If an earlier
    // attempt went out without a definite answer, a later attempt's refusal
    // cannot take that back -- the first one may have landed, which is also
    // why the second one's current-password check would then fail. Only a
    // definite yes settles it.
    let latest: NewApiPasswordChangeOutcome | undefined
    let unansweredEarlier = false
    const report = (outcome: NewApiPasswordChangeOutcome) => {
      latest = outcome
      onOutcome?.(outcome)
    }
    return runWithSession(async (current) => {
      const originalPassword = input.originalPassword
      const newPassword = input.newPassword
      // Not trimmed: both must be forwarded exactly as typed, same reasoning
      // as parseAccountLoginInput's password field in ipc/parsers/account.ts.
      if (!originalPassword) throw new Error('请输入原密码')
      if (!newPassword) throw new Error('请输入新密码')
      // rc.40 changes nothing without a one-time proof of the current password
      // (controller/user.go UpdateSelf -> RequireSecurityProof). An account
      // with two-factor login may only prove itself with that second factor:
      // the check turns the password down and its refusal is passed on as is.
      const verified = await performRequest(
        ctx,
        securityVerifyPath,
        {
          method: 'POST',
          body: { method: 'password', scope: passwordChangeScope, password: originalPassword },
          headers: authHeaders(current),
        },
        '修改密码',
      )
      const proofToken = parseSecurityProofToken(unwrapPasswordChangeEnvelope(verified, [originalPassword, current.accessToken]))
      const headers = proofToken ? { ...authHeaders(current), 'X-Security-Proof': proofToken } : authHeaders(current)
      if (latest === 'unconfirmed') unansweredEarlier = true
      report('unconfirmed')
      const raw = await performRequest(
        ctx,
        selfPath,
        {
          method: 'PUT',
          body: { password: newPassword, original_password: originalPassword },
          headers,
        },
        '修改密码',
      )
      if (!unansweredEarlier && passwordChangeRefusedBeforeStore(raw)) report('refused')
      const data = unwrapPasswordChangeEnvelope(raw, [originalPassword, newPassword, current.accessToken, ...(proofToken ? [proofToken] : [])])
      report('changed')
      const bundle = parseChangePasswordResponseData(data)
      // Optimistic in-place swap so the very next authenticated call in this
      // same session does not spuriously 401 against the now-superseded old
      // access token -- see parseChangePasswordResponseData's own comment
      // for why skipping this on a malformed/missing bundle is still safe.
      assertCurrentOwner(current)
      if (bundle && session === current) setSession({ ...current, accessToken: bundle.accessToken }, false)
      return { changed: true }
    })
  })

  const listLoginSessions = (): Promise<NewApiLoginSession[]> => (
    withSession(async (current) => {
      const raw = await performRequest(
        ctx,
        loginSessionsPath,
        { method: 'GET', headers: authHeaders(current) },
        '登录设备查询',
      )
      return parseLoginSessions(unwrapEnvelope(raw, '登录设备查询', [current.accessToken]))
    })
  )

  const revokeLoginSession = (value: string): Promise<NewApiRevokeLoginSessionResult> => (
    withSession(async (current) => {
      const sid = validateLoginSessionId(value)
      const raw = await performRequest(
        ctx,
        loginSessionPath(sid),
        { method: 'DELETE', headers: authHeaders(current) },
        '登录设备撤销',
      )
      const data = unwrapEnvelope(raw, '登录设备撤销', [current.accessToken])
      if (!isRecord(data)) throw new Error('登录设备撤销响应格式异常')
      const revokedSid = asString(data.revoked_sid, '')
      if (revokedSid !== sid || typeof data.current !== 'boolean') {
        throw new Error('登录设备撤销响应格式异常')
      }
      const result = { revokedSid, current: data.current }
      assertCurrentOwner(current)
      if (result.current) setSession(null)
      return result
    }, true)
  )

  const revokeOtherLoginSessions = (): Promise<NewApiRevokeOtherLoginSessionsResult> => (
    withSession(async (current) => {
      const raw = await performRequest(
        ctx,
        `${loginSessionsPath}/revoke-others`,
        { method: 'POST', headers: authHeaders(current) },
        '其他登录设备撤销',
      )
      const data = unwrapEnvelope(raw, '其他登录设备撤销', [current.accessToken])
      const revokedCount = isRecord(data) ? finiteNumberFromWire(data.revoked_count) : null
      if (revokedCount === null || !Number.isSafeInteger(revokedCount) || revokedCount < 0) {
        throw new Error('其他登录设备撤销响应格式异常')
      }
      return { revokedCount }
    })
  )

  const listAllTokenRecords = async (current: InternalSession): Promise<unknown[]> => {
    const entries: unknown[] = []
    for (let page = 1; page <= 1_000; page += 1) {
      const raw = await performRequest(
        ctx,
        `${tokenCollectionPath}?p=${page}&page_size=100`,
        { method: 'GET', headers: authHeaders(current) },
        '工具密钥查询',
      )
      const data = unwrapEnvelope(raw, '工具密钥查询', [current.accessToken])
      const pageEntries = collectionEntries(data)
      entries.push(...pageEntries)
      const total = isRecord(data) ? asFiniteNumber(data.total, entries.length) : entries.length
      if (pageEntries.length === 0 || entries.length >= total) return entries
    }
    throw new Error('工具密钥数量超过安全分页上限')
  }

  const revealCliKeyForSession = async (
    current: InternalSession,
    match: NewApiExistingCliKeyMatch,
  ): Promise<NewApiCliKeyResult> => {
    const keyRaw = await performRequest(
      ctx,
      tokenKeyPath(match.id),
      { method: 'POST', headers: authHeaders(current) },
      '工具密钥明文读取',
    )
    const keyData = unwrapEnvelope(keyRaw, '工具密钥明文读取', [current.accessToken])
    const key = parseCliKeySecret(keyData)
    if (!key) throw new Error('工具密钥明文读取失败，请重试')
    return { id: match.id, name: match.name, key }
  }

  const provisionCliKey = (input: NewApiProvisionCliKeyInput = {}): Promise<NewApiCliKeyResult> => (
    withSession(async (current) => {
      const requested = (input.name?.trim() || buildCliKeyName()).slice(0, 50)
      const group = input.group?.trim()
      // 新签的叫「用户名-分组」，AI 对话的再接「-对话」。命令行工具传的仍是这把 Key 以前的名字
      // （ipc.ts 靠它认是哪个工具）：以前签好的都叫它，认额度上限时两个名字一起认。对话传的是随机名，
      // 它自己那把的上限由 chat-credential-coordinator.ts 认，这里照旧不按名字拦。
      const chat = input.purpose === 'chat'
      const name = (group && (chat
        ? buildChatKeyName(current.profile.username, group)
        : buildAccountKeyName(current.profile.username, group))) || requested
      const names = name === requested || chat ? [requested] : [requested, name]
      if (group) {
        if (group.length > 128) throw new Error('CLI 密钥分组格式错误')
        await assertUsableGroup(current, group)
        const records = await listAllTokenRecords(current)
        // 两边只复用自己这一边签过的：对话认对话的名字；工具认它以前的固定名、「用户名-分组」，
        // 还有本软件以前给工具签的 xingmang-desktop-*。
        const reusable = chat
          ? (candidate: string) => isChatKeyName(candidate, current.profile.username, group)
          : (candidate: string) => names.includes(candidate) || candidate.startsWith('xingmang-desktop-')
        const existing = input.fresh ? null : findNewestUsableCliKeyByGroup(records, group, reusable)
        if (chat && hasDisabledChatKey(records, group, reusable, existing?.id)) throw new ChatKeyDisabledError()
        // Only a usable key under this very name, newer than the used-up cap,
        // outranks it. A capped key being created never lifts a cap, so it is
        // not stopped. A newer username-group key does not count as that reset:
        // every caller in this group issues keys under that same name.
        if (input.unlimitedQuota !== false
          && hasExhaustedCappedCliKey(records, names, group, existing?.name === requested ? existing.id : 0)) {
          throw new Error(managedKeyQuotaExhaustedMessage)
        }
        // 网页上停用了、到期了的那把（D3）同样不拿新 Key 顶上。fresh 是撤销一把在用的 Key 以后照抄原限制换新，
        // 那把是用户自己撤的。对话的停用已在上面按新旧两种名字单独检查。
        if (!chat && !input.fresh && hasStoppedCliKey(records, names, group, existing?.id ?? 0)) {
          throw new Error(managedKeyStoppedMessage)
        }
        if (existing) {
          const known = knownCliKeyForRecord(records, existing, input.knownKeys)
          if (known) return { id: existing.id, name: existing.name, key: known }
          return revealCliKeyForSession(current, existing)
        }
      }
      const createBody = {
        name,
        ...(group ? { group } : {}),
        remain_quota: Number.isFinite(input.remainQuota) ? input.remainQuota : 0,
        // Defaults to unlimited: the token is meant to let a CLI spend from
        // the account's own balance, which already bounds real spend. A
        // separate per-token cap is an opt-in the caller can still request.
        unlimited_quota: input.unlimitedQuota ?? true,
        expired_time: Number.isInteger(input.expiredTime) ? input.expiredTime : -1,
      }
      const createRaw = await performRequest(
        ctx,
        tokenCollectionPath,
        { method: 'POST', body: createBody, headers: authHeaders(current) },
        '工具密钥创建',
      )
      unwrapEnvelope(createRaw, '工具密钥创建', [current.accessToken])

      const id = findCliKeyIdByName(await listAllTokenRecords(current), name)
      if (id === null) throw new Error('工具密钥已创建，但未能定位新记录，请重试')

      return revealCliKeyForSession(current, { id, name })
    })
  )

  // Deliberately does *not* go through withSession: this function IS
  // withSession's retry primitive (via performRefresh), so routing it back
  // through withSession would let a 401 from the refresh endpoint itself
  // trigger another silent-refresh attempt -- see performRefresh's own
  // comment. Mirrors withSession's original clear-only-on-401 semantics: a
  // transient network/timeout error here must not spuriously log the user
  // out, only a definitive "this credential is dead" from the server should.
  const refreshAccessToken = (): Promise<void> => requestGate.shared(async () => {
    const current = requireSession()
    try {
      await refreshCurrentSession(current)
    } catch (error) {
      assertCurrentOwner(current)
      if (error instanceof NewApiAuthenticationError && session === current) {
        logSessionEnded(null, error)
        setSession(null)
      }
      throw error
    }
  })

  const getPersistableSession = (): NewApiPersistableSession | null => (
    session ? { userId: session.userId, cookies: [...session.cookies] } : null
  )

  // A restored session never carries a real profile (a persisted file only
  // ever holds {userId, cookies} -- see NewApiPersistableSession); this
  // placeholder is discarded a few lines down in restoreSession, once the
  // post-refresh /api/user/self call resolves the real one. Only exists so
  // the intermediate value performRefresh operates on satisfies InternalSession.
  const placeholderProfile = (userId: number): NewApiAccountProfile => (
    { userId, username: '', group: null, role: null, quota: null, usedQuota: null }
  )

  const switchSession = async (persisted: NewApiPersistableSession): Promise<boolean> => {
    if (!isPersistableSessionShape(persisted)) return false
    const attempt = ++authAttemptGeneration
    const owner = ownerGeneration
    const seed: InternalSession = {
      accessToken: '',
      userId: persisted.userId,
      cookies: [...persisted.cookies],
      profile: placeholderProfile(persisted.userId),
    }
    let refreshed: InternalSession
    try {
      refreshed = await runRefresh(async () => {
        const next = await performRefresh(seed)
        assertAuthAttempt(attempt, owner)
        // The seed came from a validated main-process cookie envelope. The
        // refresh response belongs to that cookie, but is not an active login
        // until /self confirms its user below. Save rotation without promotion.
        await persistRotation(next, seed)
        return next
      })
      assertAuthAttempt(attempt, owner)
    } catch (error) {
      assertAuthAttempt(attempt, owner)
      if (error instanceof NewApiAuthenticationError) return false
      throw error
    }
    let profile: NewApiAccountProfile
    try {
      const selfRaw = await performRequest(
        ctx,
        selfPath,
        { method: 'GET', headers: buildAuthHeaders(refreshed) },
        '登录状态恢复',
      )
      assertAuthAttempt(attempt, owner)
      profile = parseAccountProfile(unwrapEnvelope(selfRaw, '登录状态恢复', [refreshed.accessToken, ...cookieValueSecrets(refreshed.cookies)]))
    } catch (error) {
      assertAuthAttempt(attempt, owner)
      if (error instanceof NewApiAuthenticationError) return false
      throw error
    }
    // Defensive consistency check: New-Api-User must equal the account the
    // Bearer token was actually minted for (RECON 坑2), so a self response for
    // a different user would mean the persisted userId no longer matches
    // reality -- treat that the same as an invalid credential rather than
    // silently logging the caller in as the wrong account.
    if (profile.userId !== seed.userId) return false
    const restored = { ...refreshed, profile }
    setSession(restored)
    restoredProfile = { owner: restored, readAt: Date.now() }
    return true
  }

  // 发票的是星芒服务器上另一个服务，不是 new-api。它回 401 时先当成 access token 过期了（15 分钟一换），
  // 续一次再试；续过还是 401，就是那个服务自己拒了，照普通失败抛，不走 withSession 那条「再 401 就清掉
  // 登录」的路：代取服务坏了，只该让 Codex 退回加速，不能连带把客户登出。续期本身被 new-api 拒了照旧
  // 抛登录失效，但这里也不清登录，留给下一次账号请求按老规矩处理。
  const issueCodexStartupTicket = (): Promise<NewApiCodexStartupTicket> => requestGate.shared(async () => {
    const label = 'Codex 中文启动凭证'
    const request = (current: InternalSession): Promise<NewApiRawResponse> => performRequest(
      ctx,
      codexStartupTicketPath,
      // 多发一次只是多一张两分钟就作废的票，可以照读请求那样重发。
      { method: 'POST', headers: authHeaders(current), maxResponseBytes: codexStartupTicketMaxResponseBytes, idempotent: true },
      label,
    )
    let current = requireSession()
    let raw = await request(current)
    assertCurrentOwner(current)
    if (raw.status === 401) {
      current = await refreshCurrentSession(current)
      raw = await request(current)
      assertCurrentOwner(current)
    }
    if (raw.status === 401) throw new Error(`${label}被拒绝`)
    return parseCodexStartupTicket(unwrapEnvelope(raw, label, [current.accessToken]))
  })

  // 存储桶临时地址（desktop-bucket-ticket.ts）也是星芒自己另一个服务发的，规矩同上：那边说凭证不对，先续一次再问；
  // 续过还不认就照原样交回去，由调用方当成「这次不走桶」，不碰登录。续期本身被拒照旧抛出。
  const withServiceAuthorization = <T>(
    call: (headers: Readonly<Record<string, string>>) => Promise<T>,
    rejected: (result: T) => boolean,
  ): Promise<T> => requestGate.shared(async () => {
    let current = requireSession()
    let result = await call(authHeaders(current))
    assertCurrentOwner(current)
    if (!rejected(result)) return result
    current = await refreshCurrentSession(current)
    result = await call(authHeaders(current))
    assertCurrentOwner(current)
    return result
  })

  const restoreSession = async (persisted: NewApiPersistableSession): Promise<boolean> => {
    if (session) return true
    return switchSession(persisted)
  }

  return {
    capabilities: newApiCapabilities,
    getStatus,
    getNotice,
    getLegalDocument,
    sendEmailVerification,
    sendPasswordResetEmail,
    resetPassword,
    register,
    login,
    completeTwoFactorLogin,
    logout,
    endServerSession,
    endPersistedServerSession,
    isAuthenticated,
    getSessionState,
    getBalance,
    getTopupInfo,
    quoteTopupAmount,
    createTopupPayment,
    listTopupOrders,
    redeemTopupCode,
    transferAffiliateQuota,
    listSubscriptionPlans,
    getSubscriptionSelf,
    updateSubscriptionPreference,
    createSubscriptionPayment,
    purchaseSubscriptionWithBalance,
    getProfile,
    updateDisplayName,
    getUsage,
    getDashboard,
    getTasks,
    listKeys,
    listUsableGroups,
    listGroupModels,
    getModelPricing,
    revealKey,
    revokeKey,
    createKey,
    updateKey,
    changeKeyQuota,
    enableKey,
    disableKey,
    changePassword,
    listLoginSessions,
    revokeLoginSession,
    revokeOtherLoginSessions,
    provisionCliKey,
    issueCodexStartupTicket,
    withServiceAuthorization,
    refreshAccessToken,
    getPersistableSession,
    getSessionRevision: () => authAttemptGeneration,
    restoreSession,
    switchSession,
  }
}
