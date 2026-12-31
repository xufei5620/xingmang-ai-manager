// 不要改这里。这一份抄自 xingmang/core/close-window-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiResult, UiUnsubscribe } from './common'

// 点关闭按钮、设置里又选了“每次询问”时，主进程请界面问一句。界面没答应（还没画出来、卡住了），
// 主进程改用系统自带的询问框，所以窗口在什么情况下都关得掉。

export type UiCloseChoice = 'background' | 'quit' | 'cancel'

/** 只报哪一部分还在内存里。截图和草稿原文都不经这个通道。 */
export type PendingSupportDraft = 'text' | 'screenshot' | 'both'
export type PendingSettingsDraft = 'nickname' | 'instructions' | 'both'

/** 普通对话只报没存下来的内容种类。存过附件名称不代表存过附件内容。 */
export type PendingChatDraft = 'text' | 'attachment' | 'both'

export interface UiCloseAskedEvent {
  readonly type: 'close-asked'
  readonly requestId: string
  readonly runningTaskCount: number
  /** 选退出时才显示的扣费、安装中断和未保存草稿提醒。 */
  readonly quitWarning?: string
  /** 还没存上的画布，不算在上面那个数里。退出以后就没了，要先跟客户说。 */
  readonly unsavedBoardCount: number
  readonly supportDraft?: PendingSupportDraft
  readonly settingsDraftWarning?: string
}

/** 不用再问了：主进程已经改用系统询问框，或者软件正在退出。 */
export interface UiCloseWithdrawnEvent {
  readonly type: 'close-withdrawn'
  readonly requestId: string
}

export type UiCloseWindowEvent = UiCloseAskedEvent | UiCloseWithdrawnEvent | { readonly type: 'resume-settings-draft' }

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
  /**
   * 还没存上的画布有几个，客服、邮件、自动任务、对话和设置里有没有写了一半的。只报种类，不传文字、邮箱或附件。
   * 一变就报一次，存好了就清掉，退出、重启之前照这一份问客户。登录过期时也要能报，所以跟账号没关系。
   */
  reportUnsaved(input: {
    readonly boardCount: number
    readonly supportDraft?: PendingSupportDraft
    readonly mailDraft?: boolean
    readonly automationDraft?: boolean
    readonly chatDraft?: PendingChatDraft
    readonly settingsDraft?: PendingSettingsDraft
  }): Promise<UiResult<{ readonly noted: true }, UiCloseWindowErrorCode>>
  subscribe(listener: (event: UiCloseWindowEvent) => void): UiUnsubscribe
}
