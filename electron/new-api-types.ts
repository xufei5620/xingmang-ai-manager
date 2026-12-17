// new-api 客户端与宿主共用的 DTO 与服务接口（从 new-api-client.ts 拆分，保持 new-api-client.ts 完整转出）。
import type { NetworkFailureReason } from './network-failure'
import type { RelayBackendClient } from './relay-backend'
import type { NewApiAccountUsagePricingTier, NewApiAccountUsageUnitPrices } from './usage-pricing-parser'
export type { NewApiAccountUsagePricingTier, NewApiAccountUsageUnitPrices } from './usage-pricing-parser'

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

export type NewApiLegalDocumentKind = 'user-agreement' | 'privacy-policy'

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

export interface NewApiTopupOrdersQuery {
  page?: number
  pageSize?: number
  keyword?: string
}

export type NewApiTopupOrderStatus = 'pending' | 'success' | 'failed' | 'expired' | 'unknown'

export interface NewApiTopupOrder {
  id: number
  amount: number
  money: number
  tradeNo: string
  paymentMethod: string
  paymentProvider: string
  createdAt: string
  completedAt: string | null
  status: NewApiTopupOrderStatus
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
    }
  // Only the history-account backend answers some channels (WeChat Native)
  // with a code to scan; new-api subscription checkout never does.
  | {
      kind: 'qrcode'
      code: string
      tradeNo: string | null
      expiresAt: string | null
      amount: number
      currency: string
    }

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
  createTopupPayment(input: NewApiTopupPaymentInput): Promise<NewApiPaymentForm>
  listTopupOrders(input?: NewApiTopupOrdersQuery): Promise<NewApiTopupOrdersPage>
  redeemTopupCode(code: string): Promise<NewApiRedemptionResult>
  transferAffiliateQuota(input: NewApiAffiliateTransferInput): Promise<void>
  listSubscriptionPlans(): Promise<NewApiSubscriptionPlan[]>
  getSubscriptionSelf(): Promise<NewApiSubscriptionSelf>
  updateSubscriptionPreference(preference: NewApiBillingPreference): Promise<NewApiBillingPreference>
  createSubscriptionPayment(input: NewApiSubscriptionPaymentInput): Promise<NewApiSubscriptionCheckout>
  purchaseSubscriptionWithBalance(planId: number): Promise<NewApiSubscriptionPurchaseResult>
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

// UNLIKE every other exported type in this file, this one must never cross
// the IPC boundary into the renderer (it carries the refresh cookie, which is
// as sensitive as a password -- I3/I13).
export interface NewApiPersistableSession {
  userId: number
  cookies: string[]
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

export interface NewApiModelPricing {
  models: NewApiModelPrice[]
  /** The ratio this account pays in each usable group, group-to-group ratios applied. */
  groupRatios: Record<string, number>
}

export interface NewApiResetPasswordResult {
  newPassword: string
}
