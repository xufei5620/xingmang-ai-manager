import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { activeSubscription } from '../../../fixtures/billing'
import { SubscriptionPage, type SubscriptionPageProps } from './SubscriptionPage'

function doNothing() {}

function draw(subscriptions: Extract<SubscriptionPageProps['data'], { status: 'ready' }>['subscriptions'] = []): string {
  return renderToStaticMarkup(
    <SubscriptionPage
      data={{ status: 'ready', plans: [], subscriptions, preference: null, recentOrders: [] }}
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
})
