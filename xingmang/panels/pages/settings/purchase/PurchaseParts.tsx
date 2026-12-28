import type { ReactNode } from 'react'
import wave from '../../../assets/illustrations/wave.jpg'
import { Icon } from '../../../ui/Icon'
import { isRepeatedClick } from '../../../ui/deliberate-click'
import type { OrderPaymentMethod } from '../orders/orders-view'
import { PaymentMark } from '../orders/PaymentMethod'
import './purchase.css'

export interface MethodOption<Id extends string = string> {
  id: Id
  /** 名字照站点返回的写。 */
  label: string
  mark: OrderPaymentMethod
  /** 写在名字右边，例如余额还剩多少。 */
  note?: string
  /** 现在用不了的原因，鼠标停上去能看到。 */
  blockedReason?: string
}

export function MethodPicker<Id extends string>({ options, value, disabled, onChange }: { options: ReadonlyArray<MethodOption<Id>>; value: Id | null; disabled?: boolean; onChange(id: Id): void }) {
  return (
    <>
      <b id="purchase-method">支付方式</b>
      <div className="purchase-methods" role="radiogroup" aria-labelledby="purchase-method">
        {options.map(({ id, label, mark, note, blockedReason }) => (
          <button key={id} type="button" role="radio" aria-checked={id === value} className={mark} disabled={disabled || blockedReason !== undefined} title={blockedReason} onClick={() => onChange(id)}>
            <PaymentMark method={mark} size={mark === 'balance' ? 20 : 21} />
            <span>{label}</span>
            <small>{note}</small>
            {id === value && <Icon name="circle-check" size={18} className="chosen" />}
          </button>
        ))}
      </div>
    </>
  )
}

interface PayPanelProps {
  title: string
  value: string
  resultLabel: string
  result: string
  /** 按钮上面的一句说明，没有就不画。 */
  note?: string | null
  recharge?: { credited: string | null; bonus: string | null; payable: string; summary: string | null }
  disabled: boolean
  onPay(): void
  /** 按钮上的字。 */
  children: ReactNode
}

/** 右边那块：付之前是多少、付完是多少，下面一个按钮。 */
export function PayPanel({ title, value, resultLabel, result, note, recharge, disabled, onPay, children }: PayPanelProps) {
  return (
    <div className="purchase-pay" style={{ backgroundImage: `url("${wave}")` }}>
      <span>{title}</span>
      <strong>{value}</strong>
      {recharge
        ? (
            <section className="recharge-summary" role="group" aria-label={recharge.summary ?? '充值明细'} aria-live="polite">
              <div>{recharge.credited && <><span>到账</span><b>{recharge.credited}</b></>}</div>
              <small>{recharge.bonus && `其中赠送 ${recharge.bonus}`}</small>
              <div><span>{resultLabel}</span><b>{result}</b></div>
              <div><span>应付</span><b>{recharge.payable}</b></div>
            </section>
          )
        : <div><span>{resultLabel}</span><b>{result}</b></div>}
      {note && <p>{note}</p>}
      <button type="button" disabled={disabled} onClick={(event) => { if (!recharge || !isRepeatedClick(event)) onPay() }}>{children}</button>
    </div>
  )
}
