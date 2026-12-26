import type { WindowCloseChoice } from '../window-lifecycle'

/** 请新界面问客户怎么关窗口。回 null = 界面没答应，调用方改用系统自带的询问框。 */
export type UiCloseChoiceAsker = (request: { readonly runningTaskCount: number }) => Promise<WindowCloseChoice | null>

// 询问的时机在 main.ts，问的界面在 1.0 的领域服务里，两边互不 import。
// 用经典界面时没人接上，一直是 null，照旧弹系统询问框。
let current: UiCloseChoiceAsker | null = null

export function askUiCloseChoice(request: { readonly runningTaskCount: number }): Promise<WindowCloseChoice | null> {
  // 界面这边出任何错都不能让窗口关不掉。
  return current ? current(request).catch(() => null) : Promise.resolve(null)
}

export function attachUiCloseChoice(asker: UiCloseChoiceAsker): () => void {
  current = asker
  return () => {
    // 只摘得掉自己：后接上的那个不受影响。
    if (current === asker) current = null
  }
}
