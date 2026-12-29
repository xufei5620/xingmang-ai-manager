import { useState } from 'react'
import { SettlingButton } from '../../ui/controls'
import { useSubmitOnceShown } from '../../ui/use-submit-once'
import { ProviderMenu } from './ProviderMenu'
import { findProvider } from './task-state'
import type { Teamwork } from './types'

export interface PlanRetryActions {
  planPending?: boolean
  onPlanAgain(providerId: string): void
}

/** 菜单只改这张卡上的选择，点「重新生成」才把请求交出去。 */
export function PlanFailureCard({ teamwork, planPending, onPlanAgain }: PlanRetryActions & { teamwork: Teamwork }) {
  const { providers, coordinatorId, startBlockedReason, planMayHaveCharged } = teamwork
  const coordinator = findProvider(providers, coordinatorId)
  const [chosenId, choose] = useState(teamwork.coordinatorRejected ? '' : coordinatorId)
  const available = providers.filter(({ unavailableLabel }) => unavailableLabel === undefined)
  const chosen = findProvider(available, chosenId)
  const guard = useSubmitOnceShown({ place: chosenId, submitting: planPending })
  return (
    <section className="teamwork-request error teamwork-plan-failure" aria-label="任务清单生成失败">
      <div role="alert">
        <b>{coordinator?.name ?? '主 AI'} 未能生成任务清单</b>
        {startBlockedReason && <p>{startBlockedReason}</p>}
        {planMayHaveCharged === true && <p className="teamwork-charge-warning">这次可能已扣费，请先核对用量。</p>}
        {available.length === 0 && <p>当前没有可用的 AI。</p>}
      </div>
      <footer>
        {(available.length > 1 || (!chosen && available.length > 0)) && (
          <ProviderMenu
            className="teamwork-chip"
            label="生成任务清单的 AI"
            triggerLabel={chosen ? `更换 AI，当前：${chosen.name}` : '选择 AI'}
            width={268}
            providers={providers}
            selectedId={chosen?.id}
            disabled={planPending}
            onSelect={choose}
          >
            {chosen ? '更换 AI' : '选择 AI'}
          </ProviderMenu>
        )}
        <SettlingButton guard={guard} variant="primary" disabled={!chosen || planPending} onSubmit={() => { if (chosen) onPlanAgain(chosen.id) }}>
          {planPending ? '正在重新生成' : chosen ? `用 ${chosen.name} 重新生成` : '重新生成'}
        </SettlingButton>
      </footer>
    </section>
  )
}
