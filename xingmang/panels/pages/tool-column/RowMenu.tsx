import { useRef, useState, type MouseEvent, type ReactNode, type RefObject } from 'react'
import { IconButton } from '../../ui/controls'
import { Popover, PopoverCard } from '../../ui/Popover'

export interface RowMenuState {
  /** 一样能做的都没有时，连“更多”也不给。 */
  available: boolean
  open: boolean
  anchor: RefObject<HTMLButtonElement | null>
  toggle(): void
  close(): void
  /** 右键点这一行，跟点“更多”一样。 */
  onContextMenu(event: MouseEvent): void
  /** 先收起菜单再做：改名的输入框、确认框要能接住焦点。 */
  choose(action: () => void): () => void
}

export function useRowMenu(available: boolean): RowMenuState {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  return {
    available,
    open: open && available,
    anchor,
    toggle: () => setOpen(!open),
    close: () => setOpen(false),
    onContextMenu(event) {
      if (!available) return
      event.preventDefault()
      setOpen(true)
    },
    choose: (action) => () => {
      setOpen(false)
      action()
    },
  }
}

/** 一行右边的“更多”，停上去、用 Tab 走到时才看得见。 */
export function RowMenu({ menu, name, children }: { menu: RowMenuState; name: string; children: ReactNode }) {
  if (!menu.available) return null
  return (
    <>
      <IconButton ref={menu.anchor} className="tool-more" icon="ellipsis" iconSize={16} label="更多" aria-label={`${name}，更多`} aria-haspopup="menu" aria-expanded={menu.open} onClick={menu.toggle} />
      {menu.open && <Popover compact anchor={menu.anchor} width={228} label="更多" onClose={menu.close}><PopoverCard>{children}</PopoverCard></Popover>}
    </>
  )
}
