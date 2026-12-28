import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { AccountBalance, AccountSessionState, AccountTopupInfo, AccountTopupOrdersPage } from '../../../../electron/ipc-contract'
import * as business from '../../business-common'
import type { V2Bridge } from '../../types'
import { AccountOrders, AccountRecharge, PaymentMethodIcon, SuccessCheckBadge, topupCreditedDecimals } from './AccountRecharge'
import { evaluateTopupCheckout } from './recharge'
import * as tiers from './topup-tier'

type Method = Pick<AccountTopupInfo['paymentMethods'][number], 'provider' | 'type'>

describe('renderer-v2 order history', () => {
  it('shows the same dollar price as the QR checkout without assigning a currency to the historical tier', () => {
    const order = {
      id: 9, tradeNo: 'qr-order', amount: 16, money: 7.15, paidCurrency: 'USD',
      paymentMethod: 'alipay', paymentProvider: 'alipay', status: 'success',
      createdAt: '2026-12-20T12:00:00Z', completedAt: null,
    } satisfies AccountTopupOrdersPage['orders'][number]
    const data: AccountTopupOrdersPage = {
      page: 1, pageSize: 20, total: 2,
      orders: [order, { ...order, id: 10, tradeNo: 'incomplete', money: 8, paidCurrency: null }],
    }
    const resource = vi.spyOn(business, 'useResource').mockReturnValueOnce({
      data, setData: vi.fn(), loading: false, error: '', detail: '', reload: vi.fn(),
    })
    try {
      const html = renderToStaticMarkup(<AccountOrders api={{} as V2Bridge} multiplierAccount />)
      expect(html).toContain('qr-order')
      expect(html).toContain('实付 $7.15')
      expect(html).toContain('incomplete')
      expect(html).not.toContain('¥')
      expect(html).not.toContain('8.00')
    } finally {
      resource.mockRestore()
    }
  })
})

describe('renderer-v2 recharge payment method icon', () => {
  it('draws the channel mark for alipay, wechat pay and stripe', () => {
    const marks: Array<[Method, string]> = [
      [{ provider: 'epay', type: 'alipay' }, 'Alipay'],
      [{ provider: 'epay', type: 'wxpay' }, 'WeChat'],
      [{ provider: 'epay', type: 'wechat' }, 'WeChat'],
      [{ provider: 'stripe', type: 'stripe' }, 'Stripe'],
    ]
    for (const [method, mark] of marks) {
      const html = renderToStaticMarkup(<PaymentMethodIcon method={method} />)
      expect(html, method.type).toContain(`aria-label="${mark}"`)
      expect(html, method.type).not.toContain('circle-help')
    }
  })

  it('draws a neutral card instead of a question mark for channels it has no mark for', () => {
    // A question mark next to where the customer pays reads as something gone wrong.
    const methods: Method[] = [
      { provider: 'epay', type: 'qqpay' },
      { provider: 'epay', type: 'usdt' },
      { provider: 'creem', type: 'creem' },
      { provider: 'waffo', type: 'waffo' },
      { provider: 'waffo-pancake', type: 'waffo_pancake' },
    ]
    for (const method of methods) {
      const html = renderToStaticMarkup(<PaymentMethodIcon method={method} />)
      expect(html, method.type).not.toContain('circle-help')
      expect(html, method.type).not.toContain('其他工具')
      expect(html, method.type).toContain('lucide-credit-card')
    }
  })
})

describe('renderer-v2 recharge conversion upgrades', () => {
  function renderQuote(siteId: 'solov' | 'solov-api', currencies: Array<string | null | undefined>, creditUnknownFrom?: number) {
    const data: AccountTopupInfo = {
      onlineTopupEnabled: true, stripeTopupEnabled: false, creemTopupEnabled: false,
      waffoPancakeTopupEnabled: false, redemptionEnabled: true, paymentComplianceConfirmed: true,
      paymentComplianceTermsVersion: null, minTopup: 1, amountOptions: [10, 20], discounts: {}, topupLink: null,
      creditMultiplier: siteId === 'solov-api' ? 1.2 : undefined, creditUnknownFrom,
      paymentMethods: currencies.map((currency, index) => ({
        name: index ? '微信' : '支付宝', type: index ? 'wxpay' : 'alipay',
        provider: 'epay', minTopup: 1, color: null, icon: null, currency,
      })),
    }
    const resource = vi.spyOn(business, 'useResource').mockReturnValueOnce({
      data, setData: vi.fn(), loading: false, error: '', detail: '', reload: vi.fn(),
    })
    const quotes = vi.spyOn(tiers, 'useTopupQuotes').mockReturnValueOnce(new Map([[10, 10.1], [20, 20.2]]))
    try {
      return renderToStaticMarkup(
        <AccountRecharge api={{} as V2Bridge} session={{ siteId } as AccountSessionState} balance={null} changed={vi.fn()} refresh={vi.fn()} />,
      )
    } finally {
      quotes.mockRestore()
      resource.mockRestore()
    }
  }

  it('keeps historical tiers selectable without inventing a yuan quote or a credit for unknown currencies', () => {
    for (const currencies of [[undefined], [null], ['USD'], ['CNY', 'USD']]) {
      const html = renderQuote('solov-api', currencies)
      expect(html).not.toContain('¥')
      expect(html).not.toContain('人民币')
      expect(html).not.toContain('10.10')
      expect(html).not.toContain('$12')
      expect(html).not.toContain('送 20%')
      expect(html).toContain('aria-label="充值金额 10"')
      expect(html).toMatch(/<button(?![^>]*disabled)[^>]*data-testid="account-recharge-submit"/)
    }
  })

  it('suppresses uncertain tiers starting at the inclusive threshold without changing established quotes', () => {
    const historical = renderQuote('solov-api', ['CNY'], 20)
    expect(historical).toContain('到账 $12，实付 ¥10.10，送 20%')
    expect(historical).toContain('aria-label="充值金额 20"')
    expect(historical).not.toContain('¥20.20')
    expect(historical).not.toContain('$24')
    expect(renderQuote('solov-api', ['CNY'], 0)).not.toContain('¥10.10')
    expect(renderQuote('solov', [undefined])).toContain('到账 $10，实付 ¥10.10')
  })

  it('proceeds straight to payment when the refreshed quote matches what the summary showed', () => {
    expect(evaluateTopupCheckout({
      shownPayable: 100,
      freshPayable: 100,
      shownCredited: 110,
      freshCredited: 110,
      shownGift: { bonus: 10, percent: 10 },
      freshGift: { bonus: 10, percent: 10 },
      freshInfoAvailable: true,
      hasMultiplier: false,
    })).toEqual({ action: 'direct' })
  })

  it('falls back to the confirmation dialog when payable price, rate, bonus or readiness changed', () => {
    expect(evaluateTopupCheckout({
      shownPayable: 16,
      freshPayable: 20,
      shownCredited: 20,
      freshCredited: 20,
      shownGift: { bonus: 4, percent: 25 },
      freshGift: null,
      freshInfoAvailable: true,
      hasMultiplier: false,
    })).toEqual({ action: 'confirm', reason: '实付金额已更新，请核对最新报价后再支付。' })

    expect(evaluateTopupCheckout({
      shownPayable: 100,
      freshPayable: 100,
      shownCredited: 110,
      freshCredited: 105,
      shownGift: { bonus: 10, percent: 10 },
      freshGift: { bonus: 5, percent: 5 },
      freshInfoAvailable: true,
      hasMultiplier: false,
    })).toEqual({ action: 'confirm', reason: '活动赠送或到账额度已更新，请核对最新报价后再支付。' })

    expect(evaluateTopupCheckout({
      shownPayable: null,
      freshPayable: 37,
      shownCredited: 37,
      freshCredited: 37,
      shownGift: null,
      freshGift: null,
      freshInfoAvailable: true,
      hasMultiplier: false,
    })).toEqual({ action: 'confirm', reason: null })

    expect(evaluateTopupCheckout({
      shownPayable: 16,
      freshPayable: 16,
      shownCredited: 20,
      freshCredited: 20,
      shownGift: { bonus: 4, percent: 25 },
      freshGift: null,
      freshInfoAvailable: false,
      hasMultiplier: false,
    })).toEqual({ action: 'confirm', reason: '未能确认最新活动优惠，请核对最新报价后再支付。' })
  })

  it('renders an animated SVG success checkmark and formats AnimatedMoney live summary safely during SSR', () => {
    const html = renderToStaticMarkup(<SuccessCheckBadge />)
    expect(html).toContain('data-testid="account-payment-success-check"')
    expect(html).toContain('v2-recharge-check-path')

    expect(topupCreditedDecimals(20)).toBe(0)
    expect(topupCreditedDecimals(1000)).toBe(0)
    expect(topupCreditedDecimals(16.5)).toBe(2)

    const stubApi = {} as unknown as V2Bridge
    const session = {
      signedIn: true,
      restoring: false,
      siteId: 'xm',
      capabilities: {
        supportsUsage: true,
        supportsBilling: true,
        supportsSubscriptions: true,
        supportsSubscriptionPayment: true,
        supportsSubscriptionBalancePurchase: true,
        supportsSubscriptionPreference: true,
        supportsKeyManagement: true,
        supportsSessionManagement: true,
        supportsDashboardTrends: true,
      },
    } as unknown as AccountSessionState
    const noop = () => undefined
    const makeBalance = (displayAmount: number): AccountBalance => ({
      quota: displayAmount * 500_000,
      usedQuota: 0,
      quotaPerUnit: 500_000,
      quotaDisplayType: 'USD',
      usdExchangeRate: 7.3,
      displayAmount,
    })

    const standard = renderToStaticMarkup(
      <AccountRecharge
        api={stubApi}
        balance={makeBalance(1234.5)}
        session={session}
        presetAmount={1000}
        changed={noop}
        refresh={noop}
      />,
    )
    expect(standard).toContain('当前余额 $1,234.50')
    expect(standard).toContain('<span class="v2-recharge-big"><span class="xm-tabular-nums">$1000</span></span>')
    expect(standard).toContain('<b><span class="xm-tabular-nums">$2,234.50</span></b>')
    expect(standard).toContain('<span>实付</span><span>—</span>')
    expect(standard).not.toContain('NaN')

    const negative = renderToStaticMarkup(
      <AccountRecharge
        api={stubApi}
        balance={makeBalance(-25.03)}
        session={session}
        presetAmount={10}
        changed={noop}
        refresh={noop}
      />,
    )
    expect(negative).toContain('当前余额 -$25.03')
    expect(negative).toContain('<b><span class="xm-tabular-nums">-$15.03</span></b>')
    expect(negative).not.toContain('$-')

    const missing = renderToStaticMarkup(
      <AccountRecharge
        api={stubApi}
        balance={makeBalance(Number.NaN)}
        session={session}
        changed={noop}
        refresh={noop}
      />,
    )
    expect(missing).not.toContain('当前余额')
    expect(missing).not.toContain('充值后余额')
    expect(missing).not.toContain('NaN')
  })
})
