import { useEffect, type RefObject } from 'react'

/**
 * 正拿着焦点的按钮被换掉时，浏览器会把焦点丢到网页最外面，Esc 和 Tab 就都不灵了。
 * 这时把焦点收回到这一块里来。
 */
export function useKeepFocus(area: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const element = area.current
    if (!element) return undefined
    let held: HTMLElement | null = null
    function remember(event: FocusEvent) {
      held = event.target instanceof HTMLElement ? event.target : null
    }
    const observer = new MutationObserver(() => {
      if (!held || held.isConnected || document.activeElement !== document.body) return
      held = null
      element.focus({ preventScroll: true })
    })
    element.addEventListener('focusin', remember)
    observer.observe(element, { childList: true, subtree: true })
    return () => {
      element.removeEventListener('focusin', remember)
      observer.disconnect()
    }
  }, [area])
}
