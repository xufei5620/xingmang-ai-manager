import type { PaymentDomainService } from '../core/payment-contract'
import { requirePlainObject, requireSingleLineId } from '../validators'
import { defineUiDomain } from './define'

function readTradeNo(value: unknown): { readonly tradeNo: string } {
  const input = requirePlainObject(value, ['tradeNo'], '付款')
  return { tradeNo: requireSingleLineId(input.tradeNo, '订单号', 255) }
}

export const paymentsDomain = defineUiDomain<PaymentDomainService>()({
  id: 'payments',
  events: 'account',
  methods: {
    getCurrent: { log: 'quiet-success', input: 'none' },
    check: { log: 'quiet-success', input: readTradeNo },
    reopen: { log: 'normal', input: readTradeNo },
    acknowledge: { log: 'normal', input: readTradeNo },
  },
})
