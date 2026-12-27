import { classNames } from '../../ui/class-names'
import { ToolMark } from './ToolMark'
import type { CodeTool } from './types'

/** 对话里的一张小卡片：别的 AI 分派来的任务，或交回来的结果。 */
export function HandoffCard({ tool, kind, text }: { tool: CodeTool; kind: 'assigned' | 'returned'; text: string }) {
  return (
    <div className={classNames('code-handoff', kind)}>
      <ToolMark logo={tool.logo} size={26} ratio={.6} />
      <div><b>{tool.name} {kind === 'assigned' ? '分派的任务' : '返回的结果'}</b>{text}</div>
    </div>
  )
}
