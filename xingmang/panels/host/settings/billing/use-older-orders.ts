import { useEffect, useState } from 'react'
import type { BillingDomainService, TopupOrder } from '../../../../core/billing-contract'
import { settle } from '../use-loaded'
import { findOlderOrders } from './orders-source'

const typingPauseMs = 500
const noOrders: readonly TopupOrder[] = []

/** 停下打字以后才按单号问一次站点。wanted 是 null 就不问。 */
export function useOlderOrders(billing: BillingDomainService, wanted: string | null, onFailed: (message: string) => void): { readonly orders: readonly TopupOrder[]; readonly searching: boolean } {
  const [found, setFound] = useState<{ readonly tradeNo: string; readonly orders: readonly TopupOrder[] } | null>(null)
  useEffect(() => {
    if (wanted === null) return undefined
    let current = true
    const timer = setTimeout(() => {
      void settle(() => findOlderOrders(billing, wanted)).then((result) => {
        if (!current) return
        setFound({ tradeNo: wanted, orders: result.ok ? result.data : noOrders })
        if (!result.ok) onFailed(result.error.customerMessage)
      })
    }, typingPauseMs)
    return () => {
      current = false
      clearTimeout(timer)
    }
    // onFailed 每次画都是新的，只在换了单号时重新问。
  }, [billing, wanted])
  const answered = wanted !== null && found?.tradeNo === wanted
  return { orders: answered ? found.orders : noOrders, searching: wanted !== null && !answered }
}
