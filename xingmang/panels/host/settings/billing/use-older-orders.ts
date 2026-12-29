import { useCallback, useEffect, useMemo, useState } from 'react'
import type { BillingDomainService, TopupOrder } from '../../../../core/billing-contract'
import { useLatestRequest } from '../../latest-request'
import { settle, type Loaded } from '../use-loaded'
import { findOlderOrders } from './orders-source'

const typingPauseMs = 500
const idle: Loaded<readonly TopupOrder[]> = { status: 'ready', value: [] }

/** 停下打字以后才按单号问一次站点。wanted 是 null 就不问。 */
export function useOlderOrders(billing: BillingDomainService, wanted: string | null) {
  // 清空再搜同一个单号也是新的一次，不能把上一次的失败当成这一次的结果。
  const query = useMemo(() => wanted === null ? null : { billing, wanted }, [billing, wanted])
  const [answer, setAnswer] = useState<{ query: NonNullable<typeof query>; data: Loaded<readonly TopupOrder[]> } | null>(null)
  const latest = useLatestRequest()
  const search = useCallback(() => {
    if (!query) return
    const current = latest.begin()
    setAnswer(null)
    void settle(() => findOlderOrders(query.billing, query.wanted)).then((result) => {
      if (!current()) return
      setAnswer({ query, data: result.ok ? { status: 'ready', value: result.data } : { status: 'failed', message: result.error.customerMessage } })
    })
  }, [latest, query])
  useEffect(() => {
    if (!query) return undefined
    const timer = setTimeout(search, typingPauseMs)
    return () => {
      latest.invalidate()
      clearTimeout(timer)
    }
  }, [latest, query, search])
  const data: Loaded<readonly TopupOrder[]> = !query ? idle : answer?.query === query ? answer.data : { status: 'loading' }
  return { data, retry: search }
}
