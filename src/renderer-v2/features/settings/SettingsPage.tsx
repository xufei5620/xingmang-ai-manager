// 设置页（#1070 第 11 步，从 pages-maintenance.tsx 原样搬来）：外观显示、启动关闭、工具管理、网络连接、消息通知、
// 备份迁移、隐私数据、版本更新八组，左栏搜索设置和快捷键弹窗。pages-maintenance.tsx 照旧转出这里的导出名；
// 各业务页共用的参数类型在 business-actions.ts。
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  BookOpen,
  Check,
  Compass,
  Download,
  FileText,
  FolderOpen,
  HeartPulse,
  RefreshCw,
  RotateCcw,
  Search,
  Zap,
} from 'lucide-react'
import {
  Button,
  Card,
  Dialog,
  ListRow,
  Notice,
  PageHead,
  Pill,
  SearchInput,
  Segment,
  SettingRow,
  Switch,
  useToast,
} from '../../ui'
import { errorMessage, ResultNotice, useOperation, useReloadWhenShown, useResource } from '../../business-common'
import {
  autoUpdateSettingDescription,
  buildSettingsBlocks,
  notificationOptions,
  notificationSettingsItemId,
  searchSettingsItems,
  settingsGroupIcons,
  settingsGroups,
  settingsItemLabel,
  settingsItems,
  type SettingsGroupId,
  type SettingsItem,
  type SettingsSectionId,
} from '../../registry/business'
import { shortcutTools } from '../../registry/tools'
import { AppUninstallRow } from '../app/AppUninstall'
import { BackupCard } from './BackupCard'
import { StorageCard } from './StorageCard'
import { StandingInstructionsField, standingInstructionsMissedLines, type StandingInstructionsDraft } from './StandingInstructions'
import { VersionCard } from './VersionCard'
import { RelayRouteRestartNotice, RelayRouteRow } from '../app/RelayRouteSettings'
import { ThemeCards, type ThemeCardValue } from '../app/ThemeCards'
import { connectionRouteSettingsFor } from '../../registry/connection-routes'
import { createSettingsQueue } from '../app/settings-queue'
import { certificateDiagnosticCode } from '../app/certificate-trust'
import { takeSettingsGroup } from '../app/settings-group-intent'
import { useRowFocus } from '../app/row-focus'
import { currentWindowOs, type WindowOs } from '../app/window-os'
import { parseImportedConversations, readChatPhrases } from '../chat/storage'
import type { Conversation } from '../chat/state'
import {
  anonymousUsageFrom,
  dataTransferExportMessage,
  dataTransferImportMessage,
  settingsPatchFrom,
  standingInstructionsFrom,
  worksCount,
  worksExportingText,
  worksExportNoteFor,
  worksExportQuestion,
  worksExportTitle,
  worksExportWorthAsking,
  worksImportingText,
  type DataTransferCanvasProjectsOutcome,
  type DataTransferWorksOutcome,
} from '../app/data-transfer'
import { useBackgroundWork } from '../../background-work'
import { createLatestRequest, useLatestRequest, type LatestRequest } from '../../latest-request'
import type { V2Bridge } from '../../types'
import type { ClaudeToggleResult, DataTransferImportPreview, DataTransferWorksSummary } from '../../../../electron/ipc-contract'
import type { PlatformSystemState } from '../../../../electron/platform/contract'
import { accountSiteFor, type PackageSite } from '../../../../electron/package-site'
import { platformApi } from '../../platform-api'
import type { BusinessActions } from '../../business-actions'
import './settings.css'

export const settingsAutoSavedFlashMs = 1800

type AppSettings = Awaited<ReturnType<V2Bridge['getSettings']>>
type SettingsUpdate = Parameters<V2Bridge['saveSettings']>[0]
/** 检查结果里「星芒 AI 网络」那一项的代号；设置里「网络检查」的「前往检查页」直接翻到这一项。 */
const networkDiagnosticCode = 'XINGMANG_NETWORK'
/** 主进程说的「代理路由」是技术词，界面上换成「连接路径」「通过转发连接」，不出现「代理」。 */
function proxySummaryText(summary: string): string {
  return summary.replaceAll('使用代理路由', '通过转发连接').replaceAll('代理路由', '连接路径')
}

/**
 * 快捷键弹窗里的键（v4 字表批09）：按这台电脑只写一种，Mac 写 ⌘，别的写 Ctrl。打开工具那一行
 * 按这台电脑上看得到的个数写（和 App 里快捷键本身读同一张表，registry/tools.ts 的 shortcutTools）。
 */
export function launchShortcutMeta(os: WindowOs): string {
  return `${os === 'mac' ? '⌘' : 'Ctrl'} 1–${shortcutTools(os).length}`
}
export function shortcutRows(os: WindowOs): Array<{ keys: string; label: string }> {
  const mod = os === 'mac' ? '⌘' : 'Ctrl'
  return [
    { keys: `${mod} K`, label: '搜索或跳转' },
    { keys: '/', label: '在有搜索框的页面里直接搜索' },
    { keys: `${mod} ,`, label: '打开设置' },
    { keys: launchShortcutMeta(os), label: '打开工具' },
    { keys: `${mod} + / ${mod} -`, label: '放大 / 缩小界面' },
    { keys: `${mod} 0`, label: '恢复自动缩放' },
    // 全屏在主进程 electron/platform/renderer-v2.ts 里接：Mac 是 ⌃⌘F，别的是 F11。
    { keys: os === 'mac' ? '⌃ ⌘ F' : 'F11', label: '全屏' },
    { keys: 'Esc', label: '关闭弹窗或菜单' },
  ]
}

/** 设置页顶上那句。找设置用左栏的「搜索设置」，这里不再教按 Ctrl K。 */
export const settingsPageLead = '改动会立即保存。'

type ClaudeToggleNotice = { text: string; tone: 'ok' | 'warn' }
/** later：现在不是星芒在管 Claude Code 的配置（官方账号、没登录、自己填的密钥、还没配过），等下次星芒替它保存配置时一起写。 */
const claudeToggleLaterNotice: ClaudeToggleNotice = { text: '设置已记录，将在下次保存 Claude Code 配置时一并写入。', tone: 'ok' }

/**
 * 「点击关闭按钮时」里藏起窗口那一项。Mac 上没有「托盘」这个说法，星芒的图标在屏幕顶部的菜单栏里
 * （深查 TR-5、决定单 D30）；Windows、Linux 照旧。主进程关窗询问框那颗按钮是同一句（window-presentation.ts）。
 */
export function closeToTrayLabel(isMac: boolean): string {
  return isMac ? '收到菜单栏' : '缩到托盘'
}
/** 「点击关闭按钮时」下面那句说明（有地方放星芒图标时）。 */
export function closeToTrayNote(isMac: boolean, accelerationAvailable: boolean): string {
  if (isMac) return '收到菜单栏后，正在进行的安装会继续在后台运行'
  return accelerationAvailable
    ? '缩到托盘后，加速和正在进行的安装会继续在后台运行'
    : '缩到托盘后，正在进行的安装会继续在后台运行'
}
/**
 * 「开机自动启动」那句说明，系统状态读回来之前先摆的。读回来以后用主进程给的那句
 * （electron/platform/system-service.ts），Mac 上同样说菜单栏。
 */
export function launchAtLoginFallbackNote(isMac: boolean): string {
  return isMac
    ? '开机后在菜单栏中待命，不弹出窗口；开机后数分钟内不进行检测和更新，以免占用系统资源。需要时请点击屏幕顶部的星芒图标。'
    : '开机后在托盘中待命，不弹出窗口'
}
/**
 * 「发测试通知」交给系统以后那句（决定单 D68、深查 NT-6）。系统里把星芒的通知关了，大多不会报错
 * （Mac 上一般静默），所以不能再说「已发送」，叫客户没看到时去系统的通知设置里看。
 */
export const testNotificationHandedOffText = '测试通知已提交给系统。如未收到，请在系统通知设置中确认星芒的通知已开启。'
/** 那句旁边的按钮，打开哪一页由主进程定（electron/platform/system-service.ts 的 notificationSettingsTarget）。 */
export const openNotificationSettingsLabel = '打开系统通知设置'
/** 系统没让打开时补的那句，说法同检查页「没能打开网络设置」（network-settings-fix.ts）。 */
export const notificationSettingsUnavailableText = '无法打开系统通知设置，请在系统设置中找到「通知」。'
/** Windows、Mac 有能直接打开的系统通知设置页；Linux 各家桌面的设置程序不一样，不给按钮。 */
export function canOpenNotificationSettings(platform: string): boolean {
  return platform === 'windows' || platform === 'macos'
}
/**
 * 「仅允许 Claude Code 修改项目文件夹内的文件」拨完以后那句小提示（Fable 第二轮 Q6）。kept：Claude Code 自己的设置里
 * 客户写过这一项（星芒没写过），星芒不替他改，开关照样记下。
 */
export function claudeWriteBoundaryNotice(result: ClaudeToggleResult): ClaudeToggleNotice {
  if (result.applied === 'kept') return { text: '设置已记录。Claude Code 自身设置中已有此项，星芒未作修改。', tone: 'warn' }
  if (result.applied === 'later') return claudeToggleLaterNotice
  return { text: result.enabled ? '已开启，新打开的 Claude Code 将按此设置运行。' : '已关闭，新打开的 Claude Code 将不再限制文件修改范围。', tone: 'ok' }
}

/** 「Claude Code 提交代码时不署名」拨完以后那句小提示（同类对比 备选 6），说法同上。 */
export function claudeCommitAttributionNotice(result: ClaudeToggleResult): ClaudeToggleNotice {
  if (result.applied === 'kept') return { text: '设置已记录。Claude Code 自身设置中已有署名项，星芒未作修改。', tone: 'warn' }
  if (result.applied === 'later') return claudeToggleLaterNotice
  return { text: result.enabled ? '已开启，新打开的 Claude Code 提交代码时将不再署名。' : '已关闭，新打开的 Claude Code 提交代码时将照常署名。', tone: 'ok' }
}

/**
 * 设置页「版本更新」里的两个重来入口。两件事名字很像、做的事不一样：「新手引导」重走
 * 安装配置的四步引导，「界面导览」只是把首页上那几条操作提示再放一遍。
 */
export function OnboardingGuideRow({ openGuide }: { openGuide: () => void }) {
  return (
    <SettingRow
      title={settingsItemLabel('guide')}
      anchor="guide"
      description={null}
      control={
        <Button
          size="sm"
          icon={BookOpen}
          onClick={openGuide}
          testId="settings-start-guide"
        >
          再看一遍
        </Button>
      }
    />
  )
}

export function OnboardingTourRow({ replayTour }: { replayTour: () => void }) {
  return (
    <SettingRow
      title={settingsItemLabel('tour')}
      anchor="tour"
      description={null}
      control={
        <Button
          size="sm"
          icon={Compass}
          onClick={replayTour}
          testId="settings-replay-tour"
        >
          重看导览
        </Button>
      }
    />
  )
}

/**
 * 窗口回到前台重读「关闭窗口时」的请求纪元守卫（AGENTS.md T6）：既防连续两次 focus / visibilitychange 慢读盖快读，
 * 也防重读在途时用户改了设置并很快保存完（pending 已归零），慢旧的 getSettings() 回来把刚保存的新值盖回去。
 */
export function createCloseBehaviorRefresher(options: {
  request?: LatestRequest
  isVisible?: () => boolean
  isWriting: () => boolean
  getSettings: () => Promise<Pick<AppSettings, 'closeBehavior'>>
  applyCloseBehavior: (closeBehavior: AppSettings['closeBehavior']) => void
}) {
  const request = options.request ?? createLatestRequest()
  return {
    refresh(): Promise<void> {
      if (options.isVisible && !options.isVisible()) return Promise.resolve()
      if (options.isWriting()) return Promise.resolve()
      const current = request.begin()
      return options
        .getSettings()
        .then((latest) => {
          if (!current() || options.isWriting()) return
          options.applyCloseBehavior(latest.closeBehavior)
        })
        .catch(() => undefined)
    },
    invalidate(): void {
      request.invalidate()
    },
  }
}

/** 顶栏切深浅色后，降级分支（无平台桥或未读到平台状态时）把设置页缓存的 settings.theme 同步到最新值。 */
export function syncSettingsTheme<S extends { theme?: string }, T extends { settings: S }>(
  previous: T | null,
  theme: S['theme'] | undefined,
): T | null {
  if (!previous || theme === undefined || previous.settings.theme === theme) return previous
  return { ...previous, settings: { ...previous.settings, theme } }
}

export function SettingsPage({
  api,
  navigate,
  onSettingsChanged,
  openLegal,
  openGuide,
  replayTour,
  uiScale,
  chatTransfer,
  appSettings,
  updateAvailable,
  accelerating,
  active,
  accelerationCard,
  onSettingsGroupChange,
  onBackupRestored,
  installedProviders,
}: { api: V2Bridge } & BusinessActions & Pick<Parameters<typeof BackupCard>[0], 'installedProviders'> & {
  /** 备份卡恢复成功后回调，用来让首页重读配置。 */
  onBackupRestored?: Parameters<typeof BackupCard>[0]['onRestored']
}) {
  const closeBehaviorRequest = useLatestRequest()
  const load = useCallback(async () => {
    closeBehaviorRequest.invalidate()
    const [settings, capabilities, update] = await Promise.all([
      api.getSettings(),
      api.getWindowCapabilities(),
      // 「自动更新」显不显示、「当前版本」写哪一版：读不到就当这台电脑不支持、版本暂未读到，不挡设置页。
      api.getUpdateState().catch(() => null),
    ])
    return { settings, capabilities, update }
  }, [api, closeBehaviorRequest])
  const resource = useResource(load)
  const setResourceData = resource.setData
  useEffect(() => {
    if (uiScale === undefined) return
    const persisted = uiScale === 'auto' ? undefined : uiScale
    setResourceData((previous) => {
      if (!previous || previous.settings.uiScale === persisted) return previous
      const { uiScale: _stale, ...rest } = previous.settings
      return { ...previous, settings: persisted === undefined ? rest : { ...rest, uiScale: persisted } }
    })
  }, [uiScale, setResourceData])
  // 更新气泡里也能改「自动下载更新」，改完 App 拿到的是最新的；这一页开着时跟着变。
  const checkUpdatesOnStartup = appSettings?.checkUpdatesOnStartup
  const autoUpdate = appSettings?.autoUpdate
  useEffect(() => {
    if (checkUpdatesOnStartup === undefined) return
    setResourceData((previous) => {
      if (!previous || (previous.settings.checkUpdatesOnStartup === checkUpdatesOnStartup && previous.settings.autoUpdate === autoUpdate)) return previous
      return { ...previous, settings: { ...previous.settings, checkUpdatesOnStartup, autoUpdate } }
    })
  }, [checkUpdatesOnStartup, autoUpdate, setResourceData])
  // 顶栏切深浅色会更新全局设置；降级分支（无平台桥或平台状态未就绪）读的是 settings.theme，
  // 这一页开着时也要跟着同步，避免设置页主题卡片还高亮旧主题。
  const appTheme = appSettings?.theme
  useEffect(() => {
    if (appTheme === undefined) return
    setResourceData((previous) => syncSettingsTheme(previous, appTheme))
  }, [appTheme, setResourceData])
  // 「要输入管理员密码才能装」这句现在只在「自动下载更新」那一行说（原来更新页顶上那段跟着推送变），
  // 这一页开着时也跟着主进程推来的更新状态走，别停在打开时读到的那一份。
  useEffect(() => api.onUpdateState((update) => {
    setResourceData((previous) => (previous ? { ...previous, update } : previous))
  }), [api, setResourceData])
  const operations = useOperation()
  // 没存上的是哪一项（settingsItems 的 id，导入时一次写好几项，不点名）、为什么。
  const [saveFailure, setSaveFailure] = useState<{ item?: string; message: string } | null>(null)
  // 红条只说最近这一次：再动别的一项，上一次的就收掉。
  const operation = {
    ...operations,
    execute: ((...args: Parameters<typeof operations.execute>) => {
      setSaveFailure(null)
      return operations.execute(...args)
    }) as typeof operations.execute,
  }
  const showToast = useToast().show
  // 「星芒占用空间」清掉旧备份就加一，「工具配置备份」那张卡跟着重读。
  const [backupsRevision, setBackupsRevision] = useState(0)
  const systemApi = platformApi()
  const [systemState, setSystemState] = useState<PlatformSystemState | null>(
    null,
  )
  const [systemError, setSystemError] = useState('')
  // 「重新读取」一次就加一，系统状态那一块从头再读一遍。
  const [systemAttempt, setSystemAttempt] = useState(0)
  const [isMac, setIsMac] = useState(false)
  const [isLinux, setIsLinux] = useState(false)
  // 网络加速 2026-10-30 下线：能力读回来之前按没有算，不先闪一下加速卡、「加速提醒」。
  const [accelerationAvailable, setAccelerationAvailable] = useState(false)
  // 同上，读回来之前不给「打开系统通知设置」，免得 Linux 上先出一颗点了没用的按钮。
  const [notificationSettingsOpenable, setNotificationSettingsOpenable] = useState(false)
  // 这一包是哪个站的：版本卡的「打开下载页」去那个站的教程页。读回来之前按星芒站算（旧行为）。
  const [packageSite, setPackageSite] = useState<PackageSite | undefined>(undefined)
  // 读到这一包是哪个站以前不列线路：两套包各只列自己那种账号的线路（yoyo 2026-12-04），先按星芒站列会在历史站那套上闪一下。
  const [packageSiteRead, setPackageSiteRead] = useState(false)
  useEffect(() => {
    let current = true
    // 读不到平台就照旧显示工具的安装卸载，不出「卸载星芒」。
    void api.getPlatformCapabilities()
      .then((capability) => {
        if (!current) return
        setIsMac(capability.platform === 'macos')
        setIsLinux(capability.platform === 'linux')
        setAccelerationAvailable(capability.acceleration !== false)
        setNotificationSettingsOpenable(canOpenNotificationSettings(capability.platform))
        setPackageSite(capability.packageSite)
        setPackageSiteRead(true)
      })
      .catch(() => { if (current) setPackageSiteRead(true) })
    return () => { current = false }
  }, [api])
  useEffect(() => {
    if (!systemApi) return
    let active = true
    let revision = 0
    const accept = (state: PlatformSystemState) => {
      if (active) {
        setSystemState(state)
        setSystemError('')
        document.documentElement.dataset.contrast = state.appearance
          .highContrast
          ? 'high'
          : 'normal'
        document.documentElement.classList.toggle(
          'hc',
          state.appearance.highContrast,
        )
      }
    }
    const unsubscribe = systemApi.onStateChanged((state) => {
      revision++
      accept(state)
    })
    void systemApi
      .getState()
      .then((state) => {
        if (revision === 0) accept(state)
      })
      .catch((error) => {
        if (active) setSystemError(errorMessage(error))
      })
    return () => {
      active = false
      unsubscribe()
    }
  }, [systemApi, systemAttempt])
  // 做成了的结果改成会自己消失的小提示，页面不再往下跳；没做成的照旧在页顶出红条。
  const [group, setGroup] = useState<SettingsGroupId>('appearance')
  const [autoSaved, setAutoSaved] = useState<{ group: SettingsGroupId; tick: number } | null>(null)
  const autoSavedTimer = useRef<number | null>(null)
  const activeGroupRef = useRef<SettingsGroupId>(group)
  activeGroupRef.current = group
  const clearAutoSaved = useCallback(() => {
    if (autoSavedTimer.current !== null) {
      window.clearTimeout(autoSavedTimer.current)
      autoSavedTimer.current = null
    }
    setAutoSaved(null)
  }, [])
  useEffect(() => () => {
    if (autoSavedTimer.current !== null) window.clearTimeout(autoSavedTimer.current)
  }, [])
  const flashAutoSaved = useCallback(() => {
    if (autoSavedTimer.current !== null) window.clearTimeout(autoSavedTimer.current)
    const targetGroup = activeGroupRef.current
    setAutoSaved((current) => ({ group: targetGroup, tick: (current?.tick ?? 0) + 1 }))
    autoSavedTimer.current = window.setTimeout(() => {
      autoSavedTimer.current = null
      setAutoSaved(null)
    }, settingsAutoSavedFlashMs)
  }, [])
  const toasted = (text: string, autoSavePill = false) => () => {
    if (autoSavePill) flashAutoSaved()
    showToast(text, 'ok')
    return null
  }
  // 测试通知那句旁边的按钮：真打开了才收起那句；没打开就留着，再补一句叫客户自己去找。
  // 主进程是旧版、桥上还没有这个方法时同样落到那一句。
  const openNotificationSettings = (dismiss: () => void) => {
    if (!systemApi) return
    void Promise.resolve()
      .then(() => systemApi.openNotificationSettings())
      .then((opened) => {
        if (!opened) throw new Error('not-opened')
        dismiss()
      })
      .catch(() => showToast(notificationSettingsUnavailableText, 'warn'))
  }
  const testNotificationHandedOff = () => {
    showToast(
      testNotificationHandedOffText,
      'ok',
      notificationSettingsOpenable
        ? { label: openNotificationSettingsLabel, onSelect: openNotificationSettings }
        : undefined,
    )
    return null
  }
  // 「连接方式」点「查看」：查到的那一句用小提示说，不在这一行里多占一行字。
  const readProxy = () => {
    if (systemApi)
      void operation.execute(
        'proxy',
        () => systemApi.getProxyStatus(),
        (status) => `当前：${proxySummaryText(status.summary)}`,
      )
  }
  // 左栏「搜索设置」里输的字；有字时右边换成搜到的那几行，可以直接在那儿改。
  const [search, setSearch] = useState('')
  // 从检查页「去处理」跳进来时直接落在要去的那一组。放在副作用里取，严格模式下
  // 初始化函数会跑两遍，第二遍会把已经取走的那一组读成空的。
  useEffect(() => {
    const requested = takeSettingsGroup()
    if (requested) setGroup(requested)
  }, [])
  const pageRef = useRef<HTMLElement>(null)
  // 顶部搜索搜到某一项：打开那一组以后翻到那一行、亮一下。
  useRowFocus('settings', pageRef, Boolean(resource.data))
  const [pending, setPending] = useState(0)
  const pendingRef = useRef(0)
  pendingRef.current = pending
  // 关闭询问框里勾了「记住我的选择」是主进程直接写的设置。窗口缩到托盘再点开时，
  // 这一页可能还开着旧的「每次询问」，想改回来点它也没反应，所以回到窗口时重读这一项。
  const closeBehaviorRefresher = useMemo(
    () =>
      createCloseBehaviorRefresher({
        request: closeBehaviorRequest,
        isVisible: () => document.visibilityState === 'visible',
        isWriting: () => pendingRef.current > 0,
        getSettings: () => api.getSettings(),
        applyCloseBehavior: (closeBehavior) => {
          resource.setData((previous) =>
            previous && previous.settings.closeBehavior !== closeBehavior
              ? {
                  ...previous,
                  settings: {
                    ...previous.settings,
                    closeBehavior,
                  },
                }
              : previous,
          )
        },
      }),
    [api, closeBehaviorRequest, resource.setData],
  )
  // 在其他页时不用跟着窗口反复查；返回这里再补读一次托盘里可能记下的新选择。
  useReloadWhenShown(active, () => void closeBehaviorRefresher.refresh())
  useEffect(() => {
    if (active === false) return
    function refreshCloseBehavior() {
      void closeBehaviorRefresher.refresh()
    }
    window.addEventListener('focus', refreshCloseBehavior)
    document.addEventListener('visibilitychange', refreshCloseBehavior)
    return () => {
      window.removeEventListener('focus', refreshCloseBehavior)
      document.removeEventListener('visibilitychange', refreshCloseBehavior)
      closeBehaviorRefresher.invalidate()
    }
  }, [active, closeBehaviorRefresher])
  const [shortcuts, setShortcuts] = useState(false)
  // 显示方式要重开软件才生效：改完就在这一行下面给「现在重开」「稍后」。
  const [displayRelaunch, setDisplayRelaunch] = useState(false)
  const onSaved = useRef((settings: AppSettings) => {
    resource.setData((previous) =>
      previous ? { ...previous, settings } : previous,
    )
    onSettingsChanged?.(settings)
  })
  onSaved.current = (settings) => {
    resource.setData((previous) =>
      previous ? { ...previous, settings } : previous,
    )
    onSettingsChanged?.(settings)
    document.documentElement.dataset.theme = settings.theme
    document.documentElement.dataset.reducedMotion = String(
      Boolean(settings.reducedMotion),
    )
    document.documentElement.dataset.largeText = String(
      Boolean(settings.largeText),
    )
  }
  const writer = useMemo(
    () =>
      createSettingsQueue(
        (patch) => api.saveSettings(patch),
        (settings) => onSaved.current(settings),
      ),
    [api],
  )
  // item：存的是哪一项，没存上时红条点它的名；导入一次写好几项，给 null。
  // quiet：导入时设置只是其中一半，存好了由导入那句一起说，不另弹「已保存」。
  const update = async (patch: Omit<SettingsUpdate, 'version'>, item: string | null, options?: { quiet?: boolean }) => {
    closeBehaviorRefresher.invalidate()
    pendingRef.current += 1
    setPending((value) => value + 1)
    setSaveFailure(null)
    if (operation.error) operation.clearDisplayed()
    try {
      await writer({ version: 2, ...patch })
      if (!options?.quiet) {
        flashAutoSaved()
        showToast('已保存', 'ok')
      }
      return true
    } catch (error) {
      setSaveFailure({ item: item ?? undefined, message: errorMessage(error) })
      return false
    } finally {
      pendingRef.current = Math.max(0, pendingRef.current - 1)
      setPending((value) => value - 1)
    }
  }
  // 「迁移到新电脑」导入：先整份校验，再在这台电脑上改过的设置要被换掉时问一句。
  // 设置页随账号重挂。未打开「创作」时没有页面可核对归属，文件选择或读取结束后也要核对这次导入。
  const importOwner = useLatestRequest()
  const [importAsk, setImportAsk] = useState<{
    preview: DataTransferImportPreview
    conversations: Conversation[]
  } | null>(null)
  // 「搬作品改」：作品可能要复制好几分钟，那一行下面写一句正在做什么；这期间界面不让主进程收掉（省内存那一下）。
  const [worksBusy, setWorksBusy] = useState<'export' | 'import' | null>(null)
  useBackgroundWork('data-transfer-works', worksBusy !== null)
  // 导入的长期嘱咐有工具没写上：「工具管理」那一格下面照样列出是哪家、为什么，保存按钮可以直接再点（第三轮复查第 7 条）。
  const [standingInstructionsMissed, setStandingInstructionsMissed] = useState<{ lines: string[] } | null>(null)
  // 长期嘱咐写了还没存的字：那一格切走分组就卸下，放在这里才留得住。设置页随账号重挂，不会带到别的账号。
  const [standingInstructionsDraft, setStandingInstructionsDraft] = useState<StandingInstructionsDraft | null>(null)
  // 对话先导入：它更可能出错，出错时设置还没动。作品最后导：最慢，也最可能缺空间，前面的不受它影响。
  const applyImport = async (
    preview: DataTransferImportPreview,
    conversations: Conversation[],
    overwrite: boolean,
  ) => {
    const current = importOwner.capture()
    const videoProjects = preview.videoProjects ?? []
    const filePhrases = readChatPhrases(preview.phrases)
    // 只有设置的文件不会卸下创作页，不必为它催存聊天和分镜。
    const touchesCreate = conversations.length || filePhrases.length || videoProjects.length || preview.works?.state === 'ready'
    const { added, updated, skipped, phrases, videosAdded, videosSkipped } = chatTransfer && touchesCreate
      ? await chatTransfer.importConversations(conversations, filePhrases, videoProjects, current)
      : { added: 0, updated: 0, skipped: 0, phrases: undefined, videosAdded: 0, videosSkipped: 0 }
    if (!current()) return null
    const patch = overwrite
      ? settingsPatchFrom(preview.settings, preview.conflictingSettings)
      : settingsPatchFrom(preview.settings)
    // 「匿名使用统计」不在 settings.json，走和那个开关同一条路写（X-3）；拿不到系统设置就不碰它。
    const anonymousUsage = systemApi ? anonymousUsageFrom(preview, overwrite) : undefined
    const settingsFailed = () =>
      new Error(
        added
          ? `已导入 ${added} 个对话，但设置保存失败，请再次点击「导入」`
          : '设置保存失败，请再次点击「导入」',
      )
    if (patch && !(await update(patch, null, { quiet: true }))) throw settingsFailed()
    if (!current()) return null
    // 主题：有系统界面设置时，开机用哪套颜色看的是那边的主题偏好（platform-api.ts 的 bindPlatformAppearance），
    // settings.json 里那一项只是跟着它；只写设置文件的话当下变了色，重开又变回原来的（D24）。再走一遍主题卡片那条路。
    const theme = systemApi ? patch?.theme : undefined
    if (systemApi && (theme || anonymousUsage !== undefined)) {
      try {
        if (theme) setSystemState(await systemApi.setThemePreference(theme))
        if (!current()) return null
        if (anonymousUsage !== undefined) setSystemState(await systemApi.setPrivacyPreference('anonymousUsage', anonymousUsage))
        if (!current()) return null
      } catch (error) {
        // 和上面 update 一样：页顶红条说哪儿坏了，导入那句说设置没存上。
        setSaveFailure({ message: errorMessage(error) })
        throw settingsFailed()
      }
    }
    // 「给 AI 的长期嘱咐」也不在 settings.json：走设置页保存嘱咐那一条，写进三家工具的说明文件。
    const instructions = standingInstructionsFrom(preview, overwrite)
    let instructionsMissed = false
    if (instructions !== undefined) {
      const saved = await api.saveStandingInstructions(instructions).catch((error: unknown) => {
        setSaveFailure({ message: errorMessage(error) })
        throw settingsFailed()
      })
      if (!current()) return null
      const missed = standingInstructionsMissedLines(saved)
      // 三家都没写上时这段话没记下：跟设置没存上一样说，页顶红条说是哪家、为什么。
      if (!saved.tools.some((tool) => tool.outcome !== 'skipped' && tool.outcome !== 'failed')) {
        setSaveFailure({ message: missed.join(' ') })
        throw settingsFailed()
      }
      resource.setData((previous) =>
        previous ? { ...previous, settings: { ...previous.settings, standingInstructions: saved.text || undefined } } : previous,
      )
      setStandingInstructionsDraft(null)
      instructionsMissed = missed.length > 0
      setStandingInstructionsMissed(instructionsMissed ? { lines: missed } : null)
    }
    const { works, canvasProjects } = chatTransfer ? await importWorks(preview) : {}
    if (!current()) return null
    // 导进来的画布项目里生成的作品也进了作品库，创作页同样要重读。
    const needsReload = (works?.kind === 'done' && works.added) || (canvasProjects?.kind === 'done' && canvasProjects.added)
    const deferred = needsReload && await chatTransfer?.reloadCreate(current) === false
    if (!current()) return null
    const message = dataTransferImportMessage({
      fileConversations: conversations.length,
      filePhrases: filePhrases.length,
      fileVideos: videoProjects.length,
      fileWorks: preview.works ? worksCount(preview.works) : 0,
      fileCanvasProjects: preview.canvasProjects?.count ?? 0,
      added,
      updated,
      skipped,
      ...(phrases ? { phrases } : {}),
      videosAdded,
      videosSkipped,
      ...(works ? { works } : {}),
      ...(canvasProjects ? { canvasProjects } : {}),
      signedIn: Boolean(chatTransfer),
      settingsChanged: Boolean(patch) || anonymousUsage !== undefined || instructions !== undefined,
      ...(instructionsMissed ? { standingInstructionsMissed: true } : {}),
    })
    return deferred ? `${message}创作页仍有任务或内容尚未保存，暂未刷新。` : message
  }
  // 画布项目跟作品走同一次导入：要从「作品」里拿回项目生成的作品，空间也是一起估的。
  const importWorks = async (
    preview: DataTransferImportPreview,
  ): Promise<{ works?: DataTransferWorksOutcome; canvasProjects?: DataTransferCanvasProjectsOutcome }> => {
    const { works, canvasProjects: projects } = preview
    if (!works) return {}
    // 「画布项目」文件夹没有或读不出来：作品照导，项目那句单说。
    const projectsNotReady: DataTransferCanvasProjectsOutcome | undefined = projects && projects.state !== 'ready'
      ? projects.state === 'missing' ? { kind: 'missing' } : { kind: 'unreadable', count: projects.count }
      : undefined
    if (works.state !== 'ready') {
      const outcome: DataTransferWorksOutcome = works.state === 'missing' ? { kind: 'missing' } : { kind: 'unreadable', count: worksCount(works) }
      return { works: outcome, ...(projectsNotReady ? { canvasProjects: projectsNotReady } : {}) }
    }
    setWorksBusy('import')
    try {
      const result = await api.importAppWorks(works.token)
      // 空间是跟作品一起估的：不够时项目一个没导（主进程不回项目的数）；项目导完以后作品才缺空间的，照报项目的数。
      const canvasProjects: DataTransferCanvasProjectsOutcome | undefined = projectsNotReady
        ?? (result.canvasProjects ? { kind: 'done', ...result.canvasProjects } : result.status === 'no-space' && projects ? { kind: 'no-space' } : undefined)
      const outcome: DataTransferWorksOutcome = result.status === 'no-space'
        ? { kind: 'no-space', neededBytes: result.neededBytes, availableBytes: result.availableBytes }
        : { kind: 'done', added: result.added, existing: result.existing, failed: result.failed }
      return { works: outcome, ...(canvasProjects ? { canvasProjects } : {}) }
    } finally {
      setWorksBusy(null)
    }
  }
  const importDone = (message: string | null) => {
    if (message) showToast(message, 'ok')
    return null
  }
  const startImport = () =>
    void operation.execute(
      'transfer-import',
      async () => {
        // 聊天在回复或出图就先不动，连文件也不让选（D41）。
        chatTransfer?.assertChatIdle()
        const current = importOwner.capture()
        const preview = await api.importAppData()
        if (!current() || !preview) return null
        // 作品这次能一起导进来，对话里的图片、视频才原样留着；否则换成一句说明，不留打不开的空格。
        const conversations = parseImportedConversations(preview.conversations, { withWorks: preview.works?.state === 'ready' })
        if (preview.conflictLabels.length) {
          setImportAsk({ preview, conversations })
          return null
        }
        return applyImport(preview, conversations, false)
      },
      importDone,
    )
  const finishImport = (overwrite: boolean) => {
    const ask = importAsk
    setImportAsk(null)
    if (!ask) return
    void operation.execute(
      'transfer-import',
      () => applyImport(ask.preview, ask.conversations, overwrite),
      importDone,
    )
  }
  // 导出的结果带「打开所在位置」，要给人点，照旧留在页顶。
  // 当前账号作品库里有作品时先问一句带不带（「搬作品改」）；量不出来就照旧只导聊天记录和设置，不拦导出。
  const [exportAsk, setExportAsk] = useState<DataTransferWorksSummary | null>(null)
  const exportData = async (includeWorks: boolean) => {
    const chat = chatTransfer ? await chatTransfer.exportChat({ withWorks: includeWorks }) : { conversations: [] }
    if (!includeWorks) return api.exportAppData(chat)
    setWorksBusy('export')
    try {
      return await api.exportAppData({ ...chat, includeWorks: true })
    } finally {
      setWorksBusy(null)
    }
  }
  const exportDone = (result: Awaited<ReturnType<typeof api.exportAppData>>) =>
    result
      ? {
          text: dataTransferExportMessage(result),
          revealPath: result.outputPath,
        }
      : null
  const startExport = () =>
    void operation.execute(
      'transfer-export',
      async () => {
        if (chatTransfer) {
          const works = await api.inspectAppWorks().catch(() => null)
          if (works && worksExportWorthAsking(works)) {
            setExportAsk(works)
            return null
          }
        }
        return exportData(false)
      },
      exportDone,
    )
  const finishExport = (includeWorks: boolean) => {
    setExportAsk(null)
    void operation.execute('transfer-export', () => exportData(includeWorks), exportDone)
  }
  // 设置里两个 Claude Code 开关不走 saveSettings：主进程先对齐 Claude Code 的配置（先做一份备份）再记开关，
  // 改配置失败就不记、页顶出红条；做成了按主进程实际做了什么弹一句。
  const switchClaudeToggle = (
    name: string,
    field: 'claudeWritesInsideProject' | 'claudeHidesCommitAttribution',
    call: () => Promise<ClaudeToggleResult>,
    notice: (result: ClaudeToggleResult) => ClaudeToggleNotice,
  ) =>
    void operation.execute(
      name,
      async () => {
        const result = await call()
        resource.setData((previous) =>
          previous ? { ...previous, settings: { ...previous.settings, [field]: result.enabled } } : previous,
        )
        return result
      },
      (result) => {
        const shown = notice(result)
        flashAutoSaved()
        showToast(shown.text, shown.tone)
        return null
      },
    )
  const settings = resource.data?.settings
  // 行标题从注册表取（settingsItems），顶部搜索、页内搜索和这里说的是同一个名字。
  const row = (
    id: string,
    description: ReactNode,
    control: ReactNode,
    extra?: { badge?: ReactNode; wide?: boolean; testId?: string },
  ) => (
    <SettingRow
      key={id}
      anchor={id}
      title={settingsItemLabel(id)}
      description={description}
      control={control}
      badge={extra?.badge}
      wide={extra?.wide}
      testId={extra?.testId}
    />
  )
  // 要先读一次系统状态的那几项：读的那一下照常画开关、灰着点不了，不写字；没读到写
  // 「暂未获取」，页顶红条给「重新读取」；只有这台电脑真的没有这一项，才写「本机不可用」。
  const systemPending = (label: string) =>
    !systemApi ? (
      <Pill tone="neutral">本机不可用</Pill>
    ) : systemError ? (
      <Pill tone="neutral">暂未获取</Pill>
    ) : (
      <Switch
        checked={false}
        disabled
        aria-label={label}
        onChange={() => undefined}
      />
    )
  const relaunch = () =>
    void operation.execute(
      'relaunch',
      () => api.relaunchApp(),
      (started) => {
        if (!started) showToast('已取消重开', 'neutral')
        return null
      },
    )
  // 恢复默认外观：主题回到跟随系统、关掉高对比度，缩放、大字、减少动画回到装好时的样子。
  // 大字也按这台电脑装好时的样子：Windows 文本大小调大了的，装好时 D81 替他开着，恢复后也开着（X-2）。
  // 显卡加速不算外观，改了要重开软件，这里不动它。
  // 缩放、大字、减少动画存在设置文件里，先存，不等系统界面设置：那份读不出来（深查 DM-3，文件坏了）时
  // 原来第一步就报「系统设置尚未准备好。」，后面三样一样都没恢复（X-8）。系统界面设置没读到时只跳过
  // 主题和高对比度两项，同这一页的高对比度开关和主题「跟随系统」：没读到就点不了。
  const restoreAppearance = () =>
    void operation.execute(
      'save:restore-appearance',
      async () => {
        const saved = await update(
          {
            uiScale: 'auto',
            largeText: resource.data?.capabilities.largeTextByDefault === true,
            reducedMotion: false,
            ...(systemApi ? {} : { theme: 'light' as const }),
          },
          'restore-appearance',
          { quiet: true },
        )
        if (systemApi && systemState) {
          setSystemState(await systemApi.setThemePreference('system'))
          setSystemState(await systemApi.setHighContrast(false))
        }
        if (saved) flashAutoSaved()
        return saved
      },
      (saved) => (saved ? '已恢复默认外观' : null),
    )
  // 每一行按 settingsItems 的 id 放在这里，分组页和页内搜索取的是同一份；这台电脑没有的行不放。
  // 三张卡（批09，原来是三个独立页面）各读各的，不等设置读回来：设置读不到时更新、备份、加速照样有地方点，
  // 托盘、通知、错误框跳过来也不会落空。
  const views: Partial<Record<string, ReactNode>> = {
    // 原来的游戏加速页；没有加速的电脑（Linux）没有这张卡。
    acceleration: accelerationAvailable && accelerationCard ? accelerationCard(active !== false) : undefined,
    // 原来的备份页：切到这一组时新挂上、读一次；设置页从别的页回来时再读一次。
    backups: (
      <BackupCard
        key="backups"
        api={api}
        active={active}
        navigate={navigate}
        onRestored={onBackupRestored}
        installedProviders={installedProviders}
        reloadSignal={backupsRevision}
      />
    ),
    // 星芒占用空间（D100）：切到这一组时新挂上、算一次；清掉旧备份后叫上面那张备份卡重读。
    storage: <StorageCard key="storage" api={api} active={active} onBackupsCleaned={() => setBackupsRevision((value) => value + 1)} />,
    // 手机遥控 Codex：不读设置，自己向主进程要状态。
    // 原来的更新页。两个开关不在卡上再摆一份，就是下面那两行。
    version: (
      <VersionCard
        key="version"
        api={api}
        navigate={navigate}
        autoUpdate={(settings ?? appSettings)?.autoUpdate !== false}
        packageSite={packageSite}
      />
    ),
  }
  if (settings) {
    const themeOptions: Array<{ value: ThemeCardValue; disabled?: boolean }> = [
      { value: 'light' },
      { value: 'dark' },
    ]
    if (systemApi) themeOptions.unshift({ value: 'system', disabled: !systemState })
    const notificationsOff = settings.desktopNotifications === false
    Object.assign(views, {
      theme: row(
        'theme',
        null,
        <ThemeCards
          testId="settings-theme"
          options={themeOptions}
          value={systemState?.preferences.themePreference ?? settings.theme}
          onChange={(theme) => {
            if (systemApi)
              void operation.execute(
                'save:theme',
                async () =>
                  setSystemState(await systemApi.setThemePreference(theme)),
                toasted('主题偏好已保存', true),
              )
            else if (theme !== 'system') void update({ theme }, 'theme')
          }}
        />,
        { wide: true },
      ),
      'ui-scale': row(
        'ui-scale',
        null,
        <Segment
          options={[
            { value: 'auto', label: '自动' },
            { value: '90', label: '90%' },
            { value: '100', label: '100%' },
            { value: '110', label: '110%' },
          ]}
          value={settings.uiScale ?? 'auto'}
          onChange={(uiScale) => {
            if (
              uiScale === 'auto' ||
              uiScale === '90' ||
              uiScale === '100' ||
              uiScale === '110'
            )
              void update({ uiScale }, 'ui-scale')
          }}
        />,
      ),
      'large-text': row(
        'large-text',
        '把说明文字和小字放大一号',
        <Switch
          checked={Boolean(settings.largeText)}
          onChange={(largeText) => void update({ largeText }, 'large-text')}
          aria-label="大字"
          testId="settings-large-text"
        />,
      ),
      'high-contrast': row(
        'high-contrast',
        systemState?.appearance.systemHighContrast
          ? '系统高对比度已开启；手动偏好会单独保留'
          : null,
        systemApi && systemState ? (
          <Switch
            aria-label="高对比度"
            checked={systemState.preferences.highContrast}
            disabled={Boolean(operation.busy)}
            onChange={(enabled) =>
              void operation.execute(
                'save:high-contrast',
                async () =>
                  setSystemState(await systemApi.setHighContrast(enabled)),
                toasted('高对比度偏好已保存', true),
              )
            }
          />
        ) : (
          systemPending('高对比度')
        ),
      ),
      'reduced-motion': row(
        'reduced-motion',
        null,
        <Switch
          checked={Boolean(settings.reducedMotion)}
          onChange={(reducedMotion) => void update({ reducedMotion }, 'reduced-motion')}
          aria-label="减少动画"
        />,
      ),
      'hardware-acceleration': (
        <Fragment key="hardware-acceleration">
          {row(
            'hardware-acceleration',
            resource.data?.capabilities.displayCompat === 'auto'
              ? '显卡驱动近期多次出现异常，本次已临时改用兼容显示模式。界面出现黑屏、花屏、闪烁或启动后闪退时，请关闭此项'
              : '界面出现黑屏、花屏、闪烁或启动后闪退时，请关闭此项',
            <Switch
              checked={settings.hardwareAcceleration !== false}
              onChange={(hardwareAcceleration) =>
                void update({ hardwareAcceleration }, 'hardware-acceleration').then((saved) => {
                  if (saved) setDisplayRelaunch(true)
                })
              }
              aria-label="使用显卡加速显示"
              testId="settings-hardware-acceleration"
            />,
            { badge: '重开后生效' },
          )}
          {displayRelaunch && (
            <Notice
              tone="neutral"
              title="显示方式已更新"
              body="重开星芒后生效。"
              testId="settings-display-relaunch"
              actions={
                <>
                  <Button
                    size="sm"
                    variant="primary"
                    testId="settings-display-relaunch-now"
                    disabled={Boolean(operation.busy)}
                    onClick={relaunch}
                  >
                    现在重开
                  </Button>
                  <Button
                    size="sm"
                    testId="settings-display-relaunch-later"
                    onClick={() => setDisplayRelaunch(false)}
                  >
                    稍后
                  </Button>
                </>
              }
            />
          )}
        </Fragment>
      ),
      'restore-appearance': row(
        'restore-appearance',
        null,
        <Button
          size="sm"
          variant="ghost"
          icon={RotateCcw}
          disabled={Boolean(operation.busy)}
          loading={operation.busy === 'save:restore-appearance'}
          onClick={restoreAppearance}
          testId="settings-restore-appearance"
        >
          恢复默认
        </Button>,
      ),
      'launch-at-login': row(
        'launch-at-login',
        systemState?.startup.note ?? launchAtLoginFallbackNote(isMac),
        systemApi && systemState?.startup.supported ? (
          <Switch
            aria-label="开机自动启动"
            checked={systemState.startup.requested}
            disabled={Boolean(operation.busy)}
            onChange={(enabled) =>
              void operation.execute(
                'save:launch-at-login',
                async () =>
                  setSystemState(await systemApi.setStartup(enabled)),
                () => {
                  flashAutoSaved()
                  return ''
                },
              )
            }
          />
        ) : systemState ? (
          <Pill tone="neutral">本机不可用</Pill>
        ) : (
          systemPending('开机自动启动')
        ),
      ),
      'close-behavior': row(
        'close-behavior',
        // Linux 的任务栏不一定有放托盘图标的地方（主进程先问过），没有就只能退出。
        // 没有游戏加速的电脑（Linux）不说加速。
        isLinux && resource.data && !resource.data.capabilities.tray
          ? '本机任务栏不支持显示星芒图标，关闭窗口将直接退出软件'
          : closeToTrayNote(isMac, accelerationAvailable),
        <Segment
          options={[
            { value: 'ask', label: '每次询问' },
            {
              value: 'tray',
              label: closeToTrayLabel(isMac),
              disabled: !resource.data?.capabilities.tray,
            },
            { value: 'quit', label: '直接退出' },
          ]}
          value={settings.closeBehavior ?? 'ask'}
          onChange={(closeBehavior) => {
            if (
              closeBehavior === 'ask' ||
              closeBehavior === 'tray' ||
              closeBehavior === 'quit'
            )
              void update({ closeBehavior }, 'close-behavior')
          }}
        />,
      ),
      'startup-diagnostics': row(
        'startup-diagnostics',
        null,
        <Switch
          checked={settings.runDiagnosticsOnStartup}
          aria-label="启动时检查环境"
          onChange={(runDiagnosticsOnStartup) =>
            void update({ runDiagnosticsOnStartup }, 'startup-diagnostics')
          }
        />,
      ),
      workspace: row(
        'workspace',
        '打开工具时进入此文件夹；工具将读写其中的文件，请选择可信任的文件夹',
        <div className="v2-business-control">
          <span className="v2-business-path">{settings.workspace}</span>
          <Button
            size="sm"
            icon={FolderOpen}
            onClick={() =>
              void operation.execute(
                'workspace',
                async () => {
                  const workspace = await api.chooseWorkspace()
                  // 带上 workspaceChosen：首页「打开」据此先进这里换的文件夹（Q1）。
                  if (workspace) await update({ workspace, workspaceChosen: true }, 'workspace')
                },
                '',
              )
            }
          >
            更换
          </Button>
        </div>,
      ),
      'claude-write-boundary': row(
        'claude-write-boundary',
        '开启后，Claude Code 仅能在当前打开的文件夹中写入和修改文件，修改其他位置将被拒绝。其在终端中执行的命令不受此限制。',
        <Switch
          checked={settings.claudeWritesInsideProject === true}
          aria-label="仅允许 Claude Code 修改项目文件夹内的文件"
          testId="settings-claude-write-boundary"
          disabled={Boolean(operation.busy)}
          onChange={(enabled) =>
            switchClaudeToggle('save:claude-write-boundary', 'claudeWritesInsideProject', () => api.setClaudeWriteBoundary(enabled), claudeWriteBoundaryNotice)
          }
        />,
      ),
      'claude-commit-attribution': row(
        'claude-commit-attribution',
        '开启后，Claude Code 提交代码（git commit）和创建 PR 时，将不再在末尾添加 Claude 署名。',
        <Switch
          checked={settings.claudeHidesCommitAttribution === true}
          aria-label="Claude Code 提交代码时不署名"
          testId="settings-claude-commit-attribution"
          disabled={Boolean(operation.busy)}
          onChange={(hidden) =>
            switchClaudeToggle('save:claude-commit-attribution', 'claudeHidesCommitAttribution', () => api.setClaudeCommitAttribution(hidden), claudeCommitAttributionNotice)
          }
        />,
      ),
      'standing-instructions': row(
        'standing-instructions',
        '此处填写的要求将对 Claude Code、Codex、Grok 在所有文件夹中生效，例如：回答请尽量简洁；我从事外贸行业。',
        <StandingInstructionsField
          api={api}
          saved={settings.standingInstructions ?? ''}
          draft={standingInstructionsDraft}
          onDraft={setStandingInstructionsDraft}
          busy={Boolean(operation.busy)}
          missedAfterImport={standingInstructionsMissed}
          save={(run, done) =>
            void operation.execute(
              'save:standing-instructions',
              async () => {
                const result = await run()
                setStandingInstructionsMissed(null)
                resource.setData((previous) =>
                  previous
                    ? { ...previous, settings: { ...previous.settings, standingInstructions: result.text || undefined } }
                    : previous,
                )
                return result
              },
              (result) => {
                const text = done(result)
                if (text) showToast(text, 'ok')
                return null
              },
            )
          }
        />,
        { wide: true, testId: 'settings-standing-instructions' },
      ),
      'latest-cli': row(
        'latest-cli',
        '默认安装经星芒验证的推荐版本；开启后跟随官方最新版本，可能遇到尚未验证的问题',
        <Switch
          checked={settings.alwaysInstallLatestCli === true}
          aria-label="命令行工具始终安装最新版本"
          onChange={(alwaysInstallLatestCli) =>
            void update({ alwaysInstallLatestCli }, 'latest-cli')
          }
        />,
      ),
      ...Object.fromEntries(
        // 两套包各认一种账号、互不提对方（yoyo 2026-12-04）：只列这一套认的那种账号的线路。
        (packageSiteRead ? connectionRouteSettingsFor(accountSiteFor(packageSite)) : []).map((route) => [
          route.id,
          <RelayRouteRow
            key={route.id}
            route={route}
            settings={settings}
            disabled={pending > 0 || Boolean(operation.busy)}
            onChange={(patch) => void update(patch, route.id)}
          />,
        ]),
      ),
      'tool-route-restart-hints': row(
        'tool-route-restart-hints',
        '因连接失败切换线路后，已打开的工具需重新打开才会使用新线路。关闭后将不再弹出提示，仅在首页工具卡片上标注「需重开生效」。',
        <Switch
          checked={settings.toolRouteRestartHints !== false}
          aria-label="切换线路后提醒重新打开工具"
          testId="settings-tool-route-restart-hints"
          onChange={(toolRouteRestartHints) =>
            void update({ toolRouteRestartHints }, 'tool-route-restart-hints')
          }
        />,
      ),
      mirror: row(
        'mirror',
        '下载失败时可以换一个再试',
        <Segment
          options={[
            { value: 'auto', label: '自动判断' },
            { value: 'mirror-first', label: '国内镜像' },
            { value: 'official-first', label: '官方源' },
          ]}
          value={settings.mirrorPolicy ?? 'auto'}
          onChange={(mirrorPolicy) => {
            if (
              mirrorPolicy === 'auto' ||
              mirrorPolicy === 'mirror-first' ||
              mirrorPolicy === 'official-first'
            )
              void update({ mirrorPolicy }, 'mirror')
          }}
        />,
      ),
      proxy: row(
        'proxy',
        null,
        systemApi ? (
          <Button
            size="sm"
            icon={RefreshCw}
            loading={operation.busy === 'proxy'}
            onClick={readProxy}
          >
            查看
          </Button>
        ) : (
          <Pill tone="neutral">本机不可用</Pill>
        ),
      ),
      'network-check': row(
        'network-check',
        null,
        <Button
          size="sm"
          icon={HeartPulse}
          onClick={() => navigate?.('health', networkDiagnosticCode)}
          testId="settings-network-health"
        >
          前往检查
        </Button>,
      ),
      certificate: row(
        'certificate',
        '公司网络要求装证书才能上网、装工具报证书错误时，到检查页看「安全证书」那一项',
        <Button
          size="sm"
          icon={HeartPulse}
          onClick={() => navigate?.('health', certificateDiagnosticCode)}
          testId="settings-certificate-health"
        >
          前往检查
        </Button>,
      ),
      // 「发测试通知」并进了桌面通知这一行：总开关关着时发不出去，按钮跟着灰。
      'desktop-notifications': row(
        'desktop-notifications',
        '新版本下载好的提醒也归它管',
        <>
          <Button
            size="sm"
            variant="ghost"
            icon={Zap}
            disabled={
              !systemApi ||
              notificationsOff ||
              !resource.data?.capabilities.notifications
            }
            loading={operation.busy === 'test-notification'}
            onClick={() =>
              systemApi &&
              void operation.execute(
                'test-notification',
                async () => {
                  const result = await systemApi.testNotification()
                  if (result === 'disabled')
                    throw new Error('请先开启桌面通知。')
                  if (result === 'unsupported')
                    throw new Error('本机当前无法显示系统通知。')
                },
                testNotificationHandedOff,
              )
            }
          >
            发测试通知
          </Button>
          <Switch
            checked={!notificationsOff}
            disabled={!resource.data?.capabilities.notifications}
            aria-label="桌面通知"
            onChange={(desktopNotifications) =>
              void update({ desktopNotifications }, 'desktop-notifications')
            }
          />
        </>,
      ),
      ...Object.fromEntries(
        notificationOptions
          .filter((option) => option.value !== 'acceleration' || accelerationAvailable)
          .map((option) => [
            notificationSettingsItemId(option.value),
            row(
              notificationSettingsItemId(option.value),
              option.description,
              systemApi && systemState ? (
                <Switch
                  aria-label={`${option.label}通知`}
                  checked={
                    systemState.preferences.notifications?.[option.value] ??
                    true
                  }
                  disabled={notificationsOff || Boolean(operation.busy)}
                  onChange={(enabled) =>
                    void operation.execute(
                      `save:${notificationSettingsItemId(option.value)}`,
                      async () =>
                        setSystemState(
                          await systemApi.setNotificationPreference(
                            option.value,
                            enabled,
                          ),
                        ),
                      toasted('通知偏好已保存', true),
                    )
                  }
                />
              ) : (
                systemPending(`${option.label}通知`)
              ),
            ),
          ]),
      ),
      // 没登录时聊天记录带不走（按账号分开存），标题只说「导出设置」。
      transfer: (
        <SettingRow
          key="transfer"
          anchor="transfer"
          title={chatTransfer ? settingsItemLabel('transfer') : '导出设置'}
          description={worksBusy === 'export' ? worksExportingText : worksBusy === 'import' ? worksImportingText : chatTransfer ? '文件中不含密码和密钥，在新电脑上登录即可' : '登录后导出可包含聊天记录'}
          control={
            <Button
              size="sm"
              icon={Download}
              disabled={Boolean(operation.busy)}
              onClick={startExport}
              testId="settings-transfer-export"
            >
              导出
            </Button>
          }
        />
      ),
      'transfer-import': row(
        'transfer-import',
        null,
        <Button
          size="sm"
          icon={FolderOpen}
          disabled={Boolean(operation.busy)}
          onClick={startImport}
          testId="settings-transfer-import"
        >
          导入
        </Button>,
      ),
      'crash-reporting': row(
        'crash-reporting',
        '出错或无响应时，将错误信息、版本和系统信息发送至海外错误收集服务；不包含账号、密钥、文件路径和对话内容',
        <Switch
          aria-label="自动发送错误报告"
          checked={settings.crashReporting !== false}
          onChange={(enabled) => void update({ crashReporting: enabled }, 'crash-reporting')}
        />,
      ),
      // 没碰过 = 开（主进程 usage-stats.ts）；本机只有客户亲手点过才存值。
      'usage-stats': row(
        'usage-stats',
        '每天最多发送一次版本、操作系统、已安装工具及安装更新结果；不包含账号、密钥、文件路径、对话内容及设备标识',
        systemApi && systemState ? (
          <Switch
            aria-label="匿名使用统计偏好"
            checked={systemState.preferences.privacy?.anonymousUsage !== false}
            disabled={Boolean(operation.busy)}
            onChange={(enabled) =>
              void operation.execute(
                'save:usage-stats',
                async () =>
                  setSystemState(
                    await systemApi.setPrivacyPreference(
                      'anonymousUsage',
                      enabled,
                    ),
                  ),
                toasted(enabled ? '已打开，每天最多发一次匿名使用情况' : '已关闭，不再发送使用情况', true),
              )
            }
          />
        ) : (
          systemPending('匿名使用统计偏好')
        ),
      ),
      logs: row(
        'logs',
        null,
        <>
          <Button
            size="sm"
            icon={FolderOpen}
            onClick={() =>
              void operation.execute(
                'directory',
                () => api.openRuntimeLogDirectory(),
                '',
              )
            }
          >
            打开日志文件夹
          </Button>
          <Button
            size="sm"
            icon={FileText}
            onClick={() => navigate?.('feedback', 'log')}
          >
            查看运行日志
          </Button>
        </>,
      ),
      // 协议两个账号共用一份：交给 App 里欢迎页、登录框用的那个弹窗读（固定读星芒账号那一份、按排版显示、
      // 有「重新读取」）。设置页以前自己按当前账号读，历史账号那边没有协议，点了只报「当前账号暂不支持此功能」。
      legal: openLegal ? row(
        'legal',
        null,
        <>
          <Button size="sm" onClick={() => openLegal('user-agreement')} testId="settings-legal-user-agreement">
            用户协议
          </Button>
          <Button size="sm" onClick={() => openLegal('privacy-policy')} testId="settings-legal-privacy-policy">
            隐私政策
          </Button>
        </>,
      ) : undefined,
      'update-check': row(
        'update-check',
        null,
        <Switch
          checked={settings.checkUpdatesOnStartup}
          aria-label="启动时检查新版本"
          onChange={(checkUpdatesOnStartup) =>
            void update({ checkUpdatesOnStartup }, 'update-check')
          }
        />,
        { testId: 'updates-check-on-startup' },
      ),
      'auto-update': resource.data?.update?.autoUpdateSupported
        ? row(
            'auto-update',
            autoUpdateSettingDescription(resource.data.update.installMethod, resource.data.update.installNeedsAdminPassword),
            <Switch
              testId="settings-auto-update"
              checked={settings.autoUpdate !== false}
              aria-label="自动下载更新"
              onChange={(autoUpdate) => void update({ autoUpdate }, 'auto-update')}
            />,
            { testId: 'updates-auto-update' },
          )
        : undefined,
      shortcuts: row(
        'shortcuts',
        null,
        <Button
          size="sm"
          icon={BookOpen}
          onClick={() => setShortcuts(true)}
        >
          查看
        </Button>,
      ),
      guide: (
        <OnboardingGuideRow
          key="guide"
          openGuide={openGuide ?? (() => navigate?.('tutorial'))}
        />
      ),
      tour: replayTour ? <OnboardingTourRow key="tour" replayTour={replayTour} /> : undefined,
      [isMac ? 'uninstall-app' : 'uninstall']: (
        <AppUninstallRow
          key="uninstall"
          api={api}
          isMac={isMac}
          isLinux={isLinux}
        />
      ),
    })
  }
  const shown = (item: SettingsItem) => views[item.id] !== undefined
  const searching = search.trim().length > 0
  // App 要知道人是不是就在「版本更新」：在的话更新气泡不再说版本卡上写着的同一件事。
  useEffect(() => { onSettingsGroupChange?.(searching ? null : group) }, [group, searching, onSettingsGroupChange])
  // 整张卡的那几项（游戏加速、工具配置备份、版本卡）单独摆，外面包一层带 data-anchor 的，顶部搜索翻得过去。
  const cardSlot = (item: SettingsItem) => (
    <div key={item.id} className="v2-settings-card-slot" data-anchor={item.id}>{views[item.id]}</div>
  )
  const hits = settings && searching ? searchSettingsItems(search).filter(shown) : []
  // 小标题右边的那句、卡片上面的那条：桌面通知关着时提醒项都不会响；线路存好了要重开才用上。
  const sectionNotes: Partial<Record<SettingsSectionId, ReactNode>> = {
    reminders: settings?.desktopNotifications === false ? '桌面通知已关闭，以下提醒均不会显示' : undefined,
    routes: '仅影响当前账号服务的连接线路',
  }
  const sectionLeads: Partial<Record<SettingsSectionId, ReactNode>> = settings
    ? {
        routes: (
          <RelayRouteRestartNotice
            settings={settings}
            disabled={pending > 0 || Boolean(operation.busy)}
            onRestart={relaunch}
          />
        ),
      }
    : {}
  function openGroup(value: SettingsGroupId) {
    setSearch('')
    setGroup(value)
    clearAutoSaved()
    setSaveFailure(null)
    if (operation.error) operation.clearDisplayed()
  }
  let content: ReactNode = (
    <Card>
      <div className="v2-settings-status">
        <p role="status">{resource.error ? '设置暂时无法获取' : '正在读取设置…'}</p>
        {resource.error && (
          <Button size="sm" icon={RefreshCw} onClick={() => void resource.reload()} testId="settings-fallback-retry">
            重新读取
          </Button>
        )}
      </div>
    </Card>
  )
  if (settings && searching) {
    // 搜出来的行就地能改，小标题那一句和卡片上面那条也得跟着：线路改完要在这儿就能「现在重开」，
    // 桌面通知关着时提醒项为什么是灰的也要说。同一个小标题下搜出好几行时只在第一行上面放一次。
    const shownSections = new Set<SettingsSectionId>()
    const groupLink = (item: SettingsItem) => (
      <button type="button" className="v2-link-button" onClick={() => openGroup(item.group)}>
        {settingsGroups.find((entry) => entry.value === item.group)?.label}
      </button>
    )
    const hit = (item: SettingsItem) => {
      const section = item.section && !shownSections.has(item.section) ? item.section : undefined
      if (section) shownSections.add(section)
      const note = section ? sectionNotes[section] : undefined
      const lead = section ? sectionLeads[section] : undefined
      return (
        <Fragment key={item.id}>
          <div className="v2-settings-hit">
            {groupLink(item)}
            {note && <span>{note}</span>}
          </div>
          {lead && <div className="v2-settings-hit-lead">{lead}</div>}
          {views[item.id]}
        </Fragment>
      )
    }
    // 挨着的几行照旧装进同一张卡；整张卡的那一项自己摆，组名写在卡上面。
    const segments: SettingsItem[][] = []
    for (const item of hits) {
      const last = segments[segments.length - 1]
      if (last && !item.card && !last[0].card) last.push(item)
      else segments.push([item])
    }
    content = hits.length ? (
      <div className="v2-settings-results" data-testid="settings-search-results">
        {segments.map((segment) =>
          segment[0].card ? (
            <section key={segment[0].id} className="v2-settings-block">
              <div className="v2-settings-section">{groupLink(segment[0])}</div>
              {cardSlot(segment[0])}
            </section>
          ) : (
            <Card key={segment[0].id} padding="none">{segment.map(hit)}</Card>
          ),
        )}
      </div>
    ) : (
      <div className="v2-settings-empty" data-testid="settings-search-empty">
        <h3>未找到相关设置</h3>
        <p>请尝试其他关键词，如「托盘」「镜像」「快捷键」。</p>
      </div>
    )
  } else if (settings || resource.error) {
    // 设置没读到时只摆这一组里的那张卡（如果有），上面照旧写「设置暂时无法获取」、给「重新读取」。
    const blocks = buildSettingsBlocks(group, settingsItems.filter((item) => shown(item) && (Boolean(settings) || item.card === true)))
    const groupContent = blocks.map((block, index) => (
      <section key={block.section?.value ?? `rows-${index}`} className="v2-settings-block">
        {block.section && (
          <div
            className="v2-settings-section"
            data-testid={block.section.value === 'reminders' ? 'settings-notification-kinds' : undefined}
          >
            <h3>{block.section.label}</h3>
            {sectionNotes[block.section.value] && <span>{sectionNotes[block.section.value]}</span>}
          </div>
        )}
        {block.section && sectionLeads[block.section.value]}
        {block.items[0].card ? cardSlot(block.items[0]) : <Card padding="none">{block.items.map((item) => views[item.id])}</Card>}
      </section>
    ))
    content = settings ? groupContent : <>{content}{groupContent}</>
  }
  // 某一项没存上（update，或名字带 save: 的动作）：红条点名是哪一项。别的动作没做成照原话说。
  const failedItem = saveFailure ? saveFailure.item : operation.failed.startsWith('save:') ? operation.failed.slice(5) : undefined
  function reread() {
    if (resource.error) void resource.reload()
    if (systemError) {
      setSystemError('')
      setSystemAttempt((value) => value + 1)
    }
  }
  const ActiveGroupIcon = settingsGroupIcons[group]
  return (
    <section
      ref={pageRef}
      className="v2-page"
      data-page-id="settings"
      data-testid="page-settings"
    >
      <div className="v2-settings-failure">
        <ResultNotice
          lead={failedItem ? `「${settingsItemLabel(failedItem)}」未保存：` : undefined}
          error={saveFailure?.message || operation.error}
          detail={saveFailure ? undefined : operation.detail}
          // 红条上是「导出聊天记录和设置」没存进去时，按换个位置再存说，不说安装目录（D16）。
          target={!saveFailure && operation.failed === 'transfer-export' ? 'export' : undefined}
        />
      </div>
      <PageHead title="设置" lead={settingsPageLead} />
      {/* 读不到的是设置本身或系统状态时，红条右边给「重新读取」。 */}
      <ResultNotice
        error={resource.error || systemError}
        detail={resource.error ? resource.detail : undefined}
        message={operation.revealPath ? operation.message : undefined}
        revealPath={operation.revealPath || undefined}
        onReveal={(path) => api.revealExportedFile(path)}
        retry={{ label: '重新读取', onClick: reread }}
      />
      <div className="v2-business-settings-grid">
        <div className="v2-settings-side">
          <SearchInput
            value={search}
            onChange={setSearch}
            label="搜索设置"
            placeholder="搜索设置"
            testId="settings-search"
          />
          <nav
            className="v2-business-subnav"
            role="tablist"
            aria-label="设置分组"
            aria-orientation="vertical"
          >
            {settingsGroups.map((item, index) => {
              const Icon = settingsGroupIcons[item.value]
              const selected = !searching && group === item.value
              // 左栏的点：版本更新有新版本、网络加速正在加速。提示挂在整个组名上，鼠标停哪儿都看得到。
              const dot = item.value === 'about' && updateAvailable
                ? '有新版本'
                : item.value === 'network' && accelerating
                  ? '加速中'
                  : ''
              return (
                <button
                  key={item.value}
                  id={`v2-settings-${item.value}`}
                  role="tab"
                  type="button"
                  aria-selected={selected}
                  aria-controls="v2-settings-panel"
                  tabIndex={group === item.value ? 0 : -1}
                  className={selected ? 'is-active' : ''}
                  title={dot || undefined}
                  onClick={() => openGroup(item.value)}
                  onKeyDown={(event) => {
                    let target = index
                    if (event.key === 'ArrowDown')
                      target = (index + 1) % settingsGroups.length
                    else if (event.key === 'ArrowUp')
                      target =
                        (index + settingsGroups.length - 1) % settingsGroups.length
                    else if (event.key === 'Home') target = 0
                    else if (event.key === 'End') target = settingsGroups.length - 1
                    else return
                    event.preventDefault()
                    openGroup(settingsGroups[target].value)
                    document
                      .getElementById(`v2-settings-${settingsGroups[target].value}`)
                      ?.focus()
                  }}
                >
                  <Icon size={15} aria-hidden="true" />
                  <span>{item.label}</span>
                  {dot && <i className={item.value === 'network' ? 'v2-settings-nav-dot is-ok' : 'v2-settings-nav-dot'} aria-hidden="true" />}
                </button>
              )
            })}
          </nav>
        </div>
        <div
          role={searching ? undefined : 'tabpanel'}
          id="v2-settings-panel"
          aria-labelledby={searching ? undefined : `v2-settings-${group}`}
          className="v2-settings-panel"
        >
          {/* 「正在保存更改…」与 1.8s「已自动保存 ✓」微胶囊挂在组名右侧，不单独占行，保存时页面零抖动。 */}
          <div className="v2-settings-panel-head">
            <span className="v2-settings-head-icon" aria-hidden="true">
              {searching ? <Search size={15} /> : <ActiveGroupIcon size={15} />}
            </span>
            <h2>{searching ? `搜索「${search.trim()}」` : settingsGroups.find((item) => item.value === group)?.label}</h2>
            <span className="v2-settings-head-status">
              {pending > 0 ? (
                <span role="status">正在保存更改…</span>
              ) : !searching && autoSaved?.group === group ? (
                <span key={autoSaved.tick} className="v2-settings-autosaved" role="status" data-testid="settings-autosaved">
                  <span>已自动保存</span>
                  <Check size={12} strokeWidth={2.6} aria-hidden="true" />
                </span>
              ) : null}
            </span>
          </div>
          {settings && searching && <p className="v2-settings-panel-lead">找到 {hits.length} 项，可直接在此修改</p>}
          {content}
        </div>
      </div>
      <Dialog
        open={Boolean(importAsk)}
        title="是否使用文件中的设置？"
        onClose={() => setImportAsk(null)}
        footer={
          <>
            <Button onClick={() => setImportAsk(null)}>取消导入</Button>
            <Button
              onClick={() => finishImport(false)}
              testId="settings-transfer-keep"
            >
              保留本机设置
            </Button>
            <Button
              variant="primary"
              onClick={() => finishImport(true)}
              testId="settings-transfer-overwrite"
            >
              使用文件中的设置
            </Button>
          </>
        }
      >
        <p>
          以下设置在本机已修改，与文件中的不同：
          {importAsk?.preview.conflictLabels.join('、')}。
        </p>
        <p>其他设置和聊天记录将正常导入，不受此选择影响。</p>
      </Dialog>
      <Dialog
        open={Boolean(exportAsk)}
        title={exportAsk ? worksExportTitle(exportAsk) : ''}
        onClose={() => setExportAsk(null)}
        footer={
          <>
            <Button onClick={() => setExportAsk(null)} testId="settings-transfer-works-cancel">取消</Button>
            <Button
              onClick={() => finishExport(false)}
              testId="settings-transfer-works-skip"
            >
              仅导出聊天记录和设置
            </Button>
            <Button
              variant="primary"
              onClick={() => finishExport(true)}
              testId="settings-transfer-works-include"
            >
              导出全部
            </Button>
          </>
        }
      >
        <p data-testid="settings-transfer-works-summary">{exportAsk ? worksExportQuestion(exportAsk) : ''}</p>
        <p>{exportAsk ? worksExportNoteFor(exportAsk) : ''}</p>
      </Dialog>
      <Dialog
        open={shortcuts}
        title="快捷键"
        onClose={() => setShortcuts(false)}
        testId="settings-shortcuts-dialog"
        footer={<Button variant="primary" onClick={() => setShortcuts(false)}>知道了</Button>}
      >
        {shortcutRows(currentWindowOs()).map((entry) => (
          <ListRow key={entry.label} title={entry.label} meta={<kbd className="v2-shortcut-keys">{entry.keys}</kbd>} />
        ))}
      </Dialog>
    </section>
  )
}
