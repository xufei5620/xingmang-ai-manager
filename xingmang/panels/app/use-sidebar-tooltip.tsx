import { useContext, useState, type FocusEvent, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { OverlayRootContext } from '../ui/Popover'

interface Tooltip {
  text: string
  top: number
}

/** 左侧栏收成图标以后，指到哪个就说它叫什么。 */
export function useSidebarTooltip(enabled: boolean) {
  const overlayRoot = useContext(OverlayRootContext)
  const [tooltip, setTooltip] = useState<Tooltip | null>(null)

  function show(target: EventTarget, keyboardOnly: boolean) {
    const item = target instanceof Element ? target.closest<HTMLElement>('[data-tip]') : null
    const root = overlayRoot?.current
    if (!enabled || !item || !root || (keyboardOnly && !item.matches(':focus-visible'))) return setTooltip(null)
    const box = item.getBoundingClientRect()
    setTooltip({ text: item.dataset.tip ?? '', top: box.top + box.height / 2 - root.getBoundingClientRect().top })
  }

  const element = enabled && tooltip && overlayRoot?.current
    ? createPortal(<div className="xm-tooltip" aria-hidden="true" style={{ left: 72, top: tooltip.top }}>{tooltip.text}</div>, overlayRoot.current)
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
