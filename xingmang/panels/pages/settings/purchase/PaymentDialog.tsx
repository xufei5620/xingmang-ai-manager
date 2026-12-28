import { useEffect, useState } from 'react'
import { classNames } from '../../../ui/class-names'
import { Button } from '../../../ui/controls'
import { isRepeatedClick } from '../../../ui/deliberate-click'
import { Dialog } from '../../../ui/Dialog'
import { Icon } from '../../../ui/Icon'
import { readReducedMotion } from '../../../ui/reduced-motion'
import { PaymentMark } from '../orders/PaymentMethod'
import { formatMoney } from '../records/money'
import { CopyableText, Working } from '../records/RecordParts'
import { canPayAgain, describeConfirmation, describePayable, describePayment, type PaymentRecord } from './payment-view'
import '../records/records.css'
import './payment.css'

interface PaymentDialogProps {
  payment: PaymentRecord
  /** 刚到账时从这个数走到新余额。不给就直接写新余额。 */
  previousBalance?: number | null
  /** 能不能回到这一单的付款页。不能就不出那个按钮，绝不为它另下一单。 */
  canReopen: boolean
  /** 正在重新查询、重新打开窗口或重新下单，按钮先不让再点。 */
  busy: boolean
  /** 从对话里来充值的，付完可以回去接着说。 */
  onReturnToConversation?(): void
  /** 这一单能开发票才给。 */
  onOpenInvoice?(): void
  onReopen(): void
  onConfirm?(): void
  onCheckAgain(): void
  onPayAgain(): void
  onShowOrders(): void
  /** 没有可用的客服入口就不给，按钮不出。 */
  onContactSupport?(): void
  onCopy(text: string): void
  /** 等付款时是“取消”，其他时候是“关闭”“完成”。 */
  onClose(): void
}

const countingMilliseconds = 760

function useCountedAmount(from: number | null, to: number): number {
  const [amount, setAmount] = useState(to)
  useEffect(() => {
    if (from === null || readReducedMotion()) {
      setAmount(to)
      return undefined
    }
    const start = from
    const startedAt = performance.now()
    let frame = requestAnimationFrame(function step(now: number) {
      const progress = Math.min(1, Math.max(0, (now - startedAt) / countingMilliseconds))
      setAmount(start + (to - start) * (1 - (1 - progress) ** 3))
      if (progress < 1) frame = requestAnimationFrame(step)
    })
    return () => cancelAnimationFrame(frame)
  }, [from, to])
  return amount
}

function PaidAmount({ payment, previousBalance }: { payment: PaymentRecord; previousBalance: number | null }) {
  const { purpose } = payment
  const target = purpose.kind === 'topup' ? purpose.newBalance ?? purpose.credited : 0
  const amount = useCountedAmount(purpose.kind === 'topup' && purpose.newBalance !== null ? previousBalance : null, target ?? 0)
  if (purpose.kind === 'subscription') return <b className="pay-amount">{purpose.quota}<small>{purpose.quotaLabel}</small></b>
  return (
    <b className="pay-amount">
      {target === null ? '—' : formatMoney(amount, purpose.currency)}
      {target !== null && <small>{purpose.newBalance === null ? '到账金额' : '当前余额'}</small>}
    </b>
  )
}

export function PaymentDialog({ payment, previousBalance = null, canReopen, busy, onReturnToConversation, onOpenInvoice, onReopen, onConfirm, onCheckAgain, onPayAgain, onShowOrders, onContactSupport, onCopy, onClose }: PaymentDialogProps) {
  const { stage, method, tradeNo } = payment
  const confirm = stage === 'unconfirmed' && canReopen && payment.confirmation ? onConfirm : undefined
  const { title, description } = confirm ? describeConfirmation(payment) : describePayment(payment)
  const done = stage === 'success'
  const inProgress = stage === 'waiting' || stage === 'confirming' || stage === 'crediting'
  const needsCheck = !confirm && (stage === 'unconfirmed' || stage === 'review')
  return (
    <Dialog label="支付" width={460} topPercent={206 / 9} className="pay-dialog" onClose={onClose}>
      <div className={classNames('pay-body', done && 'done')} role="status">
        {done
          ? <span className="pay-done"><Icon name="check" size={30} /></span>
          : <span className="pay-logo"><PaymentMark method={method} size={34} /></span>}
        <h2>{title}</h2>
        {done ? <PaidAmount payment={payment} previousBalance={previousBalance} /> : <b className="pay-amount">{describePayable(payment)}{confirm && <small>现在应付</small>}</b>}
        {description && <p>{description}</p>}
        {inProgress && <i className="pay-progress" />}
        {!done && tradeNo && <div className="pay-number"><span>订单号</span><CopyableText text={tradeNo} onCopy={onCopy} /></div>}
      </div>
      <div className="pay-actions">
        {confirm && <Button disabled={busy} onClick={(event) => { if (!isRepeatedClick(event)) confirm() }}>{busy ? <Working label="正在处理" /> : '确认并打开支付窗口'}</Button>}
        {!done && !confirm && <Button variant="quiet" onClick={onClose}>{stage === 'waiting' ? '取消' : '关闭'}</Button>}
        {onContactSupport && (needsCheck || canPayAgain(stage)) && <Button variant="quiet" onClick={onContactSupport}>联系客服</Button>}
        {done && onOpenInvoice && <Button variant="quiet" onClick={onOpenInvoice}>开发票</Button>}
        <span className="xm-spacer" />
        {inProgress && canReopen && <Button disabled={busy} onClick={onReopen}><Icon name="external-link" size={16} />重新打开支付窗口</Button>}
        {(stage === 'confirming' || stage === 'crediting' || needsCheck || confirm) && <Button onClick={onShowOrders}>查看订单</Button>}
        {confirm && <Button variant="primary" onClick={onClose}>暂不支付</Button>}
        {needsCheck && <Button variant="primary" disabled={busy} onClick={onCheckAgain}>{busy ? <Working label="正在查询" /> : '重新查询'}</Button>}
        {canPayAgain(stage) && <Button variant="primary" disabled={busy} onClick={onPayAgain}>{busy ? <Working label="正在下单" /> : '重新支付'}</Button>}
        {done && <Button variant={onReturnToConversation ? 'plain' : 'primary'} onClick={onClose}>完成</Button>}
        {done && onReturnToConversation && <Button variant="primary" onClick={onReturnToConversation}>返回对话</Button>}
      </div>
    </Dialog>
  )
}
