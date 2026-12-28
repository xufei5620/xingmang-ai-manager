import { useRef } from 'react'
import { SettingsPage } from '../../../app/SettingsDialog'
import { Button } from '../../../ui/controls'
import { Icon } from '../../../ui/Icon'
import { RecentOrders } from '../orders/OrderRow'
import type { OrderRecord } from '../orders/orders-view'
import { MethodPicker, PayPanel } from '../purchase/PurchaseParts'
import type { Day } from '../records/calendar'
import { formatMoney, type Currency } from '../records/money'
import { EmptyRecords, RecordsFailed, RecordsSkeleton, Working } from '../records/RecordParts'
import { cleanCustomAmount, describeTopupResult, findCustomAmountProblem, formatTidyMoney, resolveTopupAmount, resolveTopupStep, type AmountChoice, type TopupMethod, type TopupQuote } from './recharge-view'
import '../records/records.css'
import './recharge.css'

export type RechargeData =
  | { status: 'loading' }
  | { status: 'failed' }
  | {
      status: 'ready'
      /** 金额选项、最低金额和支付方式都照站点返回的写。一种支付方式都没有就是暂时不能充值。 */
      amounts: ReadonlyArray<number>
      tiers?: ReadonlyMap<number, TopupQuote>
      minimum: number
      methods: ReadonlyArray<TopupMethod>
      supportsCodes: boolean
      recentOrders: ReadonlyArray<OrderRecord>
    }

export interface RechargePageProps {
  data: RechargeData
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
  onPay(amount: number, methodId: string): void
  onUseCode(): void
  onShowOrders(): void
  onOpenOrder(order: OrderRecord): void
  onContinuePayment(order: OrderRecord): void
  onRetry(): void
}

export function RechargePage(props: RechargePageProps) {
  const { data, today, amountCurrency, balance, balanceCurrency, choice, customAmount, methodId, quote, paying } = props
  const customInput = useRef<HTMLInputElement>(null)
  if (data.status === 'loading') return <SettingsPage section="recharge"><RecordsSkeleton rows={6} /></SettingsPage>
  if (data.status === 'failed') return <SettingsPage section="recharge"><RecordsFailed onRetry={props.onRetry} /></SettingsPage>

  const { amounts, minimum, methods, supportsCodes, recentOrders } = data
  const method = methods.find(({ id }) => id === methodId) ?? null
  const amount = resolveTopupAmount(choice, customAmount)
  const problem = findCustomAmountProblem(choice, customAmount)
  const step = resolveTopupStep({ amount, problem, minimum, method, quote, paying, currency: amountCurrency })
  const selected = amount !== null && step.kind !== 'blocked'
  const credited = selected ? quote.credited ?? null : null
  const payable = !selected ? '—' : quote.status === 'ready'
    ? quote.payableUnknown ? '以付款页为准' : formatTidyMoney(quote.payable, 'CNY')
    : quote.status === 'failed' ? '获取失败' : '正在计算'

  function act() {
    if (step.kind === 'pay' && amount !== null && method) return props.onPay(amount, method.id)
    if (step.kind === 'retry-quote') return props.onRetryQuote()
    if (step.kind !== 'enter-amount') return
    if (choice === 'custom') customInput.current?.focus()
    else props.onChoose('custom')
  }

  return (
    <SettingsPage section="recharge" actions={supportsCodes && <Button onClick={props.onUseCode}><Icon name="ticket" size={16} />使用充值码</Button>}>
      {methods.length === 0
        ? <EmptyRecords short title="暂时无法充值，请稍后再试"><Button onClick={props.onRetry}><Icon name="refresh-cw" size={16} />重试</Button></EmptyRecords>
        : (
            <div className="purchase">
              <div className="rec-card purchase-choices">
                <b id="recharge-amount">充值金额</b>
                <div className="recharge-amounts" role="group" aria-labelledby="recharge-amount">
                  {amounts.map((option) => {
                    const tier = data.tiers?.get(option)
                    const label = tier?.payableUnknown ? `档位 ${option}` : formatTidyMoney(option, amountCurrency)
                    return (
                      <button key={option} type="button" aria-label={label} aria-describedby={tier ? `tier-${option}` : undefined} aria-pressed={option === choice} disabled={paying} onClick={() => props.onChoose(option)}>
                        {tier
                          ? (
                              <span className="recharge-tier" id={`tier-${option}`}>
                                <b>{tier.credited == null ? label : `到账 ${formatTidyMoney(tier.credited, balanceCurrency)}`}</b>
                                {tier.bonus != null && <small>送 {formatTidyMoney(tier.bonus, balanceCurrency)}</small>}
                                <span>{tier.payableUnknown ? '以付款页为准' : tier.status === 'ready' ? `实付 ${formatTidyMoney(tier.payable, 'CNY')}` : '实付 —'}</span>
                              </span>
                            )
                          : label}
                      </button>
                    )
                  })}
                  {choice === 'custom'
                    ? (
                        <label className="recharge-custom">
                          <span>{quote.payableUnknown ? '' : amountCurrency === 'CNY' ? '¥' : '$'}</span>
                          <input ref={customInput} autoFocus inputMode="numeric" autoComplete="off" aria-label="自定义金额" aria-invalid={problem !== null} placeholder="输入金额" value={customAmount} disabled={paying} onChange={(event) => props.onCustomAmountChange(cleanCustomAmount(event.target.value))} onKeyDown={(event) => { if (event.key === 'Enter' && !event.repeat && !event.nativeEvent.isComposing && step.kind !== 'enter-amount') act() }} />
                        </label>
                      )
                    : <button type="button" className="other" disabled={paying} onClick={() => props.onChoose('custom')}>自定义金额</button>}
                </div>
                <MethodPicker options={methods} value={method?.id ?? null} disabled={paying} onChange={props.onSelectMethod} />
              </div>
              <PayPanel
                title="当前余额"
                value={balance === null ? '—' : formatMoney(balance, balanceCurrency)}
                resultLabel="充值后余额"
                result={balance !== null && credited !== null ? formatMoney(balance + credited, balanceCurrency) : balance !== null && amount === null ? formatMoney(balance, balanceCurrency) : '—'}
                recharge={{
                  credited: credited === null ? null : formatTidyMoney(credited, balanceCurrency),
                  bonus: credited !== null && quote.bonus != null ? formatTidyMoney(quote.bonus, balanceCurrency) : null,
                  payable,
                  summary: selected ? describeTopupResult(quote, balanceCurrency) : null,
                }}
                disabled={step.kind === 'blocked' || step.kind === 'working'}
                onPay={act}
              >
                {step.kind === 'working' && paying ? <Working label={step.label} /> : step.label}
              </PayPanel>
            </div>
          )}
      <RecentOrders title="充值记录" orders={recentOrders} today={today} onShowAll={props.onShowOrders} onOpenOrder={props.onOpenOrder} onContinuePayment={props.onContinuePayment} />
    </SettingsPage>
  )
}
