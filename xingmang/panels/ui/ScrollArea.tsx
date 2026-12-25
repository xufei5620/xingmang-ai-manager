import { useEffect, useRef, useState, type PointerEvent, type ReactNode, type RefObject } from 'react'
import { classNames } from './class-names'

interface ScrollAreaProps {
  children: ReactNode
  viewRef?: RefObject<HTMLDivElement | null>
}

interface Thumb {
  top: number
  height: number
}

const inset = 4

/** 系统自带的滚动条在 Windows 上占宽度，会把居中的内容往左推，所以自己画一个浮着的。 */
export function ScrollArea({ children, viewRef }: ScrollAreaProps) {
  const ownRef = useRef<HTMLDivElement>(null)
  const view = viewRef ?? ownRef
  const [thumb, setThumb] = useState<Thumb | null>(null)
  const [dragging, setDragging] = useState(false)

  useEffect(() => {
    const element = view.current
    if (!element) return undefined
    function measure() {
      if (!element) return
      const { clientHeight, scrollHeight, scrollTop } = element
      if (scrollHeight <= clientHeight + 1) return setThumb(null)
      const track = clientHeight - inset * 2
      const height = Math.max(36, track * clientHeight / scrollHeight)
      setThumb({ height, top: inset + (track - height) * scrollTop / (scrollHeight - clientHeight) })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    if (element.firstElementChild) observer.observe(element.firstElementChild)
    element.addEventListener('scroll', measure, { passive: true })
    return () => {
      observer.disconnect()
      element.removeEventListener('scroll', measure)
    }
  }, [view])

  function drag(event: PointerEvent<HTMLDivElement>) {
    const element = view.current
    if (!element || !thumb) return
    event.preventDefault()
    const handle = event.currentTarget
    const startY = event.clientY
    const startScroll = element.scrollTop
    const ratio = (element.scrollHeight - element.clientHeight) / (element.clientHeight - inset * 2 - thumb.height)
    function move(moved: globalThis.PointerEvent) {
      if (element) element.scrollTop = startScroll + (moved.clientY - startY) * ratio
    }
    function stop() {
      handle.removeEventListener('pointermove', move)
      setDragging(false)
    }
    setDragging(true)
    handle.setPointerCapture(event.pointerId)
    handle.addEventListener('pointermove', move)
    handle.addEventListener('lostpointercapture', stop, { once: true })
  }

  return (
    <div className="xm-scroll">
      <div className="xm-scroll-view" ref={view}><div>{children}</div></div>
      {thumb && <div className={classNames('xm-scroll-thumb', dragging && 'dragging')} style={{ top: thumb.top, height: thumb.height }} onPointerDown={drag} />}
    </div>
  )
}
