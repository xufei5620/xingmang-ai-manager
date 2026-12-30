import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { canPayAgain, describeKeptOrder, describePayment, type PaymentRecord } from '../purchase/payment-view'
import { RechargePage, type RechargeData, type RechargePageProps } from './RechargePage'
import { cleanCustomAmount, describeTier, findCustomAmountProblem, resolveTopupAmount, resolveTopupStep, type TopupMethod } from './recharge-view'

const alipay: TopupMethod = { id: 'alipay', label: '支付宝', mark: 'alipay', minimum: 10 }
const ready: Extract<RechargeData, { status: 'ready' }> = { status: 'ready', amounts: [20, 100], minimum: 5, methods: [alipay], supportsCodes: true, recentOrders: [] }

function draw(change: Partial<RechargePageProps> = {}): string {
  const noop = () => undefined
  return renderToStaticMarkup(
    <RechargePage
      data={ready}
      today="2026-12-23"
      amountCurrency="CNY"
      balance={128.5}
      balanceCurrency="CNY"
      choice={100}
      customAmount=""
      methodId="alipay"
      quote={{ status: 'ready', payable: 90, credited: 100 }}
      paying={false}
      onChoose={noop}
      onCustomAmountChange={noop}
      onSelectMethod={noop}
      onRetryQuote={noop}
      onPay={noop}
      onUseCode={noop}
      onShowOrders={noop}
      onOpenOrder={noop}
      onContinuePayment={noop}
      onRetry={noop}
      {...change}
    />,
  )
}

describe('recharge amount', () => {
  it('keeps only whole positive amounts', () => {
    expect(cleanCustomAmount('¥ 1,200')).toBe('1200')
    expect(cleanCustomAmount('0080')).toBe('80')
    expect(resolveTopupAmount('custom', '')).toBeNull()
    expect(resolveTopupAmount('custom', '80')).toBe(80)
    expect(resolveTopupAmount(null, '80')).toBeNull()
  })

  it.each(['8.5', '100.00', '8。5', '1234567', '.5', '0.5'])('never turns %s into another amount', (typed) => {
    const text = cleanCustomAmount(typed)
    expect(findCustomAmountProblem('custom', text)).not.toBeNull()
    expect(resolveTopupAmount('custom', text)).toBeNull()
    const html = draw({ choice: 'custom', customAmount: text })
    expect(html).not.toContain('立即支付')
    expect(html).toContain(findCustomAmountProblem('custom', text) ?? '')
  })

  it('never offers to pay before the exact price is known', () => {
    const base = { amount: 100, problem: null, minimum: 5, method: alipay, quote: { status: 'ready', payable: 90, credited: 100 }, paying: false, currency: 'CNY' } as const
    expect(resolveTopupStep(base)).toEqual({ kind: 'pay', label: '立即支付 ¥90' })
    expect(resolveTopupStep({ ...base, quote: { status: 'loading' } }).kind).toBe('working')
    expect(resolveTopupStep({ ...base, quote: { status: 'failed' } }).kind).toBe('retry-quote')
    expect(resolveTopupStep({ ...base, paying: true }).kind).toBe('working')
    expect(resolveTopupStep({ ...base, method: null }).kind).toBe('blocked')
    expect(resolveTopupStep({ ...base, amount: 8 })).toEqual({ kind: 'blocked', label: '最低充值 ¥10' })
    expect(resolveTopupStep({ ...base, amount: null }).kind).toBe('enter-amount')
  })
})

describe('recharge page', () => {
  it('shows the credit, gift and resulting balance before the payable price arrives', () => {
    const tier = { status: 'loading', credited: 120, bonus: 20 } as const
    const html = draw({ data: { ...ready, tiers: new Map([[100, tier]]) }, balanceCurrency: 'USD', quote: tier })
    expect(html).toContain('$248.50')
    expect(html.match(/送 \$20/g)).toHaveLength(2)
    expect(html).toMatch(/当前余额[\s\S]*充值<\/dt><dd>\$100\.00[\s\S]*赠送<\/dt><dd>\+\$20\.00[\s\S]*充值后余额[\s\S]*正在获取金额/)
    expect(html).toContain('到账 $120')
    expect(html.match(/正在获取金额/g)).toHaveLength(1)
    expect(html).not.toContain('立即支付 ¥')
  })

  it('names every amount by what is paid, what arrives and what is given', () => {
    expect(describeTier('$200', { status: 'ready', payable: 200, credited: 220, bonus: 20 }, 'USD')).toBe('支付 ¥200，到账 $220，送 $20')
    expect(describeTier('$200', { status: 'loading', credited: 220, bonus: 20 }, 'USD')).toBe('到账 $220，送 $20')
    expect(describeTier('$200', { status: 'failed', credited: null }, 'USD')).toBe('$200')
    expect(describeTier('$200', { status: 'ready', payable: 180, credited: null }, 'USD')).toBe('支付 ¥180')
    expect(describeTier('档位 200', { status: 'ready', payable: 180, payableUnknown: true, credited: null }, 'USD')).toBe('档位 200，以付款页为准')
    expect(describeTier('$200', undefined, 'USD')).toBe('$200')
  })

  it('splits the receipt so that it adds up to the new balance', () => {
    const html = draw({ balance: 10, balanceCurrency: 'USD', quote: { status: 'ready', payable: 200, credited: 220, bonus: 20 } })
    expect(html).toMatch(/充值<\/dt><dd>\$200\.00[\s\S]*赠送<\/dt><dd>\+\$20\.00[\s\S]*充值后余额<\/dt><dd>\$230\.00/)
    expect(draw({ quote: { status: 'ready', payable: 90, credited: 100, bonus: null } })).not.toContain('赠送')
  })

  it('never writes what arrives in the place of a price it could not read', () => {
    const tiers = new Map([[100, { status: 'failed', credited: 100 } as const]])
    expect(draw({ data: { ...ready, amounts: [100], tiers }, balanceCurrency: 'USD' })).toContain('<b>—</b><span>到账 $100</span>')
    const waiting = new Map([[100, { status: 'loading', credited: 100 } as const]])
    expect(draw({ data: { ...ready, amounts: [100], tiers: waiting }, balanceCurrency: 'USD' })).toMatch(/recharge-price-loading"><\/i><span>到账 \$100</)
  })

  it('keeps a known balance projection on price failure and never invents a gift', () => {
    const html = draw({ balanceCurrency: 'USD', quote: { status: 'failed', credited: 100 } })
    expect(html).toContain('$228.50')
    expect(html).toContain('重新获取金额')
    expect(html).not.toContain('送')
    expect(html).not.toContain('立即支付')
  })

  it('labels the last known price without offering to pay it when verification failed', () => {
    const quote = { status: 'failed', credited: 100, previous: 90 } as const
    const html = draw({ data: { ...ready, tiers: new Map([[100, quote]]) }, quote })
    expect(describeTier('$100', quote, 'USD')).toBe('上次报价 ¥90，到账 $100')
    expect(html).toContain('上次报价')
    expect(html).toContain('重新获取金额')
    expect(html).not.toContain('立即支付')
    expect(draw({ quote: { ...quote, payableUnknown: true } })).not.toContain('¥90')
  })

  it('distinguishes a cached price from a confirmed price while the check is pending', () => {
    const quote = { status: 'ready', credited: 100, payable: 90, checking: true } as const
    expect(draw({ quote })).toContain('上次报价')
    expect(describeTier('$100', quote, 'USD')).toBe('上次报价 ¥90，到账 $100')
    expect(draw({ quote: { ...quote, payableUnknown: true } })).not.toContain('¥90')
  })

  it('shows what the site returned and the price on the button', () => {
    const html = draw()
    expect(html).toContain('¥228.50')
    expect(html).toContain('立即支付 ¥90')
    expect(html).not.toContain('充值记录')
  })

  it('says what is paid in yuan and what arrives in dollars, and nothing when that is not certain', () => {
    const dollars = { balance: 10, balanceCurrency: 'USD' } as const
    expect(draw({ ...dollars, quote: { status: 'ready', payable: 50, credited: 50 } })).toContain('支付 ¥50，到账 $50')
    expect(draw({ ...dollars, balance: null, quote: { status: 'ready', payable: 71.5, credited: 7.15 } })).toContain('支付 ¥71.50，到账 $7.15')
    const unsure = draw({ ...dollars, quote: { status: 'ready', payable: 50, credited: null } })
    expect(unsure).not.toContain('到账')
    expect(unsure).toContain('立即支付 ¥50')
    expect(unsure).not.toContain('$60')
    for (const quote of [{ status: 'loading' }, { status: 'failed' }] as const) expect(draw({ ...dollars, quote })).not.toContain('到账')
    expect(draw({ ...dollars, choice: null })).not.toContain('到账')
  })

  it('leaves an unconfirmed charge and its currency to the payment page everywhere', () => {
    const tier = { status: 'ready', payable: 103, payableUnknown: true, credited: null, bonus: null } as const
    const html = draw({ data: { ...ready, amounts: [100], tiers: new Map([[100, tier]]) }, balanceCurrency: 'USD', quote: tier })
    // 档位的读屏名字、档位、右边小票各一处。
    expect(html.match(/以付款页为准/g)).toHaveLength(3)
    expect(html).toContain('去付款页确认')
    expect(html).not.toMatch(/¥|103|到账|赠送/)
  })

  it('says where the amount is shown only for a method priced on its own page', () => {
    const note = '金额在付款页显示，确认后才扣款'
    const stripe: TopupMethod = { id: 'stripe', label: '国际支付', mark: 'other', minimum: 5, pricedOnPage: true }
    const data = { ...ready, methods: [alipay, stripe] }
    expect(draw({ data })).not.toContain(note)
    expect(draw({ data, methodId: 'stripe' })).toContain(note)
  })

  it('does not invent numbers when the balance or the price is unknown', () => {
    expect(draw({ balance: null })).not.toContain('¥128.50')
    expect(draw({ quote: { status: 'loading' } })).not.toContain('¥228.50')
  })

  it('leaves out codes and ordering when the site does not offer them', () => {
    expect(draw({ data: { ...ready, supportsCodes: false } })).not.toContain('使用充值码')
    const html = draw({ data: { ...ready, methods: [] } })
    expect(html).toContain('暂时无法充值')
    expect(html).not.toContain('立即支付')
    expect(draw({ data: { status: 'failed' } })).toContain('重新读取')
  })
})

describe('payment result', () => {
  const payment: PaymentRecord = { stage: 'waiting', method: 'alipay', methodLabel: '支付宝', payable: 100, payableCurrency: 'CNY', tradeNo: 'XM1', purpose: { kind: 'topup', credited: 100, currency: 'CNY', newBalance: null } }

  it('only calls a payment failed when the site said so', () => {
    expect(describePayment({ ...payment, stage: 'confirming' }).title).toBe('正在确认')
    expect(describePayment({ ...payment, stage: 'unconfirmed' }).title).toBe('暂未确认到账')
    expect((['waiting', 'confirming', 'crediting', 'unconfirmed', 'review', 'success', 'failed', 'expired'] as const).filter(canPayAgain)).toEqual(['failed', 'expired'])
  })

  it('never tells the customer that nothing was charged', () => {
    for (const stage of ['confirming', 'crediting', 'unconfirmed', 'review', 'failed', 'expired'] as const) {
      expect(describePayment({ ...payment, stage }).description).not.toMatch(/未扣款|未支付/)
    }
    expect(describePayment({ ...payment, stage: 'review' }).description).toContain('联系客服')
  })

  it('does not add the balance up by itself', () => {
    expect(describePayment({ ...payment, stage: 'success' }).description).toBe('已到账，余额正在更新')
    expect(describePayment({ ...payment, stage: 'success', purpose: { kind: 'topup', credited: 100, currency: 'CNY', newBalance: 228.5 } }).description).toBe('已到账 ¥100.00')
  })

  it('only mentions how long an order is kept when it is known', () => {
    expect(describeKeptOrder(null)).toBe('订单已保留')
    expect(describeKeptOrder(14.9)).toBe('订单已保留，14 分钟内有效')
  })
})
