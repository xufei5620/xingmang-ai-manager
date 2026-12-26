import { useLayoutEffect, useRef, type RefObject } from 'react'

const focusableSelector = 'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), a[href], [tabindex="0"]'

/** 能用 Tab 走到的控件，按画面上的先后。藏起来的（比如选文件用的 input）不算。 */
export function listFocusable(container: HTMLElement | null): HTMLElement[] {
  return [...(container?.querySelectorAll<HTMLElement>(focusableSelector) ?? [])].filter((element) => element.tabIndex >= 0 && element.checkVisibility())
}

/** 开着的弹窗和菜单，后开的在后面。只有最上面的一层接漏掉的按键。 */
const layers: HTMLElement[] = []

/**
 * 点了弹窗外的空白、点过的按钮自己消失了，焦点就落在页面上，弹窗里收不到按键，Esc 会关不掉。
 * 这时由最上面的一层来接：Esc 交给它，Tab 把焦点带回它里面。焦点还在这一层里时不插手。
 */
export function useTopLayerKeys(layer: RefObject<HTMLElement | null>, open: boolean, onEscape: () => void) {
  const escape = useRef(onEscape)
  useLayoutEffect(() => {
    escape.current = onEscape
  })
  useLayoutEffect(() => {
    const element = layer.current
    if (!open || !element) return undefined
    layers.push(element)
    function catchStray(event: KeyboardEvent) {
      if (!element || layers.at(-1) !== element || event.isComposing || (event.key !== 'Escape' && event.key !== 'Tab')) return
      if (event.target instanceof Node && element.contains(event.target)) return
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Escape') escape.current()
      else listFocusable(element).at(event.shiftKey ? -1 : 0)?.focus()
    }
    document.addEventListener('keydown', catchStray, true)
    return () => {
      document.removeEventListener('keydown', catchStray, true)
      layers.splice(layers.lastIndexOf(element), 1)
    }
  }, [layer, open])
}
