import { useCallback, useEffect, useMemo, useState } from 'react'
import type { TopupInfo } from '../../../../core/billing-contract'
import { uiOk } from '../../../../core/common'
import type { OrderRecord } from '../../../pages/settings/orders/orders-view'
import { RechargeCodeDialog } from '../../../pages/settings/recharge/RechargeCodeDialog'
import { RechargePage, type RechargeData } from '../../../pages/settings/recharge/RechargePage'
import { resolveTopupAmount, type AmountChoice, type TopupQuote } from '../../../pages/settings/recharge/recharge-view'
import { formatMoney } from '../../../pages/settings/records/money'
import { defineSettingsPage, type HostSettingsProps } from '../define'
import { settle, useLoaded } from '../use-loaded'
import { accountCurrency, resolveCreditedUsd, resolveTopupCurrency, toTopupMethods } from './mapping'
import { readRecentOrders, toOrderRecords } from './orders-source'
import { useToday } from './today'
import { useBalance } from './use-balance'
import { usePaymentFlow } from './use-payment'

const quoteDelayMs = 300

export interface PickedAmount {
  readonly choice: AmountChoice | null
  readonly customAmount: string
}

/** 档位里有就选那一档，没有就填进自定义。 */
export function pickAmount(amount: number, options: readonly number[]): PickedAmount {
  return options.includes(amount) ? { choice: amount, customAmount: '' } : { choice: 'custom', customAmount: String(amount) }
}

/** 充进去的数是账号的原始单位，按账号自己的换算折成美元；换不出来就只说余额已更新。 */
export function describeRedemption(quotaAdded: number, type: string | undefined, quotaPerUnit: number | null, balance: number | null): string {
  const now = balance === null ? '' : `，当前余额 ${formatMoney(balance, accountCurrency)}`
  if (type === 'subscription') return '订阅已生效'
  if (type === 'concurrency') return '已生效'
  const added = quotaPerUnit && quotaPerUnit > 0 && quotaAdded > 0 ? quotaAdded / quotaPerUnit : null
  return added === null ? `余额已更新${now}` : `${formatMoney(added, accountCurrency)} 已到账${now}`
}

interface CodeState {
  readonly code: string
  readonly busy: boolean
  readonly error: string | null
  readonly done: string | null
}

const emptyCode: CodeState = { code: '', busy: false, error: null, done: null }

function useQuote(billing: HostSettingsProps['billing'], info: TopupInfo | null, amount: number | null): { readonly quote: TopupQuote; retry(): void } {
  const [answer, setAnswer] = useState<{ readonly amount: number; readonly quote: TopupQuote } | null>(null)
  const [attempt, setAttempt] = useState(0)
  const minimum = info?.minTopup ?? 0
  const creditMultiplier = info?.creditMultiplier
  useEffect(() => {
    if (amount === null || amount < minimum || info === null) return undefined
    let current = true
    setAnswer(null)
    const timer = setTimeout(() => {
      void settle(() => billing.topup.quoteTopupAmount({ amount })).then((result) => {
        if (!current) return
        setAnswer({
          amount,
          quote: result.ok && result.data.amount === amount
            ? { status: 'ready', payable: result.data.payableAmount, credited: resolveCreditedUsd(amount, creditMultiplier) }
            : { status: 'failed' },
        })
      })
    }, quoteDelayMs)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [billing, info, amount, minimum, creditMultiplier, attempt])
  const retry = useCallback(() => setAttempt((current) => current + 1), [])
  // 金额刚改、上一次的报价还没清掉的那一下，也不拿旧的数给客户看。
  return { quote: answer?.amount === amount && answer ? answer.quote : { status: 'loading' }, retry }
}

function RechargeSettings(props: HostSettingsProps<'payments'>) {
  const { billing, intent, showToast, openSection } = props
  const today = useToday()
  const { balance, read: readBalance } = useBalance(billing)
  const load = useCallback(async () => {
    const [info, capabilities] = await Promise.all([billing.topup.getTopupInfo(), billing.getCapabilities()])
    if (!info.ok) return info
    if (!capabilities.ok) return capabilities
    return uiOk({ info: info.data, capabilities: capabilities.data })
  }, [billing])
  const { data: loaded, retry } = useLoaded(load)
  const loadOrders = useCallback(() => readRecentOrders(billing), [billing])
  const { data: orders, refresh: refreshOrders } = useLoaded(loadOrders)

  const info = loaded.status === 'ready' ? loaded.value.info : null
  const siteId = loaded.status === 'ready' ? loaded.value.capabilities.siteId : null
  const methods = useMemo(() => (info ? toTopupMethods(info) : []), [info])
  const prefill = intent?.kind === 'prefill-topup' ? intent : null
  const [picked, setPicked] = useState<PickedAmount | null>(null)
  const [pickedMethodId, setPickedMethodId] = useState(prefill?.methodId ?? null)
  const [code, setCode] = useState<CodeState | null>(null)

  const { choice, customAmount } = picked ?? (prefill && info ? pickAmount(prefill.amount, info.amountOptions) : { choice: null, customAmount: '' })
  const methodId = methods.some(({ id }) => id === pickedMethodId) ? pickedMethodId : methods[0]?.id ?? null
  const amount = resolveTopupAmount(choice, customAmount)
  const { quote, retry: retryQuote } = useQuote(billing, info, amount)
  const flow = usePaymentFlow(props, {
    balance,
    today,
    readBalance,
    onPayAgainFrom(payment) {
      if (payment.kind === 'subscription') return openSection('subscription')
      if (payment.topupAmount !== null && info) setPicked(pickAmount(payment.topupAmount, info.amountOptions))
      setPickedMethodId(payment.methodType)
    },
    onSettled: refreshOrders,
  })

  const recentOrders = useMemo(
    () => (orders.status === 'ready' && siteId ? toOrderRecords(orders.value, siteId).filter(({ kind }) => kind !== 'subscription') : []),
    [orders, siteId],
  )
  const data: RechargeData = !info || !siteId
    ? { status: loaded.status === 'failed' ? 'failed' : 'loading' }
    : { status: 'ready', amounts: info.amountOptions, minimum: info.minTopup, methods, supportsCodes: info.redemptionEnabled, recentOrders }

  async function redeem() {
    if (!code || code.busy) return
    if (code.code === '') return setCode({ ...code, error: '请输入充值码' })
    setCode({ ...code, busy: true, error: null })
    const result = await settle(() => billing.topup.redeemTopupCode({ code: code.code }))
    if (!result.ok) return setCode({ ...code, busy: false, error: result.error.customerMessage })
    const snapshot = await settle(() => billing.getBalance())
    const latest = snapshot.ok ? snapshot.data : null
    setCode({ ...emptyCode, done: describeRedemption(result.data.quotaAdded, result.data.type, latest?.quotaPerUnit ?? null, latest?.displayAmount ?? null) })
    refreshOrders()
  }

  function continuePayment(order: OrderRecord) {
    const { payment } = flow.controller.getState()
    if (payment?.tradeNo === order.number) return flow.controller.resume()
    const original = orders.status === 'ready' ? orders.value.find(({ tradeNo }) => tradeNo === order.number) : undefined
    if (!original || !info) return
    setPicked(pickAmount(original.amount, info.amountOptions))
    setPickedMethodId(original.paymentMethod)
    showToast({ text: '原支付页面已关闭，请确认金额后重新支付' })
  }

  return (
    <>
      <RechargePage
        data={data}
        today={today}
        amountCurrency={info ? resolveTopupCurrency(info) : accountCurrency}
        balance={balance}
        balanceCurrency={accountCurrency}
        choice={choice}
        customAmount={customAmount}
        methodId={methodId}
        quote={quote}
        paying={flow.state.placing}
        onChoose={(next) => setPicked({ choice: next, customAmount: next === 'custom' ? customAmount : '' })}
        onCustomAmountChange={(text) => setPicked({ choice: 'custom', customAmount: text })}
        onSelectMethod={setPickedMethodId}
        onRetryQuote={retryQuote}
        onPay={(value, paymentMethod) => flow.pay(() => billing.topup.createTopupPayment({ amount: value, paymentMethod }))}
        onUseCode={() => setCode(emptyCode)}
        onShowOrders={() => openSection('orders')}
        onOpenOrder={({ number }) => openSection('orders', { kind: 'show-order', tradeNo: number })}
        onContinuePayment={continuePayment}
        onRetry={retry}
      />
      {flow.dialog}
      {code && (
        <RechargeCodeDialog
          code={code.code}
          busy={code.busy}
          error={code.error}
          done={code.done}
          onChange={(value) => setCode({ ...code, code: value, error: null })}
          onSubmit={() => void redeem()}
          onUseAnother={() => setCode(emptyCode)}
          onClose={() => setCode(null)}
        />
      )}
    </>
  )
}

export const rechargeSettings = defineSettingsPage({ section: 'recharge', requires: ['payments'], Page: RechargeSettings })
