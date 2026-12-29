import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { addGenerated, applyResult, endGesture, record, redo, restoreRemoved, startHistory, undo } from './board-history'
import { addNodes, connect, createNode, groupNodes, moveNodes, pasteNodes, pickNodes, placePictures, removeNodes, type BoardDocument } from './board-model'

const start: BoardDocument = {
  nodes: [{ id: 'a', kind: 'image', title: '图片', x: 0, y: 0, width: 100, height: 75 }, { id: 'b', kind: 'image', title: '海报', x: 200, y: 0, width: 100, height: 75, assetId: 'asset-b' }],
  edges: [{ id: 'ab', from: 'a', to: 'b' }],
}
const nudge = (document: BoardDocument, x: number) => moveNodes(document, new Set(['a']), { x, y: 0 })
function counter() {
  let next = 0
  return () => `new-${next += 1}`
}

describe('board history', () => {
  it('undoes and redoes step by step', () => {
    const moved = record(startHistory(start), nudge(start, 10))
    expect(undo(moved).present).toBe(start)
    expect(redo(undo(moved)).present).toBe(moved.present)
    expect(undo(startHistory(start)).present).toBe(start)
  })

  it('restores every snapshot after twenty random edits and any number of undo/redo pairs', () => {
    const edits = fc.array(fc.nat(), { minLength: 20, maxLength: 20 })
    fc.assert(fc.property(edits, (steps) => {
      const id = counter()
      let history = startHistory(start)
      const snapshots = [structuredClone(start)]
      for (const step of steps) {
        const board = history.present
        const nodes = board.nodes.filter((item) => item.kind !== 'group')
        const first = nodes[step % nodes.length]
        const picked = new Set([first.id])
        const center = { x: step % 4_000 - 2_000, y: step % 777 }
        let next = board
        switch (step % 7) {
          case 0: next = addNodes(board, [createNode('text', id(), center, { text: '一段话' })], []); break
          case 1: next = pasteNodes(board, pickNodes(board, picked), 28, id).document; break
          case 2: next = moveNodes(board, picked, center); break
          case 3: if (nodes.length > 1) next = removeNodes(board, picked); break
          case 4: next = placePictures(board, { pictures: [{ id: id(), assetId: 'photo' }], center }, id); break
          case 5: next = groupNodes(board, id(), picked); break
          case 6: next = connect(board, id(), first.id, nodes[(step + 1) % nodes.length].id); break
        }
        if (next === board) next = moveNodes(board, picked, { x: 12, y: 5 })
        history = record(history, next)
        snapshots.push(structuredClone(next))
      }
      for (let index = 19; index >= 0; index -= 1) {
        history = undo(history)
        expect(history.present).toEqual(snapshots[index])
      }
      for (let index = 1; index <= 20; index += 1) {
        history = redo(history)
        expect(history.present).toEqual(snapshots[index])
      }
    }))
  })

  it('counts one held key as one step and the next press as another', () => {
    let history = startHistory(start)
    for (const x of [4, 8, 12]) history = record(history, nudge(start, x), 'nudge')
    expect(history.past).toHaveLength(1)
    history = record(endGesture(history), nudge(start, 16), 'nudge')
    expect(history.past).toHaveLength(2)
  })

  it('forgets what was undone once something new is done', () => {
    const history = record(undo(record(startHistory(start), nudge(start, 10))), nudge(start, 20))
    expect(history.future).toEqual([])
  })

  it('keeps at most a hundred steps', () => {
    let history = startHistory(start)
    for (let step = 1; step <= 130; step += 1) history = record(history, nudge(start, step))
    expect(history.past).toHaveLength(100)
  })

  it('never takes a paid picture away when something else is undone', () => {
    const moved = record(startHistory(start), nudge(start, 10))
    const running = addGenerated(moved, { pictures: [{ id: 'p', state: 'running', operationId: 'output-1' }], targetId: 'b', center: { x: 0, y: 0 } }, counter())
    const undone = undo(running)
    expect(undone.present.nodes.find(({ id }) => id === 'a')?.x).toBe(0)
    expect(undone.present.nodes.find(({ id }) => id === 'p')?.state).toBe('running')
    const finished = applyResult(undone, 'p', { state: undefined, assetId: 'asset-p' })
    for (const document of [finished.present, ...finished.past, ...finished.future]) expect(document.nodes.find(({ id }) => id === 'p')).toMatchObject({ assetId: 'asset-p', state: undefined })
  })

  it('gives every step the same nodes and lines, with no line left hanging', () => {
    const removed = record(startHistory(start), removeNodes(start, new Set(['a'])))
    const history = addGenerated(removed, { pictures: [{ id: 'p' }], targetId: 'b', center: { x: 0, y: 0 } }, counter())
    const lines = [history.present, ...history.past].map(({ edges }) => edges.find(({ to }) => to === 'p')?.id)
    expect(new Set(lines)).toEqual(new Set(['new-1']))
    for (const { nodes, edges } of [history.present, ...history.past]) for (const { from, to } of edges) expect([from, to].every((id) => nodes.some((node) => node.id === id))).toBe(true)
  })

  it('fills an empty picture in every step that has it', () => {
    const history = addGenerated(record(startHistory(start), nudge(start, 10)), { pictures: [{ id: 'unused', state: 'running', operationId: 'output-1' }], targetId: 'a', center: { x: 0, y: 0 } }, counter())
    expect(undo(history).present.nodes.find(({ id }) => id === 'a')).toMatchObject({ state: 'running', operationId: 'output-1', x: 0 })
    expect(history.present.nodes).toHaveLength(2)
  })

  it('brings back only the deleted nodes, keeping what was done afterwards', () => {
    const deleted = record(startHistory(start), removeNodes(start, new Set(['b'])))
    const later = record(deleted, nudge(deleted.present, 30))
    const restored = restoreRemoved(later, new Set(['b']))
    expect(restored.present.nodes.map(({ id }) => id)).toEqual(['a', 'b'])
    expect(restored.present.nodes[0]?.x).toBe(30)
    expect(restored.present.edges).toHaveLength(1)
    expect(restoreRemoved(restored, new Set(['b']))).toBe(restored)
    expect(restoreRemoved(startHistory(start), new Set(['b'])).present).toBe(start)
  })
})
