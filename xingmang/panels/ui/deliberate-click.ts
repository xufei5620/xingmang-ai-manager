import { useEffect, useRef, type MouseEvent } from 'react'

const doubleClickMilliseconds = 500

/** 双击的第二下。客户点的是前一个东西，这一下正好落在刚冒出来的这一个上，不能算。 */
export function isRepeatedClick({ detail }: Pick<MouseEvent, 'detail'>): boolean {
  return detail > 1
}

/**
 * 就地换出来的确认按钮用它：双击前一个按钮时，第二下会落在它上面，客户还没看见问的是什么。
 * 系统没当成双击的（两下离得远一点、慢一点），按画出来多久再挡一次。用键盘按的一样。
 */
export function useDeliberateClick(): (event: MouseEvent, action: () => void) => void {
  const shownAt = useRef(Infinity)
  useEffect(() => {
    // 过两帧才真的画出来，从那时候数。电脑慢、画得晚时，卡着的那几下都排在后面等着。
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => { shownAt.current = performance.now() })
    })
    return () => cancelAnimationFrame(frame)
  }, [])
  return (event, action) => {
    if (!isRepeatedClick(event) && event.timeStamp - shownAt.current >= doubleClickMilliseconds) action()
  }
}
