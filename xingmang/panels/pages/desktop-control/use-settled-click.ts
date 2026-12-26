import { useCallback, useLayoutEffect, useRef } from 'react'
import { isClickSettled } from './operation-state'

/**
 * 会放行一件事的按钮（允许、提交）都从它这里过。`shownFor` 换了就重新计时。
 * 拒绝、暂停和停止不用等，随时点随时算。
 */
export function useSettledClick(shownFor: string): (action: () => void) => () => void {
  const shownAt = useRef(Number.POSITIVE_INFINITY)
  useLayoutEffect(() => {
    shownAt.current = performance.now()
  }, [shownFor])
  return useCallback((action) => () => {
    if (isClickSettled(shownAt.current, performance.now())) action()
  }, [])
}
