import { useEffect, useRef, useState } from 'react'
import { billingToday, sampleOrders } from '../../fixtures/billing'
import { sidebarAccount } from '../../fixtures/shell'
import type { OrderRecord } from '../../pages/settings/orders/orders-view'
import { PaymentDialog } from '../../pages/settings/purchase/PaymentDialog'
import { describeKeptOrder, type PaymentRecord, type PaymentStage } from '../../pages/settings/purchase/payment-view'
import { RechargeCodeDialog } from '../../pages/settings/recharge/RechargeCodeDialog'
import { RechargePage, type RechargeData } from '../../pages/settings/recharge/RechargePage'
import { resolveTopupAmount, type AmountChoice, type TopupMethod, type TopupQuote } from '../../pages/settings/recharge/recharge-view'
import { definePreviewPage, type PreviewContext } from '../preview-page'
import { monday } from '../sample-scenes'

interface RechargeLook {
  /** 应付金额读到哪一步。缺省是读到了。 */
  price?: TopupQuote['status']
  choice?: AmountChoice
  customAmount?: string
  stage?: PaymentStage
  code?: { value: string; error?: string; done?: boolean }
}

const methods: ReadonlyArray<TopupMethod> = [
  { id: 'alipay', label: '支付宝', mark: 'alipay', minimum: 1 },
  { id: 'wxpay', label: '微信支付', mark: 'wechat', minimum: 1 },
]

/** 到账多少、付多少，成套给。数是编的，跟任何站点的活动无关。 */
const offers: ReadonlyArray<readonly [credited: number, payable: number]> = [[30, 30], [63, 60], [100, 90], [315, 270], [540, 450]]

function payableOf(credited: number): number {
  return offers.find(([amount]) => amount === credited)?.[1] ?? credited
}

function quoteOf(credited: number, status: TopupQuote['status'] = 'ready'): TopupQuote {
  const payable = payableOf(credited)
  const known = { credited, bonus: credited > payable ? credited - payable : null }
  return status === 'ready' ? { status, payable, ...known } : { status, ...known }
}

function tiersOf(status?: TopupQuote['status']): ReadonlyMap<number, TopupQuote> {
  return new Map(offers.map(([credited]) => [credited, quoteOf(credited, status)]))
}

const data: Extract<RechargeData, { status: 'ready' }> = {
  status: 'ready',
  amounts: offers.map(([credited]) => credited),
  tiers: tiersOf(),
  minimum: 1,
  methods,
  supportsCodes: true,
  recentOrders: sampleOrders.filter(({ kind }) => kind !== 'subscription'),
}

function paidToday(amount: number, kind: 'topup' | 'code', method: OrderRecord['method']): OrderRecord {
  return { id: `today-${kind}`, kind, planTitle: null, method, amount, status: 'paid', currency: 'CNY', creditCurrency: 'USD', canContinue: false, day: billingToday, time: '19:47', paidTime: '19:48', number: sampleTradeNo, creditedAmount: amount, monthlyQuota: null, invoice: kind === 'topup' ? 'available' : 'none' }
}

const sampleTradeNo = 'XM202612231946318204'
const startingBalance = 128.5
const codeAmount = 20

/** 界面稿里只认这几个示例充值码。 */
function redeemSample(code: string): string | null {
  if (code === '') return '请输入充值码'
  if (code === 'XMAI-2026-8F3K') return null
  if (code.includes('OLD')) return '该充值码已过期'
  return '充值码无效，请检查后重试'
}

function RechargePreview({ look, context }: { look: RechargeLook; context: PreviewContext }) {
  const [choice, setChoice] = useState<AmountChoice>(look.choice ?? 100)
  const [customAmount, setCustomAmount] = useState(look.customAmount ?? '')
  const [methodId, setMethodId] = useState('alipay')
  const [stage, setStage] = useState(look.stage ?? null)
  const [clicked, setClicked] = useState(false)
  const [code, setCode] = useState(look.code ?? null)
  const [newOrder, setNewOrder] = useState(look.stage === 'success' ? paidToday(100, 'topup', 'alipay') : look.code?.done ? paidToday(codeAmount, 'code', null) : null)
  const [balance, setBalance] = useState(startingBalance + (newOrder?.amount ?? 0))
  const [previousBalance, setPreviousBalance] = useState<number | null>(null)
  const timer = useRef(0)
  const amount = resolveTopupAmount(choice, customAmount)
  const method = methods.find(({ id }) => id === methodId)

  // 点出来的付款过几秒就当付成了；直接打开的画面停在那一步。
  useEffect(() => {
    if (!clicked || stage !== 'waiting') return undefined
    timer.current = window.setTimeout(() => {
      setPreviousBalance(balance)
      setBalance(balance + (amount ?? 0))
      setNewOrder(paidToday(amount ?? 0, 'topup', method?.mark ?? null))
      setStage('success')
    }, 3600)
    return () => window.clearTimeout(timer.current)
  }, [clicked, stage, balance, amount, method])

  function pay() {
    setPreviousBalance(null)
    setClicked(true)
    setStage('waiting')
  }

  function closePayment() {
    if (stage === 'waiting') context.notify({ text: describeKeptOrder(15), actionLabel: '继续支付', onAction: pay })
    setStage(null)
  }

  function redeem() {
    if (!code) return
    const error = redeemSample(code.value)
    if (error === null) {
      setBalance(balance + codeAmount)
      setNewOrder(paidToday(codeAmount, 'code', null))
    }
    setCode(error === null ? { value: '', done: true } : { value: code.value, error })
  }

  const payment: PaymentRecord | null = stage && {
    stage,
    method: method?.mark ?? 'other',
    methodLabel: method?.label ?? '',
    payable: payableOf(amount ?? 0),
    payableCurrency: 'CNY',
    tradeNo: sampleTradeNo,
    purpose: { kind: 'topup', credited: amount ?? 0, bonus: (amount ?? 0) - payableOf(amount ?? 0), currency: 'USD', newBalance: balance },
  }
  return (
    <>
      <RechargePage
        data={{ ...data, tiers: tiersOf(look.price), recentOrders: newOrder ? [newOrder, ...data.recentOrders] : data.recentOrders }}
        today={billingToday}
        amountCurrency="USD"
        balance={balance}
        balanceCurrency="USD"
        choice={choice}
        customAmount={customAmount}
        methodId={methodId}
        quote={quoteOf(amount ?? 0, look.price)}
        paying={false}
        onChoose={setChoice}
        onCustomAmountChange={setCustomAmount}
        onSelectMethod={setMethodId}
        onRetryQuote={() => undefined}
        onPay={pay}
        onUseCode={() => setCode({ value: '' })}
        onShowOrders={() => context.goTo('orders')}
        onOpenOrder={() => context.goTo('orders')}
        onContinuePayment={pay}
        onRetry={() => undefined}
      />
      {payment && (
        <PaymentDialog
          payment={payment}
          previousBalance={previousBalance}
          canReopen
          busy={false}
          onOpenInvoice={() => context.goTo('orders')}
          onReopen={() => context.notYet()}
          onCheckAgain={() => setStage('unconfirmed')}
          onPayAgain={pay}
          onShowOrders={() => context.goTo('orders')}
          onContactSupport={() => context.notYet()}
          onCopy={() => context.notify({ text: '已复制' })}
          onClose={closePayment}
        />
      )}
      {code && (
        <RechargeCodeDialog
          code={code.value}
          busy={false}
          error={code.error ?? null}
          done={code.done ? `$20.00 已到账，当前余额 $${balance.toFixed(2)}` : null}
          onChange={(value) => setCode({ value })}
          onSubmit={redeem}
          onUseAnother={() => setCode({ value: '' })}
          onClose={() => setCode(null)}
        />
      )}
    </>
  )
}

const redeemedAccount = { ...sidebarAccount, balance: '148.50' }
const rechargedAccount = { ...sidebarAccount, balance: '228.50' }

export default definePreviewPage<RechargeLook>({
  id: 'recharge',
  place: 'settings',
  data: {},
  scenarios: {
    设置_余额充值: { scene: monday },
    设置_余额充值_自定义金额: { scene: monday, data: { choice: 'custom', customAmount: '80' } },
    设置_余额充值_正在获取金额: { scene: monday, data: { price: 'loading' } },
    设置_余额充值_获取失败: { scene: monday, data: { price: 'failed' } },
    付款1_等待支付: { scene: monday, data: { stage: 'waiting' } },
    付款2_支付成功: { scene: monday, account: rechargedAccount, data: { stage: 'success' } },
    付款3_未到账: { scene: monday, data: { stage: 'unconfirmed' } },
    付款4_失败: { scene: monday, data: { stage: 'failed' } },
    充值码1_使用: { scene: monday, data: { code: { value: 'XMAI-OLD-2026', error: '该充值码已过期' } } },
    充值码2_已到账: { scene: monday, account: redeemedAccount, data: { code: { value: '', done: true } } },
    返回8_付款中关闭: { scene: monday, toast: { text: describeKeptOrder(15), actionLabel: '继续支付' } },
    发票15_付款成功后开票: { scene: monday, account: rechargedAccount, data: { stage: 'success' } },
  },
  draw: (look, context) => <RechargePreview look={look} context={context} />,
})
