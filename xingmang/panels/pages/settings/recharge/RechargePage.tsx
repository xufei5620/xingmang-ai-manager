import { useRef, type CSSProperties } from 'react'
import { SettingsPage } from '../../../app/SettingsDialog'
import { Button } from '../../../ui/controls'
import { Icon } from '../../../ui/Icon'
import { RecentOrders } from '../orders/OrderRow'
import { PaymentReviewNotice } from '../orders/OrdersPage'
import type { OrderRecord } from '../orders/orders-view'
import { estimateTextWidth, MethodPicker, PayPanel, type BillRow } from '../purchase/PurchaseParts'
import { useCountedAmount } from '../purchase/use-counted-amount'
import type { Day } from '../records/calendar'
import { formatMoney, type Currency } from '../records/money'
import { EmptyRecords, RecordsFailed, RecordsSkeleton, Working, type RecordsFailure } from '../records/RecordParts'
import { cleanCustomAmount, describeTier, describeTopupResult, findCustomAmountProblem, formatTidyMoney, resolveTopupAmount, resolveTopupStep, type AmountChoice, type TopupMethod, type TopupQuote } from './recharge-view'
import '../records/records.css'
import './recharge.css'

export type RechargeData =
  | { status: 'loading' }
  | RecordsFailure
  | {
      status: 'ready'
      /** 金额选项、最低金额和支付方式都照站点返回的写。一种支付方式都没有就是暂时不能充值。 */
      amounts: ReadonlyArray<number>
      tiers?: ReadonlyMap<number, TopupQuote>
      minimum: number
      methods: ReadonlyArray<TopupMethod>
      supportsCodes: boolean
      recentOrders: ReadonlyArray<OrderRecord>
      paymentNeedsReview?: true
    }

export interface RechargePageProps {
  data: RechargeData
  /** 仅定位充值记录时等订单读完，其他设置项不必等这次请求。 */
  orderStatus?: 'loading' | 'ready' | 'failed'
  today: Day
  /** 充值档位的单位。历史账号实付币种不明时不标货币。 */
  amountCurrency: Currency
  balance: number | null
  balanceCurrency: Currency
  choice: AmountChoice | null
  customAmount: string
  methodId: string | null
  quote: TopupQuote
  /** 正在下单，按钮先不让再点。 */
  paying: boolean
  onChoose(choice: AmountChoice): void
  onCustomAmountChange(text: string): void
  onSelectMethod(id: string): void
  onRetryQuote(): void
  onQuoteChanged?(): void
  onPay(amount: number, methodId: string): void
  onUseCode(): void
  onShowOrders(): void
  onOpenOrder(order: OrderRecord): void
  onContinuePayment(order: OrderRecord): void
  onRetry(): void
}

function CountedMoney({ amount, currency }: { amount: number; currency: Currency }) {
  return <>{formatMoney(useCountedAmount(amount, 420), currency)}</>
}

export function RechargePage(props: RechargePageProps) {
  const { data, today, amountCurrency, balance, balanceCurrency, choice, customAmount, methodId, quote, paying } = props
  const customInput = useRef<HTMLInputElement>(null)
  const pressed = useRef<{ amount: number | null; methodId: string | null; payable: number | null } | null>(null)
  if (data.status === 'loading') return <SettingsPage section="recharge"><RecordsSkeleton rows={6} /></SettingsPage>
  if (data.status === 'failed') return <SettingsPage section="recharge"><div role="alert"><RecordsFailed message={data.message} onRetry={props.onRetry} /></div></SettingsPage>

  const { amounts, minimum, methods, supportsCodes, recentOrders } = data
  // 按档位预留千分位和两位小数，不能等报价陆续回来才换列、把鼠标下面的档位换掉。
  const largest = amounts.reduce((max, value) => Math.max(max, value), 0)
  const tierWidth = estimateTextWidth(formatMoney(largest, amountCurrency))
  const method = methods.find(({ id }) => id === methodId) ?? null
  const amount = resolveTopupAmount(choice, customAmount)
  const problem = findCustomAmountProblem(choice, customAmount)
  const step = resolveTopupStep({ amount, problem, minimum, method, quote, paying, currency: amountCurrency })
  const selected = amount !== null && step.kind !== 'blocked'
  const credited = selected ? quote.credited ?? null : null
  const bonus = credited !== null ? quote.bonus ?? 0 : 0
  const after = balance === null ? null : credited !== null ? balance + credited : amount === null ? balance : null
  const previous = selected && quote.status === 'failed' && !quote.payableUnknown ? quote.previous : undefined
  const rows: BillRow[] = [
    { label: '充值', value: credited === null ? '—' : formatMoney(credited - bonus, balanceCurrency) },
    ...(bonus > 0 ? [{ label: '赠送', value: `+${formatMoney(bonus, balanceCurrency)}`, gift: true }] : []),
    // 按钮上写得出应付多少时不再写一遍，写不出时说清楚在哪里看。
    ...(previous !== undefined ? [{ label: '上次报价', value: formatTidyMoney(previous, 'CNY') }]
      : selected && quote.payableUnknown ? [{ label: '应付', value: '以付款页为准' }]
      : selected && quote.status === 'failed' ? [{ label: '应付', value: '获取失败' }] : []),
  ]
  const checking = selected && !quote.payableUnknown && quote.status === 'ready' && quote.checking
  const customLine = selected && !quote.payableUnknown && quote.status === 'ready'
    ? `${checking ? '上次报价' : '应付'} ${formatTidyMoney(quote.payable, 'CNY')}` : '自定义金额'

  // 空格和鼠标都是松开才产生 click，后台报价可能刚好在这期间回来。
  const payable = step.kind === 'pay' && quote.status === 'ready' ? quote.payable : null
  function act() {
    const start = pressed.current
    pressed.current = null
    if (step.kind === 'pay' && amount !== null && method) {
      if (start && (start.amount !== amount || start.methodId !== methodId || start.payable !== payable)) return props.onQuoteChanged?.()
      return props.onPay(amount, method.id)
    }
    if (step.kind === 'retry-quote') return props.onRetryQuote()
    if (step.kind !== 'enter-amount') return
    if (choice === 'custom') customInput.current?.focus()
    else props.onChoose('custom')
  }

  return (
    <SettingsPage section="recharge" actions={supportsCodes && <Button onClick={props.onUseCode}><Icon name="ticket" size={16} />使用充值码</Button>}>
      {data.paymentNeedsReview && <PaymentReviewNotice onShowOrders={props.onShowOrders} />}
      {methods.length === 0
        ? <EmptyRecords short title="暂时无法充值，请稍后再试"><Button onClick={props.onRetry}><Icon name="refresh-cw" size={16} />重试</Button></EmptyRecords>
        : (
            <div className="purchase topup">
              <div className="rec-card purchase-choices">
                <b id="recharge-amount">充值金额</b>
                <div className="recharge-amounts" role="group" aria-labelledby="recharge-amount" style={{ '--tier-width': tierWidth } as CSSProperties}>
                  {amounts.map((option) => {
                    const tier = data.tiers?.get(option)
                    const label = tier?.payableUnknown ? `档位 ${option}` : formatTidyMoney(option, amountCurrency)
                    const price = tier?.status === 'ready' && !tier.payableUnknown ? formatTidyMoney(tier.payable, 'CNY')
                      : tier?.status === 'failed' && !tier.payableUnknown && tier.previous !== undefined ? `上次 ${formatTidyMoney(tier.previous, 'CNY')}`
                      : tier?.status === 'failed' && !tier.payableUnknown && tier.credited != null ? '—' : label
                    return (
                      <button key={option} type="button" style={{ '--price-width': estimateTextWidth(price) } as CSSProperties} aria-label={describeTier(label, tier, balanceCurrency)} aria-pressed={option === choice} disabled={paying} onClick={() => props.onChoose(option)}>
                        {tier?.status === 'loading' && !tier.payableUnknown ? <i className="recharge-price-loading" /> : <b>{price}</b>}
                        {tier && <span>{tier.payableUnknown ? '以付款页为准' : tier.credited == null ? '' : `到账 ${formatTidyMoney(tier.credited, balanceCurrency)}`}</span>}
                        {tier?.bonus != null && <span className="recharge-gift">送 {formatTidyMoney(tier.bonus, balanceCurrency)}</span>}
                      </button>
                    )
                  })}
                  {choice === 'custom'
                    ? (
                        <label className="recharge-custom">
                          <span>{quote.payableUnknown ? '' : amountCurrency === 'CNY' ? '¥' : '$'}
                            <input ref={customInput} autoFocus inputMode="numeric" autoComplete="off" aria-label="自定义金额" aria-invalid={problem !== null} placeholder={quote.payableUnknown ? '输入金额' : amountCurrency === 'USD' ? '到账金额' : '充值金额'} value={customAmount} disabled={paying} onChange={(event) => props.onCustomAmountChange(cleanCustomAmount(event.target.value))} onKeyDown={(event) => {
                              if (event.key !== 'Enter' || event.repeat || event.nativeEvent.isComposing) return
                              if (!paying && step.kind !== 'blocked' && step.kind !== 'enter-amount') props.onRetryQuote()
                            }} />
                          </span>
                          <small>{customLine}</small>
                        </label>
                      )
                    : <button type="button" className="other" disabled={paying} onClick={() => props.onChoose('custom')}>自定义金额</button>}
                </div>
                <MethodPicker options={methods} value={method?.id ?? null} disabled={paying} onChange={props.onSelectMethod} />
                {method?.pricedOnPage && <p className="recharge-method-note">金额在付款页显示，确认后才扣款</p>}
              </div>
              <PayPanel
                title="当前余额"
                value={balance === null ? '—' : formatMoney(balance, balanceCurrency)}
                rows={rows}
                result={{ label: '充值后余额', value: after === null ? '—' : <CountedMoney amount={after} currency={balanceCurrency} /> }}
                summary={selected ? describeTopupResult(quote, balanceCurrency) : null}
                note={step.kind === 'retry-quote' && quote.status === 'failed' ? quote.message : checking ? '这是上次报价，正在核对。' : null}
                disabled={step.kind === 'blocked' || step.kind === 'working'}
                onPressStart={() => { pressed.current = { amount, methodId, payable } }}
                onPay={act}
              >
                {step.kind === 'working' && paying ? <Working label={step.label} /> : step.label}
              </PayPanel>
            </div>
          )}
      {props.orderStatus === 'loading' && <RecordsSkeleton rows={3} />}
      {props.orderStatus === 'failed' && <p role="alert">暂时读不到充值记录，请稍后再试。</p>}
      <RecentOrders title="充值记录" orders={recentOrders} today={today} onShowAll={props.onShowOrders} onOpenOrder={props.onOpenOrder} onContinuePayment={props.onContinuePayment} />
    </SettingsPage>
  )
}
