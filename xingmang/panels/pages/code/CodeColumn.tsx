import { useRef, useState, type ReactNode } from 'react'
import { AppLayout, ColumnEntry, ColumnFolder, ColumnSection } from '../../app/AppLayout'
import type { BackTarget } from '../../ui/BackButton'
import { classNames } from '../../ui/class-names'
import { IconButton, MenuRow } from '../../ui/controls'
import type { IconName } from '../../ui/Icon'
import { mostUrgent, PendingTag, StatusMark } from '../../ui/marks'
import { Popover, PopoverCard } from '../../ui/Popover'
import { buildConversationTree, describeProjectActivity, findTool, markOf } from './code-view'
import { NewWindowButton, type NewWindowActions } from './NewWindowMenu'
import { ToolMark } from './ToolMark'
import type { CodeCapabilities, CodeConversation, CodeProject, CodeSectionId, CodeTool } from './types'
import './code.css'

export interface CodeFrameProps extends NewWindowActions {
  back: BackTarget
  capabilities: CodeCapabilities
  tools: ReadonlyArray<CodeTool>
  projects: ReadonlyArray<CodeProject>
  onOpenSection(section: CodeSectionId): void
  onOpenProject(projectId: string): void
  onOpenConversation(projectId: string, conversationId: string): void
  onOpenProjectFolder?(projectId: string): void
  /** 只是不再列出来，文件和对话都不动。 */
  onRemoveProject?(projectId: string): void
}

interface CodeLayoutProps extends CodeFrameProps {
  /** 停在哪个功能页。看项目时不给。 */
  section?: CodeSectionId
  projectId?: string
  /** 摆在屏幕上的几段对话，选中的那段另外标出来。 */
  visibleConversationIds?: ReadonlyArray<string>
  focusedConversationId?: string
  /** 只有看项目时能把左栏收起来。 */
  collapsed?: boolean
  onCollapse?(): void
  children: ReactNode
}

const sections: ReadonlyArray<{ id: CodeSectionId; label: string; icon: IconName; needs?: 'mergeRequests' | 'remote' }> = [
  { id: 'tools', label: '编程工具', icon: 'terminal' },
  { id: 'running', label: '正在运行', icon: 'activity' },
  { id: 'tasks', label: '任务清单', icon: 'clipboard-list' },
  { id: 'merge-requests', label: '合并请求', icon: 'git-pull-request', needs: 'mergeRequests' },
  { id: 'remote', label: '远程电脑', icon: 'monitor', needs: 'remote' },
]

export function ConversationMark({ conversation: { state }, showRunning = true }: { conversation: CodeConversation; showRunning?: boolean }) {
  if (state === 'approval') return <PendingTag>待确认</PendingTag>
  if (state === 'answer') return <PendingTag>待回答</PendingTag>
  if (state === 'failed') return <StatusMark status="failed" />
  return state === 'running' && showRunning ? <StatusMark status="running" /> : null
}

function ProjectMenu({ project, onOpenFolder, onRemove }: { project: CodeProject; onOpenFolder?(): void; onRemove?(): void }) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const activity = describeProjectActivity(project)
  if (!onOpenFolder && !onRemove) return null

  function choose(action: () => void) {
    setOpen(false)
    action()
  }

  return (
    <>
      <IconButton ref={anchor} className="code-project-more" icon="ellipsis" iconSize={15} label="更多" aria-label={`${project.name}，更多`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} />
      {open && (
        <Popover compact anchor={anchor} width={230} label="更多" onClose={() => setOpen(false)}>
          <PopoverCard>
            {onOpenFolder && <MenuRow icon="folder-open" label="打开文件夹" onSelect={() => choose(onOpenFolder)} />}
            {onRemove && <MenuRow icon="circle-minus" label="从列表移除" hint={activity} disabled={activity !== undefined} onSelect={() => choose(onRemove)} />}
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}

/** 智能编程的外框：左边是几个功能页和按项目分组的对话，右边是内容。 */
export function CodeLayout(props: CodeLayoutProps) {
  const { projects, projectId, tools, capabilities, visibleConversationIds = [], focusedConversationId, collapsed = false, onOpenProjectFolder, onRemoveProject } = props
  const [openProjects, setOpenProjects] = useState<Readonly<Record<string, boolean>>>({})
  const [openGroups, setOpenGroups] = useState<{ recent?: boolean; older?: boolean }>({})
  const isProjectOpen = (id: string) => openProjects[id] ?? id === projectId

  function group(key: 'recent' | 'older', title: string) {
    const members = projects.filter(({ older }) => Boolean(older) === (key === 'older'))
    if (members.length === 0) return null
    const open = openGroups[key] ?? (key === 'recent' || members.some(({ id }) => id === projectId))
    return (
      <ColumnSection
        title={title}
        open={open}
        status={mostUrgent(members.flatMap(({ conversations }) => conversations.map(markOf)))}
        onToggle={() => setOpenGroups({ ...openGroups, [key]: !open })}
        onCollapseAll={members.some(({ id }) => isProjectOpen(id)) ? () => setOpenProjects({ ...openProjects, ...Object.fromEntries(members.map(({ id }) => [id, false])) }) : undefined}
      >
        {members.map((project) => folder(project))}
      </ColumnSection>
    )
  }

  function folder(project: CodeProject) {
    const { id, name, icon, background, conversations } = project
    const current = id === projectId
    const open = isProjectOpen(id)
    return (
      <ColumnFolder
        key={id}
        name={name}
        icon={icon}
        background={background}
        open={open}
        selected={current && !open}
        status={mostUrgent(conversations.map(markOf))}
        onToggle={() => setOpenProjects({ ...openProjects, [id]: !open })}
        onOpen={current ? undefined : () => props.onOpenProject(id)}
        action={(
          <>
            <ProjectMenu project={project} onOpenFolder={onOpenProjectFolder && (() => onOpenProjectFolder(id))} onRemove={onRemoveProject && (() => onRemoveProject(id))} />
            <NewWindowButton compact projectId={id} tools={tools} capabilities={capabilities} onNewWindow={props.onNewWindow} onMoreTools={props.onMoreTools} defaultView={props.defaultView} />
          </>
        )}
      >
        <div className="code-records">
          {buildConversationTree(conversations).map(({ conversation, depth }) => {
            const { name: toolName, logo } = findTool(tools, conversation.toolId)
            const visible = current && visibleConversationIds.includes(conversation.id)
            const focused = visible && conversation.id === focusedConversationId
            return (
              <button key={conversation.id} type="button" className={classNames('code-record', depth > 0 && 'nested', focused ? 'focused' : visible && 'visible')} aria-current={focused || undefined} title={`${toolName}：${conversation.title}`} onClick={() => props.onOpenConversation(id, conversation.id)}>
                <ToolMark logo={logo} size={20} ratio={.6} /><span className="xm-column-label">{conversation.title}</span><ConversationMark conversation={conversation} />
              </button>
            )
          })}
        </div>
      </ColumnFolder>
    )
  }

  return (
    <div className="code-app" data-collapsed={collapsed}>
      <AppLayout
        appId="coding"
        back={props.back}
        action={props.onCollapse && <IconButton icon="panel-left-close" label="收起侧栏" className="code-collapse" onClick={props.onCollapse} />}
        column={(
          <>
            {sections.map(({ id, label, icon, needs }) => (!needs || capabilities[needs]) && <ColumnEntry key={id} icon={icon} label={label} selected={id === props.section} onOpen={() => props.onOpenSection(id)} />)}
            {group('recent', '我的项目')}
            {group('older', '更早')}
          </>
        )}
      >
        {props.children}
      </AppLayout>
    </div>
  )
}
