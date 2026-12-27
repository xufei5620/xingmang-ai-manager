import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import { attachUiCloseChoice } from '../../platform/close-choice-bridge'
import type { UiResult } from '../../ui-bridge/core/common'
import type { CloseWindowDomainService, UiCloseWindowErrorCode, UiCloseWindowEvent } from '../../ui-bridge/core/close-window-contract'
import type { WindowCloseChoice } from '../../window-lifecycle'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

/** 界面多久没说“画出来了”就不等它。 */
export const closePromptShownBudgetMs = 2_000

interface PendingClose {
  readonly requestId: string
  shown: boolean
  /** `answered` 是客户自己在界面上选的，界面已经收掉了那个框。 */
  settle(choice: WindowCloseChoice | null, answered?: boolean): void
}

const decisions = { background: 'hide', quit: 'quit', cancel: 'cancel' } as const

function expired<TData>(): UiResult<TData, UiCloseWindowErrorCode> {
  return { ok: false, error: { code: 'EXPIRED', customerMessage: '请重新点击关闭按钮', retryable: false } }
}

export function createCloseWindowRuntime(environment: Pick<UiDomainEnvironment, 'mainWindow' | 'showMainWindow'>): UiDomainRuntime<CloseWindowDomainService> {
  const listeners = new Set<(event: UiCloseWindowEvent) => void>()
  let pending: PendingClose | null = null
  /** 界面报上来的、还没存上的画布。 */
  let unsavedBoards = 0
  let watched: WebContents | null = null

  /** 界面崩了、重新加载了，那几个画布已经没了，不能再拿它们问客户。 */
  function forgetUnsaved(): void {
    unsavedBoards = 0
    watched?.removeListener('render-process-gone', forgetUnsaved)
    watched?.removeListener('did-navigate', forgetUnsaved)
    watched = null
  }

  function noteUnsaved(boardCount: number): void {
    forgetUnsaved()
    unsavedBoards = boardCount
    const window = environment.mainWindow()
    if (boardCount === 0 || !window || window.isDestroyed()) return
    watched = window.webContents
    watched.on('render-process-gone', forgetUnsaved)
    // 只认整页重新加载。页面里嵌的小窗口加载也会报 did-start-loading，那时画布还在。
    watched.on('did-navigate', forgetUnsaved)
  }

  function publish(event: UiCloseWindowEvent): void {
    for (const listener of listeners) listener(event)
  }

  function ask({ runningTaskCount }: { readonly runningTaskCount: number }): Promise<WindowCloseChoice | null> {
    const window = environment.mainWindow()
    if (!window || window.isDestroyed()) return Promise.resolve(null)
    const contents = window.webContents
    if ( contents.isDestroyed() || contents.isCrashed() || listeners.size === 0) return Promise.resolve(null)
    pending?.settle(null)
    // 从任务栏右键关掉一个最小化的窗口，框画在里面看不见。
    if (window.isMinimized() || !window.isVisible()) environment.showMainWindow()
    return new Promise((resolve) => {
      const requestId = randomUUID()
      // 界面在问的时候崩了、重新加载了，那句话就没人答了，交还给系统询问框。
      const abandon = () => request.settle(null)
      const request: PendingClose = {
        requestId,
        shown: false,
        settle(choice, answered = false) {
          if (pending !== request) return
          pending = null
          clearTimeout(timer)
          contents.removeListener('render-process-gone', abandon)
          contents.removeListener('did-start-loading', abandon)
          if (!answered) publish({ type: 'close-withdrawn', requestId })
          resolve(choice)
        },
      }
      const timer = setTimeout(() => { if (!request.shown) request.settle(null) }, closePromptShownBudgetMs)
      contents.on('render-process-gone', abandon)
      contents.on('did-start-loading', abandon)
      pending = request
      // 主进程把各领域报的都加在一起了，画布不是在做的任务，单独说。
      publish({ type: 'close-asked', requestId, runningTaskCount: Math.max(0, runningTaskCount - unsavedBoards), unsavedBoardCount: unsavedBoards })
    })
  }

  const detach = attachUiCloseChoice({ ask, dismiss: () => pending?.settle({ decision: 'cancel' }) })
  const abandonPending = () => pending?.settle(null)
  // 已经在退出了，当成客户没选：回 null 的话主进程会再弹一个系统框。
  const cancelPending = () => pending?.settle({ decision: 'cancel' })

  return {
    service: {
      async confirmShown({ requestId }) {
        if (pending?.requestId !== requestId) return expired()
        pending.shown = true
        return { ok: true, data: { shown: true } }
      },
      async answer({ requestId, choice, remember }) {
        if (pending?.requestId !== requestId) return expired()
        pending.settle({ decision: decisions[choice], remember: remember && choice !== 'cancel' }, true)
        return { ok: true, data: { accepted: true } }
      },
      async reportUnsaved({ boardCount }) {
        noteUnsaved(boardCount)
        return { ok: true, data: { noted: true } }
      },
      subscribe(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    rendererReleased() {
      abandonPending()
      forgetUnsaved()
    },
    activeWork: () => [{ label: '画布', count: unsavedBoards, mayCost: false, unsaved: true }],
    prepareToQuit: cancelPending,
    dispose() {
      detach()
      cancelPending()
      forgetUnsaved()
      listeners.clear()
    },
  }
}
