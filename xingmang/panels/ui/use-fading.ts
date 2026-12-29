import { useEffect, useRef, useState, type RefObject } from 'react'

const tickMilliseconds = 200
const fadeMilliseconds = 400

export interface FadingProps {
  ref: RefObject<HTMLDivElement | null>
  'data-leaving': 'true' | undefined
  onMouseEnter(): void
  onMouseLeave(): void
  onFocus(): void
  onBlur(): void
}

/**
 * 出现一阵子自己淡掉的提示。只数客户看得见的时间：窗口缩到托盘，或者提示被弹窗挡住时先停着，回来还看得到。
 * 鼠标或键盘停在上面时不收走，来得及点“撤销”；正在淡的时候碰到它就回来。
 */
export function useFading(milliseconds: number, onGone: () => void): FadingProps {
  const ref = useRef<HTMLDivElement>(null)
  const [held, setHeld] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const latest = useRef(onGone)
  useEffect(() => { latest.current = onGone })

  useEffect(() => {
    if (held || leaving) return undefined
    let left = milliseconds
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible' || !ref.current?.checkVisibility()) return
      left -= tickMilliseconds
      if (left <= 0) setLeaving(true)
    }, tickMilliseconds)
    return () => window.clearInterval(timer)
  }, [held, leaving, milliseconds])

  useEffect(() => {
    if (!leaving) return undefined
    const timer = window.setTimeout(() => latest.current(), fadeMilliseconds)
    return () => window.clearTimeout(timer)
  }, [leaving])

  function hold() {
    setHeld(true)
    setLeaving(false)
  }
  const release = () => setHeld(false)
  return { ref, 'data-leaving': leaving ? 'true' : undefined, onMouseEnter: hold, onMouseLeave: release, onFocus: hold, onBlur: release }
}
