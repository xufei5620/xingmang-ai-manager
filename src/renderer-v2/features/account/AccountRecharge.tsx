import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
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
  displayDate,
  dollars,
  errorMessage,
  FailureReason,
  ListReadFailure,
  Pagination,
  PlaceholderBar,
  quotaMoney,
  RelativeTime,
  ResultNotice,
  useOperation,
  useRefreshRequest,
  useReloadWhenShown,
  useResource,
} from '../../business-common'
import { billingOptions } from '../../registry/business'
import { accountSiteId, accountSupports } from '../../account-context'
import type { V2Bridge } from '../../types'
import type {
  AccountBalance,
  AccountPaymentWindowTerminalEvent,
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
  buildTopupPaymentInput,
  canShowTopupEstimate,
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
  purchaseBalanceGoneNotice,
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
  topupPaymentMethods,
  validateTopupAmount,
  type PaymentKind,
} from './recharge'
import './account.css'

type PaymentMethod = AccountTopupInfo['paymentMethods'][number]
type Plan = AccountSubscriptionPlan

/** 正在等结果的那一笔：右栏「等待支付结果」要的几样，下单那一刻记下来（金额、到账或开通什么、怎么付）。 */
interface PendingPayment {
  tradeNo: string | null
  kind: PaymentKind
  expiresAt: string | null
  amount: string
  detail: string
  method: string
  planName: string | null
}
type PaymentTerminal = AccountPaymentWindowTerminalEvent & { kind: PaymentKind; planName: string | null }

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

function channelChoice(method: PaymentMethod, showCurrency: boolean): PayChoice {
  return {
    value: method.type,
    label: paymentMethodLabel(method),
    description: showCurrency && method.provider === 'epay' ? '人民币支付，实付以渠道页面为准' : '支付金额以渠道页面为准',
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
  /** 历史账号订阅开通后把工具换过去，返回换好的工具名；缺省 = 不换（旧行为）。 */
  subscriptionActivated?: () => Promise<string[]>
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
  const info = useResource(loadInfo)
  const loadSubscriptions = useCallback(async () => {
    const [plans, subscriptions] = await Promise.all([
      api.getAccountSubscriptionPlans(),
      api.getAccountSubscriptionSelf(),
    ])
    return { plans, subscriptions }
  }, [api])
  const subscriptions = useResource(loadSubscriptions)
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
  reloadIfStale.current = () => {
    if (Date.now() - infoReadAt.current >= rechargeReloadAfterMs) reloadAll()
  }
  useReloadWhenShown(shown, () => reloadIfStale.current())
  const shownRef = useRef(shown)
  shownRef.current = shown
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
  // 报价连同同一时刻读到的优惠一起记：仅当实时复核发现金额/汇率或活动变动，或此前未展示出实付时才弹确认框。
  // offer 为 null = 这次没读到充值信息，确认框不写赠送，不报一个可能已经没有的赠送。
  const [quote, setQuote] = useState<(AccountTopupAmountQuote & {
    offer: AccountTopupInfo | null
    changeReason: string | null
  }) | null>(null)
  // 每问一次价开一轮，换档位、金额、渠道就把手上那轮作废：问价途中金额被换掉（停在这页时从活动卡片
  // 又点了一档），回来的那次报价按的是旧金额，不认它，不然确认框和付款都照旧金额走。
  const quoteRequest = useLatestRequest()
  function dropQuote() {
    quoteRequest.invalidate()
    setQuote(null)
  }
  const [purchase, setPurchase] = useState<Plan | null>(null)
  // 从「续费」点进来的，框的标题写「续费」。单独记：套餐列表重读后框里换成后台那份（followPlans），
  // 原来记在套餐上的这一笔跟着丢了，标题变成「购买」（B33，接手 #2375）。
  const [purchaseRenewing, setPurchaseRenewing] = useState(false)
  const [purchaseMethod, setPurchaseMethod] = useState('balance')
  const rechargeCardRef = useRef<HTMLDivElement>(null)
  // 框开着时后台改了这个套餐（价格、内容）或者下架了：框顶那条说清楚；下架了付款按钮灰着（N3）。
  const [purchaseNotice, setPurchaseNotice] = useState<{ title: string; body: string; gone: boolean } | null>(null)
  const [redeemOpen, setRedeemOpen] = useState(false)
  const [payment, setPayment] = useState<PendingPayment | null>(null)
  const [paymentTerminal, setPaymentTerminal] = useState<PaymentTerminal | null>(null)
  // 'preference'：星芒账号开通了订阅，那句话按眼下的扣费顺序说，客户在下面改了扣费顺序就跟着换（S3）。
  const [subscriptionTools, setSubscriptionTools] = useState<ReturnType<typeof subscriptionToolsNotice> | 'preference' | null>(null)
  const paymentChange = useRef(onPaymentChange)
  paymentChange.current = onPaymentChange
  const openTradeNo = payment?.tradeNo ?? null
  const paymentOpen = Boolean(payment)
  useEffect(() => { paymentChange.current?.(paymentOpen ? openTradeNo : null) }, [openTradeNo, paymentOpen])
  const activated = useRef(subscriptionActivated)
  activated.current = subscriptionActivated
  // 订阅开通（在线付款到账、余额买、兑换码兑成订阅）之后调一次。星芒账号不用换工具，只说一句；
  // 历史账号把用得上这份订阅的工具换一把放在订阅分组里的 Key。
  function applySubscriptionToTools() {
    subscriptionPurchased?.()
    if (accountSupports(session, 'supportsSubscriptionPreference')) {
      setSubscriptionTools('preference')
      return
    }
    const activate = activated.current
    if (!activate) return
    setSubscriptionTools({ tone: 'ok', title: '正在将工具切换为订阅额度', body: '切换完成前工具可正常使用。' })
    activate().then(
      (switched) => setSubscriptionTools(subscriptionToolsNotice({ followsPreference: false, switched })),
      (error: unknown) => setSubscriptionTools(subscriptionToolsNotice({ followsPreference: false, error: errorMessage(error, '工具切换失败。') })),
    )
  }
  const applySubscriptionRef = useRef(applySubscriptionToTools)
  applySubscriptionRef.current = applySubscriptionToTools
  const paymentRef = useRef(payment)
  const openingPayment = useRef<AccountPaymentWindowTerminalEvent[] | null>(null)
  // 「充值」按下以后先问价，问完才可能去开支付窗口（价格有变动的弹确认框，不开）：按钮问价时写「正在确认价格…」，
  // 真开始开窗了才写「正在打开支付窗口…」（C4-40「问价字」，yoyo 12-14「这些都要放进0.2.27」）。每次按下重新从问价算起。
  const [topupOpening, setTopupOpening] = useState(false)
  // 窗口关了、主进程还在后台确认的那笔订单号。结果晚到时即使提示已经收起，也要把结果摆出来。
  const followUp = useRef<{ tradeNo: string; kind: PaymentKind; planName: string | null } | null>(null)
  const acceptPaymentTerminal = (event: AccountPaymentWindowTerminalEvent) => {
    // 先认关了窗、还在后台确认的那一笔：它的结果可能赶在下一笔订单创建的那几秒里到，这时手上已经
    // 换成新的一笔（或者新的一笔没开成），也照样把结果摆出来（M3，接手 #2375）。
    const pending = followUp.current
    if (pending && event.tradeNo && event.tradeNo === pending.tradeNo && event.status !== 'closed') {
      followUp.current = null
      setPaymentTerminal({ ...event, kind: pending.kind, planName: pending.planName })
      changed()
      reloadAll()
      if (event.status === 'success' && pending.kind === 'subscription') applySubscriptionRef.current()
      return
    }
    const current = paymentRef.current
    if (!current) return
    if (event.status === 'success' && (!event.tradeNo || event.tradeNo !== current.tradeNo)) return
    if (event.tradeNo && current.tradeNo && event.tradeNo !== current.tradeNo) return
    paymentRef.current = null
    followUp.current = event.status === 'closed' && event.confirming && event.tradeNo
      ? { tradeNo: event.tradeNo, kind: current.kind, planName: current.planName }
      : null
    setPayment(null)
    setPaymentTerminal({ ...event, kind: current.kind, planName: current.planName })
    changed()
    reloadAll()
    if (event.status === 'success' && current.kind === 'subscription') applySubscriptionRef.current()
  }
  // 支付回调是一次性事件：退订与重订之间到达的那一条没有人接，订单就此丢在
  // 「等待支付结果」上。`changed` 由 AccountPage 每次渲染新建，再上一层 App.tsx 传的
  // `onAccountChanged` 同样是行内箭头，所以把 `changed` 包成 useCallback 也挡不住
  // ——余额 store 每 30 秒 publish 一次就会重订一次。改成让订阅只依赖 `api`，回调
  // 本身从 ref 取最新的一份（与 pages-account 的 refreshGroupsRef 同一写法）。
  const acceptPaymentTerminalRef = useRef(acceptPaymentTerminal)
  acceptPaymentTerminalRef.current = acceptPaymentTerminal
  function paymentOpened(result: PendingPayment) {
    const buffered = openingPayment.current ?? []
    openingPayment.current = null
    paymentRef.current = result
    setPaymentTerminal(null)
    setSubscriptionTools(null)
    setPayment(result)
    const previousFollowUp = followUp.current
    for (const event of buffered) acceptPaymentTerminal(event)
    // 主进程开新窗时只停止上一笔的后台确认。关窗通知可能比开窗回复先到，回放时刚记下的新订单要继续跟。
    if (followUp.current === previousFollowUp) followUp.current = null
  }
  // 下单没成（报错、账号刚换）：创建那几秒里缓下来的结果没有新的一笔可对，照常过一遍，
  // 不然关了窗、还在后台确认的上一笔到账了也没人说（M3）。
  function releaseBufferedTerminals() {
    const buffered = openingPayment.current ?? []
    openingPayment.current = null
    for (const event of buffered) acceptPaymentTerminal(event)
  }
  useEffect(() => {
    const available = info.data?.paymentMethods ?? []
    setMethod((current) =>
      available.some((item) => item.type === current)
        ? current
        : available[0]?.type ?? '',
    )
  }, [info.data?.paymentMethods])
  useEffect(
    () =>
      api.onAccountPaymentWindowTerminal((event) => {
        if (openingPayment.current) {
          if (openingPayment.current.length < 8) openingPayment.current.push(event)
          return
        }
        acceptPaymentTerminalRef.current(event)
      }),
    [api],
  )
  const methods = info.data?.paymentMethods ?? []
  // 充值表单只摆能按易支付下单的渠道，订阅专用的结账渠道只在买套餐时出现（B30）。
  const topupMethods = topupPaymentMethods(methods)
  const paymentMethod =
    topupMethods.find((item) => item.type === method) ?? topupMethods[0]
  const topupMinimum = Math.max(
    info.data?.minTopup ?? 1,
    paymentMethod?.minTopup ?? 0,
  )
  const presetAmounts = info.data?.amountOptions ?? [10, 20, 50, 100, 200, 500, 1000, 2000]
  const amountText = custom !== '' ? custom : String(presetValue)
  const amountValue = isQuotableAmount(Number(amountText), topupMinimum) ? Number(amountText) : null
  const historical = accountSiteId(session) === 'solov-api'
  const showEstimate = canShowTopupEstimate(amountValue ?? topupMinimum, info.data, historical)
  // 框里填的不对，或者没填而默认那档低于这个渠道的最低额（渠道是自动选上的，没走下面换渠道时的重置），
  // 都在框下面说清楚，不然「充值」灰着没有一句话。
  const amountBad = Boolean(info.data) && amountValue === null
  const quoting = Boolean(info.data && paymentMethod) && !offline
  const tierQuotes = useTopupQuotes({
    quote: async (value) => (await api.quoteAccountTopupAmount({ amount: value })).payableAmount,
    presets: presetAmounts,
    // 选中的那个数也要问：它可能不在头几档里（活动卡片带来的、默认 10 不在后台的档位里），不问「实付」就一直转。
    custom: amountValue,
    enabled: quoting,
    resetKey: info.data,
  })
  function tierView(value: number) {
    if (!canShowTopupEstimate(value, info.data, historical)) {
      return { credited: null, paid: null, bonus: null, quoting: false, label: `充值金额 ${value}` }
    }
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
  const chosenQuoteState = amountValue === null || !info.data || !showEstimate ? undefined : tierQuotes.get(amountValue)
  const chosenPayable = typeof chosenQuoteState === 'number' && Number.isFinite(chosenQuoteState) ? chosenQuoteState : null
  const chosenPayablePrefix = payableSymbol(paymentMethod?.provider) || undefined
  const rawCredited = amountValue === null || !showEstimate ? null : topupCreditedUsd(amountValue, multiplier)
  const chosenCredited = rawCredited !== null && Number.isFinite(rawCredited) ? rawCredited : null
  const chosenGift = amountValue === null || !info.data || !showEstimate ? null : topupGift(amountValue, info.data)
  const bonusNext = amountValue !== null && info.data && showEstimate ? nextTopupBonusIncentive(amountValue, info.data) : null
  const customConversionHint = !amountBad && custom !== '' && amountValue !== null
    ? (multiplier !== undefined && chosenCredited !== null ? `预计到账 ${creditedMoney(chosenCredited)}` : chosenTier?.paid ? `预计实付 ${chosenTier.paid}` : undefined)
    : undefined
  const balanceUsd = balance && Number.isFinite(balance.displayAmount) ? balance.displayAmount : null
  const afterUsd = balanceUsd !== null && chosenCredited !== null ? Math.round((balanceUsd + chosenCredited) * 100) / 100 : null
  const runway = afterUsd === null ? null : buildBalanceRunway({
    walletUsd: afterUsd,
    subscription: summary?.subscription ?? null,
    subscriptionUnknown: summary?.subscriptionUnknown,
    subscriptionOnly: summary?.subscriptionOnly,
    weekUsageUsd: summary?.weekUsageUsd ?? null,
  })
  // 确认框打开后可能又重读了渠道。任一份规则不完整都不能拿旧试算当实付。
  const quoteCredited = quote && canShowTopupEstimate(quote.amount, quote.offer, historical) && canShowTopupEstimate(quote.amount, info.data, historical)
    ? topupCreditedUsd(quote.amount, quote.offer?.creditMultiplier ?? multiplier) : null
  const quoteGift = quote?.offer && quoteCredited !== null ? topupGift(quote.amount, quote.offer) : null
  async function openTopupPayment(
    amount: number,
    targetMethod: PaymentMethod,
    credited: number | null,
    shownPayable: number | null,
  ) {
    const input = buildTopupPaymentInput(amount, targetMethod, shownPayable)
    openingPayment.current = []
    setTopupOpening(true)
    try {
      const result = await api.createAccountTopupPayment(input)
      if (!result.opened) return false
      paymentOpened({
        kind: 'topup',
        tradeNo: result.tradeNo,
        expiresAt: null,
        amount: result.confirmedPayableText ?? (input.shownPayable == null ? '—' : `¥${input.shownPayable.toFixed(2)}`),
        detail: credited === null ? '—' : creditedMoney(credited),
        method: paymentMethodLabel(targetMethod),
        planName: null,
      })
      return true
    } finally { releaseBufferedTerminals() }
  }
  const quoteTopup = () => {
    const request = quoteRequest.begin()
    setTopupOpening(false)
    void operation.execute(
      'quote',
      async () => {
        if (offline) throw new Error(offlineActionMessage)
        const value = validateTopupAmount(Number(amountText), topupMinimum)
        if (!paymentMethod) throw new Error('暂时没有可用的支付渠道。')
        const shownState = tierQuotes.get(value)
        const shownPayable = showEstimate && typeof shownState === 'number' ? shownState : null
        const shownCredited = topupCreditedUsd(value, info.data?.creditMultiplier)
        const shownGift = info.data ? topupGift(value, info.data) : null
        const hadMultiplier = info.data?.creditMultiplier !== undefined
        // 页面可能摆了很久，活动早就撤了或改了：充值信息和报价一起重新问；
        // 核对无变动则直接拉起支付窗口，仅当实付/汇率/活动变动或未展示过实付时才弹确认框提醒。
        const [fresh, next] = await Promise.all([
          api.getAccountTopupInfo().catch(() => null),
          api.quoteAccountTopupAmount({ amount: value }),
        ])
        if (fresh && !sameTopupInfo(info.data, fresh)) info.setData(fresh)
        // 金额在问价途中换了：既不下单也不弹确认框，按钮回到「充值」，客户照新金额再点一次。
        if (!request()) return false
        const activeMethod = fresh
          ? topupPaymentMethods(fresh.paymentMethods).find((item) => item.type === paymentMethod.type) ?? null
          : paymentMethod
        if (!activeMethod) throw new Error('当前支付方式暂不可用，请重新选择。')
        // 页面摆着的这段时间后台可能调高了最低充值额：按刚读到的那份再核一遍，不再按旧额度下单（M4，接手 #2375）。
        // 上面已经把新的一份换进页面，金额框下面同时写出这一句。
        if (fresh) validateTopupAmount(value, Math.max(fresh.minTopup ?? 1, activeMethod.minTopup ?? 0))
        const freshKnown = canShowTopupEstimate(next.amount, fresh, historical)
        const freshCredited = topupCreditedUsd(next.amount, fresh?.creditMultiplier ?? info.data?.creditMultiplier)
        const freshGift = fresh ? topupGift(next.amount, fresh) : null
        const decision = evaluateTopupCheckout({
          shownPayable,
          freshPayable: next.payableAmount,
          shownCredited,
          freshCredited,
          shownGift,
          freshGift,
          freshInfoAvailable: Boolean(fresh),
          hasMultiplier: hadMultiplier,
        })
        if (decision.action === 'direct' && freshKnown) {
          return openTopupPayment(next.amount, activeMethod, freshCredited, shownPayable)
        }
        setQuote({ ...next, offer: fresh, changeReason: decision.action === 'confirm' ? decision.reason : null })
        return false
      },
      (opened) => (opened ? '已打开支付窗口' : null),
    )
  }
  const pay = () => {
    if (!quote || !paymentMethod) return
    void operation.execute(
      'payment',
      async () => {
        const opened = await openTopupPayment(quote.amount, paymentMethod, quoteCredited, quoteCredited === null ? null : quote.payableAmount)
        setQuote(null)
        return opened
      },
      (opened) => (opened ? '已打开支付窗口' : null),
    )
  }
  const purchaseLine = purchase ? balancePurchaseLine(balanceUsd, purchase) : null
  // 套餐列表重读回来、点付款之前都走这里：框里换成后台现在那份；价格、内容变了或者下架了，
  // 框顶摆出那条并返回 false，付款先停下让客户再看一眼。
  function followPlans(seen: Plan, fresh: readonly Plan[]): boolean {
    const next = followPurchasePlan(seen, fresh)
    const plan = next.plan
    if (plan && plan !== seen) {
      setPurchase(plan)
      const channels = subscriptionPaymentMethods(plan, methods, info.data ?? undefined)
      const short = balancePurchaseLine(balanceUsd, plan).short
      setPurchaseMethod((current) => purchaseMethodFor(plan, channels, short, current))
    }
    // 价格、内容都没变，可后台把它改成不能用余额付了，客户选的正是余额：上面已把支付方式换掉，这次不下单（M2）。
    // 以前照样按余额下单，被后台拒掉，弹一句后台的原话。
    const balanceGone = next.change === 'none' && purchaseMethod === 'balance' && !next.plan.allowBalancePay
    const notice = balanceGone ? purchaseBalanceGoneNotice : purchasePlanNotice(next.change, seen, plan)
    if (notice) setPurchaseNotice({ ...notice, gone: next.change === 'gone' })
    // 又上架了：「已下架」那条和灰着的付款按钮一起收起；价格那条留着，客户还没再点过。
    else setPurchaseNotice((current) => current?.gone ? null : current)
    return next.change === 'none' && !balanceGone
  }
  // 框开着时列表在后台重读过（窗口回到前台、付款结果回来）：框里跟着换，不再摆着旧价。
  useEffect(() => {
    const fresh = subscriptions.data?.plans
    if (purchase && fresh) followPlans(purchase, fresh)
  }, [subscriptions.data, purchase])
  const purchasePlan = () => {
    if (!purchase) return
    const plan = purchase
    void operation.execute(
      'subscribe',
      async () => {
        // 服务端只认套餐编号、照这一刻的价扣：先按编号再读一遍，跟框里写的对不上就不下单。
        const fresh = await api.getAccountSubscriptionPlans()
        subscriptions.setData((current) => current && { ...current, plans: fresh })
        if (!followPlans(plan, fresh)) return false
        if (purchaseMethod === 'balance') {
          if (!accountSupports(session, 'supportsSubscriptionBalancePurchase')) throw new Error('当前账号暂不支持余额购买订阅。')
          if (purchaseLine?.short) throw new Error('余额不足，请选择其他支付方式')
          await api.purchaseAccountSubscriptionWithBalance(plan.id)
        } else {
          if (!accountSupports(session, 'supportsSubscriptionPayment')) throw new Error('当前账号不支持在星芒中购买订阅。')
          const payMethod = methods.find((item) => item.type === purchaseMethod)
          if (!payMethod || payMethod.provider === 'waffo')
            throw new Error('该支付渠道暂不支持订阅。')
          openingPayment.current = []
          try {
            const result = await api.createAccountSubscriptionPayment(
              buildSubscriptionPaymentInput(plan.id, payMethod),
            )
            paymentOpened({
              ...result,
              kind: 'subscription',
              amount: planPriceText(plan),
              detail: [plan.title, planDurationText(plan)].filter(Boolean).join(' '),
              method: paymentMethodLabel(payMethod),
              planName: plan.title,
            })
          } finally { releaseBufferedTerminals() }
        }
        setPurchase(null)
        await subscriptions.reload()
        changed()
        if (purchaseMethod === 'balance') applySubscriptionToTools()
        return true
      },
      (done) => !done ? null : purchaseMethod === 'balance' ? `${plan.title}已开通` : '已打开支付窗口',
    )
  }
  // 报价、充值码、买套餐三个弹窗共用一个 operation：打开时先清掉上一回的报错，弹窗里也只摆
  // 自己那个动作的失败。先点的别的动作（算价、存扣费顺序）赶在弹窗开着时才失败，只上页头那条。
  function dialogFailure(name: string) {
    return operation.failed === name ? { error: operation.error, detail: operation.detail } : {}
  }
  function openPurchase(plan: Plan, renewing = false) {
    const channels = subscriptionPaymentMethods(plan, methods, info.data ?? undefined)
    const short = balancePurchaseLine(balanceUsd, plan).short
    operation.clearDisplayed()
    setPurchaseNotice(null)
    setPurchase(plan)
    setPurchaseRenewing(renewing)
    setPurchaseMethod(purchaseMethodFor(plan, channels, short))
  }
  // 「去充值差额」只给能用余额买的套餐：历史账号的套餐都不能用余额买（后台不许用余额买的套餐同理），叫客户先充值
  // 再「用余额支付」，充完回来框里照样没有余额那一项，只能再在线付一次。
  const purchaseShortfall = purchase && purchase.allowBalancePay && accountSupports(session, 'supportsSubscriptionBalancePurchase')
    ? balancePurchaseShortfallUsd(balanceUsd, purchase)
    : null
  function topupForShortfall(shortfall: number) {
    const target = shortfallTopupAmount(shortfall, topupMinimum, multiplier)
    setPurchase(null)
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
    operation.clearDisplayed()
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
        setCode('')
        setRedeemOpen(false)
        changed()
        void info.reload()
        await subscriptions.reload()
        if (result.type === 'subscription') applySubscriptionToTools()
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
          await subscriptions.reload()
        },
        '扣费顺序已保存',
      )
  }
  // 读不到就说读不到，手上有旧的一份也一样（同各页列表）：付完款再读订阅没成，不能还摆着「还没有订阅」。
  const infoFailed = Boolean(info.error) && !info.loading
  const noMethods = Boolean(info.data) && topupMethods.length === 0
  const subscriptionsFailed = Boolean(subscriptions.error) && !subscriptions.loading
  const plans = subscriptions.data?.plans ?? []
  const ownSubscriptions = subscriptions.data?.subscriptions.allSubscriptions ?? []
  const preference: AccountSubscriptionBillingPreference = subscriptions.data?.subscriptions.billingPreference ?? 'subscription_first'
  // 扣费顺序只在用得上时摆：手上有订阅，或者已经改过（改成「只用订阅」以后订阅到期了，得改得回来）。
  const showPreference = accountSupports(session, 'supportsSubscriptionPreference') && Boolean(subscriptions.data)
    && (ownSubscriptions.length > 0 || preference !== 'subscription_first')
  const toolsNotice = subscriptionTools === 'preference' ? subscriptionToolsNotice({ followsPreference: true, preference }) : subscriptionTools
  const canBuy = (plan: Plan) => accountSupports(session, 'supportsSubscriptionPayment') || (plan.allowBalancePay && accountSupports(session, 'supportsSubscriptionBalancePurchase'))
  const terminal = paymentTerminal ? paymentTerminalPresentation(paymentTerminal.status, paymentTerminal.confirming, paymentTerminal.kind) : null
  const TerminalIcon = terminal ? resultIcons[terminal.tone] : Info
  const purchaseChoices: PayChoice[] = purchase ? [
    ...(purchase.allowBalancePay ? [{
      value: 'balance',
      label: '账号余额',
      description: purchaseLine?.text ?? '',
      leading: <Wallet size={16} />,
      disabled: purchaseLine?.short,
    }] : []),
    ...subscriptionPaymentMethods(purchase, methods, info.data ?? undefined).map((item) => channelChoice(item, !historical || item.currency === 'CNY')),
  ] : []
  return (
    <>
      <ResultNotice error={operation.error} detail={operation.detail} message={payment || paymentTerminal ? '' : operation.message} />
      {paymentTerminal && terminal && (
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
          <Button variant="ghost" size="sm" icon={X} aria-label="收起提示" title="收起提示" onClick={() => setPaymentTerminal(null)} />
        </section>
      )}
      {toolsNotice && (
        <Notice
          tone={toolsNotice.tone}
          title={toolsNotice.title}
          body={toolsNotice.body}
          actions={
            <>
              {toolsNotice.action === 'health' && openHealth && (
                <Button size="sm" onClick={openHealth} testId="account-subscription-health">
                  前往检查页
                </Button>
              )}
              <Button size="sm" onClick={() => setSubscriptionTools(null)}>收起提示</Button>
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
                        <span className="v2-recharge-tier-credited"><small>{tier.credited === null ? '充值金额' : '到账'}</small>{tier.credited ?? value}</span>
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
                    label={!showEstimate ? '自定义金额' : multiplier !== undefined ? '自定义金额（人民币）' : '自定义金额（美元）'}
                    leading={!showEstimate ? undefined : multiplier !== undefined ? '¥' : '$'}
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
                {topupMethods.length > 0 && (
                  <>
                    <hr className="v2-recharge-divider" />
                    <h3 className="v2-recharge-heading">支付方式</h3>
                    <PayChoices
                      name="account-payment"
                      choices={topupMethods.map((item) => channelChoice(item, showEstimate))}
                      value={paymentMethod?.type ?? ''}
                      onChange={(next) => {
                        const nextMethod = topupMethods.find((item) => item.type === next)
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
                    async () => {
                      await api.closeAccountPaymentWindow()
                      paymentRef.current = null
                      setPayment(null)
                    },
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
              {runway?.days !== null && runway?.days !== undefined && (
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
              {operation.busy === 'payment' || (operation.busy === 'quote' && topupOpening) ? '正在打开支付窗口…' : operation.busy === 'quote' ? '正在确认价格…' : '充值'}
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
            description={<FailureReason error={subscriptions.error} detail={subscriptions.detail} />}
            retry={() => void subscriptions.reload()}
          />
        ) : ownSubscriptions.length ? (
          ownSubscriptions.map((subscription) => (
            <ListRow
              key={subscription.id}
              icon={Zap}
              title={
                subscription.groupName || (subscription.source === 'sub2api' ? `订阅分组 ${subscription.planId}` : plans.find(
                  (plan) => plan.id === subscription.planId,
                )?.title ?? `订阅 ${subscription.planId}`)
              }
              badge={
                <Pill tone={subscriptionStateFor(subscription.status).tone}>
                  {subscriptionStateFor(subscription.status).label}
                </Pill>
              }
              desc={subscription.quotaPeriods ? <>
                {subscription.quotaPeriods.map((period) => <span key={period.period} style={{ display: 'block' }}>
                  {{ daily: '日额度', weekly: '周额度', monthly: '月额度' }[period.period]}：
                  已用 {quotaMoney(period.used, balance)} · {period.limitState === 'unlimited' ? '不限额'
                    : period.limitState === 'unknown' ? '限额暂未提供'
                    : `限额 ${quotaMoney(period.limit, balance)} · 剩余 ${quotaMoney(period.used === null ? null : Math.max(0, period.limit! - period.used), balance)}${subscriptionResetSuffix(subscription, period)}`}
                </span>)}
                <span>{subscriptionExpiry(subscription.endsAt)}</span>
              </> : `剩余 ${quotaMoney(subscription.amountTotal === null || subscription.amountUsed === null ? null : Math.max(0, subscription.amountTotal - subscription.amountUsed), balance)}${subscriptionResetSuffix(subscription, null)} · ${subscriptionExpiry(subscription.endsAt)}`}
            />
          ))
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
              const own = planSubscription(plan, ownSubscriptions)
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
      {/* 点了「打开支付窗口」以后订单就在后台创建了：这几秒里关了框，订单照样建好、支付窗口照样弹出来，
          所以取消、右上角关闭和 Esc 都先锁住，框里说清楚（B31「充值下单锁框」，yoyo 12-15「全部按照推荐」）。 */}
      <Dialog
        open={Boolean(quote)}
        title="确认充值报价"
        onClose={() => setQuote(null)}
        busy={operation.busy === 'payment'}
        footer={
          <>
            <Button onClick={() => setQuote(null)} disabled={operation.busy === 'payment'}>取消</Button>
            <Button
              variant="primary"
              icon={CreditCard}
              loading={operation.busy === 'payment'}
              onClick={pay}
            >
              打开支付窗口
            </Button>
          </>
        }
      >
        {quote?.changeReason && (
          <div className="v2-recharge-quote-notice">
            <Notice tone="warn" title="充值报价已变动" body={quote.changeReason} testId="account-recharge-quote-changed" />
          </div>
        )}
        {quote && (
          <div className="v2-recharge-quote">
            {quoteCredited === null
              ? <Row label="充值金额"><b>{quote.amount}</b></Row>
              : <Row label="到账"><b>{creditedMoney(quoteCredited)}</b></Row>}
            {quoteGift && (
              <Row label="其中活动赠送" testId="account-recharge-quote-bonus">
                <span className="v2-recharge-gift">{creditedMoney(quoteGift.bonus)}（多送 {quoteGift.percent}%）</span>
              </Row>
            )}
            <Row label="应付金额"><b>{quoteCredited === null ? '—' : `${payableSymbol(paymentMethod?.provider)}${quote.payableAmount.toFixed(2)}`}</b></Row>
            <Row label="支付方式"><span>{paymentMethod ? paymentMethodLabel(paymentMethod) : ''}</span></Row>
          </div>
        )}
        <p className="v2-acct-note">实际扣款以支付页面为准。支付完成后，支付窗口将自动关闭并刷新余额。</p>
        {operation.busy === 'payment' && <p className="v2-acct-note" role="status">正在创建订单，已提交的订单无法在此撤回。</p>}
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
        title={`${purchaseRenewing ? '续费' : '购买'}${purchase?.title ?? '订阅'}`}
        onClose={() => setPurchase(null)}
        busy={operation.busy === 'subscribe'}
        footer={
          <>
            <Button onClick={() => setPurchase(null)} disabled={operation.busy === 'subscribe'}>取消</Button>
            <Button
              variant="primary"
              icon={purchaseMethod === 'balance' ? Wallet : CreditCard}
              loading={operation.busy === 'subscribe'}
              disabled={!purchaseMethod || purchaseNotice?.gone}
              onClick={purchasePlan}
            >
              {purchaseMethod === 'balance' && purchase ? `使用余额支付 ${planPriceText(purchase)}` : '打开支付窗口'}
            </Button>
          </>
        }
      >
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
        <PayChoices name="account-subscription-payment" choices={purchaseChoices} value={purchaseMethod} onChange={setPurchaseMethod} stacked />
        {purchaseLine?.short && purchaseShortfall !== null && !noMethods && Boolean(info.data) && (
          <div className="v2-recharge-shortfall">
            <span>当前余额不足，可先充值至少 ${purchaseShortfall} 后再用余额支付</span>
            <Button size="sm" onClick={() => topupForShortfall(purchaseShortfall)} testId="account-subscription-topup-shortfall">
              去充值差额
            </Button>
          </div>
        )}
        {operation.busy === 'subscribe' && <p className="v2-acct-note" role="status">正在提交，已提交的订单无法在此撤回。</p>}
        <ResultNotice {...dialogFailure('subscribe')} />
      </Dialog>
    </>
  )
}

// 「我的订阅」每份订阅那一行的到期：和账号概览、密钥行同一个写法（「10月1日到期」，#1133 第 6 条）；
// 读不出日期时照旧写原样。
function subscriptionExpiry(endsAt: string): string {
  const day = shortDate(endsAt)
  return day ? `${day}到期` : `到期 ${displayDate(endsAt)}`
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
  /** 历史账号的实付币种由每笔订单给出。 */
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
  const resource = useResource(load)
  useRefreshRequest(refreshRequest, () => void resource.reload())
  const failed = Boolean(resource.error) && !resource.loading
  // 付款有了结果（到账、超时、没付成、窗口关了）都重读一次，状态跟着变。
  useEffect(() => api.onAccountPaymentWindowTerminal(() => void resource.reload()), [api, resource.reload])
  // 刚打开支付窗口：新下的那一单要出现在列表里，标着「支付窗口开着」。
  const seenTradeNo = useRef(openTradeNo ?? null)
  useEffect(() => {
    const next = openTradeNo ?? null
    if (next === seenTradeNo.current) return
    seenTradeNo.current = next
    if (next) void resource.reload()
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
              const paid = orderPaidText(order, multiplierAccount)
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
