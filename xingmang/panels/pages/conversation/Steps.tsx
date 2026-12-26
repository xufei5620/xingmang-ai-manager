import { useId, useState, type ReactNode } from 'react'
import type { ChatActivityRecord } from '../../../core/chat-contract'
import { classNames } from '../../ui/class-names'
import { Icon, type IconName } from '../../ui/Icon'
import { Elapsed } from './elapsed'
import { formatDuration, iconForFile, revealHidden } from './format'
import { filesOfStep, iconForStep, labelForStep, noteForStep } from './step-label'
import type { StepItem, SubagentsItem, ThinkingItem } from './transcript'

interface StepRowProps {
  icon: IconName
  label: string
  note?: ReactNode
  running?: boolean
  /** 有细节才能点开。 */
  children?: ReactNode
  detailsClassName?: string
}

export function StepRow({ icon, label, note, running, children, detailsClassName = 'conversation-step-details' }: StepRowProps) {
  const [open, setOpen] = useState(false)
  const details = useId()
  const content = (
    <>
      <Icon name={running ? 'loader-circle' : icon} size={16} className={classNames(running && 'conversation-spin')} />
      <span className={classNames('xm-nowrap', running && 'conversation-shimmer')}>{label}</span>
      {note && <span className="xm-number faint xm-nowrap">{note}</span>}
    </>
  )
  if (!children) return <div className="conversation-step"><div className="conversation-step-row">{content}</div></div>
  return (
    <>
      <div className="conversation-step">
        <button type="button" className="conversation-step-row" aria-expanded={open} aria-controls={open ? details : undefined} onClick={() => setOpen(!open)}>
          {content}<Icon name={open ? 'chevron-down' : 'chevron-right'} size={15} />
        </button>
        {open && detailsClassName === 'conversation-step-details' && <div id={details} className={detailsClassName}>{children}</div>}
      </div>
      {open && detailsClassName !== 'conversation-step-details' && <div id={details} className={detailsClassName}>{children}</div>}
    </>
  )
}

function FileNames({ names }: { names: ReadonlyArray<string> }) {
  return names.map((name) => <div key={name} className="conversation-step-file"><Icon name={iconForFile(name)} size={15} /><span>{revealHidden(name)}</span></div>)
}

function Command({ activity }: { activity: ChatActivityRecord }) {
  return (
    <>
      {activity.command && <div className="conversation-command" tabIndex={0} role="group" aria-label="命令">{revealHidden(activity.command)}</div>}
      {activity.output && <div className="conversation-output" tabIndex={0} role="group" aria-label="输出">{activity.output.trimEnd()}{activity.outputTruncated && <span>{'\n'}输出过长，已省略部分内容</span>}</div>}
    </>
  )
}

function hasDetails({ kind, activities }: StepItem): boolean {
  // 改了哪些文件，回答下面有完整的一份清单，这里不再重复。
  if (kind === 'edit-file' && activities.every(({ status }) => status !== 'denied')) return false
  return activities.some(({ command, output, fileNames }) => command || output || fileNames?.length)
}

export function Step({ step }: { step: StepItem }) {
  const running = step.status === 'running'
  const files = filesOfStep(step.activities)
  return (
    <StepRow icon={iconForStep(step)} label={labelForStep(step)} running={running} note={running ? <Elapsed since={step.startedAt} /> : [formatDuration(step.durationMs), noteForStep(step)].filter(Boolean).join(' ')}>
      {hasDetails(step) && <>{files.length > 0 && <FileNames names={files} />}{step.activities.map((activity) => <Command key={activity.activityId} activity={activity} />)}</>}
    </StepRow>
  )
}

export function Thinking({ item }: { item: ThinkingItem }) {
  const running = item.status === 'running'
  const paragraphs = item.text.split(/\n+/).filter((line) => line.trim())
  return (
    <StepRow icon="brain" label={running ? '正在思考' : '思考过程'} running={running} note={running ? <Elapsed since={item.startedAt} /> : formatDuration(item.durationMs)}>
      {paragraphs.length > 0 && <div className="conversation-thinking">{paragraphs.map((text, index) => <p key={index}>{text}</p>)}</div>}
    </StepRow>
  )
}

const subagentStates = { running: '进行中', completed: '已完成', failed: '失败', denied: '未获批准', stopped: '已停止', 'awaiting-approval': '等待批准' } as const
const subagentIcons = { completed: 'check', failed: 'circle-alert', denied: 'ban', stopped: 'circle-pause', 'awaiting-approval': 'hand' } as const

/** 几个子智能体各在做什么，一直摊开着，谁在等批准一眼看得见。 */
export function Subagents({ agents }: Pick<SubagentsItem, 'agents'>) {
  return (
    <div className="conversation-step">
      <div className="conversation-step-row"><Icon name="bot" size={16} /><span className="xm-nowrap">{agents.length} 个子智能体</span></div>
      <div className="conversation-step-details">
        {agents.map(({ id, task, status }) => (
          <div key={id} className={classNames('conversation-step-file subagent', status === 'awaiting-approval' && 'waiting')}>
            {status === 'running' ? <Icon name="loader-circle" size={15} className="conversation-spin" /> : <Icon name={subagentIcons[status]} size={15} />}
            <span title={task}>{task}</span><small>{subagentStates[status]}</small>
          </div>
        ))}
      </div>
    </div>
  )
}
