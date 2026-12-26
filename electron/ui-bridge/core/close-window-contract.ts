// 不要改这里。这一份抄自 xingmang/core/close-window-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiResult, UiUnsubscribe } from './common'

// 点关闭按钮、设置里又选了“每次询问”时，主进程请界面问一句。界面没答应（还没画出来、卡住了），
// 主进程改用系统自带的询问框，所以窗口在什么情况下都关得掉。

export type UiCloseChoice = 'background' | 'quit' | 'cancel'

export interface UiCloseAskedEvent {
  readonly type: 'close-asked'
  readonly requestId: string
  readonly runningTaskCount: number
}

/** 不用再问了：主进程已经改用系统询问框，或者软件正在退出。 */
export interface UiCloseWithdrawnEvent {
  readonly type: 'close-withdrawn'
  readonly requestId: string
}

export type UiCloseWindowEvent = UiCloseAskedEvent | UiCloseWithdrawnEvent

export type UiCloseWindowErrorCode = 'EXPIRED'

export interface UiCloseAnswer {
  readonly requestId: string
  readonly choice: UiCloseChoice
  /** 勾了“不再询问”。选取消时不记。 */
  readonly remember: boolean
}

export interface CloseWindowDomainService {
  /** 已经把询问框画出来了。要在 2 秒内叫，不然主进程改用系统询问框。 */
  confirmShown(input: { readonly requestId: string }): Promise<UiResult<{ readonly shown: true }, UiCloseWindowErrorCode>>
  answer(input: UiCloseAnswer): Promise<UiResult<{ readonly accepted: true }, UiCloseWindowErrorCode>>
  subscribe(listener: (event: UiCloseWindowEvent) => void): UiUnsubscribe
}
