import type { BrowserWindow } from 'electron'
import type { AccountWorkGate } from '../account-work-gate'
import { BillingRejection } from '../billing-rejection'
import { openSubscriptionCheckout, openTopupCheckout, resolveTopupReceipt, type BillingPaymentWindow } from '../billing-checkout'
import { isRecord } from '../input-guards'
import type { InvoicePortalWindowController } from '../invoice-portal-window'
import {
  parseAccountAffiliateTransferInput, parseAccountBillingPreference, parseAccountSubscriptionPaymentInput,
  parseAccountTopupAmountInput, parseAccountTopupOrdersQuery, parseAccountTopupPaymentInput, parsePositiveSafeInteger,
} from '../ipc/parsers/account-billing'
import { requiredString } from '../ipc/parsers/common'
import {
  withRawNewApiSubscriptionQuotas,
  NewApiAuthenticationError, NewApiNetworkError,
  type NewApiSubscriptionCheckout, type NewApiSubscriptionPaymentProvider, type NewApiTopupInfo, type NewApiTopupPaymentMethod, type PaymentOrderProgress,
} from '../new-api-client'
import { resolvePaymentQrMethod } from '../payment-qr-page'
import { requestDiagnosticsOf } from '../request-diagnostics'
import { subscriptionPaymentType, withoutHiddenPaymentMethods } from '../payment-methods-off'
import type { PaymentWindowController, PaymentWindowTerminalEvent } from '../payment-window'
import type { RelayBackendClient, RelayBackendCapabilities, RelayTopupCheckout } from '../relay-backend'
import { sub2ApiPayable, withSub2ApiBillingCheck } from '../sub2api-billing-check'
import type { BillingPaymentStore } from './billing-payment-store'
import { createBillingPayments, type PaymentAttempt, type PaymentDraft } from './billing-payments'
import { createBillingBalance, type BillingReadObservers } from './billing-balance'
import { createBillingScope, parseBilling, rejectBilling, rejectChangedPlan, rejectChangedTopup, rejectUnconfirmedPrice, rejectUnidentifiedOrder, toBillingFailure, type BillingLease, type BillingSite } from './billing-scope'
import { toUiSubscriptionPlans, toUiSubscriptionSelf } from './billing-subscriptions'

type BillingClient = Pick<RelayBackendClient,
  | 'getActiveSiteId' | 'getSessionState' | 'getSessionRevision' | 'getBalance'
  | 'getTopupInfo' | 'quoteTopupAmount' | 'createTopupPayment' | 'listTopupOrders' | 'redeemTopupCode'
  | 'transferAffiliateQuota' | 'listSubscriptionPlans' | 'getSubscriptionSelf'
  | 'updateSubscriptionPreference' | 'createSubscriptionPayment' | 'purchaseSubscriptionWithBalance'
> & {
  readonly capabilities: Pick<RelayBackendCapabilities,
    | 'supportsBilling' | 'supportsSubscriptions' | 'supportsSubscriptionPreference'
    | 'supportsSubscriptionPayment' | 'supportsSubscriptionBalancePurchase'
  >
}

export interface BillingAdapterOptions extends BillingReadObservers {
  client: BillingClient
  /** 只给主进程的托盘和余额提醒，沿用原始额度，不从展示用的套餐信息推算。 */
  onSubscriptionRead?(self: Awaited<ReturnType<BillingClient['getSubscriptionSelf']>>): void
  assertReady(): void
  accountWork: Pick<AccountWorkGate, 'run'>
  paymentWindow: BillingPaymentWindow & Pick<PaymentWindowController, 'close' | 'isOpen'>
    & Partial<Pick<PaymentWindowController, 'hasPendingQrCheck'>>
  invoicePortalWindow?: Pick<InvoicePortalWindowController, 'open'>
  hiddenPaymentMethods?(): Promise<readonly string[]>
  parent?(): BrowserWindow | undefined
  /** 给了才跟踪付款：关窗、断网、重启后接着查同一单，上一单没有结果时不再下新的。缺省 = 旧行为。 */
  payments?: {
    store: BillingPaymentStore
    readStatus(tradeNo: string): Promise<PaymentOrderProgress>
    onStoreError?(error: unknown): void
  }
}

/** 服务明确回了话、说没办成的，才算没扣钱。断网、超时、服务出错、回话看不懂的都说不准。 */
function isPurchaseRefused(error: unknown): boolean {
  if (error instanceof BillingRejection || error instanceof NewApiAuthenticationError) return true
  if (error instanceof NewApiNetworkError) return false
  const status = requestDiagnosticsOf(error)?.status
  return status !== undefined && status >= 200 && status < 500 && status !== 408
}

function fields(value: unknown, keys: readonly string[]) {
  if (!isRecord(value) || Object.keys(value).some(key => !keys.includes(key))) rejectBilling('INVALID_INPUT')
  return value
}
function methodEnabled(info: NewApiTopupInfo, provider: NewApiTopupPaymentMethod['provider']) {
  switch (provider) {
    case 'epay': return info.onlineTopupEnabled
    case 'stripe': return info.stripeTopupEnabled
    case 'creem': return info.creemTopupEnabled
    case 'waffo-pancake': return info.waffoPancakeTopupEnabled
    case 'waffo': return false
  }
}
function topupInfo(info: NewApiTopupInfo) {
  return {
    onlineTopupEnabled: info.onlineTopupEnabled, stripeTopupEnabled: info.stripeTopupEnabled,
    creemTopupEnabled: info.creemTopupEnabled, waffoPancakeTopupEnabled: info.waffoPancakeTopupEnabled,
    redemptionEnabled: info.redemptionEnabled, paymentComplianceConfirmed: info.paymentComplianceConfirmed,
    paymentComplianceTermsVersion: info.paymentComplianceTermsVersion, minTopup: info.minTopup,
    amountOptions: [...info.amountOptions], discounts: { ...info.discounts },
    ...(info.creditMultiplier !== undefined ? { creditMultiplier: info.creditMultiplier } : {}),
    ...(info.creditUnknownFrom !== undefined ? { creditUnknownFrom: info.creditUnknownFrom } : {}),
    paymentMethods: info.paymentMethods.map(({ type, name, provider, minTopup, currency }) => ({
      type, displayName: name, provider, minTopup, ...(currency !== undefined ? { currency } : {}),
    })),
  }
}

/** 这一单真正要收多少，以站点下单时给的为准：标价和试算都可能差手续费、汇率。没给就是 null，不猜。 */
export function checkoutPayable(checkout: RelayTopupCheckout | NewApiSubscriptionCheckout): PaymentDraft['payable'] {
  if (!isRecord(checkout)) return rejectBilling('PAYMENT_WINDOW_REJECTED')
  if ('payable' in checkout && checkout.payable) {
    return { amount: checkout.payable.amount, currency: checkout.payable.currency }
  }
  const form = 'kind' in checkout ? checkout.kind === 'form' ? checkout.form : null : checkout
  // 易支付的表单里 money 就是要付的人民币。
  const money = form?.fields?.find(({ name }) => name === 'money')?.value.trim() ?? ''
  return /^\d{1,9}(?:\.\d{1,4})?$/.test(money) ? { amount: Number(money), currency: 'CNY' } : null
}

// 只在主进程创建。客户切号时主程序调用 onSessionChanged，付款终态来自既有独立窗口。
// 业务层只拿 service。用正式的 1.0 契约在测试中检查整个接口，主进程构建不跨 rootDir。
export function createBillingAdapter(options: BillingAdapterOptions) {
  const { client, paymentWindow } = options
  const scope = createBillingScope(client, options.assertReady, options.accountWork)
  const { check, run } = scope

  function capabilities(siteId: BillingSite) {
    const flags = client.capabilities
    const xm = siteId === 'xm'
    const online = flags.supportsSubscriptions && flags.supportsSubscriptionPayment === true
    const supportedSubscriptionProviders: NewApiSubscriptionPaymentProvider[] =
      // 别的渠道下完单不回订单号，关窗、断网以后没法查，容易付两次，跟踪付款时先不开放。
      !online ? [] : xm && !options.payments ? ['epay', 'stripe', 'creem', 'waffo-pancake'] : ['epay']
    return {
      siteId, supportsTopup: flags.supportsBilling, supportsRedemption: flags.supportsBilling,
      supportsAffiliateTransfer: flags.supportsBilling, affiliateTransferFullBalanceOnly: !xm,
      supportsInvoicePortal: !!options.invoicePortalWindow, supportsSubscriptions: flags.supportsSubscriptions,
      supportsSubscriptionPreference: flags.supportsSubscriptions && xm && flags.supportsSubscriptionPreference === true,
      supportsSubscriptionOnlinePayment: online,
      supportsSubscriptionBalancePurchase: flags.supportsSubscriptions && xm && flags.supportsSubscriptionBalancePurchase === true,
      supportedSubscriptionProviders,
    }
  }
  function requireBilling() {
    if (!client.capabilities.supportsBilling) rejectBilling('UNSUPPORTED')
  }
  async function paymentInfo(lease: BillingLease) {
    // 与经典版相同，状态文件缺失不等于暂停全部付款渠道。
    const info = await client.getTopupInfo()
    check(lease)
    let hidden: readonly string[] = []
    try { hidden = await options.hiddenPaymentMethods?.() ?? [] } catch { /* 沿用服务端列表 */ }
    check(lease)
    const visible = withoutHiddenPaymentMethods(info, hidden)
    return { ...visible, paymentMethods: visible.paymentMethods.filter(method =>
      (lease.siteId === 'xm' || method.provider === 'epay') && methodEnabled(info, method.provider)) }
  }
  function readPlans(lease: BillingLease) {
    const read = () => client.listSubscriptionPlans()
    return lease.siteId === 'api' ? withSub2ApiBillingCheck(lease.userId, { kind: 'plans' }, read) : read()
  }

  async function visiblePlans(lease: BillingLease) {
    const cap = capabilities(lease.siteId)
    if (!cap.supportsSubscriptions) rejectBilling('UNSUPPORTED')
    const raw = await readPlans(lease)
    check(lease)
    return toUiSubscriptionPlans(lease.siteId, raw).map(plan => ({
      ...plan,
      allowBalancePay: cap.supportsSubscriptionBalancePurchase && plan.allowBalancePay,
      supportedProviders: plan.supportedProviders.filter(p => cap.supportedSubscriptionProviders.includes(p)),
    }))
  }

  // 后端按编号决定实扣价，不能用下单前的重读偷偷替换用户看到的内容。
  type UiPlans = Awaited<ReturnType<typeof visiblePlans>>
  type CatalogRead = { readonly lease: BillingLease; readonly promise: Promise<UiPlans> }
  let catalogRead: CatalogRead | undefined
  let shown: { lease: BillingLease; plans: Map<number, string> } | undefined
  async function showPlans(lease: BillingLease): Promise<UiPlans> {
    const start = (async () => {
      const plans = await visiblePlans(lease)
      check(lease)
      return plans
    })()
    const entry: CatalogRead = { lease, promise: start }
    catalogRead = entry
    void start.catch(() => {})

    while (true) {
      const activeEntry: CatalogRead | undefined = catalogRead
      if (!activeEntry || activeEntry.lease.sessionRevision !== lease.sessionRevision) {
        rejectBilling('ACCOUNT_SWITCHED')
      }
      try {
        const plans: UiPlans = await activeEntry.promise
        check(lease)
        if (catalogRead !== activeEntry) continue
        const entries = new Map(plans.map(plan => [plan.id, JSON.stringify(plan)]))
        if (entries.size !== plans.length) {
          shown = undefined
          rejectChangedPlan()
        }
        if (activeEntry === entry) {
          shown = { lease, plans: entries }
        }
        return plans.map(plan => ({ ...plan, supportedProviders: [...plan.supportedProviders] }))
      } catch (cause) {
        check(lease)
        if (catalogRead !== activeEntry) continue
        throw cause
      }
    }
  }
  function checkPlan(seen: typeof shown, plan: Awaited<ReturnType<typeof visiblePlans>>[number]) {
    if (!seen || !scope.active(seen.lease) || seen !== shown || seen.plans.get(plan.id) !== JSON.stringify(plan)) {
      rejectChangedPlan()
    }
  }

  const balances = createBillingBalance(scope, () => client.getBalance(), options)
  let subscriptionRead: object | undefined
  let lastSubscription: string | undefined
  async function readSubscription(lease: BillingLease) {
    if (!client.capabilities.supportsSubscriptions) rejectBilling('UNSUPPORTED')
    const request = subscriptionRead = {}
    const readSelf = () => client.getSubscriptionSelf()
    const [self, plans] = await Promise.all([
      lease.siteId === 'xm' ? withRawNewApiSubscriptionQuotas(readSelf) : readSelf(),
      readPlans(lease),
    ])
    check(lease)
    const data = toUiSubscriptionSelf(lease.siteId, self, plans)
    if (subscriptionRead === request) {
      try { options.onSubscriptionRead?.(self) } catch { /* 托盘更新不影响客户查看套餐。 */ }
    }
    const signature = JSON.stringify(data)
    if (subscriptionRead === request && signature !== lastSubscription) {
      lastSubscription = signature
      scope.emit(lease, { type: 'subscription-changed', sessionRevision: lease.sessionRevision, subscription: data })
    }
    return data
  }
  async function refresh(lease: BillingLease, balance: boolean, subscription: boolean) {
    // 已完成的购买、兑换或转入不可因刷新失败被当成失败重试。
    check(lease)
    await Promise.allSettled([balance && balances.read(lease, true), subscription && readSubscription(lease)])
    check(lease)
  }

  const payments = options.payments && createBillingPayments({
    ...options.payments, scope,
    cancelWindow(lease, tradeNo) {
      const ticket = pending
      if (!ticket || ticket.closed || ticket.tradeNo !== tradeNo || ticket.owner !== windowOwner
        || !scope.active(lease) || !scope.active(ticket.lease)) return
      // 撤回的是这次开窗。先作废票据，避免销毁窗口的同步回调把原报价改成「已经打开过」。
      pending = null
      windowOwner = null
      paymentWindow.close()
    },
    hasPendingQrCheck: tradeNo => pending?.tradeNo === tradeNo && paymentWindow.hasPendingQrCheck?.() === true,
    hasBalancePurchase: async (_lease, { planId, latestSubscriptionId }) => {
      // 不知道买之前有哪些，就分不出哪条是这次买的，不猜。
      if (latestSubscriptionId === undefined) return false
      const { allSubscriptions } = await client.getSubscriptionSelf()
      return allSubscriptions.some(item => item.planId === planId && item.id > latestSubscriptionId)
    },
    onPaid: lease => { if (scope.active(lease)) void run(() => refresh(lease, true, true), true) },
  })

  let writing: object | null = null
  type PaymentTicket = { lease: BillingLease; tradeNo: string | null; closed: boolean; owner: object }
  let pending: PaymentTicket | null = null
  let windowOwner: object | null = null
  function mutate<T>(work: (lease: BillingLease) => Promise<T>, checkout = false) {
    return run(async lease => {
      // 码已到期也可能已付款。不能让新订单顶掉这次还在途的查单。
      if (writing || (checkout && ((pending && !pending.closed) || paymentWindow.isOpen() || paymentWindow.hasPendingQrCheck?.()))) {
        rejectBilling('BACKEND_GUARD_BLOCKED')
      }
      const token = writing = {}
      try { return await work(lease) } finally { if (writing === token) writing = null }
    })
  }
  async function present<T>(lease: BillingLease, tradeNo: string | null, open: () => Promise<T>) {
    check(lease)
    const owner = windowOwner = {}
    const ticket: PaymentTicket = pending = { lease, tradeNo, closed: false, owner }
    let result: T
    try {
      result = await open()
    } catch {
      if (pending === ticket && !ticket.closed) pending = null
      if (windowOwner === owner) windowOwner = null
      check(lease)
      return rejectBilling('PAYMENT_WINDOW_REJECTED')
    }
    if (!scope.active(lease)) {
      if (pending === ticket && !ticket.closed) pending = null
      if (windowOwner === owner) {
        windowOwner = null
        try { paymentWindow.close() } catch { /* 失效会话关窗失败不掩盖账号变化错误 */ }
      }
      rejectBilling('ACCOUNT_SWITCHED')
    }
    return result
  }
  /** 先记下这一单再开窗口；回到同一单时用的还是这份结账信息，不会再向站点下单。 */
  async function openOrder<T>(lease: BillingLease, attempt: PaymentAttempt | undefined, checkout: { tradeNo: string | null; expiresAt?: string | null },
    draft: PaymentDraft, quoted: PaymentDraft['payable'], open: () => Promise<T>) {
    const tradeNo = typeof checkout.tradeNo === 'string' ? checkout.tradeNo : null
    if (!payments || !attempt) return presentTracked(lease, tradeNo, open)
    if (!tradeNo) {
      attempt.check()
      if (quoted && (quoted.amount !== draft.payable?.amount || quoted.currency !== draft.payable.currency)) rejectUnconfirmedPrice(false)
      return presentTracked(lease, tradeNo, open)
    }
    const activate = await payments.prepare(lease, tradeNo, checkout.expiresAt ?? null, draft, async current => {
      if (writing) rejectBilling('BACKEND_GUARD_BLOCKED')
      const token = writing = {}
      // 只有真正尝试开窗后才可能记为「未确认」，被别的写操作拦下时保留原状态。
      try { await presentTracked(current, tradeNo, open) } finally { if (writing === token) writing = null }
    })
    const pendingConfirmation = activate(attempt, quoted)
    if (pendingConfirmation) return pendingConfirmation
    return presentTracked(lease, tradeNo, open)
  }
  async function presentTracked<T>(lease: BillingLease, tradeNo: string | null, open: () => Promise<T>) {
    try { return await present(lease, tradeNo, open) } catch (error) {
      if (tradeNo && scope.active(lease)) payments?.openFailed(lease, tradeNo)
      throw error
    }
  }
  function onPaymentTerminal(event: PaymentWindowTerminalEvent) {
    const ticket = pending
    if (!ticket || ticket.tradeNo !== event.tradeNo || !scope.active(ticket.lease)) return
    const { lease } = ticket
    const { status, tradeNo } = event
    if (status === 'closed' && ticket.closed) return
    if (windowOwner === ticket.owner) windowOwner = null
    const confirming = status === 'closed' && !!tradeNo && event.confirming === true
    if (confirming) ticket.closed = true
    else pending = null
    payments?.onTerminal(lease, event)
    scope.emit(lease, {
      type: 'payment-window-terminal', sessionRevision: lease.sessionRevision,
      event: { status, tradeNo, ...(confirming ? { confirming: true } : {}) },
    })
    if (status === 'success' && scope.active(lease)) void run(() => refresh(lease, true, true), true)
  }
  function closePaymentWindow() {
    return run(async () => {
      // 用户主动关窗仍可在后台确认已付款订单。换号的静默关闭由主程序负责。
      const ticket = pending
      if (ticket && !ticket.closed && scope.active(ticket.lease)) {
        if (windowOwner === ticket.owner) windowOwner = null
        paymentWindow.close()
        // 无查询器的窗口在主动关闭时不回调。仅对仍然属于这张票的窗口补一次关闭。
        if (pending === ticket && !ticket.closed && !paymentWindow.isOpen()) {
          onPaymentTerminal({ status: 'closed', tradeNo: ticket.tradeNo })
        }
      }
      return { closed: true as const }
    })
  }
  // 充值页把最后一次报价、查看规则和下单串行。只留本次登录最近的一份，不把预取的其他档位当成确认。
  let shownTopup: { lease: BillingLease; info: ReturnType<typeof topupInfo> } | undefined
  let shownPrice: { lease: BillingLease; amount: number; payableAmount: number } | undefined
  const topup = {
    getTopupInfo: () => run(async lease => {
      requireBilling()
      const info = topupInfo(await paymentInfo(lease))
      check(lease)
      shownTopup = { lease, info }
      return info
    }, true),
    quoteTopupAmount: (input: unknown) => run(async lease => {
      requireBilling()
      const amount = parseBilling(() => parseAccountTopupAmountInput(fields(input, ['amount'])))
      const quote = await client.quoteTopupAmount(amount)
      check(lease)
      shownPrice = { lease, amount: quote.amount, payableAmount: quote.payableAmount }
      return { amount: quote.amount, payableAmount: quote.payableAmount }
    }, true),
    createTopupPayment: (input: unknown) => mutate(async lease => {
      requireBilling()
      const parsed = parseBilling(() => parseAccountTopupPaymentInput(input))
      const offer = shownTopup
      // 报价接口算的是易支付的价。Stripe 收多少、什么币种只有它的付款页说得准，不拿这个数去比。
      const byStripe = lease.siteId === 'xm' && parsed.paymentMethod === 'stripe'
      const price = byStripe ? undefined : shownPrice
      const attempt = await payments?.assertCanStart(lease)
      check(lease)
      if (price && (!scope.active(price.lease) || price.amount !== parsed.amount)) rejectChangedTopup()
      // 星芒站有单独的报价接口。历史站的报价和规则来自同一个接口，不能分两次取。
      if (price && lease.siteId === 'xm') {
        const latest = await client.quoteTopupAmount({ amount: parsed.amount })
        check(lease)
        if (latest.amount !== parsed.amount || latest.payableAmount !== price.payableAmount) rejectChangedTopup()
      }
      const info = await paymentInfo(lease)
      // 充值只走易支付和 Stripe。其余渠道供支持它们的订阅套餐使用。
      const provider = byStripe ? 'stripe' : 'epay'
      const method = info.paymentMethods.find(m => m.provider === provider && m.type === parsed.paymentMethod)
      if (!method) return rejectBilling('PAYMENT_METHOD_UNAVAILABLE')
      if (parsed.amount < Math.max(info.minTopup, method.minTopup)) rejectBilling('INVALID_INPUT')
      const previousMethod = offer?.info.paymentMethods.find(m => m.provider === provider && m.type === parsed.paymentMethod)
      if (offer && (!scope.active(offer.lease) || !previousMethod || previousMethod.currency !== method.currency
        // 用两次站点原名核对。界面上的固定名称和重名序号都不能证明渠道没变。
        || previousMethod.displayName !== method.name
        || offer.info.discounts[parsed.amount] !== info.discounts[parsed.amount]
        || offer.info.creditMultiplier !== info.creditMultiplier
        || (parsed.amount >= (offer.info.creditUnknownFrom ?? Infinity)) !== (parsed.amount >= (info.creditUnknownFrom ?? Infinity)))) {
        rejectChangedTopup()
      }
      if (lease.siteId === 'api' && price && (info.rechargeFeeRate === undefined
        || sub2ApiPayable(parsed.amount, info.rechargeFeeRate) !== price.payableAmount)) rejectChangedTopup()

      const beforeOrder = () => {
        check(lease)
        if ((!byStripe && price !== shownPrice) || offer !== shownTopup) rejectChangedTopup()
        attempt?.check()
      }
      beforeOrder()
      // 主进程跟单开启时，客户端若先等了登录续期，也必须在真正发送前再看一次。
      const checkout = attempt
        ? await client.createTopupPayment(parsed, beforeOrder)
        : await client.createTopupPayment(parsed)
      check(lease)
      // 没有单号就查不了到没到账，关窗以后客户可能再付一次，所以宁可不打开。
      if (byStripe && !checkout.tradeNo) rejectUnidentifiedOrder()
      // 只比较客户实际看到的应付金额。历史站没有给出明确币种或只有试算时，不猜人民币。
      const priced = lease.siteId === 'xm' || (method.currency === 'CNY' && info.creditMultiplier !== undefined
        && parsed.amount < (info.creditUnknownFrom ?? Infinity))
      const quoted = price && priced ? { amount: price.payableAmount, currency: 'CNY' } : null
      // 扫码页和付款弹窗说的到账、赠送是同一份。Stripe 的金额以它的付款页为准，这里都不写。
      const receipt = byStripe ? {} : resolveTopupReceipt(parsed.amount, method.type, info)
      return openOrder(lease, attempt, checkout, {
        kind: 'topup', methodType: method.type, methodName: method.name,
        payable: checkoutPayable(checkout),
        topupAmount: parsed.amount,
        creditedUsd: byStripe || parsed.amount >= (info.creditUnknownFrom ?? Infinity) ? null : info.creditMultiplier === undefined ? parsed.amount : Math.round(parsed.amount * info.creditMultiplier * 100) / 100,
        ...(receipt.bonusUsd !== undefined && { bonusUsd: receipt.bonusUsd }),
        planId: null, planTitle: null,
      }, quoted, () => openTopupCheckout(checkout, paymentWindow, options.parent?.(), receipt))
    }, true),
    closePaymentWindow,
    listTopupOrders: (query?: unknown) => run(async lease => {
      requireBilling()
      const input = parseBilling(() => parseAccountTopupOrdersQuery(
        query === undefined ? undefined : fields(query, ['page', 'pageSize', 'keyword']),
      ))
      const { page, pageSize, total, orders } = await client.listTopupOrders(input)
      return { page, pageSize, total, orders: orders.map(order => ({
        id: order.id, amount: order.amount,
        paidAmount: lease.siteId === 'api' && !order.paidCurrency ? 0 : order.money,
        ...(lease.siteId === 'api' ? { paidCurrency: order.paidCurrency ?? null } : {}),
        tradeNo: order.tradeNo, paymentMethod: order.paymentMethod, paymentProvider: order.paymentProvider,
        createdAt: order.createdAt, completedAt: order.completedAt,
        // 钱收到了还没到账的，不能写成待支付或支付失败，客户会再付一次。
        status: order.settlement ? 'unknown' as const : order.refund ?? order.status,
        ...(order.kind ? { kind: order.kind } : {}),
      })) }
    }, true),
    redeemTopupCode: (input: unknown) => mutate(async lease => {
      requireBilling()
      const code = parseBilling(() => requiredString(fields(input, ['code']).code, '兑换码', 256))
      const info = await client.getTopupInfo()
      check(lease)
      if (!info.redemptionEnabled) rejectBilling('UNSUPPORTED')
      const result = await client.redeemTopupCode(code)
      await refresh(lease, true, result.type === 'subscription')
      scope.emit(lease, { type: 'usage-changed', sessionRevision: lease.sessionRevision, scope: 'redemption' })
      return { quotaAdded: result.quotaAdded, ...(result.type ? { type: result.type } : {}) }
    }),
    transferAffiliateQuota: (input: unknown) => mutate(async lease => {
      requireBilling()
      const parsed = parseBilling(() => parseAccountAffiliateTransferInput(fields(input, ['quota']), lease.siteId === 'api'))
      // 历史账号的客户端在同一会话读取并核对全额；这里不能先取整。
      const transfer = () => client.transferAffiliateQuota(parsed)
      if (lease.siteId === 'api') await withSub2ApiBillingCheck(lease.userId, { kind: 'transfer', quota: parsed.quota }, transfer)
      else await transfer()
      await refresh(lease, true, false)
      return { transferred: true as const }
    }),
    openInvoicePortal: () => run(async lease => {
      if (!options.invoicePortalWindow) return rejectBilling('INVOICE_PORTAL_UNAVAILABLE')
      try {
        await options.invoicePortalWindow.open({ siteId: lease.siteId === 'xm' ? 'solov' : 'solov-api', userId: lease.userId })
        return { opened: true as const }
      } catch { return rejectBilling('INVOICE_PORTAL_UNAVAILABLE') }
    }),
  }

  const subscription = {
    listPlans: () => run(showPlans, true),
    getSelf: () => run(readSubscription, true),
    updateBillingPreference: (input: unknown) => mutate(async lease => {
      if (!capabilities(lease.siteId).supportsSubscriptionPreference) rejectBilling('UNSUPPORTED')
      const preference = parseBilling(() => parseAccountBillingPreference(fields(input, ['preference']).preference))
      const billingPreference = await client.updateSubscriptionPreference(preference)
      await refresh(lease, false, true)
      return { billingPreference }
    }),
    createSubscriptionPayment: (input: unknown) => mutate(async lease => {
      const parsed = parseBilling(() => parseAccountSubscriptionPaymentInput(input))
      const cap = capabilities(lease.siteId)
      if (!cap.supportsSubscriptionOnlinePayment) rejectBilling('UNSUPPORTED')
      const seen = shown
      const attempt = await payments?.assertCanStart(lease)
      const plan = (await visiblePlans(lease)).find(p => p.id === parsed.planId)
      check(lease)
      if (!plan) return rejectBilling('PLAN_NOT_FOUND')
      if (!plan.supportedProviders.includes(parsed.provider)) rejectBilling('PAYMENT_METHOD_UNAVAILABLE')
      const info = await paymentInfo(lease)
      const method = info.paymentMethods.find(item => item.provider === parsed.provider &&
        (parsed.provider !== 'epay' || item.type === subscriptionPaymentType(parsed)))
      if (!method) return rejectBilling('PAYMENT_METHOD_UNAVAILABLE')
      const beforeOrder = () => {
        check(lease)
        checkPlan(seen, plan)
        attempt?.check()
      }
      beforeOrder()
      const checkout = attempt
        ? await client.createSubscriptionPayment(parsed, beforeOrder)
        : await client.createSubscriptionPayment(parsed)
      check(lease)
      return openOrder(lease, attempt, checkout, {
        kind: 'subscription', methodType: method.type, methodName: method.name,
        payable: checkoutPayable(checkout),
        topupAmount: null, creditedUsd: null, planId: plan.id, planTitle: plan.title || null,
      }, { amount: plan.priceAmount, currency: plan.currency.toUpperCase() }, () => openSubscriptionCheckout(checkout, paymentWindow, options.parent?.(), { method: resolvePaymentQrMethod(method.type) }))
    }, true),
    purchaseWithBalance: (input: unknown) => mutate(async lease => {
      if (!capabilities(lease.siteId).supportsSubscriptionBalancePurchase) rejectBilling('UNSUPPORTED')
      const id = parseBilling(() => parsePositiveSafeInteger(fields(input, ['planId']).planId, '订阅方案'))
      const seen = shown
      const attempt = await payments?.assertCanStart(lease)
      const plan = (await visiblePlans(lease)).find(p => p.id === id)
      check(lease)
      if (!plan) return rejectBilling('PLAN_NOT_FOUND')
      if (!plan.allowBalancePay) rejectBilling('UNSUPPORTED')
      checkPlan(seen, plan)
      if (plan.currency.toUpperCase() === 'USD') {
        const balance = await client.getBalance()
        check(lease)
        if (balance.quotaPerUnit > 0 && balance.quota / balance.quotaPerUnit < plan.priceAmount) {
          rejectBilling('INSUFFICIENT_BALANCE')
        }
      }
      checkPlan(seen, plan)
      // 只有发送前被本地拦下，才知道一定没有扣款。发出去以后换人仍然要保留待核对记录。
      let refusedBeforeSend = false
      const beforeOrder = () => {
        try {
          check(lease)
          checkPlan(seen, plan)
          attempt?.check()
        } catch (error) {
          refusedBeforeSend = true
          throw error
        }
      }
      const purchase = async () => {
        beforeOrder()
        const result = attempt
          ? await client.purchaseSubscriptionWithBalance(id, beforeOrder)
          : await client.purchaseSubscriptionWithBalance(id)
        if (!result.purchased) rejectBilling('SERVER_ERROR')
      }
      if (payments) {
        const latestSubscriptionId = await client.getSubscriptionSelf()
          .then(({ allSubscriptions }) => Math.max(0, ...allSubscriptions.map(item => item.id)), () => undefined)
        beforeOrder()
        await payments.spendBalance(lease, {
          ...(latestSubscriptionId === undefined ? {} : { latestSubscriptionId }),
          kind: 'subscription', payable: { amount: plan.priceAmount, currency: plan.currency },
          topupAmount: null, creditedUsd: null, planId: plan.id, planTitle: plan.title || null,
        }, purchase, error => refusedBeforeSend || isPurchaseRefused(error))
      } else await purchase()
      await refresh(lease, true, true)
      return { purchased: true as const }
    }, true),
    closePaymentWindow,
  }

  function clear() {
    shownTopup = undefined
    shownPrice = undefined
    catalogRead = undefined
    shown = undefined
    writing = pending = null
    subscriptionRead = undefined
    lastSubscription = undefined
  }
  // 续期也会通知宿主，只有站点、本人或登录代次变化才清空已确认的操作。
  const stamp = () => JSON.stringify([scope.site(), scope.current()?.userId, scope.revision()])
  let account = stamp()
  function onSessionChanged() {
    const next = stamp()
    if (next !== account) {
      account = next
      clear()
      balances.reset()
      scope.reset()
      payments?.onSessionChanged()
    }
    balances.bind()
  }
  // 主程序在 paymentWindow.suspend / resume 之前调用。切号未成功时，原窗口已经关闭，
  // 控制器会按相同站点和用户重建查询器。只接回这笔订单，不接回其他旧会话操作。
  let suspended: PaymentTicket | null = null
  function suspendPayment() {
    balances.suspend()
    suspended = pending && (pending.closed || paymentWindow.isOpen()) ? pending : null
    pending = null
  }
  function resumePayment() {
    onSessionChanged()
    const held = suspended
    suspended = null
    const lease = scope.current()
    if (!pending && held && lease && held.lease.siteId === lease.siteId && held.lease.userId === lease.userId) {
      pending = { ...held, lease }
    }
    balances.resume()
  }

  return {
    service: {
      getCapabilities: async () => {
        try {
          return { ok: true as const, data: capabilities(scope.site()) }
        } catch (cause) {
          return toBillingFailure(cause, true)
        }
      },
      getBalance: () => run(balances.read, true),
      topup, subscription, subscribe: scope.subscribe,
    },
    /** 没开付款跟踪时是 null。 */
    paymentService: payments?.service ?? null,
    onPaymentTerminal, onSessionChanged, suspendPayment, resumePayment,
    startBalanceRefresh: balances.startBalanceRefresh,
    setForeground: balances.setForeground,
    onOnline() { balances.onOnline(); payments?.onOnline() },
    onAccountUsageChanged: balances.onAccountUsageChanged,
    dispose() { suspended = null; balances.dispose(); payments?.dispose(); clear(); scope.dispose() },
  }
}
