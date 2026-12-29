import { addNodes, placePictures, restoreNodes, type BoardDocument, type BoardNode, type PicturePlacement } from './board-model'

export interface BoardHistory {
  past: ReadonlyArray<BoardDocument>
  present: BoardDocument
  future: ReadonlyArray<BoardDocument>
  /** 连着拖、连着打字算一步，这里记下是哪一件。 */
  gesture?: string
}

const maximumSteps = 100

export function startHistory(document: BoardDocument): BoardHistory {
  return { past: [], present: document, future: [] }
}

export function record(history: BoardHistory, document: BoardDocument, gesture?: string): BoardHistory {
  if (document === history.present) return history
  if (gesture !== undefined && gesture === history.gesture) return { ...history, present: document, future: [] }
  return { past: [...history.past, history.present].slice(-maximumSteps), present: document, future: [], gesture }
}

/** 一次拖动或一段打字结束，再动就是新的一步。 */
export function endGesture(history: BoardHistory): BoardHistory {
  return history.gesture === undefined ? history : { ...history, gesture: undefined }
}

export function undo(history: BoardHistory): BoardHistory {
  const previous = history.past.at(-1)
  return previous ? { past: history.past.slice(0, -1), present: previous, future: [history.present, ...history.future] } : history
}

export function redo(history: BoardHistory): BoardHistory {
  const [next, ...future] = history.future
  return next ? { past: [...history.past, history.present], present: next, future } : history
}

/**
 * 花了钱的内容写进每一步，不算在撤销里：
 * 不能撤销一下别的改动，就把刚出来的图退回“正在生成”，或者连那一格都没了。
 */
function applyEverywhere(history: BoardHistory, change: (document: BoardDocument) => BoardDocument): BoardHistory {
  return { ...history, past: history.past.map(change), present: change(history.present), future: history.future.map(change) }
}

export type NodeResult = Partial<Pick<BoardNode, 'state' | 'awaitingTurn' | 'charge' | 'failureMessage' | 'unsaved' | 'operationId' | 'assetId' | 'previewUrl' | 'mediaUrl' | 'durationLabel' | 'height' | 'width'>>

/** 主程序送来的生成结果。 */
export function applyResult(history: BoardHistory, nodeId: string, result: NodeResult): BoardHistory {
  if ('state' in result && result.state !== 'failed') result = { ...result, failureMessage: undefined }
  return applyEverywhere(history, (document) => document.nodes.some(({ id }) => id === nodeId)
    ? { ...document, nodes: document.nodes.map((node) => node.id === nodeId ? { ...node, ...result } : node) }
    : document)
}

/** 点了“生成”以后放上去的几格。编号只取一次，每一步里都是同样的几格。 */
export function addGenerated(history: BoardHistory, placement: PicturePlacement, createId: () => string): BoardHistory {
  const before = new Set(history.present.nodes.map(({ id }) => id))
  const known = new Set(history.present.edges.map(({ id }) => id))
  const placed = placePictures(history.present, placement, createId)
  const nodes = placed.nodes.filter(({ id }) => !before.has(id))
  const edges = placed.edges.filter(({ id }) => !known.has(id))
  const filled = placed.nodes.find((node) => node.id === placement.targetId && !history.present.nodes.includes(node))
  const next = filled ? applyResult(history, filled.id, { state: filled.state, charge: undefined, operationId: filled.operationId, assetId: filled.assetId, previewUrl: filled.previewUrl }) : history
  return applyEverywhere(next, (document) => addNodes(document, nodes, edges))
}

/** 删掉以后点了提示里的“撤销”：中间又做了别的也只拿回这几格。 */
export function restoreRemoved(history: BoardHistory, ids: ReadonlySet<string>): BoardHistory {
  const earlier = [...history.past].reverse().find(({ nodes }) => nodes.some(({ id }) => ids.has(id)))
  return earlier ? record(history, restoreNodes(history.present, earlier, ids)) : history
}
