import alipay from '../../../assets/payments/alipay.svg'
import wechat from '../../../assets/payments/wechat.svg'
import { Icon } from '../../../ui/Icon'
import type { OrderPaymentMethod } from './orders-view'

export const paymentMethodLabels: Readonly<Record<OrderPaymentMethod, string>> = { alipay: '支付宝', wechat: '微信支付', balance: '余额', other: '其他方式' }

export function PaymentMark({ method, size }: { method: OrderPaymentMethod; size: number }) {
  if (method === 'alipay' || method === 'wechat') return <img src={method === 'alipay' ? alipay : wechat} width={size} height={size} alt="" />
  return <Icon name={method === 'balance' ? 'wallet' : 'credit-card'} size={size} style={{ color: 'var(--blue)' }} />
}
