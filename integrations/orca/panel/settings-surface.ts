import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useLatestRequest } from '../../../src/renderer-v2/latest-request'
import type { SetupBridge, SetupView } from '../setup'

// The workbench owns one scrollbar. This isolated view paints only its visible
// slice, so scroll input must reach the enclosing settings scroller.
export function useSettingsSurface(bridge: SetupBridge | undefined, view: SetupView) {
  const ref = useRef<HTMLElement>(null)
  const revision = useRef(view.revision)
  const [balance, setBalance] = useState<number | null>(null)
  const latest = useLatestRequest()
  const read = useCallback((refresh: boolean) => {
    if (!bridge) return
    const active = latest.begin()
    void bridge.readBalance(refresh).then((amount) => {
      if (active()) setBalance(amount)
    }).catch(() => { if (active()) setBalance(null) })
  }, [bridge, latest])
  useEffect(() => {
    if (!bridge) return
    return bridge.onBalance((amount) => {
      latest.invalidate()
      setBalance(amount)
    })
  }, [bridge, latest])
  useEffect(() => {
    if (view.section === 'account') read(false)
  }, [view.section, read])

  useLayoutEffect(() => {
    revision.current = view.revision
  }, [view.revision])
  useLayoutEffect(() => {
    const element = ref.current
    if (!bridge || !view.section || !element) return
    const report = () => {
      const height = Math.ceil(element.getBoundingClientRect().height)
      if (height >= 36) bridge.measured(revision.current, height)
    }
    const observer = new ResizeObserver(report)
    observer.observe(element)
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.defaultPrevented || !event.deltaY) return
      for (let node = event.target instanceof Element ? event.target : null; node && node !== element; node = node.parentElement) {
        if (!/^(auto|scroll)$/.test(getComputedStyle(node).overflowY)) continue
        if (event.deltaY < 0 ? node.scrollTop > 0 : node.scrollHeight > node.scrollTop + node.clientHeight + 1) return
      }
      event.preventDefault()
      const unit = event.deltaMode === 1 ? 20 : event.deltaMode === 2 ? window.innerHeight : 1
      bridge.scroll(revision.current, unit * event.deltaY)
    }
    const focus = (event: FocusEvent) => {
      if (!(event.target instanceof HTMLElement)) return
      const rect = event.target.getBoundingClientRect()
      const delta = rect.top < 0 ? rect.top - 8 : rect.bottom > window.innerHeight ? rect.bottom - window.innerHeight + 8 : 0
      if (delta) bridge.scroll(revision.current, delta)
    }
    window.addEventListener('wheel', wheel, { passive: false })
    window.addEventListener('focusin', focus)
    report()
    return () => {
      observer.disconnect()
      window.removeEventListener('wheel', wheel)
      window.removeEventListener('focusin', focus)
    }
  }, [view.section, bridge])
  return {
    ref, balance,
    refreshBalance: useCallback(() => read(true), [read]),
    recharge: useCallback(() => bridge?.recharge(revision.current), [bridge]),
  }
}
