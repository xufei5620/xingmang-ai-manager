import { afterEach, describe, expect, it, vi } from 'vitest'
import { createEmptyWorkflow, type WorkflowFile } from '../model'
import { createCanvasSaveRevision } from './workflow-snapshot'
import { createCanvasSaveMotion } from './use-canvas-save-motion'

function workflow(x: number): WorkflowFile {
  return {
    ...createEmptyWorkflow('拖动保存'),
    nodes: [{ id: 'note', kind: 'prompt', definitionVersion: 1, data: { model: '', prompt: '保留文本', status: 'idle' }, position: { x, y: 12 } }],
  }
}

afterEach(() => vi.useRealTimers())

describe('canvas motion and saved revisions', () => {
  it('captures only the last frame and shares it with the local draft, autosave and forced readers', () => {
    vi.useFakeTimers()
    const setDeferred = vi.fn(), capture = vi.fn(workflow)
    const motion = createCanvasSaveMotion(setDeferred)
    for (let x = 0; x < 48; x++) {
      motion.track([{ type: 'position', id: 'note', dragging: true, position: { x, y: 12 } }])
      const current = createCanvasSaveRevision(() => capture(x))
      expect(current.forProject({ id: 'p' }).project.id).toBe('p')
    }
    expect(capture).not.toHaveBeenCalled()
    expect(setDeferred).toHaveBeenCalledExactlyOnceWith(true)
    motion.track([{ type: 'position', id: 'note', dragging: false }])
    const final = createCanvasSaveRevision(() => capture(48))
    const latest = final.forProject({ id: 'p' })
    expect(latest.errorMessage).toBeNull()
    expect(JSON.parse(latest.content!).nodes[0].position.x).toBe(48)
    expect(final.content).toBe(latest.content)
    expect(final.signatures).toBe(final.signatures)
    expect(capture).toHaveBeenCalledExactlyOnceWith(48)
    expect(setDeferred.mock.calls).toEqual([[true], [false]])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('returns the newest frame on pagehide or switching projects even before pointerup', () => {
    vi.useFakeTimers()
    const defer = vi.fn(), motion = createCanvasSaveMotion(defer)
    motion.track([{ type: 'position', id: 'note', dragging: true }])
    const old = createCanvasSaveRevision(() => workflow(20)).forProject('a')
    const current = createCanvasSaveRevision(() => workflow(27)).forProject('a')
    expect(JSON.parse(current.content!).nodes[0].position.x).toBe(27)
    expect(JSON.parse(old.content!).nodes[0].position.x).toBe(20)
    motion.dispose()
    vi.runAllTimers()
    expect(defer).toHaveBeenCalledExactlyOnceWith(true)
  })

  it('checkpoints long gestures, releases an interrupted resize and ignores observer measurements', () => {
    vi.useFakeTimers()
    const defer = vi.fn(), motion = createCanvasSaveMotion(defer)
    motion.track([{ type: 'dimensions', id: 'note' }])
    expect(defer).not.toHaveBeenCalled()
    for (let i = 0; i < 8; i++) {
      motion.track([{ type: 'dimensions', id: 'note', resizing: true }])
      vi.advanceTimersByTime(100)
    }
    expect(defer.mock.calls).toEqual([[true], [false]])
    motion.track([{ type: 'dimensions', id: 'note', resizing: true }])
    motion.track([{ type: 'dimensions', id: 'note', resizing: false }])
    motion.finish()
    vi.runAllTimers()
    expect(defer.mock.calls).toEqual([[true], [false], [true], [false]])
  })

  it('tracks a viewport or media change separately from graph edits and restores the original keys on undo', () => {
    const saved = workflow(9)
    const keys = createCanvasSaveRevision(() => saved).signatures
    for (const view of [{ ...saved, viewport: { x: 90, y: 0, zoom: 1 } }, { ...saved, mediaGroups: { image: 'a' } }]) {
      const changed = createCanvasSaveRevision(() => view).signatures
      expect(changed.signature).not.toBe(keys.signature)
      expect(changed.graphSignature).toBe(keys.graphSignature)
    }
    expect(createCanvasSaveRevision(() => workflow(10)).signatures.graphSignature).not.toBe(keys.graphSignature)
    expect(createCanvasSaveRevision(() => workflow(9)).signatures).toEqual(keys)
  })
})
