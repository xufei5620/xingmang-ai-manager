import type { InvoiceType } from '../../../../core/invoice-contract'
import { invoiceTypeLabels } from './invoice-view'

interface InvoiceTypeChoiceProps {
  types: ReadonlyArray<InvoiceType>
  value: InvoiceType
  /** 专用发票只给企业抬头开。 */
  businessProfile: boolean
  onChange(type: InvoiceType): void
}

export function InvoiceTypeChoice({ types, value, businessProfile, onChange }: InvoiceTypeChoiceProps) {
  return (
    <span className="xm-segmented" role="radiogroup" aria-label="发票类型">
      {types.map((type) => {
        const blocked = type === 'special' && !businessProfile
        return (
          <button key={type} type="button" role="radio" aria-checked={type === value} disabled={blocked} title={blocked ? '仅支持企业抬头' : undefined} onClick={() => type !== value && onChange(type)}>
            {invoiceTypeLabels[type]}{type === 'ordinary' && <i className="invoice-recommended">推荐</i>}
          </button>
        )
      })}
    </span>
  )
}
