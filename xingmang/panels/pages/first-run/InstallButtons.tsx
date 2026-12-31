import { useId, useState } from 'react'
import type { InstallDownloadIssue } from '../../../core/first-run-contract'
import { Button } from '../../ui/controls'
import { downloadHelp, type InstallAction, type InstallCopy } from './install-copy'
import type { InstallActions } from './types'
import { usePendingAction } from './use-pending-action'

function findAction(id: InstallAction, actions: InstallActions): (() => void | Promise<void>) | undefined {
  switch (id) {
    case 'sign-in':
      return actions.onSignIn
    case 'topup':
      return actions.onTopup
    case 'install':
      return actions.onInstall
    case 'restart':
      return actions.onRestart
    case 'check-network':
      return actions.onCheckNetwork
    case 'show-steps':
      return actions.onShowSteps
  }
}

/** 断网时也能看，展开步骤不触发重试或发送。 */
export function DownloadSteps({ issue, pending }: { issue: InstallDownloadIssue; pending?: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const id = useId()
  return <>
    <Button className="install-steps-toggle" disabled={pending} aria-expanded={expanded} aria-controls={expanded ? id : undefined} onClick={() => setExpanded(!expanded)}>
      {expanded ? '收起步骤' : '查看步骤'}
    </Button>
    {expanded && <span id={id} className="install-download-steps" role="list">
      {downloadHelp[issue].steps.map((step, index) => <span role="listitem" key={step}>{index + 1}. {step}</span>)}
    </span>}
  </>
}

export function InstallButtons({ copy, actions }: { copy: InstallCopy; actions: InstallActions }) {
  const { pending, run } = usePendingAction()
  return copy.actions.map(({ id, label }, index) => {
    if (id === 'show-steps' && copy.downloadIssue) return <DownloadSteps key={copy.downloadIssue} issue={copy.downloadIssue} pending={pending} />
    const action = findAction(id, actions)
    // 要去的那一页还没开放时，不摆一个点了没反应的按钮。
    if (!action) return null
    return (
      <Button
        key={id}
        variant={index === 0 ? 'primary' : 'plain'}
        aria-disabled={pending || undefined}
        onClick={() => run(action)}
      >
        {label}
      </Button>
    )
  })
}
