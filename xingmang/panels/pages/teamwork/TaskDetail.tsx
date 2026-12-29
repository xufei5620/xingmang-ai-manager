import { useState } from 'react'
import { Button, SettlingButton } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Icon } from '../../ui/Icon'
import { ProviderBadge } from '../../ui/ProviderLogo'
import { ScrollArea } from '../../ui/ScrollArea'
import { useSubmitOnceShown } from '../../ui/use-submit-once'
import { ProviderMenu } from './ProviderMenu'
import { StatusDot, type DotTone } from './StatusDot'
import { findProvider, listReviewers } from './task-state'
import { hasTextResult, TextResult } from './TextResult'
import type { Teamwork, TeamworkProvider, TeamworkReview, TeamworkStep, TeamworkTask } from './types'

export interface TaskActions {
  /** 中断时主程序给的可选范围。空数组表示此时不能换，例如网络已断开。 */
  switchProviderIds?: ReadonlyArray<string>
  onChangeProvider(taskId: string, providerId: string): void
  /** 没给的不显示，下面那个也是。 */
  onReviewAgain?(taskId: string, providerId: string): void
  onOpenArtifact(taskId: string): void
  onCopyResult?(text: string): void
  onOpenConversation?(taskId: string): void
}

const verdicts = { running: ['running', '检查中'], passed: ['done', '通过'], returned: ['attention', '已退回'], failed: ['error', '未完成'] } as const satisfies Record<TeamworkReview['verdict'], readonly [string, string]>

function findStepTone(step: TeamworkStep, task: TeamworkTask): DotTone {
  if (step.status === 'completed') return 'done'
  if (step.status === 'running') return 'running'
  if (step.status === 'failed') return 'error'
  if (step.status === 'awaiting-customer') return task.status === 'awaiting-answer' ? 'question' : 'attention'
  return 'waiting'
}

function ChangeProvider({ task, providers, coordinatorId, onChangeProvider }: Pick<TaskActions, 'onChangeProvider'> & { task: TeamworkTask; providers: ReadonlyArray<TeamworkProvider>; coordinatorId: string }) {
  const [chosenId, setChosenId] = useState<string>()
  const chosen = findProvider(providers, chosenId)
  const guard = useSubmitOnceShown({ replaces: chosen !== undefined, place: chosenId })
  const cancel = () => setChosenId(undefined)

  function start() {
    if (!chosen || chosen.unavailableLabel !== undefined || chosen.id === task.providerId) return
    cancel()
    onChangeProvider(task.id, chosen.id)
  }

  return (
    <>
      <ProviderMenu className="xm-button" label="执行此任务的 AI" width={268} providers={providers} selectedId={task.providerId} coordinatorId={coordinatorId} suggestedId={task.suggestedProviderId} onSelect={setChosenId}>
        更换 AI
      </ProviderMenu>
      {chosen && (
        <Dialog label="更换 AI" width={420} className="teamwork-switch" onClose={cancel}>
          <h2>改由 {chosen.name} 执行？</h2>
          <p>点击“开始”后，{chosen.name} 会接手“{task.title}”，可能产生新的费用。</p>
          <div className="xm-dialog-actions">
            <Button data-autofocus onClick={cancel}>取消</Button>
            <SettlingButton guard={guard} variant="primary" onSubmit={start}>开始</SettlingButton>
          </div>
        </Dialog>
      )}
    </>
  )
}

export function TaskDetail({ teamwork, task, onBack, onChangeProvider, switchProviderIds, onReviewAgain, onOpenArtifact, onCopyResult, onOpenConversation }: TaskActions & { teamwork: Teamwork; task: TeamworkTask; onBack(): void }) {
  const { providers } = teamwork
  const provider = findProvider(providers, task.providerId)
  const choices = providers.filter(({ id }) => id === task.providerId || !switchProviderIds || switchProviderIds.includes(id))
  const available = choices.filter(({ id, unavailableLabel }) => id !== task.providerId && unavailableLabel === undefined)
  const stuck = task.status === 'interrupted' || task.status === 'needs-decision' || task.status === 'stopped'
  const completed = task.status === 'completed'
  const reviewer = findProvider(providers, task.reviewerId)
  const currentReview = task.reviews.some(({ verdict }) => verdict === 'passed' || verdict === 'running' || verdict === 'failed')
  return (
    <ScrollArea>
      <div className="teamwork-detail">
        <button type="button" className="teamwork-back" onClick={onBack}><Icon name="chevron-left" size={17} />分工</button>
        <header>
          {provider && <ProviderBadge name={provider.logo} />}
          <div className="teamwork-fill"><h2>{task.title}</h2><small>{provider?.name}</small></div>
          {teamwork.phase === 'running' && stuck && task.canChangeProvider !== false && available.length > 0 && (
            <ChangeProvider
              key={JSON.stringify([task.status, task.providerId, available.map(({ id }) => id)])}
              task={task}
              providers={choices}
              coordinatorId={teamwork.coordinatorId}
              onChangeProvider={onChangeProvider}
            />
          )}
        </header>
        {hasTextResult(task) && <TextResult task={task} title="AI 回复" onCopyResult={onCopyResult} />}
        <ol className="teamwork-card teamwork-steps">
          {task.steps.map((step, index) => (
            <li key={step.id} className={step.status}><StatusDot tone={findStepTone(step, task)} number={index + 1} size={24} /><span>{step.title}</span></li>
          ))}
        </ol>
        {teamwork.reviewEnabled && (
          <>
            <div className="teamwork-review-heading">
              <h3>检查</h3>
              {completed && onReviewAgain && <ProviderMenu alignRight className="xm-button quiet" label="检查此任务的 AI" width={248} providers={listReviewers(task, providers)} selectedId={task.reviewerId} onSelect={(id) => onReviewAgain(task.id, id)}>由其他 AI 检查</ProviderMenu>}
            </div>
            <div className="teamwork-card teamwork-reviews">
              {task.reviews.map((review) => {
                const checker = findProvider(providers, review.providerId)
                const [tone, label] = verdicts[review.verdict]
                return <div key={review.id}>{checker && <ProviderBadge name={checker.logo} />}<span className="teamwork-fill">{review.summary ?? checker?.name}</span><span className={`teamwork-verdict ${tone}`}>{label}</span></div>
              })}
              {!currentReview && <div>{reviewer && <ProviderBadge name={reviewer.logo} />}<span className="teamwork-fill">{reviewer?.name ?? '开始检查时选定'}</span><span className="teamwork-verdict">等待中</span></div>}
            </div>
          </>
        )}
        {task.artifact && (
          <>
            <h3>文件</h3>
            <button type="button" className="teamwork-card teamwork-artifact" disabled={!task.artifact.exists || task.artifact.undone} onClick={() => onOpenArtifact(task.id)}>
              <span className="teamwork-tile"><Icon name={task.artifact.icon} size={18} /></span>
              <b className="teamwork-fill">{task.artifact.name}</b>
              <small>{task.artifact.undone ? '已撤销' : task.artifact.exists ? '打开' : '未生成'}</small>
            </button>
          </>
        )}
        {provider && onOpenConversation && <Button variant="quiet" className="teamwork-original" onClick={() => onOpenConversation(task.id)}><Icon name="external-link" size={16} />在 {provider.name} 中查看原对话</Button>}
      </div>
    </ScrollArea>
  )
}
