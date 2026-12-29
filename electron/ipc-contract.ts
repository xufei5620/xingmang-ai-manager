// @renderer-importable: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).

import type { AppSettings, AppSettingsUpdate, AppTheme as StoredAppTheme } from './app-settings'
import type { AiAnswerCutOff, AiChatStreamErrorCode as MainAiChatStreamErrorCode } from './ai-chat-service'
import type { MiniMaxVideoAspectRatio, MiniMaxVideoMode, MiniMaxVideoResolution } from './ai-chat-protocol'
import type { VideoStudioPlan, VideoStudioPlanRequest } from './video-studio-plan'
export type { VideoStudioPlan, VideoStudioPlanAspect, VideoStudioPlanShot } from './video-studio-plan'
import type { ExternalDeepLink } from './external-deep-links'
import type {
  OrcaWorkbenchHostPhase,
  WorkbenchHelperState,
  WorkbenchPingResult,
  WorkbenchStateSnapshot,
} from './orca-workbench-host'
export type {
  OrcaWorkbenchHostPhase,
  WorkbenchHelperState,
  WorkbenchPingResult,
  WorkbenchStateSnapshot,
} from './orca-workbench-host'
import type { SavedAccountSummary } from './saved-accounts'
import type { WeixinLoginPollInput, WeixinLoginSnapshot } from './codex-remote-weixin-login-state'
import type { ClosedProxyHint, StaleProxyClearResult } from './stale-proxy-environment'
import type { DiagnosticFixKind, DiagnosticFixResult } from './diagnostic-fixes'
import type { DeepSeekKeyCheckResult } from './deepseek-platform'
export type { ClosedProxyHint, StaleProxyClearResult } from './stale-proxy-environment'
export type { DiagnosticFixKind, DiagnosticFixResult } from './diagnostic-fixes'
import type {
  ConfigBackupPreview as StoredConfigBackupPreview,
  ConfigBackupReason,
  ConfigBackupSummary as StoredConfigBackupSummary,
  ConfigRestoreResult,
} from './backups'
import type { ActiveProviderId, ProviderId as CatalogProviderId } from './catalog'
import type { StorageCleanResult, StorageCleanTarget, StorageUsagePart, StorageUsagePartReport } from './storage-usage'
export type { StorageCleanResult, StorageCleanTarget, StorageUsagePart, StorageUsagePartReport } from './storage-usage'
import type { CodexRemoteConversationList, CodexRemoteSnapshot, RemoteChannelId, RemoteIdleCloseHours, RemotePermission } from './codex-remote-channel'
export type {
  CodexRemoteBoundPeerSnapshot,
  CodexRemoteChannelSnapshot,
  CodexRemoteLastRequestSnapshot,
  CodexRemotePairingSnapshot,
  CodexRemoteConversationItem,
  CodexRemoteConversationList,
  CodexRemoteSnapshot,
  CodexRemoteTaskState,
  RemoteChannelId,
  RemoteChannelState,
  RemoteChannelStatus,
  RemoteIdleCloseHours,
  RemotePermission,
} from './codex-remote-channel'
import type { CliLaunchMode as MainCliLaunchMode } from './tool-installation'
import type {
  ExternalToolId,
} from './external-tool-config'
export type { ExternalToolConfigOptions, ExternalToolConfigSaveResult, ExternalToolId } from './external-tool-config'
import type { DesktopAppUpdateRequest, ExternalClientConfigRequest, ExternalClientConfigResult, ExternalClientScanOptions, ExternalClientSourceSwitchResult, ExternalClientStatus, ExternalClientInstallProgress, ExternalClientLaunchProgress, ExternalClientLaunchResult } from './external-client-contract'
import type { ExternalClientCheckResult } from './external-client-connection'
import type { AntigravityDesktopLaunchResult, AntigravityInstallResult, AntigravityProgress, AntigravitySourceSwitchResult, AntigravityStatus, AntigravityTarget } from './antigravity-service'
export type { AntigravityDesktopLaunchResult, AntigravityInstallResult, AntigravityProgress, AntigravitySourceSwitchResult, AntigravityStatus, AntigravityTarget } from './antigravity-service'
export type { ExternalClientCheckResult } from './external-client-connection'
export type { ActiveExternalToolId, DesktopAppUpdateRequest, ExternalClientConfigRequest, ExternalClientConfigResult, ExternalClientCredential, ExternalClientScanOptions, ExternalClientSourceSwitchResult, ExternalClientStatus, ExternalClientRuntimeStatus, ExternalClientConnectionStatus, ExternalClientInstallProgress, ExternalClientLaunchProgress, ExternalClientLaunchResult } from './external-client-contract'
import type {
  ManagedCliConfigurationOutcome,
  ManagedCliKeySyncSummary,
} from './account-cli-provisioner'
import type {
  AddMarketplaceInput,
  AddMcpInput,
  ImportSkillInput,
  MarketplaceDto,
  McpServerDto,
  PluginCatalogDto,
  PluginDto,
  RepositoryContext as CodexRepositoryContext,
  SkillDto,
} from './codex-extensions'
import type { StandingInstructionsSaveResult } from './standing-instructions'
import type { SkillArchiveExtraction } from './skill-archive'
import type {
  ProviderExtensionMutation,
  ProviderExtensionsSnapshot,
  ProviderMcpHealthReport,
} from './provider-extensions'
import type {
  CodexSessionMutationResult,
  CodexSessionSummary,
  SessionArchiveFilter as CodexSessionArchiveFilter,
} from './codex-sessions'
import type {
  ProviderSessionDeleteResult,
  ProviderSessionDetail,
  ProviderSessionExportResult,
  ProviderSessionListQuery,
  ProviderSessionPage,
  ProviderSessionProvider,
  ProviderSessionSummary,
} from './provider-sessions'
import type {
  CodexWorkspacePermissionStatus as MainCodexWorkspacePermissionStatus,
  CodexWorkspacePermissionWriteResult as MainCodexWorkspacePermissionWriteResult,
  NativeConfigSummary,
  NativeConfigSaveMode,
  NativeConfigSaveResult,
} from './config-files'
import type {
  CodexDesktopLocale as MainCodexDesktopLocale,
  CodexDesktopLocaleResult as MainCodexDesktopLocaleResult,
  CodexDesktopLocaleStatus as MainCodexDesktopLocaleStatus,
} from './codex-desktop-locale'
import type {
  DiagnosticFolderTarget as MainDiagnosticFolderTarget,
  DiagnosticState as MainDiagnosticState,
  DiagnosticsReport as MainDiagnosticsReport,
  DiagnosticsRunOptions as MainDiagnosticsRunOptions,
} from './diagnostics'
import type { CliVersionAdvice as MainCliVersionAdvice } from './cli-verified-versions'
import type { AccountSourceSwitchResult, AccountSourceTarget } from './account-source-switch'
export type { AccountSourceSwitchResult, AccountSourceTarget } from './account-source-switch'
import type { RunningToolsReport } from './running-tools'
import type { NetworkSettingsKind, ProxyBypassOutcome } from './proxy-bypass'
export type { NetworkSettingsKind, ProxyBypassOutcome } from './proxy-bypass'
export type { RunningToolsReport } from './running-tools'
import type { ToolModelCheck } from './tool-model-check'
export type { ToolModelCheck } from './tool-model-check'
import type { CliModelHints } from './cli-model-defaults'
export type { CliModelHints } from './cli-model-defaults'
import type { ToolTemplateFillResult } from './tool-config-ownership'
export type { ToolTemplateFillResult } from './tool-config-ownership'
import type { FeedbackMessageType } from './feedback-message'
export type { FeedbackMessageType } from './feedback-message'
import type {
  ConnectionCheckLayer as MainConnectionCheckLayer,
  ConnectionCheckResult as MainConnectionCheckResult,
  ConnectionProbeReport as MainConnectionProbeReport,
} from './connection-check'
import type {
  AppConfigSummary as MainAppConfigSummary,
  CliLaunchResult as MainCliLaunchResult,
  CliLeftoverCleanupResult as MainCliLeftoverCleanupResult,
  CliStatus as MainCliStatus,
  CliUninstallOptions as MainCliUninstallOptions,
  CodexDesktopLaunchMode as MainCodexDesktopLaunchMode,
  CodexDesktopLaunchResult as MainCodexDesktopLaunchResult,
  CodexReadinessStatus as MainCodexReadinessStatus,
  CodexSetupStatus as MainCodexSetupStatus,
  CodexDeepSeekSavePayload,
  ConfigSavePayload,
  DesktopAppStatus as MainDesktopAppStatus,
  OfficialChatGptAccount as MainOfficialChatGptAccount,
  OfficialChatGptWindow as MainOfficialChatGptWindow,
  SystemSnapshot as MainSystemSnapshot,
  SystemScanOptions as MainSystemScanOptions,
  ToolStatus as MainToolStatus,
  ToolUninstallResult as MainToolUninstallResult,
} from './system-service'
import type {
  InstalledRelease as MainInstalledRelease,
  UpdateDiskShortfall as MainUpdateDiskShortfall,
  UpdateDownloadOptions as MainUpdateDownloadOptions,
  UpdateFailedStep as MainUpdateFailedStep,
  UpdatePhase as MainUpdatePhase,
  UpdateSnapshot as MainUpdateSnapshot,
} from './updater'
import type {
  NodeRuntimeInstallProgress as MainNodeRuntimeInstallProgress,
  NodeRuntimeInstallResult as MainNodeRuntimeInstallResult,
} from './node-runtime'
import type {
  PythonRuntimeInstallProgress as MainPythonRuntimeInstallProgress,
  PythonRuntimeInstallResult as MainPythonRuntimeInstallResult,
} from './python-runtime'
import type {
  GitRuntimeInstallProgress as MainGitRuntimeInstallProgress,
  GitRuntimeInstallResult as MainGitRuntimeInstallResult,
} from './git-runtime-install'
import type {
  RuntimeLogEntry as MainRuntimeLogEntry,
  RuntimeLogSnapshot as MainRuntimeLogSnapshot,
} from './runtime-log'
import type { PlatformCapabilities as MainPlatformCapabilities } from './platform-capabilities'
import type {
  NewApiAccountKey,
  NewApiAccountKeyCreateInput,
  NewApiAccountKeysPage,
  NewApiAccountKeysQuery,
  NewApiAccountKeyUpdateInput,
  NewApiAccountProfile,
  NewApiAccountProfileDetail,
  NewApiAccountStatus,
  NewApiAccountUsagePage,
  NewApiAccountUsageQuery,
  NewApiAccountUsageRecord,
  NewApiAccountDashboardData,
  NewApiAccountDashboardQuery,
  NewApiAccountDashboardRecord,
  NewApiAccountTaskPage,
  NewApiAccountTaskQuery,
  NewApiAccountTaskRecord,
  NewApiAffiliateTransferInput,
  NewApiBalance,
  NewApiChangePasswordInput,
  NewApiChangePasswordResult,
  NewApiLegalDocument,
  NewApiLegalDocumentKind,
  NewApiLoginInput,
  NewApiLoginResult,
  NewApiLoginSession,
  NewApiDisplayNameUpdateInput,
  NewApiProfileUpdateResult,
  NewApiRedemptionResult,
  NewApiRegisterInput,
  NewApiResetPasswordInput,
  NewApiResetPasswordResult,
  NewApiRevokeLoginSessionResult,
  NewApiRevokeOtherLoginSessionsResult,
  NewApiSessionState,
  NewApiSubscriptionPlan,
  NewApiBillingPreference,
  NewApiSubscriptionPaymentInput,
  NewApiSubscriptionPurchaseResult,
  NewApiSubscriptionSelf,
  NewApiTopupAmountInput,
  NewApiTopupAmountQuote,
  NewApiTopupInfo,
  NewApiTopupOrdersPage,
  NewApiTopupOrdersQuery,
  NewApiTopupPaymentInput,
  NewApiUsableGroup,
} from './new-api-client'

export { managedCliKeyProfiles, providerIds } from './catalog'
// Zero-Node-dependency value export, same precedent as providerIds above
// (I6) -- relay-sites.ts only imports from catalog.ts, itself zero-dep.
export {
  defaultRelaySiteId,
  privacyPolicyUrl,
  relaySites,
  relaySiteEndpointChoices,
  relaySiteEndpointIdForBaseUrl,
  relayProviderBaseUrls,
  relayProviderBaseUrlMatches,
  resolveRelaySite,
  resolveSupportServiceUrl,
  supportServiceUrl,
  userAgreementUrl,
} from './relay-sites'
export type { RelayEndpoint, RelayEndpointId, RelayRouteLine, RelayRouteLines, RelayRoutePreference, RelayRoutePreferences } from './relay-sites'

export type ProviderId = CatalogProviderId
/** 旧界面只报告明确的手填选择。缺席、空列表均不代表账号授权。 */
export interface LegacyManualSourceMarker {
  siteId: string
  provider: ActiveProviderId
}
export type { RelaySite } from './relay-sites'
export type ConfigSaveMode = NativeConfigSaveMode
export type CodexDesktopLaunchMode = MainCodexDesktopLaunchMode
export type CliLaunchMode = MainCliLaunchMode
export type AppWindowMode = 'onboarding' | 'dashboard'
export type AppTheme = StoredAppTheme
export interface WindowCapabilities {
  tray: boolean
  notifications: boolean
  // 主进程按本机内存与 CPU 判断，只用来让界面背景少画一点；缺省 = 旧行为（照常动画）。
  lowEndDevice?: boolean
  // 启动时设置写不进去（磁盘满、被杀毒软件拦住）但软件照常打开了；界面据此提示一句。缺省 = 没出事。
  settingsSaveIssue?: SettingsSaveIssue
  // 显卡接连崩溃后，这次启动自动改用了兼容方式显示、用户还没选以后怎么办。缺省 = 没出事。
  displayCompat?: 'auto'
  // Windows 文本大小调大了，这台电脑新装时「大字」是开着的（D81）；外观「恢复默认」据此把大字恢复成开（X-2）。
  // 缺省 = 新装时关着（旧行为）。
  largeTextByDefault?: true
  // 上次主进程意外退出（没接住的异常），这次打开要说一句。缺省 = 没出事。
  unexpectedExit?: UnexpectedExitNotice
  // 这次开机把 0.2.12 写坏的 Claude Desktop 型号清单改回了一个，界面说一句要重开它。缺省 = 没改。
  claudeDesktopRepaired?: true
  // Linux 发行版名字（「Ubuntu 24.04.1 LTS」），给「复制给客服」那一行用。只有 Linux 有，读不到也缺省。
  systemLabel?: string
  // 缩在托盘里界面被关掉省内存、这次是重新打开（renderer-release.ts），而且开机那几句提示这次运行里
  // 已经摆出来过：界面据此不再说一遍开机提示、不再跑开机检查，回到关掉前那一页。缺省 = 照第一次打开来。
  rendererRestored?: true
}
/**
 * 界面报告手上有没有不能打断的事（装工具、聊天回复、出图出视频、拼片、同步密钥）。有的话缩在托盘里
 * 再久也不关界面（renderer-release.ts）。
 */
export interface RendererActivity {
  busy: boolean
  /**
   * 重启装更新前要点名问一句的、界面里正在做的事（D10）：聊天在回复或出图、视频剪辑在拼接或画分镜图。
   * 主进程据此只列真在跑的那几样（quit-blocking-tasks.ts）。缺省 = 一样都没有（旧回滚界面不报）。
   */
  work?: RendererRestartWork[]
}
export type RendererRestartWork = 'chat' | 'video-compose' | 'video-image'
export interface UnexpectedExitNotice {
  /** 最近那次退出后是否自动重开了；10 分钟内第二次就不再重开。 */
  relaunched: boolean
  /** 最近几次退出，时间为毫秒时间戳，error 已在主进程打码。 */
  exits: Array<{ at: number; error: string }>
}
/** 设置里「卸载星芒」（目前只有 Mac）。两项都默认不勾。 */
export interface AppUninstallRequest {
  /** 清除登录和遥控凭据，保留聊天与作品。 */
  clearLoginRecords: boolean
  /** 连同星芒替你装的命令行工具一起删。 */
  removeManagedTools: boolean
}
export type AppUninstallLeftover = 'cli-hooks' | 'login-item' | 'tools' | 'records'
export interface AppUninstallResult {
  /** true = 已移到废纸篓、正在退出；false = 程序还在，界面提示他自己拖。 */
  trashed: boolean
  /** 没收拾干净的几样，界面据此多说一句。 */
  leftovers: AppUninstallLeftover[]
}
export interface SettingsSaveIssue {
  kind: 'disk-full' | 'blocked' | 'other'
  /** Windows 盘符字母（如 `C`），只用来说「C 盘」；取不到时不给。 */
  drive?: string
}
export type { ExternalDeepLink } from './external-deep-links'
export interface FeedbackReportPreview {
  id: string
  text: string
  entries: number
  /**
   * false = 这份报告里还没有任何检查结果，界面在报告上面提醒客户先去「检查」页查一次。
   * 缺省 = 不知道，不提醒。
   */
  selfChecked?: boolean
}
// Present only when the previewed report had expired or been superseded and
// the main process captured a fresh one; the renderer swaps its dialog text.
// reportMissing: the 「复制给客服」 copy asked for the report but it could not be
// made, so only what the customer wrote went onto the clipboard.
export interface FeedbackReportCopyResult { entries: number; regenerated?: FeedbackReportPreview; reportMissing?: true; supportTextChecked?: true }
/** 经典界面的客服信息只核对，不由主进程写入或返回原文。 */
export interface SupportTextCheckRequest { verifySupportText: string }
/**
 * 「复制给客服」交给主进程的那几样（J1）：客户在留言框里选的、写的，加上「找客服」卡上那行身份和最近一次出错。
 * 主进程按 feedback-message.ts 的固定格式拼好，勾了 attachReport 再现生成一份反馈报告接在后面，然后自己写剪贴板：
 * 页面写剪贴板要窗口在前台，客户点完等报告那几秒切去微信就写不进去。页面给不了报告的内容，也给不了这个格式以外的东西。
 */
export interface FeedbackMessageCopyRequest {
  type: FeedbackMessageType
  description: string
  contact?: string
  identity?: string
  lastFailure?: string
  attachReport: boolean
}
export interface FeedbackReportExportResult { outputPath: string; regenerated?: FeedbackReportPreview }
export type UpdatePhase = MainUpdatePhase
export type UpdateFailedStep = MainUpdateFailedStep
export type UpdateDiskShortfall = MainUpdateDiskShortfall
export type UpdateDownloadOptions = MainUpdateDownloadOptions
/** `update:install` 的可选参数。缺省 = 旧行为：不问，直接交给安装程序。 */
export interface UpdateInstallOptions {
  /**
   * 还有工具在装或排着队时，先问退出时那一句（已知31）。只有更新页「确认重启安装」带它；
   * 「必须更新」那层提示和旧回滚界面不带，照旧直接装（托盘那条路在主进程里自己问）。
   */
  askIfInstalling?: boolean
}
/** `runtime:restart-windows` 的可选参数。缺省 = 旧行为：不问，直接发重启。 */
export interface WindowsRestartOptions {
  /**
   * 「创作」里还有对话在回复、视频在合成，或画布在生成时，先问重启装更新前那一句（D10）。
   * 新界面的重启框都带它；旧回滚界面不带，照旧直接重启。
   */
  askIfWorking?: boolean
}
/** postponed = 客户在那一问里点了「等待完成」，这次没发重启。 */
export interface WindowsRestartResult { postponed?: true }
export type InstalledRelease = MainInstalledRelease
export type UpdateSnapshot = MainUpdateSnapshot
export type SessionArchiveFilter = CodexSessionArchiveFilter
export type SessionSummary = CodexSessionSummary
export type SessionMutationResult = CodexSessionMutationResult
export type MultiProviderSessionProvider = ProviderSessionProvider
export type MultiProviderSessionListQuery = ProviderSessionListQuery
export type MultiProviderSessionSummary = ProviderSessionSummary
export type MultiProviderSessionPage = ProviderSessionPage
export type MultiProviderSessionDetail = ProviderSessionDetail
export type MultiProviderSessionExportResult = ProviderSessionExportResult
export type MultiProviderSessionDeleteResult = ProviderSessionDeleteResult
export type ToolStatus = MainToolStatus
export type CliStatus = MainCliStatus
export type CliVersionAdvice = MainCliVersionAdvice
export type DesktopAppStatus = MainDesktopAppStatus
export type CodexDesktopLocale = MainCodexDesktopLocale
export type CodexDesktopLocaleStatus = MainCodexDesktopLocaleStatus
export type CodexDesktopLocaleResult = MainCodexDesktopLocaleResult
export type SystemSnapshot = MainSystemSnapshot
export type SystemScanOptions = MainSystemScanOptions
export type OfficialChatGptAccount = MainOfficialChatGptAccount
export type OfficialChatGptWindow = MainOfficialChatGptWindow
export type CodexDesktopLaunchResult = MainCodexDesktopLaunchResult
export type CliLaunchResult = MainCliLaunchResult
export type ToolUninstallResult = MainToolUninstallResult
export type CliLeftoverCleanupResult = MainCliLeftoverCleanupResult
export type CliUninstallOptions = MainCliUninstallOptions
export type AppSettingsV2 = AppSettings
export type AppSettingsV2Update = AppSettingsUpdate
export type SavedAccount = SavedAccountSummary
export type RepositoryContext = CodexRepositoryContext

/** `workspace:choose` 的可选参数。渲染层只能说「要新建」，路径永远由主进程决定。 */
export interface ChooseWorkspaceOptions {
  createStarter?: boolean
  /**
   * 首页第一次点「打开」（已知40），和 createStarter 一起用。主进程已经记着一个还在的文件夹时
   * 直接用它：上一次已经建好、只是没打开成，再点「打开」或「重试」不再建第二个。没有才新建；
   * 建不成说一句，接着弹目录选择器，不然再点「打开」还是去建、还是建不成。
   */
  firstOpen?: boolean
}

/**
 * `runtime:install-node` 的可选参数。缺省 = 旧行为：装着能用的 Node.js 就不动。
 * reason 'certificate'：电脑上的 Node.js 认不了这台电脑装的证书（公司电脑），
 * 客户已经确认要换成新版，这时即使它够装工具也照样装一份新的。
 */
export interface NodeRuntimeInstallRequest {
  reason?: 'certificate'
}
export type DiagnosticState = MainDiagnosticState
export type DiagnosticsReport = MainDiagnosticsReport
export type DiagnosticFolderTarget = MainDiagnosticFolderTarget
export type DiagnosticsRunOptions = MainDiagnosticsRunOptions
export type ConnectionCheckLayer = MainConnectionCheckLayer
export type ConnectionCheckResult = MainConnectionCheckResult
/** 自检结论本身，不含身份。CLI 与外部客户端的结果条共用同一套渲染（R-S11 同理）。 */
export type ConnectionProbeReport = MainConnectionProbeReport
export type BackupReason = ConfigBackupReason
export type ConfigBackupSummary = StoredConfigBackupSummary
export type ConfigBackupPreview = StoredConfigBackupPreview
export type McpServer = McpServerDto
export type McpCreateInput = AddMcpInput
export type SkillItem = SkillDto
export type PluginItem = PluginDto
export type MarketplaceItem = MarketplaceDto
export type PluginCatalog = PluginCatalogDto
export type ExtensionMutation = ProviderExtensionMutation

/**
 * 外接工具页「也装到别的工具」：把 from 里「我的（全局）」那份的这一条连接，原样装进 to 的「我的（全局）」。
 * 只带名字：连接里的环境变量、请求头由主进程自己读、自己转交，值不过 IPC（I3）。
 */
export interface McpCopyInput {
  from: ProviderId
  to: ProviderId
  name: string
}
export type ExtensionSnapshot = ProviderExtensionsSnapshot
export type McpHealthReport = ProviderMcpHealthReport
export type CodexSetupStatus = MainCodexSetupStatus
export type CodexReadinessStatus = MainCodexReadinessStatus
export type ProviderConfigSummary = NativeConfigSummary
export type ConfigSaveResult = NativeConfigSaveResult
export type CodexWorkspacePermissionStatus = MainCodexWorkspacePermissionStatus
export type CodexWorkspacePermissionWriteResult = MainCodexWorkspacePermissionWriteResult
export type AppConfigSummary = MainAppConfigSummary
export type RuntimeLogSnapshot = MainRuntimeLogSnapshot
export type RuntimeLogEntry = MainRuntimeLogEntry
export type NodeRuntimeInstallProgress = MainNodeRuntimeInstallProgress
export type NodeRuntimeInstallResult = MainNodeRuntimeInstallResult
export type PythonRuntimeInstallProgress = MainPythonRuntimeInstallProgress
export type PythonRuntimeInstallResult = MainPythonRuntimeInstallResult
export type GitRuntimeInstallProgress = MainGitRuntimeInstallProgress
export type GitRuntimeInstallResult = MainGitRuntimeInstallResult
export type PlatformCapabilities = MainPlatformCapabilities
export type AccountStatus = NewApiAccountStatus
export type AccountProfile = NewApiAccountProfile
export type AccountSiteId = 'solov' | 'solov-api'
export type AccountLoginInput = NewApiLoginInput & { siteId?: AccountSiteId }

/**
 * The "记住密码" credential the login dialog can ask the main process to
 * keep (safeStorage-encrypted at rest, see account-credential-store.ts).
 * Plaintext deliberately crosses IPC only on its two dedicated channels --
 * the config:reveal-api-key precedent (I3): an explicit, single-purpose
 * channel rather than a field piggybacking on ordinary queries.
 */
export interface RememberedAccountLogin {
  identifier: string
  password: string
}
export type AccountLoginResult = NewApiLoginResult & AccountContextMetadata
export type AccountRegisterInput = NewApiRegisterInput
export interface AccountContextMetadata {
  siteId?: AccountSiteId
  realmId?: 'xm-account' | 'api-account'
  capabilities?: import('./relay-backend').RelayBackendCapabilities
  /**
   * 只在 Linux 上没有可用的系统密码保管时出现：照常能登录，但登录只留在主进程内存里，
   * 软件关掉就没了，界面据此不给「记住密码」。缺省 = 登录会记住（旧行为）。
   */
  sessionOnly?: true
}
/**
 * 开机账号恢复超过启动画面的等待上限时，会话先按「未登录、正在恢复」作答。
 * `account` 是正在恢复的那个账号（本机账号库读出来之前为 null），界面据此把
 * 首页先画在它名下，恢复结束后不用整页重来。恢复结束后的会话不带这个字段。
 */
export interface AccountRestoringState {
  account: { siteId: AccountSiteId; userId: number } | null
  /** 开机恢复联不上（不是登录失效）：登录还在本机，主进程隔一会儿自己重试。缺省 = 恢复还在进行。 */
  retrying?: boolean
}
export type AccountSessionState = NewApiSessionState & AccountContextMetadata & { restoring?: AccountRestoringState }
export type AccountBalance = NewApiBalance
export interface AccountUsageChangedEvent {
  scope: string
}
export type AccountTopupInfo = NewApiTopupInfo
export type AccountTopupAmountInput = NewApiTopupAmountInput
export type AccountTopupAmountQuote = NewApiTopupAmountQuote
export interface AccountTopupPaymentInput extends NewApiTopupPaymentInput {
  /** 本次展示过的人民币报价。未展示或旧界面没传时不猜金额，不发给账号服务。 */
  shownPayable?: number | null
}
export interface AccountTopupPaymentResult {
  opened: true
  tradeNo: string | null
  /** 仅在订单变价并经客户确认后返回，供等待付款时替换原报价。 */
  confirmedPayableText?: string
}
export interface AccountPaymentWindowTerminalEvent {
  /** unconfirmed：窗口关掉后在后台问满 15 分钟仍没有结果。 */
  status: 'success' | 'expired' | 'failed' | 'closed' | 'unconfirmed'
  tradeNo: string | null
  /** 只出现在 closed 上：主进程还在后台确认这笔订单，结果会再发一次本事件。缺省 = 不再确认。 */
  confirming?: boolean
}
export type AccountTopupOrdersQuery = NewApiTopupOrdersQuery
export type AccountTopupOrdersPage = NewApiTopupOrdersPage
export type AccountRedemptionResult = NewApiRedemptionResult
export type AccountAffiliateTransferInput = NewApiAffiliateTransferInput
export type AccountSubscriptionPlan = NewApiSubscriptionPlan
export type AccountSubscriptionSelf = NewApiSubscriptionSelf
export type AccountSubscriptionPurchaseResult = NewApiSubscriptionPurchaseResult
export type AccountSubscriptionBillingPreference = NewApiBillingPreference
export type AccountSubscriptionPaymentInput = NewApiSubscriptionPaymentInput
export interface AccountSubscriptionPaymentResult {
  opened: true
  tradeNo: string | null
  expiresAt: string | null
}
export type AccountDisplayNameUpdateInput = NewApiDisplayNameUpdateInput
export type AccountProfileUpdateResult = NewApiProfileUpdateResult
export type AccountLoginSession = NewApiLoginSession
export type AccountRevokeLoginSessionResult = NewApiRevokeLoginSessionResult
export type AccountRevokeOtherLoginSessionsResult = NewApiRevokeOtherLoginSessionsResult
export type AccountManagedCliKeysResult = ManagedCliKeySyncSummary

/** 首页「画图技能为旧版本」那句点「更新」的结果（「星芒画图 skill 优化需求」A3）。 */
export interface AccountImageSkillUpdateResult {
  /** 客户改过的文件都已另存备份并换成这一版。 */
  updated: boolean
  /**
   * 没换成时：是不是文件正被别的程序占着。给客户看的话由界面按这一项挑固定的一句；主进程的原话带着本机路径，
   * 只进运行日志，不过这条通道。缺省 = 不是这个原因。
   */
  busy?: boolean
}
export type AccountManagedCliConfigurationResult = ManagedCliConfigurationOutcome
export type LegalDocumentKind = NewApiLegalDocumentKind
export type LegalDocument = NewApiLegalDocument
export type AccountUsableGroup = NewApiUsableGroup
/**
 * One line of the 用量账单 price table, already at this account's ratio for the group.
 * token: US dollars per million input and output tokens; call: US dollars per call;
 * tiered: priced in tiers (shown on each call's details), so no single number.
 */
export interface AccountPriceRow {
  model: string
  group: string
  kind: 'token' | 'call' | 'tiered'
  input?: number
  output?: number
  perCall?: number
}
export interface AccountPriceList { rows: AccountPriceRow[] }
export type AccountResetPasswordInput = NewApiResetPasswordInput
export type AccountResetPasswordResult = NewApiResetPasswordResult
export type AccountProfileDetail = NewApiAccountProfileDetail
export type AccountUsageQuery = NewApiAccountUsageQuery
export type AccountUsageRecord = NewApiAccountUsageRecord
export type AccountUsagePage = NewApiAccountUsagePage
export type AccountDashboardQuery = NewApiAccountDashboardQuery
export type AccountDashboardRecord = NewApiAccountDashboardRecord
export type AccountDashboardData = NewApiAccountDashboardData
export type AccountTaskQuery = NewApiAccountTaskQuery
export type AccountTaskRecord = NewApiAccountTaskRecord
export type AccountTaskPage = NewApiAccountTaskPage
export interface AccountKey extends NewApiAccountKey {
  /**
   * 本软件替这个工具签发、且这个工具的配置此刻用的就是这把 Key。只由主进程按托管
   * Key 缓存与本机配置比对后补上；缺省 = 没有工具在用（旧行为）。
   */
  managedProvider?: ProviderId
}
export type AccountKeysQuery = NewApiAccountKeysQuery
export interface AccountKeysPage extends Omit<NewApiAccountKeysPage, 'keys'> {
  keys: AccountKey[]
}
export type AccountKeyCreateInput = NewApiAccountKeyCreateInput
export type AccountKeyUpdateInput = NewApiAccountKeyUpdateInput

/** Current local configuration and the explicitly requested automatic group; contains no full keys. */
export interface AccountKeyOptions {
  current: { preview: string | null; keyId: number | null; name: string | null; group: string | null }
  automatic: { name: string; group: string }
}

export interface AccountKeyCliConfigurationInput {
  provider: ProviderId
  keyId: number
  model: string
  mode: ConfigSaveMode
}
export type AccountChangePasswordInput = NewApiChangePasswordInput
export type AccountChangePasswordResult = NewApiChangePasswordResult
// home / chat / tasks / announcement / usage / health 只由系统通知的点击发出（platform/notifications.ts）。
export type RendererNavigationTarget = 'settings' | 'updates' | 'topup' | 'acceleration' | 'home' | 'chat' | 'tasks' | 'announcement' | 'usage' | 'health'

/** 「界面缩放」往哪边走一步：放大、缩小、恢复自动。键盘（⌘/Ctrl 加减 0）和 Mac「显示」菜单共用。 */
export type UiScaleShortcut = 'larger' | 'smaller' | 'reset'

export interface AccountManagedCliConfigurationInput {
  providers: ProviderId[]
  preferredModels: Partial<Record<ProviderId, string>>
  mode?: ConfigSavePayload['mode']
  intent?: 'automatic' | 'explicit'
  /**
   * providers 里只跟着连接线路换地址、Key 沿用配置里那把的几家（#1159）：配置里那把不是自动签的托管 Key，
   * 是客户在密钥页、配置窗口自己选的。只传工具名，Key 不跨进程。缺省 = 一律写托管 Key。
   */
  keepKeys?: ProviderId[]
  /**
   * 撤销时那把已经过了有效期（KEY-04，yoyo 2026-12-14「到期确认改」）：只有客户在密钥页点「确认更换」才带 true，
   * 主进程才照抄原有额度上限、去掉有效期签一把新的。只能跟 intent 'explicit'、单个工具、merge 一起来。
   * 缺省 = 停在「原密钥已过有效期」那句，不换。
   */
  confirmExpiredReplacement?: true
}

export type RendererLogLevel = 'info' | 'warn' | 'error'

export interface RendererErrorPayload {
  message: string
  stack?: string
  context?: string
  /**
   * 缺省 = error，即这条通道原本的含义：写一条 error 日志并走崩溃上报。info /
   * warn 只进本机运行日志，给「渲染层做了什么决定」这类排障线索用，不上报。
   */
  level?: RendererLogLevel
}

export interface AiChatGroupSummary {
  name: string
  description: string
  ratio: number | string
  /** 没选过分组时默认用这个（主进程按 Codex 那把 Key 的认法挑的，站上改了本名也跟得上）；缺省 = 不是。 */
  recommended?: boolean
  /** 图片分组：出图时优先用它（主进程按写死的名字和分组对照里「画图」那一项认的）；缺省 = 不是。 */
  image?: boolean
}

export interface AiChatPreparedGroup {
  group: string
  models: string[]
  keyCreated: boolean
  storageWarning?: string
}

export type AiChatRole = 'system' | 'user' | 'assistant'

export interface AiChatMessageInput {
  role: AiChatRole
  content: string
  /** 用户这条消息附带的图片（主进程存好后给的资产标识），只有 user 消息能带。 */
  images?: string[]
}

export interface AiChatParametersInput {
  temperature?: number
  topP?: number
  maxTokens?: number
  frequencyPenalty?: number
  presencePenalty?: number
  seed?: number
}

export interface AiChatStartInput {
  requestId: string
  group: string
  model: string
  messages: AiChatMessageInput[]
  parameters?: AiChatParametersInput
}

export interface AiImageGenerateInput {
  requestId: string
  group: string
  model: string
  prompt: string
  size?: string
  quality?: 'low' | 'medium' | 'high' | 'auto'
  imageResolution?: '1K' | '2K' | '4K'
}

/** 对话页「生成图片」：带了参考图就照图改。参考图只是主进程存的图片编号（加进来的、粘贴的、对话里生成的），1–4 张。 */
export interface AiChatImageInput extends AiImageGenerateInput {
  sourceAssetIds?: string[]
}

/**
 * 「变清晰」（本机放大）：放大哪一张、放大几倍。prompt 是这张图当初的描述，渲染层有就带上，
 * 存进作品库的清晰版按它显示标题、按它搜得到；没有就不带。
 */
export interface AiChatUpscaleInput {
  assetId: string
  scale: 2 | 4
  prompt?: string
}

export interface AiChatAsset {
  assetId: string
  localUrl: string
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
  width?: number
  height?: number
  fileName: string
  revisedPrompt?: string
}

/**
 * 聊天里加的一个文字类文件（Fable 第二轮 Q2）：主进程从系统选文件框拿到路径、按上限读出来的字。
 * 路径不回渲染层；size 是文件在磁盘上的大小，truncated = 只读了开头一截。
 */
export interface AiChatTextFile {
  name: string
  size: number
  text: string
  truncated: boolean
}

export type AiChatErrorCode = MainAiChatStreamErrorCode
export type AiChatCutOff = AiAnswerCutOff

export type AiChatStreamEvent =
  | { requestId: string; type: 'content'; content: string }
  | { requestId: string; type: 'reasoning'; content: string }
  /** cutOff：回答没写完就停了（到了长度上限 / 被内容审核拦下），已经出来的字照留；缺省 = 正常说完。 */
  | { requestId: string; type: 'complete'; cutOff?: AiChatCutOff }
  | { requestId: string; type: 'canceled'; mayStillComplete?: boolean }
  | { requestId: string; type: 'error'; code?: AiChatErrorCode; message: string }
  /**
   * 点了停止以后主进程接着收的那张图生成了、扣了费，照链接却没下下来，链接还记着（C4-28）。只发给点停止的那个页面，
   * 页面把那条「已停止等待」换成「已生成但下载失败」，下面放「重新下载」。
   */
  | { requestId: string; type: 'image-download-held' }

/** 一个对话一份文件；key 由渲染层分配，只含字母、数字、_ 和 -。 */
export interface AiChatHistoryFile {
  key: string
  content: string
}

export interface AiChatHistorySnapshot {
  /** null = 这个账号在新存储里还没有记录（首次使用，或还没从旧的本机存储搬过来）。 */
  index: string | null
  conversations: AiChatHistoryFile[]
}

export interface AiChatHistoryWrite {
  scope: string
  index: string
  /** 索引引用的全部对话；不在这里的对话文件会在索引写好之后删掉。 */
  keys: string[]
  /** 这次真正改过、需要重写的对话，必须是 keys 的子集。 */
  put: AiChatHistoryFile[]
  /**
   * 读不出来的对话文件：索引写好之后挪进备份文件夹，不删（0.2.24 深查聊天页 C2）。不能和 keys 重复；
   * 缺省 = 没有，不在 keys 里的照旧删。
   */
  setAside?: string[]
}

/** 退出前主进程问聊天页要一次存盘（electron/chat-history-flush.ts）；编号每次随机，原样回给 chat-history:flushed。 */
export interface AiChatHistoryFlushRequest {
  requestId: string
}

/** 一条视频（分镜、设置、片段编号）一份文件；key 由渲染层分配，只含字母、数字、_ 和 -。 */
export interface VideoStudioProjectFile {
  key: string
  content: string
}

export interface VideoStudioProjectsSnapshot {
  /** null = 这个账号的视频草稿还没从旧的本机存储（localStorage）抄过来，或者从没做过视频。 */
  index: string | null
  /** 这个账号存着的每一条视频。内容主进程不看，渲染层自己认；认不出的那一条它自己跳过。 */
  projects: VideoStudioProjectFile[]
}

export interface VideoStudioProjectsWrite {
  scope: string
  /** 只在把旧草稿抄过来的那一次带：写在这一次的每一条视频之后。缺省 = 不动索引。 */
  index?: string
  /** 这次改过、要重写的那几条。 */
  put: VideoStudioProjectFile[]
  /** 客户删掉的那几条。不在这里的文件一个都不删。 */
  remove: string[]
}

/** 主窗口「创作」左边那一列里的一个画布项目：编号、名字、时间和封面的编号，项目文件本身不出主进程。 */
export interface CanvasProjectListEntry {
  id: string
  name: string
  /** 最后改动的时间（毫秒）。 */
  updatedAt: number
  /** 项目中心里那张封面（画布上头一个出了结果的节点，融合第 5 步）。没有结果、或者头一个是音频时没有这一项。 */
  cover?: { assetId: string; mediaType: 'image' | 'video' }
}

/**
 * 主窗口「创作 › 作品库」要的一页（融合第 3 步）：当前账号做过的图片和视频，新的在前。视频剪辑的配乐、
 * 画布回收站里的不列。主进程只列目录和名字，不读图片和视频本身。第 5 步起画布项目里生成的也列进来
 * （项目有自己文件夹的列那个文件夹里的，导入的素材不列；已归档的项目、文件夹暂时够不着的项目不列）。
 */
export interface AiLibraryListInput {
  offset?: number
  limit?: number
  /** film：只看 filmAssetIds 里点名的那几段视频；clip：视频里除了它们以外的；video：两样都算。 */
  kind?: 'all' | 'image' | 'video' | 'clip' | 'film'
  /** 按客户给作品起的名字、记着的那句描述和标签找。 */
  search?: string
  /** 哪几段视频是成片。作品库的文件上没有这个记号，由记着每条视频的页面点名；不是这个账号的编号对不上任何东西。 */
  filmAssetIds?: string[]
  /**
   * 页面自己先搜到的那几个编号：对话和视频里写的那句话记在它们各自的记录里，不在作品库里。只在带了 search 时有用，
   * 只拿来跟这个账号自己的目录比，多列不出别人的东西。
   */
  matchedAssetIds?: string[]
  /** 只看这一个画布项目里的作品（「创作」里点开一个画布项目时用，融合第 5 步）。不是这个账号没归档的项目就什么都列不出。 */
  canvasProjectId?: string
}

export interface AiLibraryEntry {
  assetId: string
  mediaType: 'image' | 'video'
  /** 存进作品库的时间（ISO 8601）。 */
  createdAt: string
  /** 只有图片有。 */
  mimeType?: 'image/png' | 'image/jpeg' | 'image/webp'
  fileName: string
  /** 客户在画布素材库里给它起的名字；没起过就没有。 */
  name?: string
  /** 画布里生成时记下的那句描述；对话和视频里做的没有这一项，页面按自己的记录补。 */
  prompt?: string
  /** 是哪个画布项目里的（融合第 5 步）。used：只是在那个项目的节点上用着（比如客户导进去的图），不是它生成的。项目名只当文字显示。 */
  canvas?: { projectId: string; projectName: string; used?: true }
}

export interface AiLibraryPage {
  items: AiLibraryEntry[]
  offset: number
  limit: number
  /** 这一类、这次搜索一共多少个。 */
  total: number
  hasMore: boolean
  /** 整个作品库各有多少个（不管搜的是什么），筛选那一排用。 */
  counts: { image: number; video: number; film: number }
}

/**
 * 主窗口「添加到画布」（融合第 5 步的「放进画布」，yoyo 2026-11-22 亲手打字同意）：把客户点的那一张图抄一份进他选的
 * 画布项目的素材库。只交图片的编号，外加项目的编号，或者新建项目用的名字；图由主进程按当前账号认过、读出来、
 * 照图片的老规矩查过再抄。只限图片，一次一张。画布窗口那一套通道里没有对应的入口，画布自己拿不到别的图。
 */
export type CanvasProjectImageInput =
  | { assetId: string; projectId: string }
  /** 新建一个项目再放进去。文件夹由主进程建在「文档 › 星芒画布」里，跟画布里点「新建项目」一样。 */
  | { assetId: string; newProjectName: string }

/** 主窗口「新建画布」建好的空白项目：只回编号和名字，不回路径。 */
export interface CanvasProjectCreated {
  projectId: string
  /** 只当文字显示。 */
  projectName: string
}

export interface CanvasProjectImageResult {
  projectId: string
  /** 只当文字显示。 */
  projectName: string
  /** 这个项目是不是这一次新建的。 */
  created: boolean
}

export type CanvasProjectMediaType = 'image' | 'video' | 'audio'

/**
 * 主窗口「添加到画布」（Phase 3 死结 ②）：按媒体类型把当前账号的一份图片、视频或音频抄进他选的画布项目素材库
 * （或先在「文档 › 星芒画布」新建项目）。只交媒体类型、素材编号与目标项目标识/新项目名，不收不回任何路径；
 * 画布窗口的宿主通道仍不暴露此能力（I15）。
 */
export type CanvasProjectMediaInput =
  | { mediaType: CanvasProjectMediaType; assetId: string; projectId: string }
  | { mediaType: CanvasProjectMediaType; assetId: string; newProjectName: string }

export interface CanvasProjectMediaResult {
  projectId: string
  /** 只当文字显示。 */
  projectName: string
  /** 这个项目是不是这一次新建的。 */
  created: boolean
  /** 目标项目素材库里的素材编号（幂等去重时回已有编号，不回路径）。 */
  assetId: string
  mediaType: CanvasProjectMediaType
}

/** 主窗口「在创作工坊中打开」通道入参：把 video-studio v1 工程无损转存并在画布窗口打开（绝不删改原工程）。 */
export interface OpenVideoProjectInCanvasInput {
  projectKey: string
  name: string
  project: unknown
}

export interface OpenVideoProjectInCanvasResult {
  projectId: string
  projectName: string
  opened: boolean
  shotCount: number
}

export type AiAssetChangeMediaType = 'image' | 'video' | 'audio' | 'all'
export type AiAssetChangeReason = 'created' | 'imported' | 'deleted' | 'restored' | 'purged' | 'updated'

/**
 * 主进程资产库变更脱敏通知（Phase 3 死结 ③）：写入、导入、删除、还原或彻底清理后实时推送给主窗口，
 * 仅携带媒体类型、变更原因与可选合法素材编号，绝不携带路径或凭据（I13）。
 */
export interface AiAssetsChangedEvent {
  mediaType: AiAssetChangeMediaType
  reason: AiAssetChangeReason
  assetId?: string
}

/**
 * 「搬到新电脑」导出：聊天对话由渲染层按它自己的格式整理好交过来（已去掉图片和
 * 运行时字段），设置由主进程自己从 settings.json 里挑能带走的几项，渲染层塞不进别的。
 */
export interface DataTransferExportInput {
  conversations: unknown[]
  /** 聊天页「常用的话」（Fable 第二轮 Q7）。旧版本不带，当作没存过。 */
  phrases?: string[]
  /** 「创作」里的视频，一条一个文件，原样带走（内容由渲染层自己认）。旧版本不带。 */
  videoProjects?: VideoStudioProjectFile[]
  /**
   * 连当前账号作品库里的作品一起导出（「搬作品改」）：主进程让客户选一个位置，在那里新建一个文件夹放聊天记录
   * 和「作品」文件夹。作品是哪些、在哪由主进程按当前账号自己找，渲染层只说要不要。
   */
  includeWorks?: boolean
}

/** 当前账号作品库里有多少作品（回收站里的不算）、一共多大。 */
export interface DataTransferWorksSummary {
  images: number
  videos: number
  audios: number
  /** 一共多大：作品，带画布项目时连同项目里的文件。 */
  bytes: number
  /** 跟着导出的画布项目几个（第三轮复查第 6 条）；没有就不带。 */
  canvasProjects?: number
  /** 文件夹现在找不到、导不出去的画布项目几个；只在导出前报数时有。 */
  canvasProjectsUnreachable?: number
}

export interface DataTransferExportResult {
  /** 聊天记录与设置那份文件；带作品时在新建的文件夹里（「打开所在位置」定位到它）。 */
  outputPath: string
  conversations: number
  /** 带走了几条视频；旧版本不回。 */
  videoProjects?: number
  /** 带作品导出时才有：新建的文件夹叫什么、实际导出了几件作品、几个画布项目（没有项目不带）。 */
  works?: { folderName: string; count: number; canvasProjects?: number }
}

/**
 * 导入的文件旁边「作品」文件夹的样子。ready：清单读得出来，token 交给 data-transfer:import-works 导入；
 * missing：文件里说带了作品，旁边却没有这个文件夹；unreadable：有文件夹，但里面的清单读不出来或不对。
 * 数目在 ready 时是清单里的，另两种是文件里记的。
 */
export type DataTransferWorksPreview = DataTransferWorksSummary & (
  | { state: 'ready'; token: string }
  | { state: 'missing' | 'unreadable' }
)

/**
 * 导入的文件旁边「画布项目」文件夹的样子，文件里说带了画布项目才有。ready 时跟作品用同一个 token 导；
 * 「作品」文件夹不在或读不出来时，画布项目也导不了，跟它报同一个样子。count 在 ready 时是清单里的，另两种是文件里记的。
 */
export interface DataTransferCanvasProjectsPreview {
  count: number
  state: 'ready' | 'missing' | 'unreadable'
}

/** 画布项目导进来几个；existing：本机已有同一个项目；full：本机项目数到了上限；failed：读不出来或没放成。 */
export interface DataTransferCanvasProjectsImportResult {
  added: number
  existing: number
  full: number
  failed: number
}

/**
 * 导入作品的结果。no-space：空间不够，一件都没导，neededBytes 是要复制的那几件（带画布项目时连同项目）加起来多大。
 * canvasProjects：带了画布项目才有。
 */
export type DataTransferWorksImportResult =
  | { status: 'done'; added: number; existing: number; failed: number; canvasProjects?: DataTransferCanvasProjectsImportResult }
  | { status: 'no-space'; neededBytes: number; availableBytes: number; canvasProjects?: DataTransferCanvasProjectsImportResult }

/**
 * 「搬到新电脑」导入读出来的内容，还没有写进任何地方。对话由渲染层逐条严格校验后
 * 合并；设置分两份：settings 是这台电脑上还没改过、可以直接换的，conflictingSettings
 * 是这台电脑上已经改过、和文件里不一样的，要先问用户。
 */
export interface DataTransferImportPreview {
  conversations: unknown[]
  /** 文件里的「常用的话」，聊天页合并时再筛一遍。旧文件没有这一项。 */
  phrases?: string[]
  settings: AppSettingsUpdate
  conflictingSettings: AppSettingsUpdate
  /** conflictingSettings 对应的设置名，给询问框用。 */
  conflictLabels: string[]
  /**
   * 文件里的「匿名使用统计」（X-3），这台电脑上还是新装的「开」、可以直接换的。它不在 settings.json，
   * 设置页走 setPrivacyPreference 写，不进 settings:save。旧文件没有这一项、和这台一样、这台的系统界面设置
   * 读不出来时都不带。
   */
  anonymousUsage?: boolean
  /** 同上，这台电脑上关过、文件里是开的：和 conflictingSettings 一起先问，设置名已经在 conflictLabels 里。 */
  conflictingAnonymousUsage?: boolean
  /**
   * 文件里「给 AI 的长期嘱咐」，这台电脑上还没写过、可以直接换的（第三轮复查第 7 条）。它要写进三家工具的说明文件，
   * 设置页走 config:save-standing-instructions 写，不进 settings:save。旧文件没有、和这台一样的都没有这一项。
   */
  standingInstructions?: string
  /** 同上，这台电脑上写过另一段：和 conflictingSettings 一起先问，设置名已经在 conflictLabels 里。 */
  conflictingStandingInstructions?: string
  /** 文件里「创作」的视频，渲染层逐条认过再合并。旧文件没有这一项。 */
  videoProjects?: VideoStudioProjectFile[]
  /** 导出时带了作品才有。 */
  works?: DataTransferWorksPreview
  /** 导出时带了画布项目才有。 */
  canvasProjects?: DataTransferCanvasProjectsPreview
}

/**
 * 设置里两个 Claude Code 开关（「只让 Claude Code 改项目文件夹里的文件」「Claude Code 提交代码时不署名」）切完的结果。
 * applied：written = 当场改了 Claude Code 的配置；unchanged = 配置本来就是这样；kept = 客户自己在配置里写过这一项，
 * 星芒没动；later = Claude Code 现在不是接着当前账号（官方账号、自己填的密钥、还没配过），只记了开关，以后接当前账号时补上。
 */
export interface ClaudeToggleResult {
  enabled: boolean
  applied: 'written' | 'unchanged' | 'kept' | 'later'
}

/**
 * 切回官方账号的结果。askCommandConfirmation：切完 Claude Code 还是「不逐条确认就执行」，软件分不清是星芒以前替客户开的
 * 还是客户自己设的，这台电脑上又还没问过，界面接着问客户一次（Fable 复查第一轮 3）。缺省 = 不用问。
 */
export interface OfficialAccountSwitchResult extends ConfigSaveResult {
  askCommandConfirmation?: boolean
}

/** 「要不要让官方 Claude Code 先问再执行？」的回答：ask = 改回先问我，keep = 保持现在这样。 */
export type ClaudeCommandConfirmationChoice = 'ask' | 'keep'

/** changed：这次真改了 Claude Code 的 settings.json（改之前备份过）；keep，或者本来就会先问，都是 false。 */
export interface ClaudeCommandConfirmationResult {
  choice: ClaudeCommandConfirmationChoice
  changed: boolean
}

/** 聊天页「导出这段对话」：渲染层排好的纯文本。 */
export interface ChatConversationExportInput {
  title: string
  text: string
}

export interface AiChatCancelResult {
  canceled: boolean
  mayStillComplete: boolean
}

/**
 * 主窗口聊天和视频剪辑出一段 AI 视频（video:generate）。参考图可以是对话里选的图片
 * （chat:pick-images 回的编号），它们和出的图片在同一个作品库里。不收账号、项目这类字段：账号按
 * 当前登录算，片段存进全局作品库。
 */
export interface AiVideoGenerateInput {
  requestId: string
  /** 沿用旧请求号重试。接管后只许找回原单，缺省仍按主进程核实的记录判定。 */
  recoveryRetry?: boolean
  group: string
  model: string
  prompt: string
  /** 1 到 15 的整数秒，写成字符串；每个视频型号能选的时长不一样，由页面按型号给。 */
  seconds: string
  imageAssetIds?: string[]
  width?: number
  height?: number
  mode?: MiniMaxVideoMode
  resolution?: MiniMaxVideoResolution
  aspectRatio?: MiniMaxVideoAspectRatio
  promptOptimization?: boolean
}

/** 作品库里的一段视频（出的片段或拼好的成片）。不给文件路径；要字节走 video:read-clip。 */
export interface AiVideoClip {
  assetId: string
  /** 第一帧缩略图，主窗口能直接放进 <img>。 */
  thumbnailUrl: string
  width?: number
  height?: number
  durationSeconds?: number
}

/** 视频剪辑的配乐：客户从电脑里选的一首歌，存进作品库（音频那一格）。不给路径，要字节走 video-studio:read-music。 */
export interface VideoStudioMusic {
  assetId: string
  /** 页面上显示的歌名：选的那个文件的名字，去掉扩展名。 */
  name: string
  durationSeconds?: number
}

/** 受控分片流读入参（Phase 3 底座 B）：不传路径，只传素材编号与可选左闭右开区间（最大 4 MB）。 */
export interface AiAssetRangeReadInput {
  assetId: string
  /** 左闭右开起点；start/end 同时省略时仅探测 totalBytes 与 mimeType。 */
  start?: number
  /** 左闭右开终点；1 <= end - start <= 4 MB。 */
  end?: number
}

export interface AiAssetRangeReadResult {
  totalBytes: number
  mimeType: string
  bytes: Uint8Array
}

export interface VideoStudioBeginExportResult {
  sessionId: string
  maximumBytes: number
  maximumChunkBytes: number
}

export interface VideoStudioWriteExportChunkRequest {
  sessionId: string
  position: number
  bytes: Uint8Array
}

export interface VideoStudioWriteExportChunkResult {
  writtenBytes: number
  totalBytes: number
}

export interface VideoStudioAbortExportResult {
  aborted: boolean
}

export interface AiVideoProgressEvent {
  requestId: string
  stage: 'processing' | 'downloading' | 'saving'
  /** 0 到 100；服务端不报进度时没有。 */
  value?: number
  /** 服务端说这单排得比平时慢。 */
  delayed?: boolean
  /**
   * 这一单交出去前，主进程没能在本机记下「交出去了、还没回音」。页面替它记着：重开以后主进程查不到这一单时，
   * 照「提交结果不明」提醒可能已扣费，不能当它没发过（总单 #42，N2）。
   */
  unrecorded?: boolean
}

export interface VideoStudioPlanInput extends VideoStudioPlanRequest {
  requestId: string
  group: string
  model: string
}

export interface InstallCancelResult {
  /** 取消请求是否被接受。 */
  cancelled: boolean
  /** 没能取消时给用户看的中文原因；取消成功为 null。 */
  reason: string | null
}

/**
 * Which step of a CLI install a progress line belongs to. The renderer shows a
 * fixed plain-language sentence per stage instead of the main process's own
 * wording (registry names, SHA-512, package specs, URLs); `raw-output` is npm's
 * own console text and never replaces the visible line at all.
 */
export type InstallProgressStage =
  | 'version'
  | 'download'
  | 'switch-route'
  | 'verify'
  | 'install'
  | 'final-check'
  | 'raw-output'

export interface InstallProgress {
  provider: ProviderId
  state: 'started' | 'output' | 'success' | 'error'
  message: string
  /** 缺省 = 旧行为：界面直接显示 message。 */
  stage?: InstallProgressStage
  /** 心跳行才有：这一步已经等了多久。 */
  elapsedMs?: number
  /**
   * Only the few phases that can honestly measure themselves report this --
   * today the signed Grok download. Absent means "no percentage is knowable",
   * not zero: npm's dependency resolution reports elapsed time instead.
   */
  percent?: number
}

export interface CodexDesktopStatusEvent {
  phase: 'stopped' | 'running'
  status: DesktopAppStatus
}

/** 打开 Codex 桌面端途中每隔几秒报一次等了多久（只有 Windows 会发）。 */
export interface CodexDesktopLaunchProgress {
  elapsedSeconds: number
  message: string
}

export interface CodexDesktopInstallProgress {
  phase: 'queued' | 'downloading' | 'validating' | 'closing' | 'installing' | 'completed' | 'error'
  percent: number | null
  message: string
}

export interface CodexDesktopInstallResult {
  action: 'installed' | 'updated' | 'unchanged'
  previousVersion: string | null
  installedVersion: string | null
  /** 国内下载线路比微软商店慢一步、这次没更新到商店最新版时，商店那一版的版本号。 */
  storeNewerVersion?: string
}

export interface IpcInvokeDefinition<
  Channel extends string,
  Args extends unknown[],
  Result,
> {
  readonly channel: Channel
  readonly args: Args
  readonly result: Result
}

export interface IpcEventDefinition<Channel extends string, Payload> {
  readonly channel: Channel
  readonly payload: Payload
}

export type IpcContractArgs<Definition> = Definition extends IpcInvokeDefinition<
  string,
  infer Args,
  unknown
> ? Args : never

export type IpcContractResult<Definition> = Definition extends IpcInvokeDefinition<
  string,
  unknown[],
  infer Result
> ? Result : never

export type IpcEventPayload<Definition> = Definition extends IpcEventDefinition<
  string,
  infer Payload
> ? Payload : never

export interface XingmangInvokeContract {
  getPlatformCapabilities: IpcInvokeDefinition<
    'platform:get-capabilities',
    [],
    PlatformCapabilities
  >
  scanSystem: IpcInvokeDefinition<'system:scan', [forceRefresh?: boolean, options?: SystemScanOptions], SystemSnapshot>
  refreshNetworkLocation: IpcInvokeDefinition<'system:refresh-network-location', [], SystemSnapshot['network']>
  refreshOfficialChatGptUsage: IpcInvokeDefinition<
    'system:refresh-official-chatgpt',
    [],
    OfficialChatGptAccount | null
  >
  getCodexReadiness: IpcInvokeDefinition<'startup:codex-readiness', [], CodexReadinessStatus>
  getConfig: IpcInvokeDefinition<'config:get', [markers?: readonly LegacyManualSourceMarker[]], AppConfigSummary>
  revealApiKey: IpcInvokeDefinition<'config:reveal-api-key', [provider: ProviderId], string>
  /** Codex 选「DeepSeek 开放平台」时传 CodexDeepSeekSavePayload（source: 'deepseek'），别的照旧。 */
  saveConfig: IpcInvokeDefinition<'config:save', [payload: (ConfigSavePayload & { mode: ConfigSaveMode }) | CodexDeepSeekSavePayload], ConfigSaveResult>
  /**
   * 「验证密钥」（Codex 的 DeepSeek 开放平台来源）：主进程替客户问一次 DeepSeek 这把密钥能不能用（地址写死、10 秒超时、
   * 响应体上限、不跟跳转，见 deepseek-key-check.ts）。入参是密钥明文，I3 登记的专用通道之一，成功不记日志；空串 =
   * 现在本来就接着 DeepSeek，验证存着的那把。出错时的话就是配置框要显示的那五句之一。
   */
  checkCodexDeepSeekKey: IpcInvokeDefinition<'config:check-deepseek-key', [apiKey: string], DeepSeekKeyCheckResult>
  /**
   * 在资源管理器 / 访达里打开这个工具自己的配置目录（Claude 是 ~/.claude，
   * Codex 以软件注入的 CODEX_HOME 为准）。只打开目录，不碰里面任何文件，
   * 目录还没生成时报错而不是替用户建一个空目录。
   */
  openProviderConfigDirectory: IpcInvokeDefinition<'config:open-directory', [provider: ProviderId], boolean>
  configureExternalTool: IpcInvokeDefinition<
    'config:configure-external-tool',
    [tool: ExternalToolId, options: ExternalClientConfigRequest],
    ExternalClientConfigResult
  >
  scanExternalClients: IpcInvokeDefinition<'external-clients:scan', [force?: boolean, options?: ExternalClientScanOptions], ExternalClientStatus[]>
  /** request 只有 Mac 上首页「可更新到 v…」那一下才传：换掉装着的那一份（见 DesktopAppUpdateRequest）。 */
  installExternalClient: IpcInvokeDefinition<'external-clients:install', [tool: ExternalToolId, request?: DesktopAppUpdateRequest], ExternalClientStatus>
  /** 中止正在进行的客户端安装;Windows 上已经交给系统去装的那一步会被拒绝并给出原因。 */
  cancelExternalClientInstall: IpcInvokeDefinition<'external-clients:cancel-install', [tool: ExternalToolId], InstallCancelResult>
  /** 回打开以后还要客户知道的事（ExternalClientLaunchResult），没有就是空对象。 */
  launchExternalClient: IpcInvokeDefinition<'external-clients:launch', [tool: ExternalToolId], ExternalClientLaunchResult>
  /** Antigravity 命令行和桌面端装没装、设置是不是当前账号这条线路的（只看本机，不带密钥，I3）。 */
  inspectAntigravity: IpcInvokeDefinition<'antigravity:inspect', [], AntigravityStatus>
  /** 一键装命令行或桌面端，装好接着按需签密钥写设置；进度走 antigravity:install-progress。 */
  installAntigravity: IpcInvokeDefinition<'antigravity:install', [target: AntigravityTarget], AntigravityInstallResult>
  /** 写好设置再打开桌面端；开着的那一份拿不到这次的设置时不打开，回 closeFirst 请客户先关掉。 */
  openAntigravityDesktop: IpcInvokeDefinition<'antigravity:open-desktop', [], AntigravityDesktopLaunchResult>
  /** 写好设置，在选的文件夹里开一个终端跑 agy；workspace 缺省用记住的那个工作目录。 */
  openAntigravityCli: IpcInvokeDefinition<'antigravity:open-cli', [workspace?: string], void>
  /**
   * 首页 Antigravity 卡上的「切回官方账号 / 改用当前账号」：两张卡共用一份设置，一起切。official 撤掉星芒写的设置，
   * Antigravity 回到谷歌登录；account 按当前账号签一把写下去。回两张卡的新状态和一句提示（不带密钥，I3）。
   */
  switchAntigravitySource: IpcInvokeDefinition<'antigravity:switch-source', [target: AccountSourceTarget], AntigravitySourceSwitchResult>
  /**
   * 首页 Claude Desktop 卡上的一键切换：只改它登录页那个选择（官方登录 / 第三方），星芒那份配置留着。
   * 只有 Claude Desktop 支持；切回当前账号时那份用不上了回 reconnect，界面接着打开配置窗口。
   */
  switchExternalClientSource: IpcInvokeDefinition<
    'external-clients:switch-source',
    [tool: ExternalToolId, target: AccountSourceTarget],
    ExternalClientSourceSwitchResult
  >
  /**
   * 切回官方订阅账号；merge 恢复对应来源配置，reset 重建初始配置。
   * 两种方式均保留官方登录凭据和历史会话。省略 mode 沿用 merge。
   * 切回星芒走既有的 config:save,不另开通道。
   */
  switchToOfficialAccount: IpcInvokeDefinition<
    'config:switch-to-official-account',
    [provider: ProviderId, mode?: ConfigSavePayload['mode']],
    OfficialAccountSwitchResult
  >
  /**
   * 首页工具行的一键切换：自动备份 → 写配置（切到当前账号时挪开抢道的官方凭据）
   * → 连接自检 → 配置本身用不了就整体恢复。失败时抛出的中文原因直接上屏。
   */
  switchAccountSource: IpcInvokeDefinition<
    'config:switch-account-source',
    [provider: ProviderId, target: AccountSourceTarget],
    AccountSourceSwitchResult
  >
  /**
   * 首页「修好它」（提醒设置要修）：先备份，只把本软件写进这家配置、却指向旧位置的
   * 钩子与状态行改成这次的路径（这台电脑写不出来就收回），写完再查一遍。Key、模型和
   * 用户自己写的钩子不动。
   */
  repairCliHooks: IpcInvokeDefinition<'config:repair-cli-hooks', [provider: ProviderId], ConfigSaveResult>
  /**
   * 设置 › 工具管理「只让 Claude Code 改项目文件夹里的文件」（Fable 第二轮 Q6）。Claude Code 接着当前账号时
   * 当场改它 settings.json 里 permissions.blockWritesOutsideWorkingDirectories 这一项（只动星芒自己写的），
   * 再记下开关；别的情况只记开关，以后接当前账号写配置时补上。改配置失败就抛，开关不变。
   */
  setClaudeWriteBoundary: IpcInvokeDefinition<'config:set-claude-write-boundary', [enabled: boolean], ClaudeToggleResult>
  /**
   * 设置 › 工具管理「Claude Code 提交代码时不署名」（同类对比 备选 6）。同上：接着当前账号时当场在 settings.json 写
   * attribution = { commit: '', pr: '' }（关掉只撤星芒写的），再记下开关；别的情况只记开关。
   */
  setClaudeCommitAttribution: IpcInvokeDefinition<'config:set-claude-commit-attribution', [hidden: boolean], ClaudeToggleResult>
  /**
   * 设置 › 工具管理「给 AI 的长期嘱咐」（总单 Q4 C5）：把这段话写进 Claude Code、Codex、Grok 各自全局说明里星芒那一段
   * （标记外面客户自己写的不动，空字符串 = 拿掉那一段），再记进设置。三家各自的结果都回来，一家写不上不抛错；
   * 上次存下的那段话随 settings:get 的 standingInstructions 回来。
   */
  saveStandingInstructions: IpcInvokeDefinition<'config:save-standing-instructions', [text: string], StandingInstructionsSaveResult>
  /**
   * 切回官方账号后那一问（Fable 复查第一轮 3）的回答。ask：Claude Code 现在是官方账号的样子、还是「不逐条确认就执行」时，
   * 先备份，再只撤 permissions.defaultMode = bypassPermissions 和 skipDangerousModePermissionPrompt = true 这两项；
   * 配置这会儿又接着别的地址就抛错不改。keep：什么都不改。两种都记下问过了，以后不再问。
   */
  answerClaudeCommandConfirmation: IpcInvokeDefinition<
    'config:answer-claude-command-confirmation',
    [choice: ClaudeCommandConfirmationChoice],
    ClaudeCommandConfirmationResult
  >
  /**
   * 换账号把 Key 写进这些工具之后，看哪些还开着（Codex 连同桌面端），只对开着的
   * 提醒关掉重开。只读，不改任何东西；检测不出来的归到 unknown，不抛错。
   */
  inspectRunningTools: IpcInvokeDefinition<
    'tools:inspect-running',
    [providers: ProviderId[]],
    RunningToolsReport
  >
  /**
   * 打开工具前核对当前账号能用的模型，每个工具一天一次。Claude Code 的模型菜单顺手
   * 悄悄刷新；默认模型用不了时只报回来，换不换由用户点。核对不成一律 skipped，不抛错。
   */
  checkToolModels: IpcInvokeDefinition<'tools:check-models', [provider: ProviderId], ToolModelCheck>
  /**
   * 服务状态文件里的型号表（service-status.ts 的 cliModels），一次也没读到过是 null。配置窗口给工具挑默认型号
   * 也看它，跟登录自动配置挑的是同一个（#1154 附录）。只读、不带入参，不归哪个账号，所以不进账号那道闸。
   */
  getCliModelHints: IpcInvokeDefinition<'tools:cli-model-hints', [], CliModelHints | null>
  /**
   * 开机恢复账号后，给当前账号写过、但模板版本落后的工具配置补缺省项（用户写过的值不动）。
   * 失败只进日志，不抛错；返回真的改了文件的工具，首页据此说一次。工具可能正开着、这次没动的
   * 在 pending 里，渲染层隔一阵带 retry = true 再要一次，主进程只补那几样（第二十六批 E）。
   */
  fillToolTemplateDefaults: IpcInvokeDefinition<'config:fill-template-defaults', [retry?: boolean], ToolTemplateFillResult>
  listModels: IpcInvokeDefinition<'models:list', [apiKey: string], string[]>
  listConfiguredModels: IpcInvokeDefinition<'models:list-configured', [provider: ProviderId], string[]>
  /**
   * options 省略 = 弹目录选择器；createStarter = 不弹选择器，直接替用户新建一个项目文件夹；
   * 再带 firstOpen = 首页第一次点「打开」：记着的文件夹还在就用它，建不成时接着弹选择器。
   */
  chooseWorkspace: IpcInvokeDefinition<'workspace:choose', [options?: ChooseWorkspaceOptions], string | null>
  getRepositoryContext: IpcInvokeDefinition<'repository:get-context', [], RepositoryContext>
  installNodeRuntime: IpcInvokeDefinition<'runtime:install-node', [request?: NodeRuntimeInstallRequest], NodeRuntimeInstallResult>
  restartWindows: IpcInvokeDefinition<'runtime:restart-windows', [options?: WindowsRestartOptions], WindowsRestartResult>
  installPythonRuntime: IpcInvokeDefinition<'runtime:install-python', [], PythonRuntimeInstallResult>
  /** Windows 上按当前用户静默安装钉死版本的 Git for Windows；其余平台直接报错。 */
  installGitRuntime: IpcInvokeDefinition<'runtime:install-git', [], GitRuntimeInstallResult>
  /** version 省略时由主进程按已验证版本名单与设置决定装哪个版本(N1)。 */
  installCli: IpcInvokeDefinition<'cli:install', [provider: ProviderId, version?: string], void>
  /** 中止正在进行的安装或更新;已经走到写入工具目录那一步时会被拒绝并给出原因。 */
  cancelCliInstall: IpcInvokeDefinition<'cli:cancel-install', [provider: ProviderId], InstallCancelResult>
  /** options 省略 = 只卸载；reinstall = 「换成星芒装的」那一次，主进程先看盘够不够装回来再动手。 */
  uninstallCli: IpcInvokeDefinition<'cli:uninstall', [provider: ProviderId, options?: CliUninstallOptions], ToolUninstallResult>
  /**
   * 卸载框里的「帮我清理」（已知48）：只说是哪个工具。删哪几个文件由主进程按那次卸载自己记下的定，
   * 删之前逐个再核对；不收渲染层给的路径。
   */
  cleanUninstallLeftovers: IpcInvokeDefinition<'cli:clean-uninstall-leftovers', [provider: ProviderId], CliLeftoverCleanupResult>
  checkCliUpdate: IpcInvokeDefinition<'cli:check-update', [provider: ProviderId], CliStatus>
  getCodexSetupStatus: IpcInvokeDefinition<'setup:codex-status', [], CodexSetupStatus>
  /** request 同 installExternalClient，只有 Mac 上的更新才传。 */
  installCodexDesktop: IpcInvokeDefinition<'desktop:install-codex', [request?: DesktopAppUpdateRequest], CodexDesktopInstallResult>
  /**
   * Mac 拦住星芒换别家 App 时（「App 管理」没允许星芒），打开系统设置里那一页。地址写死在主进程；
   * 不是 Mac 返回 false。
   */
  openAppManagementSettings: IpcInvokeDefinition<'desktop:open-app-management-settings', [], boolean>
  /** 中止正在进行的安装或更新;已经开始装 MSIX 时会被拒绝并给出原因。 */
  cancelCodexDesktopInstall: IpcInvokeDefinition<'desktop:cancel-install-codex', [], InstallCancelResult>
  uninstallCodexDesktop: IpcInvokeDefinition<'desktop:uninstall-codex', [], ToolUninstallResult>
  /** Codex 桌面端打不开时的「重置 Codex」：只清它自己的应用数据，星芒写的连接设置不动。 */
  resetCodexDesktop: IpcInvokeDefinition<'desktop:reset-codex', [], void>
  checkCodexDesktopUpdate: IpcInvokeDefinition<'desktop:check-update-codex', [], DesktopAppStatus>
  /**
   * mode 省略 = 开新对话(旧行为);resumeLast 由主进程按工具映射成固定参数。
   * sessionId 只给 Codex、Claude Code、Grok CLI 的 resumeLast:那条记录自己的 id(`codex:<UUID>`,
   * `claude:` / `grok:` 加 64 位十六进制),主进程在记录里核对过、且就在 workspace 里,才按
   * 记录里读出的编号接;核对不上就不打开,报「未能找到所选对话」(#2375 R8),不再退回按目录找最近一条。
   */
  launchCli: IpcInvokeDefinition<
    'cli:launch',
    [provider: ProviderId, workspace: string, mode?: CliLaunchMode, sessionId?: string],
    CliLaunchResult
  >
  getCodexDesktopStatus: IpcInvokeDefinition<'desktop:codex-status', [], DesktopAppStatus>
  inspectCodexDesktopLocale: IpcInvokeDefinition<
    'desktop:codex-locale-status',
    [],
    CodexDesktopLocaleStatus
  >
  inspectCodexWorkspacePermissions: IpcInvokeDefinition<
    'desktop:codex-permissions-status',
    [],
    MainCodexWorkspacePermissionStatus
  >
  trustCodexWorkspace: IpcInvokeDefinition<
    'desktop:trust-workspace',
    [],
    MainCodexWorkspacePermissionWriteResult & { restarted: boolean }
  >
  setCodexDesktopLocale: IpcInvokeDefinition<
    'desktop:set-codex-locale',
    [locale: CodexDesktopLocale],
    CodexDesktopLocaleResult
  >
  launchCodexDesktop: IpcInvokeDefinition<
    'desktop:launch-codex',
    [mode: CodexDesktopLaunchMode],
    CodexDesktopLaunchResult
  >
  setWindowMode: IpcInvokeDefinition<'window:set-mode', [mode: AppWindowMode], void>
  setWindowTheme: IpcInvokeDefinition<'window:set-theme', [theme: AppTheme], void>
  getWindowCapabilities: IpcInvokeDefinition<'window:get-capabilities', [], WindowCapabilities>
  /** 界面手上有没有不能打断的事；加载后第一次报告也告诉主进程界面准备好了。 */
  reportWindowActivity: IpcInvokeDefinition<'window:report-activity', [activity: RendererActivity], void>
  /** 重开软件（显示方式要重开才生效）。true = 已经开始退出；用户在退出确认里点了返回则是 false。 */
  relaunchApp: IpcInvokeDefinition<'window:relaunch', [], boolean>
  /** Mac 上卸载星芒：收回写进工具里的提醒设置，再把星芒移到废纸篓并退出。 */
  uninstallApp: IpcInvokeDefinition<'window:uninstall-app', [request: AppUninstallRequest], AppUninstallResult>
  takeExternalDeepLink: IpcInvokeDefinition<'navigation:take-deep-link', [], ExternalDeepLink | null>
  openExternal: IpcInvokeDefinition<'external:open', [url: string], boolean>
  /** 系统代理连不上时，只让星芒自己改走直连试一次；电脑的代理设置不动。 */
  bypassBrokenProxy: IpcInvokeDefinition<'network:bypass-broken-proxy', [], ProxyBypassOutcome>
  /** 打开系统的代理设置或上网认证页；地址写死在主进程，渲染层只说要哪一个。 */
  openNetworkSettings: IpcInvokeDefinition<'network:open-settings', [kind: NetworkSettingsKind], boolean>
  getUpdateState: IpcInvokeDefinition<'update:get-state', [], UpdateSnapshot>
  runStartupUpdate: IpcInvokeDefinition<'update:startup', [], UpdateSnapshot>
  checkForUpdates: IpcInvokeDefinition<'update:check', [], UpdateSnapshot>
  downloadUpdate: IpcInvokeDefinition<'update:download', [options?: UpdateDownloadOptions], UpdateSnapshot>
  /**
   * postponed：还有工具在装或任务没做完，客户在主进程问的那一句里点了「继续安装」「等它做完」，这次没装新版本（已知31、D10）。
   * 缺省 = 已经交给安装程序（旧行为）。
   */
  installUpdate: IpcInvokeDefinition<'update:install', [options?: UpdateInstallOptions], { accepted: true; postponed?: true }>
  archiveSession: IpcInvokeDefinition<
    'sessions:archive',
    [sessionId: string],
    SessionMutationResult
  >
  restoreSession: IpcInvokeDefinition<
    'sessions:restore',
    [sessionId: string],
    SessionMutationResult
  >
  listProviderSessions: IpcInvokeDefinition<
    'provider-sessions:list',
    [query: MultiProviderSessionListQuery],
    MultiProviderSessionPage
  >
  getProviderSessionDetail: IpcInvokeDefinition<
    'provider-sessions:detail',
    [sessionId: string],
    MultiProviderSessionDetail
  >
  exportProviderSession: IpcInvokeDefinition<
    'provider-sessions:export',
    [sessionId: string],
    MultiProviderSessionExportResult | null
  >
  /** 入参只有会话 id：工作目录由主进程从记录里取，渲染层不传任意路径。 */
  openProviderSessionDirectory: IpcInvokeDefinition<
    'provider-sessions:open-directory',
    [sessionId: string],
    boolean
  >
  /** 彻底删除这台电脑上的一条记录。入参只有会话 id：要删的文件由主进程重新找出并校验。 */
  deleteProviderSession: IpcInvokeDefinition<
    'provider-sessions:delete',
    [sessionId: string],
    MultiProviderSessionDeleteResult
  >
  getSettings: IpcInvokeDefinition<'settings:get', [], AppSettingsV2>
  saveSettings: IpcInvokeDefinition<'settings:save', [settings: AppSettingsV2Update], AppSettingsV2>
  runDiagnostics: IpcInvokeDefinition<'diagnostics:run', [options?: DiagnosticsRunOptions], DiagnosticsReport>
  exportDiagnostics: IpcInvokeDefinition<'diagnostics:export', [], { outputPath: string } | null>
  getRuntimeLogs: IpcInvokeDefinition<'runtime-logs:list', [limit?: number], RuntimeLogSnapshot>
  getFeedbackReport: IpcInvokeDefinition<'runtime-logs:preview-feedback', [], FeedbackReportPreview>
  /**
   * 给预览里那份报告的标识 = 复制那份（过期了就地重生成）；不给 = 复制一份最新的；给留言 = 「复制给客服」，
   * 留言加现生成的报告由主进程拼好再复制（J1）。三种都只往剪贴板写反馈内容，不读剪贴板。
   */
  copyFeedbackReport: IpcInvokeDefinition<'runtime-logs:copy-feedback', [target?: string | FeedbackMessageCopyRequest | SupportTextCheckRequest], FeedbackReportCopyResult>
  exportFeedbackReport: IpcInvokeDefinition<'runtime-logs:export-feedback', [reportId?: string], FeedbackReportExportResult | null>
  /** 只认本次运行里导出过的文件路径（主进程记着），渲染层给别的路径会被拒。 */
  revealExportedFile: IpcInvokeDefinition<'exports:reveal-file', [filePath: string], boolean>
  openRuntimeLogDirectory: IpcInvokeDefinition<'runtime-logs:open-directory', [], boolean>
  clearRuntimeLogs: IpcInvokeDefinition<'runtime-logs:clear', [], void>
  reportRendererError: IpcInvokeDefinition<'runtime-logs:renderer-error', [payload: RendererErrorPayload], void>
  listBackups: IpcInvokeDefinition<'backups:list', [], ConfigBackupSummary[]>
  createBackup: IpcInvokeDefinition<'backups:create', [provider: ProviderId], ConfigBackupSummary>
  inspectBackup: IpcInvokeDefinition<'backups:inspect', [id: string], ConfigBackupPreview>
  restoreBackup: IpcInvokeDefinition<'backups:restore', [id: string], ConfigRestoreResult>
  deleteBackup: IpcInvokeDefinition<'backups:delete', [id: string], void>
  /**
   * 「设置 › 备份迁移 › 星芒占用的空间」的一行有多大。入参只是哪一行，要量的文件夹由主进程自己定，
   * 渲染层给不了路径（I5）。没算出来时 bytes 是 null，不抛错。
   */
  inspectStorageUsage: IpcInvokeDefinition<'storage:inspect', [part: StorageUsagePart], StorageUsagePartReport>
  /** 那张卡上的三个「清理」。同上，只认是哪一样，删什么、留什么由主进程按认得的文件名定（I8）。 */
  cleanStorage: IpcInvokeDefinition<'storage:clean', [target: StorageCleanTarget], StorageCleanResult>
  /**
   * 手机遥控 Codex 的微信扫码登录。二维码由主进程画成图片给过来，登录链接和机器人令牌都不过
   * IPC（I3）；令牌直接进底座的加密凭据存储。poll 等一轮长轮询（最多四十来秒）。
   */
  startWeixinRemoteLogin: IpcInvokeDefinition<'codex-remote:weixin-login-start', [], WeixinLoginSnapshot>
  pollWeixinRemoteLogin: IpcInvokeDefinition<'codex-remote:weixin-login-poll', [input: WeixinLoginPollInput], WeixinLoginSnapshot>
  cancelWeixinRemoteLogin: IpcInvokeDefinition<'codex-remote:weixin-login-cancel', [loginId: string], void>
  listMcpServers: IpcInvokeDefinition<'mcp:list', [], McpServer[]>
  addMcpServer: IpcInvokeDefinition<'mcp:add', [input: McpCreateInput], McpServer[]>
  removeMcpServer: IpcInvokeDefinition<'mcp:remove', [name: string], McpServer[]>
  loginMcpServer: IpcInvokeDefinition<'mcp:login', [name: string], McpServer[]>
  /** 停掉这个名称正在等浏览器授权的登录；被停的那次 mcp:login 照常回列表，不报错。没有在等的回 false。 */
  cancelMcpLogin: IpcInvokeDefinition<'mcp:cancel-login', [name: string], boolean>
  logoutMcpServer: IpcInvokeDefinition<'mcp:logout', [name: string], McpServer[]>
  listSkills: IpcInvokeDefinition<'skills:list', [], SkillItem[]>
  importSkill: IpcInvokeDefinition<'skills:import', [input: ImportSkillInput], SkillItem[]>
  /**
   * 技能「从压缩包导入」的「选择压缩包」：主进程弹原生选择框，把选中的 .zip 查完解到星芒自己的数据
   * 文件夹，交回技能那一层的位置，再照「从文件夹导入」那样逐家导入（那边的检查照旧再做一遍）。
   * 不收渲染层给的路径；取消返回 null，压缩包打不开、不安全、没有技能时报中文原因。
   */
  chooseSkillArchive: IpcInvokeDefinition<'skills:choose-archive', [], SkillArchiveExtraction | null>
  /**
   * 「从压缩包导入」的框关掉时（导入完、取消、换页面）：把解开的临时文件夹删掉。不收参数，只删星芒
   * 自己在那个文件夹里起名的那几份；各家导入都是复制，删了不影响已导入的技能。
   */
  discardSkillArchives: IpcInvokeDefinition<'skills:discard-archives', [], void>
  toggleSkill: IpcInvokeDefinition<
    'skills:toggle',
    [skillPath: string, enabled: boolean],
    { skills: SkillItem[]; rewriteNotice?: string }
  >
  uninstallSkill: IpcInvokeDefinition<
    'skills:uninstall',
    [skillPath: string],
    { skills: SkillItem[]; trashPath: string }
  >
  listPlugins: IpcInvokeDefinition<'plugins:list', [], PluginCatalog>
  addPlugin: IpcInvokeDefinition<'plugins:add', [selector: string], PluginCatalog>
  removePlugin: IpcInvokeDefinition<'plugins:remove', [selector: string], PluginCatalog>
  togglePlugin: IpcInvokeDefinition<
    'plugins:toggle',
    [selector: string, enabled: boolean],
    PluginCatalog
  >
  addMarketplace: IpcInvokeDefinition<
    'marketplaces:add',
    [input: AddMarketplaceInput],
    PluginCatalog
  >
  upgradeMarketplace: IpcInvokeDefinition<'marketplaces:upgrade', [name?: string], PluginCatalog>
  removeMarketplace: IpcInvokeDefinition<'marketplaces:remove', [name: string], PluginCatalog>
  listProviderExtensions: IpcInvokeDefinition<
    'extensions:list',
    [provider: ProviderId],
    ProviderExtensionsSnapshot
  >
  mutateProviderExtension: IpcInvokeDefinition<
    'extensions:mutate',
    [input: ProviderExtensionMutation],
    ProviderExtensionsSnapshot
  >
  ensureProviderMarketplace: IpcInvokeDefinition<
    'extensions:ensure-marketplace',
    [provider: ProviderId],
    ProviderExtensionsSnapshot
  >
  checkProviderMcpHealth: IpcInvokeDefinition<
    'extensions:check-mcp-health',
    [provider: ProviderId],
    ProviderMcpHealthReport
  >
  /** 外接工具页「也装到别的工具」（同类对比 备选 5），一次装一个工具。只认 Claude Code、Codex 全局那份里的连接。 */
  copyMcpToTool: IpcInvokeDefinition<'extensions:copy-mcp', [input: McpCopyInput], void>
  getAccountStatus: IpcInvokeDefinition<'account:get-status', [siteId?: AccountSiteId], AccountStatus>
  getAccountNotice: IpcInvokeDefinition<'account:get-notice', [mode?: import('./relay-backend').RelayNoticeReadMode], import('./relay-backend').RelayNotice | null>
  /**
   * 公告里官网自己的图：主进程下好换成 data: 地址交回（决定单 D89 a），页面的安全设置不放网上图片。只认当前账号
   * 那个站官网的 https 地址，下不下来就抛错，页面照旧显示「[图片：说明]」。
   */
  getAccountNoticeImage: IpcInvokeDefinition<'account:get-notice-image', [url: string], string>
  markAccountNoticeRead: IpcInvokeDefinition<'account:mark-notice-read', [id: string, entryId: string], void>
  syncLocalNoticeReads: IpcInvokeDefinition<'account:sync-local-notice-reads', [scope: string, ids: string[]], string[]>
  getAccelerationState: IpcInvokeDefinition<'acceleration:get-state', [scope: string], import('./acceleration-contract').AccelerationState>
  listAccelerationLines: IpcInvokeDefinition<'acceleration:list-lines', [scope: string], import('./acceleration-contract').AccelerationLine[]>
  pingAccelerationLine: IpcInvokeDefinition<'acceleration:ping-line', [scope: string, lineId: string], import('./acceleration-contract').AccelerationLine>
  startAcceleration: IpcInvokeDefinition<'acceleration:start', [scope: string, mode: import('./acceleration-contract').AccelerationMode, lineId?: string, ignoreConflicts?: boolean], import('./acceleration-contract').AccelerationState>
  stopAcceleration: IpcInvokeDefinition<'acceleration:stop', [scope: string], import('./acceleration-contract').AccelerationState>
  redeemAccelerationCode: IpcInvokeDefinition<'acceleration:redeem-code', [scope: string, code: string], import('./acceleration-contract').AccelerationRedemptionResult>
  getAccelerationPreference: IpcInvokeDefinition<'acceleration:get-preference', [scope: string], import('./acceleration-contract').AccelerationPreference>
  saveAccelerationPreference: IpcInvokeDefinition<'acceleration:save-preference', [scope: string, update: import('./acceleration-contract').AccelerationPreferenceUpdate], import('./acceleration-contract').AccelerationPreference>
  recheckAccelerationBundle: IpcInvokeDefinition<'acceleration:recheck-bundle', [], import('./acceleration-contract').AccelerationBundleCheck>
  getLegalDocument: IpcInvokeDefinition<'account:get-legal-document', [kind: LegalDocumentKind, siteId?: AccountSiteId], LegalDocument>
  loginAccount: IpcInvokeDefinition<'account:login', [input: AccountLoginInput], AccountLoginResult>
  submitTwoFactorCode: IpcInvokeDefinition<'account:submit-two-factor-code', [code: string], AccountLoginResult>
  logoutAccount: IpcInvokeDefinition<'account:logout', [], void>
  getAccountSession: IpcInvokeDefinition<'account:get-session', [], AccountSessionState>
  listSavedAccounts: IpcInvokeDefinition<'account:list-saved', [], SavedAccount[]>
  switchSavedAccount: IpcInvokeDefinition<'account:switch-saved', [id: string], AccountSessionState>
  removeSavedAccount: IpcInvokeDefinition<'account:remove-saved', [id: string], void>
  getAccountBalance: IpcInvokeDefinition<'account:get-balance', [], AccountBalance>
  getAccountTopupInfo: IpcInvokeDefinition<'account:get-topup-info', [], AccountTopupInfo>
  quoteAccountTopupAmount: IpcInvokeDefinition<
    'account:quote-topup',
    [input: AccountTopupAmountInput],
    AccountTopupAmountQuote
  >
  createAccountTopupPayment: IpcInvokeDefinition<
    'account:create-topup-payment',
    [input: AccountTopupPaymentInput],
    AccountTopupPaymentResult | { opened: false; tradeNo: null }
  >
  closeAccountPaymentWindow: IpcInvokeDefinition<'account:close-payment-window', [], void>
  // 「我的订单」的「开发票」：主进程按当前账号打开开票窗口（invoice-portal-window.ts），入参为空，地址和账号都不经渲染层。
  openAccountInvoicePortal: IpcInvokeDefinition<'account:open-invoice-portal', [], void>
  getAccountTopupOrders: IpcInvokeDefinition<
    'account:list-topup-orders',
    [input: AccountTopupOrdersQuery],
    AccountTopupOrdersPage
  >
  redeemAccountTopupCode: IpcInvokeDefinition<
    'account:redeem-topup-code',
    [code: string],
    AccountRedemptionResult
  >
  transferAccountAffiliateQuota: IpcInvokeDefinition<
    'account:transfer-affiliate-quota',
    [input: AccountAffiliateTransferInput],
    void
  >
  getAccountSubscriptionPlans: IpcInvokeDefinition<
    'account:list-subscription-plans',
    [],
    AccountSubscriptionPlan[]
  >
  getAccountSubscriptionSelf: IpcInvokeDefinition<
    'account:get-subscription-self',
    [],
    AccountSubscriptionSelf
  >
  updateAccountSubscriptionPreference: IpcInvokeDefinition<
    'account:update-subscription-preference',
    [preference: AccountSubscriptionBillingPreference],
    AccountSubscriptionBillingPreference
  >
  createAccountSubscriptionPayment: IpcInvokeDefinition<
    'account:create-subscription-payment',
    [input: AccountSubscriptionPaymentInput],
    AccountSubscriptionPaymentResult
  >
  purchaseAccountSubscriptionWithBalance: IpcInvokeDefinition<
    'account:purchase-subscription-balance',
    [planId: number],
    AccountSubscriptionPurchaseResult
  >
  syncManagedCliKeys: IpcInvokeDefinition<'account:sync-managed-cli-keys', [], AccountManagedCliKeysResult>
  updateImageSkill: IpcInvokeDefinition<'account:update-image-skill', [], AccountImageSkillUpdateResult>
  configureManagedCliKeys: IpcInvokeDefinition<
    'account:configure-managed-clis',
    [input: AccountManagedCliConfigurationInput],
    AccountManagedCliConfigurationResult
  >
  registerAccount: IpcInvokeDefinition<'account:register', [input: AccountRegisterInput], void>
  sendVerificationCode: IpcInvokeDefinition<'account:send-verification-code', [email: string], void>
  sendPasswordResetCode: IpcInvokeDefinition<'account:send-reset-code', [email: string, siteId?: AccountSiteId], void>
  resetPassword: IpcInvokeDefinition<
    'account:reset-password',
    [input: AccountResetPasswordInput, siteId?: AccountSiteId],
    AccountResetPasswordResult
  >
  getAccountProfile: IpcInvokeDefinition<'account:get-profile', [], AccountProfileDetail>
  updateAccountDisplayName: IpcInvokeDefinition<
    'account:update-display-name',
    [input: AccountDisplayNameUpdateInput],
    AccountProfileUpdateResult
  >
  getAccountUsage: IpcInvokeDefinition<
    'account:get-usage',
    [input: AccountUsageQuery],
    AccountUsagePage
  >
  /**
   * 第二个参数是「替哪个账号查的」（写法同 accountScope）：给了，主进程先核对当前账号就是它，
   * 不是就报「账号刚切换过」。首页近 7 天的柱子按账号记在本机，靠它保证记下的是这个账号的数（D11）。
   */
  getAccountDashboard: IpcInvokeDefinition<
    'account:get-dashboard',
    [input: AccountDashboardQuery, expectedAccountScope?: string],
    AccountDashboardData
  >
  getAccountTasks: IpcInvokeDefinition<
    'account:get-tasks',
    [input: AccountTaskQuery],
    AccountTaskPage
  >
  getAccountKeys: IpcInvokeDefinition<'account:list-keys', [input: AccountKeysQuery], AccountKeysPage>
  getAccountUsableGroups: IpcInvokeDefinition<'account:list-groups', [], AccountUsableGroup[]>
  /** 用量账单的价格表；没有按型号价目的账号（历史账号）回 null。 */
  getAccountPriceList: IpcInvokeDefinition<'account:get-price-list', [], AccountPriceList | null>
  revokeAccountKey: IpcInvokeDefinition<'account:revoke-key', [id: number], void>
  /** 密钥管理的「启用」：把停用、到期、额度用完的那把重新打开。只有星芒账号有，历史账号不显示这颗按钮。 */
  enableAccountKey: IpcInvokeDefinition<'account:enable-key', [id: number], void>
  copyAccountKey: IpcInvokeDefinition<'account:copy-key', [id: number], void>
  /** 找回密码后复制新密码：走主进程写剪贴板，60 秒后自动清掉。 */
  copyResetPassword: IpcInvokeDefinition<'account:copy-reset-password', [password: string], void>
  revealAccountKey: IpcInvokeDefinition<'account:reveal-key', [id: number], string>
  listAccountKeyModels: IpcInvokeDefinition<'account:list-key-models', [id: number], string[]>
  saveConfigWithAccountKey: IpcInvokeDefinition<
    'account:configure-cli-with-key',
    [input: AccountKeyCliConfigurationInput],
    ConfigSaveResult
  >
  changeAccountPassword: IpcInvokeDefinition<
    'account:change-password',
    [input: AccountChangePasswordInput],
    AccountChangePasswordResult
  >
  getAccountLoginSessions: IpcInvokeDefinition<
    'account:list-login-sessions',
    [],
    AccountLoginSession[]
  >
  revokeAccountLoginSession: IpcInvokeDefinition<
    'account:revoke-login-session',
    [sid: string],
    AccountRevokeLoginSessionResult
  >
  revokeOtherAccountLoginSessions: IpcInvokeDefinition<
    'account:revoke-other-login-sessions',
    [],
    AccountRevokeOtherLoginSessionsResult
  >
  openCanvasWindow: IpcInvokeDefinition<'canvas:open', [], void>
  /** 「创作」左边那一列要的画布项目：当前账号没归档的那些，只回编号、名字和最后改动的时间。 */
  listCanvasProjects: IpcInvokeDefinition<'canvas:list-projects', [], CanvasProjectListEntry[]>
  /** 「创作 › 作品库」的一页：当前账号做过的图片和视频（融合第 3 步）。只回编号、时间、名字和描述，不回文件内容和路径。 */
  listAiLibrary: IpcInvokeDefinition<'library:list', [input: AiLibraryListInput], AiLibraryPage>
  /**
   * 把画布窗口开在这个项目上。编号先在当前账号的项目里认过才用；画布开着别的项目时先走它自己的关闭确认，
   * 客户在那里选了留下就回 false。
   */
  openCanvasProject: IpcInvokeDefinition<'canvas:open-project', [projectId: string], boolean>
  /**
   * 「添加到画布」：把当前账号的一张图抄一份进他选的画布项目的素材库（或先新建一个项目）。图片编号和项目编号都在主进程
   * 按当前账号认过才用；回项目的编号和名字，不回路径。
   */
  addImageToCanvasProject: IpcInvokeDefinition<'canvas:add-project-image', [input: CanvasProjectImageInput], CanvasProjectImageResult>
  /**
   * 「添加到画布」（支持图片、视频、音频）：按媒体类型经各自受控资产库核验归属、魔数与大小后抄进所选画布项目
   * （或先新建项目），不收不回任何路径，仅主窗口单向调用（I15）。
   */
  addMediaToCanvasProject: IpcInvokeDefinition<'canvas:add-project-media', [input: CanvasProjectMediaInput], CanvasProjectMediaResult>
  /** 将指定 video-studio 工程无损转存为画布项目并在创作工坊中打开（绝不删改原工程）。 */
  openVideoProjectInCanvas: IpcInvokeDefinition<'canvas:open-video-project', [input: OpenVideoProjectInCanvasInput], OpenVideoProjectInCanvasResult>
  /**
   * 「创作」左栏的「新建画布」：在「文档 › 星芒画布」里给当前账号建一个空白画布项目。不收参数，名字和位置都由主进程定；
   * 回编号和名字，不回路径。打开它走 canvas:open-project。
   */
  createCanvasProject: IpcInvokeDefinition<'canvas:create-project', [], CanvasProjectCreated>
  getRememberedAccountLogin: IpcInvokeDefinition<'account:get-remembered-login', [siteId?: AccountSiteId], RememberedAccountLogin | null>
  setRememberedAccountLogin: IpcInvokeDefinition<'account:set-remembered-login', [input: RememberedAccountLogin | null, siteId?: AccountSiteId], void>
  createAccountKey: IpcInvokeDefinition<'account:create-key', [input: AccountKeyCreateInput], void>
  updateAccountKey: IpcInvokeDefinition<'account:update-key', [input: AccountKeyUpdateInput], void>
  listAiChatGroups: IpcInvokeDefinition<'chat:list-groups', [], AiChatGroupSummary[]>
  prepareAiChatGroup: IpcInvokeDefinition<'chat:prepare-group', [group: string], AiChatPreparedGroup>
  startAiChat: IpcInvokeDefinition<'chat:start', [input: AiChatStartInput], { requestId: string; accepted: true }>
  generateAiImage: IpcInvokeDefinition<'chat:generate-image', [input: AiChatImageInput], AiChatAsset[]>
  /** 出图扣过费、照链接没下下来时，按这次出图的请求号再下一次；链接只在主进程里，不过来。 */
  retryAiImageDownload: IpcInvokeDefinition<'chat:retry-image-download', [requestId: string], AiChatAsset[]>
  cancelAiChat: IpcInvokeDefinition<'chat:cancel', [requestId: string], AiChatCancelResult>
  copyAiChatAsset: IpcInvokeDefinition<'chat:copy-asset', [assetId: string], void>
  saveAiChatAsset: IpcInvokeDefinition<'chat:save-asset', [assetId: string], { saved: boolean }>
  showAiChatAssetMenu: IpcInvokeDefinition<'chat:asset-menu', [assetId: string], void>
  /** 在本机把这张图放大变清晰，另存进作品库（AI 作品文件夹），原图不动；交回新存的那一张。 */
  upscaleAiChatAsset: IpcInvokeDefinition<'chat:upscale-asset', [input: AiChatUpscaleInput], AiChatAsset>
  pickAiChatImages: IpcInvokeDefinition<'chat:pick-images', [remaining: number], AiChatAsset[]>
  /** Ctrl+V 贴图：剪贴板里的截图，没有截图时是在文件夹里复制的图片文件；remaining 是这条消息还能加几张。 */
  pasteAiChatImage: IpcInvokeDefinition<'chat:paste-image', [remaining: number], AiChatAsset[]>
  /** 系统选文件框选文字类文件，读出来的字交回去；remainingChars 是这条消息还能放多少字。 */
  pickAiChatTextFiles: IpcInvokeDefinition<'chat:pick-text-files', [remainingFiles: number, remainingChars: number], AiChatTextFile[]>
  /** 视频剪辑「一句话出片」：文字型号把想法拆成几个镜头。停下用 video:cancel，同一个请求标识。 */
  planVideoStudio: IpcInvokeDefinition<'video-studio:plan', [input: VideoStudioPlanInput], VideoStudioPlan>
  /** 出一段视频，等到存进作品库才回；途中的进度走 onAiVideoProgress。 */
  generateAiVideo: IpcInvokeDefinition<'video:generate', [input: AiVideoGenerateInput], AiVideoClip>
  /**
   * 视频剪辑页重开以后，按镜头上记着的请求号把那一段接回来：还在出就等它出完（进度照样走 onAiVideoProgress），
   * 已经出完就直接回片段；没有这一单（没交出去、服务端说失败了）回 null。只查不提交，停下同样用 video:cancel。
   */
  resumeAiVideo: IpcInvokeDefinition<'video:resume', [requestId: string], AiVideoClip | null>
  /** 停下 video:generate、video:resume 或 video-studio:plan。已经交给服务端的视频照样生成、照样扣费（mayStillComplete）。 */
  cancelAiVideo: IpcInvokeDefinition<'video:cancel', [requestId: string], AiChatCancelResult>
  /** 作品库里一段视频的全部字节，给页面拼片用。 */
  readAiVideoClip: IpcInvokeDefinition<'video:read-clip', [assetId: string], Uint8Array>
  /** 作品库里一段视频的分片流读（或仅探总字节与 MIME），突破整包 IPC 内存墙。 */
  readAiVideoClipRange: IpcInvokeDefinition<'video:read-clip-range', [input: AiAssetRangeReadInput], AiAssetRangeReadResult>
  /** 页面拼好的 MP4 存进作品库。 */
  storeVideoStudioExport: IpcInvokeDefinition<'video-studio:store-export', [bytes: Uint8Array], AiVideoClip>
  /** 打开一次受控的流式成片写入会话（独占临时文件），供按片落盘使用。 */
  beginVideoStudioExport: IpcInvokeDefinition<'video-studio:begin-export', [], VideoStudioBeginExportResult>
  /** 向流式成片会话的指定字节偏移写入一片数据（<= 4 MB）。 */
  writeVideoStudioExportChunk: IpcInvokeDefinition<'video-studio:write-export-chunk', [input: VideoStudioWriteExportChunkRequest], VideoStudioWriteExportChunkResult>
  /** 流式核验 MP4 盒结构并原子落盘入库，返回成片元数据。 */
  finishVideoStudioExport: IpcInvokeDefinition<'video-studio:finish-export', [sessionId: string], AiVideoClip>
  /** 主动中止并清理一个未完成的流式成片写入会话与临时文件。 */
  abortVideoStudioExport: IpcInvokeDefinition<'video-studio:abort-export', [sessionId: string], VideoStudioAbortExportResult>
  /** 弹系统对话框选一首歌当配乐，存进作品库；点了取消回 null。路径不出主进程。 */
  pickVideoStudioMusic: IpcInvokeDefinition<'video-studio:pick-music', [], VideoStudioMusic | null>
  /** 作品库里配乐那首歌的全部字节，给页面拼片用。 */
  readVideoStudioMusic: IpcInvokeDefinition<'video-studio:read-music', [assetId: string], Uint8Array>
  /** 作品库里配乐那首歌的分片流读（或仅探总字节与 MIME）。 */
  readVideoStudioMusicRange: IpcInvokeDefinition<'video-studio:read-music-range', [input: AiAssetRangeReadInput], AiAssetRangeReadResult>
  /** 用电脑上默认的播放器打开作品库里的一段视频。 */
  openAiVideo: IpcInvokeDefinition<'video:open', [assetId: string], void>
  /** suggestedName：系统对话框里默认的文件名（视频剪辑页传片名），主进程洗成干净的文件名再用。 */
  saveAiVideo: IpcInvokeDefinition<'video:save-as', [assetId: string, suggestedName?: string], { saved: boolean }>
  /** 这个账号存着的视频（分镜、设置、片段编号），一条一个文件（总单 #79）。 */
  readVideoStudioProjects: IpcInvokeDefinition<'video-studio:read-projects', [scope: string], VideoStudioProjectsSnapshot>
  writeVideoStudioProjects: IpcInvokeDefinition<'video-studio:write-projects', [input: VideoStudioProjectsWrite], void>
  readAiChatHistory: IpcInvokeDefinition<'chat-history:read', [scope: string], AiChatHistorySnapshot>
  writeAiChatHistory: IpcInvokeDefinition<'chat-history:write', [input: AiChatHistoryWrite], void>
  /** 聊天页把退出前那一次存完了（不管存没存成），回 onAiChatHistoryFlushRequested 给的编号。 */
  confirmAiChatHistoryFlushed: IpcInvokeDefinition<'chat-history:flushed', [requestId: string], void>
  exportAiChatConversation: IpcInvokeDefinition<'chat-history:export-text', [input: ChatConversationExportInput], { outputPath: string } | null>
  exportAppData: IpcInvokeDefinition<'data-transfer:export', [input: DataTransferExportInput], DataTransferExportResult | null>
  importAppData: IpcInvokeDefinition<'data-transfer:import', [], DataTransferImportPreview | null>
  /** 导出前问一句带不带作品时报的数（「搬作品改」）；没登录是 null。 */
  inspectAppWorks: IpcInvokeDefinition<'data-transfer:inspect-works', [], DataTransferWorksSummary | null>
  /**
   * 把刚才 data-transfer:import 选的那份文件旁边的作品导进当前账号的作品库。token 是那一次给的；文件路径
   * 留在主进程，渲染层交不进别的位置。本机已有的同名作品不覆盖。
   */
  importAppWorks: IpcInvokeDefinition<'data-transfer:import-works', [token: string], DataTransferWorksImportResult>
  /**
   * 连接自检：用该工具配置文件里真正写着的 Key、服务地址和模型，向星芒服务
   * 发一次最小请求，把失败归到网络 / 密钥 / 额度 / 分组 / 模型 / 协议中的
   * 一层；没配过的工具归到「未配置」，不算失败。diagnostics:run 的
   * XINGMANG_NETWORK 只读一次不用登录的状态接口，证明网络通不证明能用，所以这条单独成通道、
   * 只在用户点按钮时才跑。一次调用只测一个工具，结果页按工具各调一次。
   */
  checkProviderConnection: IpcInvokeDefinition<
    'diagnostics:check-connection',
    [provider: ProviderId],
    ConnectionCheckResult
  >
  /**
   * 「Codex 干活检查」：会花当前账号一点额度，所以只有用户勾选确认后才发两次
   * Responses 请求（第一次让模型调用无副作用的测试工具，第二次把结果交回去）。
   * 本通道不在配置保存、账号切换或普通连接自检中调用。
   */
  probeCodexResponses: IpcInvokeDefinition<
    'diagnostics:probe-codex-responses',
    [acknowledgeBilling: true, expectedAccountScope: string],
    ConnectionProbeReport
  >
  /**
   * 外部客户端（WorkBuddy / Claude Desktop）的连接自检。与上面那条
   * 分成两条通道而不是合成一个联合入参：这一条的密钥来自客户端自己的配置文件、
   * 由主进程读出，渲染层既给不了也不该给（I3）；结论形状相同，身份换成客户端 id。
   */
  checkExternalClientConnection: IpcInvokeDefinition<
    'diagnostics:check-external-connection',
    [tool: ExternalToolId],
    ExternalClientCheckResult
  >
  getAccountKeyOptions: IpcInvokeDefinition<'account:get-key-options', [provider: ProviderId], AccountKeyOptions>
  /**
   * 检查页「清掉这条旧设置」：只删当前 Windows 账号下指向没开的本机代理的那几条，
   * 不碰整台电脑那一份、不提权。没有入参：清哪几条由主进程在点的那一刻重新读、重新试连来定。
   */
  clearStaleProxySettings: IpcInvokeDefinition<'diagnostics:clear-stale-proxy', [], StaleProxyClearResult>
  /**
   * 开机那张「电脑中的代理设置已失效」提示：本进程环境里指向没开的本机代理的那个端口，没有为 null。
   * 没有入参；只读本进程环境、试连本机端口，不起子进程，只交端口不交原值。
   */
  getClosedProxyHint: IpcInvokeDefinition<'diagnostics:closed-proxy-hint', [], ClosedProxyHint | null>
  /**
   * 检查页「打开文件夹」：「文档」不让写时，新项目或 AI 作品改放的那个文件夹。
   * 入参只是「哪一个」，路径由主进程自己算（I5）。返回 false = 没打开。
   */
  openDiagnosticFolder: IpcInvokeDefinition<'diagnostics:open-folder', [target: DiagnosticFolderTarget], boolean>
  /**
   * 检查页里两颗「点这里就好」：挪开 Codex 文件夹里那份额外设置，或删掉当前 Windows
   * 账号下盖过当前账号的工具地址、密钥。入参只是「哪一种」，要动的文件和名字由主进程
   * 在点的那一刻自己算（I5）。
   */
  fixDiagnostic: IpcInvokeDefinition<'diagnostics:fix', [kind: DiagnosticFixKind], DiagnosticFixResult>
  /**
   * 外接工具精选里「允许 AI 读写的文件夹」那一项的「选择文件夹」：弹原生选择框，
   * 返回用户选的文件夹，取消返回 null。选到的路径照旧随添加请求过主进程的参数校验。
   */
  chooseExtensionDirectory: IpcInvokeDefinition<'extensions:choose-directory', [], string | null>
  /** 手机遥控 Codex：飞书、微信这些渠道的开关、配对、绑定的人，和 Codex 在哪个文件夹里干活。 */
  getCodexRemoteState: IpcInvokeDefinition<'codex-remote:get-state', [], CodexRemoteSnapshot>
  setCodexRemoteChannelEnabled: IpcInvokeDefinition<'codex-remote:set-channel-enabled', [channel: RemoteChannelId, enabled: boolean], CodexRemoteSnapshot>
  /** 卡片上的「重新连接」：开着的渠道断开重连一次，凭据和绑定的人不动；没开着就原样交回现在的状态。 */
  reconnectCodexRemoteChannel: IpcInvokeDefinition<'codex-remote:reconnect', [channel: RemoteChannelId], CodexRemoteSnapshot>
  /** 「打开星芒时自动打开遥控」（YF-9，默认关）：只记下来，不当场开关渠道。 */
  setCodexRemoteAutoStart: IpcInvokeDefinition<'codex-remote:set-auto-start', [enabled: boolean], CodexRemoteSnapshot>
  /** 「多久没消息就自动关」（YF-10）：4 / 12 小时，null = 不自动关（缺省）。开着的渠道当场按新时长重新起算。 */
  setCodexRemoteIdleClose: IpcInvokeDefinition<'codex-remote:set-idle-close', [hours: RemoteIdleCloseHours | null], CodexRemoteSnapshot>
  /** 「手机端使用的模型」：null = 跟电脑上的 Codex 一样。 */
  setCodexRemoteModel: IpcInvokeDefinition<'codex-remote:set-model', [model: string | null], CodexRemoteSnapshot>
  /** 「权限」两档：default（缺省，跟电脑上的 Codex 一样）或 readOnly。只记下来，手机上下一句交给 Codex 时用上。 */
  setCodexRemotePermission: IpcInvokeDefinition<'codex-remote:set-permission', [permission: RemotePermission], CodexRemoteSnapshot>
  /** 「选择对话」：本机 Codex 最近的对话。读不出来时报错（「无法读取对话列表，请稍后重试。」）。 */
  listCodexRemoteConversations: IpcInvokeDefinition<'codex-remote:list-conversations', [], CodexRemoteConversationList>
  /** 选好「手机端的对话」：null = 新对话；别的只收上一次列出来的那段的编号。 */
  chooseCodexRemoteConversation: IpcInvokeDefinition<'codex-remote:choose-conversation', [conversationId: string | null], CodexRemoteSnapshot>
  /** 卡片「最近一次」的「停下这一轮」（YF-13）：跟手机上发「停止」一样，手机上也收到「已停止。」。 */
  stopCodexRemoteTurn: IpcInvokeDefinition<'codex-remote:stop-turn', [], CodexRemoteSnapshot>
  /** 卡片「最近一次」的「都拒绝」（YF-13）：等着同意的一条条拒绝，跟手机上点「拒绝」一样；这一轮不停。 */
  declineCodexRemoteApprovals: IpcInvokeDefinition<'codex-remote:decline-approvals', [], CodexRemoteSnapshot>
  /** 弹系统的选文件夹窗口，选的加进单子（YF-19，最多 5 个；还没有正在用的就用它）；客户取消了就原样交回现在的状态。 */
  chooseCodexRemoteWorkspace: IpcInvokeDefinition<'codex-remote:choose-workspace', [], CodexRemoteSnapshot>
  /** 「用这个」（YF-19）：folder 是快照 workspaces 里的那串字，主进程只认单子上有的。 */
  useCodexRemoteWorkspace: IpcInvokeDefinition<'codex-remote:use-workspace', [folder: string], CodexRemoteSnapshot>
  /** 「移除」（YF-19）：同上，正在用的那个不能移除。 */
  removeCodexRemoteWorkspace: IpcInvokeDefinition<'codex-remote:remove-workspace', [folder: string], CodexRemoteSnapshot>
  startCodexRemotePairing: IpcInvokeDefinition<'codex-remote:start-pairing', [channel: RemoteChannelId], CodexRemoteSnapshot>
  cancelCodexRemotePairing: IpcInvokeDefinition<'codex-remote:cancel-pairing', [channel: RemoteChannelId], CodexRemoteSnapshot>
  unbindCodexRemotePeer: IpcInvokeDefinition<'codex-remote:unbind', [channel: RemoteChannelId], CodexRemoteSnapshot>
  clearCodexRemoteCredentials: IpcInvokeDefinition<'codex-remote:clear-credentials', [channel: RemoteChannelId], CodexRemoteSnapshot>
  /** 入参带着 App Secret：只走这一条，成功不记日志（I3、I13）；主进程先拿它去飞书验一遍再存。 */
  saveCodexRemoteFeishuCredentials: IpcInvokeDefinition<'codex-remote:save-feishu-credentials', [request: CodexRemoteFeishuCredentialRequest], CodexRemoteSnapshot>
  /** 读取隔离的 Orca 工作台挂载与助手进程状态（租户路径已脱敏）。 */
  getWorkbenchState: IpcInvokeDefinition<'workbench:get-state', [], WorkbenchStateSnapshot>
  /** 当工作台子包恢复或重试挂载时触发重挂载。 */
  retryWorkbenchMount: IpcInvokeDefinition<'workbench:retry-mount', [], WorkbenchStateSnapshot>
  /** 对隔离的 Orca 工作台助手进程发起只读存活与去云拦截状态探测。 */
  pingWorkbench: IpcInvokeDefinition<'workbench:ping', [], WorkbenchPingResult>
}

export interface CodexRemoteFeishuCredentialRequest {
  appId: string
  appSecret: string
}

export interface XingmangEventContract {
  onExternalClientInstallProgress: IpcEventDefinition<'external-clients:install-progress', ExternalClientInstallProgress>
  /** 点「打开」以后替它准备的进度（Windows 上替 Claude Desktop 放 Claude Code 程序），只发给点了「打开」的那个窗口。 */
  onExternalClientLaunchProgress: IpcEventDefinition<'external-clients:launch-progress', ExternalClientLaunchProgress>
  /** Antigravity 一键安装的进度，只发给点了安装的那个窗口。 */
  onAntigravityInstallProgress: IpcEventDefinition<'antigravity:install-progress', AntigravityProgress>
  /**
   * 换账号、换线路以后主进程替 Antigravity 改完了设置（antigravity-service.ts 的 follow）。载荷为空：界面只重读
   * 那两张卡，不借线路那一声，免得把三个外部客户端再检测一遍（复查 A 第 2 轮第 2 条）。
   */
  onAntigravitySettingsFollowed: IpcEventDefinition<'antigravity:settings-followed', undefined>
  /**
   * 主进程在后台核完外部客户端、有话要首页说或者改了它的配置（开机核 Claude Desktop 的型号菜单，0.2.27 复查 L1）。
   * 载荷为空：界面只重读客户端那一栏，不强制重新盘点本机。
   */
  onExternalClientsChanged: IpcEventDefinition<'external-clients:changed', undefined>
  onAccountSessionChanged: IpcEventDefinition<'account:session-changed', AccountSessionState>
  onAccountUsageChanged: IpcEventDefinition<'account:usage-changed', AccountUsageChangedEvent>
  /** 本机账号存储被重建。载荷为空：备份文件名与账号内容都不跨 IPC。 */
  onAccountVaultRecovered: IpcEventDefinition<'account:vault-recovered', undefined>
  onNavigate: IpcEventDefinition<'navigation:open-page', RendererNavigationTarget>
  onExternalDeepLink: IpcEventDefinition<'navigation:deep-link-pending', undefined>
  onLaunchTool: IpcEventDefinition<'window:launch-tool', ProviderId | 'codexDesktop'>
  /**
   * Mac「显示」菜单里点了实际大小、放大、缩小，当时在前面的是主窗口（深查 TR-3）。界面照键盘那条路
   * 改「界面缩放」设置：会存、设置页跟着变，不再用 Chromium 自带的缩放。
   */
  onUiScaleShortcut: IpcEventDefinition<'window:ui-scale-shortcut', UiScaleShortcut>
  onNodeRuntimeInstallProgress: IpcEventDefinition<
    'runtime:node-install-progress',
    NodeRuntimeInstallProgress
  >
  onPythonRuntimeInstallProgress: IpcEventDefinition<
    'runtime:python-install-progress',
    PythonRuntimeInstallProgress
  >
  onGitRuntimeInstallProgress: IpcEventDefinition<
    'runtime:git-install-progress',
    GitRuntimeInstallProgress
  >
  onInstallProgress: IpcEventDefinition<'cli:install-progress', InstallProgress>
  onCodexDesktopStatus: IpcEventDefinition<
    'desktop:codex-status-changed',
    CodexDesktopStatusEvent
  >
  onCodexDesktopInstallProgress: IpcEventDefinition<
    'desktop:codex-install-progress',
    CodexDesktopInstallProgress
  >
  onCodexDesktopLaunchProgress: IpcEventDefinition<
    'desktop:codex-launch-progress',
    CodexDesktopLaunchProgress
  >
  onUpdateState: IpcEventDefinition<'update:state-changed', UpdateSnapshot>
  onAccountPaymentWindowTerminal: IpcEventDefinition<
    'account:payment-window-terminal',
    AccountPaymentWindowTerminalEvent
  >
  onAiChatStream: IpcEventDefinition<'chat:stream-event', AiChatStreamEvent>
  /** 要退出了：聊天页把手上还没交出来的那一份先存一次，存完回 confirmAiChatHistoryFlushed。 */
  onAiChatHistoryFlushRequested: IpcEventDefinition<'chat-history:flush-requested', AiChatHistoryFlushRequest>
  onAiVideoProgress: IpcEventDefinition<'video:progress', AiVideoProgressEvent>
  /** 主进程作品库/画布资产发生写入、导入、删除或还原时实时推送脱敏事件，主窗口作品库即时静默刷新。 */
  onAiAssetsChanged: IpcEventDefinition<'ai-assets:changed', AiAssetsChangedEvent>
  /**
   * 星芒替用户绕开连不上的代理、整个改了直连以后，代理软件又连得上了，已经改回跟随系统代理
   * （electron/proxy-bypass.ts）。载荷为空：界面只拿它收起「已经改为直接联网」那条提示。
   */
  onProxyBypassEnded: IpcEventDefinition<'network:proxy-bypass-ended', undefined>
  /**
   * 选「自动」的站换了线路（electron/relay-route-controller.ts）：开机后第一次查出结论、直连
   * 连不上改走默认线路、直连好了切回来。载荷为空：界面重读设置里的 relayRouteLines，再把
   * 工具迁过去（开着的也迁，#941）。
   */
  onRelayRouteChanged: IpcEventDefinition<'network:relay-route-changed', undefined>
  onCodexRemoteStateChanged: IpcEventDefinition<'codex-remote:state-changed', CodexRemoteSnapshot>
  onWorkbenchStateChanged: IpcEventDefinition<'workbench:state-changed', WorkbenchStateSnapshot>
}

export type XingmangApi = {
  [Method in keyof XingmangInvokeContract]: (
    ...args: IpcContractArgs<XingmangInvokeContract[Method]>
  ) => Promise<IpcContractResult<XingmangInvokeContract[Method]>>
} & {
  [Method in keyof XingmangEventContract]: (
    listener: (event: IpcEventPayload<XingmangEventContract[Method]>) => void
  ) => () => void
}

export const ipcInvokeChannels = {
  getPlatformCapabilities: 'platform:get-capabilities',
  scanSystem: 'system:scan',
  refreshNetworkLocation: 'system:refresh-network-location',
  refreshOfficialChatGptUsage: 'system:refresh-official-chatgpt',
  getCodexReadiness: 'startup:codex-readiness',
  getConfig: 'config:get',
  revealApiKey: 'config:reveal-api-key',
  saveConfig: 'config:save',
  checkCodexDeepSeekKey: 'config:check-deepseek-key',
  openProviderConfigDirectory: 'config:open-directory',
  configureExternalTool: 'config:configure-external-tool',
  scanExternalClients: 'external-clients:scan',
  installExternalClient: 'external-clients:install',
  cancelExternalClientInstall: 'external-clients:cancel-install',
  launchExternalClient: 'external-clients:launch',
  inspectAntigravity: 'antigravity:inspect',
  installAntigravity: 'antigravity:install',
  openAntigravityDesktop: 'antigravity:open-desktop',
  openAntigravityCli: 'antigravity:open-cli',
  switchAntigravitySource: 'antigravity:switch-source',
  switchExternalClientSource: 'external-clients:switch-source',
  switchToOfficialAccount: 'config:switch-to-official-account',
  switchAccountSource: 'config:switch-account-source',
  repairCliHooks: 'config:repair-cli-hooks',
  setClaudeWriteBoundary: 'config:set-claude-write-boundary',
  setClaudeCommitAttribution: 'config:set-claude-commit-attribution',
  saveStandingInstructions: 'config:save-standing-instructions',
  answerClaudeCommandConfirmation: 'config:answer-claude-command-confirmation',
  inspectRunningTools: 'tools:inspect-running',
  checkToolModels: 'tools:check-models',
  getCliModelHints: 'tools:cli-model-hints',
  fillToolTemplateDefaults: 'config:fill-template-defaults',
  chooseWorkspace: 'workspace:choose',
  getRepositoryContext: 'repository:get-context',
  installNodeRuntime: 'runtime:install-node',
  restartWindows: 'runtime:restart-windows',
  installPythonRuntime: 'runtime:install-python',
  installGitRuntime: 'runtime:install-git',
  installCli: 'cli:install',
  cancelCliInstall: 'cli:cancel-install',
  uninstallCli: 'cli:uninstall',
  cleanUninstallLeftovers: 'cli:clean-uninstall-leftovers',
  checkCliUpdate: 'cli:check-update',
  getCodexSetupStatus: 'setup:codex-status',
  installCodexDesktop: 'desktop:install-codex',
  openAppManagementSettings: 'desktop:open-app-management-settings',
  cancelCodexDesktopInstall: 'desktop:cancel-install-codex',
  uninstallCodexDesktop: 'desktop:uninstall-codex',
  resetCodexDesktop: 'desktop:reset-codex',
  checkCodexDesktopUpdate: 'desktop:check-update-codex',
  launchCli: 'cli:launch',
  getCodexDesktopStatus: 'desktop:codex-status',
  inspectCodexDesktopLocale: 'desktop:codex-locale-status',
  inspectCodexWorkspacePermissions: 'desktop:codex-permissions-status',
  trustCodexWorkspace: 'desktop:trust-workspace',
  setCodexDesktopLocale: 'desktop:set-codex-locale',
  launchCodexDesktop: 'desktop:launch-codex',
  listModels: 'models:list',
  listConfiguredModels: 'models:list-configured',
  setWindowMode: 'window:set-mode',
  setWindowTheme: 'window:set-theme',
  getWindowCapabilities: 'window:get-capabilities',
  reportWindowActivity: 'window:report-activity',
  relaunchApp: 'window:relaunch',
  uninstallApp: 'window:uninstall-app',
  takeExternalDeepLink: 'navigation:take-deep-link',
  openExternal: 'external:open',
  bypassBrokenProxy: 'network:bypass-broken-proxy',
  openNetworkSettings: 'network:open-settings',
  getUpdateState: 'update:get-state',
  runStartupUpdate: 'update:startup',
  checkForUpdates: 'update:check',
  downloadUpdate: 'update:download',
  installUpdate: 'update:install',
  archiveSession: 'sessions:archive',
  restoreSession: 'sessions:restore',
  listProviderSessions: 'provider-sessions:list',
  getProviderSessionDetail: 'provider-sessions:detail',
  exportProviderSession: 'provider-sessions:export',
  openProviderSessionDirectory: 'provider-sessions:open-directory',
  deleteProviderSession: 'provider-sessions:delete',
  getSettings: 'settings:get',
  saveSettings: 'settings:save',
  runDiagnostics: 'diagnostics:run',
  exportDiagnostics: 'diagnostics:export',
  getRuntimeLogs: 'runtime-logs:list',
  getFeedbackReport: 'runtime-logs:preview-feedback',
  copyFeedbackReport: 'runtime-logs:copy-feedback',
  exportFeedbackReport: 'runtime-logs:export-feedback',
  revealExportedFile: 'exports:reveal-file',
  openRuntimeLogDirectory: 'runtime-logs:open-directory',
  clearRuntimeLogs: 'runtime-logs:clear',
  reportRendererError: 'runtime-logs:renderer-error',
  listBackups: 'backups:list',
  createBackup: 'backups:create',
  inspectBackup: 'backups:inspect',
  restoreBackup: 'backups:restore',
  deleteBackup: 'backups:delete',
  inspectStorageUsage: 'storage:inspect',
  cleanStorage: 'storage:clean',
  startWeixinRemoteLogin: 'codex-remote:weixin-login-start',
  pollWeixinRemoteLogin: 'codex-remote:weixin-login-poll',
  cancelWeixinRemoteLogin: 'codex-remote:weixin-login-cancel',
  listMcpServers: 'mcp:list',
  addMcpServer: 'mcp:add',
  removeMcpServer: 'mcp:remove',
  loginMcpServer: 'mcp:login',
  cancelMcpLogin: 'mcp:cancel-login',
  logoutMcpServer: 'mcp:logout',
  listSkills: 'skills:list',
  importSkill: 'skills:import',
  chooseSkillArchive: 'skills:choose-archive',
  discardSkillArchives: 'skills:discard-archives',
  toggleSkill: 'skills:toggle',
  uninstallSkill: 'skills:uninstall',
  listPlugins: 'plugins:list',
  addPlugin: 'plugins:add',
  removePlugin: 'plugins:remove',
  togglePlugin: 'plugins:toggle',
  addMarketplace: 'marketplaces:add',
  upgradeMarketplace: 'marketplaces:upgrade',
  removeMarketplace: 'marketplaces:remove',
  listProviderExtensions: 'extensions:list',
  mutateProviderExtension: 'extensions:mutate',
  ensureProviderMarketplace: 'extensions:ensure-marketplace',
  checkProviderMcpHealth: 'extensions:check-mcp-health',
  copyMcpToTool: 'extensions:copy-mcp',
  getAccountStatus: 'account:get-status',
  getAccountNotice: 'account:get-notice',
  getAccountNoticeImage: 'account:get-notice-image',
  markAccountNoticeRead: 'account:mark-notice-read',
  syncLocalNoticeReads: 'account:sync-local-notice-reads',
  getAccelerationState: 'acceleration:get-state',
  listAccelerationLines: 'acceleration:list-lines',
  pingAccelerationLine: 'acceleration:ping-line',
  startAcceleration: 'acceleration:start',
  stopAcceleration: 'acceleration:stop',
  redeemAccelerationCode: 'acceleration:redeem-code',
  getAccelerationPreference: 'acceleration:get-preference',
  saveAccelerationPreference: 'acceleration:save-preference',
  recheckAccelerationBundle: 'acceleration:recheck-bundle',
  getLegalDocument: 'account:get-legal-document',
  loginAccount: 'account:login',
  submitTwoFactorCode: 'account:submit-two-factor-code',
  logoutAccount: 'account:logout',
  getAccountSession: 'account:get-session',
  listSavedAccounts: 'account:list-saved',
  switchSavedAccount: 'account:switch-saved',
  removeSavedAccount: 'account:remove-saved',
  getAccountBalance: 'account:get-balance',
  getAccountTopupInfo: 'account:get-topup-info',
  quoteAccountTopupAmount: 'account:quote-topup',
  createAccountTopupPayment: 'account:create-topup-payment',
  closeAccountPaymentWindow: 'account:close-payment-window',
  openAccountInvoicePortal: 'account:open-invoice-portal',
  getAccountTopupOrders: 'account:list-topup-orders',
  redeemAccountTopupCode: 'account:redeem-topup-code',
  transferAccountAffiliateQuota: 'account:transfer-affiliate-quota',
  getAccountSubscriptionPlans: 'account:list-subscription-plans',
  getAccountSubscriptionSelf: 'account:get-subscription-self',
  updateAccountSubscriptionPreference: 'account:update-subscription-preference',
  createAccountSubscriptionPayment: 'account:create-subscription-payment',
  purchaseAccountSubscriptionWithBalance: 'account:purchase-subscription-balance',
  syncManagedCliKeys: 'account:sync-managed-cli-keys',
  updateImageSkill: 'account:update-image-skill',
  configureManagedCliKeys: 'account:configure-managed-clis',
  registerAccount: 'account:register',
  sendVerificationCode: 'account:send-verification-code',
  sendPasswordResetCode: 'account:send-reset-code',
  resetPassword: 'account:reset-password',
  getAccountProfile: 'account:get-profile',
  updateAccountDisplayName: 'account:update-display-name',
  getAccountUsage: 'account:get-usage',
  getAccountDashboard: 'account:get-dashboard',
  getAccountTasks: 'account:get-tasks',
  getAccountKeys: 'account:list-keys',
  getAccountUsableGroups: 'account:list-groups',
  getAccountPriceList: 'account:get-price-list',
  revokeAccountKey: 'account:revoke-key',
  enableAccountKey: 'account:enable-key',
  copyAccountKey: 'account:copy-key',
  copyResetPassword: 'account:copy-reset-password',
  revealAccountKey: 'account:reveal-key',
  listAccountKeyModels: 'account:list-key-models',
  saveConfigWithAccountKey: 'account:configure-cli-with-key',
  changeAccountPassword: 'account:change-password',
  getAccountLoginSessions: 'account:list-login-sessions',
  revokeAccountLoginSession: 'account:revoke-login-session',
  revokeOtherAccountLoginSessions: 'account:revoke-other-login-sessions',
  openCanvasWindow: 'canvas:open',
  listCanvasProjects: 'canvas:list-projects',
  listAiLibrary: 'library:list',
  openCanvasProject: 'canvas:open-project',
  addImageToCanvasProject: 'canvas:add-project-image',
  addMediaToCanvasProject: 'canvas:add-project-media',
  openVideoProjectInCanvas: 'canvas:open-video-project',
  createCanvasProject: 'canvas:create-project',
  getRememberedAccountLogin: 'account:get-remembered-login',
  setRememberedAccountLogin: 'account:set-remembered-login',
  createAccountKey: 'account:create-key',
  updateAccountKey: 'account:update-key',
  listAiChatGroups: 'chat:list-groups',
  prepareAiChatGroup: 'chat:prepare-group',
  startAiChat: 'chat:start',
  generateAiImage: 'chat:generate-image',
  retryAiImageDownload: 'chat:retry-image-download',
  cancelAiChat: 'chat:cancel',
  copyAiChatAsset: 'chat:copy-asset',
  saveAiChatAsset: 'chat:save-asset',
  showAiChatAssetMenu: 'chat:asset-menu',
  upscaleAiChatAsset: 'chat:upscale-asset',
  pickAiChatImages: 'chat:pick-images',
  pasteAiChatImage: 'chat:paste-image',
  pickAiChatTextFiles: 'chat:pick-text-files',
  planVideoStudio: 'video-studio:plan',
  generateAiVideo: 'video:generate',
  resumeAiVideo: 'video:resume',
  cancelAiVideo: 'video:cancel',
  readAiVideoClip: 'video:read-clip',
  readAiVideoClipRange: 'video:read-clip-range',
  storeVideoStudioExport: 'video-studio:store-export',
  beginVideoStudioExport: 'video-studio:begin-export',
  writeVideoStudioExportChunk: 'video-studio:write-export-chunk',
  finishVideoStudioExport: 'video-studio:finish-export',
  abortVideoStudioExport: 'video-studio:abort-export',
  pickVideoStudioMusic: 'video-studio:pick-music',
  readVideoStudioMusic: 'video-studio:read-music',
  readVideoStudioMusicRange: 'video-studio:read-music-range',
  openAiVideo: 'video:open',
  saveAiVideo: 'video:save-as',
  readVideoStudioProjects: 'video-studio:read-projects',
  writeVideoStudioProjects: 'video-studio:write-projects',
  readAiChatHistory: 'chat-history:read',
  writeAiChatHistory: 'chat-history:write',
  confirmAiChatHistoryFlushed: 'chat-history:flushed',
  exportAiChatConversation: 'chat-history:export-text',
  exportAppData: 'data-transfer:export',
  importAppData: 'data-transfer:import',
  inspectAppWorks: 'data-transfer:inspect-works',
  importAppWorks: 'data-transfer:import-works',
  checkProviderConnection: 'diagnostics:check-connection',
  probeCodexResponses: 'diagnostics:probe-codex-responses',
  checkExternalClientConnection: 'diagnostics:check-external-connection',
  getAccountKeyOptions: 'account:get-key-options',
  clearStaleProxySettings: 'diagnostics:clear-stale-proxy',
  getClosedProxyHint: 'diagnostics:closed-proxy-hint',
  openDiagnosticFolder: 'diagnostics:open-folder',
  fixDiagnostic: 'diagnostics:fix',
  chooseExtensionDirectory: 'extensions:choose-directory',
  getCodexRemoteState: 'codex-remote:get-state',
  setCodexRemoteChannelEnabled: 'codex-remote:set-channel-enabled',
  reconnectCodexRemoteChannel: 'codex-remote:reconnect',
  setCodexRemoteAutoStart: 'codex-remote:set-auto-start',
  setCodexRemoteIdleClose: 'codex-remote:set-idle-close',
  setCodexRemoteModel: 'codex-remote:set-model',
  setCodexRemotePermission: 'codex-remote:set-permission',
  listCodexRemoteConversations: 'codex-remote:list-conversations',
  chooseCodexRemoteConversation: 'codex-remote:choose-conversation',
  stopCodexRemoteTurn: 'codex-remote:stop-turn',
  declineCodexRemoteApprovals: 'codex-remote:decline-approvals',
  chooseCodexRemoteWorkspace: 'codex-remote:choose-workspace',
  useCodexRemoteWorkspace: 'codex-remote:use-workspace',
  removeCodexRemoteWorkspace: 'codex-remote:remove-workspace',
  startCodexRemotePairing: 'codex-remote:start-pairing',
  cancelCodexRemotePairing: 'codex-remote:cancel-pairing',
  unbindCodexRemotePeer: 'codex-remote:unbind',
  clearCodexRemoteCredentials: 'codex-remote:clear-credentials',
  saveCodexRemoteFeishuCredentials: 'codex-remote:save-feishu-credentials',
  getWorkbenchState: 'workbench:get-state',
  retryWorkbenchMount: 'workbench:retry-mount',
  pingWorkbench: 'workbench:ping',
} as const satisfies {
  [Method in keyof XingmangInvokeContract]: XingmangInvokeContract[Method]['channel']
}

export const ipcEventChannels = {
  onExternalClientInstallProgress: 'external-clients:install-progress',
  onExternalClientLaunchProgress: 'external-clients:launch-progress',
  onAntigravityInstallProgress: 'antigravity:install-progress',
  onAntigravitySettingsFollowed: 'antigravity:settings-followed',
  onExternalClientsChanged: 'external-clients:changed',
  onAccountSessionChanged: 'account:session-changed',
  onAccountUsageChanged: 'account:usage-changed',
  onAccountVaultRecovered: 'account:vault-recovered',
  onNavigate: 'navigation:open-page',
  onExternalDeepLink: 'navigation:deep-link-pending',
  onLaunchTool: 'window:launch-tool',
  onUiScaleShortcut: 'window:ui-scale-shortcut',
  onNodeRuntimeInstallProgress: 'runtime:node-install-progress',
  onPythonRuntimeInstallProgress: 'runtime:python-install-progress',
  onGitRuntimeInstallProgress: 'runtime:git-install-progress',
  onInstallProgress: 'cli:install-progress',
  onCodexDesktopStatus: 'desktop:codex-status-changed',
  onCodexDesktopInstallProgress: 'desktop:codex-install-progress',
  onCodexDesktopLaunchProgress: 'desktop:codex-launch-progress',
  onUpdateState: 'update:state-changed',
  onAccountPaymentWindowTerminal: 'account:payment-window-terminal',
  onAiChatStream: 'chat:stream-event',
  onAiChatHistoryFlushRequested: 'chat-history:flush-requested',
  onAiVideoProgress: 'video:progress',
  onAiAssetsChanged: 'ai-assets:changed',
  onProxyBypassEnded: 'network:proxy-bypass-ended',
  onRelayRouteChanged: 'network:relay-route-changed',
  onCodexRemoteStateChanged: 'codex-remote:state-changed',
  onWorkbenchStateChanged: 'workbench:state-changed',
} as const satisfies {
  [Method in keyof XingmangEventContract]: XingmangEventContract[Method]['channel']
}
