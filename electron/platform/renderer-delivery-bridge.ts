import type { UiRequestedPage } from '../ui-bridge/contract'

// 主窗口缩在托盘里久了，界面进程会被关掉省内存（renderer-release.ts）；点系统通知叫回窗口时
// 界面正在重新加载，这时发过去的跳页没人接。点通知跳页在 install-system-api.ts 里发，那边和
// main.ts 互不 import，按 host-notification-bridge.ts 的做法留一个转接口：main.ts 接上以后，
// 界面没准备好的那一会儿先存着，准备好了再发。没接上（测试、旧调用方）就照旧马上发。
export type RendererDelivery = (key: string, send: () => void) => void

let sink: RendererDelivery | null = null
type PageOpener = (page: UiRequestedPage) => void
let openUiPage: PageOpener | undefined

export function deliverToMainRenderer(key: string, send: () => void): void {
  if (sink) sink(key, send)
  else send()
}

/** 1.0 没有经典界面的 onNavigate 通道。点开和窗口恢复之间也可能换了人或换了窗口。 */
export function requestUiPage(page: UiRequestedPage, isCurrent?: () => boolean): void {
  const open = openUiPage
  const deliver = sink
  if (!open || !deliver || (isCurrent && !isCurrent())) return
  deliver('onNavigate', () => {
    if (deliver === sink && open === openUiPage && (!isCurrent || isCurrent())) open(page)
  })
}

export function attachRendererDelivery(next: RendererDelivery, open?: PageOpener): void {
  sink = next
  openUiPage = open
}

export function detachRendererDelivery(previous: RendererDelivery): void {
  // 只有当前这一个才能摘掉自己，同 host-notification-bridge.ts。
  if (sink !== previous) return
  sink = null
  openUiPage = undefined
}
