import type { BoardDocument, BoardNode } from './board-model'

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

export type NodeResult = Partial<Pick<BoardNode, 'state' | 'operationId' | 'assetId' | 'previewUrl' | 'mediaUrl' | 'durationLabel' | 'height' | 'width'>>

/**
 * 主程序送来的生成结果写进每一步：客户已经为它花了钱，
 * 不能撤销一下别的改动，就把刚出来的图退回“正在生成”。
 */
export function applyResult(history: BoardHistory, nodeId: string, result: NodeResult): BoardHistory {
  function patch(document: BoardDocument): BoardDocument {
    return document.nodes.some(({ id }) => id === nodeId)
      ? { ...document, nodes: document.nodes.map((node) => node.id === nodeId ? { ...node, ...result } : node) }
      : document
  }
  return { ...history, past: history.past.map(patch), present: patch(history.present), future: history.future.map(patch) }
}
