import type { BrowserWindow } from 'electron'
import type { AccountWorkGate } from '../../account-work-gate'
import type { AppActivity, AppActivityReport } from '../../app-center/service'
import type { createBillingAdapter } from '../../adapters/billing'
import type { createRealmBusinesses } from '../ai-services'
import type { UiBillingClient } from '../ui-services'
import type { UiSupportHost } from '../ui-support-host'
import type { CustomerNotification, DesktopNotificationResult } from '../../desktop-notifications'
import type { IpcRegistrationOptions } from '../../ipc'
import type { HostNotifier } from '../../platform/host-notification-bridge'
import type { InstalledRelease } from '../../installed-release'
import type { NativeChatService } from '../../native-chat/service'
import type { RuntimeLogStore } from '../../runtime-log'
import type { SystemService } from '../../system-service'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import type { UiDomainServices } from '../../ui-bridge/domains/types'

/**
 * 一段活开始时是哪个账号。活做完、写结果、发事件之前先问一句 `isCurrent()`：
 * 换了人、正在换，或者退出了，结果就丢掉，不写进新账号。没换成、同一个人重新登录的，接着算。
 */
export interface UiAccountTicket {
  /** 还是同一个人时，里面的 `sessionRevision` 跟着最新的走：每次要用时现取，不要存着。 */
  readonly lease: UiAccountLease
  isCurrent(): boolean
}

/** main.ts 给的那几样。各领域都用这一份，要加新的先跟主线程说。 */
export interface UiDomainHostParts {
  /** 软件自己的数据目录。各领域放自己的子目录，跟账号有关的再按账号分开。 */
  readonly userDataDirectory: string
  readonly platform: NodeJS.Platform
  readonly runtimeLog: Pick<RuntimeLogStore, 'log' | 'exception'>
  readonly accountWork: Pick<AccountWorkGate, 'run' | 'queue'>
  /** 打开软件时恢复登录做完了。后台的活等它，再看有没有登录。 */
  readonly accountSessionReady: Promise<void>
  readonly readAccountLease: () => UiAccountLease | null
  readonly mainWindow: () => BrowserWindow | null
  readonly showMainWindow: () => void
  readonly systemService: SystemService
  /** 首页和对话页用的那一份对话服务，不要另建。经典界面里是 null。换账号时先停它、先换它，再轮到各领域。 */
  readonly nativeChat: NativeChatService | null
  /** 这次打开时是哪一版、以前有没有用过。 */
  readonly launch: {
    readonly currentVersion: string
    readonly hadPriorRun: boolean
    readonly installedRelease: InstalledRelease
  }
  /** 当前账号的客户端，换账号以后还是这一个，里面自己指到新账号。 */
  readonly accountClient: UiBillingClient
  /** 充值那一块已经建好的那一份。付款相关的领域从它拿服务，不要再建第二份。 */
  readonly billing: ReturnType<typeof createBillingAdapter>
  /**
   * 经典界面登记通道用的那一整份：设置改了以后的连带动作、更新、备份、诊断、剪贴板都在里面。
   * 只在主进程里用，不能整个交给界面。
   */
  readonly hostOptions: IpcRegistrationOptions
  /**
   * 把当前登录借给一次请求（realm-account-service.ts）。这份凭据只能发给星芒自己的服务，请求不跟跳转；
   * 不离开主进程，也不要存下来。
   */
  readonly authorizeAccountRequest: <T>(
    call: (headers: Readonly<Record<string, string>>) => Promise<T>,
    rejected: (result: T) => boolean,
  ) => Promise<T>
  /** 当前账号那个站的对话、出图、密钥服务。每次用的时候现取，不要存着。 */
  readonly currentBusiness: () => ReturnType<ReturnType<typeof createRealmBusinesses>['ensureBusiness']>
  /** 发固定那几句系统通知。 */
  readonly notify: HostNotifier
  /** 标题和正文自己写的系统通知，守客户的通知开关。界面传来的字、对话内容不要原样放进去。 */
  readonly notifyCustomer: (notice: CustomerNotification) => DesktopNotificationResult
  /** 走系统代理的普通请求。超时、大小上限、跳转、地址核对自己加（I10）。 */
  readonly sessionFetch: typeof fetch
  /** 发给中转站的请求，走哪条线路由它换。 */
  readonly routedRelayFetch: typeof fetch
  /** 检测、日志、联系客服、诊断包用的本机那几样，跟账号无关。 */
  readonly support: UiSupportHost
}

export interface UiDomainEnvironment extends UiDomainHostParts {
  /** 没登录、正在换账号时给 null。 */
  captureAccount(): UiAccountTicket | null
  /** 这次打开建好了哪几个领域。都建完以后再问，建的时候问到的不全。 */
  connectedDomainIds(): readonly string[]
  /** 各领域的 `appActivity` 合在一起，给应用中心用。 */
  readAppActivity(): AppActivityReport
}

export interface UiDomainAccountChange {
  readonly lease: UiAccountLease | null
  readonly previous: UiAccountLease | null
  /** 真的换了人，或者退出、刚登录。同一个人续期时是 false，在做的活不用停。 */
  readonly userChanged: boolean
}

/** 退出、重启装更新之前告诉客户还有什么在跑，例如 { label: '自动任务', count: 2 }。 */
export interface UiDomainActiveWork {
  readonly label: string
  readonly count: number
  /** 停下来钱可能已经扣了的写 true，退出时多提醒一句。必须写，免得忘了写就少提醒。 */
  readonly mayCost: boolean
}

export interface UiDomainRuntime<TService> {
  readonly service: TService
  /** 要换账号了：停掉在做的活。最多等 10 秒，过了就不等，晚到的结果靠 `isCurrent()` 挡住。 */
  quiesce?(): void | Promise<void>
  accountChanged?(change: UiDomainAccountChange): void
  /** 这一次登录、切换、退出做完了，成没成都叫。没换成时据此接着做。 */
  transitionSettled?(): void
  /** 断网以后又连上了。 */
  online?(): void
  /** 电脑从睡眠里醒来，这时不一定已经联网。到点该做、睡过去了的在这里补。 */
  resumed?(): void
  /** 缩到托盘久了，界面进程关掉了。主进程的活照常做。 */
  rendererReleased?(): void
  activeWork?(): readonly UiDomainActiveWork[]
  /** 应用中心要显示的：在做的、等客户点头的、出了什么错。只报当前账号的，从内存里拿，马上就回。 */
  appActivity?(): AppActivity
  /** 客户已经确定退出：把还没写完的写完，最多等 2 秒。 */
  prepareToQuit?(): void | Promise<void>
  dispose?(): void
}

/** 这台电脑、这个系统上用不了就回 null，跟没接通一样不出入口。 */
export type UiDomainFactory<TService> = (environment: UiDomainEnvironment) => UiDomainRuntime<TService> | null

export type UiDomainFactories = { readonly [TId in keyof UiDomainServices]?: UiDomainFactory<UiDomainServices[TId]> }
