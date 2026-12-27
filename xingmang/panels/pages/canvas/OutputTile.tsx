import { Button } from '../../ui/controls'
import { Icon, type IconName } from '../../ui/Icon'
import { classNames } from '../../ui/class-names'
import { chargeLabel, spendTitle } from './generation-options'
import { Picture } from './Picture'
import { useSubmitOnceShown, type SubmitOnceShown } from './use-submit-once'
import type { ChargeState, GenerationOutput } from './types'

export interface OutputAction {
  icon: IconName
  label: string
  title?: string
  disabled?: boolean
  onClick(): void
}

/** 鼠标移到图上才出来的那一条按钮。 */
export function PictureActions({ actions }: { actions: ReadonlyArray<OutputAction> }) {
  return (
    <span className="canvas-picture-actions">
      {actions.map(({ icon, label, title, disabled, onClick }) => <button key={label} type="button" title={title} disabled={disabled} onClick={onClick}><Icon name={icon} size={17} />{label}</button>)}
    </span>
  )
}

export interface OutputRecovery {
  /** 断网、没余额时重试也按不动。 */
  blocked: boolean
  /** 只重做这一张，会再扣一次费。 */
  onRetry(): void
  /** 已经重做了，新的在后面，这一张不再给「重试」。 */
  redone?: boolean
  /** 没过审核时去改哪里。套图没有描述可改，按钮上的字要跟点了做的事对得上。 */
  editLabel?: string
  onEditPrompt(): void
  onRecharge(): void
  /** 结果没查清、图没存下来时，只去查和取回，不再提交一次。 */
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
  /** 点了会再扣一次费。 */
  spends?: boolean
  onAction(): void
}

function withMessage({ charge, message }: { charge: ChargeState; message?: string }): string {
  return message ? `${message}（${chargeLabel(charge)}）` : chargeLabel(charge)
}

export function describeProblem(output: GenerationOutput, recovery: OutputRecovery): Problem | null {
  switch (output.status) {
    case 'failed': return { icon: 'circle-alert', title: '生成失败', detail: withMessage(output), action: '重试', spends: true, onAction: recovery.onRetry }
    case 'rejected': return { icon: 'shield-alert', title: '内容未通过审核', detail: withMessage(output), action: recovery.editLabel ?? '修改描述', onAction: recovery.onEditPrompt }
    case 'insufficient-balance': return { icon: 'wallet', title: '余额不足', detail: '已暂停生成', action: '充值', onAction: recovery.onRecharge }
    case 'unconfirmed': return { icon: 'hourglass', title: '结果待核对', detail: '可能已扣费，查询不会再扣', action: '查询结果', onAction: recovery.onCheck }
    case 'unsaved': return { icon: 'circle-alert', title: '图片没有存下来', detail: '已经生成并扣费，重新保存不会再扣', action: '重新保存', onAction: recovery.onCheck }
    default: return null
  }
}

/** `shared` 由外面给的，几个按钮合着数：它们会挪到「停止」原来的位置上。只管会扣费的。 */
export function ProblemButton({ problem, blocked, shared }: { problem: Problem; blocked: boolean; shared?: SubmitOnceShown }) {
  const own = useSubmitOnceShown({ replaces: false })
  const once = problem.spends && shared ? shared : own
  return <Button title={problem.spends ? spendTitle('重做这一张') : undefined} disabled={problem.spends && blocked} aria-disabled={!once.ready || undefined} onClick={(event) => once.submit(event, problem.onAction)}>{problem.action}</Button>
}

export function OutputTile({ output, highlighted, actions, label, ...recovery }: OutputTileProps) {
  if (output.status === 'done') {
    return <Picture className={classNames('canvas-output', highlighted && 'highlighted')} src={output.url} position={output.position} alt={label}><PictureActions actions={actions} /></Picture>
  }
  const problem = describeProblem(output, recovery)
  if (problem) {
    return (
      <div className="canvas-output waiting problem" role="status">
        <Icon name={problem.icon} size={30} /><b>{problem.title}</b><span>{problem.detail}</span>{!recovery.redone && <ProblemButton problem={problem} blocked={recovery.blocked} />}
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
