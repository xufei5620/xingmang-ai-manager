import { useEffect, useId, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { BackButton, type BackTarget } from '../../ui/BackButton'
import { Button, IconButton, MenuRow } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ProviderLogo } from '../../ui/ProviderLogo'
import { ScrollArea } from '../../ui/ScrollArea'
import { useLoadMore } from '../history/use-load-more'
import { ConversationRow } from './ConversationRow'
import { ProjectSection } from './ProjectSection'
import { describeTime, findConversation, followOpenProjects, groupByTime, readOtherTools, type OpenedProjects } from './tool-column-view'
import { TrailingMark } from './TrailingMark'
import type { ColumnTool, ConversationOrder, ToolColumnActions, ToolConversation, ToolConversations, ToolProject } from './types'
import { useHoverCard } from './use-hover-card'
import './tool-column.css'

export interface ToolColumnProps {
  tool: ColumnTool
  /** 装好了的那几个，换工具的菜单里列它们。 */
  tools: ReadonlyArray<ColumnTool>
  back: BackTarget
  list: ToolConversations
  order: ConversationOrder
  /** 正看着的那条。正在新建时不给。 */
  activeId?: string
  /** 正在新建，还没有对话。 */
  starting?: boolean
  /** 要在哪个文件夹里新建。 */
  startingIn?: string
  /** 搜到的，还在找时给 `searching`。 */
  found?: 'searching' | ReadonlyArray<ToolConversation>
  /** 正在给哪个项目换文件夹。一次只换一个，这时候菜单里那一行点不动。 */
  choosingFolder?: boolean
  actions: ToolColumnActions
  /** 收起按钮在 `ToolLayout` 里接。 */
  collapseRef?: RefObject<HTMLButtonElement | null>
  onCollapse(): void
  /** 只有截图比对时才给，平时用电脑的时间。 */
  now?(): Date
}

function ToolSwitcher({ tool, tools, actions }: Pick<ToolColumnProps, 'tool' | 'tools' | 'actions'>) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const others = open ? undefined : readOtherTools(tools, tool.id)
  const othersId = useId()
  function choose(action: () => void) {
    setOpen(false)
    action()
  }
  return (
    <>
      <button ref={anchor} type="button" className="tool-switcher" title="切换 AI 工具" aria-label={tool.name} aria-describedby={others && othersId} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="tool-tile"><ProviderLogo name={tool.logo} size={18} onLight /></span><b>{tool.name}</b><Icon name="chevron-down" size={15} />
        {others && <span id={othersId} className="tool-switcher-others"><TrailingMark marks={others.marks} toolName={tool.name} label={others.label} /></span>}
      </button>
      {open && (
        <Popover compact anchor={anchor} width={228} label="切换 AI 工具" onClose={() => setOpen(false)}>
          <PopoverCard>
            {tools.map(({ id, name, logo, status, unread }) => (
              <button key={id} type="button" role="menuitemradio" aria-checked={id === tool.id} className="xm-menu-row tool-switcher-row" onClick={() => choose(() => { if (id !== tool.id) actions.onSwitchTool(id) })}>
                <ProviderLogo name={logo} size={18} /><span className="xm-nowrap">{name}</span><span className="xm-spacer" />{id === tool.id ? <Icon name="check" size={16} className="xm-menu-check" /> : <TrailingMark marks={{ status, unread }} toolName={name} />}
              </button>
            ))}
            <div className="xm-menu-rule" />
            <MenuRow icon="history" label="全部历史对话" onSelect={() => choose(actions.onShowAll)} />
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}

const orderLabels: Readonly<Record<ConversationOrder, string>> = { project: '按项目', time: '按时间' }

function OrderMenu({ order, onOrderChange, onFoldAll }: { order: ConversationOrder; onOrderChange(order: ConversationOrder): void; onFoldAll?(): void }) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  function choose(action: () => void) {
    setOpen(false)
    action()
  }
  return (
    <>
      <IconButton ref={anchor} icon="sliders-horizontal" iconSize={15} label="排列方式" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} />
      {open && (
        <Popover compact anchor={anchor} width={176} label="排列方式" onClose={() => setOpen(false)}>
          <PopoverCard>
            {(['project', 'time'] as const).map((each) => (
              <button key={each} type="button" role="menuitemradio" aria-checked={each === order} className="xm-menu-row" onClick={() => choose(() => onOrderChange(each))}>
                <Icon name={each === 'project' ? 'folder' : 'clock-3'} size={18} /><span className="xm-spacer">{orderLabels[each]}</span>{each === order && <Icon name="check" size={16} className="xm-menu-check" />}
              </button>
            ))}
            {onFoldAll && <><div className="xm-menu-rule" /><MenuRow icon="chevrons-down-up" label="全部收起" onSelect={() => choose(onFoldAll)} /></>}
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}

interface SearchRowProps {
  /** 没在找时是 null。 */
  text: string | null
  firstId?: string
  onChange(text: string | null): void
  onOpen(id: string): void
}

/** 点一下就地变成输入框，只在这个工具里找。 */
function SearchRow({ text, firstId, onChange, onOpen }: SearchRowProps) {
  const inputId = useId()
  const opener = useRef<HTMLButtonElement>(null)
  const wasSearching = useRef(false)
  useEffect(() => {
    if (wasSearching.current && text === null && document.activeElement === document.body) opener.current?.focus()
    wasSearching.current = text !== null
  }, [text])
  if (text === null) return <button ref={opener} type="button" className="xm-nav-item" onClick={() => onChange('')}><Icon name="search" /><span className="xm-column-label">搜索对话</span></button>

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      // 只是不找了，不能接着又把整页退回去。
      event.stopPropagation()
      onChange(null)
    }
    if (event.key === 'Enter' && firstId !== undefined) onOpen(firstId)
  }
  return (
    <label className="tool-search" htmlFor={inputId}>
      <Icon name="search" size={17} />
      <input id={inputId} autoFocus type="text" autoComplete="off" placeholder="搜索对话" aria-label="搜索对话" value={text} onChange={(event) => onChange(event.target.value)} onKeyDown={onKeyDown} />
      <IconButton icon="x" iconSize={15} label="取消搜索" onClick={() => onChange(null)} />
    </label>
  )
}

function CardForConversation({ conversation, toolName, now }: { conversation: ToolConversation; toolName: string; now: Date }) {
  return (
    <>
      <b>{conversation.title}</b>
      <span>{describeTime(conversation.updatedAt, now)}</span>
      {conversation.projectName !== undefined && <span><Icon name="folder" size={14} />{conversation.projectName}</span>}
      {conversation.openInNativeApp && <em><Icon name="app-window" size={14} />正在 {toolName} 中打开</em>}
    </>
  )
}

function CardForProject({ project: { name, parentName, path, loose, missing, total } }: { project: ToolProject }) {
  return (
    <>
      <b>{name}</b>
      {(loose || path !== undefined) && <span>{loose ? '没有指定文件夹的对话' : path}</span>}
      {path === undefined && parentName !== undefined && <span><Icon name="folder" size={14} />位于“{parentName}”</span>}
      {missing && <em className="gone"><Icon name="triangle-alert" size={14} />文件夹不可用，可能已改名、移走或删除</em>}
      <span>{total} 条对话</span>
    </>
  )
}

function ReadProblem({ title, reason, onReload }: { title: string; reason?: string; onReload(): void }) {
  return <div className="tool-empty" role="alert"><div>{title}{reason && <small>{reason}</small>}</div><Button small onClick={onReload}>重新读取</Button></div>
}

const skeletonRows = [128, 156, 104, 140, 92]

export function ToolColumn(props: ToolColumnProps) {
  const { tool, list, order, activeId, startingIn, found, choosingFolder, actions, now = () => new Date() } = props
  const [searchText, setSearchText] = useState<string | null>(null)
  const [opened, setOpened] = useState<{ toolId: string; projects?: OpenedProjects }>({ toolId: tool.id })
  // 换了工具，展开过的、正在找的都跟着换掉。
  const mine = opened.toolId === tool.id ? opened.projects : undefined
  const projects = followOpenProjects(mine, list, activeId, startingIn)
  if (opened.toolId !== tool.id || projects !== opened.projects) setOpened({ toolId: tool.id, projects })
  if (opened.toolId !== tool.id && searchText !== null) setSearchText(null)
  const end = useRef<HTMLDivElement>(null)
  const current = now()
  // 名单没读到就没有可搜的，照样说没读到、给重新读取。
  const searching = searchText !== null && searchText.trim() !== '' && list.status !== 'failed'
  const results = found === undefined || found === 'searching' ? [] : found
  const hasMoreRecent = list.status === 'ready' && order === 'time' && !searching && Boolean(list.hasMoreRecent)
  useLoadMore(end, hasMoreRecent, actions.onLoadMoreRecent)

  function changeSearch(text: string | null) {
    setSearchText(text)
    actions.onSearch(text ?? '')
  }
  function toggle(id: string) {
    if (projects) setOpened({ toolId: tool.id, projects: { ...projects, ids: projects.ids.includes(id) ? projects.ids.filter((other) => other !== id) : [...projects.ids, id] } })
  }
  const { card, handlers } = useHoverCard((key) => {
    const projectId = key.startsWith('project:') ? key.slice('project:'.length) : undefined
    if (projectId !== undefined) {
      const project = list.status === 'ready' ? list.projects.find(({ id }) => id === projectId) : undefined
      return project && <CardForProject project={project} />
    }
    const conversation = findConversation(list, results, key)
    return conversation && <CardForConversation conversation={conversation} toolName={tool.name} now={current} />
  })
  const drawFlat = (conversation: ToolConversation, pinned = false) => <ConversationRow key={conversation.id} flush conversation={conversation} tool={tool} pinned={pinned} active={conversation.id === activeId} actions={actions} />
  const pinnedIds = new Set(list.status === 'ready' ? list.pinned.map(({ id }) => id) : [])

  function drawList() {
    if (searching) {
      if (found === undefined || found === 'searching') return <div className="tool-reading" role="status"><Icon name="loader-circle" size={14} />正在搜索</div>
      return results.length > 0 ? results.map((conversation) => drawFlat(conversation, pinnedIds.has(conversation.id))) : <p className="tool-empty">未找到相关对话</p>
    }
    if (list.status === 'loading') return <div className="tool-skeleton" role="status" aria-label="正在读取对话">{skeletonRows.map((width) => <i key={width} style={{ width }} />)}</div>
    if (list.status === 'failed') return <ReadProblem title="对话读取失败" reason={list.problem} onReload={actions.onReload} />
    if (list.pinned.length + list.projects.length + list.recent.length === 0) return <p className="tool-empty">暂无对话</p>
    return (
      <>
        {list.pinned.length > 0 && <div className="tool-pinned">{list.pinned.map((conversation) => drawFlat(conversation, true))}</div>}
        {order === 'project'
          ? list.projects.map((project) => <ProjectSection key={project.id} project={project} tool={tool} open={projects?.ids.includes(project.id) ?? false} activeId={activeId} choosingFolder={choosingFolder} onToggle={() => toggle(project.id)} actions={actions} />)
          : groupByTime(list.recent.filter(({ id }) => !pinnedIds.has(id)), current).map(({ label, conversations }) => <section key={label} className="tool-day" aria-label={label}><h2>{label}</h2>{conversations.map((conversation) => drawFlat(conversation))}</section>)}
        {hasMoreRecent && <div ref={end} className="tool-reading" role="status"><Icon name="loader-circle" size={14} />正在读取</div>}
      </>
    )
  }

  return (
    <aside className="xm-column tool-column" aria-label={tool.name}>
      <div className="tool-column-top"><BackButton {...props.back} /><IconButton ref={props.collapseRef} icon="panel-left-close" label="收起侧栏" onClick={props.onCollapse} /></div>
      <ToolSwitcher tool={tool} tools={props.tools} actions={actions} />
      <button type="button" className="xm-nav-item" aria-current={props.starting ? 'page' : undefined} onClick={actions.onStart}><Icon name="square-pen" /><span className="xm-column-label">新建对话</span></button>
      <SearchRow text={searchText} firstId={results[0]?.id} onChange={changeSearch} onOpen={actions.onOpen} />
      <div className="tool-column-heading">
        <span>{searching ? '搜索结果' : '对话'}</span>
        {!searching && list.status === 'ready' && <OrderMenu order={order} onOrderChange={actions.onOrderChange} onFoldAll={order === 'project' && projects && projects.ids.length > 0 ? () => setOpened({ toolId: tool.id, projects: { ...projects, ids: [] } }) : undefined} />}
      </div>
      <div className="tool-column-list" {...handlers}><ScrollArea>{list.status === 'ready' && list.problem !== undefined && <ReadProblem title="对话未能更新" reason={list.problem} onReload={actions.onReload} />}{drawList()}</ScrollArea></div>
      {actions.onOpenNativeApp && <button type="button" className="xm-nav-item tool-column-native" onClick={actions.onOpenNativeApp}><Icon name="external-link" /><span className="xm-column-label">打开原版 {tool.name}</span></button>}
      {card}
    </aside>
  )
}
