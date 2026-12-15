import { describe, expect, it, vi } from 'vitest'
import { createEmptyWorkflow, type PersistedWorkflowSequence } from '../model'
import { parseWorkflowFile, serializeWorkflow } from '../persistence/workflow-serializer'
import { maximumWorkflowNodes, maximumWorkflowEdges } from '../persistence/workflow-schema'
import { maximumWorkflowSequences } from '../persistence/timeline-schema'
import { buildDirectorStoryboardPlan, validateDirectorAppend } from './director-storyboard'
import { createTimelineStore } from './timeline-store'

function sequences(count: number): PersistedWorkflowSequence[] {
  return Array.from({ length: count }, (_, i) => ({ id: 'seq-' + i, name: '已有序列', aspectRatio: '16:9', fps: 24, clips: [] }))
}

// Four written sentences give every shot its own subtitle, so each layer's IDs are all exercised.
const first = buildDirectorStoryboardPlan({ idea: '归途。雨停了。窗里亮着灯。门开了。' })
const blank = createEmptyWorkflow('保留项目')

describe('storyboard append is a single edit, never a project hydration', () => {
  it('does not replace a valid document or lose its undo/redo history on invalid load', () => {
    const store = createTimelineStore(sequences(maximumWorkflowSequences), 'seq-2')
    store.renameSequence('seq-0', '已经修改')
    store.renameSequence('seq-1', '待重做')
    store.undo()
    const before = store.getSnapshot(), listener = vi.fn()
    store.subscribe(listener)
    expect(() => store.loadPersisted([...before.sequences, first.sequence], first.sequence.id)).toThrow()
    expect(store.getSnapshot()).toBe(before)
    expect(listener).not.toHaveBeenCalled()
    expect(store.redo()).toBe(true)
  })

  it('admits #16, rejects #17 before touching the graph or notifying a save, and restores #15 on undo', () => {
    const store = createTimelineStore(sequences(15), 'seq-2')
    store.renameSequence('seq-0', '先前修改')
    const original = store.toPersisted(), commitGraph = vi.fn(), save = vi.fn()
    store.subscribe(save)
    store.appendSequence(first.sequence, commitGraph)
    const full = store.getSnapshot()
    expect(full.sequences).toHaveLength(16)
    expect(full.activeSequenceId).toBe(first.sequence.id)
    expect(full.historyDepth).toBe(2)
    expect(commitGraph).toHaveBeenCalledOnce()
    expect(save).toHaveBeenCalledOnce()
    expect(() => store.appendSequence({ ...first.sequence, id: 'extra' }, commitGraph)).toThrow(/16/)
    expect(commitGraph).toHaveBeenCalledOnce()
    expect(save).toHaveBeenCalledOnce()
    expect(store.getSnapshot()).toBe(full)
    expect(store.undo()).toBe(true)
    expect(store.toPersisted()).toEqual(original)
    expect(store.redo()).toBe(true)
    expect(store.getSnapshot().sequences).toEqual(full.sequences)
  })

  it('keeps every earlier sequence, edge, orphaned source and media-layer ID reserved', () => {
    const second = buildDirectorStoryboardPlan({ idea: '同画幅。再走一段。转过街角。停在门前。', aspectRatio: first.sequence.aspectRatio,
      existingSequences: [first.sequence], existingEdgeIds: first.edges.map((edge) => edge.id) })
    function ids(plan: typeof first) {
      return [plan.sequence.id, ...plan.sequence.clips.flatMap((clip) => [clip.sourceNodeId, clip.id]),
        ...plan.edges.map((edge) => edge.id), ...plan.sequence.subtitles!.map((sub) => sub.id),
        ...plan.sequence.audioClips!.map((audio) => audio.id)]
    }
    expect(ids(second).filter((id) => ids(first).includes(id))).toEqual([])
    expect(second.sequence.subtitles?.map((sub) => sub.clipId)).toEqual(second.sequence.clips.map((clip) => clip.id))
    const store = createTimelineStore([first.sequence])
    store.appendSequence(second.sequence, (next) => validateDirectorAppend(blank, second.nodes, second.edges, next))
    const restored = parseWorkflowFile(serializeWorkflow({ ...blank, nodes: second.nodes, edges: second.edges, ...store.toPersisted() }))
    expect(restored?.sequences).toEqual([first.sequence, second.sequence])
  })

  it('rechecks orphaned sources and every layer when the timeline changed after planning', () => {
    const template = first.sequence
    const other = buildDirectorStoryboardPlan({ idea: '再剪辑', existingSequences: [template] }).sequence
    for (const existing of [
      { ...other, clips: other.clips.map((clip, i) => i ? clip : { ...clip, sourceNodeId: template.clips[0].sourceNodeId }) },
      { ...other, subtitles: template.subtitles },
      { ...other, audioClips: template.audioClips },
    ]) {
      const store = createTimelineStore([existing], existing.id)
      const before = store.getSnapshot(), save = vi.fn()
      store.subscribe(save)
      expect(() => store.appendSequence(template, (next) =>
        validateDirectorAppend(blank, first.nodes, first.edges, next))).toThrow()
      expect(store.getSnapshot()).toBe(before)
      expect(save).not.toHaveBeenCalled()
    }
  })

  it('rejects malformed, stale, over-capacity and failed graph proposals without consuming a history step', () => {
    const store = createTimelineStore(sequences(1))
    store.createSequence({ name: '保留重做' })
    store.undo()
    const before = store.getSnapshot(), save = vi.fn(), graph = vi.fn()
    store.subscribe(save)
    expect(() => store.appendSequence({ ...first.sequence, id: 'seq-0' }, graph)).toThrow()
    expect(() => store.appendSequence({ ...first.sequence, clips: [...first.sequence.clips, first.sequence.clips[0]] }, graph)).toThrow()
    expect(graph).not.toHaveBeenCalled()
    for (const current of [
      { ...blank, nodes: [first.nodes[1]] },
      { ...blank, edges: [first.edges[0]] },
      { ...blank, nodes: Array(maximumWorkflowNodes).fill(first.nodes[1]) },
      { ...blank, edges: Array(maximumWorkflowEdges).fill(first.edges[0]) },
    ]) {
      expect(() => store.appendSequence(first.sequence, (next) => validateDirectorAppend(current, first.nodes, first.edges, next))).toThrow()
    }
    expect(() => store.appendSequence(first.sequence, () => { throw new Error('只读') })).toThrow(/只读/)
    expect(store.getSnapshot()).toBe(before)
    expect(save).not.toHaveBeenCalled()
    expect(store.redo()).toBe(true)
  })
})
