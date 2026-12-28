import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { TopupInfo } from '../../../../core/billing-contract'
import { useLatestRequest } from '../../latest-request'
import { createObservable } from '../../observable'
import { uiOk } from '../result'
import { RechargeCodeDialog } from '../../../pages/settings/recharge/RechargeCodeDialog'
import { RechargePage, type RechargeData } from '../../../pages/settings/recharge/RechargePage'
import { resolveTopupAmount, type AmountChoice, type TopupQuote } from '../../../pages/settings/recharge/recharge-view'
import { formatMoney } from '../../../pages/settings/records/money'
import { defineSettingsPage, type HostSettingsProps } from '../define'
import { settle, useLoaded } from '../use-loaded'
import { accountCurrency, resolveTopupCurrency, toTopupMethods, toTopupQuote } from './mapping'
import { readRecentOrders, toOrderRecords } from './orders-source'
import { useToday } from './today'
import { useBalance } from './use-balance'
import { usePaymentFlow } from './use-payment'

const quoteDelayMs = 500
const maxPresetQuotes = 16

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

/** 预取、自己填的金额和付款前复核排同一队。一次只排下一档，刚选中的金额不必等整排。 */
function createQuoteQueue(billing: HostSettingsProps['billing']) {
  const prices = createObservable<ReadonlyMap<number, number | 'failed'>>(new Map())
  let tail = Promise.resolve()

  function read(amount: number, current: () => boolean, fresh = false) {
    const result = tail.then(async () => {
      if (!current()) return null
      const cached = prices.getState().get(amount)
      if (!fresh && cached !== undefined) return cached
      const answer = await settle(() => billing.topup.quoteTopupAmount({ amount }))
      if (!current()) return null
      const value = answer.ok && answer.data.amount === amount ? answer.data.payableAmount : null
      const price = value !== null && Number.isFinite(value) && value >= 0.01 ? value : 'failed'
      prices.setState((old) => new Map(old).set(amount, price))
      return price
    })
    tail = result.then(() => undefined)
    return result
  }
  return { prices, read }
}

function useQuotes(billing: HostSettingsProps['billing'], info: TopupInfo | null, amount: number | null, custom: boolean) {
  const latest = useLatestRequest()
  const queue = useMemo(() => createQuoteQueue(billing), [billing, info])
  const prices = useSyncExternalStore(queue.prices.subscribe, queue.prices.getState, queue.prices.getState)
  const methods = useMemo(() => info ? toTopupMethods(info) : [], [info])
  // 报价不分渠道，但所有渠道都不收的金额（包括没有渠道时）不用问。
  const minimum = Math.max(info?.minTopup ?? 0, Math.min(...methods.map((method) => method.minimum)))
  const amounts = useMemo(() => [...new Set(info?.amountOptions)], [info])
  useEffect(() => {
    const current = latest.begin()
    async function preload() {
      const presets = amounts.filter((value) => value >= minimum && value > 0 && Number.isSafeInteger(value))
      for (const value of presets.slice(0, maxPresetQuotes)) {
        if (!current()) break
        await queue.read(value, current)
      }
    }
    void preload()
    return latest.invalidate
  }, [amounts, minimum, queue, latest])
  useEffect(() => {
    if (amount === null || amount < minimum || queue.prices.getState().has(amount)) return
    const current = latest.capture()
    if (!custom) {
      void queue.read(amount, current)
      return
    }
    const timer = setTimeout(() => void queue.read(amount, current), quoteDelayMs)
    return () => clearTimeout(timer)
  }, [amount, minimum, custom, queue, latest])

  const tiers = new Map<number, TopupQuote>()
  if (info) {
    for (const value of amounts) tiers.set(value, toTopupQuote(value, info, prices.get(value)))
  }
  const quote: TopupQuote = info && amount !== null ? toTopupQuote(amount, info, prices.get(amount)) : { status: 'loading' }
  function retryQuote() {
    if (amount === null || queue.prices.getState().get(amount) !== 'failed') return
    queue.prices.setState((old) => {
      const next = new Map(old)
      next.delete(amount)
      return next
    })
    void queue.read(amount, latest.capture())
  }
  function recheck(value: number) {
    const current = latest.capture()
    return { current, readPrice: () => queue.read(value, current, true) }
  }
  return { amounts, methods, tiers, quote, retryQuote, recheck }
}

function stopPayment(customerMessage: string) {
  return { ok: false, error: { code: 'BACKEND_GUARD_BLOCKED', customerMessage, retryable: false } } as const
}

function RechargeSettings(props: HostSettingsProps<'payments'>) {
  const { billing, intent, openSection } = props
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
  const prefill = intent?.kind === 'prefill-topup' ? intent : null
  const [picked, setPicked] = useState<PickedAmount | null>(null)
  const [pickedMethodId, setPickedMethodId] = useState(prefill?.methodId ?? null)
  const [code, setCode] = useState<CodeState | null>(null)

  const { choice, customAmount } = picked ?? (prefill && info ? pickAmount(prefill.amount, info.amountOptions) : { choice: null, customAmount: '' })
  const amount = resolveTopupAmount(choice, customAmount)
  const { amounts, methods, tiers, quote, retryQuote, recheck } = useQuotes(billing, info, amount, choice === 'custom')
  const methodId = methods.some(({ id }) => id === pickedMethodId) ? pickedMethodId : methods[0]?.id ?? null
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
    () => (orders.status === 'ready' && siteId ? toOrderRecords(orders.value, siteId, flow.openTradeNo).filter(({ kind }) => kind !== 'subscription') : []),
    [orders, siteId, flow.openTradeNo],
  )
  const data: RechargeData = !info || !siteId
    ? { status: loaded.status === 'failed' ? 'failed' : 'loading' }
    : { status: 'ready', amounts, tiers, minimum: info.minTopup, methods, supportsCodes: info.redemptionEnabled, recentOrders }

  function pay(value: number, paymentMethod: string) {
    if (!info || quote.status !== 'ready' || value !== amount || paymentMethod !== methodId) return
    const { current, readPrice } = recheck(value)
    // 旧单确认、重新支付也要走到这一步才核价。报价只负责人民币，赠送变化可能不影响它。
    flow.pay(async () => {
      if (!current()) return stopPayment('充值信息已更新，请重新选择金额。')
      const previous = flow.controller.getState().payment
      const [fresh, price] = await Promise.all([
        settle(() => billing.topup.getTopupInfo()),
        readPrice(),
      ])
      if (!current()) return stopPayment('充值信息已更新，请重新选择金额。')
      const state = flow.controller.getState()
      if (state.open || state.payment !== previous) return stopPayment('订单状态已变化，请先核对上一笔付款。')
      if (!fresh.ok || typeof price !== 'number') return stopPayment('暂时无法核对充值金额，请稍后重试。')
      const method = toTopupMethods(fresh.data).find((item) => item.id === paymentMethod)
      const next = toTopupQuote(value, fresh.data, price)
      if (!method || value < Math.max(fresh.data.minTopup, method.minimum)
        || resolveTopupCurrency(info) !== resolveTopupCurrency(fresh.data)
        || next.credited !== quote.credited || next.bonus !== quote.bonus) {
        setPicked(pickAmount(value, fresh.data.amountOptions))
        retry()
        return stopPayment('充值信息已变化，请核对后重新付款。')
      }
      if (price !== quote.payable) return stopPayment('应付金额已变，请核对后重新付款。')
      return billing.topup.createTopupPayment({ amount: value, paymentMethod })
    })
  }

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
        onPay={pay}
        onUseCode={() => setCode(emptyCode)}
        onShowOrders={() => openSection('orders')}
        onOpenOrder={({ number }) => openSection('orders', { kind: 'show-order', tradeNo: number })}
        onContinuePayment={flow.resume}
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
