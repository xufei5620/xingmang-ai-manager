import { Button } from '../../../ui/controls'
import { Dialog } from '../../../ui/Dialog'
import { PaymentMark } from '../orders/PaymentMethod'
import { formatMoney } from '../records/money'
import { CopyableText } from '../records/RecordParts'
import { describePayTwice, type PaymentRecord } from './payment-view'
import '../records/records.css'
import './payment.css'

interface PayTwiceDialogProps {
  /** 上一笔。钱可能已经收到，再付就是第二次扣款。 */
  payment: PaymentRecord
  onCopy(text: string): void
  onPayAnyway(): void
  onCancel(): void
}

export function PayTwiceDialog({ payment, onCopy, onPayAnyway, onCancel }: PayTwiceDialogProps) {
  const { method, payable, payableCurrency, tradeNo } = payment
  const { title, description } = describePayTwice(payment)
  return (
    <Dialog label="确认再次付款" width={460} topPercent={206 / 9} className="pay-dialog" onClose={onCancel}>
      <div className="pay-body">
        <span className="pay-logo"><PaymentMark method={method} size={34} /></span>
        <h2>{title}</h2>
        <b className="pay-amount">{payable === null ? '—' : formatMoney(payable, payableCurrency)}</b>
        <p>{description}</p>
        {tradeNo && <div className="pay-number"><span>订单号</span><CopyableText text={tradeNo} onCopy={onCopy} /></div>}
      </div>
      <div className="pay-actions">
        <Button variant="quiet" onClick={onPayAnyway}>仍要付款</Button>
        <span className="xm-spacer" />
        <Button variant="primary" onClick={onCancel}>先不付款</Button>
      </div>
    </Dialog>
  )
}
