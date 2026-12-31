import type { CSSProperties, PointerEvent, ReactNode } from 'react'
import { classNames } from '../../ui/class-names'
import { IconButton } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { ProviderLogo } from '../../ui/ProviderLogo'
import { ConversationMark } from './CodeColumn'
import { findTool, isActiveConversation } from './code-view'
import { ViewSwitch } from './NewWindowMenu'
import { ToolMark } from './ToolMark'
import type { CodeCapabilities, CodeConversation, CodeTool, CodeWindowView } from './types'

const taskStates = { approval: '待确认', answer: '待回答', running: '进行中', failed: '已中断', done: '已完成', idle: '未开始' } as const

export interface CodeWindowProps {
  conversation: CodeConversation
  tools: ReadonlyArray<CodeTool>
  capabilities: CodeCapabilities
  parent?: CodeConversation
  /** 派出去的几件。左栏收起来时在标题下面排一行。 */
  tasks: ReadonlyArray<CodeConversation>
  view: CodeWindowView
  style: CSSProperties
  focused: boolean
  dropTarget: boolean
  movable: boolean
  /** 还有别的窗口时才能最大化。 */
  maximizable: boolean
  maximized: boolean
  children: ReactNode
  onFocus(): void
  onDragStart(event: PointerEvent<HTMLElement>): void
  onViewChange(view: CodeWindowView): void
  onHandOff?(): void
  /** 三格时，右边两个小的能换到左边那个大的。 */
  onMakeMain?(): void
  onToggleMaximized(): void
  onClose(): void
  onOpenConversation(id: string): void
}

function TaskStrip({ tasks, tools, wide, onOpen }: { tasks: ReadonlyArray<CodeConversation>; tools: ReadonlyArray<CodeTool>; wide: boolean; onOpen(id: string): void }) {
  const columns = wide ? Math.max(4, Math.min(6, tasks.length)) : 3
  return (
    <div className="code-tasks-strip" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
      {tasks.map(({ id, toolId, title, state }) => {
        const { name, logo } = findTool(tools, toolId)
        return (
          <button key={id} type="button" className={state} title={`${name}：${title}，${taskStates[state]}`} onClick={() => onOpen(id)}>
            <ToolMark logo={logo} size={22} ratio={.6} /><span>{title}</span>
            {(state === 'approval' || state === 'answer') && <em>{taskStates[state]}</em>}
            {state === 'running' && <Icon name="loader-circle" size={14} className="code-spin" />}
            {state === 'done' && <Icon name="check" size={15} />}
            {state === 'failed' && <Icon name="triangle-alert" size={14} />}
            {state === 'idle' && <i />}
          </button>
        )
      })}
    </div>
  )
}

/** 一个窗口：标题一行，下面是聊天或命令行。右上角的按钮鼠标移上来才出现。 */
export function CodeWindow(props: CodeWindowProps) {
  const { conversation, tools, capabilities, parent, tasks, view, maximized } = props
  const { name, logo } = findTool(tools, conversation.toolId)
  const parentTool = parent && findTool(tools, parent.toolId)
  return (
    <section
      className={classNames('code-window', view === 'terminal' && 'terminal', props.focused && 'focused', props.dropTarget && 'drop-target')}
      style={props.style}
      aria-label={`${name}：${conversation.title}`}
      data-window-id={conversation.id}
      onPointerDownCapture={props.onFocus}
      onFocusCapture={(event) => {
        // 等批准的卡片一出来就自己拿到光标，那不是客户选了这一格。
        if (event.target.tabIndex >= 0) props.onFocus()
      }}
    >
      <header className="code-window-title" title={props.movable ? '拖动可调整位置' : undefined} onPointerDown={props.movable ? props.onDragStart : undefined}>
        <ToolMark logo={logo} size={24} ratio={.6} /><b>{name}</b>
        {parentTool && <span className="code-window-from" title={`${parentTool.name} 分派`}><Icon name="corner-down-right" size={13} /><ProviderLogo name={parentTool.logo} size={14} /></span>}
        <span className="code-window-topic" title={conversation.title}>{conversation.title}</span>
        <ConversationMark conversation={conversation} showRunning={false} />
        <span className="code-window-actions">
          {capabilities.terminal && <ViewSwitch value={view} onChange={props.onViewChange} />}
          {props.onHandOff && <IconButton icon="forward" iconSize={17} label="转交其他 AI" onClick={props.onHandOff} />}
          {props.onMakeMain && <IconButton icon="arrow-left-right" iconSize={15} label="切换为主窗口" onClick={props.onMakeMain} />}
          {props.maximizable && <IconButton icon={maximized ? 'minimize-2' : 'maximize-2'} iconSize={15} label={maximized ? '还原' : '最大化'} onClick={props.onToggleMaximized} />}
          <IconButton icon="x" iconSize={16} label={isActiveConversation(conversation) ? '关闭窗口，仅收起，不停止任务' : '关闭窗口'} onClick={props.onClose} />
        </span>
      </header>
      {tasks.length > 0 && <TaskStrip tasks={tasks} tools={tools} wide={Number(props.style.width) > 800} onOpen={props.onOpenConversation} />}
      <div className="code-window-body">{props.children}</div>
    </section>
  )
}
