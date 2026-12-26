import { useState } from 'react'
import type { SubscriptionBillingPreference } from '../../../core/billing-contract'
import { activeSubscription, billingToday, buildPlans, sampleOrders } from '../../fixtures/billing'
import { sidebarAccount } from '../../fixtures/shell'
import { paymentMethodLabels } from '../../pages/settings/orders/PaymentMethod'
import type { OrderRecord } from '../../pages/settings/orders/orders-view'
import { PaymentDialog } from '../../pages/settings/purchase/PaymentDialog'
import { describeKeptOrder, type PaymentStage } from '../../pages/settings/purchase/payment-view'
import { SubscriptionPage, type PlanOption } from '../../pages/settings/subscription/SubscriptionPage'
import type { CurrentSubscription } from '../../pages/settings/subscription/subscription-view'
import { definePreviewPage, type PreviewContext } from '../preview-page'
import { monday } from '../sample-scenes'

interface SubscriptionLook {
  plans?: ReadonlyArray<PlanOption>
  subscription?: CurrentSubscription
  balance?: number
  method?: 'alipay' | 'balance'
  stage?: PaymentStage
}

const newPlanOrder: OrderRecord = { id: 'today-plan', kind: 'subscription', planTitle: '套餐二', method: 'alipay', amount: 99, status: 'paid', currency: 'CNY', creditCurrency: 'CNY', canContinue: false, day: billingToday, time: '19:47', paidTime: '19:48', number: 'XM202612231946318204', creditedAmount: null, monthlyQuota: 140, invoice: 'available' }

function SubscriptionPreview({ look, context }: { look: SubscriptionLook; context: PreviewContext }) {
  const [planId, setPlanId] = useState('套餐二')
  const [methodId, setMethodId] = useState<string>(look.method ?? 'alipay')
  const method = methodId === 'wechat' || methodId === 'balance' ? methodId : 'alipay'
  const [preference, setPreference] = useState<SubscriptionBillingPreference>('subscription_first')
  const [stage, setStage] = useState(look.stage ?? null)
  const orders = sampleOrders.filter(({ kind }) => kind === 'subscription')
  return (
    <>
      <SubscriptionPage
        data={{ status: 'ready', plans: look.plans ?? buildPlans(), subscriptions: look.subscription ? [look.subscription] : [], preference, recentOrders: look.stage === 'success' ? [newPlanOrder, ...orders] : orders }}
        today={billingToday}
        quotaCurrency="CNY"
        balance={look.balance ?? 128.5}
        selectedPlanId={planId}
        paymentMethodId={methodId}
        paying={false}
        onSelectPlan={setPlanId}
        onSelectPaymentMethod={setMethodId}
        onPreferenceChange={setPreference}
        onPay={() => setStage('waiting')}
        onRecharge={() => context.goTo('recharge')}
        onShowOrders={() => context.goTo('orders')}
        onOpenOrder={() => context.goTo('orders')}
        onContinuePayment={() => context.notYet()}
        onRetry={() => undefined}
      />
      {stage && (
        <PaymentDialog
          payment={{ stage, method, methodLabel: paymentMethodLabels[method], payable: (look.plans ?? buildPlans()).find(({ id }) => id === planId)?.price ?? 0, payableCurrency: 'CNY', tradeNo: newPlanOrder.number, purpose: { kind: 'subscription', planTitle: '套餐二', quotaLabel: '每月额度', quota: '¥140', endsLabel: '1 月 23 日到期' } }}
          canReopen
          busy={false}
          onOpenInvoice={() => context.goTo('orders')}
          onReopen={() => context.notYet()}
          onCheckAgain={() => undefined}
          onPayAgain={() => setStage('waiting')}
          onShowOrders={() => context.goTo('orders')}
          onContactSupport={() => context.notYet()}
          onCopy={() => context.notify({ text: '已复制' })}
          onClose={() => {
            if (stage === 'waiting') context.notify({ text: describeKeptOrder(null), actionLabel: '继续支付', onAction: () => setStage('waiting') })
            setStage(null)
          }}
        />
      )}
    </>
  )
}

const inUse = buildPlans({ validUntil: '2027-02-23', purchase: 'renew', others: 'switch' })

export default definePreviewPage<SubscriptionLook>({
  id: 'subscription',
  place: 'settings',
  data: {},
  scenarios: {
    设置_订阅套餐_1未订阅: { scene: monday },
    设置_订阅套餐_2使用中: { scene: monday, data: { plans: inUse, subscription: activeSubscription } },
    设置_订阅套餐_3即将到期: { scene: monday, data: { plans: buildPlans({ validUntil: '2027-01-26', purchase: 'renew', others: 'switch' }), subscription: { ...activeSubscription, endsOn: '2026-12-26', usedAmount: 86.8 } } },
    设置_订阅套餐_4额度用完: { scene: monday, data: { plans: inUse, subscription: { ...activeSubscription, usedAmount: 140 } } },
    设置_订阅套餐_5已到期: { scene: monday, data: { plans: buildPlans({ validUntil: '2027-01-23', purchase: 'renew', others: 'buy' }), subscription: { ...activeSubscription, endsOn: '2026-12-23', ended: true } } },
    设置_订阅套餐_6暂无套餐: { scene: monday, data: { plans: [] } },
    设置_订阅套餐_深色: { theme: 'dark', scene: { ...monday, time: 'night' }, data: { plans: inUse, subscription: activeSubscription } },
    付款5_订阅已开通: { scene: monday, data: { stage: 'success', plans: inUse, subscription: activeSubscription } },
    付款6_用余额购买订阅: { scene: monday, account: { ...sidebarAccount, balance: '300.00' }, data: { balance: 300, method: 'balance' } },
  },
  draw: (look, context) => <SubscriptionPreview look={look} context={context} />,
})
