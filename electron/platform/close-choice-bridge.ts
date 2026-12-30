import type { WindowCloseChoice } from '../window-lifecycle'
import type { UiCloseAskedEvent } from '../ui-bridge/core/close-window-contract'

export type UiCloseChoiceRequest = Pick<UiCloseAskedEvent, 'runningTaskCount' | 'quitWarning'>

export interface UiCloseChoiceAsker {
  /** 请新界面问客户怎么关窗口。回 null = 界面没答应，调用方改用系统自带的询问框。 */
  ask(request: UiCloseChoiceRequest): Promise<WindowCloseChoice | null>
  /** 收掉正开着的询问框，当成客户选了取消。没开着时什么都不做。 */
  dismiss(): void
  resumeSettingsDraft?(): void
}

// 询问的时机在 main.ts，问的界面在 1.0 的领域服务里，两边互不 import。
// 用经典界面时没人接上，一直是 null，照旧弹系统询问框。
let current: UiCloseChoiceAsker | null = null

export function askUiCloseChoice(request: UiCloseChoiceRequest): Promise<WindowCloseChoice | null> {
  // 界面这边出任何错都不能让窗口关不掉。
  return current ? current.ask(request).catch(() => null) : Promise.resolve(null)
}

/** 询问框开着时客户从托盘或菜单点了退出：要叫这个，不然退出一直等着那个框。 */
export function dismissUiCloseChoice(): void {
  current?.dismiss()
}

/** 系统退出框和界面关窗框共用，交给仍然持有草稿的那一页。 */
export function resumeUiSettingsDraft(): void {
  current?.resumeSettingsDraft?.()
}

export function attachUiCloseChoice(asker: UiCloseChoiceAsker): () => void {
  current = asker
  return () => {
    // 只摘得掉自己：后接上的那个不受影响。
    if (current === asker) current = null
  }
}
