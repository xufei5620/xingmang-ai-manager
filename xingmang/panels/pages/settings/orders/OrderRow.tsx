import { classNames } from '../../../ui/class-names'
import { Button } from '../../../ui/controls'
import { Icon } from '../../../ui/Icon'
import { describeFullDay, type Day } from '../records/calendar'
import { formatMoney } from '../records/money'
import { CopyableText, Facts, RecordRow, SectionTitle, StateLabel } from '../records/RecordParts'
import { describeOrderTime, orderKindLabels, orderStatuses, type OrderRecord } from './orders-view'
import { PaymentMark, paymentMethodLabels } from './PaymentMethod'
import '../records/records.css'
import './orders.css'

interface OrderRowProps {
  order: OrderRecord
  today: Day
  /** 充值页、订阅页下面的几条：不展开，点了到订单页看。 */
  recent?: boolean
  expanded: boolean
  onToggle(): void
  onContinuePayment(order: OrderRecord): void
  onOpenInvoice?(order: OrderRecord): void
  onContactSupport?(order: OrderRecord): void
  onCopy?(text: string): void
}

export function OrderRow({ order, today, recent, expanded, onToggle, onContinuePayment, onOpenInvoice, onContactSupport, onCopy }: OrderRowProps) {
  const { kind, planTitle, method, amount, status, canContinue, currency, creditCurrency, day, time, paidTime, number, creditedAmount, monthlyQuota, invoice } = order
  const { tone, label } = orderStatuses[status]
  const isCode = kind === 'code'
  const useCheckout = currency === null && !isCode
  return (
    <RecordRow
      expanded={expanded}
      opensElsewhere={recent}
      onToggle={onToggle}
      action={status === 'pending' && canContinue && <Button variant="primary" className="order-continue" onClick={() => onContinuePayment(order)}>继续支付</Button>}
      summary={(
        <>
          <span className="faint">{describeOrderTime({ day, time }, today, recent)}</span>
          <span className="title">{orderKindLabels[kind]}{planTitle && ` · ${planTitle}`}</span>
          {method ? <span className="marked"><PaymentMark method={method} size={method === 'balance' ? 19 : 20} /><span>{paymentMethodLabels[method]}</span></span> : <span className="faint">—</span>}
          <b className={classNames(useCheckout && 'order-price-note', status !== 'paid' && status !== 'pending' && 'faint')}>
            {amount !== null && currency ? formatMoney(amount, currency) : useCheckout ? '以付款页为准' : '—'}
          </b>
          <StateLabel tone={tone} label={label} />
        </>
      )}
      details={(
        <>
          <Facts
            items={[
              [isCode ? '兑换编号' : '订单号', onCopy ? <CopyableText text={number} onCopy={onCopy} /> : number],
              [isCode ? '兑换时间' : '创建时间', `${describeFullDay(day)} ${time}`],
              ['说明', status === 'unknown' ? '付款结果待确认，请勿重复支付' : null],
              ['支付时间', isCode ? null : paidTime],
              ['每月额度', monthlyQuota === null ? null : formatMoney(monthlyQuota, creditCurrency)],
              ['到账金额', creditedAmount === null ? null : formatMoney(creditedAmount, creditCurrency)],
            ]}
          />
          <div className="rec-actions">
            {invoice !== 'none' && <Button onClick={() => onOpenInvoice?.(order)}><Icon name="receipt" size={16} />{invoice === 'issued' ? '查看发票' : '开发票'}</Button>}
            {onContactSupport && <Button onClick={() => onContactSupport(order)}><Icon name="headset" size={16} />联系客服</Button>}
          </div>
        </>
      )}
    />
  )
}

interface RecentOrdersProps {
  title: string
  orders: ReadonlyArray<OrderRecord>
  today: Day
  onShowAll(): void
  onOpenOrder(order: OrderRecord): void
  onContinuePayment(order: OrderRecord): void
}

/** 充值页列充值，订阅页列订阅，最多三条。一条都没有就整块不画。 */
export function RecentOrders({ title, orders, today, onShowAll, onOpenOrder, onContinuePayment }: RecentOrdersProps) {
  if (orders.length === 0) return null
  return (
    <>
      <SectionTitle title={title} onShowAll={onShowAll} />
      <div className="rec-card rec-table order-table">
        {orders.slice(0, 3).map((order) => <OrderRow key={order.id} recent order={order} today={today} expanded={false} onToggle={() => onOpenOrder(order)} onContinuePayment={onContinuePayment} />)}
      </div>
    </>
  )
}
