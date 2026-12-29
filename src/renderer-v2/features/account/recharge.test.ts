import { describe, expect, it } from 'vitest'
import type { AccountSubscriptionPlan, AccountSubscriptionSelf, AccountTopupInfo } from '../../../../electron/ipc-contract'
import {
  balancePurchaseLine,
  balancePurchaseShortfallUsd,
  billingPreferenceNote,
  buildTopupPaymentInput,
  followPurchasePlan,
  invoicePortalOpenedText,
  invoicePortalOpenFailed,
  isSubscriptionTradeNo,
  nextTopupBonusIncentive,
  orderPaidText,
  ordersSearchEmpty,
  orderTail,
  orderTitle,
  paymentTerminalBody,
  paymentTerminalPresentation,
  planDurationText,
  planPriceText,
  planSubscription,
  planTermText,
  planUsageText,
  purchaseMethodFor,
  purchasePlanNotice,
  rechargeRunwayText,
  redeemSuccessText,
  shortfallTopupAmount,
  subscriptionResetSuffix,
  topupBonusIncentiveText,
  topupCreditedUsd,
  topupPaymentMethods,
  topupGift,
  topupPrincipalUsd,
} from './recharge'
import { creditedMoney } from './topup-tier'
import { presentOperationFailure } from '../../operation-error'

type Subscription = AccountSubscriptionSelf['allSubscriptions'][number]

function subscription(overrides: Partial<Subscription> = {}): Subscription {
  return {
    id: 1,
    planId: 7,
    status: 'active',
    source: 'order',
    amountTotal: 1000,
    amountUsed: 320,
    startedAt: '2026-10-14T00:00:00Z',
    endsAt: '2026-11-13T12:00:00',
    nextResetAt: null,
    ...overrides,
  }
}

const duration = { durationUnit: 'day' as const, durationValue: 30, customSeconds: 0 }

function plan(overrides: Partial<AccountSubscriptionPlan> = {}): AccountSubscriptionPlan {
  return {
    id: 7,
    title: '月卡',
    subtitle: '',
    priceAmount: 29,
    currency: 'CNY',
    durationUnit: 'month',
    durationValue: 1,
    customSeconds: 0,
    allowBalancePay: true,
    allowWalletOverflow: false,
    maxPurchasePerUser: 0,
    totalAmount: 1000,
    upgradeGroup: '',
    downgradeGroup: '',
    quotaResetPeriod: 'never',
    quotaResetCustomSeconds: 0,
    stripePriceId: null,
    creemProductId: null,
    waffoPancakeProductId: null,
    ...overrides,
  }
}

describe('recharge', () => {
  it('passes only the CNY quote actually displayed, rounded as on the recharge page', () => {
    const method = { type: 'alipay', provider: 'epay' } as const
    expect(buildTopupPaymentInput(20, method, 19.988)).toEqual({ amount: 20, paymentMethod: 'alipay', shownPayable: 19.99 })
    expect(buildTopupPaymentInput(20, method, null)).toEqual({ amount: 20, paymentMethod: 'alipay', shownPayable: null })
    expect(buildTopupPaymentInput(20, { type: 'stripe', provider: 'stripe' }, 19.98)).toEqual({
      amount: 20, paymentMethod: 'stripe', shownPayable: null,
    })
  })

  it('credits a multiplier tier by its rate and treats other tiers as the credited amount', () => {
    expect(topupCreditedUsd(20)).toBe(20)
    expect(topupCreditedUsd(20, 1.1)).toBe(22)
    expect(topupCreditedUsd(15, 1 / 3)).toBe(5)
  })

  it('names the promotional gift in credited dollars for both kinds of account', () => {
    expect(topupGift(110, { discounts: { 110: 100 / 110 } })).toEqual({ bonus: 10, percent: 10 })
    expect(topupGift(20, { discounts: null })).toBeNull()
    expect(topupGift(100, { creditMultiplier: 1.2 })).toEqual({ bonus: 20, percent: 20 })
    // 倍数不到 1（一块钱买不到一美元）不是赠送。
    expect(topupGift(100, { creditMultiplier: 0.14 })).toBeNull()
    expect(topupGift(0, { creditMultiplier: 1.2 })).toBeNull()
  })

  it('writes plan prices with their currency and drops the decimals of whole amounts', () => {
    expect(planPriceText({ priceAmount: 10, currency: 'USD' })).toBe('$10')
    expect(planPriceText({ priceAmount: 9.9, currency: 'usd' })).toBe('$9.90')
    expect(planPriceText({ priceAmount: 68, currency: 'CNY' })).toBe('¥68')
    expect(planPriceText({ priceAmount: 5, currency: 'EUR' })).toBe('EUR 5')
    expect(planPriceText({ priceAmount: 5, currency: '' })).toBe('$5')
  })

  // 套餐价、订单标题、档位卡上的到账金额是同一种写法：整数不带小数，其余四舍五入到两位，
  // 不加千分位（跟 business-common 的 dollars 不一样）。三处逐字钉住，收成一份时一个字都不能变。
  it('writes plan prices, order titles and credited tiers with the same amount spelling', () => {
    const cases: Array<[number, string]> = [
      [0, '0'],
      [-0, '0'],
      [10, '10'],
      [23456, '23456'],
      [9.9, '9.90'],
      [9.95, '9.95'],
      [9.999, '10.00'],
      [0.1 + 0.2, '0.30'],
      [16.5, '16.50'],
      [1.005, '1.00'],
      [2.345, '2.35'],
      [0.004, '0.00'],
      [-3.5, '-3.50'],
      [-7, '-7'],
      [Number.MAX_SAFE_INTEGER, '9007199254740991'],
      [1e21, '1e+21'],
      [Number.NaN, 'NaN'],
      [Number.POSITIVE_INFINITY, 'Infinity'],
    ]
    for (const [value, text] of cases) {
      expect(planPriceText({ priceAmount: value, currency: 'USD' })).toBe(`$${text}`)
      expect(planPriceText({ priceAmount: value, currency: 'CNY' })).toBe(`¥${text}`)
      expect(orderTitle({ amount: value, tradeNo: 'USR7NOabc123' }, false)).toBe(`充值 $${text}`)
      expect(orderTitle({ amount: value, tradeNo: 'sub2_trade-31' }, true)).toBe('充值')
      expect(creditedMoney(value)).toBe(`$${text}`)
    }
  })

  it('spells a plan period in days, months, years or hours and leaves out what it cannot tell', () => {
    expect(planDurationText(duration)).toBe('30 天')
    expect(planDurationText({ durationUnit: 'month', durationValue: 1, customSeconds: 0 })).toBe('1 个月')
    expect(planDurationText({ durationUnit: 'year', durationValue: 1, customSeconds: 0 })).toBe('1 年')
    expect(planDurationText({ durationUnit: 'hour', durationValue: 12, customSeconds: 0 })).toBe('12 小时')
    expect(planDurationText({ durationUnit: 'custom', durationValue: 0, customSeconds: 7 * 86_400 })).toBe('7 天')
    expect(planDurationText({ durationUnit: 'custom', durationValue: 0, customSeconds: 7_200 })).toBe('2 小时')
    expect(planDurationText({ durationUnit: 'custom', durationValue: 0, customSeconds: 90 })).toBeNull()
    expect(planDurationText({ durationUnit: 'day', durationValue: 0, customSeconds: 0 })).toBeNull()
  })

  it('follows the price with the period and the included quota when both are known', () => {
    expect(planTermText({ ...duration, totalAmount: 1000 }, 100)).toBe('/ 30 天，含 $10.00 额度')
    expect(planTermText({ ...duration, totalAmount: null }, 100)).toBe('/ 30 天')
    expect(planTermText({ ...duration, totalAmount: 1000 }, null)).toBe('/ 30 天')
    expect(planTermText({ durationUnit: 'custom', durationValue: 0, customSeconds: 90, totalAmount: 1000 }, 100)).toBe('含 $10.00 额度')
  })

  it('says a capped plan refills every day only when its quota resets daily', () => {
    expect(planTermText({ ...duration, totalAmount: 1000, quotaResetPeriod: 'daily' }, 100)).toBe('/ 30 天，含 $10.00 额度，每天重置额度')
    expect(planTermText({ ...duration, totalAmount: 1000, quotaResetPeriod: 'daily' }, null)).toBe('/ 30 天，每天重置额度')
    // An uncapped plan has nothing to refill; weekly and monthly have no approved wording yet.
    expect(planTermText({ ...duration, totalAmount: 0, quotaResetPeriod: 'daily' }, 100)).toBe('/ 30 天')
    expect(planTermText({ ...duration, totalAmount: 1000, quotaResetPeriod: 'weekly' }, 100)).toBe('/ 30 天，含 $10.00 额度')
    expect(planTermText({ ...duration, totalAmount: 1000, quotaResetPeriod: 'never' }, 100)).toBe('/ 30 天，含 $10.00 额度')
  })

  it('follows a remaining amount with when it comes back', () => {
    const now = new Date(2026, 10, 11, 10, 0)
    const resetsAt = new Date(2026, 10, 12, 0, 0).toISOString()
    expect(subscriptionResetSuffix(subscription({ nextResetAt: resetsAt }), null, now)).toBe(' · 明天 00:00 恢复')
    expect(subscriptionResetSuffix(subscription({ nextResetAt: null }), null, now)).toBe('')
    expect(subscriptionResetSuffix(subscription({ nextResetAt: resetsAt, status: 'expired' }), null, now)).toBe('')
    const history = subscription({
      source: 'sub2api', startedAt: new Date(2026, 10, 1, 9, 30).toISOString(), endsAt: new Date(2026, 11, 1, 9, 30).toISOString(),
    })
    const daily = { period: 'daily' as const, limit: 5, limitState: 'limited' as const, used: 1, windowStartedAt: new Date(2026, 10, 11).toISOString() }
    const weekly = { period: 'weekly' as const, limit: 20, limitState: 'limited' as const, used: 4, windowStartedAt: new Date(2026, 10, 8, 9, 30).toISOString() }
    expect(subscriptionResetSuffix(history, daily, now)).toBe(' · 明天 00:00 恢复')
    expect(subscriptionResetSuffix(history, weekly, now)).toBe(' · 11月15日 09:30 恢复')
    expect(subscriptionResetSuffix(history, { ...daily, windowStartedAt: null }, now)).toBe('')
  })

  it('matches a plan card to its own active subscription but never to a Sub2API group id', () => {
    const own = subscription()
    expect(planSubscription({ id: 7 }, [subscription({ status: 'expired' }), own])).toBe(own)
    expect(planSubscription({ id: 8 }, [own])).toBeNull()
    expect(planSubscription({ id: 7 }, [subscription({ source: 'sub2api' })])).toBeNull()
  })

  it('says how much of a plan is used and when it ends', () => {
    const now = new Date('2026-10-15T08:00:00')
    expect(planUsageText(subscription(), 100, now)).toBe('已用 $3.20，11月13日到期')
    expect(planUsageText(subscription({ amountUsed: null }), 100, now)).toBe('11月13日到期')
    expect(planUsageText(subscription({ endsAt: '2027-01-02T12:00:00' }), 100, now)).toBe('已用 $3.20，2027年1月2日到期')
  })

  it('explains each billing order in one sentence', () => {
    expect(billingPreferenceNote('subscription_first')).toBe('订阅额度用尽后自动改扣余额，使用不中断。')
    expect(billingPreferenceNote('wallet_first')).toBe('余额用尽后扣除订阅额度。')
    expect(billingPreferenceNote('subscription_only')).toBe('订阅额度用尽后停止使用，需续购订阅或更改扣费顺序。')
    expect(billingPreferenceNote('wallet_only')).toBe('不使用订阅额度，全部用量从余额扣除。')
  })

  it('compares the balance with a dollar price only and says what is left or missing', () => {
    expect(balancePurchaseLine(12, { priceAmount: 10, currency: 'USD' })).toEqual({ text: '余额 $12.00，扣除后剩余 $2.00', short: false })
    expect(balancePurchaseLine(8.5, { priceAmount: 10, currency: 'USD' })).toEqual({ text: '余额 $8.50，尚差 $1.50', short: true })
    expect(balancePurchaseLine(10, { priceAmount: 10, currency: 'USD' })).toEqual({ text: '余额 $10.00，扣除后剩余 $0.00', short: false })
    expect(balancePurchaseLine(100, { priceAmount: 68, currency: 'CNY' })).toEqual({ text: null, short: false })
    expect(balancePurchaseLine(null, { priceAmount: 10, currency: 'USD' })).toEqual({ text: null, short: false })
  })

  it('computes the integer topup shortfall for USD plans when balance is short, and the next bonus tier gap', () => {
    expect(balancePurchaseShortfallUsd(8.5, { priceAmount: 10, currency: 'USD' })).toBe(2)
    expect(balancePurchaseShortfallUsd(8, { priceAmount: 10, currency: 'USD' })).toBe(2)
    expect(balancePurchaseShortfallUsd(10, { priceAmount: 10, currency: 'USD' })).toBeNull()
    expect(balancePurchaseShortfallUsd(null, { priceAmount: 10, currency: 'USD' })).toBeNull()
    expect(balancePurchaseShortfallUsd(10, { priceAmount: 68, currency: 'CNY' })).toBeNull()

    // 按折后实付本金差额计算凑单金额：
    // 20 档 0.8 折本金 $16，100 档 0.7 折本金 $70；$10 -> $20 差 $6，$20 -> $100 差 $54。
    expect(topupPrincipalUsd(110, { 110: 100 / 110 })).toBe(100)
    expect(topupPrincipalUsd(240, { 240: 200 / 240 })).toBe(200)
    expect(topupPrincipalUsd(10, { 110: 100 / 110 })).toBe(10)

    expect(nextTopupBonusIncentive(10, { discounts: { 20: 0.8, 100: 0.7 } })).toEqual({ targetAmount: 20, gap: 6, percent: 25 })
    expect(nextTopupBonusIncentive(20, { discounts: { 20: 0.8, 100: 0.7 } })).toEqual({ targetAmount: 100, gap: 54, percent: 43 })
    expect(nextTopupBonusIncentive(100, { discounts: { 20: 0.8, 100: 0.7 } })).toBeNull()
    expect(nextTopupBonusIncentive(10, { creditMultiplier: 1.2, discounts: { 20: 0.8 } })).toBeNull()

    // 生产线上「充 $100 送 10%（到账 $110）」与「充 $200 送 20%（到账 $240）」：
    const liveDiscounts = { 110: 100 / 110, 240: 200 / 240 }
    expect(nextTopupBonusIncentive(10, { discounts: liveDiscounts })).toEqual({ targetAmount: 110, gap: 90, percent: 10 })
    expect(nextTopupBonusIncentive(110, { discounts: liveDiscounts })).toEqual({ targetAmount: 240, gap: 100, percent: 20 })
    expect(nextTopupBonusIncentive(240, { discounts: liveDiscounts })).toBeNull()
    // 自定义金额 $105（实付 $105 无赠送）已高于 $110 档实付本金 $100：gap 为 0，提示切到此档而非负数。
    expect(nextTopupBonusIncentive(105, { discounts: liveDiscounts })).toEqual({ targetAmount: 110, gap: 0, percent: 10 })
    expect(topupBonusIncentiveText({ targetAmount: 240, gap: 100, percent: 20 })).toBe('再充 $100 可享多送 20%')
    expect(topupBonusIncentiveText({ targetAmount: 110, gap: 10.5, percent: 10 })).toBe('再充 $10.50 可享多送 10%')
    expect(topupBonusIncentiveText({ targetAmount: 110, gap: 0, percent: 10 })).toBe('选择 $110 档可享多送 10%')
  })

  it('fills the topup box with enough to cover a shortfall, dividing by the credit multiplier for legacy accounts', () => {
    // 星芒账号：档位就是到账美元。
    expect(shortfallTopupAmount(2, 1)).toBe(2)
    expect(shortfallTopupAmount(2, 10)).toBe(10)
    // 历史账号：到账 = 实付 × 倍数，倍数小于 1 时要多充才够。
    expect(shortfallTopupAmount(2, 1, 0.5)).toBe(4)
    expect(shortfallTopupAmount(3, 1, 0.7)).toBe(5)
    expect(shortfallTopupAmount(11, 1, 1.1)).toBe(10)
    expect(shortfallTopupAmount(2, 5, 1.1)).toBe(5)
  })

  it('follows the plan in an open purchase dialog to what the server lists now', () => {
    const seen = plan()
    const same = plan({ subtitle: '换了副标题', stripePriceId: 'price_1' })
    // 对得上就换成后台现在那份（支付渠道这类跟着新的走），不报变化。
    expect(followPurchasePlan(seen, [plan({ id: 8 }), same])).toEqual({ change: 'none', plan: same })
    expect(followPurchasePlan(seen, [plan({ id: 8 })])).toEqual({ change: 'gone', plan: null })
    expect(followPurchasePlan(seen, [])).toEqual({ change: 'gone', plan: null })
    expect(followPurchasePlan(seen, [plan({ priceAmount: 39 })]).change).toBe('price')
    expect(followPurchasePlan(seen, [plan({ currency: 'USD' })]).change).toBe('price')
    // 币种大小写、空着按美元，跟 planPriceText 同一个读法，不算变了价。
    expect(followPurchasePlan(plan({ currency: '' }), [plan({ currency: 'usd' })]).change).toBe('none')
    expect(followPurchasePlan(seen, [plan({ durationValue: 3 })]).change).toBe('terms')
    expect(followPurchasePlan(seen, [plan({ durationUnit: 'custom', customSeconds: 30 * 86_400 })]).change).toBe('terms')
    expect(followPurchasePlan(seen, [plan({ totalAmount: 500 })]).change).toBe('terms')
    expect(followPurchasePlan(seen, [plan({ totalAmount: null })]).change).toBe('terms')
    expect(followPurchasePlan(seen, [plan({ quotaResetPeriod: 'daily' })]).change).toBe('terms')
    // 价格和内容一起变了，按变了价说：价是客户最先要知道的。
    expect(followPurchasePlan(seen, [plan({ priceAmount: 39, durationValue: 3 })]).change).toBe('price')
    // 按月算的套餐，后台那个用不上的自定义秒数动了，客户看到的时长没变。
    expect(followPurchasePlan(seen, [plan({ customSeconds: 60 })]).change).toBe('none')
  })

  it('tells the customer what changed about the plan before they pay again', () => {
    expect(purchasePlanNotice('none', plan(), plan())).toBeNull()
    expect(purchasePlanNotice('price', plan(), plan({ priceAmount: 39 }))).toEqual({
      title: '价格已更新',
      body: '价格由 ¥29 调整为 ¥39，请确认后重新支付。',
    })
    expect(purchasePlanNotice('price', { priceAmount: 5, currency: 'USD' }, { priceAmount: 9.9, currency: 'USD' })?.body)
      .toBe('价格由 $5 调整为 $9.90，请确认后重新支付。')
    expect(purchasePlanNotice('terms', plan(), plan())).toEqual({
      title: '套餐内容已更新',
      body: '套餐的时长或额度已调整，价格不变，请确认后重新支付。',
    })
    expect(purchasePlanNotice('gone', plan(), null)).toEqual({ title: '该套餐已下架', body: '请关闭此窗口，选择其他套餐。' })
  })

  it('offers only the channels a balance recharge can be ordered through (B30)', () => {
    const channel = (name: string, type: string, provider: AccountTopupInfo['paymentMethods'][number]['provider']) =>
      ({ name, type, provider, color: null, icon: null, minTopup: 1 })
    const methods = [channel('Stripe', 'stripe', 'stripe'), channel('支付宝', 'alipay', 'epay'), channel('Creem', 'creem', 'creem'), channel('微信支付', 'wxpay', 'epay')]
    // 充值按易支付下单，订阅专用的结账渠道不进充值表单；订阅那边照旧拿全部去挑。
    expect(topupPaymentMethods(methods).map((method) => method.type)).toEqual(['alipay', 'wxpay'])
    expect(topupPaymentMethods([channel('Stripe', 'stripe', 'stripe')])).toEqual([])
  })

  it('keeps the chosen way to pay while it still works and otherwise picks like a fresh dialog', () => {
    const channels = [{ type: 'alipay' }, { type: 'stripe' }]
    // 刚打开：余额够就用余额，不够换第一个在线渠道；没有在线渠道还是摆余额（点了说余额不够）。
    expect(purchaseMethodFor({ allowBalancePay: true }, channels, false)).toBe('balance')
    expect(purchaseMethodFor({ allowBalancePay: true }, channels, true)).toBe('alipay')
    expect(purchaseMethodFor({ allowBalancePay: true }, [], true)).toBe('balance')
    expect(purchaseMethodFor({ allowBalancePay: false }, channels, false)).toBe('alipay')
    expect(purchaseMethodFor({ allowBalancePay: false }, [], false)).toBe('')
    // 框开着时套餐换了：选好的还能用就不动。
    expect(purchaseMethodFor({ allowBalancePay: true }, channels, false, 'stripe')).toBe('stripe')
    expect(purchaseMethodFor({ allowBalancePay: true }, channels, false, 'balance')).toBe('balance')
    // 涨价以后余额不够了、或者不让用余额了、或者那个渠道这个套餐用不了了：重新挑。
    expect(purchaseMethodFor({ allowBalancePay: true }, channels, true, 'balance')).toBe('alipay')
    expect(purchaseMethodFor({ allowBalancePay: false }, channels, false, 'balance')).toBe('alipay')
    expect(purchaseMethodFor({ allowBalancePay: true }, [{ type: 'alipay' }], false, 'stripe')).toBe('balance')
  })

  it('reports a redeemed balance code with the amount that arrived', () => {
    expect(redeemSuccessText({ quotaAdded: 500, type: 'balance' }, 100)).toBe('兑换成功，$5.00 已到账')
    expect(redeemSuccessText({ quotaAdded: 500 }, 0)).toBe('兑换成功，余额已更新')
    expect(redeemSuccessText({ quotaAdded: 0, type: 'subscription' }, 100)).toBe('订阅兑换成功')
    expect(redeemSuccessText({ quotaAdded: 0, type: 'concurrency' }, 100)).toBe('并发额度兑换成功')
  })

  it('writes order rows with the yuan sign only for yuan channels and says what an unpaid order means', () => {
    expect(orderPaidText({ money: 70, paymentProvider: 'epay', paymentMethod: 'alipay' })).toBe('¥70.00')
    expect(orderPaidText({ money: 10, paymentProvider: 'stripe', paymentMethod: 'stripe' })).toBe('10.00')
    expect(orderPaidText({ money: 0, paymentProvider: 'epay', paymentMethod: 'alipay' })).toBeNull()
    expect(orderTitle({ amount: 10, tradeNo: 'USR7NOabc123' }, false)).toBe('充值 $10')
    expect(orderTitle({ amount: 70, tradeNo: 'sub2_trade-31' }, true)).toBe('充值')
    expect(orderTail({ status: 'pending', tradeNo: 'A' }, 'A')).toBe('，支付窗口已打开')
    expect(orderTail({ status: 'pending', tradeNo: 'A' }, 'B')).toBe('，未付款不会产生扣费')
    expect(orderTail({ status: 'failed', tradeNo: 'A' }, null)).toBe('，支付未完成，未扣款')
    expect(orderTail({ status: 'expired', tradeNo: 'A' }, null)).toBe('，支付失败，未扣款')
    expect(orderTail({ status: 'success', tradeNo: 'A' }, null)).toBe('')
  })

  it('uses the reported payment currency on historical orders even when the channel suggests otherwise', () => {
    const order = { money: 7.15, paidCurrency: ' usd ', paymentProvider: 'alipay', paymentMethod: 'alipay' }
    expect(orderPaidText(order, true)).toBe('$7.15')
    expect(orderPaidText({ ...order, paidCurrency: 'CNY', paymentProvider: 'stripe', paymentMethod: 'stripe' }, true)).toBe('¥7.15')
    expect(orderPaidText(order, false)).toBe('¥7.15')
  })

  it('omits historical prices when the paid amount or its currency is unreliable', () => {
    const order = { money: 7.15, paymentProvider: 'alipay', paymentMethod: 'alipay' }
    expect(orderPaidText(order, true)).toBeNull()
    for (const paidCurrency of [null, '', ' ', 'EUR']) {
      expect(orderPaidText({ ...order, paidCurrency }, true)).toBeNull()
    }
    for (const money of [0, -1, NaN, Infinity, 7.155]) {
      expect(orderPaidText({ ...order, money, paidCurrency: 'USD' }, true)).toBeNull()
    }
  })

  it('reuses the overview runway wording without repeating the row label', () => {
    expect(rechargeRunwayText(400)).toBe('可用一年以上')
    expect(rechargeRunwayText(0)).toBe('预计不足 1 天')
    expect(rechargeRunwayText(12)).toBe('预计可用 12 天')
  })

  // new-api writes a paid subscription into the top-up table with amount 0
  // (model/subscription.go upsertSubscriptionTopUpTx, rc.24 through rc.45).
  it('titles a paid subscription row instead of calling it a $0 top-up', () => {
    for (const tradeNo of ['SUBUSR7NOabc1231760000000', 'sub_ref_0a1b2c', 'WAFFO_PANCAKE_SUB-7-1760000000000-abcdef']) {
      expect(isSubscriptionTradeNo(tradeNo)).toBe(true)
      expect(orderTitle({ amount: 0, tradeNo }, false)).toBe('开通订阅')
    }
    for (const tradeNo of ['USR7NOabc1231760000000', 'ref_0a1b2c', 'WAFFO_PANCAKE-7-1760000000000-abcdef', 'XM-3']) {
      expect(isSubscriptionTradeNo(tradeNo)).toBe(false)
    }
    expect(orderTitle({ amount: 0, tradeNo: 'SUBUSR7NOabc' }, true)).toBe('充值')
    expect(orderTitle({ amount: 29, tradeNo: 'sub2_trade-31', kind: 'subscription' }, true)).toBe('开通订阅')
  })

  it('does not ask the customer to recheck the number of a subscription that has not been paid yet', () => {
    expect(ordersSearchEmpty(' SUBUSR7NOabc1231760000000 ', false)).toEqual({
      title: '该订阅尚未开通',
      description: '订阅订单付款成功后显示在此处，未付款不会产生扣费。如已显示付款成功，请稍后查询；超过 30 分钟仍未开通，请联系客服。',
    })
    expect(ordersSearchEmpty('USR7NOabc', false)).toEqual({ title: '未找到该订单', description: '请核对订单号，或清空搜索查看全部订单。' })
    expect(ordersSearchEmpty('SUBUSR7NOabc', true).title).toBe('未找到该订单')
  })

  it('says a closed subscription window opens the plan rather than topping up the balance', () => {
    expect(paymentTerminalPresentation('closed', true, 'subscription').body).toBe('如已付款，无需其他操作，确认后订阅将自动开通。未付款的订单不会产生扣费。')
    expect(paymentTerminalPresentation('closed', false, 'subscription').body).toBe('关闭支付窗口不会取消订单。如已付款，订阅将在确认后自动开通，也可点击「查看我的订单」核对。')
    expect(paymentTerminalPresentation('closed', true).body).toBe('如已付款，无需其他操作，到账后余额将自动更新。未付款的订单不会产生扣费。')
    expect(paymentTerminalPresentation('unconfirmed', false, 'subscription').title).toBe('暂未确认到账')
  })

  it('tells each account which name to log in to the invoice portal with', () => {
    expect(invoicePortalOpenedText(false)).toBe('开票中心已在新窗口打开。如需登录，请使用当前账号的用户名和密码。')
    expect(invoicePortalOpenedText(true)).toBe('开票中心已在新窗口打开。如需登录，请使用当前账号的邮箱和密码。')
  })

  it('shows the invoice portal failure as approved instead of a catalogued rewrite', () => {
    expect(invoicePortalOpenFailed).toBe('开票中心打开失败，请稍后重试；如仍无法打开，请联系客服。')
    // The page-top notice swaps a message the catalogue recognises for its
    // own title; this one must reach the customer word for word.
    expect(presentOperationFailure({ message: invoicePortalOpenFailed })).toBeNull()
  })

  it('names the bought plan when a paid subscription opens', () => {
    expect(paymentTerminalBody({ status: 'success', tradeNo: 'XM-3' }, 'subscription', ' ')).toBe('订单 XM-3 已付款，订阅已开通。')
    expect(paymentTerminalBody({ status: 'success', tradeNo: null }, 'subscription', '专业版')).toBe('已付款，订阅已开通。')
  })
})
