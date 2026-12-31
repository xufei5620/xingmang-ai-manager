import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import { BackButton } from '../../ui/BackButton'
import { classNames } from '../../ui/class-names'
import { IconButton } from '../../ui/controls'
import { isRepeatedClick } from '../../ui/deliberate-click'
import { Icon, type IconName } from '../../ui/Icon'
import { childrenOf, findTool, isActiveConversation } from './code-view'
import { CodeLayout, ConversationMark, type CodeFrameProps } from './CodeColumn'
import { CodeWindow } from './CodeWindow'
import { NewWindowButton } from './NewWindowMenu'
import { ToolMark } from './ToolMark'
import type { CodeConversation, CodePanelId, CodeProject, RenderCodeWindow } from './types'
import { clampPanelWidth, countVisibleSlots, layoutWindows } from './window-layout'
import { closeWindow, openWindow, setWindowView, swapWindows, toggleMaximized, togglePanel, type CodeWorkspaceState } from './workspace-state'

export interface WorkspacePageProps extends CodeFrameProps {
  project: CodeProject
  workspace: CodeWorkspaceState
  columnCollapsed: boolean
  activityLabel?: string
  onStop?(id: string): Promise<void>
  /** 右边能打开的几块，没有内容的不放进来。 */
  panels: ReadonlyArray<CodePanelId>
  renderWindow: RenderCodeWindow
  renderPanel(panel: CodePanelId): ReactNode
  onWorkspaceChange(workspace: CodeWorkspaceState): void
  onColumnCollapsedChange(collapsed: boolean): void
  onOpenFolder(): void
  onHandOff?(conversation: CodeConversation): void
}

const panelInfo: Readonly<Record<CodePanelId, { label: string; icon: IconName }>> = {
  web: { label: '网页', icon: 'globe' },
  changes: { label: '改动', icon: 'git-branch' },
  files: { label: '文件', icon: 'folder' },
  teamwork: { label: '协作', icon: 'arrow-left-right' },
}

/** 界面稿那么大的一块，量到真实大小以前先用它。 */
const usualArea = { width: 1136, height: 806 }
const dragDistance = 6
const keyboardStep = 24

function useAreaSize() {
  const area = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState<typeof usualArea>()
  useLayoutEffect(() => {
    const element = area.current
    if (!element) return undefined
    function measure() {
      if (!element) return
      const { clientWidth: width, clientHeight: height } = element
      setSize((before) => before?.width === width && before.height === height ? before : { width, height })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  return { area, size: size ?? usualArea, measured: size !== undefined }
}

function widthAfterExpansion(area: HTMLElement, columnCollapsed: boolean): number {
  const column = !columnCollapsed && area.closest('.code-app')?.querySelector('.xm-column')
  if (!column) return area.clientWidth
  // 展开时侧栏的负边距还会回到 0。把暂时多出来的宽度扣掉再取整，免得在并排的临界点差一像素。
  const margin = Number.parseFloat(getComputedStyle(column).marginLeft)
  return Math.round(Number.parseFloat(getComputedStyle(area).width) + margin)
}

function BackgroundConversation({ conversation, onOpen, onStop }: {
  conversation: CodeConversation
  onOpen(id: string): void
  onStop(id: string): Promise<void>
}) {
  const [stopping, setStopping] = useState(false)
  const { id, state, title } = conversation
  const status = state === 'approval' ? '待确认' : state === 'answer' ? '待回答' : '还在后台继续'
  return (
    <div role="group" aria-label={title}>
      <button type="button" className="code-ellipsis" title={title} onClick={() => onOpen(id)}>{title}</button>
      <span role="status">{status}</span>
      <button type="button" disabled={stopping} onClick={(event) => {
        if (stopping || isRepeatedClick(event)) return
        setStopping(true)
        void onStop(id).finally(() => setStopping(false))
      }}>{stopping ? '正在停止' : '停止'}</button>
    </div>
  )
}

export function WorkspacePage(props: WorkspacePageProps) {
  const { project, workspace, columnCollapsed, panels, tools, capabilities, onWorkspaceChange } = props
  const { area, size, measured } = useAreaSize()
  const [resizing, setResizing] = useState(false)
  const [dropTargetId, setDropTargetId] = useState<string>()
  const latest = useRef(workspace)
  useLayoutEffect(() => {
    latest.current = workspace
  })

  const byId = new Map(project.conversations.map((conversation) => [conversation.id, conversation]))
  // 布局放不下而折叠的格子仍在 windowIds 里。只提醒已经从布局里收起的，答完就随状态消失。
  const { onStop, activityLabel } = props
  const background = project.conversations.filter((item) => isActiveConversation(item) && !workspace.windowIds.includes(item.id))
  const panel = workspace.panel && panels.includes(workspace.panel) ? workspace.panel : undefined
  const layoutInput = {
    ...size,
    windowIds: workspace.windowIds.filter((id) => byId.has(id)),
    maximizedId: workspace.maximizedId,
    panel: panel && { full: Boolean(workspace.panelFull), width: workspace.panelWidth },
  }
  const layout = layoutWindows(layoutInput)
  const { visibleIds, foldedIds, boxes } = layout
  const focusedId = visibleIds.includes(workspace.focusedId ?? '') ? workspace.focusedId : visibleIds[0]
  const total = visibleIds.length + foldedIds.length

  function open(id: string) {
    onWorkspaceChange(openWindow(workspace, id, { slots: countVisibleSlots(layout.windowArea.width, size.height), conversations: project.conversations }))
  }

  // 只在主动打开对话时让出位置。宽窗仍并排，之后客户自己打开的面板也不收。
  useLayoutEffect(() => {
    if (!measured || !workspace.revealFocused || !area.current) return
    const width = widthAfterExpansion(area.current, columnCollapsed)
    const { panelCovers } = width === size.width ? layout : layoutWindows({ ...layoutInput, width })
    onWorkspaceChange({ ...workspace, revealFocused: false, panel: panelCovers ? undefined : workspace.panel })
  })

  // 从别的页面点开的、窗口变小以后被挤下去的，选中的那一格总要看得见。
  const hiddenFocusId = measured && !layout.panelCovers && foldedIds.includes(workspace.focusedId ?? '') ? workspace.focusedId : undefined
  useEffect(() => {
    const last = visibleIds.at(-1)
    if (hiddenFocusId === undefined || last === undefined) return
    onWorkspaceChange(latest.current.maximizedId === undefined ? swapWindows(latest.current, hiddenFocusId, last) : { ...latest.current, maximizedId: hiddenFocusId })
    // 只在选中的那格被挤下去的那一刻换一次，别的变化不管。
  }, [hiddenFocusId])

  function dragWindow(id: string, event: PointerEvent<HTMLElement>) {
    if (event.button !== 0 || (event.target as HTMLElement).closest('button')) return
    const handle = event.currentTarget
    const { pointerId, clientX, clientY } = event
    let target: string | undefined
    let moving = false
    function move(moved: globalThis.PointerEvent) {
      if (!moving && Math.hypot(moved.clientX - clientX, moved.clientY - clientY) < dragDistance) return
      moving = true
      const under = document.elementFromPoint(moved.clientX, moved.clientY)?.closest<HTMLElement>('[data-window-id]')?.dataset.windowId
      target = under === id ? undefined : under
      setDropTargetId(target)
    }
    function stop() {
      handle.removeEventListener('pointermove', move)
      setDropTargetId(undefined)
    }
    function drop() {
      stop()
      if (target) onWorkspaceChange(swapWindows(latest.current, id, target))
    }
    handle.setPointerCapture(pointerId)
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', drop, { once: true })
    handle.addEventListener('lostpointercapture', () => { stop(); handle.removeEventListener('pointerup', drop) }, { once: true })
  }

  function setPanelWidth(width: number) {
    onWorkspaceChange({ ...latest.current, panelWidth: clampPanelWidth(width, size.width) })
  }

  function dragDivider(event: PointerEvent<HTMLElement>) {
    if (event.button !== 0) return
    event.preventDefault()
    const handle = event.currentTarget
    const startX = event.clientX
    const startWidth = layout.panel?.width ?? 0
    function move(moved: globalThis.PointerEvent) {
      setPanelWidth(startWidth - (moved.clientX - startX))
    }
    handle.setPointerCapture(event.pointerId)
    handle.addEventListener('pointermove', move)
    handle.addEventListener('lostpointercapture', () => {
      handle.removeEventListener('pointermove', move)
      setResizing(false)
    }, { once: true })
    setResizing(true)
  }

  function nudgeDivider(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    setPanelWidth((layout.panel?.width ?? 0) + (event.key === 'ArrowLeft' ? keyboardStep : -keyboardStep))
  }

  function windowFor(id: string) {
    const conversation = byId.get(id)
    if (!conversation) return null
    const view = capabilities.terminal ? workspace.views[id] ?? props.defaultView : 'chat'
    const canMakeMain = visibleIds.length === 3 && id !== visibleIds[0]
    const { onHandOff } = props
    return (
      <CodeWindow
        key={id}
        conversation={conversation}
        tools={tools}
        capabilities={capabilities}
        parent={conversation.parentId === undefined ? undefined : byId.get(conversation.parentId)}
        tasks={columnCollapsed ? childrenOf(project, id) : []}
        view={view}
        style={{ ...boxes[id], '--code-order': visibleIds.indexOf(id) }}
        focused={visibleIds.length > 1 && id === focusedId}
        dropTarget={id === dropTargetId}
        movable={total > 1}
        maximizable={visibleIds.length > 1 || foldedIds.length > 0 && workspace.maximizedId === id}
        maximized={workspace.maximizedId === id}
        onFocus={() => id !== focusedId && onWorkspaceChange({ ...workspace, focusedId: id })}
        onDragStart={(event) => dragWindow(id, event)}
        onViewChange={(next) => onWorkspaceChange(setWindowView(workspace, id, next))}
        onHandOff={capabilities.handoff && onHandOff && !conversation.parentId ? () => onHandOff(conversation) : undefined}
        onMakeMain={canMakeMain ? () => onWorkspaceChange(swapWindows(workspace, id, workspace.windowIds[0])) : undefined}
        onToggleMaximized={() => onWorkspaceChange(toggleMaximized(workspace, id))}
        onClose={() => onWorkspaceChange(closeWindow(workspace, id))}
        onOpenConversation={open}
      >
        {props.renderWindow(conversation, view)}
      </CodeWindow>
    )
  }

  const newWindow = { tools, capabilities, projectId: project.id, defaultView: props.defaultView, onNewWindow: props.onNewWindow, onMoreTools: props.onMoreTools }

  return (
    <CodeLayout
      {...props}
      projectId={project.id}
      visibleConversationIds={layout.panelCovers ? [] : visibleIds}
      focusedConversationId={layout.panelCovers ? undefined : focusedId}
      collapsed={columnCollapsed}
      onCollapse={() => props.onColumnCollapsedChange(true)}
      onOpenConversation={(projectId, id) => projectId === project.id ? open(id) : props.onOpenConversation(projectId, id)}
    >
      <header className={classNames('code-bar', columnCollapsed && 'wide')}>
        {columnCollapsed && (
          <>
            <BackButton {...props.back} />
            <IconButton icon="panel-left-open" iconSize={19} label={activityLabel ? `展开侧栏，${activityLabel}` : '展开侧栏'} className="code-expand" onClick={() => props.onColumnCollapsedChange(false)} />
            {activityLabel && <button type="button" className="code-activity" onClick={() => props.onOpenSection('running')}>{activityLabel}</button>}
          </>
        )}
        <h1 title={project.name}>{project.name}</h1>
        <IconButton icon="folder-open" iconSize={17} label="打开文件夹" title={`打开文件夹 ${project.folderLabel}`} className="code-folder" onClick={props.onOpenFolder} />
        <span className="xm-spacer" />
        <NewWindowButton {...newWindow} />
        <div className="code-panel-switches">
          {panels.map((id) => {
            const { label, icon } = panelInfo[id]
            return <button key={id} type="button" aria-pressed={id === panel} title={label} aria-label={label} onClick={() => onWorkspaceChange(togglePanel(workspace, id))}><Icon name={icon} size={16} /><span>{label}</span></button>
          })}
        </div>
      </header>
      {onStop && background.length > 0 && (
        <div className="code-background">
          {background.map((conversation) => <BackgroundConversation key={conversation.id} conversation={conversation} onOpen={open} onStop={onStop} />)}
        </div>
      )}
      <div className={classNames('code-area', resizing && 'resizing')} ref={area}>
        {/* 换位置时窗口的元素不能挪：一挪，里面滚到哪、光标在哪都没了。所以先后固定，按 Tab 走的次序另外写在样式里。 */}
        {!layout.panelCovers && [...visibleIds].sort().map(windowFor)}
        {total === 0 && !layout.panelCovers && (
          <div className="code-empty" style={layout.windowArea}>
            <b>选择 AI 开始</b>
            <div>{tools.map(({ id, name, logo }) => <button key={id} type="button" title={name} aria-label={name} onClick={() => props.onNewWindow({ projectId: project.id, toolId: id, view: capabilities.terminal ? props.defaultView : 'chat', separateCopy: false })}><ToolMark logo={logo} size={26} ratio={1} /></button>)}</div>
          </div>
        )}
        {panel && (
          <section className="code-window side" style={layout.panel} aria-label={panelInfo[panel].label}>
            <header className="code-window-title">
              <span className="code-panel-icon"><Icon name={panelInfo[panel].icon} size={16} /></span><b className="xm-spacer">{panelInfo[panel].label}</b>
              {(layout.divider || workspace.panelFull) && <IconButton icon={workspace.panelFull ? 'minimize-2' : 'maximize-2'} iconSize={15} label={workspace.panelFull ? '还原' : '最大化'} onClick={() => onWorkspaceChange({ ...workspace, panelFull: !workspace.panelFull })} />}
              <IconButton icon="x" iconSize={16} label="关闭" onClick={() => onWorkspaceChange(togglePanel(workspace, panel))} />
            </header>
            <div className="code-window-body">{props.renderPanel(panel)}</div>
          </section>
        )}
        {layout.divider && layout.panel && (
          <div className="code-divider" role="separator" tabIndex={0} aria-orientation="vertical" aria-label="调整宽度" aria-valuenow={layout.panel.width} aria-valuemin={clampPanelWidth(0, size.width)} aria-valuemax={clampPanelWidth(size.width, size.width)} style={layout.divider} onPointerDown={dragDivider} onKeyDown={nudgeDivider}><i /></div>
        )}
        {!layout.panelCovers && foldedIds.map((id) => {
          const conversation = byId.get(id)
          if (!conversation) return null
          const { name, logo } = findTool(tools, conversation.toolId)
          return <button key={id} type="button" className="code-folded" title={conversation.title} style={boxes[id]} onClick={() => open(id)}><ToolMark logo={logo} size={24} ratio={.6} /><span>{name}</span><ConversationMark conversation={conversation} /></button>
        })}
      </div>
    </CodeLayout>
  )
}
