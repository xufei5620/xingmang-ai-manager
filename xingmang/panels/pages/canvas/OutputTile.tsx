import { Button, SettlingButton } from '../../ui/controls'
import { Icon, type IconName } from '../../ui/Icon'
import { classNames } from '../../ui/class-names'
import { chargeLabel, spendTitle } from './generation-options'
import { Picture } from './Picture'
import { useSubmitOnceShown, type SubmitOnceShown } from '../../ui/use-submit-once'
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
  /** 视频页没有描述框时，不能把客户带回去编辑。 */
  editUnavailable?: string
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
  /** 做的是视频，话跟着换。 */
  video?: boolean
  /** 套图只取消这一张，其他页面仍由整轮的按钮处理。 */
  onCancel?(): void
}

interface Problem {
  icon: IconName
  title: string
  detail: string
  action: string
  unavailable?: string
  /** 点了会再扣一次费，写着重做的是什么。 */
  spends?: string
  onAction(): void
}

function withMessage({ charge, message }: { charge: ChargeState; message?: string }, video?: boolean): string {
  const charged = chargeLabel(charge, video ? 'video' : undefined)
  return message ? `${message}（${charged}）` : charged
}

export const rejectedPromptTitle = '描述没通过审核，换个说法再试'

export function describeProblem(output: GenerationOutput, recovery: OutputRecovery, video?: boolean): Problem | null {
  switch (output.status) {
    case 'failed': return { icon: 'circle-alert', title: '生成失败', detail: withMessage(output, video), action: '重试', spends: video ? '重做这一段' : '重做这一张', onAction: recovery.onRetry }
    case 'rejected': return {
      icon: 'shield-alert', title: recovery.editLabel ? '内容未通过审核' : rejectedPromptTitle,
      detail: recovery.editLabel ? withMessage(output, video) : chargeLabel(output.charge, video ? 'video' : undefined),
      action: recovery.editLabel ?? '改描述', onAction: recovery.onEditPrompt, unavailable: recovery.editUnavailable,
    }
    case 'insufficient-balance': return { icon: 'wallet', title: '余额不足', detail: video ? withMessage({ charge: output.charge ?? 'unknown', message: '已暂停生成' }, video) : '已暂停生成', action: '充值', onAction: recovery.onRecharge }
    case 'unconfirmed': return { icon: 'hourglass', title: '结果待核对', detail: output.message ?? (video ? '可能已扣费，请到用量明细核对；查询不会再扣' : '可能已扣费，查询不会再扣'), action: '查询结果', onAction: recovery.onCheck }
    case 'unsaved': return { icon: 'circle-alert', title: video ? '视频没有存下来' : output.message ? '部分图片还没有存下来' : '图片没有存下来', detail: output.message ?? (video ? '已经做好，可能已扣费；重新保存不会再扣' : '已经生成并扣费，重新保存不会再扣'), action: '重新保存', onAction: recovery.onCheck }
    default: return null
  }
}

/** `shared` 由外面给的，几个按钮合着数：它们会挪到「停止」原来的位置上。只管会扣费的。 */
export function ProblemButton({ problem, blocked, shared }: { problem: Problem; blocked: boolean; shared?: SubmitOnceShown }) {
  const own = useSubmitOnceShown({ replaces: false })
  return <SettlingButton guard={problem.spends && shared ? shared : own} title={problem.unavailable ?? (problem.spends && spendTitle(problem.spends))} disabled={problem.unavailable !== undefined || (problem.spends !== undefined && blocked)} onSubmit={problem.onAction}>{problem.action}</SettlingButton>
}

/** 「重新生成」会出现在刚点过的「取消排队」上，连点的第二下不能重新扣费。 */
export function CancelledPicture({ blocked, onRetry }: Pick<OutputRecovery, 'blocked' | 'onRetry'>) {
  const guard = useSubmitOnceShown()
  return <><b>已取消，未扣费</b><SettlingButton small data-board-control guard={guard} title={spendTitle('重做这一张')} disabled={blocked} onSubmit={onRetry}>重新生成</SettlingButton></>
}

export function OutputTile({ output, highlighted, actions, label, video, onCancel, ...recovery }: OutputTileProps) {
  if (output.status === 'done') {
    return <Picture className={classNames('canvas-output', highlighted && 'highlighted')} src={output.url} position={output.position} alt={label}><PictureActions actions={actions} /></Picture>
  }
  if (output.status === 'cancelled') {
    return <div className="canvas-output waiting problem" role="status"><CancelledPicture blocked={recovery.blocked} onRetry={recovery.onRetry} /></div>
  }
  const problem = describeProblem(output, recovery, video)
  if (problem) {
    return (
      <div className="canvas-output waiting problem" role="status">
        <Icon name={problem.icon} size={30} /><b>{problem.title}</b><span>{problem.detail}</span>{!recovery.redone && <ProblemButton problem={problem} blocked={recovery.blocked} />}
      </div>
    )
  }
  if (output.status === 'queued') {
    return (
      <div className="canvas-output waiting problem" role="status">
        <Icon name="hourglass" size={30} /><b>排队中</b>
        {output.ahead !== undefined && <span>前面还有 {output.ahead} {video ? '段' : '张'}</span>}
        {onCancel && <Button small title="取消排队不扣费" onClick={onCancel}>取消排队</Button>}
      </div>
    )
  }
  const percent = output.status === 'running' ? output.percent : undefined
  const remaining = output.status === 'running' ? output.remainingSeconds : undefined
  return (
    <div className="canvas-output waiting">
      {percent === undefined
        ? <><span className="canvas-spin"><Icon name="loader-circle" size={28} /></span><span role="status">{onCancel ? '已提交，做好后扣费' : video ? '正在生成，可能要几分钟' : '正在生成'}</span></>
        : <><b>{percent}%</b><div className="canvas-progress" role="progressbar" aria-label="生成进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}><i style={{ width: `${percent}%` }} /></div></>}
      {remaining !== undefined && <span>约剩 {remaining} 秒</span>}
      {/* 交出去之前关掉软件，这一单说不准，所以写“提交后”。 */}
      {video && <span>提交后可以关掉软件，下次打开接着取</span>}
    </div>
  )
}
