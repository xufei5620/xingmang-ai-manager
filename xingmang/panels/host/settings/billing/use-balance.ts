import { useCallback, useEffect, useState } from 'react'
import type { BillingDomainService } from '../../../../core/index'
import { settle } from '../use-loaded'

/** 余额，单位是美元。没读到是 null，不拿 0 顶替。 */
export function useBalance(billing: BillingDomainService): { readonly balance: number | null; read(): Promise<number | null> } {
  const [balance, setBalance] = useState<number | null>(null)
  const read = useCallback(async () => {
    const result = await settle(() => billing.getBalance())
    return result.ok && Number.isFinite(result.data.displayAmount) ? result.data.displayAmount : null
  }, [billing])
  useEffect(() => {
    let current = true
    let updatedByEvent = false
    const unsubscribe = billing.subscribe((event) => {
      if (event.type !== 'balance-changed') return
      updatedByEvent = true
      setBalance(event.balance.displayAmount)
    })
    void read().then((value) => { if (current && !updatedByEvent && value !== null) setBalance(value) })
    return () => {
      current = false
      unsubscribe()
    }
  }, [billing, read])
  return { balance, read }
}
