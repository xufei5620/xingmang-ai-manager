import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { AgentToolId } from '../../../core/agents-contract'
import type { BillingDomainService } from '../../../core/billing-contract'
import type { UiDomainApis } from '../bridge'
import type { HostUiState } from '../host-state'
import { useLatestRequest } from '../latest-request'

type BlockedInstall =
  | { providerId: string; defaultProviderId: string | null }
  | { toolId: AgentToolId; task: 'install' | 'update'; updateRequiresUninstall?: true }

export interface InstallAccountActions {
  signIn(): void
  /** 在哪里充的都算：现在有余额，而且这一项还没拿这个余额重试过。 */
  credited(id: string): boolean
  /** 客户在智能体页确认后已用这笔余额重试。 */
  triedUpdate(id: AgentToolId): void
  topup(target: BlockedInstall): void
}

/** 充值页打开期间，客户可能已在另一页装好、取消或改选。只续上原来那一项，仍走原来的安装检查。 */
async function resumeInstall(domains: UiDomainApis, target: BlockedInstall, current: () => boolean, attempted?: () => void) {
  if ('toolId' in target) {
    const { toolId, task } = target
    const result = await domains.agents.getSnapshot()
    if (!current() || !result.ok) return result
    const tool = result.data.tools.find((tool) => tool.id === toolId)
    const status = tool?.status
    if (status?.kind !== 'failed' || status.actionHint !== 'topup' || status.task !== task) return
    // 到账只解除余额限制。客户仍要看过这次检测的位置，勾选同意后才能卸掉原来的安装。
    if (task === 'update' && tool?.updateRequiresUninstall) return '请回到「AI 智能体」点「重试」，确认要卸载的安装位置后再更新。'
    if (target.updateRequiresUninstall) return '安装情况已变化，请回到「AI 智能体」重新检查后再更新。'
    const started = await (task === 'update' ? domains.agents.update({ toolId }) : domains.agents.install({ toolIds: [toolId] }))
    if (current()) attempted?.()
    return started
  }
  const { providerId, defaultProviderId } = target
  const result = await domains.firstRun.getState()
  if (!current() || !result.ok) return result
  const { defaultTool, installState, otherInstalls } = result.data
  if (defaultTool.effectiveProviderId !== defaultProviderId) return
  const state = providerId === defaultProviderId ? installState : otherInstalls?.find((other) => other.providerId === providerId)
  if (state?.providerId !== providerId || state.phase !== 'failed' || state.actionHint !== 'topup') return
  const started = await domains.firstRun.retryDefaultToolInstall({ providerId })
  if (current()) attempted?.()
  return started
}

/** 由外壳记住客户刚点过「去充值」的工具。换页不断开，换登录就作废，不因打开或关闭付款窗而重试。 */
export function useInstallAccount(
  billing: BillingDomainService | undefined,
  domains: UiDomainApis | undefined,
  { sessionRevision, siteId, accountUserId, balance: shownBalance }: HostUiState,
  signIn: () => void,
  openTopup: () => void,
  notify: (text: string) => void,
): InstallAccountActions {
  const waiting = useRef<BlockedInstall | null>(null)
  const latest = useLatestRequest()
  // 按这个余额重试过还是装不了的，不再说「余额已更新」，免得一直点一直回到原处。各项各记各的。
  const [tried, setTried] = useState<readonly string[]>([])
  const credit = sessionRevision !== null && Number(shownBalance) > 0 ? `${sessionRevision}:${shownBalance}` : null
  const credited = (id: string) => credit !== null && !tried.includes(`${credit}:${id}`)

  const resume = useCallback(async (target: BlockedInstall, attempted?: () => void) => {
    if (!domains) return
    const current = latest.begin()
    try {
      const result = await resumeInstall(domains, target, current, attempted)
      if (!current() || !result) return
      if (typeof result === 'string') notify(result)
      else if (!result.ok) notify(result.error.customerMessage)
    } catch {
      if (current()) notify('未能继续安装，请重试')
    }
  }, [domains, latest, notify])
  useLayoutEffect(() => {
    if (!billing || !domains || sessionRevision === null) return
    const stop = billing.subscribe((event) => {
      if (event.type !== 'balance-changed' || !waiting.current || event.sessionRevision !== sessionRevision) return
      const { balance } = event
      if (balance.siteId !== siteId || !Number.isFinite(balance.quota) || !(balance.quota > 0 && balance.quotaPerUnit > 0)) return
      const target = waiting.current
      waiting.current = null
      void resume(target)
    })
    return () => {
      stop()
      latest.invalidate()
      waiting.current = null
    }
  }, [accountUserId, billing, domains, latest, resume, sessionRevision, siteId])

  function markTried(id: string) {
    if (credited(id)) setTried((before) => [...before, `${credit}:${id}`])
  }

  return {
    signIn,
    credited,
    triedUpdate: markTried,
    topup(target) {
      latest.invalidate()
      const id = 'toolId' in target ? target.toolId : target.providerId
      if (credited(id)) {
        waiting.current = null
        void resume(target, () => markTried(id))
        return
      }
      waiting.current = target
      openTopup()
    },
  }
}
