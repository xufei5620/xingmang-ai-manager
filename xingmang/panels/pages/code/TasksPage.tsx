import { useRef, useState, useSyncExternalStore, type FormEvent } from 'react'
import { PageHeader } from '../../app/PageHeader'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ScrollArea } from '../../ui/ScrollArea'
import { findTool } from './code-view'
import { CodeLayout, type CodeFrameProps } from './CodeColumn'
import { createTaskDraft, type TaskDraft } from './task-draft'
import { ToolMark } from './ToolMark'
import { FolderPicker } from './ToolsPage'
import type { CodeTask, CodeTool, CodeToolId } from './types'

export interface TasksPageProps extends CodeFrameProps {
  tasks: ReadonlyArray<CodeTask>
  assigning?: ReadonlySet<string>
  projectId?: string
  onProjectChange(projectId: string): void
  onAddFolder(): void
  addingTask?: boolean
  /** 写了没添加的字放在哪儿。不给就只在这一页里留着。 */
  draft?: TaskDraft
  /** 存好了回 true。没存成的，写好的字留在输入框里。 */
  onAddTask(title: string): Promise<boolean>
  onDoneChange(taskId: string, done: boolean): void
  /** 只是打开一段新对话、把任务写进输入框，发不发由客户定。 */
  onAssign(taskId: string, toolId: CodeToolId): void
  onOpenTask(taskId: string): void
}

const groups = [{ state: 'running', title: '进行中' }, { state: 'todo', title: '待处理' }, { state: 'done', title: '已完成' }] as const

function AssignButton({ task, tools, onAssign }: { task: CodeTask; tools: ReadonlyArray<CodeTool>; onAssign(toolId: CodeToolId): void }) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  return (
    <>
      <button ref={anchor} type="button" className="xm-button code-assign" aria-label={`指派：${task.title}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>指派<Icon name="chevron-down" size={15} /></button>
      {open && (
        <Popover compact anchor={anchor} width={240} label="指派" onClose={() => setOpen(false)}>
          <PopoverCard>
            {tools.map(({ id, fullName, logo, installed, unavailable }) => <button key={id} type="button" role="menuitem" className="xm-menu-row" disabled={!installed || unavailable} onClick={() => { setOpen(false); onAssign(id) }}><ToolMark logo={logo} size={26} /><span className="xm-spacer xm-nowrap">{fullName}</span>{(!installed || unavailable) && <span className="xm-menu-hint">{installed ? '暂不可用' : '未安装'}</span>}</button>)}
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}

/** 记下来，交给一个 AI 做，做完划掉。 */
export function TasksPage(props: TasksPageProps) {
  const { tasks, tools } = props
  const [ownDraft] = useState(createTaskDraft)
  const draft = props.draft ?? ownDraft
  const text = useSyncExternalStore(draft.subscribe, draft.read, draft.read)
  const input = useRef<HTMLInputElement>(null)
  const saving = useRef(false)

  async function add(event: FormEvent) {
    event.preventDefault()
    if (props.addingTask || saving.current) return
    const title = text.trim()
    // 还没选文件夹时先选，写好的字留着。
    if (title && props.projectId === undefined) return props.onAddFolder()
    input.current?.focus()
    if (title === '') return
    saving.current = true
    try {
      const saved = await props.onAddTask(title)
      // 等的时候又接着改了的，留着。
      if (saved && draft.read() === text) draft.write('')
    } finally {
      saving.current = false
    }
  }

  return (
    <CodeLayout {...props} section="tasks" projectId={undefined}>
      <PageHeader title="任务清单" />
      <div className="code-page"><ScrollArea><div className="code-running">
        <form className="code-task-form" onSubmit={(event) => void add(event)}>
          <Icon name="plus" size={19} />
          <input ref={input} value={text} maxLength={200} placeholder="输入任务" aria-label="输入任务" onChange={(event) => draft.write(event.target.value)} />
          <FolderPicker projects={props.projects} projectId={props.projectId} iconSize={16} onChange={props.onProjectChange} onAddFolder={props.onAddFolder} />
          <Button type="submit" disabled={props.addingTask} aria-busy={props.addingTask || undefined}>{props.addingTask ? '添加中' : '添加'}</Button>
        </form>
        {groups.map(({ state, title }) => {
          const members = tasks.filter((task) => task.state === state)
          if (members.length === 0) return null
          return (
            <section key={state}>
              <h2>{title}</h2>
              <div className="code-list">
                {members.map((task) => {
                  const tool = task.toolId && findTool(tools, task.toolId)
                  const done = state === 'done'
                  return (
                    <div key={task.id} className={classNames('code-task', state)}>
                      <button type="button" role="checkbox" aria-checked={done} aria-label={task.title} title={done ? '标为未完成' : '标为已完成'} onClick={() => props.onDoneChange(task.id, !done)}>{done && <Icon name="check" size={14} />}</button>
                      <span className="text"><b>{task.title}</b><small><Icon name={task.projectIcon} size={14} />{task.projectName}{task.source && <span><Icon name="circle-dot" size={14} />{task.source}</span>}</small></span>
                      {state === 'running' && tool && <span className="tool"><ToolMark logo={tool.logo} size={26} />{tool.name}</span>}
                      {task.assigningTo && <span className="tool">{task.assigningTo}</span>}
                      {done && <time>{task.timeLabel}</time>}
                      {state === 'running' && <Button className="code-assign" onClick={() => props.onOpenTask(task.id)}>查看</Button>}
                      {state === 'todo' && (task.assigningTo || props.assigning?.has(task.id)
                        ? <Button className="code-assign" disabled aria-busy="true" aria-label={task.assigningTo ? `正在指派给 ${task.assigningTo}：${task.title}` : `指派中：${task.title}`}>指派中</Button>
                        : <AssignButton task={task} tools={tools} onAssign={(toolId) => props.onAssign(task.id, toolId)} />)}
                    </div>
                  )
                })}
              </div>
            </section>
          )
        })}
      </div></ScrollArea></div>
    </CodeLayout>
  )
}
