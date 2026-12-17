import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { EditorNodeRecord } from '../domain/node-definition'
import type { NodeKind } from '../model'
import type { CanvasNode } from '../nodes/WorkflowNodes'
import { createCanvasDocument } from './canvas-state'
import { applyCanvasCommand, canvasHistoryMergeWindowMs, createCanvasHistory, redoCanvasHistory, undoCanvasHistory } from './history'
import { reduceCanvasDocument } from './canvas-reducer'
import { useCanvasDocument, type CanvasDocumentController } from './use-canvas-document'

function node(id: string, type = 'prompt', data: Record<string, unknown> = {}): EditorNodeRecord {
  return {
    id,
    type,
    definitionVersion: 1,
    position: { x: 0, y: 0 },
    data: { prompt: '', model: '', dirty: false, ...data },
  }
}

describe('patch-node-data reducer command', () => {
  it('shallow-clones only the target node and leaves unrelated nodes untouched by reference', () => {
    const doc = {
      ...createCanvasDocument('轻量更新'),
      nodes: [
        node('note-1', 'note', { settings: { text: '初始备注' } }),
        node('group-1', 'group', { settings: { title: '分组 A' } }),
        node('image-1', 'image-generate', { prompt: '一只猫', settings: { title: '出图' } }),
      ],
      edges: [],
    }
    const patch = { settings: { text: '更新后的备注' } }
    const next = reduceCanvasDocument(doc, { type: 'patch-node-data', nodeId: 'note-1', patch })

    expect(next).not.toBe(doc)
    expect(next.revision).toBe(doc.revision + 1)
    expect(next.nodes[0]).not.toBe(doc.nodes[0])
    expect(next.nodes[0].data.settings).toEqual({ text: '更新后的备注' })
    // Unrelated nodes preserve exact object identity (no full-graph deep clone).
    expect(next.nodes[1]).toBe(doc.nodes[1])
    expect(next.nodes[2]).toBe(doc.nodes[2])
    expect(next.edges).toBe(doc.edges)

    // Mutating the caller's patch after reduction cannot corrupt the reduced document.
    patch.settings.text = '外部篡改'
    expect(next.nodes[0].data.settings).toEqual({ text: '更新后的备注' })
  })

  it('marks specified dirtyNodeIds in the same command without cloning clean unrelated nodes', () => {
    const doc = {
      ...createCanvasDocument('漫剧链路'),
      nodes: [
        node('char-1', 'drama-character', { settings: { name: '林晚', appearance: '黑发' } }),
        node('shot-1', 'drama-shot', { settings: { action: '奔跑' } }),
        node('unrelated', 'note', { settings: { text: '无关' } }),
      ],
      edges: [{ id: 'e1', source: 'char-1', sourceHandle: 'out:text', target: 'shot-1', targetHandle: 'in:text' }],
    }
    const history0 = createCanvasHistory(doc)
    const history1 = applyCanvasCommand(history0, {
      type: 'patch-node-data',
      nodeId: 'char-1',
      patch: { settings: { name: '林晚', appearance: '黑长直' }, dirty: true },
      dirtyNodeIds: ['char-1', 'shot-1'],
      mergeKey: 'data:char-1',
    }, 50, 1_000)

    expect(history1.present.nodes[0].data.settings).toEqual({ name: '林晚', appearance: '黑长直' })
    expect(history1.present.nodes[0].data.dirty).toBe(true)
    expect(history1.present.nodes[1].data.dirty).toBe(true)
    expect(history1.present.nodes[2]).toBe(doc.nodes[2])

    // Undo restores both target settings and downstream dirty flag in one step.
    const undone = undoCanvasHistory(history1)
    expect(undone.present.nodes[0].data.settings).toEqual({ name: '林晚', appearance: '黑发' })
    expect(undone.present.nodes[0].data.dirty).toBe(false)
    expect(undone.present.nodes[1].data.dirty).toBe(false)

    const redone = redoCanvasHistory(undone)
    expect(redone.present.nodes[0].data.settings).toEqual({ name: '林晚', appearance: '黑长直' })
    expect(redone.present.nodes[1].data.dirty).toBe(true)
  })

  it('merges rapid keystrokes by mergeKey within the merge window and returns document unchanged for missing node', () => {
    const doc = { ...createCanvasDocument(), nodes: [node('note-1', 'note', { settings: { text: '' } })], edges: [] }
    expect(reduceCanvasDocument(doc, { type: 'patch-node-data', nodeId: 'missing', patch: { settings: { text: 'x' } } })).toBe(doc)

    let history = createCanvasHistory(doc)
    history = applyCanvasCommand(history, { type: 'patch-node-data', nodeId: 'note-1', patch: { settings: { text: '你' } }, mergeKey: 'data:note-1' }, 50, 100)
    history = applyCanvasCommand(history, { type: 'patch-node-data', nodeId: 'note-1', patch: { settings: { text: '你好' } }, mergeKey: 'data:note-1' }, 50, 500)
    expect(history.past).toHaveLength(1)
    expect(undoCanvasHistory(history).present.nodes[0].data.settings).toEqual({ text: '' })

    history = applyCanvasCommand(history, { type: 'patch-node-data', nodeId: 'note-1', patch: { settings: { text: '你好世界' } }, mergeKey: 'data:note-1' }, 50, 500 + canvasHistoryMergeWindowMs + 1)
    expect(history.past).toHaveLength(2)
    expect(undoCanvasHistory(history).present.nodes[0].data.settings).toEqual({ text: '你好' })
  })

  it('does not re-project stationary nodes in useCanvasDocument when typing in a note or group node', () => {
    const project = vi.fn((record: EditorNodeRecord): CanvasNode => ({
      id: record.id,
      type: record.type as NodeKind,
      definitionVersion: record.definitionVersion,
      position: record.position,
      data: { prompt: '', model: '', status: 'idle', ...record.data },
    }))
    let captured: CanvasDocumentController | undefined
    function Capture() {
      captured = useCanvasDocument(project)
      return null
    }
    renderToStaticMarkup(createElement(Capture))
    if (!captured) throw new Error('Missing document controller')

    const stationary = Array.from({ length: 64 }, (_, index) => node(`fixed-${index}`, 'image-generate', { prompt: `p${index}` }))
    captured.execute({
      type: 'replace-document',
      resetHistory: true,
      document: { ...createCanvasDocument(), nodes: [node('note-1', 'note', { settings: { text: '' } }), ...stationary], edges: [] },
    })
    const before = captured.getGraphSnapshot().nodes
    project.mockClear()

    captured.execute({ type: 'patch-node-data', nodeId: 'note-1', patch: { settings: { text: '打字中' } }, mergeKey: 'data:note-1' })
    const after = captured.getGraphSnapshot().nodes
    expect(after[0].data.settings?.text).toBe('打字中')
    expect(project).toHaveBeenCalledTimes(1)
    expect(project.mock.calls[0][0].id).toBe('note-1')
    expect(after[1]).toBe(before[1])
    expect(after[64]).toBe(before[64])
  })
})
