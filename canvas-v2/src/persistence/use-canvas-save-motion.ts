import { useEffect, useMemo, useState } from 'react'
import type { NodeChange } from '@xyflow/react'

// Only defer the automatic readers. Explicit saves, pagehide and project switches
// always have access to the newest revision, even before pointerup.
export function createCanvasSaveMotion(defer: (active: boolean) => void) {
  let checkpoint: ReturnType<typeof setTimeout> | undefined
  function dispose() {
    if (checkpoint !== undefined) clearTimeout(checkpoint)
    checkpoint = undefined
  }
  function finish() {
    if (checkpoint === undefined) return
    dispose()
    defer(false)
  }
  function track(changes: readonly NodeChange[]) {
    let active: boolean | undefined
    for (const change of changes) {
      if (change.type === 'position') active = change.dragging === true
      else if (change.type === 'dimensions' && change.resizing !== undefined) active = change.resizing
      else if (change.type === 'remove' || change.type === 'add' || change.type === 'replace') return finish()
      if (active) break
    }
    if (active === false) return finish()
    if (!active || checkpoint !== undefined) return
    // Do not postpone this timer on each frame. Long gestures and a missing
    // final pointer event must both reach a local draft checkpoint.
    checkpoint = setTimeout(finish, 800)
    defer(true)
  }
  return { track, finish, dispose }
}

export function useCanvasSaveMotion(epoch: number) {
  const [pending, setPending] = useState<number | null>(null)
  const motion = useMemo(() => createCanvasSaveMotion((active) => setPending(active ? epoch : null)), [epoch])
  useEffect(() => {
    window.addEventListener('blur', motion.finish)
    window.addEventListener('pointercancel', motion.finish)
    return () => {
      motion.dispose()
      window.removeEventListener('blur', motion.finish)
      window.removeEventListener('pointercancel', motion.finish)
    }
  }, [motion])
  return { deferMotionSave: pending === epoch, trackSaveMotion: motion.track, finishSaveMotion: motion.finish }
}
