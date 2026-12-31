import { describe, expect, it } from 'vitest'
import {
  connectionProblem, connectionTarget, positionNewNode,
  addNodes, boundsOf, bringNodes, canConnect, connect, createNode, fitView, groupNodes, layoutEdges, linkedTexts, moveNodes, nearestNode, nodeRect, nodesInRect, overlaps, pasteNodes, pickNodes, placePictures, rectBetween,
  limitText, maximumEdges, maximumNodes, maximumNodeText, referencesOf, regroup, removeNodes, resizeNode, restoreNodes, savedDocument, textHeight, titleHeight, toBoard, zoomAt, zoomLabel, type BoardDocument, type BoardNode,
} from './board-model'

function node(id: string, x: number, y: number, change: Partial<BoardNode> = {}): BoardNode {
  return { id, kind: 'image', title: id, x, y, width: 100, height: 75, ...change }
}
function counter() {
  let next = 0
  return () => `new-${next += 1}`
}
const chain: BoardDocument = {
  nodes: [node('a', 0, 0, { assetId: 'asset-a' }), node('b', 200, 0), node('c', 400, 0), node('note', 0, 200, { kind: 'text', text: ' 橙香 ' })],
  edges: [{ id: 'ab', from: 'a', to: 'b' }, { id: 'bc', from: 'b', to: 'c' }, { id: 'nb', from: 'note', to: 'b' }],
}

describe('board view', () => {
  it('keeps the point under the mouse still while zooming', () => {
    const view = { x: 40, y: -20, scale: .8 }
    const mouse = { x: 300, y: 200 }
    const before = toBoard(view, mouse)
    const after = toBoard(zoomAt(view, mouse, 1.6), mouse)
    expect(after.x).toBeCloseTo(before.x)
    expect(after.y).toBeCloseTo(before.y)
  })

  it('never zooms past the ends', () => {
    expect(zoomAt({ x: 0, y: 0, scale: 1 }, { x: 0, y: 0 }, 1000).scale).toBe(2.5)
    expect(zoomAt({ x: 0, y: 0, scale: 1 }, { x: 0, y: 0 }, 0).scale).toBe(.25)
    expect(zoomLabel(1)).toBe('80%')
  })

  it('fits everything inside the free area and never enlarges small boards', () => {
    const insets = { left: 92, top: 70, right: 40, bottom: 80 }
    const view = fitView(chain.nodes, { width: 960, height: 560 }, insets)
    const bounds = boundsOf(chain.nodes)
    expect(view.scale).toBeLessThanOrEqual(1)
    expect(bounds && bounds.x * view.scale + view.x).toBeGreaterThanOrEqual(92)
    expect(bounds && (bounds.y + bounds.height) * view.scale + view.y).toBeLessThanOrEqual(480)
    expect(fitView([], { width: 960, height: 560 }, insets).scale).toBe(1)
  })
})

describe('board editing', () => {
  it('selects what the marquee touches, dragged in any direction', () => {
    expect(nodesInRect(chain.nodes, rectBetween({ x: 250, y: 50 }, { x: -10, y: -10 }))).toEqual(['a', 'b'])
  })

  it('moves the members together with their group', () => {
    const grouped = groupNodes(chain, 'g', new Set(['a', 'b']))
    const moved = moveNodes(grouped, new Set(['g']), { x: 10, y: 5 })
    expect(moved.nodes.filter(({ x }, index) => x !== grouped.nodes[index]?.x).map(({ id }) => id)).toEqual(['g', 'a', 'b'])
  })

  it('leaves a group once the node is dragged out, and joins the one it lands in', () => {
    const grouped = groupNodes(chain, 'g', new Set(['a', 'b']))
    const out = regroup(moveNodes(grouped, new Set(['a']), { x: 0, y: 600 }), new Set(['a']))
    expect(out.nodes.find(({ id }) => id === 'a')?.groupId).toBeUndefined()
    const into = regroup(moveNodes(grouped, new Set(['c']), { x: -250, y: 0 }), new Set(['c']))
    expect(into.nodes.find(({ id }) => id === 'c')?.groupId).toBe('g')
  })

  it('takes in what a resized group now covers', () => {
    const grouped = groupNodes(chain, 'g', new Set(['a']))
    const wider = regroup(resizeNode(grouped, 'g', { x: 260, y: 0 }))
    expect(wider.nodes.filter(({ groupId }) => groupId === 'g').map(({ id }) => id)).toEqual(['a', 'b'])
  })

  it('keeps picture proportions while resizing and lets text take any shape', () => {
    const picture = resizeNode(chain, 'a', { x: 100, y: 0 }).nodes[0]
    expect([picture?.width, picture?.height]).toEqual([200, 150])
    const down = resizeNode(chain, 'a', { x: 0, y: 75 }).nodes[0]
    expect([down?.width, down?.height]).toEqual([200, 150])
    const text = resizeNode(chain, 'note', { x: 50, y: -500 }).nodes[3]
    expect([text?.width, text?.height]).toEqual([150, 43])
  })

  it('removes the lines of a deleted node and frees the members of a deleted group', () => {
    expect(removeNodes(chain, new Set(['b'])).edges).toEqual([])
    const ungrouped = removeNodes(groupNodes(chain, 'g', new Set(['a'])), new Set(['g']))
    expect(ungrouped.nodes.find(({ id }) => id === 'a')?.groupId).toBeUndefined()
  })

  it('returns the same board when there is nothing to delete, so undo gets no empty step', () => {
    expect(removeNodes(chain, new Set(['gone']))).toBe(chain)
  })

  it('refuses to connect twice, to itself, in circles, or to a group', () => {
    const grouped = groupNodes(chain, 'g', new Set(['a']))
    expect(canConnect(chain, 'a', 'c')).toBe(true)
    expect(canConnect(chain, 'a', 'b')).toBe(false)
    expect(canConnect(chain, 'a', 'a')).toBe(false)
    expect(canConnect(chain, 'c', 'a')).toBe(false)
    expect(canConnect(grouped, 'b', 'g')).toBe(false)
    expect(connect(chain, 'ca', 'c', 'a')).toBe(chain)
  })

  it('allows text to text and explains rejected connections without changing the board', () => {
    const board = addNodes(chain, [node('more', 200, 200, { kind: 'text' })], [])
    expect(connect(board, 'n', 'note', 'more').edges.at(-1)).toEqual({ id: 'n', from: 'note', to: 'more' })
    expect(connectionProblem(chain, 'a', 'b')).toContain('已经连')
    expect(connectionProblem(chain, 'a', 'a')).toContain('自己')
    expect(connectionProblem(chain, 'c', 'a')).toContain('绕圈')
    expect(connectionProblem(groupNodes(chain, 'g', new Set(['a'])), 'b', 'g')).toContain('分组')
    expect(connectionProblem({ ...chain, edges: Array(maximumEdges).fill(chain.edges[0]) }, 'a', 'c')).toContain(String(maximumEdges))
  })

  it('snaps within twelve screen pixels on every side at any board scale', () => {
    const item = node('target', 0, 0)
    for (const scale of [.25, 1, 2.5]) {
      const near = 11 / scale
      for (const point of [{ x: -near, y: 50 }, { x: 100 + near, y: 50 }, { x: 50, y: -near }, { x: 50, y: 100 + near }]) {
        expect(connectionTarget([item], point, scale)).toBe(item)
      }
      expect(connectionTarget([item], { x: 50, y: 100 + 13 / scale }, scale)).toBeUndefined()
    }
  })

  it('snaps to the adjacent box even when the source is closer or wins a tie', () => {
    const source = node('source', 0, 0)
    const target = node('target', 124, 0)
    for (const [scale, x] of [[1, 112], [.8, 110], [.25, 104]]) {
      expect(connectionTarget([target, source], { x, y: 50 }, scale, source.id)).toBe(target)
    }
    expect(connectionTarget([source, target], { x: 105, y: 50 }, 1, source.id)).toBeUndefined()
  })

  it('still hits the source inside its box even beside a touching node', () => {
    const source = node('source', 0, 0)
    const below = node('below', 0, 100)
    expect(connectionTarget([source, below], { x: 50, y: 99 }, .25, source.id)).toBe(source)
    expect(connectionTarget([source, below], { x: 50, y: 101 }, .25, source.id)).toBe(below)
  })

  it('prefers the nearest box, the topmost on ties and group backgrounds last', () => {
    const left = node('left', 0, 0)
    const right = node('right', 110, 0)
    const group = node('g', 0, 0, { kind: 'group', width: 300 })
    const nodes = [left, right, group]
    expect(connectionTarget(nodes, { x: 102, y: 50 }, 1)).toBe(left)
    expect(connectionTarget(nodes, { x: 105, y: 50 }, 1)).toBe(right)
    expect(connectionTarget(nodes, { x: 111, y: 50 }, 1)).toBe(right)
    expect(connectionTarget(nodes, { x: 250, y: 50 }, 1)).toBe(group)
  })

  it('finds visible space on a panned board even when only an exact fit remains', () => {
    const area = { x: -700, y: 800, width: 300, height: 200 }
    const existing = [node('left', -700, 800, { height: 175 }), node('top', -600, 800, { width: 200 }), node('right', -500, 900)]
    const placed = positionNewNode(existing, node('text', -600, 850, { kind: 'text' }), area)
    expect(nodeRect(placed)).toEqual({ x: -600, y: 900, width: 100, height: 100 })
    const full = [...existing, placed]
    const next = positionNewNode(full, node('new', -600, 850), area)
    expect(full.some((other) => overlaps(nodeRect(other), nodeRect(next)))).toBe(false)
  })

  it('copies nodes with the lines between them but not the unfinished generation', () => {
    const running = { ...chain, nodes: chain.nodes.map((item) => item.id === 'b' ? { ...item, state: 'running' as const, operationId: 'output-1' } : item) }
    const { document, ids } = pasteNodes(running, pickNodes(running, new Set(['a', 'b'])), 28, counter())
    expect(ids.size).toBe(2)
    expect(document.edges).toHaveLength(4)
    const copy = document.nodes.at(-1)
    expect(copy).toMatchObject({ x: 228, y: 28 })
    expect([copy?.state, copy?.operationId]).toEqual([undefined, undefined])
  })

  it('pastes back what was cut, even when its old group is gone', () => {
    const grouped = groupNodes(chain, 'g', new Set(['a']))
    const clip = pickNodes(grouped, new Set(['a']))
    const { document } = pasteNodes(removeNodes(grouped, new Set(['a', 'g'])), clip, 28, counter())
    expect(document.nodes.at(-1)?.groupId).toBeUndefined()
  })

  it('brings what was copied on another board into view, with its own group only', () => {
    const grouped = groupNodes(chain, 'g', new Set(['a', 'b']))
    const all = bringNodes(pickNodes(grouped, new Set(['g'])), { x: 5_000, y: 0 })
    expect(boundsOf(all.nodes)).toMatchObject({ x: 5_000 - boundsOf(grouped.nodes.filter(({ id }) => id === 'g'))!.width / 2 })
    expect(all.nodes.map(({ id, groupId }) => [id, groupId])).toEqual([['g', undefined], ['a', 'g'], ['b', 'g']])
    expect(all.edges.map(({ id }) => id)).toEqual(['ab'])
    // 副本画布里也有编号一样的组，只带过来一格时不能掉进那个组里。
    const { document } = pasteNodes(grouped, bringNodes(pickNodes(grouped, new Set(['a'])), { x: 5_000, y: 0 }), 0, counter())
    expect(document.nodes.at(-1)).toMatchObject({ assetId: 'asset-a', groupId: undefined })
  })

  it('drops lines whose other end is not on the board', () => {
    expect(addNodes(chain, [node('d', 0, 0)], [{ id: 'da', from: 'd', to: 'a' }, { id: 'dx', from: 'd', to: 'x' }]).edges.map(({ id }) => id)).toEqual(['ab', 'bc', 'nb', 'da'])
  })

  it('brings deleted nodes back with their lines and group, and leaves later edits alone', () => {
    const grouped = groupNodes(chain, 'g', new Set(['a', 'b']))
    const deleted = moveNodes(removeNodes(grouped, new Set(['b', 'g'])), new Set(['c']), { x: 7, y: 0 })
    const restored = restoreNodes(deleted, grouped, new Set(['b', 'g']))
    expect(restored.nodes).toHaveLength(5)
    expect(restored.edges.map(({ id }) => id).sort()).toEqual(['ab', 'bc', 'nb'])
    expect(restored.nodes.find(({ id }) => id === 'a')?.groupId).toBe('g')
    expect(restored.nodes.find(({ id }) => id === 'c')?.x).toBe(407)
  })

  it('walks to the nearest node in the direction of the arrow key', () => {
    const [a] = chain.nodes
    expect(a && nearestNode(chain.nodes, a, { x: 1, y: 0 })?.id).toBe('b')
    expect(a && nearestNode(chain.nodes, a, { x: 0, y: 1 })?.id).toBe('note')
    expect(a && nearestNode(chain.nodes, a, { x: -1, y: 0 })).toBeUndefined()
  })

  it('leaves enough height for pasted text', () => {
    expect(textHeight('一行', 200)).toBe(43)
    expect(textHeight('字'.repeat(60), 200)).toBeGreaterThan(43 * 2)
    expect(textHeight('a\nb\nc', 200)).toBe(89)
    // 16 whole letters fit in a row of 236, so 50 of them need a fourth one.
    expect(textHeight('字'.repeat(50), 260)).toBe(4 * 23 + 20)
  })
})

describe('placing generated pictures', () => {
  it('never puts pictures on top of what is already there', () => {
    const pictures = ['1', '2', '3', '4'].map((id) => ({ id, ratio: '1:1', state: 'running' as const }))
    const placed = placePictures(chain, { pictures, targetId: 'a', center: { x: 0, y: 0 } }, counter())
    const added = placed.nodes.filter(({ id }) => pictures.some((picture) => picture.id === id))
    expect(added).toHaveLength(4)
    for (const item of added) for (const other of placed.nodes) if (other !== item) expect(overlaps(nodeRect(item), nodeRect(other))).toBe(false)
    expect(placed.edges.filter(({ from }) => from === 'a')).toHaveLength(5)
    expect(placed.nodes.find(({ id }) => id === 'a')).toEqual(chain.nodes[0])
  })

  it('fills the selected empty picture first and links the rest to the same sources', () => {
    const placed = placePictures(chain, { pictures: [{ id: '1', state: 'running', operationId: 'output-1' }, { id: '2', state: 'running', operationId: 'output-2' }], targetId: 'b', center: { x: 0, y: 0 } }, counter())
    expect(placed.nodes.find(({ id }) => id === 'b')).toMatchObject({ state: 'running', operationId: 'output-1', title: 'b' })
    expect(placed.nodes.some(({ id }) => id === '1')).toBe(false)
    expect(placed.edges.filter(({ to }) => to === '2').map(({ from }) => from)).toEqual(['a', 'note'])
  })

  it('never fills a picture that is still unclear or being made, it goes beside with the same sources', () => {
    for (const state of ['unconfirmed', 'running'] as const) {
      const board = { ...chain, nodes: chain.nodes.map((item) => item.id === 'b' ? { ...item, state, operationId: 'output-1' } : item) }
      const placed = placePictures(board, { pictures: [{ id: '1', state: 'running', operationId: 'output-2' }], targetId: 'b', center: { x: 0, y: 0 } }, counter())
      expect(placed.nodes.find(({ id }) => id === 'b')).toBe(board.nodes[1])
      const added = placed.nodes.find(({ id }) => id === '1')!
      expect(added).toMatchObject({ state: 'running', operationId: 'output-2' })
      for (const other of board.nodes) expect(overlaps(nodeRect(added), nodeRect(other))).toBe(false)
      expect(placed.edges.filter(({ to }) => to === '1').map(({ from }) => from)).toEqual(['a', 'note'])
    }
    const failed = placePictures({ ...chain, nodes: chain.nodes.map((item) => item.id === 'b' ? { ...item, state: 'failed' as const } : item) }, { pictures: [{ id: '1', state: 'running' }], targetId: 'b', center: { x: 0, y: 0 } }, counter())
    expect(failed.nodes.some(({ id }) => id === '1')).toBe(false)
  })

  it('gives the empty box the shape and name of a picture the customer put in, but keeps a name they typed', () => {
    const named = (title: string): BoardDocument => ({ ...chain, nodes: chain.nodes.map((item) => item.id === 'b' ? { ...item, title, width: 200, height: 150, state: 'failed' as const, failureMessage: '没有画成' } : item) })
    const put = (title: string) => placePictures(named(title), { pictures: [{ id: '1', title: '水杯', assetId: 'cup', ratio: '1000:2000' }], targetId: 'b', center: { x: 0, y: 0 } }, counter()).nodes.find(({ id }) => id === 'b')
    expect(put('图片')).toMatchObject({ title: '水杯', assetId: 'cup', width: 200, height: 400, state: undefined, failureMessage: undefined })
    expect(put('主图')).toMatchObject({ title: '主图', assetId: 'cup' })
  })

  it('puts pictures in the middle when nothing is selected', () => {
    const placed = placePictures({ nodes: [], edges: [] }, { pictures: [{ id: '1', ratio: '16:9' }], center: { x: 500, y: 300 } }, counter())
    expect(placed.nodes[0]).toMatchObject({ x: 380, width: 240, height: 135 })
  })

  it('sends the linked pictures and words along with the selected picture', () => {
    expect(referencesOf(chain, 'b').map(({ id }) => id)).toEqual(['a'])
    expect(linkedTexts(chain, 'b')).toEqual(['橙香'])
  })

  it('sends pictures and words in the order they were connected, not the order they are stored', () => {
    const board: BoardDocument = {
      nodes: [node('style', 0, 0, { assetId: 'asset-style' }), node('second', 0, 100, { kind: 'text', text: '第二段' }), node('product', 0, 200, { assetId: 'asset-product' }), node('first', 0, 300, { kind: 'text', text: '第一段' }), node('made', 400, 0)],
      edges: [{ id: '1', from: 'first', to: 'made' }, { id: '2', from: 'product', to: 'made' }, { id: '3', from: 'style', to: 'made' }, { id: '4', from: 'second', to: 'made' }],
    }
    expect(referencesOf(board, 'made').map(({ id }) => id)).toEqual(['product', 'style'])
    expect(linkedTexts(board, 'made')).toEqual(['第一段', '第二段'])
    // 选中的那一格自己有图时，改的就是它，它是第一张。
    const again = { ...board, nodes: board.nodes.map((item) => item.id === 'made' ? { ...item, assetId: 'asset-made' } : item) }
    expect(referencesOf(again, 'made').map(({ id }) => id)).toEqual(['made', 'product', 'style'])
  })

  it('sends a picture only once when a copy of it is linked to the original', () => {
    const board: BoardDocument = {
      nodes: [node('made', 0, 0, { assetId: 'asset-made' }), node('copy', 0, 200, { assetId: 'asset-made' }), node('style', 0, 400, { assetId: 'asset-style' }), node('again', 0, 600, { assetId: 'asset-style' })],
      edges: [{ id: '1', from: 'copy', to: 'made' }, { id: '2', from: 'style', to: 'made' }, { id: '3', from: 'again', to: 'made' }],
    }
    expect(referencesOf(board, 'made').map(({ id }) => id)).toEqual(['made', 'style'])
  })

  it('keeps a very flat or very tall picture at a height that can be stored', () => {
    const pictures = [{ id: 'flat', assetId: '1', ratio: '1000:1' }, { id: 'tall', assetId: '2', ratio: '1:100000' }, { id: 'usual', assetId: '3', ratio: '3:4' }]
    const placed = placePictures({ nodes: [], edges: [] }, { pictures, center: { x: 0, y: 0 } }, counter())
    // 主程序只收大于 0、不超过一百万的，有一格不对就整张画布都存不上。
    expect(placed.nodes.map(({ height }) => height)).toEqual([1, 20_000, 320])
    expect(resizeNode(placed, 'flat', { x: -200, y: 0 }).nodes[0]).toMatchObject({ width: 80, height: 1 })
    expect(resizeNode(placed, 'tall', { x: 3_000, y: 0 }).nodes[1]).toMatchObject({ width: 3_240, height: 20_000 })
  })

  it('keeps the first picture first after it was deleted and taken back', () => {
    const board: BoardDocument = {
      nodes: [node('product', 0, 0, { assetId: 'asset-product' }), node('style', 0, 200, { assetId: 'asset-style' }), node('made', 400, 0)],
      edges: [{ id: '1', from: 'product', to: 'made' }, { id: '2', from: 'style', to: 'made' }],
    }
    const extra = addNodes(removeNodes(board, new Set(['product'])), [node('later', 0, 400, { assetId: 'asset-later' })], [{ id: '3', from: 'later', to: 'made' }])
    expect(referencesOf(restoreNodes(extra, board, new Set(['product'])), 'made').map(({ id }) => id)).toEqual(['product', 'style', 'later'])
  })

  it('puts down only as many pictures as the board can still store', () => {
    const nodes = Array.from({ length: maximumNodes - 1 }, (_, index) => node(`n${index}`, 0, index * 100))
    const pictures = [{ id: '1' }, { id: '2' }, { id: '3' }]
    expect(placePictures({ nodes, edges: [] }, { pictures, center: { x: 900, y: 0 } }, counter()).nodes.slice(maximumNodes - 1).map(({ id }) => id)).toEqual(['1'])
    const full = [...nodes, node('blank', 900, 0)]
    // 满了以后，选中的空格子照样能用，它不多占地方。
    const filled = placePictures({ nodes: full, edges: [] }, { pictures: [{ id: '1', assetId: 'made' }, { id: '2' }], targetId: 'blank', center: { x: 0, y: 0 } }, counter())
    expect(filled.nodes).toHaveLength(maximumNodes)
    expect(filled.nodes.at(-1)).toMatchObject({ id: 'blank', assetId: 'made' })
  })
})

describe('saving a board', () => {
  it('leaves out everything that is only for display, because the main program refuses unknown fields', () => {
    const saved = savedDocument({
      nodes: [node('a', 0, 0, { assetId: 'asset-a', previewUrl: 'data:image/webp;base64,x', mediaUrl: 'x', charge: 'unknown', state: undefined, groupId: undefined })],
      edges: [{ id: 'ab', from: 'a', to: 'b' }],
    })
    expect(Object.keys(saved.nodes[0] ?? {})).toEqual(['id', 'kind', 'title', 'x', 'y', 'width', 'height', 'assetId'])
    expect(saved.edges).toEqual([{ id: 'ab', from: 'a', to: 'b' }])
  })

  it('keeps what is needed to look an unclear result up after a restart', () => {
    expect(savedDocument({ nodes: [node('a', 0, 0, { state: 'unconfirmed', operationId: 'output-1' })], edges: [] }).nodes[0]).toMatchObject({ state: 'unconfirmed', operationId: 'output-1' })
  })

  it('never cuts an emoji in half and stays within what can be saved', () => {
    expect(limitText('字😀😀', 2)).toBe('字😀')
    expect(savedDocument({ nodes: [node('a', 0, 0, { kind: 'text', text: '字'.repeat(maximumNodeText + 5), title: '名'.repeat(300) })], edges: [] }).nodes[0]).toMatchObject({ text: '字'.repeat(maximumNodeText), title: '名'.repeat(200) })
    const nodes = [node('s', 0, 0), node('t', 200, 0)]
    const full = { nodes, edges: Array.from({ length: maximumEdges }, (_, index) => ({ id: `e${index}`, from: 'x', to: 'y' })) }
    expect(canConnect(full, 's', 't')).toBe(false)
    expect(addNodes(full, [node('u', 0, 0)], [{ id: 'su', from: 's', to: 'u' }]).edges).toHaveLength(maximumEdges)
  })
})

describe('board lines', () => {
  it('spreads lines that share a node without leaving the node', () => {
    const targets = Array.from({ length: 12 }, (_, index) => node(`t${index}`, 400, index * 120))
    const document = { nodes: [node('s', 0, 0), ...targets], edges: targets.map(({ id }) => ({ id: `s-${id}`, from: 's', to: id })) }
    const starts = layoutEdges(document).map(({ start }) => start.y)
    expect(new Set(starts).size).toBe(12)
    expect(Math.min(...starts)).toBeGreaterThanOrEqual(titleHeight)
    expect(Math.max(...starts)).toBeLessThanOrEqual(titleHeight + 75)
  })

  it('lays out five hundred lines on one node quickly', () => {
    const nodes = Array.from({ length: 500 }, (_, index) => node(`n${index}`, index * 10, index * 10))
    const edges = nodes.slice(1).map(({ id }) => ({ id: `e-${id}`, from: 'n0', to: id }))
    const started = performance.now()
    for (let round = 0; round < 20; round += 1) layoutEdges({ nodes, edges })
    expect((performance.now() - started) / 20).toBeLessThan(16)
  })

  it('creates nodes around the given point', () => {
    expect(createNode('text', 'x', { x: 100, y: 100 })).toMatchObject({ x: 0, title: '文字', width: 200 })
  })
})
