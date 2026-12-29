import { IconButton, Switch, Button } from '../../ui/controls'
import { isRepeatedClick } from '../../ui/deliberate-click'
import { Icon } from '../../ui/Icon'
import { ProviderLogo } from '../../ui/ProviderLogo'
import { ProviderMenu, ProviderStack } from './ProviderMenu'
import { describeConsent, findProvider, groupByStage, listProvidersInUse } from './task-state'
import type { Teamwork } from './types'

export interface PlanActions {
  onChangeProvider(taskId: string, providerId: string): void
  onRemoveTask(taskId: string): void
  onReviewChange(enabled: boolean): void
  onInstallProviders?(): void
  onStart(): void
}

export function PlanCard({ teamwork, onChangeProvider, onRemoveTask, onReviewChange, onInstallProviders, onStart }: PlanActions & { teamwork: Teamwork }) {
  const { tasks, providers, reviewAvailable, startBlockedReason } = teamwork
  const stages = groupByStage(tasks)
  const count = stages.reduce((total, stage) => total + stage.length, 0)
  const consent = describeConsent(teamwork)
  const missing = (teamwork.suggestedInstallIds ?? []).flatMap((id) => findProvider(providers, id) ?? [])
  return (
    <section className="teamwork-plan" aria-label="任务清单">
      <header><b>任务清单</b><ProviderStack providers={listProvidersInUse(tasks, providers)} /></header>
      {stages.map((stage, index) => (
        <div key={stage[0]?.stage}>
          <div className="teamwork-plan-stage">第 {index + 1} 步{stage.length > 1 && '，同时进行'}</div>
          {stage.map((task) => {
            const provider = findProvider(providers, task.providerId)
            return (
              <div key={task.id} className="teamwork-plan-task" data-task-id={task.id}>
                <span className="teamwork-tile"><Icon name={task.artifact?.icon ?? 'file'} size={18} /></span>
                <span className="teamwork-fill">
                  <b>{task.title}</b>
                  <small>{task.artifact?.name}{task.customerNote && <em>{task.customerNote}</em>}</small>
                </span>
                <ProviderMenu
                  className="teamwork-chip"
                  label="执行此任务的 AI"
                  triggerLabel={provider ? `更换 AI，当前：${provider.name}` : '选择 AI'}
                  width={268}
                  providers={providers}
                  selectedId={task.providerId}
                  coordinatorId={teamwork.coordinatorId}
                  suggestedId={task.suggestedProviderId}
                  onSelect={(id) => onChangeProvider(task.id, id)}
                >
                  {provider ? <><ProviderLogo name={provider.logo} size={18} />{provider.name}</> : '选择 AI'}
                </ProviderMenu>
                {count > 1 && <IconButton icon="x" iconSize={16} label={`移除 ${task.title}`} title="移除" onClick={(event) => { if (!isRepeatedClick(event)) onRemoveTask(task.id) }} />}
              </div>
            )
          })}
        </div>
      ))}
      {missing.length > 0 && onInstallProviders && (
        <div className="teamwork-plan-install">
          <ProviderStack providers={missing} />
          <span className="teamwork-fill">安装后可由多个 AI 同时执行并互相检查</span>
          <Button onClick={onInstallProviders}>安装</Button>
        </div>
      )}
      {consent !== null && (
        <div className="teamwork-plan-consent">
          <p>{consent}</p>
          <p>{teamwork.permissionMode === 'ask' ? '写入其他文件、删除文件和运行命令前，仍需您确认' : '删除文件和运行命令前，仍需您确认'}</p>
        </div>
      )}
      {startBlockedReason && <div className="teamwork-plan-notice" role="status"><Icon name="info" size={15} />{startBlockedReason}</div>}
      <footer>
        {reviewAvailable && <Switch checked={teamwork.reviewEnabled} label="由另一个 AI 检查" onChange={onReviewChange} />}
        <span className={reviewAvailable ? 'teamwork-fill' : 'teamwork-fill faint'}>{reviewAvailable ? '由另一个 AI 检查' : '仅一个 AI 可用，无法互相检查'}</span>
        <Button variant="primary" data-autofocus disabled={startBlockedReason !== undefined || count === 0} onClick={onStart}>开始</Button>
      </footer>
    </section>
  )
}
