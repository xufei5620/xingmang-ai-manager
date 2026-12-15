import { describe, expect, it } from 'vitest'
import { createPlaybackStore } from '../../timeline/playback-store'
import { adaptPlaybackStoreToController, createLocalTimelinePlaybackController, formatTimecode } from './timeline-dock-types'
import { checkTimelineAppend, createTimelineStore } from '../../timeline/timeline-store'
import { editClipRange } from './clip-range'

const clip = { id: 'main', label: '雨过山林', mediaKind: 'video' as const, startSeconds: 2, durationSeconds: 3,
  sourceDurationSeconds: 6, trimInSeconds: 1, trimOutSeconds: 4, gain: 1, muted: false }
const clips = [{ ...clip, id: 'first', startSeconds: 0, durationSeconds: 1.5 }, clip, { ...clip, id: 'last', startSeconds: 6 }]

describe('non-ripple edits in the cut view', () => {
  it('bounds edges by neighbouring shots and the source, with a real minimum duration', () => {
    expect(editClipRange(clips, clip, 'in', -20, 24)).toEqual({ startSeconds: 1.5, durationSeconds: 3.5, trimInSeconds: 0.5, trimOutSeconds: 4 })
    expect(editClipRange(clips, clip, 'out', 4, 24)).toMatchObject({ durationSeconds: 4, trimOutSeconds: 5 })
    expect(editClipRange(clips, clip, 'out', -10, 24)).toMatchObject({ durationSeconds: 0.2, trimOutSeconds: 1.2 })
    expect(editClipRange(clips, clip, 'slip', 5, 24)).toEqual({ startSeconds: 2, durationSeconds: 3, trimInSeconds: 3, trimOutSeconds: 6 })
    expect(editClipRange(clips, clip, 'move', 2, 24)).toMatchObject({ startSeconds: 3, trimInSeconds: 1 })
    expect(editClipRange(clips, clip, 'in', NaN, 24)).toBeNull()
  })
  it('uses the frame clock, snapping only within the magnetic radius and without altering holds', () => {
    expect(editClipRange(clips, clip, 'out', .46, 24, .06, 5.5)?.durationSeconds).toBe(3.5)
    expect(editClipRange(clips, clip, 'out', .46, 24, 0, 5.5)?.durationSeconds).toBe(3.458)
    const short = { ...clip, trimOutSeconds: 2, sourceDurationSeconds: 2 }
    expect(editClipRange([short], short, 'out', 1, 24)).toBeNull()
    expect(editClipRange([short], short, 'out', -.5, 24)).toMatchObject({ durationSeconds: 2.5, trimOutSeconds: 2 })
    expect(editClipRange([short], short, 'in', .9, 24)).toMatchObject({ startSeconds: 2.8, trimInSeconds: 1.8 })
  })
  it('persists the edit once, invalidates the export and leaves other tracks, IDs and gaps alone', () => {
    const seq = { id: 'seq', name: '主片', aspectRatio: '16:9' as const, fps: 24, clips, exportedAssetId: 'A'.repeat(43),
      subtitles: [{ id: 'one', text: '雾气', startSeconds: 5, durationSeconds: 2 }] }
    const store = createTimelineStore([seq], seq.id)
    const before = store.toPersisted()
    const patch = editClipRange(clips, clip, 'in', .75, 24)!
    expect(store.editClip(clip.id, patch)).toBe(true)
    expect(store.editClip(clip.id, patch)).toBe(false)
    expect(store.editClip(clip.id, { label: '  ' })).toBe(false)
    expect(store.editClip(clip.id, { startSeconds: 0 })).toBe(false)
    const after = store.getSnapshot().activeSequence!
    expect(after.exportedAssetId).toBeUndefined()
    expect(after.clips[1]).toMatchObject({ ...patch, id: clip.id })
    expect(after.clips[2]).toEqual(before.sequences![0].clips[2])
    expect(after.subtitles).toEqual(before.sequences![0].subtitles)
    expect(store.undo()).toBe(true)
    expect(store.toPersisted()).toEqual(before)
    expect(store.undo()).toBe(false)
  })

  it('keeps an absolute frame clock across repeated edits and steps in both playback controllers', () => {
    const store = createPlaybackStore({ durationSeconds: 12 })
    const controllers = [createLocalTimelinePlaybackController(() => 12), adaptPlaybackStoreToController(store)]
    for (const controller of controllers) {
      for (const fps of [24, 25, 30, 60]) {
        controller.seek(0)
        for (let frame = 1; frame <= fps; frame++) {
          controller.stepFrame(1, fps)
          expect(controller.getTime()).toBe(Math.round(frame * 1000 / fps) / 1000)
          expect(formatTimecode(controller.getTime(), fps)).toBe(frame === fps ? '00:01:00' : '00:00:' + String(frame).padStart(2, '0'))
        }
        controller.stepFrame(-10, fps)
        expect(controller.getTime()).toBe(Math.round((fps - 10) * 1000 / fps) / 1000)
      }
    }
    let current = clip
    for (let frame = 0; frame < 24; frame++) {
      current = { ...current, ...editClipRange([current], current, 'in', 1 / 24, 24) }
    }
    expect(current).toMatchObject({ startSeconds: 3, trimInSeconds: 2, durationSeconds: 2 })
  })

  it('splits and appends without rippling an existing gap, or cutting into a held frame', () => {
    const subtitle = { id: 'one', text: '雾气', startSeconds: 7, durationSeconds: 1, clipId: 'last' }
    const seq = { id: 'seq', name: '主片', aspectRatio: '16:9' as const, fps: 24, clips,
      subtitles: [subtitle], audioClips: [{ id: 'm', label: '旁白', track: 'a1-voice' as const, startSeconds: 4, durationSeconds: 2, gain: 1 }] }
    const store = createTimelineStore([seq], seq.id)
    expect(store.splitClipAt(clip.id, 3.5)?.map(c => c.startSeconds)).toEqual([2, 3.5])
    store.addClipFromNode({ label: '归途', mediaKind: 'video', durationSeconds: 2 })
    const after = store.getSnapshot().activeSequence!
    expect(after.clips.map(c => c.startSeconds)).toEqual([0, 2, 3.5, 6, 9])
    expect(after.subtitles).toEqual([subtitle])
    expect(after.audioClips).toEqual(seq.audioClips)
    const short = { ...clip, trimOutSeconds: 2, sourceDurationSeconds: 2 }
    const held = createTimelineStore([{ ...seq, clips: [short] }], seq.id)
    expect(held.splitClipAt(clip.id, 3.5)).toBeNull()
    expect(held.splitClipAt(clip.id, NaN)).toBeNull()
    expect(held.undo()).toBe(false)
  })
})

it('preflights an entire selection against the last actual end before any item is appended', () => {
  const tail = { ...clip, startSeconds: 86395, durationSeconds: 2 }
  expect(checkTimelineAppend([tail, clip], [1.5, 1.5])).toBe(86397)
  expect(() => checkTimelineAppend([tail, clip], [1.5, 1.501])).toThrow(/长度上限/)
  expect(() => checkTimelineAppend([tail], [3, .01])).toThrow(/长度上限/)
  expect(() => checkTimelineAppend([], Array(257).fill(1))).toThrow(/256/)
})
