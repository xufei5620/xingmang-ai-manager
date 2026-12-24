export type BillingRejectionCode = 'REDEMPTION_INVALID' | 'AFFILIATE_TRANSFER_REJECTED' | 'INSUFFICIENT_BALANCE'

/** 主进程确认业务拒绝时才携带原因。上层只映射 code，旧调用方仍拿到原有的脱敏提示。 */
export class BillingRejection extends Error {
  constructor(readonly code: BillingRejectionCode, message: string) {
    super(message)
  }
}
