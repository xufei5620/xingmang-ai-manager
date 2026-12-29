import { useContext, useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type PointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { OverlayRootContext } from '../../ui/Popover'

/** 停住了才说，光是经过不闪。已经开着一张时换到别的行马上跟着换。 */
const firstDelayMilliseconds = 450
const edge = 12

interface Shown {
  key: string
  left: number
  top: number
}

function Card({ left, top, children }: Omit<Shown, 'key'> & { children: ReactNode }) {
  const card = useRef<HTMLDivElement>(null)
  // 靠近窗口底下的行，卡片往上让，不出窗口。
  useLayoutEffect(() => {
    const element = card.current
    const root = element?.offsetParent
    if (!element || !root) return
    element.style.top = `${Math.max(edge, Math.min(top, root.clientHeight - element.offsetHeight - edge))}px`
  }, [top, children])
  return <div ref={card} className="tool-card" aria-hidden="true" style={{ left, top }}>{children}</div>
}

/** 一栏很窄，名字写不全。停在一行上，右边说全。`describe` 按那一行 `data-card` 上写的编号给内容。 */
export function useHoverCard(describe: (key: string) => ReactNode) {
  const root = useContext(OverlayRootContext)
  const [shown, setShown] = useState<Shown>()
  const waiting = useRef<{ key: string; timer: number }>(undefined)

  function cancel() {
    window.clearTimeout(waiting.current?.timer)
    waiting.current = undefined
  }
  function close() {
    cancel()
    setShown(undefined)
  }
  useEffect(() => cancel, [])

  function consider(target: EventTarget, byKeyboard: boolean) {
    const row = target instanceof Element ? target.closest<HTMLElement>('[data-card]') : null
    const key = row?.dataset.card
    if (!row || !root || key === undefined || (byKeyboard && !row.querySelector(':focus-visible'))) return close()
    if (key === shown?.key || key === waiting.current?.key) return
    cancel()
    const [box, frame] = [row.getBoundingClientRect(), root.getBoundingClientRect()]
    const next = { key, left: box.right - frame.left + 14, top: box.top - frame.top - 6 }
    if (shown) return setShown(next)
    waiting.current = { key, timer: window.setTimeout(() => { waiting.current = undefined; setShown(next) }, firstDelayMilliseconds) }
  }

  const content = shown && describe(shown.key)
  return {
    card: shown && content && root ? createPortal(<Card key={shown.key} left={shown.left} top={shown.top}>{content}</Card>, root) : null,
    handlers: {
      // 不用 over：滚动会收起卡片，手没离开这一行时 over 不会再来，稍微一动就该能再看到。
      onPointerMove: (event: PointerEvent) => consider(event.target, false),
      onPointerLeave: close,
      onFocus: (event: FocusEvent) => consider(event.target, true),
      onBlur: close,
      onClickCapture: close,
      onContextMenuCapture: close,
      onScrollCapture: close,
    },
  }
}
