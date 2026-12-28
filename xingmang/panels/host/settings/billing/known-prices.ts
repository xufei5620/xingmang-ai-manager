import { createContext, useContext, useMemo, type RefObject } from 'react'

/** 上次读到的应付。`offer` 是当时的档位和活动，变过了就不能再用。 */
export interface KnownPrices {
  readonly offer: string
  readonly prices: ReadonlyMap<number, number>
}

/** 去改一下界面大小、关掉设置再回来，应付不用从头一档一档地等。只留在内存里。 */
export const KnownPricesContext = createContext<RefObject<KnownPrices | null>>({ current: null })

export function useKnownPrices(): RefObject<KnownPrices | null> {
  return useContext(KnownPricesContext)
}

/** 每个账号一份，换了人就从头读。 */
export function useAccountPrices(owner: string | null): RefObject<KnownPrices | null> {
  return useMemo(() => ({ owner, current: null }), [owner])
}
