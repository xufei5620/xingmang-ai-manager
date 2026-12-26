import { randomUUID } from 'node:crypto'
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
  settle(choice: WindowCloseChoice | null): void
}

const decisions = { background: 'hide', quit: 'quit', cancel: 'cancel' } as const

function expired<TData>(): UiResult<TData, UiCloseWindowErrorCode> {
  return { ok: false, error: { code: 'EXPIRED', customerMessage: '请重新点击关闭按钮', retryable: false } }
}

export function createCloseWindowRuntime(environment: Pick<UiDomainEnvironment, 'mainWindow' | 'showMainWindow'>): UiDomainRuntime<CloseWindowDomainService> {
  const listeners = new Set<(event: UiCloseWindowEvent) => void>()
  let pending: PendingClose | null = null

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
        settle(choice) {
          if (pending !== request) return
          pending = null
          clearTimeout(timer)
          contents.removeListener('render-process-gone', abandon)
          contents.removeListener('did-start-loading', abandon)
          if (!choice) publish({ type: 'close-withdrawn', requestId })
          resolve(choice)
        },
      }
      const timer = setTimeout(() => { if (!request.shown) request.settle(null) }, closePromptShownBudgetMs)
      contents.on('render-process-gone', abandon)
      contents.on('did-start-loading', abandon)
      pending = request
      publish({ type: 'close-asked', requestId, runningTaskCount })
    })
  }

  const detach = attachUiCloseChoice(ask)
  const abandonPending = () => pending?.settle(null)

  return {
    service: {
      async confirmShown({ requestId }) {
        if (pending?.requestId !== requestId) return expired()
        pending.shown = true
        return { ok: true, data: { shown: true } }
      },
      async answer({ requestId, choice, remember }) {
        if (pending?.requestId !== requestId) return expired()
        pending.settle({ decision: decisions[choice], remember: remember && choice !== 'cancel' })
        return { ok: true, data: { accepted: true } }
      },
      subscribe(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    rendererReleased: abandonPending,
    prepareToQuit: abandonPending,
    dispose() {
      detach()
      abandonPending()
      listeners.clear()
    },
  }
}
