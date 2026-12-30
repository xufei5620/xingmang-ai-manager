import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { BillingCapabilities, SubscriptionBillingPreference, SubscriptionPaymentInput, SubscriptionPlan, SubscriptionSelfSnapshot, TopupPaymentMethod } from '../../../../core/billing-contract'
import { useLatestRequest } from '../../latest-request'
import { balancePaymentId, SubscriptionPage, type PlanOption, type SubscriptionData } from '../../../pages/settings/subscription/SubscriptionPage'
import type { CurrentSubscription } from '../../../pages/settings/subscription/subscription-view'
import { defineSettingsPage, type HostSettingsProps } from '../define'
import { uiOk } from '../result'
import { settle, useLoaded } from '../use-loaded'
import { accountCurrency, listShownSubscriptions, planMethodId, toCurrentSubscription, toPlanOption } from './mapping'
import { readRecentOrders, toOrderRecords } from './orders-source'
import { balancePurchasesFor } from './payment-controller'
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
  readonly preferenceUnverified?: boolean
  readonly methods: readonly TopupPaymentMethod[]
}

function SubscriptionSettings(props: HostSettingsProps<'payments'>) {
  const { billing, showToast, openSection } = props
  const today = useToday()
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
  const purchases = balancePurchasesFor(props.domains.payments)
  const { placing, receipts } = useSyncExternalStore(purchases.subscribe, purchases.getState, purchases.getState)
  const [checked, setChecked] = useState(receipts)
  const latest = useLatestRequest()
  const read = useCallback(async () => {
    const current = latest.begin()
    const before = purchases.getState().receipts
    try {
      return await load()
    } finally {
      // 后台重读失败时 useLoaded 会保留旧列表。只有这次购买之后发出的读取才能结束等待。
      if (current()) setChecked(before)
    }
  }, [latest, load, purchases])
  const [checking, setChecking] = useState(false)
  const checkingNow = useRef(false)
  const onRefreshingChange = useCallback((busy: boolean) => {
    checkingNow.current = busy
    setChecking(busy)
  }, [])
  const { data: loaded, refresh, refreshFailure, refreshAfterWrite, retry } = useLoaded<SubscriptionSource, string>(read, { retryOnReconnect: true, onRefreshingChange })
  const { balance, read: readBalance, refresh: refreshBalance, failure: balanceFailure } = useBalance(billing)
  const loadOrders = useCallback(() => readRecentOrders(billing), [billing])
  const { data: orders, refresh: refreshOrders, refreshFailure: ordersFailure } = useLoaded(loadOrders, { retryOnReconnect: true })
  const refreshing = checked !== receipts
  useEffect(() => {
    if (!refreshing) return
    refresh()
    refreshOrders()
  }, [refreshing, refresh, refreshOrders])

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
  const [pendingPreference, setPendingPreference] = useState<SubscriptionBillingPreference | null>(null)
  const savingPreference = useRef(false)
  const preferenceRequest = useLatestRequest()

  const plan = plans.find(({ id }) => id === pickedPlanId) ?? plans[0] ?? null
  const methodId = plan?.paymentMethods.some(({ id }) => id === pickedMethodId) ? pickedMethodId : plan?.paymentMethods[0]?.id ?? null
  const flow = usePaymentFlow(props, {
    siteId: value?.capabilities.siteId ?? null,
    methods: value?.methods ?? [],
    balance,
    today,
    readBalance,
    findPlan: ({ planId }) => plans.find(({ id }) => id === String(planId)) ?? null,
    onPayAgainFrom(payment, canRetry) {
      if (payment.kind === 'topup') {
        return openSection('recharge', payment.topupAmount === null ? undefined : { kind: 'prefill-topup', amount: payment.topupAmount, methodId: payment.methodType })
      }
      const method = value?.methods.find(item => planMethodId(item) === methodId)
      if (canRetry && plan && Number(plan.id) === payment.planId && methodId && methodId !== balancePaymentId
        && method?.type === payment.methodType && !paying) return pay(plan, methodId)
      if (payment.planId !== null) setPickedPlanId(String(payment.planId))
      showToast({ text: '请重新选择套餐和付款方式，核对后再付款。' })
    },
    onSettled: () => { void refresh() },
    refreshOrders,
  })
  const paying = flow.state.placing || placing || refreshing
  const records = value?.self?.allSubscriptions ?? []
  // 同主进程核对余额购买的规则。重读成功也可能还只有上次买的同名套餐。
  const previousId = plan ? receipts.get(plan.id) : undefined
  const missingPurchase = plan !== null && previousId !== undefined && !records.some((record) => record.planId === Number(plan.id) && record.id > previousId)

  async function buyWithBalance(option: PlanOption) {
    const current = latest.capture()
    const lastId = records.reduce((max, record) => Math.max(max, record.id), 0)
    await purchases.run(checked, option.id, lastId, async () => {
      let purchased = false
      await flow.controller.clearPrevious(async () => {
        const result = await settle(() => billing.subscription.purchaseWithBalance({ planId: Number(option.id) }))
        purchased = result.ok
        // 已切页的由现在打开的订阅页读回执，不从旧页面发起查询或弹提示。
        if (!current()) return
        if (result.ok) showToast({ text: `${option.title} 已开通` })
        else {
          // 没收到结果的，主进程会把这一次摆成弹窗，不再另说一句。
          if (!flow.controller.getState().open) flow.controller.notifyFailure(result.error)
          refresh()
          refreshOrders()
        }
      })
      return purchased
    })
  }

  function pay(option: PlanOption, chosenId: string) {
    const state = purchases.getState()
    if (paying || state.placing || state.receipts !== checked) return
    if (chosenId === balancePaymentId) return void buyWithBalance(option)
    const method = value?.methods.find((item) => planMethodId(item) === chosenId)
    const input = method && buildSubscriptionPayment(Number(option.id), method)
    if (input) flow.pay(() => billing.subscription.createSubscriptionPayment(input))
  }

  async function changePreference(next: SubscriptionBillingPreference) {
    if (savingPreference.current || (!value?.preferenceUnverified && next === value?.self?.billingPreference)) return
    savingPreference.current = true
    const current = preferenceRequest.begin()
    setPendingPreference(next)
    const result = await settle(() => billing.subscription.updateBillingPreference({ preference: next }))
    savingPreference.current = false
    if (!current()) return
    setPendingPreference(null)
    if (!result.ok) {
      showToast({ text: result.error.customerMessage })
      // 没收到回执也可能已保存。回查失败时保留标记，直到读到新快照或客户明确改选成功。
      refreshAfterWrite((shown) => ({ ...shown, preferenceUnverified: true }))
      return
    }
    refreshAfterWrite((shown) => shown.self
      ? { ...shown, preferenceUnverified: false, self: { ...shown.self, billingPreference: result.data.billingPreference } }
      : shown)
  }

  const orderFailure = orders.status === 'failed' ? orders.message : ordersFailure
  const data: SubscriptionData = !value
    ? loaded.status === 'failed' ? loaded : { status: 'loading' }
    : {
        status: 'ready',
        plans,
        subscriptions,
        preference: value.capabilities.supportsSubscriptionPreference ? pendingPreference ?? value.self?.billingPreference ?? null : null,
        preferenceStatus: pendingPreference ? 'saving' : value.preferenceUnverified ? (checking ? 'checking' : 'unverified') : undefined,
        preferenceFailure: value.preferenceUnverified ? refreshFailure : undefined,
        recentOrders: orders.status === 'ready' && !orderFailure ? toOrderRecords(orders.value, value.capabilities.siteId, flow.openTradeNos).filter(({ kind }) => kind === 'subscription') : [],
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
        refreshing={refreshing}
        readFailure={balanceFailure || orderFailure || (value?.preferenceUnverified ? undefined : refreshFailure)}
        missingPurchase={missingPurchase}
        onSelectPlan={setPickedPlanId}
        onSelectPaymentMethod={setPickedMethodId}
        onPreferenceChange={(next) => void changePreference(next)}
        onPay={pay}
        onRecharge={() => openSection('recharge')}
        onShowOrders={() => openSection('orders')}
        onOpenOrder={({ number }) => openSection('orders', { kind: 'show-order', tradeNo: number })}
        onContinuePayment={flow.resume}
        onRetry={() => {
          if (value) {
            // 只挡住客户连点。扣费顺序写入后的核对仍然要取代在途的旧查询。
            if (!checkingNow.current && (value.preferenceUnverified || refreshFailure)) void refresh()
            if (balanceFailure) void refreshBalance()
            if (orderFailure) void refreshOrders()
            return
          }
          if (!retry()) return
          refreshBalance()
          refreshOrders()
        }}
      />
      {flow.dialog}
    </>
  )
}

export const subscriptionSettings = defineSettingsPage({ section: 'subscription', requires: ['payments'], Page: SubscriptionSettings })
