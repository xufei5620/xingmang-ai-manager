import { useRef, useState, type ReactNode } from 'react'
import { Button, IconButton, MenuRow } from '../../../ui/controls'
import { Icon } from '../../../ui/Icon'
import { isImeComposing } from '../../../ui/ime'
import { Popover, PopoverCard } from '../../../ui/Popover'

export type SaveProblem = 'failed' | 'changed-elsewhere'

interface BoardTitleProps {
  name: string
  duplicating?: boolean
  savingTemplate?: boolean
  onRename(name: string): void
  onDuplicate(): void
  /** 模板没做好时不给，菜单里就没有这一项。 */
  onSaveTemplate?(): void
  onDelete(): void
}

function BoardTitle({ name, duplicating, savingTemplate, onRename, onDuplicate, onSaveTemplate, onDelete }: BoardTitleProps) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<string>()
  const anchor = useRef<HTMLButtonElement>(null)
  function pick(action: () => void) {
    setOpen(false)
    action()
  }
  function finish() {
    const next = draft?.trim()
    if (next && next !== name) onRename(next)
    setDraft(undefined)
  }
  if (draft !== undefined) {
    return <input className="canvas-rename" aria-label="画布名称" maxLength={40} autoFocus value={draft} onFocus={(event) => event.target.select()} onChange={(event) => setDraft(event.target.value)} onBlur={finish} onKeyDown={(event) => { if (isImeComposing(event.nativeEvent)) return; if (event.key === 'Enter') finish(); else if (event.key === 'Escape') setDraft(undefined) }} />
  }
  return (
    <>
      <button ref={anchor} type="button" className="canvas-board-name" aria-haspopup="menu" aria-expanded={open} aria-label={`更多操作，${name}`} onClick={() => setOpen(true)}><span>{name}</span><Icon name="chevron-down" size={16} /></button>
      {open && (
        <Popover anchor={anchor} width={196} label="更多操作" compact onClose={() => setOpen(false)}>
          <PopoverCard>
            <MenuRow icon="pencil" label="重命名" onSelect={() => pick(() => setDraft(name))} />
            <MenuRow icon="copy" label={duplicating ? '正在创建副本…' : '创建副本'} disabled={duplicating} onSelect={() => pick(onDuplicate)} />
            {onSaveTemplate && <MenuRow icon="layout-template" label={savingTemplate ? '正在保存模板…' : '保存为模板'} disabled={savingTemplate} onSelect={() => pick(onSaveTemplate)} />}
            <div className="xm-menu-rule" />
            <MenuRow icon="trash-2" label="删除" onSelect={() => pick(onDelete)} />
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}

interface BoardHeaderProps extends BoardTitleProps {
  generationHistory?: ReactNode
  undoShortcut: string
  empty: boolean
  canUndo: boolean
  saveProblem?: SaveProblem
  assistantOpen: boolean
  onRetrySave(): void
  onUndo(): void
  /** 创作助手没做好时不给，按钮不显示。 */
  onAssistantToggle?(open: boolean): void
  onExport(): void
}

export function BoardHeader({ undoShortcut, empty, canUndo, saveProblem, generationHistory, assistantOpen, onRetrySave, onUndo, onAssistantToggle, onExport, ...title }: BoardHeaderProps) {
  return (
    <div className="canvas-board-header" data-board-control>
      <BoardTitle {...title} />
      {title.duplicating && <span role="status">正在创建副本…</span>}
      {title.savingTemplate && <span role="status">正在保存模板…</span>}
      {saveProblem && <button type="button" className="canvas-save-failed" onClick={onRetrySave}><Icon name="circle-alert" size={16} />{saveProblem === 'failed' ? '未能保存，点此重试' : '文件夹里有另一份，点此另存这份'}</button>}
      <span className="xm-spacer" />
      <IconButton icon="undo-2" label="撤销" title={`撤销 ${undoShortcut}`} aria-disabled={!canUndo} onClick={onUndo} />
      {generationHistory}
      {onAssistantToggle && <Button aria-pressed={assistantOpen} onClick={() => onAssistantToggle(!assistantOpen)}><Icon name="message-circle" size={16} />创作助手</Button>}
      <Button variant="primary" disabled={empty} onClick={onExport}><Icon name="download" size={16} />导出</Button>
    </div>
  )
}
