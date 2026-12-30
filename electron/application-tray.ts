import { Menu, Tray, nativeImage, type MenuItemConstructorOptions, type NativeImage } from 'electron'
import type { TrayAccelerationEntry } from './tray-acceleration'
import type { NewApiSubscriptionSelf } from './new-api-client'
import { isOutdatedUpdate, type UpdateSnapshot } from './updater'
import { resolveUsableSubscription, subscriptionSummaryText } from './subscription-summary'
import { uiPageNames } from './ui-page-names'

export interface ApplicationTraySnapshot {
  accountLabel?: string | null
  balanceUsd?: number | null
  /**
   * 上面那个余额是什么时候读到的（毫秒时间戳）。读到太久还没再读到时，余额后面写「（23 分钟前）」（F8-3）。
   * 缺省或 null：不写多久以前，跟原来一样。
   */
  balanceReadAt?: number | null
  /** 登录着。登录了却一个余额都没读到时写「暂未读到」，没登录才是「—」。缺省 = 跟原来一样写「—」。 */
  signedIn?: boolean
  /** 「剩余 USD 12.30 · 10月3日到期」；没有能用的订阅时缺省，菜单就不多这一行。 */
  subscriptionLabel?: string | null
  installedTools: readonly { id: string; label: string; enabled?: boolean }[]
  /** 缺省或 null：软件不知道有新版本，菜单里只有一项普通的「版本更新」。 */
  update?: TrayUpdateEntry | null
  /** 缺省表示这个构建没有接加速，菜单里就不出现这两行。 */
  acceleration?: TrayAccelerationEntry | null
  /** 星芒正挡着电脑自动睡眠时那一句（trayKeepAwakeLabel）；缺省或 null 时菜单和提示里都不出。 */
  keepAwakeLabel?: string | null
  /** 手机遥控有渠道开着（codex-remote-service.ts 的 hasEnabledChannel）。缺省 = 没开，菜单里就没有「关掉手机遥控」。 */
  remoteControlOn?: boolean
  /**
   * 手机遥控都关着，但文件夹选好了、有渠道凭据和配对过的人都在（codex-remote-service.ts 的 remoteChannelsReadyToEnable），
   * 菜单里多一项「打开手机遥控」（YF-8）。缺省 = 没齐。
   */
  remoteControlReady?: boolean
}

/** 托盘里点「打开手机遥控」一个都没打开时那条系统通知的标题；正文是打不开的原因原句（YF-8）。 */
export const trayRemoteControlOpenFailedTitle = '遥控开启失败'

export interface TrayKeepAwakeState {
  /** 终端里正在干活的工具名（Claude Code、Gemini CLI、Grok CLI）。 */
  tools: readonly string[]
  /** 手机遥控 Codex 有渠道开着、星芒正为它挡着睡眠（codex-remote-keep-awake.ts）。缺省 = 没开。 */
  remoteControl?: boolean
  installing: boolean
  downloadingUpdate: boolean
}

/**
 * 星芒挡着电脑自动睡眠时，客户原本一点都不知道（已知35）。托盘里说一句，挡完就收起；
 * 同一时间只说一件：终端里的工具在干活排最前，其次是手机遥控开着（一开就是几个钟头，
 * 别的那几件做完了才轮到它），再是装东西，最后是下载星芒新版本。终端里的 Codex 自己
 * 挡睡眠，不归星芒管，不在这里说。
 */
export function trayKeepAwakeLabel(state: TrayKeepAwakeState): string | null {
  if (state.tools.length === 1) return `${state.tools[0]} 正在运行，已暂停系统自动睡眠`
  if (state.tools.length > 1) return 'AI 工具正在运行，已暂停系统自动睡眠'
  if (state.remoteControl) return '遥控已开启，已暂停系统自动睡眠'
  if (state.installing) return '正在安装，已暂停系统自动睡眠'
  if (state.downloadingUpdate) return '正在下载星芒新版本，已暂停系统自动睡眠'
  return null
}

/**
 * 托盘上那一项更新跟着「软件知不知道有新版本」走，而不是只认 `available`：自动下载
 * 开着时 `available` 只停留几秒就进了 `downloading`，常驻托盘的人几乎看不到它。
 *
 * `rollback`：这一版比本机旧，是发布者撤回本机这一版后建议退回的那一版（updater.ts 的
 * rollback）。那一项不再说「新版本」，换成设置页「建议退回」的说法（D11）。缺省 = 平时的说法。
 */
export type TrayUpdateEntry =
  | { kind: 'outdated'; version: string | null; locked: boolean }
  | { kind: 'available'; version: string | null; waitingForDisk: boolean; rollback?: true }
  | { kind: 'downloading'; version: string | null; rollback?: true }
  /** systemInstaller：装这一步交给系统安装程序（Linux），软件只关掉、不会自己重开。 */
  | { kind: 'downloaded'; version: string | null; systemInstaller?: true; rollback?: true }
  | { kind: 'failed'; version: string | null; rollback?: true }

export function resolveTrayUpdateEntry(
  snapshot: Pick<UpdateSnapshot,
    'phase' | 'availableVersion' | 'error' | 'failedStep' | 'diskShortfall' | 'installMethod' | 'rollback'
    | 'requiredVersion' | 'downloadedBelowMinimum' | 'availableBelowMinimum' | 'installHandoffLocked'>,
): TrayUpdateEntry | null {
  const version = snapshot.availableVersion
  if (isOutdatedUpdate(snapshot)) {
    return { kind: 'outdated', version, locked: snapshot.phase === 'downloaded' && snapshot.installHandoffLocked === true }
  }
  const rollback: { rollback?: true } = snapshot.rollback === true ? { rollback: true } : {}
  switch (snapshot.phase) {
    case 'available':
      return { kind: 'available', version, waitingForDisk: Boolean(snapshot.diskShortfall), ...rollback }
    case 'downloading':
      return { kind: 'downloading', version, ...rollback }
    case 'downloaded':
      // 带错误的 downloaded 是安装器起过一次又失败了：updater 的安装闸已经关上，
      // 再点「重启安装」会什么都不发生，只能带他去更新页看原因。
      if (snapshot.error) return { kind: 'failed', version, ...rollback }
      return snapshot.installMethod === 'system-installer' ? { kind: 'downloaded', version, systemInstaller: true, ...rollback } : { kind: 'downloaded', version, ...rollback }
    case 'error':
      // 只有下载失败时 availableVersion 才确定还是那个要装的版本；检查失败时它可能是上一轮留下的。
      return snapshot.failedStep === 'download' && version ? { kind: 'failed', version, ...rollback } : null
    default:
      return null
  }
}

function updateItem(
  entry: TrayUpdateEntry | null | undefined,
  install: TrayAction | undefined,
  navigate: (target: TrayNavigationTarget) => void,
  run: (action: TrayAction) => void,
): MenuItemConstructorOptions {
  const openPage = () => navigate('updates')
  if (!entry) return { label: '版本更新', click: openPage }
  if (entry.kind === 'outdated') {
    return { label: entry.locked ? '版本更新：版本过低，点击查看' : '版本更新：版本过低，去检查更新', click: openPage }
  }
  const version = menuLabel(entry.version, '')
  const named = version ? `新版本 ${version} ` : '新版本'
  // 退回旧版时说「建议退回的 X 版」（D11）；读不到版本号说不出「X 版」，照旧用平时那几句。
  const rollback = entry.rollback && version ? version : null
  switch (entry.kind) {
    case 'available':
      return entry.waitingForDisk
        ? { label: rollback ? `版本更新：建议回退的 ${rollback} 版待磁盘空间充足后下载` : `版本更新：${named}待磁盘空间充足后下载`, click: openPage }
        : { label: rollback ? `版本更新：建议回退至 ${rollback} 版` : `版本更新：发现${named}`.trimEnd(), click: openPage }
    case 'downloading':
      return { label: rollback ? `版本更新：正在下载建议回退的 ${rollback} 版` : `版本更新：正在下载${named}`.trimEnd(), click: openPage }
    case 'downloaded':
      // 和更新页「确认重启安装」走同一条 install()，不另开安装路径；没接安装动作时退回更新页。
      if (!install) return { label: rollback ? `版本更新：建议回退的 ${rollback} 版已下载` : `版本更新：${named}已下载`, click: openPage }
      return {
        label: rollback
          ? `${entry.systemInstaller ? '' : '重启并'}回退至 ${rollback} 版`
          : entry.systemInstaller ? `安装${named}`.trimEnd() : uiPageNames().trayRestartToUpdate(version),
        click: () => run(install),
      }
    case 'failed':
      return { label: rollback ? `版本更新：回退至 ${rollback} 版失败，点击查看` : `版本更新：${named}更新失败，点击查看`, click: openPage }
  }
}

export type TrayNavigationTarget = 'topup' | 'updates' | 'settings'
type TrayAction = () => unknown | Promise<unknown>

/**
 * Windows 托盘图标（深查 TR-8、D94）。Windows 按「系统小图标」的边长向图标要一张图（125% 要
 * 20px、150% 要 24px），只给 PNG 时拿 32px 那张去缩，发虚；给多尺寸 ICO 它就挑正好那张。
 * 任务栏是深色时换浅色外圈那份，不然深蓝外圈融进任务栏，只剩一颗星。
 */
export interface WindowsTrayIcons {
  /** 标准版（深蓝外圈）：浅色任务栏，以及读不到深浅时用。 */
  standard: string
  /** 浅色外圈版：任务栏是深色时用。 */
  darkTaskbar: string
  /** 任务栏现在是不是深色；null 是读不到，图标不换。要异步读，不挡主线程。 */
  readDarkTaskbar(): Promise<boolean | null>
}

export interface ApplicationTrayOptions {
  iconPath: string
  icon2xPath?: string
  /** 只在 Windows 上用；缺省或 ICO 读不出来时，Windows 也用上面那两张 PNG。 */
  windowsIcons?: WindowsTrayIcons
  templateIconPath?: string
  templateIcon2xPath?: string
  platform?: NodeJS.Platform
  appName?: string
  getSnapshot(): ApplicationTraySnapshot
  onOpen: TrayAction
  onLaunchTool(id: string): unknown | Promise<unknown>
  onNavigate(target: TrayNavigationTarget): unknown | Promise<unknown>
  /** 菜单里那一项加速动作；缺省时那一项永远置灰。 */
  onAccelerationToggle?: TrayAction
  /** 新版本已下载好时托盘里那一项「重启并安装」；缺省时那一项改为打开更新页。 */
  onInstallUpdate?: TrayAction
  /** 界面里已经能打开的页面，没列的菜单里不出。缺省 = 都能打开。 */
  offeredPages?: readonly TrayNavigationTarget[]
  /** 要登录才能用的页面，没登录时那一项置灰。缺省 = 没登录也点得了（经典界面会带去登录）。 */
  accountPages?: readonly TrayNavigationTarget[]
  /** 界面接得住「打开某个工具」。缺省 = 接得住；false 时「已安装的工具」不出。 */
  offersToolLaunch?: boolean
  /** 「关掉手机遥控」：开着的渠道全关，手机上收到的跟在设置里点关一样；缺省时那一项不出。 */
  onRemoteControlOff?: TrayAction
  /** 「打开手机遥控」：把齐了的渠道都打开，跟在设置里点开过同样的检查；缺省时那一项不出。 */
  onRemoteControlOn?: TrayAction
  /** 用户刚打开托盘菜单：用来现读一次会过期的状态，不是定时轮询。 */
  onMenuOpen?: TrayAction
  uiSwitchLabel?: string
  onSwitchUi?: TrayAction
  onQuit: TrayAction
  onError(error: unknown): void
  onAvailabilityChange?(available: boolean): void
}

export interface ApplicationTrayHandle {
  isDestroyed(): boolean
  setToolTip(label: string): void
  setContextMenu(menu: Menu): void
  setImage(image: NativeImage): void
  /** Windows only in Electron; optional so test doubles can leave it out. */
  displayBalloon?(options: { title: string; content: string; iconType?: 'info'; noSound?: boolean; respectQuietTime?: boolean }): void
  on(event: 'click' | 'double-click' | 'right-click', listener: () => void): unknown
  removeAllListeners(): unknown
  destroy(): void
}

export interface ApplicationTrayRuntime {
  createImage(iconPath: string, icon2xPath: string | undefined, template: boolean): NativeImage
  createTray(image: NativeImage): ApplicationTrayHandle
  buildMenu(template: MenuItemConstructorOptions[]): Menu
}

const nativeRuntime: ApplicationTrayRuntime = {
  createImage(iconPath, icon2xPath, template) {
    const image = nativeImage.createFromPath(iconPath)
    if (icon2xPath) {
      const retina = nativeImage.createFromPath(icon2xPath)
      if (!retina.isEmpty()) image.addRepresentation({ scaleFactor: 2, buffer: retina.toPNG() })
    }
    if (template) image.setTemplateImage(true)
    return image
  },
  createTray: (image) => new Tray(image),
  buildMenu: (template) => Menu.buildFromTemplate(template),
}

function menuLabel(value: string | null | undefined, fallback: string): string {
  const text = value?.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 100)
  return text || fallback
}

export function trayBalanceLabel(balance: number | null | undefined): string {
  return typeof balance === 'number' && Number.isFinite(balance)
    ? `USD ${balance.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : '\u2014'
}

/**
 * 托盘里的余额是主进程最后一次读到的那个数，后来一直读不到也照旧显示，客户会当成现在的余额（F8-3）。
 * 读到超过这么久就在后面写多久以前。缩到托盘以后本来就每 10 分钟读一次（spend-spike.ts 的
 * backgroundBalanceInterval），定 10 分钟会在每次快读到时闪一下；15 分钟等于后台真漏了一次。
 */
export const trayBalanceStaleAfterMs = 15 * 60_000

const minuteMs = 60_000
const hourMs = 60 * minuteMs
const dayMs = 24 * hourMs

type TrayBalanceState = Pick<ApplicationTraySnapshot, 'balanceUsd' | 'balanceReadAt' | 'signedIn'>

function hasBalance(snapshot: TrayBalanceState): snapshot is TrayBalanceState & { balanceUsd: number } {
  return typeof snapshot.balanceUsd === 'number' && Number.isFinite(snapshot.balanceUsd)
}

/**
 * 读到多久了；没读到、时间读不出就是 null。本机时钟往回拨过时是负的，当刚读到算，
 * 等钟走过了读到的时间再往上数。
 */
function balanceAge(snapshot: TrayBalanceState, now: number): number | null {
  const readAt = snapshot.balanceReadAt
  if (!hasBalance(snapshot) || typeof readAt !== 'number' || !Number.isFinite(readAt) || !Number.isFinite(now)) return null
  return now - readAt
}

/** 托盘菜单和图标提示里「余额：」后面那一段。 */
export function trayBalanceText(snapshot: TrayBalanceState, now: number): string {
  if (!hasBalance(snapshot)) return snapshot.signedIn ? '暂未获取' : trayBalanceLabel(null)
  const amount = trayBalanceLabel(snapshot.balanceUsd)
  const age = balanceAge(snapshot, now)
  if (age === null || age < trayBalanceStaleAfterMs) return amount
  // 跟画布余额条一样分三档，免得写出「（135 分钟前）」。
  const ago = age < hourMs ? `${Math.floor(age / minuteMs)} 分钟前`
    : age < dayMs ? `${Math.floor(age / hourMs)} 小时前`
      : '1 天前'
  return `${amount}（${ago}）`
}

/**
 * 上面那段字下一次会变的时刻；之后不会再变了（没读到，或者已经写到「一天多以前」）就是 null。
 * Windows 右键弹的是早就设好的菜单、不先通知（下面 createApplicationTray 的 menuOpened 收不到），
 * 只能到点自己重建一次菜单；最多一分钟一次，比下载更新时每秒重建少得多。
 */
export function nextTrayBalanceTextChangeAt(snapshot: TrayBalanceState, now: number): number | null {
  const age = balanceAge(snapshot, now)
  if (age === null || age >= dayMs) return null
  const readAt = now - age
  if (age < trayBalanceStaleAfterMs) return readAt + trayBalanceStaleAfterMs
  const step = age < hourMs ? minuteMs : hourMs
  return readAt + (Math.floor(age / step) + 1) * step
}

/** 托盘那一行订阅；和首页用同一个「能不能用」的判断，没有能用的订阅时 null。 */
export function traySubscriptionLabel(self: NewApiSubscriptionSelf | null, quotaPerUnit: number, now: number): string | null {
  const subscription = resolveUsableSubscription(self, { now, quotaPerUnit })
  return subscription ? subscriptionSummaryText(subscription, trayBalanceLabel, new Date(now)) : null
}

function copySnapshot(snapshot: ApplicationTraySnapshot): ApplicationTraySnapshot {
  return {
    ...snapshot,
    installedTools: snapshot.installedTools.map((tool) => ({ ...tool })),
    ...(snapshot.acceleration ? { acceleration: { ...snapshot.acceleration } } : {}),
    ...(snapshot.update ? { update: { ...snapshot.update } } : {}),
  }
}

/**
 * 加速那两行：一行只读状态，一行动作。分开是因为托盘菜单项没有副标题，而状态
 * （剩余时长、为什么用不了）与动作（连接 / 断开）必须同时看得见——把原因塞进
 * 一个置灰的动作项里，用户只会以为菜单坏了。
 */
function accelerationItems(
  entry: TrayAccelerationEntry | null | undefined,
  toggle: TrayAction | undefined,
  run: (action: TrayAction) => void,
): MenuItemConstructorOptions[] {
  if (!entry) return []
  return [
    { label: menuLabel(entry.statusLabel, '加速：状态未知'), enabled: false },
    {
      label: menuLabel(entry.actionLabel, '连接加速'),
      enabled: entry.actionEnabled && Boolean(toggle),
      click: () => { if (toggle) run(toggle) },
    },
  ]
}

export function buildApplicationTrayMenu(
  snapshot: ApplicationTraySnapshot,
  actions: Pick<
    ApplicationTrayOptions,
    'onOpen' | 'onLaunchTool' | 'onNavigate' | 'onQuit' | 'onAccelerationToggle' | 'onInstallUpdate' | 'onRemoteControlOff' | 'onRemoteControlOn' | 'offeredPages' | 'accountPages' | 'offersToolLaunch' | 'uiSwitchLabel' | 'onSwitchUi'
  >,
  run: (action: TrayAction) => void,
  appName = '星芒AI管理工具',
  now = Date.now(),
): MenuItemConstructorOptions[] {
  const navigate = (target: TrayNavigationTarget) => run(async () => { await actions.onOpen(); await actions.onNavigate(target) })
  const keepAwake = menuLabel(snapshot.keepAwakeLabel, '')
  // 窗口缩到托盘后遥控照样开着（#1407 P2-1），人走开了也得能在托盘里一下关掉；放在那行灰字下面，
  // 状态和动作挨着。灰字同一时间只说一件，终端里的工具在干活时说的是那件，这一项不跟着它藏。
  const remoteOff = snapshot.remoteControlOn ? actions.onRemoteControlOff : undefined
  // 反过来（YF-8）：都关着、齐了能直接开时，不用进设置翻到最底下。没配对过的、没选文件夹的还得去设置里弄，不出这一项。
  const remoteOn = !snapshot.remoteControlOn && snapshot.remoteControlReady ? actions.onRemoteControlOn : undefined
  const offers = (target: TrayNavigationTarget) => actions.offeredPages?.includes(target) ?? true
  // 更新页打不开时，只留点下去真能装的那一项。
  const installable = snapshot.update?.kind === 'downloaded' && Boolean(actions.onInstallUpdate)
  return [
    { label: `打开${appName}`, click: () => run(actions.onOpen) },
    ...(keepAwake ? [{ label: keepAwake, enabled: false }] : []),
    ...(remoteOff ? [{ label: '关闭遥控', click: () => run(remoteOff) }] : []),
    ...(remoteOn ? [{ label: '开启遥控', click: () => run(remoteOn) }] : []),
    { type: 'separator' },
    { label: menuLabel(snapshot.accountLabel, '未登录'), enabled: false },
    { label: `余额：${trayBalanceText(snapshot, now)}`, enabled: false },
    ...(snapshot.subscriptionLabel ? [{ label: `订阅：${menuLabel(snapshot.subscriptionLabel, '')}`, enabled: false }] : []),
    { type: 'separator' },
    ...(actions.offersToolLaunch === false ? [] : [{
      label: '已安装的工具',
      submenu: snapshot.installedTools.length
        ? snapshot.installedTools.map((tool) => ({
          label: menuLabel(tool.label, tool.id),
          enabled: tool.enabled !== false,
          click: () => run(() => actions.onLaunchTool(tool.id)),
        }))
        : [{ label: '尚未安装工具', enabled: false }],
    }]),
    ...accelerationItems(snapshot.acceleration, actions.onAccelerationToggle, run),
    ...(offers('topup') ? [{ label: '充值', ...(!snapshot.signedIn && actions.accountPages?.includes('topup') ? { enabled: false } : {}), click: () => navigate('topup') }] : []),
    ...(offers('updates') || installable ? [updateItem(snapshot.update, actions.onInstallUpdate, navigate, run)] : []),
    ...(offers('settings') ? [{ label: '设置', click: () => navigate('settings') }] : []),
    ...(actions.uiSwitchLabel && actions.onSwitchUi
      ? [{ label: actions.uiSwitchLabel, click: () => run(actions.onSwitchUi!) }]
      : []),
    { type: 'separator' },
    { label: '退出', click: () => run(actions.onQuit) },
  ]
}

export interface ApplicationTrayController {
  readonly available: boolean
  getSnapshot(): ApplicationTraySnapshot
  updateSnapshot(snapshot?: ApplicationTraySnapshot): void
  /**
   * 系统通知被关掉时的退路：从托盘图标上冒一个气泡。只有 Windows 有；macOS 的
   * 菜单栏图标一直看得见，用不着。弹没弹出来都不影响托盘本身，所以失败只返回 false。
   */
  showBalloon(title: string, content: string): boolean
  /**
   * 任务栏可能换了深浅（Windows）：读一次，变了就换图。同一时刻只读一份，读着的时候又叫的，
   * 等这份读完再补读一次。不是 Windows、或没用上 ICO 时什么都不做。
   */
  refreshWindowsIcon(): void
  dispose(): void
}

export function createApplicationTray(
  options: ApplicationTrayOptions,
  runtime: ApplicationTrayRuntime = nativeRuntime,
): ApplicationTrayController {
  const platform = options.platform ?? process.platform
  const appName = options.appName ?? '星芒AI管理工具'
  let tray: ApplicationTrayHandle | null = null
  let disposed = false
  let available = false
  let snapshot: ApplicationTraySnapshot = { installedTools: [] }
  const windowsIcons = platform === 'win32' ? options.windowsIcons : undefined
  // 托盘现在挂着哪一份 ICO；null 是没用上 ICO（不是 Windows，或读不出来退回了 PNG），不跟着任务栏换。
  let windowsIcon: 'standard' | 'darkTaskbar' | null = null
  let windowsIconRead: Promise<void> | null = null
  let windowsIconReadAgain = false
  // 余额后面那段「（23 分钟前）」到点会变，到时候自己重建一次菜单和提示（F8-3）。
  let balanceTextTimer: NodeJS.Timeout | null = null

  const report = (error: unknown) => {
    try { options.onError(error) } catch { /* Tray callbacks cannot report through a rejected event handler. */ }
  }
  const run = (action: TrayAction) => {
    if (disposed) return
    try { void Promise.resolve(action()).catch(report) } catch (error) { report(error) }
  }
  const setAvailable = (next: boolean) => {
    if (available === next) return
    available = next
    try { options.onAvailabilityChange?.(next) } catch (error) { report(error) }
  }
  const clearBalanceTextTimer = () => {
    if (balanceTextTimer !== null) clearTimeout(balanceTextTimer)
    balanceTextTimer = null
  }
  const destroy = () => {
    clearBalanceTextTimer()
    const current = tray
    tray = null
    if (!current) return
    try {
      current.removeAllListeners()
      if (!current.isDestroyed()) current.destroy()
    } catch (error) { report(error) }
  }
  const unavailable = (error: unknown) => {
    destroy()
    setAvailable(false)
    report(error)
    run(options.onOpen)
  }
  const checkAvailable = () => {
    if (disposed || !tray) return false
    try {
      if (tray.isDestroyed()) unavailable(new Error('系统托盘已不可用'))
    } catch (error) { unavailable(error) }
    return available
  }
  const updateSnapshot = (next?: ApplicationTraySnapshot) => {
    if (disposed) return
    try {
      snapshot = copySnapshot(next ?? options.getSnapshot())
      if (!checkAvailable() || !tray) return
      const keepAwake = menuLabel(snapshot.keepAwakeLabel, '')
      const now = Date.now()
      tray.setToolTip(`${appName}\n余额：${trayBalanceText(snapshot, now)}${snapshot.subscriptionLabel ? `\n订阅：${snapshot.subscriptionLabel}` : ''}${keepAwake ? `\n${keepAwake}` : ''}`)
      tray.setContextMenu(runtime.buildMenu(buildApplicationTrayMenu(snapshot, options, run, appName, now)))
      scheduleBalanceText(now)
    } catch (error) { unavailable(error) }
  }
  const scheduleBalanceText = (now: number) => {
    clearBalanceTextTimer()
    const at = nextTrayBalanceTextChangeAt(snapshot, now)
    if (at === null) return
    // 到点重新要一份快照：这期间读到新余额的话，那边早已重建过、这次就按新的算。
    balanceTextTimer = setTimeout(() => {
      balanceTextTimer = null
      updateSnapshot()
    }, Math.max(0, at - now))
    balanceTextTimer.unref()
  }
  const showWindowsIcon = (variant: 'standard' | 'darkTaskbar') => {
    if (!windowsIcons || windowsIcon === null || windowsIcon === variant || !checkAvailable() || !tray) return
    const image = runtime.createImage(windowsIcons[variant], undefined, false)
    // 换不了就留着现在这张，托盘照样能用。
    if (image.isEmpty()) throw new Error('托盘图标无法读取')
    tray.setImage(image)
    windowsIcon = variant
  }
  const refreshWindowsIcon = () => {
    if (disposed || !windowsIcons || windowsIcon === null) return
    if (windowsIconRead) {
      windowsIconReadAgain = true
      return
    }
    windowsIconRead = (async () => {
      try {
        const dark = await windowsIcons.readDarkTaskbar()
        if (dark !== null && !disposed) showWindowsIcon(dark ? 'darkTaskbar' : 'standard')
      } catch (error) { report(error) } finally {
        windowsIconRead = null
        if (windowsIconReadAgain) {
          windowsIconReadAgain = false
          refreshWindowsIcon()
        }
      }
    })()
  }
  const createIcon = (): NativeImage => {
    if (windowsIcons) {
      const image = runtime.createImage(windowsIcons.standard, undefined, false)
      if (!image.isEmpty()) {
        windowsIcon = 'standard'
        return image
      }
      // 包里缺了 ICO 也别丢掉托盘：退回 PNG，只是不跟着任务栏换。
      report(new Error('托盘多尺寸图标无法读取，改用 PNG'))
    }
    const useTemplate = platform === 'darwin'
    const iconPath = useTemplate ? options.templateIconPath ?? options.iconPath : options.iconPath
    const icon2xPath = useTemplate ? options.templateIcon2xPath ?? options.icon2xPath : options.icon2xPath
    return runtime.createImage(iconPath, icon2xPath, useTemplate)
  }

  try {
    const image = createIcon()
    if (image.isEmpty()) throw new Error('托盘图标无法读取')
    tray = runtime.createTray(image)
    if (tray.isDestroyed()) throw new Error('系统未能创建托盘入口')
    setAvailable(true)
    // 菜单要弹出来的那一刻是唯一能现读状态的时机（macOS 左键、其他平台右键都
    // 会弹出已设好的菜单）。读到的新状态赶不上这一次弹出，但下一次就是新的。
    const menuOpened = () => {
      if (options.onMenuOpen) run(options.onMenuOpen)
      updateSnapshot()
    }
    tray.on('double-click', () => run(options.onOpen))
    tray.on('click', () => { if (platform === 'darwin') menuOpened(); else run(options.onOpen) })
    tray.on('right-click', () => menuOpened())
    updateSnapshot()
    // 先挂标准版让托盘马上出来，读到任务栏是深色再换；Windows 10 默认就是深色任务栏。
    refreshWindowsIcon()
  } catch (error) { unavailable(error) }

  return {
    get available() { return checkAvailable() },
    getSnapshot: () => copySnapshot(snapshot),
    updateSnapshot,
    showBalloon(title, content) {
      if (platform !== 'win32' || !checkAvailable() || !tray?.displayBalloon) return false
      try {
        tray.displayBalloon({ iconType: 'info', title, content, noSound: true, respectQuietTime: true })
        return true
      } catch (error) {
        report(error)
        return false
      }
    },
    refreshWindowsIcon,
    dispose() {
      if (disposed) return
      disposed = true
      destroy()
      setAvailable(false)
    },
  }
}
