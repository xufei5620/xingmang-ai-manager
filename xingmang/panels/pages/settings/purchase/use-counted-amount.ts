import { useLayoutEffect, useRef, useState } from 'react'
import { readReducedMotion } from '../../../ui/reduced-motion'

/** 数字从上一次的数走到新的数。刚出现时从 `from` 走起，不给就直接写。 */
export function useCountedAmount(to: number, milliseconds: number, from: number | null = null): number {
  const [amount, setAmount] = useState(from ?? to)
  const shown = useRef(amount)
  // 减少动态效果时，在第一帧画出来前就换成最终数值。
  useLayoutEffect(() => {
    const start = shown.current
    if (start === to || readReducedMotion()) {
      shown.current = to
      setAmount(to)
      return undefined
    }
    const startedAt = performance.now()
    let frame = requestAnimationFrame(function step(now: number) {
      const progress = Math.min(1, Math.max(0, (now - startedAt) / milliseconds))
      shown.current = start + (to - start) * (1 - (1 - progress) ** 3)
      setAmount(shown.current)
      if (progress < 1) frame = requestAnimationFrame(step)
    })
    return () => cancelAnimationFrame(frame)
  }, [to, milliseconds])
  return amount
}
