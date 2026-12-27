import { useEffect, useState } from 'react'
import type { UiDomainApis } from '../bridge'
import { watchAutomations } from './AutomationsPage'

/** 左侧栏「自动任务」旁边的数字。没登录、没接通时不给 `service`；换了人马上归零，同一个人续期不闪。 */
export function useAutomationCount(service: UiDomainApis['automations'] | null | undefined, owner: string | null): number {
  const [known, setKnown] = useState({ owner, count: 0 })
  useEffect(() => {
    if (!service) return undefined
    return watchAutomations(service, ({ attentionCount }) => setKnown({ owner, count: attentionCount }), () => undefined)
  }, [service, owner])
  return service && known.owner === owner ? known.count : 0
}
