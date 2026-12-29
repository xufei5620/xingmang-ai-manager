import { useEffect, useRef, useState } from 'react'
import { classNames } from '../../ui/class-names'
import { Button, MenuRow } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Icon } from '../../ui/Icon'
import { RenameInput } from '../history/RenameInput'
import { ConversationRow } from './ConversationRow'
import { RowMenu, useRowMenu } from './RowMenu'
import { isProjectBusy, nameProject, pickShown, readProjectMarks } from './tool-column-view'
import { TrailingMark } from './TrailingMark'
import type { ColumnTool, ToolColumnActions, ToolProject } from './types'

function RemoveProjectDialog({ project, toolName, busy, onClose, onConfirm }: { project: ToolProject; toolName: string; busy: boolean; onClose(): void; onConfirm(): void }) {
  return (
    <Dialog label="从列表移除" width={420} className="history-remove-dialog" onClose={onClose}>
      <h2>从列表移除“{nameProject(project)}”？</h2>
      <p>其中 {project.total} 条对话不再显示在 {toolName} 的侧栏中，历史对话中仍可查看。文件夹和 {toolName} 中的记录不会删除。</p>
      {busy && <p className="history-remove-blocked" role="status"><Icon name="info" size={15} />有对话正在进行或等待处理，完成后才能移除。</p>}
      <div className="xm-dialog-actions"><Button data-autofocus onClick={onClose}>取消</Button><Button variant="danger" disabled={busy} onClick={onConfirm}>移除</Button></div>
    </Dialog>
  )
}

interface ProjectSectionProps {
  project: ToolProject
  tool: ColumnTool
  open: boolean
  activeId?: string
  choosingFolder?: boolean
  onToggle(): void
  actions: ToolColumnActions
}

export function ProjectSection({ project, tool, open, activeId, choosingFolder, onToggle, actions }: ProjectSectionProps) {
  const { id, name, parentName, loose = false, unsorted = false, missing = false, pinned = false, conversations, total } = project
  const { onStartInProject, onOpenFolder, onChooseFolder, onRenameProject, onPinProject, onRemoveProject, onLoadProject, onLookAtProject } = actions
  const fullName = nameProject(project)
  const goesToFolder = missing ? onChooseFolder : onStartInProject ?? onOpenFolder
  const menu = useRowMenu(!loose && !unsorted && Boolean(goesToFolder || onRenameProject || onPinProject || onRemoveProject))
  const [showsAll, setShowsAll] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [removing, setRemoving] = useState(false)
  const opener = useRef<HTMLButtonElement>(null)
  const wasRenaming = useRef(false)
  useEffect(() => {
    if (wasRenaming.current && !renaming && document.activeElement === document.body) opener.current?.focus()
    wasRenaming.current = renaming
  }, [renaming])
  // 文件夹还在不在，要用到它时才查：展开的时候，和每次点开菜单的时候。
  const lookable = !loose && !unsorted
  useEffect(() => {
    if (lookable && open) onLookAtProject?.(id)
  }, [lookable, open, id])
  useEffect(() => {
    if (lookable && menu.open) onLookAtProject?.(id)
  }, [lookable, menu.open, id])
  // 收起来就回到只列最近几条，下次展开不会又是长长一串。
  if (!open && showsAll) setShowsAll(false)

  const marks = readProjectMarks(project)
  const marked = !open && Boolean(marks.status || marks.openInNativeApp || marks.unread)
  const shown = pickShown(project, showsAll, activeId)
  const rest = total - shown.length
  return (
    <section className={classNames('tool-project', missing && 'missing')} aria-label={fullName}>
      <div className={classNames('tool-project-row', !open && conversations.some((conversation) => conversation.id === activeId) && 'selected', menu.open && 'menu-open')} data-card={renaming || menu.open ? undefined : `project:${id}`} onContextMenu={menu.onContextMenu}>
        {renaming
          ? <span className="tool-project-name"><RenameInput title={name} label="项目名称" className="tool-rename" whenEmpty="恢复文件夹名称" onFinish={(renamed) => {
            setRenaming(false)
            if (renamed !== undefined) onRenameProject?.(id, renamed || null)
          }} /></span>
          : (
            <button ref={opener} type="button" className="tool-project-name" aria-expanded={open} onClick={onToggle}>
              <span className="tool-project-icon"><Icon name={loose ? 'message-circle' : open ? 'folder-open' : 'folder'} size={16} /><Icon name="chevron-right" size={14} className="arrow" /></span>
              <span className={classNames('tool-label', parentName !== undefined && 'with-parent')}>{parentName === undefined ? name : <><span>{name}</span><small>{parentName}</small></>}</span>
              {missing ? <span className="tool-project-missing">不可用</span> : marked ? <TrailingMark marks={marks} toolName={tool.name} /> : pinned && <span className="tool-pin" role="img" aria-label="已置顶"><Icon name="pin" size={13} /></span>}
            </button>
          )}
        {!renaming && (
          <RowMenu menu={menu} name={fullName}>
            {missing
              ? onChooseFolder && <MenuRow icon="folder-search" label={choosingFolder ? '正在换到新文件夹' : '重新选择文件夹'} disabled={choosingFolder} onSelect={menu.choose(() => onChooseFolder(id))} />
              : <>
                {onStartInProject && <MenuRow icon="square-pen" label="在此项目中新建对话" onSelect={menu.choose(() => onStartInProject(id))} />}
                {onOpenFolder && <MenuRow icon="folder-open" label="打开文件夹" onSelect={menu.choose(() => onOpenFolder(id))} />}
              </>}
            {onRenameProject && <MenuRow icon="pencil" label="重命名" onSelect={menu.choose(() => setRenaming(true))} />}
            {onPinProject && <MenuRow icon={pinned ? 'pin-off' : 'pin'} label={pinned ? '取消置顶' : '置顶'} onSelect={menu.choose(() => onPinProject(id, !pinned))} />}
            {onRemoveProject && <><div className="xm-menu-rule" /><MenuRow icon="trash-2" label="从列表移除" onSelect={menu.choose(() => setRemoving(true))} /></>}
          </RowMenu>
        )}
      </div>
      <div className="xm-fold" data-open={open} inert={!open}><div>
        {shown.map((conversation) => <ConversationRow key={conversation.id} conversation={conversation} tool={tool} active={conversation.id === activeId} actions={actions} />)}
        {rest > 0 && (project.loadingRest
          ? <div className="tool-reading" role="status"><Icon name="loader-circle" size={14} />正在读取</div>
          : <button type="button" className="tool-rest" onClick={() => {
            setShowsAll(true)
            if (conversations.length < total) onLoadProject?.(id)
          }}>其余 {rest} 条</button>)}
      </div></div>
      {removing && <RemoveProjectDialog project={project} toolName={tool.name} busy={isProjectBusy(project)} onClose={() => setRemoving(false)} onConfirm={() => {
        setRemoving(false)
        onRemoveProject?.(id)
      }} />}
    </section>
  )
}
