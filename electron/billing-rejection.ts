export type BillingRejectionCode = 'REDEMPTION_INVALID' | 'AFFILIATE_TRANSFER_REJECTED' | 'INSUFFICIENT_BALANCE'

/** 主进程确认业务拒绝时才携带原因。上层只映射 code，旧调用方仍拿到原有的脱敏提示。 */
export class BillingRejection extends Error {
  constructor(readonly code: BillingRejectionCode, message: string) {
    super(message)
  }
}

/** 单已经下了，但认不出是哪一单。站点那边怎样了说不准，所以不说没扣款，先请客户核对再决定付不付。 */
export function buildUnidentifiedOrderMessage(ordersPage: '订单发票' | '我的订单'): string {
  return `付款页没有打开，请先到「${ordersPage}」核对这笔充值。没核对就换别的方式再付，可能会重复付款。`
}
