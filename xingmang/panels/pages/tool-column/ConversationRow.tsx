import { useEffect, useRef, useState } from 'react'
import { classNames } from '../../ui/class-names'
import { MenuRow } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { StatusMark } from '../../ui/marks'
import { RemoveConversationDialog } from '../history/RemoveConversationDialog'
import { RenameInput } from '../history/RenameInput'
import { RowMenu, useRowMenu } from './RowMenu'
import { readBusy } from './tool-column-view'
import type { ColumnTool, ToolColumnActions, ToolConversation } from './types'

/** 一行只有一个记号：等客户处理、没做完、正在做，都没有时才说在原版里开着、有新回答。 */
function TrailingMark({ conversation: { status, openInNativeApp, unread }, toolName }: { conversation: ToolConversation; toolName: string }) {
  if (status) return <StatusMark status={status} />
  if (openInNativeApp) return <span className="tool-native-mark" role="img" aria-label={`正在 ${toolName} 中打开`}><Icon name="app-window" size={15} /></span>
  return unread ? <i className="tool-unread" role="img" aria-label="有新回答" /> : null
}

interface ConversationRowProps {
  conversation: ToolConversation
  tool: ColumnTool
  active: boolean
  pinned?: boolean
  /** 不在文件夹底下的，字往左顶格。 */
  flush?: boolean
  actions: ToolColumnActions
}

export function ConversationRow({ conversation, tool, active, pinned = false, flush, actions }: ConversationRowProps) {
  const { id, title, status } = conversation
  const { onRename, onPin, onOpenInNativeApp, onExport, onRemove } = actions
  const menu = useRowMenu(Boolean(onRename || onPin || onOpenInNativeApp || onExport || onRemove))
  const [renaming, setRenaming] = useState(false)
  const [removing, setRemoving] = useState(false)
  const row = useRef<HTMLDivElement>(null)
  const opener = useRef<HTMLButtonElement>(null)
  const wasRenaming = useRef(false)
  const busy = readBusy(status)

  // 从别处点开的对话可能在很下面，滚到看得见的地方，已经看得见的不动。文件夹展开要一会儿，等它展开完再量。
  useEffect(() => {
    if (!active) return undefined
    const timer = window.setTimeout(() => row.current?.scrollIntoView({ block: 'nearest' }), 240)
    return () => window.clearTimeout(timer)
  }, [active])

  // 改完名字，光标回到这一行，键盘才能接着往下走。
  useEffect(() => {
    if (wasRenaming.current && !renaming && document.activeElement === document.body) opener.current?.focus()
    wasRenaming.current = renaming
  }, [renaming])

  return (
    <div ref={row} className={classNames('tool-talk', flush && 'flush', active && !renaming && 'selected', menu.open && 'menu-open')} data-card={renaming || menu.open ? undefined : id} onContextMenu={menu.onContextMenu}>
      {renaming
        ? <span className="tool-talk-open"><RenameInput title={title} label="对话名称" className="tool-rename" onFinish={(renamed) => {
          setRenaming(false)
          if (renamed !== undefined) onRename?.(id, renamed)
        }} /></span>
        : (
          <button ref={opener} type="button" className="tool-talk-open" aria-current={active ? 'page' : undefined} onClick={() => actions.onOpen(id)}>
            {pinned && <span className="tool-pin" role="img" aria-label="已置顶"><Icon name="pin" size={15} /></span>}
            <span className="tool-label">{title}</span>
            <TrailingMark conversation={conversation} toolName={tool.name} />
          </button>
        )}
      {!renaming && (
        <RowMenu menu={menu} name={title}>
          {onRename && <MenuRow icon="pencil" label="重命名" onSelect={menu.choose(() => setRenaming(true))} />}
          {onPin && <MenuRow icon={pinned ? 'pin-off' : 'pin'} label={pinned ? '取消置顶' : '置顶'} onSelect={menu.choose(() => onPin(id, !pinned))} />}
          {onOpenInNativeApp && <MenuRow icon="external-link" label={`在 ${tool.name} 中打开`} onSelect={menu.choose(() => onOpenInNativeApp(id))} />}
          {onExport && <MenuRow icon="download" label="导出对话" onSelect={menu.choose(() => onExport(id))} />}
          {onRemove && <><div className="xm-menu-rule" /><MenuRow icon="trash-2" label="从列表移除" disabled={busy !== undefined} hint={busy && (busy === 'waiting' ? '待确认' : '进行中')} onSelect={menu.choose(() => setRemoving(true))} /></>}
        </RowMenu>
      )}
      {removing && <RemoveConversationDialog title={title} toolName={tool.name} busy={busy} onClose={() => setRemoving(false)} onConfirm={() => {
        setRemoving(false)
        onRemove?.(id)
      }} />}
    </div>
  )
}
