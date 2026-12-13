import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { BookOpen, Download, ListChecks, MessageSquare, RotateCcw, Zap } from 'lucide-react'
import { flushSync } from 'react-dom'
import type { AccountSessionState, AccountSourceSwitchResult, AccountSourceTarget, ExternalToolId, LegalDocumentKind, XingmangApi } from '../../electron/ipc-contract'
import { resolveRelaySite } from '../../electron/relay-sites'
import { appReleaseDownloadUrlFor } from '../../electron/app-download-page'
import type { RemoteFeatureId } from '../../electron/remote-features'
import { Shell as AppFrame } from './features/shell/Shell'
import { createChatTransfer } from './features/chat/transfer'
import { answerHistoryFlushRequests } from './features/chat/storage'
import { OnlineStatusContext } from './features/shell/useOnlineStatus'
import { buildEnvironmentStatus, environmentJobsFinished, markDiagnosticsStale, useDiagnosticsCounts } from './features/app/environment-status'
import { createAppApi } from './features/app/api'
import { AuthFlow, LegalDocument, Splash, StartGuide, Welcome, createAuthApi, packageAccountCopy, guideFolderFields, guideOfficialLoginRequired, isGuideToolRoute, type AuthMode, type GuideLanding, type GuideRoute, type GuideToolState, type LoginTarget, useGuideLaunch } from './features/auth'
import { AuthConnectionRoutes } from './features/app/AuthConnectionRoutes'
import { CommandConfirmationDialog } from './features/tools/CommandConfirmationDialog'
import { ConfigDialog } from './features/tools/ConfigDialog'
import { ExternalClientDialog } from './features/tools/ExternalClientDialog'
import { OfficialQuotaDialog } from './features/tools/OfficialQuotaDialog'
import { Home, homeWalletEmpty } from './features/tools/Home'
import { rescanFingerprint } from './features/tools/rescan-change'
import { workspaceChoiceChanged } from './features/tools/recent-workspaces'
import type { CommandTool } from './features/shell/command-search'
import { externalCcSwitchKeptExpired, externalClientReady, externalSetupAction, presentExternalClients, readExternalCcSwitchKept, visibleExternalClients, writeExternalCcSwitchKept } from './features/tools/external-model'
import { getSourceMarkerStorage } from './features/tools/source-marker'
import { presentAntigravity } from './features/tools/antigravity'
import { installedToolCount } from './features/tools/installed-count'
import { createToolsApi } from './features/tools/api'
import { logoutJobsNote } from './features/tools/launch-notice'
import { modelSwapConfirmLabel, modelSwapKeepLabel, modelSwapQuestion, modelSwapTitle } from './features/tools/model-check'
import { cliNeedsNodeToRun, nodeRuntimeReady } from './features/tools/runtime-readiness'
import { foreignKeyKind, isToolId, presentTools, providerFor, spacedName, toolInstallDirectory, toolUpdateOffer, type ToolId, type ToolSource } from './features/tools/model'
import { managedSwitchConfirmation } from './features/tools/managed-switch'
import { RestartReminder, RuntimeRestartDialog } from './features/tools/RuntimeRestartDialog'
import { getGuideStorage, readGuideProgress, type GuideProgress } from './features/auth/guide-progress'
import { guideJobProgress, installedToolSyncLabel, useToolbox } from './features/tools/useToolbox'
import { ManualUninstallDialog } from './features/tools/ManualUninstall'
import { CcSwitchExitFirstDialog, CcSwitchRestoredDialog, needsCcSwitchExitFirst } from './features/tools/cc-switch-restore'
import { AccountOperationContext, operationFailureFrom, dollars, userFacingErrorMessage } from './business-common'
import { rewriteKeyAction, operationTargetOf } from './operation-error'
import { autoUpdateBubbleBody, macDesktopTutorialTopic, settingsItemAvailable, updateBubbleTitle, updateFailureLabel, updateInstallActionLabel, updateSidebarEntry, updatesTutorialTopic, type SettingsItem } from './registry/business'
import { homeToolOrder, tools } from './registry/tools'
import { activeProviderIds } from '../../electron/catalog'
import { clientConnections } from './registry/clients'
import type { PageId } from './registry/pages'
import { Button, Confirm, Dialog, MotionRoot, Notice, Switch, ToastProvider, useToast, useReducedMotion } from './ui'
import { bridge as getBridge } from './bridge'
import { useLatestRequest } from './latest-request'
import { SavedAccounts } from './SavedAccounts'
import { logoutChatImageNote } from './chat-image-work'
import { accountSwitchNeedsAttention } from './account-switch-sync'
import { accountSources } from './features/auth/state'
import { AnnouncementCenter } from './features/shell/Announcement'
import { createAccelerationApi } from './features/acceleration/api'
import { useAcceleration } from './features/acceleration/useAcceleration'
import { useCodexRemoteActive } from './features/settings/codex-remote/useCodexRemoteActive'
import { useNetworkLocation } from './features/shell/useNetworkLocation'
import { latestNetworkLocation } from './features/shell/network'
import { platformApi } from './platform-api'
import { FailureBoundary } from './features/app/FailureBoundary'
import { lazyPanel, PanelReporter } from './features/app/lazy-panel'
import { PageLoading } from './features/app/PageLoading'
import { OperationErrorDialog, type OperationFailure } from './features/app/OperationErrorDialog'
import { NodeReplaceDialog } from './features/tools/NodeReplaceDialog'
import { UpdateInstallConfirm } from './features/settings/UpdateInstallDialog'
import { canReplaceNode } from './features/tools/node-replace'
import { StartupNotices } from './features/app/StartupNotices'
import { updateFailureTone, updateNeedsManualReinstall, updateOffersDownloadPage } from './features/app/update-retry'
import { RequiredUpdateGate } from './features/app/RequiredUpdateGate'
import { KnownIssueNotice, useKnownIssue } from './features/app/KnownIssueNotice'
import { MaintenanceNotice } from './features/app/MaintenanceNotice'
import { LaunchInstallNotice } from './features/app/LaunchInstallNotice'
import { readLocalPreference, writeLocalPreference } from './features/app/preferences'
import { currentWindowOs, windowOsFor } from './features/app/window-os'
import { rememberTourPending, rememberTourSeen, tourReplayPending } from './features/shell/tour-state'
import { SupportIdentity, buildSupportBundle, type SupportFailure } from './features/app/SupportIdentity'
import { accountOrigin, accountScope, accountSiteId, accountSupports, featureSiteId, sessionRestoreRetrying, sessionRestoring, sessionScope, siteIdForOrigin, visibleAccountTab } from './account-context'
import { accountReadErrorAction } from './features/app/account-read-error'
import { AccountBalanceContext, AccountSubscriptionContext, AccountBalanceSelect, useAccountBalanceSelector, useAccountBalanceStore, useUsableSubscription } from './features/app/balance-context'
import { AccountMoneyProvider, AccountMoneyView } from './features/app/account-money'
import { balanceDollars } from './features/app/balance-runway'
import { subscriptionSummaryText } from '../../electron/subscription-summary'
import { keyToolInstalled } from './features/account/account-center'
import { rewritableKeyProviders } from './features/tools/connection-check'
import { usePendingConfirmation } from './features/app/usePendingConfirmation'
import { useStartupChecks, useStartupNotices } from './features/app/useStartupNotices'
import { startupNoticesShown } from './features/app/startup-notice'
import { useAppBoot } from './features/app/useAppBoot'
import { useAppOnlineStatus } from './features/app/useAppOnlineStatus'
import { useAppNavigation } from './features/app/useAppNavigation'
import { useAccountBootstrap } from './features/app/useAccountBootstrap'
import { useRelayRouteSync, useToolRouteEvidence } from './features/app/useRelayRouteSync'
import { useAppearance } from './features/app/useAppearance'
import { useSupportContact } from './features/app/useSupportContact'
import { useToolUpdateNotice } from './features/app/useActivityNotices'
import { useUpdateBubble } from './features/app/useUpdateBubble'
import { useDeepLinks } from './features/app/useDeepLinks'
import { useFailureActions } from './features/app/useFailureActions'
import { useAccountSessionSync } from './features/app/useAccountSessionSync'
import { useAppEntryPoints } from './features/app/useAppEntryPoints'
import { usePageRestore, useRendererActivityReport } from './features/app/useRendererRelease'
import { useBackgroundWork } from './background-work'
import { useToolAccountActions } from './features/tools/useToolAccountActions'
import { useToolLaunch } from './features/tools/useToolLaunch'
import { useDesktopAppUpdate } from './features/tools/useDesktopAppUpdate'
import { isMacDesktopUpdate } from './features/tools/desktop-update'
import { useToolInstall } from './features/tools/useToolInstall'
import { installAccountGateNotice, resolveInstallAccountGate, type InstallAccountGate } from './features/tools/install-gate'
import { useAntigravityActions } from './features/tools/useAntigravityActions'
import { jobToolName } from './features/tools/tool-jobs'
import { resolveToolKeySyncFailure } from './features/tools/key-sync-failure'
import './business.css'

const BusinessPage = lazyPanel(
  () => import('./pages-business'),
  import.meta.glob<typeof import('./pages-business')>('./pages-business.tsx', { query: '?panel-retry' }),
  module => module.BusinessPage,
)
// 「创作」：聊天、画布、视频剪辑合成的一页（融合第 1 步），对话那一半还是 features/chat。
const CreatePage = lazyPanel(
  () => import('./features/create'),
  import.meta.glob<typeof import('./features/create')>('./features/create/index.ts', { query: '?panel-retry' }),
  module => module.CreatePage,
)
const AccelerationPage = lazyPanel(
  () => import('./features/acceleration/AccelerationPage'),
  import.meta.glob<typeof import('./features/acceleration/AccelerationPage')>('./features/acceleration/AccelerationPage.tsx', { query: '?panel-retry' }),
  module => module.AccelerationPage,
)
const pageLoading = <PageLoading />

/**
 * 新手引导只认四种来源，没有「被改过」这一档：引导讲的是怎么第一次连上，
 * 而被改过的前提是已经连过一次。这里按它原来对「来源未确认」的讲法折过去，
 * 引导的文案和按钮都不变。
 */
function guideSource(source: ToolSource): GuideToolState['source'] {
  if (source === 'missing') return 'none'
  // DeepSeek 开放平台在引导里就是「自己的密钥」：不扣当前账号余额，引导不另起一套说法。
  if (source === 'deepseek') return 'manual'
  return source === 'changed' ? 'unknown' : source
}

// 文案固定在主进程，渲染层只给一个事件编号；受设置里的桌面通知开关管。
function notifyAnnouncement(eventKey: string) {
  void platformApi()?.notifyActivity('announcement', eventKey).catch(() => undefined)
}

/**
 * 界面主组件只做两件事：把各块状态（features/app、features/tools 下的 use* hook）接到一起，
 * 再把它们摆成页面。哪一块的逻辑去对应的 hook 里找（#1070 第 8 步）。
 */
function RuntimeApp({ native, accelerationPreview = false }: { native: XingmangApi; accelerationPreview?: boolean }) {
  useReducedMotion()
  const app = useMemo(() => createAppApi(native), [native])
  const authApi = useMemo(() => createAuthApi(native), [native])
  const toolsApi = useMemo(() => createToolsApi(native), [native])
  // 「最近」这份列表由 toolsApi 缓存 60 秒（首页切来切去不再反复读盘）。作废缓存
  // 只是让下一次读真去读，首页当时可能正开着，所以同时递增一个版本号把它拉起来重读。
  const [recentRevision, setRecentRevision] = useState(0)
  const refreshRecent = useCallback(() => {
    toolsApi.invalidateRecent()
    setRecentRevision((value) => value + 1)
  }, [toolsApi])
  const toast = useToast()
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  // 账号一换就换一代：换账号、重新读账号、界面卸载都作废上一代。各处操作 capture() 记下点下去时
  // 是哪一代，结果回来先问还算不算数，上一个账号的结果不落到新账号头上。
  const accountEpoch = useLatestRequest()
  const [operationError, setOperationError] = useState<OperationFailure | null>(null)
  // tool 只是把「这次失败关系到哪个工具」记下来；具体目录在渲染那一刻从当时的
  // 快照里取，装完又失败的第二次点击才不会拿到上一次的旧路径。
  // 改用账号、重新写入密钥 这几件写的是配置文件，错误框按配置文件说（已知29）。
  const perform = useCallback(async function run(label: string, work: () => Promise<unknown>, tool?: ToolId): Promise<void> {
    setOperationError(null)
    try { await work() }
    catch (cause) {
      const target = operationTargetOf(label)
      setOperationError({ ...operationFailureFrom(cause, label), action: label, retry: () => void run(label, work, tool), ...(tool ? { tool } : {}), ...(target ? { target } : {}) })
    }
  }, [])
  // 帮助框「最近一次出错」：错误框关掉以后客户才想起来找客服，那时错误已经不在屏上了。
  const [lastFailure, setLastFailure] = useState<SupportFailure | null>(null)
  const [guide, setGuide] = useState(false)
  const { startupNotices, noteStartupCheck, showRouteRestartHint, dismissStartupNotice } = useStartupNotices(native, mounted)
  const { boot, bootError, retryBoot, settings, setSettings, platform, systemLabel, session, setSession, update, setUpdate, sessionEvents, restoredBoot } = useAppBoot({ native, app, noteStartupCheck, showRouteRestartHint, setLastFailure, setGuide })
  // 状态文件关掉的功能（remote-features.ts，G04）：主进程照它拦，这里照它把入口先说清、按钮先灰掉。
  const featuresOff: readonly RemoteFeatureId[] = update?.featuresOff ?? []
  const [workspaceEntered, setWorkspaceEntered] = useState(false)
  const [tourOpen, setTourOpen] = useState(false)
  // 引导最后一步点了「打开」：工具窗口这时在最前面，导览这一刻不弹，只记成待看。客户切回星芒
  //（窗口离开过再拿回焦点）或下次打开软件时，回到首页再接着弹（yoyo 2026-12-03「导览延后」）。
  const [tourDeferred, setTourDeferred] = useState(false)
  const [auth, setAuth] = useState<AuthMode | null>(null)
  // 登录框要预先对准的保存账号（#480）；只有「重新登录该账号」给，关框就清。
  const [authTarget, setAuthTarget] = useState<LoginTarget | null>(null)
  const [legal, setLegal] = useState<LegalDocumentKind | null>(null)
  const [configTool, setConfigTool] = useState<ToolId | null>(null)
  const [codexModelFilter, setCodexModelFilter] = useState<'all' | 'non-gpt'>('all')
  // 首页来源菜单点「DeepSeek 开放平台」进来的，配置框先选好那张卡。
  const [configSource, setConfigSource] = useState<'deepseek' | null>(null)
  const [externalClient, setExternalClient] = useState<ExternalToolId | null>(null)
  const openToolConfig = (tool: ToolId, source?: 'deepseek') => { setCodexModelFilter('all'); setConfigSource(source ?? null); setConfigTool(tool) }
  const [help, setHelp] = useState(false)
  const [accelerationHelp, setAccelerationHelp] = useState(false)
  const [switcher, setSwitcher] = useState(false)
  const [switcherBusy, setSwitcherBusy] = useState(false)
  // 配置弹窗里「查看 ChatGPT 账号额度」打开的那个（首页「…」里的那个由首页自己开）。
  const [officialQuotaOpen, setOfficialQuotaOpen] = useState(false)
  const [announcementOpen, setAnnouncementOpen] = useState(false)
  const [unread, setUnread] = useState(false)
  const [paymentReturn, setPaymentReturn] = useState<{ sequence: number; order: string | null }>()
  // Codex 桌面端打不开时错误框里那颗「立即重启」弹的确认框；Node.js 装完要重启的那个框另有一份状态。
  const [codexRestart, setCodexRestart] = useState(false)
  const requestComputerRestart = useCallback(() => setCodexRestart(true), [])
  // 首页一键切换账号来源之后 Codex 桌面端还开着：问一次要不要替用户重开，记下切到了哪边。
  const [switchRestartOffer, setSwitchRestartOffer] = useState<AccountSourceTarget | null>(null)
  const [ccSwitchReminder, setCcSwitchReminder] = useState(false)
  // CC Switch 转发方式接管的工具点了「一键恢复」：先请客户退出 CC Switch，点「继续恢复」才动手（先退再恢复）。
  const [ccSwitchExitFirst, setCcSwitchExitFirst] = useState<ToolId | null>(null)
  // Claude Desktop 被 CC Switch 接管时客户点过「保留当前配置」（桌面端接管），见 external-model.ts。
  const [externalCcSwitchKept, setExternalCcSwitchKept] = useState(() => readExternalCcSwitchKept(getSourceMarkerStorage()))
  // 首页提示区交出来的那一格和剩下的位置：公告、活动画进去，跟首页自己的提示一起最多两条。
  const [homeNoticeSlot, setHomeNoticeSlot] = useState<HTMLElement | null>(null)
  const [homeNoticeRoom, setHomeNoticeRoom] = useState(2)
  const rescanRequest = useLatestRequest()
  // 错误框里点了「更新 Node.js」：先问一次，确认后换完接着重做刚才失败的那一步。
  const [nodeReplace, setNodeReplace] = useState<{ retry?: () => void } | null>(null)
  const scope = sessionScope(session)
  // 装完工具同步 Key 要对的是「现在」的账号，安装闭包里那份会话还停在点安装那一刻（#1097）。
  const latestScope = useRef(scope)
  latestScope.current = scope
  // 引导里选「做图、做视频」时还没登录：先去登录。登好了引导会按新账号重开，所以记在这里，
  // 登好了直接算走完、进视频剪辑页；登录框关掉没登就作罢。
  const guideCreateAfterLogin = useRef(false)
  const pendingGuide = useRef<GuideProgress | null>(null)
  const [resumeGuide, setResumeGuide] = useState<{ scope: string; progress: GuideProgress } | null>(null)
  // 只传页面位置，不把游客的点击当成写入新账号的授权。新向导挂载后即消费。
  useEffect(() => { if (resumeGuide) setResumeGuide(null) }, [resumeGuide])
  function authenticateGuide(mode: AuthMode, progress: GuideProgress) {
    pendingGuide.current = progress
    setAuth(mode)
  }
  // 开机账号恢复超过了启动画面的等待上限：先进首页，按正在恢复的账号显示，
  // 恢复结束再补读一次配置（见 useAccountSessionSync）。
  const restoring = sessionRestoring(session)
  const restoreRetrying = sessionRestoreRetrying(session)
  // 两套包各认一种账号（yoyo 2026-12-04）：认哪种、能不能注册。本机存着另一种账号时主进程不恢复它，这里照平常显示欢迎页。
  const packageAccounts = packageAccountCopy(platform?.packageSite)
  // 生成视频只有星芒账号有。没登录时按这套包认的账号算：历史站那套的引导里不给「生成图片和视频」，免得登上历史账号又说不支持。
  const videoAvailable = featureSiteId(session, packageAccounts.accountSite) !== 'solov-api'
  // 明确离线时会话可先于本机账号库返回。还不知有没有本站账号时，别先替游客扫一遍工具。
  const toolboxEnabled = boot === 'ready' && (session.authenticated || (restoring && !!session.restoring?.account) || guide || workspaceEntered)
  const toolbox = useToolbox(native, toolboxEnabled, scope)
  const accelerationApi = useMemo(() => createAccelerationApi(native), [native])
  // 没有网络加速的平台（platformCapabilitiesFor 的 acceleration，2026-10-30 下线以后是全部平台）：设置里的
  // 加速卡、搜索、领时长都不出现，也不去读加速状态。能力回来之前按没有算，免得先闪一下加速卡、白拉起加速辅助进程。
  const accelerationAvailable = platform !== null && platform.acceleration !== false
  const acceleration = useAcceleration(accelerationApi, session.authenticated && accelerationAvailable ? scope : null)
  const remoteActive = useCodexRemoteActive(native)
  const networkLocation = useNetworkLocation(native, acceleration.snapshot.state)
  // 根组件不订阅整份余额（R8）：以前每分钟一次的余额刷新要把整个界面重画三遍。这里只挑几样不常变的
  // （断网次数、订阅换算、引导里「钱包是 0」），侧栏和状态栏、首页余额卡、公告、个人中心各自去读。
  const balanceScope = session.authenticated ? scope : null
  const balanceStore = useAccountBalanceStore(native, balanceScope)
  // 买了订阅的客户钱包常是 0，请求扣的却是订阅：有能用的订阅时不再按钱包喊「余额不足」。
  const { source: subscriptionSource, subscription, subscriptionUnknown, refresh: refreshSubscription } = useUsableSubscription(native, session.authenticated && accountSupports(session, 'supportsSubscriptions') ? scope : null, balanceStore)
  const diagnosticsCounts = useDiagnosticsCounts()
  // 工具行上装、卸、换来源这类任务一收尾，状态栏那份检查结果就说不准了（已知6）。
  const previousJobs = useRef<readonly string[]>([])
  useEffect(() => {
    const current = Object.keys(toolbox.jobs)
    if (environmentJobsFinished(previousJobs.current, current)) markDiagnosticsStale()
    previousJobs.current = current
  }, [toolbox.jobs])
  const { offline, offlineNow, onlineStatus } = useAppOnlineStatus({ native, toast, authenticated: session.authenticated, balanceStore, mounted })
  const siteId = accountSiteId(session)
  const relaySite = resolveRelaySite(siteId)
  const avatarIdentity = session.account ? { origin: accountOrigin(session), userId: session.account.userId } : undefined
  const { subscriptionApplication, accountBootstrap, accountBootstrapRef, runAccountBootstrap, retryAccountBootstrap, rewriteAccountKeys, applySubscriptionToTools, followSessionChange, abandonAccountBootstrap, suppressRestore, settleToolKeyFailure } = useAccountBootstrap({
    native, settings, toast, toolbox, session, scope, siteId, boot, auth, offline, noteStartupCheck, mounted, accountEpoch, setAuth, setWorkspaceEntered, restoredBoot,
  })
  const { toolConfigConfirmed, keepCurrentToolConfig, switchToolAccount, repairToolHooks, repairBrokenToolConfig, confirmToolKeyWritten, finishConfigSave, commandConfirmation, answerCommandConfirmation } = useToolAccountActions({
    toolsApi, toolbox, toast, session, mounted, accountEpoch, configTool, setConfigTool, setAuth, setCcSwitchReminder, setSwitchRestartOffer, settleToolKeyFailure,
  })
  // 官方账号与手填密钥重写不动（重写流程本身会跳过它们），所以按钮按当前配置的
  // 来源决定给不给，而不是见到密钥层失败就画一颗出来。
  const rewritableKeys = useMemo(
    () => rewritableKeyProviders(session.authenticated ? toolbox.snapshot?.config : null),
    [session.authenticated, toolbox.snapshot?.config],
  )
  // 扩展三页按它挑默认显示哪个工具。还没检测完时给 undefined，页面先按旧行为选 Claude。
  // 已下线的工具（Gemini）装着也不算：扩展页不再显示它。
  const installedProviders = useMemo(() => {
    const clis = toolbox.snapshot?.system.clis
    return clis ? activeProviderIds.filter((id) => clis[id].installed) : undefined
  }, [toolbox.snapshot?.system.clis])
  // 只装了 Codex 桌面端时，扩展几页照样替 Codex 管外接工具和技能（桌面端和 CLI 读同一份配置）。
  const codexDesktopInstalled = toolbox.snapshot?.system.desktopApps.codex.installed
  const { chooseDisplayCompat, chooseCrashReporting, chooseUsageStats } = useStartupChecks({ native, app, boot, settings, setSettings, authenticated: session.authenticated, noteStartupCheck, perform, toast, mounted, restoredBoot, codexDesktopInstalled })
  // 平台能力回来之前沿用挂载前定下的系统，不能先按 Windows 写上去再改：欢迎页和
  // 启动页据此排顶栏，Mac 上那样第一帧就没给红黄绿按钮让位。
  const os = platform ? windowOsFor(platform.platform) : currentWindowOs()
  const guidePaused = useMemo(() => !guide && Boolean(readGuideProgress(getGuideStorage(), scope, os)), [guide, scope, os])
  const { changeUiScale, toggleTheme } = useAppearance({ native, app, boot, settings, setSettings, os, noteStartupCheck, perform, toast })
  const { qr, qrFallback, supportInput, supportIdentity, lastFailureLine, copySupportIdentity, openSupport, feedbackSupport } = useSupportContact({
    app, session, version: update?.currentVersion, os, platform, systemLabel, operationError, lastFailure, setLastFailure, perform, toast,
  })
  // 手动检测只比较这一次完整的三份结果，不能在慢卡片回来之前报「无变化」。
  async function rescanTools() {
    markRouteRecheck()
    const before = rescanFingerprint(toolbox.snapshot, toolbox.externalClients, toolbox.antigravity)
    const current = rescanRequest.begin()
    const epoch = accountEpoch.capture()
    refreshRecent()
    const [snapshot, clients, antigravity] = await Promise.all([
      toolbox.rescan(true).catch(() => undefined), toolbox.refreshExternal(true).catch(() => undefined), toolbox.refreshAntigravity(),
    ])
    if (!current() || !epoch() || !snapshot || !clients || !antigravity || antigravity.incomplete) return
    if (rescanFingerprint(snapshot, clients, antigravity) === before) toast.show('安装检查完成，工具和运行环境无变化', 'neutral')
  }
  const {
    page, setPage, chatScope, setChatScope, chatParametersPending, setChatParametersPending, createVideoPending, setCreateVideoPending, createLibraryPending, setCreateLibraryPending, visitedPages, settingsGroup, setSettingsGroup,
    accountTab, shownAccountTab, setShownAccountTab, tutorialTopic, settingsRequest, healthRequest, feedbackRequest,
    navigate, goBack, accountBackLabel, goBackFromAccount, resetNavigationHistory, searchTutorial, startCheck,
  } = useAppNavigation({ app, perform, toast, accelerationAvailable, restoring, restoreRetrying, authenticated: session.authenticated, scope, setAuth, setGuide })
  // 设置页的「重看界面导览」：回到首页立刻重播一遍，同时把「还没看完」记进本机，
  // 这样中途关掉软件下次还能接着看。
  const replayTour = useCallback(() => {
    rememberTourPending(scope)
    navigate('home')
    setTourOpen(true)
  }, [navigate, scope])
  const {
    modelSwap, restartDialog, setRestartDialog,
    cancelPendingLaunchDialogs, prepareToolLaunch, launch, requestLaunch, requestLaunchWhenFree, requestLaunchInLastWorkspace,
  } = useToolLaunch({ native, app, toolsApi, toolbox, toast, perform, settings, setSettings, platform, os, scope, mounted, accountEpoch, accountBootstrapRef, switchToolAccount, openToolConfig, setSwitchRestartOffer })
  const closeAccountDialogs = useCallback(() => { setConfigTool(null); setExternalClient(null) }, [])
  const leaveWorkspace = useCallback(() => { setGuide(false); resetNavigationHistory(); setPage('home'); setWorkspaceEntered(false) }, [resetNavigationHistory, setPage])
  const finishGuide = (id: GuideRoute, landing: GuideLanding, options?: { launched?: boolean }) => {
    if (!writeLocalPreference(`xingmang-v2-guide:${scope}`, id)) toast.show('工具已就绪，但引导偏好保存失败。', 'warn')
    setWorkspaceEntered(true)
    rememberTourPending(scope)
    if (options?.launched) setTourDeferred(true)
    else setTourOpen(true)
    navigate(landing)
  }
  // 等会话换成登好的那个账号再走完：登录回调里那一刻的 navigate 还当没登录，会再弹一次登录框。
  useEffect(() => {
    if (!guideCreateAfterLogin.current || !session.authenticated) return
    guideCreateAfterLogin.current = false
    finishGuide('create', 'video')
  }, [session.authenticated, scope])
  const { visit, accountReadError, setAccountReadError, reloadAccount, logoutVoluntarily } = useAccountSessionSync({
    native, app, toolsApi, toolbox, toast, balanceStore, subscriptionCache: subscriptionSource?.cache, session, setSession, scope, restoring, sessionEvents, accountEpoch, mounted,
    offline, dashboardLine: settings?.relayRouteLines?.[siteId]?.line ?? settings?.activeRelayEndpointIds?.[siteId] ?? '',
    dashboardReady: accountBootstrap?.scope === scope && (accountBootstrap.phase === 'configuring' || accountBootstrap.phase === 'verifying' || Boolean(accountBootstrap.error)),
    cancelPendingLaunchDialogs, followSessionChange, refreshRecent, noteStartupCheck, closeAccountDialogs, leaveWorkspace, setUnread, setPaymentReturn,
  })
  const billing = accountSupports(session, 'supportsBilling')
  const guideWalletEmpty = useAccountBalanceSelector(balanceStore, (state) => session.authenticated && state.scope === balanceScope
    && homeWalletEmpty(balanceDollars(state.balance), subscription, billing, subscriptionUnknown || subscriptionSource?.subscriptionOnly || Boolean(state.error)))
  // 没登录、余额为 $0 时不让装（yoyo 2026-12-13「装前登录字」）：首页、新手引导的按钮换字，点了说一句、去登录或充值。
  const installGate = resolveInstallAccountGate({ authenticated: session.authenticated, restoring, walletEmpty: guideWalletEmpty })
  function stopForInstallGate(gate: InstallAccountGate) {
    toast.show(installAccountGateNotice(gate), 'warn')
    if (gate === 'login') setAuth('login')
    else navigate('account', 'recharge')
  }
  const routeStatus = useRelayRouteSync({ native, app, boot, session, siteId, toolbox, setSettings, showRouteRestartHint, runAccountBootstrap, mounted, currentLogin: visit.current })
  const { evidence: toolRouteStatus, markRouteRecheck } = useToolRouteEvidence(
    routeStatus, session.authenticated && session.account && visit.key ? visit.key : null, siteId === 'solov',
  )
  const { confirmation, setConfirmation, confirmBusy, runConfirmed } = usePendingConfirmation(visit.current, setOperationError, toast, toolbox, mounted)
  const {
    installIntents, installFailures, storeNewerVersion, setStoreNewerVersion, manualUninstall, setManualUninstall, runtimeRestart, setRuntimeRestart, managedSwitch,
    install, cancelInstall, installRuntime, replaceNode, installExternal, launchExternal, switchExternalSource, finishExternalConfigSave,
    requestUninstall, requestRevert, installFromHome, cancelHomeInstall, connectExternalAfterLogin,
  } = useToolInstall({
    app, toolsApi, toolbox, toast, perform, platform, session, scope, latestScope, offline, offlineNow, mounted, accountEpoch, currentLogin: visit.current,
    accountKeysReady: accountBootstrap?.scope === scope && accountBootstrap.result !== undefined,
    runAccountBootstrap, refreshRecent, navigate, setAuth, setConfirmation, setOperationError, setExternalClient, installGate, onInstallGate: stopForInstallGate,
  })
  const { installAntigravity, openAntigravity, switchAntigravitySource } = useAntigravityActions({ toolsApi, toolbox, toast, session, mounted, accountEpoch, setAuth, installGate, onInstallGate: stopForInstallGate })
  // Mac 上桌面端的「可更新到 v…」（yoyo 2026-10-27「桌面端更新改」）：星芒关掉的那一份更新完走首页同一个「打开」。
  const { desktopUpdateTargets, desktopUpdateFailures, requestDesktopUpdate, showDesktopUpdateFailure } = useDesktopAppUpdate({
    toolsApi, toolbox, toast, offline, mounted, accountEpoch, setConfirmation, setOperationError, installGate, onInstallGate: stopForInstallGate,
    reopen: (tool) => { if (tool === 'codexDesktop') requestLaunchWhenFree('codexDesktop'); else void perform('打开客户端', () => launchExternal(tool)) },
  })
  // 「配置文件坏了」的「立即修复」：首页卡片、配置窗口和打开工具时的错误框都走这里。retry 是错误框里那次
  // 没打开的打开，修好了替客户再开一次，不用回首页再点。
  function repairBrokenConfig(id: ToolId, retry?: () => void) {
    void perform('重置为初始状态', async () => {
      if (!await repairBrokenToolConfig(id)) return
      confirmToolKeyWritten(id)
      retry?.()
    }, id)
  }
  function keepExternalCcSwitch(id: ExternalToolId) {
    writeExternalCcSwitchKept(getSourceMarkerStorage(), true)
    setExternalCcSwitchKept(true)
    toast.show(`已确认，${spacedName(clientConnections.find((client) => client.id === id)?.name ?? '客户端')}将保持当前配置，不再提醒`, 'ok')
  }
  // Claude Desktop 已经不在用 CC Switch 那份了：「保留当前配置」那个记号作废，下次再被接管照样提醒。
  useEffect(() => {
    if (!externalCcSwitchKept || !externalCcSwitchKeptExpired(toolbox.externalClients)) return
    writeExternalCcSwitchKept(getSourceMarkerStorage(), false)
    setExternalCcSwitchKept(false)
  }, [externalCcSwitchKept, toolbox.externalClients])
  // 首页卡片上「改用当前账号 / 切回官方账号 / 一键恢复」。afterCcSwitchExit：从「请先退出 CC Switch」框点的「继续恢复」，
  // 恢复完不再弹「已恢复为当前账号」那个框。
  function switchAccountFromHome(id: ToolId, target: AccountSourceTarget, afterCcSwitchExit = false) {
    void perform(target === 'account' ? '改用当前账号' : '切回官方账号', async () => {
      if (await switchToolAccount(id, target, { afterCcSwitchExit })) confirmToolKeyWritten(id)
    }, id)
  }
  const { openCodexDesktopStore, runOperationAction, runGuideFailureAction } = useFailureActions({
    app, toolsApi, toast, perform, navigate, operationError, setOperationError, rewriteAccountKeys, install, snapshot: toolbox.snapshot,
    setConfirmation, setNodeReplace, setAuth, setHelp, repairBrokenConfig, requestComputerRestart, packageSite: platform?.packageSite,
  })
  // 确认过的事没做成时，错误框里的「重试」直接再做一遍，不再问一次。卸载时工具还开着，
  // 错误框说「先关掉……再重试」，以前框里却没有「重试」可点。确认框一直开在错误框后面，
  // 重试时它照样转圈，做成了一起关掉。
  const { inviteCode } = useDeepLinks({ native, mounted, boot, authenticated: session.authenticated, auth, configTool, confirmation, switcher, restartDialog, navigate, toast, setAuth, setOperationError, setPaymentReturn })
  useAppEntryPoints({ native, navigate, session, os, settings, snapshot: toolbox.snapshot, changeUiScale, requestLaunchInLastWorkspace, setAnnouncementOpen })
  // 界面挂好了的标记，e2e/macos-visual-qa.mjs 等到它才开始量。
  useEffect(() => {
    document.documentElement.dataset.rendererReady = 'true'
    return () => { delete document.documentElement.dataset.rendererReady }
  }, [])
  // 引导最后一步那颗「打开」跟首页同一套（D46）：落在哪个文件夹按会话记录定，引导开着时读一份。
  const guideLaunchTarget = useGuideLaunch(toolsApi, guide, recentRevision, toolbox.snapshot?.config.rememberedWorkspace, toolbox.snapshot?.config.rememberedWorkspaceChosenAt)
  const guideBootstrap = accountBootstrap?.scope === scope ? accountBootstrap : null
  const guideTools: GuideToolState[] = toolbox.snapshot ? presentTools(toolbox.snapshot).map((tool) => {
    const failure = tool.status.installed && (tool.source === 'account' || tool.source === 'missing')
      ? resolveToolKeySyncFailure(guideBootstrap, tool.provider, tool.id) : null
    return {
      id: tool.id, installed: tool.status.installed,
      configured: tool.configured && tool.source !== 'unknown' && tool.source !== 'changed'
        && (tool.source !== 'account' || (!failure
          && !guideBootstrap?.result?.keyChangeFailed?.some(entry => entry.provider === tool.provider)
          && !toolbox.snapshot!.config.providers[tool.provider].configurationKeyReplaced)),
      source: guideSource(tool.source), configurationConflict: tool.configurationConflict,
      version: tool.currentVersion ?? undefined, model: tool.model, detectionError: Boolean(tool.error),
      runtimeReady: nodeRuntimeReady(toolbox.snapshot!.system.runtime),
      runtimeNotNeeded: tool.id !== 'codexDesktop' && !cliNeedsNodeToRun(toolbox.snapshot!.platform, tool.provider, toolbox.snapshot!.system.clis[tool.provider]),
      runtimeAutoPrepare: platform?.nodeRuntimeInstall === 'managed',
      supported: tool.id !== 'codexDesktop' || platform?.codexDesktop.launch,
      officialLoginRequired: guideOfficialLoginRequired(tool.provider, guideSource(tool.source), toolbox.snapshot!.config.providers[tool.provider]),
      officialLoginUnknown: tool.provider === 'claude' && tool.source === 'official' && toolbox.snapshot!.config.providers.claude.officialLoginPresent == null
        && !toolbox.snapshot!.config.providers.claude.officialAccountEmail,
      // Mac 上 Codex 桌面端的更新要先看开没开着、换完再帮它打开，引导里那颗「更新」走不了这一套：只在首页卡片上给。
      update: tool.id === 'codexDesktop' && toolbox.snapshot!.platform.isMac ? null : toolUpdateOffer(tool),
      installMode: tool.id === 'codexDesktop' ? toolbox.snapshot!.platform.codexDesktop.install : toolbox.snapshot!.platform.cliInstall[tool.id], workspace: toolbox.snapshot!.config.workspace,
      // 「打开」落在哪、旁边给不给「选择其他文件夹…」，那句话（D45）也跟着它挑：跟首页这个工具的卡片同一套。
      ...guideFolderFields(guideLaunchTarget(tool.provider), toolbox.snapshot!.config),
      // 没登录就没有「当前账号」可比：来源没确认的一律按「不是当前账号的 Key」走，
      // 引导只给「登录后改用我的账号」，不因 Key 恰好在我们站上就放行（方案盘查第 1 条）。
      keyState: tool.configurationConflict ? undefined : tool.source === 'changed' ? 'changed' : session.authenticated ? foreignKeyKind(toolbox.snapshot!.config.providers[tool.provider], tool.source) ?? undefined : tool.source === 'unknown' ? 'otherSite' : undefined,
      // 装完自动写密钥没写成：引导第 3 步说首页横幅那句、给「重新同步」，不叫客户自己去配（主路卡点 F14）。
      keySyncFailure: failure ?? undefined,
    }
  }) : []
  // Mac 上客户端那一轮真检测回来之前（还没有、或只有开机先摆的上次结果），「工具有新版本」先不发。
  const shownUpdateClients = visibleExternalClients(os, toolbox.externalClients)
  const externalUpdatesPending = toolbox.snapshot?.platform.isMac === true && !toolbox.externalError
    && (shownUpdateClients.length === 0 || shownUpdateClients.some((client) => client.cachedAt !== undefined))
  const toolUpdates = useToolUpdateNotice(toolbox.snapshot, shownUpdateClients, externalUpdatesPending)
  // 顶部搜索的「工具」组，按首页卡片的顺序；还没检测完时不列。
  const presentedTools = toolbox.snapshot ? presentTools(toolbox.snapshot) : []
  const shownClients = visibleExternalClients(os, toolbox.externalClients)
  const antigravityTools = toolbox.snapshot ? presentAntigravity(toolbox.antigravity) : []
  const commandTools = toolbox.snapshot ? homeToolOrder.flatMap<CommandTool>((id) => {
    const cli = presentedTools.find((tool) => tool.id === id)
    if (cli) {
      const mode = cli.id === 'codexDesktop' ? toolbox.snapshot!.platform.codexDesktop.install : toolbox.snapshot!.platform.cliInstall[cli.id]
      return [{ id, name: tools.find((tool) => tool.id === id)?.name ?? cli.name, installed: cli.status.installed,
        setup: cli.error ? 'scan' : mode === 'external' ? 'guide' : 'install' }]
    }
    const client = shownClients.find((tool) => tool.tool === id)
    if (client) return [{ id, name: clientConnections.find((tool) => tool.id === id)?.name ?? id, installed: client.installed,
      setup: client.installed && !client.detectionError && !client.cachedAt ? undefined : externalSetupAction(client, os === 'mac') }]
    const antigravityCard = antigravityTools.find((card) => card.id === id)
    return antigravityCard ? [{ id, name: antigravityCard.name, installed: antigravityCard.installed, configurable: false, setup: antigravityCard.incomplete ? 'scan' : undefined }] : []
  }) : undefined
  // 密钥管理「配置到工具」下拉：哪些命令行工具装了、哪些现在用官方账号登录。
  const accountKeyTools = useMemo(() => {
    if (!toolbox.snapshot) return undefined
    const tools = presentTools(toolbox.snapshot)
    // Codex 桌面端和 Codex CLI 共用一份配置：只装了桌面端，「Codex CLI」那一项也能点。
    const desktop = tools.find((tool) => tool.id === 'codexDesktop')
    return tools.flatMap((tool) => tool.id === 'claude' || tool.id === 'codex' || tool.id === 'grok'
      ? [{ provider: tool.id, name: tool.name, installed: keyToolInstalled(tool.id === 'codex' && desktop ? [tool.status, desktop.status] : [tool.status]), official: tool.source === 'official' }]
      : [])
  }, [toolbox.snapshot])
  // 导览看完或被关掉才记成「已看」，所以上次没看完的用户一回到首页就接着播。
  // 从没有过记录的老用户不在此列：他们不会凭空多出一段导览。
  const workspaceVisible = boot === 'ready' && !guide && (session.authenticated || restoring || workspaceEntered)
  // 帮助弹窗下面那六格（v4 第 10 批）。跑检查、看日志要进主界面，欢迎页和引导里只给不用进主界面的那几格。
  const helpShortcuts = [
    { id: 'tutorial', label: '使用教程', icon: BookOpen, run: () => navigate('tutorial') },
    { id: 'feedback', label: '留言反馈', icon: MessageSquare, run: () => navigate('feedback', 'form') },
    ...(workspaceVisible ? [
      { id: 'health', label: '运行检查', icon: Zap, run: startCheck },
      { id: 'log', label: '运行日志', icon: ListChecks, run: () => navigate('feedback', 'log') },
    ] : []),
    { id: 'download', label: '打开下载页', icon: Download, run: () => void perform('打开下载页', () => app.openExternal(appReleaseDownloadUrlFor(platform?.packageSite))) },
    { id: 'relaunch', label: '重开软件', icon: RotateCcw, run: () => void perform('重开软件', async () => { await app.relaunch() }) },
  ]
  useEffect(() => {
    if (!tourDeferred) return
    // 打开工具时窗口可能已经让出焦点：那样下一次拿回焦点就算回来了。
    let left = !document.hasFocus()
    const onBlur = () => { left = true }
    const onFocus = () => { if (left) setTourDeferred(false) }
    window.addEventListener('blur', onBlur)
    window.addEventListener('focus', onFocus)
    return () => {
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('focus', onFocus)
    }
  }, [tourDeferred])
  useEffect(() => {
    if (workspaceVisible && page === 'home' && !tourDeferred && tourReplayPending(scope)) setTourOpen(true)
  }, [workspaceVisible, page, scope, tourDeferred])
  const { showUpdate, dismissUpdate, updateRetrying, retryUpdate, autoUpdateToggle, autoUpdateOn, updateDiskText, offerInstall, offerDownload, openInstallConfirm, installConfirmOpen, closeInstallConfirm, downloadUpdate, maintenance, launchInstall, maintenanceDismissed, dismissMaintenance } = useUpdateBubble({
    native, update, setUpdate, settings, page, settingsGroup, perform,
  })
  // 状态文件里的已知问题提示（service-status.ts 的 knownIssues）：跟维护提示挤同一个角落，按这一页挑一条。
  const knownIssue = useKnownIssue(update, { page, accountTab: page === 'account' ? shownAccountTab : undefined })
  const accountBootstrapBusy = Boolean(accountBootstrap?.scope === scope && !accountBootstrap.result && !accountBootstrap.error)
  // 窗口缩到托盘久了主进程会关掉界面省内存（useRendererRelease.ts）：装工具、同步密钥时不关；
  // 重新加载的那一次回到原来那一页，工具检测回来了再告诉主进程准备好了（托盘「打开工具」要用它）。
  useBackgroundWork('tool-jobs', Object.keys(toolbox.jobs).length > 0)
  useBackgroundWork('account-bootstrap', accountBootstrapBusy)
  const guidePreparing = toolbox.loading || accountBootstrapBusy || restoring
  function guideToolBusy(id: ToolId) {
    const provider = providerFor(id)
    return Object.keys(toolbox.jobs).some(key => {
      const target = key.split(':').at(-1)
      return target === provider || (provider === 'codex' && target === 'codexDesktop') || (target === 'node' && id !== 'codexDesktop')
    })
  }
  // 旧的重试回调也必须经过当前账号、站点和配置的复核。不同来源要重新看过再点。
  async function checkGuideTool(id: ToolId) {
    const epoch = accountEpoch.capture()
    const provider = providerFor(id)
    const shown = toolbox.snapshot?.config.providers[provider]
    const current = (await native.getConfig()).providers[provider]
    const live = await native.getAccountSession()
    if (!epoch() || latestScope.current !== scope || live.authenticated !== session.authenticated
      || (live.authenticated && accountScope(live) !== scope) || live.restoring) throw new Error('账号已变化，请重新登录。')
    if (guidePreparing || guideToolBusy(id) || toolbox.error || toolbox.failures.length
      || !shown || JSON.stringify(shown) !== JSON.stringify(current)) {
      await toolbox.refresh(true)
      throw new Error('工具设置已变化，请重新确认连接方式。')
    }
  }
  const pageRestored = usePageRestore({
    boot, restoredBoot, authenticated: session.authenticated, workspaceVisible, page,
    section: page === 'account' ? shownAccountTab : page === 'settings' ? settingsGroup ?? undefined : undefined, navigate,
  })
  const toolboxSettled = !toolboxEnabled || toolbox.snapshot !== null || toolbox.error !== ''
  useRendererActivityReport(native, boot !== 'loading' && pageRestored && toolboxSettled)
  // 退出前主进程问一声，聊天页手上还没存的（正在出字的回复、刚打的字）先存下来（electron/chat-history-flush.ts）。
  // 聊天页没开也得回话，不然主进程白等到时限，所以挂在 App 上，不挂在聊天页上。
  useEffect(() => answerHistoryFlushRequests(native), [native])
  // Account switches can happen while the chat route is active. The retained
  // chat host deliberately keeps its previous scope in state, but rendering
  // must follow the newly authenticated account immediately; otherwise the
  // old-scope equality guard hides the entire page until the user navigates
  // away and back.
  const renderedChatScope = page === 'chat' ? scope : chatScope
  // 「迁移到新电脑」：导入前把聊天页同步卸下，免得它下一次自动保存把刚导入的对话又删掉。
  // 人正停在聊天页时清掉 chatScope 卸不下它（renderedChatScope 这时看的是 page），就换个 key 让它重新挂上；
  // 重新挂上的和导入中途点开的，都等导入写完才读（R28-2）。
  const [chatMount, setChatMount] = useState(0)
  const chatTransfer = useMemo(() => session.authenticated
    ? createChatTransfer(native, window.localStorage, scope, () => flushSync(() => { setChatScope(null); setChatMount((count) => count + 1) }))
    : undefined, [native, scope, session.authenticated, setChatScope])
  // 保留创作页自己的会话、保存和生成订阅。外壳切主题、刷新进度时，不重新构造整棵隐藏的创作页。
  const chatActive = page === 'chat'
  const videoAccess = siteId === 'solov-api' ? 'unsupported' : featuresOff.includes('video-studio') ? 'suspended' : 'ready'
  const chatView = useMemo(() => renderedChatScope === scope && <div key={chatMount} className="v2-chat-host" hidden={!chatActive}>
    <Suspense fallback={pageLoading}><CreatePage bridge={native} accountScope={scope} active={chatActive}
      openParameters={chatParametersPending} onParametersOpened={() => setChatParametersPending(false)}
      onOpenAccount={(tab) => navigate('account', visibleAccountTab(tab, session) ? tab : 'overview')}
      site={siteId} videoAccess={videoAccess} openVideo={createVideoPending} onVideoOpened={() => setCreateVideoPending(false)}
      openLibrary={createLibraryPending} onLibraryOpened={() => setCreateLibraryPending(false)}
      onOpenCanvas={() => void perform('打开画布', app.openCanvas)}
      onOpenCanvasProject={(projectId) => { let opened = false; return perform('打开画布', async () => { opened = await native.openCanvasProject(projectId) }).then(() => opened) }} />
    </Suspense>
  </div>, [renderedChatScope, scope, chatMount, chatActive, native, chatParametersPending, setChatParametersPending, navigate, session,
    siteId, videoAccess, createVideoPending, setCreateVideoPending, createLibraryPending, setCreateLibraryPending, perform, app])
  if (boot !== 'ready') return <Splash platform={os} phase="正在准备星芒 AI" error={bootError || undefined} progress={update?.progress?.percent} onRetry={retryBoot} />
  // 外壳的公告条、更新气泡和正文在根组件这一次渲染里画好：余额刷新时外壳跟着重画，拿到的还是这几个，
  // 正文里的页面不跟着重画（R8）。
  const banner = <>{page !== 'home' && <RestartReminder restart={toolsApi.restartWindows} />}{session.authenticated && <AccountBalanceSelect key={scope} select={(state) => state.scope === balanceScope ? state.updatedAt : null}>{(refreshTick) => <AnnouncementCenter scope={scope} read={app.announcement} refreshTick={refreshTick} markRemoteRead={app.markAnnouncementRead} syncLocalReads={app.syncLocalNoticeReads} open={announcementOpen} onClose={() => setAnnouncementOpen(false)} onOpen={() => setAnnouncementOpen(true)} onUnread={setUnread} openExternal={app.openExternal} readImage={app.announcementImage} noticeUrl={relaySite.websiteUrl} notify={notifyAnnouncement}
    promoVisible={page === 'home'} noticeSlot={page === 'home' ? homeNoticeSlot : null} noticeRoom={homeNoticeRoom} onTopUp={accountSupports(session, 'supportsBilling') ? (amount) => navigate('account', 'recharge', amount) : undefined}
    readTopupOffers={accountSupports(session, 'supportsBilling') ? () => native.getAccountTopupInfo() : undefined} />}</AccountBalanceSelect>}</>
  const notification = update && showUpdate && <Notice tone={update.error ? updateFailureTone(update) : updateDiskText ? 'warn' : 'accent'} title={update.error ? updateFailureLabel(update.failedStep).title : updateBubbleTitle(update)}
    body={update.error ? userFacingErrorMessage(update.error) : updateDiskText ?? autoUpdateBubbleBody(update.phase, autoUpdateOn, update.installMethod, update.installNeedsAdminPassword, update.idleInstall)} progress={update.progress?.percent} onDismiss={dismissUpdate}
    actions={<>{update.error && !updateNeedsManualReinstall(update) && <Button size="sm" variant="primary" testId="update-bubble-retry" loading={updateRetrying} onClick={retryUpdate}>{updateFailureLabel(update.failedStep).retry}</Button>}
      {updateOffersDownloadPage(update) && <Button size="sm" variant={updateNeedsManualReinstall(update) ? 'primary' : 'secondary'} onClick={() => void perform('打开下载页', () => app.openExternal(appReleaseDownloadUrlFor(platform?.packageSite)))}>打开下载页</Button>}
      {offerInstall && <Button size="sm" variant="primary" testId="update-bubble-install" onClick={openInstallConfirm}>{updateInstallActionLabel(update.installMethod)}</Button>}
      {offerDownload && <Button size="sm" variant="primary" testId="update-bubble-download" loading={updateRetrying} onClick={downloadUpdate}>下载更新</Button>}
      {updateDiskText && <Button size="sm" onClick={() => navigate('tutorial', updatesTutorialTopic)}>怎么清理</Button>}<Button size="sm" onClick={() => navigate('updates')}>查看更新</Button>
      {autoUpdateToggle && <Switch testId="update-auto-toggle" label="自动更新" checked={autoUpdateOn} onChange={(autoUpdate) => void perform('保存自动更新', async () => setSettings(await app.savePreferences({ version: 2, autoUpdate })))} />}</>} />
  const pageHost = <div key={scope} className="v2-page-host">
    {chatView}
    {page === 'home' ? <AccountBalanceSelect select={(state) => state.scope === balanceScope ? state.balance : null}>{(balance) => <Home api={toolsApi} accountScope={scope} supportsUsage={accountSupports(session, 'supportsUsage')} supportsUsageTrend={accountSupports(session, 'supportsDashboardTrends')} supportsBilling={accountSupports(session, 'supportsBilling')} supportsKeys={session.authenticated && visibleAccountTab('keys', session)} snapshot={toolbox.snapshot} loading={toolbox.loading} error={toolbox.error} failures={toolbox.failures} account={session.account} accountRestoring={restoring} balance={balance} subscription={subscription} subscriptionUnknown={subscriptionUnknown} installGate={installGate} jobs={toolbox.jobs} bootstrap={accountBootstrap?.scope === scope ? accountBootstrap : null}
      externalClients={visibleExternalClients(os, toolbox.externalClients)} externalLoading={toolbox.externalLoading} externalError={toolbox.externalError} recentRevision={recentRevision}
      toolRouteStatus={toolRouteStatus}
      historicalAccount={siteId === 'solov-api'} onInspect={(id) => {
        if (id === 'claudeDesktop' || id === 'workbuddy') return toolbox.inspectClient(id)
        if (id === 'antigravity' || id === 'antigravityCli') return toolbox.refreshAntigravity()
        return toolbox.rescan()
      }}
      onScan={() => void rescanTools()} onInstall={(id, version, intent) => {
        if (isMacDesktopUpdate(toolbox.snapshot, id, intent) && version) { void requestDesktopUpdate(id, version); return }
        installFromHome(id, version, intent)
      }} installIntents={installIntents} installFailures={installFailures}
      onUpdateDesktopApp={(id, version) => void requestDesktopUpdate(id, version)} desktopUpdateTargets={desktopUpdateTargets}
      desktopUpdateFailures={desktopUpdateFailures} onShowDesktopUpdateFailure={showDesktopUpdateFailure}
      onShowInstallFailure={(id) => { const failure = installFailures[id]?.failure; if (failure) setOperationError(failure) }}
      restart={toolsApi.restartWindows} onNoticeSlot={setHomeNoticeSlot} onNoticeRoom={setHomeNoticeRoom}
      onCancelInstall={(id) => void perform('取消安装', () => cancelHomeInstall(id))} onLaunch={requestLaunch} onLaunchInNewFolder={(id, firstOpen) => requestLaunch(id, undefined, 'new', firstOpen ? 'firstOpen' : 'create')} onConfigure={openToolConfig} onUninstall={requestUninstall} onRevert={requestRevert}
      onRewriteKey={(id) => void perform(rewriteKeyAction, async () => {
        if (await rewriteAccountKeys([providerFor(id)]) && mounted.current) toast.show(`已重新写入 ${spacedName(tools.find((tool) => tool.id === id)?.name ?? '工具')}的密钥，改动前的配置已备份`, 'ok')
      }, id)} onKeepConfig={(id) => void perform('保留当前配置', () => keepCurrentToolConfig(id))}
      onSwitchAccount={(id, target) => {
        if (target === 'account' && needsCcSwitchExitFirst(toolbox.snapshot?.config.providers[providerFor(id)])) { setCcSwitchExitFirst(id); return }
        switchAccountFromHome(id, target)
      }}
      onRepairHooks={(id) => void perform('修提醒设置', () => repairToolHooks(id), id)}
      onRepairConfig={(id) => repairBrokenConfig(id)}
      onOpenConfigDirectory={(id) => void perform('打开配置文件夹', () => toolsApi.openConfigDirectory(id))}
      antigravity={toolbox.antigravity} onInstallAntigravity={(target) => void perform(target === 'cli' ? '安装工具' : '安装客户端', () => installAntigravity(target))}
      onOpenAntigravity={(target, chooseFolder) => void perform(target === 'cli' ? '打开工具' : '打开客户端', () => openAntigravity(target, chooseFolder))}
      onSwitchAntigravitySource={(card, target) => void perform(target === 'restore' ? '恢复原配置' : target === 'account' ? '改用当前账号' : '切回官方账号', () => switchAntigravitySource(card, target))}
      onInstallExternal={(id) => void perform('安装客户端', () => installExternal(id))} onCancelInstallExternal={(id) => void perform('取消安装', () => cancelInstall(id))} onLaunchExternal={(id) => void perform('打开客户端', () => launchExternal(id))}
      onSwitchExternalSource={(id, target) => void perform(target === 'account' ? '改用当前账号' : '切回官方账号', () => switchExternalSource(id, target))}
      externalCcSwitchKept={externalCcSwitchKept} onKeepExternalConfig={keepExternalCcSwitch} onOpenExternalDownload={(url) => void perform('打开下载页', () => app.openExternal(url))}
      onConfigureExternal={setExternalClient} onCodexModels={() => { setCodexModelFilter('non-gpt'); setConfigSource(null); setConfigTool(platform?.codexDesktop.launch ? 'codexDesktop' : 'codex') }}
      onRuntime={(runtime) => void perform('准备环境', () => installRuntime(runtime))} onNavigate={navigate} onGuide={() => setGuide(true)} guidePaused={guidePaused} onBootstrapRetry={retryAccountBootstrap} onHelp={() => setHelp(true)} />}</AccountBalanceSelect>
      : null}
    {(Object.keys(visitedPages) as PageId[]).filter((id) => visitedPages[id] === scope || id === page).map((id) => <div key={id === 'settings' ? `settings:${settingsRequest}` : id === 'health' ? `health:${healthRequest}` : id} hidden={page !== id} inert={page !== id}>
      <Suspense fallback={pageLoading}>
        <AccountOperationContext.Provider key={id === 'account' ? visit.key : id} value={id === 'account' ? visit.current : undefined}>
        <BusinessPage api={native} page={id} active={page === id} onLogout={logoutVoluntarily} logoutNote={logoutJobsNote(toolbox.jobs, jobToolName)} onAccountBack={goBackFromAccount} accountBackLabel={accountBackLabel} accountTab={accountTab.value} accountTabRequest={accountTab.sequence} onAccountTabChange={setShownAccountTab} accountRechargeAmount={accountTab.rechargeAmount} accountSession={session} accountKeyTools={accountKeyTools} tutorialTopic={tutorialTopic ?? undefined} packageSite={platform?.packageSite} paymentReturn={paymentReturn} navigate={navigate} openLogin={(target) => { setAuthTarget(target ?? null); setAuth('login') }} openHelp={() => setHelp(true)} openLegal={setLegal}
          switchAccount={() => setSwitcher(true)} appSettings={settings ?? undefined}
          updateAvailable={Boolean(update && !update.error && (update.phase === 'available' || update.phase === 'downloading' || update.phase === 'downloaded'))}
          accelerating={acceleration.snapshot.state?.phase === 'active'}
          onSettingsGroupChange={setSettingsGroup}
          // 平台读回来之前按窗口所在系统猜：Linux 上不先挂一张加速卡再撤掉（同侧栏和顶部搜索那一份判断）。
          accelerationCard={accelerationAvailable ? (shown) => <div data-testid="page-acceleration">
            <Suspense fallback={null}>
              <AccelerationPage connection={acceleration} scope={session.authenticated ? scope : null} live={shown} suspended={featuresOff.includes('acceleration')}
                onLogin={() => setAuth('login')} onHelp={() => setAccelerationHelp(true)} onViewLog={() => navigate('feedback', 'log')} preview={accelerationPreview}
                onContactSupport={() => setHelp(true)} onRelaunch={() => void perform('重开软件', async () => { await app.relaunch() })} />
            </Suspense>
          </div> : undefined}
          onSessionsChanged={refreshRecent}
          beforeResume={async (provider) => Boolean(await prepareToolLaunch(provider, accountEpoch.capture()))}
          onBackupRestored={() => { markDiagnosticsStale(); void toolbox.refreshConfig().catch(() => undefined) }}
          onToolConfigSaved={() => { markDiagnosticsStale(); void toolbox.refreshConfig().catch(() => undefined) }}
          toolConfigConfirmed={toolConfigConfirmed}
          installedProviders={installedProviders}
          codexDesktopInstalled={codexDesktopInstalled}
          onSystemChanged={() => { markDiagnosticsStale(); refreshRecent(); void toolbox.refresh(true).catch(() => undefined) }}
          onAccountChanged={() => void perform('刷新账号', reloadAccount)} onSettingsChanged={(next) => {
            // 设置页换了项目文件夹：重读一次配置，首页「打开」马上换成新的（Q1）。
            const workspaceChanged = workspaceChoiceChanged(settings, next)
            setSettings(next)
            if (workspaceChanged) void toolbox.refreshConfig().catch(() => undefined)
          }} uiScale={settings ? settings.uiScale ?? 'auto' : undefined} openConfig={openToolConfig}
          openGuide={() => setGuide(true)} replayTour={replayTour} chatTransfer={chatTransfer}
          installTool={install} cancelToolInstall={(tool) => toolbox.cancel(tool)} toolJobs={toolbox.jobs}
          onRewriteKey={(provider, confirmExpiredReplacement) => rewriteAccountKeys([provider], confirmExpiredReplacement)} rewritableKeys={rewritableKeys}
          onInstallRuntime={(runtime) => void perform('准备环境', () => installRuntime(runtime))} onReplaceNode={() => setNodeReplace({})}
          support={feedbackSupport} feedbackRequest={feedbackRequest} ordersVisible={!session.authenticated || visibleAccountTab('orders', session)}
          subscriptionApplication={subscriptionApplication} onSubscriptionActivated={applySubscriptionToTools} onSubscriptionPurchased={() => void refreshSubscription()} />
        </AccountOperationContext.Provider>
      </Suspense>
    </div>)}
  </div>
  return <AccountBalanceContext.Provider value={balanceStore}><AccountSubscriptionContext.Provider value={subscriptionSource}><OnlineStatusContext.Provider value={onlineStatus}><AccountMoneyProvider store={balanceStore} toolsApi={toolsApi} session={session} scope={scope} subscription={subscription} subscriptionUnknown={subscriptionUnknown}>
    {!session.authenticated && !restoring && !workspaceEntered ? <Welcome platform={os} guidePaused={guidePaused} covered={Boolean(auth || guide || help || legal)} onLogin={() => setAuth('login')} onRegister={packageAccounts.registration ? () => setAuth('register') : undefined} onSteps={() => setGuide(true)} onHelp={() => setHelp(true)} onLegal={setLegal}
        theme={settings?.theme} onThemeToggle={toggleTheme}
        reducedMotion={settings?.reducedMotion} supportQrUrl={qr} onReducedMotionChange={(reducedMotion) => void perform('保存外观', async () => setSettings(await app.savePreferences({ version: 2, reducedMotion })))} />
        : <AccountMoneyView key={scope}>{(money) => <AppFrame activePage={page} account={{ signedIn: session.authenticated, supportsBilling: accountSupports(session, 'supportsBilling'), supportsAnnouncements: session.authenticated, identity: avatarIdentity, displayName: restoreRetrying ? '暂时无法连接，登录状态已保留' : restoring ? '正在恢复登录' : session.account?.username, email: restoreRetrying ? '将自动重试，无需重新登录' : restoring ? '网络较慢时需稍候' : undefined, restoring: restoreRetrying ? 'retrying' : restoring ? 'pending' : undefined, sourceTag: siteId === 'solov-api' ? accountSources[siteId].label : undefined, balance: money.balanceAmount === null ? undefined : dollars(money.balanceAmount), balanceAmount: money.balanceAmount, subscription: subscription ? `订阅：${subscriptionSummaryText(subscription, dollars)}` : undefined, balanceLoading: money.balanceState.loading, balanceUpdatedAt: money.balanceState.updatedAt, balanceError: money.balanceState.error,
            plan: session.authenticated && !restoring && money.balanceAmount !== null ? subscription ? subscription.name ?? undefined : subscriptionUnknown ? undefined : subscriptionSource?.subscriptionOnly ? '只用订阅' : '按量付费' : undefined, runway: money.runway }} platform={os} packageSite={platform?.packageSite}
          accountTab={page === 'account' ? shownAccountTab : undefined} theme={settings?.theme} announcementOpen={announcementOpen}
          update={update && !update.error ? update.phase === 'downloaded' ? 'ready' : update.phase === 'available' || update.phase === 'downloading' ? 'available' : undefined : undefined}
          updateEntry={updateSidebarEntry(update)}
          accelerationLine={acceleration.snapshot.state?.phase === 'active' ? acceleration.snapshot.state.line?.name : undefined}
          remoteActive={remoteActive}
          tourOpen={tourOpen} onTourClose={() => { rememberTourSeen(scope); setTourOpen(false) }}
          environment={buildEnvironmentStatus(diagnosticsCounts, toolbox.snapshot?.system.runtime)} version={update?.currentVersion}
          unread={unread} installedCount={toolbox.snapshot ? installedToolCount(presentTools(toolbox.snapshot), presentExternalClients(visibleExternalClients(os, toolbox.externalClients)), presentAntigravity(toolbox.antigravity), toolbox.jobs) : undefined}
          updatableCount={toolUpdates.length}
          network={latestNetworkLocation(toolbox.snapshot?.system.network, networkLocation.snapshot.network)}
          networkRefreshing={networkLocation.snapshot.busy}
          toolRouteStatus={toolRouteStatus}
          banner={banner}
          notification={notification}
          adapter={{ navigate, goBack, searchTutorial, accountTabVisible: (tab) => !session.authenticated || visibleAccountTab(tab, session), pageVisible: (id) => id === 'video' ? videoAvailable : id !== 'acceleration' || accelerationAvailable,
            settingsItemVisible: (item: SettingsItem) => settingsItemAvailable(item, { mac: os === 'mac', autoUpdate: Boolean(update?.autoUpdateSupported), acceleration: accelerationAvailable, historyPackage: platform?.packageSite === 'api' }), refreshNetwork: () => { void networkLocation.refresh() }, openAccount: () => navigate('account'), switchAccount: () => setSwitcher(true), topUp: () => navigate('account', accountSupports(session, 'supportsBilling') ? 'recharge' : 'overview'), refreshBalance: () => { void balanceStore.refresh('manual') },
            ...(accelerationAvailable ? { redeemAccelerationCode: async (code: string) => {
              if (!session.authenticated) throw new Error('请先登录星芒账号，再领取加速时长。')
              const epoch = accountEpoch.capture()
              const result = await acceleration.redeem(code)
              return mounted.current && epoch() ? result : null
            } } : {}),
            tools: commandTools,
            openTool: (id: string) => {
              if (isToolId(id)) { void requestLaunchInLastWorkspace(id); return }
              if (id === 'antigravity' || id === 'antigravityCli') { void perform(id === 'antigravityCli' ? '打开工具' : '打开客户端', () => openAntigravity(id === 'antigravityCli' ? 'cli' : 'desktop')); return }
              const client = clientConnections.find((tool) => tool.id === id)
              if (client) void perform('打开客户端', () => launchExternal(client.id))
            },
            scanTools: () => { navigate('home'); void rescanTools() },
            manualTool: (id: string) => {
              const setup = commandTools?.find((entry) => entry.id === id && !entry.installed)?.setup
              if (setup === 'guide') navigate('tutorial', macDesktopTutorialTopic)
              if (setup === 'download') {
                const url = shownClients.find((entry) => entry.tool === id)?.officialDownloadUrl
                if (url) void perform('打开下载页', () => app.openExternal(url))
              }
            },
            installTool: (id: string) => {
              navigate('home')
              if (isToolId(id)) { installFromHome(id); return }
              if (id === 'antigravity' || id === 'antigravityCli') { void perform(id === 'antigravityCli' ? '安装工具' : '安装客户端', () => installAntigravity(id === 'antigravityCli' ? 'cli' : 'desktop')); return }
              const client = clientConnections.find((tool) => tool.id === id)
              if (client) void perform('安装客户端', () => installExternal(client.id))
            },
            configureTool: (id: string) => {
              if (isToolId(id)) { openToolConfig(id); return }
              const client = clientConnections.find((tool) => tool.id === id)
              if (client) setExternalClient(client.id)
            },
            openHealth: () => navigate('health'), openUpdates: () => navigate('updates'), installUpdate: openInstallConfirm, openHelp: () => setHelp(true), openAnnouncements: () => setAnnouncementOpen((current) => !current), openNotifications: () => navigate('updates'),
            startCheck,
            ...(toggleTheme ? { toggleTheme } : {}),
            logout: () => setConfirmation({ currentLogin: visit.current, title: '退出登录？', body: `已配置的工具将保留。${logoutJobsNote(toolbox.jobs, jobToolName)}${logoutChatImageNote()}`, label: '退出登录', work: async () => { await logoutVoluntarily(); if (visit.current()) await reloadAccount() } }),
          }}>
          {pageHost}
        </AppFrame>}</AccountMoneyView>}
    {/* v4：新手引导是叠在欢迎页或主界面上面的弹窗，不再整页换掉它们。 */}
    {guide && !(auth && session.authenticated) && <StartGuide platform={os} tools={guideTools} signedIn={session.authenticated} resumeKey={scope}
      initialProgress={resumeGuide?.scope === scope ? resumeGuide.progress : undefined}
      preparationLabel={accountBootstrapBusy ? guideBootstrap?.label : undefined}
      preparing={guidePreparing} toolBusy={guideToolBusy} beforeToolAction={checkGuideTool}
      installJob={id => toolbox.jobs[id]?.kind === 'uninstall' ? undefined : toolbox.jobs[id]}
      onCancelInstall={id => toolbox.cancel(id)}
      toolProgress={(id) => {
        const job = toolbox.jobs[id] ?? (id === 'codexDesktop' ? undefined : toolbox.jobs.node)
        if (job?.label === installedToolSyncLabel && guideBootstrap) {
          if (accountBootstrapBusy) {
            if (guideBootstrap.targetTools && !guideBootstrap.targetTools.includes(id)) return { label: '正在等待账号设置核对完成' }
            return { label: guideBootstrap.label, phase: guideBootstrap.phase }
          }
          if (guideBootstrap.result?.configured.includes(providerFor(id))) return { label: '配置已回读，正在刷新工具状态', phase: 'configured' }
          return { label: '正在刷新工具状态' }
        }
        return job ? guideJobProgress({ [id]: job }) : undefined
      }}
      onDetect={() => toolbox.refresh(true)} onInstall={async (id, version) => {
        if (guideTools.find(tool => tool.id === id)?.installMode === 'external') {
          setWorkspaceEntered(true)
          navigate('tutorial', macDesktopTutorialTopic)
          return false
        }
        return await install(id, version) === 'installed'
      }} onInstallRuntime={() => installRuntime('node')} onConfigure={async (id) => { openToolConfig(id) }} onLogin={(progress) => authenticateGuide('login', progress)}
      accountName={session.account?.username ?? null} onSwitchAccount={(id) => switchToolAccount(id, 'account')}
      onBootstrapRetry={async (id) => {
        // 跟装完以后那一轮一样，只给这一个工具写（useToolInstall），不顺手改别的工具。
        if (!session.account) return false
        const provider = providerFor(id)
        const outcome = await runAccountBootstrap(session.account.userId, 'login', true, [provider])
        return Boolean(outcome?.result?.configured.includes(provider))
      }} onFailureAction={runGuideFailureAction} support={supportInput} onFailure={setLastFailure} canReplaceNode={canReplaceNode({ platform: platform?.platform, nodeRuntimeInstall: platform?.nodeRuntimeInstall })}
      walletEmpty={guideWalletEmpty} installGate={installGate}
      onLaunch={async (id, chooseFolder) => {
        if (!isGuideToolRoute(id)) return true
        // 跟首页那颗「打开」同一套（D46）：没用过的替他新建项目文件夹，用过的在上次的文件夹里开（不在了提示一句再弹选择窗口）；
        // 「选择其他文件夹…」弹选择窗口。Codex 桌面端自己管工作区。
        const target = guideLaunchTarget(providerFor(id))
        return chooseFolder || id === 'codexDesktop' ? launch(id, 'open', undefined, 'choose') : launch(id, 'open', target.workspace, target.startsFresh ? 'firstOpen' : 'choose')
      }}
      createAvailable={videoAvailable} onCreateLogin={() => { guideCreateAfterLogin.current = true; setAuth('login') }}
      onComplete={finishGuide} onBack={() => setGuide(false)} onHelp={() => setHelp(true)} onRegister={packageAccounts.registration ? (progress) => authenticateGuide('register', progress) : undefined} />}
    {auth && <AuthFlow api={authApi} initialMode={auth} initialInviteCode={inviteCode} packageSite={platform?.packageSite} initialIdentifier={authTarget?.siteId === packageAccounts.accountSite ? authTarget.identifier : undefined} sessionOnly={session.sessionOnly === true} onClose={() => { pendingGuide.current = null; guideCreateAfterLogin.current = false; setAuth(null); setAuthTarget(null) }} onHelp={() => setHelp(true)}
      onRelaunch={() => void perform('重开软件', async () => { await app.relaunch() })}
      connectionSettings={settings ? (onBusyChange) => <AuthConnectionRoutes api={app} siteId={packageAccounts.accountSite} settings={settings} onSettingsChanged={setSettings} onBusyChange={onBusyChange} /> : undefined}
      notice={maintenance ? <MaintenanceNotice maintenance={maintenance} testId="auth-maintenance-notice" /> : undefined} onAuthenticated={(result, options) => {
      const authenticatedScope = accountScope(result)
      const progress = guide && accountSiteId(result) === packageAccounts.accountSite ? pendingGuide.current : null
      pendingGuide.current = null
      if (progress) setResumeGuide({ scope: authenticatedScope, progress })
      suppressRestore(authenticatedScope)
      setAuth(null); setAuthTarget(null); setSession({ ...result, authenticated: true }); setGuide(!guideCreateAfterLogin.current && (Boolean(progress) || !readLocalPreference(`xingmang-v2-guide:${authenticatedScope}`)))
      // 账号密钥写完，再把装着、从没配置过的桌面客户端替他连一次（决定单 D7）。
      void runAccountBootstrap(result.account.userId, 'login', true, undefined, accountSiteId(result)).then((outcome) => { if (outcome?.result) void connectExternalAfterLogin() })
      if (options?.notice) toast.show(options.notice, 'ok')
      if (options?.rememberError) toast.show(options.rememberError, 'warn')
    }} />}
    {legal && <LegalDocument api={authApi} kind={legal} onClose={() => setLegal(null)} />}
    {switcher && <AccountSwitcherDialog open busy={switcherBusy} onClose={() => setSwitcher(false)}><SavedAccounts api={native} onBusyChange={setSwitcherBusy} onAccountChanged={(result) => { abandonAccountBootstrap(); if (result) suppressRestore(accountScope({ siteId: siteIdForOrigin(result.origin) ?? undefined, account: { userId: result.userId } as AccountSessionState['account'] })); if (!result || !accountSwitchNeedsAttention(result)) setSwitcher(false); setPaymentReturn(undefined); void perform('刷新账号', reloadAccount) }} onLogin={(target) => { setSwitcher(false); setAuthTarget(target ?? null); setAuth('login') }} /></AccountSwitcherDialog>}
    {externalClient && <ExternalClientDialog key={`${scope}:${externalClient}`} api={native} tool={externalClient} signedIn={session.authenticated} strictKeyFormat={siteId === 'solov'}
      liveConfig={toolbox.failures.some((failure) => failure.partition === 'config') ? null : toolbox.snapshot?.config ?? null}
      ready={externalClientReady(toolbox.externalClients, externalClient)} version={toolbox.externalClients.find((client) => client.tool === externalClient)?.version ?? null}
      codeSeeded={platform?.platform === 'windows' || platform?.platform === 'macos'} onClose={() => setExternalClient(null)} onSaved={finishExternalConfigSave} />}
    {configTool && toolbox.snapshot && <ConfigDialog key={`${scope}:${configTool}:${codexModelFilter}:${configSource ?? ''}`} api={toolsApi} tool={configTool} config={toolbox.snapshot.config} signedIn={session.authenticated} initialModelFilter={codexModelFilter}
      initialSource={configSource ?? undefined}
      strictKeyFormat={siteId === 'solov'} onOfficialQuota={() => setOfficialQuotaOpen(true)} onBackups={() => navigate('backups')}
      onClose={() => setConfigTool(null)} onRepair={(id) => repairBrokenConfig(id)} onRefresh={() => toolbox.refresh(true)} onSaved={finishConfigSave} onKeyWritten={confirmToolKeyWritten} onLogin={() => setAuth('login')} onKeys={() => { setConfigTool(null); navigate('account', 'keys') }} onHelp={() => setHelp(true)}
      accountName={session.account?.username ?? null}
      onSwitchAccount={async (id) => {
        const switched: { result: AccountSourceSwitchResult | null } = { result: null }
        await perform('改用当前账号', async () => { switched.result = await switchToolAccount(id, 'account') }, id)
        return switched.result
      }} />}
    {officialQuotaOpen && <OfficialQuotaDialog email={toolbox.snapshot?.config.providers.codex.officialAccountEmail ?? null} initial={toolbox.snapshot?.system.officialChatGpt ?? null}
      refresh={() => toolsApi.officialUsage()} onClose={() => setOfficialQuotaOpen(false)} />}
    {accelerationHelp && <Dialog open title="网络加速使用说明" onClose={() => setAccelerationHelp(false)} width={480}
      footer={<><Button variant="ghost" onClick={() => { setAccelerationHelp(false); setHelp(true) }}>帮助与客服</Button><Button onClick={() => setAccelerationHelp(false)}>知道了</Button></>}>
      <p>选择线路后点击“开启加速”，连接成功后再打开 ChatGPT 网页或 Codex。“自动选择”会自动测速并选择可用线路，也可以手动选择。</p>
      <p>只有 ChatGPT、Codex 这些 OpenAI 的服务走这条线路，别的网站和下载照常直连。加速只改这台电脑的系统代理，不接管整台电脑的网络。开着别的 VPN 时可能连不上，建议先关掉。</p>
      <p>每个账号在本机累计享有 20 分钟免费体验。连接成功后才开始计时，停止后保留剩余时长，下次继续使用，不会每天重置。当前时长在本机保存，设备之间不同步。</p>
      <p>切换页面、缩到托盘或关掉浏览器都不会停止加速。点击“停止加速”或退出本软件才会断开；免费时长用完后自动停止。</p>
    </Dialog>}
    {help && <Dialog open title="帮助与客服" onClose={() => setHelp(false)} width={640} testId="support-dialog">
      {/* 左边扫码、右边复制身份，常去的几处排成下面的六格（v4 第 10 批，代替原来那排按钮和「设置里还有」「左边「更多」里还有」）。 */}
      <div className="v2-support"><div className="v2-support-contact">{qr && <img src={qr} alt="微信客服二维码" />}<h3>微信扫码联系客服</h3><p>安装、充值到账等问题均可咨询。</p>
        {qrFallback && <p role="alert" data-testid="support-qr-fallback">{qrFallback}</p>}
        <Button size="sm" onClick={openSupport}>在浏览器打开</Button></div>
        <SupportIdentity line={supportIdentity} lastFailure={lastFailureLine} onCopy={copySupportIdentity} /></div>
      <div className="v2-support-grid" data-testid="support-more">
        {helpShortcuts.map((item) => <button key={item.id} type="button" className="v2-support-item" onClick={() => { setHelp(false); item.run() }} data-testid={`support-more-${item.id}`}><item.icon size={16} aria-hidden="true" /><span>{item.label}</span></button>)}
      </div>
    </Dialog>}
    <RequiredUpdateGate update={update} windows={os === 'win'} linux={os === 'linux'} mac={os === 'mac'} actions={{
      check: () => native.checkForUpdates(), download: (options) => native.downloadUpdate(options), install: () => native.installUpdate({ askIfInstalling: true }),
      openDownloadPage: () => void perform('打开下载页', () => app.openExternal(appReleaseDownloadUrlFor(platform?.packageSite))), contactSupport: () => setHelp(true),
    }} />
    {/* 引导、导览开着时，登录后说一次的告知卡先等着（主路卡点 F11）。导览只在首页放，开在别的页上客户看不见它，
        那时不用等，否则一直待在聊天页的客户就一直看不到告知。 */}
    <StartupNotices notices={startupNoticesShown(startupNotices, guide || (tourOpen && page === 'home'))} onDismiss={dismissStartupNotice}
      leading={[
        ...(launchInstall ? [<LaunchInstallNotice key={`launch-install-${launchInstall.installAt}`} notice={launchInstall} />] : []),
        ...(maintenance && !maintenanceDismissed ? [<MaintenanceNotice key="maintenance" maintenance={maintenance} onDismiss={dismissMaintenance} />] : []),
        ...(knownIssue.issue ? [<KnownIssueNotice key="known-issue" issue={knownIssue.issue} onDismiss={knownIssue.dismiss}
          onAction={(action) => { if (action === 'update') navigate('updates'); else setHelp(true) }} />] : []),
      ]}
      onOpen={(id, action) => {
        if ('supportFailure' in action) {
          // 复制上了才收起卡片；没复制上就打开帮助框，那里的文字能手动选中复制。
          const text = buildSupportBundle(supportInput, action.supportFailure)
          const copied = navigator.clipboard?.writeText ? navigator.clipboard.writeText(text) : Promise.reject(new Error('clipboard unavailable'))
          void copied.then(() => { dismissStartupNotice(id); toast.show('已复制，请发送给客服', 'ok') },
            () => { setHelp(true); toast.show('复制失败，请在「帮助与客服」中手动选中文字复制。', 'warn') })
          return
        }
        dismissStartupNotice(id)
        if ('login' in action) setAuth('login')
        else if ('page' in action) navigate(action.page, action.section)
        else if ('displayCompat' in action) void chooseDisplayCompat(action.displayCompat)
        else if ('crashReporting' in action) void chooseCrashReporting(action.crashReporting)
        else if ('usageStats' in action) void chooseUsageStats(action.usageStats)
        else if ('relaunch' in action) void perform('重开软件', async () => { await app.relaunch() })
        else if ('restartCodexDesktop' in action) void perform('重开 Codex 桌面端', async () => { await launch('codexDesktop', 'restart') })
      }} />
    {operationError && <OperationErrorDialog failure={operationError} installDirectory={toolInstallDirectory(toolbox.snapshot, operationError.tool)} canReplaceNode={canReplaceNode({ platform: platform?.platform, nodeRuntimeInstall: platform?.nodeRuntimeInstall })} support={supportInput} onClose={() => setOperationError(null)} onAction={runOperationAction} />}
    {nodeReplace && <NodeReplaceDialog version={toolbox.snapshot?.system.runtime.node.version} onClose={() => setNodeReplace(null)} onConfirm={() => {
      const retry = nodeReplace.retry
      setNodeReplace(null)
      void perform('更新 Node.js', () => replaceNode(retry))
    }} />}
    {storeNewerVersion && <Dialog open title="微软商店里有更新的一版" onClose={() => setStoreNewerVersion(null)} width={480} testId="codex-desktop-store-newer" footer={<>
      <Button onClick={() => setStoreNewerVersion(null)}>暂不使用</Button>
      <Button variant="primary" testId="codex-desktop-store-newer-open" onClick={() => { setStoreNewerVersion(null); void perform('打开微软商店', openCodexDesktopStore) }}>前往微软商店安装</Button>
    </>}><p>国内下载线路尚未同步，本机 Codex 桌面端未更新。微软商店已提供 {storeNewerVersion}，如需最新版本，请前往商店点击「更新」或「获取」。</p></Dialog>}
    {manualUninstall && <ManualUninstallDialog state={manualUninstall} platform={platform?.platform} onClose={() => setManualUninstall(null)} cleanUp={(tool) => toolsApi.cleanUninstallLeftovers(tool)} onHelp={() => setHelp(true)} />}
    {!operationError && session.authenticated && accountReadError?.scope === scope && <Dialog open title="操作未完成" onClose={() => setAccountReadError(null)} footer={<>
      <Button onClick={() => setAccountReadError(null)}>返回</Button>
      {accountReadErrorAction(accountReadError.message) === 'relogin'
        ? <Button variant="primary" testId="account-read-relogin" onClick={() => { setAccountReadError(null); setAuth('login') }}>重新登录</Button>
        : <Button variant="primary" testId="account-read-retry" onClick={() => { setAccountReadError(null); void reloadAccount() }}>重试</Button>}
    </>}><p role="alert">{accountReadError.message}</p></Dialog>}
    {ccSwitchExitFirst && <CcSwitchExitFirstDialog name={providerFor(ccSwitchExitFirst) === 'codex' ? 'Codex' : tools.find((tool) => tool.id === ccSwitchExitFirst)?.name ?? '该工具'}
      onCancel={() => setCcSwitchExitFirst(null)}
      onContinue={() => { setCcSwitchExitFirst(null); switchAccountFromHome(ccSwitchExitFirst, 'account', true) }} />}
    {ccSwitchReminder && <CcSwitchRestoredDialog onClose={() => setCcSwitchReminder(false)} />}
    {commandConfirmation && <CommandConfirmationDialog busy={commandConfirmation === 'answering'}
      onAnswer={(choice) => void perform(choice === 'ask' ? '恢复为每次询问' : '保持当前设置', () => answerCommandConfirmation(choice))} />}
    {switchRestartOffer && <Dialog open title="Codex 桌面端正在运行" onClose={() => setSwitchRestartOffer(null)} busy={Boolean(toolbox.jobs['launch:codexDesktop'])} footer={<>
      <Button variant="ghost" onClick={() => setSwitchRestartOffer(null)}>暂不使用</Button>
      <Button variant="primary" testId="switch-restart-codex-desktop" onClick={() => void perform('重开 Codex 桌面端', async () => { await launch('codexDesktop', 'restart'); setSwitchRestartOffer(null) })}>帮我重开</Button>
    </>}><p>{switchRestartOffer === 'official' ? '当前仍在使用之前的账号，重新打开后将切换为官方账号。' : '当前仍在使用之前的账号，重新打开后将切换为当前账号。'}重新打开将中断正在进行的回答。</p></Dialog>}
    {restartDialog && <Dialog open title="Codex 桌面端正在运行" onClose={() => setRestartDialog(false)} busy={Boolean(toolbox.jobs['launch:codexDesktop'])} footer={<>
      <Button variant="ghost" onClick={() => setRestartDialog(false)}>取消</Button>
      <Button onClick={() => void perform('重开 Codex', async () => { await launch('codexDesktop', 'restart'); setRestartDialog(false) })}>重开 Codex</Button>
      <Button variant="primary" onClick={() => void perform('打开 Codex', async () => { await launch('codexDesktop'); setRestartDialog(false) })}>打开窗口</Button>
    </>}><p>可直接切换到已打开的窗口。如刚修改过配置，请点击「重开 Codex」使其生效。</p></Dialog>}
    {/* 默认模型换不换由用户点，不替付费客户自动换（第十二批候选 5、第十五批 6）；关掉对话框 = 这次先不打开。 */}
    {modelSwap && <Dialog open title={modelSwapTitle(modelSwap.offer)} onClose={() => modelSwap.answer('cancel')} footer={<>
      <Button testId="model-swap-keep" onClick={() => modelSwap.answer('keep')}>{modelSwapKeepLabel(modelSwap.offer)}</Button>
      <Button variant="primary" testId="model-swap-confirm" onClick={() => modelSwap.answer('swap')}>{modelSwapConfirmLabel(modelSwap.offer)}</Button>
    </>}><p data-testid="model-swap-question">{modelSwapQuestion(modelSwap.offer)}</p></Dialog>}
    {runtimeRestart && <RuntimeRestartDialog onClose={() => setRuntimeRestart(false)} restart={toolsApi.restartWindows} />}
    {codexRestart && <RuntimeRestartDialog reason="codexDesktop" onClose={() => setCodexRestart(false)} restart={toolsApi.restartWindows} />}
    {/* 气泡、状态栏、侧栏的「重启并安装」在原地弹确认框，不先跳到版本更新页（11-10）。 */}
    {installConfirmOpen && <UpdateInstallConfirm api={native} update={update} open onClose={closeInstallConfirm} />}
    {/* 点「取消」或关掉框都是不换：install 收到 false，什么都不动。 */}
    {managedSwitch && <Confirm {...managedSwitchConfirmation(managedSwitch.version)} testId="managed-switch-confirm" onOk={() => managedSwitch.answer(true)} onClose={() => managedSwitch.answer(false)} />}
    {confirmation && <Confirm title={confirmation.title} body={confirmation.body} danger={confirmation.danger} okLabel={confirmation.label} cancelLabel={confirmation.cancelLabel} loading={confirmBusy} onClose={() => setConfirmation(old => old === confirmation ? null : old)} onOk={() => runConfirmed(confirmation)} />}
  </AccountMoneyProvider></OnlineStatusContext.Provider></AccountSubscriptionContext.Provider></AccountBalanceContext.Provider>
}

export function AccountSwitcherDialog({
  open,
  busy,
  onClose,
  children,
}: {
  open: boolean
  busy: boolean
  onClose: () => void
  children: ReactNode
}) {
  function close() {
    if (!busy) onClose()
  }
  return (
    <Dialog
      open={open}
      title="切换账号"
      width={480}
      busy={busy}
      onClose={close}
      footer={
        <Button onClick={close} disabled={busy} testId="account-switcher-done">
          完成
        </Button>
      }
    >
      {children}
    </Dialog>
  )
}

export default function RendererV2App({ api, accelerationPreview = false }: { api?: XingmangApi; accelerationPreview?: boolean }) {
  const native = api ?? getBridge()
  if (!native) return <Splash phase="请从桌面应用打开工具箱" error="浏览器页面未连接本机服务。" />
  return <FailureBoundary native={native}><PanelReporter value={native}><MotionRoot><ToastProvider><RuntimeApp native={native} accelerationPreview={accelerationPreview} /></ToastProvider></MotionRoot></PanelReporter></FailureBoundary>
}
