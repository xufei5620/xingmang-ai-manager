import { useCallback, useEffect, useState } from 'react'
import type { BillingDomainService } from '../../../../core/index'
import { useLatestRequest } from '../../latest-request'
import { settle } from '../use-loaded'

/** 余额，单位是美元。没读到是 null，不拿 0 顶替。 */
export function useBalance(billing: BillingDomainService): { readonly balance: number | null; read(): Promise<number | null>; refresh(): void } {
  const [balance, setBalance] = useState<number | null>(null)
  const latest = useLatestRequest()
  const read = useCallback(async (retryIfCurrent?: () => boolean) => {
    const query = () => settle(() => billing.getBalance())
    let result = await query()
    // 主进程会合用还没完成的查询。手动重试若等到旧请求断网，等它结束再单独查一次。
    if (!result.ok && result.error.code === 'NETWORK_ERROR' && retryIfCurrent?.()) result = await query()
    return result.ok && Number.isFinite(result.data.displayAmount) ? result.data.displayAmount : null
  }, [billing])
  const refresh = useCallback((manual = true) => {
    const current = latest.begin()
    void read(manual ? current : undefined).then((value) => { if (current() && value !== null) setBalance(value) })
  }, [latest, read])
  useEffect(() => {
    const unsubscribe = billing.subscribe((event) => {
      if (event.type !== 'balance-changed') return
      latest.invalidate()
      setBalance(event.balance.displayAmount)
    })
    refresh(false)
    return () => {
      latest.invalidate()
      unsubscribe()
    }
  }, [billing, latest, refresh])
  return { balance, read, refresh }
}
