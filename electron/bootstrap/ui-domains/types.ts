import type { BrowserWindow } from 'electron'
import type { ExternalShellLauncher } from '../../system-shell'
import type { AccountWorkGate } from '../../account-work-gate'
import type { AppActivity, AppActivityReport } from '../../app-center/service'
import type { createBillingAdapter } from '../../adapters/billing'
import type { createRealmBusinesses } from '../ai-services'
import type { CodexRemoteWindowsExecution } from '../codex-remote'
import type { UiBillingClient } from '../ui-services'
import type { AiChatMessage } from '../../ai-chat-protocol'
import type { UiSupportHost } from '../ui-support-host'
import type { CustomerNotification, DesktopNotificationResult } from '../../desktop-notifications'
import type { IpcRegistrationOptions } from '../../ipc'
import type { HostedChats } from '../../native-chat/internal/types'
import type { HostNotifier } from '../../platform/host-notification-bridge'
import type { InstalledRelease } from '../../installed-release'
import type { NativeChatService } from '../../native-chat/service'
import type { RemoteFeatureGate } from '../../remote-feature-gate'
import type { RuntimeLogStore } from '../../runtime-log'
import type { SystemService } from '../../system-service'
import type { SourceMessages } from '../../message-center/types'
import type { MessageSource } from '../../ui-bridge/core/messages-contract'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import type { UiDomainServices } from '../../ui-bridge/domains/types'
import type { QuitReason } from '../../window-lifecycle'

/**
 * 一段活开始时是哪个账号。活做完、写结果、发事件之前先问一句 `isCurrent()`：
 * 换了人、正在换，或者退出了，结果就丢掉，不写进新账号。没换成、同一个人重新登录的，接着算。
 */
export interface UiAccountTicket {
  /** 还是同一个人时，里面的 `sessionRevision` 跟着最新的走：每次要用时现取，不要存着。 */
  readonly lease: UiAccountLease
  isCurrent(): boolean
}

export type UnattendedModelFamily = 'deepseek' | 'gpt' | 'claude' | 'grok' | 'gemini'

/**
 * 没人看着时替客户问一次模型，Bot 和邮件共用。`electron/unattended-model` 合进来以后，它的
 * `UnattendedModelClient` 就是这个样子，直接换成它的类型。
 */
export interface UnattendedModelPort {
  /** 只查有没有型号，不请求模型，不扣费。 */
  listOptions(): Promise<readonly {
    readonly family: UnattendedModelFamily
    readonly displayName: string
    readonly available: boolean
    readonly unavailableReason: string | null
  }[]>
  /** 只发一次，不带工具，不自动重试。`onHandedOver` 在真正发出去之前等它做完，抛错就不发。 */
  complete(request: {
    readonly family: UnattendedModelFamily
    readonly messages: readonly AiChatMessage[]
    readonly signal: AbortSignal
    onHandedOver(target: { readonly group: string; readonly model: string }): Promise<void>
  }): Promise<string>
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
  /**
   * 仅确认是默认工作区时返回 null。项目失效、对话找不到或换了账号均抛错。
   * 没有对话服务的写 undefined，不能省：省了编译不报，从对话里「打开原版」就一直打不开（M88 真机查出）。
   */
  readonly resolveConversationWorkspace: ((conversationId: string, providerId: 'codex' | 'claude' | 'dsh') => Promise<string | null>) | undefined
  /** 上面那一份从换账号里恢复好了没有。没好就去读、去发，只会得到「账号已切换」。平时立刻回，没登录时一直等到登录好。 */
  readonly whenChatReady: () => Promise<void>
  /**
   * 替客户在后台发消息用的入口（分工、群聊、自动任务、遥控），各拿自己那一个 `port`。经典界面里是 null。
   * 停、换账号、退出都由首页那一份带着做，领域里不要叫；在跑几个要自己用 `activeWork` 报，首页不替你数。
   */
  readonly hostedChats: () => HostedChats | null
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
  /** 没人看着时用的模型。每次用的时候现取，还没有时是 null。 */
  readonly unattendedModel: () => UnattendedModelPort | null
  /** 这次打开是不是管理员权限，启动时探测好的。 */
  readonly windowsExecution: CodexRemoteWindowsExecution
  /** 服务状态文件里关掉的功能。`hostOptions` 里那份只有 `assertOn`，用这一份。 */
  readonly remoteFeatures: Pick<RemoteFeatureGate, 'isOff' | 'assertOn' | 'subscribe'>
  /** 检测、日志、联系客服、诊断包用的本机那几样，跟账号无关。 */
  readonly support: UiSupportHost
}

export interface UiDomainEnvironment extends UiDomainHostParts {
  /** 打开文件、文件夹、网址都用它，不要直接用 Electron 的 shell。系统打不开时抛错，原因里可能带完整路径，不要传给界面。 */
  readonly externalShell: ExternalShellLauncher
  /** 没登录、正在换账号时给 null。 */
  captureAccount(): UiAccountTicket | null
  /** 素材盘已重新核对，可以补存当前账号手里的作品。 */
  mediaFolderReady?(userId: number): void
  /** 客户正看着主窗口时不弹，页面上自己会显示；别的跟 `notifyCustomer` 一样。做完了、在等他处理的用这个。 */
  notifyWhenAway(notice: CustomerNotification): DesktopNotificationResult
  /** 开机启动跟设置页是同一个开关。读不到、这台电脑设不了是 null。 */
  readLaunchAtLogin(): Promise<boolean | null>
  writeLaunchAtLogin(enabled: boolean): Promise<void>
  /** 这次打开建好了哪几个领域。都建完以后再问，建的时候问到的不全。 */
  connectedDomainIds(): readonly string[]
  /** 各领域的 `appActivity` 合在一起，给应用中心用。 */
  readAppActivity(): AppActivityReport
  /** 各领域的 `messages`，给消息中心用。都建完以后再问。 */
  messageSources(): ReadonlyMap<MessageSource, SourceMessages>
}

export interface UiDomainAccountChange {
  readonly lease: UiAccountLease | null
  readonly previous: UiAccountLease | null
  /** 真的换了人，或者退出、刚登录。同一个人续期时是 false，在做的活不用停。 */
  readonly userChanged: boolean
}

/** 关窗口时要认出这一样：安装队列里的同一个安装不能再算一次。 */
export const toolInstallWorkLabel = '工具安装'

/** 退出、重启装更新之前告诉客户还有什么在跑，例如 { label: '自动任务', count: 2 }。 */
export interface UiDomainActiveWork {
  readonly label: string
  readonly count: number
  /** 停下来钱可能已经扣了的写 true，退出时多提醒一句。必须写，免得忘了写就少提醒。 */
  readonly mayCost: boolean
  /**
   * `count` 里有几项不随账号停：换账号、退出登录以后照样做完，例如装到一半的工具。
   * 不写就是全都会停。只管换账号、退出登录那两句提示，关掉软件时一样都会断。
   */
  readonly keepsRunning?: number
  /** `count` 里有几项关掉软件也不丢、下次打开接着做，例如服务端已经收下的视频。退出、重启、关窗口都不拿它们来问。 */
  readonly resumesNextTime?: number
  /** 客户写好的消息，不是在做的任务：`unsent` 退出就没了；`maybe-sent` 可能已经发出，不能叫他重发。 */
  readonly message?: 'unsent' | 'maybe-sent'
  /** 客户做好了、还没存上的东西，退出就没了。`label` 是它叫什么，例如「画布」。 */
  readonly unsaved?: true
}

export interface UiDomainQuit {
  readonly reason: QuitReason
  /** 对话和各领域并行收尾。这里只表明等完了，工具是否关掉要看各自的回话。 */
  readonly chatStopped?: Promise<void>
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
  folderReady?(): void
  /** 首页这次查到状态的工具，包含尚未安装的。`notConfigured` 是其中账号用不了的（没有型号、被停用）。 */
  homeProviders?(reached: readonly string[], notConfigured: readonly string[]): void
  /** 电脑从睡眠里醒来，这时不一定已经联网。到点该做、睡过去了的在这里补。 */
  resumed?(): void
  /** 换了线路要客户重开工具、Codex 的对话太大这类话，可能有新的了（设置快照里的 toolRouteRestartHint、codexPayloadNotice）。 */
  toolNoticed?(): void
  /** 缩到托盘久了，界面进程关掉了。主进程的活照常做。 */
  rendererReleased?(): void
  activeWork?(): readonly UiDomainActiveWork[]
  /** 应用中心要显示的：在做的、等客户点头的、出了什么错。只报当前账号的，从内存里拿，马上就回。 */
  appActivity?(): AppActivity
  /** 要出现在消息中心的：做完的、没做成的、等客户处理的。领域编号要先写进 `MessageSource`。 */
  readonly messages?: SourceMessages
  /** 客户已经确定退出：把还没写完的写完，最多等 2 秒。 */
  prepareToQuit?(quit?: UiDomainQuit): void | Promise<void>
  /** 准备退出以后又没退成（更新没装上）：接着干活。停着的那段不发请求，被停下的也不自动再发。 */
  quitAborted?(): void | Promise<void>
  dispose?(): void
}

/** 这台电脑、这个系统上用不了就回 null，跟没接通一样不出入口。 */
export type UiDomainFactory<TService> = (environment: UiDomainEnvironment) => UiDomainRuntime<TService> | null

export type UiDomainFactories = { readonly [TId in keyof UiDomainServices]?: UiDomainFactory<UiDomainServices[TId]> }
