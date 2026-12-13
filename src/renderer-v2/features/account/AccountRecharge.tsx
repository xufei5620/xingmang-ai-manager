import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Check, CreditCard, Gift, HelpCircle, Info, ReceiptText, RefreshCw, TriangleAlert, Wallet, X, XCircle, Zap } from 'lucide-react'
import {
  BrandIcon,
  Button,
  Card,
  Dialog,
  Empty,
  Input,
  ListRow,
  Notice,
  Pill,
  SearchInput,
  Segment,
  Skeleton,
} from '../../ui'
import { AnimatedMoney, type NumberFlowFormat } from '../../ui/motion'
import {
  dollars,
  errorMessage,
  FailureReason,
  ListReadFailure,
  Pagination,
  PlaceholderBar,
  RelativeTime,
  ResultNotice,
  useOperation,
  useRefreshRequest,
  useReloadWhenShown,
} from '../../business-common'
import { useAccountRead } from './use-account-read'
import { usePaymentOrders } from './use-payment-orders'
import { useSharedSubscription } from '../app/balance-context'
import { quotaWindowStale, subscriptionActiveAt, subscriptionMoney, subscriptionQuota } from '../../../../electron/subscription-summary'
import { billingOptions } from '../../registry/business'
import { accountScope, accountSiteId, accountSupports } from '../../account-context'
import type { V2Bridge } from '../../types'
import type {
  AccountBalance,
  AccountSessionState,
  AccountSubscriptionBillingPreference,
  AccountSubscriptionPlan,
  AccountTopupAmountQuote,
  AccountTopupInfo,
} from '../../../../electron/ipc-contract'
import { useLatestRequest } from '../../latest-request'
import { buildBalanceRunway } from '../app/balance-runway'
import { offlineActionMessage } from '../shell/online-status'
import { useOnlineStatus } from '../shell/useOnlineStatus'
import type { AccountSummary } from './AccountOverview'
import { shortDate } from './account-center'
import { paymentMethodLabel } from './payment-method-label'
import { creditedMoney, describeTopupTier, isQuotableAmount, payableSymbol, sameTopupInfo, useTopupQuotes } from './topup-tier'
import {
  balancePurchaseLine,
  balancePurchaseShortfallUsd,
  billingPreferenceNote,
  buildSubscriptionPaymentInput,
  evaluateTopupCheckout,
  followPurchasePlan,
  invoicePortalOpenedText,
  invoicePortalOpenFailed,
  nextTopupBonusIncentive,
  orderPaidText,
  ordersSearchEmpty,
  shortfallTopupAmount,
  topupBonusIncentiveText,
  orderStateFor,
  orderTail,
  orderTitle,
  paymentTerminalBody,
  paymentTerminalPresentation,
  planDurationText,
  planPriceText,
  planSubscription,
  planTermText,
  planUsageText,
  purchaseMethodFor,
  purchasePlanNotice,
  rechargeRunwayText,
  redeemSuccessText,
  resetTopupQuoteForMethod,
  subscriptionPaymentMethods,
  subscriptionResetSuffix,
  subscriptionStateFor,
  subscriptionToolsNotice,
  topupAmountError,
  topupCreditedUsd,
  topupGift,
  validateTopupAmount,
  topupPaymentMethods,
} from './recharge'
import './account.css'

type PaymentMethod = AccountTopupInfo['paymentMethods'][number]
type Plan = AccountSubscriptionPlan

function paymentBrand(method: Pick<PaymentMethod, 'provider' | 'type'>) {
  return method.provider === 'stripe'
    ? 'stripe'
    : /ali/i.test(method.type)
      ? 'alipay'
      : /wechat|wxpay/i.test(method.type)
        ? 'wechat'
        : null
}

/** 付款方式前面的渠道小标。没有现成标志的渠道（QQ 钱包、Creem、Waffo 这类）画中性的银行卡，跟「余额支付」那颗钱包一样大：
 * 问号在这套界面里是「帮助」，摆在付钱的地方像出了错，客户会犹豫这个渠道靠不靠谱。 */
export function PaymentMethodIcon({ method }: { method: Pick<PaymentMethod, 'provider' | 'type'> }) {
  const brand = paymentBrand(method)
  return brand ? <BrandIcon tool={brand} size={22} /> : <CreditCard size={16} />
}

interface PayChoice {
  value: string
  label: string
  description: ReactNode
  leading: ReactNode
  disabled?: boolean
}

/** 付款方式的单选卡（充值表单两列、买套餐弹窗一列）：一个圆点、渠道标志、名字和下面一句小字。 */
function PayChoices({ name, choices, value, onChange, stacked }: { name: string; choices: PayChoice[]; value: string; onChange: (value: string) => void; stacked?: boolean }) {
  return (
    <div role="radiogroup" aria-label="支付方式" className={`v2-recharge-pay${stacked ? ' is-stacked' : ''}`}>
      {choices.map((choice) => (
        // 整张卡上盖着那颗透明的单选框，悬停看全名的 title 只能挂在卡上（名字太长时省略）。
        <label className={`v2-recharge-pay-option${value === choice.value ? ' is-selected' : ''}${choice.disabled ? ' is-disabled' : ''}`} key={choice.value} title={choice.label}>
          <input
            type="radio"
            aria-label={choice.label}
            name={name}
            value={choice.value}
            checked={value === choice.value}
            disabled={choice.disabled}
            onChange={() => onChange(choice.value)}
          />
          <span className="v2-recharge-radio" aria-hidden="true" />
          <span className="v2-recharge-pay-icon" aria-hidden="true">{choice.leading}</span>
          <span className="v2-recharge-pay-copy">
            <strong>{choice.label}</strong>
            <small>{choice.description}</small>
          </span>
        </label>
      ))}
    </div>
  )
}

function channelChoice(method: PaymentMethod): PayChoice {
  return {
    value: method.type,
    label: paymentMethodLabel(method),
    description: method.provider === 'epay' ? '人民币支付，实付以渠道页面为准' : '支付金额以渠道页面为准',
    leading: <PaymentMethodIcon method={method} />,
  }
}

function Row({ label, children, testId }: { label: string; children: ReactNode; testId?: string }) {
  return <div className="v2-acct-kv" data-testid={testId}><span>{label}</span>{children}</div>
}

// 切回充值页时，上次读充值信息不到这么久就不重读（见 AccountRecharge 里的说明）。
const rechargeReloadAfterMs = 60_000
const resultIcons = { ok: Check, warn: TriangleAlert, bad: X, neutral: Info } as const
// 充值页的到账与实付金额沿用 topup-tier.ts 规范：不加千分位，与余额 dollars() 区分。
const noGroupingFormat: NumberFlowFormat = { useGrouping: false }

/** 到账金额的小数位数：整数不带小数，其余保留两位小数（与 creditedMoney 对齐）。 */
export function topupCreditedDecimals(value: number): number {
  return Number.isInteger(value) ? 0 : 2
}

/** 充值成功回流态使用的动态 SVG 打钩徽章（减动效模式下静止呈现）。 */
export function SuccessCheckBadge() {
  return (
    <svg className="v2-recharge-check-svg" viewBox="0 0 24 24" aria-hidden="true" data-testid="account-payment-success-check">
      <circle className="v2-recharge-check-ring" cx="12" cy="12" r="9.5" />
      <path className="v2-recharge-check-path" d="M7.5 12.5 L10.8 15.8 L16.8 9" />
    </svg>
  )
}

export function AccountRecharge({
  api,
  balance,
  session,
  summary,
  changed,
  refresh,
  refreshRequest,
  subscriptionApplication,
  subscriptionActivated,
  subscriptionPurchased,
  openOrders,
  openHelp,
  openHealth,
  onPaymentChange,
  presetAmount,
  presetRequest,
  shown,
}: {
  api: V2Bridge
  /** 余额读不到时为 null：卡头不写「当前余额」，右栏不写「充值后余额」，充值照常能用。 */
  balance: AccountBalance | null
  session: AccountSessionState
  /** 和首页同源的近 7 天花费、能扣的订阅：右栏「按最近用量」据此算；缺省 = 不写那一行。 */
  summary?: AccountSummary
  changed: () => void
  refresh: () => void
  /** 页头「刷新」点名到这一页时加一。 */
  refreshRequest?: number
  subscriptionApplication?: { pending?: boolean; error?: string; group?: string; switched: string[]; current: string[] } | null
  subscriptionActivated?: (group?: string) => Promise<void>
  subscriptionPurchased?: () => void
  openOrders?: (order: string | null) => void
  openHelp?: () => void
  /** 去「检查」页；缺省 = 工具没换过去时不给「前往检查页」。 */
  openHealth?: () => void
  /** 支付窗口开着的那一单（没有为 null）：「我的订单」那一行据此写「支付窗口开着」。 */
  onPaymentChange?: (tradeNo: string | null) => void
  presetAmount?: number
  presetRequest?: number
  /** 这一页正摆在客户眼前（个人中心在前台、停在「充值与订阅」）；缺省 = 切回来不重读（旧行为）。 */
  shown?: boolean
}) {
  // 充值信息和订阅分开读：订阅那边出错只影响「我的订阅」「订阅套餐」「扣费顺序」，
  // 读到充值信息就能充值。
  const infoReadAt = useRef(0)
  const loadInfo = useCallback(() => {
    infoReadAt.current = Date.now()
    return api.getAccountTopupInfo()
  }, [api])
  const info = useAccountRead(loadInfo)
  const shared = useSharedSubscription()
  const sharedCache = shared?.cache
  const sharedScope = shared?.scope
  const pageLoaded = useRef(false)
  const loadSubscriptions = useCallback(async () => {
    if (sharedCache && sharedScope) {
      try { return await sharedCache.readPage(sharedScope, pageLoaded.current) }
      finally { pageLoaded.current = true }
    }
    const [plans, subscriptions] = await Promise.all([
      api.getAccountSubscriptionPlans(),
      api.getAccountSubscriptionSelf(),
    ])
    return { plans, subscriptions }
  }, [api, sharedCache, sharedScope])
  const subscriptions = useAccountRead(loadSubscriptions)
  const self = shared ? shared.snapshot?.self : subscriptions.data?.subscriptions
  const readFailed = Boolean(subscriptions.error || shared?.snapshot?.failed)
  function reloadAll() {
    void info.reload()
    void subscriptions.reload()
  }
  useRefreshRequest(refreshRequest, reloadAll)
  // 档位、赠送、订阅价都在后台改，这一页却会一直挂着：切到别的页只是藏起来、不卸载，点关闭
  // 也只是缩到托盘，客户可能隔几天才回来。所以切回这一页、或者停在这一页的窗口回到前台时
  // 重读一次，摆着的就是后台现在的样子。一分钟内不重读第二次：每读一次，档位的实付都要
  // 逐档再试算一遍，来回点几下就会撞上服务端限流。
  const reloadIfStale = useRef(reloadAll)
  useLayoutEffect(() => {
    reloadIfStale.current = () => {
      if (Date.now() - infoReadAt.current >= rechargeReloadAfterMs) reloadAll()
    }
  })
  useReloadWhenShown(shown, () => reloadIfStale.current())
  const shownRef = useRef(shown)
  useLayoutEffect(() => { shownRef.current = shown }, [shown])
  useEffect(() => {
    function foreground() {
      if (shownRef.current && document.visibilityState !== 'hidden') reloadIfStale.current()
    }
    window.addEventListener('focus', foreground)
    document.addEventListener('visibilitychange', foreground)
    return () => {
      window.removeEventListener('focus', foreground)
      document.removeEventListener('visibilitychange', foreground)
    }
  }, [])
  const operation = useOperation()
  const { offline } = useOnlineStatus()
  // 选中的快捷金额，和自定义金额框里填的字。框里有字就按框里的算，清空了回到选中的那一档（同原型）。
  const [presetValue, setPresetValue] = useState(() => presetAmount || 10)
  const [custom, setCustom] = useState('')
  // 已经停在充值页时再从活动卡片点另一档，也要换成那一档。
  useEffect(() => {
    if (!presetAmount) return
    setPresetValue(presetAmount)
    setCustom('')
    dropQuote()
  }, [presetAmount, presetRequest])
  const [method, setMethod] = useState('')
  const [code, setCode] = useState('')
  const [codeError, setCodeError] = useState('')
  // 询价、核对套餐时允许关闭。真正发出写入后不再假装能撤回，等主进程返回结果。
  const checkoutRequest = useLatestRequest()
  const scope = accountScope(session)
  const submitting = useRef(false)
  const [committed, setCommitted] = useState(false)
  const [quote, setQuote] = useState<(AccountTopupAmountQuote & {
    offer: AccountTopupInfo
    method: PaymentMethod
    changeReason: string | null
  }) | null>(null)
  function dropQuote() {
    if (submitting.current) return
    checkoutRequest.invalidate()
    setQuote(null)
  }
  function closePurchase() {
    if (submitting.current) return
    checkoutRequest.invalidate()
    setPurchase(null)
  }
  useLayoutEffect(() => {
    if (shown === false) {
      dropQuote()
      closePurchase()
    }
  }, [shown])
  useEffect(() => api.onAccountSessionChanged(next => {
    if (!next.authenticated || accountScope(next) !== scope) checkoutRequest.invalidate()
  }), [api, scope, checkoutRequest])
  function beginSubmission() {
    submitting.current = true
    setCommitted(true)
  }
  function checkout(name: 'payment' | 'quote' | 'subscribe', action: (current: () => boolean) => Promise<boolean>, success: string) {
    void operation.execute(name, async () => {
      const latest = checkoutRequest.begin()
      const current = () => operation.current() && latest()
      try {
        if (offline) throw new Error(offlineActionMessage)
        const done = await action(current)
        return done && current()
      } catch (error) {
        if (current()) throw error
        return false
      } finally {
        if (operation.current()) {
          submitting.current = false
          setCommitted(false)
        }
      }
    }, done => done ? success : null)
  }
  async function verifyOwner(current: () => boolean) {
    const owner = await api.getAccountSession()
    if (!current()) return null
    if (!owner.authenticated || !owner.account || accountScope(owner) !== scope) throw new Error('账号刚刚切换，请重新核对。')
    return owner
  }
  const [purchase, setPurchase] = useState<(Plan & { renewing?: boolean }) | null>(null)
  const [purchaseMethod, setPurchaseMethod] = useState('balance')
  const rechargeCardRef = useRef<HTMLDivElement>(null)
  // 框开着时后台改了这个套餐（价格、内容）或者下架了：框顶那条说清楚；下架了付款按钮灰着（N3）。
  const [purchaseNotice, setPurchaseNotice] = useState<{ title: string; body: string; gone: boolean } | null>(null)
  const [redeemOpen, setRedeemOpen] = useState(false)
  const orders = usePaymentOrders(api, scope, (order, event) => {
    if (!operation.current()) return
    if (event.status === 'closed' && event.confirming) return
    changed()
    if (event.status === 'success' && order.kind === 'subscription') {
      void subscriptions.refresh()
      applySubscriptionToTools(order.group)
    }
  })
  const { payment } = orders
  const [showTools, setShowTools] = useState(false)
  const paymentChange = useRef(onPaymentChange)
  useLayoutEffect(() => { paymentChange.current = onPaymentChange }, [onPaymentChange])
  const openTradeNo = payment?.tradeNo ?? null
  const paymentOpen = Boolean(payment)
  useEffect(() => { paymentChange.current?.(paymentOpen ? openTradeNo : null) }, [openTradeNo, paymentOpen])
  const activated = useRef(subscriptionActivated)
  useLayoutEffect(() => { activated.current = subscriptionActivated }, [subscriptionActivated])
  // 订阅开通（在线付款到账、余额买、兑换码兑成订阅）之后调一次。星芒账号不用换工具，只说一句；
  // 历史账号把用得上这份订阅的工具换一把放在订阅分组里的 Key。
  function applySubscriptionToTools(group?: string) {
    if (!operation.current()) return
    if (!shared) subscriptionPurchased?.()
    setShowTools(true)
    if (!accountSupports(session, 'supportsSubscriptionPreference')) void activated.current?.(group)
  }
  const followsPreference = accountSupports(session, 'supportsSubscriptionPreference')
  const subscriptionTools: ReturnType<typeof subscriptionToolsNotice> | null = !showTools ? null
    : followsPreference ? subscriptionToolsNotice({ followsPreference: true,
      preference: readFailed || subscriptions.loading ? null : self?.billingPreference })
      : subscriptionApplication?.pending
        ? { tone: 'warn', title: '订阅已开通，正在核对工具', body: '核对完成前请勿重复购买。' }
        : subscriptionApplication?.error
          ? subscriptionToolsNotice({ followsPreference: false, error: subscriptionApplication.error })
          : subscriptionToolsNotice({ followsPreference: false, switched: subscriptionApplication?.switched ?? [], current: subscriptionApplication?.current })
  const methods = topupPaymentMethods(info.data)
  useEffect(() => {
    const available = topupPaymentMethods(info.data)
    setMethod(previous => available.some(item => item.type === previous) ? previous : available[0]?.type ?? '')
  }, [info.data])
  const paymentMethod =
    methods.find((item) => item.type === method) ?? methods[0]
  const topupMinimum = Math.max(
    info.data?.minTopup ?? 1,
    paymentMethod?.minTopup ?? 0,
  )
  const presetAmounts = info.data?.amountOptions ?? [10, 20, 50, 100, 200, 500, 1000, 2000]
  const amountText = custom !== '' ? custom : String(presetValue)
  const amountValue = isQuotableAmount(Number(amountText), topupMinimum) ? Number(amountText) : null
  // 框里填的不对，或者没填而默认那档低于这个渠道的最低额（渠道是自动选上的，没走下面换渠道时的重置），
  // 都在框下面说清楚，不然「充值」灰着没有一句话。
  const amountBad = Boolean(info.data) && amountValue === null
  const quoting = Boolean(info.data && paymentMethod) && !offline
  // 同站、同账号、同渠道、同一份配置下按金额去重。换渠道或主动重读时重新试算。
  const activeType = paymentMethod?.type
  const quoteScope = useMemo(() => ({ scope, activeType, info: info.data }), [scope, activeType, info.data])
  // 询价途中页面已刷新到新配置（例如渠道被停用），旧的一轮不能反过来覆盖它或提交。
  useLayoutEffect(() => {
    if (!submitting.current && (operation.busy === 'quote' || operation.busy === 'payment')) checkoutRequest.invalidate()
  }, [quoteScope])
  const historical = accountSiteId(session) === 'solov-api'
  async function readQuote(amount: number, source: AccountTopupInfo | null) {
    const preset = historical ? source?.presetPayableAmounts?.[amount] : undefined
    return preset === undefined ? api.quoteAccountTopupAmount({ amount }) : { amount, payableAmount: preset }
  }
  const tierQuotes = useTopupQuotes({
    quote: async value => (await readQuote(value, info.data)).payableAmount,
    presets: presetAmounts,
    // 选中的那个数也要问：它可能不在头几档里（活动卡片带来的、默认 10 不在后台的档位里），不问「实付」就一直转。
    custom: amountValue,
    enabled: quoting,
    resetKey: quoteScope,
  })
  function tierView(value: number) {
    const state = tierQuotes.get(value)
    return describeTopupTier({
      amount: value,
      // 算不了（断网、没有支付渠道）就不写「实付」；已经算好的照旧写。
      quote: typeof state === 'number' || quoting ? state : 'unavailable',
      discounts: info.data?.discounts,
      provider: paymentMethod?.provider,
      creditMultiplier: info.data?.creditMultiplier,
    })
  }
  const multiplier = info.data?.creditMultiplier
  const chosenTier = amountValue === null || !info.data ? null : tierView(amountValue)
  const chosenQuoteState = amountValue === null || !info.data ? undefined : tierQuotes.get(amountValue)
  const chosenPayable = typeof chosenQuoteState === 'number' && Number.isFinite(chosenQuoteState) ? chosenQuoteState : null
  const chosenPayablePrefix = payableSymbol(paymentMethod?.provider) || undefined
  const rawCredited = amountValue === null ? null : topupCreditedUsd(amountValue, multiplier)
  const chosenCredited = rawCredited !== null && Number.isFinite(rawCredited) ? rawCredited : null
  const chosenGift = amountValue === null || !info.data ? null : topupGift(amountValue, info.data)
  const bonusNext = amountValue !== null && info.data ? nextTopupBonusIncentive(amountValue, info.data) : null
  const customConversionHint = !amountBad && custom !== '' && amountValue !== null
    ? (multiplier !== undefined && chosenCredited !== null ? `预计到账 ${creditedMoney(chosenCredited)}` : chosenTier?.paid ? `预计实付 ${chosenTier.paid}` : undefined)
    : undefined
  const balanceUsd = balance && Number.isFinite(balance.displayAmount) ? balance.displayAmount : null
  const afterUsd = balanceUsd !== null && chosenCredited !== null ? Math.round((balanceUsd + chosenCredited) * 100) / 100 : null
  const runway = afterUsd === null ? null : buildBalanceRunway({
    walletUsd: afterUsd,
    subscription: summary?.subscription ?? null,
    subscriptionOnly: shared?.subscriptionOnly,
    subscriptionUnknown: summary?.subscriptionUnknown,
    weekUsageUsd: summary?.weekUsageUsd ?? null,
  })
  const quoteCredited = quote ? topupCreditedUsd(quote.amount, quote.offer.creditMultiplier) : null
  const quoteGift = quote ? topupGift(quote.amount, quote.offer) : null
  // 首次点充值和确认框再次提交都直接读最新数据。对照客户看过的那一份，不能拿后台刷新的新渠道替换。
  function quoteTopup() {
    const seen = quote?.offer ?? info.data
    const selected = quote?.method ?? paymentMethod
    if (!seen || !selected || payment) return
    const value = quote?.amount ?? Number(amountText)
    const displayed = quote?.payableAmount ?? tierQuotes.get(value)
    checkout(quote ? 'payment' : 'quote', async current => {
      validateTopupAmount(value, Math.max(seen.minTopup, selected.minTopup))
      const reading = api.getAccountTopupInfo()
      // 只使用本次重新取回的试算。星芒账号仍由独立的报价接口确定实付。
      const [fresh, next] = await Promise.all([
        reading,
        historical ? reading.then(data => current() ? readQuote(value, data) : null) : api.quoteAccountTopupAmount({ amount: value }),
      ])
      if (!current() || !next) return false
      const owner = await verifyOwner(current)
      if (!owner || !current()) return false
      if (!sameTopupInfo(info.data, fresh)) info.replace(fresh)
      const active = topupPaymentMethods(fresh).find(item => item.type === selected.type && item.provider === selected.provider)
      if (!active || !accountSupports(owner, 'supportsBilling')) {
        setQuote(null)
        throw new Error('当前支付方式暂不可用，请重新选择。')
      }
      const minimum = Math.max(fresh.minTopup, active.minTopup)
      if (!isQuotableAmount(value, minimum)) setQuote(null)
      validateTopupAmount(value, minimum)
      const credited = topupCreditedUsd(value, fresh.creditMultiplier)
      if (next.amount !== value || !Number.isFinite(next.payableAmount) || next.payableAmount <= 0
        || !Number.isFinite(credited) || credited <= 0) throw new Error('本次报价无效，请重新核对充值金额。')
      const decision = evaluateTopupCheckout({
        shownPayable: typeof displayed === 'number' ? displayed : null,
        freshPayable: next.payableAmount,
        shownCredited: topupCreditedUsd(value, seen.creditMultiplier),
        freshCredited: credited,
        shownGift: topupGift(value, seen),
        freshGift: topupGift(value, fresh),
        freshInfoAvailable: true,
        hasMultiplier: seen.creditMultiplier !== undefined,
      })
      const termsChanged = selected.name !== active.name || seen.paymentComplianceTermsVersion !== fresh.paymentComplianceTermsVersion
      const offerChanged = seen.creditMultiplier !== fresh.creditMultiplier || seen.discounts[value] !== fresh.discounts[value]
      if (decision.action === 'confirm' || termsChanged || offerChanged) {
        const changeReason = termsChanged ? '支付方式或条款已变动，请重新核对。'
          : decision.action === 'confirm' ? decision.reason : '活动优惠已变动，请重新核对。'
        setQuote({ ...next, offer: fresh, method: active, changeReason })
        return false
      }
      beginSubmission()
      await orders.open(async () => {
        const result = await api.createAccountTopupPayment({ amount: value, paymentMethod: active.type })
        return { tradeNo: result.tradeNo, kind: 'topup', expiresAt: null, planName: null,
          amount: `${payableSymbol(active.provider)}${next.payableAmount.toFixed(2)}`,
          detail: creditedMoney(credited), method: paymentMethodLabel(active) }
      }, current)
      if (current()) setQuote(null)
      return true
    }, '已打开支付窗口')
  }
  const purchaseLine = purchase ? balancePurchaseLine(balanceUsd, purchase) : null
  function purchaseChannels(plan: Plan, source: AccountTopupInfo | null) {
    return accountSupports(session, 'supportsSubscriptionPayment') && source?.paymentComplianceConfirmed
      ? subscriptionPaymentMethods(plan, source.paymentMethods, source) : []
  }
  function defaultPurchaseMethod(plan: Plan, source: AccountTopupInfo | null, previous?: string) {
    const allowBalancePay = plan.allowBalancePay && accountSupports(session, 'supportsSubscriptionBalancePurchase')
    return purchaseMethodFor({ allowBalancePay }, purchaseChannels(plan, source), balancePurchaseLine(balanceUsd, plan).short, previous)
  }
  // 服务端只接收编号。所有会影响本次付款的差异都先展示，续费意图独立于服务端返回的套餐对象。
  function followPlans(seen: Plan & { renewing?: boolean }, fresh: readonly Plan[], source: AccountTopupInfo | null) {
    const { change, plan } = followPurchasePlan(seen, fresh)
    const notice = purchasePlanNotice(change, seen, plan, balance?.quotaPerUnit)
    if (notice) {
      if (plan) {
        setPurchase({ ...plan, renewing: seen.renewing })
        setPurchaseMethod(defaultPurchaseMethod(plan, source, purchaseMethod))
      }
      setPurchaseNotice({ ...notice, gone: !plan })
      return false
    }
    if (!plan) return false
    const available = defaultPurchaseMethod(plan, source, purchaseMethod)
    if (available !== purchaseMethod) {
      setPurchaseMethod(available)
      setPurchaseNotice({ title: '支付方式已变动', body: available ? '请重新确认支付方式。' : '该套餐暂时没有可用的支付方式。', gone: false })
      return false
    }
    setPurchaseNotice(previous => previous?.gone ? null : previous)
    return true
  }
  useLayoutEffect(() => {
    const fresh = subscriptions.data?.plans
    if (purchase && fresh && !submitting.current && !followPlans(purchase, fresh, info.data)) checkoutRequest.invalidate()
  }, [subscriptions.data, purchase, info.data])
  function purchasePlan() {
    if (!purchase || !purchaseMethod || purchaseNotice?.gone || payment) return
    const plan = purchase
    const byBalance = purchaseMethod === 'balance'
    const selected = purchaseChannels(plan, info.data).find(channel => channel.type === purchaseMethod)
    checkout('subscribe', async current => {
      const [fresh, source] = await Promise.all([
        api.getAccountSubscriptionPlans(),
        byBalance ? info.data : api.getAccountTopupInfo(),
      ])
      if (!current()) return false
      const owner = await verifyOwner(current)
      if (!owner || !current()) return false
      if (!byBalance && source && !sameTopupInfo(info.data, source)) info.replace(source)
      subscriptions.replace(previous => previous && { ...previous, plans: fresh })
      if (!followPlans(plan, fresh, source)) return false
      if (byBalance) {
        if (!plan.allowBalancePay || !accountSupports(owner, 'supportsSubscriptionBalancePurchase')) throw new Error('当前套餐暂不支持余额支付。')
        if (purchaseLine?.short) throw new Error('余额不足，请选择其他支付方式')
        beginSubmission()
        await api.purchaseAccountSubscriptionWithBalance(plan.id)
        if (!current()) return false
        setPurchase(null)
        await subscriptions.refresh()
        if (!current()) return false
        changed()
        applySubscriptionToTools(plan.upgradeGroup?.trim() || undefined)
      } else {
        const active = purchaseChannels(plan, source).find(channel => channel.type === purchaseMethod)
        if (!accountSupports(owner, 'supportsSubscriptionPayment') || !active || !selected || active.provider !== selected.provider
          || active.name !== selected.name || source?.paymentComplianceTermsVersion !== info.data?.paymentComplianceTermsVersion) {
          setPurchaseNotice({ title: '支付方式已变动', body: '请重新核对当前支付方式。', gone: false })
          return false
        }
        beginSubmission()
        await orders.open(async () => {
          const result = await api.createAccountSubscriptionPayment(buildSubscriptionPaymentInput(plan.id, active))
          return {
            ...result, kind: 'subscription', amount: planPriceText(plan),
            detail: [plan.title, planDurationText(plan)].filter(Boolean).join(' '),
            method: paymentMethodLabel(active), planName: plan.title, group: plan.upgradeGroup?.trim() || undefined,
          }
        }, current)
        if (current()) setPurchase(null)
      }
      return true
    }, byBalance ? `${plan.title}已${plan.renewing ? '续费' : '开通'}` : '已打开支付窗口')
  }
  // 报价、充值码、买套餐三个弹窗共用一个 operation：打开时先清掉上一回的报错，弹窗里也只摆
  // 自己那个动作的失败。先点的别的动作（算价、存扣费顺序）赶在弹窗开着时才失败，只上页头那条。
  function dialogFailure(name: string) {
    return operation.failed === name ? { error: operation.error, detail: operation.detail } : {}
  }
  function openPurchase(plan: Plan, renewing = false) {
    operation.clear()
    setPurchaseNotice(null)
    setPurchase({ ...plan, renewing })
    setPurchaseMethod(defaultPurchaseMethod(plan, info.data))
  }
  const purchaseShortfall = purchase ? balancePurchaseShortfallUsd(balanceUsd, purchase) : null
  function topupForShortfall(shortfall: number) {
    const target = shortfallTopupAmount(shortfall, topupMinimum, multiplier)
    closePurchase()
    if (presetAmounts.includes(target)) {
      setPresetValue(target)
      setCustom('')
    } else {
      setCustom(String(target))
    }
    dropQuote()
    rechargeCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }
  function openRedeem() {
    setCodeError('')
    operation.clear()
    setRedeemOpen(true)
  }
  const redeem = () => {
    const value = code.trim()
    if (!value) {
      setCodeError('请输入充值码')
      return
    }
    setCodeError('')
    void operation.execute(
      'redeem',
      async () => {
        // 断网时在这里就说，不先等请求超时。
        if (offline) throw new Error(offlineActionMessage)
        const result = await api.redeemAccountTopupCode(value)
        if (!operation.current()) return result
        setCode('')
        setRedeemOpen(false)
        changed()
        void info.refresh()
        await subscriptions.refresh()
        if (operation.current() && result.type === 'subscription') applySubscriptionToTools()
        return result
      },
      (result) => redeemSuccessText(result, balance?.quotaPerUnit),
    )
  }
  function savePreference(preference: string) {
    if (
      preference === 'subscription_first' ||
      preference === 'wallet_first' ||
      preference === 'subscription_only' ||
      preference === 'wallet_only'
    )
      void operation.execute(
        'preference',
        async () => {
          await api.updateAccountSubscriptionPreference(preference)
          if (operation.current()) await subscriptions.refresh()
        },
        '扣费顺序已保存',
      )
  }
  // 读不到就说读不到，手上有旧的一份也一样（同各页列表）：付完款再读订阅没成，不能还摆着「还没有订阅」。
  const infoFailed = Boolean(info.error) && !info.loading
  const noMethods = Boolean(info.data) && methods.length === 0
  const subscriptionsFailed = readFailed && !subscriptions.loading
  const plans = subscriptions.data?.plans ?? []
  const ownSubscriptions = self?.allSubscriptions ?? []
  const preference: AccountSubscriptionBillingPreference = self?.billingPreference ?? 'subscription_first'
  // 扣费顺序只在用得上时摆：手上有订阅，或者已经改过（改成「只用订阅」以后订阅到期了，得改得回来）。
  const showPreference = followsPreference && !readFailed && Boolean(self?.billingPreference)
    && (ownSubscriptions.length > 0 || preference !== 'subscription_first')
  const canBuy = (plan: Plan) => accountSupports(session, 'supportsSubscriptionPayment') || (plan.allowBalancePay && accountSupports(session, 'supportsSubscriptionBalancePurchase'))
  const purchaseChoices: PayChoice[] = purchase ? [
    ...(purchase.allowBalancePay && accountSupports(session, 'supportsSubscriptionBalancePurchase') ? [{
      value: 'balance',
      label: '账号余额',
      description: purchaseLine?.text ?? '',
      leading: <Wallet size={16} />,
      disabled: purchaseLine?.short,
    }] : []),
    ...purchaseChannels(purchase, info.data).map(channelChoice),
  ] : []
  return (
    <>
      <ResultNotice error={operation.error} detail={operation.detail} message={payment || orders.results.length ? '' : operation.message} />
      {orders.results.map(paymentTerminal => {
        const terminal = paymentTerminalPresentation(paymentTerminal.status, paymentTerminal.confirming, paymentTerminal.kind)
        const TerminalIcon = resultIcons[terminal.tone]
        return (
          <section
            key={`${paymentTerminal.status}:${paymentTerminal.tradeNo ?? ''}`}
            className={`v2-recharge-result is-${terminal.tone}${paymentTerminal.status === 'success' ? ' is-sheen' : ''}`}
            role="status"
            data-testid="account-payment-notice"
          >
            <span className="v2-recharge-result-icon" aria-hidden="true">
              {paymentTerminal.status === 'success' ? <SuccessCheckBadge /> : <TerminalIcon size={16} strokeWidth={2.3} />}
            </span>
            <div className="v2-recharge-result-copy">
              <h2>{terminal.title}</h2>
              <p>
                {paymentTerminalBody(paymentTerminal, paymentTerminal.kind, paymentTerminal.planName)}
                {paymentTerminal.status === 'closed' && paymentTerminal.confirming && paymentTerminal.tradeNo && (
                  <small className="v2-business-payment-confirming">正在确认订单 {paymentTerminal.tradeNo} 是否到账…</small>
                )}
              </p>
              {paymentTerminal.status === 'success' && paymentTerminal.kind === 'topup' && balanceUsd !== null && (
                <div className="v2-recharge-result-balance" data-testid="account-payment-balance-roll">
                  <span>最新余额</span>
                  <strong><AnimatedMoney value={balanceUsd} prefix="$" decimals={2} /></strong>
                </div>
              )}
              {paymentTerminal.status !== 'success' && (openOrders || (paymentTerminal.status === 'unconfirmed' && openHelp)) && (
                <div className="v2-recharge-result-actions">
                  {openOrders && (
                    <Button size="sm" onClick={() => openOrders(paymentTerminal.tradeNo)} testId="account-payment-orders">
                      查看我的订单
                    </Button>
                  )}
                  {paymentTerminal.status === 'unconfirmed' && openHelp && (
                    <Button size="sm" variant="ghost" icon={HelpCircle} onClick={openHelp}>
                      联系客服
                    </Button>
                  )}
                </div>
              )}
            </div>
            <Button variant="ghost" size="sm" icon={X} aria-label="收起提示" title="收起提示" onClick={() => orders.dismiss(paymentTerminal)} />
          </section>
        )
      })}
      {subscriptionTools && (
        <Notice
          tone={subscriptionTools.tone}
          title={subscriptionTools.title}
          body={subscriptionTools.body}
          actions={
            <>
              {subscriptionTools.action === 'refresh' && (
                <Button size="sm" disabled={subscriptions.loading} onClick={() => void subscriptions.reload()}>刷新订阅</Button>
              )}
              {subscriptionTools.action === 'retry' && subscriptionActivated && (
                <Button size="sm" testId="account-subscription-retry" onClick={() => void subscriptionActivated(subscriptionApplication?.group)}>重新核对工具</Button>
              )}
              {subscriptionTools.action === 'retry' && openHealth && (
                <Button size="sm" onClick={openHealth} testId="account-subscription-health">
                  前往检查页
                </Button>
              )}
              <Button size="sm" onClick={() => setShowTools(false)}>收起提示</Button>
            </>
          }
        />
      )}
      <div className="v2-recharge-grid" ref={rechargeCardRef}>
        <Card
          title="充值到账号余额"
          meta={balanceUsd !== null ? (
            <span className="v2-recharge-balance-num">
              当前余额 {dollars(balanceUsd)}
            </span>
          ) : undefined}
        >
          {infoFailed ? (
            <Empty
              testId="account-recharge-error"
              icon={XCircle}
              title="充值信息加载失败"
              description={offline ? '网络未连接，请联网后点击「重新加载」。' : <FailureReason error={info.error} detail={info.detail} />}
              action={
                <>
                  <Button size="sm" icon={RefreshCw} onClick={() => void info.reload()} testId="account-recharge-retry">
                    重新加载
                  </Button>
                  {openHelp && (
                    <Button size="sm" icon={HelpCircle} onClick={openHelp} testId="account-recharge-support">
                      联系客服
                    </Button>
                  )}
                </>
              }
            />
          ) : !info.data ? (
            <Skeleton rows={8} testId="account-recharge-loading" />
          ) : (
            <>
              {noMethods && (
                <Notice
                  tone="neutral"
                  title="暂时没有可用的支付渠道"
                  body="请稍后重试或联系客服。如有充值码，可点击「有充值码？」兑换。"
                  testId="account-recharge-no-methods"
                  actions={openHelp && (
                    <Button size="sm" icon={HelpCircle} onClick={openHelp}>
                      联系客服
                    </Button>
                  )}
                />
              )}
              {/* 没有支付渠道时档位、金额和支付方式整块变灰，点不了；正在确认价格、等着付款时也先锁住，免得报价对不上。 */}
              <fieldset className="v2-business-recharge-form v2-recharge-form" disabled={noMethods || Boolean(payment) || operation.busy === 'quote' || operation.busy === 'payment'}>
                <div className="v2-recharge-label">快捷金额</div>
                <div className="v2-recharge-tiers">
                  {presetAmounts.map((value) => {
                    const tier = tierView(value)
                    const selected = custom === '' && presetValue === value
                    return (
                      <button
                        type="button"
                        key={value}
                        className={`v2-recharge-tier${selected ? ' is-selected' : ''}`}
                        aria-label={tier.label}
                        aria-pressed={selected}
                        onClick={() => { setPresetValue(value); setCustom(''); dropQuote() }}
                      >
                        {tier.bonus && <span className="v2-recharge-tier-gift">{tier.bonus}</span>}
                        <span className="v2-recharge-tier-credited"><small>到账</small>{tier.credited}</span>
                        {tier.paid !== null ? (
                          <span className="v2-recharge-tier-paid">实付 {tier.paid}</span>
                        ) : tier.quoting && (
                          <span className="v2-business-placeholder v2-recharge-tier-paid" aria-hidden="true" />
                        )}
                      </button>
                    )
                  })}
                </div>
                <div className="v2-recharge-custom-amount">
                  <Input
                    label={multiplier !== undefined ? '自定义金额（人民币）' : '自定义金额（美元）'}
                    leading={multiplier !== undefined ? '¥' : '$'}
                    type="number"
                    min={topupMinimum}
                    step="1"
                    inputMode="numeric"
                    placeholder={`最低 ${topupMinimum}，请输入整数`}
                    value={custom !== '' ? custom : presetAmounts.includes(presetValue) ? '' : String(presetValue)}
                    hint={customConversionHint}
                    error={amountBad ? topupAmountError(topupMinimum) : undefined}
                    onChange={(event) => {
                      setCustom(event.target.value)
                      dropQuote()
                    }}
                  />
                </div>
                {/* 一个渠道都没有时上面那条提示已经说了，这里不留一块空的选择区。 */}
                {methods.length > 0 && (
                  <>
                    <hr className="v2-recharge-divider" />
                    <h3 className="v2-recharge-heading">支付方式</h3>
                    <PayChoices
                      name="account-payment"
                      choices={methods.map(channelChoice)}
                      value={paymentMethod?.type ?? ''}
                      onChange={(next) => {
                        const nextMethod = methods.find((item) => item.type === next)
                        setMethod(next)
                        dropQuote()
                        if (!nextMethod) return
                        const reset = resetTopupQuoteForMethod(amountText, nextMethod, info.data?.minTopup ?? 1).amount
                        if (reset === amountText) return
                        if (presetAmounts.includes(Number(reset))) {
                          setPresetValue(Number(reset))
                          setCustom('')
                        } else setCustom(reset)
                      }}
                    />
                  </>
                )}
              </fieldset>
            </>
          )}
        </Card>
        {payment ? (
          <aside className="v2-acct-card is-focus v2-recharge-aside" data-testid="account-payment-notice">
            <div className="v2-acct-card-head">
              <h2>等待支付结果</h2>
              <Pill tone="warn" dot>等待支付</Pill>
            </div>
            <div className="v2-recharge-big">{payment.amount}</div>
            <div className="v2-recharge-rows">
              <Row label="订单号"><span className="v2-recharge-trade">{payment.tradeNo || '待生成'}</span></Row>
              <Row label={payment.kind === 'subscription' ? '开通' : '到账'}><b>{payment.detail}</b></Row>
              <Row label="支付方式"><span>{payment.method}</span></Row>
            </div>
            <p className="v2-acct-note">
              {payment.kind === 'subscription' ? '付款后会自动关闭支付窗口，并刷新订阅。' : '到账后会自动关闭支付窗口，并刷新余额。'}
            </p>
            <div className="v2-recharge-aside-foot">
              <Button
                size="sm"
                loading={operation.busy === 'close-payment'}
                onClick={() =>
                  void operation.execute(
                    'close-payment',
                    orders.close,
                    '',
                  )
                }
              >
                关闭支付窗口
              </Button>
              <button
                type="button"
                className="v2-acct-more"
                onClick={() => {
                  refresh()
                  void subscriptions.reload()
                }}
              >
                刷新余额与订阅
              </button>
            </div>
          </aside>
        ) : (
          <aside className="v2-acct-card is-focus v2-recharge-aside" data-testid="account-recharge-summary">
            <h2>本次充值</h2>
            <div className="v2-recharge-big-row">
              <span className="v2-recharge-big">
                {chosenCredited === null ? '—' : (
                  <AnimatedMoney
                    value={chosenCredited}
                    prefix="$"
                    decimals={topupCreditedDecimals(chosenCredited)}
                    format={noGroupingFormat}
                  />
                )}
              </span>
              <span className="v2-acct-muted">到账</span>
            </div>
            <div className="v2-recharge-rows" data-testid="account-recharge-breakdown">
              <Row label="实付">
                {chosenPayable !== null ? (
                  <AnimatedMoney
                    value={chosenPayable}
                    prefix={chosenPayablePrefix}
                    decimals={2}
                    format={noGroupingFormat}
                  />
                ) : chosenTier?.quoting && quoting ? (
                  <PlaceholderBar width="4em" />
                ) : (
                  <span>—</span>
                )}
              </Row>
              {chosenGift && (
                <Row label="其中活动赠送"><span className="v2-recharge-gift">{creditedMoney(chosenGift.bonus)}（多送 {chosenGift.percent}%）</span></Row>
              )}
              {afterUsd !== null && (
                <Row label="充值后余额">
                  <b><AnimatedMoney value={afterUsd} prefix="$" decimals={2} /></b>
                </Row>
              )}
              {shared?.subscriptionOnly && <Row label="扣费顺序"><span>只用订阅，充值不增加订阅额度</span></Row>}
              {!shared?.subscriptionOnly && runway?.days !== null && runway?.days !== undefined && (
                <Row label="按近期用量"><span>{rechargeRunwayText(runway.days)}</span></Row>
              )}
            </div>
            {bonusNext && (
              <div className="v2-recharge-incentive" data-testid="account-recharge-incentive">
                <span>{topupBonusIncentiveText(bonusNext)}</span>
                <button
                  type="button"
                  className="v2-fb-link"
                  disabled={noMethods || Boolean(payment) || operation.busy === 'quote' || operation.busy === 'payment'}
                  onClick={() => {
                    if (presetAmounts.includes(bonusNext.targetAmount)) {
                      setPresetValue(bonusNext.targetAmount)
                      setCustom('')
                    } else setCustom(String(bonusNext.targetAmount))
                    dropQuote()
                  }}
                >
                  切到此档
                </button>
              </div>
            )}
            <Button
              variant="primary"
              icon={CreditCard}
              disabled={!paymentMethod || info.loading || noMethods || amountValue === null}
              loading={operation.busy === 'quote' || operation.busy === 'payment'}
              onClick={quoteTopup}
              testId="account-recharge-submit"
            >
              {operation.busy === 'quote' || operation.busy === 'payment' ? '正在打开支付窗口…' : '充值'}
            </Button>
            {info.data?.redemptionEnabled !== false && (
              <button type="button" className="v2-acct-more v2-recharge-redeem-link" onClick={openRedeem} data-testid="account-recharge-redeem-open">
                有充值码？
              </button>
            )}
          </aside>
        )}
      </div>
      <Card title="我的订阅">
        {subscriptionsFailed ? (
          <ListReadFailure
            page="account-subscriptions"
            noun="订阅信息"
            description={<FailureReason error={subscriptions.error || '暂时无法读取订阅'} detail={subscriptions.detail} />}
            retry={() => void subscriptions.reload()}
          />
        ) : ownSubscriptions.length ? (
          ownSubscriptions.map((subscription) => {
            const now = shared?.now ?? Date.now()
            const live = subscriptionActiveAt(subscription, now)
            const status = subscription.status !== 'active' || live ? subscription.status
              : Date.parse(subscription.endsAt) <= now ? 'expired' : 'pending'
            const quota = subscriptionQuota(subscription, balance?.quotaPerUnit ?? 0, now)
            const amount = quota.kind === 'unknown' ? '额度待核对' : quota.kind === 'unlimited' ? '不限额'
              : `剩余 ${subscriptionMoney(quota.remainingUsd, dollars)}${subscriptionResetSuffix(subscription, null)}`
            return <ListRow
              key={subscription.id}
              icon={Zap}
              title={
                subscription.groupName || (subscription.source === 'sub2api' ? `订阅分组 ${subscription.planId}` : plans.find(
                  (plan) => plan.id === subscription.planId,
                )?.title ?? `订阅 ${subscription.planId}`)
              }
              badge={
                <Pill tone={subscriptionStateFor(status).tone}>
                  {subscriptionStateFor(status).label}
                </Pill>
              }
              desc={!live ? subscriptionExpiry(subscription.endsAt) : subscription.quotaPeriods ? <>
                {subscription.quotaPeriods.map((period) => <span key={period.period} style={{ display: 'block' }}>
                  {{ daily: '日额度', weekly: '周额度', monthly: '月额度' }[period.period]}：
                  {quotaWindowStale(subscription, period, now) ? '本期用量待核对' : <>
                    已用 {period.used === null ? '—' : subscriptionMoney(period.used, dollars)} · {period.limitState === 'unlimited' ? '不限额'
                      : period.limitState === 'unknown' || period.limit === null ? '限额暂未提供'
                      : `限额 ${subscriptionMoney(period.limit, dollars)} · 剩余 ${period.used === null ? '待核对' : subscriptionMoney(Math.max(0, period.limit - period.used), dollars)}${subscriptionResetSuffix(subscription, period)}`}
                  </>}
                </span>)}
                <span>{subscriptionExpiry(subscription.endsAt)}</span>
              </> : `${amount} · ${subscriptionExpiry(subscription.endsAt)}`}
            />
          })
        ) : (
          <p>{subscriptions.loading ? '正在读取订阅…' : '暂无订阅'}</p>
        )}
      </Card>
      {!subscriptionsFailed && plans.length > 0 && (
        <section className="v2-acct-section" data-testid="account-recharge-plans">
          <div className="v2-acct-section-head"><h2>订阅套餐</h2></div>
          {!accountSupports(session, 'supportsSubscriptionPayment') && !accountSupports(session, 'supportsSubscriptionBalancePurchase') &&
            <Notice tone="neutral" title="订阅仅供查看" body="该账号的订阅购买与扣费规则请在官方网站管理。" />}
          <div className="v2-recharge-plans">
            {plans.map((plan) => {
              const own = planSubscription(plan, ownSubscriptions, shared?.now)
              const term = planTermText(plan, balance?.quotaPerUnit)
              return (
                <section className="v2-acct-card v2-recharge-plan" key={plan.id}>
                  <div className="v2-acct-card-head">
                    <h3>{plan.title}</h3>
                    {own && <Pill tone="ok" dot>生效中</Pill>}
                  </div>
                  <div className="v2-recharge-plan-price">
                    <b>{planPriceText(plan)}</b>
                    {term && <span> {term}</span>}
                  </div>
                  {plan.subtitle && <p className="v2-acct-note">{plan.subtitle}</p>}
                  <div className="v2-recharge-plan-foot">
                    <span className="v2-acct-muted">{own ? planUsageText(own, balance?.quotaPerUnit) : ''}</span>
                    {canBuy(plan) && (
                      <Button icon={CreditCard} size="sm" disabled={Boolean(payment)} onClick={() => openPurchase(plan, Boolean(own))}>
                        {own ? '续费' : '购买'}
                      </Button>
                    )}
                  </div>
                </section>
              )
            })}
          </div>
        </section>
      )}
      {!subscriptionsFailed && showPreference && (
        <section className="v2-acct-card v2-recharge-preference" data-testid="account-recharge-preference">
          <div className="v2-recharge-preference-head">
            <div>
              <h2>扣费顺序</h2>
              <p className="v2-acct-muted">同时有订阅和余额时，先扣哪一个</p>
            </div>
            <Segment
              label="扣费顺序"
              options={billingOptions.map((option) => ({ ...option, disabled: operation.busy === 'preference' }))}
              value={preference}
              onChange={savePreference}
            />
          </div>
          <p className="v2-recharge-preference-note"><Info size={14} aria-hidden="true" />{billingPreferenceNote(preference)}</p>
        </section>
      )}
      <Dialog
        open={Boolean(quote)}
        title="确认充值报价"
        onClose={dropQuote}
        busy={committed}
        footer={
          <>
            <Button onClick={dropQuote} disabled={committed}>取消</Button>
            <Button
              variant="primary"
              icon={CreditCard}
              loading={operation.busy === 'payment'}
              onClick={quoteTopup}
            >
              打开支付窗口
            </Button>
          </>
        }
      >
        {committed && <p className="v2-acct-note">正在创建订单，已提交的订单无法在此撤回。</p>}
        {quote?.changeReason && (
          <div className="v2-recharge-quote-notice">
            <Notice tone="warn" title="充值报价已变动" body={quote.changeReason} testId="account-recharge-quote-changed" />
          </div>
        )}
        {quote && (
          <div className="v2-recharge-quote">
            <Row label="到账"><b>{creditedMoney(quoteCredited ?? quote.amount)}</b></Row>
            {quoteGift && (
              <Row label="其中活动赠送" testId="account-recharge-quote-bonus">
                <span className="v2-recharge-gift">{creditedMoney(quoteGift.bonus)}（多送 {quoteGift.percent}%）</span>
              </Row>
            )}
            <Row label="应付金额"><b>{payableSymbol(quote.method.provider)}{quote.payableAmount.toFixed(2)}</b></Row>
            <Row label="支付方式"><span>{paymentMethodLabel(quote.method)}</span></Row>
          </div>
        )}
        <p className="v2-acct-note">实际扣款以支付页面为准。支付完成后，支付窗口将自动关闭并刷新余额。</p>
        <ResultNotice {...dialogFailure('payment')} />
      </Dialog>
      <Dialog
        open={redeemOpen}
        title="兑换充值码"
        onClose={() => setRedeemOpen(false)}
        busy={operation.busy === 'redeem'}
        footer={
          <>
            <Button onClick={() => setRedeemOpen(false)} disabled={operation.busy === 'redeem'}>取消</Button>
            <Button
              variant="primary"
              icon={Gift}
              loading={operation.busy === 'redeem'}
              onClick={redeem}
              testId="account-redeem"
            >
              兑换
            </Button>
          </>
        }
      >
        <Input
          label="充值码"
          mono
          value={code}
          placeholder="请输入或粘贴充值码"
          error={codeError || undefined}
          onChange={(event) => {
            setCode(event.target.value)
            setCodeError('')
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault()
              redeem()
            }
          }}
          autoComplete="off"
        />
        <p className="v2-acct-note">兑换至当前账号后，余额和权益将自动更新。每个充值码仅可使用一次。</p>
        <ResultNotice {...dialogFailure('redeem')} />
      </Dialog>
      <Dialog
        open={Boolean(purchase)}
        title={`${purchase?.renewing ? '续费' : '购买'}${purchase?.title ?? '订阅'}`}
        onClose={closePurchase}
        busy={committed}
        footer={
          <>
            <Button onClick={closePurchase} disabled={committed}>取消</Button>
            <Button
              variant="primary"
              icon={purchaseMethod === 'balance' ? Wallet : CreditCard}
              loading={operation.busy === 'subscribe'}
              disabled={!purchaseChoices.some(choice => choice.value === purchaseMethod && !choice.disabled) || purchaseNotice?.gone}
              onClick={purchasePlan}
            >
              {purchaseMethod === 'balance' && purchase ? `使用余额支付 ${planPriceText(purchase)}` : '打开支付窗口'}
            </Button>
          </>
        }
      >
        {committed && <p className="v2-acct-note">正在提交，已提交的订单无法在此撤回。</p>}
        {purchaseNotice && (
          <Notice tone="warn" title={purchaseNotice.title} body={purchaseNotice.body} testId="account-subscription-plan-changed" />
        )}
        {purchase && (
          <div className="v2-recharge-plan-price">
            <b>{planPriceText(purchase)}</b>
            {planTermText(purchase, balance?.quotaPerUnit) && <span> {planTermText(purchase, balance?.quotaPerUnit)}</span>}
          </div>
        )}
        <div className="v2-recharge-label">支付方式</div>
        {purchaseChoices.length ? <PayChoices name="account-subscription-payment"
          choices={operation.busy === 'subscribe' ? purchaseChoices.map(choice => ({ ...choice, disabled: true })) : purchaseChoices}
          value={purchaseMethod} onChange={setPurchaseMethod} stacked />
          : <p className="v2-acct-note">该套餐暂时没有可用的支付方式。</p>}
        {purchaseLine?.short && purchaseShortfall !== null && !noMethods && Boolean(info.data) && (
          <div className="v2-recharge-shortfall">
            <span>当前余额不足，可先充值至少 ${purchaseShortfall} 后再用余额支付</span>
            <Button size="sm" disabled={committed} onClick={() => topupForShortfall(purchaseShortfall)} testId="account-subscription-topup-shortfall">
              去充值差额
            </Button>
          </div>
        )}
        <ResultNotice {...dialogFailure('subscribe')} />
      </Dialog>
    </>
  )
}

// 「我的订阅」每份订阅那一行的到期：和账号概览、密钥行同一个写法（「10月1日到期」，#1133 第 6 条）；
// 读不出日期时照旧写原样。
function subscriptionExpiry(endsAt: string): string {
  const day = shortDate(endsAt)
  return day ? `${day}到期` : '到期时间待核对'
}

/**
 * 「开发票」：主进程按当前账号开一个开票窗口（electron/invoice-portal-window.ts），这里不给地址也不带任何凭据。
 * 打不开时不管原因都只说一句批过的话（原因进不了客户能做的事里）。
 */
async function openInvoicePortal(api: V2Bridge): Promise<void> {
  try {
    await api.openAccountInvoicePortal()
  } catch {
    throw new Error(invoicePortalOpenFailed)
  }
}

/**
 * 「我的订单」：充值订阅这一页最下面一节，两行一条（v4）。支付窗口开着的那一单尾巴上写
 * 「支付窗口开着」；付款回跳、充值页「查看我的订单」都按订单号重新查（paymentReturn 每次加一）。
 * 标题行的「开发票」在新窗口打开这个账号的开票中心，在那边按到账订单申请。
 */
export function AccountOrders({
  api,
  paymentReturn,
  refreshRequest,
  openTradeNo,
  multiplierAccount,
  invoicePortal,
}: {
  api: V2Bridge
  paymentReturn?: { sequence: number; order: string | null }
  refreshRequest?: number
  /** 支付窗口开着的那一单；缺省 = 没有。 */
  openTradeNo?: string | null
  /** 历史账号：订单上记的是人民币那一档。 */
  multiplierAccount?: boolean
  /** 这个账号有没有开票中心；缺省 = 没有，不出「开发票」。 */
  invoicePortal?: boolean
}) {
  const operation = useOperation()
  const [page, setPage] = useState(1)
  // 框里的字和拿去查的词分开（F4）：去掉首尾空白再查，只打了空格（输入法下按空格是全角空格）
  // 就当没填，不再把整张列表变成「没读出来」；停手 300 毫秒才查，手打一个二十多位的订单号
  // 不再连着查二十多次。跟密钥页的搜索一个做法（#495）；清空马上查，付款回跳带来的订单号也马上查。
  const [query, setQuery] = useState(paymentReturn?.order ?? '')
  const [keyword, setKeyword] = useState((paymentReturn?.order ?? '').trim())
  useEffect(() => {
    const next = query.trim()
    if (next === keyword) return
    const timer = window.setTimeout(() => {
      setKeyword(next)
      setPage(1)
    }, next ? 300 : 0)
    return () => window.clearTimeout(timer)
  }, [query, keyword])
  const load = useCallback(
    () => api.getAccountTopupOrders({ page, pageSize: 20, keyword }),
    [api, page, keyword],
  )
  const resource = useAccountRead(load)
  useRefreshRequest(refreshRequest, () => void resource.reload())
  const failed = Boolean(resource.error) && !resource.loading
  // 付款后必须越过付款前仍在途的列表读取。相同回执只刷新一次，关窗和到账是两次状态变化。
  useEffect(() => {
    let previous: string | null = null
    let queued = false
    const stop = api.onAccountPaymentWindowTerminal(event => {
      if (!event.tradeNo && event.status === 'success') return
      const key = event.tradeNo && `${event.status}:${event.tradeNo}`
      if (key && key === previous) return
      previous = key
      if (queued) return
      queued = true
      queueMicrotask(() => {
        if (queued) void resource.refresh()
        queued = false
      })
    })
    return () => { queued = false; stop() }
  }, [api, resource.refresh])
  // 刚打开支付窗口：新下的那一单要出现在列表里，标着「支付窗口开着」。
  const seenTradeNo = useRef(openTradeNo ?? null)
  useEffect(() => {
    const next = openTradeNo ?? null
    if (next === seenTradeNo.current) return
    seenTradeNo.current = next
    if (next) void resource.refresh()
  }, [openTradeNo])
  useEffect(() => {
    if (!paymentReturn) return
    const order = (paymentReturn.order ?? '').trim()
    setQuery(order)
    if (page === 1 && keyword === order) void resource.reload()
    else {
      setKeyword(order)
      setPage(1)
    }
  }, [paymentReturn?.sequence])
  const orders = resource.data?.orders ?? []
  return (
    <section className="v2-acct-section" data-anchor="orders" data-testid="account-orders-section">
      <div className="v2-acct-section-head">
        <h2>我的订单</h2>
        {invoicePortal && (
          <Button
            size="sm"
            variant="ghost"
            icon={ReceiptText}
            disabled={Boolean(operation.busy)}
            onClick={() => void operation.execute(
              '打开开票中心',
              () => openInvoicePortal(api),
              invoicePortalOpenedText(Boolean(multiplierAccount)),
            )}
            testId="account-orders-invoice"
          >
            开发票
          </Button>
        )}
        <SearchInput
          value={query}
          onChange={setQuery}
          placeholder="搜索订单号"
        />
      </div>
      <ResultNotice error={operation.error} detail={operation.detail} />
      <Card padding="none">
        {failed ? (
          <ListReadFailure
            page="orders"
            noun="订单"
            description={<FailureReason error={resource.error} detail={resource.detail} />}
            retry={() => void resource.reload()}
          />
        ) : orders.length ? (
          <div className="v2-recharge-orders" role="list" aria-label="我的订单">
            {orders.map((order) => {
              const state = orderStateFor(order.status)
              const paid = orderPaidText(order)
              return (
                <div className="v2-recharge-order" role="listitem" key={order.id}>
                  <span className="v2-acct-tile" aria-hidden="true"><CreditCard size={15} /></span>
                  <div className="v2-recharge-order-copy">
                    <strong>{orderTitle(order, Boolean(multiplierAccount))}</strong>
                    <p>
                      <span className="v2-recharge-trade">{order.tradeNo}</span>
                      ，{paymentMethodLabel({ name: '', type: order.paymentMethod })}
                      {paid && `，实付 ${paid}`}
                      ，<RelativeTime value={order.createdAt} />
                      {orderTail(order, openTradeNo)}
                    </p>
                  </div>
                  <Pill tone={state.tone}>{state.label}</Pill>
                </div>
              )
            })}
          </div>
        ) : resource.loading ? (
          <Empty icon={CreditCard} title="正在查询订单…" description="" />
        ) : keyword.trim() ? (
          <Empty icon={CreditCard} {...ordersSearchEmpty(keyword, Boolean(multiplierAccount))} />
        ) : (
          <Empty icon={CreditCard} title="暂无订单" description="充值后，订单将显示在此处。" />
        )}
      </Card>
      <Pagination
        page={page}
        total={resource.data?.total ?? 0}
        failed={failed}
        onChange={setPage}
      />
    </section>
  )
}
