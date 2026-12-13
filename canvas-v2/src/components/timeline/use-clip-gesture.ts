import { useCallback, useLayoutEffect, useRef, type KeyboardEvent, type PointerEvent } from 'react'
import { editClipRange, type ClipGesture, type ClipRange } from './clip-range'
import type { PersistedTimelineClip, TimelinePlaybackController } from './timeline-dock-types'

interface Gesture {
  target: HTMLElement
  pointer: number
  x: number
  clip: PersistedTimelineClip
  mode: ClipGesture
  moved: boolean
  preview: ClipRange | null
}

/** A captured gesture owns only its visual preview. Persistent history changes once on release. */
export function useClipGesture(
  clips: readonly PersistedTimelineClip[], fps: number, pixels: number, magnetic: boolean,
  playback: TimelinePlaybackController, commit?: (id: string, range: ClipRange) => void,
) {
  const active = useRef<Gesture | null>(null)
  // Pointer capture retargets the trailing click to the clip. It must not seek,
  // reselect the graph or split a second time after a completed/cancelled drag.
  const ignoreClick = useRef(false)
  const cancel = useCallback(function cancel() {
    const drag = active.current
    if (!drag) return
    active.current = null
    window.removeEventListener('blur', cancel)
    ignoreClick.current = drag.moved || drag.mode === 'in' || drag.mode === 'out'
    const el = drag.target
    el.style.removeProperty('--edit-left')
    el.style.removeProperty('--edit-width')
    delete el.dataset.edit
    if (el.hasPointerCapture(drag.pointer)) el.releasePointerCapture(drag.pointer)
  }, [])
  useLayoutEffect(() => cancel, [cancel, clips, fps, pixels, playback, commit])

  function begin(e: PointerEvent<HTMLDivElement>, clip: PersistedTimelineClip, mode: ClipGesture) {
    if (!e.isPrimary || e.button !== 0 || active.current) return
    ignoreClick.current = false
    if (!commit) return
    e.stopPropagation()
    if (mode !== 'move') playback.pause()
    const target = e.currentTarget
    target.setPointerCapture(e.pointerId)
    active.current = { target, pointer: e.pointerId, x: e.clientX, clip, mode, moved: false, preview: null }
    window.addEventListener('blur', cancel)
  }

  function move(e: PointerEvent<HTMLDivElement>) {
    const drag = active.current
    if (!drag || drag.pointer !== e.pointerId) return
    const dx = e.clientX - drag.x
    if (!drag.moved) {
      if (Math.abs(dx) < 3) return
      drag.moved = true
      if (drag.mode === 'move') playback.pause()
    }
    const range = Math.abs(dx) < 3 ? null : editClipRange(clips, drag.clip, drag.mode,
      dx / pixels, fps, magnetic && !e.altKey ? 6 / pixels : 0, playback.getTime())
    drag.preview = range
    const el = drag.target
    const frame = range ?? drag.clip
    el.style.setProperty('--edit-left', frame.startSeconds * pixels + 'px')
    el.style.setProperty('--edit-width', frame.durationSeconds * pixels + 'px')
    el.dataset.edit = drag.mode === 'slip'
      ? '入点 ' + frame.trimInSeconds.toFixed(2) + ' 秒'
      : drag.mode === 'move' ? '起始 ' + frame.startSeconds.toFixed(2) + ' 秒'
        : '时长 ' + frame.durationSeconds.toFixed(2) + ' 秒'
  }

  function end(e: PointerEvent<HTMLDivElement>) {
    const drag = active.current
    if (!drag || drag.pointer !== e.pointerId) return
    move(e)
    cancel()
    if (!drag.preview) return false
    commit?.(drag.clip.id, drag.preview)
    return true
  }

  function key(e: KeyboardEvent<HTMLElement>, clip: PersistedTimelineClip, mode: ClipGesture) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    e.stopPropagation()
    const frames = (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 10 : 1)
    const range = editClipRange(clips, clip, mode, frames / fps, fps)
    if (range) {
      playback.pause()
      commit?.(clip.id, range)
    }
  }
  function consumeClick() {
    const ignore = ignoreClick.current
    ignoreClick.current = false
    return ignore
  }

  return { begin, move, end, cancel, key, consumeClick }
}
