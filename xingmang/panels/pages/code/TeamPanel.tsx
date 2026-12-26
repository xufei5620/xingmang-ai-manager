import { Switch } from '../../ui/controls'
import { classNames } from '../../ui/class-names'
import { Icon, type IconName } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import { findTool } from './code-view'
import { ToolMark } from './ToolMark'
import type { CodeTool, CodeToolId, TeamMessage } from './types'

export interface TeamPanelProps {
  tools: ReadonlyArray<CodeTool>
  messages: ReadonlyArray<TeamMessage>
  confirmBeforeSending: boolean
  onConfirmBeforeSendingChange(enabled: boolean): void
}

type StateTone = 'faint' | 'running' | 'waiting' | 'done' | 'failed'

const states: Readonly<Record<TeamMessage['state'], { label: string; icon: IconName; tone: StateTone }>> = {
  waiting: { label: '待接收', icon: 'clock-3', tone: 'faint' },
  running: { label: '进行中', icon: 'loader-circle', tone: 'running' },
  asking: { label: '待回答', icon: 'message-circle-question-mark', tone: 'waiting' },
  done: { label: '已完成', icon: 'circle-check', tone: 'done' },
  failed: { label: '发送失败', icon: 'triangle-alert', tone: 'failed' },
}

function Party({ tools, id }: { tools: ReadonlyArray<CodeTool>; id: CodeToolId }) {
  const { logo, name } = findTool(tools, id)
  return <><ToolMark logo={logo} size={24} ratio={.6} /><b>{name}</b></>
}

/** 这个项目里几个 AI 互相交代了什么、交回了什么，最新的在上面。 */
export function TeamPanel({ tools, messages, confirmBeforeSending, onConfirmBeforeSendingChange }: TeamPanelProps) {
  return (
    <div className="code-team">
      <div className="code-team-list">
        <ScrollArea>
          {[...messages].reverse().map(({ id, fromToolId, toToolId, text, timeLabel, state, questions = [], result }) => {
            const { label, icon, tone } = states[state]
            return (
              <article key={id}>
                <header><Party tools={tools} id={fromToolId} /><Icon name="arrow-right" size={15} /><Party tools={tools} id={toToolId} /><time>{timeLabel}</time></header>
                <p>{text}</p>
                {questions.map((question, index) => <blockquote key={index}><b>{findTool(tools, question.toolId).name}</b>{question.text}</blockquote>)}
                {result ? <blockquote className="result"><b>{findTool(tools, toToolId).name}</b>{result}</blockquote> : <span className={classNames('code-state', tone)}><Icon name={icon} size={16} />{label}</span>}
              </article>
            )
          })}
        </ScrollArea>
      </div>
      <div className="code-team-setting"><span>发送前需要确认</span><Switch checked={confirmBeforeSending} label="发送前需要确认" onChange={onConfirmBeforeSendingChange} /></div>
    </div>
  )
}
