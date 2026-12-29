import type { CSSProperties, ReactNode } from 'react'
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

/** 站点自带的尾号和界面补的序号都要留全，只截短前面的名字。 */
function MethodLabel({ label }: { label: string }) {
  const suffix = label.match(/ [0-9]+$/)?.[0] ?? ''
  const name = label.slice(0, label.length - suffix.length)
  return (
    <span className="purchase-method-label">
      <span style={{ maxWidth: `calc(100% - ${suffix.length}ch)` }}>{name}</span>{suffix}
    </span>
  )
}

export function MethodPicker<Id extends string>({ options, value, disabled, onChange }: { options: ReadonlyArray<MethodOption<Id>>; value: Id | null; disabled?: boolean; onChange(id: Id): void }) {
  return (
    <>
      <b id="purchase-method">支付方式</b>
      <div className="purchase-methods" role="radiogroup" aria-labelledby="purchase-method">
        {options.map(({ id, label, mark, note, blockedReason }) => (
          <button key={id} type="button" role="radio" aria-checked={id === value} className={mark} disabled={disabled || blockedReason !== undefined} title={blockedReason ?? label} onClick={() => onChange(id)}>
            <PaymentMark method={mark} size={mark === 'balance' ? 20 : 21} />
            <MethodLabel label={label} />
            {note && <small>{note}</small>}
            {id === value && <Icon name="circle-check" size={18} className="chosen" />}
          </button>
        ))}
      </div>
    </>
  )
}

export interface BillRow {
  label: string
  value: ReactNode
  /** 白送的那一行，颜色跟左边的“送”一样。 */
  gift?: boolean
}

interface PayPanelProps {
  title: string
  value: string
  /** 一行一样，最后一行是结果，字大一点。 */
  rows: ReadonlyArray<BillRow>
  result: BillRow
  /** 读屏时一句说完。 */
  summary?: string | null
  /** 按钮上面的一句说明，没有就不画。 */
  note?: string | null
  disabled: boolean
  onPressStart?(): void
  onPay(): void
  /** 按钮上的字。 */
  children: ReactNode
}

/** 这几个字大约占几个字宽：汉字一格，数字和字母按最宽的算，点和逗号只占一小截。窄的时候按它把字收小，不从数字中间断开。 */
export function estimateTextWidth(text: string): number {
  const width = [...text].reduce((total, character) => total + (character > '\u2e80' ? 1 : '.,'.includes(character) ? 0.33 : 0.66), 0)
  return Math.round(width * 100) / 100
}

/** 右边那块：上面是现在的，下面一张小票，一行一行加到结果，最后一个按钮。 */
export function PayPanel({ title, value, rows, result, summary, note, disabled, onPressStart, onPay, children }: PayPanelProps) {
  return (
    <div className="purchase-pay" style={{ backgroundImage: `url("${wave}")` }}>
      <span>{title}</span>
      <strong style={{ '--text-width': estimateTextWidth(value) } as CSSProperties}>{value}</strong>
      <div className="purchase-bill">
        <div role="group" aria-label={summary ?? '明细'}>
          <dl>
            {rows.map(({ label, value: amount, gift }) => <div key={label} className={gift ? 'gift' : undefined}><dt>{label}</dt><dd>{amount}</dd></div>)}
            <div className="result"><dt>{result.label}</dt><dd>{result.value}</dd></div>
          </dl>
        </div>
        {note && <p>{note}</p>}
        <button
          type="button" className="xm-button primary" disabled={disabled}
          onPointerDown={(event) => { if (event.button === 0) onPressStart?.() }}
          onKeyDown={(event) => {
            if (!onPressStart || (event.key !== ' ' && event.key !== 'Enter')) return
            if (event.repeat) event.preventDefault()
            else onPressStart()
          }}
          onClick={(event) => { if (!isRepeatedClick(event)) onPay() }}
        >{children}</button>
      </div>
      {/* 数字会滚动，读屏只在换好以后念这一句。 */}
      <p className="xm-visually-hidden" role="status">{summary}</p>
    </div>
  )
}
