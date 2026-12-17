import { strokePath, type Point } from './cut-gesture'

type CutPointer = Pick<PointerEvent, 'pointerId' | 'clientX' | 'clientY'>

interface CutStrokeCallbacks {
  current(): boolean
  toFlow(point: Point): Point
  draw(path: string): void
  finish(stroke: readonly Point[]): void
  ended(): void
}

// 只在预览时合并刷新。每个采样点立即换算成画布坐标，抬起时连同最后一段一起命中测试。
export function trackCutStroke(start: CutPointer, callbacks: CutStrokeCallbacks) {
  const pointerId = start.pointerId
  const stroke: Point[] = [callbacks.toFlow({ x: start.clientX, y: start.clientY })]
  let frame: number | null = null
  let path = '', drawn = 0, ended = false

  function cancel() {
    if (ended) return
    ended = true
    window.removeEventListener('pointermove', onMove, true)
    window.removeEventListener('pointerup', onUp, true)
    window.removeEventListener('pointercancel', onCancel, true)
    window.removeEventListener('lostpointercapture', onCancel, true)
    window.removeEventListener('blur', cancel)
    if (frame !== null) window.cancelAnimationFrame(frame)
    callbacks.ended()
  }
  function onCancel(event: PointerEvent) {
    if (event.pointerId === pointerId) cancel()
  }
  function append(event: CutPointer) {
    const point = callbacks.toFlow({ x: event.clientX, y: event.clientY })
    const last = stroke[stroke.length - 1]
    if (last.x !== point.x || last.y !== point.y) stroke.push(point)
  }
  function draw() {
    frame = null
    if (ended || !callbacks.current()) return cancel()
    path += strokePath(stroke, drawn)
    drawn = stroke.length
    callbacks.draw(path)
  }
  function onMove(event: PointerEvent) {
    if (ended || event.pointerId !== pointerId) return
    if (!callbacks.current()) return cancel()
    for (const sample of event.getCoalescedEvents?.() ?? []) append(sample)
    append(event)
    if (frame === null && stroke.length > Math.max(1, drawn)) frame = window.requestAnimationFrame(draw)
  }
  function onUp(event: PointerEvent) {
    if (ended || event.pointerId !== pointerId) return
    if (!callbacks.current()) return cancel()
    append(event)
    cancel()
    if (stroke.length > 1) callbacks.finish(stroke)
  }
  window.addEventListener('pointermove', onMove, true)
  window.addEventListener('pointerup', onUp, true)
  window.addEventListener('pointercancel', onCancel, true)
  window.addEventListener('lostpointercapture', onCancel, true)
  window.addEventListener('blur', cancel)
  return cancel
}
