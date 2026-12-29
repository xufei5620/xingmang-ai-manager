import { useCallback, useEffect } from 'react'
import type { BillingDomainService } from '../../../../core/index'
import { settle, useLoaded, type ReadReason } from '../use-loaded'

/** 余额，单位是美元。没读到是 null，不拿 0 顶替。 */
export function useBalance(billing: BillingDomainService) {
  const load = useCallback(async (current: () => boolean, reason: ReadReason) => {
    const result = await billing.getBalance()
    // 主进程会合用还没完成的查询。手动重试若等到旧请求断网，等它结束再单独查一次。
    if (reason === 'refresh' && !result.ok && result.error.code === 'NETWORK_ERROR' && current()) return billing.getBalance()
    return result
  }, [billing])
  const { data, refresh, replace, refreshFailure } = useLoaded(load, { retryOnReconnect: true })
  useEffect(() => billing.subscribe((event) => {
    if (event.type === 'balance-changed') replace(event.balance)
  }), [billing, replace])
  // 付款弹窗只核对这一次，不把付款流程放进联网重试。
  const read = useCallback(async () => {
    const result = await settle(() => billing.getBalance())
    return result.ok && Number.isFinite(result.data.displayAmount) ? result.data.displayAmount : null
  }, [billing])
  const balance = data.status === 'ready' && Number.isFinite(data.value.displayAmount) ? data.value.displayAmount : null
  return { balance, read, refresh, failure: data.status === 'failed' ? data.message : refreshFailure }
}
