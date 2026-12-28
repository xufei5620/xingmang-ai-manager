import { useEffect, useRef, type RefObject } from 'react'

/** 列表末尾露出来就接着读下一批。筛完剩得少时末尾一直露着，会一直读到有结果或者读完。 */
export function useLoadMore(end: RefObject<HTMLElement | null>, enabled: boolean, onLoadMore: (() => void) | undefined) {
  const latest = useRef(onLoadMore)
  useEffect(() => {
    latest.current = onLoadMore
  })
  useEffect(() => {
    if (!enabled || !end.current) return undefined
    const observer = new IntersectionObserver((records) => {
      if (records.some(({ isIntersecting }) => isIntersecting)) latest.current?.()
    }, { rootMargin: '200px' })
    observer.observe(end.current)
    return () => observer.disconnect()
  }, [enabled, end])
}
