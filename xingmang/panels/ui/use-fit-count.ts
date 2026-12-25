import { useLayoutEffect, useState, type RefObject } from 'react'

/** 一行放得下几个。放不下的不画，免得键盘能走到看不见的地方。 */
export function fitCount(width: number, minimum: number, gap: number, most: number): number {
  return Math.max(1, Math.min(most, Math.floor((width + gap) / (minimum + gap))))
}

export function useFitCount(ref: RefObject<HTMLElement | null>, minimum: number, gap: number, most: number, initial: number): number {
  const [count, setCount] = useState(Math.min(initial, most))
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return undefined
    const observer = new ResizeObserver(() => setCount(fitCount(element.clientWidth, minimum, gap, most)))
    setCount(fitCount(element.clientWidth, minimum, gap, most))
    observer.observe(element)
    return () => observer.disconnect()
  }, [gap, minimum, most, ref])
  return count
}
