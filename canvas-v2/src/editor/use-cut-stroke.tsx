import { useImperativeHandle, useLayoutEffect, useRef, useState, type PointerEvent, type Ref } from 'react'
import { trackCutStroke } from './cut-stroke'
import type { Point } from './cut-gesture'

type DrawStroke = (path: string) => void

// 隔离逐帧更新，拖动时不触发整张画布重新渲染。
export function CutStrokePreview({ drawRef }: { drawRef: Ref<DrawStroke> }) {
  const [path, setPath] = useState('')
  useImperativeHandle(drawRef, () => setPath, [])
  return path ? <svg className="canvas-cut-stroke" aria-hidden="true"><path d={path} /></svg> : null
}

interface CutStrokeOptions {
  scope: string | null
  current(): boolean
  toFlow(point: Point): Point
  finish(stroke: readonly Point[]): void
}

export function useCutStroke(options: CutStrokeOptions) {
  const cutPreviewRef = useRef<DrawStroke | null>(null)
  const cancel = useRef<(() => void) | null>(null)
  const latest = useRef(options)
  useLayoutEffect(() => { latest.current = options })
  useLayoutEffect(() => () => cancel.current?.(), [options.scope])

  function beginCutStroke(event: PointerEvent<HTMLDivElement>) {
    if ((!event.ctrlKey && !event.metaKey) || event.button !== 0 || cancel.current) return
    if (!(event.target instanceof Element) || !event.target.classList.contains('react-flow__pane')) return
    if (options.scope === null || !options.current()) return
    event.preventDefault()
    event.stopPropagation()
    const pane = event.target, pointerId = event.pointerId
    // Pointer capture keeps an out-of-window release attached to the pane.
    // Window listeners also handle hosts without native pointer capture.
    try { pane.setPointerCapture(pointerId) } catch { /* The window still owns the gesture. */ }
    cancel.current = trackCutStroke(event, {
      current: options.current,
      toFlow: (point) => latest.current.toFlow(point),
      draw: (path) => cutPreviewRef.current?.(path),
      finish: (stroke) => latest.current.finish(stroke),
      ended() {
        cancel.current = null
        cutPreviewRef.current?.('')
        if (pane.hasPointerCapture?.(pointerId)) pane.releasePointerCapture(pointerId)
      },
    })
  }
  return { beginCutStroke, cutPreviewRef }
}
