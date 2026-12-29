import type {
  AccountDomainService,
  BillingDomainService,
  ChatBridgeService,
  UiPlatformId,
  UiResult,
  UiUnsubscribe,
} from '../../core/index'

export interface UiWindowState {
  readonly platform: UiPlatformId
  readonly maximized: boolean
  /** 缺省为非全屏，与最大化分别判断。 */
  readonly fullScreen?: boolean
  readonly theme: 'light' | 'dark'
  /** 客户选的外观；theme 是现在实际显示的那一种。 */
  readonly themeChoice: UiThemeChoice
}

export type UiThemeChoice = 'light' | 'dark' | 'auto'

/** 只说要开哪一个，网址由主进程定。 */
export type UiWindowLinkTarget = 'account-website' | 'terms' | 'privacy' | 'support'

/** 托盘菜单、系统通知要界面打开的那一页。 */
export type UiRequestedPage = 'recharge' | 'settings' | 'updates' | 'home' | 'messages' | 'agents' | 'usage' | 'automations' | 'mail' | 'help'

export type UiScaleShortcut = 'larger' | 'smaller' | 'reset'

export type UiWindowEvent =
  | {
      readonly type: 'state-changed'
      readonly state: UiWindowState
    }
  | {
      readonly type: 'page-requested'
      readonly page: UiRequestedPage
      readonly source?: 'notification'
    }
  | { readonly type: 'scale-requested'; readonly shortcut: UiScaleShortcut }
  | { readonly type: 'notification-account-mismatch' }

export interface UiWindowActivity {
  readonly busy: boolean
  readonly work: readonly string[]
}

export interface UiWindowService {
  getState(): Promise<UiResult<UiWindowState, 'UNAVAILABLE'>>
  minimize(): Promise<UiResult<{ readonly minimized: true }, 'UNAVAILABLE'>>
  /** 上次的登录还留着、只是连不上时，马上再试一次，不等下一次自动重试。 */
  retrySignIn(): Promise<UiResult<{ readonly signedIn: boolean }, 'UNAVAILABLE'>>
  /** 重新打开星芒。还有事没做完时先问，客户取消给 `restarting: false`。 */
  restartApp(): Promise<UiResult<{ readonly restarting: boolean }, 'UNAVAILABLE'>>
  toggleMaximize(): Promise<UiResult<{ readonly maximized: boolean }, 'UNAVAILABLE'>>
  close(): Promise<UiResult<{ readonly closed: true }, 'UNAVAILABLE'>>
  setThemeChoice(input: { readonly choice: UiThemeChoice }): Promise<UiResult<{ readonly saved: true }, 'UNAVAILABLE'>>
  openLink(input: { readonly target: UiWindowLinkTarget }): Promise<UiResult<{ readonly opened: true }, 'UNAVAILABLE'>>
  reportReady(activity: UiWindowActivity): Promise<UiResult<{ readonly recorded: true }, 'UNAVAILABLE' | 'INVALID_INPUT'>>
  subscribe(listener: (event: UiWindowEvent) => void): UiUnsubscribe
}

/** 主界面，或者整个界面画不出来时换上的那一页。 */
export type UiRecoveryPage = 'interface' | 'crash'

export interface UiRecoveryInfo {
  /** 问不到就没有这一项，不能当成 0。 */
  readonly runningTasks?: number
  readonly supportQrUrl?: string
}

export interface UiRecoveryService {
  reportFailure(input: { readonly page: UiRecoveryPage; readonly message: string }): Promise<UiResult<{ readonly recorded: true }, 'UNAVAILABLE' | 'INVALID_INPUT'>>
  getInfo(): Promise<UiResult<UiRecoveryInfo, 'UNAVAILABLE'>>
  reload(): Promise<UiResult<{ readonly reloading: true }, 'UNAVAILABLE'>>
  /** 客户在保存框里点了取消，folderName 是 null。 */
  exportReport(): Promise<UiResult<{ readonly folderName: string | null }, 'UNAVAILABLE'>>
  openReportFolder(): Promise<UiResult<{ readonly opened: true }, 'UNAVAILABLE'>>
  /** 从登录页切换时，取消退出会返回 restarting: false。 */
  returnToClassic(): Promise<UiResult<{ readonly restarting: boolean }, 'UNAVAILABLE'>>
}

/** 公用部分给每个方法都加的错误码，跟 electron/ui-bridge/domains/define.ts 一样。 */
export type UiDomainBaseErrorCode = 'INVALID_INPUT' | 'ACCOUNT_SWITCHED' | 'UNAUTHENTICATED' | 'UNAVAILABLE'

export type UiDomainApi<TService> = {
  readonly [TName in keyof TService]: TName extends 'subscribe'
    ? TService[TName]
    : TService[TName] extends (...args: infer TArgs) => Promise<UiResult<infer TData, infer TCode>>
      ? (...args: TArgs) => Promise<UiResult<TData, TCode | UiDomainBaseErrorCode>>
      : never
}

/**
 * 各领域的接口。这里不写，由用到它的页面文件自己加，加领域就不用都来改这一份：
 *   declare module '../bridge' {
 *     interface UiDomainApis { readonly mail: UiDomainApi<MailDomainService> }
 *   }
 */
export interface UiDomainApis {}

export interface UiDomainNames {
  readonly ready: readonly string[]
  /** 该有、但这次打开没起来的。故意没开放的不在里面。 */
  readonly failed: readonly string[]
}

export interface UiDomainAccess {
  /** 这次打开接好了的，和没起来的领域。 */
  list(): Promise<UiResult<UiDomainNames>>
  /** 绑在这一次登录上的各领域；没登录传 null。 */
  forSession(sessionRevision: number | null): UiDomainApis
}

export interface XingmangUiBridgeApi {
  readonly account: AccountDomainService
  readonly billing: BillingDomainService
  readonly chat: ChatBridgeService
  readonly window: UiWindowService
  readonly recovery: UiRecoveryService
  readonly domains: UiDomainAccess
}

declare global {
  interface Window {
    xingmangUi?: XingmangUiBridgeApi
  }
}

export function readXingmangUiBridge(): XingmangUiBridgeApi | null {
  if (typeof window === 'undefined' || !window.xingmangUi) return null
  return window.xingmangUi
}
