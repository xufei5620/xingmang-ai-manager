import { randomUUID } from 'node:crypto'
import type { UiRequestedPage } from '../ui-bridge/contract'

// 主窗口缩在托盘里久了，界面进程会被关掉省内存（renderer-release.ts）；点系统通知叫回窗口时
// 界面正在重新加载，这时发过去的跳页没人接。点通知跳页在 install-system-api.ts 里发，那边和
// main.ts 互不 import，按 host-notification-bridge.ts 的做法留一个转接口：main.ts 接上以后，
// 界面没准备好的那一会儿先存着，准备好了再发。没接上（测试、旧调用方）就照旧马上发。
export type RendererDelivery = (key: string, send: () => void) => void

let sink: RendererDelivery | null = null
type PageOpener = (page: UiRequestedPage) => void
let openUiPage: PageOpener | undefined
let reportMismatch: (() => void) | undefined

/** 只留在主进程。换人和退出使旧通知永久失效，即使后来又切回同一账号。 */
export interface NotificationAccount {
  readonly generation: number
  isCurrent(): boolean
  onLeave(close: () => void): () => void
}

let generation = 0
let account: (NotificationAccount & { owner: string; cliScope: string; closeAll(): void }) | null = null

export function setNotificationAccount(owner: string | null, isCurrent: () => boolean = () => false): void {
  if ((account?.owner ?? null) === owner) return
  const previous = account
  const closeNotices = new Set<() => void>()
  const next = ++generation
  account = owner === null ? null : {
    owner,
    generation: next,
    // 终端可能活得比星芒久。启动代次重开会从头计数，传给工具的标记必须每次另取，不能带账号内容。
    cliScope: randomUUID().replaceAll('-', ''),
    isCurrent: () => generation === next && isCurrent(),
    onLeave(close) {
      closeNotices.add(close)
      return () => { closeNotices.delete(close) }
    },
    closeAll() {
      for (const close of closeNotices) close()
      closeNotices.clear()
    },
  }
  previous?.closeAll()
}

export function captureNotificationAccount(): NotificationAccount | null {
  return account?.isCurrent() ? account : null
}

export function currentCliNotificationScope(): string | null {
  return account?.isCurrent() ? account.cliScope : null
}

export function deliverToMainRenderer(key: string, send: () => void): void {
  if (sink) sink(key, send)
  else send()
}

/** 点击时已换人就只投递提示。窗口加载期间也可能换人，真正交给界面前再查一次。 */
export function deliverNotificationClick(send: (open?: PageOpener) => void, isCurrent?: () => boolean): void {
  const open = openUiPage
  const deliver = sink
  const mismatch = reportMismatch
  const allowed = !isCurrent || isCurrent()
  if (!allowed && !mismatch) return
  deliverToMainRenderer('onNavigate', () => {
    if (deliver !== sink || open !== openUiPage || mismatch !== reportMismatch) return
    if (!allowed || (isCurrent && !isCurrent())) mismatch?.()
    else send(open)
  })
}

export function requestUiPage(page: UiRequestedPage, isCurrent?: () => boolean): void {
  if (openUiPage) deliverNotificationClick((open) => open?.(page), isCurrent)
}

export function attachRendererDelivery(next: RendererDelivery, open?: PageOpener, mismatch?: () => void): void {
  sink = next
  openUiPage = open
  reportMismatch = mismatch
}

export function detachRendererDelivery(previous: RendererDelivery): void {
  // 只有当前这一个才能摘掉自己，同 host-notification-bridge.ts。
  if (sink !== previous) return
  sink = null
  openUiPage = undefined
  reportMismatch = undefined
}
