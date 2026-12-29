import type { InvoiceOrder, InvoiceOverview } from '../../../../core/invoice-contract'
import type { PaymentSnapshot } from '../../../../core/payment-contract'
import type { BillingCapabilities, SubscriptionPlan, SubscriptionRecord, TopupInfo, TopupOrder, TopupPaymentMethod } from '../../../../core/index'
import { refundStatuses, type OrderKind, type OrderPaymentMethod, type OrderRecord, type OrderStatus } from '../../../pages/settings/orders/orders-view'
import type { PaymentRecord } from '../../../pages/settings/purchase/payment-view'
import { toLocalDay, toLocalTime, type Day } from '../../../pages/settings/records/calendar'
import { formatMoney, type Currency } from '../../../pages/settings/records/money'
import type { TopupMethod, TopupQuote } from '../../../pages/settings/recharge/recharge-view'
import { balancePaymentId, type PlanOption, type PlanPaymentMethod } from '../../../pages/settings/subscription/SubscriptionPage'
import { describeEndDay, describePlanPeriod, quotaPeriodNames, type CurrentSubscription, type PlanQuota } from '../../../pages/settings/subscription/subscription-view'

/** 余额、用量、套餐额度，两种账号都按美元记。 */
export const accountCurrency: Currency = 'USD'
const quotaPerUsd = 500_000

const methodMarks: Readonly<Record<string, OrderPaymentMethod>> = { alipay: 'alipay', wxpay: 'wechat', wechat: 'wechat', wechatpay: 'wechat', balance: 'balance' }
const methodLabels: Readonly<Record<string, string>> = { alipay: '支付宝', wxpay: '微信支付', wechat: '微信支付', wechatpay: '微信支付', qqpay: 'QQ 钱包' }
const stripeLabel = '国际支付'
const otherLabel = '其他付款方式'
/** 仅星芒账号的这几种渠道确定收人民币。历史账号要看每一单。 */
const yuanChannels: ReadonlySet<string> = new Set(['epay', 'alipay', 'wxpay', 'wechat', 'wechatpay', 'qqpay'])

function normalizeMethod(type: string): string {
  return type.trim().toLowerCase().replace(/[\s_-]/g, '')
}

export function resolveMethodMark(type: string): OrderPaymentMethod {
  return methodMarks[normalizeMethod(type)] ?? 'other'
}

type AccountSite = BillingCapabilities['siteId'] | null

/** 两个名字在客户眼里是不是同一个：空格、不可见字符、全角半角都不算差别。 */
function foldVisibleName(name: string): string {
  return name.normalize('NFKC').replace(/[\s\p{Cc}\p{Default_Ignorable_Code_Point}\u2800]/gu, '')
}

/**
 * 后台没填名字时回来的是渠道代码，认得的换成中文名；自己填了名字的照用。
 * 星芒账号下单只认代码正好是 stripe 的才走 Stripe，「国际支付」也就只给它：名字填成什么都叫这个，别的渠道不许占用。
 */
export function resolveMethodLabel(type: string, displayName: string, siteId: AccountSite): string {
  if (siteId !== 'api' && type === 'stripe') return stripeLabel
  const name = displayName.trim() || type.trim()
  const label = methodLabels[normalizeMethod(name)] ?? name
  if (siteId === 'api') return label
  const visible = foldVisibleName(label)
  return visible === '' || visible === stripeLabel ? otherLabel : methodLabels[normalizeMethod(visible)] ?? label
}

interface NamedMethod {
  readonly method: TopupPaymentMethod
  /** 没加序号的名字。 */
  readonly name: string
  readonly label: string
}

/**
 * 星芒账号里名字看起来一样的，按站点给的先后加序号，一条都不藏，也不替客户挑。
 * 代码也一样的是同一条渠道，下单只会找到前面那个，所以只列一次。
 */
function nameMethods(methods: readonly TopupPaymentMethod[], siteId: AccountSite): NamedMethod[] {
  const named = methods.map((method) => ({ method, name: resolveMethodLabel(method.type, method.displayName, siteId) }))
  if (siteId === 'api') return named.map((item) => ({ ...item, label: item.name }))
  const unique = named.filter(({ method }, index) => named.findIndex((other) => planMethodId(other.method) === planMethodId(method)) === index)
  const names = unique.map(({ name }) => foldVisibleName(name))
  // 加完序号不能又撞上别人本来的名字，例如后台自己填的「支付宝 2」。
  const taken = new Set(names)
  return unique.map((item, index) => {
    const same = names.filter((name) => name === names[index]).length
    if (same === 1) return { ...item, label: item.name }
    let number = 1
    while (taken.has(`${names[index]}${number}`)) number += 1
    taken.add(`${names[index]}${number}`)
    return { ...item, label: `${item.name} ${number}` }
  })
}

/** 只能从下单时的名单认序号。原名对不上、认不准是哪一条时，只写回执上的名字。 */
function resolvePaymentLabel({ methodType, methodName }: Pick<PaymentSnapshot, 'methodType' | 'methodName'>, methods: readonly TopupPaymentMethod[], siteId: AccountSite): string {
  const matches = nameMethods(methods, siteId).filter(({ method }) => method.type === methodType && method.displayName === methodName)
  return matches.length === 1 ? matches[0].label : resolveMethodLabel(methodType, methodName, siteId)
}

export function toCurrency(code: string): Currency | null {
  const currency = code.trim().toUpperCase()
  return currency === 'CNY' || currency === 'USD' ? currency : null
}

/** 余额充值走能先算出实付的那一类渠道，星芒账号另有一种到付款页才定价的，排在最后。别的渠道只给支持它们的套餐用。 */
export function toTopupMethods(info: TopupInfo, siteId: AccountSite): TopupMethod[] {
  const named = nameMethods(info.paymentMethods, siteId)
  const quoted = named.filter(({ method }) => method.provider === 'epay')
  const onPage = siteId === 'xm' ? named.filter(({ method: { provider, type } }) => provider === 'stripe' && type === 'stripe') : []
  return [...quoted, ...onPage].map(({ method: { type, minTopup, provider }, label }) => ({
    id: type, label, mark: resolveMethodMark(type), minimum: minTopup,
    ...(provider === 'stripe' && { pricedOnPage: true }),
  }))
}

/** 到付款页才定价的方式，档位和右边的小票都不写实付、到账。 */
export const pagePricedQuote: TopupQuote = { status: 'ready', payable: 0, credited: null, payableUnknown: true }

/** 带倍数的账号，档位是实付的人民币；其余账号，档位就是到账的美元。 */
export function resolveTopupCurrency(info: Pick<TopupInfo, 'creditMultiplier'>): Currency {
  return info.creditMultiplier === undefined ? accountCurrency : 'CNY'
}

/** 算不准的给 null，不拿估的数当承诺。 */
export function resolveCreditedUsd(amount: number, { creditMultiplier, creditUnknownFrom }: Pick<TopupInfo, 'creditMultiplier' | 'creditUnknownFrom'>): number | null {
  if (!Number.isSafeInteger(amount) || amount <= 0) return null
  if (creditUnknownFrom !== undefined && amount >= creditUnknownFrom) return null
  if (creditMultiplier === undefined) return amount
  const cents = Math.round(amount * creditMultiplier * 100)
  return Number.isSafeInteger(cents) && cents > 0 ? cents / 100 : null
}

type TopupOffer = Pick<TopupInfo, 'discounts' | 'creditMultiplier' | 'creditUnknownFrom'>

/** 同经典界面的 topupGift、buildTopupBonus。折扣是按到账打折，赠送比例的分母是打折后的数。 */
function resolveTopupBonus(amount: number, { discounts, creditMultiplier }: TopupOffer): number | null {
  const ratio = discounts[String(amount)]
  if (creditMultiplier === undefined && (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1)) return null
  const extra = creditMultiplier === undefined ? 1 - ratio : creditMultiplier - 1
  const percent = Math.round((creditMultiplier === undefined ? extra / ratio : extra) * 100)
  const bonus = Math.round(amount * extra * 100) / 100
  return percent > 0 && bonus > 0 ? bonus : null
}

export function toTopupQuote(amount: number, offer: TopupOffer, price?: number | 'failed', siteId?: BillingCapabilities['siteId'] | null): TopupQuote {
  const credited = siteId === 'api' && offer.creditMultiplier === undefined ? null : resolveCreditedUsd(amount, offer)
  const bonus = credited === null ? null : resolveTopupBonus(amount, offer)
  // 星芒站的报价就是实付。历史站只有按手续费试算的数，阶梯优惠和其他币种并没有算进去。
  const details = siteId === 'api' && credited === null ? { credited, bonus, payableUnknown: true } : { credited, bonus }
  return typeof price === 'number'
    ? { status: 'ready', payable: price, ...details }
    : { status: price ?? 'loading', ...details }
}

const paymentPurposeFallback = '订阅'

function describePurchasedQuota(plan: PlanOption | null): { quotaLabel: string; quota: string } {
  if (!plan || plan.quota.amount === null) return { quotaLabel: '', quota: '已生效' }
  const { amount, resetPeriod } = plan.quota
  return { quotaLabel: quotaPeriodNames[resetPeriod], quota: amount === 'unlimited' ? '不限' : formatMoney(amount, accountCurrency, Number.isInteger(amount) ? 0 : 2) }
}

export interface PaymentContext {
  /** 付款方式的名字跟着账号走，还没读到是 null。 */
  readonly siteId: AccountSite
  /** 客户提交这笔订单时看到的名单，没有记录就传空数组，不能拿今天的顺序补号。 */
  readonly methods: readonly TopupPaymentMethod[]
  /** 到账以后重新读到的余额，没读到是 null。 */
  readonly newBalance: number | null
  readonly plan: PlanOption | null
  readonly today: Day
}

function resolvePaidCurrency(amount: number, currency: string | null | undefined): Currency | null {
  return Number.isFinite(amount) && amount > 0 ? toCurrency(currency ?? '') : null
}

export function toPaymentRecord(payment: PaymentSnapshot, { siteId, methods, newBalance, plan, today }: PaymentContext): PaymentRecord {
  const currency = payment.payable && resolvePaidCurrency(payment.payable.amount, payment.payable.currency)
  const quoted = payment.confirmation?.quoted
  return {
    stage: payment.stage,
    method: resolveMethodMark(payment.methodType),
    methodLabel: resolvePaymentLabel(payment, methods, siteId),
    // 不认得的货币不写数，写成 ¥ 会看错。
    payable: payment.payable && currency ? payment.payable.amount : null,
    payableCurrency: currency,
    ...(payment.confirmation && {
      confirmation: { quoted: quoted ? { amount: quoted.amount, currency: resolvePaidCurrency(quoted.amount, quoted.currency) } : null },
    }),
    // 用余额买的没有订单号，手上那个只是主进程用来认的。
    tradeNo: payment.methodType === 'balance' ? null : payment.tradeNo,
    purpose: payment.kind === 'topup'
      ? { kind: 'topup', credited: payment.creditedUsd, ...(payment.bonusUsd !== undefined && { bonus: payment.bonusUsd }), currency: accountCurrency, newBalance }
      : {
          kind: 'subscription',
          planTitle: payment.planTitle ?? plan?.title ?? paymentPurposeFallback,
          ...describePurchasedQuota(plan),
          endsLabel: plan?.validUntil ? `${describeEndDay(plan.validUntil, today)}到期` : null,
        },
  }
}

const orderStatusNames: Readonly<Record<TopupOrder['status'], OrderStatus>> = { pending: 'pending', success: 'paid', failed: 'failed', expired: 'expired', unknown: 'unknown', refunding: 'refunding', 'partially-refunded': 'partially-refunded', refunded: 'refunded' }

/** 接口说了是哪种就照它的。没说的只有一种账号能靠单号开头认，另一种的单号是另一套，不按这个认。 */
const subscriptionTradeNoPrefixes = ['SUBUSR', 'sub_ref_', 'WAFFO_PANCAKE_SUB-']

function resolveOrderKind(order: TopupOrder, siteId: BillingCapabilities['siteId']): OrderKind {
  if (order.kind) return order.kind === 'subscription' ? 'subscription' : 'topup'
  return siteId === 'xm' && subscriptionTradeNoPrefixes.some((prefix) => order.tradeNo.startsWith(prefix)) ? 'subscription' : 'topup'
}

/** 先比订单号，没有再比编号；都没有就对不上，当作不能开。 */
export function findInvoiceOrder(order: Pick<TopupOrder, 'id' | 'tradeNo'>, invoiceOrders: readonly InvoiceOrder[]): InvoiceOrder | undefined {
  return invoiceOrders.find(({ tradeNo }) => tradeNo !== null && tradeNo === order.tradeNo)
    ?? invoiceOrders.find(({ tradeNo, topupOrderId }) => tradeNo === null && topupOrderId === order.id)
}

function isRefund(status: TopupOrder['status']): boolean {
  return refundStatuses.includes(orderStatusNames[status])
}

/** 开票服务不一定跟得上退款。订单已经在退、退过的，它说能开也不给开，「订单」「发票」两页才说得一致。 */
export function withholdRefundedOrders(overview: InvoiceOverview, orders: readonly TopupOrder[]): InvoiceOverview {
  const refunded = new Set(orders.filter(({ status }) => isRefund(status)).map((order) => findInvoiceOrder(order, overview.orders)?.orderRef))
  if (!overview.orders.some(({ orderRef, state }) => state === 'available' && refunded.has(orderRef))) return overview
  return { ...overview, orders: overview.orders.map((order) => (order.state === 'available' && refunded.has(order.orderRef) ? { ...order, state: 'unavailable', amountMinor: 0 } : order)) }
}

function describePaidTime({ createdAt, completedAt, status }: TopupOrder): string | null {
  if ((status !== 'success' && !isRefund(status)) || !completedAt || !Number.isFinite(Date.parse(completedAt))) return null
  const day = toLocalDay(completedAt)
  const time = toLocalTime(completedAt)
  return day === toLocalDay(createdAt) ? time : `${day} ${time}`
}

function resolveOrderPrice(order: TopupOrder, siteId: BillingCapabilities['siteId'], mark: OrderPaymentMethod): Pick<OrderRecord, 'amount' | 'currency'> {
  if (siteId === 'api') {
    const currency = resolvePaidCurrency(order.paidAmount, order.paidCurrency)
    return { amount: currency ? order.paidAmount : null, currency }
  }
  const inYuan = yuanChannels.has(normalizeMethod(order.paymentProvider || order.paymentMethod))
  return {
    amount: order.paidAmount > 0 && (inYuan || mark === 'balance') ? order.paidAmount : null,
    currency: mark === 'balance' ? accountCurrency : 'CNY',
  }
}

export function toOrderRecord(order: TopupOrder, siteId: BillingCapabilities['siteId'], invoiceOrders: readonly InvoiceOrder[], openTradeNo: string | null): OrderRecord {
  const kind = resolveOrderKind(order, siteId)
  const mark = resolveMethodMark(order.paymentMethod)
  const invoiceOrder = findInvoiceOrder(order, invoiceOrders)
  return {
    id: order.tradeNo || String(order.id),
    kind,
    planTitle: invoiceOrder?.planTitle ?? null,
    method: mark,
    ...resolveOrderPrice(order, siteId, mark),
    creditCurrency: accountCurrency,
    status: orderStatusNames[order.status],
    canContinue: order.status === 'pending' && openTradeNo !== null && order.tradeNo === openTradeNo,
    day: toLocalDay(order.createdAt),
    time: toLocalTime(order.createdAt),
    paidTime: describePaidTime(order),
    number: order.tradeNo || String(order.id),
    // 历史账号的到账倍数可能早就改过，不拿现在的去乘。
    creditedAmount: siteId === 'xm' && kind === 'topup' && order.status === 'success' && order.amount > 0 ? order.amount : null,
    monthlyQuota: null,
    invoice: invoiceOrder?.state === 'available' ? isRefund(order.status) ? 'none' : 'available' : invoiceOrder?.state === 'issued' || invoiceOrder?.state === 'held' ? 'issued' : 'none',
  }
}

/** 现在买能用到哪天，跟站点一样按日历往后推。自定义时长按秒算。 */
export function resolvePlanEndDay(plan: Pick<SubscriptionPlan, 'durationUnit' | 'durationValue' | 'customSeconds'>, now: Date): Day | null {
  const { durationUnit, durationValue, customSeconds } = plan
  const end = new Date(now)
  if (durationUnit === 'custom') {
    if (!(customSeconds > 0)) return null
    end.setTime(end.getTime() + customSeconds * 1000)
  } else {
    if (!(durationValue > 0)) return null
    if (durationUnit === 'year') end.setFullYear(end.getFullYear() + durationValue)
    if (durationUnit === 'month') end.setMonth(end.getMonth() + durationValue)
    if (durationUnit === 'day') end.setDate(end.getDate() + durationValue)
    if (durationUnit === 'hour') end.setTime(end.getTime() + durationValue * 3_600_000)
  }
  return Number.isFinite(end.getTime()) ? toLocalDay(end.toISOString()) : null
}

function toPlanAmount(totalAmount: number | null): PlanQuota['amount'] {
  if (totalAmount === null) return null
  return totalAmount === 0 ? 'unlimited' : totalAmount / quotaPerUsd
}

export interface PlanOptionInput {
  readonly plan: SubscriptionPlan
  readonly methods: readonly TopupPaymentMethod[]
  readonly siteId: BillingCapabilities['siteId']
  readonly subscribed: boolean
  readonly now: Date
}

/** 界面上的支付方式编号。站点按“渠道 + 方式”认，两样都写进去。 */
export function planMethodId({ provider, type }: Pick<TopupPaymentMethod, 'provider' | 'type'>): string {
  return `${provider}:${type}`
}

/** 价格用的货币认不出来的套餐不列：标错符号比少列一个更糟。 */
export function toPlanOption({ plan, methods, siteId, subscribed, now }: PlanOptionInput): PlanOption | null {
  const priceCurrency = toCurrency(plan.currency || accountCurrency)
  if (!priceCurrency) return null
  const online: PlanPaymentMethod[] = nameMethods(methods, siteId)
    .filter(({ method: { provider } }) => provider !== 'waffo' && plan.supportedProviders.includes(provider))
    .map(({ method, label }) => ({ id: planMethodId(method), label, mark: resolveMethodMark(method.type) }))
  return {
    id: String(plan.id),
    title: plan.title,
    price: plan.priceAmount,
    priceCurrency,
    periodLabel: describePlanPeriod(plan),
    quota: { resetPeriod: plan.quotaResetPeriod, amount: toPlanAmount(plan.totalAmount) },
    // 星芒账号每买一次都从今天另算一份；历史账号已有订阅时可能接在后面，算不准就不写。
    validUntil: siteId === 'xm' || !subscribed ? resolvePlanEndDay(plan, now) : null,
    purchase: 'buy',
    paymentMethods: [...online, ...(plan.allowBalancePay ? [{ id: balancePaymentId, label: '余额', mark: 'balance' as const }] : [])],
  }
}

interface QuotaUse {
  readonly quota: PlanQuota
  readonly usedAmount: number | null
}

function resolveSubscriptionQuota(record: SubscriptionRecord, plan: SubscriptionPlan | undefined): QuotaUse {
  if (!record.quotaPeriods) {
    return {
      quota: { resetPeriod: plan?.quotaResetPeriod ?? 'never', amount: toPlanAmount(record.amountTotal) },
      usedAmount: record.amountUsed === null ? null : record.amountUsed / quotaPerUsd,
    }
  }
  // 日、周、月几道限制同时管着，写剩得最少的那一道，客户最先碰到的就是它。
  const limited = record.quotaPeriods.flatMap(({ period, limit, limitState, used }) => (limitState === 'limited' && limit !== null ? [{ period, limit, used }] : []))
  const [tightest] = limited.sort((left, right) => (left.limit - (left.used ?? 0)) - (right.limit - (right.used ?? 0)))
  if (tightest) return { quota: { resetPeriod: tightest.period, amount: tightest.limit }, usedAmount: tightest.used }
  const unlimited = record.quotaPeriods.length > 0 && record.quotaPeriods.every(({ limitState }) => limitState === 'unlimited')
  return { quota: { resetPeriod: 'never', amount: unlimited ? 'unlimited' : null }, usedAmount: null }
}

export function toCurrentSubscription(record: SubscriptionRecord, plans: readonly SubscriptionPlan[]): CurrentSubscription | null {
  if (!Number.isFinite(Date.parse(record.endsAt))) return null
  return {
    id: String(record.id),
    planTitle: record.planTitle || record.groupName || paymentPurposeFallback,
    endsOn: toLocalDay(record.endsAt),
    ended: record.status !== 'active',
    // 历史账号的 planId 不是套餐编号，它带着 quotaPeriods，走不到按编号找套餐那一步。
    ...resolveSubscriptionQuota(record, plans.find(({ id }) => id === record.planId)),
  }
}

/** 生效中的都列；一份都没有时，列最近到期的那一份，告诉客户为什么从余额扣了。 */
export function listShownSubscriptions(active: readonly SubscriptionRecord[], all: readonly SubscriptionRecord[]): readonly SubscriptionRecord[] {
  if (active.length > 0) return active
  return all.filter(({ endsAt }) => Number.isFinite(Date.parse(endsAt))).sort((left, right) => Date.parse(right.endsAt) - Date.parse(left.endsAt)).slice(0, 1)
}
