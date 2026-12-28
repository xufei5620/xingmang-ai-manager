import { findLast } from '../conversation/find-last'
import { isUnfinished } from './code-view'
import type { CodeConversation, CodePanelId, CodeProject, CodeWindowView } from './types'

/** 一个项目里窗口怎么摆。由主程序按项目记着，下次打开还是原样。 */
export interface CodeWorkspaceState {
  /** 第一个是主窗口。 */
  windowIds: ReadonlyArray<string>
  focusedId?: string
  maximizedId?: string
  views: Readonly<Record<string, CodeWindowView>>
  panel?: CodePanelId
  panelFull?: boolean
  panelWidth?: number
  /** 从别页点进来时还不知道可用宽度。实测一次就清掉，不写进保存的布局。 */
  revealFocused?: boolean
}

const urgency = { answer: 0, approval: 0, running: 1, failed: 2, done: 3, idle: 3 } as const

/** 第一次打开项目：摆出主对话和还没做完的；都做完了就只摆一个。 */
export function openProject(project: CodeProject): CodeWorkspaceState {
  const ordered = [...project.conversations].sort((first, second) => (
    Number(Boolean(first.parentId)) - Number(Boolean(second.parentId)) || urgency[first.state] - urgency[second.state]
  ))
  const unfinished = ordered.filter(isUnfinished)
  return { windowIds: (unfinished.length > 0 ? unfinished : ordered.slice(0, 1)).map(({ id }) => id), views: {} }
}

function swapped(ids: ReadonlyArray<string>, first: string, second: string): ReadonlyArray<string> {
  return ids.map((id) => id === first ? second : id === second ? first : id)
}

export function swapWindows(state: CodeWorkspaceState, first: string, second: string): CodeWorkspaceState {
  return { ...state, windowIds: swapped(state.windowIds, first, second), focusedId: first }
}

interface OpenOptions {
  /** 现在一屏能摆几个。 */
  slots: number
  conversations: ReadonlyArray<CodeConversation>
}

/** 打开或选中一段对话。已经摆着就选中它，缩在底下就跟选中的那格换一下，没开过的先请走一个做完的。 */
export function openWindow(state: CodeWorkspaceState, id: string, { slots, conversations }: OpenOptions): CodeWorkspaceState {
  let { windowIds, maximizedId } = state
  const isOpen = windowIds.includes(id)
  if (!isOpen) {
    if (windowIds.length >= slots) {
      const unfinished = new Set(conversations.filter(isUnfinished).map((conversation) => conversation.id))
      const finished = findLast(windowIds, (other) => other !== windowIds[0] && other !== state.focusedId && !unfinished.has(other))
      if (finished) windowIds = windowIds.filter((other) => other !== finished)
    }
    windowIds = [...windowIds, id]
    maximizedId = undefined
  }
  const visible = windowIds.slice(0, slots)
  if (maximizedId !== undefined) maximizedId = id
  else if (!visible.includes(id)) windowIds = swapped(windowIds, id, visible.includes(state.focusedId ?? '') ? state.focusedId ?? '' : visible[0])
  return { ...state, windowIds, maximizedId, focusedId: id, panelFull: false, revealFocused: Boolean(state.panel) }
}

/** 只是把窗口收走，对话还在左边，正在做的也不停。 */
export function closeWindow(state: CodeWorkspaceState, id: string): CodeWorkspaceState {
  return {
    ...state,
    windowIds: state.windowIds.filter((other) => other !== id),
    maximizedId: state.maximizedId === id ? undefined : state.maximizedId,
    focusedId: state.focusedId === id ? undefined : state.focusedId,
  }
}

export function toggleMaximized(state: CodeWorkspaceState, id: string): CodeWorkspaceState {
  return { ...state, maximizedId: state.maximizedId === id ? undefined : id, focusedId: id }
}

export function setWindowView(state: CodeWorkspaceState, id: string, view: CodeWindowView): CodeWorkspaceState {
  return { ...state, views: { ...state.views, [id]: view }, focusedId: id }
}

export function togglePanel(state: CodeWorkspaceState, panel: CodePanelId): CodeWorkspaceState {
  return { ...state, panel: state.panel === panel ? undefined : panel, panelFull: false }
}
