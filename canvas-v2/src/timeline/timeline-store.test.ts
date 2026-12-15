import { describe, expect, it, vi } from 'vitest'
import {
  computeClipShortfallGap,
  createTimelineStore,
  maximumTimelineHistoryDepth,
  snapTimelineTime,
} from './timeline-store'

const assetA = 'A'.repeat(43)
const assetB = 'B'.repeat(43)
const assetC = 'C'.repeat(43)

describe('createTimelineStore (OpenCut structural store)', () => {
  it('manages multiple sequences (16:9 / 9:16) and bidirectional Live Link node lookup', () => {
    const store = createTimelineStore()
    const main = store.createSequence({ id: 'seq-16x9', name: '主成片 (16:9)', aspectRatio: '16:9', fps: 24 })
    const clip1 = store.addClipFromNode({
      id: 'clip-1',
      sourceNodeId: 'node-shot-1',
      takeId: 'T1',
      assetId: assetA,
      mediaKind: 'video',
      label: '镜头 1',
      durationSeconds: 4,
    })
    const clip2 = store.addClipFromNode({
      id: 'clip-2',
      sourceNodeId: 'node-shot-2',
      takeId: 'T1',
      assetId: assetB,
      mediaKind: 'video',
      label: '镜头 2',
      durationSeconds: 5,
    })

    expect(clip1.startSeconds).toBe(0)
    expect(clip2.startSeconds).toBe(4)
    expect(store.getSnapshot().totalDurationSeconds).toBe(9)
    expect(store.findClipsBySourceNodeId('node-shot-1').map((c) => c.id)).toEqual(['clip-1'])
    expect(store.getLinkedNodeId('clip-2')).toBe('node-shot-2')

    const vertical = store.createSequence({ id: 'seq-9x16', name: '短视频预告 (9:16)', aspectRatio: '9:16', fps: 30 })
    expect(store.getSnapshot().activeSequence?.id).toBe(vertical.id)
    expect(store.getSnapshot().activeSequence?.aspectRatio).toBe('9:16')

    expect(store.setActiveSequence(main.id)).toBe(true)
    expect(store.getSnapshot().activeSequence?.clips).toHaveLength(2)
  })

  it('preserves slot duration on take switches and computes/closes trailing shortfall gaps', () => {
    const store = createTimelineStore()
    store.createSequence({ id: 'seq-1', name: '主成片' })
    store.addClipFromNode({
      id: 'clip-1',
      sourceNodeId: 'node-1',
      takeId: 'T1',
      assetId: assetA,
      mediaKind: 'video',
      label: '镜头 1',
      durationSeconds: 4,
      sourceDurationSeconds: 4,
      linkMode: 'slot-preserving',
    })
    store.addClipFromNode({
      id: 'clip-2',
      sourceNodeId: 'node-2',
      takeId: 'T1',
      assetId: assetB,
      mediaKind: 'video',
      label: '镜头 2',
      durationSeconds: 5,
    })
    store.addSubtitle({ id: 'sub-2', clipId: 'clip-2', text: '第二镜字幕', startSeconds: 4, durationSeconds: 5 })

    // Longer take keeps the 4s slot so clip-2 stays at 4s.
    const longer = store.switchClipTake('clip-1', { takeId: 'T2', assetId: assetC, durationSeconds: 7 })
    expect(longer?.durationSeconds).toBe(4)
    expect(longer?.sourceDurationSeconds).toBe(7)
    expect(longer?.trimOutSeconds).toBe(4)
    expect(computeClipShortfallGap(longer!)).toEqual({ hasGap: false, playableDurationSeconds: 4, gapSeconds: 0 })
    expect(store.getSnapshot().activeSequence?.clips[1].startSeconds).toBe(4)

    // Shorter take (2.5s in a 4s slot) leaves a 1.5s trailing shortfall gap without pushing clip-2.
    const shorter = store.switchClipTake('clip-1', { takeId: 'T3', assetId: assetA, durationSeconds: 2.5 })
    expect(shorter?.durationSeconds).toBe(4)
    expect(computeClipShortfallGap(shorter!)).toEqual({ hasGap: true, playableDurationSeconds: 2.5, gapSeconds: 1.5 })
    expect(store.getSnapshot().activeSequence?.clips[1].startSeconds).toBe(4)

    // One-click snap-pull shrinks clip-1 to 2.5s and pulls clip-2 + its subtitle forward cleanly.
    const closed = store.closeClipShortfallGap('clip-1', 'snap-pull')
    expect(closed?.durationSeconds).toBe(2.5)
    expect(computeClipShortfallGap(closed!)).toEqual({ hasGap: false, playableDurationSeconds: 2.5, gapSeconds: 0 })
    expect(store.getSnapshot().activeSequence?.clips[1].startSeconds).toBe(2.5)
    expect(store.getSnapshot().activeSequence?.subtitles?.[0].startSeconds).toBe(2.5)
  })

  it('supports splitting, trimming, reordering, seam transitions, subtitles, audio tracks, and snapping', () => {
    const store = createTimelineStore()
    store.createSequence({ id: 'seq-1', name: '精剪' })
    store.addClipFromNode({ id: 'c1', mediaKind: 'video', label: 'A', durationSeconds: 6, sourceDurationSeconds: 8 })
    store.addClipFromNode({ id: 'c2', mediaKind: 'video', label: 'B', durationSeconds: 4, sourceDurationSeconds: 4 })

    const split = store.splitClipAt('c1', 2.5)
    expect(split).not.toBeNull()
    expect(split![0].durationSeconds).toBe(2.5)
    expect(split![1].durationSeconds).toBe(3.5)
    expect(split![1].trimInSeconds).toBe(2.5)

    // Seam transition clamps to half of the shorter adjacent clip.
    const withTransition = store.setClipTransitionOut('c1', { kind: 'dissolve', durationSeconds: 3 })
    expect(withTransition?.transitionOut).toEqual({ kind: 'dissolve', durationSeconds: 1.25 })

    // Reorder moves clip B to the front and reflows starts.
    expect(store.reorderClips(2, 0)).toBe(true)
    expect(store.getSnapshot().activeSequence?.clips.map((c) => c.id)).toEqual(['c2', 'c1', 'c1-b'])
    expect(store.getSnapshot().activeSequence?.clips.map((c) => c.startSeconds)).toEqual([0, 4, 6.5])

    // Subtitles & audio clips CRUD.
    const sub = store.addSubtitle({ text: '字幕初稿', startSeconds: 0, durationSeconds: 3, position: 'bottom', size: 'md' })
    store.updateSubtitle(sub.id, { text: '字幕已双击修改', position: 'top' })
    expect(store.getSnapshot().activeSequence?.subtitles?.[0]).toMatchObject({ text: '字幕已双击修改', position: 'top' })

    const bgm = store.addAudioClip({ track: 'a2-music', label: '背景配乐', durationSeconds: 10, gain: 0.6, fadeOutSeconds: 2 })
    store.updateAudioClip(bgm.id, { gain: 0.85, fadeOutSeconds: 2.5 })
    expect(store.getSnapshot().activeSequence?.audioClips?.[0]).toMatchObject({ gain: 0.85, fadeOutSeconds: 2.5 })

    // Magnetic snapping.
    expect(snapTimelineTime(4.08, [0, 4, 6.5], 0.15)).toEqual({ timeSeconds: 4, snapped: true, snappedTargetSeconds: 4 })
    expect(snapTimelineTime(4.5, [0, 4, 6.5], 0.15)).toEqual({ timeSeconds: 4.5, snapped: false, snappedTargetSeconds: null })
  })

  // 桌面复查 C4-19：工坊的名称、字幕改成失焦才交。交回来的跟原来一样（没改、或只多了首尾空格）时不能占撤销、不能丢掉导出。
  it('records no undo step and keeps the export when a rename or text edit changes nothing', () => {
    const store = createTimelineStore()
    store.createSequence({ id: 'seq-1', name: '雨夜 归家' })
    const sub = store.addSubtitle({ text: '字幕', startSeconds: 0, durationSeconds: 2 })
    const bgm = store.addAudioClip({ track: 'a2-music', label: '背景 配乐', durationSeconds: 4 })
    store.setSequenceExportedAsset('seq-1', assetA)
    const depth = store.getSnapshot().historyDepth
    const listener = vi.fn()
    const unsubscribe = store.subscribe(listener)

    expect(store.renameSequence('seq-1', '雨夜 归家')).toBe(true)
    expect(store.renameSequence('seq-1', '  雨夜 归家 ')).toBe(true)
    expect(store.updateSubtitle(sub.id, { text: '字幕' })).toMatchObject({ text: '字幕' })
    expect(store.updateAudioClip(bgm.id, { label: '背景 配乐 ' })).toMatchObject({ label: '背景 配乐' })
    expect(listener).not.toHaveBeenCalled()
    expect(store.getSnapshot().historyDepth).toBe(depth)
    expect(store.getSnapshot().activeSequence?.exportedAssetId).toBe(assetA)

    // An empty name is refused as before. A real rename is one step (the film is unchanged, so its
    // export stays); a real subtitle change is one more and drops the export it made stale.
    expect(store.renameSequence('seq-1', '   ')).toBe(false)
    expect(store.renameSequence('seq-1', '雨夜 归家 · 终版')).toBe(true)
    expect(store.getSnapshot().historyDepth).toBe(depth + 1)
    expect(store.getSnapshot().activeSequence).toMatchObject({ name: '雨夜 归家 · 终版', exportedAssetId: assetA })
    store.updateSubtitle(sub.id, { text: '字幕 定稿' })
    unsubscribe()
    expect(store.getSnapshot().historyDepth).toBe(depth + 2)
    expect(store.getSnapshot().activeSequence?.exportedAssetId).toBeUndefined()
    expect(store.undo()).toBe(true)
    expect(store.undo()).toBe(true)
    expect(store.getSnapshot().activeSequence).toMatchObject({ name: '雨夜 归家', exportedAssetId: assetA })
  })

  it('enforces a bounded 40-step immutable undo/redo stack and collapses drag transactions into one step', () => {
    const store = createTimelineStore()
    store.createSequence({ id: 'seq-1', name: '历史栈' })
    store.addClipFromNode({ id: 'c1', mediaKind: 'video', label: '镜头', durationSeconds: 10, sourceDurationSeconds: 10 })

    // Collapse a multi-frame trim drag into one undo entry.
    const listener = vi.fn()
    const unsubscribe = store.subscribe(listener)
    store.beginTransaction()
    store.trimClip('c1', { trimInSeconds: 0.5, trimOutSeconds: 9.5 })
    store.trimClip('c1', { trimInSeconds: 1.0, trimOutSeconds: 9.0 })
    store.trimClip('c1', { trimInSeconds: 1.5, trimOutSeconds: 8.5 })
    store.commitTransaction()
    unsubscribe()

    expect(listener).toHaveBeenCalled()
    expect(store.getSnapshot().activeSequence?.clips[0].durationSeconds).toBe(7)
    expect(store.undo()).toBe(true)
    expect(store.getSnapshot().activeSequence?.clips[0].durationSeconds).toBe(10)
    expect(store.redo()).toBe(true)
    expect(store.getSnapshot().activeSequence?.clips[0].durationSeconds).toBe(7)

    // Pushing 55 mutations retains at most 40 undo steps.
    for (let step = 1; step <= 55; step += 1) {
      store.updateClipAudio('c1', { gain: (step % 20) / 10 })
    }
    expect(store.getSnapshot().historyDepth).toBe(maximumTimelineHistoryDepth)
    let undone = 0
    while (store.undo()) undone += 1
    expect(undone).toBe(maximumTimelineHistoryDepth)
  })
})
