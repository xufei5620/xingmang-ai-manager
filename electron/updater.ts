import type { UpdateFileInfo, UpdateInfo } from 'builder-util-runtime'
import type { autoUpdater } from 'electron-updater'
import { isChineseSentence } from './chinese-sentence'
import type { LinuxUpdatePackage } from './linux-update-handoff'
import type { MacUpdateChannel } from './macos-update-channel'
import { resolveMacosUpdateBlock } from './macos-update-compatibility'
import { classifyNetworkFailure, isNetworkAuthenticationResponse, isProxyAuthFailure, isProxyConnectionFailure, isServiceUnavailableResponse, networkAuthenticationMessage, updateNetworkFailureMessages } from './network-failure'
import { redactSecretQueryParameters, redactSecretShapes } from './redaction-patterns'
import type { RemoteFeatureId } from './remote-features'
import { isOlderReleaseGuard, resolveFeaturesOffFor, resolveKnownIssuesFor, resolveMinimumVersionFor, resolveReleaseGuardFor, resolveReleasePlatforms, type KnownIssue, type ReleaseGuard, type ServiceMaintenance, type ServiceRollout, type ServiceStatus, type ServiceSwitches } from './service-status'
import { uiPageNames } from './ui-page-names'
import { supportsMacDeveloperIdVersion } from './update-feed-route'
import type { UpdateSignatureVerdict } from './update-package-signature'
import type { UpdateCheckObservation } from './update-request-guard'
import type { WindowsUpdateHandoffOutcome, WindowsUpdateHandoffPackage } from './windows-update-handoff'
import { compareVersionsBy, isUpdateBelowRequiredVersion, parseUpdateVersion } from './versions'

export type UpdatePhase =
  | 'disabled'
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'cancelled'
  | 'error'

/**
 * 哪一步失败了。`phase` 回答不了这个问题：检查失败、下载失败都落在 `error`，而
 * 安装失败为了留住已校验的安装包，刻意停在 `downloaded`。界面只看 `error` 就只能
 * 说一句「更新没有装上」，于是断网点一次「检查更新」也会被告知更新装不上——更新
 * 其实根本没开始下。这个字段让界面按步骤说话，并给出这一步对应的重试动作。
 */
export type UpdateFailedStep = 'check' | 'download' | 'install'

/**
 * 新版本怎么装上。缺省（快照里没有这一项）＝安装器接手退出、装完自动重开，Windows 和
 * Mac 一直是这样。
 *
 * - 'system-installer'：Linux 的 .deb。下好并核对后交给这台电脑自己的安装程序打开，软件
 *   随即关掉；客户在系统的安装窗口里点「安装」、输入开机密码，装好后自己重新打开。软件
 *   从不提权，所以既不在退出时、也不在打开时自动装，每次都由客户点一下。
 * - 'manual'：这种装法自动更新用不了（Linux 上不是用 .deb 装的，electron-updater 对它
 *   什么也不做）。阶段停在 disabled，界面请客户去下载页手动下新版本。
 */
export type UpdateInstallMethod = 'system-installer' | 'manual'

/**
 * 下载前量出来的空间缺口。不是错误：新版本照旧摆在那里（phase 仍是 available），
 * 只是这一轮没下。放进 `error` 会让界面喊「下载更新失败」，可一个字节都还没下。
 */
export interface UpdateDiskShortfall {
  /** 装这次更新估计要空出来的字节数。*/
  neededBytes: number
  /** 下载目录所在盘此刻剩下的字节数。*/
  freeBytes: number
}

export interface UpdateDownloadOptions {
  /** 用户看过「空间可能不够」后仍坚持要下：跳过这一次的空间预检。*/
  ignoreDiskSpace?: boolean
}

/**
 * 定义在这里而不是 installed-release.ts：这个类型经 ipc-contract.ts 进渲染层的
 * 程序图，而那个模块要读文件（node:fs），不能被拖进去（AGENTS.md T9）。
 */
export interface InstalledRelease {
  /** 这次启动是更新后的第一次。 */
  justUpdated: boolean
  /** 上次运行的版本；从还没有这项记录的旧版升上来时不知道，为 null。 */
  previousVersion: string | null
  /** 本版随包带的用户可见改动；构建时 release-notes.md 顶节不是这一版（日常测试包）时为 null。 */
  notes: string[] | null
}

export interface UpdateSnapshot {
  phase: UpdatePhase
  currentVersion: string
  availableVersion: string | null
  releaseName: string | null
  releaseNotesText: string | null
  checkedAt: string | null
  progress: {
    percent: number
    bytesPerSecond: number
    transferred: number
    total: number
    /**
     * 最近一段时间的平均速度（字节/秒），界面上写「每秒多快」用这个，不用上面那个
     * electron-updater 原样给的瞬时值——那个一秒一跳，客户看着乱。下载刚开始、样本
     * 还不够算的时候是 null；可选是为了兼容旧快照，缺省＝只显示已下载多少。
     */
    averageBytesPerSecond?: number | null
    /** 按上面的平均速度估的剩余秒数；算不出来（刚开始、不知道总大小、速度为 0）时为 null。*/
    secondsRemaining?: number | null
  } | null
  /**
   * `message` 是给用户看的中文；认不出的英文原话脱敏后放在可选的 `detail` 里，只为
   * 进 runtime.jsonl 给客服排查，界面不显示。
   *
   * `automatic`：这次没查成的检查不是客户点的，是开机或每 3 小时自己跑的那次。首页不为它
   * 弹红框（网络一抖就凭空冒出「失败」，断网时又和顶上的断网横幅说两遍），更新页照常显示。
   * 只跟着 error 走，错误一清就没了；缺省＝客户点的，旧行为。
   */
  error: { code: string; message: string; detail?: string; automatic?: boolean } | null
  /**
   * 与 `error` 同生共死：有错才有步骤，错误被清掉时一并回到 null。可选是为了
   * 向后兼容（AGENTS.md §6「缺省 = 旧行为」）——旧快照没有这个字段，界面照旧
   * 走那句不分步骤的兜底文案。
   */
  failedStep?: UpdateFailedStep | null
  development: boolean
  /**
   * True when this build ships through the unsigned release channel, where
   * electron-updater performs no installer signature check. Such a build never
   * downloads or installs on its own; the user confirms each step.
   */
  unsignedChannel?: boolean
  /**
   * 这台电脑上「自动更新」开关能不能起作用。未签名通道没有放开、退回后暂停自动更新时
   * 都为 false，界面据此不显示那个勾选框。可选＝旧快照，界面照旧不显示。
   */
  autoUpdateSupported?: boolean
  /** 装回了旧版或读不准退回记录。此时没提示新版不表示已是最新。 */
  pausedAfterRollback?: boolean
  /** 记录读不准也会暂停，不能据此断言客户装回了旧版。 */
  rollbackRecordUnreadable?: boolean
  /** 换线路查到的包并非客户刚点的那一版。强制更新窗口也得等他再点。 */
  needsDownloadConfirmation?: boolean
  /**
   * 这次启动是不是刚更新完、这一版随包带了哪些改动（installed-release.ts）。整个
   * 进程生命周期内不变：更新页要一直能看到「当前版本的更新内容」，而「已更新到」
   * 的提示由渲染层在启动时读一次。可选＝旧快照，界面照旧只显示待下载版本的说明。
   */
  installedRelease?: InstalledRelease | null
  /**
   * 更新目录上的状态文件说服务正在维护时，这里是发布者写的那句话（见
   * service-status.ts）；没在维护或读不到那份文件时为 null。放在更新快照里是因为
   * 它本来就来自更新目录，而渲染层从启动那一刻起就订阅着这份快照——没登录也收得到。
   */
  serviceMaintenance?: ServiceMaintenance | null
  /**
   * 状态文件里给这一版、这种安装包的已知问题提示（service-status.ts 的 knownIssues，版本和平台已经筛过），
   * 界面按页挑着摆在右上角。跟维护提示一样放在更新快照里：没登录也收得到。可选＝没有或旧快照。
   */
  knownIssues?: readonly KnownIssue[]
  /**
   * 状态文件里给这一版、这种安装包关掉的功能（service-status.ts 的 featuresOff，版本和平台已经筛过）。
   * 主进程各处照它拦，界面照它把入口先灰掉、说一句。同已知问题，没登录也收得到。可选＝没有或旧快照。
   */
  featuresOff?: readonly RemoteFeatureId[]
  /**
   * 发布者在状态文件里撤回了本机正在用的这个版本。界面据此说「这个版本有已知问题」，
   * 更新器据此允许装一个更低的版本号（退回上一个好版本）。
   */
  currentVersionWithdrawn?: boolean
  /** 找到的「新版本」其实比本机旧：这是一次退回，不是升级，界面要换个说法。 */
  rollback?: boolean
  /**
   * 这一轮因为磁盘空间不够没有下载。只在 phase 为 available 时有值，阶段一变就清掉。
   * 可选＝旧快照，界面照旧。
   */
  diskShortfall?: UpdateDiskShortfall | null
  /**
   * 状态文件定了最低版本、而本机低于它时，这里是那个最低版本；否则 null。界面据此
   * 盖一层「更新后才能继续用」（见 required-update.ts）。可选＝旧快照，不拦。
   */
  requiredVersion?: string | null
  /** 只标识这次下载。同一版重新下载也要重新确认，界面不需要知道文件路径或摘要。 */
  downloadId?: number
  /** Linux 没有合适的新包时不拦住使用，已下载的旧包仍不能安装。 */
  downloadedBelowMinimum?: boolean
  /** 候选版本仍然过低，即使 Linux 此时不强制更新，也不应下载它。 */
  availableBelowMinimum?: boolean
  /** 正在复查目录，确认有没有达到最低版本的包。保留已下载状态，不让界面把旧包当成安装目标。 */
  checkingMinimumVersion?: boolean
  /**
   * 已经开始安装交接（正在请求退出/启动安装器、开机倒数安装、或 Mac 已经交给 Squirrel）。
   * 只在锁定时设为 true，未锁定或离开 downloaded 阶段时省略该属性，保持快照最小语义。
   */
  installHandoffLocked?: boolean
  /**
   * 开机自动装上次下好的版本前那几秒的预告。系统通知在专注助手、关了通知权限的电脑上
   * 会被静默吞掉，窗口里得同时摆一张卡，不然用户看到的就是窗口自己关掉、凭空弹授权窗。
   * 只在 phase 为 downloaded 时有值，阶段一变就清掉。可选＝旧快照，界面照旧不显示。
   */
  launchInstallNotice?: LaunchInstallNotice | null
  /** 见 UpdateInstallMethod。可选＝旧快照，界面照旧按「重启安装」说。 */
  installMethod?: UpdateInstallMethod | null
  /**
   * Windows 上这个账号不在管理员组：装更新时授权窗口要输一个管理员账号的密码，所以下好的
   * 版本不自动装（auto-update-install.ts）。界面据此改说「要输入管理员密码」，不再说「点「是」」
   * 「会自动装上」。主进程问出来是这样才有这一项；可选＝不是、没问出来或旧快照，界面照旧。
   */
  installNeedsAdminPassword?: boolean
  /**
   * Mac 上装的时候不弹窗口，下好的版本会趁电脑闲着自己装（update-install-prompt.ts 的闲时装）。界面和
   * 系统通知据此在「下好了」那句后面多说一句。主进程算出来是这样才有这一项；可选＝不是或旧快照。
   */
  idleInstall?: boolean
}

export interface LaunchInstallNotice {
  version: string
  title: string
  body: string
  /** 预计开始安装的时刻（毫秒时间戳），界面据此倒数。 */
  installAt: number
}

export interface UpdateCheckOptions {
  /** 用户自己点了「检查更新」。分批放量只约束自动检查，不拦主动来要的人。 */
  manual?: boolean
}

type UpdateEventName =
  | 'checking-for-update'
  | 'update-not-available'
  | 'update-available'
  | 'update-downloaded'
  | 'download-progress'
  | 'update-cancelled'
  | 'error'

// 只订阅服务需要的事件，每个回调的参数跟着 electron-updater 的公开声明走。
type UpdateEventHandlers = {
  [E in UpdateEventName]: Parameters<typeof autoUpdater.on<E>>[1]
}

/**
 * The one member of builder-util-runtime's CancellationToken the stall watchdog
 * uses. The host creates the token from electron-updater's own export: the
 * library recognises a cancellation with `instanceof CancellationError`, so a
 * token from a second copy of builder-util-runtime would surface as an error.
 */
export interface UpdateDownloadCancellation {
  cancel(): void
}

/** 看门狗停掉一次下载时交给宿主记日志的东西。*/
export interface UpdateDownloadStall {
  /** true＝接下来自动重下一次；false＝这就报下载失败。*/
  retrying: boolean
  /**
   * true＝取消、掐断以后 electron-updater 那次一直没收尾（宿主没掐到它的请求，增量下载又不认
   * 取消）。这时再下只会接回同一次，所以不自动重下。
   */
  unsettled: boolean
  /**
   * true＝停住的是看门狗停过一次以后的那次重下，它关掉了增量下载，只下整个安装包。false＝头一次
   * 下，可能是只下改了的那几段，也可能是整个安装包（没有旧安装包可比、增量下载失败时
   * electron-updater 自己改下整包）。
   */
  fullPackage: boolean
  /** 停住前最后一次进度是 100%：停在下完以后的核对、改名那几步，或者分批下载的下一批开头。*/
  transferEnded: boolean
  transferred: number
  total: number
  /** true＝接下来那一次是换回默认更新地址再下（D84，retrying 同时为 true）。缺省＝不换地址。*/
  switchingFeed?: true
}

/**
 * 一个版本下好时交给宿主记日志的东西：这一次实际从网上下了多少，跟整个安装包比一比，
 * 才知道增量下载（只下改了的那几段）到底省了多少（在线热更新方案 B1）。
 */
export interface UpdateDownloadMeasure {
  version: string | null
  /** 清单里下好的那个安装包有多大；认不出下的是清单里哪一项时为 null。*/
  packageBytes: number | null
  /**
   * 从开始下载到下好，更新请求一共收到的字节：增量下载的两份块表、改了的那几段，增量没成时
   * electron-updater 自己改下的整包，看门狗停住后的重下，全算在内。安装包已在本地缓存时接近 0。
   * 宿主数不了时为 null。
   */
  receivedBytes: number | null
  /** 头一次没下成（停住了，或者代理连不上）、换直连自动重下了一次。停住后的那次重下只下整个安装包。*/
  retried: boolean
  /** 从开始下载到下好用了多少毫秒，含停住和重下的时间。*/
  elapsedMs: number
}

export interface UpdateClient {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  autoRunAppAfterInstall: boolean
  allowPrerelease: boolean
  allowDowngrade: boolean
  disableWebInstaller: boolean
  forceDevUpdateConfig: boolean
  /**
   * electron-updater 的增量下载（只下变了的那几段）开关，下载开始那一刻读。看门狗停住一次后
   * 重下时临时关掉增量下载，见 downloadWatched。
   */
  disableDifferentialDownload?: boolean
  logger: unknown
  on<E extends UpdateEventName>(event: E, listener: UpdateEventHandlers[E]): this
  off<E extends UpdateEventName>(event: E, listener: UpdateEventHandlers[E]): this
  checkForUpdates(): Promise<unknown>
  downloadUpdate(cancellationToken?: UpdateDownloadCancellation): Promise<unknown>
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void
  /**
   * electron-updater 判断「这台电脑在不在放量范围内」的钩子，默认读 latest.yml
   * 的 stagingPercentage。这里包一层，先过状态文件里的撤回名单与分批放量。
   */
  isUserWithinRollout?: (info: UpdateInfo) => boolean | Promise<boolean>
}

export interface UpdaterService {
  getState(): UpdateSnapshot
  startup(): Promise<UpdateSnapshot>
  check(options?: UpdateCheckOptions): Promise<UpdateSnapshot>
  /**
   * 定时检查：找到新版本且自动更新开着时顺手下载。手里已经下好一版时只看更新目录上有没有比它新的，有才换掉它
   * 接着下；这时没查成会 reject（快照不动，手里那份照样能装），交给调用方记日志。
   */
  scheduledCheck(): Promise<UpdateSnapshot>
  /** 自动更新开关刚被打开：已经找到但还没下的版本现在就开始下。 */
  autoUpdateChanged(): Promise<UpdateSnapshot>
  /** 自动更新此刻是否生效（开关开着，且这个更新通道允许自动下载）。 */
  autoUpdateEnabled(): boolean
  download(options?: UpdateDownloadOptions): Promise<UpdateSnapshot>
  install(): { accepted: true }
  /** 更新目录上的状态文件读到了新内容（null = 读不到，当没有）。 */
  setServiceStatus(status: ServiceStatus | null): void
  /**
   * 开机时状态文件还没读到：先摆上次读成功时记在本地的已知问题提示和关掉的功能（D83），按这一版、这种安装包筛。
   * 这次打开以后已经读成功过就不动，以读到的为准。
   */
  restoreServiceSwitches(switches: ServiceSwitches): void
  /** 开机自动装前的预告摆出来（或收回，null）。 */
  setLaunchInstallNotice(notice: LaunchInstallNotice | null): void
  /** 主进程问出了这个 Windows 账号不在管理员组（见 UpdateSnapshot.installNeedsAdminPassword）。 */
  setInstallNeedsAdminPassword(value: boolean): void
  /** 主进程算出了这台 Mac 装的时候不弹窗口、会闲时装（见 UpdateSnapshot.idleInstall）。 */
  setIdleInstall(value: boolean): void
  subscribe(listener: (snapshot: UpdateSnapshot) => void): () => void
  dispose(): void
}

export interface MacInstallHandoff {
  nativeUpdateDownloadedListenerCount(): number
  retryNativeCheck(): void
}

export interface UpdateFeedRouting {
  /**
   * 可以是异步的：这里等它定好再读状态文件、再查。宿主自己限时：它一直不答，检查就一直停在「正在检查」。
   */
  prepare(): void | Promise<void>
  fallBack(error: unknown): boolean
  /**
   * 安装包没下成（自动重下的那一次也算在内）时问一声（D84）：宿主认得出是直连那份更新地址的事、已经换回
   * 默认更新地址时返回 true，这里在那份上再查一次、再下一次。stalled＝看门狗停掉的那一次（下不动）。
   * 不传＝下载不换地址（旧行为）。
   */
  fallBackDownload?(error: unknown, stalled: boolean): boolean
}

/** 排好的一次下载补试，见 UpdaterRuntime.downloadRetryScheduled。*/
export interface UpdateDownloadRetry {
  version: string
  /** 这是第几次补试，从 1 数。*/
  attempt: number
  delayMs: number
  /** 这一次没成在哪一步：补试里那次检查没查成的是 check。*/
  failedStep: 'check' | 'download'
}

export interface UpdaterRuntime {
  currentVersion: string
  isPackaged: boolean
  platform?: NodeJS.Platform
  /** 本机跑的是哪个架构的包；不传＝process.arch。撤回、放量、最低版本只对某几种安装包生效时拿它比。 */
  arch?: string
  localBuild?: boolean
  enableDevelopmentUpdates?: boolean
  startupCheckTimeoutMs?: number
  installLaunchTimeoutMs?: number
  /** Retry a failed update request after switching only the updater session to direct mode. */
  retryWithoutProxy?: () => Promise<void>
  /**
   * Put the updater session back on its default proxy resolution once the
   * direct-mode retry finishes. Paired with `retryWithoutProxy`; omitting it
   * keeps the old behaviour of leaving the session in direct mode.
   */
  restoreProxy?: () => Promise<void>
  /**
   * 星芒更新目录走哪条线路（直连适配第二步）。每次检查前调 prepare()，宿主按星芒账号这会儿的
   * 线路换更新地址；检查没走通时问 fallBack(error)：宿主认得出是直连那条路的事、已经换回默认
   * 更新地址时返回 true，这里当场再查一次。不传＝更新地址开机时定下、不再换（旧行为）。
   */
  feedRoute?: UpdateFeedRouting
  now?: () => Date
  installEnvironmentGuard?: (launch: () => void) => void
  /**
   * Lets the host's quit flow stand aside before the installer is launched.
   * quitAndInstall ends in app.quit() (and on macOS closes every window first);
   * without this the window lifecycle intercepts that quit as if the user had
   * closed the window, and asks about the very update being installed. A
   * returned promise is awaited first (the host runs its quit cleanup, such as
   * stopping acceleration, which must happen before the installer kills the
   * process); returning nothing launches synchronously. A rejection is
   * reported as an install failure.
   */
  prepareInstallQuit?: (manualUpgradeTarget?: string) => Promise<void> | void
  /** The installer did not start after prepareInstallQuit: the app keeps running. */
  installQuitAborted?: () => void
  /**
   * Windows：把下载时核对过的那一份交给提权脚本（windows-update-handoff.ts，S01），不再走
   * electron-updater 的 quitAndInstall。返回脚本核对的结果；verified 之后由 quitForInstall 退出，
   * 安装程序等星芒退出了才开始装。不传＝旧行为。
   */
  windowsInstallHandoff?: (updatePackage: WindowsUpdateHandoffPackage, signal: AbortSignal) => Promise<WindowsUpdateHandoffOutcome>
  /** 交接核对完以后把软件关掉。 */
  quitForInstall?: () => void
  /**
   * 交接核对完以后等多久还没退出，就报「未能自动关闭」。要比脚本等星芒退出的上限长：报出来的那一刻
   * 脚本已经放弃了这一次，客户再点「重新安装」不会有两份在装。不传＝95 秒。
   */
  windowsHandoffQuitTimeoutMs?: number
  macInstallHandoff?: MacInstallHandoff
  /**
   * Set for builds produced with XINGMANG_UNSIGNED_RELEASE=1. electron-updater
   * skips its signature verification entirely when the package carries no
   * publisherName, so the compensating control is that nothing reaches the
   * machine without an explicit user action.
   */
  unsignedChannel?: boolean
  /**
   * Opt-in that lets the unsigned channel download on its own as well. Kept
   * separate from `unsignedChannel` because it removes the compensating control
   * described above, and the publisher has to accept that explicitly.
   */
  unsignedAutoUpdate?: boolean
  /**
   * 读用户的「自动更新」开关（app-settings 的 autoUpdate，缺省开）。每次要决定下不下载
   * 时现读，改了开关不用重启。不传＝开着（签名通道的旧行为）。
   */
  readAutoUpdate?: () => boolean
  /**
   * 后台下载（启动检查超时后补下、开发环境不等下载）没人 await，被拒绝时交给这里记日志。
   * 真正的下载失败 download() 自己会发 error 快照给界面；走到这里的多半是状态已被别处推进。
   * 不传＝静默丢弃（只为测试夹具保持旧签名）。
   */
  reportBackgroundError?: (error: unknown) => void
  /**
   * Recomputes the downloaded package digest and compares it with the manifest
   * value. Resolving false means a mismatch; throwing means the comparison could
   * not be made. Both outcomes reject the package.
   */
  verifyPackageDigest?: (filePath: string, expectedSha512: string) => Promise<boolean>
  /**
   * Checks the publisher signature on the manifest entry the package was matched
   * to (update-package-signature.ts). Runs only after the digest matched, so a
   * valid signature over that digest vouches for the bytes on disk. Omitting it
   * keeps the digest-only behaviour; providing it makes a missing signature fatal.
   */
  verifyPackageSignature?: (version: string, entry: Readonly<Record<string, unknown>>) => UpdateSignatureVerdict
  /**
   * 只在 Mac 上有意义：这台 Mac 能不能跑 arm64 版（Apple 芯片，包括 Intel 版经 Rosetta 跑着的）。
   * 有这一项就只取对应架构的 ZIP。发布版由宿主传入，含 Rosetta 的判断。
   */
  macRunsArm64?: boolean
  /** 星芒站 Mac 发行包先验本机签名并选好更新目录。认不出签名就不能查默认目录。 */
  prepareMacUpdateChannel?: () => Promise<MacUpdateChannel | null>
  /** macOS 产品版本。缺省用 Electron 的 process.getSystemVersion()。 */
  readMacSystemVersion?: () => string | null
  installedRelease?: InstalledRelease | null
  /** 本机退回之前运行过的版本。仅供主进程决定如何自动检查，不改客户的自动更新设置。 */
  rollbackFromVersion?: string | null
  /** 读不准时保留原件，等重新启动再判定，期间只允许手动更新或发布者的紧急处置。 */
  rollbackRecordUnreadable?: boolean
  /**
   * 每次检查前重读一遍更新目录上的状态文件，撤回名单与分批放量都以最新的为准。
   * 读不到返回 null（当作没有那份文件），不能抛错。
   */
  refreshServiceStatus?: () => Promise<ServiceStatus | null>
  /**
   * 上次读成功时记在本地的撤回名单和分批放量（#1055）。这次打开软件后状态文件还没读到、
   * 或者一直读不到，就按它算；读到了以后以读到的为准。不传或 null＝从没读到过，不撤回、不限量。
   */
  releaseGuardAtLaunch?: ReleaseGuard | null
  /**
   * 状态文件读到的撤回名单或分批放量跟本地记着的不一样时调用，宿主把它记下来。reject 了
   * 下次读成功时再交一次。不传＝只在内存里记。
   */
  rememberReleaseGuard?: (guard: ReleaseGuard) => Promise<void>
  /**
   * 下载好（或命中本地缓存）一个版本时问一句：上次运行是不是已经自动装过它、却没装上
   * （见 auto-update-install.ts 的 resolvePreviousAutoInstallFailure）。返回给用户看的
   * 那句话时，这个版本停在「安装失败」，只留「重新安装」按钮，不再自动装；返回 null
   * 照常。不传＝旧行为。`rollback` 跟快照里的 `rollback` 同一个算法：这一版比本机旧，
   * 那句话要说「建议退回的 X 版」（D11）。也可以连错误代码一起给：Windows 上次是 PowerShell 不让安装脚本
   * 运行（updateHandoffBlockedCode）时，界面按代码把「重新安装」换成「打开下载页」。
   */
  previousAutoInstallFailure?: (version: string, rollback: boolean) => string | { code: string; message: string } | null
  /**
   * 下载前读更新包落地那块盘的剩余字节数。读不到返回 null，照常下载（宁可让一次下载
   * 自己失败，也不因一个查不到的数字把更新拦死）。不传＝旧行为，不做预检。
   */
  readFreeDiskBytes?: () => Promise<number | null>
  /** 这一轮因为空间不够没下。宿主拿去记一条日志。*/
  diskShortfallSkipped?: (shortfall: UpdateDiskShortfall, version: string | null) => void
  /**
   * Gives each download a token the stall watchdog cancels. Cancelling settles
   * a full-package download and a blockmap fetch at once. The differential
   * downloader never reads the token while no data arrives; that is what
   * `abortDownloadRequests` is for.
   */
  createDownloadCancellation?: () => UpdateDownloadCancellation
  /** 清单响应可能被依赖解析成无版本号的 YAML 字符串。只把观察结果用于这次检查失败时的提示。 */
  observeCheck?: () => UpdateCheckObservation
  /**
   * When an electron-updater request last received response headers or bytes,
   * from the host's request guard (update-request-guard.ts). The watchdog counts
   * it as activity next to progress events, which electron-updater does not send
   * for blockmaps, for single-range differential batches or for a response
   * without a Content-Length. Without it only progress events count. The check
   * watchdog reads it too: a check sends no progress events at all, so without
   * it a check only counts as stalled once updateCheckStallMs have passed.
   */
  downloadReceivedAt?: () => number | null
  /**
   * Fails every request electron-updater still has open with `reason`, the way a
   * dropped connection would. The watchdog calls it right after cancelling the
   * token, so a stalled differential download settles as well: electron-updater
   * then falls back to a full download, which the cancelled token ends at once.
   * Closing the updater session's connections is no substitute. In Electron 43 it
   * leaves HTTP/1.1 sockets that are in use open, and on HTTP/2 the differential
   * response it fails has no 'error' listener, so the failure is uncaught. Both
   * were reproduced against a local server that stalls mid-body.
   * The check watchdog calls it on a check that hears nothing back. That failure
   * is also what makes electron-updater drop the check it keeps in flight, which
   * every later check would otherwise be handed again.
   */
  abortDownloadRequests?: (reason: Error) => void
  /** 看门狗停掉了一次下载。宿主拿去记一条日志。*/
  downloadStalled?: (stall: UpdateDownloadStall) => void
  /**
   * electron-updater 的请求到这会儿一共收到了多少字节（宿主的请求包装 update-request-guard.ts
   * 数的，只增不减）。下载开始、下好时各读一次，相减就是这一次实际下了多少。不传或返回 null＝
   * 数不了，下好时照样交 downloadMeasured，receivedBytes 为 null。
   */
  downloadReceivedBytes?: () => number | null
  /** 一个版本下好了（不论随后核对过没过）。宿主拿去记一条日志，见 UpdateDownloadMeasure。*/
  downloadMeasured?: (measure: UpdateDownloadMeasure) => void
  /** 后台下载没下成，排好了一次补试（见 updateDownloadRetryDelaysMs）。宿主拿去记一条日志。*/
  downloadRetryScheduled?: (retry: UpdateDownloadRetry) => void
  /**
   * 手里下好的那一版被更新目录上更新的一版顶掉了（见 refreshDownloaded）：旧的那份不再装，阶段回到
   * 「有新版本」，接着下新的。宿主拿去记一条日志。
   */
  downloadedSuperseded?: (from: string | null, to: string) => void
  /** 见 UpdateInstallMethod。不传＝安装器接手退出（Windows、Mac 的旧行为）。 */
  installMethod?: UpdateInstallMethod
  /**
   * 'system-installer' 通道：把下载时已经核对过 SHA-512 的安装包交给系统安装程序（Linux 上先复制到
   * 「下载」里、按 sha512 再核一遍，再按系统默认程序决定交给安装窗口还是命令窗口，见
   * linux-update-handoff.ts）。返回的 Promise resolve＝安装窗口已经交出去，reject＝没交出去，
   * 软件照常开着，报安装失败；带 code UPDATE_PACKAGE_PATH_MISSING / UPDATE_PACKAGE_CHANGED 的回到重新下载。
   * 退出确认里选「关闭并安装」的那次，宿主等这个结果落定再退（main.ts 的 installDownloadedUpdate）。
   */
  openSystemInstaller?: (updatePackage: LinuxUpdatePackage) => Promise<void>
  /** 安装窗口交出去之后把软件关掉：安装包要替换的正是这个软件自己的文件。 */
  quitAfterSystemInstaller?: () => void
}

/**
 * 没有 size 时的兜底：星芒的安装包一两百 MB，装的时候还要解开一份。宁可高估一点：
 * 高估的代价是空间将将够时晚一轮下载，低估的代价是下到一半报「磁盘满」。
 */
export const updateDiskFallbackBytes = 600 * 1024 ** 2
/** 算出来再小也不低于这个数：安装器解包、写日志、系统自己也要喘口气。*/
export const updateDiskMinimumBytes = 300 * 1024 ** 2

/**
 * 更新清单里安装包的大小（electron-builder 写进 latest.yml 的 files[].size）。
 * 同一份清单里 Windows 只有一个安装包、Mac 有 zip 和 dmg，取最大的那个——
 * 下的是哪个由 electron-updater 决定，按最大的估不会少算。
 */
export function resolveUpdatePackageBytes(info: Pick<UpdateInfo, 'files'> | null | undefined): number | null {
  const files = Array.isArray(info?.files) ? info.files : []
  let largest = 0
  for (const entry of files) {
    const size = Number((entry as { size?: unknown }).size)
    if (Number.isFinite(size) && size > largest) largest = size
  }
  return largest > 0 ? Math.floor(largest) : null
}

/**
 * 装一次更新要空出来的空间：安装包本身一份，装的时候解开来至少还要两份（Windows 的
 * 安装器先解到临时目录再覆盖，Mac 先解压 zip 再替换应用）。系数是估的，不是量的。
 */
export function requiredUpdateDiskBytes(packageBytes: number | null): number {
  if (!packageBytes || packageBytes <= 0) return updateDiskFallbackBytes
  return Math.max(updateDiskMinimumBytes, packageBytes * 3)
}

/** 读不到空间（null）一律放行；够就放行；不够才给出缺口。*/
export function resolveUpdateDiskShortfall(
  freeBytes: number | null,
  neededBytes: number,
): UpdateDiskShortfall | null {
  if (freeBytes === null || !Number.isFinite(freeBytes)) return null
  if (freeBytes >= neededBytes) return null
  return { neededBytes, freeBytes: Math.max(0, Math.floor(freeBytes)) }
}

export interface DownloadProgressSample {
  at: number
  transferred: number
}

/** 算平均速度看最近多久：太短数字乱跳，太长换线路以后半天才跟上。*/
export const downloadRateWindowMs = 10_000
/** 样本跨度不到这么久就先不报速度：刚开始那一两秒的数字没有参考价值。*/
export const downloadRateMinimumSpanMs = 3_000

/**
 * 记一个进度样本，返回新的样本表。已下载的量变少了说明重新开始了（换线路、重下），
 * 旧样本作废；超出窗口的丢掉，但留最早那一个在窗口边上，好让跨度撑满整个窗口。
 */
export function recordDownloadProgressSample(
  samples: readonly DownloadProgressSample[],
  sample: DownloadProgressSample,
): DownloadProgressSample[] {
  const last = samples.at(-1)
  if (last && (sample.transferred < last.transferred || sample.at < last.at)) return [sample]
  const next = [...samples, sample]
  const cutoff = sample.at - downloadRateWindowMs
  let first = 0
  while (first < next.length - 1 && next[first + 1].at <= cutoff) first += 1
  return next.slice(first)
}

/** 样本表首尾之间的平均速度（字节/秒）；跨度不够或者没在动时返回 null。*/
export function resolveAverageDownloadRate(samples: readonly DownloadProgressSample[]): number | null {
  if (samples.length < 2) return null
  const first = samples[0]
  const last = samples[samples.length - 1]
  const span = last.at - first.at
  if (span < downloadRateMinimumSpanMs) return null
  const rate = (last.transferred - first.transferred) / (span / 1000)
  return rate > 0 ? rate : null
}

/** 还要多少秒；不知道总大小、已经下完、速度算不出来时返回 null。*/
export function resolveDownloadSecondsRemaining(
  rate: number | null,
  transferred: number,
  total: number,
): number | null {
  if (!rate || rate <= 0 || total <= 0 || transferred >= total) return null
  return Math.ceil((total - transferred) / rate)
}

/**
 * 到 `at` 这一刻的平均速度：最后一个样本之后没有新进度，就当这段时间一个字节也没进账。
 * 下载停住时 electron-updater 不再报进度，只看已有的样本，界面会一直挂着停住前的速度和
 * 「大约还要多久」。
 */
export function resolveDownloadRateAt(samples: readonly DownloadProgressSample[], at: number): number | null {
  const last = samples.at(-1)
  if (!last || at <= last.at) return resolveAverageDownloadRate(samples)
  return resolveAverageDownloadRate(recordDownloadProgressSample(samples, { at, transferred: last.transferred }))
}

/**
 * 下载多久没有新数据算停住了，和装 Codex 桌面端、Node.js 那几个大安装包同一个数
 * （download-retry.ts）。
 *
 * electron-updater 自带的 60 秒超时在 Electron 里不起作用：builder-util-runtime 把它挂在
 * 请求的 socket 事件上，而 Electron 的 net 请求不发这个事件。断网、换了网络旧连接没断
 * 干净、代理软件不转发时，下载就一直停在那里，不报错也不重试。
 */
export const updateDownloadStallMs = 45_000
/**
 * 停住或代理连不上以后自动换直连重下的那一次，多久没有新数据才算又停住。有的公司网关、上网
 * 行为管理、带下载查毒的代理会先把整个安装包收完、查完，再一次性转过来，这段时间一个字节也
 * 收不到：第一次照 45 秒掐断是为了尽快换条路，换了路还停着就多等一会儿。这是最后一次自动重下，
 * 再停住就报下载失败，界面在「重新下载」旁边给「打开下载页」（update-retry.ts）。
 */
export const updateDownloadRetryStallMs = 120_000
/**
 * 进度到过 100% 以后，多久没动静算停住。下完以后 electron-updater 还要核对签名
 * （update-signature.ts 最多 30 秒）、改名（文件被占着时最多重试 30 秒），这几步都不报进度；
 * 增量下载分批的话，下一批开头也要过一会儿才报进度。
 */
export const updateDownloadSettleMs = 180_000
/** 下载中多久看一眼：停没停住、要不要把停住前的速度收起来，都按这个节拍。*/
export const updateDownloadWatchMs = 5_000
/**
 * 取消、掐断一次停住的下载以后，等 electron-updater 收尾的时间，期间又来了数据就从那一刻重新算。
 * 宿主掐得到请求时几毫秒就收完；等不到说明掐不到（宿主没装上 update-request-guard.ts，增量下载
 * 又不认取消），不再干等，照「停住了」往下走。
 */
export const updateDownloadCancelWaitMs = 10_000
/**
 * 检查更新多久收不到响应头、一个字节也没有算挂住，和下载停住同一个数。检查只拉几 KB 的更新
 * 清单，正常网络一两秒就回。electron-updater 自带的超时同样不起作用（见 updateDownloadStallMs），
 * 而它上一次检查没收场时再调，交回来的还是那一次：不掐断的话，之后的「重试」、三小时那次都接回
 * 同一个挂住的请求，整次运行停在「正在检查」，「必须更新」那道门里只剩「联系客服」。
 */
export const updateCheckStallMs = 45_000

/**
 * 看门狗交给宿主去掐断挂住的检查用的错误（abortDownloadRequests）。electron-updater 以它让那次
 * 检查失败、丢掉记着的那一次，失败前先把它当 error 事件发一遍；宿主掐不到请求时，看门狗不再等，
 * 自己以它收场。进快照前换成「超时」那句话。
 */
class UpdateCheckAborted extends Error {
  constructor() {
    super('update check stalled')
    this.name = 'UpdateCheckAborted'
  }
}

/** 看门狗停掉的那一次下载。只在 download() 里流转，进快照前换成「超时」那句话。*/
class UpdateDownloadStalled extends Error {
  /** 见 UpdateDownloadStall.unsettled。*/
  readonly unsettled: boolean
  readonly fullPackage: boolean
  readonly transferEnded: boolean

  constructor(unsettled: boolean, detail: { fullPackage: boolean; transferEnded: boolean }) {
    super('update download stalled')
    this.name = 'UpdateDownloadStalled'
    this.unsettled = unsettled
    this.fullPackage = detail.fullPackage
    this.transferEnded = detail.transferEnded
  }
}

/**
 * 看门狗交给宿主去掐断请求的错误（abortDownloadRequests）。下整个安装包时令牌已经让那次下载以
 * 「已取消」收场，这个错误落空，宿主没给令牌时它才成了那次下载的失败。增量下载时 electron-updater
 * 自己接住它，改下整个安装包，再被已经取消的令牌当场结束。
 */
class UpdateDownloadAborted extends Error {
  constructor() {
    super('update download stalled')
    this.name = 'UpdateDownloadAborted'
  }
}

/**
 * 一次下载是不是以看门狗的取消、掐断收场。令牌取消时 electron-updater 给 CancellationError，
 * 取消以后又到一块数据时是它的进度流抛的普通 Error，两种的 message 都是 'cancelled'；宿主掐断了
 * 请求、令牌又没起作用时，回来的是 UpdateDownloadAborted 本身。
 */
function isDownloadCancellation(error: unknown): boolean {
  return error instanceof UpdateDownloadAborted || (error instanceof Error && error.message === 'cancelled')
}

/**
 * 后台下载没下成以后，隔多久自己再试一次（深查 Z-3）。以前只有停住、代理连不上这两种当场重下一次，
 * 别的失败（连接被重置、更新服务器回 5xx、换了网络）都要等三小时那次定时检查从头再下，网络不稳的
 * 客户可能一天都下不完一次。一次比一次隔得久，同一个版本最多补这几次，再不行回到三小时那一轮：
 * 网一直不通时，不能每隔几分钟拉一次一两百 MB 的安装包。
 */
export const updateDownloadRetryDelaysMs: readonly number[] = [5 * 60_000, 15 * 60_000, 45 * 60_000]

/** 已经补过 attempts 次以后，下一次补试要等多久；次数用完返回 null。*/
export function resolveDownloadRetryDelay(attempts: number): number | null {
  if (!Number.isInteger(attempts) || attempts < 0) return null
  return updateDownloadRetryDelaysMs[attempts] ?? null
}

// electron-updater 的 HttpError 把状态码放在 statusCode 上，外面可能还包着一两层。
function httpStatusOf(error: unknown): number | null {
  let candidate: unknown = error
  for (let depth = 0; depth < 4 && candidate !== null && typeof candidate === 'object'; depth += 1) {
    const status = (candidate as { statusCode?: unknown }).statusCode
    if (typeof status === 'number' && Number.isInteger(status)) return status
    candidate = (candidate as { cause?: unknown }).cause
  }
  return null
}

/**
 * 这次没下成，过一会儿再试有没有用。网络那头的事（断网、解析不出、连接被重置、超时、代理连不上、
 * 要先过门户认证、更新服务器暂时不可用）和看门狗停掉的那次都算。证书被换掉、本机时间不准要客户
 * 自己处理，磁盘满了、文件被占着、更新目录里没有这个包也一样，过几分钟还是这样，不补试，照旧等
 * 三小时那次。下好以后核对不过不走这里（见 rejectDownloadedUpdate）。
 */
export function isTransientDownloadFailure(error: unknown): boolean {
  if (error instanceof UpdateDownloadStalled || error instanceof UpdateCheckAborted) return true
  const reason = classifyNetworkFailure(error)
  if (reason) return reason !== 'tls' && reason !== 'certDate'
  const status = httpStatusOf(error)
  return status !== null && isServiceUnavailableResponse({ status, json: false })
}

/** 只比 x.y.z；比不出来（版本号写法不认识）按「不更旧」处理。 */
export function isOlderVersion(candidate: string, current: string): boolean {
  return (compareVersionsBy(parseUpdateVersion, candidate, current) ?? 0) < 0
}

/**
 * 本机低于状态文件里的最低版本时返回那个最低版本，否则 null。任何一边的版本号认不出
 * 都当作不低于：这一项会把人挡在门外，拿不准就不拦。
 */
export function resolveRequiredVersion(currentVersion: string, minimumVersion: string | null | undefined): string | null {
  if (!minimumVersion || !parseUpdateVersion(minimumVersion) || !parseUpdateVersion(currentVersion)) return null
  return isOlderVersion(currentVersion, minimumVersion) ? minimumVersion : null
}

/**
 * 「必须更新」那道门此刻该不该亮出来：返回要求的最低版本，不拦时返回 null。
 *
 * Windows、Mac 低于最低版本就拦（Mac 系统不兼容时，调用方先收起这次装不了的升级要求）。
 * 交给系统安装器的那条路（Linux）不一样：Linux 的更新包可能还没上架、这台电脑
 * 的架构可能没有包，最低版本却是对所有平台写的。拦了也装不上，付费客户就被整个关在
 * 门外（摸底明细 U1）。所以 Linux 只在更新目录真的给了这台电脑一个够得上最低版本的
 * 新版本时才拦；退回（找到的版本比本机还旧）不算。
 */
export function resolveGatedRequiredVersion(input: {
  minimumRequired: string | null
  installMethod: UpdateInstallMethod | null | undefined
  availableVersion: string | null
  rollback: boolean
}): string | null {
  const minimum = input.minimumRequired
  if (!minimum) return null
  if (input.installMethod !== 'system-installer') return minimum
  const offered = input.availableVersion
  if (!offered || input.rollback || !parseUpdateVersion(offered)) return null
  return isOlderVersion(offered, minimum) ? null : minimum
}

/**
 * 退回的下限。撤回名单让更新目录有了「把客户端装回旧版本」的能力；撤回名单所在的状态
 * 文件没有签名，更新目录或直连那台转发机一旦被人拿到，不用签名私钥就能把本机版本写进
 * 撤回名单、再换上一份真签过名的旧清单，把大家退回一个有已知问题的老版本（发布者签名
 * 只防得住装恶意包，防不住装旧的真包）。所以退回只能退到这个版本及以后。
 *
 * 它跟着状态文件里的最低版本走：0.2.22 是现在的最低版本，比它旧的有已撤回的 0.2.20、
 * 0.2.21。比最低版本还旧的退回去也过不了「必须更新」那道门，正规回退流程本来就不会选它。
 * 以后每次抬最低版本（或者哪一版修了安全问题），就顺手把这里抬到那一版。
 */
export const rollbackFloorVersion = '0.2.22'

// 1.0 写下的任务回执要由 0.2.28 起的经典版接管。更严格的限制仍然生效。
function isBelowRollbackFloor(version: string, currentVersion: string, floor = rollbackFloorVersion): boolean {
  return isOlderVersion(version, floor)
    || ((parseUpdateVersion(currentVersion)?.[0] ?? 0) >= 1 && isOlderVersion(version, '0.2.28'))
}

export type UpdateOfferDecision =
  | { offer: false }
  | { offer: true; stagingPercentage?: number }

/**
 * 更新目录给出了某个版本时，这台电脑要不要接：
 * - 撤回名单上的版本一律不接，手动检查也不接；
 * - 分批放量只管自动检查：用户主动点「检查更新」的不拦，本机版本已被撤回的也不拦
 *   （它得尽快离开这个版本）；
 * - 其余交回 electron-updater 原本的判断（latest.yml 里的 stagingPercentage）。
 */
export function decideUpdateOffer(input: {
  version: string
  currentVersion: string
  badVersions: readonly string[]
  rollout: ServiceRollout | null
  manual: boolean
  rollbackFloor?: string
}): UpdateOfferDecision {
  const version = input.version.trim().replace(/^v/i, '')
  const bad = new Set(input.badVersions)
  if (bad.has(version)) return { offer: false }
  if (
    isOlderVersion(version, input.currentVersion)
    && (!parseUpdateVersion(version) || isBelowRollbackFloor(version, input.currentVersion, input.rollbackFloor))
  ) return { offer: false }
  const currentWithdrawn = bad.has(input.currentVersion)
  if (input.rollout && input.rollout.version === version && !input.manual && !currentWithdrawn) {
    return { offer: true, stagingPercentage: input.rollout.percent }
  }
  return { offer: true }
}

export interface SharedDirectRetry {
  /** 这次请求撞上代理连不上：把会话改成直连，再试一次。 */
  retryWithoutProxy(): Promise<void>
  /** 再试完了（成没成都调）：最后一个试完的才把会话改回跟随系统代理。 */
  restoreProxy(): Promise<void>
}

/**
 * 检查更新、下载更新和服务状态文件共用一个会话（autoUpdater.netSession），撞上代理连不上时各自把它改成直连再试一次，
 * 试完改回跟随系统代理。两边可能同时在试（定时读状态文件碰上正在直连重下的安装包）：只有最后一个试完的才改回去，
 * 不然先试完的那个会把另一个还在直连的请求甩回那个已经关掉的代理。每个 retryWithoutProxy 都要配一个 restoreProxy，
 * 设直连失败了也要配。
 */
export function createSharedDirectRetry(setProxy: (mode: 'direct' | 'system') => Promise<void>): SharedDirectRetry {
  let retrying = 0
  return {
    retryWithoutProxy() {
      retrying += 1
      return setProxy('direct')
    },
    async restoreProxy() {
      if (retrying > 0) retrying -= 1
      if (retrying === 0) await setProxy('system')
    },
  }
}

function releaseNotesText(info: UpdateInfo): string | null {
  const notes = info.releaseNotes
  if (typeof notes === 'string') return notes.trim().slice(0, 20_000) || null
  if (!Array.isArray(notes)) return null
  const text = notes
    .map((entry) => [entry.version, entry.note?.trim()].filter(Boolean).join('\n'))
    .filter(Boolean)
    .join('\n\n')
  return text.slice(0, 20_000) || null
}

interface DownloadedUpdateEvent extends UpdateInfo {
  downloadedFile?: string
}

function fileNameOf(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) return ''
  const separator = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return (separator < 0 ? trimmed : trimmed.slice(separator + 1)).toLowerCase()
}

function manifestFileName(entry: UpdateFileInfo): string {
  const url = typeof entry.url === 'string' ? entry.url : ''
  if (!url) return ''
  try {
    return fileNameOf(decodeURIComponent(url))
  } catch {
    return fileNameOf(url)
  }
}

/**
 * The `files[]` entry of the manifest that describes the downloaded package, or
 * null when none can be attributed to it.
 */
function manifestPackageEntry(info: UpdateInfo, downloadedFile: string): UpdateFileInfo | null {
  const target = fileNameOf(downloadedFile)
  const entries = manifestEntries(info)
  const named = entries.find((entry) => {
    const name = manifestFileName(entry)
    return name.length > 0 && name === target
  })
  // A single-artifact manifest leaves no ambiguity about which digest applies,
  // even when the cached file was renamed on the way to disk. A manifest that
  // does list this file, on the other hand, never borrows another file's digest.
  return named ?? (entries.length === 1 ? entries[0] : null)
}

function manifestEntries(info: UpdateInfo): UpdateFileInfo[] {
  return (Array.isArray(info.files) ? info.files : [])
    .filter((entry): entry is UpdateFileInfo => Boolean(entry))
}

// The existing site signature covers the exact file name, version and digest.
// The extra certificate hint is not signed: never use it to select a channel,
// and never accept a URL with the right suffix but another host or directory.
function matchesMacUpdateChannel(info: UpdateInfo, channel: MacUpdateChannel | null): boolean {
  // Match scripts/macos-artifact-names.cjs, including the entire pre-release
  // and build suffix. The updater's pre-release policy is independent.
  if (!channel || typeof info.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(info.version)) return false
  const developerId = channel.kind === 'developer-id'
  const certificate = 'xingmangDeveloperIdSha1' in info ? info.xingmangDeveloperIdSha1 : undefined
  if (developerId ? certificate !== channel.certificateSha1 || !supportsMacDeveloperIdVersion(info.version) : certificate !== undefined) return false
  const prefix = `XingMang-AI-Manager-${info.version}-${developerId ? 'Developer-ID-' : ''}`
  const matches = (url: unknown) => url === prefix + 'Apple-Silicon-arm64.zip' || url === prefix + 'Intel-x64.zip'
  return Array.isArray(info.files) && info.files.length > 0 && info.files.every((entry) => matches(entry?.url))
    && (!info.path || matches(info.path))
}

/**
 * Resolves the SHA-512 the manifest declared for the file that was actually
 * downloaded. Returns null when no digest can be attributed to that file, which
 * the caller treats as a rejection rather than as "nothing to check".
 */
function manifestPackageDigest(info: UpdateInfo, chosen: UpdateFileInfo | null): string | null {
  if (chosen) {
    const digest = typeof chosen.sha512 === 'string' ? chosen.sha512.trim() : ''
    return digest || null
  }
  if (manifestEntries(info).length > 0) return null
  const legacy = typeof info.sha512 === 'string' ? info.sha512.trim() : ''
  return legacy || null
}

/**
 * 清单里写的下好的那个安装包有多大（files[].size）。认不出是哪一项、或者没写大小时为 null。
 * 跟 resolveUpdatePackageBytes 不同：Mac 的清单里 zip 和 dmg 都有，那边取大的估磁盘，这边只要
 * 真正下的那个。
 */
export function resolveDownloadedPackageBytes(info: UpdateInfo, downloadedFile: unknown): number | null {
  const file = typeof downloadedFile === 'string' ? downloadedFile.trim() : ''
  if (!file) return null
  const size = Number(manifestPackageEntry(info, file)?.size)
  return Number.isFinite(size) && size > 0 ? Math.floor(size) : null
}

/**
 * MacUpdater may mistake an Intel computer name containing ARM for Apple
 * Silicon (#1155), or fall back to Intel when arm64 is absent. Use the same
 * unique ZIP for download and verification. The legacy fields can name the
 * other chip and must not offer a fallback when files[] has no match.
 */
export function buildMacUpdateInfo<T extends UpdateInfo>(info: T, arm64: boolean): T {
  const suffix = arm64 ? '-arm64.zip' : '-x64.zip'
  const matches = manifestEntries(info).filter((entry) => manifestFileName(entry).endsWith(suffix))
  const selected = matches.length === 1 ? matches[0] : undefined
  if (selected && info.files.length === 1 && info.path === selected.url && info.sha512 === selected.sha512) return info
  return {
    ...info,
    files: selected ? [selected] : [],
    path: selected?.url ?? '',
    sha512: selected?.sha512 ?? '',
  }
}

function digestFailureDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/\s+/g, ' ').trim().slice(0, 200) || '未知错误'
}

function hasChannelManifestUrl(description: string, channelFile: string): boolean {
  const failedRequestUrl = description.match(
    /\b(?:for\s+|method:\s*(?:GET|HEAD)\s+url:\s*)(https?:\/\/[^\s"'<>]+)/i,
  )?.[1]
  if (!failedRequestUrl) return false
  try {
    const url = new URL(failedRequestUrl)
    return url.pathname.slice(url.pathname.lastIndexOf('/') + 1) === channelFile
  } catch {
    return false
  }
}

// Squirrel.Mac validates the unpacked update against the designated requirement
// of the running app, which pins its signing certificate. A rejection is final for
// this installation: the same package fails identically on every retry, and no
// later release signed with the published certificate can satisfy a requirement
// that pins another one. Only a manual reinstall gets the machine back.
// 渲染层 features/app/update-retry.ts 按这个代码把「重新安装」换成「打开下载页」，两边字面量要一致。
export const updateSignatureRejectedCode = 'UPDATE_SIGNATURE_REJECTED'
/** 安装看门狗等不到安装器退出时报的错误代码：说的是「还没退」，不是「装不上」。 */
export const updateInstallLaunchTimeoutCode = 'UPDATE_INSTALL_LAUNCH_TIMEOUT'

// Windows 更新安装交接（S01）给客户看的几句，2026-11-22 逐字贴给 yoyo 确认（确认词「更新交接字改」）。
export const updateHandoffQuitTimeoutCode = 'UPDATE_HANDOFF_QUIT_TIMEOUT'
export const updateInstallCancelledMessage = '已取消安装。新版本已下载完成，可随时点击「重新安装」。'
export const updatePackageChangedMessage = '安装包在安装前发生变化，为确保安全已停止安装。请点击「重新下载」。'
// Linux 交出去以后星芒没自己关掉。交给的可能是系统安装窗口，也可能是命令窗口（S1），说法两种都对。
export const systemInstallerNotQuitMessage = '安装窗口已打开，但星芒未能自动关闭。请按安装窗口中的提示操作并输入开机密码；安装完成后，请关闭星芒并重新打开。'
export const updateInstallNotQuitMessage = '安装程序已准备就绪，但星芒未能自动关闭。请稍后点击「重新安装」重试。'
export const updatePreviousInstallFailedMessage = '新版本上次未能安装完成。请点击「重新安装」重试；如仍失败，请联系客服。'
const windowsInstallLaunchFailedMessage = '新版本安装失败：安装程序未能启动，可能是 Windows 授权窗口被关闭。请点击「重新安装」重试，授权窗口弹出时请点击「是」。'
// 开了应用管控、PowerShell 被限制的电脑（受限语言模式，或组策略只许运行签了名的脚本）上，安装脚本一行没跑
// 就被拦下，授权窗口根本不弹，重试永远一样（windows-update-handoff.ts 的 windowsHandoffBlockedExitCode）。
// 装法和核对都不放宽，只让客户手动装一次。渲染层 features/app/update-retry.ts 按这个代码把「重新安装」
// 换成「打开下载页」，两边字面量要一致。字 2026-11-25 贴给 yoyo 确认。
export const updateHandoffBlockedCode = 'UPDATE_HANDOFF_BLOCKED'
export const updateHandoffBlockedMessage = `新版本已下载，但本机的安全设置不允许自动安装，重试也无法解决。${uiPageNames().updateByHand}。`
const macPackageMissingMessage = '未找到已下载的安装包。请重新下载。'
const updatePackageCheckFailedMessage = '已下载的安装包未能完成校验，为确保安全已停止安装。请点击「重新下载」重试。'
const windowsPackageBusyMessage = '更新文件正被别的程序占用或无法读取。安装包已保留，请稍后重试。如仍失败，请检查文件夹权限。'

function isWindowsFileBusy(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
}

// Windows 扫描刚落盘的安装包时，短暂的读失败不代表内容有变。只重试读取，
// 仍由原来的校验器重新打开并核对整份文件，摘要不符、路径不安全都不重试。
async function verifyWindowsPackage(
  verify: NonNullable<UpdaterRuntime['verifyPackageDigest']>,
  path: string,
  expected: string,
  current: () => boolean,
): Promise<boolean> {
  for (const delay of [150, 350]) {
    try {
      return await verify(path, expected)
    } catch (error) {
      if (!isWindowsFileBusy(error)) throw error
      await new Promise((resolve) => setTimeout(resolve, delay))
      if (!current()) throw error
    }
  }
  return verify(path, expected)
}

const updateSignatureRejectedMessage = `新版本已下载，但未通过本机系统校验，无法自动安装，重试也无法解决。${uiPageNames().updateByHand}。`

/** Squirrel.Mac 的原话是「Code signature at URL … did not pass validation: <系统给的原因>」，原因按系统语言走。 */
export function isMacUpdateSignatureRejection(source: string): boolean {
  return /did not pass validation/i.test(source)
    || /failed to satisfy specified code requirement/i.test(source)
    || source.includes('代码未能满足指定的代码要求')
}

function safeError(error: unknown, platform: NodeJS.Platform, check?: { authentication?: boolean }): { code: string; message: string; detail?: string } {
  const candidate = error as {
    code?: unknown
    message?: unknown
    statusCode?: unknown
    description?: unknown
  }
  const code = typeof candidate?.code === 'string' ? candidate.code.slice(0, 80) : 'UPDATE_ERROR'
  const channelFile = platform === 'darwin' ? 'latest-mac.yml' : 'latest.yml'
  const source = typeof candidate?.message === 'string' ? candidate.message : String(error)
  const description = typeof candidate?.description === 'string' ? candidate.description : source
  const webpageDetail = `更新服务器返回了网页而不是 ${channelFile}`
  const html = /<!doctype\s+html|<html\b|text\/html|application\/xhtml\+xml|unexpected\s+token\s+["']?</i.test(source)
  // 网络先判：`net::ERR_INTERNET_DISCONNECTED` 这类原文对用户毫无意义，而它恰恰是
  // 更新失败里最常见的一类。原始 code 仍然原样留在 error.code 里，runtime.jsonl
  // 因此不丢线索，界面上只留中文。
  const networkFailure = classifyNetworkFailure(error)
  // 只解释已经失败的检查。正常更新跳转由 electron-updater 处理，换线和补试仍只看原始错误。
  if (check && code !== 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND') {
    const status = httpStatusOf(error) ?? Number(/^(?:HTTP(?:\s*error)?:?\s+)?(\d{3})\b/i.exec(source)?.[1] ?? 200)
    // HttpError 把网页放在 description 的 Data 段，响应头则拼进 message。清单解析失败时只剩一段错误文本。
    const body = description.slice(0, 4000).replace(/^[\s\S]*?\n\s*Data:\s*/i, '')
    if (isNetworkAuthenticationResponse(status, html || check.authentication ? 'text/html' : null, body)) {
      return { code, message: networkAuthenticationMessage, ...(html ? { detail: webpageDetail } : {}) }
    }
    if (status < 400 && (networkFailure === 'intercepted' || isProxyAuthFailure(error) || /^Too many redirects \(> \d+\)$/i.test(source))) {
      return { code, message: networkAuthenticationMessage }
    }
  }
  if (networkFailure) return { code, message: updateNetworkFailureMessages[networkFailure] }
  const isNotFound = candidate?.statusCode === 404 || /\b404\b/.test(source)
  const redacted = redactSecretShapes(redactSecretQueryParameters(
    source.replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[REDACTED]@'),
  )).slice(0, 500)
  // 原话里夹着系统给的中文原因，交给 describeUnrecognizedUpdateFailure 会被当成「本来就是
  // 中文」整句上屏，客户看到半句英文和一个被打码成「本机路径」的路径。
  if (platform === 'darwin' && isMacUpdateSignatureRejection(source)) {
    return { code: updateSignatureRejectedCode, message: updateSignatureRejectedMessage, detail: redacted }
  }
  const missingChannelManifest = code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND'
    || (
      isNotFound
      && (platform === 'darwin' || platform === 'win32')
      && hasChannelManifestUrl(description, channelFile)
    )
  // 这两种是发布那头的事，客户什么也改不了；清单文件名只进 detail 给客服看。
  const message = missingChannelManifest
    ? '更新服务器上该版本的更新文件尚未就绪，并非本机问题。请稍后重试；如急需使用，请联系客服。'
    : html
      ? '更新服务器当前返回的内容异常，并非本机问题。请稍后重试；如仍无法解决，请联系客服。'
      : null
  if (message) {
    const detail = missingChannelManifest
      ? `更新服务器缺少更新清单 ${channelFile}`
      : webpageDetail
    return { code, message, detail }
  }
  const translated = describeUnrecognizedUpdateFailure(redacted, platform, code)
  return translated === redacted
    ? { code, message: translated || '更新操作失败' }
    : { code, message: translated, ...(redacted ? { detail: redacted } : {}) }
}

function macUpdateFileFailure(source: string, retry: '重试' | '重新下载'): string | null {
  if (/\bEBUSY\b|resource busy/i.test(source)) {
    return `更新文件正被占用。请退出正在使用该文件的应用后${retry}。`
  }
  if (/\b(?:EPERM|EACCES)\b|operation not permitted|permission denied/i.test(source)) {
    return `星芒无法读写更新文件。请检查当前账户对更新文件夹的读写权限后${retry}。`
  }
  if (/\bENOENT\b|no such file/i.test(source)) return macPackageMissingMessage
  if (/sha-?512|checksum/i.test(source)) return '已下载的安装包未通过校验。请重新下载。'
  return null
}

// 两次校验都可能只是读不到文件。保留原来的拦截和错误码，提示按实际原因引导重新下载。
function macPackageCheckFailure(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  return macUpdateFileFailure(typeof code === 'string' ? code : '', '重新下载') ?? updatePackageCheckFailedMessage
}

/**
 * electron-updater 与 Node 的原话几乎都是英文（`ENOENT: no such file or directory…`），
 * 直接上屏客户看不懂。认得出的按原因说人话，认不出的也不贴原文，只说原话记进日志了；
 * 本来就是中文的（主进程自己抛的那些）原样保留。原话放在 detail 里进 runtime.jsonl。
 * 是不是中文要去掉路径再看：Windows 的中文用户名、Mac 上的「星芒AI管理工具.app」都在
 * 路径里，以前带着它们的英文原话整句上屏，脱敏后成了「…, open '本机路径」（第三十批跟进项）。
 */
export function describeUnrecognizedUpdateFailure(source: string, platform: NodeJS.Platform = process.platform, code = ''): string {
  if (!source || isChineseSentence(source)) return source
  if (/\bENOSPC\b|no space left/i.test(source)) return '磁盘空间不足，请清理部分空间后重试。'
  if (platform === 'darwin') {
    const message = macUpdateFileFailure(`${code} ${source}`, '重试')
    if (message) return message
  } else if (/\b(?:EPERM|EACCES|EBUSY)\b|operation not permitted|permission denied|resource busy/i.test(source)) {
    return '新版本安装包无法写入或已被占用，通常是被安全软件拦截。请重新打开软件后重试；如仍无法解决，请联系客服。'
  } else if (/\bENOENT\b|no such file|sha512|checksum/i.test(source)) {
    return '已下载的安装包不完整或已被删除，通常是被安全软件拦截。请重新下载。'
  }
  // 这句会出现在更新页、首页气泡和强制更新那道门三处，三处的按钮不一样（门里没有
  // 「查看日志」，气泡里也没有），所以只说发生了什么、哪三处都做得到的下一步。
  return '更新未完成，未能识别问题类型，原因已记录。请重试；如仍无法解决，请联系客服。'
}

function cloneInstalledRelease(release: InstalledRelease | null | undefined): InstalledRelease | null {
  return release ? { ...release, notes: release.notes ? [...release.notes] : null } : null
}

type UpdateCandidate = Pick<UpdateSnapshot, 'phase' | 'availableVersion' | 'error' | 'failedStep' | 'rollback'
  | 'requiredVersion' | 'downloadedBelowMinimum' | 'availableBelowMinimum'>

export function isOutdatedDownload(snapshot: UpdateCandidate): boolean {
  return snapshot.phase === 'downloaded'
    && (snapshot.downloadedBelowMinimum === true || isUpdateBelowRequiredVersion(snapshot) || snapshot.error?.code === 'UPDATE_BELOW_MINIMUM')
}

function hasDownloadOffer(snapshot: UpdateCandidate): boolean {
  return snapshot.phase === 'available' || snapshot.phase === 'cancelled'
    || (snapshot.phase === 'error' && snapshot.failedStep === 'download')
}

export function isOutdatedUpdate(snapshot: UpdateCandidate): boolean {
  if (snapshot.phase === 'downloaded') return isOutdatedDownload(snapshot)
  return hasDownloadOffer(snapshot) && !snapshot.rollback
    && (snapshot.availableBelowMinimum === true || isUpdateBelowRequiredVersion(snapshot))
}

/** Keep the comparison and install synchronous after the prompt. A newer download, even for
 * the same version, must not inherit the user's approval of the previous one. */
export async function installAfterConfirmation(
  updater: UpdaterService,
  confirm?: (() => Promise<boolean>) | null,
  disposed?: () => boolean,
  onChanged?: (current: UpdateSnapshot) => void,
): Promise<{ accepted: true; postponed?: true }> {
  const selected = updater.getState()
  if (selected.phase !== 'downloaded' || selected.downloadId === undefined || isOutdatedDownload(selected)) {
    return { accepted: true, postponed: true }
  }
  if ((confirm && !await confirm()) || disposed?.()) return { accepted: true, postponed: true }
  const current = updater.getState()
  if (current.phase !== 'downloaded' || current.downloadId !== selected.downloadId
    || current.availableVersion !== selected.availableVersion || isOutdatedDownload(current)) {
    onChanged?.(current)
    return { accepted: true, postponed: true }
  }
  return updater.install()
}

function cloneSnapshot(snapshot: UpdateSnapshot): UpdateSnapshot {
  return {
    ...snapshot,
    progress: snapshot.progress ? { ...snapshot.progress } : null,
    error: snapshot.error ? { ...snapshot.error } : null,
    diskShortfall: snapshot.diskShortfall ? { ...snapshot.diskShortfall } : null,
    installedRelease: cloneInstalledRelease(snapshot.installedRelease),
    serviceMaintenance: snapshot.serviceMaintenance ? { ...snapshot.serviceMaintenance } : null,
    ...(snapshot.knownIssues ? { knownIssues: snapshot.knownIssues.map((issue) => ({ ...issue })) } : {}),
    ...(snapshot.featuresOff ? { featuresOff: [...snapshot.featuresOff] } : {}),
    launchInstallNotice: snapshot.launchInstallNotice ? { ...snapshot.launchInstallNotice } : null,
  }
}

export function createUpdaterService(
  client: UpdateClient,
  runtime: UpdaterRuntime,
): UpdaterService {
  const development = !runtime.isPackaged || runtime.localBuild === true
  const platform = runtime.platform ?? process.platform
  const updatePackageMissingMessage = platform === 'darwin'
    ? macPackageMissingMessage
    : '未找到已下载的安装包，可能已被清理软件删除。请点击「重新下载」重试。'
  const installMethod = runtime.installMethod ?? null
  const systemInstaller = installMethod === 'system-installer'
  // 'manual' 的装法 electron-updater 不认（checkForUpdates 什么事件都不发就返回），
  // 开着只会让界面永远停在「正在检查」。
  const enabled = runtime.localBuild !== true
    && installMethod !== 'manual'
    && (runtime.isPackaged || runtime.enableDevelopmentUpdates === true)
  const listeners = new Set<(snapshot: UpdateSnapshot) => void>()
  const now = runtime.now ?? (() => new Date())
  const startupCheckTimeoutMs = runtime.startupCheckTimeoutMs ?? 8_000
  const installLaunchTimeoutMs = runtime.installLaunchTimeoutMs ?? 10_000
  const retryWithoutProxy = runtime.retryWithoutProxy
  const restoreProxy = runtime.restoreProxy
  const installEnvironmentGuard = runtime.installEnvironmentGuard ?? ((launch) => launch())
  const windowsInstallHandoff = platform === 'win32' ? runtime.windowsInstallHandoff : undefined
  const windowsHandoffQuitTimeoutMs = runtime.windowsHandoffQuitTimeoutMs ?? 95_000
  const macInstallHandoff = platform === 'darwin' ? runtime.macInstallHandoff : undefined
  const unsignedChannel = runtime.unsignedChannel === true
  // An unsigned installer is never fetched behind the user's back unless the
  // publisher opted that channel in: otherwise the check only reports the new
  // version and waits for an explicit download.
  const channelAllowsAutoUpdate = !unsignedChannel || runtime.unsignedAutoUpdate === true
  const rollbackFromVersion = runtime.rollbackFromVersion && isOlderVersion(runtime.currentVersion, runtime.rollbackFromVersion)
    ? runtime.rollbackFromVersion : null
  // 退回后只通知，不自动下载或安装。强制升级和撤回本机坏版本仍按发布者的规则处理。
  // 快照、下载、开机/退出/闲时安装共用这一项，免得界面在等人点击时却写着「正在后台下载」。
  const rollbackHold = rollbackFromVersion !== null || runtime.rollbackRecordUnreadable === true
  const pausedAfterRollback = () => rollbackHold && !minimumRequired && !isWithdrawn(runtime.currentVersion)
  // electron-updater 查清单会换掉下载地址。只要还有手动选择（含可重试的下载），
  // 后台就只读服务状态。手动检查没找到版本、查失败或提议撤回时恢复查新。
  let manualUpdateRequested = false
  const keepManualUpdate = () => manualUpdateRequested && (pausedAfterRollback()
    || (snapshot.needsDownloadConfirmation === true && !isUpdateBelowRequiredVersion(snapshot)))
  const autoUpdateSupported = () => channelAllowsAutoUpdate && !pausedAfterRollback()
  const autoDownload = (): boolean => {
    if (!autoUpdateSupported()) return false
    try {
      return runtime.readAutoUpdate ? runtime.readAutoUpdate() !== false : true
    } catch {
      return true
    }
  }
  const verifyPackageDigest = runtime.verifyPackageDigest
  const verifyPackageSignature = runtime.verifyPackageSignature
  const verifyMacInstall = platform === 'darwin' && Boolean(verifyPackageSignature)
  const macRunsArm64 = platform === 'darwin' ? runtime.macRunsArm64 : undefined
  const prepareMacUpdateChannel = platform === 'darwin' ? runtime.prepareMacUpdateChannel : undefined
  let macUpdateChannel: MacUpdateChannel | null = null
  let macChannelInspection: Promise<MacUpdateChannel | null> | null = null
  const localManifest = <T extends UpdateInfo>(info: T) => macRunsArm64 === undefined ? info : buildMacUpdateInfo(info, macRunsArm64)
  // 撤回、放量、最低版本可以只对某几种安装包生效（#1155 第 5 条），这台电脑按这几种写法去对。
  const releasePlatforms = resolveReleasePlatforms({ platform, arch: runtime.arch ?? process.arch, macRunsArm64: runtime.macRunsArm64 })
  let installWatchdogTimer: NodeJS.Timeout | null = null
  let startupPromise: Promise<UpdateSnapshot> | null = null
  // 重试的安装包可以是同一份。上次的退出准备、复核或授权结果只能处理上次的请求。
  interface InstallRequest {
    controller: AbortController
    preparing: boolean
    failure?: ReturnType<typeof safeError>
  }
  let installRequest: InstallRequest | null = null
  let macInstallHandoffRegistered = false
  let disposed = false
  let lastProgressAt = 0
  // 撤回名单和分批放量是发版的安全网，只认最近一次读成功的那份：网差的电脑这一次没读到状态文件、
  // 却读到了更新清单，不能就当成「什么都没撤回、全部放开」（#1055）。这份记在本地，打开软件时先用
  // 上次记下的。维护提示照旧跟着这一次读到的走，读不到就不提示。最低版本只在这次运行里沿用读成功的那份
  // （见 applyServiceStatus），不记到本地。从来没读成功过的电脑仍按不撤回、不限量、不拦人算。
  let releaseGuard: ReleaseGuard = runtime.releaseGuardAtLaunch ?? { badVersions: [], rollout: null }
  // 本地记着的那份；读到的跟它一样就不再写盘。没记下来时清掉，下次读成功再写。
  let rememberedReleaseGuard: string | null = JSON.stringify(releaseGuard)
  // 订阅通知和主动检查都会交回状态，先完成的那次也可能后到。只比较已经持久化的开关时间。
  let switchesUpdatedAt: string | undefined
  // 下载换线路时也会收到检查结果，只有自动检查的兼容性提示需要静默。
  let checkMode: 'manual' | 'automatic' | null = null
  let lastProgressPercent = -1
  let progressSamples: DownloadProgressSample[] = []
  let offeredPackageBytes: number | null = null
  // 最近一次 update-downloaded 说下好的那个安装包在清单里有多大，下好时的日志要拿它跟实际
  // 下了多少比。每次 download() 开始时清掉。
  let downloadedPackageBytes: number | null = null
  // 状态文件定的最低版本、而本机低于它时的那个版本。快照里的 requiredVersion 由它和
  // 当前提议一起算（resolveGatedRequiredVersion），分批放量的豁免则只看它。
  let minimumRequired: string | null = null
  // 下载后 SHA-512（和发布者签名）核对通过的那个安装包，连同核对用的校验值。'system-installer' 通道
  // 把它原样交给系统安装程序；Windows 的交接（S01）按这个校验值在安装前再核一次，并交给提权脚本去核。
  let verifiedPackage: WindowsUpdateHandoffPackage | null = null
  // 第一次读取就失败的包不能进入 downloaded。只留本地线索，重查到同一份清单项才复用。
  let pendingWindowsPackage: { path: string; version: string; url: string | undefined; sha512: string } | null = null
  // Track the event, not just the version. A new download can reuse both the version and the cache path.
  let latestDownload = 0
  // 正在下载的那一次的看门狗（见 downloadWatched）；没在下载时为 null。
  let downloadWatch: { observe(percent: number): void; stop(): void } | null = null
  // 正在等的那一次检查和盯着它的看门狗（见 checkWatched）；没在检查时为 null。
  let checkWatch: { pending: Promise<unknown>; outcome: Promise<unknown>; stop(): void } | null = null
  let checkResponse: UpdateCheckObservation | undefined
  // check() 每真正开始一次加一。挂住的检查被掐断时只让最新那一次报（见 reportCheckFailure）。
  let latestCheck = 0
  // 正在拿手里下好的那一版跟更新目录对一对（见 refreshDownloaded）。
  let refreshingDownloaded = false
  // 最低版本补查次数上限，避免目录长期滞后时无限循环。
  const maxMinimumFollowUpChecks = 1
  let minimumFollowUp: { required: string; count: number } | null = null
  let inFlightCheck: { checkId: number; manual: boolean; promise: Promise<UpdateSnapshot> } | null = null
  let inFlightRefresh: Promise<UpdateSnapshot> | null = null
  let downloadInFlight: { version: string | null; ignoreDiskSpace: boolean; promise: Promise<UpdateSnapshot> } | null = null
  let lastOfferedInfo: UpdateInfo | null = null
  let minimumFollowUpPromise: Promise<void> | null = null
  // 安装包在直连那份上没下成、换回默认更新地址以后的那一次重查（见 downloadOnFallbackFeed）；version 是
  // 在下的那一版。没在重查时为 null。
  let feedRecheck: { version: string | null; keepVersion: boolean } | null = null
  // 后台下载没下成以后的补试（见 scheduleDownloadRetry）：version 是这一串补试在下的版本，attempts 是
  // 已经排过几次。换了版本从头数，下好了清掉。
  let downloadRetry: { version: string; attempts: number } | null = null
  let downloadRetryTimer: NodeJS.Timeout | null = null
  // 这一趟对比开始前量到的剩余空间（见 refreshDownloaded）；量不出来时为 null。
  let refreshFreeDiskBytes: number | null = null
  // 看门狗放弃了、electron-updater 那边还没收尾的下载。取消的只有看门狗，所以这期间它发来的
  // 「已取消」都是回声，没人盯着时来的进度、晚到的出错也都是这几次的。
  const abandonedDownloads = new Set<Promise<unknown>>()
  let snapshot: UpdateSnapshot = {
    phase: enabled ? 'idle' : 'disabled',
    currentVersion: runtime.currentVersion,
    availableVersion: null,
    releaseName: null,
    releaseNotesText: null,
    checkedAt: null,
    progress: null,
    error: null,
    failedStep: null,
    development,
    unsignedChannel,
    autoUpdateSupported: autoUpdateSupported(),
    pausedAfterRollback: pausedAfterRollback(),
    rollbackRecordUnreadable: runtime.rollbackRecordUnreadable,
    installedRelease: cloneInstalledRelease(runtime.installedRelease),
    serviceMaintenance: null,
    currentVersionWithdrawn: isWithdrawn(runtime.currentVersion),
    rollback: false,
    diskShortfall: null,
    requiredVersion: null,
    launchInstallNotice: null,
    // 只在 Linux 上出现：Windows、Mac 的快照与以前逐字相同。
    ...(installMethod ? { installMethod } : {}),
  }

  client.autoDownload = false
  client.autoInstallOnAppQuit = false
  client.autoRunAppAfterInstall = true
  client.allowPrerelease = false
  client.allowDowngrade = false
  client.disableWebInstaller = true
  client.forceDevUpdateConfig = development && enabled
  client.logger = null

  function isWithdrawn(version: string | null | undefined): boolean {
    return Boolean(version)
      && resolveReleaseGuardFor(releaseGuard, releasePlatforms).badVersions.includes(String(version).trim().replace(/^v/i, ''))
  }

  const verifyRollback = verifyMacInstall || systemInstaller || Boolean(windowsInstallHandoff)
  function shouldWithdrawOffer(version: string | null, checkRollback = verifyRollback): boolean {
    if (!version) return false
    if (isWithdrawn(version)) return true
    // 回退许可跟着本机版本的撤回状态走，不能沿用查更新时的 allowDowngrade。
    return checkRollback && isOlderVersion(version, runtime.currentVersion)
      && (!isWithdrawn(runtime.currentVersion) || isBelowRollbackFloor(version, runtime.currentVersion))
  }

  // 撤回名单与分批放量都在 electron-updater 判断「有没有可用更新」的那一步生效：
  // 被拦下的版本对它来说就是没有更新，后面的下载、安装根本不会开始。
  const suppressedAfterRollback = (version: string, manual: boolean) => !manual && pausedAfterRollback()
    && (runtime.rollbackRecordUnreadable || rollbackFromVersion === null || !isOlderVersion(rollbackFromVersion, version))
  const defaultRolloutCheck = client.isUserWithinRollout
  const isOfferWithinRollout = async (info: UpdateInfo, manual: boolean): Promise<boolean> => {
    if (suppressedAfterRollback(info.version, manual)) return false
    const guard = resolveReleaseGuardFor(releaseGuard, releasePlatforms)
    const decision = decideUpdateOffer({
      version: info.version,
      currentVersion: runtime.currentVersion,
      badVersions: guard.badVersions,
      rollout: guard.rollout,
      manual,
    })
    if (!decision.offer) return false
    if (!defaultRolloutCheck) return true
    return defaultRolloutCheck(decision.stagingPercentage === undefined
      ? info
      : { ...info, stagingPercentage: decision.stagingPercentage })
  }

  // 被要求必须更新的电脑不受分批放量限制：放量挡住它，它就只能停在要淘汰的版本上。
  // 看的是本机低不低于最低版本，不是那道门亮没亮：Linux 的门要等有了提议才亮。
  // 换地址重查的是已经在下的那一版：它当初是手动检查找到的也不能被放量收回去，下到一半变成「没有新版本」。
  const bypassRollout = (version: string) => checkMode === 'manual' || Boolean(minimumRequired) || feedRecheck?.version === version
  // 开机检查超时并不会取消底层请求。手动操作接管以后，只有当前的手动检查、
  // 下载换源复查和仍然生效的紧急更新可以改写版本信息和下载地址。
  const ignoreBackgroundOffer = () => keepManualUpdate() && checkMode !== 'manual' && !feedRecheck
  client.isUserWithinRollout = async (info: UpdateInfo) => !ignoreBackgroundOffer() && isOfferWithinRollout(info, bypassRollout(info.version))

  const macUpgradeBlocked = () => platform === 'darwin' && minimumRequired !== null
    && resolveMacosUpdateBlock(runtime.currentVersion, minimumRequired, runtime.readMacSystemVersion) !== null

  const effectiveMinimum = (): string | null => (macUpgradeBlocked() ? null : minimumRequired)

  const isMinimumRaised = (next: string | null, previous: string | null): next is string =>
    next !== null && (previous === null || isOlderVersion(previous, next))

  const candidateBelowMinimum = (
    state: Pick<UpdateSnapshot, 'availableVersion' | 'rollback'> = snapshot,
    required: string | null = effectiveMinimum(),
  ): boolean => {
    if (!required || state.rollback || !state.availableVersion) return false
    return isOlderVersion(state.availableVersion, required)
  }

  const resetMinimumFollowUp = () => {
    minimumFollowUp = null
  }

  const takeMinimumFollowUp = (required: string | null): boolean => {
    if (!required || disposed) return false
    if (minimumFollowUp?.required !== required) {
      minimumFollowUp = { required, count: 1 }
      return true
    }
    if (minimumFollowUp.count >= maxMinimumFollowUpChecks) return false
    minimumFollowUp.count += 1
    return true
  }

  const emit = (patch: Partial<UpdateSnapshot>) => {
    // 失败步骤在这里统一跟着 error 走：清错误的地方有七八处（applyInfo、进度、
    // 请求安装……），逐处补一句 failedStep: null 早晚会漏一处，漏掉的那处会让界面
    // 在一次成功的检查之后还挂着上一次的失败按钮。
    const failedStep = patch.failedStep !== undefined
      ? patch.failedStep
      : patch.error === null ? null : snapshot.failedStep
    // 空间缺口同理：它只描述「这个版本摆着、这一轮没下」，阶段一离开 available
    // （开始下、重新检查、出错、被撤回）就不再成立。
    const phase = patch.phase ?? snapshot.phase
    if (patch.phase === 'idle' || patch.phase === 'not-available' || (patch.phase === 'error' && failedStep === 'check')) {
      manualUpdateRequested = false
    }
    const diskShortfall = phase !== 'available'
      ? null
      : patch.diskShortfall !== undefined ? patch.diskShortfall : snapshot.diskShortfall ?? null
    // 开机装的预告同理：它说的是「这个下好的版本马上装」，离开 downloaded（被撤回、
    // 重新检查）或者安装器没起来报了错，就不该再挂着倒数。
    const launchInstallNotice = phase !== 'downloaded' || (patch.error !== undefined && patch.error !== null)
      ? null
      : patch.launchInstallNotice !== undefined ? patch.launchInstallNotice : snapshot.launchInstallNotice ?? null
    const merged = { ...snapshot, ...patch, failedStep, diskShortfall, launchInstallNotice }
    // 那道门跟着提议走（见 resolveGatedRequiredVersion），提议在这里统一落地，门也就在
    // 这里统一重算，不用每个改 availableVersion 的地方各补一句。
    // 最低版本可能比清单先到，断网时甚至一直拿不到清单。用这台 Mac 能否运行最低版本
    // 决定是否拦人，保留原要求，升级 macOS 后重新检查仍生效。
    const macBlocked = macUpgradeBlocked()
    // 清单失败时，electron-updater 在换线路重试或 reportCheckFailure 之前就发了 error。
    // 装不了最低版本的 Mac 在自动检查中收到的这些中间错误也别弹气泡。
    if (macBlocked && checkMode === 'automatic' && patch.failedStep === 'check' && patch.error) {
      merged.error = { ...patch.error, automatic: true }
    }
    const requiredVersion = resolveGatedRequiredVersion({
      minimumRequired: macBlocked ? null : minimumRequired,
      installMethod,
      availableVersion: merged.availableVersion,
      rollback: merged.rollback === true,
    })
    snapshot = { ...merged, requiredVersion, autoUpdateSupported: autoUpdateSupported(), pausedAfterRollback: pausedAfterRollback() }
    if (phase !== 'available') delete snapshot.needsDownloadConfirmation
    if (phase !== 'downloaded') delete snapshot.downloadId
    if (hasDownloadOffer(snapshot) && candidateBelowMinimum(snapshot, macBlocked ? null : minimumRequired)) {
      snapshot.availableBelowMinimum = true
    } else {
      delete snapshot.availableBelowMinimum
    }
    if (phase === 'downloaded' && downloadedBelowMinimum()) {
      snapshot.downloadedBelowMinimum = true
    } else {
      delete snapshot.downloadedBelowMinimum
      if (snapshot.error?.code === 'UPDATE_BELOW_MINIMUM') {
        snapshot.error = null
        snapshot.failedStep = null
      }
    }
    if (refreshingDownloaded && snapshot.downloadedBelowMinimum) {
      snapshot.checkingMinimumVersion = true
    } else {
      delete snapshot.checkingMinimumVersion
    }
    const installLocked = phase === 'downloaded'
      && Boolean(installRequest || merged.launchInstallNotice || macInstallHandoffRegistered)
    if (installLocked) {
      snapshot.installHandoffLocked = true
    } else {
      delete snapshot.installHandoffLocked
    }
    const value = cloneSnapshot(snapshot)
    for (const listener of listeners) listener(value)
  }

  const applyInfo = (phase: UpdatePhase, info: UpdateInfo, extra: Partial<UpdateSnapshot> = {}) => {
    emit({
      phase,
      availableVersion: phase === 'not-available' ? null : info.version,
      rollback: phase !== 'not-available' && isOlderVersion(info.version, runtime.currentVersion),
      releaseName: info.releaseName?.trim() || null,
      releaseNotesText: releaseNotesText(info),
      checkedAt: now().toISOString(),
      progress: null,
      error: null,
      ...extra,
    })
  }

  // 已经找到或下载好的版本刚被撤回：收回这个提议，界面回到「没有可装的更新」。
  const withdrawOffer = () => {
    verifiedPackage = null
    pendingWindowsPackage = null
    lastOfferedInfo = null
    emit({
      phase: 'idle',
      availableVersion: null,
      releaseName: null,
      releaseNotesText: null,
      rollback: false,
      progress: null,
      error: null,
    })
  }

  // 手里下好的那一版够不上状态文件定的最低版本：装上它也过不了「必须更新」那道门，还得再升一轮。
  // Linux 没有达标的包时不挡住客户使用软件，但不能把手里的旧包交给系统。
  const downloadedBelowMinimum = () => isUpdateBelowRequiredVersion(snapshot) || candidateBelowMinimum()

  const belowMinimumMessage = '更新包低于最低版本要求，请重新检查更新。'

  // 手里下好的那一版这会儿能不能换掉。正在装、开机装正在倒数的不换。Mac 这次运行已经把它交给 Squirrel
  // 装过一次的也不换：Squirrel 可能已经取走了这一份，之后再装还是它，界面和自动更新记录却会当成装的是新的。
  // 自动更新关着时换了还得客户自己点下载，手里这份却已经能装，不换；它够不上最低版本时照样换。
  const mayReplaceDownloaded = () => snapshot.phase === 'downloaded'
    && !installRequest
    && !snapshot.launchInstallNotice
    && !macInstallHandoffRegistered
    && (autoDownload() || downloadedBelowMinimum())

  // 这一趟检查是在拿手里那一版对比。阶段一离开「已下载」（被撤回了），事件就照平常那样进快照。
  const probingDownloaded = () => refreshingDownloaded && snapshot.phase === 'downloaded'

  // 更新目录上新的那一版这会儿下不下得了（深查 Z-1）。下不了还换，手里这份从此不算「下好了」，退出时、
  // 开机时都没东西可装，新的却停在「有新版本」等客户清盘。所以盘不够时不换，手里这份照旧能装。用的是
  // download() 下载前量盘的同一个算法：这里放行的，换完那一步也放行。手里这份够不上最低版本时照样换：
  // 装上它也过不了「必须更新」那道门，不如摆出新的那一版，让客户在门里看到要清多少空间。
  const supersedeShortfall = (info: UpdateInfo): UpdateDiskShortfall | null => {
    if (downloadedBelowMinimum()) return null
    const packageBytes = resolveUpdatePackageBytes(info)
    return resolveUpdateDiskShortfall(refreshFreeDiskBytes, requiredUpdateDiskBytes(packageBytes))
  }

  const adoptReleaseGuard = (guard: ReleaseGuard) => {
    releaseGuard = guard
    const remember = runtime.rememberReleaseGuard
    const key = JSON.stringify(guard)
    if (!remember || key === rememberedReleaseGuard) return
    rememberedReleaseGuard = key
    void Promise.resolve().then(() => remember(guard)).catch(() => {
      if (rememberedReleaseGuard === key) rememberedReleaseGuard = null
    })
  }

  // 这一版、这种安装包该看到的已知问题和关掉的功能，跟快照里不一样的那几项。
  const serviceSwitchesPatch = (switches: ServiceSwitches): Partial<UpdateSnapshot> => {
    if (!switches.switchesUpdatedAt || !switches.featuresOff || !switches.knownIssues || !switches.paymentMethodsOff
      || (switchesUpdatedAt && switches.switchesUpdatedAt <= switchesUpdatedAt)) return {}
    switchesUpdatedAt = switches.switchesUpdatedAt
    const patch: Partial<UpdateSnapshot> = {}
    const knownIssues = resolveKnownIssuesFor(switches, runtime.currentVersion, releasePlatforms)
    if (JSON.stringify(knownIssues) !== JSON.stringify(snapshot.knownIssues ?? [])) patch.knownIssues = knownIssues
    const featuresOff = resolveFeaturesOffFor(switches, runtime.currentVersion, releasePlatforms)
    if (JSON.stringify(featuresOff) !== JSON.stringify(snapshot.featuresOff ?? [])) patch.featuresOff = featuresOff
    return patch
  }

  const applyServiceStatus = (status: ServiceStatus | null) => {
    // 撤回、放量和最低版本共用一份发布保护。验签没过或比手上旧时三项都沿用，维护提示和开关单独处理。
    const guardRead = status !== null && !status.releaseGuardRejected && !isOlderReleaseGuard(status, releaseGuard)
    if (status && guardRead) {
      adoptReleaseGuard({
        badVersions: status.badVersions ?? [],
        ...(status.badVersionPlatforms ? { badVersionPlatforms: status.badVersionPlatforms } : {}),
        rollout: status.rollout ?? null,
        ...(status.updatedAt ? { updatedAt: status.updatedAt } : {}),
      })
    }
    const maintenance = status?.maintenance ? { message: status.maintenance.message } : null
    const patch: Partial<UpdateSnapshot> = {}
    if (JSON.stringify(maintenance) !== JSON.stringify(snapshot.serviceMaintenance ?? null)) {
      patch.serviceMaintenance = maintenance
    }
    // 已知问题跟撤回名单一样只认读成功的那份：一次没读到就收起「先这样绕过去」那句，客户会当成已经修好了。
    // 关掉的功能同理：一次没读到就放出来，坏掉的那条路又开了。重开软件时先用记在本地的那份（restoreServiceSwitches）。
    if (status) Object.assign(patch, serviceSwitchesPatch(status))
    const withdrawn = isWithdrawn(runtime.currentVersion)
    if (withdrawn !== (snapshot.currentVersionWithdrawn === true)) patch.currentVersionWithdrawn = withdrawn
    // 最低版本同样只认读成功的那份：下载新版本时这一次读超时，那层「必须更新」就整层收起，下一次读到又盖回来，
    // 客户以为没事了接着用（RC-01）。只在读到了、文件里确实撤掉了才放人。这份只在这次运行里沿用、不记到本地：
    // 撤掉强制更新以后，重开软件还读不到文件的电脑不能一直被拦着。开发态装不了更新，拦下来只会把人困住。
    const required = !guardRead
      ? minimumRequired
      : enabled && !development
        ? resolveRequiredVersion(runtime.currentVersion, resolveMinimumVersionFor(status, releasePlatforms))
        : null
    const previouslyRequired = minimumRequired
    minimumRequired = required
    if (required !== previouslyRequired) resetMinimumFollowUp()
    // 快照里的 requiredVersion 由 emit 按 minimumRequired 重算，这里只判断要不要发一次。
    if (Object.keys(patch).length || required !== previouslyRequired) emit(patch)
    if (
      !installRequest
      && shouldWithdrawOffer(snapshot.availableVersion)
      && (snapshot.phase === 'available' || snapshot.phase === 'downloaded' || snapshot.phase === 'cancelled'
        || (manualUpdateRequested && snapshot.phase === 'error' && snapshot.failedStep === 'download'))
    ) withdrawOffer()
    // 最低版本是软件开着时才定下的：上一次检查可能已经说过「没有新版本」或拿着不够格的候选/已下包，
    // 刚变成「必须更新」时按定时检查的规则补查：查完自动更新还开着就接着下，免得再等三小时。
    // 失败不再静默吞掉，统一上报后台错误；手里如果还留着旧包则保留现状。
    const shouldFollowUp = Boolean(required)
      && required !== previouslyRequired
      && (
        snapshot.phase === 'idle'
        || snapshot.phase === 'not-available'
        || snapshot.phase === 'error'
        || (
          (snapshot.phase === 'downloaded' || snapshot.phase === 'available' || snapshot.phase === 'cancelled')
          && candidateBelowMinimum(snapshot)
        )
      )
    if (shouldFollowUp) {
      void scheduledCheck().catch((error: unknown) => runtime.reportBackgroundError?.(error))
    }
  }

  const syncServiceStatus = async () => {
    if (!runtime.refreshServiceStatus) return
    try {
      applyServiceStatus(await runtime.refreshServiceStatus())
    } catch {
      // 状态文件读不到只是少一份信息，检查照常进行。
    }
  }

  const endInstallRequest = () => {
    const previous = installRequest
    installRequest = null
    previous?.controller.abort()
  }

  const clearInstallWatchdog = () => {
    if (installWatchdogTimer) clearTimeout(installWatchdogTimer)
    installWatchdogTimer = null
  }

  const clearDownloadRetry = () => {
    if (downloadRetryTimer) clearTimeout(downloadRetryTimer)
    downloadRetryTimer = null
    downloadRetry = null
  }

  // 后台下载没下成、自动更新开着、失败的又是网络那头的事：隔一会儿自己再查一次、再下一次，不等三小时（深查 Z-3）。
  // 补试里那次检查没查成照样接着排；别的检查没查成不在这里起头，那是三小时那一轮自己的事。已经排着一次的不再排，
  // 客户自己点重新下载、三小时那次碰巧在这中间失败，都不多用掉一次补试。
  const scheduleDownloadRetry = (error: unknown, failedStep: 'check' | 'download') => {
    const version = snapshot.availableVersion
    if (disposed || downloadRetryTimer || !version || snapshot.phase !== 'error' || !autoDownload()) return
    if (failedStep === 'check' && downloadRetry?.version !== version) return
    if (!isTransientDownloadFailure(error)) return
    const attempts = downloadRetry?.version === version ? downloadRetry.attempts : 0
    const delayMs = resolveDownloadRetryDelay(attempts)
    if (delayMs === null) return
    downloadRetry = { version, attempts: attempts + 1 }
    downloadRetryTimer = setTimeout(runDownloadRetry, delayMs)
    downloadRetryTimer.unref?.()
    try {
      runtime.downloadRetryScheduled?.({ version, attempt: attempts + 1, delayMs, failedStep })
    } catch {
      // 记日志失败不影响排好的这次补试。
    }
  }

  // 到点时还是那次失败的局面才动手：这段时间里客户自己点过重新下载、三小时那次接着查过下过、版本被撤回、
  // 自动更新关了，都不再插手。走的是和三小时那次一样的路：先对一次更新目录（撤回、放量、线路照旧过一遍），
  // 有可下的再下。
  function runDownloadRetry(): void {
    downloadRetryTimer = null
    if (disposed || snapshot.phase !== 'error' || !autoDownload()) return
    if (!downloadRetry || snapshot.availableVersion !== downloadRetry.version) return
    void scheduledCheck().catch((error: unknown) => runtime.reportBackgroundError?.(error))
  }

  // 已经是给客户看的那句（中文、带 code），原样上屏，detail 只进日志。
  const failInstall = (error: { code: string; message: string; detail?: string }) => {
    clearInstallWatchdog()
    endInstallRequest()
    try { runtime.installQuitAborted?.() } catch { /* The failure below is what the user needs to see. */ }
    emit({
      // The verified package remains available for a retry. Keeping the phase
      // downloaded also makes the recovery action visible in the UI.
      phase: 'downloaded',
      progress: null,
      error,
      failedStep: 'install',
    })
  }

  const reportInstallFailure = (error: unknown) => failInstall(safeError(error, platform))

  // 等待退出清理或安装前复核的过程中，最低版本可能又提高了。交给系统前再看一次。
  const abortBelowMinimumInstall = (): boolean => {
    if (!downloadedBelowMinimum()) return false
    failInstall({ code: 'UPDATE_BELOW_MINIMUM', message: belowMinimumMessage })
    return true
  }

  const requestInstall = (): boolean => {
    if (development || disposed || installRequest) return false
    clearInstallWatchdog()
    const request: InstallRequest = { controller: new AbortController(), preparing: true }
    installRequest = request
    const { signal } = request.controller
    const download = latestDownload
    const selected = verifiedPackage
    // Approval belongs to the download selected before quit preparation. Recheck after each
    // asynchronous step, without letting an obsolete callback cancel a newer install attempt.
    const stopIfSuperseded = () => {
      if (signal.aborted) return true
      if (download !== latestDownload || selected !== verifiedPackage || snapshot.phase !== 'downloaded') {
        abortInstallQuit()
        emit({ launchInstallNotice: null })
        return true
      }
      if (!shouldWithdrawOffer(snapshot.availableVersion, true)) return false
      abortInstallQuit()
      withdrawOffer()
      return true
    }
    // Both platform helpers may still await local I/O. Recheck inside the helper immediately
    // before dispatch, while this attempt still owns the window and its abort signal.
    const canLaunch = () => !stopIfSuperseded() && !abortBelowMinimumInstall()
    const launch = () => {
      request.preparing = false
      if (!canLaunch()) return false
      if (request.failure) {
        failInstall(request.failure)
        return false
      }
      if (systemInstaller) return launchSystemInstaller(stopIfSuperseded, canLaunch)
      if (windowsInstallHandoff || verifyMacInstall) return launchVerifiedHandoff(signal, stopIfSuperseded, canLaunch)
      return launchNativeInstaller()
    }
    emit({ error: null })
    let preparation: Promise<void> | void
    try {
      // 记录读不准时，只有客户确认安装才留下目标版本。紧急更新走自动安装时不算。
      const manualTarget = runtime.rollbackRecordUnreadable && (manualUpdateRequested || !autoDownload())
        ? snapshot.availableVersion : null
      preparation = runtime.prepareInstallQuit?.(manualTarget ?? undefined)
    } catch (error) {
      if (!stopIfSuperseded()) reportInstallFailure(error)
      return false
    }
    if (!preparation) return launch()
    void preparation.then(launch, (error: unknown) => {
      if (!stopIfSuperseded()) reportInstallFailure(error)
    })
    return true
  }

  const startInstallWatchdog = (message: string, timeoutMs = installLaunchTimeoutMs, code = updateInstallLaunchTimeoutCode) => {
    installWatchdogTimer = setTimeout(() => {
      installWatchdogTimer = null
      if (!installRequest || disposed) return
      failInstall({ code, message })
    }, timeoutMs)
    installWatchdogTimer.unref?.()
  }

  // Linux never lets electron-updater install: its DebUpdater builds a shell
  // command line, runs dpkg as root through pkexec/sudo found on PATH, and falls
  // back to a root `apt-get install -f -y` (摸底明细 U4). The verified package is
  // handed to the desktop's own package installer instead, which owns the
  // password prompt and the privilege boundary; this process stays unprivileged.
  const launchSystemInstaller = (stopIfSuperseded: () => boolean, canLaunch: () => boolean): boolean => {
    const updatePackage = verifiedPackage
    // 安装包没了要重来的是下载：停在「已下载」只会让「重新安装」一遍遍撞同一堵墙。
    const packageMissing = () => {
      abortInstallQuit()
      rejectDownloadedUpdate('UPDATE_PACKAGE_PATH_MISSING', updatePackageMissingMessage)
    }
    if (!updatePackage) {
      packageMissing()
      return false
    }
    if (!runtime.openSystemInstaller) {
      reportInstallFailure({ code: 'UPDATE_SYSTEM_INSTALLER_MISSING', message: '本机无法打开安装程序，请联系客服。' })
      return false
    }
    const failed = (error: unknown) => {
      if (stopIfSuperseded()) return
      const code = (error as { code?: unknown } | null)?.code
      if (code === 'UPDATE_PACKAGE_PATH_MISSING') {
        packageMissing()
        return
      }
      // 交出去之前复核没过（S1 复制出来的那份跟签过名的 SHA-512 对不上）：跟 Windows 一样回到重新下载。
      if (code === 'UPDATE_PACKAGE_CHANGED') {
        abortInstallQuit()
        const detail = (error as { detail?: unknown } | null)?.detail
        rejectDownloadedUpdate('UPDATE_PACKAGE_CHANGED', updatePackageChangedMessage, typeof detail === 'string' ? detail : undefined)
        return
      }
      reportInstallFailure(error)
    }
    let opening: Promise<void>
    try {
      opening = runtime.openSystemInstaller({ path: updatePackage.path, sha512: updatePackage.sha512, version: updatePackage.version, canLaunch })
    } catch (error) {
      failed(error)
      return false
    }
    void opening.then(() => {
      if (!canLaunch()) return
      startInstallWatchdog(systemInstallerNotQuitMessage)
      runtime.quitAfterSystemInstaller?.()
    }, failed)
    return true
  }

  // 交接没走下去、软件照常开着：放回退出前收起的东西。安装包要重下的由 rejectDownloadedUpdate 报。
  const abortInstallQuit = () => {
    endInstallRequest()
    try { runtime.installQuitAborted?.() } catch { /* The rejection that follows is what the user needs to see. */ }
  }

  // 下载好到重启可能隔很久。交给 Squirrel.Mac 或 Windows 提权脚本之前，再核一次已验签的摘要。
  // Windows（S01）仍由脚本在只有管理员能改的位置复制、核对、执行。
  const launchVerifiedHandoff = (signal: AbortSignal, stopIfSuperseded: () => boolean, canLaunch: () => boolean): boolean => {
    const updatePackage = verifiedPackage
    if (!updatePackage || !verifyPackageDigest) {
      abortInstallQuit()
      rejectDownloadedUpdate('UPDATE_PACKAGE_PATH_MISSING', updatePackageMissingMessage)
      return false
    }
    void (async () => {
      let unchanged: boolean
      try {
        unchanged = platform === 'win32'
          ? await verifyWindowsPackage(verifyPackageDigest, updatePackage.path, updatePackage.sha512, canLaunch)
          : await verifyPackageDigest(updatePackage.path, updatePackage.sha512)
      } catch (error) {
        if (stopIfSuperseded()) return
        if (platform === 'win32' && isWindowsFileBusy(error)) {
          failInstall({ code: 'UPDATE_PACKAGE_BUSY', message: windowsPackageBusyMessage })
          return
        }
        abortInstallQuit()
        if ((error as { code?: unknown } | null)?.code === 'ENOENT') {
          rejectDownloadedUpdate('UPDATE_PACKAGE_PATH_MISSING', updatePackageMissingMessage)
        } else {
          const message = platform === 'darwin' ? macPackageCheckFailure(error) : updatePackageChangedMessage
          rejectDownloadedUpdate('UPDATE_PACKAGE_CHANGED', message, `安装前复核没有完成：${digestFailureDetail(error)}`)
        }
        return
      }
      if (stopIfSuperseded()) return
      if (!unchanged) {
        abortInstallQuit()
        rejectDownloadedUpdate('UPDATE_PACKAGE_CHANGED', updatePackageChangedMessage, '安装前复核时安装包与下载时核对的 SHA-512 不一致')
        return
      }
      if (abortBelowMinimumInstall()) return
      if (!windowsInstallHandoff) {
        launchNativeInstaller()
        return
      }
      let outcome: WindowsUpdateHandoffOutcome
      try {
        outcome = await windowsInstallHandoff({ ...updatePackage, canLaunch }, signal)
      } catch (error) {
        outcome = { kind: 'failed', reason: digestFailureDetail(error) }
      }
      if (stopIfSuperseded()) return
      if (outcome.kind === 'verified') {
        if (abortBelowMinimumInstall()) return
        // 跟「安装器迟迟没接手」的超时不是一个码：报出这句时脚本已经放弃了这一次，之后不会再装。
        startInstallWatchdog(updateInstallNotQuitMessage, windowsHandoffQuitTimeoutMs, updateHandoffQuitTimeoutCode)
        try {
          runtime.quitForInstall?.()
        } catch (error) {
          reportInstallFailure(error)
        }
        return
      }
      if (outcome.kind === 'mismatch') {
        abortInstallQuit()
        rejectDownloadedUpdate('UPDATE_PACKAGE_CHANGED', updatePackageChangedMessage, '提权后核对时安装包与下载时核对的 SHA-512 不一致')
        return
      }
      // 取消和失败都留着这一份：再点「重新安装」从头再核、再交一次。
      if (outcome.kind === 'blocked') {
        failInstall({ code: updateHandoffBlockedCode, message: updateHandoffBlockedMessage, detail: outcome.reason.slice(0, 500) })
        return
      }
      if (outcome.kind === 'cancelled') {
        failInstall({ code: 'UPDATE_INSTALL_CANCELLED', message: updateInstallCancelledMessage })
        return
      }
      failInstall({
        code: 'UPDATE_HANDOFF_FAILED',
        message: '未能启动新版本安装。请点击「重新安装」重试。如仍失败，请检查安全软件的拦截记录或联系客服。',
        detail: outcome.reason.slice(0, 500),
      })
    })()
    return true
  }

  const launchNativeInstaller = (): boolean => {
    try {
      installEnvironmentGuard(() => {
        if (macInstallHandoffRegistered && macInstallHandoff) {
          macInstallHandoff.retryNativeCheck()
          return
        }
        if (!macInstallHandoff) {
          client.quitAndInstall(true, true)
          return
        }
        const listenerCount = macInstallHandoff.nativeUpdateDownloadedListenerCount()
        try {
          client.quitAndInstall(true, true)
        } finally {
          macInstallHandoffRegistered = macInstallHandoffRegistered
            || macInstallHandoff.nativeUpdateDownloadedListenerCount() > listenerCount
          if (!disposed && snapshot.phase === 'downloaded' && macInstallHandoffRegistered && snapshot.installHandoffLocked !== true) {
            emit({})
          }
        }
      })
    } catch (error) {
      reportInstallFailure(error)
      return false
    }
    startInstallWatchdog(platform === 'win32'
      ? windowsInstallLaunchFailedMessage
      : '新版本安装失败：安装程序未能启动。请点击「重新安装」重试。')
    return true
  }

  // 下载好就停在这里，等用户点「重启安装」。以前签名通道（Mac）下载完 0.3 秒就
  // 自动退出重装，不管用户是在生图还是在装工具（全面检测 Q42），而设置页和更新页
  // 都写着安装由你确认。「自动更新」开着时也不在这里装，而是由主进程等到用户退出、
  // 或下次一打开时再装（auto-update-install.ts），同样不打断正在用的人。
  const acceptDownloadedUpdate = (info: UpdateInfo) => {
    clearDownloadRetry()
    lastOfferedInfo = null
    // 下载途中被撤回的版本：下好了也不留，免得用户一点「重启安装」装上它。
    if (shouldWithdrawOffer(info.version)) {
      withdrawOffer()
      return
    }
    let previousFailure: string | { code: string; message: string } | null = null
    try { previousFailure = runtime.previousAutoInstallFailure?.(info.version, isOlderVersion(info.version, runtime.currentVersion)) ?? null } catch { previousFailure = null }
    applyInfo('downloaded', info, {
      downloadId: latestDownload,
      ...(previousFailure ? {
        error: typeof previousFailure === 'string' ? { code: 'UPDATE_PREVIOUS_AUTO_INSTALL_FAILED', message: previousFailure } : previousFailure,
        failedStep: 'install',
      } : {}),
    })
    const required = effectiveMinimum()
    if (candidateBelowMinimum(snapshot, required) && takeMinimumFollowUp(required)) {
      scheduleMinimumFollowUp()
    }
  }

  // 安装包校验不过时要重来的是下载，不是安装：本地这一份已经不可信了。
  const rejectDownloadedUpdate = (code: string, message: string, detail?: string) => {
    clearInstallWatchdog()
    // A new download can fail while an earlier install is still preparing to quit.
    // Let that attempt unwind on completion, after its host cleanup has actually finished.
    verifiedPackage = null
    // 核对不过不是网络的事，排着的补试也不再跑：同一次运行里再下多半拿回的还是这一份。
    clearDownloadRetry()
    emit({
      phase: 'error',
      checkedAt: now().toISOString(),
      progress: null,
      error: detail ? { code, message, detail } : { code, message },
      failedStep: 'download',
    })
  }

  const verifyDownloadedUpdate = async (event: DownloadedUpdateEvent, download: number) => {
    // A signature only covers the manifest's digest; without recomputing the
    // digest it would vouch for nothing, so that pairing is refused outright.
    if (!verifyPackageDigest) {
      rejectDownloadedUpdate('UPDATE_PACKAGE_DIGEST_FAILED', '安装包完整性校验未配置，已阻止安装。')
      return
    }
    const downloadedFile = typeof event.downloadedFile === 'string' ? event.downloadedFile.trim() : ''
    if (!downloadedFile) {
      rejectDownloadedUpdate(
        'UPDATE_PACKAGE_PATH_MISSING',
        '未找到已下载的安装包，为确保安全已停止安装。请点击「重新下载」重试。',
      )
      return
    }
    // The updater owns the event. Pin the signed fields before yielding to disk I/O
    // so the signature always covers the digest we actually checked.
    const version = String(event.version ?? '')
    const selected = manifestPackageEntry(event, downloadedFile)
    const entry = selected ? { ...selected } : null
    const expected = manifestPackageDigest(event, entry)
    if (!expected) {
      rejectDownloadedUpdate(
        'UPDATE_PACKAGE_DIGEST_MISSING',
        '更新服务器未提供该安装包的校验信息，为确保安全已停止安装。此问题并非本机原因，请稍后重试；如急需使用，请联系客服。',
        '更新清单没有提供本安装包的 SHA-512 校验值',
      )
      return
    }
    let matched: boolean
    try {
      matched = platform === 'win32'
        ? await verifyWindowsPackage(verifyPackageDigest, downloadedFile, expected, () => !disposed && download === latestDownload)
        : await verifyPackageDigest(downloadedFile, expected)
    } catch (error) {
      if (disposed || download !== latestDownload) return
      if (platform === 'win32' && isWindowsFileBusy(error)) {
        if (shouldWithdrawOffer(version)) {
          withdrawOffer()
          return
        }
        pendingWindowsPackage = { path: downloadedFile, version, url: entry?.url, sha512: expected }
        clearDownloadRetry()
        applyInfo('error', { ...event, version }, {
          failedStep: 'download', error: { code: 'UPDATE_PACKAGE_BUSY', message: windowsPackageBusyMessage },
        })
        return
      }
      rejectDownloadedUpdate(
        'UPDATE_PACKAGE_DIGEST_FAILED',
        platform === 'darwin' ? macPackageCheckFailure(error) : updatePackageCheckFailedMessage,
        `安装包完整性校验没有完成：${digestFailureDetail(error)}`,
      )
      return
    }
    if (disposed || download !== latestDownload) return
    if (!matched) {
      rejectDownloadedUpdate(
        'UPDATE_PACKAGE_DIGEST_MISMATCH',
        '已下载的安装包与服务器上的版本不一致，可能下载不完整，为确保安全已停止安装。请点击「重新下载」重试；如仍不一致，请联系客服。',
        '安装包与更新清单的 SHA-512 不一致',
      )
      return
    }
    if (verifyPackageSignature) {
      const verdict = entry
        ? verifyPackageSignature(version, entry)
        : { ok: false as const, code: 'UPDATE_SIGNATURE_MISSING' as const, message: '更新清单中缺少发布者签名，已阻止安装。请稍后重试，如持续出现请联系客服。' }
      if (!verdict.ok) {
        rejectDownloadedUpdate(verdict.code, verdict.message)
        return
      }
    }
    verifiedPackage = {
      path: downloadedFile,
      sha512: expected,
      size: resolveDownloadedPackageBytes(event, downloadedFile),
      version,
    }
    acceptDownloadedUpdate({ ...event, version })
  }

  // 有些检查在放量钩子之前就结束。两种事件都要处理，且不把被挡住的版本说明留在更新页。
  const hideRollbackOffer = (info: UpdateInfo): boolean => {
    if (!suppressedAfterRollback(info.version, bypassRollout(info.version))) return false
    if (!probingDownloaded()) {
      lastOfferedInfo = null
      applyInfo('not-available', info, { releaseName: null, releaseNotesText: null })
    }
    return true
  }

  // electron-updater 在放量检查之前就可能按清单的 minimumSystemVersion 拒绝，
  // 这时只有 update-not-available 事件。两个结果都要看本机产品版本，避免误报「已经是最新版本」。
  const blockIncompatibleMacUpdate = (info: UpdateInfo, localPackage?: UpdateInfo): boolean => {
    if (platform !== 'darwin') return false
    const error = resolveMacosUpdateBlock(runtime.currentVersion, info.version, runtime.readMacSystemVersion)
      ?? (prepareMacUpdateChannel && !matchesMacUpdateChannel(info, macUpdateChannel)
        ? { code: 'UPDATE_MAC_CHANNEL_MISMATCH', message: '更新包与这台 Mac 上的星芒版本不匹配，已停止更新。请稍后重试。' }
        : null)
      ?? (localPackage && verifyPackageSignature && !localPackage.files?.length
        ? { code: 'UPDATE_MAC_PACKAGE_UNAVAILABLE', message: '无法确定适合这台 Mac 芯片的更新包，已停止更新。请稍后重试。' }
        : null)
    if (!error) return false
    // 后台复查不得挤掉手里已经下好的兼容版本。
    if (probingDownloaded()) return true
    verifiedPackage = null
    lastOfferedInfo = null
    clearDownloadRetry()
    emit({
      phase: 'error',
      failedStep: 'check',
      error: checkMode === 'automatic' ? { ...error, automatic: true } : error,
      checkedAt: now().toISOString(),
      availableVersion: null,
      releaseName: null,
      releaseNotesText: null,
      rollback: false,
      progress: null,
    })
    return true
  }

  const eventHandlers: UpdateEventHandlers = {
    // 拿手里那一版对比的那一趟，「正在检查」「没有新版本」都不进快照：手里那份照样摆着等装。
    'checking-for-update': () => {
      checkResponse = runtime.observeCheck?.()
      if (probingDownloaded() || feedRecheck || ignoreBackgroundOffer()) return
      emit({ phase: 'checking', progress: null, error: null })
    },
    'update-not-available': (info) => {
      if (ignoreBackgroundOffer() || probingDownloaded()) return
      // 状态文件刚撤回手里的选择，这一轮就查替代版本。清单仍指向被撤的包时保持收回状态。
      if (checkMode === 'automatic' && pausedAfterRollback() && isWithdrawn(info.version)) {
        withdrawOffer()
        return
      }
      if (hideRollbackOffer(info) || blockIncompatibleMacUpdate(info)) return
      lastOfferedInfo = null
      applyInfo('not-available', info)
    },
    'update-available': (info) => {
      if (ignoreBackgroundOffer() || hideRollbackOffer(info)) return
      const manifest = localManifest(info)
      if (blockIncompatibleMacUpdate(info, manifest)) return
      if (probingDownloaded()) {
        // 一样新（多半就是手里这份）、比它旧的都不换。比它新的顶掉它：旧的那份不再装，下面照找到新版本那样落进快照。
        if (!mayReplaceDownloaded() || !isOlderVersion(snapshot.availableVersion ?? '', info.version)) return
        const shortfall = supersedeShortfall(manifest)
        if (shortfall) {
          try {
            runtime.diskShortfallSkipped?.(shortfall, info.version)
          } catch {
            // 记日志失败不影响留着手里那份。
          }
          return
        }
        const replaced = snapshot.availableVersion
        verifiedPackage = null
        try {
          runtime.downloadedSuperseded?.(replaced, info.version)
        } catch {
          // 记日志失败不影响换成新的这一版。
        }
      }
      // electron-updater 下载时用的就是发这个事件的那个对象（AppUpdater 把它存在
      // updateInfoAndProvider 里），换个新对象它看不见，只能就地改。
      if (manifest !== info) Object.assign(info, manifest)
      offeredPackageBytes = resolveUpdatePackageBytes(info)
      lastOfferedInfo = info
      // 第一条线路有时先报错，重试成功后仍应保留手动找到的版本。
      if (checkMode === 'manual') manualUpdateRequested = true
      // 换地址重查时阶段留在「正在下载」，接着就下：闪回「有新版本」的那一下，「必须更新」那道门和
      // 自动更新都会当成还没开始下，再起一次下载。
      // 退回后，客户点了下载只同意这一版，备用线路换成更新的版本也等他确认。
      const confirm = feedRecheck?.keepVersion && feedRecheck.version !== info.version
      const resume = feedRecheck && !confirm && (feedRecheck.version === info.version || !pausedAfterRollback())
      applyInfo(resume ? 'downloading' : 'available', info, {
        diskShortfall: null, ...(confirm ? { needsDownloadConfirmation: true } : {}),
      })
    },
    'update-downloaded': (event) => {
      // 系统已接手，只等退出。迟到的下载不能替换交出去的那一份或清掉退出超时检查。
      if (disposed || (installRequest && installWatchdogTimer)) return
      if (pausedAfterRollback() && (snapshot.phase !== 'downloading' || snapshot.availableVersion !== event.version)) return
      const download = ++latestDownload
      pendingWindowsPackage = null
      if (blockIncompatibleMacUpdate(event)) return
      const manifest = localManifest(event)
      downloadedPackageBytes = resolveDownloadedPackageBytes(manifest, event.downloadedFile)
      if (!verifyPackageDigest && !verifyPackageSignature) {
        acceptDownloadedUpdate(event)
        return
      }
      if (snapshot.phase === 'downloaded') {
        verifiedPackage = null
        emit({ phase: 'downloading', progress: null, error: null })
      }
      void verifyDownloadedUpdate(manifest, download)
    },
    'update-cancelled': (info) => {
      // 取消下载的只有看门狗（autoDownload 关着，electron-updater 不会自己起一次带令牌的
      // 下载），接下来重下还是报错由它定。把它的回声落成「已取消」，会盖掉它要发的状态；
      // 放弃的那次过了很久才收尾的话，盖掉的就是界面上早已报出的失败。
      if (abandonedDownloads.size > 0 || disposed || (installRequest && installWatchdogTimer)) return
      // 安装交接还在等退出准备时，让它回来后按已取消的状态恢复窗口，不能先丢掉这次请求。
      applyInfo('cancelled', info)
    },
    'download-progress': (progress) => {
      const timestamp = Date.now()
      const percent = Math.max(0, Math.min(100, Number(progress.percent) || 0))
      const transferred = Math.max(0, Number(progress.transferred) || 0)
      const total = Math.max(0, Number(progress.total) || 0)
      // 没人盯着时来的进度，只能是看门狗放弃的那次又动了。界面已经报了下载失败，不能悄悄
      // 翻回「正在下载」又没人看它停没停；它真下完了，update-downloaded 照常接住。
      if (!downloadWatch && abandonedDownloads.size > 0) return
      // 在节流之前告诉看门狗：被节流掉的那几次同样说明数据还在来。
      downloadWatch?.observe(percent)
      // 样本在节流之前记：被节流掉的那几次也是真实的进度，算速度用得上。
      progressSamples = recordDownloadProgressSample(progressSamples, { at: timestamp, transferred })
      if (
        percent < 100
        && timestamp - lastProgressAt < 100
        && Math.abs(percent - lastProgressPercent) < 1
      ) return
      lastProgressAt = timestamp
      lastProgressPercent = percent
      const averageRate = resolveAverageDownloadRate(progressSamples)
      emit({
        phase: 'downloading',
        progress: {
          percent,
          bytesPerSecond: Math.max(0, Number(progress.bytesPerSecond) || 0),
          transferred,
          total,
          averageBytesPerSecond: averageRate,
          secondsRemaining: resolveDownloadSecondsRemaining(averageRate, transferred, total),
        },
        error: null,
      })
    },
    error: (error: unknown) => {
      // 看门狗掐断请求用的那个错误：接下来重下还是报「下载更新失败」由看门狗定。宿主没给取消
      // 令牌时，electron-updater 才会把它当成下载出错发出来。掐断挂住的检查时它每次都发，报什么
      // 由 check() 定（开机那次「网络较慢」那句要留着）。
      if (error instanceof UpdateDownloadAborted || error instanceof UpdateCheckAborted) return
      // The shared client also emits errors from a background feed check. During quit
      // preparation the installer has not started yet. Let the probe reject on its own,
      // and defer any other failure until the host can actually undo its cleanup.
      if (snapshot.phase === 'downloaded' && installRequest?.preparing) {
        if (!probingDownloaded()) installRequest.failure ??= safeError(error, platform)
        return
      }
      if (
        snapshot.phase === 'downloaded'
        && (
          installRequest
          || (macInstallHandoffRegistered && snapshot.error !== null)
        )
      ) {
        reportInstallFailure(error)
        return
      }
      // 旧检查的错误也会从客户端单独发来。当前下载和上面的安装仍各自处理自己的失败。
      if (ignoreBackgroundOffer() && !downloadWatch) return
      // 拿手里那一版对比时没查成：手里那份照样能装，不能报成「检查更新失败」把它丢了。错误由 refreshDownloaded 抛给调用方记日志。
      if (probingDownloaded()) return
      // A replacement can fail while the previous attempt is preparing to quit. As with
      // cancellation, leave that attempt in charge of restoring the window after preparation.
      if (installWatchdogTimer) {
        clearInstallWatchdog()
        endInstallRequest()
      }
      lastOfferedInfo = null
      // electron-updater 的 error 事件不说自己来自哪一步，只能按当前阶段倒推。
      // 这里永远不标 'install'：这条分支会把阶段推到 error，安装包不再可用，界面
      // 给出的「重新安装」会当场被主进程以「更新尚未下载并校验完成」顶回来。真正
      // 的安装失败走 reportInstallFailure，那条路把阶段留在 downloaded。
      // 看门狗放弃的那次晚到的出错（比如它自己下完了、签名却对不上）也是下载那一步的，
      // 哪怕界面已经报了失败。正在检查时来的出错算检查的：检查失败时 electron-updater 先发
      // error 再让检查失败，check() 随后照样标成检查失败，中间不能闪一下「下载更新失败」。
      const failedStep = snapshot.phase !== 'checking'
        && (abandonedDownloads.size > 0 || snapshot.phase === 'downloading' || snapshot.phase === 'downloaded')
        ? 'download'
        : 'check'
      emit({
        phase: 'error',
        error: safeError(error, platform, failedStep === 'check' ? checkResponse ?? {} : undefined),
        failedStep,
        progress: null,
      })
    },
  }

  const eventNames = Object.keys(eventHandlers) as UpdateEventName[]
  for (const event of eventNames) client.on(event, eventHandlers[event])

  // A function call is not narrowed by an earlier comparison on snapshot.phase,
  // which event handlers may have changed while an await was pending.
  const currentPhase = (): UpdatePhase => snapshot.phase

  const requireEnabled = () => {
    if (!enabled) throw new Error('开发环境未启用主程序更新')
  }

  function feedFallBack(error: unknown): boolean {
    try {
      return runtime.feedRoute?.fallBack(error) === true
    } catch {
      return false
    }
  }

  // Direct mode is scoped to the one request that needed it. Leaving the
  // updater session pinned to 'direct' for the rest of the process would mean
  // a single proxy hiccup silently keeps every later update request off the
  // proxy the user configured, with nothing in the UI saying so.
  async function retryOffProxy(run: () => Promise<void>): Promise<void> {
    try {
      if (retryWithoutProxy) await retryWithoutProxy()
      await run()
    } finally {
      if (restoreProxy) {
        // Best effort: a failed restore must not replace the update error the
        // caller is about to report.
        try { await restoreProxy() } catch { /* keep the original outcome */ }
      }
    }
  }

  // 检查一次，期间盯着更新请求有没有收到东西（宿主看到的响应头和字节，downloadReceivedAt）。
  // updateCheckStallMs 什么都没收到就算挂住：让宿主掐断还开着的请求，electron-updater 以
  // UpdateCheckAborted 让这次检查失败，同时丢掉它记着的那一次，下一次检查重新发请求。掐断以后
  // updateDownloadCancelWaitMs 还没收场（宿主掐不到请求）就不再等它，照样算挂住。
  function checkWatched(): Promise<unknown> {
    // 只有本机版本被撤回时才放开降级：平时 latest.yml 哪怕被误退回旧版本，也不能让全体用户跟着「更新」回去。
    // 每次真去查之前都按这会儿的撤回名单重设一遍，放在宿主换更新地址之后：先选目录（prepare）、读状态文件，没查通
    // 换地址（fallBack、fallBackDownload）以后再查也走这里。electron-updater 设 channel 会顺手把它打开
    // （AppUpdater 的 channel setter），不能让换地址这一步带出一次降级。
    client.allowDowngrade = isWithdrawn(runtime.currentVersion)
    // 检查可能在发出 checking-for-update 前失败。复用同一个请求时仍要保留已收到的信号。
    if (!checkWatch) checkResponse = undefined
    const pending = client.checkForUpdates()
    // electron-updater 同时只查一次：上一次没收场时再调，交回来的就是那一次（开机检查超时以后
    // 点「重试」就是这样）。后来的检查等同一个结果，不另起一个看门狗。
    if (checkWatch?.pending === pending) return checkWatch.outcome
    const response = checkResponse
    const settled = pending.then(
      (value) => ({ failed: false as const, value }),
      (error: unknown) => ({ failed: true as const, error }),
    )
    let lastActivityAt = Date.now()
    let lastTickAt = lastActivityAt
    let reportStall: () => void = () => undefined
    const stalled = new Promise<'stalled'>((resolve) => { reportStall = () => resolve('stalled') })
    const timer = setInterval(() => {
      const at = Date.now()
      // 机器睡着时什么也进不来，时钟往前、往回跳的那一截也不是在等：都从这一刻重新算。
      if (at < lastTickAt || at - lastTickAt > 2 * updateDownloadWatchMs) lastActivityAt = at
      lastTickAt = at
      try {
        const received = runtime.downloadReceivedAt?.()
        // 时钟往回跳以前记下的时间比现在还晚，不能把刚重新算的这一刻又推到后面去。
        if (typeof received === 'number' && received <= at && received > lastActivityAt) lastActivityAt = received
      } catch {
        // 读不到就只看时间。
      }
      if (at - lastActivityAt < updateCheckStallMs) return
      clearInterval(timer)
      reportStall()
    }, updateDownloadWatchMs)
    timer.unref?.()
    const outcome = (async () => {
      try {
        const first = await Promise.race([settled, stalled])
        if (first !== 'stalled') {
          if (first.failed) throw first.error
          return first.value
        }
        const aborted = new UpdateCheckAborted()
        try { runtime.abortDownloadRequests?.(aborted) } catch { /* the wait below still bounds this check */ }
        let giveUp: NodeJS.Timeout | null = null
        const late = await Promise.race([
          settled,
          new Promise<'unsettled'>((resolve) => {
            giveUp = setTimeout(() => resolve('unsettled'), updateDownloadCancelWaitMs)
            giveUp.unref?.()
          }),
        ])
        if (giveUp) clearTimeout(giveUp)
        if (late === 'unsettled') throw aborted
        // 掐断前后它自己查完了：就当没挂住过。
        if (!late.failed) return late.value
        throw late.error
      } finally {
        clearInterval(timer)
      }
    })()
    const watch = {
      pending, outcome,
      stop() {
        clearInterval(timer)
        response?.stop()
      },
    }
    checkWatch = watch
    const forget = () => {
      response?.stop()
      if (checkWatch === watch) checkWatch = null
    }
    outcome.then(forget, forget)
    return outcome
  }

  // 查一次；代理连不上时换直连、直连那份更新地址没走通时换回默认地址，各当场再查一次（retrying 在再查之前调）。
  // 都没查成时抛最后那次的错。
  async function checkWithFallback(retrying: () => void, stillCurrent = () => !disposed): Promise<unknown> {
    // This is a trust boundary, not a network choice. Never swallow failure
    // like feedRoute.prepare(), or ask the updater to use its default feed.
    if (prepareMacUpdateChannel && !macUpdateChannel) {
      // On a slow disk startup may release the UI before codesign finishes.
      // A manual retry must wait for the same selection, not race to replace it.
      macChannelInspection ??= Promise.resolve().then(prepareMacUpdateChannel).catch(() => null)
      const inspection = macChannelInspection
      const channel = await inspection
      if (macChannelInspection === inspection) macChannelInspection = null
      if (!stillCurrent()) return
      macUpdateChannel = channel
      if (!macUpdateChannel) throw Object.assign(new Error('无法确认本机星芒的签名，已停止更新。请稍后重试。'), {
        code: 'UPDATE_MAC_CHANNEL_UNKNOWN',
      })
    }
    try {
      return await checkWatched()
    } catch (error) {
      if (!stillCurrent()) return
      if (retryWithoutProxy && isProxyConnectionFailure(error)) {
        let result: unknown
        await retryOffProxy(async () => {
          if (!stillCurrent()) return
          retrying()
          result = await checkWatched()
        })
        return result
      }
      if (!feedFallBack(error)) throw error
      retrying()
      return await checkWatched()
    }
  }

  // 挂住和连接超时对客户是一回事：那头没动静了。沿用更新那张表里「超时」那句，界面不多一句新话；
  // code 另记，日志里分得清是看门狗停的。挂住的那次被掐断时只让最新那一次检查说话：之后又开始了
  // 一次的，那一次接回了同一个请求就和它一起报，还没发出请求就会重新发，这里再报只会让「检查更新
  // 失败」在它查的时候闪一下。开机那次已经说过「网络较慢…在后台继续检查」、之后没人再点过检查的，
  // 那句留着：掐掉挂住的那次只是为了让之后的「重试」和三小时那次能重新发请求。
  const reportCheckFailure = (error: unknown, failedCheck: number, manual: boolean) => {
    const stalledCheck = error instanceof UpdateCheckAborted
    if (stalledCheck && (failedCheck !== latestCheck || snapshot.error?.code === 'STARTUP_UPDATE_TIMEOUT')) return
    lastOfferedInfo = null
    const failure = stalledCheck
      ? { code: 'UPDATE_CHECK_STALLED', message: updateNetworkFailureMessages.timeout }
      : safeError(error, platform, checkResponse ?? {})
    emit({
      phase: 'error',
      error: manual ? failure : { ...failure, automatic: true },
      failedStep: 'check',
      progress: null,
    })
    scheduleDownloadRetry(error, 'check')
  }

  const check = async (options: UpdateCheckOptions = {}): Promise<UpdateSnapshot> => {
    requireEnabled()
    // 退回后的自动检查会藏起同一版，不能拿那次的结果答复刚好点了「检查更新」的客户。
    if (options.manual && pausedAfterRollback() && snapshot.phase === 'checking' && inFlightCheck && !inFlightCheck.manual) {
      await inFlightCheck.promise
      if (disposed) return cloneSnapshot(snapshot)
    }
    if (!options.manual && keepManualUpdate()) return cloneSnapshot(snapshot)
    if (rollbackHold && downloadInFlight && snapshot.phase !== 'downloaded') return cloneSnapshot(snapshot)
    // 手动检查也能找替代包，沿用定时复查对安装交接和 Mac 已接手包的保护。
    // Linux system-installer 在旧候选下 requiredVersion 为 null，也须沿用 downloadedBelowMinimum 进入复查，避免丢掉检查入口。
    if (snapshot.phase === 'downloaded' && downloadedBelowMinimum()) {
      return refreshDownloaded()
    }
    if (
      snapshot.phase === 'checking'
      || snapshot.phase === 'downloading'
      // A downloaded package with an install error must stay checkable, or a
      // failed install would lock out update checks for the whole session.
      || (snapshot.phase === 'downloaded' && !snapshot.error)
    ) return cloneSnapshot(snapshot)
    if (options.manual) manualUpdateRequested = true
    const thisCheck = ++latestCheck
    const beforeCheck = snapshot
    const stillCurrent = () => !disposed && thisCheck === latestCheck && (options.manual === true || !keepManualUpdate())
    // 临时提高的最低版本已解除，补查不再需要。只还原检查时收起的显示，
    // 刚读到的服务状态（尤其是撤回名单）必须生效。新操作接手过的快照不动。
    const interruptedCheck = () => {
      if (!disposed && thisCheck === latestCheck && currentPhase() === 'checking') {
        if (shouldWithdrawOffer(snapshot.availableVersion)) withdrawOffer()
        else {
          const { phase, error, progress, failedStep, diskShortfall } = beforeCheck
          emit({ phase, error, progress, failedStep, diskShortfall })
        }
      }
      return cloneSnapshot(snapshot)
    }
    const runCheck = (async (): Promise<UpdateSnapshot> => {
      try {
        emit({ phase: 'checking', error: null, progress: null })
        // 先定这次走哪个更新地址，下面读的状态文件也在同一个目录里。换不了就照旧用上次那个地址，
        // 不能让选线路这一步变成查不了更新的原因。
        try { await runtime.feedRoute?.prepare() } catch { /* keep the current feed */ }
        await syncServiceStatus()
        // 开机检查超时后客户可以手动重查。旧检查读完状态时不能再以自动模式查一次，把手动找到的版本藏掉。
        if (!stillCurrent()) return interruptedCheck()
        const checkedWithMinimum = effectiveMinimum()
        // 降级开关在真去查的那一刻按撤回名单重设（checkWatched）。
        checkMode = options.manual === true ? 'manual' : 'automatic'
        let result: unknown
        try {
          result = await checkWithFallback(() => emit({ phase: 'checking', error: null, progress: null }), stillCurrent)
        } catch (error) {
          if (stillCurrent()) reportCheckFailure(error, thisCheck, options.manual === true)
        } finally {
          if (thisCheck === latestCheck) checkMode = null
        }
        if (!stillCurrent()) return interruptedCheck()
        // electron-updater resolves null without emitting a single event when it
        // considers this install unable to update itself (on Linux: an AppImage
        // started without $APPIMAGE, a snap, an unpacked or tar.gz build). Every
        // later check() returns early while the phase is 'checking', so without this
        // the updater would sit in '正在检查' for the rest of the session. A packaged
        // Windows or macOS build is always active, so this never fires there.
        if (result === null && currentPhase() === 'checking' && !disposed) {
          lastOfferedInfo = null
          emit({
            phase: 'error',
            error: {
              code: 'UPDATE_INACTIVE',
              message: `本机的星芒无法自动更新。${uiPageNames().updateUnavailable}。`,
            },
            failedStep: 'check',
            progress: null,
          })
        }
        if (disposed) return cloneSnapshot(snapshot)
        const currentMinimum = effectiveMinimum()
        const staleBelowNewMinimum = isMinimumRaised(currentMinimum, checkedWithMinimum) && (
          currentPhase() === 'idle'
          || currentPhase() === 'not-available'
          || ((currentPhase() === 'available' || currentPhase() === 'cancelled') && candidateBelowMinimum(snapshot, currentMinimum))
        )
        if (staleBelowNewMinimum && takeMinimumFollowUp(currentMinimum)) {
          if (inFlightCheck?.checkId === thisCheck) inFlightCheck = null
          return scheduledCheckInternal(false)
        }
        return cloneSnapshot(snapshot)
      } finally {
        if (inFlightCheck?.checkId === thisCheck) inFlightCheck = null
      }
    })()
    inFlightCheck = { checkId: thisCheck, manual: options.manual === true, promise: runCheck }
    return runCheck
  }

  // 量不出来就是 null，当够：量盘只为省掉注定失败的下载，不能自己变成更新下不来的原因。
  const readFreeDiskBytes = async (): Promise<number | null> => {
    if (!runtime.readFreeDiskBytes) return null
    try {
      return await runtime.readFreeDiskBytes()
    } catch {
      return null
    }
  }

  // 下载前先量一下盘。
  const measureShortfall = async (): Promise<UpdateDiskShortfall | null> => (
    resolveUpdateDiskShortfall(await readFreeDiskBytes(), requiredUpdateDiskBytes(offeredPackageBytes))
  )

  // 下载停住时快照里一直是停住前那个速度。还在报进度时不动它（免得多发快照）；停了一拍
  // 以上，按「这段时间没进账」重算：10 秒没进账速度就是 0，界面只留「已下载多少」。
  const refreshIdleDownloadRate = (at: number) => {
    const progress = snapshot.progress
    const last = progressSamples.at(-1)
    if (!progress || !last || at - last.at < updateDownloadWatchMs) return
    const averageBytesPerSecond = resolveDownloadRateAt(progressSamples, at)
    const secondsRemaining = resolveDownloadSecondsRemaining(averageBytesPerSecond, progress.transferred, progress.total)
    if (
      averageBytesPerSecond === (progress.averageBytesPerSecond ?? null)
      && secondsRemaining === (progress.secondsRemaining ?? null)
    ) return
    emit({ progress: { ...progress, averageBytesPerSecond, secondsRemaining } })
  }

  const noteDownloadStall = (stall: UpdateDownloadStalled, retrying: boolean, switchingFeed = false) => {
    try {
      runtime.downloadStalled?.({
        retrying,
        unsettled: stall.unsettled,
        fullPackage: stall.fullPackage,
        transferEnded: stall.transferEnded,
        transferred: snapshot.progress?.transferred ?? 0,
        total: snapshot.progress?.total ?? 0,
        ...(switchingFeed ? { switchingFeed: true as const } : {}),
      })
    } catch {
      // 记日志失败不影响接下来重下或报错。
    }
  }

  // 宿主数的字节读不到就当数不了，不能让一次记日志挡住下载。
  const readReceivedBytes = (): number | null => {
    try {
      const bytes = runtime.downloadReceivedBytes?.()
      return typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0 ? bytes : null
    } catch {
      return null
    }
  }

  const noteDownloadMeasured = (startedAt: number, receivedAtStart: number | null, retried: boolean) => {
    if (!runtime.downloadMeasured) return
    const receivedAtEnd = receivedAtStart === null ? null : readReceivedBytes()
    try {
      runtime.downloadMeasured({
        version: snapshot.availableVersion,
        packageBytes: downloadedPackageBytes,
        receivedBytes: receivedAtStart === null || receivedAtEnd === null ? null : Math.max(0, receivedAtEnd - receivedAtStart),
        retried,
        elapsedMs: Math.max(0, Date.now() - startedAt),
      })
    } catch {
      // 记日志失败不影响下好的这个版本。
    }
  }

  // 停住和连接超时对客户是一回事：那头没动静了。沿用更新那张表里「超时」那句，界面不多
  // 一句新话；code 另记，日志里分得清是看门狗停的。换地址以后那次重查挂住了也是这句（D84）。
  const downloadFailure = (error: unknown) => error instanceof UpdateDownloadStalled
    ? { code: 'UPDATE_DOWNLOAD_STALLED', message: updateNetworkFailureMessages.timeout }
    : error instanceof UpdateCheckAborted
      ? { code: 'UPDATE_CHECK_STALLED', message: updateNetworkFailureMessages.timeout }
      : safeError(error, platform)

  // 下载一次，期间盯着有没有新数据进来：electron-updater 的进度和宿主看到的字节
  // （downloadReceivedAt）都算。还在传时 stallMs、进度到过 100% 以后
  // updateDownloadSettleMs 没动静，就算停住：取消令牌、让宿主掐断还开着的请求，以
  // UpdateDownloadStalled 收场；electron-updater 自己报的错原样抛出。掐断以后
  // updateDownloadCancelWaitMs 没收尾、期间也没再来数据，就不再等它；又来了数据就接着等，它真
  // 下完了就当没停过。fullPackage 让这一次不走增量下载。
  async function downloadWatched(fullPackage: boolean, stallMs = updateDownloadStallMs): Promise<void> {
    const cancellation = runtime.createDownloadCancellation?.()
    let lastActivityAt = Date.now()
    let lastTickAt = lastActivityAt
    let transferEnded = false
    // 已经取消、掐断过，在等 electron-updater 收尾。
    let cancelling = false
    let reportStall: () => void = () => undefined
    let reportUnsettled: () => void = () => undefined
    const stalled = new Promise<'stalled'>((resolve) => { reportStall = () => resolve('stalled') })
    const unsettled = new Promise<'unsettled'>((resolve) => { reportUnsettled = () => resolve('unsettled') })
    const noteActivity = (at: number) => {
      if (at > lastActivityAt) lastActivityAt = at
    }
    const abortStalled = () => {
      // 令牌让下整个安装包的那条路当场收场；增量下载不认令牌，靠宿主掐断它开着的请求。
      try { cancellation?.cancel() } catch { /* the wait that follows still bounds this attempt */ }
      try { runtime.abortDownloadRequests?.(new UpdateDownloadAborted()) } catch { /* same */ }
    }
    const timer = setInterval(() => {
      const at = Date.now()
      // 机器睡着时什么也进不来，时钟往前、往回跳的那一截也不是在等：都从这一刻重新算。
      if (at < lastTickAt || at - lastTickAt > 2 * updateDownloadWatchMs) lastActivityAt = at
      lastTickAt = at
      try {
        const received = runtime.downloadReceivedAt?.()
        // 时钟往回跳以前记下的时间比现在还晚，不能把刚重新算的这一刻又推到后面去。
        if (typeof received === 'number' && received <= at) noteActivity(received)
      } catch {
        // 读不到就只看进度。
      }
      if (cancelling) {
        if (at - lastActivityAt < updateDownloadCancelWaitMs) return
        watch.stop()
        reportUnsettled()
        return
      }
      if (snapshot.phase !== 'downloading') return
      if (at - lastActivityAt < (transferEnded ? updateDownloadSettleMs : stallMs)) {
        refreshIdleDownloadRate(at)
        return
      }
      cancelling = true
      lastActivityAt = at
      reportStall()
    }, updateDownloadWatchMs)
    timer.unref?.()
    const watch = {
      observe(percent: number) {
        transferEnded = percent >= 100
        noteActivity(Date.now())
      },
      stop() {
        clearInterval(timer)
        if (downloadWatch === watch) downloadWatch = null
      },
    }
    downloadWatch = watch
    const stalledDownload = (unsettledDownload: boolean) => (
      new UpdateDownloadStalled(unsettledDownload, { fullPackage, transferEnded })
    )
    const differential = client.disableDifferentialDownload
    try {
      if (fullPackage) client.disableDifferentialDownload = true
      const pending = cancellation ? client.downloadUpdate(cancellation) : client.downloadUpdate()
      // electron-updater 同时只下一次：上一次还没收尾时，downloadUpdate() 交回来的就是那一次。
      const inherited = abandonedDownloads.has(pending)
      const settled = pending.then(
        () => ({ failed: false as const, error: null }),
        (error: unknown) => ({ failed: true as const, error }),
      )
      const outcome = await Promise.race([settled, stalled])
      if (outcome !== 'stalled') {
        if (!outcome.failed) return
        // 接手的是放弃过的那次，它以当初看门狗的取消收场：对客户来说还是停住了，不过它这就收了
        // 尾，再下就是新的一次。它自己出的错（比如下完了签名对不上）照实报。
        if (inherited && isDownloadCancellation(outcome.error)) throw stalledDownload(false)
        throw outcome.error
      }
      // 先记成放弃的，再取消：取消引来的「已取消」回声得认得出来。
      if (!abandonedDownloads.has(pending)) {
        abandonedDownloads.add(pending)
        const settle = () => { abandonedDownloads.delete(pending) }
        pending.then(settle, settle)
      }
      abortStalled()
      const late = await Promise.race([settled, unsettled])
      if (late === 'unsettled') throw stalledDownload(true)
      // 掐断前后它自己下完了：就当没停过。
      if (!late.failed) return
      if (isDownloadCancellation(late.error)) throw stalledDownload(false)
      throw late.error
    } finally {
      watch.stop()
      if (fullPackage) client.disableDifferentialDownload = differential
    }
  }

  // 安装包这次没下成，问宿主要不要换回默认更新地址再下（D84）。electron-updater 那次一直没收尾的不问：
  // 换了地址再下也只会接回同一次。
  function feedFallBackForDownload(error: unknown): boolean {
    if (disposed || (error instanceof UpdateDownloadStalled && error.unsettled)) return false
    try {
      return runtime.feedRoute?.fallBackDownload?.(error, error instanceof UpdateDownloadStalled) === true
    } catch {
      return false
    }
  }

  // 重试前切换代理或重读目录，都可能等到最低版本或待下载版本变化。
  async function retryDownload(fullPackage: boolean): Promise<boolean> {
    if (candidateBelowMinimum()) {
      emit({ phase: 'available', progress: null, error: null })
      return false
    }
    await downloadWatched(fullPackage, updateDownloadRetryStallMs)
    return true
  }

  // 宿主已经换回默认更新地址：在那份上重查一次再下（D84）。electron-updater 下载用的是检查时那份地址
  // （AppUpdater 把它和清单一起记在 updateInfoAndProvider 里），光换地址不重查，再下还是去直连那份。
  // 这是最后一次自动重下，和换直连那次一样按 updateDownloadRetryStallMs 多等一会儿才算停住。
  // 返回 true＝下好了；false＝重查以后这一版不再可下（那份上没有新版本了），照重查的结果摆着。
  async function downloadOnFallbackFeed(fullPackage: boolean, keepVersion: boolean, stopIfHeld: () => boolean): Promise<boolean> {
    progressSamples = []
    emit({ phase: 'downloading', error: null, progress: null })
    feedRecheck = { version: snapshot.availableVersion, keepVersion }
    lastOfferedInfo = null
    try {
      await checkWatched()
    } finally {
      feedRecheck = null
    }
    if (disposed || currentPhase() !== 'downloading' || stopIfHeld()) return false
    if (!lastOfferedInfo) throw new Error('备用线路未能查到更新信息，请重试。')
    return retryDownload(fullPackage)
  }

  const download = async (mode: 'manual' | 'automatic', options: UpdateDownloadOptions = {}): Promise<UpdateSnapshot> => {
    requireEnabled()
    const matchingDownload = downloadInFlight
    if (
      matchingDownload
      && matchingDownload.version === snapshot.availableVersion
      && (options.ignoreDiskSpace !== true || matchingDownload.ignoreDiskSpace)
    ) {
      return matchingDownload.promise
    }
    if (snapshot.phase === 'downloading') return cloneSnapshot(snapshot)
    if (snapshot.phase !== 'available') throw new Error('当前没有可下载的新版本')
    if (isOutdatedUpdate(snapshot)) return cloneSnapshot(snapshot)
    if (mode === 'manual') manualUpdateRequested = true
    const keepVersion = mode === 'manual' && rollbackHold
    const targetVersion = snapshot.availableVersion
    // 量盘、换代理或换更新地址期间，最低版本要求或本机撤回可能已解除。
    // error 事件会清空原提议，换地址又可能查到新提议。每次真正下载前按这次要下的版本重新判断。
    const initialOffer = lastOfferedInfo
    const stopIfHeld = () => {
      if (disposed) return true
      if (keepVersion) {
        if (snapshot.availableVersion !== targetVersion) return true
        if (!shouldWithdrawOffer(targetVersion)) return false
        withdrawOffer()
        return true
      }
      if (mode !== 'automatic' || !pausedAfterRollback()) return false
      const offer = lastOfferedInfo ?? initialOffer
      if (!offer || shouldWithdrawOffer(offer.version)) {
        withdrawOffer()
      } else if (!hideRollbackOffer(offer) && snapshot.phase !== 'available') {
        lastOfferedInfo = offer
        applyInfo('available', offer)
      }
      return true
    }
    const ignoreDiskSpace = options.ignoreDiskSpace === true
    let inFlightEntry: { version: string | null; ignoreDiskSpace: boolean; promise: Promise<UpdateSnapshot> } | null = null
    const runAttempt = async (): Promise<UpdateSnapshot> => {
      if (!ignoreDiskSpace) {
        const shortfall = await measureShortfall()
        if (disposed) return cloneSnapshot(snapshot)
        // 量盘是异步的，这段时间里阶段可能已经变了（另一处已经开始下、版本被撤回）。
        if (snapshot.phase !== 'available' || snapshot.availableVersion !== targetVersion) return cloneSnapshot(snapshot)
        if (isOutdatedUpdate(snapshot)) {
          // 退回后查目录会换掉手选的下载地址，check() 在量盘期间不能查。旧包已不达标，
          // 由持有这次量盘的请求先放开地址，再补查一次，把新结果一并交回给等下载的界面。
          if (rollbackHold && downloadInFlight === inFlightEntry && takeMinimumFollowUp(effectiveMinimum())) {
            downloadInFlight = null
            return scheduledCheckInternal(false)
          }
          return cloneSnapshot(snapshot)
        }
        if (stopIfHeld()) return cloneSnapshot(snapshot)
        if (shortfall) {
          emit({ diskShortfall: shortfall, progress: null, error: null })
          try {
            runtime.diskShortfallSkipped?.(shortfall, snapshot.availableVersion)
          } catch {
            // 记日志失败不影响给用户的那句话。
          }
          return cloneSnapshot(snapshot)
        }
      }
      progressSamples = []
      verifiedPackage = null
      downloadedPackageBytes = null
      // 紧急更新可能在手动检查后接手。只有这次真正发起下载的选择才能留给安装阶段。
      manualUpdateRequested = mode === 'manual'
      const pending = pendingWindowsPackage
      pendingWindowsPackage = null
      const offer = lastOfferedInfo
      if (pending && offer && pending.version === offer.version && !shouldWithdrawOffer(offer.version)) {
        const entry = manifestPackageEntry(offer, pending.path)
        if (entry?.url === pending.url && manifestPackageDigest(offer, entry) === pending.sha512) {
          // 新清单可能换了签名。不能沿用上次的核对结果，也不能把重试当作同意安装。
          const download = ++latestDownload
          emit({ phase: 'downloading', progress: null, error: null })
          await verifyDownloadedUpdate({ ...offer, downloadedFile: pending.path }, download)
          return cloneSnapshot(snapshot)
        }
      }
      const startedAt = Date.now()
      const receivedAtStart = readReceivedBytes()
      emit({ phase: 'downloading', progress: null, error: null })
      try {
        await downloadWatched(false)
        noteDownloadMeasured(startedAt, receivedAtStart, false)
      } catch (error) {
        const stall = error instanceof UpdateDownloadStalled ? error : null
        // 换直连再下只有一次（走直连那份更新地址的，下面还会换地址再下一次），再不行就照实报下载失败，
        // 重下的按钮界面上都有。停住的那次多半是这条路不通了（代理软件不转发、换了网络旧连接没断干净），
        // 和代理连不上一样换直连，而且重下整个安装包：只有一个请求，取消令牌就停得下来，不靠宿主掐请求。
        // 这一次按 updateDownloadRetryStallMs 多等一会儿才算停住。
        // electron-updater 那次一直没收尾时不重下：再下只会接回同一次，白等一轮。
        const retry = stall
          ? !stall.unsettled
          : retryWithoutProxy !== undefined && isProxyConnectionFailure(error)
        if (stall) noteDownloadStall(stall, retry)
        let failure: unknown = error
        if (retry) {
          try {
            let downloaded = false
            await retryOffProxy(async () => {
              if (stopIfHeld()) return
              progressSamples = []
              emit({ phase: 'downloading', error: null, progress: null })
              downloaded = await retryDownload(stall !== null)
            })
            if (downloaded) noteDownloadMeasured(startedAt, receivedAtStart, true)
            return cloneSnapshot(snapshot)
          } catch (retryError) {
            failure = retryError
          }
        }
        // 「自动」线路走的是直连那份更新地址、安装包在那里下不动（D84）：上面那次重下管的是代理那条路，这一次
        // 换的是更新地址，宿主换回包里那份就在那里再查一次、再下一次。代理已经确定连不上的，这一次照样绕开它，
        // 不然换了地址还是撞同一个代理。手动选了线路2、换了也白换的失败，宿主不换，照旧报下载失败。
        const switchingFeed = feedFallBackForDownload(failure)
        if (retry && failure instanceof UpdateDownloadStalled) noteDownloadStall(failure, switchingFeed, switchingFeed)
        if (switchingFeed) {
          const fullPackage = failure instanceof UpdateDownloadStalled
          const proxyFailed = retry && !stall
          let downloaded = false
          const run = async () => { downloaded = await downloadOnFallbackFeed(fullPackage, keepVersion, stopIfHeld) }
          try {
            if (proxyFailed) await retryOffProxy(run)
            else await run()
            if (downloaded) noteDownloadMeasured(startedAt, receivedAtStart, true)
            return cloneSnapshot(snapshot)
          } catch (fallbackError) {
            if (fallbackError instanceof UpdateDownloadStalled) noteDownloadStall(fallbackError, false)
            failure = fallbackError
          }
        }
        lastOfferedInfo = null
        emit({ phase: 'error', error: downloadFailure(failure), failedStep: 'download', progress: null })
        scheduleDownloadRetry(failure, 'download')
      }
      return cloneSnapshot(snapshot)
    }
    const runTracked = (async (): Promise<UpdateSnapshot> => {
      try {
        return await runAttempt()
      } finally {
        if (downloadInFlight === inFlightEntry) downloadInFlight = null
      }
    })()
    inFlightEntry = { version: targetVersion, ignoreDiskSpace, promise: runTracked }
    downloadInFlight = inFlightEntry
    const followUpBefore = minimumFollowUpPromise
    const result = await runTracked
    const followUp = minimumFollowUpPromise
    if (followUp && followUp !== followUpBefore) {
      await followUp
      return cloneSnapshot(snapshot)
    }
    return result
  }

  // 手里已经下好一版时的检查：拿它跟更新目录对一对。以前这时干脆不查，一直开着不退出的电脑就拿着最早下好的
  // 那一版，之后发的版本都不知道，退出时、强制更新门里装上的还是它，得再升一轮（0.2.19 排查第 2 条）。
  // 目录上有比它新的、这会儿又能换（mayReplaceDownloaded）才换成「有新版本」，由调用方接着下。撤回名单、
  // 分批放量照旧在 isUserWithinRollout 里拦，被拦下的版本对这里同样是「没有」。一样新、没查成都原样留着
  // 手里那份，「重启并安装」和退出时装照旧；没查成的错误抛给调用方记日志，下一次定时检查再来。
  const refreshDownloaded = async (): Promise<UpdateSnapshot> => {
    requireEnabled()
    if (inFlightRefresh) return inFlightRefresh
    if (!mayReplaceDownloaded()) return cloneSnapshot(snapshot)
    let runRefresh!: Promise<UpdateSnapshot>
    runRefresh = (async (): Promise<UpdateSnapshot> => {
      refreshingDownloaded = true
      let withdrawn = false
      let checkedWithMinimum: string | null = effectiveMinimum()
      try {
        // 只复用这一次复查。期间不显示旧包的安装按钮，查完仍没有达标版本就收起提示。
        if (downloadedBelowMinimum()) emit({})
        try { await runtime.feedRoute?.prepare() } catch { /* keep the current feed */ }
        await syncServiceStatus()
        if (disposed) return cloneSnapshot(snapshot)
        checkedWithMinimum = effectiveMinimum()
        // 状态文件刚说手里这一版撤回了，withdrawOffer 已经把它收回：下面照平常那样查一次，换下替它的那一版。
        if (currentPhase() !== 'downloaded') withdrawn = true
        else if (mayReplaceDownloaded()) {
          // 查到更新的版本时要当场决定换不换（见 supersedeShortfall），事件处理里等不了量盘，先量好。
          refreshFreeDiskBytes = await readFreeDiskBytes()
          if (disposed) return cloneSnapshot(snapshot)
          if (currentPhase() !== 'downloaded') withdrawn = true
          else if (mayReplaceDownloaded()) {
            await checkWithFallback(() => undefined)
          }
        }
      } finally {
        refreshingDownloaded = false
        refreshFreeDiskBytes = null
        if (inFlightRefresh === runRefresh) inFlightRefresh = null
        if (!disposed && snapshot.checkingMinimumVersion) emit({})
      }
      if (withdrawn) return check()
      const currentMinimum = effectiveMinimum()
      if (
        !disposed
        && isMinimumRaised(currentMinimum, checkedWithMinimum)
        && (currentPhase() === 'downloaded' || currentPhase() === 'available')
        && candidateBelowMinimum(snapshot, currentMinimum)
        && takeMinimumFollowUp(currentMinimum)
      ) {
        return scheduledCheckInternal(false)
      }
      return cloneSnapshot(snapshot)
    })()
    inFlightRefresh = runRefresh
    return runRefresh
  }

  async function autoDownloadCandidate(allowFollowUp: boolean, developmentDeferred = false): Promise<UpdateSnapshot> {
    if (currentPhase() !== 'available' || snapshot.needsDownloadConfirmation || !autoDownload()) return cloneSnapshot(snapshot)
    if (isOutdatedUpdate(snapshot)) {
      // check() 还在保护这次下载的地址，量盘结束时再用掉补查次数。
      if (rollbackHold && downloadInFlight) return cloneSnapshot(snapshot)
      if (allowFollowUp && takeMinimumFollowUp(effectiveMinimum())) {
        return scheduledCheckInternal(false)
      }
      return cloneSnapshot(snapshot)
    }
    const pending = download('automatic')
    if (developmentDeferred) {
      void pending.catch((error: unknown) => runtime.reportBackgroundError?.(error))
      return cloneSnapshot(snapshot)
    }
    return pending
  }

  // 定时检查：手里已经下好一版时只对比（refreshDownloaded），没有时照常查；若正在手动/定时检查或复查则等待其落地后再裁决。
  // 找到新版本、自动更新开着且满足当前最低版本要求时才下；撞上在途手动检查时仍保留定时检查自己的放量判断。
  async function scheduledCheckInternal(allowFollowUp = true): Promise<UpdateSnapshot> {
    requireEnabled()
    if (keepManualUpdate()) {
      await syncServiceStatus()
      if (disposed || keepManualUpdate() || downloadInFlight) return cloneSnapshot(snapshot)
    }
    let checked: UpdateSnapshot
    if (inFlightRefresh) {
      checked = await inFlightRefresh
    } else if (snapshot.phase === 'checking' && inFlightCheck) {
      const running = inFlightCheck
      checked = await running.promise
      if (
        running.manual
        && checked.phase === 'available'
        && currentPhase() === 'available'
        && lastOfferedInfo
        && !(await isOfferWithinRollout(lastOfferedInfo, Boolean(minimumRequired)))
      ) {
        return cloneSnapshot(snapshot)
      }
    } else {
      checked = currentPhase() === 'downloaded' ? await refreshDownloaded() : await check()
    }
    if (checked.phase !== 'available' || currentPhase() !== 'available') return cloneSnapshot(snapshot)
    return autoDownloadCandidate(allowFollowUp)
  }

  function scheduleMinimumFollowUp(): void {
    if (disposed || minimumFollowUpPromise) return
    let pending!: Promise<void>
    pending = Promise.resolve()
      .then(async () => {
        if (disposed) return
        await scheduledCheckInternal(false)
      })
      .catch((error: unknown) => {
        runtime.reportBackgroundError?.(error)
      })
      .finally(() => {
        if (minimumFollowUpPromise === pending) minimumFollowUpPromise = null
      })
    minimumFollowUpPromise = pending
  }

  const scheduledCheck = async (): Promise<UpdateSnapshot> => scheduledCheckInternal(true)

  return {
    getState: () => cloneSnapshot(snapshot),
    startup() {
      if (!enabled) return Promise.resolve(cloneSnapshot(snapshot))
      if (startupPromise) return startupPromise
      startupPromise = (async () => {
        let timeout: NodeJS.Timeout | null = null
        const checkPromise = check()
        const checked = await Promise.race([
          checkPromise.then((value) => ({ timedOut: false as const, value })),
          new Promise<{ timedOut: true; value: null }>((resolve) => {
            timeout = setTimeout(() => resolve({ timedOut: true, value: null }), startupCheckTimeoutMs)
            timeout.unref?.()
          }),
        ])
        if (timeout) clearTimeout(timeout)
        if (checked.timedOut) {
          if (keepManualUpdate()) return cloneSnapshot(snapshot)
          // The updater emits its result event before checkForUpdates() has to
          // settle. If that event already moved the state forward, preserve it
          // instead of replacing a real result with a synthetic timeout.
          if (snapshot.phase !== 'checking') {
            const eventSnapshot = cloneSnapshot(snapshot)
            if (eventSnapshot.phase === 'available' && autoDownload()) {
              return autoDownloadCandidate(true, development)
            }
            return eventSnapshot
          }
          // The timeout only releases the startup UI. Keep the updater request
          // alive so a slow network can still download the discovered release.
          // 下不下按查完那一刻的设置定（D23）：超时到查完之间客户关掉了自动更新，这次就不下，停在「有新版本」
          // 等客户自己点；反过来这段时间里刚打开的，autoUpdateChanged 那时还没有可下的版本，这里接着下。
          void checkPromise.then((lateSnapshot) => {
            if (lateSnapshot.phase === 'available' && autoDownload()) {
              return autoDownloadCandidate(true, true)
            }
            return undefined
          }).catch((error: unknown) => runtime.reportBackgroundError?.(error))
          emit({
            phase: 'error',
            checkedAt: now().toISOString(),
            progress: null,
            error: {
              code: 'STARTUP_UPDATE_TIMEOUT',
              message: '网络较慢，本次未能完成新版本检查。星芒将在后台继续检查，不影响当前使用。',
              automatic: true,
            },
            failedStep: 'check',
          })
          return cloneSnapshot(snapshot)
        }
        if (checked.value.phase !== 'available' || !autoDownload()) return checked.value
        return autoDownloadCandidate(true, development)
      })()
      return startupPromise
    },
    check,
    scheduledCheck,
    async autoUpdateChanged() {
      if (!enabled || snapshot.phase !== 'available' || !autoDownload()) return cloneSnapshot(snapshot)
      return autoDownloadCandidate(true)
    },
    autoUpdateEnabled: () => enabled && !development && autoDownload(),
    download: (options) => download('manual', options),
    install() {
      requireEnabled()
      if (development) throw new Error('开发环境禁止执行安装更新')
      if (snapshot.phase !== 'downloaded') throw new Error('更新尚未下载并校验完成')
      if (shouldWithdrawOffer(snapshot.availableVersion, true)) throw new Error('该版本已被撤回，请重新检查更新')
      if (downloadedBelowMinimum()) throw new Error(belowMinimumMessage)
      // A retry takes ownership of any cleanup still in flight. The previous
      // attempt's continuation must not launch or undo the new attempt.
      if (installRequest?.failure) abortInstallQuit()
      if (!installRequest && !requestInstall()) {
        throw new Error(snapshot.error?.message || '更新程序未能启动')
      }
      return { accepted: true }
    },
    setServiceStatus(status) {
      if (disposed) return
      applyServiceStatus(status)
    },
    restoreServiceSwitches(switches) {
      if (disposed || switchesUpdatedAt) return
      const patch = serviceSwitchesPatch(switches)
      if (Object.keys(patch).length) emit(patch)
    },
    setLaunchInstallNotice(notice) {
      if (disposed) return
      if (notice && (snapshot.phase !== 'downloaded' || notice.version !== snapshot.availableVersion)) return
      if (!notice && !snapshot.launchInstallNotice) return
      emit({ launchInstallNotice: notice ? { ...notice } : null })
    },
    setInstallNeedsAdminPassword(value) {
      if (disposed || value === (snapshot.installNeedsAdminPassword === true)) return
      emit({ installNeedsAdminPassword: value })
    },
    setIdleInstall(value) {
      if (disposed || value === (snapshot.idleInstall === true)) return
      emit({ idleInstall: value })
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    dispose() {
      disposed = true
      inFlightCheck = null
      inFlightRefresh = null
      downloadInFlight = null
      lastOfferedInfo = null
      pendingWindowsPackage = null
      minimumFollowUpPromise = null
      resetMinimumFollowUp()
      endInstallRequest()
      listeners.clear()
      clearInstallWatchdog()
      clearDownloadRetry()
      downloadWatch?.stop()
      checkWatch?.stop()
      for (const event of eventNames) client.off(event, eventHandlers[event])
    },
  }
}
