import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { activeSubscription } from '../../../fixtures/billing'
import { SubscriptionPage, type SubscriptionPageProps } from './SubscriptionPage'

function doNothing() {}

type Ready = Extract<SubscriptionPageProps['data'], { status: 'ready' }>

function draw(subscriptions: Ready['subscriptions'] = [], preferenceStatus?: Ready['preferenceStatus'], preferenceFailure?: string): string {
  return renderToStaticMarkup(
    <SubscriptionPage
      data={{ status: 'ready', plans: [], subscriptions, preference: preferenceStatus ? 'subscription_only' : null, preferenceStatus, preferenceFailure, recentOrders: [] }}
      today="2026-12-23"
      quotaCurrency="USD"
      balance={0}
      selectedPlanId={null}
      paymentMethodId={null}
      paying={false}
      onSelectPlan={doNothing}
      onSelectPaymentMethod={doNothing}
      onPreferenceChange={doNothing}
      onPay={doNothing}
      onRecharge={doNothing}
      onShowOrders={doNothing}
      onOpenOrder={doNothing}
      onContinuePayment={doNothing}
      onRetry={doNothing}
    />,
  )
}

describe('subscription page without plans', () => {
  it('says that the app works without a plan', () => {
    const markup = draw()
    expect(markup).toContain('暂无可购买的套餐')
    expect(markup).toContain('没有套餐也能使用，按用量从余额扣费')
    expect(markup).toContain('余额充值')
  })

  it('leaves that line out for someone who already has a plan', () => {
    expect(draw([activeSubscription])).not.toContain('没有套餐也能使用')
  })

  it.each(['saving', 'checking', 'unverified'] as const)('makes no promise about the wallet on an exhausted plan while the preference is %s', (status) => {
    const html = draw([{ ...activeSubscription, usedAmount: 140 }], status)
    expect(html).toContain('额度已用完')
    expect(html).not.toContain('当前不从余额扣费')
    expect(html).not.toContain('不使用余额')
    expect(html).toContain('仅使用订阅')
    if (status === 'unverified') {
      expect(html).toContain('还没核实')
      expect(html).toContain('重新核对')
    }
  })

  it('only shows the readback failure while the last preference is unverified', () => {
    const message = '暂时读不到扣费顺序，请稍后重试。'
    expect(draw([activeSubscription], 'unverified', message)).toContain(message)
    const checking = draw([activeSubscription], 'checking', message)
    expect(checking).toMatch(/<button[^>]*disabled[^>]*>正在核对<\/button>/)
    expect(checking).not.toContain(message)
    expect(draw([activeSubscription], 'saving', message)).not.toContain(message)
  })
})
