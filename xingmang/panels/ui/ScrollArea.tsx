import { useEffect, useRef, useState, type PointerEvent, type ReactNode, type RefObject } from 'react'
import { classNames } from './class-names'

interface ScrollAreaProps {
  children: ReactNode
  viewRef?: RefObject<HTMLDivElement | null>
  /** 内容超出可视区时短暂显示滑块再淡出，提醒下方还有可滚动内容。 */
  flashOnOverflow?: boolean
  flashKey?: string
}

interface Thumb {
  top: number
  height: number
}

const inset = 4
const flashDurationMs = 1200

/** 系统自带的滚动条在 Windows 上占宽度，会把居中的内容往左推，所以自己画一个浮着的。 */
export function ScrollArea({ children, viewRef, flashOnOverflow = false, flashKey }: ScrollAreaProps) {
  const ownRef = useRef<HTMLDivElement>(null)
  const view = viewRef ?? ownRef
  const [thumb, setThumb] = useState<Thumb | null>(null)
  const [dragging, setDragging] = useState(false)
  const [hintVisible, setHintVisible] = useState(false)
  const hadOverflowRef = useRef(false)
  const lastFlashedKeyRef = useRef<string | undefined>(undefined)
  const flashTimerRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    const element = view.current
    if (!element) return undefined
    function clearFlashTimer() {
      if (flashTimerRef.current !== undefined && typeof window !== 'undefined') {
        window.clearTimeout(flashTimerRef.current)
        flashTimerRef.current = undefined
      }
    }
    function triggerFlash() {
      clearFlashTimer()
      setHintVisible(true)
      if (typeof window !== 'undefined') {
        flashTimerRef.current = window.setTimeout(() => {
          flashTimerRef.current = undefined
          setHintVisible(false)
        }, flashDurationMs)
      }
    }
    function measure() {
      if (!element) return
      const { clientHeight, scrollHeight, scrollTop } = element
      if (scrollHeight <= clientHeight + 1) {
        hadOverflowRef.current = false
        clearFlashTimer()
        setHintVisible(false)
        setThumb(null)
        return
      }
      const track = clientHeight - inset * 2
      const height = Math.max(36, track * clientHeight / scrollHeight)
      setThumb({ height, top: inset + (track - height) * scrollTop / (scrollHeight - clientHeight) })
      if (flashOnOverflow && (!hadOverflowRef.current || lastFlashedKeyRef.current !== flashKey)) {
        hadOverflowRef.current = true
        lastFlashedKeyRef.current = flashKey
        triggerFlash()
      }
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    if (element.firstElementChild) observer.observe(element.firstElementChild)
    element.addEventListener('scroll', measure, { passive: true })
    return () => {
      clearFlashTimer()
      observer.disconnect()
      element.removeEventListener('scroll', measure)
    }
  }, [flashKey, flashOnOverflow, view])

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
      {thumb && <div className={classNames('xm-scroll-thumb', dragging && 'dragging', hintVisible && 'visible')} style={{ top: thumb.top, height: thumb.height }} onPointerDown={drag} />}
    </div>
  )
}
