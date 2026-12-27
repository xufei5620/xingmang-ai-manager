import { useContext, useState, type FocusEvent, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { OverlayRootContext } from '../ui/Popover'

interface Tooltip {
  text: string
  top: number
}

/** 开着作品时名字写在图标上方（works.css）。窗口矮时最顶上那颗离窗口边太近，往下让一点，不然正好贴边。 */
const highestMiddle = 36

/** 左侧栏收成图标以后，指到哪个就说它叫什么。 */
export function useSidebarTooltip(enabled: boolean) {
  const overlayRoot = useContext(OverlayRootContext)
  const [tooltip, setTooltip] = useState<Tooltip | null>(null)

  function show(target: EventTarget, keyboardOnly: boolean) {
    const item = target instanceof Element ? target.closest<HTMLElement>('[data-tip]') : null
    if (!enabled || !item || !overlayRoot || (keyboardOnly && !item.matches(':focus-visible'))) return setTooltip(null)
    const box = item.getBoundingClientRect()
    const middle = box.top + box.height / 2 - overlayRoot.getBoundingClientRect().top
    setTooltip({ text: item.dataset.tip ?? '', top: Math.max(highestMiddle, middle) })
  }

  const element = enabled && tooltip && overlayRoot
    ? createPortal(<div className="xm-tooltip" aria-hidden="true" style={{ left: 72, top: tooltip.top }}>{tooltip.text}</div>, overlayRoot)
    : null
  return {
    element,
    handlers: {
      onPointerOver: (event: PointerEvent) => show(event.target, false),
      onPointerLeave: () => setTooltip(null),
      onFocus: (event: FocusEvent) => show(event.target, true),
      onBlur: () => setTooltip(null),
      onClickCapture: () => setTooltip(null),
    },
  }
}
