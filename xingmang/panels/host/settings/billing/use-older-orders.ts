import { useCallback, useEffect, useMemo, useState } from 'react'
import type { BillingDomainService, TopupOrder } from '../../../../core/billing-contract'
import { uiOk } from '../result'
import { useLoaded, type Loaded } from '../use-loaded'
import { findOlderOrders } from './orders-source'

const typingPauseMs = 500
const idle: Loaded<readonly TopupOrder[]> = { status: 'ready', value: [] }

/** 停下打字以后才按单号问一次站点。wanted 是 null 就不问。 */
export function useOlderOrders(billing: BillingDomainService, wanted: string | null) {
  // 清空再搜同一个单号也是新的一次，不能把上一次的失败当成这一次的结果。
  const query = useMemo(() => wanted === null ? null : { billing, wanted }, [billing, wanted])
  const [settled, setSettled] = useState<typeof query>(null)
  useEffect(() => {
    if (!query) return undefined
    const timer = setTimeout(() => setSettled(query), typingPauseMs)
    return () => clearTimeout(timer)
  }, [query])
  const search = useCallback(async () => query ? findOlderOrders(query.billing, query.wanted) : uiOk([]), [query])
  const enabled = query !== null && query === settled
  const { data: answer, retry } = useLoaded(search, { enabled, retryOnReconnect: true })
  const data: Loaded<readonly TopupOrder[]> = !query ? idle : enabled ? answer : { status: 'loading' }
  return { data, retry }
}
