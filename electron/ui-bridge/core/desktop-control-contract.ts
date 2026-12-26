// 不要改这里。这一份抄自 xingmang/core/desktop-control-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiResult, UiUnsubscribe } from './common'

/**
 * 电脑操控：客户允许以后，AI 在这台电脑上看指定软件的窗口、点按钮、填字。
 *
 * 界面能做的只有：开关、管允许的软件、回答“允不允许操作这个软件”、停下来。
 * “提交、删除前确认”只能在盖在桌面上的操作条里点，不在这份接口里：主界面里还有别的内容，
 * 这一下不经过它。做法见 docs/1.0/20-desktop-control.md。
 */

/** 每次都要客户点头的动作，不受“始终允许”影响。认不出点的是什么时也问，写 `unrecognized`。付款不在里面：付款一律请客户自己点。 */
export const DESKTOP_CONFIRMATION_KINDS = ['submit', 'delete', 'unrecognized'] as const

export type DesktopConfirmationKind = (typeof DESKTOP_CONFIRMATION_KINDS)[number]

/** 始终禁止的几类：付款，登录和密码，系统设置和终端这些。画面按它写那句原因，更细的话由主进程放在 `message` 里。 */
export const DESKTOP_BLOCKED_APP_KINDS = ['payment', 'sign-in', 'system'] as const

export type DesktopBlockedAppKind = (typeof DESKTOP_BLOCKED_APP_KINDS)[number]

export const DESKTOP_SYSTEM_PERMISSIONS = ['accessibility', 'screenRecording'] as const

export type DesktopSystemPermission = (typeof DESKTOP_SYSTEM_PERMISSIONS)[number]

export const DESKTOP_REQUEST_ANSWERS = ['allow-once', 'allow-always', 'refuse'] as const

export type DesktopRequestAnswer = (typeof DESKTOP_REQUEST_ANSWERS)[number]

export type DesktopControlErrorCode =
  | 'DESKTOP_CONTROL_OFF'
  /** 这台电脑、这个系统上用不了，或者暂时停用了。 */
  | 'DESKTOP_CONTROL_UNSUPPORTED'
  | 'DESKTOP_APP_NOT_FOUND'
  | 'DESKTOP_APP_BLOCKED'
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

export interface DesktopAllowedApp extends DesktopApp {
  /** true 是始终允许，false 是每次询问。 */
  readonly always: boolean
  /** 程序跟允许时不一样了（换了签名，或者没签名的程序更新了）：已改回每次询问，等客户再选一次。 */
  readonly changed?: true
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
  readonly state: DesktopControlState
  readonly allowedApps: readonly DesktopAllowedApp[]
  /** 正开着、还能加的软件，不含始终禁止的那几类。 */
  readonly addableApps: readonly DesktopApp[]
  readonly pauseOnInput: boolean
}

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
  /** 等客户回答允不允许。`task` 是 AI 说的要做什么，前面已经写明是谁说的。 */
  | DesktopActivityBase & { readonly kind: 'request', readonly requestId: string, readonly task: string, readonly expiresAt: string }
  | DesktopActivityBase & { readonly kind: 'refused', readonly requestId: string }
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

/** 操作条窗口拿到的内容。它只收这一份、只回下面四个动作，别的什么都没有。 */
export interface DesktopOperationBarView {
  readonly operationId: string
  readonly providerId: string
  readonly providerName: string
  readonly appName: string
  readonly progress?: DesktopOperationProgress
  /** 没报进度时写正在做的那一步；暂停时写客户该做什么。 */
  readonly step?: string
  readonly state:
    | { readonly status: 'running' }
    | { readonly status: 'paused', readonly reason: DesktopPauseReason }
    | {
      readonly status: 'confirming'
      /** 每问一次换一个，回答时带回来，点到上一次的不算。 */
      readonly confirmationId: string
      readonly kind: DesktopConfirmationKind
      /** 用的是从窗口里读到的按钮名字，不是 AI 说的。 */
      readonly question: string
      readonly consequence?: string
    }
}

export type DesktopOperationBarAction =
  | { readonly type: 'pause', readonly operationId: string }
  | { readonly type: 'resume', readonly operationId: string }
  | { readonly type: 'stop', readonly operationId: string }
  | { readonly type: 'confirm', readonly operationId: string, readonly confirmationId: string }

export type DesktopControlEvent =
  | { readonly type: 'settings-changed', readonly sessionRevision: number, readonly settings: DesktopControlSettings }
  | { readonly type: 'activity-changed', readonly sessionRevision: number, readonly activity: DesktopControlActivity }

export interface DesktopAppRefInput {
  readonly appId: string
}

export interface DesktopSetAppPermissionInput {
  readonly appId: string
  readonly always: boolean
}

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
  addApp(input: DesktopAppRefInput): Promise<UiResult<DesktopControlSettings, DesktopControlErrorCode>>
  removeApp(input: DesktopAppRefInput): Promise<UiResult<DesktopControlSettings, DesktopControlErrorCode>>
  setAppPermission(input: DesktopSetAppPermissionInput): Promise<UiResult<DesktopControlSettings, DesktopControlErrorCode>>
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
