import { useCallback, useEffect, useMemo, useState } from 'react'
import type { BillingCapabilities, SubscriptionBillingPreference, SubscriptionPaymentInput, SubscriptionPlan, SubscriptionSelfSnapshot, TopupPaymentMethod } from '../../../../core/billing-contract'
import { uiOk } from '../../../../core/common'
import type { OrderRecord } from '../../../pages/settings/orders/orders-view'
import { balancePaymentId, SubscriptionPage, type PlanOption, type SubscriptionData } from '../../../pages/settings/subscription/SubscriptionPage'
import type { CurrentSubscription } from '../../../pages/settings/subscription/subscription-view'
import { defineSettingsPage, type HostSettingsProps } from '../define'
import { settle, useLoaded } from '../use-loaded'
import { accountCurrency, listShownSubscriptions, planMethodId, toCurrentSubscription, toPlanOption } from './mapping'
import { readRecentOrders, toOrderRecords } from './orders-source'
import { useToday } from './today'
import { useBalance } from './use-balance'
import { usePaymentFlow } from './use-payment'

/** 只有易支付这一类要带上具体哪种方式，其余渠道认渠道名就够。 */
export function buildSubscriptionPayment(planId: number, method: Pick<TopupPaymentMethod, 'provider' | 'type'>): SubscriptionPaymentInput | null {
  if (method.provider === 'waffo') return null
  return method.provider === 'epay' ? { planId, provider: 'epay', paymentMethod: method.type } : { planId, provider: method.provider }
}

interface SubscriptionSource {
  readonly capabilities: BillingCapabilities
  readonly plans: readonly SubscriptionPlan[]
  readonly self: SubscriptionSelfSnapshot | null
  readonly methods: readonly TopupPaymentMethod[]
}

function SubscriptionSettings(props: HostSettingsProps<'payments'>) {
  const { billing, showToast, openSection } = props
  const today = useToday()
  const { balance, read: readBalance } = useBalance(billing)
  const load = useCallback(async () => {
    const capabilities = await billing.getCapabilities()
    if (!capabilities.ok) return capabilities
    if (!capabilities.data.supportsSubscriptions) return uiOk({ capabilities: capabilities.data, plans: [], self: null, methods: [] })
    const [plans, self, info] = await Promise.all([billing.subscription.listPlans(), billing.subscription.getSelf(), billing.topup.getTopupInfo()])
    if (!plans.ok) return plans
    if (!self.ok) return self
    if (!info.ok) return info
    return uiOk({ capabilities: capabilities.data, plans: plans.data, self: self.data, methods: info.data.paymentMethods })
  }, [billing])
  const { data: loaded, refresh, retry } = useLoaded<SubscriptionSource, string>(load)
  const loadOrders = useCallback(() => readRecentOrders(billing), [billing])
  const { data: orders, refresh: refreshOrders } = useLoaded(loadOrders)

  const value = loaded.status === 'ready' ? loaded.value : null
  const plans = useMemo(() => {
    if (!value) return []
    const { siteId } = value.capabilities
    const subscribed = (value.self?.activeSubscriptions.length ?? 0) > 0
    return value.plans.flatMap((plan): PlanOption[] => {
      const option = toPlanOption({ plan, methods: value.methods, siteId, subscribed, now: new Date(`${today}T12:00:00`) })
      return option ? [option] : []
    })
  }, [value, today])
  const subscriptions = useMemo(
    () => (value?.self ? listShownSubscriptions(value.self.activeSubscriptions, value.self.allSubscriptions).flatMap((record): CurrentSubscription[] => {
      const current = toCurrentSubscription(record, value.plans)
      return current ? [current] : []
    }) : []),
    [value],
  )
  const [pickedPlanId, setPickedPlanId] = useState<string | null>(null)
  const [pickedMethodId, setPickedMethodId] = useState<string | null>(null)
  const [buying, setBuying] = useState(false)
  const [preference, setPreference] = useState<SubscriptionBillingPreference | null>(null)
  useEffect(() => setPreference(null), [value])

  const plan = plans.find(({ id }) => id === pickedPlanId) ?? plans[0] ?? null
  const methodId = plan?.paymentMethods.some(({ id }) => id === pickedMethodId) ? pickedMethodId : plan?.paymentMethods[0]?.id ?? null
  const flow = usePaymentFlow(props, {
    balance,
    today,
    readBalance,
    findPlan: ({ planId }) => plans.find(({ id }) => id === String(planId)) ?? null,
    onPayAgainFrom(payment) {
      if (payment.kind === 'topup') {
        openSection('recharge', payment.topupAmount === null ? undefined : { kind: 'prefill-topup', amount: payment.topupAmount, methodId: payment.methodType })
      } else if (payment.planId !== null) setPickedPlanId(String(payment.planId))
    },
    onSettled() {
      refresh()
      refreshOrders()
    },
  })
  const paying = buying || flow.state.placing

  async function buyWithBalance(option: PlanOption) {
    setBuying(true)
    const result = await settle(() => billing.subscription.purchaseWithBalance({ planId: Number(option.id) }))
    setBuying(false)
    showToast({ text: result.ok ? `${option.title} 已开通` : result.error.customerMessage })
    // 没成也重读：可能是价格刚改过，或者其实已经扣了。
    refresh()
    refreshOrders()
  }

  function pay(option: PlanOption, chosenId: string) {
    if (paying) return
    if (chosenId === balancePaymentId) return void buyWithBalance(option)
    const method = value?.methods.find((item) => planMethodId(item) === chosenId)
    const input = method && buildSubscriptionPayment(Number(option.id), method)
    if (input) flow.pay(() => billing.subscription.createSubscriptionPayment(input))
  }

  async function changePreference(next: SubscriptionBillingPreference) {
    setPreference(next)
    const result = await settle(() => billing.subscription.updateBillingPreference({ preference: next }))
    if (!result.ok) showToast({ text: result.error.customerMessage })
    refresh()
  }

  function continuePayment(order: OrderRecord) {
    if (flow.controller.getState().payment?.tradeNo === order.number) flow.controller.resume()
    else showToast({ text: '原支付页面已关闭，请选择套餐后重新支付' })
  }

  const data: SubscriptionData = !value
    ? { status: loaded.status === 'failed' ? 'failed' : 'loading' }
    : {
        status: 'ready',
        plans,
        subscriptions,
        preference: value.capabilities.supportsSubscriptionPreference ? preference ?? value.self?.billingPreference ?? null : null,
        recentOrders: orders.status === 'ready' ? toOrderRecords(orders.value, value.capabilities.siteId).filter(({ kind }) => kind === 'subscription') : [],
      }
  return (
    <>
      <SubscriptionPage
        data={data}
        today={today}
        quotaCurrency={accountCurrency}
        balance={balance}
        selectedPlanId={plan?.id ?? null}
        paymentMethodId={methodId}
        paying={paying}
        onSelectPlan={setPickedPlanId}
        onSelectPaymentMethod={setPickedMethodId}
        onPreferenceChange={(next) => void changePreference(next)}
        onPay={pay}
        onRecharge={() => openSection('recharge')}
        onShowOrders={() => openSection('orders')}
        onOpenOrder={({ number }) => openSection('orders', { kind: 'show-order', tradeNo: number })}
        onContinuePayment={continuePayment}
        onRetry={retry}
      />
      {flow.dialog}
    </>
  )
}

export const subscriptionSettings = defineSettingsPage({ section: 'subscription', requires: ['payments'], Page: SubscriptionSettings })
