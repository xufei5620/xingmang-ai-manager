import { useEffect, useMemo, useState } from 'react'
import type { AccountBalance, AccountSubscriptionSelf, XingmangApi } from '../../../../electron/ipc-contract'
import type { AccountSiteId } from '../../account-context'
import { billingEstimateText } from './billing-estimate'

export type BillingEstimateBridge = Pick<XingmangApi, 'getAccountSubscriptionSelf' | 'getAccountSubscriptionPlans'>
export type EstimateBilling = (costUsd: number | null, group: string) => string

interface ReadRequest {
  bridge: BillingEstimateBridge
  scope: string
  site: AccountSiteId
}

interface ReadResult {
  request: ReadRequest
  self: AccountSubscriptionSelf
  planNames: ReadonlyMap<number, string>
}

const noNames = new Map<number, string>()

/** 只在确认时读取。首页为展示保留的上次成功结果不能代替本次扣费顺序。 */
export function useBillingEstimate(bridge: BillingEstimateBridge | undefined, site: AccountSiteId | undefined,
  scope: string, open: boolean, balance: AccountBalance | null): EstimateBilling {
  // 重开同一个镜头也会换一份请求，首帧和读取失败时不沿用上次的订阅。
  const request = useMemo(() => open && bridge && site ? { bridge, scope, site } : null, [open, bridge, scope, site])
  const [result, setResult] = useState<ReadResult | null>(null)
  useEffect(() => {
    if (!request) return
    let current = true
    async function read(input: ReadRequest) {
      const self = await input.bridge.getAccountSubscriptionSelf()
      if (!current) return
      setResult({ request: input, self, planNames: noNames })
      if (input.site === 'solov-api' || !self.activeSubscriptions.length || self.billingPreference === 'wallet_only') return
      const plans = await input.bridge.getAccountSubscriptionPlans()
      if (current) setResult({ request: input, self, planNames: new Map(plans.map((plan) => [plan.id, plan.title])) })
    }
    // 订阅读取失败时来源仍不确定。仅套餐名称读取失败时保留「订阅」。
    void read(request).catch(() => {})
    return () => { current = false }
  }, [request])
  const latest = result?.request === request ? result : null
  return (costUsd, group) => billingEstimateText({
    realm: site === 'solov-api' ? 'sub2api' : 'new-api',
    self: latest?.self ?? null, planNames: latest?.planNames ?? noNames, balance,
    costUsd, group, nowSec: Date.now() / 1000,
  })
}
