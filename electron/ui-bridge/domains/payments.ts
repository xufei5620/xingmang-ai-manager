import type { PaymentDomainService, PaymentStage } from '../core/payment-contract'
import { requireEnumValue, requireLiteralTrue, requirePlainObject, requireSafeIntInRange, requireSingleLineId } from '../validators'
import { defineUiDomain } from './define'

function readTradeNo(value: unknown): { readonly tradeNo: string } {
  const input = requirePlainObject(value, ['tradeNo'], '付款')
  return { tradeNo: requireSingleLineId(input.tradeNo, '订单号', 255) }
}

const paymentStages: ReadonlySet<PaymentStage> = new Set(['waiting', 'confirming', 'crediting', 'unconfirmed', 'review', 'success', 'failed', 'expired'])

function readConfirmation(value: unknown) {
  const input = requirePlainObject(value, ['tradeNo', 'stage', 'statusRevision'], '付款确认')
  return {
    tradeNo: requireSingleLineId(input.tradeNo, '订单号', 255),
    stage: requireEnumValue(input.stage, paymentStages, '付款状态'),
    statusRevision: requireSafeIntInRange(input.statusRevision, '付款状态版本', 1, Number.MAX_SAFE_INTEGER),
  }
}

function readReopen(value: unknown) {
  const input = requirePlainObject(value, ['tradeNo', 'confirm'], '继续付款')
  const confirm = requireLiteralTrue(input.confirm, '确认付款')
  return { tradeNo: requireSingleLineId(input.tradeNo, '订单号', 255), ...(confirm && { confirm }) }
}

export const paymentsDomain = defineUiDomain<PaymentDomainService>()({
  id: 'payments',
  events: 'account',
  methods: {
    getCurrent: { log: 'quiet-success', input: 'none' },
    check: { log: 'quiet-success', input: readTradeNo },
    reopen: { log: 'normal', input: readReopen },
    acknowledge: { log: 'normal', input: readConfirmation },
  },
})
