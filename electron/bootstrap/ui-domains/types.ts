import type { BrowserWindow } from 'electron'
import type { AppActivity, AppActivityReport } from '../../app-center/service'
import type { AccountWorkGate } from '../../account-work-gate'
import type { createBillingAdapter } from '../../adapters/billing'
import type { createRealmBusinesses } from '../ai-services'
import type { UiBillingClient } from '../ui-services'
import type { UiSupportHost } from '../ui-support-host'
import type { HostNotifier } from '../../platform/host-notification-bridge'
import type { RuntimeLogStore } from '../../runtime-log'
import type { SystemService } from '../../system-service'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import type { UiDomainServices } from '../../ui-bridge/domains/types'

/**
 * 一段活开始时是哪个账号。活做完、写结果、发事件之前先问一句 `isCurrent()`：
 * 换了账号、正在换，或者退出了，结果就丢掉，不写进新账号。
 */
export interface UiAccountTicket {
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
  /** 当前账号的客户端，换账号以后还是这一个，里面自己指到新账号。 */
  readonly accountClient: UiBillingClient
  /** 充值那一块已经建好的那一份。付款相关的领域从它拿服务，不要再建第二份。 */
  readonly billing: ReturnType<typeof createBillingAdapter>
  /** 当前账号那个站的对话、出图、密钥服务。每次用的时候现取，不要存着。 */
  readonly currentBusiness: () => ReturnType<ReturnType<typeof createRealmBusinesses>['ensureBusiness']>
  /** 发系统通知。 */
  readonly notify: HostNotifier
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
