import { Button } from '../../ui/controls'
import { Icon, type IconName } from '../../ui/Icon'
import { classNames } from '../../ui/class-names'
import { chargeLabel } from './generation-options'
import { Picture } from './Picture'
import type { GenerationOutput } from './types'

export interface OutputAction {
  icon: IconName
  label: string
  onClick(): void
}

/** 鼠标移到图上才出来的那一条按钮。 */
export function PictureActions({ actions }: { actions: ReadonlyArray<OutputAction> }) {
  return (
    <span className="canvas-picture-actions">
      {actions.map(({ icon, label, onClick }) => <button key={label} type="button" onClick={onClick}><Icon name={icon} size={17} />{label}</button>)}
    </span>
  )
}

export interface OutputRecovery {
  onRetry(): void
  onEditPrompt(): void
  onRecharge(): void
  /** 结果没查清时只去查，不再提交一次。 */
  onCheck(): void
}

interface OutputTileProps extends OutputRecovery {
  output: GenerationOutput
  highlighted?: boolean
  actions: ReadonlyArray<OutputAction>
  /** 描述这张图的字，给读屏软件念。 */
  label: string
}

interface Problem {
  icon: IconName
  title: string
  detail: string
  action: string
  onAction(): void
}

function describeProblem(output: GenerationOutput, recovery: OutputRecovery): Problem | null {
  switch (output.status) {
    case 'failed': return { icon: 'circle-alert', title: '生成失败', detail: chargeLabel(output.charge), action: '重试', onAction: recovery.onRetry }
    case 'rejected': return { icon: 'shield-alert', title: '内容未通过审核', detail: chargeLabel(output.charge), action: '修改描述', onAction: recovery.onEditPrompt }
    case 'insufficient-balance': return { icon: 'wallet', title: '余额不足', detail: '已暂停生成', action: '充值', onAction: recovery.onRecharge }
    case 'unconfirmed': return { icon: 'hourglass', title: '结果待核对', detail: '扣费以用量明细为准', action: '查询结果', onAction: recovery.onCheck }
    default: return null
  }
}

export function OutputTile({ output, highlighted, actions, label, ...recovery }: OutputTileProps) {
  if (output.status === 'done') {
    return <Picture className={classNames('canvas-output', highlighted && 'highlighted')} src={output.url} position={output.position} alt={label}><PictureActions actions={actions} /></Picture>
  }
  const problem = describeProblem(output, recovery)
  if (problem) {
    return (
      <div className="canvas-output waiting problem" role="status">
        <Icon name={problem.icon} size={30} /><b>{problem.title}</b><span>{problem.detail}</span><Button onClick={problem.onAction}>{problem.action}</Button>
      </div>
    )
  }
  if (output.status === 'queued') {
    return <div className="canvas-output waiting problem" role="status"><Icon name="hourglass" size={30} /><b>排队中</b>{output.ahead !== undefined && <span>前面还有 {output.ahead} 张</span>}</div>
  }
  const percent = output.status === 'running' ? output.percent : undefined
  const remaining = output.status === 'running' ? output.remainingSeconds : undefined
  return (
    <div className="canvas-output waiting">
      {percent === undefined
        ? <><span className="canvas-spin"><Icon name="loader-circle" size={28} /></span><span role="status">正在生成</span></>
        : <><b>{percent}%</b><div className="canvas-progress" role="progressbar" aria-label="生成进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}><i style={{ width: `${percent}%` }} /></div></>}
      {remaining !== undefined && <span>约剩 {remaining} 秒</span>}
    </div>
  )
}
