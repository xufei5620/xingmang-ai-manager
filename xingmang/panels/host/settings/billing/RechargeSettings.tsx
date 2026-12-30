import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { BillingCapabilities, TopupInfo } from '../../../../core/billing-contract'
import { settingTarget } from '../../../app/settings-search-context'
import { useLatestRequest } from '../../latest-request'
import { createObservable } from '../../observable'
import { uiOk } from '../result'
import { RechargeCodeDialog } from '../../../pages/settings/recharge/RechargeCodeDialog'
import { RechargePage, type RechargeData } from '../../../pages/settings/recharge/RechargePage'
import { resolveTopupAmount, type AmountChoice, type TopupQuote } from '../../../pages/settings/recharge/recharge-view'
import { formatMoney } from '../../../pages/settings/records/money'
import { readResult } from '../../../pages/shared/read-result'
import { defineSettingsPage, type HostSettingsProps } from '../define'
import { settle, useLoaded } from '../use-loaded'
import { useKnownPrices } from './known-prices'
import { accountCurrency, pagePricedQuote, resolveTopupCurrency, toTopupMethods, toTopupQuote } from './mapping'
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

/** 核价失败后只保留一个供对照的数，不能再把它当作已核实的应付。 */
type Price = number | { status: 'failed' | 'loading'; previous?: number; message?: string; retryOnReconnect?: boolean }

/**
 * 预取、自己填的金额和付款前复核排同一队。一次只排下一档，刚选中的金额不必等整排。
 * `known` 是上次来这一页读到的，先照着显示，再逐个核对；付款前本来就会再核一次，不会照旧数下单。
 */
function createQuoteQueue(billing: HostSettingsProps['billing'], initial: TopupInfo | null, known: ReadonlyMap<number, number>) {
  const store = createObservable<{ info: TopupInfo | null; prices: ReadonlyMap<number, Price> }>({ info: initial, prices: known })
  const unchecked = new Set(known.keys())
  let tail = Promise.resolve()
  let reading: { amount: number; reconnected: boolean } | null = null

  function setPrice(amount: number, price: Price) {
    store.setState(({ info, prices }) => ({ info, prices: new Map(prices).set(amount, price) }))
  }

  function isChecked(amount: number) {
    const price = store.getState().prices.get(amount)
    return (typeof price === 'number' || price?.status === 'failed') && !unchecked.has(amount)
  }
  function enqueue<T>(request: () => Promise<T>) {
    const result = tail.then(request)
    tail = result.then(() => undefined, () => undefined)
    return result
  }
  async function fetchPrice(amount: number, current: () => boolean) {
    const answer = await readResult(() => billing.topup.quoteTopupAmount({ amount }))
    if (!current()) return null
    const value = answer.ok && answer.data.amount === amount ? answer.data.payableAmount : null
    if (value !== null && Number.isFinite(value) && value >= 0.01) {
      unchecked.delete(amount)
      return value
    }
    const last = store.getState().prices.get(amount)
    setPrice(amount, {
      status: 'failed',
      previous: typeof last === 'number' ? last : last?.previous,
      message: answer.ok ? undefined : answer.error.customerMessage,
      retryOnReconnect: !answer.ok && answer.error.code === 'NETWORK_ERROR' && answer.error.retryable,
    })
    return null
  }
  function read(amount: number, current: () => boolean, afterReconnect = false) {
    return enqueue(async () => {
      if (!current() || isChecked(amount)) return
      // 预取失败的旧档位，客户选中时再核一次。等待期间仍能看到上次的价格。
      const last = store.getState().prices.get(amount)
      if (typeof last === 'object' && last.status === 'failed' && last.previous !== undefined) setPrice(amount, last.previous)
      const active = { amount, reconnected: false }
      reading = active
      const price = await fetchPrice(amount, current)
      reading = null
      if (current() && price !== null) setPrice(amount, price)
      else if (current() && active.reconnected && !afterReconnect) retryFailed(amount, current)
    })
  }
  function retryFailed(amount: number, current: () => boolean) {
    const price = store.getState().prices.get(amount)
    if (typeof price !== 'object' || price.status !== 'failed' || !price.retryOnReconnect) return
    setPrice(amount, { ...price, status: 'loading' })
    void read(amount, current, true)
  }
  // 跟付款前核价共用队列，但只重新问价格，绝不重放队列里的付款操作。
  function reconnect(visible: ReadonlySet<number>, current: () => boolean) {
    if (reading && visible.has(reading.amount)) reading.reconnected = true
    for (const value of visible) retryFailed(value, current)
  }
  return { store, read, setPrice, isChecked, enqueue, fetchPrice, reconnect }
}

function useQuotes(billing: HostSettingsProps['billing'], initial: TopupInfo | null, siteId: BillingCapabilities['siteId'] | null, amount: number | null, custom: boolean) {
  const latest = useLatestRequest()
  const knownPrices = useKnownPrices()
  const queue = useMemo(() => {
    const known = knownPrices.current
    return createQuoteQueue(billing, initial, initial && known?.offer === JSON.stringify(initial) ? known.prices : new Map())
  }, [billing, initial, knownPrices])
  const { info, prices } = useSyncExternalStore(queue.store.subscribe, queue.store.getState, queue.store.getState)
  useEffect(() => {
    if (info) knownPrices.current = { offer: JSON.stringify(info), prices: new Map([...prices].flatMap(([value, price]) => typeof price === 'number' ? [[value, price]] : [])) }
  }, [info, prices, knownPrices])
  const methods = useMemo(() => info ? toTopupMethods(info, siteId) : [], [info, siteId])
  // 报价不分渠道，但按报价收的渠道都不收的金额（包括没有这种渠道时）不用问。
  const minimum = Math.max(info?.minTopup ?? 0, Math.min(...methods.filter(({ pricedOnPage }) => !pricedOnPage).map((method) => method.minimum)))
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
    if (amount === null || amount < minimum || queue.isChecked(amount)) return
    const current = latest.capture()
    if (!custom) {
      void queue.read(amount, current)
      return
    }
    const timer = setTimeout(() => void queue.read(amount, current), quoteDelayMs)
    return () => clearTimeout(timer)
  }, [amount, minimum, custom, queue, latest, info])
  useEffect(() => {
    const visible = new Set(amount === null ? amounts : [amount, ...amounts])
    const online = () => queue.reconnect(visible, latest.capture())
    window.addEventListener('online', online)
    return () => window.removeEventListener('online', online)
  }, [amount, amounts, queue, latest])

  function quoteFor(value: number, offer: TopupInfo): TopupQuote {
    const price = prices.get(value)
    const result = toTopupQuote(value, offer, typeof price === 'number' ? price : undefined, siteId)
    if (typeof price === 'object') return { ...result, ...price }
    return result.status === 'ready' && !queue.isChecked(value) ? { ...result, checking: true } : result
  }
  const tiers = new Map<number, TopupQuote>()
  if (info) {
    for (const value of amounts) tiers.set(value, quoteFor(value, info))
  }
  const quote: TopupQuote = info && amount !== null
    ? quoteFor(amount, info)
    : { status: 'loading', payableUnknown: siteId === 'api' && (info?.creditMultiplier === undefined || info.creditUnknownFrom === 0) }
  function retryQuote() {
    if (amount === null || amount < minimum) return
    const price = queue.store.getState().prices.get(amount)
    if (typeof price === 'object' && price.status === 'failed') queue.setPrice(amount, { ...price, status: 'loading' })
    void queue.read(amount, latest.capture())
  }
  function updateOffer(next: TopupInfo, value: number, price: number | null) {
    latest.invalidate()
    queue.store.setState(() => ({ info: next, prices: new Map(price === null ? [] : [[value, price]]) }))
  }
  return { info, amounts, methods, tiers, quote, retryQuote, queue, latest, updateOffer }
}

function stopPayment(customerMessage: string) {
  return { ok: false, error: { code: 'BACKEND_GUARD_BLOCKED', customerMessage, retryable: false } } as const
}

function RechargeSettings(props: HostSettingsProps<'payments'>) {
  const { billing, intent, openSection } = props
  const today = useToday()
  const load = useCallback(async () => {
    const [info, capabilities] = await Promise.all([billing.topup.getTopupInfo(), billing.getCapabilities()])
    if (!info.ok) return info
    if (!capabilities.ok) return capabilities
    return uiOk({ info: info.data, capabilities: capabilities.data })
  }, [billing])
  const { data: loaded, retry } = useLoaded(load, { retryOnReconnect: true })
  const { balance, read: readBalance, refresh: refreshBalance, failure: balanceFailure } = useBalance(billing)
  const loadOrders = useCallback(() => readRecentOrders(billing), [billing])
  const { data: orders, refresh: refreshOrders, refreshFailure: ordersFailure } = useLoaded(loadOrders, { retryOnReconnect: true })
  const locatingOrders = useContext(settingTarget)?.label === '充值记录'

  const initial = loaded.status === 'ready' ? loaded.value.info : null
  const siteId = loaded.status === 'ready' ? loaded.value.capabilities.siteId : null
  const prefill = intent?.kind === 'prefill-topup' ? intent : null
  const [picked, setPicked] = useState<PickedAmount | null>(null)
  const [pickedMethodId, setPickedMethodId] = useState(prefill?.methodId ?? null)
  const [code, setCode] = useState<CodeState | null>(null)
  const redeeming = useRef(false)

  const { choice, customAmount } = picked ?? (prefill && initial ? pickAmount(prefill.amount, initial.amountOptions) : { choice: null, customAmount: '' })
  const amount = resolveTopupAmount(choice, customAmount)
  const { info, amounts, methods, tiers: quotedTiers, quote: listedQuote, retryQuote, queue, latest, updateOffer } = useQuotes(billing, initial, siteId, amount, choice === 'custom')
  const method = pickedMethodId === null ? methods[0] : methods.find(({ id }) => id === pickedMethodId)
  const methodId = method?.id ?? null
  const pricedOnPage = method?.pricedOnPage === true
  const quote = pricedOnPage ? pagePricedQuote : listedQuote
  const tiers = pricedOnPage ? new Map(amounts.map((value) => [value, pagePricedQuote])) : quotedTiers
  const flow = usePaymentFlow(props, {
    siteId,
    methods: info?.paymentMethods ?? [],
    balance,
    today,
    readBalance,
    onPayAgainFrom(payment, canRetry) {
      if (payment.kind === 'subscription') return openSection('subscription')
      if (canRetry && payment.topupAmount !== null && payment.topupAmount === amount && payment.methodType === methodId && quote.status === 'ready') {
        return pay(payment.topupAmount, payment.methodType)
      }
      if (payment.topupAmount !== null && info) setPicked(pickAmount(payment.topupAmount, info.amountOptions))
      setPickedMethodId(payment.methodType)
      props.showToast({ text: '请重新选择充值金额和付款方式，核对后再付款。' })
    },
    refreshOrders,
  })

  const orderFailure = orders.status === 'failed' ? orders.message : ordersFailure
  const recentOrders = useMemo(
    () => (orders.status === 'ready' && !orderFailure && siteId ? toOrderRecords(orders.value, siteId, flow.openTradeNos).filter(({ kind }) => kind !== 'subscription') : []),
    [orders, orderFailure, siteId, flow.openTradeNos],
  )
  const data: RechargeData = !info || !siteId
    ? loaded.status === 'failed' ? loaded : { status: 'loading' }
    : { status: 'ready', amounts, tiers, minimum: info.minTopup, methods, supportsCodes: info.redemptionEnabled, recentOrders }

  function pay(value: number, paymentMethod: string) {
    if (!info || quote.status !== 'ready' || value !== amount || paymentMethod !== methodId) return
    // 默认勾选也代表客户这次的选择。刷新名单时保留渠道，撤掉了就等客户重选。
    setPickedMethodId(paymentMethod)
    const current = latest.capture()
    // 旧单确认、重新支付也要走到这一步才核价。赠送变化可能不影响报价。
    flow.pay(() => {
      // 排队期间上一单也可能到账并被关掉，入队前就要记下它。
      const previous = flow.controller.getState().payment
      return queue.enqueue(async () => {
        if (!current()) return stopPayment('充值信息已更新，请重新选择金额。')
        // 从点击到真正轮到这一笔，后台重读也可能已改价或失败。金额写在付款页上的渠道不按报价收，没有价可核。
        const listed = queue.store.getState().prices.get(value)
        if (!pricedOnPage && listed !== quote.payable) return stopPayment(typeof listed === 'number' ? '应付金额已变，请核对后重新付款。' : '暂时无法核对充值金额，请稍后重试。')
        // 报价可能排在其他档位后面，等这一档回来了再取规则。
        const price = pricedOnPage ? null : await queue.fetchPrice(value, current)
        if (!current() || (price === null && !pricedOnPage)) return stopPayment('暂时无法核对充值金额，请稍后重试。')
        // 确认变价后立即撤掉旧价，读活动失败、切页或旧单状态变化都不能让旧价回来。
        if (price !== null && price !== quote.payable) queue.setPrice(value, price)
        const fresh = await settle(() => billing.topup.getTopupInfo())
        if (!current()) return stopPayment('充值信息已更新，请重新选择金额。')
        if (!fresh.ok) {
          if (price !== null) queue.setPrice(value, { status: 'failed', previous: price === quote.payable ? price : undefined })
          return stopPayment('暂时无法核对充值金额，请稍后重试。')
        }
        const state = flow.controller.getState()
        if (state.open || state.payment !== previous) return stopPayment('订单状态已变化，请先核对上一笔付款。')
        const freshMethod = toTopupMethods(fresh.data, siteId).find((item) => item.id === paymentMethod)
        const provider = pricedOnPage ? 'stripe' : 'epay'
        const channel = (offer: TopupInfo) => offer.paymentMethods.find((item) => item.provider === provider && item.type === paymentMethod)
        const shown = channel(info)
        const checked = channel(fresh.data)
        const next = price === null ? pagePricedQuote : toTopupQuote(value, fresh.data, price, siteId)
        // 同名序号只在这张名单里有效。换序不算改名，站点增删同一个数字却必须重核。
        if (!freshMethod || !shown || !checked || shown.displayName !== checked.displayName
          || value < Math.max(fresh.data.minTopup, freshMethod.minimum) || shown.currency !== checked.currency
          || resolveTopupCurrency(info) !== resolveTopupCurrency(fresh.data)
          || next.credited !== quote.credited || next.bonus !== quote.bonus || next.payableUnknown !== quote.payableUnknown) {
          setPicked(pickAmount(value, fresh.data.amountOptions))
          updateOffer(fresh.data, value, price)
          return stopPayment('充值信息已变化，请核对后重新付款。')
        }
        if (price !== null && price !== quote.payable) return stopPayment('应付金额已变，请核对后重新付款。')
        const result = await billing.topup.createTopupPayment({ amount: value, paymentMethod })
        // 实付和报价不同时，站点已经建单，只是还没开付款窗。暂不支付后也要能在本页找到它。
        if (current() && (result.ok || result.error.code === 'BACKEND_GUARD_BLOCKED')) refreshOrders()
        if (current() && !result.ok && (result.error.code === 'BACKEND_GUARD_BLOCKED' || result.error.code === 'PAYMENT_METHOD_UNAVAILABLE')) retry()
        return result
      })
    })
  }

  async function redeem() {
    if (!code || code.busy || redeeming.current) return
    if (code.code === '') return setCode({ ...code, error: '请输入充值码' })
    redeeming.current = true
    const pending = { ...code, busy: true, error: null }
    setCode(pending)
    // 同一帧也可能关掉弹窗。回执只更新发起兑换的那一份，不能把旧弹窗再打开。
    function finish(next: CodeState) {
      setCode((shown) => shown === pending ? next : shown)
    }
    try {
      const result = await settle(() => billing.topup.redeemTopupCode({ code: code.code }))
      if (!result.ok) return finish({ ...code, error: result.error.customerMessage })
      const snapshot = await settle(() => billing.getBalance())
      const latest = snapshot.ok ? snapshot.data : null
      finish({ ...emptyCode, done: describeRedemption(result.data.quotaAdded, result.data.type, latest?.quotaPerUnit ?? null, latest?.displayAmount ?? null) })
      refreshOrders()
    } finally {
      redeeming.current = false
    }
  }

  return (
    <>
      <RechargePage
        data={data}
        orderStatus={locatingOrders ? orders.status : undefined}
        readFailure={balanceFailure || orderFailure}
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
        onQuoteChanged={() => props.showToast({ text: '应付金额已变，请核对后重新付款。' })}
        onPay={pay}
        onUseCode={() => setCode(emptyCode)}
        onShowOrders={() => openSection('orders')}
        onOpenOrder={({ number }) => openSection('orders', { kind: 'show-order', tradeNo: number })}
        onContinuePayment={flow.resume}
        onRetry={() => {
          if (loaded.status === 'ready' && methods.length > 0) {
            if (balanceFailure) void refreshBalance('if-idle')
            if (orderFailure) void refreshOrders('if-idle')
            return
          }
          if (!retry()) return
          refreshBalance()
          void refreshOrders('if-idle')
        }}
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
