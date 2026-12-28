// Backend-agnostic contract for a relay (AI-API-proxy) account backend. The
// desktop app talks to a customer's paid relay account through this
// interface everywhere except the two implementations themselves, one per
// account site (relay-sites.ts's accountBackend): createNewApiClient()
// (new-api-client.ts) for xm.solov.cc (QuantumNous/new-api), and
// createSub2ApiRelayBackend() (sub2api-relay-backend.ts) for the 历史账号
// site api.solov.cc, a sub2api relay whose management API is not
// compatible with new-api's. main.ts supplies the per-site client factory
// and realm-account-service.ts forwards to the active client; ipc.ts and
// canvas-window.ts consume RelayBackendClient, never a concrete type, by
// design. A change to this contract therefore lands in both
// implementations.
//
// The method list here is deliberately the *exact* set today's real callers
// use -- the account:* handlers in ipc/handlers/, chat-credential-coordinator.ts's
// main-process key resolution for the canvas, and the saved-login restore
// main.ts wires into realm-account-service.ts (restoreActive at startup,
// switchSavedAccount later) -- not new-api-client.ts's full surface.
// Two NewApiClientService methods are intentionally excluded because
// nothing outside new-api-client.ts (and its own tests) calls them today:
// isAuthenticated(), refreshAccessToken(). Add a
// method here only once a real consumer needs it, per AGENTS.md's own
// guidance against speculative surface.
//
// DTO types are imported from new-api-client.ts rather than duplicated or
// renamed: sub2api-relay-backend.ts maps its own responses onto these same
// NewApi* shapes, so the names say where a shape was first defined, not
// which backend produced a value. A backend-neutral vocabulary for every
// field is a larger refactor nothing has needed yet. That reuse makes this
// file's type imports circular with new-api-client.ts's own `import type` of
// RelayBackendClient/RelayBackendCapabilities. Keep the imports below
// type-only so the clients can share KeyQuotaReadError without introducing
// a runtime require() cycle.

import type {
  NewApiAccountKeyCreateInput,
  NewApiAccountKeysPage,
  NewApiAccountKeysQuery,
  NewApiAccountKeyUpdateInput,
  NewApiAccountProfileDetail,
  NewApiAccountStatus,
  NewApiAccountUsagePage,
  NewApiAccountUsageQuery,
  NewApiAccountDashboardData,
  NewApiAccountDashboardQuery,
  NewApiAccountTaskPage,
  NewApiAccountTaskQuery,
  NewApiBalance,
  NewApiAffiliateTransferInput,
  NewApiChangePasswordInput,
  NewApiChangePasswordResult,
  NewApiPasswordChangeOutcome,
  NewApiCliKeyResult,
  NewApiCodexStartupTicket,
  NewApiLoginInput,
  NewApiTwoFactorLoginInput,
  NewApiLoginResult,
  NewApiLoginSession,
  NewApiLegalDocument,
  NewApiLegalDocumentKind,
  NewApiModelPricing,
  NewApiPersistableSession,
  NewApiProvisionCliKeyInput,
  NewApiRegisterInput,
  NewApiResetPasswordInput,
  NewApiResetPasswordResult,
  NewApiSessionState,
  NewApiDisplayNameUpdateInput,
  NewApiPaymentForm,
  NewApiProfileUpdateResult,
  NewApiRedemptionResult,
  NewApiRevokeLoginSessionResult,
  NewApiRevokeOtherLoginSessionsResult,
  NewApiSubscriptionPlan,
  NewApiBillingPreference,
  NewApiSubscriptionCheckout,
  NewApiSubscriptionPaymentInput,
  NewApiSubscriptionPurchaseResult,
  NewApiSubscriptionSelf,
  NewApiTopupAmountInput,
  NewApiTopupAmountQuote,
  NewApiTopupInfo,
  NewApiTopupOrdersPage,
  NewApiTopupOrdersQuery,
  NewApiTopupPaymentInput,
  NewApiUsableGroup,
  CheckoutPayable,
  PaymentOrderProgress,
} from './new-api-client'

export interface RelayNotice {
  id: string
  text: string
  /**
   * Multiple user-visible notices with server-owned read state. `publishedAt`
   * is the ISO time an entry went live, shown as its date when present.
   */
  entries?: Array<{ id: string; title: string; text: string; read: boolean; publishedAt?: string }>
  /**
   * new-api's announcement timeline (「控制台 → 内容 → 公告」), delivered
   * with GET /api/status next to the system notice in `text`. Read state is
   * kept on this machine. Newest first, at most 20.
   */
  bulletins?: RelayNoticeBulletin[]
}

export type RelayNoticeBulletinType = 'default' | 'ongoing' | 'success' | 'warning' | 'error'

export interface RelayNoticeBulletin {
  /** `newapi-` + SHA-256 of the origin and publish time. */
  id: string
  /** Markdown; by convention the first line is `**title**`. */
  content: string
  /** Markdown shown under the body. */
  extra: string
  /** RFC 3339 as the relay stored it. */
  publishedAt: string
  type: RelayNoticeBulletinType
}

/** `cached`: a periodic check that must not send requests of its own. */
export type RelayNoticeReadMode = 'cached'

/** Checkout payload returned by a relay top-up endpoint. Forms are the
 * legacy new-api POST flow; URL/QR payloads are handled by the main process
 * payment window and never exposed to the renderer. */
export type RelayTopupCheckout = NewApiPaymentForm | {
  kind: 'url'
  url: string
  tradeNo: string | null
  expiresAt: string | null
  /** 这一单真正要收多少。站点没说就没有，不拿下单前的数顶替。 */
  payable?: CheckoutPayable
} | {
  kind: 'qrcode'
  code: string
  tradeNo: string | null
  expiresAt: string | null
  amount: number
  currency: string
  payable?: CheckoutPayable
}

// Optional operation flags preserve legacy NewAPI sessions. Other backends
// must explicitly opt in; a read capability never implies write support.
export interface RelayBackendCapabilities {
  /** register() / sendEmailVerification() -- self-serve sign-up. */
  supportsRegistration: boolean
  /** sendPasswordResetEmail() / resetPassword(). */
  supportsPasswordReset: boolean
  /** listKeys() / revokeKey() -- the 个人中心 Key 管理 tab. */
  supportsKeyManagement: boolean
  /** getUsage() -- the 个人中心 用量 tab. */
  supportsUsage: boolean
  /** Top-up configuration, quoting, checkout, orders, redemption, and referral transfer. */
  supportsBilling: boolean
  /** Read subscription plans and current subscriptions. Writes have separate flags. */
  supportsSubscriptions: boolean
  supportsSubscriptionPreference?: boolean
  supportsSubscriptionPayment?: boolean
  supportsSubscriptionBalancePurchase?: boolean
  supportsDashboard?: boolean
  supportsDashboardTrends?: boolean
  supportsTasks?: boolean
  /** getModelPricing() -- the 用量账单 price table (new-api only; sub2api has no per-model price list). */
  supportsPriceList?: boolean
  /** display_name editing. */
  supportsProfileUpdate: boolean
  /** Login-session list and revocation. */
  supportsSessionManagement: boolean
  /** provisionCliKey() -- CLI/canvas auto key issuance. */
  supportsAutoKeyProvision: boolean
  /** restoreSession() -- persisted-login restore across app restarts. */
  supportsAccountSession: boolean
}

export interface KeyQuotaChangeInput {
  readonly id: number
  /** 还可使用的额度。星芒用站点单位，历史账号用美元，明确选不限时为 0。 */
  readonly remainQuota: number
  readonly unlimitedQuota: boolean
}

export type KeyQuotaChangeResult = 'saved' | 'enabled' | 'needs-enable' | 'unconfirmed' | 'refused'

/** 仅用于写入前未能读取的情况。发出写请求后，即便读取失败也不能提示直接重试。 */
export class KeyQuotaReadError extends Error {
  constructor(cause: unknown) {
    super('暂时无法读取额度，尚未修改，请稍后重试', { cause })
    this.name = 'KeyQuotaReadError'
  }
}

/**
 * The subset of a relay backend's account client that today's real callers
 * use: the account:* handlers in ipc/handlers/, chat-credential-coordinator.ts (the
 * canvas's key resolution, which happens in the main process -- the canvas
 * renderer never holds a key, see AGENTS.md's I15), and the saved-login
 * restore main.ts wires into realm-account-service.ts. Each
 * method below notes its consumer(s); see
 * new-api-client.ts's NewApiClientService for the full per-method
 * implementation contract (request/response shape, error semantics) -- kept
 * there rather than duplicated here to avoid the two drifting apart.
 */
export interface RelayBackendClient {
  readonly capabilities: RelayBackendCapabilities
  /** Main-process routing authority; legacy clients default to xm. */
  getActiveSiteId?(): 'solov' | 'solov-api'
  /** Main-only exact lookup. The input secret must never be sent to an account endpoint or returned in a DTO. */
  identifyKey?(secret: string): Promise<{ id: number; name: string; group: string } | null>
  /**
   * Main-only: a short-lived pass for the Codex startup tunnel (codex-desktop-startup-route.ts).
   * Never crosses IPC or reaches a log. Backends whose site runs no tunnel service omit it.
   */
  issueCodexStartupTicket?(): Promise<NewApiCodexStartupTicket>

  /** ipc.ts: account:get-status */
  getStatus(): Promise<NewApiAccountStatus>
  getNotice?(mode?: RelayNoticeReadMode): Promise<RelayNotice | null>
  /** Mark one entry from the last fetched notice snapshot read in the active account. */
  markNoticeRead?(id: string, entryId: string): Promise<void>
  /** ipc.ts: account:get-legal-document */
  getLegalDocument(kind: NewApiLegalDocumentKind): Promise<NewApiLegalDocument>
  /** ipc.ts: account:send-email-verification */
  sendEmailVerification(email: string): Promise<void>
  /** ipc.ts: account:send-password-reset-email */
  sendPasswordResetEmail(email: string): Promise<void>
  /** ipc.ts: account:reset-password */
  resetPassword(input: NewApiResetPasswordInput): Promise<NewApiResetPasswordResult>
  /** ipc.ts: account:register */
  register(input: NewApiRegisterInput): Promise<void>
  /** ipc.ts: account:login */
  login(input: NewApiLoginInput): Promise<NewApiLoginResult>
  /** ipc.ts: account:submit-two-factor-code. Backends without an in-client second step omit it. */
  completeTwoFactorLogin?(input: NewApiTwoFactorLoginInput): Promise<NewApiLoginResult>
  /** ipc.ts: account:logout. Local only; also used to discard switched-away and candidate clients. */
  logout(): void
  /**
   * realm-account-service.ts: the explicit sign-out only. Best-effort server
   * revocation of this client's own login session; must never reject or touch
   * local state. Backends without a documented logout endpoint omit it.
   */
  endServerSession?(): Promise<void>
  /** ipc.ts: account:get-session; chat-credential-coordinator.ts (the account a canvas request resolves against) */
  getSessionState(): NewApiSessionState
  /** ipc.ts: account:get-balance */
  getBalance(): Promise<NewApiBalance>
  /** ipc.ts: account:get-topup-info */
  getTopupInfo(): Promise<NewApiTopupInfo>
  /** ipc.ts: account:quote-topup */
  quoteTopupAmount(input: NewApiTopupAmountInput): Promise<NewApiTopupAmountQuote>
  /** ipc.ts: account:create-topup-payment */
  createTopupPayment(input: NewApiTopupPaymentInput): Promise<RelayTopupCheckout>
  /** ipc.ts: account:list-topup-orders */
  listTopupOrders(input?: NewApiTopupOrdersQuery): Promise<NewApiTopupOrdersPage>
  /** Main-only verification of an existing order, never a create/payment operation. */
  getTopupOrderStatus?(tradeNo: string): Promise<'pending' | 'success' | 'failed' | 'expired' | 'unknown'>
  /** Main-only, same query as above. Separates "not paid" from "paid but not credited yet". */
  getTopupOrderProgress?(tradeNo: string): Promise<PaymentOrderProgress>
  /** ipc.ts: account:redeem-topup-code */
  redeemTopupCode(code: string): Promise<NewApiRedemptionResult>
  /** ipc.ts: account:transfer-affiliate-quota */
  transferAffiliateQuota(input: NewApiAffiliateTransferInput): Promise<void>
  /** ipc.ts: account:list-subscription-plans */
  listSubscriptionPlans(): Promise<NewApiSubscriptionPlan[]>
  /** ipc.ts: account:get-subscription-self */
  getSubscriptionSelf(): Promise<NewApiSubscriptionSelf>
  /** ipc.ts: account:update-subscription-preference */
  updateSubscriptionPreference(preference: NewApiBillingPreference): Promise<NewApiBillingPreference>
  /** ipc.ts: account:create-subscription-payment */
  createSubscriptionPayment(input: NewApiSubscriptionPaymentInput): Promise<NewApiSubscriptionCheckout>
  /** ipc.ts: account:purchase-subscription-balance */
  purchaseSubscriptionWithBalance(planId: number): Promise<NewApiSubscriptionPurchaseResult>
  /** ipc.ts: account:get-profile */
  getProfile(): Promise<NewApiAccountProfileDetail>
  /** ipc.ts: account:update-display-name */
  updateDisplayName(input: NewApiDisplayNameUpdateInput): Promise<NewApiProfileUpdateResult>
  /** ipc.ts: account:get-usage */
  getUsage(input?: NewApiAccountUsageQuery): Promise<NewApiAccountUsagePage>
  /** ipc.ts: account:get-dashboard */
  getDashboard(input: NewApiAccountDashboardQuery): Promise<NewApiAccountDashboardData>
  /** ipc.ts: account:get-tasks */
  getTasks(input?: NewApiAccountTaskQuery): Promise<NewApiAccountTaskPage>
  /** ipc.ts: account:list-keys */
  listKeys(input?: NewApiAccountKeysQuery): Promise<NewApiAccountKeysPage>
  /** ipc.ts: account:list-groups */
  listUsableGroups(): Promise<NewApiUsableGroup[]>
  /**
   * chat-credential-coordinator.ts: one group's models without signing a key for it (new-api only).
   * sub2api-relay-backend.ts leaves it out; chat there still lists models through the group's key.
   */
  listGroupModels?(group: string): Promise<string[]>
  /**
   * canvas-price-snapshot.ts: per-call prices and this account's group ratios
   * for 「预计约 $x」 in the canvas run preflight (new-api only; sub2api has no
   * per-model price list, so its client leaves it out).
   */
  getModelPricing?(): Promise<NewApiModelPricing>
  /** ipc.ts: account:copy-key and account:reveal-key; renderer reveal is explicit and short-lived. */
  revealKey(id: number): Promise<string>
  /** ipc.ts: account:revoke-key */
  revokeKey(id: number): Promise<void>
  /** ipc.ts: account:create-key */
  createKey(input: NewApiAccountKeyCreateInput): Promise<void>
  /** ipc.ts: account:update-key */
  updateKey(input: NewApiAccountKeyUpdateInput): Promise<void>
  /** 1.0 API Key 页只改额度。每次写入前核对调用方持有的登录，结果不明时不重发。 */
  changeKeyQuota?(input: KeyQuotaChangeInput, assertCurrent: () => void): Promise<KeyQuotaChangeResult>
  /**
   * ipc.ts: account:enable-key -- turns a disabled, expired or used-up key back on.
   * new-api only; the 历史账号 backend leaves it out, and the keys page hides 「启用」 there.
   */
  enableKey?(id: number): Promise<void>
  /** 1.0 仅在客户确认后停用。只改状态，不触发删除或替换。 */
  disableKey?(id: number, assertCurrent: () => void): Promise<void>
  /** ipc.ts: account:change-password. onOutcome: see NewApiPasswordChangeOutcome; a backend that cannot tell never reports. */
  changePassword(input: NewApiChangePasswordInput, onOutcome?: (outcome: NewApiPasswordChangeOutcome) => void): Promise<NewApiChangePasswordResult>
  /** ipc.ts: account:list-login-sessions */
  listLoginSessions(): Promise<NewApiLoginSession[]>
  /** ipc.ts: account:revoke-login-session */
  revokeLoginSession(sid: string): Promise<NewApiRevokeLoginSessionResult>
  /** ipc.ts: account:revoke-other-login-sessions */
  revokeOtherLoginSessions(): Promise<NewApiRevokeOtherLoginSessionsResult>
  /** ipc.ts: account:provision-cli-key; chat-credential-coordinator.ts (mints the canvas's per-group key) */
  provisionCliKey(input?: NewApiProvisionCliKeyInput): Promise<NewApiCliKeyResult>
  /**
   * main.ts's xm handle for realm-account-service.ts (startup restoreActive, saved-account switching).
   * sub2api-relay-backend.ts restores through its own handle and leaves this unsupported.
   */
  restoreSession(persisted: NewApiPersistableSession): Promise<boolean>
  /** Main-process-only saved-account switching; credentials must never cross IPC. */
  switchSession?(persisted: NewApiPersistableSession): Promise<boolean>
  getPersistableSession?(): NewApiPersistableSession | null
  /** Changes when a login, logout or switch is requested; token refresh keeps it stable. */
  getSessionRevision?(): number
}
