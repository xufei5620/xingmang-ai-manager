// 不要改这里。这一份抄自 xingmang/core/desktop-control-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiResult, UiUnsubscribe } from './common'

/**
 * 电脑操控：客户允许以后，AI 在这台电脑上看指定软件的窗口、点按钮、填字。
 *
 * 界面能做的只有：开关、回答“允不允许操作这个软件”、停下来。每次都要重新允许，没有“以后都允许”。
 * “提交、删除前确认”只能在盖在桌面上的操作条里点，不在这份接口里：主界面里还有别的内容，
 * 这一下不经过它。做法见 docs/1.0/20-desktop-control.md。
 */

/** 始终禁止的几类：付款，登录和密码，系统设置和终端这些。画面按它写那句原因，更细的话由主进程放在 `message` 里。 */
export const DESKTOP_BLOCKED_APP_KINDS = ['payment', 'sign-in', 'system'] as const

export type DesktopBlockedAppKind = (typeof DESKTOP_BLOCKED_APP_KINDS)[number]

export const DESKTOP_SYSTEM_PERMISSIONS = ['accessibility', 'screenRecording'] as const

export type DesktopSystemPermission = (typeof DESKTOP_SYSTEM_PERMISSIONS)[number]

/** 按钮就两个：“允许一次”和“拒绝”。允许的是操作这一个软件这一次：停了、换了软件、下一条消息都重新问。 */
export const DESKTOP_REQUEST_ANSWERS = ['allow-once', 'refuse'] as const

export type DesktopRequestAnswer = (typeof DESKTOP_REQUEST_ANSWERS)[number]

export type DesktopControlErrorCode =
  | 'DESKTOP_CONTROL_OFF'
  /** 这台电脑、这个系统上用不了，或者暂时停用了。 */
  | 'DESKTOP_CONTROL_UNSUPPORTED'
  /** 已经回答过、过了 10 分钟，或者这一轮已经停了。 */
  | 'DESKTOP_REQUEST_EXPIRED'
  | 'DESKTOP_OPERATION_NOT_FOUND'
  | 'DESKTOP_ACTION_FAILED'

/** 名字和图标由主进程从系统里认出来，不用 AI 报的名字。 */
export interface DesktopApp {
  /** 按程序路径和签名算出来的编号，不含路径。 */
  readonly id: string
  readonly name: string
  /** 图标，`data:image/png` 地址，没有就由画面画一个默认的。 */
  readonly iconUrl?: string
}

export type DesktopControlState =
  | { readonly status: 'off' }
  | { readonly status: 'downloading', readonly percent: number, readonly sizeLabel: string }
  | { readonly status: 'download-failed' }
  /** Mac 上要客户自己到系统设置里打开两项。 */
  | { readonly status: 'needs-permission', readonly accessibility: boolean, readonly screenRecording: boolean }
  /** 以管理员身份运行时一律不开。 */
  | { readonly status: 'elevated' }
  | { readonly status: 'on' }
  /** Linux、系统太旧、暂时停用。`message` 是给客户看的原因。 */
  | { readonly status: 'unavailable', readonly message: string }

export interface DesktopControlSettings {
  /** 入口要不要放出来。Mac 上还没做，设置里那一页、输入框旁边那一项都不出现；为 false 时别的几项不用看。 */
  readonly offered: boolean
  readonly state: DesktopControlState
  readonly pauseOnInput: boolean
  /** 这个账号在这台电脑上打开过没有。没打开过的，打开之前先让客户看一遍 `DESKTOP_CONTROL_NOTICE`。 */
  readonly openedBefore: boolean
}

/** 第一次打开时写明，设置里也一直写着。 */
export const DESKTOP_CONTROL_NOTICE = '操作时看到的窗口内容会发给正在对话的 AI。Claude、Codex 会在这台电脑上保存对话记录，里面有窗口的截图。' as const

/** 做到第几项。是 AI 自己报的数，只用来显示。没报过总数就整个不给。 */
export interface DesktopOperationProgress {
  /** 例如“已录入”。 */
  readonly verb: string
  readonly done: number
  readonly total: number
  readonly unit: string
}

export type DesktopPauseReason =
  /** 客户自己动了鼠标或键盘。 */
  | 'customer-input'
  /** 客户在操作条上点了暂停。 */
  | 'customer-paused'
  /** 到了只能客户自己做的一步：付款、填密码、选文件。 */
  | 'hand-over'
  /** 那个软件的窗口不在最前面了，或者被别的窗口盖住了。 */
  | 'window-changed'
  /** 连着做了很久或很多步，停下来问一声还要不要接着做。 */
  | 'limit-reached'

export type DesktopStopReason =
  /** 按了 Esc、点了停止、不同意提交，或者停了这一轮对话。 */
  | 'customer'
  /** 锁屏、睡眠、换账号、退出、窗口关了。 */
  | 'interrupted'
  | 'failed'

interface DesktopActivityBase {
  readonly conversationId: string
  readonly turnId: string
  readonly app: DesktopApp
}

export type DesktopControlActivity =
  /**
   * 等客户回答允不允许，放在输入框的位置，不是弹窗。三行：标题“操作‘进销存’”用 `app.name`；
   * “AI 说明：录入 40 笔出库单”后半句用 `task`，那是 AI 自己写的，前面必须写明；最后一行“操作时会占用鼠标和键盘”。
   */
  | DesktopActivityBase & { readonly kind: 'request', readonly requestId: string, readonly task: string, readonly expiresAt: string }
  | DesktopActivityBase & { readonly kind: 'refused', readonly requestId: string }
  /** 这个软件做不了，例如里面是网页。没有问过客户，也没有动过它。`message` 就一句话，直接显示。 */
  | DesktopActivityBase & { readonly kind: 'unsupported', readonly message: string }
  | DesktopActivityBase & {
    readonly kind: 'operating'
    readonly operationId: string
    /** `confirming` 时要到操作条里点，这里只显示“待确认”。 */
    readonly status: 'running' | 'paused' | 'confirming'
    readonly pauseReason?: DesktopPauseReason
    readonly progress?: DesktopOperationProgress
  }
  /** 碰到了始终禁止的软件或画面。已经停住，客户切回原来的窗口点继续才接着做。 */
  | DesktopActivityBase & {
    readonly kind: 'blocked'
    readonly operationId: string
    readonly blocked: DesktopBlockedAppKind
    readonly message: string
  }
  /** 停了。做完的不撤回。接着做是另发一条消息，不是恢复这一次。 */
  | DesktopActivityBase & {
    readonly kind: 'stopped'
    readonly operationId: string
    readonly reason: DesktopStopReason
    readonly message: string
    readonly progress?: DesktopOperationProgress
  }
  | DesktopActivityBase & { readonly kind: 'finished', readonly operationId: string, readonly progress?: DesktopOperationProgress }

export type DesktopControlEvent =
  | { readonly type: 'settings-changed', readonly sessionRevision: number, readonly settings: DesktopControlSettings }
  | { readonly type: 'activity-changed', readonly sessionRevision: number, readonly activity: DesktopControlActivity }

export interface DesktopSetPauseOnInputInput {
  readonly enabled: boolean
}

export interface DesktopOpenPermissionInput {
  readonly permission: DesktopSystemPermission
}

export interface DesktopGetActivityInput {
  readonly conversationId: string
}

export interface DesktopAnswerRequestInput {
  readonly requestId: string
  readonly answer: DesktopRequestAnswer
}

export interface DesktopOperationRefInput {
  readonly operationId: string
}

export interface DesktopControlService {
  getSettings(): Promise<UiResult<DesktopControlSettings, DesktopControlErrorCode>>
  /** 打开电脑操控。Windows 上第一次会开始下载组件，进度走事件；下载失败后重试也是它。 */
  enable(): Promise<UiResult<DesktopControlSettings, DesktopControlErrorCode>>
  /** 关掉。正在操作的马上停，允许过的软件留着，下次打开还在。 */
  disable(): Promise<UiResult<DesktopControlSettings, DesktopControlErrorCode>>
  cancelDownload(): Promise<UiResult<DesktopControlSettings, DesktopControlErrorCode>>
  /** 以普通身份重新打开星芒。 */
  restartNormally(): Promise<UiResult<null, DesktopControlErrorCode>>
  /** Mac 上打开系统设置里对应的那一页。 */
  openPermission(input: DesktopOpenPermissionInput): Promise<UiResult<null, DesktopControlErrorCode>>
  setPauseOnInput(input: DesktopSetPauseOnInputInput): Promise<UiResult<DesktopControlSettings, DesktopControlErrorCode>>
  /** 打开一条对话时取一次它最近的那一件，之后跟事件走。没用过给 null。 */
  getActivity(input: DesktopGetActivityInput): Promise<UiResult<DesktopControlActivity | null, DesktopControlErrorCode>>
  answerRequest(input: DesktopAnswerRequestInput): Promise<UiResult<null, DesktopControlErrorCode>>
  /** 把星芒的窗口收起来，露出正在操作的那个软件。 */
  showDesktop(input: DesktopOperationRefInput): Promise<UiResult<null, DesktopControlErrorCode>>
  /** 碰到禁止的软件停住以后，客户点了继续。 */
  continueOperation(input: DesktopOperationRefInput): Promise<UiResult<null, DesktopControlErrorCode>>
  stopOperation(input: DesktopOperationRefInput): Promise<UiResult<null, DesktopControlErrorCode>>
  subscribe(listener: (event: DesktopControlEvent) => void): UiUnsubscribe
}
