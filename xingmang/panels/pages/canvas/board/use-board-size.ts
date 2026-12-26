import { useLayoutEffect, useState, type RefObject } from 'react'

export function useBoardSize(ref: RefObject<HTMLElement | null>) {
  const [size, setSize] = useState({ width: 1164, height: 884, measured: false })
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return undefined
    function measure() {
      if (element) setSize({ width: element.clientWidth, height: element.clientHeight, measured: true })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref])
  return size
}
