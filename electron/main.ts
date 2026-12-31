import path from 'node:path'
import os from 'node:os'
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  Menu,
  nativeImage,
  nativeTheme,
  net,
  powerMonitor,
  powerSaveBlocker,
  protocol,
  screen,
  session,
  shell,
  utilityProcess,
  webContents,
  type BaseWindow,
  type WebContents,
} from 'electron'
import { AnnouncementReadStore } from './announcement-read-store'
import { createImageUpscaleService, resolveImageUpscaleModelPath, resolveImageUpscaleOrtDirectory } from './image-upscale-service'
import { createAnnouncementImageReader } from './announcement-image'
import type { AccelerationExpiryNotice } from './acceleration-expiry-notice'
import type { AccelerationInterruptionNotice } from './acceleration-interruption-notice'
import { createAccelerationPower } from './acceleration-power'
import { createAccelerationService } from './acceleration-service'
import type { AccelerationBundleCheck } from './acceleration-contract'
import { createAccelerationPreferenceStore } from './acceleration-preference-store'
import { hasAccelerationProxyRecoveryRecords, readAccelerationDevelopmentConfig, type AccelerationDevelopmentHost } from './acceleration-development-host'
import { readBundledAccelerationConfig } from './acceleration-bundled-config'
import { createAiChatHistoryStore } from './ai-chat-history-store'
import { createVideoStudioProjectStore } from './video-studio-project-store'
import { chatTextFileExtensions, createChatTextFileService } from './ai-chat-text-files'
import { readBoundedFilePrefix } from './bounded-file'
import { createChatHistoryFlush } from './chat-history-flush'
import { createManagedKeyReplacementStore } from './managed-key-replacement-store'
import type { StoredManagedCliKey } from './managed-cli-key-store'
import { AppSettingsStore, readAppSettings, type AppTheme } from './app-settings'
import { calculateUiZoom, mainWindowMinimumSize, resolveSystemTextSizeUpdate, resolveWindowPlacement, shouldDefaultToLargeText } from './window-preferences'
import { attachEditContextMenu } from './context-menu'
import { askUiCloseChoice, dismissUiCloseChoice } from './platform/close-choice-bridge'
import { createSensitiveClipboard } from './sensitive-clipboard'
import { discardSkillArchiveExtractions } from './skill-archive'
import { rememberClearedImageSkillOwner } from './agents/image-skill-account'
import { createMenuBarRecovery, fitOversizedWindow, preferredWindowBounds, recoverOffscreenWindow, rememberWindowFit, revealMainWindow, watchMainWindowRecovery } from './window-recovery'
import { createWindowLifecycle } from './window-lifecycle'
import { createAccelerationHostLoader, createAccelerationRouting, createAccelerationServices, type AccelerationHostOptions } from './bootstrap/acceleration'
import { createAccountClientFactory, createAccountStorage } from './bootstrap/accounts'
import { createRealmBusinesses } from './bootstrap/ai-services'
import { createDiagnostics } from './bootstrap/diagnostics'
import { createChatQuit, createQuitCleanup } from './bootstrap/lifecycle'
import { createNetworkRoutes, startToolRouteFollowing } from './bootstrap/network-routes'
import { startCodexPayloadWatch } from './bootstrap/codex-payload-watch'
import { createCodexPayloadNoticeBoard } from './codex-payload-limit'
import { createUpdateFeed } from './bootstrap/updates'
import { installLeftoverStartupDelayMs, measureInstallLeftovers, sweepInstallLeftovers } from './install-leftovers'
import { resolveRealmDataRoots } from './realm-data-roots'
import { listCanvasProjectAssetDirectories } from './canvas-project-store'
import { createBlankCanvasProjectCreator } from './canvas-blank-project'
import { createCanvasProjectImageIntake } from './canvas-project-image-intake'
import { createCanvasProjectMediaIntake } from './canvas-project-media-intake'
import { createVideoStudioToCanvasOpener } from './video-studio-to-canvas-migration'
import { createStorageUsageService } from './storage-usage-service'
import { launchArgumentsRelaunchedWithout } from './launch-argument-relaunch'
import { createLoginQuietPeriod, hasLoginLaunchArgument, loginQuietPeriodMs, resolveLoginLaunch, shouldRevealInitialWindow, windowsAppUserModelId } from './login-launch'
import { buildChatReplyQuitPrompt, buildCloseWindowWarning, buildUnfinishedRestartWorkPrompt, confirmQuitInterruptions, confirmUpdateRestart, confirmWindowsRestartWork, countUnsavedWorks, describeNotKept, describeUnsavedWorks, isRollbackInstall, resolveInstallableUpdateOnQuit, resolveInterruptibleInstallTask, stoppedByQuit, waitForUpdateInstallFailure, waitForWindowsUpdateHandoff, type ChatReplyQuitPrompt, type InterruptibleInstallTask, type UnfinishedRestartWork, type UnfinishedRestartWorkPrompt } from './quit-blocking-tasks'
import { createUpdateInstallPrompter, selectQuitUpdate } from './update-install-prompt'
import { LAUNCH_INSTALL_NOTICE_MS, QUIT_INSTALL_NOTICE_MS, buildAutoInstallNotice, canInstallUnattended, createPendingUpdateStore, decideLaunchInstall, decideQuitInstall, isBackgroundInstallFailed, isRelaunchAfterBackgroundInstall, memoizeUnattendedInstall, quitInstallPrompt, resolveDownloadedVersionToRecord, resolveLaunchInstallMode, resolveRecordToWriteAtLaunch, shouldStillInstallAtLaunch, undoLaunchInstallAttempt, undoQuitInstallAttempt, type LaunchInstallAttempt, type LaunchInstallMode, type QuitInstallAttempt } from './auto-update-install'
import { createWindowResponsivenessGuard } from './window-responsiveness'
import { createRendererCrashRecovery, rendererRecoveryReason, type RendererCrashRecovery } from './renderer-crash-recovery'
import { createRendererRelease, type RendererRelease, type RendererReleaseLogEvent } from './renderer-release'
import { createReleasedRendererWatch, noticeFingerprint } from './released-renderer-watch'
import { createBalanceAlerts, createSpendSpikeRecordStore, readSpendBaseline } from './balance-alerts'
import { createEmptyBalanceRecordStore } from './empty-balance-alert'
import { attachRendererDelivery, captureNotificationAccount, currentCliNotificationScope, detachRendererDelivery, setNotificationAccount, type NotificationAccount } from './platform/renderer-delivery-bridge'
import { resolveUsableSubscription } from './subscription-summary'
import { createApplicationTray, resolveTrayUpdateEntry, trayKeepAwakeLabel, trayRemoteControlOpenFailedTitle, traySubscriptionLabel, type ApplicationTrayController } from './application-tray'
import { createWindowsTaskbarThemeReader, WINDOWS_SETTING_CHANGE_MESSAGE } from './windows-taskbar-theme'
import { readWindowsTextScaleFactor } from './windows-text-scale'
import type { TrayAccelerationCoordinator } from './tray-acceleration'
import { createExternalDeepLinkInbox } from './external-deep-links'
import { buildCanvasProjectFileOpenFailurePrompt, createCanvasProjectFileInbox, withoutCanvasProjectFileArguments } from './canvas-project-file-launch'
import { createVaultFiles } from './vault-files'
import { createDesktopNotificationController } from './desktop-notifications'
import { inspectDeviceHardware, isLowEndDevice } from './device-profile'
import { buildUnexpectedExitRelaunchArgs, describeUnexpectedExitError, recordUnexpectedExit, takeUnexpectedExitNotice, unexpectedExitRecordPath } from './unexpected-exit'
import { clearDisplayCrashRecord, inspectDisplayLaunch, isDisplayCrash, pruneStaleDisplayCrashRecord, recordDisplayCrash, type DisplayLaunch } from './display-compat'
import { ConfigBackupStore } from './backups'
import { crashReportDist, crashReportDsn, crashReportEnvironmentName, crashReportRelease, crashReportSelfTestEnvironmentKey, shouldReportCrashes } from './crash-report'
import { createCrashReporter, createReportBudget } from './crash-reporter'
import { collectRendererCallStack, mainHangReportInput, rendererHangReportInput, shouldReportHangsThisSession } from './hang-report'
import { createMainHangWatchdog } from './main-hang-watchdog'
import { classifyNetworkFailure } from './network-failure'
import { PlatformSettingsStore } from './platform/settings-store'
import { platformCapabilitiesFor } from './platform-capabilities'
import {
  resolveUsageOs,
  resolveUsageUpdateState,
  shouldSendUsageStats,
  usageAccountKind,
  usageEventForOperation,
  usageEventForUpdate,
  usageRouteChoice,
  usageToolInventory,
  type UsageStatsEvent,
  type UsageUpdateView,
} from './usage-stats'
import { createMainStallMonitor, createUsageStatsReporter } from './usage-stats-reporter'
import { buildClientVersionReport, shouldSendClientVersionReport } from './client-version-report'
import { createClientVersionReporter } from './client-version-reporter'
import { activeProviderIds, cliCatalog, isProviderId } from './catalog'
import { externalClientOfficialDownloadUrls } from './external-client-contract'
import { gitWindowsDownloadUrl } from './git-runtime'
import { applicationResponseHeaders, rendererCallStackFeature } from './app-protocol'
import { canvasProtocolScheme, canvasSecurityResponseHeaders } from './canvas-protocol'
import { createCanvasAccountSummaryReader, freshCanvasBalanceUsd } from './canvas-account-summary'
import { createCanvasPriceSnapshotReader } from './canvas-price-snapshot'
import { createCanvasWindowController } from './canvas-window'
import { resolveCodexHomeContext } from './codex-home'
import { runCodexContextLimitsMigration } from './codex-config-migration'
import { recoverPendingToolRoutes } from './tool-route-recovery'
import { runClaudeDesktopModelRepair } from './claude-desktop-model-repair'
import { claudeDesktopStartupWorkDelayMs } from './claude-desktop-model-check'
import { findExecutable, isTrustedHighIntegrityExecutable, trustedCommandEnvironment } from './command-runner'
import { CodexExtensionService, isCodexCliInstalled, sumSkillImportLeftoverSweeps } from './codex-extensions'
import { CodexSessionsService } from './codex-sessions'
import { buildAccountIdentity, createAccountIdentityTracker } from './account-identity-tracker'
import { createRealmAccountService } from './realm-account-service'
import { isRegularFile, resolveLinuxPasswordStore } from './linux-password-store'
import { resolveLinuxImeSwitches } from './linux-ime'
import { probeLinuxTrayHost } from './linux-tray-host'
import { describeLinuxDesktopSession, readLinuxSystemName } from './linux-os-release'
import { createRealmServiceDispatch } from './realm-service-dispatch'
import { createAccountWorkGate } from './account-work-gate'
import { createAccountStartupGate } from './account-startup-gate'
import { createAccountRestoreRetry } from './account-restore-retry'
import { ProviderExtensionService } from './provider-extensions'
import { ProviderSessionsService } from './provider-sessions'
import { guardProcessOutputStreams } from './process-stream-errors'
import { ensureCiUserAgentMarker } from './ci-user-agent'
import { installThirdPartyUserAgentPolicy } from './third-party-user-agent'
import { configureRelocatedFolderAccess } from './relocated-folders'
import { createRemoteFeatureGate } from './remote-feature-gate'
import { createInstallAccountCheck } from './install-account-gate'
import { setDesktopBucketObjectAccess, setDesktopBucketObjectSigner } from './desktop-package-bucket'
import { createDesktopBucketTicketSigner } from './desktop-bucket-ticket'
import { issueCodexStartupTicketFor } from './codex-startup-ticket'
import type { CodexStartupTicket } from './codex-desktop-startup-route'
import { RuntimeLogStore } from './runtime-log'
import { hostNotifier } from './platform/host-notification-bridge'
import { hiddenWindowNotification, hostNotificationMessage, type PlatformHostNotification } from './platform/notifications'
import { attachPrivacyChangeListener } from './platform/privacy-change-bridge'
import { attachAppearanceChangeListener, type PlatformAppearanceSnapshot } from './platform/appearance-change-bridge'
import { attachProxyBypassState } from './platform/proxy-bypass-bridge'
import { attachTrayAvailability } from './platform/tray-availability-bridge'
import { networkSettingsTarget } from './proxy-bypass'
import { macosAppManagementSettingsUrl } from './macos-desktop-app-update'
import { attachPlatformAuditLog } from './platform/runtime-log-bridge'
import { migrateLegacyWindowsLoginItem } from './platform/system-service'
import { recordStartupFailure, redactHomeDirectory } from './startup-log'
import { inspectProviderConfig, syncXingmangImageMcpConfigs } from './config-files'
import { readCrashReportRedaction } from './diagnostics-redaction'
import { attachNotUtf8ConfigRewriteLog } from './config-files-context'
import { configReadCacheMaxAgeMs } from './config-read-cache'
import { rootedMainServiceOptions } from './main-service-options'
import {
  buildMacosInstallLocationNotice, buildMacosMoveFailureNotice, inspectMacosInstallLocation,
  moveMacosAppToApplications, type MacosInstallLocationChoice, type MacosInstallLocationNotice,
} from './macos-install-location'
import { probeRelayStatus } from './diagnostics-proxy-software-check'
import { relayDirectProbeTimeoutMs } from './relay-no-proxy'
import { privacyPolicyUrl, relaySiteExternalUrls, relaySites, resolveRelaySite, sub2ApiSupportServiceUrl, supportServiceUrl, userAgreementUrl } from './relay-sites'
import { createChromiumSessionFetch } from './chromium-session-fetch'
import { createPaymentWindowController, resolvePaymentAccountOwner, resolvePaymentAppLaunchScheme, type PaymentWindowProxyMode } from './payment-window'
import { createInvoicePortalWindowController, type InvoicePortalIdentity } from './invoice-portal-window'
import { createPaymentOrderStatusReader } from './payment-status-reader'
import { createVideoStudioRequests, registerIpcHandlers, type AppWindowMode, type IpcRegistrationOptions } from './ipc'
import {
  createOrcaWorkbenchHost,
  resolveOrcaAccountLeaseFromSession,
} from './orca-workbench-host'
import { createCodexhostHost } from './codexhost-host'
import { removeMacLoginItem, removeMacManagedTools, resolveMacAppBundlePath, runMacUninstall } from './macos-uninstall'
import { clearLoginAndRemoteRecords, clearUpdaterCache, removeCliHooksRememberingRestore, resolveUpdaterCacheDirectory } from './uninstall-cleanup'
import {
  clearXingmangAiSkillSecrets,
  installXingmangAiSkillFiles,
  resolveXingmangAiBundledSkillRoot,
  XINGMANG_IMAGE_MCP_NO_NODE_WARNING,
} from './xingmang-ai-skill'
import { buildXingmangImageMcpInvocation, resolveXingmangImageNodeExecutable } from './xingmang-ai-mcp'
import { resolveClaudeStatusLineScriptPath } from './claude-status-line'
import { cliHookEventsDirectory, resolveCliHookScriptPath } from './cli-hooks'
import { resolveBundledAntigravityChinesePackPath } from './antigravity-desktop-chinese'
import { resolveBundledCodexModelCatalogPath, resolveBundledDeepSeekCodexModelCatalogPath } from './codex-model-catalog'
import { createCliHookEventMonitor } from './cli-hook-events'
import { createCliKeepAwake } from './cli-keep-awake'
import { createInstallKeepAwake } from './install-keep-awake'
import { resolveProjectInstructionsTemplatePath } from './project-instructions'
import { ipcEventChannels, type AccountBalance, type AccountSubscriptionSelf, type AppUninstallRequest, type IpcEventPayload, type RendererNavigationTarget, type RendererRestartWork, type SettingsSaveIssue, type UiScaleShortcut, type UnexpectedExitNotice, type XingmangEventContract } from './ipc-contract'
import {
  shouldUseManualUninstallVisualFixture,
  withManualUninstallVisualFixture,
} from './manual-uninstall-visual-fixture'
import {
  isAllowedAppNavigationUrl,
  resolveAllowedExternalUrl,
  resolvePackagedApplicationFile,
  resolveTrustedMainWindow,
  type ApplicationUrlPolicy,
} from './security'
import {
  parseChromiumProxyResult,
  subprocessDownloadProxyEnvironment,
} from './download-proxy'
import {
  createSystemService,
  type SystemService,
  type SystemSnapshot,
} from './system-service'
import { installAfterConfirmation, type UpdateSnapshot } from './updater'
import { buildUpdateStateLogDetail, createUpdateStateLogFilter } from './update-state-log'
import { createLastRunVersionStore, hasPriorRunRecord, readBundledReleaseNotes, resolveInstalledRelease } from './installed-release'
import { appReleaseDownloadUrlFor } from './app-download-page'
import { createReleaseGuardStore } from './release-guard-store'
import { resolveCliModelHints } from './cli-model-hints-store'
import type { AccountGroupHints } from './managed-cli-groups'
import type { CliModelHints } from './cli-model-defaults'
import { inspectWindowsElevationCapability, resolveWindowsCliExecutionModeDetailed, type WindowsElevationCapability } from './windows-elevation'
import { ensureDirectoryOnWindowsUserPath, removeDirectoryFromWindowsUserPath } from './windows-cli-shell-access'
import { ensureMacosShellProfile } from './macos-shell-profile'
import { syncLinuxTerminalCommands, type LinuxTerminalCommandsReason } from './linux-shell-profile'
import {
  applyWindowTheme,
  buildMacApplicationMenuTemplate,
  closeDecisionDialogText,
  platformWindowOptions,
  rendererCrashRecoveryDetail,
  resolveWindowPalette,
  setWindowChrome,
  titleBarOverlayHeight,
  v1WindowChrome,
  windowIconFileName,
  type MacMenuUiSwitch,
} from './window-presentation'
import { uiPageNames } from './ui-page-names'
import { createUiSupportHost } from './bootstrap/ui-support-host'
import type { UiRequestedPage } from './ui-bridge/contract'
import { toolInstallWorkLabel } from './bootstrap/ui-domains/types'
import { createUiServicesHost, resolveUiShellSelection, type UiServicesHost, type UiShellSelection } from './bootstrap/ui-services'
import { createChatFileHost } from './bootstrap/chat-files'
import { createUiChatHost } from './bootstrap/ui-chat'
import { writeAtomicSafeUtf8File } from './safe-local-data'
import { createUiRecovery, type UiCrashPageQuery, type UiRecovery } from './bootstrap/ui-recovery'
import { createDeepSeekGroupChoice } from './native-chat/deepseek-group-choice'
import { createHostedChats } from './native-chat/internal/hosted-chats'
import { forceStopNativeChatProcesses, hasNativeChatProcesses, resumeNativeChatProcesses } from './native-chat/quit-processes'
import { createNativeChatService, type NativeChatServiceOptions } from './native-chat/service'
import { buildStartupFailureDialog, classifyStorageFailure, dataDriveLetter } from './startup-failure'
import { installMainWindowFrameNavigationGuard } from './platform/frame-navigation'
import { codexDesktopStoreUrl } from './codex-desktop-install-failure'
import { claudeDesktopOfflinePackagesUrlFor } from './claude-desktop-install-failure'
import { accountSiteFor, resolvePackageSite } from './package-site'
import { createCodexRemote } from './bootstrap/codex-remote'
import { createCodexRemoteKeepAwake } from './codex-remote-keep-awake'
import { resolveRemoteControlMode, resolveRemoteTrayState } from './remote-control/offered'
import { sharedRemoteSystemLock } from './remote-control/system-lock'
import { remoteChannelsReadyToEnable, type CodexRemoteReleaseAction, type CodexRemoteResetReason } from './codex-remote-service'
import { feishuDeveloperConsoleUrl, type CodexRemoteSnapshot } from './codex-remote-channel'
import { deepSeekPlatformApiKeysUrl } from './deepseek-platform'

guardProcessOutputStreams()
// GitHub Actions 里起的星芒，请求的 UA 末尾带「 ci」，服务端数装机量时剔掉（ci-user-agent.ts）。
// 要赶在任何会话、任何请求之前，所以放在这里。
ensureCiUserAgentMarker(app, process.env)
// 发给自家站点以外的请求，UA 里不带「xingmang-ai-manager/版本」，外人从访问记录查不到仓库；自家站点照旧
// （third-party-user-agent.ts）。改的是默认 UA，同样要赶在任何会话之前，并且在 CI 记号之后。
const applyThirdPartyUserAgentPolicy = installThirdPartyUserAgentPolicy(app)

const applicationPackage = require('../package.json') as {
  xingmangAccelerationBundle?: unknown
  xingmangLocalBuild?: unknown
  xingmangTestingBuild?: unknown
  xingmangUnsignedRelease?: unknown
  xingmangPackageSite?: unknown
  xingmangUi?: unknown
}
// 哪个站的包（package-site.ts）：只有历史站那套在包里写了这一项，读不到就是星芒站，跟以前一样。
const packageSite = resolvePackageSite(applicationPackage.xingmangPackageSite)

const nonSiteExternalUrlAllowlist = [
  'https://nodejs.org/',
  'https://www.python.org/downloads/',
  // 首页运行环境行的「下载 Git」按钮只在 Windows 出现，落点就是这一条（I12 全等匹配）。
  gitWindowsDownloadUrl,
  // 首页 WorkBuddy 一行，以及缺少系统 winget 时 Claude Desktop、OpenCode 两行的「去官网下载」（逐条全等）。
  ...Object.values(externalClientOfficialDownloadUrls),
  'https://chatgpt.com/download/',
  // Codex 桌面端装不上时错误框里的「前往微软商店安装」（第十九批 5）。
  codexDesktopStoreUrl,
  // Claude Desktop 装不上时错误框里的「下载离线安装包」：教程站「备用安装包」那一节（D64）。
  // 历史站那套包换成历史站教程页的同一节，每套包只放行自己那一条。
  claudeDesktopOfflinePackagesUrlFor(packageSite),
  // 「必须更新」那层提示里自动更新走不通时的「打开下载页」，同上按这一包是哪个站的。
  appReleaseDownloadUrlFor(packageSite),
  // 手机遥控卡飞书那块的「打开飞书开放平台」（YF-4，yoyo 2026-11-11 北京 20:47 亲手打字「飞书网址加」）：
  // 只这一条，带别的路径、参数的照样拦下。
  feishuDeveloperConsoleUrl,
  // Codex 配置框选「DeepSeek 开放平台」时的「前往 DeepSeek 开放平台创建密钥」（yoyo 2026-12-01「DS正式文案确认」）：
  // 只这一条，配置框读同一个常量，带别的路径、参数的照样拦下。
  deepSeekPlatformApiKeysUrl,
] as const

// Every relay site's own destinations (marketing and keys pages) is derived
// from relay-sites.ts. Recharge stays in the desktop account center.
const externalUrlAllowlist = [
  ...nonSiteExternalUrlAllowlist,
  ...relaySiteExternalUrls(relaySites),
  // 注册/登录弹窗与欢迎页脚的用户协议/隐私政策链接(I12 全等匹配)。
  userAgreementUrl,
  privacyPolicyUrl,
  supportServiceUrl,
  sub2ApiSupportServiceUrl,
] as const

// The canvas runs third-party front-end code (I15), so the pages it may hand
// to the OS browser are only fixed destinations the synced kernel itself
// links to. The xingmang-canvas kernel has none (links inside generated text
// are content, not destinations to allow); the two infinite-canvas pages that
// used to sit here went away with that kernel (#1393), and so did the
// canvas-host:open-external channel that only they needed.
// scripts/verify-canvas-external-links.test.cjs fails when an entry here is
// not found in canvas-v2/src or canvas-v2/shared, so write plain string
// literals. Kept separate from externalUrlAllowlist above: the canvas
// window's setWindowOpenHandler/will-navigate checks only ever consult this
// list, so the canvas page can never reach a main-app destination (or vice
// versa) just because the two lists happened to be merged.
const canvasExternalUrlAllowlist: readonly string[] = []

const windowPreferenceAppliers = new WeakMap<WebContents, () => void>()
const windowPreferenceFlushers = new WeakMap<WebContents, () => Promise<void>>()
const rendererCrashRecoveries = new WeakMap<WebContents, RendererCrashRecovery>()
const rendererReleases = new WeakMap<WebContents, RendererRelease>()

const updateCheckIntervalMs = 3 * 60 * 60 * 1_000
// 启动时看一眼本机配置就够了：内存和核数不会在运行中变化。
const lowEndDevice = isLowEndDevice(inspectDeviceHardware())
const packagedApplicationBaseUrl = 'xingmang://app/'

protocol.registerSchemesAsPrivileged([{
  scheme: 'xingmang',
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    codeCache: true,
    stream: true,
  },
}, {
  // Same privileges as xingmang:// above, granted to a second, independent
  // scheme so the isolated canvas window's resources never share a
  // rendererRoot (or a traversal bug) with the main app's. See
  // canvas-protocol.ts / canvas-window.ts for the request handler.
  scheme: canvasProtocolScheme,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    codeCache: true,
    stream: true,
  },
}, {
  scheme: 'xingmang-asset',
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true,
    stream: true,
  },
}])

function applicationUrlPolicy(uiShell: UiShellSelection): ApplicationUrlPolicy {
  return {
    rendererRoot: uiShell.rendererRoot,
    // A packaged binary must never accept an environment-provided renderer.
    // That value is intentionally limited to the local development process.
    devServerUrl: app.isPackaged
      ? undefined
      : (uiShell.activeUi === '1.0' ? process.env.XINGMANG_PANELS_DEV_SERVER_URL : process.env.VITE_DEV_SERVER_URL),
    packagedBaseUrl: packagedApplicationBaseUrl,
  }
}

function readDocumentsDirectory(): string | null {
  try {
    return app.getPath('documents')
  } catch {
    // 无法读取「文档」时只解析原来的回退位置，不试写旧作品目录。
    return null
  }
}

// dist-canvas/ is a build artifact (scripts/copy-canvas-assets.mjs copies it
// from the sibling xingmang-canvas repo's own dist/ output at compile time;
// see the task report for why it is not vendored into git) that sits next to
// dist/ and dist-electron/ at the project root, and is packaged the same way
// dist/ already is (electron-builder.config.cjs's `files` list). No dev
// server concept applies here -- the canvas window always loads the
// packaged build, never a live Vite server, in both dev and packaged runs.
function canvasDistRoot(): string {
  return path.join(__dirname, '..', 'dist-canvas')
}

function registerApplicationProtocol(policy: ApplicationUrlPolicy): void {
  protocol.registerFileProtocol('xingmang', (request, callback) => {
    const target = resolvePackagedApplicationFile(request.url, policy)
    if (!target) {
      callback({ error: -6 })
      return
    }
    callback({ path: target, headers: applicationResponseHeaders() })
  })
}

function windowForContents(contents: WebContents): BrowserWindow {
  const target = BrowserWindow.fromWebContents(contents)
  if (!target) throw new Error('未找到应用窗口')
  return target
}

function setWindowMode(contents: WebContents, _mode: AppWindowMode): void {
  const target = windowForContents(contents)
  const minimum = mainWindowMinimumSize(screen.getDisplayMatching(target.getBounds()).workAreaSize)
  target.setMinimumSize(minimum.width, minimum.height)
  windowPreferenceAppliers.get(contents)?.()
}

let resolveInitialWindowAppearance: (fallbackTheme: AppTheme) => {
  theme: AppTheme
  highContrast: boolean
  largeText: boolean
  reducedMotion: boolean
} = (theme) => ({ theme, highContrast: false, largeText: false, reducedMotion: false })

// 必须传：新界面没有系统标题栏，去改它的颜色 Electron 会抛错，设置明明存了却报失败。
function setWindowTheme(contents: WebContents, theme: AppTheme, customWindowButtons: boolean): void {
  const target = windowForContents(contents)
  const resolved = resolveInitialWindowAppearance(theme)
  const palette = resolveWindowPalette(theme, resolved.highContrast)
  applyWindowTheme(target, palette, process.platform, { customWindowButtons })
  windowPreferenceAppliers.get(contents)?.()
}

function recoverWindowPlacement(
  window: BrowserWindow,
  runtimeLog: RuntimeLogStore,
  systemService: Pick<SystemService, 'readStoredConfig'>,
  mainUi?: UiShellSelection,
): void {
  try {
    const controls = mainUi && {
      platform: process.platform,
      customWindowButtons: mainUi.customWindowButtons,
      zoom: window.webContents.getZoomFactor(),
      readUiScale: () => systemService.readStoredConfig().uiScale,
    }
    const moved = recoverOffscreenWindow(window, screen, controls)
    if (moved) {
      runtimeLog.log('info', 'window', 'window.recovered-offscreen', '已按屏幕可用区域调整窗口位置或大小', { bounds: moved })
      return
    }
    // 主窗口已按按钮位置和工作区高度处理；其他窗口照旧按整窗大小收回。
    if (controls) return
    const fitted = fitOversizedWindow(window, screen)
    if (fitted) runtimeLog.log('info', 'window', 'window.fitted-to-display', '窗口比所在屏幕的可用区域大，已收进这块屏', { bounds: fitted })
  } catch (error) {
    runtimeLog.exception('window', 'window.recover.failed', error)
  }
}

function createWindow(
  systemService: SystemService,
  urlPolicy: ApplicationUrlPolicy,
  runtimeLog: RuntimeLogStore,
  revealOnReady: () => boolean,
  uiShell: UiShellSelection,
  uiRecovery: UiRecovery | null,
): BrowserWindow {
  const stored = systemService.readStoredConfig()
  const initialAppearance = resolveInitialWindowAppearance(stored.theme)
  const placement = resolveWindowPlacement(stored.windowState, screen.getAllDisplays(), screen.getPrimaryDisplay().id, {
    platform: process.platform,
    customWindowButtons: uiShell.customWindowButtons,
    zoom: calculateUiZoom(stored.windowState?.bounds?.width ?? 0, stored.uiScale),
  })
  const palette = resolveWindowPalette(initialAppearance.theme, initialAppearance.highContrast)
  const windowIcon = path.join(app.getAppPath(), 'assets', 'brand', 'v3', windowIconFileName(process.platform))
  const window = new BrowserWindow({
    ...placement.bounds,
    minWidth: placement.minimumSize.width,
    minHeight: placement.minimumSize.height,
    show: false,
    backgroundColor: palette.background,
    ...platformWindowOptions(process.platform, palette, windowIcon, { customWindowButtons: uiShell.customWindowButtons }),
    title: '星芒AI管理工具',
    webPreferences: {
      preload: uiShell.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: !app.isPackaged,
      // Do not allow renderer navigation to recover arbitrary opener or
      // inherited browsing context state.
      webviewTag: false,
      navigateOnDragDrop: false,
    },
  })

  rememberWindowFit(window, stored.windowState?.bounds, placement.bounds)

  // Electron 默认没有右键菜单，客户手动复制、粘贴只能靠这个。
  attachEditContextMenu(window.webContents, {
    popup: (template) => { Menu.buildFromTemplate(template).popup({ window }) },
    writeText: (text) => {
      clipboard.writeText(text).catch((error: unknown) => runtimeLog.exception('window', 'context-menu.copy-link.failed', error))
    },
  })

  window.once('ready-to-show', () => {
    if (!revealOnReady()) {
      // 对隐藏的窗口调 maximize() 会把它直接显示出来，所以最大化留到第一次
      // 从托盘唤出时再做。
      if (placement.maximized) window.once('show', () => { window.maximize() })
      runtimeLog.log('info', 'window', 'launch.login-hidden', '开机自动启动，窗口留在托盘')
      return
    }
    if (placement.maximized) window.maximize()
    window.show()
  })
  watchMainWindowRecovery(window, () => recoverWindowPlacement(window, runtimeLog, systemService, uiShell))
  const applyPreferences = () => {
    if (window.isDestroyed() || window.webContents.isDestroyed()) return
    const current = systemService.readStoredConfig()
    const zoom = calculateUiZoom(window.getContentBounds().width, current.uiScale)
    if (Math.abs(window.webContents.getZoomFactor() - zoom) > 0.0001) window.webContents.setZoomFactor(zoom)
    if (process.platform !== 'darwin' && !uiShell.customWindowButtons) window.setTitleBarOverlay({ height: titleBarOverlayHeight(zoom) })
  }
  windowPreferenceAppliers.set(window.webContents, applyPreferences)
  let boundsTimer: ReturnType<typeof setTimeout> | undefined
  const saveWindowState = async () => {
    if (window.isDestroyed() || window.isMinimized() || window.isFullScreen()) return
    const windowState = { bounds: preferredWindowBounds(window, window.getNormalBounds()), maximized: window.isMaximized() }
    await systemService.updateStoredConfig({ version: 2, windowState })
  }
  windowPreferenceFlushers.set(window.webContents, async () => {
    if (boundsTimer) clearTimeout(boundsTimer)
    await saveWindowState()
  })
  const scheduleWindowSave = () => {
    if (boundsTimer) clearTimeout(boundsTimer)
    boundsTimer = setTimeout(() => {
      void saveWindowState().catch((cause) => runtimeLog.exception('window', 'preferences.save.failed', cause))
    }, 250)
  }
  window.on('resize', () => { applyPreferences(); scheduleWindowSave() })
  window.on('move', scheduleWindowSave)
  window.on('maximize', scheduleWindowSave)
  window.on('unmaximize', scheduleWindowSave)
  window.once('closed', () => { if (boundsTimer) clearTimeout(boundsTimer) })
  window.webContents.on('did-finish-load', applyPreferences)
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  installMainWindowFrameNavigationGuard(window.webContents)
  window.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedAppNavigationUrl(targetUrl, urlPolicy)) event.preventDefault()
  })
  // 重新加载也按此刻存的深浅色拼地址：webContents.reload() 带的是开窗那一刻的 ?theme=，
  // 中途换过深浅色的，重新加载出来第一帧又是旧的那套。缩到托盘后重新加载早就这么做了。
  const reloadPage = (recovered?: string) => {
    void window.loadURL(resolveMainWindowUrl(systemService.readStoredConfig().theme, recovered, uiShell)).catch((error) => {
      runtimeLog.exception('renderer', 'page.load.failed', error)
    })
  }
  const crashRecovery = createRendererCrashRecovery({
    // 一分钟里第一次中断：带上原因重新加载，界面据此回到中断前那一页、说一句「界面已自动恢复」
    // （以前回首页、开机那几句再来一遍，客户以为聊天记录没了）。
    reload: (restore) => {
      if (!restore) { reloadPage(); return }
      const reason = rendererRecoveryReason(restore.reason)
      runtimeLog.log('info', 'renderer', 'process.gone.restore-page', '重新加载后回到中断前的页面', { reason })
      reloadPage(reason)
    },
    prompt: async () => {
      // 1.0 界面有自己的兜底页，不弹这个框；换页会把界面进程重新拉起来。
      if (uiRecovery) { uiRecovery.fail('process-gone'); return 'dismiss' }
      const result = await dialog.showMessageBox(window, {
        type: 'warning', title: '界面异常', message: '星芒AI管理工具的界面多次出错，自动重新加载未能恢复。',
        detail: rendererCrashRecoveryDetail(process.platform),
        buttons: ['重新加载', '暂不处理'], defaultId: 0, cancelId: 1,
      })
      return result.response === 0 ? 'reload' : 'dismiss'
    },
    log: (event) => {
      if (event === 'reload.auto') { runtimeLog.log('warn', 'renderer', 'process.gone.reload', '界面进程退出后自动重新加载'); return }
      if (event === 'prompt.shown') { runtimeLog.log('warn', 'renderer', 'process.gone.prompted', '界面接连退出，已提示用户'); return }
      if (event === 'prompt.reload') { runtimeLog.log('info', 'renderer', 'process.gone.user-reload', '用户选择重新加载界面'); return }
      if (event === 'reload.reopen') { runtimeLog.log('info', 'renderer', 'process.gone.reopen-reload', '重新打开窗口时重新加载界面'); return }
      if (event === 'prompt.dismiss') runtimeLog.log('info', 'renderer', 'process.gone.dismissed', '用户暂不重新加载界面')
    },
    onError: (cause) => { runtimeLog.exception('renderer', 'process.gone.recover-failed', cause) },
  })
  rendererCrashRecoveries.set(window.webContents, crashRecovery)
  window.once('closed', () => { crashRecovery.dispose() })
  window.webContents.on('render-process-gone', (_event, details) => {
    // 缩在托盘里久了这里自己关掉的（renderer-release.ts），不是崩溃：不报、不自动重载。
    if (rendererReleases.get(window.webContents)?.consumeExpectedExit()) {
      runtimeLog.log('info', 'renderer', 'process.released', '窗口缩在托盘里，界面进程已关掉省内存', { reason: details.reason })
      return
    }
    runtimeLog.log('error', 'renderer', 'process.gone', '渲染进程异常退出', {
      reason: details.reason,
      exitCode: details.exitCode,
    })
    // A dead renderer leaves no JavaScript behind to report itself, so the
    // main process is the only place this can be observed at all. An orderly
    // teardown reaches here too on some shutdown paths and is not a crash.
    if (details.reason === 'clean-exit') return
    crashReporter.report({
      mechanism: 'render-process-gone',
      source: 'renderer',
      level: 'fatal',
      error: new Error(`渲染进程异常退出：${details.reason}`),
      context: `exitCode=${details.exitCode}`,
    })
    if (window.isDestroyed()) return
    // 兜底页自己的进程也退了，再自动加载主界面只会接着崩。
    if (uiRecovery?.showingCrashPage) uiRecovery.fail('process-gone')
    else crashRecovery.handleGone(details.reason)
  })
  window.webContents.on('did-finish-load', () => {
    runtimeLog.log('info', 'renderer', 'page.loaded', '渲染页面加载完成')
    uiRecovery?.pageLoaded(isUiCrashPageUrl(window.webContents.getURL()) ? 'crash' : 'interface')
  })
  window.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return
    runtimeLog.log('error', 'renderer', 'page.load.failed', errorDescription, {
      errorCode,
      url: validatedUrl,
    })
    uiRecovery?.fail('load-failed', { failedPage: isUiCrashPageUrl(validatedUrl) ? 'crash' : 'interface' })
  })
  const responsiveness = createWindowResponsivenessGuard({
    prompt: async (signal) => {
      const result = await dialog.showMessageBox(window, {
        type: 'warning', title: '界面无响应', message: '星芒AI管理工具的界面暂时无响应。',
        detail: '可稍候片刻，界面通常会自动恢复。重新加载仅会重启界面，正在进行的安装、下载和已保存的设置均不受影响，但界面上尚未保存的输入将丢失。',
        buttons: ['继续等待', '重新加载'], defaultId: 0, cancelId: 0, signal,
      })
      return result.response === 1 ? 'reload' : 'wait'
    },
    reload: () => { reloadPage() },
    log: (event) => {
      if (event === 'prompt.shown') { runtimeLog.log('warn', 'renderer', 'window.unresponsive.prompted', '已提示用户界面无响应'); return }
      if (event === 'prompt.reload') { runtimeLog.log('warn', 'renderer', 'window.unresponsive.reload', '用户选择重新加载界面'); return }
      if (event === 'prompt.wait') { runtimeLog.log('info', 'renderer', 'window.unresponsive.wait', '用户选择继续等待'); return }
      runtimeLog.log('info', 'renderer', 'window.unresponsive.dismissed', '界面已恢复，提示自动关闭')
    },
    onError: (cause) => { runtimeLog.exception('renderer', 'window.unresponsive.failed', cause) },
  })
  // 同一次没响应 Electron 会连着报好几回，匿名使用统计只算一次，恢复以后再算下一次。
  let unresponsiveCounted = false
  window.on('unresponsive', () => {
    runtimeLog.log('warn', 'renderer', 'window.unresponsive', '应用窗口暂时无响应')
    if (!unresponsiveCounted) {
      unresponsiveCounted = true
      noteUsageEvent?.({ kind: 'hang', hang: 'unresponsive' })
    }
    reportRendererHang(window, runtimeLog)
    responsiveness.handleUnresponsive()
  })
  window.on('responsive', () => {
    unresponsiveCounted = false
    responsiveness.handleResponsive()
  })
  window.once('closed', () => { responsiveness.dispose() })

  void window.loadURL(resolveMainWindowUrl(stored.theme, undefined, uiShell)).catch((error) => {
    runtimeLog.exception('renderer', 'page.load.failed', error)
  })
  return window
}

// 关掉主窗口的界面进程（renderer-release.ts）。和别的页面共用同一个进程时不关，会把它们一起带走；
// 画布、付款窗口平时各有各的进程，这只是防万一。
function releaseRendererProcess(contents: WebContents): boolean {
  if (contents.isDestroyed() || contents.isCrashed()) return false
  const pid = contents.getOSProcessId()
  if (!(pid > 0)) return false
  const shared = webContents.getAllWebContents().some((other) => other !== contents && !other.isDestroyed() && other.getOSProcessId() === pid)
  if (shared) return false
  contents.forcefullyCrashRenderer()
  return true
}

const rendererReleaseLogMessages: Record<RendererReleaseLogEvent, string> = {
  'release.done': '窗口缩在托盘里有一阵了，关掉界面省内存',
  'release.deferred': '窗口缩在托盘里，还有事没做完，先不关界面',
  'release.skipped': '界面进程和别的页面共用，这次不关',
  'restore.started': '重新加载关掉的界面',
  'restore.failed': '关掉的界面没能重新加载，下次叫出窗口时再试',
  'restore.ready': '关掉的界面重新加载好了',
}

const chatLogMessages: Readonly<Record<string, string>> = {
  'native-chat.approval.unrecognized': '未能识别对话工具的确认请求',
  'native-chat.read-options.failed': '没能从对话工具读到模型和设置',
  'native-chat.account-models.failed': '没能读到当前账号的可用模型',
}

const uiCrashPageFile = 'crash.html'

function isUiCrashPageUrl(address: string): boolean {
  return URL.canParse(address) && new URL(address).pathname.endsWith(`/${uiCrashPageFile}`)
}

function setWindowAppearanceQuery(url: URL, initial: ReturnType<typeof resolveInitialWindowAppearance>): void {
  url.searchParams.set('theme', initial.theme)
  if (initial.highContrast) url.searchParams.set('hc', '1')
  if (initial.largeText) url.searchParams.set('largeText', '1')
  if (initial.reducedMotion) url.searchParams.set('reducedMotion', '1')
}

// 整个界面画不出来时换上的那一页。只靠地址带这几样，不等它再来问。
function resolveUiCrashPageUrl(initial: ReturnType<typeof resolveInitialWindowAppearance>, query: UiCrashPageQuery): string {
  const devServerUrl = !app.isPackaged ? process.env.XINGMANG_PANELS_DEV_SERVER_URL?.trim() : undefined
  const url = new URL(uiCrashPageFile, devServerUrl || packagedApplicationBaseUrl)
  setWindowAppearanceQuery(url, initial)
  url.searchParams.set('platform', process.platform === 'darwin' ? 'macos' : process.platform === 'linux' ? 'linux' : 'windows')
  if (query.failedAgain) url.searchParams.set('again', '1')
  if (query.canReturnToClassic) url.searchParams.set('classic', '1')
  return url.toString()
}

// 主窗口界面的地址：开发时连 Vite，打包后走 xingmang://。缩到托盘关掉界面以后重新加载也用它，
// 主题按那一刻的设置，免得先闪一下旧主题。
// recovered：界面进程中断后自动重新加载的这一次，值是退出原因（已过 rendererRecoveryReason）。
// 界面读到就回到中断前那一页并说一句，读完从地址里去掉（renderer-v2 features/app/renderer-recovery.ts）。
function resolveMainWindowUrl(theme: AppTheme, recovered: string | undefined, uiShell: UiShellSelection): string {
  const initial = resolveInitialWindowAppearance(theme)
  if (uiShell.activeUi === '1.0') {
    const devServerUrl = !app.isPackaged ? process.env.XINGMANG_PANELS_DEV_SERVER_URL?.trim() : undefined
    const url = devServerUrl ? new URL(devServerUrl) : new URL('index.html', packagedApplicationBaseUrl)
    url.searchParams.set('theme', initial.theme)
    if (uiShell.trayUiSwitch?.targetUi === 'classic') url.searchParams.set('classic', '1')
    return url.toString()
  }
  const previewOnboarding = !app.isPackaged && process.env.XINGMANG_ONBOARDING_PREVIEW === '1'
  const previewDashboard = !app.isPackaged && process.env.XINGMANG_DASHBOARD_PREVIEW === '1'
  const devServerUrl = !app.isPackaged ? process.env.VITE_DEV_SERVER_URL : undefined
  const url = devServerUrl ? new URL(devServerUrl) : new URL('index.html', packagedApplicationBaseUrl)
  setWindowAppearanceQuery(url, initial)
  if (previewOnboarding) url.searchParams.set('onboardingPreview', '1')
  if (previewDashboard) url.searchParams.set('dashboardPreview', '1')
  if (recovered) url.searchParams.set('recovered', recovered)
  return url.toString()
}

function focusExistingWindow(): boolean {
  // 群聊画预览图、画布、付款都有自己的窗口，画图的那扇还是藏着的。只有主窗口登记过界面释放。
  const window = BrowserWindow.getAllWindows().find((candidate) => rendererReleases.has(candidate.webContents))
  if (!window || window.isDestroyed()) return false
  revealMainWindow(window)
  reloadIfRendererGone(window)
  return true
}

// 崩溃询问框里选了「先不管」，界面进程就一直没回来；只把窗口叫到前面，用户看到的
// 还是那块空白（#1061 第 12 项）。
function reloadIfRendererGone(window: BrowserWindow): void {
  if (window.webContents.isDestroyed()) return
  // 缩在托盘里被关掉的界面由 renderer-release.ts 重新加载，不当崩溃再载一次。
  if (rendererReleases.get(window.webContents)?.restore('show')) return
  rendererCrashRecoveries.get(window.webContents)?.handleReopen(window.webContents.isCrashed())
}

// cancelId 指向的按钮也在 choices 里，所以按 Esc 和点那颗按钮走同一条路。
function askMacosInstallLocation(notice: MacosInstallLocationNotice): MacosInstallLocationChoice {
  const answer = dialog.showMessageBoxSync({
    type: 'warning',
    title: notice.title,
    message: notice.message,
    detail: notice.detail,
    buttons: [...notice.buttons],
    defaultId: notice.defaultId,
    cancelId: notice.cancelId,
  })
  return notice.choices[answer] ?? 'quit'
}

/** Resolved once, up front, so recording a failure never depends on a step that
 *  might itself be the thing that failed. */
function startupLogLocation(): { userDataDirectory: string | null } {
  try {
    return { userDataDirectory: app.getPath('userData') }
  } catch {
    // Fall back to the pure per-platform default inside startup-log.
    return { userDataDirectory: null }
  }
}

function recordFatalStartupFailure(phase: string, error: unknown): string | null {
  let version: string | null = null
  let packaged: boolean | null = null
  try {
    version = app.getVersion()
    packaged = app.isPackaged
  } catch {
    // Version metadata is a nicety; the stack is the part that matters.
  }
  return recordStartupFailure(error, { phase, appVersion: version, packaged }, startupLogLocation())
}

/**
 * The fatal-startup dialog. `showErrorBox` offered one button that quit, and
 * its text was the raw error (English, with the Windows user name in the
 * path). This one speaks plain Chinese, keeps the raw text behind "copy", and
 * loops so copying or opening the log folder does not dismiss it.
 */
async function presentStartupFailure(error: unknown, logPath: string | null): Promise<void> {
  const content = buildStartupFailureDialog(error, {
    platform: process.platform,
    homeDirectory: os.homedir(),
    dataDirectory: appValue(() => app.getPath('userData'), null),
    appVersion: appValue(() => app.getVersion(), null),
  })
  const copyLabel = '复制错误信息'
  const logLabel = '打开日志文件夹'
  const buttons = logPath ? [copyLabel, logLabel, '退出'] : [copyLabel, '退出']
  try {
    // Bounded so a dialog that keeps returning a non-exit answer cannot keep
    // the process alive forever.
    for (let round = 0; round < 10; round += 1) {
      const { response } = await dialog.showMessageBox({
        type: 'error',
        title: content.title,
        message: content.message,
        detail: content.detail,
        buttons,
        defaultId: buttons.length - 1,
        cancelId: buttons.length - 1,
        noLink: true,
      })
      const choice = buttons[response]
      if (choice === copyLabel) await clipboard.writeText(content.copyText)
      else if (choice === logLabel && logPath) await shell.openPath(path.dirname(logPath))
      else return
    }
  } catch {
    // Last resort: the message box itself failed. Still no raw error text.
    dialog.showErrorBox(content.title, content.message)
  }
}

// Set once the runtime log exists. A send failure before that (offline at
// launch) is simply dropped: the reporter must never become a second source
// of startup errors.
let reportCrashSendFailure: ((error: unknown) => void) | null = null
// 卡住时上报卡在哪（hang-report.ts）：这次打开抽没抽中、界面那一回报过没有。一次打开最多各报一回。
const hangReportsSampled = shouldReportHangsThisSession(Math.random())
let rendererHangReported = false

/**
 * 窗口没响应时问出界面正跑在哪段代码。只问这一次打开里的第一回，问不出来（页面一句 JS 都不跑、
 * 3 秒没回）就算了；跟着「自动发送错误报告」开关走，关着就连问都不问。
 */
function reportRendererHang(window: BrowserWindow, runtimeLog: RuntimeLogStore): void {
  if (rendererHangReported || !hangReportsSampled || !crashReportingEnabled()) return
  rendererHangReported = true
  void collectRendererCallStack(window.webContents.mainFrame).then((callStack) => {
    if (!callStack) {
      runtimeLog.log('info', 'renderer', 'window.unresponsive.stack-missing', '界面没响应时没能取到它卡在哪')
      return
    }
    crashReporter.report(rendererHangReportInput(callStack))
  })
}
// 匿名使用统计（usage-stats.ts）建得比主窗口晚一点；在那之前、和退出以后，窗口没响应就不数。
let noteUsageEvent: ((event: UsageStatsEvent) => void) | null = null
// 客户端版本上报（client-version-report.ts）也建得比账号服务晚；在那之前、和退出以后，登录态变了不用管。
let noteAccountChangedForVersionReport: (() => void) | null = null

/** 一个 Chromium 会话的 fetch（chromium-session-fetch.ts）：跳转原样交回，会扣费的请求不会被系统自己多发一次。 */
const chromiumSessionFetch = createChromiumSessionFetch({
  request: (options) => net.request(options),
  fromPartition: (partition) => session.fromPartition(partition),
})

/** `app` metadata is a nicety here; never let reading it become the crash. */
function appValue<T>(read: () => T, fallback: T): T {
  try {
    return read()
  } catch {
    return fallback
  }
}

// 反馈报告「错误报告：开/关」那一行问的也是这个函数（D61），跟真发不发说同一句话。
function crashReportingEnabled(): boolean {
  return shouldReportCrashes({
    packaged: appValue(() => app.isPackaged, false),
    localBuild: applicationPackage.xingmangLocalBuild === true,
    // Re-read per report so switching the preference off stops the very next
    // send, with no refresh plumbing between the settings handler and here.
    // The fallback is the opt-out, not the default: if the preference cannot
    // be read at all, staying silent is the answer the user cannot object to.
    crashReporting: appValue(
      () => new AppSettingsStore(path.join(app.getPath('userData'), 'settings.json')).read().crashReporting,
      false,
    ),
    env: process.env,
  })
}

/**
 * Composed at module scope, not inside whenReady: a crash during startup is
 * exactly the class of bug a user cannot report themselves, so the reporter
 * has to exist before the first line of startup work runs. Everything that
 * can leave the machine is built and redacted by crash-report.ts; this only
 * supplies the runtime facts and answers "is the switch on".
 */
const reportBudget = createReportBudget()
let crashReportRedaction = () => readCrashReportRedaction(inspectProviderConfig)
const crashReporter = createCrashReporter({
  budget: reportBudget,
  dsn: crashReportDsn,
  clientName: `xingmang-ai-manager/${appValue(() => app.getVersion(), '0.0.0')}`,
  runtime: {
    readRedaction: () => crashReportRedaction(),
    release: crashReportRelease(appValue(() => app.getVersion(), '0.0.0')),
    dist: crashReportDist(process.platform, process.arch),
    environment: crashReportEnvironmentName({
      packaged: appValue(() => app.isPackaged, false),
      testingBuild: applicationPackage.xingmangTestingBuild === true,
    }),
    homeDirectory: os.homedir(),
    appVersion: appValue(() => app.getVersion(), '0.0.0'),
    electronVersion: process.versions.electron ?? 'unknown',
    nodeVersion: process.versions.node,
    osPlatform: process.platform,
    osRelease: os.release(),
    arch: process.arch,
  },
  isEnabled: crashReportingEnabled,
  // net.fetch follows the session's proxy settings, which is what a user
  // behind a corporate proxy needs -- but it only exists once the app is
  // ready, and a startup crash happens before that.
  fetchImpl: (url, init) => (app.isReady() ? chromiumSessionFetch(session.defaultSession)(url, init) : fetch(url, init)),
  onSendFailure: (error) => { reportCrashSendFailure?.(error) },
})

/**
 * 显卡加速必须在 ready 之前决定：过了 ready 再调 disableHardwareAcceleration 不生效。
 * 读设置、读崩溃记录都不许挡启动，读不到就照常用显卡加速打开。
 */
function resolveDisplayLaunch(): DisplayLaunch | null {
  try {
    const dataDirectory = app.getPath('userData')
    const now = Date.now()
    const launch = inspectDisplayLaunch({
      dataDirectory,
      hardwareAcceleration: appValue(() => readAppSettings(path.join(dataDirectory, 'settings.json')).hardwareAcceleration, undefined),
      now,
    })
    try { pruneStaleDisplayCrashRecord(launch, now) } catch { /* 删不掉旧记录只是文件多几行，下次再删。 */ }
    return launch
  } catch {
    return null
  }
}

const displayLaunch = resolveDisplayLaunch()
if (displayLaunch && displayLaunch.mode !== 'accelerated') app.disableHardwareAcceleration()
// Linux：Chromium 不认识的桌面上，就算装了系统自带的密码保管它也不去用，登录就记不住
// （linux-password-store.ts）。和显卡加速一样必须在 ready 之前定，判断不了就不动。
const linuxPasswordStore = process.platform === 'linux'
  ? appValue(() => resolveLinuxPasswordStore({
      env: process.env,
      explicit: app.commandLine.hasSwitch('password-store'),
      isFile: isRegularFile,
    }), null)
  : null
if (linuxPasswordStore) app.commandLine.appendSwitch('password-store', linuxPasswordStore)
// Wayland 下中文输入法要 Chromium 自己开文字输入协议，ready 之后再开就晚了（linux-ime.ts）。
const linuxImeSwitches = process.platform === 'linux'
  ? appValue(() => resolveLinuxImeSwitches({ env: process.env, hasSwitch: (name) => app.commandLine.hasSwitch(name) }), [])
  : []
for (const imeSwitch of linuxImeSwitches) app.commandLine.appendSwitch(imeSwitch.name, imeSwitch.value)
// QUIC 断了 Chromium 会自己换成 TCP 再发一次，新建的连接也一样，会扣费的请求可能扣两次
// （fresh-connection-fetch.ts）。HTTP/2 上传很慢、服务器一直没出声时也一样（A41-1）。这两条都没有按会话或按请求
// 关的办法，只能整个不用，一律走 HTTP/1.1。代价是同一个会话对同一台主机最多同时六条连接；会扣费的请求各走
// 各的会话，不占这六条。
app.commandLine.appendSwitch('disable-quic')
app.commandLine.appendSwitch('disable-http2')
// 只准连自己那几个地方的窗口，网页里写的外面的地址也不许提前去查。每个窗口各自带的那一份（isolated-window.ts）
// 管不到浏览器另开进程的小框，这里整个软件都关掉。星芒自己的页面用不到。
app.commandLine.appendSwitch('blink-settings', 'dnsPrefetchingEnabled=false')
// 窗口没响应时要问得出界面卡在哪（collectJavaScriptCallStack）：Chromium 这项要在 ready 之前打开，页面还要
// 带 Document-Policy 头（app-protocol.ts）。只是让这一个接口能用，页面能做的事不变。已经有人给了
// --enable-features 就接在后面，不把人家的冲掉。
app.commandLine.appendSwitch('enable-features', [app.commandLine.getSwitchValue('enable-features'), rendererCallStackFeature].filter(Boolean).join(','))
// 这次是自动改的兼容方式、用户还没在提示里选：设置里动过这个开关就算选过了。
let displayCompatPending = displayLaunch?.mode === 'auto-compat'
// Set once the runtime log exists; a GPU crash before that is still recorded
// on disk, it just has no log line.
let logDisplayCrash: ((details: { reason: string; exitCode: number }, recordError: unknown) => void) | null = null
app.on('child-process-gone', (_event, details) => {
  if (!isDisplayCrash(details)) return
  let recordError: unknown = null
  try {
    if (displayLaunch) recordDisplayCrash(displayLaunch.recordPath, Date.now())
  } catch (error) {
    recordError = error
  }
  logDisplayCrash?.(details, recordError)
})
// 「现在重开」：退出流程真的走到 app.quit() 时才拉起新进程；用户在退出确认里点了
// 返回就撤掉，不然下一次随手关窗会莫名其妙又开一个。
let relaunchRequested = false
let runningWorkConfirmed = false

// Flipped once RuntimeLogStore exists; from then on it owns the record and the
// startup log must stay quiet, or ordinary runtime errors would accumulate in a
// file whose whole purpose is "the app could not start".
let runtimeLoggingActive = false

export function markRuntimeLoggingActive(): void {
  runtimeLoggingActive = true
}

// `uncaughtExceptionMonitor` observes without swallowing: registering a plain
// `uncaughtException` listener would suppress the default termination and let
// the app limp on in a broken state. Unhandled rejections are deliberately not
// hooked here for the same reason — adding a listener before whenReady would
// change what Node does with a rejection that currently ends the process. The
// whenReady `.catch` below already covers the entire async startup chain.
process.on('uncaughtExceptionMonitor', (error) => {
  // Reported from the one listener that is registered for the whole process
  // lifetime, so a crash before whenReady is covered by the same call as one
  // after it -- and neither is reported twice.
  crashReporter.report({ mechanism: 'uncaughtException', source: 'main', error, level: 'fatal' })
  if (runtimeLoggingActive) return
  recordFatalStartupFailure('uncaughtException', error)
})

const singleInstanceDisabledForDevelopment = !app.isPackaged
  && process.env.XINGMANG_DISABLE_SINGLE_INSTANCE === '1'
const hasSingleInstanceLock = singleInstanceDisabledForDevelopment
  || app.requestSingleInstanceLock()
if (!hasSingleInstanceLock) {
  app.quit()
} else {
  let focusWhenWindowIsReady = false
  const deepLinkInbox = createExternalDeepLinkInbox()
  let receiveDeepLink = (raw: string) => { deepLinkInbox.accept(raw) }
  for (const argument of process.argv) receiveDeepLink(argument)
  app.on('open-url', (event, url) => { event.preventDefault(); receiveDeepLink(url) })
  // 双击画布项目文件（D92）：Windows、Linux 的文件路径在启动参数里，Mac 发 open-file（第一次启动时
  // 在 ready 之前就发）。只收下事件，登录后再逐份确认预览。
  const canvasProjectFileInbox = createCanvasProjectFileInbox(process.platform)
  let receiveCanvasProjectFile = (raw: string): boolean => canvasProjectFileInbox.accept(raw)
  let openPendingCanvasProjectFile = (): void => {}
  for (const argument of process.argv.slice(1)) receiveCanvasProjectFile(argument)
  app.on('open-file', (event, filePath) => {
    event.preventDefault()
    receiveCanvasProjectFile(filePath)
  })
  if (!singleInstanceDisabledForDevelopment) {
    app.on('second-instance', (_event, argv) => {
      for (const argument of argv) receiveDeepLink(argument)
      let openedCanvasProjectFile = false
      for (const argument of argv.slice(1)) openedCanvasProjectFile = receiveCanvasProjectFile(argument) || openedCanvasProjectFile
      // 已经开着的时候开机项又拉起一次（比如注销再登录没关进程），那不是用户
      // 要看窗口，别把它顶到最前面。
      if (hasLoginLaunchArgument(argv)) return
      // 双击的画布项目由主窗口确认和预览。
      if (openedCanvasProjectFile) return
      if (!focusExistingWindow()) focusWhenWindowIsReady = true
    })
  }

  void app.whenReady().then(async () => {
    let loginItemMigration: unknown = false
    // Installers register the scheme; development must not take over installed links.
    if (app.isPackaged) app.setAsDefaultProtocolClient('xingmang')
    // Linux 的任务栏不一定有放托盘图标的地方，先在后台问一下，建托盘之前再看结果
    // （linux-tray-host.ts）。Windows、macOS 一直有，不问。
    const linuxTrayHost = process.platform === 'win32' || process.platform === 'darwin'
      ? null
      : probeLinuxTrayHost({
          env: trustedCommandEnvironment(process.env),
          isTrustedExecutable: (executable) => isTrustedHighIntegrityExecutable(executable, process.env),
        })
    // 客服要先分清是哪个发行版（linux-os-release.ts），检查页之外的「复制给客服」也带上。
    const linuxSystemNameRead = linuxTrayHost ? readLinuxSystemName() : null
    let linuxSystemLabel: string | null = null
    // Mac 菜单要在建主窗口之前设上，「设置…」（⌘,）点下去时才去找主窗口；主窗口建好之前点了不做事。
    let navigateFromAppMenu: ((target: RendererNavigationTarget) => void) | null = null
    let uiScaleFromAppMenu: ((shortcut: UiScaleShortcut, focusedWindow: BaseWindow | undefined) => void) | null = null
    function installMacMenu(uiSwitch?: MacMenuUiSwitch): void {
      const template = buildMacApplicationMenuTemplate(
        '星芒AI管理工具',
        (target) => navigateFromAppMenu?.(target),
        (shortcut, focusedWindow) => uiScaleFromAppMenu?.(shortcut, focusedWindow),
        uiSwitch,
      )
      Menu.setApplicationMenu(Menu.buildFromTemplate(template))
    }
    if (process.platform === 'win32') {
      app.setAppUserModelId(windowsAppUserModelId)
      Menu.setApplicationMenu(null)
      try {
        loginItemMigration = migrateLegacyWindowsLoginItem({
          app, platform: process.platform, packaged: app.isPackaged, executablePath: process.execPath,
        })
      } catch (error) {
        // 迁移不成最多是开机照旧弹一次窗口，不值得挡住启动。
        loginItemMigration = error
      }
    } else if (process.platform === 'darwin') {
      // BrowserWindow.icon does not control the Dock, especially under electron . in development.
      app.dock?.setIcon(path.join(app.getAppPath(), 'assets', 'brand', 'v3', 'app-icon.png'))
      installMacMenu()
    } else {
      // Linux 窗口和 Windows 一样自己画标题栏；Electron 默认那套英文 File / Edit / View
      // 菜单会在按 Alt 时从窗口顶上冒出来，里面还有「强制重新加载」「开发者工具」。
      Menu.setApplicationMenu(null)
    }
    // 白名单式收紧权限：仅放行剪贴板写入，否则复制配置等功能会静默失效
    // 往这里加 media（麦克风、摄像头）之前，先把中文用途说明加回 electron-builder.config.cjs：
    // Mac 包删掉了这几项说明（macUnusedElectronUsageDescriptions），没说明就碰设备，系统直接结束星芒。
    const allowedPermissions = new Set(['clipboard-sanitized-write'])
    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
      callback(allowedPermissions.has(permission))
    })
    session.defaultSession.setPermissionCheckHandler((_webContents, permission) =>
      allowedPermissions.has(permission),
    )
    session.defaultSession.setDevicePermissionHandler(() => false)
    // 默认会话建出来时 session-created 已经挂过了，这里只是保底，同一个会话不会挂两遍。
    applyThirdPartyUserAgentPolicy(session.defaultSession)
    // 纵深防御兜底：xingmang-canvas:// 的主防线是 canvas-window.ts 通过 protocol.handle +
    // createCanvasProtocolHandler 在协议回包层直接注入 CSP 与 nosniff（同时覆盖文档、ES Module
    // 与 Web Worker，因为 Electron 的 webRequest.onHeadersReceived 管不到 Worker 脚本）。这里保留
    // 一层 session 级兜底清洗，确保任何经默认会话返回的 xingmang-canvas:// 文档响应都只保留唯一一份
    // 标准 canvasContentSecurityPolicy。
    session.defaultSession.webRequest.onHeadersReceived(
      { urls: [`${canvasProtocolScheme}://*/*`] },
      (details, callback) => callback({
        responseHeaders: canvasSecurityResponseHeaders(details.responseHeaders),
      }),
    )
    // macOS 上本程序从不提权，一开始就能按普通权限对待「搬过家」的用户文件夹；
    // Windows 要等下面的管理员探测有了结论再定（relocated-folders.ts）。
    if (process.platform !== 'win32') configureRelocatedFolderAccess('same-user')
    const managerDataDirectory = app.getPath('userData')
    // 技能「从压缩包导入」解开放在这里，导入框关掉、开机时都清（skill-archive.ts）。
    const skillArchiveDirectory = path.join(managerDataDirectory, 'skill-archives')
    // 内置加速内核三十多兆，校验要整读一遍。它以前排在建窗口前面单独等，后来改成开机就读、建窗口不等（0.2.22
    // 性能体检第 4 条）；网络加速 2026-10-30 下线以后开机干脆不读（0.2.24 启动速度深查 S-3）：只有上次加速时崩了、
    // 系统代理没改回去（开机看一眼恢复记录就知道），或者真用到加速、检查页要报它坏没坏时才读，见下面
    // createAccelerationHostLoader。几处要它都是同一次读。失败先接住：交给谁之前被拒绝，会被当成没人处理的错误。
    let accelerationConfigRead: AccelerationHostOptions['read'] | null = null
    function readAccelerationConfig() {
      accelerationConfigRead ??= (app.isPackaged
        ? readBundledAccelerationConfig({ isPackaged: true, platform: process.platform, resourcesPath: process.resourcesPath,
          bundledMetadata: applicationPackage.xingmangAccelerationBundle })
        : readAccelerationDevelopmentConfig({ isPackaged: false, platform: process.platform, dataDirectory: managerDataDirectory })
      ).then((config) => ({ ok: true as const, config }), (error: unknown) => ({ ok: false as const, error }))
      return accelerationConfigRead
    }
    // 只有上次加速时崩了、系统代理还指着已经没了的端口（整台电脑上不了网）才在开机就读：看一眼恢复记录，有就马上开始读，
    // 和后面的迁移、命令行探测叠着跑，读完由 createAccelerationHostLoader 建宿主改回去。
    const accelerationRecoveryPending = hasAccelerationProxyRecoveryRecords(managerDataDirectory).catch(() => true)
    void accelerationRecoveryPending.then((records) => { if (records) void readAccelerationConfig() })
    // 正式安装包自带的加速文件读不通：多半被杀毒软件隔离或改动了。开发时没带加速
    // 文件照旧是「线路准备中」，只有安装包里本该有、却读坏了才这样说（第十六批 6）。
    // 网络加速 2026-10-30 下线（platform-capabilities.ts）：三个平台都没有加速了。加速文件照旧留着，
    // 开机改回上次留在半路的系统代理靠它（createAccelerationHostLoader）。
    const accelerationOffered = platformCapabilitiesFor().acceleration !== false
    // 下线以后检查页不再有「加速功能」这一行：客户用不着加速，文件坏了也没什么可做的，也就不为它去读文件。
    function readAccelerationBundleStatus(): Promise<'intact' | 'damaged' | null> {
      if (!app.isPackaged || !accelerationOffered) return Promise.resolve(null)
      return readAccelerationConfig().then((read) => !read.ok ? 'damaged' : read.config ? 'intact' : null)
    }
    // 「重新检查」连点几下只读一遍：内核文件有几十 MB。
    let accelerationBundleRecheck: Promise<AccelerationBundleCheck> | null = null
    function recheckAccelerationBundle(): Promise<AccelerationBundleCheck> {
      accelerationBundleRecheck ??= readBundledAccelerationConfig({ isPackaged: true, platform: process.platform,
        resourcesPath: process.resourcesPath, bundledMetadata: applicationPackage.xingmangAccelerationBundle })
        .then((config): AccelerationBundleCheck => config ? 'repaired' : 'damaged', (): AccelerationBundleCheck => 'damaged')
        .finally(() => { accelerationBundleRecheck = null })
      return accelerationBundleRecheck
    }
    const codexContext = resolveCodexHomeContext({
      isPackaged: app.isPackaged,
      env: process.env,
      userHome: os.homedir(),
    })
    const manualUninstallVisualFixtureEnabled = shouldUseManualUninstallVisualFixture({
      environmentValue: process.env.XINGMANG_E2E_MANUAL_UNINSTALL_FIXTURE,
      isPackaged: app.isPackaged,
    })
    const rootedOptions = rootedMainServiceOptions(codexContext)
    // 必须排在 RuntimeLogStore 写第一条之前：这次启动一写，运行日志就一定在了。
    const hadPriorRun = hasPriorRunRecord(managerDataDirectory)
    const runtimeLog = new RuntimeLogStore({
      directory: path.join(managerDataDirectory, 'logs'),
      appName: '星芒AI管理工具',
      appVersion: app.getVersion(),
      packaged: app.isPackaged,
    })
    markRuntimeLoggingActive()
    // Hooked the moment the log exists rather than after the startup dialogs:
    // from here on the module-level monitor stops writing the startup log, so
    // anything thrown in between would otherwise reach neither file.
    const onUncaughtException = (error: Error) => {
      runtimeLog.exception('main', 'uncaught.exception', error)
    }
    const onUnhandledRejection = (reason: unknown) => {
      runtimeLog.exception('main', 'unhandled.rejection', reason)
      crashReporter.report({ mechanism: 'unhandledRejection', source: 'main', error: reason })
    }
    reportCrashSendFailure = (error) => {
      runtimeLog.exception('telemetry', 'crash-report.send.failed', error)
    }
    process.on('uncaughtExceptionMonitor', onUncaughtException)
    process.on('unhandledRejection', onUnhandledRejection)
    // 退出清理只挂这一个 will-quit：下面各处按登记先后排进清单（bootstrap/lifecycle.ts），
    // 顺序由 main.test.ts 钉住，新加的一步登记在它该在的位置，别再另挂 will-quit。
    // 运行日志先改成当场写：will-quit 返回后进程就退了，排队的异步追加来不及落盘（#1335 第 3 条）。
    const quitCleanup = createQuitCleanup({
      onStepFailed: (step, error) => runtimeLog.exception('main', 'app.quit-cleanup.failed', error, { step }),
    })
    app.once('will-quit', () => {
      runtimeLog.writeSynchronouslyFromNowOn()
      quitCleanup.run()
    })
    // 上次是不是意外退出的：读完就记成「说过了」，这次启动里一直挂在窗口能力上，界面据此说一句。
    let unexpectedExit: UnexpectedExitNotice | null = null
    let exitTimes: readonly number[] = []
    try {
      unexpectedExit = takeUnexpectedExitNotice(unexpectedExitRecordPath(managerDataDirectory), Date.now(), times => { exitTimes = times })
    } catch (error) {
      runtimeLog.exception('main', 'app.unexpected-exit.read-failed', error)
    }
    if (unexpectedExit) {
      runtimeLog.log('warn', 'main', 'app.unexpected-exit.previous', unexpectedExit.relaunched ? '上次意外退出后已自动重开' : '上次意外退出，没有自动重开', {
        relaunched: unexpectedExit.relaunched,
        exits: unexpectedExit.exits.length,
      })
    }
    // desktop-entry registers the platform handlers before this store exists,
    // so their audit entries buffer in the bridge until it is handed over.
    attachPlatformAuditLog((level, source, event, message, detail) => {
      runtimeLog.log(level, source, event, message, detail)
    })
    // D78：只记日志，不提示客户。写回前就读出原文不是 UTF-8，写成以后才记，没写成的不算。
    attachNotUtf8ConfigRewriteLog(({ file, backup }) => {
      runtimeLog.log('warn', 'config', 'config.not-utf8-rewritten',
        '这份配置原来不是 UTF-8（多半是老记事本存的中文），写回后那几个字成了乱码，原样在备份里', { file, backup })
    })
    if (loginItemMigration === true) {
      runtimeLog.log('info', 'main', 'login-item.migrated', '旧版开机启动项已改成开机后留在托盘')
    } else if (loginItemMigration !== false) {
      runtimeLog.exception('main', 'login-item.migrate.failed', loginItemMigration)
    }
    runtimeLog.log('info', 'main', 'app.started', '应用主进程已启动', {
      version: app.getVersion(),
      packaged: app.isPackaged,
      platform: process.platform,
      arch: process.arch,
    })
    const relaunchedWithout = launchArgumentsRelaunchedWithout()
    if (relaunchedWithout) {
      // 正常的启动方式都列在 security.ts 的白名单里。客户日志里出现这一条，说明有一种
      // 没想到的启动方式：是正常的就补进白名单，不是的话多半是有人改过快捷方式。
      runtimeLog.log('warn', 'main', 'launch-arguments.relaunched', '启动参数里有不认识的开关，已去掉后重新打开', { switches: relaunchedWithout })
    }
    logDisplayCrash = (details, recordError) => {
      runtimeLog.log('error', 'display', 'gpu.gone', '显卡进程异常退出', { reason: details.reason, exitCode: details.exitCode })
      if (recordError) runtimeLog.exception('display', 'gpu.record.failed', recordError)
    }
    if (displayLaunch?.readError !== undefined) runtimeLog.exception('display', 'gpu.record.read-failed', displayLaunch.readError)
    if (displayLaunch?.mode === 'auto-compat') {
      runtimeLog.log('warn', 'display', 'compat.auto', '显卡进程接连崩溃，这次改用兼容方式显示', { crashes: displayLaunch.crashTimes.length })
    } else if (displayLaunch?.mode === 'user-disabled') {
      runtimeLog.log('info', 'display', 'compat.user', '已按设置关闭显卡加速显示')
    }
    if (manualUninstallVisualFixtureEnabled) {
      runtimeLog.log('warn', 'testing', 'manual-uninstall.fixture', '手动卸载视觉测试状态已启用')
    }
    if (codexContext.ignoredCodexHome) {
      // 以前这里直接抛错、整个软件打不开；现在按没设处理，检查页「环境变量覆盖」
      // 会报出来。值是用户自己写的路径，落盘前先把用户目录换掉（I13）。
      runtimeLog.log('warn', 'main', 'codex-home.ignored', '环境变量 CODEX_HOME 不是可用的绝对路径，已按未设置处理', {
        reason: codexContext.ignoredCodexHome.reason,
        value: redactHomeDirectory(codexContext.ignoredCodexHome.value, codexContext.userHome).replaceAll('\0', '\\0'),
        codexHome: redactHomeDirectory(codexContext.codexHome, codexContext.userHome),
      })
    }
    // 装在「应用程序」之外时加速起不来，但用户只看到「加速连接失败」，会以为
    // 是服务的问题。这一步放在服务与窗口之前：那之后再提示，用户已经开始用了。
    const installLocation = inspectMacosInstallLocation({
      platform: process.platform,
      packaged: app.isPackaged,
      appPath: app.getAppPath(),
      executablePath: process.execPath,
    })
    if (installLocation) {
      const notice = buildMacosInstallLocationNotice(installLocation)
      runtimeLog.log('warn', 'main', 'app.install-location.unsupported', notice.message, {
        location: installLocation,
        appPath: app.getAppPath(),
      })
      const choice = askMacosInstallLocation(notice)
      let proceed = choice === 'continue'
      if (choice === 'move') {
        const outcome = moveMacosAppToApplications((options) => app.moveToApplicationsFolder(options))
        if (outcome.kind === 'moved') {
          // Electron 已经复制好，正在退出并从「应用程序」里重新打开，这一份不能再往下启动。
          runtimeLog.log('info', 'main', 'app.install-location.moved', '已移到「应用程序」，正在重新打开', {
            location: installLocation,
            conflict: outcome.conflict,
          })
          return
        }
        if (outcome.kind === 'failed') {
          runtimeLog.exception('main', 'app.install-location.move-failed', outcome.error)
        } else {
          runtimeLog.log('warn', 'main', 'app.install-location.move-cancelled', '移到「应用程序」时取消了授权', {
            conflict: outcome.conflict,
          })
        }
        proceed = askMacosInstallLocation(buildMacosMoveFailureNotice(installLocation, outcome)) === 'continue'
      }
      if (!proceed) {
        runtimeLog.log('info', 'main', 'app.install-location.quit', '用户选择退出以移动程序位置')
        app.quit()
        return
      }
      runtimeLog.log('warn', 'main', 'app.install-location.continued', '用户选择从当前位置继续运行')
    }
    if (process.env[crashReportSelfTestEnvironmentKey] === '1') {
      runtimeLog.log('warn', 'telemetry', 'crash-report.self-test', '崩溃上报自检已触发')
      crashReporter.report({
        mechanism: 'self-test',
        source: 'main',
        error: new Error('崩溃上报自检'),
        context: '由 XINGMANG_CRASH_REPORT_TEST=1 触发',
      })
    }

    // 读一次 Windows「文本大小」，和迁移与执行模式探测叠着跑。开机跟随和外观恢复默认用同一个读数。
    let systemTextScale: number | null | undefined
    const pendingTextScale = process.platform === 'win32'
      ? readWindowsTextScaleFactor().then((factor) => { systemTextScale = factor })
      : undefined

    // 必须在第一次配置迁移之前比对换线现场。只有原件或写后结果完全相符才能恢复归属。
    const routeRecovery = await recoverPendingToolRoutes(managerDataDirectory, rootedOptions.system.providerRoots)
    if (routeRecovery.protected.length) {
      runtimeLog.log('warn', 'config', 'route.recovery.protected', '上次换线未完成，已保留现有工具配置，请确认来源', {
        providers: routeRecovery.protected,
      })
    }
    // Overlap the migration's asynchronous marker write with the Windows probe.
    // Both operations still complete before services and the window are created.
    // 未确认的内容留给客户处理，既不改文件，也不把一次性迁移记成完成。
    const migrationPromise = routeRecovery.protected.includes('codex')
      ? Promise.resolve(null)
      : runCodexContextLimitsMigration(managerDataDirectory, rootedOptions.system.providerRoots)
    const windowsCliExecutionModePromise = resolveWindowsCliExecutionModeDetailed({
      isPackaged: app.isPackaged,
    })
    try {
      const migration = await migrationPromise
      if (migration && !migration.skipped) {
        runtimeLog.log('info', 'config', 'codex.context-limits.migrated', 'Codex 上下文限制一次性检查已完成', {
          changedFiles: migration.files.length,
          backups: migration.backups.length,
        })
      }
    } catch (error) {
      // A damaged or locked config must not prevent the toolbox from opening.
      runtimeLog.exception('config', 'codex.context-limits.migration.failed', error)
    }

    const settingsStore = new AppSettingsStore(path.join(managerDataDirectory, 'settings.json'))
    let settingsSaveIssue: SettingsSaveIssue | undefined
    // 加速页上选过的线路与模式单独落一份，不进 settings.json：它是按账号分的
    // 记录，而 settings.json 会整份交给渲染层，没必要把机器上每个账号的记录都
    // 送过去。
    const accelerationPreferences = createAccelerationPreferenceStore({
      filePath: path.join(managerDataDirectory, 'acceleration-preferences.json'),
    })
    // 线路探测可能先于主窗口完成。每次发送时再取窗口，缩到托盘释放后由新页面自己读状态。
    const uiShell = resolveUiShellSelection({
      isPackaged: app.isPackaged,
      metadata: applicationPackage,
      env: process.env,
      userDataDirectory: managerDataDirectory,
      appRootDirectory: path.join(__dirname, '..'),
      mainDirectory: __dirname,
    })
    runtimeLog.log('info', 'main', 'ui.shell.selected', uiShell.activeUi === '1.0' ? '本次启动使用 1.0 新界面' : '本次启动使用经典界面', {
      activeUi: uiShell.activeUi,
      packagedUi: uiShell.packagedUi,
      trialSwitchAllowed: uiShell.trialSwitchAllowed,
    })
    if (uiShell.activeUi === '1.0') {
      setWindowChrome(v1WindowChrome)
    }
    const urlPolicy = applicationUrlPolicy(uiShell)
    let uiServices: UiServicesHost | null = null
    /** 退出、重启、关窗口会断掉的那些。下次打开能接着做的不算。 */
    const workLostOnQuit = () => stoppedByQuit(uiServices?.activeWork() ?? [])
    let managedMainWindow: BrowserWindow | null = null
    let mainRendererRelease: RendererRelease | null = null
    // 账号、订单、更新只发主窗口（#1069），聊天回复还得是发起请求的那一个。
    const sendToMainWindow = <Event extends keyof XingmangEventContract>(
      event: Event, payload: IpcEventPayload<XingmangEventContract[Event]>, senderId?: number,
    ): boolean => {
      const window = resolveTrustedMainWindow(managedMainWindow, urlPolicy, mainRendererRelease?.state === 'released', senderId)
      if (!window) return false
      window.webContents.send(ipcEventChannels[event], payload)
      return true
    }
    const networkRoutes = createNetworkRoutes({
      managerDataDirectory,
      startupLogSite: accountSiteFor(packageSite),
      settingsStore,
      runtimeLog,
      chromiumSessionFetch,
      readStoredConfig: () => systemService.readStoredConfig(),
      accelerationRunning,
      onProxyBypassEnded: () => sendToMainWindow('onProxyBypassEnded', undefined),
      onRelayRouteChanged: () => sendToMainWindow('onRelayRouteChanged', undefined),
      readAccountSiteId: () => readAccountSiteId(),
    })
    const {
      relayRouteController, relayRouting, sessionFetch, proxyBypass, routedRelayFetch, observedRelayFetch,
      toolRouteController, toolRouteStatusBoard, toolRouting, notifyRelayRouteChanged, unsubscribeRelayRoute, recheckRoutes,
    } = networkRoutes
    // R6：换线路时工具配置怎么改，跟着服务状态文件（下面 serviceStatusMonitor 读到才改）；缺省定点只改地址。
    let toolRouteRewriteMode: 'targeted' | 'merge' = 'targeted'
    // Resolved before the service is built because it also decides whether an
    // unmanaged npm uninstall can run in-app.
    const windowsCliExecution = await windowsCliExecutionModePromise
    const windowsCliExecutionMode = windowsCliExecution.mode
    // 只有确认是普通权限运行时，才跟着「C 盘搬家」留下的联接去写 Key、设置和日志；
    // 按管理员身份处理（trusted-only）时照旧一律拒绝。
    configureRelocatedFolderAccess(windowsCliExecutionMode)
    runtimeLog.log('info', 'security', 'cli.execution-mode', 'CLI 扩展执行边界已确定', {
      mode: windowsCliExecutionMode,
      elapsedMs: windowsCliExecution.elapsedMs,
      ...(windowsCliExecution.highIntegrity === undefined ? {} : { highIntegrity: windowsCliExecution.highIntegrity }),
      ...(windowsCliExecution.probeFailure ? { probeFailed: windowsCliExecution.probeFailure.reason } : {}),
    })
    if (windowsCliExecution.probeFailure) {
      // 探测失败时：已看出是高权限的仍按管理员处理，什么都没看出来的按普通用户处理
      // （resolveWindowsCliExecutionModeDetailed）。原因以前被 catch 吞掉，客服分不出
      // 是真管理员还是没问出来。
      const treatedAs = windowsCliExecutionMode === 'trusted-only' ? '管理员' : '普通用户'
      runtimeLog.log('warn', 'security', 'cli.execution-mode.probe-failed', `没能确认当前是否以管理员身份运行，已按${treatedAs}处理`, {
        mode: windowsCliExecutionMode,
        reason: windowsCliExecution.probeFailure.reason,
        detail: windowsCliExecution.probeFailure.detail,
        elapsedMs: windowsCliExecution.elapsedMs,
      })
    }
    // 0.2.12 给 Claude Desktop 写进了一串型号，客户那边发消息没有回复；改回只剩选中的那一个，
    // 只做一次（claude-desktop-model-repair.ts）。放在联接策略定下之后，和「保存配置」认同一套
    // 目录规则；只读写几个小文件、不起进程，开窗前做完，界面才赶得上说一句。
    let claudeDesktopRepaired = false
    try {
      const repair = await runClaudeDesktopModelRepair(managerDataDirectory, {
        platform: process.platform,
        userHome: rootedOptions.system.providerRoots.userHome,
        relayBaseUrls: relaySites.map((site) => site.providerBaseUrls.claude),
      })
      claudeDesktopRepaired = repair.repaired > 0
      if (repair.repaired) {
        runtimeLog.log('info', 'config', 'claude-desktop.models.repaired', '已把 Claude Desktop 配置里 0.2.12 写进去的一串型号改回选中的那一个', {
          repaired: repair.repaired,
          backups: repair.backups,
        })
      }
      if (repair.unrecognized.length) {
        runtimeLog.log('info', 'config', 'claude-desktop.models.unrecognized', 'Claude Desktop 配置认不准是不是 0.2.12 写的，没动', {
          reasons: repair.unrecognized,
        })
      }
      if (repair.failures.length) {
        runtimeLog.log('warn', 'config', 'claude-desktop.models.repair-failed', 'Claude Desktop 配置这次没改成，下次打开再试', {
          failures: repair.failures,
        })
      }
    } catch (error) {
      // 修不成也不能挡住软件打开；记录读不出来时一个字不改。
      runtimeLog.exception('config', 'claude-desktop.models.repair-failed', error)
    }
    let readAccountSiteId: () => string = () => 'solov'
    let readExternalClientAccountId: () => string | null = () => null
    let readAccountRevision = () => 0
    let readRouteAccount: () => string | null = () => null
    // Codex 有个对话太大、要客户新开对话的那条提示（codex-payload-limit.ts）：系统服务放进设置快照，下面开始盯会话记录。
    const codexPayloadNotices = createCodexPayloadNoticeBoard()
    // 客户正看着星芒时角落那张卡就够了，不另弹系统通知（同付款到账那条）。主窗口建得比这里晚，用到时才读。
    function notifyCodexPayload(event: PlatformHostNotification, eventKey: string): void {
      uiServices?.onToolNotice()
      try {
        const main = managedMainWindow
        const watching = Boolean(main && !main.isDestroyed() && main.isVisible() && !main.isMinimized() && main.isFocused())
        if (!watching) hostNotifier()({ event, eventKey })
      } catch (cause) {
        runtimeLog.exception('network', 'codex-payload.notify-failed', cause)
      }
    }
    // 替 Antigravity 跟上了账号、线路：界面只重读那两张卡。主窗口建得比这里晚，用到时才读；没有窗口时不用叫，
    // 首屏读那两张卡时读到的就是新设置。
    function notifyAntigravitySettingsFollowed(): void {
      sendToMainWindow('onAntigravitySettingsFollowed', undefined)
    }
    // 开机核完 Claude Desktop 的型号菜单有话要说、或者拿掉了停用的型号：界面只重读客户端那一栏（不强制重新盘点）。
    function notifyExternalClientsChanged(): void {
      sendToMainWindow('onExternalClientsChanged', undefined)
    }
    let readCurrentManagedCliKeys: () => Promise<readonly StoredManagedCliKey[]> = async () => []
    let readOtherManagedCliKeyAccounts: () => Promise<readonly { owner: string; keys: readonly StoredManagedCliKey[] }[]> = async () => []
    let readBillingAccountScope: () => string = () => 'xm-account:guest'
    // 账号服务也建得比这里晚。下载线路与游戏加速用的是同一个账号口径，所以
    // 指向同一个读取函数，而不是各写一份。
    let readAccelerationAccountScope: () => string | null = () => null
    // 加速宿主要晚得多才建得起来（它依赖账号与随包资源）。在那之前这里是空的，
    // 任何一次下载都按没加速继续。
    let accelerationDownloadRoutes: Pick<AccelerationDevelopmentHost, 'startDownloadRoute' | 'stopDownloadRoute'> | null = null
    // Codex 启动时读中文开关的那一下先试着经星芒服务器代取，走不通才照旧连加速（issue #977，
    // codex-desktop-startup-route.ts）。账号服务建得比这里晚，建好以后才换成真的换票。
    let issueCodexStartupTicket: () => Promise<CodexStartupTicket> = () => Promise.reject(new Error('账号服务尚未就绪'))
    // Windows 上装、卸 Codex 前让手机遥控放开它那份 Codex（#1407 P3-3）。遥控建得比系统服务晚，建好以后换成真的；
    // 在那之前遥控还没起过 Codex，没什么要放开。
    let releaseCodexRemote: (action: CodexRemoteReleaseAction) => Promise<void> = async () => undefined
    let resetCodexRemoteSession: (reason: CodexRemoteResetReason) => Promise<void> = async () => undefined
    // 状态文件关掉的功能（商业级差距 G04，remote-features.ts）：跟着更新快照的 featuresOff 变，下面建好更新服务就接上。
    // 点了才做的事等状态文件这一次读完再看；状态文件的读取跟更新服务一起建，比这里晚，用到时才取。
    const remoteFeatures = createRemoteFeatureGate({ settled: () => serviceStatusMonitor?.settled() ?? Promise.resolve(null) })
    const accelerationRouting = createAccelerationRouting({
      routes: networkRoutes,
      rootedOptions,
      accelerationPreferences,
      runtimeLog,
      readAccelerationAccountScope: () => readAccelerationAccountScope(),
      downloadRoutes: () => accelerationDownloadRoutes,
      accelerationService: () => acceleration,
      issueCodexStartupTicket: () => issueCodexStartupTicket(),
      readStoredConfig: () => systemService.readStoredConfig(),
      accelerationOffered,
    })
    const { downloadAcceleration, codexDesktopAcceleration, claudeDesktopAcceleration, codexDesktopStartupRoute, prepareClaudeDesktopLaunch, downloadFetch } = accelerationRouting
    const systemService = createSystemService(settingsStore, {
      managerDataDirectory,
      systemSnapshotCacheFile: path.join(managerDataDirectory, 'system-snapshot.json'),
      // 开机那两秒里首页、开机补密钥、线路跟随接连读五遍工具配置，读下的几秒内接着用（0.2.24 深查 R3）。
      configReadCacheMs: configReadCacheMaxAgeMs,
      externalClientSnapshotCacheFile: path.join(managerDataDirectory, 'external-client-snapshot.json'),
      appVersion: app.getVersion(),
      getRelaySiteId: () => readAccountSiteId(),
      relayEndpointRouting: toolRouting,
      runAccountWork: (task) => accountWork.run(task),
      relayToolRouting: {
        applicationLines: () => relayRouting.lines(),
        // 历史账号没有工具线路，也就没有这几样提示。
        status: () => readAccountSiteId() === 'solov' ? toolRouteStatusBoard.status(toolRouteController.snapshot()) : undefined,
      },
      getExternalClientAccountId: () => readExternalClientAccountId(),
      readCliNotificationScope: currentCliNotificationScope,
      getExternalClientSessionRevision: () => readAccountRevision(),
      readCurrentManagedCliKeys: () => readCurrentManagedCliKeys(),
      readOtherManagedCliKeyAccounts: () => readOtherManagedCliKeyAccounts(),
      preserveExternalClientAccount: uiShell.activeUi === '1.0',
      getToolRouteRewriteMode: () => toolRouteRewriteMode,
      // 历史账号的工具配置跟应用线路：因为连不上换了、整份写入跟过去以后，照星芒账号那样提示重开（#1061 第 2 条）。
      relayRouteLastChange: (siteId) => relayRouteController.lastChange(siteId),
      cliModelHints: readCliModelHints,
      // 改完界面重读设置和配置：首页的线路标签、重开提示都在那里面。
      onToolRouteFollowed: () => {
        notifyRelayRouteChanged()
        uiServices?.onToolNotice()
      },
      onAntigravityFollowed: () => notifyAntigravitySettingsFollowed(),
      onExternalClientsChanged: () => notifyExternalClientsChanged(),
      onCodexPayloadRestart: () => notifyCodexPayload('codexPayloadSwitched', String(Date.now())),
      codexPayloadNotice: () => codexPayloadNotices.current(),
      windowsExecutionMode: windowsCliExecutionMode,
      // 自带 Administrator、关了 UAC、右键以管理员身份运行：装 Node.js 不弹授权窗口，进度别说会弹（已知19）。
      windowsProcessElevated: windowsCliExecution.highIntegrity === true,
      runtimeLog,
      sweepInstallLeftovers,
      measureInstallLeftovers,
      ...(process.platform === 'win32'
        ? {
            ensureWindowsUserPath: (directory: string, assertCurrent?: () => void, signal?: AbortSignal, receiptId?: string) =>
              ensureDirectoryOnWindowsUserPath(directory, { assertCurrent, signal, receiptId }),
            removeWindowsUserPath: (directory: string, receiptId?: string) =>
              removeDirectoryFromWindowsUserPath(directory, { onlyOwnedGrok: true, receiptId }),
          }
        : {}),
      ...(process.platform === 'darwin'
        ? {
            ensureMacosShellProfile: (reason: 'install' | 'startup', assertCurrent?: () => void) => ensureMacosShellProfile({
              reason,
              assertCurrent,
              // 登录 shell 是 zsh、bash 时顺带给 fish 的那份没写上：主的那份照旧算数，这里只留一笔。
              skipped: (file, error) => runtimeLog.log('warn', 'system', 'cli.shell-profile.fish-skipped', '顺带给 fish 的终端启动设置没写上', {
                file,
                error: redactHomeDirectory(error instanceof Error ? error.message : String(error), os.homedir()),
              }),
            }),
          }
        : {}),
      ...(process.platform !== 'win32' && process.platform !== 'darwin'
        ? { syncLinuxTerminalCommands: (reason: LinuxTerminalCommandsReason) => syncLinuxTerminalCommands({ reason }) }
        : {}),
      projectInstructionsTemplatePath: resolveProjectInstructionsTemplatePath(app.getAppPath(), {
        packaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
      }),
      claudeStatusLineScriptPath: resolveClaudeStatusLineScriptPath(app.getAppPath(), {
        packaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
      }) ?? undefined,
      cliHookScriptPath: resolveCliHookScriptPath(app.getAppPath(), {
        packaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
      }) ?? undefined,
      // 只由主进程自己读，随 app.asar 走即可，不必像上面两个脚本那样拷进 extraResources。
      bundledCodexModelCatalogPath: resolveBundledCodexModelCatalogPath(app.getAppPath()),
      bundledDeepSeekCodexModelCatalogPath: resolveBundledDeepSeekCodexModelCatalogPath(app.getAppPath()),
      // 「验证密钥」问 DeepSeek 走 Chromium，跟客户的浏览器同一个代理、认这台电脑装的证书；跳转照 Node 那样交回来，
      // deepseek-key-check.ts 一律当连不上。
      deepSeekFetch: sessionFetch,
      // 同上，Antigravity 桌面端的中文词表也只由主进程读。
      antigravityChinesePackPath: resolveBundledAntigravityChinesePackPath(app.getAppPath()),
      // 客户自己接的别家 Antigravity 网关，换成当前账号之前存一份，切回官方账号时放回去（yoyo 12-15「外部网关备份」）。
      antigravityExternalGatewayBackupPath: path.join(managerDataDirectory, 'antigravity-external-gateway.json'),
      ...rootedOptions.system,
      relayFetch: observedRelayFetch,
      relayRoutedFetch: routedRelayFetch,
      networkLocationFetch: sessionFetch,
      // Re-read the existing session/system proxy selection without changing
      // the OS proxy or imposing a new Chromium proxy mode.
      reloadNetworkProxyConfig: () => session.defaultSession.forceReloadProxyConfig(),
      downloadFetch,
      // 查版本也走 Chromium：主进程自带的 Node fetch 不认公司或安全软件装在这台电脑
      // 上的证书，公司电脑装工具会卡在第一步（system-certificate-trust.ts）。
      registryFetch: downloadFetch,
      relayReachableDirectly: async (url) => (
        await probeRelayStatus(networkRoutes.siteDirectFetch, url, AbortSignal.timeout(relayDirectProbeTimeoutMs)) === 'ok'
      ),
      // 自动配置脚本卡住时 Chromium 一直不回话，等不到就当没开代理，不拖住打开。
      relayBehindSystemProxy: async (url) => {
        const result = await Promise.race([
          networkRoutes.resolveSystemProxy(url),
          new Promise<null>((resolve) => { setTimeout(() => resolve(null), relayDirectProbeTimeoutMs).unref() }),
        ])
        return parseChromiumProxyResult(result) !== null
      },
      resolveSubprocessProxyEnvironment: async () => {
        // 临时线路本身就是回环端点，直接交给子进程；没有临时线路时仍然沿用
        // 系统代理那条老路（跨提权边界的过滤在 download-proxy.ts 里）。
        const endpoint = downloadAcceleration.currentEndpoint()
        if (endpoint) return subprocessDownloadProxyEnvironment(endpoint)
        return subprocessDownloadProxyEnvironment(
          // A PAC script can answer differently per host, so ask about the one
          // host every CLI install has to reach.
          parseChromiumProxyResult(await session.defaultSession.resolveProxy('https://registry.npmjs.org/')),
        )
      },
      // 不再给下载临时借加速线路（acquireDownloadAcceleration 不接）：2026-10-21 起内置线路只通 ChatGPT /
      // OpenAI（acceleration-clash-config.ts 的 lineRoutedRules），npm、Node、Python、GitHub 都过不去；
      // 用户自己开着加速时下载照样跟着系统代理，在内核里按规则直连，也不算加速，安装源保持国内优先。
      prepareCodexDesktopStartupRoute: (context) => codexDesktopStartupRoute.prepare(context),
      // Claude Desktop 要从官网下组件，国内直连下不动：从星芒打开时先在后台替他连上加速（#1373）。
      // 网络加速 2026-10-30 下线以后这一项是空的，直接打开（bootstrap/acceleration.ts）。
      ...(prepareClaudeDesktopLaunch ? { prepareClaudeDesktopLaunch } : {}),
      remoteFeatureOff: (feature) => remoteFeatures.isOff(feature),
      releaseCodexRemote: (action) => releaseCodexRemote(action),
      onCodexConfigChanged: () => resetCodexRemoteSession('config-changed'),
    })
    const codexPayloadWatch = startCodexPayloadWatch({
      managerDataDirectory,
      codexHome: codexContext.codexHome,
      runtimeLog,
      readAccountSiteId: () => readAccountSiteId(),
      readAccountOwner: () => readRouteAccount(),
      runAccountWork: (task) => toolRouteFollowing.runPayload(task),
      routes: networkRoutes,
      systemService,
      notices: codexPayloadNotices,
      notifyHost: (kind, eventKey) => notifyCodexPayload(
        kind === 'nearing' ? 'codexPayloadNearing' : kind === 'too-large' ? 'codexPayloadLineTwoTooLarge' : 'codexPayloadTooLarge',
        eventKey,
      ),
    })
    let retryUsageStats: (() => void) | undefined
    const { toolRouteFollowing, unsubscribeToolRoutes, onRouteResume, routeOnlineTimer } = startToolRouteFollowing(networkRoutes, {
      systemService,
      readAccountSiteId: () => readAccountSiteId(),
      readAccountOwner: () => readRouteAccount(),
      runAccountWork: (task) => accountWork.run(task),
      onFollowError: (error) => runtimeLog.exception('config', 'route.follow.failed', error),
      onReadyAccount: codexPayloadWatch.setAccount,
      onOnline: () => {
        retryUsageStats?.()
        uiServices?.onOnline()
      },
    })
    const storedSettings = systemService.readStoredConfig()
    const sessionsService = new CodexSessionsService({
      ...rootedOptions.sessions,
      managerDataDirectory: path.join(managerDataDirectory, 'sessions'),
      onRecoveryWarning: (warning) => {
        runtimeLog.log('warn', 'sessions', warning.code, warning.message, warning.detail)
      },
    })
    const providerSessionsService = new ProviderSessionsService({
      codexService: sessionsService,
      probeCacheFile: path.join(managerDataDirectory, 'sessions', 'probe-cache.json'),
      onProbeCacheWarning: (warning) => {
        runtimeLog.log('warn', 'sessions', warning.code, warning.message, warning.detail)
      },
    })
    const backupStore = new ConfigBackupStore({
      ...rootedOptions.backups,
      userDataDirectory: managerDataDirectory,
    })
    // 只装了 Codex 桌面端时，扩展页的外接工具直接读写 config.toml，不跑 `codex` 命令；怎么算装了和首页一样。
    const codexCliInstalled = () => isCodexCliInstalled(rootedOptions.codexExtensions.env)
    // 移除的技能都挪进同一个回收站：Codex 的，和 Claude Code、Grok CLI 的。
    const skillTrashDirectory = path.join(managerDataDirectory, 'trash', 'skills')
    const extensionService = new CodexExtensionService({
      ...rootedOptions.codexExtensions,
      repositoryRoot: storedSettings.workspace,
      trashDirectory: skillTrashDirectory,
      windowsExecutionMode: windowsCliExecutionMode,
      serializeConfigWrite: systemService.serializeToolConfigWrite,
      cliInstalled: codexCliInstalled,
      // 插件页跑的 `codex …` 跟首页装、卸 Codex CLI 排同一个安装队列（I11，C4-41）。
      queueCliCommand: (run, signal) => systemService.enqueueExtensionCommand('codex', run, { signal }),
    })
    const providerExtensionService = new ProviderExtensionService({
      ...rootedOptions.providerExtensions,
      repositoryRoot: storedSettings.workspace,
      windowsExecutionMode: windowsCliExecutionMode,
      codexCliInstalled,
      skillTrashDirectory,
      // 插件页跑的各家命令跟首页装、卸这个工具排同一个安装队列（I11，C4-41）。
      queueCliCommand: (provider, run) => systemService.enqueueExtensionCommand(provider, run),
      // Codex 的外接工具启停没有命令，跟加、删同一边改 config.toml（备份、排队、对账）。
      setCodexMcpServerEnabled: (name, enabled) => extensionService.setMcpServerEnabled(name, enabled),
      // 装插件和加官方市场都要出网（市场是一次 git clone），而 CLI 子进程不读
      // 系统代理，所以跟 CLI 安装一样把当前线路以环境变量带下去。
      resolveSubprocessProxyEnvironment: async () => subprocessDownloadProxyEnvironment(
        // PAC 脚本可以按主机给出不同答案，扩展这条链路真正要到的是 GitHub。
        parseChromiumProxyResult(await session.defaultSession.resolveProxy('https://github.com/')),
      ),
      // Codex 的官方插件目录由本软件替它下载（codex-plugin-catalog.ts），与装 CLI
      // 同一条下载通道。先从星芒存储桶下，没走通才去 GitHub；GitHub 不在加速线路的放行名单里，
      // 所以跟装 CLI 一样不借线路（见上面 createSystemService 那条）。
      downloadFetch,
      codexCatalogBucket: {
        onFallback: (detail) => runtimeLog.log('warn', 'install', 'codex-plugin-catalog.bucket-fallback', 'Codex 插件目录存储桶这一路没走通，改从 GitHub 下', { detail }),
      },
    })
    const diagnostics = createDiagnostics({
      routes: networkRoutes,
      systemService,
      rootedOptions,
      codexContext,
      managerDataDirectory,
      windowsCliExecution,
      readAccelerationBundleStatus,
      accelerationRunning,
      readDocumentsDirectory,
      runtimeLog,
      readBillingAccountScope: () => readBillingAccountScope(),
    })
    const { diagnosticsService } = diagnostics
    crashReportRedaction = diagnostics.crashReportRedaction
    const updateFeed = createUpdateFeed({ applicationPackage, routes: networkRoutes, runtimeLog })
    // Builds made with XINGMANG_UNSIGNED_RELEASE=1 carry no publisherName, so
    // electron-updater returns from verifySignature before the strict verifier
    // above is ever reached. The updater re-checks the manifest digest itself;
    // the publisher accepted automatic download/install on this channel as well
    // (yoyo 2026-09-25), so the user's click is no longer the compensating step.
    const unsignedChannel = app.isPackaged && applicationPackage.xingmangUnsignedRelease === true
    const lastRunVersion = createLastRunVersionStore({ filePath: path.join(managerDataDirectory, 'last-run-version.json') })
    const launchVersions = lastRunVersion.readForLaunch(app.getVersion())
    const installedRelease = resolveInstalledRelease({
      currentVersion: app.getVersion(),
      recordedVersion: launchVersions.recordedVersion,
      hadPriorRun: hadPriorRun && !launchVersions.rollbackRecordUnreadable,
      notes: readBundledReleaseNotes(app.getAppPath(), app.getVersion()),
    })
    if (installedRelease.justUpdated) {
      runtimeLog.log('info', 'updater', 'version.updated', '本次启动是更新后的第一次', {
        from: installedRelease.previousVersion,
        to: app.getVersion(),
        bundledNotes: installedRelease.notes?.length ?? 0,
      })
    }
    // 历史版可能已写下当前版本，却没清理退回记录。是否需要写盘由两份记录一起决定。
    void launchVersions.persist().catch((error: unknown) => {
      runtimeLog.log('warn', 'updater', 'version.record-failed', '运行版本记录没有保存完整', {
        error: error instanceof Error ? error.message : String(error),
      })
    })
    // 窗口生命周期在主窗口建好后才有；更新在那之前不会下载完，这里先占个位。
    let updateQuitHandoff: { prepare(): Promise<void> | undefined; abort(): void } | null = null
    // 退出流程（窗口生命周期）在 IPC 注册之后才建好，先占个位。
    let requestRelaunch: ((options?: { throwOnFailure: boolean }) => Promise<boolean>) | null = null
    // 更新页「确认重启安装」、托盘「重启并安装」前问那一句（主窗口建好后接上）；true = 照常装。
    let confirmUpdateInstall: (() => Promise<boolean>) | null = null
    // 「立即重启」电脑前问「创作」里还有没有在做的事（D10 那一问，主窗口建好后接上）；true = 照常重启。
    let confirmWindowsRestart: (() => Promise<boolean>) | null = null
    let requestMacUninstall: NonNullable<IpcRegistrationOptions['uninstallApp']> | null = null
    // 自动更新的落盘记录（见 auto-update-install.ts）。要在更新服务之前读好：下载完成
    // 那一刻就要用它认出「上次自动装过却没装上」的版本。
    const pendingUpdateStore = createPendingUpdateStore({ filePath: path.join(managerDataDirectory, 'pending-update.json') })
    const pendingUpdateAtLaunch = pendingUpdateStore.read()
    // 撤回名单和分批放量记在本地（#1055），同样在更新服务之前读好：开机那次检查时状态文件
    // 还没读到、或者读不到，也按上次读成功的那份算。
    const releaseGuardStore = createReleaseGuardStore({ filePath: path.join(managerDataDirectory, 'release-guard.json'), site: packageSite })
    const releaseGuardAtLaunch = releaseGuardStore.read()
    let pendingUpdateRecord = { ...pendingUpdateAtLaunch }
    // 开机自启时在后台装新版本（见下面打开时装），安装器把它重新拉起的这一次照开机自启
    // 那样待在后台。这条记录只认一次，读到就清掉；已经装上的这一版也从记录里清掉，免得
    // 装回旧版后被当成上次没装上（resolveRecordToWriteAtLaunch）。认「上次没装上」、打开时装
    // 照旧看读到的原样：正在运行的这一版不会再被当成新版本下好，清没清对它们一样。
    const relaunchedAfterBackgroundInstall = isRelaunchAfterBackgroundInstall(pendingUpdateAtLaunch, Date.now())
    const recordToWriteAtLaunch = resolveRecordToWriteAtLaunch(pendingUpdateAtLaunch, app.getVersion())
    if (recordToWriteAtLaunch) {
      pendingUpdateRecord = recordToWriteAtLaunch
      void pendingUpdateStore.write(pendingUpdateRecord).catch((cause: unknown) => {
        runtimeLog.exception('updater', 'pending.record-failed', cause)
      })
    }
    // Windows 上这个账号在不在管理员组（第二十四批 2）。不在的话装更新时授权窗口要输一个管理员
    // 账号的密码，自动装只会把软件关掉、再弹一个他填不了的窗口，所以打开时、退出时都不自动装。
    // whoami 几十毫秒就答，启动就问，下好的版本摆出来之前一般早问完了；没问出来（'unknown'）
    // 照旧自动装，不把管理员也拦住。问出来之前是 null：打开时装、退出时装都等它。
    const updateAccountProbe: Promise<WindowsElevationCapability> = process.platform === 'win32'
      ? inspectWindowsElevationCapability({ timeoutMs: 3_000 })
      : Promise.resolve('unknown')
    let updateAccount: WindowsElevationCapability | null = null
    // 先把记录写到备用位置。退出清理和安装包复核都可能被打断，只有交接才让重开看见这次尝试。
    let quitInstallAttempt: QuitInstallAttempt | null = null
    let commitQuitInstall: (() => void) | undefined
    let quitInstallWrite = Promise.resolve()
    const saveQuitInstallRecord = async (record: typeof pendingUpdateRecord) => {
      const attempt = quitInstallAttempt
      try {
        const commit = await pendingUpdateStore.stageAttempt(record)
        if (attempt && attempt === quitInstallAttempt) commitQuitInstall = () => {
          commit()
          pendingUpdateRecord = record
        }
      } catch (cause) {
        runtimeLog.exception('updater', 'pending.record-failed', cause)
      }
    }
    const undoInterruptedQuitInstall = () => {
      commitQuitInstall = undefined
      const undone = undoQuitInstallAttempt(pendingUpdateRecord, quitInstallAttempt)
      quitInstallAttempt = null
      if (!undone) return quitInstallWrite
      runtimeLog.log('info', 'updater', 'install.quit-interrupted', '退出时没有开始安装，已撤回本次安装记录')
      pendingUpdateRecord = undone
      quitInstallWrite = pendingUpdateStore.write(undone).catch((cause: unknown) => {
        runtimeLog.exception('updater', 'pending.record-failed', cause)
      })
      return quitInstallWrite
    }
    const { updaterService, serviceStatusMonitor, accelerationNodes, cliModelsAtLaunch, hiddenPaymentMethods } = updateFeed.createUpdater({
      managerDataDirectory,
      runtimeLog,
      systemService,
      chromiumSessionFetch,
      installedRelease,
      rollbackFromVersion: launchVersions.rollbackFromVersion,
      rollbackRecordUnreadable: launchVersions.rollbackRecordUnreadable,
      unsignedChannel,
      pendingUpdateAtLaunch,
      releaseGuardStore,
      releaseGuardAtLaunch,
      updateQuitHandoff: () => updateQuitHandoff,
      setToolRouteRewriteMode: (mode) => { toolRouteRewriteMode = mode },
      packageSite,
    })
    // 分组对照跟着服务状态文件走：正在读就等这一次读完，不为它另发请求；这次没读到就用上一次读成功的那份。
    async function readAccountGroupHints(): Promise<AccountGroupHints | null> {
      if (!serviceStatusMonitor) return null
      await serviceStatusMonitor.settled()
      return serviceStatusMonitor.lastKnown()?.accountGroups ?? null
    }
    // 同上但不等：这次启动还没读成过就是 undefined，说不准对照改没改（account-cli-provisioner.ts，#1157 第 8 条）。
    function peekAccountGroupHints(): AccountGroupHints | null | undefined {
      if (!serviceStatusMonitor) return null
      const known = serviceStatusMonitor.lastKnown()
      return known ? known.accountGroups ?? null : undefined
    }
    // 型号表跟分组对照一样等这一次读完：默认型号、上一代、下架名单。这次打开以后一次也没读成功过，
    // 就用上次记下的那份；从来没读成功过才用程序自带的（cli-model-defaults.ts）。
    async function readCliModelHints(): Promise<CliModelHints | null> {
      if (!serviceStatusMonitor) return null
      await serviceStatusMonitor.settled()
      return resolveCliModelHints(serviceStatusMonitor.lastKnown(), cliModelsAtLaunch)
    }
    const unsubscribeRemoteFeatures = updaterService.subscribe((state) => remoteFeatures.update(state.featuresOff ?? []))
    remoteFeatures.subscribe((features) => runtimeLog.log('info', 'updater', 'features-off.changed',
      features.length ? `服务状态文件关掉了这几样功能：${features.join('、')}` : '服务状态文件没有关掉的功能了', { features }))
    remoteFeatures.update(updaterService.getState().featuresOff ?? [])
    let periodicUpdateTimer: NodeJS.Timeout | null = null
    let applicationTray: ApplicationTrayController | null = null
    let trayAcceleration: TrayAccelerationCoordinator | null = null
    let accelerationExpiry: AccelerationExpiryNotice | null = null
    // 终端里的 Claude Code / Gemini CLI 出错、做完、等人时由钩子留下记录，这里读出来发
    // 系统通知。窗口没开着也照读：人走开的时候恰恰是最需要提醒的时候。
    // 同一份记录也用来在工具干活时挡住自动睡眠，做完、出错、退出就放开。
    const cliKeepAwake = createCliKeepAwake({
      blocker: powerSaveBlocker,
      log: (level, event, message, detail) => runtimeLog.log(level, 'config', event, message, detail),
      // 托盘那行「暂不让电脑自动睡眠」跟着换（已知35）。
      onChange: () => applicationTray?.updateSnapshot(),
    })
    const cliHookEvents = createCliHookEventMonitor({
      directory: cliHookEventsDirectory(managerDataDirectory),
      readNotificationScope: currentCliNotificationScope,
      notify: (terminal, eventKey) => { hostNotifier()({ terminal, eventKey }) },
      onEvent: (event) => cliKeepAwake.observe(event),
      log: (level, event, message, detail) => runtimeLog.log(level, 'config', event, message, detail),
    })
    cliHookEvents.start()
    // 装工具、装 Codex 桌面端、后台下载新版本时同样挡住自动睡眠，装完、失败、取消就放开。
    const installKeepAwake = createInstallKeepAwake({
      blocker: powerSaveBlocker,
      log: (level, event, message, detail) => runtimeLog.log(level, 'main', event, message, detail),
      onChange: () => applicationTray?.updateSnapshot(),
    })
    const unsubscribeInstallKeepAwakeQueue = systemService.onInstallationQueueChange((snapshot) => installKeepAwake.observeQueue(snapshot))
    installKeepAwake.observeQueue(systemService.inspectInstallationQueue())
    const unsubscribeInstallKeepAwakeUpdate = updaterService.subscribe((state) => installKeepAwake.observeUpdate(state))
    installKeepAwake.observeUpdate(updaterService.getState())
    let accelerationInterruption: AccelerationInterruptionNotice | null = null
    let latestTraySystem: SystemSnapshot | null = null
    let latestTrayBalance: AccountBalance | null = null
    // 什么时候读到的，画布余额条拿它写「几分钟前读的」，也拿它决定要不要再读一次（canvas-account-summary.ts）；托盘余额读到太久没再读到时也拿它写多久以前（F8-3）。
    let latestTrayBalanceAt: number | null = null
    // 画布最近一次运行结束的时间：这之前读到的余额不算新，画布余额条要再读一次（canvas-account-summary.ts）。
    let canvasRunEndedAt: number | null = null
    let latestTraySubscription: AccountSubscriptionSelf | null = null
    // 主窗口这一页的界面报告过手上有没有事，也就是准备好了，主进程发过去的它接得住。换页、重新加载、界面进程没了都放下，
    // 等新的那一页再报一次。退出前问聊天页要存盘看这个（chat-history-flush.ts）。
    let mainRendererAnswering = false
    // 界面最后一次读到的公告：界面关着时主进程拿它比对有没有新公告（released-renderer-watch.ts）。
    let lastRendererNotice: string | null = null
    // 跳页、打开工具、外部链接要界面接住才算数：界面关着、正在重新加载时先存着，好了再发。
    const requestedPages: Partial<Record<RendererNavigationTarget, UiRequestedPage>> = { topup: 'recharge', settings: 'settings', updates: 'updates', health: 'help' }
    const deliverToMainWindow = <Event extends 'onNavigate' | 'onLaunchTool' | 'onExternalDeepLink'>(event: Event, payload: IpcEventPayload<XingmangEventContract[Event]>, source?: 'notification') => {
      const send = () => {
        if (uiShell.activeUi === 'classic') return sendToMainWindow(event, payload)
        // 1.0 界面收不到经典界面那套消息，能打开的页面走它自己那条。
        const page = event === 'onNavigate' ? requestedPages[payload as RendererNavigationTarget] : undefined
        if (page) uiServices?.requestPage(page, source)
        return page !== undefined
      }
      if (mainRendererRelease) mainRendererRelease.deliver(event, send)
      else send()
    }
    // 匿名使用统计的开关是设置「隐私数据」里的「匿名使用统计」，存在系统界面设置那份文件里；读不出来按关算，
    // 同崩溃上报。放在这里是因为反馈报告「匿名使用统计：开/关」那一行（D61）也问它，报告接上时它得已经在。
    const platformPreferencesPath = path.join(app.getPath('userData'), 'platform-settings.json')
    // 平台服务起来以后它推过来的外观就是最新的，切主题时用它，不再每次同步读一遍设置文件；
    // 主窗口第一次开出来那会儿平台服务还没起，才去读文件。
    let latestPlatformAppearance: PlatformAppearanceSnapshot | null = null
    resolveInitialWindowAppearance = (fallbackTheme) => {
      const storedAppearance = systemService.readStoredConfig()
      let highContrast = Boolean(nativeTheme?.shouldUseHighContrastColors)
      let resolvedTheme: AppTheme = fallbackTheme
      if (latestPlatformAppearance) {
        return {
          theme: latestPlatformAppearance.theme,
          highContrast: latestPlatformAppearance.highContrast || highContrast,
          largeText: storedAppearance.largeText === true,
          reducedMotion: storedAppearance.reducedMotion === true,
        }
      }
      try {
        const prefs = new PlatformSettingsStore(platformPreferencesPath, fallbackTheme === 'dark' ? 'dark' : 'light').read()
        resolvedTheme = prefs.themePreference === 'system'
          ? (nativeTheme?.shouldUseDarkColors ? 'dark' : 'light')
          : prefs.themePreference
        highContrast = Boolean(prefs.highContrast || nativeTheme?.shouldUseHighContrastColors)
      } catch {
        // 平台外观文件不可读时退回 AppSettingsStore 的主题。
      }
      return {
        theme: resolvedTheme,
        highContrast,
        largeText: storedAppearance.largeText === true,
        reducedMotion: storedAppearance.reducedMotion === true,
      }
    }
    const usagePreferences = new PlatformSettingsStore(platformPreferencesPath, storedSettings.theme)
    const usageAllowed = () => shouldSendUsageStats({
      packaged: app.isPackaged,
      localBuild: applicationPackage.xingmangLocalBuild === true,
      env: process.env,
      preference: undefined,
    })
    const readUsageBatch = () => usageAllowed() ? usagePreferences.readUsageBatch() : null
    diagnostics.attachFeedbackDescribers({
      latestTraySystem: () => latestTraySystem,
      readPrivacySwitches: () => ({ crashReporting: crashReportingEnabled(), anonymousUsage: readUsageBatch() !== null }),
    })
    const desktopNotifications = createDesktopNotificationController({
      // 星芒自身的版本提醒沿用桌面通知总开关，不能借用工具安装、工具更新的偏好。
      readEnabled: () => systemService.readStoredConfig().desktopNotifications !== false,
      focusMainWindow: () => {
        if (managedMainWindow) revealMainWindow(managedMainWindow)
      },
      onOpenUpdates: () => { deliverToMainWindow('onNavigate', 'updates', 'notification') },
      onError: (error) => runtimeLog.exception('window', 'notification.failed', error),
      onCustomerLimited: () => runtimeLog.log('warn', 'window', 'notification.limited', '短时间内系统通知过多，后面的先不弹出'),
      iconPath: path.join(app.getAppPath(), 'assets', 'brand', 'v3', 'app-icon.png'),
      readAutoUpdate: () => updaterService.autoUpdateEnabled(),
    })
    const unsubscribeDesktopNotifications = updaterService.subscribe((state) => desktopNotifications.handleUpdate(state))
    // 开机拉起时检测工具、检查更新、账号 Key 初始化这几件后台事都往后挪：窗口第一次显示或满
    // 3 分钟才开始（见 login-launch.ts）。加速要还原的系统代理不在其中，照原来的顺序先做。
    // 开机自启时在后台装新版、安装器重新拉起的那一次也照开机拉起办：装之前它就待在后台。
    const launchedAtLogin = relaunchedAfterBackgroundInstall || resolveLoginLaunch({
      platform: process.platform,
      argv: process.argv,
      wasOpenedAtLogin: () => app.getLoginItemSettings().wasOpenedAtLogin,
    })
    // 打开时装只认开始查更新之后两分钟内下好的（LAUNCH_INSTALL_WINDOW_MS）：开机拉起的安静期
    // 里不查（update:startup 等它结束），两分钟从安静期结束才开始算。
    let launchInstallClockFrom: number | null = launchedAtLogin ? null : Date.now()
    // 开机拉起、窗口一直没打开过的，打开时装改在后台装（resolveLaunchInstallMode）。
    let mainWindowShown = false
    const startupQuiet = createLoginQuietPeriod({
      active: launchedAtLogin,
      durationMs: loginQuietPeriodMs,
      onEnd: (reason) => {
        launchInstallClockFrom = Date.now()
        runtimeLog.log('info', 'main', 'launch.quiet-ended', reason === 'window-shown' ? '开机安静期结束：窗口已打开' : '开机安静期结束：已到时间', { reason })
      },
    })
    if (relaunchedAfterBackgroundInstall) {
      runtimeLog.log('info', 'updater', 'install.background.relaunched', '后台装新版本后重新打开，照旧待在后台', {
        version: pendingUpdateAtLaunch.backgroundInstall?.version ?? null,
        current: app.getVersion(),
      })
    }
    // 后台装没走到安装器重新拉起那一步（这次不装了、没装成、装的时候用户点开了窗口）：撤回
    // 那条记录，不然之后用户自己退出再打开，会被当成重新拉起的那一次，窗口出不来。
    const dropBackgroundInstall = () => {
      if (!pendingUpdateRecord.backgroundInstall) return
      pendingUpdateRecord = { ...pendingUpdateRecord, backgroundInstall: null }
      // 复核期间打开窗口只改变重开时的显示方式。现在写正式记录会把还没交接的安装也记成试过了。
      if (stagedLaunch) return
      void pendingUpdateStore.write(pendingUpdateRecord).catch((cause: unknown) => {
        runtimeLog.exception('updater', 'pending.record-failed', cause)
      })
    }
    // 装的时候弹不弹窗口（Mac 闲时装的前提）：解符号链接、试两处能不能写，跳框器每两秒问一次，
    // 同一种装法一分钟内只算一次（0.2.22 性能体检第 7 条）。
    const installUnattended = memoizeUnattendedInstall((installMethod) => canInstallUnattended({
      platform: process.platform,
      installMethod,
      bundlePath: installLocation ? null : resolveMacAppBundlePath(process.execPath),
    }))
    // 自动更新：上一次运行已经下好的版本，这次一打开就装上（见 auto-update-install.ts）。
    let launchInstallTried = false
    // 打开时装也会把软件关掉重开（O07）：重启装更新前要问一句的那几样（D10，runningRestartWork）在做，
    // 或者付款窗口开着，客户就已经在用了，这时不装。服务端在出的视频不算，同 D10：重开以后会接着取回来。
    // 用到的几样都在后面才建好；打开时装要等退出交接接上（updateQuitHandoff）才开始，那时都在了。
    const launchInstallWork = (): Array<UnfinishedRestartWork | 'payment' | 'ui-domain'> => {
      const work: Array<UnfinishedRestartWork | 'payment' | 'ui-domain'> = [...runningRestartWork()]
      if ((uiServices?.activeWork().length ?? 0) > 0) work.push('ui-domain')
      if (paymentWindow.isOpen()) work.push('payment')
      return work
    }
    // Windows 上开机自启、窗口没打开过、开机时没装的那一版（'window'）：等第一次打开窗口再装。
    // 电脑闲下来时跳框先问了的，就撤下（withdrawLaunchInstall）。
    let launchInstallAwaitingWindow: string | null = null
    let launchInstallStopped = false
    let launchInstallWrite: Promise<void> | undefined
    let stagedLaunch: LaunchInstallAttempt | null = null
    const stopLaunchInstall = () => {
      // 关窗和托盘退出都走这里。预告不用等，已经开始写的要等它撤回，不能留下「试过了」。
      launchInstallStopped = true
      return launchInstallWrite
    }
    const startLaunchInstall = (version: string, mode: Exclude<LaunchInstallMode, 'skip'>) => {
      if (launchInstallStopped || lifecycle.isSystemShuttingDown) return
      const background = mode === 'background'
      const downloadId = updaterService.getState().downloadId
      const stillInstallable = () => {
        if (launchInstallStopped || lifecycle.isQuitting || lifecycle.isSystemShuttingDown) return false
        const snapshot = updaterService.getState()
        return snapshot.downloadId === downloadId && shouldStillInstallAtLaunch({
          version,
          autoUpdate: updaterService.autoUpdateEnabled(),
          snapshot,
          busy: resolveInterruptibleInstallTask(systemService.inspectInstallationQueue()) !== null,
          working: launchInstallWork().length > 0,
          mode,
          windowShown: mainWindowShown,
          accelerationActive: acceleration?.hasPossibleSession() === true,
        })
      }
      // 等到第一次打开窗口才装的，离开机可能已经过了几个小时，预告之前先看一眼。
      if (mode === 'window' && !stillInstallable()) {
        runtimeLog.log('info', 'updater', 'install.on-launch.skipped', `第一次打开窗口时先不装 ${version}，留到退出时再装`, {
          autoUpdate: updaterService.autoUpdateEnabled(),
          accelerationActive: acceleration?.hasPossibleSession() === true,
          work: launchInstallWork(),
        })
        return
      }
      if (mode === 'background') {
        runtimeLog.log('info', 'updater', 'install.on-launch.background', `开机自启、窗口没打开过，在后台装上次下好的 ${version}，装好照旧待在后台`)
      } else if (mode === 'window') {
        runtimeLog.log('info', 'updater', 'install.on-launch.window-shown', `开机自启后第一次打开窗口，先预告再装上次下好的 ${version}`)
      } else {
        runtimeLog.log('info', 'updater', 'install.on-launch', `上次已下载好 ${version}，启动时自动安装`)
      }
      // 看到预告不代表试过安装。倒计时里退出，下次打开仍要能自动装这一版。
      const announce = async () => {
        if (!stillInstallable()) return
        const notice = buildAutoInstallNotice(version, 'launch', process.platform, windowsCliExecution.highIntegrity === true, isRollbackInstall(updaterService.getState(), version))
        desktopNotifications.announce(notice)
        // 系统通知在专注助手、关了通知的电脑上会被静默吞掉，窗口里同时摆一张同样说法的卡。
        updaterService.setLaunchInstallNotice({ version, ...notice, installAt: Date.now() + LAUNCH_INSTALL_NOTICE_MS })
        await new Promise((resolve) => { setTimeout(resolve, LAUNCH_INSTALL_NOTICE_MS).unref() })
        // 退出还在等画布或关窗选择时，先让它决定；取消退出不消耗这次自动安装。
        while (lifecycle.pendingClose && !launchInstallStopped) await lifecycle.pendingClose
        if (launchInstallStopped) return
        if (updaterService.getState().launchInstallNotice?.version !== version || !stillInstallable()) {
          updaterService.setLaunchInstallNotice(null)
          logSkipped()
          return
        }
        begin()
      }
      const logSkipped = () => {
        runtimeLog.log('info', 'updater', 'install.on-launch.skipped', `启动时自动安装 ${version} 前情况变了，这次不装，交给跳框或退出时再装`, {
          work: launchInstallWork(),
        })
      }
      const recordAndInstall = async () => {
        // 跳框仍要看见这次正在准备的版本，重开却只能看见真正交接过的版本。
        const attempt: LaunchInstallAttempt = { version, previous: pendingUpdateRecord.attemptedVersion }
        stagedLaunch = attempt
        pendingUpdateRecord = {
          ...pendingUpdateRecord,
          attemptedVersion: version,
          ...(background ? { backgroundInstall: { version, startedAt: Date.now() } } : {}),
        }
        const commit = await pendingUpdateStore.stageAttempt(pendingUpdateRecord)
        // 写盘中才点退出时，清理不能等一个反过来还在等退出结果的任务。
        while (lifecycle.pendingClose && !launchInstallStopped) {
          launchInstallWrite = undefined
          await lifecycle.pendingClose
        }
        if (!stillInstallable()) {
          // 没装就不算试过：先撤「试过了」再收预告卡，跳框看到卡收了时这一版已经不算打开时装接手的，
          // 等聊天、画布这些做完会接着问。
          const undone = undoLaunchInstallAttempt(pendingUpdateRecord, attempt)
          stagedLaunch = null
          if (undone) {
            pendingUpdateRecord = undone
            await pendingUpdateStore.write(pendingUpdateRecord).catch((cause: unknown) => {
              runtimeLog.exception('updater', 'pending.record-failed', cause)
            })
          } else {
            dropBackgroundInstall()
          }
          updaterService.setLaunchInstallNotice(null)
          logSkipped()
          return
        }
        updaterService.install({
          interrupted: () => lifecycle.isSystemShuttingDown || stagedLaunch !== attempt,
          beforeHandoff() {
            commit({ showWindow: mainWindowShown })
            stagedLaunch = null
          },
          cancelled() {
            if (stagedLaunch !== attempt) return
            pendingUpdateRecord = undoLaunchInstallAttempt(pendingUpdateRecord, attempt) ?? pendingUpdateRecord
            stagedLaunch = null
          },
        })
      }
      const failed = (cause: unknown) => {
        pendingUpdateRecord = undoLaunchInstallAttempt(pendingUpdateRecord, stagedLaunch) ?? pendingUpdateRecord
        stagedLaunch = null
        updaterService.setLaunchInstallNotice(null)
        dropBackgroundInstall()
        runtimeLog.exception('updater', 'install.on-launch.failed', cause)
      }
      const begin = () => { launchInstallWrite = recordAndInstall().catch(failed) }
      if (background) begin()
      // 先让「已下载」通知完所有订阅者，避免旧快照盖掉预告卡。
      else void Promise.resolve().then(announce).catch(failed)
    }
    const considerLaunchInstall = (state: UpdateSnapshot) => {
      // 退出交接还没接上时（主窗口没建好）不装：那时安装器发起的退出会被当成用户关窗。
      // 开机拉起的安静期还没过时，两分钟也还没开始算。账号是不是管理员还没问出来时也先不定，
      // 问出来以后再看一遍（见下面 updateAccountProbe）。
      if (launchInstallTried || !updateQuitHandoff || launchInstallClockFrom === null || updateAccount === null) return
      const version = decideLaunchInstall({
        autoUpdate: updaterService.autoUpdateEnabled(),
        snapshot: state,
        recordAtLaunch: pendingUpdateAtLaunch,
        elapsedSinceLaunchMs: Date.now() - launchInstallClockFrom,
        busy: resolveInterruptibleInstallTask(systemService.inspectInstallationQueue()) !== null,
        working: launchInstallWork().length > 0,
        standardAccount: updateAccount === 'standard',
      })
      if (!version) return
      launchInstallTried = true
      const accelerationActive = acceleration?.hasPossibleSession() === true
      const unattended = installUnattended(state.installMethod)
      const mode = resolveLaunchInstallMode({ platform: process.platform, launchedAtLogin, windowShown: mainWindowShown, accelerationActive, unattended })
      if (mode === 'skip' || mode === 'window') {
        if (mode === 'window') launchInstallAwaitingWindow = version
        runtimeLog.log('info', 'updater', 'install.on-launch.held', mode === 'window'
          ? `开机自启、窗口没打开过，${version} 开机时不装，等第一次打开窗口时先预告再装`
          : `开机自启、窗口没打开过，${version} 开机时不装，留到退出时再装`, { accelerationActive, unattended })
        return
      }
      startLaunchInstall(version, mode)
    }
    // 跳框问过了就不再走打开时装（update-install-prompt.ts，#1410）：等着开窗口的那一版，跳框叫出
    // 窗口时别再预告装一遍；两分钟里还没轮到的，也别在客户回答前后自己装起来。点了「稍后再说」的
    // 照框里说的，退出或下次打开时装。
    const withdrawLaunchInstall = () => {
      const awaiting = launchInstallAwaitingWindow
      launchInstallTried = true
      launchInstallAwaitingWindow = null
      if (awaiting) runtimeLog.log('info', 'updater', 'install.on-launch.withdrawn', `开机时留着等开窗口的 ${awaiting} 交给跳框问了，第一次打开窗口时不再预告装`)
    }
    const unsubscribeAutoUpdateInstall = updaterService.subscribe((state) => {
      const downloaded = resolveDownloadedVersionToRecord(state, pendingUpdateRecord)
      if (downloaded) {
        // 新下载不能顺带把前一份还在复核的安装写成已尝试。
        pendingUpdateRecord = undoLaunchInstallAttempt(pendingUpdateRecord, stagedLaunch) ?? pendingUpdateRecord
        pendingUpdateRecord = { ...pendingUpdateRecord, downloadedVersion: downloaded }
        void pendingUpdateStore.write(pendingUpdateRecord).catch((cause: unknown) => {
          runtimeLog.exception('updater', 'pending.record-failed', cause)
        })
      }
      if (isBackgroundInstallFailed(pendingUpdateRecord, state)) {
        runtimeLog.log('info', 'updater', 'install.background.failed', '后台安装没装成，留到退出时再装')
        dropBackgroundInstall()
      }
      considerLaunchInstall(state)
    })
    void updateAccountProbe.then((account) => {
      updateAccount = account
      if (account === 'standard') {
        runtimeLog.log('info', 'updater', 'install.standard-account', '这台电脑的账号不是管理员：下好的新版本不自动装，等有管理员账号的人在「设置 › 版本更新」点「重启并安装」')
        // 界面据此改说要管理员密码。
        updaterService.setInstallNeedsAdminPassword(true)
      } else if (account === 'unknown' && process.platform === 'win32') {
        runtimeLog.log('warn', 'updater', 'install.account-unknown', '没问出这台电脑的账号是不是管理员，照旧自动装更新')
      }
      // 下好的版本可能在问出来之前就摆出来了，那一下没定下来，问出来以后再看一遍。
      considerLaunchInstall(updaterService.getState())
    }).catch((cause: unknown) => {
      runtimeLog.exception('updater', 'install.account-check-failed', cause)
    })
    registerApplicationProtocol(urlPolicy)
    const previewOnboarding = !app.isPackaged && process.env.XINGMANG_ONBOARDING_PREVIEW === '1'

    const { credentialPersistence, accountSessionStore, savedAccounts, vault } = createAccountStorage({
      managerDataDirectory,
      runtimeLog,
      linuxPasswordStore,
      onVaultRecovered: () => sendToMainWindow('onAccountVaultRecovered', undefined),
    })
    const accountIdentity = createAccountIdentityTracker()
    let canvasFileHasOwner = false
    let acceleration: ReturnType<typeof createAccelerationService> | undefined
    // 加速宿主建好才有（见下面 createAccelerationHostLoader），多数时候这次运行里一直是空的。
    let developmentAcceleration: AccelerationDevelopmentHost | undefined
    async function accelerationRunning(): Promise<boolean> {
      const scope = readAccelerationAccountScope()
      // 宿主还没建好时这次运行里不可能开着加速：不陪着等加速文件读完。开机系统代理连不上时恢复登录要靠这里
      // 马上答「没开」才改直连，以前加速服务还没建好的那段也是这么答的。
      if (!scope || !acceleration || !developmentAcceleration) return false
      // 加速在等上一个星芒交出网络设置时读状态要陪着等最多半分钟：这里只问开没开（绕不绕代理、导出诊断），
      // 不等，按「可能开着」答，同以前当场报错时的结论（0.2.22 回归第 10 条）。问宿主本身：开机改回网络设置时宿主先建好，
      // 加速服务要等第一次真用到它才接手（createAccelerationHostLoader），那之前问加速服务只会答「没在等」。
      if (developmentAcceleration.awaitingPreviousOwner()) return true
      const { phase } = await acceleration.getAccelerationState(scope)
      return phase === 'active' || phase === 'connecting' || phase === 'stopping'
    }
    const createAccountClient = createAccountClientFactory({ vault, routes: networkRoutes, runtimeLog })
    // 画布控制器在下面才建（它要用到这里建的账号服务）。换账号一开始就要叫停它正等着的关闭确认，所以先留个空位，建好再接上。
    let cancelPendingCanvasClose: (() => void) | undefined
    const orcaWorkbenchHost = createOrcaWorkbenchHost({
      appRoot: app.getAppPath(),
      appVersion: app.getVersion(),
      userDataRoot: managerDataDirectory,
      isFeatureEnabled: (featureId) => !remoteFeatures.isOff(featureId),
      log: (level, event, message, detail) => runtimeLog.log(level, 'workbench', event, message, detail),
    })
    const unsubscribeWorkbenchState = orcaWorkbenchHost.subscribe((snapshot) => sendToMainWindow('onWorkbenchStateChanged', snapshot))
    const codexhostHost = createCodexhostHost({
      appRoot: app.getAppPath(),
      stateDir: path.join(managerDataDirectory, 'codexhost'),
      isPackaged: app.isPackaged,
      windowsCliExecution,
      forkWorker: (entry, args, opts) => utilityProcess.fork(entry, args, opts),
      resolveHarnessLaunch: async () => {
        const controller = new AbortController()
        return await systemService.harnessRuntime.launch(
          {
            signal: controller.signal,
            run: (operation) => operation(),
            isCurrent: () => {
              const hostStatus = codexhostHost.getState().status
              return hostStatus !== 'disposed' && hostStatus !== 'suspended' && hostStatus !== 'stopping'
            },
          },
          async (runtime) => ({
            nodeExecutable: runtime.nodeExecutable,
            entrypoint: runtime.entrypoint,
          }),
        )
      },
      log: (level, event, message, detail) => runtimeLog.log(level, 'codexhost', event, message, detail),
    })
    const videoStudioRequests = createVideoStudioRequests()
    const accounts = createRealmAccountService({
      vault,
      createClient: createAccountClient,
      verifyBeforeSwitch: uiShell.activeUi === '1.0',
      // 两套包各认一种账号（yoyo 2026-12-04），另一种不登录、不恢复，保存的账号里也不列。
      accountSite: accountSiteFor(packageSite),
      // The old files can only be read with the OS key; in session-only mode
      // there is nothing to import them into anyway.
      legacy: credentialPersistence === 'durable' ? { list: () => savedAccounts.list(), getSession: (id, origin) => savedAccounts.getSession(id, origin),
        readActive: () => accountSessionStore.read() } : undefined,
      quiesce: async () => {
        const revision = accounts.client.getSessionRevision?.()
        toolRouteFollowing.setAccount(null)
        if (canvasFileHasOwner) canvasProjectFileInbox.invalidate()
        // 付款窗口最先关：下面等加速停下要是等过了期限，账号这一次已经做完（没换成），窗口却晚一步才关，
        // 界面又停在「等待支付结果」。记下是谁的，没换成时由 onTransitionSettled 补报一次「已关闭」。
        uiServices?.onQuiesceBeforePaymentSuspend()
        paymentWindow.suspend(resolvePaymentAccountOwner(accounts.getSiteId(), accounts.client.getSessionState()))
        // 排在安装后面还没轮到的「打开」当场出队，不陪前面的安装等到超时（#1085）。
        accountWork.abortQueued()
        // 等功能开关或草稿保存的那一单也占着账号工作，先叫停它再等其余任务收尾。
        videoStudioRequests.cancelPending()
        // 主窗口点开另一个画布项目时，画布在问「要不要关掉当前项目」，这次点击占着账号工作（canvas:open-project）。
        // 不当场取消，下面等账号工作做完就要陪它等到关闭确认超时（60 秒），换账号、退出登录一直转圈。
        cancelPendingCanvasClose?.()
        await orcaWorkbenchHost.quiesce()
        await acceleration?.stopAll()
        const previous = businesses.get(accounts.getSiteId())
        previous?.chatService.cancelAll()
        previous?.imageService.cancelAll()
        previous?.canvasImageService.cancelAll()
        previous?.videoService.cancelAll()
        previous?.chatVideoService.cancelAll()
        previous?.canvasRuns.shutdown()
        invoicePortalWindow.destroy()
        // 补设置那次还在本机看工具开没开的，不陪它等 PowerShell 跑完；叫停管到下面这段等完，
        // 晚一步才开始的那次也不等（system-service.ts 的 stopTemplateFillWaits）。
        const resumeTemplateFill = systemService.stopTemplateFillWaits?.()
        try {
          await Promise.all([accountWork.whenIdle(), uiServices?.domainsQuiesced(), ...(previous ? [previous.chatService.whenIdle(),
            previous.imageService.whenIdle(), previous.canvasImageService.whenIdle(), previous.videoService.whenIdle(),
            previous.chatVideoService.whenIdle(),
            previous.canvasRuns.whenIdle()] : [])])
          // DeepSeek 要靠这个宿主收完停止回执。换人超时后，旧的收尾不能关掉已恢复或新开的对话。
          if (accounts.isTransitioning?.() && accounts.client.getSessionRevision?.() === revision) {
            await codexhostHost.quiesce()
          }
        } finally {
          resumeTemplateFill?.()
        }
      },
      // 输错密码、两步验证、切换失败、点的就是当前账号：账号没换成，付款窗口那一笔照客户自己关窗那样报一次（复查第 2 块第 7 条），
      // 且工作台须按真实在用账号会话重新收敛（不能在 quiesce 后永久停在未登录态）。
      onTransitionSettled: () => {
        syncNotificationAccount()
        toolRouteFollowing.setAccount(readRouteAccount())
        const currentSiteId = accounts.getSiteId()
        const currentSession = accounts.client.getSessionState()
        uiServices?.onTransitionSettledBeforePaymentResume()
        paymentWindow.resume(resolvePaymentAccountOwner(currentSiteId, currentSession))
        const currentLease = resolveOrcaAccountLeaseFromSession(
          currentSiteId,
          currentSession,
          accounts.client.getSessionRevision!(),
        )
        void orcaWorkbenchHost.syncAccount(currentLease).catch((error) => runtimeLog.exception('workbench', 'workbench.sync-account.failed', error))
        openPendingCanvasProjectFile()
      },
      onChanged: (siteId, state) => {
        syncNotificationAccount()
        // 历史账号的线路用上了才开始查（性能体检第 11 条，relay-route-controller.ts 文件头）：登上了，或者开机恢复它
        // 没连上、正等着重试（这时当前的站还是开机时那个没登录的星芒账号）。
        relayRouteController.ensureWatching(siteId)
        if (state.restoring) relayRouteController.ensureWatching(state.restoring.account.siteId)
        toolRouteFollowing.setAccount(readRouteAccount())
        const sessionRevision = accounts.client.getSessionRevision!()
        const identity = buildAccountIdentity(siteId, state.account?.userId, sessionRevision)
        uiServices?.onAccountChanged()
        sendToMainWindow('onAccountSessionChanged', state)
        noteAccountChangedForVersionReport?.()
        // 换了人或退出：开票窗口关掉，上一个人的开票登录清掉；续期这类同一个人的变化它自己会略过。
        invoicePortalWindow.setAccount(invoicePortalIdentity(siteId, state))
        if (!accountIdentity.advance(identity)) return
        if (canvasFileHasOwner) canvasProjectFileInbox.invalidate()
        canvasFileHasOwner = !!(state.authenticated && state.account)
        void orcaWorkbenchHost.syncAccount(
          resolveOrcaAccountLeaseFromSession(siteId, state, sessionRevision),
        ).catch((error) => runtimeLog.exception('workbench', 'workbench.sync-account.failed', error))
        videoStudioRequests.cancelPending()
        // 只在换了人时才让加速作废在路上的请求：续期换凭据、付款后刷新也会走到这里，
        // 那时推进加速的代数会让正在查的状态报「账号已变更」，查询途中还会把正在跑的加速停掉。
        void acceleration?.onAccountChanged().catch((error) => runtimeLog.exception('network', 'acceleration.account-change.failed', error))
        for (const business of businesses.values()) {
          business.chatService.cancelAll()
          business.imageService.cancelAll()
          business.canvasImageService.cancelAll()
          business.videoService.cancelAll()
          business.chatVideoService.cancelAll()
          business.canvasRuns.shutdown()
        }
        latestTrayBalance = null
        latestTrayBalanceAt = null
        canvasRunEndedAt = null
        latestTraySubscription = null
        trayAcceleration?.reset()
        accelerationExpiry?.reset()
        accelerationInterruption?.reset()
        void resetCodexRemoteSession('account-changed').catch((error) => runtimeLog.exception('codex-remote', 'remote.account-change.failed', error))
        applicationTray?.updateSnapshot()
        canvasController.setAccountUser(null)
        canvasController.setAccountUser(state.account?.userId ?? null)
        if (state.authenticated && state.account) {
          // 登录只绑定服务。旧画布、未存图片和视频任务由原账号只读接收，
          // 不在登录时修补旧库、重启任务或更新 lastOpenedAt。
          ensureBusiness(siteId)
          if (siteId !== 'solov') {
            void clearXingmangAiSkillSecrets(os.homedir(), {
              shouldClear: () => accounts.getSiteId() !== 'solov'
                || (!accounts.client.getSessionState().authenticated && !accounts.restoringAccount() && !accounts.stalledAccount()),
            }).catch((error) => runtimeLog.log('warn', 'account', 'xingmang-ai-skill.clear', error instanceof Error ? error.message : '星芒AI Skill 配置清理失败'))
          }
          // 未登录时收到的文件仍需逐个确认目标账号。
          openPendingCanvasProjectFile()
          // Antigravity 的设置写在它自己的设置文件（~/.gemini/config/config.json，0.2.27 起；以前是用户环境变量）里，
          // 客户从开始菜单、程序坞打开它也读：星芒替上一个账号写的那份换成这个账号的（复查 A 第 1 轮第 3 条）。
          // 开机恢复登录那一次等安静期过了再看。
          void startupQuiet.whenOver().then(() => systemService.antigravity?.follow('account-changed'))
            .catch((error) => runtimeLog.exception('config', 'antigravity.follow.failed', error))
        } else if (!state.restoring) {
          void clearXingmangAiSkillSecrets(os.homedir(), {
            shouldClear: () => accounts.getSiteId() !== 'solov'
              || (!accounts.client.getSessionState().authenticated && !accounts.restoringAccount() && !accounts.stalledAccount()),
          }).catch((error) => runtimeLog.log('warn', 'account', 'xingmang-ai-skill.clear', error instanceof Error ? error.message : '星芒AI Skill 配置清理失败'))
        }
      },
    })
    readAccountSiteId = () => accounts.getSiteId()
    // 星芒站、历史站各有一套代取服务，按当前账号的站去要；票上记着是哪个站发的，通道跟着它走。票只在主进程里用。
    issueCodexStartupTicket = () => issueCodexStartupTicketFor(accounts.getSiteId(), {
      star: accounts.client.issueCodexStartupTicket,
      authorize: (call, rejected) => accounts.withServiceAuthorization(call, rejected),
      fetch: networkRoutes.codexStartupTicketFetch,
    })
    const accountService = accounts.client
    // Start binding incoming events now, before restore. Do not drain them
    // until the main window exists and the account transition has settled.
    canvasProjectFileInbox.connect(createVaultFiles(accounts, {
      async confirm(detail, signal) {
        const choice = await dialog.showMessageBox(mainWindow, {
          type: 'question', title: '画布预览', message: '确认预览账号', detail, signal,
          buttons: ['预览', '取消'], cancelId: 1, defaultId: 1, noLink: true,
        })
        return !signal.aborted && choice.response === 0
      },
      async preview(detail, signal) {
        await dialog.showMessageBox(mainWindow, {
          type: 'info', title: '画布预览', message: '画布项目', detail, signal,
          buttons: ['关闭'], cancelId: 0, noLink: true,
        })
      },
      onError() {
        // Paths and package fields may contain private data.
        const prompt = buildCanvasProjectFileOpenFailurePrompt(new Error('请确认文件完整，并保存在本机普通文件夹中。'))
        void dialog.showMessageBox(mainWindow, { type: 'error', ...prompt, noLink: true })
          .catch(() => runtimeLog.log('warn', 'canvas', 'project-file.prompt.failed', '无法显示预览提示'))
      },
    }, {
      userData: managerDataDirectory,
      legacyOutputRoot: () => currentBusiness().aiOutputPlacement.root,
      windowsExecutionMode: windowsCliExecutionMode,
      installation: app.isPackaged ? { home: os.homedir(), execPath: process.execPath } : undefined,
    }))
    // 余额跌破 5 美元、余额到了 $0、花费突然变多这几条提醒由主进程判断（balance-alerts.ts），界面关着时也照样提醒。
    const spendRecords = createSpendSpikeRecordStore(managerDataDirectory)
    const emptyRecord = createEmptyBalanceRecordStore(managerDataDirectory)
    // 同一个账号内共享余额样本。读写提醒记录期间可能换人，不能拿新账号核账或发旧提醒。
    const alertsByAccount = new WeakMap<NotificationAccount, ReturnType<typeof createBalanceAlerts>>()
    function balanceAlertsFor(account: NotificationAccount) {
      const existing = alertsByAccount.get(account)
      if (existing) return existing
      const alerts = createBalanceAlerts({
        subscription: uiShell.activeUi === '1.0' && accountService.capabilities.supportsSubscriptions ? {
          read: () => accountWork.run(() => accountService.getSubscriptionSelf()),
          isCurrent: account.isCurrent,
          publish: (self) => {
            latestTraySubscription = self
            applicationTray?.updateSnapshot()
          },
        } : undefined,
        notify: (kind, eventKey, notice) => {
          if (account.isCurrent()) hostNotifier()({ activity: kind, eventKey, ...(notice ? { detail: notice } : {}) })
        },
        readBaseline: async () => {
          if (!account.isCurrent()) throw new Error('账号已切换。')
          return readSpendBaseline({
            dateOnly: accounts.getSiteId() === 'solov-api',
            getUsage: (query) => accountService.getUsage(query),
          })
        },
        ...spendRecords,
        emptyRecord,
        // 客户正看着星芒（新手引导、首页都在说余额为零，付款窗口开着也算）时余额用完那条先不弹，等窗口不在前台时读到余额再说。
        holdEmptyNotice: () => BrowserWindow.getFocusedWindow() !== null,
      })
      alertsByAccount.set(account, alerts)
      return alerts
    }
    // 托盘余额和几条余额提醒跟着同一份走：界面读到的（account:get-balance），和界面关着时主进程自己读的。
    const observeAccountBalance = (balance: AccountBalance) => {
      latestTrayBalance = balance
      latestTrayBalanceAt = Date.now()
      applicationTray?.updateSnapshot()
      const state = accountService.getSessionState()
      const account = captureNotificationAccount()
      if (!state.authenticated || !state.account || !account) return
      const siteId = accounts.getSiteId()
      const at = Date.now()
      void balanceAlertsFor(account).observe({
        scope: `${siteId}:${state.account.userId}`,
        userId: state.account.userId,
        quota: balance.quota,
        quotaPerUnit: balance.quotaPerUnit,
        at,
        supportsUsage: accountService.capabilities.supportsUsage,
        // 经典界面的订阅走 IPC 回调。1.0 由提醒服务跟这次余额一起核对，不能沿用前一次的判断。
        subscribed: !accountService.capabilities.supportsSubscriptions ? false
          : uiShell.activeUi === '1.0' || latestTraySubscription === null ? null
            : resolveUsableSubscription(latestTraySubscription, { now: at, quotaPerUnit: balance.quotaPerUnit }) !== null,
      }).catch((cause: unknown) => runtimeLog.exception('account', 'balance-alert.failed', cause))
    }
    readBillingAccountScope = () => {
      const state = accountService.getSessionState()
      const realm = accounts.getSiteId() === 'solov-api' ? 'api-account' : 'xm-account'
      return `${realm}:${state.authenticated && state.account ? state.account.userId : 'guest'}`
    }
    runtimeLog.attachAccountDescriber(() => {
      const state = accountService.getSessionState()
      return { authenticated: state.authenticated && Boolean(state.account), userId: state.account?.userId }
    })
    // 外部客户端归属记在谁名下：站点加 userId。换账号以后认上一个账号那份（已知37）也照这个写法拼。
    function externalClientOwner(siteId: string, userId: number): string {
      return JSON.stringify([siteId, userId])
    }
    readExternalClientAccountId = () => {
      const state = accountService.getSessionState()
      return state.authenticated && state.account ? externalClientOwner(accounts.getSiteId(), state.account.userId) : null
    }
    // 按站点和用户区分，续期、输错密码不撤掉本人的通知。切换尚未结束时也不能跳页。
    function syncNotificationAccount(): void {
      const owner = readExternalClientAccountId()
      setNotificationAccount(owner, () => {
        try { accounts.assertReady() } catch { return false }
        return owner === readExternalClientAccountId()
      })
    }
    readAccountRevision = () => accountService.getSessionRevision!()
    readRouteAccount = () => {
      // 迟到重试提交新会话时，候选对象要等回调结束才释放。以已提交的会话为准。
      if (previewOnboarding || accounts.stalledAccount()) return null
      const state = accountService.getSessionState()
      return state.authenticated && state.account
        ? buildAccountIdentity(accounts.getSiteId(), state.account.userId, readAccountRevision())
        : null
    }
    // 匿名使用统计（usage-stats.ts，yoyo 10-26 选的「推荐档」）：每天最多发成一次版本、系统、装了哪些工具、
    // 更新和安装成没成功、卡住几次，不带账号、电脑编号或隐私开关的批次号。
    if (usageAllowed()) {
      await usagePreferences.initializeUsageBatch().catch((error: unknown) => {
        runtimeLog.exception('usage-stats', 'local.failed', error)
      })
    }
    const usageStats = createUsageStatsReporter({
      filePath: path.join(managerDataDirectory, 'usage-stats.json'),
      budget: reportBudget,
      crashReportingEnabled,
      readBatch: readUsageBatch,
      collect: async () => {
        const siteId = accounts.getSiteId()
        const accountState = accountService.getSessionState()
        // 只读首页检测已经拿到的：没有就拿上次落盘的那份，都没有就写「没检测到」，不另起检测。
        const scan = latestTraySystem
          ?? await (systemService.recentScan(24 * 60 * 60 * 1000) ?? systemService.cachedScan({ startScan: false })).catch(() => null)
        const externalClients = systemService.getLastExternalClients() ?? await systemService.cachedExternalClients().catch(() => [])
        return {
          appVersion: app.getVersion(),
          os: resolveUsageOs({
            platform: process.platform,
            release: os.release(),
            systemVersion: process.platform === 'darwin' ? process.getSystemVersion() : null,
          }),
          arch: process.arch,
          account: usageAccountKind(siteId, accountState.authenticated && Boolean(accountState.account)),
          route: usageRouteChoice(relayRouting, siteId),
          autoUpdate: systemService.readStoredConfig().autoUpdate !== false,
          update: resolveUsageUpdateState(pendingUpdateRecord, app.getVersion()),
          tools: usageToolInventory(scan, externalClients),
        }
      },
      fetchImpl: sessionFetch,
      fetchDirect: networkRoutes.siteDirectFetch,
      onSendFailure: (error) => {
        const reason = classifyNetworkFailure(error)
        runtimeLog.log('info', 'usage-stats', 'send.failed', '匿名使用统计这次未能确认送达', reason ? { networkFailure: reason } : undefined)
      },
      onLocalFailure: (error) => { runtimeLog.exception('usage-stats', 'local.failed', error) },
    })
    noteUsageEvent = (event) => { usageStats.record(event) }
    if (unexpectedExit) usageStats.record({ kind: 'hang', hang: 'unexpectedExit', exitTimes })
    usageStats.start()
    retryUsageStats = usageStats.onOnline
    // 客户端版本上报（client-version-report.ts，yoyo 11-20 选的「软件主动报给控制台」）：登录着才报，每天最多一次
    // 站点、这个站的用户编号、版本、系统、芯片，给 console.solov.cc 的用户详情用。跟上面的匿名统计是两路，不受那个开关管。
    const clientVersionReporter = shouldSendClientVersionReport({
      packaged: app.isPackaged,
      localBuild: applicationPackage.xingmangLocalBuild === true,
      env: process.env,
    }) ? createClientVersionReporter({
        filePath: path.join(managerDataDirectory, 'client-version-report.json'),
        collect: () => {
          const accountState = accountService.getSessionState()
          return buildClientVersionReport({
            siteId: accounts.getSiteId(),
            authenticated: accountState.authenticated,
            userId: accountState.account?.userId,
            appVersion: app.getVersion(),
            platform: process.platform,
            arch: process.arch,
          })
        },
        fetchImpl: (url, init) => chromiumSessionFetch(session.defaultSession)(url, init),
        // 日志里只写结果，不写用户编号（I13）。
        onSendFailure: (error) => {
          const reason = classifyNetworkFailure(error)
          runtimeLog.log('info', 'client-version', 'send.failed', '客户端版本这次没报上去，过一会儿再试', reason ? { networkFailure: reason } : undefined)
        },
        onRejected: (status) => {
          runtimeLog.log('info', 'client-version', 'send.rejected', '控制台这次没收下客户端版本，过一会儿再试', { status })
        },
        onLocalFailure: (error) => { runtimeLog.exception('client-version', 'local.failed', error) },
      })
      : null
    if (clientVersionReporter) {
      noteAccountChangedForVersionReport = () => { clientVersionReporter.accountChanged() }
      clientVersionReporter.start()
    }
    // 开关落盘时旧批次已作废。这里立刻中断请求，清理本机计数，保留日报日期和尝试次数。
    const detachPrivacyListener = attachPrivacyChangeListener((kind, enabled) => {
      if (kind === 'anonymousUsage' && !enabled) void usageStats.discard()
    })
    const detachAppearanceListener = attachAppearanceChangeListener((appearance) => {
      latestPlatformAppearance = appearance
      if (managedMainWindow && !managedMainWindow.isDestroyed()) {
        applyWindowTheme(
          managedMainWindow,
          resolveWindowPalette(appearance.theme, appearance.highContrast),
          process.platform,
          { customWindowButtons: uiShell.customWindowButtons },
        )
      }
      uiServices?.onThemeChanged(appearance.theme)
      const storedConfig = systemService.readStoredConfig()
      canvasController.setAppearance({
        theme: appearance.theme,
        reducedMotion: storedConfig.reducedMotion,
        highContrast: appearance.highContrast,
        largeText: storedConfig.largeText === true,
      })
    })
    // 只在星芒有窗口在前台时量主进程卡没卡住：后台被系统放慢的不算，也不在后台空转。
    // 卡住时上报卡在哪（hang-report.ts）：这次打开第一次卡住 2 秒以上才起后台线程，等下一回卡 5 秒以上时抓。
    const mainHangWatchdog = createMainHangWatchdog({
      onHang: (capture) => {
        runtimeLog.log('warn', 'main', 'main.hang', '主进程卡住了一阵，已记下卡在哪', {
          stalledMs: Math.round(capture.stalledMs),
          afterRecovery: capture.afterRecovery,
        })
        crashReporter.report(mainHangReportInput(capture))
      },
      onError: (error) => { runtimeLog.exception('telemetry', 'main-hang.watchdog.failed', error) },
    })
    const mainStallMonitor = createMainStallMonitor({
      onStall: () => {
        usageStats.record({ kind: 'hang', hang: 'stall' })
        if (hangReportsSampled && crashReportingEnabled()) mainHangWatchdog.arm()
      },
    })
    const resumeStallMonitor = () => {
      mainStallMonitor.resume()
      mainHangWatchdog.resume()
    }
    const pauseStallMonitor = () => {
      mainStallMonitor.pause()
      mainHangWatchdog.pause()
    }
    app.on('browser-window-focus', resumeStallMonitor)
    app.on('browser-window-blur', pauseStallMonitor)
    // 最先停：后面那些步骤退出时报的错、窗口没响应都不算客户碰到的。
    quitCleanup.add('usage-stats', () => {
      app.off('browser-window-focus', resumeStallMonitor)
      app.off('browser-window-blur', pauseStallMonitor)
      mainStallMonitor.stop()
      mainHangWatchdog.stop()
      detachPrivacyListener()
      usageStats.stop()
      retryUsageStats = undefined
      noteUsageEvent = null
      clientVersionReporter?.stop()
      noteAccountChangedForVersionReport = null
    })
    quitCleanup.add('canvas-file-inbox', () => canvasProjectFileInbox.dispose())
    let lastUpdateForUsage: UsageUpdateView | null = null
    const accountWork = createAccountWorkGate({ assertReady: accounts.assertReady, revision: () => accountService.getSessionRevision!() })
    // 新建画布项目默认放这里（Mac 的访达里叫「文稿」）；读到 Documents 要的系统授权说明在 electron-builder 的 NSDocumentsFolderUsageDescription。
    const defaultCanvasProjectsDirectory = () => path.join(app.getPath('documents'), '星芒画布')
    const { businesses, ensureBusiness, subscribeCanvasRuns, flushCanvasRuns } = createRealmBusinesses({
      managerDataDirectory,
      accountWork,
      projectRoot: path.join(__dirname, '..'),
      accounts,
      mainWindow: () => resolveTrustedMainWindow(managedMainWindow, urlPolicy, mainRendererRelease?.state === 'released'),
      onAccountUsageChanged: (event) => {
        sendToMainWindow('onAccountUsageChanged', event)
        uiServices?.onAccountUsageChanged(event)
      },
      sendChatStream: (senderId, event) => sendToMainWindow('onAiChatStream', event, senderId),
      credentialPersistence,
      systemService,
      readAccountGroupHints,
      readDocumentsDirectory,
      canvasProjectsDirectory: defaultCanvasProjectsDirectory,
      runtimeLog,
      sessionFetch,
      routedRelayFetch,
      // 画布跑完对实扣要把扣费单位换成美元，用托盘那份余额里的换算比例，没有再读（canvas-run-charges.ts）。
      cachedQuotaPerUnit: () => latestTrayBalance && latestTrayBalance.quotaPerUnit > 0 ? latestTrayBalance.quotaPerUnit : null,
    })
    // Construct each realm on first access. The initial realm is still the
    // account service's default until restoreActive completes below.
    ensureBusiness(accounts.getSiteId())
    const currentBusiness = () => ensureBusiness(accounts.getSiteId())
    const accountCredentialStore = createRealmServiceDispatch(() => currentBusiness().accountCredentialStore)
    const managedCliKeyStore = createRealmServiceDispatch(() => currentBusiness().managedCliKeyStore)
    // Claude Desktop 跟着 Claude Code 换 Key 时读（#1113）：只读当前账号、当前站的那份缓存。
    readCurrentManagedCliKeys = async () => {
      const state = accountService.getSessionState()
      return state.authenticated && state.account ? managedCliKeyStore.read(state.account.userId) : []
    }
    // 换了账号以后外部客户端跟着换 Key 时读（已知37）：当前站别的账号的那份缓存。
    readOtherManagedCliKeyAccounts = async () => {
      const state = accountService.getSessionState()
      if (!state.authenticated || !state.account) return []
      const siteId = accounts.getSiteId()
      const others = await managedCliKeyStore.readOtherAccounts(state.account.userId)
      return others.map((entry) => ({ owner: externalClientOwner(siteId, entry.userId), keys: entry.keys }))
    }
    const chatKeyStore = createRealmServiceDispatch(() => currentBusiness().chatKeyStore)
    const chatCredentials = createRealmServiceDispatch(() => currentBusiness().chatCredentials)
    const assetStore = createRealmServiceDispatch(() => currentBusiness().assetStore)
    const chatAttachments = createRealmServiceDispatch(() => currentBusiness().chatAttachments)
    // 文字类文件不进资产库、不分账号：读完只把字交给聊天窗口，所以不跟着账号切。
    const chatTextFiles = createChatTextFileService({
      pickFiles: async () => {
        const result = await dialog.showOpenDialog({
          title: '选择要发给 AI 的文件',
          properties: ['openFile', 'multiSelections'],
          filters: [{ name: '文字类文件', extensions: [...chatTextFileExtensions] }],
        })
        return result.canceled ? [] : result.filePaths
      },
      readPrefix: (filePath, maximumBytes) => readBoundedFilePrefix(filePath, maximumBytes, '聊天文件'),
    })
    const videoAssets = createRealmServiceDispatch(() => currentBusiness().videoAssets)
    const audioAssets = createRealmServiceDispatch(() => currentBusiness().audioAssets)
    const mediaAssets = createRealmServiceDispatch(() => currentBusiness().mediaAssets)
    const worksTransfer = createRealmServiceDispatch(() => currentBusiness().worksTransfer)
    const canvasPromptPresets = createRealmServiceDispatch(() => currentBusiness().canvasPromptPresets)
    const canvasProjects = createRealmServiceDispatch(() => currentBusiness().canvasProjects)
    const canvasProjectAssets = createRealmServiceDispatch(() => currentBusiness().canvasProjectAssets)
    const chatService = createRealmServiceDispatch(() => currentBusiness().chatService)
    const imageService = createRealmServiceDispatch(() => currentBusiness().imageService)
    const canvasImageService = createRealmServiceDispatch(() => currentBusiness().canvasImageService)
    const videoService = createRealmServiceDispatch(() => currentBusiness().videoService)
    const chatVideoService = createRealmServiceDispatch(() => currentBusiness().chatVideoService)
    const canvasRuns = createRealmServiceDispatch(() => currentBusiness().canvasRuns)
    // Run subscriptions outlive a selected realm, so keep them attached to
    // every store, including stores created lazily after the initial render.
    canvasRuns.subscribe = subscribeCanvasRuns
    subscribeCanvasRuns(({ event }) => { if (event.type === 'run-terminal') canvasRunEndedAt = Date.now() })
    protocol.handle('xingmang-asset', async (request) => {
      try { return await accountWork.run(() => currentBusiness().assetProtocol(request)) }
      catch { return new Response(null, { status: 401, headers: { 'Cache-Control': 'no-store' } }) }
    })
    // 画布余额条（画布完善第 2b 条）：用托盘、余额提醒同一份余额，太旧了才替画布读一次，读回来时换了账号就不要。
    const canvasAccountKey = () => {
      const state = accountService.getSessionState()
      return state.authenticated && state.account ? `${accounts.getSiteId()}:${state.account.userId}` : null
    }
    const readCanvasAccountSummary = createCanvasAccountSummaryReader({
      current: () => {
        const state = accountService.getSessionState()
        const key = canvasAccountKey()
        return key && state.account ? { key, siteId: accounts.getSiteId(), username: state.account.username } : null
      },
      latest: () => ({
        balance: latestTrayBalance,
        readAt: latestTrayBalanceAt,
        subscriptionLabel: traySubscriptionLabel(latestTraySubscription, latestTrayBalance?.quotaPerUnit ?? 0, Date.now()),
      }),
      readBalance: async () => {
        const before = canvasAccountKey()
        const balance = await accountService.getBalance()
        if (before !== null && canvasAccountKey() === before) observeAccountBalance(balance)
      },
      spentAt: () => canvasRunEndedAt,
    })
    // 运行前检查的「预计约 $x」：星芒账号读这个账号的 /api/pricing，历史账号没有价目，回 null。
    const readCanvasPriceSnapshot = createCanvasPriceSnapshotReader({
      current: () => {
        const key = canvasAccountKey()
        return key ? { key, siteId: accounts.getSiteId() } : null
      },
      readPricing: async () => accountService.getModelPricing ? accountService.getModelPricing() : null,
    })
    const canvasController = createCanvasWindowController({
      accountWork,
      canvasDistRoot: canvasDistRoot(),
      externalUrlAllowlist: canvasExternalUrlAllowlist,
      systemService,
      accountService,
      previewOnboarding,
      runtimeLog,
      chatCredentials,
      imageService: canvasImageService,
      videoService,
      aiAssets: assetStore,
      videoAssets,
      audioAssets,
      mediaAssets,
      promptPresets: canvasPromptPresets,
      canvasRuns,
      projects: canvasProjects,
      projectAssets: canvasProjectAssets,
      defaultProjectsDirectory: defaultCanvasProjectsDirectory,
      trashProjectFolder: (directory) => shell.trashItem(directory),
      onAssetsChanged: (event) => currentBusiness().notifyAiAssetsChanged(event),
      readAccountSummary: readCanvasAccountSummary,
      readPriceSnapshot: readCanvasPriceSnapshot,
    })
    // Session restoration may have completed before the controller was
    // constructed. Seed its ownership record so the first real account
    // transition is delivered to an already-open canvas window exactly once.
    canvasController.setAccountUser(accountService.getSessionState().account?.userId ?? null)
    cancelPendingCanvasClose = () => canvasController.cancelPendingClose('账号正在切换，已取消画布关闭确认')
    // 付款窗口、开票窗口打开前都按它设一次连法。星芒整个改了直连（系统代理指着关掉的代理软件），这两个页面也直连；
    // 只是连星芒站点那一路直连时，付款商、开票中心的页面照旧经代理走，代理软件还开着、只是不转发星芒。
    function externalPageProxyMode(): PaymentWindowProxyMode {
      return proxyBypass.active() ? 'direct' : 'system'
    }
    const paymentWindow = createPaymentWindowController({
      packageSite,
      iconPath: path.join(app.getAppPath(), 'assets', 'brand', 'v3', 'app-icon.png'),
      createOrderStatusReader: (tradeNo) => createPaymentOrderStatusReader({
        client: accountService,
        getSiteId: accounts.getSiteId,
        assertReady: accounts.assertReady,
      }, tradeNo),
      proxyMode: externalPageProxyMode,
      onBlockedNavigation: (targetUrl) => {
        // 收银台想拉起支付宝、微信 App：正常行为，扫码付款不受影响。只记协议名，后面那串带着付款码。
        const scheme = resolvePaymentAppLaunchScheme(targetUrl)
        if (scheme) {
          runtimeLog.log('info', 'payment', 'navigation.blocked', '付款页想拉起支付 App，已拦下，不影响扫码付款', { scheme })
          return
        }
        let origin = 'invalid-url'
        try {
          origin = new URL(targetUrl).origin
        } catch {
          // Keep malformed URLs out of logs; the policy has already blocked it.
        }
        runtimeLog.log('warn', 'payment', 'navigation.blocked', '已阻止支付窗口跳转到未授权地址', { origin })
      },
      onTerminalState: (event, context) => {
        runtimeLog.log('info', 'payment', context.afterClose ? 'order.follow-up' : 'window.terminal',
          context.afterClose ? '支付窗口关闭后在后台确认到了订单结果' : '支付窗口已进入终态并自动关闭', {
            status: event.status,
            hasTradeNo: Boolean(event.tradeNo),
            ...(event.confirming ? { confirming: true } : {}),
            ...(context.autoClosed ? { autoClosed: context.autoClosed } : {}),
          })
        sendToMainWindow('onAccountPaymentWindowTerminal', event)
        uiServices?.onPaymentTerminal(event)
        // 关窗后才到账：人多半已经去干别的了。正看着星芒时界面上那条提示自己会变，不再弹。
        if (context.afterClose && event.status === 'success' && event.tradeNo) {
          const main = managedMainWindow
          const watching = Boolean(main && !main.isDestroyed() && main.isVisible() && !main.isMinimized() && main.isFocused())
          if (!watching) {
            try {
              hostNotifier()({
                event: 'paymentSettled',
                eventKey: event.tradeNo,
              })
            } catch (cause) {
              runtimeLog.exception('payment', 'settled.notify-failed', cause)
            }
          }
        }
      },
    })
    function invoicePortalIdentity(
      siteId: string,
      state: { authenticated: boolean; account?: { userId: number } | null },
    ): InvoicePortalIdentity | null {
      return state.authenticated && state.account ? { siteId, userId: state.account.userId } : null
    }
    // 「我的订单」的「开发票」开的窗口（invoice-portal-window.ts）。开票中心的登录按账号各记一份。
    const invoicePortalWindow = createInvoicePortalWindowController({
      iconPath: path.join(app.getAppPath(), 'assets', 'brand', 'v3', 'app-icon.png'),
      temporaryDirectory: () => path.join(managerDataDirectory, 'invoice-downloads'),
      downloadsDirectory: () => app.getPath('downloads'),
      proxyMode: externalPageProxyMode,
      onBlockedNavigation: (targetUrl) => {
        let origin = 'invalid-url'
        try {
          origin = new URL(targetUrl).origin
        } catch {
          // Keep malformed URLs out of logs; the policy has already blocked it.
        }
        runtimeLog.log('warn', 'invoice', 'navigation.blocked', '已阻止开票窗口跳转到开票中心以外的地址', { origin })
      },
      // 只记类别和错误码：发票文件名带申请编号，地址带登录态，都不进日志（I13）。
      onEvent: (event) => {
        if (event.kind === 'download.saved') {
          runtimeLog.log('info', 'invoice', 'download.saved', '发票已另存', { type: event.type, bytes: event.bytes })
        } else if (event.kind === 'download.rejected') {
          runtimeLog.log('warn', 'invoice', 'download.rejected', '开票窗口里的下载不是发票文件，已拦下')
        } else if (event.kind === 'download.failed') {
          runtimeLog.log('warn', 'invoice', 'download.failed', '发票没能另存', { code: event.code })
        } else {
          runtimeLog.log('warn', 'invoice', 'storage.clear-failed', '上一个账号的开票登录没清干净', { code: event.code })
        }
      },
    })
    // 开机恢复登录可能已经在这之前完成了，先把当前是谁告诉它，第一次真换人才清得对。
    invoicePortalWindow.setAccount(invoicePortalIdentity(accounts.getSiteId(), accountService.getSessionState()))

    // Normalize the effective record (file, .bak, or defaults) through the same
    // serialized queue as every other settings write, but only touch the disk
    // when the file actually differs. A full disk or an antivirus lock used to
    // throw here and end startup before any window existed; now the app opens
    // on the record it could read and the window tells the user once.
    try {
      await settingsStore.normalize()
    } catch (error) {
      settingsSaveIssue = { kind: classifyStorageFailure(error) ?? 'other', drive: dataDriveLetter(managerDataDirectory) }
      runtimeLog.exception('config', 'settings.normalize.failed', error, { kind: settingsSaveIssue.kind })
    }
    const bundledXingmangAiSkillRoot = resolveXingmangAiBundledSkillRoot(app.getAppPath(), {
      packaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
    })
    void installXingmangAiSkillFiles(bundledXingmangAiSkillRoot, os.homedir(), {
      officialCodex: (systemService.readStoredConfig().officialProviders ?? []).includes('codex'),
      serializeConfigWrite: systemService.serializeToolConfigWrite,
    }).then((result) => {
      for (const warning of result.warnings) {
        runtimeLog.log('warn', 'account', 'xingmang-ai-skill.install', warning)
      }
    }).catch((error) => {
      runtimeLog.log(
        'warn',
        'account',
        'xingmang-ai-skill.install',
        error instanceof Error ? error.message : '星芒AI Skill 默认安装失败',
      )
    })
    const accountRestore = accounts.restoreActive()
    const accountSessionReady = accountRestore.then(() => undefined).catch((error) => {
      runtimeLog.exception('account', 'session.restore.failed', error)
    })
    // 装工具、从星芒存储桶下安装包之前看一眼当前账号（yoyo 2026-12-13「不让装」「要有余额能下载」）：没登录、余额为 $0
    // 不让装；桶里的安装包和 Claude Desktop 的工作区只给确认有余额的账号下，余额一时读不到也不下（改走官方那几路）。
    const installAccountCheck = createInstallAccountCheck({
      accountScope: () => {
        const state = accountService.getSessionState()
        return state.authenticated && state.account ? `${accounts.getSiteId()}:${state.account.userId}` : null
      },
      supportsSubscriptions: () => accountService.capabilities.supportsSubscriptions,
      readBalance: () => accountService.getBalance(),
      readSubscription: () => accountService.getSubscriptionSelf(),
      sessionSettled: () => accountSessionReady,
      sessionPending: () => accounts.restoringAccount() !== null || accounts.stalledAccount() !== null,
    })
    setDesktopBucketObjectAccess(() => installAccountCheck.allowsBucketObjects())
    // 桶里的安装包改用临时地址下（yoyo 2026-12-13「桶那边也要有凭证」，desktop-bucket-ticket.ts）：按包问教程站上的小服务，
    // 带当前登录的凭证；服务还没上线时照旧用公开地址，服务说没登录、余额为 $0 时这次不走桶。
    setDesktopBucketObjectSigner(createDesktopBucketTicketSigner({
      site: packageSite,
      accountScope: () => {
        const state = accountService.getSessionState()
        return state.authenticated && state.account ? `${accounts.getSiteId()}:${state.account.userId}` : null
      },
      authorize: (call, rejected) => accounts.withServiceAuthorization(call, rejected),
      fetch: downloadFetch,
      onUnavailable: (reason) => runtimeLog.log('info', 'install', 'desktop-bucket.ticket-unavailable', '没要到存储桶的临时地址，这次照旧用公开地址', { reason }),
    }))
    if (startupQuiet.active()) {
      runtimeLog.log('info', 'main', 'launch.quiet-started', '开机自动启动，检测和更新稍后再做', { durationMs: loginQuietPeriodMs })
      // 托盘在安静期里先用上次落盘的检测结果（能打开哪些工具），真扫描回来再换掉。
      void systemService.cachedScan({ startScan: false }).then((cached) => {
        if (cached && !latestTraySystem) { latestTraySystem = cached; applicationTray?.updateSnapshot() }
      }).catch(() => undefined)
    }
    // 首页那遍扫描不必等窗口和启动画面：和账号恢复一起现在就跑起来，渲染层随后那次读取
    // 直接接上它（scanSystem 同一时刻只跑一轮）。结果由那次读取照常交给托盘与日志。
    // 只在有账号要恢复时预热：没有账号的新用户先落在欢迎页，那里本来不检测工具；而
    // Windows 上一轮检测要起好几段 PowerShell，白跑一轮只是给欢迎页添负担。这几段
    // 权限检查已经先异步探测再读缓存（primeTrustedWindowsMachinePath），不占主线程。
    void startupQuiet.whenOver().then(() => vault.active()).then((saved) => {
      if (saved) void systemService.scanSystem().catch(() => undefined)
    }).catch(() => undefined)
    // 以前装到一半被关掉留下的下载没人认领，低配电脑的 C 盘会被它慢慢吃掉。安静期过后再
    // 等一会儿，让开机那一阵的检测先跑完，再在后台清；不弹提示，只记日志。
    void startupQuiet.whenOver().then(() => new Promise<void>((resolve) => {
      setTimeout(resolve, installLeftoverStartupDelayMs).unref()
    })).then(() => systemService.cleanupInstallLeftovers()).catch(() => undefined)
    // 技能压缩包解开的临时文件夹，导入框关掉时就删；星芒在导入框开着时被关掉或崩了，留下的那份开机后在后台删。
    void startupQuiet.whenOver()
      .then(() => discardSkillArchiveExtractions(skillArchiveDirectory))
      .catch((error: unknown) => runtimeLog.exception('main', 'skill-archives.cleanup.failed', error))
    // 技能导入到一半星芒被关掉或崩了，或者导入出错时临时文件夹没删掉，留在各家技能文件夹里的那份开机后在后台删。
    void startupQuiet.whenOver()
      .then(() => Promise.all([
        extensionService.discardSkillImportLeftovers(),
        providerExtensionService.discardSkillImportLeftovers(),
      ]))
      .then((sweeps) => {
        const { removed, remaining } = sumSkillImportLeftoverSweeps(sweeps)
        if (removed || remaining) {
          runtimeLog.log(remaining ? 'warn' : 'info', 'main', 'skill-import-leftovers.cleanup', '已清理技能导入留下的临时文件夹', { removed, remaining })
        }
      })
      .catch((error: unknown) => runtimeLog.exception('main', 'skill-import-leftovers.cleanup.failed', error))
    // 本软件写给 Codex 的型号名单读不进时 Codex 整个起不来（星芒关着的时候命令行或桌面端
    // 换成了旧版）：开机在本机看一眼，没登录的也看；登录状态下开机那轮按账号同步共用这一次。
    void startupQuiet.whenOver().then(() => systemService.guardCodexModelCatalogAtStartup?.()).catch(() => undefined)
    // Gemini CLI 下线后，星芒以前写进它配置的做完提醒和画图没人维护了，开机后在后台收回。
    void startupQuiet.whenOver().then(() => systemService.reclaimRetiredToolIntegrations?.()).catch(() => undefined)
    // 卸了星芒再装回来：卸载时收回的做完提醒、防睡和状态栏，按卸载时留下的记录补回。没登录的也补。
    void startupQuiet.whenOver().then(() => systemService.restoreCliHooksRemovedByUninstall?.()).catch(() => undefined)
    // Claude Desktop 的型号菜单只在客户保存配置时试过再写。开机不再替他试新型号：那要拿当前账号的密钥一个个发消息试，
    // 没人点就扣钱（yoyo 2026-12-14「只停开机那条」）。开机只读一次当前账号列着的型号（不扣钱）：停用的拿掉，有新上的
    // 首页提示保存一次（0.2.27 复查 L1，external-client-route-service.ts 的 checkClaudeDesktopModels）。
    // Claude Desktop 的 Cowork 工作区（约 1.3 GB）国内从它官网下不动：开机检测跑完再等一会儿，替已经装着的从星芒
    // 下载站放好（external-client-route-service.ts 的 seedClaudeDesktopWorkspace）。放过的、盘不够的不下；下载站只给
    // 确认有余额的账号下（yoyo 2026-12-13），所以等登录恢复完再看。两件都要读 Claude Desktop 的配置、联网，排在一起。
    void startupQuiet.whenOver().then(() => accountSessionReady).then(() => new Promise<void>((resolve) => {
      setTimeout(resolve, claudeDesktopStartupWorkDelayMs).unref()
    })).then(() => systemService.checkClaudeDesktopModels?.()).then(() => systemService.seedClaudeDesktopWorkspace?.()).catch(() => undefined)
    // 启动画面最多为账号恢复等 3 秒，明确断网就不等（yoyo 2026-09-22 拍板）。
    const accountStartupGate = createAccountStartupGate({
      settled: accountSessionReady,
      budgetMs: 3000,
      offline: !net.isOnline(),
      restoringAccount: () => accounts.restoringAccount(),
    })
    // 联不上、服务维护、超时都不算登录失效：登录留在本机，隔一会儿自己再试。
    const accountRestoreRetry = createAccountRestoreRetry({
      restore: () => accounts.restoreActive(),
      stalled: () => accounts.stalledAccount() !== null,
      onFailure: (error, attempt) => runtimeLog.exception('account', 'session.restore.retry-failed', error, { attempt }),
    })
    // 预算先到时界面拿到的是「正在恢复」。没有保存的登录时账号没变化，需要补发一次。
    // 恢复成功、明确失效和暂时联不上时账号服务都已经发过了。
    void accountRestore.catch(() => false).then((restored) => {
      accountRestoreRetry.schedule()
      if (restored || accounts.stalledAccount() || accounts.hasExpiredRestore() || !accountStartupGate.releasedEarly()) return
      sendToMainWindow('onAccountSessionChanged', accounts.client.getSessionState())
    })
    // 加速宿主建窗口不等（第 4 条，0.2.22 性能体检），开机也不读加速文件（S-3，0.2.24 启动速度深查）：上次崩溃
    // 留下了没改回的系统代理才马上读、建宿主、改回去，别的时候等加速服务真要用后端时再建。建好以前下载线路、
    // 睡眠唤醒都当没有宿主，加速服务要用后端的操作排着等它。
    const accelerationHosts = createAccelerationHostLoader({
      read: readAccelerationConfig,
      hasRecoveryRecords: () => accelerationRecoveryPending,
      managerDataDirectory,
      runtimeLog,
      accelerationInterruption: () => accelerationInterruption,
      onLoaded: (host) => {
        developmentAcceleration = host.developmentAcceleration
        accelerationDownloadRoutes = developmentAcceleration ?? null
      },
    })
    readAccelerationAccountScope = () => {
      const state = accountService.getSessionState()
      if (!state.authenticated || !state.account) return null
      return `${accounts.getSiteId() === 'solov-api' ? 'api-account' : 'xm-account'}:${state.account.userId}`
    }
    const accelerationServices = createAccelerationServices({
      host: () => accelerationHosts.load(),
      accelerationPreferences,
      recheckAccelerationBundle,
      routing: accelerationRouting,
      readAccelerationAccountScope: () => readAccelerationAccountScope(),
      runtimeLog,
      showAccelerationPage: () => deliverToMainWindow('onNavigate', 'acceleration'),
      applicationTray: () => applicationTray,
      accelerationSuspended: () => remoteFeatures.isOff('acceleration'),
      accelerationOffered,
    })
    accelerationExpiry = accelerationServices.accelerationExpiry
    accelerationInterruption = accelerationServices.accelerationInterruption
    acceleration = accelerationServices.acceleration
    const { userAcceleration } = accelerationServices
    trayAcceleration = accelerationServices.trayAcceleration
    // 睡着的那段不计免费时长；醒来看加速还在不在，不在了先恢复网络再提醒。宿主还没建好、这台电脑上
    // 也没有宿主（Linux、加速文件没带或读坏了）时，睡眠唤醒什么都不做，跟以前不挂这两个监听一样。
    const accelerationPower = createAccelerationPower({
      suspend: async () => { await developmentAcceleration?.suspend() },
      resume: async () => { await developmentAcceleration?.resume() },
      getAccountScope: () => readAccelerationAccountScope(),
      readState: (scope) => acceleration
        ? acceleration.getAccelerationState(scope)
        : Promise.reject(new Error('加速服务尚未就绪。')),
      log: (level, event, message, detail) => runtimeLog.log(level, 'network', event, message, detail),
    })
    // 网络加速下线以后不会再有连着的加速：醒来不再替他读一次加速状态，那会白白拉起加速辅助进程。
    const onSuspend = () => { if (developmentAcceleration && accelerationOffered) accelerationPower.suspended() }
    const onResume = () => { if (developmentAcceleration && accelerationOffered) accelerationPower.resumed() }
    const onUiResume = () => { uiServices?.onResumed() }
    powerMonitor.on('suspend', onSuspend)
    powerMonitor.on('resume', onResume)
    powerMonitor.on('resume', onUiResume)
    quitCleanup.add('acceleration-power', () => {
      powerMonitor.off('suspend', onSuspend)
      powerMonitor.off('resume', onResume)
      powerMonitor.off('resume', onUiResume)
    })
    attachProxyBypassState(() => proxyBypass.active(), () => proxyBypass.siteDirect())
    const chatHistoryStore = createAiChatHistoryStore({ root: path.join(managerDataDirectory, 'chat-history') })
    // 视频的分镜一条一个文件（总单 #79）：以前在界面的 localStorage 里，升级后第一次打开「创作」时抄过来，原来那份不删。
    const videoStudioProjectStore = createVideoStudioProjectStore({ root: path.join(managerDataDirectory, 'video-projects') })
    // 回复出字时聊天页最多隔两秒才存一次，退出时最后这一截还在界面里：退出前先问它要一次（0.2.24 深查聊天页 C1）。
    // 只问这一页报告过手上有没有事的界面（mainRendererAnswering）：正在重新加载、关掉省内存、崩了的，还有旧回滚界面，
    // 都没人接这一声，问了只会白等到时限。
    const chatHistoryFlush = createChatHistoryFlush({
      canAsk: () => {
        const window = managedMainWindow
        return mainRendererAnswering && Boolean(window && !window.isDestroyed() && !window.webContents.isDestroyed())
      },
      send: (requestId) => sendToMainWindow('onAiChatHistoryFlushRequested', { requestId }),
      onError: (cause) => runtimeLog.exception('ai-chat', 'history.flush-failed', cause),
    })
    // 「变清晰」（全面方案第 26 件）：客户点了才在后台线程里跑随包带的模型，跑完就收。解图用 Chromium 自带的
    // 解码器（同作品库缩略图，见 bootstrap/ai-services.ts 的 createNativeThumbnailRenderer），只解客户点的这一张。
    const imageUpscale = createImageUpscaleService({
      modelPath: resolveImageUpscaleModelPath(app.getAppPath()),
      ortModuleDirectory: resolveImageUpscaleOrtDirectory(app.getAppPath(), app.isPackaged),
      decode: (bytes) => {
        const image = nativeImage.createFromBuffer(bytes)
        if (image.isEmpty()) return null
        const { width, height } = image.getSize()
        return { width, height, bgra: image.toBitmap() }
      },
      log: (level, event, message, detail) => runtimeLog.log(level, 'ai-chat', event, message, detail),
    })
    // 下载中大约每秒一份更新快照，界面照收；日志只在阶段、版本、错误变了或进度过了
    // 一档 10% 时记，不然一次下载就把反馈报告附的 600 条挤满（第二十六批 B）。
    const shouldLogUpdateState = createUpdateStateLogFilter()
    // 手机遥控开着就不让电脑自己睡着：人走开了电脑一睡，手机上发消息就没人理（YK-1）。
    const codexRemoteKeepAwake = createCodexRemoteKeepAwake({
      blocker: powerSaveBlocker,
      log: (level, event, message, detail) => runtimeLog.log(level, 'codex-remote', event, message, detail),
      onChange: () => applicationTray?.updateSnapshot(),
    })
    // 手机遥控 Codex：客户在设置里点了才连飞书、微信；打开了「打开星芒时自动打开遥控」（YF-9）的，打开星芒时替他连。
    // 「下好了」的系统通知和首页气泡在能闲时装的 Mac 上多说一句「你不用电脑时星芒也会自己装好」：看的是程序包能不能
    // 免密码换（一次运行里不变）和遥控重开以后连不连得回去——开着又连不回去时闲时不装（YK-2，idleInstallHold 的
    // 'drops'），这句就不能说；连得回去的只是等手机那边安静下来（YR-3），照样会装。遥控开关、自动打开开关每变一次重算。
    // 遥控连不回去时不去探程序包，省得每条遥控消息都跟着试一次能不能写。
    // 状态文件关掉了闲时装（remote-features.ts）也不说，跳框器那边同一条（unattended）。
    const refreshIdleInstall = () => {
      updaterService.setIdleInstall(codexRemote.idleInstallHold() !== 'drops' && sharedRemoteSystemLock.holder() !== 'current' && !remoteFeatures.isOff('mac-idle-install')
        && installUnattended(updaterService.getState().installMethod))
    }
    // 托盘那一项「关掉手机遥控」跟着有没有渠道开着走，「打开手机遥控」跟着都关着时齐没齐走（YF-8）。
    // 状态快照来得勤（每条消息、每次连上断开都有一份），只在这两样真变了时重建托盘菜单。
    const remoteMode = resolveRemoteControlMode(uiShell.activeUi, app.isPackaged)
    let trayRemoteControlOn = false
    let trayRemoteControlReady = false
    const followRemoteForTray = (snapshot: CodexRemoteSnapshot) => {
      const on = codexRemote.hasEnabledChannel()
      const ready = remoteChannelsReadyToEnable(snapshot).length > 0
      if (on === trayRemoteControlOn && ready === trayRemoteControlReady) return
      trayRemoteControlOn = on
      trayRemoteControlReady = ready
      applicationTray?.updateSnapshot()
    }
    const codexRemote = createCodexRemote({
      managerDataDirectory,
      runtimeLog,
      fetch: chromiumSessionFetch(session.defaultSession),
      appVersion: app.getVersion(),
      homeDirectory: rootedOptions.system.providerRoots.userHome,
      codexEnv: rootedOptions.codexExtensions.env,
      providerRoots: rootedOptions.system.providerRoots,
      windowsExecution: windowsCliExecution,
      mode: remoteMode,
      enqueueLaunch: (launch) => systemService.enqueueCodexRemoteLaunch(launch),
      onStateChanged: (snapshot) => {
        codexRemoteKeepAwake.observe(snapshot)
        sendToMainWindow('onCodexRemoteStateChanged', snapshot)
        refreshIdleInstall()
        followRemoteForTray(snapshot)
      },
      suspended: () => remoteFeatures.isOff('codex-remote'),
      // 手机上「状态」里的余额（YF-18）：跟画布余额条同一份，用托盘、余额提醒读过的，太旧了才读一次，读回来时换了账号就不要。
      // 那一次读失败交回的是旧数，手机上不带时间，旧数就不给（M19）。
      readBalanceUsd: async () => freshCanvasBalanceUsd(await readCanvasAccountSummary(), Date.now()),
      // 「手机端的对话」选的那段只在选它的那个账号下接（#2375 R1）。开机恢复登录、登录卡住重试时按要恢复的那个账号算，
      // 不然开机那几秒手机上发的话会当成换了账号。
      currentAccount: () => {
        const pending = accounts.restoringAccount() ?? accounts.stalledAccount()
        if (pending) return `${pending.siteId}:${pending.userId}`
        const state = accounts.client.getSessionState()
        const siteId = accounts.client.getActiveSiteId?.() ?? 'solov'
        return state.authenticated && state.account ? `${siteId}:${state.account.userId}` : `${siteId}:guest`
      },
    })
    // 经典遥控不用时不为托盘读取渠道凭据。新遥控的开关另由 sharedRemoteSystemLock 通知。
    if (remoteMode === 'classic') {
      void codexRemote.snapshot().then(followRemoteForTray).catch((cause: unknown) => runtimeLog.exception('codex-remote', 'remote.tray-state.failed', cause))
      void codexRemote.startOnLaunch().catch((cause: unknown) => runtimeLog.exception('codex-remote', 'remote.auto-start.failed', cause))
    }
    releaseCodexRemote = (action) => codexRemote.releaseCodex(action)
    resetCodexRemoteSession = (reason) => codexRemote.resetCodexSession(reason)
    // 状态文件关掉、放开了哪样：开着的遥控当场停（设置页跟着换那句话），「下好了」那句和托盘加速那一行跟着改。
    const unsubscribeRemoteFeatureFollowers = remoteFeatures.subscribe(() => {
      if (remoteMode === 'classic') void codexRemote.applyAvailability().catch((cause: unknown) => runtimeLog.exception('codex-remote', 'remote.suspend.failed', cause))
      void orcaWorkbenchHost.syncRemoteFeatureEnabled().catch((cause: unknown) => runtimeLog.exception('workbench', 'workbench.feature-sync.failed', cause))
      refreshIdleInstall()
      applicationTray?.updateSnapshot()
    })
    // 1.0 的手机遥控开了、关了：托盘那一行、「下好了」那句跟着变。
    const unsubscribeRemoteSystemLock = sharedRemoteSystemLock.subscribe(() => {
      refreshIdleInstall()
      applicationTray?.updateSnapshot()
    })
    // 复制密钥、新密码用：60 秒自动清，退出前（prepareToQuit）再清一次。
    const sensitiveClipboard = createSensitiveClipboard({ clipboard })
    // 「设置 › 备份迁移 › 星芒占用空间」（决定单 D100）：只在客户打开那一组时问，不在后台算。
    const storageUsage = createStorageUsageService({
      worksDirectory: () => currentBusiness().aiOutputSharedRoot(),
      canvasProjectAssetDirectories: async () => (await Promise.all((['xm-account', 'api-account'] as const)
        .map((realm) => listCanvasProjectAssetDirectories(resolveRealmDataRoots(managerDataDirectory, realm).canvasProjectsDirectory)))).flat(),
      thumbnailDirectories: () => (['xm-account', 'api-account'] as const)
        .map((realm) => resolveRealmDataRoots(managerDataDirectory, realm).assetThumbnailsDirectory),
      chatHistoryDirectory: path.join(managerDataDirectory, 'chat-history'),
      logDirectory: runtimeLog.directory,
      backups: backupStore,
      downloads: {
        measure: () => systemService.measureInstallLeftoversNow(),
        clean: () => systemService.cleanInstallLeftoversNow(),
        installing: () => resolveInterruptibleInstallTask(systemService.inspectInstallationQueue()) !== null,
      },
      log: runtimeLog,
    })
    // 画图工具的登记和画图脚本的启动入口用同一份 Node：电脑上装的，没有就用 Codex 桌面端自带的那份。
    async function resolveImageNode() {
      return resolveXingmangImageNodeExecutable({
        userHome: os.homedir(),
        findSystemNode: () => findExecutable('node', { env: process.env }),
        isExecutableFile: async (filePath) => Boolean(await findExecutable(filePath, { env: process.env })),
      })
    }
    // 两种界面都建这一份：经典界面拿去登记通道，1.0 的各领域从里面取现成的服务和连带动作。
    const hostOptions: IpcRegistrationOptions = {
      orcaWorkbenchHost,
      videoStudioRequests,
      storageUsage,
      acceleration: userAcceleration,
      sensitiveClipboard,
      codexRemote,
      realmAccounts: accounts,
      accountWork,
      accountCredentialsForSite: (siteId) => ensureBusiness(siteId).accountCredentialStore,
      savedAccounts,
      systemService,
      providerRoots: rootedOptions.system.providerRoots,
      documentsDirectory: () => app.getPath('documents'),
      aiOutputDirectory: () => currentBusiness().aiOutputPlacement.root,
      downloadsDirectory: () => app.getPath('downloads'),
      // 设置页那个开关同一份文件、同一种读法（没碰过 = 开）；读不出来交 null，「迁移到新电脑」就不带也不碰它（X-3）。
      readAnonymousUsagePreference: () => {
        try {
          return new PlatformSettingsStore(platformPreferencesPath).read().privacy?.anonymousUsage !== false
        } catch {
          return null
        }
      },
      accountService,
      paymentWindow,
      invoicePortalWindow,
      accountSessionReady,
      accountStartupGate,
      announcementReads: new AnnouncementReadStore(path.join(managerDataDirectory, 'announcement-reads')),
      skillArchiveDirectory,
      announcementImages: createAnnouncementImageReader({ fetch: networkRoutes.announcementImageFetch }),
      accountCredentials: accountCredentialStore,
      managedCliKeys: managedCliKeyStore,
      accountGroupHints: readAccountGroupHints,
      peekAccountGroupHints,
      cliModelHints: readCliModelHints,
      hiddenPaymentMethods,
      remoteFeatures,
      installAccountCheck,
      keyReplacements: createManagedKeyReplacementStore({ filePath: path.join(managerDataDirectory, 'managed-key-replacements.json') }),
      chatKeyStore,
      chatCredentials,
      chatService,
      imageService,
      aiAssets: assetStore,
      imageUpscale,
      chatAttachments,
      chatTextFiles,
      videoService: chatVideoService,
      videoAssets,
      audioAssets,
      mediaAssets,
      worksTransfer,
      accountAssets: canvasProjectAssets,
      chatHistory: chatHistoryStore,
      videoStudioProjects: videoStudioProjectStore,
      chatHistoryFlush,
      sessionsService,
      providerSessionsService,
      backupStore,
      diagnosticsService,
      runtimeLog,
      extensionService,
      providerExtensionService,
      urlPolicy,
      previewOnboarding,
      externalUrlAllowlist,
      updaterService,
      broadcastUpdate: (snapshot) => {
        const usageEvent = usageEventForUpdate(lastUpdateForUsage, snapshot)
        lastUpdateForUsage = snapshot
        if (usageEvent) usageStats.record(usageEvent)
        if (shouldLogUpdateState(snapshot)) {
          runtimeLog.log(snapshot.error ? 'error' : 'info', 'updater', 'state.changed', `主程序更新状态：${snapshot.phase}`, buildUpdateStateLogDetail(snapshot))
        }
        sendToMainWindow('onUpdateState', snapshot)
        applicationTray?.updateSnapshot()
      },
      // 自带 Administrator、关了 UAC、右键以管理员身份运行：装东西不弹授权窗口，界面别说会弹（已知19）。
      windowsProcessElevated: windowsCliExecution.highIntegrity === true,
      packageSite,
      getWindowCapabilities: () => ({
        tray: applicationTray?.available ?? false,
        notifications: desktopNotifications.getCapability().supported,
        lowEndDevice,
        ...(settingsSaveIssue ? { settingsSaveIssue } : {}),
        ...(displayCompatPending ? { displayCompat: 'auto' as const } : {}),
        ...(shouldDefaultToLargeText(systemTextScale) ? { largeTextByDefault: true as const } : {}),
        ...(unexpectedExit ? { unexpectedExit } : {}),
        ...(claudeDesktopRepaired ? { claudeDesktopRepaired: true as const } : {}),
        ...(linuxSystemLabel ? { systemLabel: linuxSystemLabel } : {}),
        ...(mainRendererRelease?.restoredBoot ? { rendererRestored: true as const } : {}),
      }),
      onRendererActivity: (target, activity) => {
        if (!managedMainWindow || managedMainWindow.isDestroyed() || target !== managedMainWindow.webContents) return
        mainRendererAnswering = true
        mainRendererRelease?.reportActivity(activity.busy, activity.work)
      },
      onAccountNotice: (notice) => { lastRendererNotice = noticeFingerprint(notice) },
      relaunchApp: () => requestRelaunch?.() ?? Promise.resolve(false),
      confirmUpdateInstall: () => confirmUpdateInstall?.() ?? Promise.resolve(true),
      confirmWindowsRestart: () => confirmWindowsRestart?.() ?? Promise.resolve(false),
      ...(process.platform === 'darwin'
        ? {
            uninstallApp: (request: AppUninstallRequest, backupCliConfigs: () => Promise<void>) => (
              requestMacUninstall?.(request, backupCliConfigs) ?? Promise.reject(new Error('星芒尚未准备就绪，请稍后重试'))
            ),
          }
        : {}),
      bypassBrokenProxy: () => proxyBypass.tryBypass(),
      // 固定地址、不经渲染层：系统设置页和系统自己检测门户用的那个网址。普通权限
      // 运行时直接交给系统打开（同 ms-windows-store 那一条）；按管理员身份处理时不替
      // 用户开浏览器，免得浏览器跟着拿到管理员权限，界面改为提示他自己打开网页。
      openNetworkSettings: async (kind) => {
        const target = networkSettingsTarget(process.platform, kind)
        if (!target) return false
        if (kind === 'captive-portal' && windowsCliExecutionMode === 'trusted-only') return false
        await shell.openExternal(target)
        return true
      },
      ...(process.platform === 'darwin'
        ? {
            openAppManagementSettings: async () => {
              await shell.openExternal(macosAppManagementSettingsUrl)
              return true
            },
          }
        : {}),
      onSettingsChanged: (update) => {
        // 关了「自动发送错误报告」就连卡在哪也不再抓，这次打开不再起后台线程。
        if (update.crashReporting === false) mainHangWatchdog.stop()
        if (update.hardwareAcceleration !== undefined) {
          // 用户对显示方式做了选择（设置页开关，或兼容提示里的两颗按钮）：之前的崩溃
          // 有了交代，从头再数；这次启动里也不再提示。
          displayCompatPending = false
          if (displayLaunch) {
            void clearDisplayCrashRecord(displayLaunch.recordPath).catch((cause: unknown) => {
              runtimeLog.exception('display', 'gpu.record.clear-failed', cause)
            })
          }
          runtimeLog.log('info', 'display', 'preference.changed', update.hardwareAcceleration ? '显卡加速显示已打开，重开后生效' : '显卡加速显示已关闭，重开后生效')
        }
        desktopNotifications.refresh()
        if (update.autoUpdate !== undefined) void updaterService.autoUpdateChanged().catch((cause: unknown) => {
          runtimeLog.exception('updater', 'auto.download.failed', cause)
        })
      },
      observeOperation: (operation) => {
        const usageEvent = usageEventForOperation(operation)
        if (usageEvent) usageStats.record(usageEvent)
      },
      onRendererError: (error) => {
        crashReporter.report({
          mechanism: 'renderer-error',
          source: 'renderer',
          error: Object.assign(new Error(error.message), { stack: error.stack }),
          context: error.context,
        })
      },
      takeExternalDeepLink: (sender) => managedMainWindow?.webContents === sender ? deepLinkInbox.take() : null,
      onSystemSnapshot: (snapshot) => { latestTraySystem = snapshot; applicationTray?.updateSnapshot() },
      onRouteRecheckRequested: () => recheckRoutes('manual'),
      startupQuiet,
      onAccountBalance: observeAccountBalance,
      onAccountSubscription: (subscription) => { latestTraySubscription = subscription; applicationTray?.updateSnapshot() },
      setWindowMode,
      setWindowTheme: (contents, theme) => {
        setWindowTheme(contents, theme, uiShell.customWindowButtons)
        const appearance = systemService.readStoredConfig()
        const resolved = resolveInitialWindowAppearance(theme)
        canvasController.setAppearance({
          theme,
          reducedMotion: appearance.reducedMotion,
          highContrast: resolved.highContrast,
          largeText: appearance.largeText === true,
        })
      },
      openCanvasWindow: () => canvasController.open(),
      listCanvasProjects: () => canvasController.listProjects(),
      openCanvasProject: (projectId) => canvasController.openProject(projectId),
      // 「添加到画布」：主窗口点的那一张图抄进他选的画布项目。项目表、各项目的素材库跟画布窗口用的是同一份，
      // 画布窗口自己没有这个入口（canvas-project-image-intake.ts）。
      addImageToCanvasProject: createCanvasProjectImageIntake({
        projects: canvasProjects,
        assets: canvasProjectAssets,
        defaultProjectsDirectory: defaultCanvasProjectsDirectory,
        onSourceError: (error, context) => runtimeLog.log('warn', 'canvas', 'asset.source.persist.failed', '图片已添加到画布项目，但来源信息保存失败', {
          assetId: context.assetId,
          reason: error instanceof Error ? error.message : String(error),
        }),
      }),
      // 「添加到画布」（Phase 3 死结 ②）：支持图片、视频、音频三种素材入画布项目；仅主窗口单向通道（I15）。
      addMediaToCanvasProject: createCanvasProjectMediaIntake({
        projects: canvasProjects,
        assets: canvasProjectAssets,
        defaultProjectsDirectory: defaultCanvasProjectsDirectory,
        onSourceError: (error, context) => runtimeLog.log('warn', 'canvas', 'asset.source.persist.failed', '素材已添加到画布项目，但来源信息保存失败', {
          assetId: context.assetId,
          mediaType: context.mediaType,
          reason: error instanceof Error ? error.message : String(error),
        }),
        onChanged: (event) => currentBusiness().notifyAiAssetsChanged(event),
      }),
      openVideoProjectInCanvas: createVideoStudioToCanvasOpener({
        projects: canvasProjects,
        defaultProjectsDirectory: defaultCanvasProjectsDirectory,
        openCanvasProject: (projectId) => canvasController.openProject(projectId),
      }),
      notifyAiAssetsChanged: (event) => currentBusiness().notifyAiAssetsChanged(event),
      // 「新建画布」：主窗口左栏一键建空白项目，项目表跟画布窗口用的是同一份；画布窗口自己没有这个入口（canvas-blank-project.ts）。
      createCanvasProject: createBlankCanvasProjectCreator({ projects: canvasProjects, defaultProjectsDirectory: defaultCanvasProjectsDirectory }),
      xingmangAiSkill: {
        bundledRoot: bundledXingmangAiSkillRoot,
        userHome: os.homedir(),
        clientVersion: app.getVersion(),
        // 画图脚本的启动入口用的 Node 和画图工具登记的是同一份找法。
        resolveScriptNode: async () => (await resolveImageNode())?.executable ?? null,
        syncImageMcp: async (input) => {
          // 电脑上没装 Node.js 时改用 Codex 桌面端自带的那份；登录和每次开机恢复登录都会走到这里重新找一遍。
          const node = await resolveImageNode()
          if (!node) return [XINGMANG_IMAGE_MCP_NO_NODE_WARNING]
          if (node.source !== 'system') {
            runtimeLog.log('info', 'account', 'xingmang-ai-skill.image-mcp.node', '画图工具改用 Codex 桌面端自带的 Node', { source: node.source })
          }
          const invocation = buildXingmangImageMcpInvocation(node.executable, input.skillDirectory)
          // 改的是 Codex、Grok 的 config.toml 和 Claude 的 settings.json、.claude.json，和保存配置排同一队（#1061 第 1 条）。
          // 连同这一次才登记上的那几家一起交回去：首页据此说一句「画图工具已安装至…」（A4）。
          const register = async () => {
            const { warnings, registered } = syncXingmangImageMcpConfigs(rootedOptions.system.providerRoots, invocation, {
              codex: !input.officialCodex,
            })
            return { warnings, registered }
          }
          return systemService.serializeToolConfigWrite ? systemService.serializeToolConfigWrite(register) : register()
        },
      },
      ...(manualUninstallVisualFixtureEnabled
        ? {
            transformSystemSnapshot: (snapshot: SystemSnapshot) => (
              withManualUninstallVisualFixture(snapshot, codexContext.userHome)
            ),
          }
        : {}),
    }
    const unregisterIpcHandlers = uiShell.activeUi === 'classic'
      ? registerIpcHandlers(hostOptions)
      : () => {}
    const readActiveTheme = () => latestPlatformAppearance?.theme ?? resolveInitialWindowAppearance(systemService.readStoredConfig().theme).theme
    const uiRecovery = uiShell.activeUi === '1.0' ? createUiRecovery({
      runtimeLog,
      loadInterface: async () => { await managedMainWindow?.loadURL(resolveMainWindowUrl(systemService.readStoredConfig().theme, undefined, uiShell)) },
      loadCrashPage: async (query) => { await managedMainWindow?.loadURL(resolveUiCrashPageUrl(resolveInitialWindowAppearance(systemService.readStoredConfig().theme), query)) },
      isInterfaceEmpty: async () => {
        if (!managedMainWindow || managedMainWindow.isDestroyed() || managedMainWindow.webContents.isCrashed()) return false
        return await managedMainWindow.webContents.executeJavaScript(`!document.getElementById('xm-root')?.childElementCount`) === true
      },
      canReturnToClassic: uiShell.trayUiSwitch?.targetUi === 'classic',
      isSignedOut: () => !accountStartupGate.pending() && !accounts.restoringAccount() && !accounts.stalledAccount()
        && !accountService.getSessionState().authenticated,
      returnToClassic: async (from) => {
        if (from === 'interface') return await uiServices?.switchTrialUi() ?? false
        // 兜底页上已经问过要停掉几个任务，退出时不再问第二遍。
        runningWorkConfirmed = true
        try { return await uiServices?.switchTrialUi() ?? false } finally { runningWorkConfirmed = false }
      },
      countRunningTasks: () => uiServices ? workLostOnQuit().reduce((total, { count }) => total + count, 0) : undefined,
      createSupportQr: async () => (await import('qrcode')).default.toDataURL(accounts.getSiteId() === 'solov' ? supportServiceUrl : sub2ApiSupportServiceUrl, { width: 320, margin: 1, errorCorrectionLevel: 'M' }),
      exportReport: async () => {
        const saveOptions = {
          title: '导出诊断报告',
          defaultPath: path.join(app.getPath('downloads'), `星芒诊断报告-${new Date().toISOString().slice(0, 10)}.txt`),
          filters: [{ name: '文本文件', extensions: ['txt'] }],
        }
        const parent = managedMainWindow && !managedMainWindow.isDestroyed() ? managedMainWindow : null
        const result = await (parent ? dialog.showSaveDialog(parent, saveOptions) : dialog.showSaveDialog(saveOptions))
        if (result.canceled || !result.filePath) return null
        await writeAtomicSafeUtf8File(result.filePath, await runtimeLog.feedbackReport(), '诊断报告导出文件')
        const folder = path.dirname(result.filePath)
        return { filePath: result.filePath, folderName: folder === app.getPath('downloads') ? '下载' : path.basename(folder) || folder }
      },
      revealReport: (filePath) => shell.showItemInFolder(filePath),
      promptUnavailable: async () => {
        const result = await dialog.showMessageBox({
          type: 'error', title: '星芒 AI', message: '星芒 AI 无法打开', detail: '请重新启动。若仍无法打开，请重新安装星芒 AI。',
          buttons: ['重新启动', '退出'], defaultId: 0, cancelId: 1, noLink: true,
        })
        return result.response === 0 ? 'restart' : 'quit'
      },
      restart: async () => await requestRelaunch?.() ?? false,
      quit: async () => await lifecycle.requestQuit() === 'quit-requested',
      whenWindowVisible: (run) => {
        const window = managedMainWindow
        if (!window || window.isDestroyed() || window.isVisible()) { run(); return () => {} }
        window.once('show', run)
        return () => { window.removeListener('show', run) }
      },
    }) : null
    quitCleanup.add('ui-recovery', () => uiRecovery?.dispose())
    const nativeChatOptions: NativeChatServiceOptions = {
      chooseDeepSeekGroup: createDeepSeekGroupChoice(
        () => resolveTrustedMainWindow(managedMainWindow, urlPolicy, mainRendererRelease?.state === 'released'),
        (window, options) => dialog.showMessageBox(window, options),
      ),
      latestBalance: () => latestTrayBalance && latestTrayBalanceAt !== null
        ? { quota: latestTrayBalance.quota, quotaPerUnit: latestTrayBalance.quotaPerUnit, readAt: latestTrayBalanceAt } : null,
      currentLease: () => resolveOrcaAccountLeaseFromSession(
        accounts.getSiteId(),
        accounts.client.getSessionState(),
        accounts.client.getSessionRevision!(),
      ),
      ...createChatFileHost(() => managedMainWindow && !managedMainWindow.isDestroyed() ? managedMainWindow : null, {
        platform: process.platform, windowsExecution: windowsCliExecution,
      }),
      deepSeekStateDirectory: path.join(managerDataDirectory, 'codexhost'),
      log: (event, detail) => runtimeLog.log('warn', 'main', event,
        chatLogMessages[event] ?? '对话记录读取失败', detail),
      onTiming: (timing) => runtimeLog.log('info', 'main', 'native-chat.timing', '对话各步用时', timing),
      accountService,
      getAccountGroupHints: readAccountGroupHints,
      // 会扣费：直接连不出去才跟随系统代理，一句话只送到一次（direct-first-fetch.ts）。
      fetchImpl: networkRoutes.chatFetch,
      routes: networkRoutes.relayRouting,
      coordinator: chatCredentials,
      codexhostHost,
      userDataPath: managerDataDirectory,
      bundledDeepSeekCodexModelCatalogPath: resolveBundledDeepSeekCodexModelCatalogPath(app.getAppPath()),
      isPackaged: app.isPackaged,
      windowsExecutionMode: windowsCliExecutionMode,
      readClaudePreferences: () => {
        const { standingInstructions, claudeHidesCommitAttribution } = systemService.readStoredConfig()
        return { instructions: standingInstructions ?? '', hidesCommitAttribution: claudeHidesCommitAttribution === true }
      },
    }
    const nativeChat = uiShell.activeUi === '1.0' ? createNativeChatService(nativeChatOptions) : null
    const hostedChats = nativeChat ? createHostedChats(nativeChatOptions, nativeChat) : null
    const uiChat = nativeChat && hostedChats ? createUiChatHost({
      service: nativeChat,
      hostedChats,
      onInstallationQueueChange: (listener) => systemService.onInstallationQueueChange(listener),
      onRouteChange: (listener) => relayRouteController.subscribe(listener),
      onError: (error) => runtimeLog.exception('ipc', 'ui-chat.tools-changed.failed', error),
    }) : null
    uiServices = createUiServicesHost({
      uiShell,
      ...(uiRecovery ? { recovery: uiRecovery.service } : {}),
      userDataDirectory: managerDataDirectory,
      urlPolicy,
      runtimeLog,
      mainWindow: () => managedMainWindow,
      isRendererReleased: () => mainRendererRelease?.state === 'released',
      readTheme: readActiveTheme,
      platform: process.platform,
      accountClient: accountService,
      assertReady: accounts.assertReady,
      accountWork,
      accountSessionReady,
      paymentWindow,
      invoicePortalWindow,
      hiddenPaymentMethods,
      onAccountBalance: observeAccountBalance,
      onAccountSubscription: (subscription) => {
        const account = captureNotificationAccount()
        if (!account) return
        void balanceAlertsFor(account).observeSubscription(subscription)
          .catch((cause: unknown) => runtimeLog.exception('account', 'balance-alert.failed', cause))
      },
      onRendererActivity: (activity) => {
        const work = activity.work.filter((item): item is RendererRestartWork => (
          item === 'chat' || item === 'video-compose' || item === 'video-image'
        ))
        mainRendererRelease?.reportActivity(activity.busy, work)
      },
      relaunchApp: async () => await requestRelaunch?.({ throwOnFailure: true }) ?? false,
      retrySignIn: () => accountRestoreRetry.retryNow(),
      account: {
        realmAccounts: accounts,
        startup: { gate: accountStartupGate, settled: accountSessionReady },
        credentialsStore: (siteId) => ensureBusiness(siteId).accountCredentialStore,
        supportsRememberLogin: () => credentialPersistence === 'durable',
        writeSensitiveClipboard: (text) => sensitiveClipboard.write(text),
        // 跟经典界面的「退出登录」（ipc/handlers/account.ts）停的是同一批。
        stopAccountWork: () => {
          const business = currentBusiness()
          videoStudioRequests.cancelPending()
          business.chatService.cancelAll()
          business.imageService.cancelAll()
          business.videoService.cancelAll()
          paymentWindow.destroy()
        },
        async clearSkillSecrets(previousOwner) {
          if (previousOwner) {
            await rememberClearedImageSkillOwner(managerDataDirectory, previousOwner).catch(() => {
              runtimeLog.log('warn', 'account', 'xingmang-ai-skill.owner', '未能记录画图技能原来使用的账号。')
            })
          }
          await clearXingmangAiSkillSecrets(os.homedir()).catch((error) => {
            runtimeLog.log('warn', 'account', 'xingmang-ai-skill.clear', error instanceof Error ? error.message : '星芒AI Skill 配置清理失败')
          })
          // 换号通知早于画图配置清理。清完再读一次，清理不全也要以实际文件为准。
          uiServices?.onToolNotice()
        },
      },
      ...(uiChat ? { chat: uiChat } : {}),
      readThemeChoice: () => {
        const preference = new PlatformSettingsStore(platformPreferencesPath, systemService.readStoredConfig().theme).read().themePreference
        return preference === 'system' ? 'auto' : preference
      },
      saveThemeChoice: async (choice) => {
        const themePreference = choice === 'auto' ? 'system' : choice
        await new PlatformSettingsStore(platformPreferencesPath, systemService.readStoredConfig().theme).update({ themePreference })
        // 颜色真的变了，installPlatformAppearanceObserver 会把新的一套发给界面和窗口按钮。
        nativeTheme.themeSource = themePreference
      },
      openLink: async (target) => {
        const site = resolveRelaySite(accounts.getSiteId())
        const url = resolveAllowedExternalUrl({
          'account-website': site.websiteUrl,
          terms: userAgreementUrl,
          privacy: privacyPolicyUrl,
          support: accounts.getSiteId() === 'solov' ? supportServiceUrl : sub2ApiSupportServiceUrl,
        }[target], externalUrlAllowlist)
        if (!url) throw new Error('网址不在允许打开的范围里')
        await shell.openExternal(url)
      },
      // 1.0 各领域都从这一份里拿东西，加领域不用再改这里（docs/1.0/17-add-a-domain.md）。
      domains: {
        userDataDirectory: managerDataDirectory,
        platform: process.platform,
        runtimeLog,
        accountWork,
        accountSessionReady,
        readAccountLease: () => resolveOrcaAccountLeaseFromSession(
          accounts.getSiteId(),
          accounts.client.getSessionState(),
          accounts.client.getSessionRevision!(),
        ),
        mainWindow: () => managedMainWindow,
        showMainWindow: () => showMainWindow(),
        systemService,
        nativeChat,
        whenChatReady: () => uiChat?.whenReady() ?? Promise.resolve(),
        hostedChats: () => hostedChats,
        launch: { currentVersion: app.getVersion(), hadPriorRun, installedRelease },
        hostOptions,
        currentBusiness,
        authorizeAccountRequest: accounts.withServiceAuthorization,
        notifyCustomer: (notice) => desktopNotifications.notifyCustomer(notice),
        notify: (request) => hostNotifier()(request),
        sessionFetch,
        routedRelayFetch,
        // 没人看着时用的模型接好以后，换成返回那一份。
        unattendedModel: () => null,
        windowsExecution: windowsCliExecution,
        remoteFeatures,
        support: createUiSupportHost({
          diagnostics,
          packageSite,
          codexContext,
          runtimeLog,
          readServiceStatus: async () => await serviceStatusMonitor?.refresh() ?? null,
          mainWindow: () => managedMainWindow,
        }),
      },
    })
    // 注册已绑定工具的账号钩子。只等真实的恢复请求，界面可提前显示的超时信号不能解锁配置写入。
    // 恢复迟到或首次恢复失败时，后续账号变化仍会唤起同一队列。
    void accountSessionReady.then(() => {
      toolRouteFollowing.setAccount(readRouteAccount())
      toolRouteFollowing.setReady()
    }).catch((error) => runtimeLog.exception('config', 'route.startup.failed', error))
    quitCleanup.add('cli-hook-events', () => cliHookEvents.dispose())
    quitCleanup.add('keep-awake', () => {
      cliKeepAwake.dispose()
      unsubscribeInstallKeepAwakeQueue()
      unsubscribeInstallKeepAwakeUpdate()
      installKeepAwake.dispose()
      codexRemoteKeepAwake.dispose()
    })
    quitCleanup.add('routes', () => {
      codexPayloadWatch.dispose()
      unsubscribeRelayRoute()
      unsubscribeToolRoutes()
      systemService.disposeToolRoutes?.()
      relayRouteController.dispose()
      // 退出时偏稳：工具线路只停计时器，不做回升（需求 5.1.6）。
      toolRouteController.dispose()
      powerMonitor.off('resume', onRouteResume)
      clearInterval(routeOnlineTimer)
    })
    quitCleanup.add('acceleration-notices', () => {
      accelerationExpiry?.dispose()
      codexDesktopAcceleration.dispose()
      claudeDesktopAcceleration.dispose()
      accelerationInterruption?.dispose()
    })
    // 加速服务、独立加速进程各占一步：前一步同步抛错，也要照样放掉加速进程，由它还原系统代理。
    quitCleanup.add('acceleration', () => {
      void acceleration?.dispose().catch((error) => runtimeLog.exception('network', 'acceleration.shutdown.failed', error))
    })
    // 建好了的放掉；退出时加速文件还没读完的，读完建出来的那个照样放掉；一次都没用到的不为它去读文件。
    quitCleanup.add('acceleration-host', () => {
      accelerationHosts.dispose()
    })
    quitCleanup.add('runtime-log-hooks', () => {
      runtimeLog.log('info', 'main', 'app.stopping', '应用主进程即将退出')
      process.off('uncaughtExceptionMonitor', onUncaughtException)
      process.off('unhandledRejection', onUnhandledRejection)
    })
    quitCleanup.add('updates-and-notifications', () => {
      if (periodicUpdateTimer) clearInterval(periodicUpdateTimer)
      serviceStatusMonitor?.dispose()
      accelerationNodes?.dispose()
      unsubscribeRemoteFeatures()
      unsubscribeDesktopNotifications()
      unsubscribeAutoUpdateInstall()
      desktopNotifications.dispose()
    })
    quitCleanup.add('ipc', () => {
      unregisterIpcHandlers()
      uiServices?.dispose()
    })
    // 等你同意的一律拒绝，停掉渠道连接和 Codex 进程；放在 IPC 之后，界面不会再点到它。
    quitCleanup.add('codex-remote', () => {
      unsubscribeRemoteFeatureFollowers()
      unsubscribeRemoteSystemLock()
      codexRemote.dispose()
    })
    quitCleanup.add('business-services', () => {
      systemService.antigravity?.dispose()
      accountRestoreRetry.dispose()
      unsubscribeWorkbenchState()
      void orcaWorkbenchHost.dispose().catch((error) => runtimeLog.exception('workbench', 'workbench.shutdown.failed', error))
      void codexhostHost.dispose().catch((error) => runtimeLog.exception('codexhost', 'codexhost.shutdown.failed', error))
      for (const business of businesses.values()) {
        business.chatService.dispose()
        business.imageService.cancelAll()
        business.canvasImageService.cancelAll()
        business.videoService.cancelAll()
        business.chatVideoService.cancelAll()
        business.canvasRuns.shutdown()
      }
    })
    quitCleanup.add('asset-protocol-and-windows', () => {
      protocol.unhandle('xingmang-asset')
      paymentWindow.destroy()
      invoicePortalWindow.destroy()
      canvasController.dispose()
    })
    quitCleanup.add('updater', () => updaterService.dispose())
    // 问不出来也当没有：关窗直接退出、开机自启照常弹窗，窗口不会藏到看不见的地方去。
    const trayHostAvailable = linuxTrayHost ? await linuxTrayHost : true
    if (linuxSystemNameRead) {
      linuxSystemLabel = await linuxSystemNameRead
      runtimeLog.log('info', 'main', 'linux.desktop', trayHostAvailable ? 'Linux 桌面环境' : 'Linux 桌面环境：任务栏上没有放托盘图标的地方，关闭窗口会直接退出', {
        system: linuxSystemLabel,
        ...describeLinuxDesktopSession(process.env),
        waylandIme: linuxImeSwitches.length > 0,
        trayHost: trayHostAvailable,
      })
    }
    attachTrayAvailability(() => applicationTray?.available ?? false)
    // 界面一加载就读设置。只在客户恢复了跟随时等这次查询（自带超时），首次自动开启仍不等（D81）。
    if (pendingTextScale && systemTextScale === undefined && storedSettings.followSystemTextSize) await pendingTextScale
    if (systemTextScale === undefined) {
      if (process.platform === 'win32') runtimeLog.log('info', 'window', 'large-text.system-scale-late', '系统文本大小还没读回来，这次不跟')
    } else {
      const textSizeUpdate = resolveSystemTextSizeUpdate(systemService.readStoredConfig(), systemTextScale)
      if (textSizeUpdate) {
        try {
          await systemService.updateStoredConfig({ version: 2, ...textSizeUpdate })
          runtimeLog.log('info', 'window', 'large-text.follow-system', '已按 Windows 文本大小调整「大字」', { textScale: systemTextScale, largeText: textSizeUpdate.largeText })
        } catch (error) {
          runtimeLog.exception('window', 'large-text.follow-system-failed', error)
        }
      }
    }
    const mainWindow = createWindow(systemService, urlPolicy, runtimeLog, () => shouldRevealInitialWindow({
      launchedAtLogin,
      trayAvailable: applicationTray?.available ?? false,
    }), uiShell, uiRecovery)
    managedMainWindow = mainWindow
    uiServices?.attachWindow(mainWindow)
    mainWindow.webContents.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) mainRendererAnswering = false
    })
    mainWindow.webContents.on('render-process-gone', () => { mainRendererAnswering = false })
    mainWindow.once('show', () => {
      mainWindowShown = true
      startupQuiet.end('window-shown')
      // Windows 上开机时没装、等着窗口的那一版：用户点开了窗口，人就在电脑前，先预告再装。
      const awaiting = launchInstallAwaitingWindow
      launchInstallAwaitingWindow = null
      if (awaiting) startLaunchInstall(awaiting, 'window')
    })
    // 后台装到一半用户点开了窗口（托盘、系统通知）：装好重新打开时窗口照常出来。开机自启那次的后台装
    // 和 Mac 的闲时装（多半是窗口开过又缩回去以后才装）都算，所以挂在每一次显示上，不只第一次
    // （0.2.22 发版前回归检查第 5 条）。
    mainWindow.on('show', dropBackgroundInstall)
    // Mac 的安装器打开新版本时会把它切到前台（ShipIt 用 NSWorkspaceLaunchDefault）：没有窗口，
    // 菜单栏却换成了星芒的，这时按 ⌘Q 退出的是星芒。后台装完重新拉起、窗口留在
    // 菜单栏的这一次，把前台还给刚才在用的程序。
    if (process.platform === 'darwin' && relaunchedAfterBackgroundInstall) {
      mainWindow.once('ready-to-show', () => {
        if (!mainWindowShown && !mainWindow.isVisible()) app.hide()
      })
    }
    // 拔屏、改分辨率或缩放后，主窗口看按钮，其他窗口看标题栏和大小。藏在托盘里的等下次显示。
    // 稍等一下再看：Windows 自己也会挪一部分窗口，别跟系统抢。
    let displayChangeTimer: ReturnType<typeof setTimeout> | undefined
    const onDisplaysChanged = () => {
      if (displayChangeTimer) clearTimeout(displayChangeTimer)
      displayChangeTimer = setTimeout(() => {
        displayChangeTimer = undefined
        for (const window of BrowserWindow.getAllWindows()) {
          if (!window.isDestroyed() && window.isVisible()) recoverWindowPlacement(window, runtimeLog, systemService, window === mainWindow ? uiShell : undefined)
        }
      }, 500)
    }
    screen.on('display-removed', onDisplaysChanged)
    screen.on('display-metrics-changed', onDisplaysChanged)
    quitCleanup.add('display-watch', () => {
      if (displayChangeTimer) clearTimeout(displayChangeTimer)
      screen.removeListener('display-removed', onDisplaysChanged)
      screen.removeListener('display-metrics-changed', onDisplaysChanged)
    })
    const showMainWindow = () => {
      if (mainWindow.isDestroyed()) return
      revealMainWindow(mainWindow)
      reloadIfRendererGone(mainWindow)
    }
    // 以前发给在前面的那个窗口：画布、付款窗口在前时发进了它们，没人接；主窗口缩在托盘里时发到了却不出来（#1210）。
    // 跟托盘跳页一样，先把主窗口叫出来，再只发给它。
    navigateFromAppMenu = (target) => { showMainWindow(); deliverToMainWindow('onNavigate', target) }
    // 「显示」菜单的实际大小、放大、缩小（深查 TR-3）：主窗口在前时交给界面，跟按键盘一样改「界面缩放」设置；
    // 画布、付款、开票这些窗口在前时不做事，跟 Windows 上没有这个菜单时一样，画布不会整个跟着变大变小。
    // 不叫出主窗口、界面没开着也不存着补发：缩放只对眼前这一下有意义。
    uiScaleFromAppMenu = (shortcut, focusedWindow) => {
      if (focusedWindow !== mainWindow) return
      if (uiShell.activeUi === '1.0') uiServices?.requestUiScale(shortcut)
      else sendToMainWindow('onUiScaleShortcut', shortcut)
    }
    // 退出、重启安装更新都会把正在装的工具打断，两处问同一句（已知31）。true = 点了「仍然退出」。
    const closeTitle = uiShell.activeUi === '1.0' ? '关闭星芒 AI' : '关闭星芒AI管理工具'
    const confirmInterruptingInstall = async (task: InterruptibleInstallTask): Promise<boolean> => {
      // 托盘「退出」「重启并安装」时主窗口通常是隐藏的，挂在隐藏窗口上的模态框用户看不见。
      if (!mainWindow.isVisible()) showMainWindow()
      const result = await dialog.showMessageBox(mainWindow, {
        type: 'question', title: closeTitle, message: '安装仍在进行，现在退出将中断安装，确定退出？',
        detail: task.count > 1
          ? `${task.description}，另有 ${task.count - 1} 项安装正在排队。现在退出将中断这些任务，已下载的部分下次需重新下载。`
          : `${task.description}。现在退出将中断该任务，已下载的部分下次需重新下载。`,
        buttons: ['继续安装', '仍然退出'],
        defaultId: 0, cancelId: 0,
      })
      return result.response === 1
    }
    // 重启装更新会把聊天的回复和出图、视频剪辑的拼片、画布出的图停下，重开以后也不会接着做（D10）。
    // 界面开着的对话框不算：从更新页点「重启并安装」时那个确认框自己就开着，所以不看 rendererBusy。
    // 打开时自动装也看这一份（launchInstallWork，O07）。
    const runningRestartWork = (): UnfinishedRestartWork[] => {
      const running: UnfinishedRestartWork[] = [...(mainRendererRelease?.rendererWork ?? [])]
      if ([...businesses.values()].some((business) => business.canvasImageService.hasPendingWork() || business.canvasRuns.hasActiveRuns()) || canvasController.hasActiveLocalExports()) running.push('canvas')
      return running
    }
    const unfinishedRestartWork = (): UnfinishedRestartWorkPrompt | null => buildUnfinishedRestartWorkPrompt(runningRestartWork(), workLostOnQuit())
    const confirmUnfinishedRestartWork = async (prompt: UnfinishedRestartWorkPrompt): Promise<boolean> => {
      // 托盘「重启并安装」时主窗口通常是隐藏的，挂在隐藏窗口上的模态框用户看不见。
      if (!mainWindow.isVisible()) showMainWindow()
      const result = await dialog.showMessageBox(mainWindow, {
        type: 'question', title: '星芒AI管理工具', message: prompt.message, detail: prompt.detail,
        buttons: prompt.buttons,
        // 回车、Esc 都落在「等待完成」上：手滑不会把正在出的图停掉。
        defaultId: 0, cancelId: 0, noLink: true,
      })
      return result.response === 1
    }
    // 退出时聊天还在回复（D39）。true = 点了「仍然退出」。
    const confirmChatReplyQuit = async (prompt: ChatReplyQuitPrompt): Promise<boolean> => {
      // 托盘「退出」时主窗口通常是隐藏的，挂在隐藏窗口上的模态框用户看不见。
      if (!mainWindow.isVisible()) showMainWindow()
      const result = await dialog.showMessageBox(mainWindow, {
        type: 'question', title: closeTitle, message: prompt.message,
        buttons: prompt.buttons,
        // 回车、Esc 都落在「等待完成」上：手滑不会把已经扣了费的回复停在半截。
        defaultId: 0, cancelId: 0, noLink: true,
      })
      return result.response === 1
    }
    // 更新页「确认重启安装」、托盘「重启并安装」：重启会打断正在装、排着队的工具，先问退出时那一句；
    // 聊天、视频剪辑、画布还在做的再问一句（D10）。点「继续安装」「等待完成」这次就不装，新版本留着，
    // 以后再点或下次退出时照常装（已知31）。
    confirmUpdateInstall = async () => {
      if (mainWindow.isDestroyed()) return true
      return await confirmUpdateRestart({
        installTask: () => resolveInterruptibleInstallTask(systemService.inspectInstallationQueue()),
        confirmInstall: confirmInterruptingInstall,
        unfinishedWork: unfinishedRestartWork,
        // 头一问问着的时候主窗口没了（正在退出），跟上面一样照常装。
        confirmWork: async (prompt) => mainWindow.isDestroyed() || await confirmUnfinishedRestartWork(prompt),
        log: (event, message) => runtimeLog.log('info', 'updater', event, message),
      })
    }
    // 1.0 的安装条和智能体卡片都没有前置重启框。没有能确认的窗口时不发整机重启。
    confirmWindowsRestart = async () => {
      if (mainWindow.isDestroyed()) return false
      return await confirmWindowsRestartWork({
        queueBusy: () => {
          const queue = systemService.inspectInstallationQueue()
          return queue.activeKeys.length > 0 || queue.pendingKeys.length > 0
        },
        unfinishedWork: unfinishedRestartWork,
        confirmWork: async (prompt) => !mainWindow.isDestroyed() && await confirmUnfinishedRestartWork(prompt) && !mainWindow.isDestroyed(),
        log: (event, message) => runtimeLog.log('info', 'maintenance', event, message),
      }, uiShell.activeUi === '1.0' ? 'button' : 'dialog')
    }
    const installSelectedUpdate = async () => {
      await installAfterConfirmation(updaterService, confirmUpdateInstall)
    }
    // 新版本在后台下好以后先跳框问要不要现在装，没装的 Mac 等电脑闲着时自己装（update-install-prompt.ts，#1380）。
    const updateInstallPrompter = createUpdateInstallPrompter({
      platform: process.platform,
      getState: () => updaterService.getState(),
      autoUpdate: () => updaterService.autoUpdateEnabled(),
      standardAccount: () => updateAccount === null ? null : updateAccount === 'standard',
      unattended: () => !remoteFeatures.isOff('mac-idle-install') && installUnattended(updaterService.getState().installMethod),
      elevated: () => windowsCliExecution.highIntegrity === true,
      idleMs: () => powerMonitor.getSystemIdleTime() * 1_000,
      locked: () => powerMonitor.getSystemIdleState(1) === 'locked',
      // 画布、付款窗口开着（哪怕最小化了）就不在闲时重启：上面可能还有没保存的东西。
      windowVisible: () => BrowserWindow.getAllWindows().some((window) => !window.isDestroyed() && (window.isVisible() || window.isMinimized())),
      busy: () => resolveInterruptibleInstallTask(systemService.inspectInstallationQueue()) !== null,
      toolsWorking: () => cliKeepAwake.tools().length > 0,
      accelerationActive: () => acceleration?.hasPossibleSession() === true,
      // 遥控开着、重开以后又不会自己连回去，就不在闲时重启：人在外面开不了（YK-2）。
      remoteControlActive: () => codexRemote.idleInstallHold() === 'drops' || sharedRemoteSystemLock.holder() === 'current',
      // 开了「打开星芒时自动打开遥控」的重开会自己连回去，只等手上没活、半小时没收到手机消息（YR-3）。
      remoteControlBusy: () => codexRemote.idleInstallHold() === 'busy',
      // 视频剪辑页、画布出的视频，连同登录时接着取回来的：重启会打断，交给服务端的照样扣钱。
      videoWorking: () => [...businesses.values()].some((business) => (
        business.videoService.hasActiveRequests() || business.chatVideoService.hasActiveRequests()
      )),
      // 视频剪辑的拼片在界面里跑，主进程看不到，跟对话出字、开着的对话框一起由界面报忙闲（#1411）。
      rendererBusy: () => mainRendererRelease?.rendererBusy === true || (uiServices?.activeWork().length ?? 0) > 0,
      // 跳框时会把主窗口叫到最前面，点了「现在安装」付款页跟着关掉；付款窗口开着就先不问（同托盘省内存那条）。
      paymentWindowOpen: () => paymentWindow.isOpen(),
      attempted: (version) => updaterService.getState().launchInstallNotice?.version === version
        || pendingUpdateRecord.attemptedVersion === version || pendingUpdateRecord.quitAttemptedVersion === version,
      ask: async (prompt, signal) => {
        if (mainWindow.isDestroyed()) return 'later'
        // 先撤，再叫出窗口：窗口第一次显示时会把等着开窗口的那一版交给打开时装。
        withdrawLaunchInstall()
        // 挂在隐藏窗口上的框用户看不见：窗口缩着时先叫出来，点了「稍后再说」再照原样缩回去。
        const wasMinimized = mainWindow.isMinimized()
        const wasHidden = !wasMinimized && !mainWindow.isVisible()
        showMainWindow()
        if (process.platform === 'darwin') app.focus({ steal: true })
        const result = await dialog.showMessageBox(mainWindow, {
          type: 'question', title: prompt.title, message: prompt.message, detail: prompt.detail,
          buttons: prompt.buttons,
          // 回车、空格、Esc 都落在「稍后再说」上：客户在别处打字时按的回车不能把星芒关掉去装。
          defaultId: 0, cancelId: 0, noLink: true, signal,
        })
        if (result.response === 1 && !signal.aborted) return 'install'
        if (mainWindow.isDestroyed()) return 'later'
        if (wasMinimized) mainWindow.minimize()
        if (wasHidden) {
          mainWindow.hide()
          // 把前台还给刚才在用的程序，同后台装完重新拉起的那一次。画布开着时不这么做：app.hide() 会把它也藏起来。
          const othersVisible = BrowserWindow.getAllWindows().some((window) => window !== mainWindow && !window.isDestroyed() && window.isVisible())
          if (process.platform === 'darwin' && !othersVisible) app.hide()
        }
        return 'later'
      },
      // 与托盘「重启并安装」同一条路：还有工具在装时先问那一句。
      installNow: installSelectedUpdate,
      // 闲时装之前同退出时装一样现读一次撤回名单，最多等几秒由跳框器自己掐。
      refreshServiceStatus: async () => { await serviceStatusMonitor?.refresh() },
      // 照开机自启时的后台装办：先把「试过了」写稳，安装器把新版本拉起来时照旧待在后台（isRelaunchAfterBackgroundInstall）。
      installWhileIdle: async (version) => {
        pendingUpdateRecord = { ...pendingUpdateRecord, attemptedVersion: version, backgroundInstall: { version, startedAt: Date.now() } }
        await pendingUpdateStore.write(pendingUpdateRecord)
        try {
          updaterService.install()
        } catch (cause) {
          dropBackgroundInstall()
          throw cause
        }
      },
      log: (level, event, message, detail) => runtimeLog.log(level, 'updater', event, message, detail),
    })
    // 「下好了」那句要不要带「你不用电脑时星芒也会自己装好」（见 refreshIdleInstall）：开机算一次，之后跟着遥控开关变。
    refreshIdleInstall()
    const unsubscribeUpdateInstallPrompt = updaterService.subscribe((state) => updateInstallPrompter.observe(state))
    updateInstallPrompter.observe(updaterService.getState())
    // 账号是不是管理员问出来之前不跳框，问出来再看一遍。
    void updateAccountProbe.then(() => updateInstallPrompter.observe(updaterService.getState()), () => undefined)
    quitCleanup.add('update-install-prompt', () => {
      unsubscribeUpdateInstallPrompt()
      updateInstallPrompter.dispose()
    })
    receiveDeepLink = (raw) => {
      if (!deepLinkInbox.accept(raw)) return
      showMainWindow()
      deliverToMainWindow('onExternalDeepLink', undefined)
    }
    openPendingCanvasProjectFile = () => {
      if (!canvasProjectFileInbox.hasPending() || mainWindow.isDestroyed()) return
      showMainWindow()
      void canvasProjectFileInbox.drain()
        .catch(() => runtimeLog.log('warn', 'canvas', 'project-file.preview.failed', '预览已中止'))
    }
    receiveCanvasProjectFile = (raw) => {
      if (!canvasProjectFileInbox.accept(raw)) return false
      openPendingCanvasProjectFile()
      return true
    }
    // 顺序处理冷启动、再次启动和 macOS open-file 留下的事件。
    openPendingCanvasProjectFile()
    let trayHintShown = false
    const menuBarRecovery = process.platform === 'darwin' ? createMenuBarRecovery(
      mainWindow, () => BrowserWindow.getAllWindows(), () => lifecycle.isQuitting || lifecycle.isSystemShuttingDown, showMainWindow,
    ) : null
    let confirmedQuitUpdate: ReturnType<typeof selectQuitUpdate> = null
    const stopChatForQuit = createChatQuit({
      prepare: reason => reason === 'crash' ? uiChat?.quiesce() : uiServices?.prepareToQuit(reason),
      stopProcesses: forceStopNativeChatProcesses,
      suspendHost: () => codexhostHost.suspendForQuit(),
      onError: error => runtimeLog.exception('main', 'native-chat.quit.failed', error),
    })
    const lifecycle = createWindowLifecycle({
      readPreference: () => systemService.readStoredConfig().closeBehavior ?? 'ask',
      trayAvailable: () => applicationTray?.available ?? false,
      requestCloseDecision: async () => {
        const trayReady = applicationTray?.available ?? false
        // 1.0 自己画询问框。界面没答应（没接上、卡住）和没有托盘时，照旧用系统的框。
        function closeStatus() {
          const work = workLostOnQuit()
          // 还没存进素材文件夹的作品不是在跑的任务，另外说。
          const running = work.reduce((total, { count }) => total + count, 0) - countUnsavedWorks(work)
          // 智能体页和检测修复页自己报过的安装，不再从队列里算一次。
          const reported = work.some(({ label }) => label === toolInstallWorkLabel || label === '安装')
          const installing = reported || resolveInterruptibleInstallTask(systemService.inspectInstallationQueue()) !== null
          return { runningTaskCount: running + (installing && !reported ? 1 : 0), quitWarning: buildCloseWindowWarning(work, installing) }
        }
        if (trayReady) {
          const status = closeStatus()
          const lost = describeUnsavedWorks(workLostOnQuit(), '退出')
          const choice = await askUiCloseChoice(lost ? { ...status, quitWarning: lost + (status.quitWarning ?? '') } : status)
          if (choice) return choice
        }
        const { detail, buttons } = closeDecisionDialogText(process.platform, trayReady, describeNotKept(workLostOnQuit(), '退出'))
        const { quitWarning } = closeStatus()
        const result = await dialog.showMessageBox(mainWindow, {
          type: 'question', title: closeTitle, message: '关闭窗口后如何处理？',
          detail: quitWarning ? `${detail}\n${quitWarning}` : detail, buttons,
          defaultId: trayReady ? 0 : 1, cancelId: trayReady ? 2 : 1,
          // 默认不勾：不勾就和以前一样每次都问。选「返回」时勾了也不记。
          checkboxLabel: `记住我的选择，以后不再询问（可在${uiPageNames().closeBehavior}中修改）`,
          checkboxChecked: false,
        })
        const decision = trayReady ? result.response === 0 ? 'hide' : result.response === 1 ? 'quit' : 'cancel' : result.response === 0 ? 'quit' : 'cancel'
        return { decision, remember: result.checkboxChecked }
      },
      dismissCloseDecision: dismissUiCloseChoice,
      rememberCloseBehavior: async (closeBehavior) => {
        await systemService.updateStoredConfig({ version: 2, closeBehavior })
        runtimeLog.log('info', 'window', 'close.remembered', closeBehavior === 'tray' ? '以后点关闭直接缩到托盘' : '以后点关闭直接退出')
      },
      onHiddenToTray: () => {
        menuBarRecovery?.hidden()
        // 第一次缩到托盘时说一次窗口去哪了。系统通知被关掉时，Windows 退到托盘气泡；
        // macOS 的菜单栏图标一直看得见，不补。两样都没出来就不记，下次再试。
        if (trayHintShown || systemService.readStoredConfig().trayHintShown) { trayHintShown = true; return }
        const event = hiddenWindowNotification(process.platform)
        let shown = false
        try { shown = hostNotifier()({ event, eventKey: 'first' }) === 'requested' } catch (cause) { runtimeLog.exception('window', 'tray-hint.notify-failed', cause) }
        if (!shown) {
          const { title, body } = hostNotificationMessage(event)
          shown = applicationTray?.showBalloon(title, body) ?? false
        }
        if (!shown) return
        trayHintShown = true
        runtimeLog.log('info', 'window', 'tray-hint.shown', '已提示窗口缩到了托盘')
        void systemService.updateStoredConfig({ version: 2, trayHintShown: true }).catch((cause: unknown) => {
          runtimeLog.exception('window', 'tray-hint.save-failed', cause)
        })
      },
      // 画布开着时退出先让它存一次，在生成的由画布自己的关窗确认框问一句（#1368 第 9 条）。没开着时立刻放行。
      closeCanvas: () => canvasController.requestCloseForQuit(),
      confirmQuit: async () => {
        // 没有安装在跑、聊天没在回复、也没有装好的更新时这里不做任何 IO，也不弹窗：关窗冒烟
        // 测试的预算就那几秒。先问会被打断的（工具在装、聊天在回复，D39），再问更新。
        if (mainWindow.isDestroyed()) return 'quit'
        const interruption = await confirmQuitInterruptions({
          installTask: () => resolveInterruptibleInstallTask(systemService.inspectInstallationQueue()),
          confirmInstall: confirmInterruptingInstall,
          // 跟重启装更新那一问看的是同一份（界面报上来的 rendererWork）；不看 rendererBusy，开着的对话框不算在回复。
          chatReply: () => runningWorkConfirmed ? null : buildChatReplyQuitPrompt(mainRendererRelease?.rendererWork ?? [], workLostOnQuit()),
          // 头一问问着的时候主窗口没了，照常退出。
          confirmChatReply: async (prompt) => mainWindow.isDestroyed() || await confirmChatReplyQuit(prompt),
          log: (event, message) => runtimeLog.log('info', 'window', event, message),
        })
        // 刚劝过一次的人不该紧接着再被问一句更新，这次退出就干净地退出。
        if (interruption !== 'none') return interruption
        const snapshot = updaterService.getState()
        if (snapshot.launchInstallNotice || !resolveInstallableUpdateOnQuit(snapshot)) return 'quit'
        // 账号不是管理员时退出不装也不问（decideQuitInstall），下面的撤回名单也就不用等。账号是不是
        // 管理员一般早问出来了，刚打开就退出时最多再等几秒。
        const standardAccount = updaterService.autoUpdateEnabled() && (updateAccount ?? await updateAccountProbe) === 'standard'
        if (updaterService.autoUpdateEnabled() && !standardAccount) {
          // 自动更新开着、这一版还没在退出时自动试过，就不再问，直接装。装之前再看一眼撤回名单：下载之后才被撤回
          // 的版本会在这里被收回，最多等几秒，读不到就按上次读到的算。
          await Promise.race([
            serviceStatusMonitor?.refresh().catch(() => null),
            new Promise((resolve) => { setTimeout(resolve, 3_000).unref() }),
          ])
        }
        const update = selectQuitUpdate(() => updaterService.getState())
        if (!update) return 'quit'
        const { version, installMethod, pausedAfterRollback } = update
        // 上面等的那几秒里系统可能已经开始关机：不装、不问，也不记「退出时试过了」。
        const decision = decideQuitInstall({ autoUpdate: updaterService.autoUpdateEnabled(), version, record: pendingUpdateRecord, installMethod, systemShuttingDown: lifecycle.isSystemShuttingDown, standardAccount })
        if (decision === 'later') {
          runtimeLog.log('info', 'window', 'quit.update-later', `系统正在关机、重启或注销，这次不装 ${version ?? '新版本'}，下次打开再装`)
          return 'quit'
        }
        if (decision === 'leave') {
          runtimeLog.log('info', 'window', 'quit.update-left', `这台电脑的账号不是管理员，退出时不装 ${version ?? '新版本'}，等有管理员账号的人在「设置 › 版本更新」点「重启并安装」`)
          return 'quit'
        }
        if (version && decision === 'install') {
          runtimeLog.log('info', 'window', 'quit.update-auto-install', `退出时自动安装更新：${version}`)
          desktopNotifications.announce(buildAutoInstallNotice(version, 'quit', process.platform, windowsCliExecution.highIntegrity === true, update.rollback))
          // 给系统一点时间把通知摆出来，再让安装器接手退出。
          await new Promise((resolve) => { setTimeout(resolve, QUIT_INSTALL_NOTICE_MS).unref() })
          if (lifecycle.isSystemShuttingDown) {
            runtimeLog.log('info', 'window', 'quit.update-later', `系统正在关机、重启或注销，这次不装 ${version}，下次打开再装`)
            return 'quit'
          }
          // 预先写好「试过了」，交接时才生效。这样授权被拒下次不会再自动问，没发起授权则仍能装。
          if (!update.isCurrent()) return 'quit'
          quitInstallAttempt = { version, previous: pendingUpdateRecord.quitAttemptedVersion ?? null }
          await saveQuitInstallRecord({ ...pendingUpdateRecord, quitAttemptedVersion: version })
          confirmedQuitUpdate = update
          return 'install-update'
        }
        runtimeLog.log('info', 'window', 'quit.update-downloaded', `退出前确认安装更新：${update.version ?? '版本未知'}`)
        if (!mainWindow.isVisible()) showMainWindow()
        const prompt = quitInstallPrompt(update.version, installMethod, process.platform, update.rollback, pausedAfterRollback)
        const result = await dialog.showMessageBox(mainWindow, {
          type: 'question', title: closeTitle,
          message: prompt.message,
          detail: prompt.detail,
          buttons: prompt.buttons,
          defaultId: 0, cancelId: 1,
        })
        if (result.response !== 0 || !update.isCurrent()) return 'quit'
        confirmedQuitUpdate = update
        return 'install-update'
      },
      // 更新页那颗「重启并安装」走的是同一条 install()；这里只是把入口挪到了
      // 用户真正会用的那个动作上（关窗 / 托盘退出）。
      installDownloadedUpdate: () => {
        // 保存记录和窗口收尾都会让出控制权。包换了就只退出，不能让新下载继承上一次确认。
        if (!confirmedQuitUpdate?.isCurrent()) return undoInterruptedQuitInstall()
        confirmedQuitUpdate = null
        // 安装器装完会自己打开新版本，再拉起一次旧进程会和安装器抢同一个目录。
        relaunchRequested = false
        // 自动安装被新规则拦下时没有安装错误可等。让正常退出立即接回，别等到二十秒超时。
        let cancelled: Promise<void> | undefined
        if (quitInstallAttempt) {
          const attempt = quitInstallAttempt
          let finish!: () => void
          cancelled = new Promise<void>((resolve) => { finish = resolve })
          updaterService.install({
            interrupted: () => lifecycle.isSystemShuttingDown || quitInstallAttempt !== attempt,
            beforeHandoff() {
              try { commitQuitInstall?.() } catch (cause) {
                // 退出时写不进记录也照装，沿用原来的退路。
                runtimeLog.exception('updater', 'pending.record-failed', cause)
              }
              commitQuitInstall = undefined
            },
            cancelled() {
              void undoInterruptedQuitInstall()
              finish()
            },
          })
        } else {
          updaterService.install()
        }
        const untilSettled = (handoff: Promise<void>) => cancelled ? Promise.race([handoff, cancelled]) : handoff
        // Windows 正式版交给提权脚本（S01，bootstrap/updates.ts 同一个判断）：授权、核对都在退出之前，
        // 核对完由更新器自己发起退出，安装程序等星芒退出了才开始装。
        const windowsHandoff = process.platform === 'win32' && app.isPackaged
        // Linux 交出去之前先复制到「下载」里、再核一遍、问系统默认程序（S1，linux-update-handoff.ts），
        // 交出去了由更新器自己发起退出；马上退出的话安装窗口、命令窗口都还没起来。
        const linuxHandoff = process.platform === 'linux' && updaterService.getState().installMethod === 'system-installer'
        if (process.platform !== 'darwin' && !windowsHandoff && !linuxHandoff) return
        // Mac 的安装器在本进程里取包、校验，准备好了才自己退出重开；马上退出等于
        // 把它一起关掉，什么也装不上。等它给结果，期间窗口都收起来。和更新页那条
        // 一样先放掉画布、支付窗口，不然安装器发起的退出会被它们拦住。
        try { canvasController.dispose() } catch (cause) { runtimeLog.exception('canvas', 'shutdown.failed', cause) }
        try { paymentWindow.destroy() } catch (cause) { runtimeLog.exception('payment', 'shutdown.failed', cause) }
        try { invoicePortalWindow.destroy() } catch (cause) { runtimeLog.exception('invoice', 'shutdown.failed', cause) }
        for (const window of BrowserWindow.getAllWindows()) {
          if (!window.isDestroyed()) window.webContents.on('will-prevent-unload', (event) => event.preventDefault())
        }
        if (windowsHandoff) {
          runtimeLog.log('info', 'updater', 'install.quit-wait', '退出前等安装程序授权和核对，最多 20 秒')
          return untilSettled(waitForWindowsUpdateHandoff(updaterService))
        }
        if (linuxHandoff) {
          runtimeLog.log('info', 'updater', 'install.quit-wait', '退出前等安装包交给安装窗口或命令窗口，最多 20 秒')
          // 跟 Windows 等的是同一件事：安装那一步报了失败，或者安装包要重下（复核没过、包没了）就照常退完。
          return waitForWindowsUpdateHandoff(updaterService)
        }
        app.hide()
        runtimeLog.log('info', 'updater', 'install.quit-wait', '退出前等 Mac 安装器准备好新版本，最多 20 秒')
        return untilSettled(waitForUpdateInstallFailure(updaterService))
      },
      onShutdownQuit: undoInterruptedQuitInstall,
      // Windows 确认关机以后不会再等退出清理。系统代理要还原，连刚启动、还没有会话的后台也要收。
      needsShutdownCleanup: () => {
        const hold = acceleration?.hasPossibleSession() === true
        if (hold) runtimeLog.log('info', 'window', 'shutdown.hold', '关机前先断开加速、还原系统代理')
        const host = codexhostHost.getState()
        return hold || hasNativeChatProcesses() || host.pid !== null || host.activeSessions.length > 0
          || host.status === 'starting' || host.status === 'stopping'
      },
      onUpdateQuitAborted: () => {
        resumeNativeChatProcesses()
        createAccountClient.resumeAfterAbortedQuit()
        canvasProjectFileInbox.resumeAfterAbortedQuit()
        accountRestoreRetry.resumeAfterAbortedQuit()
        uiServices?.resumeAfterAbortedQuit()
      },
      stopChatForQuit,
      prepareToQuit: async () => {
        menuBarRecovery?.reset()
        canvasProjectFileInbox.suspendForQuit()
        videoStudioRequests.cancelPending()
        accountRestoreRetry.suspendForQuit()
        // 服务端可能已经换过登录凭据了。和其它清理并行，仍受窗口退出总时限约束。
        const refreshing = createAccountClient.suspendForQuit()
        // 这里只等两秒，没收完的由加速辅助进程在退出后接着改回（Mac 上可能还要输一次电脑密码）。2026-10-25 客户
        // 日志里打开 Codex 时自动连的那一次只有「已连接」、没有「已断开」：它是重开星芒时在这里收回的，日志里却一个字都没留。
        if (acceleration?.hasPossibleSession()) runtimeLog.log('info', 'network', 'acceleration.quit.stop', '退出前断开加速、改回网络设置')
        // 聊天记录最后一次保存可能还在写盘，写完再退，别让刚聊的那几句丢在半路。聊天页手上还没交出来的
        // （正在出字的回复、刚打的字）先让它交出来，再等写盘。
        // 视频的分镜同理：界面听到同一声「要退出了」就把还没发出去的那一次保存发出来（useVideoStudioLibrary.ts），这里等它写完。
        // 开着手机遥控的跟手机说一句「星芒关了」，最多等 1.5 秒（打磨 B8，比 prepareToQuit 那 2 秒的清理预算短）；will-quit 里的 dispose 来不及等网络。
        // 刚复制的密钥还没到 60 秒也现在清掉：剪贴板要异步读回来比对，will-quit 里来不及。
        // 画布运行进度攒 2 秒才写一次（定时器不挡退出），最后那一段现在写下去，重开画布时进度不倒退。
        try {
          await Promise.all([stopLaunchInstall(), acceleration?.stopAll(), chatHistoryFlush.request().then(() => Promise.all([chatHistoryStore.idle(), videoStudioProjectStore.idle()])), codexRemote.farewell(), sensitiveClipboard.flush(), flushCanvasRuns(), orcaWorkbenchHost.suspendForQuit()])
        } finally {
          await refreshing
        }
      },
      flushWindowState: () => windowPreferenceFlushers.get(mainWindow.webContents)?.() ?? Promise.resolve(),
      show: showMainWindow,
      hide: () => mainWindow.hide(),
      quit: () => {
        // app.quit preserves updater and shutdown hooks. A stalled window or
        // hook still cannot trap an explicitly requested force quit.
        const forceExitTimer = setTimeout(() => app.exit(0), 2_000)
        forceExitTimer.unref()
        try { void orcaWorkbenchHost.dispose().catch((cause) => runtimeLog.exception('workbench', 'workbench.shutdown.failed', cause)) } catch (cause) { runtimeLog.exception('workbench', 'workbench.shutdown.failed', cause) }
        try { void codexhostHost.dispose().catch((cause) => runtimeLog.exception('codexhost', 'codexhost.shutdown.failed', cause)) } catch (cause) { runtimeLog.exception('codexhost', 'codexhost.shutdown.failed', cause) }
        try { canvasController.dispose() } catch (cause) { runtimeLog.exception('canvas', 'shutdown.failed', cause) }
        try { paymentWindow.destroy() } catch (cause) { runtimeLog.exception('payment', 'shutdown.failed', cause) }
        try { invoicePortalWindow.destroy() } catch (cause) { runtimeLog.exception('invoice', 'shutdown.failed', cause) }
        for (const window of BrowserWindow.getAllWindows()) {
          if (!window.isDestroyed()) window.webContents.on('will-prevent-unload', (event) => event.preventDefault())
        }
        // 双击画布项目文件拉起来的那次，参数里带着文件；重启时不带，不然又导入一遍。
        if (relaunchRequested) app.relaunch({ args: withoutCanvasProjectFileArguments(process.argv.slice(1), process.platform) })
        app.quit()
      },
      onError: (cause) => {
        runtimeLog.exception('window', 'close.failed', cause)
      },
    })
    lifecycle.attach(mainWindow, app)
    if (menuBarRecovery) {
      mainWindow.on('show', menuBarRecovery.reset)
      app.on('did-become-active', menuBarRecovery.activated)
      app.on('did-resign-active', menuBarRecovery.deactivated)
      quitCleanup.add('menu-bar-recovery', () => {
        menuBarRecovery.reset()
        mainWindow.off('show', menuBarRecovery.reset)
        app.off('did-become-active', menuBarRecovery.activated)
        app.off('did-resign-active', menuBarRecovery.deactivated)
      })
    }
    // 缩到托盘满 10 分钟、手上没事就关掉界面进程省内存，叫出来时重新加载（renderer-release.ts）。
    // 关着的那段时间，托盘余额、余额提醒、新公告由主进程照原来的节奏看着（released-renderer-watch.ts）。
    const releasedWatch = createReleasedRendererWatch({
      signedIn: () => accountService.getSessionState().authenticated,
      readBalance: async () => { observeAccountBalance(await accountService.getBalance()) },
      readNotice: async () => await accountService.getNotice?.('cached') ?? null,
      lastSeenNotice: () => lastRendererNotice,
      wake: (reason) => {
        runtimeLog.log('info', 'window', 'renderer.wake', reason === 'notice' ? '有新公告，界面在后台重新加载，看要不要提醒' : '充值活动还没结束，界面在后台重新加载，看今天要不要提醒')
        mainRendererRelease?.restore('wake')
      },
      onError: (cause) => runtimeLog.exception('window', 'renderer.watch.failed', cause),
    })
    const rendererRelease = createRendererRelease({
      // 最小化的还在任务栏上，随时会被点开，不算。
      hiddenInTray: () => !mainWindow.isDestroyed() && !mainWindow.isVisible() && !mainWindow.isMinimized() && !mainWindow.isFocused(),
      mainBlocker: () => {
        if (lifecycle.isQuitting) return 'quitting'
        const queue = systemService.inspectInstallationQueue()
        if (queue.activeKeys.length > 0 || queue.pendingKeys.length > 0) return 'installing'
        if (paymentWindow.isOpen()) return 'payment'
        if ((uiServices?.activeWork().length ?? 0) > 0) return 'working'
        if (remoteFeatures.isOff('tray-release')) return 'feature-off'
        return null
      },
      release: () => releaseRendererProcess(mainWindow.webContents),
      // 加载结果交回去：没成的话控制器记一笔（renderer.restore.failed），下次叫出窗口再加载一次（U05）。
      reload: () => mainWindow.loadURL(resolveMainWindowUrl(systemService.readStoredConfig().theme, undefined, uiShell)),
      onReleased: () => {
        if (uiShell.activeUi === 'classic') releasedWatch.start()
        uiServices?.onRendererReleased()
      },
      onRestoring: () => { releasedWatch.stop() },
      log: (event, detail) => { runtimeLog.log(event === 'restore.failed' ? 'warn' : 'info', 'window', `renderer.${event}`, rendererReleaseLogMessages[event], detail) },
      onError: (cause) => runtimeLog.exception('window', 'renderer.release.failed', cause),
    })
    mainRendererRelease = rendererRelease
    rendererReleases.set(mainWindow.webContents, rendererRelease)
    const deliverWhenRendererReady = (key: string, send: () => void) => { rendererRelease.deliver(key, send) }
    attachRendererDelivery(
      deliverWhenRendererReady,
      uiShell.activeUi === '1.0' ? (page) => uiServices?.requestPage(page, 'notification') : undefined,
      uiShell.activeUi === '1.0' ? () => uiServices?.notificationAccountMismatch() : undefined,
    )
    mainWindow.on('hide', () => { rendererRelease.noteHidden() })
    // 托盘、第二个实例、系统通知、Dock 把窗口叫出来，最后都会走到其中一个。
    mainWindow.on('show', () => { rendererRelease.noteShown() })
    mainWindow.on('focus', () => { rendererRelease.noteShown() })
    mainWindow.on('restore', () => { rendererRelease.noteShown() })
    // 开机自启一直缩在托盘里的，从没显示过也就没有 hide：界面加载好就开始计时。
    mainWindow.once('ready-to-show', () => {
      if (!mainWindow.isDestroyed() && !mainWindow.isVisible()) rendererRelease.noteHidden()
    })
    mainWindow.once('closed', () => {
      releasedWatch.stop()
      rendererRelease.dispose()
      detachRendererDelivery(deliverWhenRendererReady)
    })
    quitCleanup.add('renderer-release', () => {
      detachAppearanceListener()
      releasedWatch.stop()
      rendererRelease.dispose()
      detachRendererDelivery(deliverWhenRendererReady)
    })
    // Mac 关机 / 重启 / 注销时系统挨个让程序退出，拖着不退会被说成取消了关机：听到这一声，
    // 接下来的退出和 Windows 关机一样不问、不装（下好的更新下次打开再装），开着的确认框和
    // 正在等的安装器都不等了。Electron 只在系统发出关机通知时发它，⌘Q 不发。
    if (process.platform === 'darwin') {
      const onPowerOff = () => {
        runtimeLog.log('info', 'window', 'shutdown.power-off', '系统要关机、重启或注销')
        lifecycle.noteSystemPowerOff()
        // 刚退出、自动装已经记下「试过了」，安装器还没装完（装完它会自己结束进程）：关机会把
        // 它一起结束。撤回这条记录，下次打开照常自动装；没来得及写成，就和以前一样提示上次没装上。
        void undoInterruptedQuitInstall()
      }
      powerMonitor.on('shutdown', onPowerOff)
      quitCleanup.add('power-off-watch', () => { powerMonitor.off('shutdown', onPowerOff) })
    }
    requestRelaunch = async (options) => {
      relaunchRequested = true
      runtimeLog.log('info', 'window', 'relaunch.requested', '用户要求重开软件')
      const result = await lifecycle.requestQuit()
      if (result !== 'quit-requested') relaunchRequested = false
      // 试用界面用 false 表示客户取消。系统重开失败时要还原偏好并让登录页提示重试。
      if (result === 'failed' && options?.throwOnFailure) throw new Error('星芒未能重新打开，请重试')
      return result === 'quit-requested' && relaunchRequested
    }
    // 菜单栏右侧的图标可能看不到。等重开流程接好，应用名菜单里也给同一个切换入口。
    if (process.platform === 'darwin' && uiShell.trayUiSwitch) {
      installMacMenu({
        label: uiShell.trayUiSwitch.label,
        onSwitch: () => {
          void uiServices?.switchTrialUi().catch((error) => runtimeLog.exception('window', 'ui.menu-switch.failed', error))
        },
      })
    }
    // 运行中没人接住的异常：不让 Electron 弹那个英文框、带着坏状态接着跑，而是记一笔、
    // 收拾好加速和聊天记录后退出，10 分钟内头一次就自动重开（见 unexpected-exit.ts）。
    // 注册了自己的 uncaughtException 监听，Electron 自带的那个弹框就不再出现。
    // 模拟开关只在开发态认：它走的是真的未捕获异常那条路，打包版认了会混进崩溃上报的统计（D101）。
    const simulateUnexpectedExit = !app.isPackaged && process.env.XINGMANG_SIMULATE_MAIN_CRASH === '1'
    let unexpectedExitStarted = false
    let appWillQuit = false
    quitCleanup.add('unexpected-exit-flag', () => { appWillQuit = true })
    const onUnexpectedException = (error: Error) => {
      // 用户自己在退出的路上出的错不重开；同一次退出里再出错也只处理第一次。
      if (unexpectedExitStarted || appWillQuit) return
      unexpectedExitStarted = true
      const windowVisible = !mainWindow.isDestroyed() && mainWindow.isVisible()
      let relaunch = false
      try {
        relaunch = recordUnexpectedExit(unexpectedExitRecordPath(managerDataDirectory), {
          now: Date.now(),
          error: describeUnexpectedExitError(error, os.homedir()),
          // 开发态和自动化冒烟里不重开：测试框架看得到退出就够了，再拉起一个进程只会留下没人管的窗口。
          // 设了模拟开关的开发态照样重开，方便不打包也能演一遍。
          allowRelaunch: app.isPackaged || simulateUnexpectedExit,
        }).relaunch
      } catch (cause) {
        runtimeLog.exception('main', 'app.unexpected-exit.record-failed', cause)
      }
      runtimeLog.log('error', 'main', relaunch ? 'app.unexpected-exit.relaunched' : 'app.unexpected-exit.suppressed',
        relaunch ? '主进程意外出错，退出后自动重开' : '主进程意外出错，这次不自动重开（10 分钟内已重开过，或不是打包版）', { windowVisible })
      // 开着加速时系统代理指着本机端口，不断开就退，整台电脑上不了网；错误报告也等它发完。
      // 限时 3 秒：坏掉的状态可能让这些永远等不完。
      // 每一步都包进 then：坏掉的状态下哪一步同步抛错，也不能拦住后面的退出。
      const settle = Promise.allSettled([
        Promise.resolve().then(() => stopChatForQuit('crash')),
        Promise.resolve().then(() => crashReporter.flush()),
        // 致命报告可先发完。普通明细若确定没发出，退出前还要把它记回可补发状态。
        Promise.resolve().then(() => usageStats.idle()),
        Promise.resolve().then(() => acceleration?.stopAll()),
        Promise.resolve().then(() => chatHistoryStore.idle()),
        Promise.resolve().then(() => videoStudioProjectStore.idle()),
        // 视频剪辑的分镜（含刚交出去那一单的请求号）在网页存储里，正常退出才会补写；这里退得急，先让它落盘（KR-4）。
        Promise.resolve().then(() => { if (!mainWindow.isDestroyed()) mainWindow.webContents.session.flushStorageData() }),
      ]).then(() => runtimeLog.idle())
      void Promise.race([settle, new Promise((resolve) => { setTimeout(resolve, 3_000).unref() })]).finally(() => {
        try {
          if (relaunch) app.relaunch({ args: buildUnexpectedExitRelaunchArgs(withoutCanvasProjectFileArguments(process.argv.slice(1), process.platform), windowVisible) })
        } finally {
          app.exit(1)
        }
      })
    }
    process.on('uncaughtException', onUnexpectedException)
    quitCleanup.add('unexpected-exit-handler', () => { process.off('uncaughtException', onUnexpectedException) })
    // 演「意外退出」用（开发态，打包版不认）：设了它启动 30 秒后主进程抛一次没人接的异常。
    // 重开出来的进程带着同一个环境变量，会再退一次，正好演「10 分钟内第二次不再重开」。
    if (simulateUnexpectedExit) {
      runtimeLog.log('warn', 'main', 'app.unexpected-exit.simulate', '已设置模拟意外退出，30 秒后触发')
      setTimeout(() => { throw new Error('模拟的主进程意外退出（XINGMANG_SIMULATE_MAIN_CRASH）') }, 30_000).unref()
    }
    // Mac 上「卸载星芒」：退出前的清理和「重启并安装」同一条（断开加速、还原系统代理、
    // 聊天记录写完盘），在挪程序之前跑；跑完才清登录记录，否则会被写回来。
    requestMacUninstall = (request, backupCliConfigs) => {
      const report = (line: string) => runtimeLog.log('warn', 'maintenance', 'app.uninstall.step-failed', line)
      return runMacUninstall({
        platform: process.platform,
        packaged: app.isPackaged,
        appPath: app.getAppPath(),
        executablePath: process.execPath,
        installationBusy: () => {
          const queue = systemService.inspectInstallationQueue()
          return queue.activeKeys.length > 0 || queue.pendingKeys.length > 0
        },
        backupCliConfigs,
        removeCliHooks: () => removeCliHooksRememberingRestore(managerDataDirectory, rootedOptions.system.providerRoots, report),
        removeLoginItem: () => removeMacLoginItem(app),
        removeManagedTools: () => removeMacManagedTools(undefined, report),
        trashItem: (target) => shell.trashItem(target),
        prepareQuit: async () => { await lifecycle.prepareUpdateQuit() },
        abortQuit: () => {
          lifecycle.abortUpdateQuit()
          const currentLease = resolveOrcaAccountLeaseFromSession(
            accounts.getSiteId(),
            accounts.client.getSessionState(),
            accounts.client.getSessionRevision!(),
          )
          void orcaWorkbenchHost.resumeAfterAbortedQuit(currentLease).catch((error) => runtimeLog.exception('workbench', 'workbench.resume-after-abort.failed', error))
          codexhostHost.resumeAfterAbortedQuit()
          // 退出前已经跟手机说过「星芒关了」，没退成要补一句（打磨 B8）。
          void codexRemote.quitAborted().catch(() => undefined)
        },
        removeUpdaterCache: () => clearUpdaterCache(resolveUpdaterCacheDirectory(), report),
        clearLoginRecords: async () => {
          // 先停止遥控，防止退出前写回凭据。旧版聊天存在本地存储里，卸载时保留。
          codexRemote.dispose()
          return clearLoginAndRemoteRecords(managerDataDirectory, report)
        },
        quit: () => {
          relaunchRequested = false
          const forceExitTimer = setTimeout(() => app.exit(0), 2_000)
          forceExitTimer.unref()
          try { void orcaWorkbenchHost.dispose().catch((cause) => runtimeLog.exception('workbench', 'workbench.shutdown.failed', cause)) } catch (cause) { runtimeLog.exception('workbench', 'workbench.shutdown.failed', cause) }
          try { void codexhostHost.dispose().catch((cause) => runtimeLog.exception('codexhost', 'codexhost.shutdown.failed', cause)) } catch (cause) { runtimeLog.exception('codexhost', 'codexhost.shutdown.failed', cause) }
          try { canvasController.dispose() } catch (cause) { runtimeLog.exception('canvas', 'shutdown.failed', cause) }
          try { paymentWindow.destroy() } catch (cause) { runtimeLog.exception('payment', 'shutdown.failed', cause) }
          try { invoicePortalWindow.destroy() } catch (cause) { runtimeLog.exception('invoice', 'shutdown.failed', cause) }
          for (const window of BrowserWindow.getAllWindows()) {
            if (!window.isDestroyed()) window.webContents.on('will-prevent-unload', (event) => event.preventDefault())
          }
          // 先让这次调用的结果回到界面，再退。
          setTimeout(() => app.quit(), 0)
        },
        report,
      }, request)
    }
    // 更新页「重启并安装」和 Mac 下载完自动安装都会让安装器发起退出：先把退出前
    // 的清理跑完（断开加速、还原系统代理，安装器会结束安装目录下的所有进程），
    // 再放行，别被当成用户关窗又问一遍「顺手装上吗」。
    // 出错后马上重试，沿用还没收完的那一次。旧清理不能在新安装失败、窗口恢复后再次放行退出。
    let preparingUpdateQuit: Promise<void> | undefined
    updateQuitHandoff = {
      prepare: () => {
        if (preparingUpdateQuit) return preparingUpdateQuit
        const preparation = lifecycle.prepareUpdateQuit()
        if (!preparation) return undefined
        runtimeLog.log('info', 'updater', 'install.quit-prepare', '安装更新前先完成退出清理')
        preparingUpdateQuit = preparation.then(() => {
          // 与 quit() 一样：画布窗口会拦自己的关闭，不先放掉它，安装器发起的
          // 退出（Mac 上是先关所有窗口）会被它挡住。只关窗口、不拆画布：安装器
          // 没起来时星芒照常开着，画布还要能再打开（下面 abort 里放回来）。
          try { canvasController.suspendForQuit() } catch (cause) { runtimeLog.exception('canvas', 'shutdown.failed', cause) }
          try { paymentWindow.destroy() } catch (cause) { runtimeLog.exception('payment', 'shutdown.failed', cause) }
          try { invoicePortalWindow.destroy() } catch (cause) { runtimeLog.exception('invoice', 'shutdown.failed', cause) }
          for (const window of BrowserWindow.getAllWindows()) {
            if (!window.isDestroyed()) window.webContents.on('will-prevent-unload', (event) => event.preventDefault())
          }
        }).finally(() => { preparingUpdateQuit = undefined })
        return preparingUpdateQuit
      },
      abort: () => {
        if (preparingUpdateQuit) return
        // 关窗时选了「安装更新并退出」的，退出是客户自己选的：安装器没起来也照样退完，退出前跟手机说的「星芒关了」
        // 是对的，这里不放回什么，也不补「未退出」。只有更新页「重启并安装」这类由安装发起的退出才真撤回。
        if (!lifecycle.abortUpdateQuit()) return
        canvasController.resumeAfterAbortedQuit()
        const currentLease = resolveOrcaAccountLeaseFromSession(
          accounts.getSiteId(),
          accounts.client.getSessionState(),
          accounts.client.getSessionRevision!(),
        )
        void orcaWorkbenchHost.resumeAfterAbortedQuit(currentLease).catch((error) => runtimeLog.exception('workbench', 'workbench.resume-after-abort.failed', error))
        codexhostHost.resumeAfterAbortedQuit()
        // 安装器没启动起来（Windows 提权框点了「否」、包不在了）：星芒还开着，退出前跟手机说的「星芒关了」要补一句（打磨 B8）。
        void codexRemote.quitAborted().catch(() => undefined)
      },
    }
    const trayAssets = path.join(app.getAppPath(), 'assets', 'brand', 'v3')
    applicationTray = !trayHostAvailable ? null : createApplicationTray({
      iconPath: path.join(trayAssets, 'tray-16.png'), icon2xPath: path.join(trayAssets, 'tray-32.png'),
      windowsIcons: {
        standard: path.join(trayAssets, 'tray.ico'),
        darkTaskbar: path.join(trayAssets, 'tray-dark.ico'),
        readDarkTaskbar: createWindowsTaskbarThemeReader(),
      },
      templateIconPath: path.join(trayAssets, 'trayTemplate-16.png'), templateIcon2xPath: path.join(trayAssets, 'trayTemplate-32.png'),
      getSnapshot: () => {
        const state = accountService.getSessionState()
        return {
          accountLabel: state.account?.username ?? null,
          balanceUsd: latestTrayBalance && latestTrayBalance.quotaPerUnit > 0 ? latestTrayBalance.quota / latestTrayBalance.quotaPerUnit : null,
          // 读到太久还没再读到时，余额后面写多久以前；登录了一个都没读到写「暂未读到」（F8-3）。
          balanceReadAt: latestTrayBalanceAt,
          signedIn: state.authenticated && Boolean(state.account),
          subscriptionLabel: traySubscriptionLabel(latestTraySubscription, latestTrayBalance?.quotaPerUnit ?? 0, Date.now()),
          installedTools: [
            ...(latestTraySystem?.desktopApps.codex.installed ? [{ id: 'codexDesktop', label: 'Codex 桌面端' }] : []),
            ...activeProviderIds.filter((id) => latestTraySystem?.clis[id].installed).map((id) => ({ id, label: id === 'claude' ? 'Claude Code' : id === 'codex' ? 'Codex CLI' : 'Grok CLI' })),
          ],
          update: resolveTrayUpdateEntry(updaterService.getState()),
          acceleration: trayAcceleration?.entry() ?? null,
          keepAwakeLabel: trayKeepAwakeLabel({
            tools: cliKeepAwake.tools().map((tool) => isProviderId(tool) ? cliCatalog[tool].name : tool),
            remoteControl: codexRemoteKeepAwake.holding() || sharedRemoteSystemLock.holder() === 'current',
            installing: installKeepAwake.reasons().includes('install'),
            downloadingUpdate: installKeepAwake.reasons().includes('update-download'),
          }),
          ...resolveRemoteTrayState(remoteMode, codexRemote.hasEnabledChannel() || sharedRemoteSystemLock.holder() === 'current', trayRemoteControlReady),
        }
      },
      onOpen: showMainWindow,
      onNavigate: (target) => deliverToMainWindow('onNavigate', target),
      onLaunchTool: (id) => {
        showMainWindow()
        // 托盘菜单里的编号都是自己按名单拼的，这里只是让类型对上。
        if (id === 'codexDesktop' || isProviderId(id)) deliverToMainWindow('onLaunchTool', id)
      },
      onAccelerationToggle: () => trayAcceleration?.toggle(),
      onRemoteControlOff: async () => {
        runtimeLog.log('info', 'codex-remote', 'remote.tray-off', '托盘里点了关掉手机遥控')
        await Promise.all([codexRemote.disableAllChannels(), sharedRemoteSystemLock.turnOff()])
      },
      // 打不开时窗口多半缩在托盘里、没人看设置页：弹一条系统通知说原因；通知被关掉时 Windows 退到托盘气泡。
      onRemoteControlOn: async () => {
        runtimeLog.log('info', 'codex-remote', 'remote.tray-on', '托盘里点了打开手机遥控')
        const { failure } = await codexRemote.enableReadyChannels()
        if (!failure) return
        if (desktopNotifications.announce({ title: trayRemoteControlOpenFailedTitle, body: failure }) !== 'requested') {
          applicationTray?.showBalloon(trayRemoteControlOpenFailedTitle, failure)
        }
      },
      // 与更新页「确认重启安装」、IPC update:install 同一条路：先问有没有工具在装，退出交接与安装闸都在 install() 里。
      onInstallUpdate: installSelectedUpdate,
      // 主窗口缩到托盘之后渲染层那边的加速轮询是停的，菜单弹出来这一刻是唯一
      // 能把剩余时长读新的时机；读一次，不起定时器。
      onMenuOpen: () => { trayAcceleration?.refresh() },
      ...(uiShell.activeUi === '1.0' ? { offeredPages: ['topup', 'settings', 'updates'] as const, accountPages: ['topup'] as const, offersToolLaunch: false } : {}),
      ...(uiShell.trayUiSwitch
        ? {
            uiSwitchLabel: uiShell.trayUiSwitch.label,
            onSwitchUi: async () => { await uiServices?.switchTrialUi() },
          }
        : {}),
      onQuit: () => lifecycle.requestQuit(),
      onError: (cause) => runtimeLog.exception('window', 'tray.failed', cause),
    })
    quitCleanup.add('window-lifecycle-and-tray', () => { lifecycle.dispose(); applicationTray?.dispose() })
    if (process.platform === 'win32') {
      // 客户换了任务栏深浅，托盘图标跟着换（D94）。换深浅时 Windows 给所有顶层窗口广播这条消息，
      // 窗口缩到托盘时也收得到；nativeTheme 的 'updated' 靠不住（windows-taskbar-theme.ts）。
      // 一次换深浅会连着来好几条，等它停下来再读，也不在窗口消息里起进程。
      let trayIconRefresh: NodeJS.Timeout | null = null
      mainWindow.hookWindowMessage(WINDOWS_SETTING_CHANGE_MESSAGE, () => {
        if (trayIconRefresh) clearTimeout(trayIconRefresh)
        trayIconRefresh = setTimeout(() => {
          trayIconRefresh = null
          applicationTray?.refreshWindowsIcon()
        }, 300)
      })
    }
    // The canvas window is a secondary, opt-in surface -- it must not
    // outlive the main window (which would otherwise leave the app running
    // in the background with no way back to the dashboard on Windows/Linux,
    // since window-all-closed only quits when every window is gone).
    mainWindow.on('closed', () => {
      paymentWindow.destroy()
      invoicePortalWindow.destroy()
      canvasController.dispose()
    })
    // 客户回到星芒窗口：等着外部客户端退出再换线路的，看一眼退了没有（xm 三线路 C11）。
    mainWindow.on('focus', () => systemService.recheckPendingExternalRoutes?.())
    if (focusWhenWindowIsReady) {
      mainWindow.once('ready-to-show', () => {
        focusWhenWindowIsReady = false
        focusExistingWindow()
      })
    }
    if (updaterService.getState().phase !== 'disabled') {
      const checkForUpdates = () => {
        // 已经下好一版时定时检查只看有没有比它新的（updater.ts 的 refreshDownloaded），一样新就原样留着，
        // 安装失败的横幅和「重启并安装」入口都不动。跳框正问着装不装手里这一版时先不查：查到新的会把它换掉，
        // 客户再点「现在安装」就什么也不装了。
        if (updaterService.getState().phase === 'downloaded' && updateInstallPrompter.prompting()) return
        void updaterService.scheduledCheck().catch((error) => {
          runtimeLog.exception('updater', 'scheduled.check.failed', error)
        })
      }
      periodicUpdateTimer = setInterval(checkForUpdates, updateCheckIntervalMs)
      periodicUpdateTimer.unref()
    }
    app.on('activate', () => {
      showMainWindow()
    })
  }).catch((error) => {
    console.error('Application startup failed:', error)
    // console output is unreachable in a packaged build and devtools are
    // disabled there, so this file is the only evidence a support case gets.
    const logPath = recordFatalStartupFailure('whenReady', error)
    void presentStartupFailure(error, logPath).finally(() => app.quit())
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
