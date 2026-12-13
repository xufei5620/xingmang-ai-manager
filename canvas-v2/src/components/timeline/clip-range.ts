import type { PersistedTimelineClip } from '../../model'
import { maximumTimelineSeconds } from '../../persistence/timeline-schema'
import { minimumTimelineClipDurationSeconds as minimum, snapTimelineTime } from '../../timeline/timeline-store'

export type ClipGesture = 'in' | 'out' | 'slip' | 'move'
export type ClipRange = Pick<PersistedTimelineClip, 'startSeconds' | 'durationSeconds' | 'trimInSeconds' | 'trimOutSeconds'>

function seconds(value: number) {
  return Math.round(value * 1000) / 1000
}

/** The inspector and handles edit the same slot, leaving other tracks and intentional gaps in place. */
export function clipEditBounds(clips: readonly PersistedTimelineClip[], clip: PersistedTimelineClip) {
  const { startSeconds: start, durationSeconds: length, trimInSeconds: from, trimOutSeconds: to } = clip
  const end = seconds(start + length)
  const limit = clip.sourceDurationSeconds ?? to
  let left = 0
  let right = maximumTimelineSeconds
  // Persisted clips need not be sorted.
  for (const item of clips) {
    if (item.id === clip.id) continue
    if (item.startSeconds < start) left = Math.max(left, seconds(item.startSeconds + item.durationSeconds))
    else right = Math.min(right, item.startSeconds)
  }
  // Preserve existing last-frame holds. A longer slot must not invent new source frames.
  const maxEnd = Math.min(right, Math.max(end, seconds(start + limit - from)))
  const latestIn = seconds(start + Math.min(length, to - from) - minimum)
  return {
    left, right, end, limit, maxEnd,
    earliestIn: Math.max(left, seconds(start - from)), latestIn,
    movableTo: seconds(right - length),
    locked: start < left || end > right || length < minimum || to <= from || to > limit,
  }
}

export function editClipRange(
  clips: readonly PersistedTimelineClip[], clip: PersistedTimelineClip,
  gesture: ClipGesture, offset: number, fps?: number, snapDistance = 0, playhead?: number,
): ClipRange | null {
  if (!Number.isFinite(offset) || !offset || (fps !== undefined && (!Number.isFinite(fps) || fps <= 0))) return null
  const { startSeconds: start, durationSeconds: length, trimInSeconds: from, trimOutSeconds: to } = clip
  const { left, right, end, limit, earliestIn, latestIn, movableTo, maxEnd, locked } = clipEditBounds(clips, clip)
  if (locked || !clips.includes(clip)) return null
  const edge = gesture === 'slip' ? from : gesture === 'out' ? end : start
  // Use the absolute frame, so a run of one-frame edits does not accumulate millisecond rounding.
  const raw = fps ? Math.round((edge + offset) * fps) / fps : edge + offset
  if (gesture === 'slip') {
    const shift = seconds(Math.min(limit - to, Math.max(-from, raw - from)))
    if (!shift) return null
    return { startSeconds: start, durationSeconds: length, trimInSeconds: seconds(from + shift), trimOutSeconds: seconds(to + shift) }
  }

  const targets = [left, right, ...(playhead === undefined ? [] : [playhead])]
  if (gesture === 'move') targets.push(movableTo)
  const proposed = snapDistance > 0 ? snapTimelineTime(raw, targets, snapDistance).timeSeconds : raw
  const low = gesture === 'out' ? seconds(start + minimum) : gesture === 'in' ? earliestIn : left
  const high = gesture === 'out' ? maxEnd : gesture === 'move' ? movableTo : latestIn
  if (high < low || edge < low || edge > high) return null
  const next = seconds(Math.max(low, Math.min(proposed, high)))
  if (next === seconds(edge)) return null
  if (gesture === 'move') return { startSeconds: next, durationSeconds: length, trimInSeconds: from, trimOutSeconds: to }
  if (gesture === 'in') {
    return { startSeconds: next, durationSeconds: seconds(end - next), trimInSeconds: seconds(from + next - start), trimOutSeconds: to }
  }
  const duration = seconds(next - start)
  const trimOut = duration < length ? Math.min(to, from + duration) : Math.min(limit, from + duration)
  return { startSeconds: start, durationSeconds: duration, trimInSeconds: from, trimOutSeconds: seconds(trimOut) }
}
