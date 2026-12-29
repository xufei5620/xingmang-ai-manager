import { useLayoutEffect, useRef } from 'react'
import type { AgentToolId } from '../../../core/agents-contract'
import type { BillingDomainService } from '../../../core/billing-contract'
import type { UiDomainApis } from '../bridge'
import type { HostUiState } from '../host-state'
import { useLatestRequest } from '../latest-request'

type BlockedInstall =
  | { providerId: string; defaultProviderId: string | null }
  | { toolId: AgentToolId; task: 'install' | 'update' }

export interface InstallAccountActions {
  signIn(): void
  topup(target: BlockedInstall): void
}

/** 充值页打开期间，客户可能已在另一页装好、取消或改选。只续上原来那一项，仍走原来的安装检查。 */
async function resumeInstall(domains: UiDomainApis, target: BlockedInstall, current: () => boolean) {
  if ('toolId' in target) {
    const { toolId, task } = target
    const result = await domains.agents.getSnapshot()
    if (!current() || !result.ok) return result
    const status = result.data.tools.find((tool) => tool.id === toolId)?.status
    if (status?.kind !== 'failed' || status.actionHint !== 'topup' || status.task !== task) return
    return task === 'update' ? domains.agents.update({ toolId }) : domains.agents.install({ toolIds: [toolId] })
  }
  const { providerId, defaultProviderId } = target
  const result = await domains.firstRun.getState()
  if (!current() || !result.ok) return result
  const { defaultTool, installState, otherInstalls } = result.data
  if (defaultTool.effectiveProviderId !== defaultProviderId) return
  const state = providerId === defaultProviderId ? installState : otherInstalls?.find((other) => other.providerId === providerId)
  if (state?.providerId !== providerId || state.phase !== 'failed' || state.actionHint !== 'topup') return
  return domains.firstRun.retryDefaultToolInstall({ providerId })
}

/** 由外壳记住客户刚点过「去充值」的工具。换页不断开，换登录就作废，不因打开或关闭付款窗而重试。 */
export function useInstallAccount(
  billing: BillingDomainService | undefined,
  domains: UiDomainApis | undefined,
  { sessionRevision, siteId, accountUserId }: HostUiState,
  signIn: () => void,
  openTopup: () => void,
  notify: (text: string) => void,
): InstallAccountActions {
  const waiting = useRef<BlockedInstall | null>(null)
  const latest = useLatestRequest()
  useLayoutEffect(() => {
    if (!billing || !domains || sessionRevision === null) return
    const stop = billing.subscribe((event) => {
      if (event.type !== 'balance-changed' || !waiting.current || event.sessionRevision !== sessionRevision) return
      const { balance } = event
      if (balance.siteId !== siteId || !Number.isFinite(balance.quota) || !(balance.quota > 0 && balance.quotaPerUnit > 0)) return
      const target = waiting.current
      waiting.current = null
      const current = latest.begin()
      void resumeInstall(domains, target, current).then((result) => {
        if (current() && result && !result.ok) notify(result.error.customerMessage)
      }, () => { if (current()) notify('未能继续安装，请重试') })
    })
    return () => {
      stop()
      latest.invalidate()
      waiting.current = null
    }
  }, [accountUserId, billing, domains, latest, notify, sessionRevision, siteId])

  return {
    signIn,
    topup(target) {
      latest.invalidate()
      waiting.current = target
      openTopup()
    },
  }
}
