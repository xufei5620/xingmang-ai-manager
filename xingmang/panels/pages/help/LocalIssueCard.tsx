import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import type { ToastMessage } from '../../ui/Toast'
import type { DiagnosisIssue } from '../diagnosis/types'
import type { HostActionResult, MaybePromise } from '../shared/host-action'
import { WorkingLabel } from '../shared/PageStatus'
import { useHostActions } from '../shared/use-host-actions'

interface IssueFixOptions {
  readonly sessionRevision: number
  onFixIssue(issueId: string): MaybePromise<HostActionResult>
  onNotify(toast: ToastMessage): void
}

/**
 * 修一项毛病的动作放在页面上，不放在卡片里：修好的那一刻主程序会先把这一项拿掉，
 * 卡片跟着消失，放在卡片里就没人告诉客户结果了。
 */
export function useIssueFix({ sessionRevision, onFixIssue, onNotify }: IssueFixOptions) {
  const actions = useHostActions(sessionRevision)
  async function fix(issue: DiagnosisIssue) {
    const result = await actions.run(issue.id, () => onFixIssue(issue.id), '修复失败，请重试或联系客服')
    if (result) onNotify({ text: result.ok ? issue.fixedLabel : result.message })
  }
  return { fix, isFixing: actions.isBusy }
}

interface LocalIssueCardProps {
  readonly issue: DiagnosisIssue
  readonly fixing: boolean
  onFix(): void
  onOpenDiagnosis(): void
}

/** 这台电脑上正好有客户在查的毛病：先给一键修，不用他照着步骤做。 */
export function LocalIssueCard({ issue, fixing, onFix, onOpenDiagnosis }: LocalIssueCardProps) {
  return (
    <div className="page-card help-local-issue" role="status">
      <span className="help-local-icon"><Icon name="scan-search" size={21} /></span>
      <div><small>本机检测</small><b>{issue.title}</b>{issue.fixable && <small>{issue.remedy}</small>}</div>
      {!issue.fixable
        ? <Button onClick={onOpenDiagnosis}>查看处理方法</Button>
        : fixing ? <WorkingLabel>正在修复</WorkingLabel> : <Button variant="primary" onClick={onFix}>立即修复</Button>}
    </div>
  )
}
