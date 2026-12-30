import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { addGenerated, applyResult, endGesture, record, redo, restoreRemoved, startHistory, undo } from './board-history'
import { addNodes, connect, createNode, emptyBoard, groupNodes, moveNodes, pasteNodes, pickNodes, placePictures, removeNodes, savedDocument, type BoardDocument } from './board-model'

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
  it('keeps the lookup advice through undo, clears it on recovery and never saves it to the board', () => {
    const moved = record(startHistory(start), nudge(start, 10))
    const failureMessage = '图片已无法找回，扣费还没确认。'
    const lost = applyResult(moved, 'a', { state: 'unconfirmed', failureMessage })
    expect(undo(lost).present.nodes[0].failureMessage).toBe(failureMessage)
    expect(savedDocument(lost.present).nodes[0]).not.toHaveProperty('failureMessage')
    expect(applyResult(lost, 'a', { state: 'unconfirmed', unsaved: true }).present.nodes[0].failureMessage).toBeUndefined()
    expect(applyResult(lost, 'a', { state: undefined, assetId: 'restored' }).present.nodes[0].failureMessage).toBeUndefined()
  })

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

  it('keeps an in-place generation through undoing the new frame and editing away the redo step', () => {
    const center = { x: 400, y: 300 }
    const frame = createNode('image', 'frame', center)
    const added = record(startHistory(emptyBoard), addNodes(emptyBoard, [frame], []))
    const running = addGenerated(added, { pictures: [{ id: 'unused', state: 'running', operationId: 'output-1' }], targetId: frame.id, center }, counter())
    const undone = undo(running)
    expect(undone.present.nodes).toMatchObject([{ id: frame.id, state: 'running', operationId: 'output-1' }])
    const unsaved = applyResult(undone, frame.id, { state: 'unconfirmed', unsaved: true })
    expect(redo(unsaved).present.nodes).toMatchObject([{ id: frame.id, operationId: 'output-1', unsaved: true }])
    const edited = record(unsaved, addNodes(unsaved.present, [createNode('text', 'note', center)], []))
    expect(edited.future).toEqual([])
    expect(savedDocument(edited.present).nodes[0]).toMatchObject({ id: frame.id, operationId: 'output-1', state: 'unconfirmed' })
    const saved = applyResult(edited, frame.id, { state: undefined, unsaved: undefined, operationId: undefined, assetId: 'made' })
    expect(undo(saved).present.nodes).toMatchObject([{ id: frame.id, assetId: 'made' }])
  })

  it('keeps the initial position but no dangling group before a grouped frame was pasted', () => {
    const center = { x: 400, y: 300 }
    const frame = createNode('image', 'frame', center)
    const pasted = groupNodes(addNodes(start, [frame], []), 'group', new Set([frame.id]))
    const moved = record(record(startHistory(start), pasted), moveNodes(pasted, new Set([frame.id]), { x: 20, y: 0 }))
    const running = addGenerated(moved, { pictures: [{ id: 'unused', state: 'running', operationId: 'one' }, { id: 'second', state: 'running', operationId: 'two' }], targetId: frame.id, center }, counter())
    expect(undo(running).present.nodes.find(({ id }) => id === frame.id)).toMatchObject({ x: frame.x, groupId: 'group' })
    const before = savedDocument(undo(undo(running)).present)
    expect(before.nodes.filter(({ operationId }) => operationId)).toMatchObject([{ id: frame.id, x: frame.x, operationId: 'one' }, { id: 'second', operationId: 'two' }])
    expect(before.nodes.find(({ id }) => id === frame.id)?.groupId).toBeUndefined()
  })

  it('protects the paid frame from replaying an old deletion but respects a later deletion', () => {
    const ids = new Set(['a'])
    const restored = undo(record(startHistory(start), removeNodes(start, ids)))
    const running = addGenerated(restored, { pictures: [{ id: 'unused', state: 'running', operationId: 'output-1' }], targetId: 'a', center: { x: 0, y: 0 } }, counter())
    const saved = applyResult(running, 'a', { state: undefined, operationId: undefined, assetId: 'made' })
    expect(redo(saved).present.nodes.filter(({ id }) => id === 'a')).toMatchObject([{ assetId: 'made' }])
    const deleted = record(saved, removeNodes(saved.present, ids))
    const resized = applyResult(deleted, 'a', { height: 180 })
    expect(resized.present.nodes.some(({ id }) => id === 'a')).toBe(false)
    expect(undo(resized).present.nodes.find(({ id }) => id === 'a')).toMatchObject({ assetId: 'made', height: 180 })
    expect(redo(undo(resized)).present).toBe(resized.present)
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
