/**
 * 一次只弹一条公告。打开一条时主进程先记已读、说出下一条该弹谁，正文随后才到；
 * 手上这一条关掉以前只把下一条记着，不然前一条会算读过、客户却没看到。
 */
export interface PopupQueue {
  /** 正在打开或者正在看的那一条。 */
  readonly currentId: string | null
  /** 主进程最近一次说该弹的那一条。 */
  readonly waitingId: string | null
}

export type PopupQueueAction =
  | { readonly type: 'announced'; readonly popupId: string | null }
  /** 客户关掉了，或者没打开成。 */
  | { readonly type: 'finished'; readonly id: string }

export const emptyPopupQueue: PopupQueue = { currentId: null, waitingId: null }

export function advancePopupQueue(queue: PopupQueue, action: PopupQueueAction): PopupQueue {
  if (action.type === 'announced') {
    return { currentId: queue.currentId ?? action.popupId, waitingId: action.popupId }
  }
  if (action.id !== queue.currentId) return queue
  // 主进程没记上已读时说的还是这一条：不马上重弹，免得客户关不掉。
  const nextId = queue.waitingId === action.id ? null : queue.waitingId
  return { currentId: nextId, waitingId: nextId }
}
