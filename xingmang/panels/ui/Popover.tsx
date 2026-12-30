import { useContext, useLayoutEffect, useRef, useState, createContext, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { classNames } from './class-names'
import { isRepeatedClick } from './deliberate-click'
import { placePopover, popoverMaxHeight, type PopoverPlacement } from './popover-placement'
import { listFocusable, useTopLayerKeys } from './use-top-layer-keys'

/**
 * 弹出层都画在这个元素里，盖得住主面板，又收在 .xm-app 的样式范围内。
 * 传元素本身，不传 ref：它挂上的那一刻，已经等着的弹窗要能跟着画出来。
 */
export const OverlayRootContext = createContext<HTMLElement | null>(null)
/** 菜单里改问客户时，「继续编辑」要连菜单一起收起，才能回到底下的输入框。 */
export const ClosePopoverContext = createContext<(() => void) | null>(null)

interface PopoverProps {
  anchor: RefObject<HTMLElement | null>
  /** 右边不超出谁，缺省是整个窗口。 */
  boundary?: RefObject<HTMLElement | null>
  width: number
  label: string
  compact?: boolean
  /** 固定从左下角往上开，左侧栏的账号菜单用。收成图标时开在图标右边。 */
  fromSidebar?: 'expanded' | 'collapsed'
  onClose(): void
  children: ReactNode
}

const sidebarPositions = { expanded: { left: 12, bottom: 66 }, collapsed: { left: 76, bottom: 14 } } as const

export function Popover({ anchor, boundary, width, label, compact, fromSidebar, onClose, children }: PopoverProps) {
  const overlayRoot = useContext(OverlayRootContext)
  const panel = useRef<HTMLDivElement>(null)
  const sidebarMenu = fromSidebar !== undefined
  const [placement, setPlacement] = useState<PopoverPlacement | null>(null)

  useLayoutEffect(() => {
    const root = overlayRoot
    const trigger = anchor.current
    if (!root || !trigger || fromSidebar) return undefined
    function place() {
      if (!root || !trigger) return
      const rootBox = root.getBoundingClientRect()
      setPlacement(placePopover({
        root: { width: rootBox.width, height: rootBox.height },
        anchor: trigger.getBoundingClientRect(),
        boundaryRight: boundary?.current?.getBoundingClientRect().right,
        // 缩过高度后仍用整份内容判断哪边放得下，免得按缩短后的高度又翻回去。
        size: { width, height: panel.current?.scrollHeight ?? 0 },
      }))
    }
    // 按钮自己没变大小，只是被旁边变长的字挤着挪了位置，ResizeObserver 不会响（字体晚一步读完就是这样）。
    // 所以菜单开着的时候每帧看一眼按钮在哪，挪了才重新摆。
    let seen = ''
    let frame = 0
    function follow() {
      if (!trigger) return
      const { left, top, bottom } = trigger.getBoundingClientRect()
      const now = `${left},${top},${bottom}`
      if (now !== seen) place()
      seen = now
      frame = requestAnimationFrame(follow)
    }
    follow()
    const observer = new ResizeObserver(place)
    observer.observe(root)
    if (panel.current) observer.observe(panel.current)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [anchor, boundary, fromSidebar, overlayRoot, width])

  useLayoutEffect(() => {
    if (!overlayRoot) return undefined
    const trigger = anchor.current
    // 账号菜单的外框没有焦点圈。用键盘打开时直接停在第一项，鼠标打开仍由方向键从头选。
    const first = sidebarMenu && trigger?.matches(':focus-visible') ? listFocusable(panel.current)[0] : undefined
    const target = first ?? panel.current
    target?.focus({ preventScroll: true })
    return () => trigger?.focus({ preventScroll: true })
  }, [anchor, sidebarMenu, overlayRoot])

  // 提示条在账号菜单的遮罩上面。只在按钮真正触发时先收起菜单，让接着打开的弹窗接住焦点。
  useLayoutEffect(() => {
    if (!sidebarMenu || !overlayRoot) return undefined
    function closeForToastAction(event: MouseEvent) {
      if (event.target instanceof Element && event.target.closest('.xm-toast > button')) onClose()
    }
    overlayRoot.addEventListener('click', closeForToastAction, true)
    return () => overlayRoot.removeEventListener('click', closeForToastAction, true)
  }, [sidebarMenu, overlayRoot, onClose])

  // 进下一级、退回上一级时，点过的那一行被换掉，焦点跟着没了，方向键就不管用。这时把焦点放回菜单，按方向键从新列表的第一行开始。
  useLayoutEffect(() => {
    const element = panel.current
    if (!element) return undefined
    const observer = new MutationObserver(() => {
      if (document.activeElement === document.body) element.focus({ preventScroll: true })
    })
    observer.observe(element, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [overlayRoot])

  useTopLayerKeys(panel, overlayRoot !== null, onClose)

  function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
    // 正在用输入法选字时，方向键和 Esc 归输入法。
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.stopPropagation()
      onClose()
      return
    }
    const forward = event.key === 'ArrowDown' || (event.key === 'Tab' && !event.shiftKey)
    if (!forward && event.key !== 'ArrowUp' && event.key !== 'Tab') return
    // Tab 也只在菜单里转：菜单盖着的后面那些还能接到焦点，走出去就看不见自己在哪了。
    event.preventDefault()
    const items = listFocusable(panel.current)
    const current = items.indexOf(document.activeElement as HTMLElement)
    items[current < 0 ? (forward ? 0 : items.length - 1) : (current + (forward ? 1 : -1) + items.length) % items.length]?.focus()
  }

  if (!overlayRoot) return null
  // 位置还没算出来时不能用 visibility 藏：藏着的元素接不住焦点，菜单打开以后 Esc 和方向键都会不管用。
  const position = fromSidebar ? sidebarPositions[fromSidebar] : placement ?? { left: 0, top: 0, opacity: 0 }
  return createPortal(
    <>
      {/* 双击打开菜单时，第二下已经落在这层上了，不能又把它关掉。 */}
      <div className="xm-popover-scrim" onClick={(event) => { if (!isRepeatedClick(event)) onClose() }} />
      <div
        ref={panel}
        role="menu"
        aria-label={label}
        tabIndex={-1}
        className={classNames('xm-popover', compact && 'compact')}
        style={{ width, outline: 0, ...position, maxHeight: popoverMaxHeight(position) }}
        onKeyDown={moveFocus}
      >
        <ClosePopoverContext value={onClose}>{children}</ClosePopoverContext>
      </div>
    </>,
    overlayRoot,
  )
}

export function PopoverCard({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={classNames('xm-popover-card', className)}>{children}</div>
}
