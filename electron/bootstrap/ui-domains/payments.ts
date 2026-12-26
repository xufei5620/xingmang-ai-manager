import type { PaymentDomainService } from '../../ui-bridge/core/payment-contract'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

/** 跟充值用的是同一个账单适配器，换账号、断网恢复、退出都由它自己收尾，这里不另建。 */
export function createPaymentsRuntime({ billing }: Pick<UiDomainEnvironment, 'billing'>): UiDomainRuntime<PaymentDomainService> | null {
  return billing.paymentService ? { service: billing.paymentService } : null
}
