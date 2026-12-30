import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import type { SystemService, SystemSnapshot, ToolRouteAccountHooks } from './system-service'
import type { UpdaterService } from './updater'
import { mergeAppSettings, type AppSettings, type AppSettingsUpdate } from './app-settings'
import type { NativeConfigSaveResult } from './config-files'
import * as configFilesContext from './config-files-context'
import type { ConnectionCheckResult } from './connection-check'
import type { DiagnosticFixKind } from './diagnostic-fixes'
import { createNewApiClient, NewApiSessionChangedError, type NewApiClientService, type NewApiPasswordChangeOutcome } from './new-api-client'
import { RealmAccountError } from './realm-account'
import { ipcInvokeChannels, type AccountKeysPage } from './ipc-contract'
import { ipcChannelPolicies } from './ipc-channel-policy'
import { listedProviderSessionProviders, providerSessionProviders } from './provider-sessions'
import { resolveRelaySite, sub2ApiSupportServiceUrl, supportServiceUrl } from './relay-sites'
import { savedAccountId } from './saved-accounts'
import { createAccountWorkGate, type QueuedAccountWork } from './account-work-gate'
import { accelerationBonusCode } from './acceleration-contract'
import { managedCliKeyProfiles, providerIds, resolveManagedCliKeyProfiles } from './catalog'
import { inheritedKeyExpiredMessage, managedKeyQuotaExhaustedMessage, revokedAccountKeyMessage } from './account-key-quota'
import { DEFAULT_CODEX_MODEL } from './cli-model-defaults'
import { createManagedKeyReplacementStore, createMemoryManagedKeyReplacementStore, managedKeyReplacementUnreadableRevokeMessage, type ManagedKeyReplacementStore } from './managed-key-replacement-store'
import type { StoredManagedCliKey } from './managed-cli-key-store'
import { externalUrlBlockedErrorName, isExternalUrlBlockedError } from './external-url-blocked'
import { XINGMANG_AI_SKILL_KEY_NAME, XINGMANG_IMAGE_MCP_NO_NODE_WARNING, resolveXingmangAiBundledSkillRoot } from './xingmang-ai-skill'
import { noteRequestDiagnostics, requestDiagnosticsOf } from './request-diagnostics'
import { passwordChangeUnconfirmedMessage } from './password-change-unconfirmed'
import { PaymentCheckoutRejected } from './payment-window'
import type { RelayBackendClient } from './relay-backend'
import { assetThumbnailUrl } from './asset-thumbnail'
import type { AiOperationProgressObserver } from './ai-operation-progress'
import { AiAnswerCutOffError, aiAnswerCutOffMessages } from './ai-answer-cut-off'
import { videoStudioPlanTooLongMessage } from './video-studio-plan'
import type { AiVideoProgressObserver } from './ai-video-service'
import type { AiStoredAudioAsset } from './ai-audio-asset-store'

const electronMocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  handle: vi.fn(),
  removeHandler: vi.fn(),
  showOpenDialog: vi.fn(),
  showSaveDialog: vi.fn(),
  showMessageBox: vi.fn(async (..._args: unknown[]) => ({ response: 0 })),
  browserWindowFromWebContents: vi.fn<(...args: unknown[]) => unknown>(() => undefined),
  openExternal: vi.fn(),
  openPath: vi.fn(),
  // Electron 44+ clipboard: reads and writes return promises, clear() does not.
  writeText: vi.fn(async (_text: string) => {}),
  readText: vi.fn(async () => ''),
  clearClipboard: vi.fn(),
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      electronMocks.handle(channel, handler)
      electronMocks.handlers.set(channel, handler)
    },
    removeHandler: (channel: string) => electronMocks.removeHandler(channel),
  },
  dialog: {
    showOpenDialog: electronMocks.showOpenDialog,
    showSaveDialog: electronMocks.showSaveDialog,
    showMessageBox: electronMocks.showMessageBox,
  },
  BrowserWindow: {
    fromWebContents: electronMocks.browserWindowFromWebContents,
  },
  shell: { openExternal: electronMocks.openExternal, openPath: electronMocks.openPath },
  clipboard: { writeText: electronMocks.writeText, readText: electronMocks.readText, clear: electronMocks.clearClipboard },
}))

import { createVideoStudioRequests, registerIpcHandlers } from './ipc'
import { accelerationStateLogKey } from './ipc/handler-log'
import { parseAppUninstallRequest, parseDiagnosticsRunOptions, parseExternalClientScanOptions, parseNodeRuntimeInstallRequest, parseUpdateDownloadOptions } from './ipc/parsers/system'
import { parseRunningToolsProviders } from './ipc/parsers/tools'
import { videoStudioMusicName } from './ipc/handlers/ai-video'
import { describeImageSkillUpdate, staleImageSkillMark } from './ipc/handlers/account-keys'
import { createRemoteFeatureGate } from './remote-feature-gate'
import { InstallAccountGateError } from './install-account-gate'
import type { InstallAccountGate } from './install-account-gate-copy'
import { InstallCancelledError } from './install-cancellation'
import { addUsageEvent, buildUsageStatsPath, usageEventForOperation, type UsageOperation, type UsageStatsCounters } from './usage-stats'
import { createAntigravityService, type AntigravityKeyResolver, type AntigravityService } from './antigravity-service'
import { parseAntigravitySourceTarget, parseAntigravityTarget } from './ipc/handlers/antigravity'

// cli:launch、settings:save 只收这台电脑认得的完整路径。用例沿用 Windows 的写法；在 Windows 上原样不动，照样按
// Windows 的规矩验，在别的平台上换成 / 开头的同一个路径，不然那里会被当成相对路径拒掉。
function nativeFolder(windowsPath: string): string {
  return process.platform === 'win32' ? windowsPath : windowsPath.replace(/^[A-Za-z]:/, '').replace(/\\/g, '/')
}

const stubStoredConfig: AppSettings = {
  version: 2,
  workspace: nativeFolder('C:\\workspace'),
  theme: 'dark',
  checkUpdatesOnStartup: true,
  runDiagnosticsOnStartup: false,
}

function serviceStub(): SystemService {
  const stub: SystemService = {
    readStoredConfig: vi.fn((): AppSettings => ({ ...stubStoredConfig })),
    // Mirrors the real store's merge so the settings:save tests below assert
    // the actual round-trip contract (absent field = keep the stored value),
    // not a hand-rolled approximation of it.
    updateStoredConfig: vi.fn(async (update: AppSettingsUpdate) => mergeAppSettings(stubStoredConfig, update)),
    inspectCodexReadiness: vi.fn(() => ({ hasApiKey: true, matchesRelay: true })),
    getConfig: vi.fn(() => ({ workspace: 'C:\\workspace', providers: {} })) as never,
    revealApiKey: vi.fn(() => 'sk-known-secret-value'),
    saveConfig: vi.fn(async (): Promise<NativeConfigSaveResult> => ({ backups: [], files: [] })),
    switchToOfficialAccount: vi.fn((): NativeConfigSaveResult => ({ backups: [], files: [] })),
    adoptRestoredConfig: vi.fn(async () => undefined),
    alignRestoredAccountSource: vi.fn(async () => undefined),
    scanSystem: vi.fn() as never,
    inspectExtensionTools: vi.fn(async () => ({ commandLine: [], codexDesktop: false })),
    recentScan: vi.fn(() => null),
    cachedScan: vi.fn(async (): Promise<SystemSnapshot | null> => null),
    refreshNetworkLocation: vi.fn() as never,
    refreshOfficialChatGptUsage: vi.fn() as never,
    inspectCodexSetupStatus: vi.fn() as never,
    installNodeRuntime: vi.fn() as never,
    inspectWindowsProcessor: vi.fn(async () => null),
    restartWindows: vi.fn() as never,
    installPythonRuntime: vi.fn() as never,
    installGitRuntime: vi.fn() as never,
    installCli: vi.fn() as never,
    cancelCliInstall: vi.fn(() => ({ cancelled: true, reason: null })) as never,
    uninstallCli: vi.fn() as never,
    cleanUninstallLeftovers: vi.fn() as never,
    inspectCliUpdate: vi.fn() as never,
    installCodexDesktop: vi.fn() as never,
    cancelCodexDesktopInstall: vi.fn(() => ({ cancelled: true, reason: null })) as never,
    uninstallCodexDesktop: vi.fn() as never,
    resetCodexDesktop: vi.fn() as never,
    inspectCodexDesktopUpdate: vi.fn() as never,
    launchProvider: vi.fn() as never,
    inspectCodexDesktop: vi.fn() as never,
    inspectCodexDesktopLocale: vi.fn() as never,
    inspectCodexWorkspacePermissions: vi.fn() as never,
    trustCodexWorkspace: vi.fn() as never,
    setCodexDesktopLocale: vi.fn() as never,
    launchCodexDesktop: vi.fn() as never,
    fetchAvailableModels: vi.fn() as never,
    harnessRuntime: { inspect: vi.fn(), install: vi.fn(), launch: vi.fn(), configure: vi.fn() },
    configureExternalTool: vi.fn() as never,
    scanExternalClients: vi.fn(async () => []),
    scanExternalClient: vi.fn(),
    readWorkBuddyOwnModels: vi.fn(async () => []),
    cachedExternalClients: vi.fn(async () => []),
    getLastExternalClients: vi.fn(() => null),
    checkExternalClientConnection: vi.fn() as never,
    inspectInstallationQueue: vi.fn(() => ({ activeKeys: [], pendingKeys: [] })),
    onInstallationQueueChange: vi.fn(() => () => undefined),
    enqueueCodexRemoteLaunch: vi.fn() as never,
    enqueueDeepSeekDesktopLaunch: vi.fn(async launch => launch()),
    enqueueDeepSeekDesktopChange: vi.fn(async (_action, change) => change(vi.fn())),
    enqueueExtensionCommand: vi.fn() as never,
    cleanupInstallLeftovers: vi.fn(async () => ({ removed: 0, freedBytes: 0, failed: 0 })),
    measureInstallLeftoversNow: vi.fn(async () => 0),
    cleanInstallLeftoversNow: vi.fn(async () => ({ removed: 0, freedBytes: 0, failed: 0 })),
    installExternalClient: vi.fn() as never,
    cancelExternalClientInstall: vi.fn(() => ({ cancelled: false, reason: '正在安装 Claude Desktop，此步骤中断将留下未安装完成的程序，请等待安装结束。' })),
    launchExternalClient: vi.fn(async () => ({})),
    switchExternalClientSource: vi.fn(async (tool, target) => ({ tool, target, outcome: 'switched' as const, backups: [], message: '已切回官方账号' })),
    restoreConfigBackup: vi.fn() as never,
  }
  // The real one runs these steps inside the config write queue (official-credential-service.test.ts pins that);
  // here it walks the same steps through the stub's own mocks so the handler tests can see what each step was given.
  vi.mocked(stub.restoreConfigBackup).mockImplementation(async (input) => {
    const result = await input.restore()
    try {
      if (input.fromBackupsPage) await stub.adoptRestoredConfig(result.provider, input.isAccountKey, { fromBackupsPage: true })
      else await stub.adoptRestoredConfig(result.provider, input.isAccountKey)
    } catch (error) {
      if (!input.onAdoptError) throw error
      input.onAdoptError(result.provider, error)
    }
    if (input.alignAccountSource) {
      try {
        await stub.alignRestoredAccountSource(result.provider)
      } catch (error) {
        if (!input.onAlignError) throw error
        input.onAlignError(result.provider, error)
      }
    }
    return result
  })
  return stub
}

// Always injected by register() below (default parameter), so no test ever
// falls through to registerIpcHandlers' own default of a real
// createNewApiClient() talking to production xm.solov.cc -- the account:*
// handlers would otherwise be the one corner of this suite able to reach the
// network. See AGENTS.md's automated-tests-never-touch-production rule.
function accountServiceStub(): NewApiClientService {
  return {
    // new-api (the only backend today) reports every RelayBackendCapabilities
    // flag as true -- see relay-backend.ts / new-api-client.ts's
    // newApiCapabilities -- so the stub matches that shape rather than
    // inventing its own.
    capabilities: {
      supportsRegistration: true,
      supportsPasswordReset: true,
      supportsKeyManagement: true,
      supportsUsage: true,
      supportsBilling: true,
      supportsSubscriptions: true,
      supportsProfileUpdate: true,
      supportsSessionManagement: true,
      supportsAutoKeyProvision: true,
      supportsAccountSession: true,
    },
    getStatus: vi.fn() as never,
    getLegalDocument: vi.fn() as never,
    sendEmailVerification: vi.fn(async () => undefined),
    sendPasswordResetEmail: vi.fn(async () => undefined),
    resetPassword: vi.fn(async () => ({ newPassword: 'stub-generated-password' })),
    register: vi.fn(async () => undefined),
    login: vi.fn() as never,
    completeTwoFactorLogin: vi.fn() as never,
    logout: vi.fn(),
    endServerSession: vi.fn(async () => undefined),
    endPersistedServerSession: vi.fn(async () => undefined),
    isAuthenticated: vi.fn(() => false),
    getSessionState: vi.fn(() => ({ authenticated: false, account: null })),
    getBalance: vi.fn() as never,
    getTopupInfo: vi.fn() as never,
    quoteTopupAmount: vi.fn() as never,
    createTopupPayment: vi.fn() as never,
    listTopupOrders: vi.fn() as never,
    redeemTopupCode: vi.fn() as never,
    transferAffiliateQuota: vi.fn() as never,
    listSubscriptionPlans: vi.fn() as never,
    getSubscriptionSelf: vi.fn() as never,
    updateSubscriptionPreference: vi.fn() as never,
    createSubscriptionPayment: vi.fn() as never,
    purchaseSubscriptionWithBalance: vi.fn() as never,
    getProfile: vi.fn() as never,
    updateDisplayName: vi.fn() as never,
    getUsage: vi.fn() as never,
    getDashboard: vi.fn() as never,
    getTasks: vi.fn() as never,
    listKeys: vi.fn() as never,
    listUsableGroups: vi.fn() as never,
    listGroupModels: vi.fn() as never,
    getModelPricing: vi.fn() as never,
    revokeKey: vi.fn() as never,
    revealKey: vi.fn() as never,
    createKey: vi.fn(async () => undefined),
    updateKey: vi.fn(async () => undefined),
    enableKey: vi.fn(async () => undefined),
    changePassword: vi.fn() as never,
    listLoginSessions: vi.fn() as never,
    revokeLoginSession: vi.fn() as never,
    revokeOtherLoginSessions: vi.fn() as never,
    provisionCliKey: vi.fn() as never,
    issueCodexStartupTicket: vi.fn() as never,
    withServiceAuthorization: vi.fn() as never,
    refreshAccessToken: vi.fn() as never,
    getPersistableSession: vi.fn(() => null),
    getSessionRevision: vi.fn(() => 0),
    restoreSession: vi.fn(async () => false),
    switchSession: vi.fn(async () => false),
  }
}

function trustedEvent(url = 'http://localhost:5173/', senderId = 101) {
  return {
    senderFrame: { url },
    sender: {
      id: senderId,
      getURL: () => url,
      isDestroyed: () => false,
      send: vi.fn(),
      once: vi.fn(),
      on: vi.fn(),
      removeListener: vi.fn(),
    },
  }
}

type ChatIpcOverrides = Partial<Pick<Parameters<typeof registerIpcHandlers>[0],
  'accountCredentialsForSite' | 'realmAccounts' | 'accountWork' | 'accountSessionReady' | 'announcementReads' | 'acceleration' | 'chatKeyStore' | 'chatCredentials' | 'chatService' | 'imageService' | 'videoService' | 'aiAssets' | 'xingmangAiSkill' | 'savedAccounts' | 'getWindowCapabilities' | 'takeExternalDeepLink' | 'onRendererError'>>

function updaterStub(): UpdaterService {
  const state = {
    phase: 'disabled' as const,
    currentVersion: '1.0.0',
    availableVersion: null,
    releaseName: null,
    releaseNotesText: null,
    checkedAt: null,
    progress: null,
    error: null,
    development: true,
  }
  return {
    getState: vi.fn(() => state),
    startup: vi.fn(async () => state),
    check: vi.fn(async () => state),
    scheduledCheck: vi.fn(async () => state),
    autoUpdateChanged: vi.fn(async () => state),
    autoUpdateEnabled: vi.fn(() => false),
    download: vi.fn(async () => state),
    install: vi.fn(() => ({ accepted: true as const })),
    setServiceStatus: vi.fn(),
    restoreServiceSwitches: vi.fn(),
    setLaunchInstallNotice: vi.fn(),
    setInstallNeedsAdminPassword: vi.fn(),
    setIdleInstall: vi.fn(),
    subscribe: vi.fn(() => vi.fn()),
    dispose: vi.fn(),
  }
}

function paymentWindowStub() {
  return {
    open: vi.fn(async () => undefined),
    openUrl: vi.fn(async () => undefined),
    close: vi.fn(),
    destroy: vi.fn(),
  }
}

function register(
  service = serviceStub(),
  runtimeLogDirectory = 'C:\\app-data\\logs',
  transformSystemSnapshot?: (snapshot: never) => never,
  accountService = accountServiceStub(),
  accountCredentials?: {
    read: () => Promise<{ version: 1; identifier: string; password: string } | null>
    save: (identifier: string, password: string) => Promise<void>
    clear: () => Promise<void>
  },
  managedCliKeys?: NonNullable<Parameters<typeof registerIpcHandlers>[0]['managedCliKeys']>,
  chatOverrides: ChatIpcOverrides = {},
  extraOptions: Partial<Parameters<typeof registerIpcHandlers>[0]> = {},
) {
  const extensionService = {
    getRepositoryContext: vi.fn(() => ({ repositoryRoot: 'C:\\workspace' })),
    setRepositoryContext: vi.fn((repositoryRoot: string) => ({ repositoryRoot })),
    listMcpServers: vi.fn(),
    addMcpServer: vi.fn(),
    removeMcpServer: vi.fn(),
    loginMcpServer: vi.fn(),
    cancelMcpLogin: vi.fn(),
    logoutMcpServer: vi.fn(),
    listSkills: vi.fn(),
    importSkill: vi.fn(),
    setSkillEnabled: vi.fn(),
    uninstallSkill: vi.fn(),
    listPlugins: vi.fn(),
    addPlugin: vi.fn(),
    removePlugin: vi.fn(),
    setPluginEnabled: vi.fn(),
    addMarketplace: vi.fn(),
    upgradeMarketplace: vi.fn(),
    removeMarketplace: vi.fn(),
  }
  const providerExtensionService = {
    setRepositoryRoot: vi.fn(),
    list: vi.fn(),
    mutate: vi.fn(),
    readUserMcpConnection: vi.fn(),
  }
  const sessionsService = {
    list: vi.fn(),
    detail: vi.fn(),
    exportMarkdown: vi.fn(),
    archive: vi.fn(),
    restore: vi.fn(),
  }
  const providerSessionsService = {
    list: vi.fn(),
    detail: vi.fn(),
    exportMarkdown: vi.fn(),
    resolveWorkspace: vi.fn(),
    resolveResumeTarget: vi.fn(),
    invalidateListCache: vi.fn(),
  }
  const runtimeLog = {
    directory: runtimeLogDirectory,
    log: vi.fn(),
    exception: vi.fn(),
    snapshot: vi.fn(async () => ({
      generatedAt: '2026-07-24T00:00:00.000Z',
      directory: 'C:\\app-data\\logs',
      filePath: 'C:\\app-data\\logs\\runtime.jsonl',
      sizeBytes: 0,
      total: 0,
      truncated: false,
      counts: { debug: 0, info: 0, warn: 0, error: 0 },
      sources: [],
      entries: [],
    })),
    feedbackReport: vi.fn(async () => 'sanitized report\n'),
    captureFeedbackReport: vi.fn(async () => ({ text: 'sanitized report\n', entries: 0 })),
    clear: vi.fn(async () => undefined),
  }
  const paymentWindow = paymentWindowStub()
  const dispose = registerIpcHandlers({
    systemService: service,
    accountService,
    paymentWindow,
    accountCredentials,
    managedCliKeys,
    ...chatOverrides,
    sessionsService: sessionsService as never,
    providerSessionsService: providerSessionsService as never,
    backupStore: {
      list: vi.fn(),
      create: vi.fn(),
      inspect: vi.fn(),
      restore: vi.fn(),
    } as never,
    diagnosticsService: {
      run: vi.fn(),
      checkConnection: vi.fn(),
      checkExternalConnection: vi.fn(),
      exportLatest: vi.fn(),
    },
    runtimeLog: runtimeLog as never,
    extensionService: extensionService as never,
    providerExtensionService: providerExtensionService as never,
    urlPolicy: {
      rendererRoot: 'C:\\app\\dist',
      devServerUrl: 'http://localhost:5173',
    },
    previewOnboarding: false,
    externalUrlAllowlist: [
      'https://xm.solov.cc',
      supportServiceUrl,
      sub2ApiSupportServiceUrl,
      'ms-windows-store://pdp/?ProductId=9PLM9XGG6VKS',
    ],
    externalShell: {
      openExternal: electronMocks.openExternal,
      openPath: async (targetPath) => {
        const failure = await electronMocks.openPath(targetPath)
        if (failure) throw new Error(failure)
      },
    },
    updaterService: updaterStub(),
    broadcastUpdate: vi.fn(),
    setWindowMode: vi.fn(),
    setWindowTheme: vi.fn(),
    openCanvasWindow: vi.fn(async () => undefined),
    // 打开前试写只在 Windows 上跑，有自己的一组用例（write check before launching）；
    // 其余用例不碰真磁盘，cli:launch 在各平台上都照旧同步交给 launchProvider。
    workspaceWriteCheck: { platform: 'darwin', probe: async () => undefined },
    ...({ transformSystemSnapshot } as object),
    ...extraOptions,
  })
  return {
    dispose,
    service,
    accountService,
    extensionService,
    providerExtensionService,
    runtimeLog,
    paymentWindow,
    sessionsService,
    providerSessionsService,
  }
}

beforeEach(() => {
  electronMocks.handlers.clear()
  electronMocks.handle.mockClear()
  electronMocks.removeHandler.mockClear()
  electronMocks.showOpenDialog.mockReset()
  electronMocks.showSaveDialog.mockReset()
  electronMocks.showMessageBox.mockReset()
  electronMocks.showMessageBox.mockResolvedValue({ response: 0 })
  electronMocks.openExternal.mockReset()
  electronMocks.openExternal.mockResolvedValue(undefined)
  electronMocks.openPath.mockReset()
  electronMocks.openPath.mockResolvedValue('')
  electronMocks.writeText.mockReset()
  electronMocks.readText.mockReset()
  electronMocks.readText.mockResolvedValue('')
  electronMocks.clearClipboard.mockReset()
  electronMocks.browserWindowFromWebContents.mockReset()
  electronMocks.browserWindowFromWebContents.mockReturnValue(undefined)
})

describe('registerIpcHandlers', () => {
  it('registers and disposes the existing IPC contract', () => {
    const { dispose } = register()
    // Electron does not care in which order handlers are registered, so the
    // comparison is sorted: parallel PRs can add channels anywhere. Reading
    // the raw handle() calls (not the deduplicating handlers map) still fails
    // on a channel registered twice, which real ipcMain.handle rejects.
    const expectedChannels = Object.values(ipcInvokeChannels).sort()
    expect(new Set(expectedChannels).size).toBe(expectedChannels.length)
    expect(electronMocks.handle.mock.calls.map(([channel]) => channel).sort()).toEqual(expectedChannels)

    dispose()

    expect(electronMocks.removeHandler.mock.calls.map(([channel]) => channel).sort()).toEqual(expectedChannels)
  })

  // 各域交回来的收尾要在撤通道时接上；漏接一项编译器不管（#1333）。换线路定点改写拿着的账号钩子
  // 要在这里放掉，不然撤了通道以后它还会按旧账号去备份、认密钥。
  it('unbinds the tool route account hooks when disposed', () => {
    const service = serviceStub()
    const bindToolRouteAccount = vi.fn()
    service.bindToolRouteAccount = bindToolRouteAccount
    const { dispose } = register(service)
    expect(bindToolRouteAccount).toHaveBeenCalledOnce()
    expect(bindToolRouteAccount.mock.calls[0][0]).toEqual({
      backup: expect.any(Function), skillAccount: expect.any(Function), accountKeyMatches: expect.any(Function),
    })

    dispose()

    expect(bindToolRouteAccount).toHaveBeenCalledTimes(2)
    expect(bindToolRouteAccount).toHaveBeenLastCalledWith(null)
  })

  // 只读匹配不能用来认领未记录的配置。只认当前账号
  // 缓存里签给这个工具的那把，签给别的工具的、读不出缓存、没登录都不认。
  it('recognizes only the key the signed-in account issued for that very tool', async () => {
    const service = serviceStub()
    const bindToolRouteAccount = vi.fn()
    service.bindToolRouteAccount = bindToolRouteAccount
    const accountService = accountServiceStub()
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 7 } } as never)
    const cached = [{ id: 11, provider: 'codex' as const, group: 'g', name: 'xingmang-desktop-codex', key: 'sk-codex-account-000' }]
    const managedCliKeys = { read: vi.fn(async () => cached), save: vi.fn(), remove: vi.fn() }
    register(service, undefined, undefined, accountService, undefined, managedCliKeys)
    const hooks = bindToolRouteAccount.mock.calls[0][0] as ToolRouteAccountHooks
    const matches = hooks.accountKeyMatches!

    await expect(matches('codex', 'sk-codex-account-000')).resolves.toBe(true)
    expect(managedCliKeys.read).toHaveBeenCalledWith(7)
    await expect(matches('grok', 'sk-codex-account-000')).resolves.toBe(false)
    await expect(matches('codex', 'sk-someone-else-000')).resolves.toBe(false)
    await expect(matches('codex', '')).resolves.toBe(false)
    managedCliKeys.read.mockRejectedValueOnce(new Error('cache corrupt'))
    await expect(matches('codex', 'sk-codex-account-000')).resolves.toBe(false)
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: false } as never)
    await expect(matches('codex', 'sk-codex-account-000')).resolves.toBe(false)
  })

  it('routes global acceleration through trusted IPC and rejects unknown modes', async () => {
    const state = { scope: 'xm-account:7', phase: 'unavailable' as const, mode: 'system-proxy' as const,
      totalSeconds: 3600, remainingSeconds: null, sessionSeconds: 0, measuredAt: new Date().toISOString(), connectedAt: null, line: null, error: null }
    const acceleration = {
      getAccelerationState: vi.fn(async () => state),
      startAcceleration: vi.fn(async () => state),
      stopAcceleration: vi.fn(async () => state),
    }
    register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub(), undefined, undefined, { acceleration })
    const start = electronMocks.handlers.get('acceleration:start')!
    const read = electronMocks.handlers.get('acceleration:get-state')!
    const stop = electronMocks.handlers.get('acceleration:stop')!
    expect(() => start(trustedEvent('https://attacker.example'), 'xm-account:7', 'tun')).toThrow('非应用页面')
    expect(() => start(trustedEvent(), 'xm-account:7', 'global')).toThrow('加速模式无效')
    expect(() => read(trustedEvent(), {})).toThrow()
    expect(() => stop(trustedEvent(), '')).toThrow()
    expect(acceleration.startAcceleration).not.toHaveBeenCalled()
    await expect(read(trustedEvent(), 'xm-account:7')).resolves.toEqual(state)
    await start(trustedEvent(), 'xm-account:7', 'tun')
    await stop(trustedEvent(), 'xm-account:7')
    expect(acceleration.startAcceleration).toHaveBeenCalledWith('xm-account:7', 'tun')
    expect(acceleration.stopAcceleration).toHaveBeenCalledWith('xm-account:7')
    // 「仍然连接」只能是布尔：这条参数代表用户对冲突提示做了决定。
    expect(() => start(trustedEvent(), 'xm-account:7', 'tun', undefined, 'yes')).toThrow('加速冲突确认参数无效')
    await start(trustedEvent(), 'xm-account:7', 'system-proxy', 'jp-01', true)
    expect(acceleration.startAcceleration).toHaveBeenLastCalledWith('xm-account:7', 'system-proxy', 'jp-01', true)
  })

  it('logs an acceleration state read only when the state actually changed', async () => {
    const base = { scope: 'xm-account:7', phase: 'active' as const, mode: 'system-proxy' as const,
      totalSeconds: 3600, remainingSeconds: 1200, sessionSeconds: 60, measuredAt: new Date().toISOString(),
      connectedAt: '2026-09-22T10:00:00.000Z', line: null, error: null }
    const states = [
      base,
      { ...base, remainingSeconds: 1185, sessionSeconds: 75 },
      { ...base, remainingSeconds: 1170, sessionSeconds: 90 },
      { ...base, phase: 'idle' as const, connectedAt: null, remainingSeconds: 1170 },
      { ...base, phase: 'idle' as const, connectedAt: null, remainingSeconds: 1170 },
    ]
    const acceleration = {
      getAccelerationState: vi.fn(async () => states.shift()!),
      startAcceleration: vi.fn(), stopAcceleration: vi.fn(),
    }
    const { runtimeLog } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub(), undefined, undefined, { acceleration })
    const read = electronMocks.handlers.get('acceleration:get-state')!
    for (let index = 0; index < 5; index += 1) await read(trustedEvent(), 'xm-account:7')

    const logged = vi.mocked(runtimeLog.log).mock.calls.filter(([, , event]) => event === 'acceleration:get-state')
    expect(logged).toHaveLength(2)
    expect(acceleration.getAccelerationState).toHaveBeenCalledTimes(5)
  })

  it('forwards the renderer activity report with its sender and refuses anything but a busy flag and the named work', async () => {
    const onRendererActivity = vi.fn()
    register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub(), undefined, undefined, {}, { onRendererActivity })
    const report = electronMocks.handlers.get('window:report-activity')!
    const event = trustedEvent()
    await report(event, { busy: true })
    expect(onRendererActivity).toHaveBeenCalledWith(event.sender, { busy: true })
    await report(event, { busy: true, work: ['video-compose', 'chat'] })
    expect(onRendererActivity).toHaveBeenLastCalledWith(event.sender, { busy: true, work: ['video-compose', 'chat'] })
    await report(event, { busy: true, work: ['chat', 'chat'] })
    expect(onRendererActivity).toHaveBeenLastCalledWith(event.sender, { busy: true, work: ['chat'] })
    await report(event, { busy: true, work: ['video-image', 'video-compose', 'chat'] })
    expect(onRendererActivity).toHaveBeenLastCalledWith(event.sender, { busy: true, work: ['video-image', 'video-compose', 'chat'] })
    await report(event, { busy: false, work: [] })
    expect(onRendererActivity).toHaveBeenLastCalledWith(event.sender, { busy: false })
    for (const bad of [
      undefined, null, { busy: 'yes' }, { busy: false, extra: 1 }, [true],
      { busy: true, work: 'chat' }, { busy: true, work: ['canvas'] }, { busy: true, work: [1] },
      // Never more entries than there are kinds: the list stays bounded however the renderer is driven.
      { busy: true, work: ['chat', 'chat', 'chat', 'chat'] },
    ]) {
      await expect(Promise.resolve().then(() => report(trustedEvent(), bad))).rejects.toThrow('界面忙闲报告格式错误')
    }
    expect(onRendererActivity).toHaveBeenCalledTimes(5)
  })

  it('hands every notice the renderer reads to the host so a released window can tell when a new one arrives', async () => {
    const accountService = accountServiceStub()
    const notice = { id: 'n1', text: '维护通知' }
    accountService.getNotice = vi.fn(async () => notice)
    const onAccountNotice = vi.fn()
    register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, {}, { onAccountNotice })
    const readNotice = electronMocks.handlers.get('account:get-notice')!
    await expect(readNotice(trustedEvent(), 'cached')).resolves.toEqual(notice)
    expect(onAccountNotice).toHaveBeenCalledWith(notice)
  })

  it('keeps routine notice and subscription polling out of the feedback report but logs slow reads and recoveries', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(0)
      const marker = `newapi-${'a'.repeat(64)}`
      const accountService = accountServiceStub()
      const getNotice = vi.fn(async () => null)
      accountService.getNotice = getNotice
      vi.mocked(accountService.getSessionState).mockReturnValue({
        authenticated: true,
        account: { userId: 7, username: 'notice-reader', group: null, role: 1, quota: 100, usedQuota: 0 },
      })
      vi.mocked(accountService.getSubscriptionSelf).mockResolvedValue({ subscriptions: [] } as never)
      const announcementReads = { sync: vi.fn(async (_scope: string, ids: string[]) => ids) }
      const { runtimeLog } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, { announcementReads })
      const readNotice = electronMocks.handlers.get('account:get-notice')!
      const readSubscription = electronMocks.handlers.get('account:get-subscription-self')!
      const syncReads = electronMocks.handlers.get('account:sync-local-notice-reads')!

      await readNotice(trustedEvent())
      await syncReads(trustedEvent(), 'xm-account:7', [marker])
      getNotice.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 3_500)
        return null
      })
      await readNotice(trustedEvent())
      getNotice.mockRejectedValueOnce(new Error('账号服务请求超时'))
      await expect(readNotice(trustedEvent())).rejects.toThrow('账号服务请求超时')
      // Another channel succeeding in between neither counts as nor clears the notice recovery.
      await readSubscription(trustedEvent())
      await readNotice(trustedEvent())
      await readNotice(trustedEvent())

      const polled = new Set(['account:get-notice', 'account:sync-local-notice-reads', 'account:get-subscription-self'])
      const logged = vi.mocked(runtimeLog.log).mock.calls
        .filter(([, , event]) => polled.has(event))
        .map(([level, , event, , detail]) => [event, level, (detail as { recovered?: boolean }).recovered === true])
      expect(logged).toEqual([
        ['account:get-notice', 'debug', false],
        ['account:sync-local-notice-reads', 'debug', false],
        ['account:get-notice', 'info', false],
        ['account:get-notice', 'error', false],
        ['account:get-subscription-self', 'debug', false],
        ['account:get-notice', 'info', true],
        ['account:get-notice', 'debug', false],
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('builds the acceleration change key from state fields only, ignoring the ticking remaining time', () => {
    const state = { scope: 'a', phase: 'active', mode: 'system-proxy', line: { id: 'jp-01' }, connectedAt: 'x', error: null }
    expect(accelerationStateLogKey({ ...state, remainingSeconds: 10 })).toBe(accelerationStateLogKey({ ...state, remainingSeconds: 9 }))
    expect(accelerationStateLogKey(state)).not.toBe(accelerationStateLogKey({ ...state, line: { id: 'hk-01' } }))
    expect(accelerationStateLogKey(state)).not.toBe(accelerationStateLogKey({ ...state, error: '线路断开' }))
    expect(accelerationStateLogKey(state)).not.toBe(accelerationStateLogKey({ ...state, scope: 'b' }))
    expect(accelerationStateLogKey(null)).toBeNull()
    expect(accelerationStateLogKey({ phase: 'active' })).toBeNull()
  })

  it('routes a fixed acceleration redemption through trusted IPC without logging the hidden code', async () => {
    const result = { status: 'redeemed' as const, addedSeconds: 600, state: {
      scope: 'xm-account:7', phase: 'idle' as const, mode: 'system-proxy' as const,
      totalSeconds: 1800, remainingSeconds: 1800, sessionSeconds: 0,
      measuredAt: new Date().toISOString(), connectedAt: null, line: null, error: null,
    } }
    const acceleration = {
      getAccelerationState: vi.fn(), startAcceleration: vi.fn(), stopAcceleration: vi.fn(),
      redeemAccelerationCode: vi.fn(async () => result),
    }
    const { runtimeLog } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub(), undefined, undefined, { acceleration })
    const redeem = electronMocks.handlers.get('acceleration:redeem-code')!
    expect(() => redeem(trustedEvent('https://attacker.example'), 'xm-account:7', accelerationBonusCode)).toThrow('非应用页面')
    for (const invalid of [null, {}, '', 'x'.repeat(65)]) expect(() => redeem(trustedEvent(), 'xm-account:7', invalid)).toThrow()
    expect(acceleration.redeemAccelerationCode).not.toHaveBeenCalled()
    await expect(redeem(trustedEvent(), 'xm-account:7', accelerationBonusCode)).resolves.toEqual(result)
    expect(acceleration.redeemAccelerationCode).toHaveBeenCalledExactlyOnceWith('xm-account:7', accelerationBonusCode)
    expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain(accelerationBonusCode)
  })

  it.each(['stopping', 'error'] as const)('logs an incomplete acceleration stop as a warning without changing the %s response', async (phase) => {
    const state = { scope: 'xm-account:7', phase, mode: 'system-proxy' as const,
      totalSeconds: 1200, remainingSeconds: 1100, sessionSeconds: 100, measuredAt: new Date().toISOString(),
      connectedAt: null, line: null, error: '加速尚未完全停止，正在保留恢复状态，请再次点击停止。' }
    const acceleration = {
      getAccelerationState: vi.fn(async () => state), startAcceleration: vi.fn(async () => state),
      stopAcceleration: vi.fn(async () => state),
    }
    const { runtimeLog } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub(), undefined, undefined, { acceleration })
    await expect(electronMocks.handlers.get('acceleration:stop')!(trustedEvent(), 'xm-account:7')).resolves.toEqual(state)
    expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'ipc', 'acceleration:stop', '停止加速尚未完成，已保留恢复状态',
      expect.objectContaining({ phase, durationMs: expect.any(Number) }))
    expect(runtimeLog.log.mock.calls.some((call) => call[0] === 'info' && call[2] === 'acceleration:stop')).toBe(false)
  })

  it('continues to log a confirmed idle acceleration stop as completed', async () => {
    const state = { scope: 'xm-account:7', phase: 'idle' as const, mode: 'system-proxy' as const,
      totalSeconds: 1200, remainingSeconds: 1100, sessionSeconds: 100, measuredAt: new Date().toISOString(),
      connectedAt: null, line: null, error: null }
    const acceleration = { getAccelerationState: vi.fn(async () => state), startAcceleration: vi.fn(async () => state),
      stopAcceleration: vi.fn(async () => state) }
    const { runtimeLog } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub(), undefined, undefined, { acceleration })
    await expect(electronMocks.handlers.get('acceleration:stop')!(trustedEvent(), 'xm-account:7')).resolves.toEqual(state)
    expect(runtimeLog.log).toHaveBeenCalledWith('info', 'ipc', 'acceleration:stop', expect.stringContaining('完成'),
      expect.objectContaining({ durationMs: expect.any(Number) }))
  })

  it('marks one fetched announcement read only through trusted account IPC with valid IDs', async () => {
    const accountService = accountServiceStub()
    accountService.markNoticeRead = vi.fn(async () => undefined)
    register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService)
    const handler = electronMocks.handlers.get('account:mark-notice-read')!
    expect(() => handler(trustedEvent('https://attacker.example/'), 'notice-hash', '7')).toThrow('非应用页面')
    for (const id of [null, {}, '', 'x'.repeat(129)]) expect(() => handler(trustedEvent(), id, '7')).toThrow()
    for (const entryId of [undefined, null, {}, 7, '', '0', '-1', '01', '1.5', ' 7 ', '7/read', '9007199254740992']) {
      expect(() => handler(trustedEvent(), 'notice-hash', entryId)).toThrow('公告条目 ID 格式错误')
    }
    expect(accountService.markNoticeRead).not.toHaveBeenCalled()
    await expect(handler(trustedEvent(), 'notice-hash', '7')).resolves.toBeUndefined()
    expect(accountService.markNoticeRead).toHaveBeenCalledWith('notice-hash', '7')
  })

  describe('local announcement read persistence', () => {
    const marker = `newapi-${'a'.repeat(64)}`
    const authenticated = { authenticated: true, account: { userId: 7, username: 'notice-reader', group: null, role: 1, quota: 100, usedQuota: 0 } }
    const setup = (announcementReads = { sync: vi.fn(async (_scope: string, ids: string[]) => ids) }) => {
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue(authenticated)
      register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, { announcementReads })
      return { accountService, announcementReads, handler: electronMocks.handlers.get('account:sync-local-notice-reads')! }
    }

    it('requires a trusted sender and validates every entry before touching the store', async () => {
      const f = setup()
      expect(() => f.handler(trustedEvent('https://attacker.example/'), 'xm-account:7', [marker])).toThrow('非应用页面')
      for (const scope of ['xm-account:0', 'xm-account:07', 'xm-account:../7', 'api-account:7', null]) {
        await expect(f.handler(trustedEvent(), scope, [marker])).rejects.toThrow('账号标识')
      }
      for (const ids of [null, {}, [7], ['invalid'], new Array(1), Array(201).fill(marker)]) {
        await expect(f.handler(trustedEvent(), 'xm-account:7', ids)).rejects.toThrow('条目标识')
      }
      expect(f.announcementReads.sync).not.toHaveBeenCalled()
      await expect(f.handler(trustedEvent(), 'xm-account:7', [marker])).resolves.toEqual([marker])
      expect(f.announcementReads.sync).toHaveBeenCalledWith('xm-account:7', [marker])
    })

    it('rejects cross-account, logged-out and Sub2API contexts even with the same numeric user ID', async () => {
      const f = setup()
      await expect(f.handler(trustedEvent(), 'xm-account:8', [])).rejects.toThrow('账号上下文已变化')
      vi.mocked(f.accountService.getSessionState).mockReturnValue({ authenticated: false, account: null })
      await expect(f.handler(trustedEvent(), 'xm-account:7', [])).rejects.toThrow('账号上下文已变化')
      for (const metadata of [{ siteId: 'solov-api' }, { realmId: 'api-account' }]) {
        vi.mocked(f.accountService.getSessionState).mockReturnValue({ ...authenticated, ...metadata })
        await expect(f.handler(trustedEvent(), 'xm-account:7', [])).rejects.toThrow('账号上下文已变化')
      }
      expect(f.announcementReads.sync).not.toHaveBeenCalled()
    })

    it.each(['different-account', 'logout-login', 'different-realm'] as const)('does not return a stale read list after an awaited session change: %s', async (change) => {
      let complete!: (ids: string[]) => void
      const f = setup({ sync: vi.fn(() => new Promise<string[]>((resolve) => { complete = resolve })) })
      const pending = f.handler(trustedEvent(), 'xm-account:7', [marker])
      if (change === 'different-account') vi.mocked(f.accountService.getSessionState).mockReturnValue({ ...authenticated, account: { ...authenticated.account, userId: 8 } })
      else if (change === 'different-realm') vi.mocked(f.accountService.getSessionState).mockReturnValue({ ...authenticated, ...{ realmId: 'api-account' } })
      else vi.mocked(f.accountService.getSessionRevision).mockReturnValue(1)
      complete([marker])
      await expect(pending).rejects.toThrow('账号上下文已变化')
    })

    it('reports unavailable persistence instead of pretending a marker was saved', async () => {
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue(authenticated)
      register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService)
      await expect(electronMocks.handlers.get('account:sync-local-notice-reads')!(trustedEvent(), 'xm-account:7', [marker])).rejects.toThrow('保存服务暂不可用')
    })
  })

  describe('saved-account switch isolation', () => {
    const origin = new URL(resolveRelaySite(undefined).accountBaseUrl!).origin
    const accountA = { authenticated: true, account: { userId: 1, username: 'account-a', group: null, role: 1, quota: 100, usedQuota: 0 } }
    const accountB = { authenticated: true, account: { userId: 2, username: 'account-b', group: null, role: 1, quota: 200, usedQuota: 0 } }
    const id = savedAccountId(origin, 2)
    const setup = () => {
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue(accountA)
      const savedAccounts = { list: vi.fn(async () => []), getSession: vi.fn(async () => ({ userId: 2, cookies: ['refresh_token=saved-private-cookie'] })), remove: vi.fn(async () => undefined) }
      const chatService = { cancelUser: vi.fn(() => 1), cancelAll: vi.fn(() => 2), dispose: vi.fn() }
      const imageService = { cancelUser: vi.fn(() => 1), cancelAll: vi.fn(() => 2) }
      const videoService = { cancelUser: vi.fn(() => 1), cancelAll: vi.fn(() => 2) }
      const registered = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, { savedAccounts, chatService, imageService, videoService } as never)
      return { ...registered, savedAccounts, chatService, imageService, videoService, handler: electronMocks.handlers.get('account:switch-saved')! }
    }

    it.each(['invalid-session', 'network-failure', 'encrypted-index-failure'] as const)('does not cancel A or close its payment window when switching fails: %s', async (failure) => {
      const h = setup()
      if (failure === 'network-failure') vi.mocked(h.accountService.switchSession).mockRejectedValueOnce(new Error('请求超时'))
      if (failure === 'encrypted-index-failure') h.savedAccounts.getSession.mockRejectedValueOnce(new Error('系统加密服务不可用'))
      await expect(h.handler(trustedEvent(), id)).rejects.toThrow()
      expect(h.accountService.getSessionState()).toEqual(accountA)
      expect(h.chatService.cancelUser).not.toHaveBeenCalled()
      expect(h.chatService.cancelAll).not.toHaveBeenCalled()
      expect(h.imageService.cancelUser).not.toHaveBeenCalled()
      expect(h.imageService.cancelAll).not.toHaveBeenCalled()
      expect(h.videoService.cancelUser).not.toHaveBeenCalled()
      expect(h.videoService.cancelAll).not.toHaveBeenCalled()
      expect(h.paymentWindow.destroy).not.toHaveBeenCalled()
      expect(h.accountService.logout).not.toHaveBeenCalled()
    })

    it('deduplicates a pending target and cancels only A after B has been verified', async () => {
      const h = setup()
      let accept!: (value: boolean) => void
      vi.mocked(h.accountService.switchSession).mockImplementationOnce(() => new Promise<boolean>((resolve) => { accept = resolve }))
      const first = h.handler(trustedEvent(), id)
      const duplicate = h.handler(trustedEvent(), id)
      await vi.waitFor(() => expect(h.accountService.switchSession).toHaveBeenCalledOnce())
      expect(h.chatService.cancelUser).not.toHaveBeenCalled()
      expect(h.videoService.cancelUser).not.toHaveBeenCalled()
      expect(h.paymentWindow.destroy).not.toHaveBeenCalled()
      expect(() => h.handler(trustedEvent(), savedAccountId(origin, 3))).toThrow('正在切换账号')
      vi.mocked(h.accountService.getSessionState).mockReturnValue(accountB)
      accept(true)
      await expect(first).resolves.toEqual(accountB)
      await expect(duplicate).resolves.toEqual(accountB)
      expect(h.savedAccounts.getSession).toHaveBeenCalledWith(id, origin)
      expect(h.chatService.cancelUser).toHaveBeenCalledExactlyOnceWith(1)
      expect(h.imageService.cancelUser).toHaveBeenCalledExactlyOnceWith(1)
      expect(h.videoService.cancelUser).toHaveBeenCalledExactlyOnceWith(1)
      expect(h.videoService.cancelAll).not.toHaveBeenCalled()
      expect(h.chatService.cancelAll).not.toHaveBeenCalled()
      expect(h.imageService.cancelAll).not.toHaveBeenCalled()
      expect(h.paymentWindow.destroy).toHaveBeenCalledOnce()
      expect(h.accountService.logout).not.toHaveBeenCalled()
      expect(JSON.stringify(await duplicate)).not.toContain('saved-private-cookie')
    })

    it('switching to the current account is a no-op and cannot cancel its tasks', async () => {
      const h = setup()
      await expect(h.handler(trustedEvent(), savedAccountId(origin, 1))).resolves.toEqual(accountA)
      expect(h.savedAccounts.getSession).not.toHaveBeenCalled()
      expect(h.accountService.switchSession).not.toHaveBeenCalled()
      expect(h.chatService.cancelUser).not.toHaveBeenCalled()
      expect(h.chatService.cancelAll).not.toHaveBeenCalled()
      expect(h.imageService.cancelUser).not.toHaveBeenCalled()
      expect(h.paymentWindow.destroy).not.toHaveBeenCalled()
    })

    it.each(['logout', 'different-account', 'same-account-reauthentication', 'pending-login'] as const)('does not proceed after the session changes during saved credential read: %s', async (transition) => {
      const h = setup()
      let resolveCandidate!: (session: { userId: number; cookies: string[] }) => void
      h.savedAccounts.getSession.mockImplementationOnce(() => new Promise((resolve) => { resolveCandidate = resolve }))
      const rejected = expect(h.handler(trustedEvent(), id)).rejects.toThrow('账号已切换')
      await vi.waitFor(() => expect(h.savedAccounts.getSession).toHaveBeenCalledOnce())
      vi.mocked(h.accountService.getSessionRevision).mockReturnValue(1)
      if (transition === 'logout') vi.mocked(h.accountService.getSessionState).mockReturnValue({ authenticated: false, account: null })
      if (transition === 'different-account') vi.mocked(h.accountService.getSessionState).mockReturnValue(accountB)
      // Reauthentication may expose the same user ID, and pending login may
      // leave the same public profile. Only the internal revision distinguishes them.
      resolveCandidate({ userId: 2, cookies: ['refresh_token=private-candidate'] })
      await rejected
      expect(h.accountService.switchSession).not.toHaveBeenCalled()
      expect(h.chatService.cancelUser).not.toHaveBeenCalled()
      expect(h.imageService.cancelUser).not.toHaveBeenCalled()
      expect(h.paymentWindow.destroy).not.toHaveBeenCalled()
    })

    it('rejects an invalid ID or untrusted sender before touching a saved credential', () => {
      const h = setup()
      expect(() => h.handler(trustedEvent(), '../account-session.dat')).toThrow('账号标识无效')
      expect(() => h.handler(trustedEvent('https://attacker.example/'), id)).toThrow('非应用页面')
      expect(h.savedAccounts.getSession).not.toHaveBeenCalled()
      expect(h.accountService.switchSession).not.toHaveBeenCalled()
      expect(h.chatService.cancelUser).not.toHaveBeenCalled()
    })

    it('never exposes credential fields while listing or permits removing the active identity', async () => {
      const h = setup()
      h.savedAccounts.list.mockResolvedValueOnce([
        { id: savedAccountId(origin, 1), origin, userId: 1, username: 'A', updatedAt: '2026-09-07T00:00:00.000Z', cookies: ['must-not-leak'] },
        { id: 'different-site', origin: 'https://other.example.com', userId: 1, username: 'Other', updatedAt: '2026-09-07T00:00:00.000Z' },
      ] as never)
      const listed = await electronMocks.handlers.get('account:list-saved')!(trustedEvent())
      expect(listed).toEqual([{ id: savedAccountId(origin, 1), origin, userId: 1, username: 'A', updatedAt: '2026-09-07T00:00:00.000Z' }])
      expect(JSON.stringify(listed)).not.toContain('must-not-leak')
      await expect(electronMocks.handlers.get('account:remove-saved')!(trustedEvent(), savedAccountId(origin, 1))).rejects.toThrow('当前账号')
      expect(h.savedAccounts.remove).not.toHaveBeenCalled()
    })
  })

  describe('deep link sender forwarding', () => {
    it('returns null for unavailable deep links and delegates the exact sender when supported', () => {
      register()
      expect(electronMocks.handlers.get('navigation:take-deep-link')!(trustedEvent())).toBeNull()
      const takeExternalDeepLink = vi.fn(() => ({ kind: 'invite' as const, code: 'fixture-code' }))
      register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub(), undefined, undefined, { takeExternalDeepLink })
      const owner = trustedEvent()
      const handler = electronMocks.handlers.get('navigation:take-deep-link')!
      expect(handler(owner)).toEqual({ kind: 'invite', code: 'fixture-code' })
      expect(takeExternalDeepLink).toHaveBeenCalledExactlyOnceWith(owner.sender)
      expect(() => handler(trustedEvent('https://attacker.example/'))).toThrow('非应用页面')
      expect(takeExternalDeepLink).toHaveBeenCalledOnce()
    })
  })

  describe('feedback preview snapshot contracts', () => {
    // 预览留着的是整份反馈报告；撤通道时这一项收尾要接上，漏接编译器不管（#1333）。
    it('forgets the previewed reports when the handlers are disposed', async () => {
      const { runtimeLog, dispose } = register()
      runtimeLog.captureFeedbackReport
        .mockResolvedValueOnce({ text: 'before dispose\n', entries: 1 })
        .mockResolvedValueOnce({ text: 'after dispose\n', entries: 2 })
      const owner = trustedEvent()
      const preview = await electronMocks.handlers.get('runtime-logs:preview-feedback')!(owner) as { id: string }
      const copy = electronMocks.handlers.get('runtime-logs:copy-feedback')!

      dispose()

      await expect(copy(owner, preview.id)).resolves.toEqual({
        entries: 2,
        regenerated: { id: expect.any(String), text: 'after dispose\n', entries: 2 },
      })
      expect(electronMocks.writeText).toHaveBeenCalledExactlyOnceWith('after dispose\n')
    })

    it('copies and exports exactly the previewed text and count despite later log changes', async () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-feedback-ipc-'))
      try {
        const { runtimeLog } = register()
        runtimeLog.captureFeedbackReport.mockResolvedValueOnce({ text: 'preview snapshot A\n', entries: 7 })
        const owner = trustedEvent()
        const preview = await electronMocks.handlers.get('runtime-logs:preview-feedback')!(owner) as { id: string; text: string; entries: number }
        runtimeLog.feedbackReport.mockResolvedValue('newer unpreviewed snapshot B\n')
        await expect(electronMocks.handlers.get('runtime-logs:copy-feedback')!(owner, preview.id)).resolves.toEqual({ entries: 7 })
        expect(electronMocks.writeText).toHaveBeenCalledExactlyOnceWith(preview.text)
        const outputPath = path.join(directory, 'report.txt')
        electronMocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: outputPath })
        await expect(electronMocks.handlers.get('runtime-logs:export-feedback')!(owner, preview.id)).resolves.toEqual({ outputPath })
        expect(fs.readFileSync(outputPath, 'utf8')).toBe(preview.text)
        expect(runtimeLog.feedbackReport).not.toHaveBeenCalled()
        expect(runtimeLog.snapshot).not.toHaveBeenCalled()
        expect(runtimeLog.captureFeedbackReport).toHaveBeenCalledOnce()
      } finally { fs.rmSync(directory, { recursive: true, force: true }) }
    })

    it('isolates previews by sender and regenerates an expired or superseded report instead of failing', async () => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000)
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-feedback-ipc-'))
      try {
        const { runtimeLog } = register()
        runtimeLog.captureFeedbackReport
          .mockResolvedValueOnce({ text: 'owner first\n', entries: 1 })
          .mockResolvedValueOnce({ text: 'other sender own\n', entries: 2 })
          .mockResolvedValueOnce({ text: 'owner current\n', entries: 3 })
          .mockResolvedValueOnce({ text: 'owner after superseded\n', entries: 4 })
          .mockResolvedValueOnce({ text: 'owner after expiry\n', entries: 5 })
          .mockResolvedValueOnce({ text: 'owner export after expiry\n', entries: 6 })
        const owner = trustedEvent()
        const getPreview = electronMocks.handlers.get('runtime-logs:preview-feedback')!
        const copy = electronMocks.handlers.get('runtime-logs:copy-feedback')!
        const first = await getPreview(owner) as { id: string }
        // Another window presenting the owner's id never receives the owner's text.
        const foreign = await copy(trustedEvent(undefined, 102), first.id) as { regenerated: { text: string } }
        expect(foreign.regenerated.text).toBe('other sender own\n')
        expect(electronMocks.writeText).toHaveBeenLastCalledWith('other sender own\n')
        const current = await getPreview(owner) as { id: string }
        const superseded = await copy(owner, first.id) as { entries: number; regenerated: { id: string; text: string; entries: number } }
        expect(superseded).toEqual({ entries: 4, regenerated: { id: expect.any(String), text: 'owner after superseded\n', entries: 4 } })
        expect(superseded.regenerated.id).not.toBe(current.id)
        clock.mockReturnValue(100_000 + 30 * 60 * 1_000 + 1)
        const expired = await copy(owner, superseded.regenerated.id) as { regenerated: { id: string; text: string } }
        expect(expired.regenerated.text).toBe('owner after expiry\n')
        expect(electronMocks.writeText).toHaveBeenLastCalledWith('owner after expiry\n')
        // The regenerated report is itself a live preview: copying it again reuses it.
        await expect(copy(owner, expired.regenerated.id)).resolves.toEqual({ entries: 5 })
        clock.mockReturnValue(100_000 + 61 * 60 * 1_000)
        const outputPath = path.join(directory, 'report.txt')
        electronMocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: outputPath })
        await expect(electronMocks.handlers.get('runtime-logs:export-feedback')!(owner, expired.regenerated.id)).resolves.toEqual({
          outputPath,
          regenerated: { id: expect.any(String), text: 'owner export after expiry\n', entries: 6 },
        })
        expect(fs.readFileSync(outputPath, 'utf8')).toBe('owner export after expiry\n')
        expect(runtimeLog.feedbackReport).not.toHaveBeenCalled()
      } finally {
        clock.mockRestore()
        fs.rmSync(directory, { recursive: true, force: true })
      }
    })

    it('reports a failed regeneration without copying or opening the save dialog', async () => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000)
      try {
        const { runtimeLog } = register()
        const owner = trustedEvent()
        const preview = await electronMocks.handlers.get('runtime-logs:preview-feedback')!(owner) as { id: string }
        clock.mockReturnValue(100_000 + 30 * 60 * 1_000 + 1)
        runtimeLog.captureFeedbackReport.mockRejectedValue(new Error('日志读取失败'))
        await expect(electronMocks.handlers.get('runtime-logs:copy-feedback')!(owner, preview.id)).rejects.toThrow('日志读取失败')
        await expect(electronMocks.handlers.get('runtime-logs:export-feedback')!(owner, preview.id)).rejects.toThrow('日志读取失败')
        await expect(electronMocks.handlers.get('runtime-logs:copy-feedback')!(owner, 'x'.repeat(65))).rejects.toThrow('反馈报告标识')
        expect(electronMocks.writeText).not.toHaveBeenCalled()
        expect(electronMocks.showSaveDialog).not.toHaveBeenCalled()
      } finally { clock.mockRestore() }
    })

    it('retains the chosen snapshot across the save dialog while a new preview is generated', async () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-feedback-ipc-'))
      try {
        const { runtimeLog } = register()
        runtimeLog.captureFeedbackReport.mockResolvedValueOnce({ text: 'chosen preview A\n', entries: 1 }).mockResolvedValueOnce({ text: 'later preview B\n', entries: 2 })
        const owner = trustedEvent()
        const first = await electronMocks.handlers.get('runtime-logs:preview-feedback')!(owner) as { id: string }
        let choosePath!: (value: unknown) => void
        electronMocks.showSaveDialog.mockImplementationOnce(() => new Promise((resolve) => { choosePath = resolve }))
        const exporting = electronMocks.handlers.get('runtime-logs:export-feedback')!(owner, first.id)
        await electronMocks.handlers.get('runtime-logs:preview-feedback')!(owner)
        const outputPath = path.join(directory, 'report.txt')
        choosePath({ canceled: false, filePath: outputPath })
        await expect(exporting).resolves.toEqual({ outputPath })
        expect(fs.readFileSync(outputPath, 'utf8')).toBe('chosen preview A\n')
      } finally { fs.rmSync(directory, { recursive: true, force: true }) }
    })

    it('tells the window whether the report carries any self-check result, also after regenerating it', async () => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000)
      try {
        let checked = false
        const { runtimeLog } = register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
          diagnosticsService: {
            run: vi.fn(),
            checkConnection: vi.fn(),
            checkExternalConnection: vi.fn(),
            exportLatest: vi.fn(),
            hasSelfCheckResult: () => checked,
          },
        })
        runtimeLog.captureFeedbackReport
          .mockResolvedValueOnce({ text: 'before checking\n', entries: 1 })
          .mockResolvedValueOnce({ text: 'after checking\n', entries: 2 })
        const owner = trustedEvent()
        const preview = await electronMocks.handlers.get('runtime-logs:preview-feedback')!(owner) as { id: string }
        expect(preview).toEqual({ id: expect.any(String), text: 'before checking\n', entries: 1, selfChecked: false })
        // The customer went to the check page and came back after the preview expired.
        checked = true
        clock.mockReturnValue(100_000 + 30 * 60 * 1_000 + 1)
        await expect(electronMocks.handlers.get('runtime-logs:copy-feedback')!(owner, preview.id)).resolves.toEqual({
          entries: 2,
          regenerated: { id: expect.any(String), text: 'after checking\n', entries: 2, selfChecked: true },
        })
      } finally { clock.mockRestore() }
    })

    it('allows clipboard retry and save cancellation without changing the preview', async () => {
      const { runtimeLog } = register()
      const owner = trustedEvent()
      const preview = await electronMocks.handlers.get('runtime-logs:preview-feedback')!(owner) as { id: string; text: string }
      electronMocks.writeText.mockRejectedValueOnce(new Error('Clipboard unavailable'))
      await expect(electronMocks.handlers.get('runtime-logs:copy-feedback')!(owner, preview.id)).rejects.toThrow('Clipboard unavailable')
      await expect(electronMocks.handlers.get('runtime-logs:copy-feedback')!(owner, preview.id)).resolves.toEqual({ entries: 0 })
      electronMocks.showSaveDialog.mockResolvedValueOnce({ canceled: true })
      await expect(electronMocks.handlers.get('runtime-logs:export-feedback')!(owner, preview.id)).resolves.toBeNull()
      expect(electronMocks.writeText).toHaveBeenLastCalledWith(preview.text)
      expect(runtimeLog.captureFeedbackReport).toHaveBeenCalledOnce()
    })
  })

  // J1：「复制给客服」以前是页面等完报告再自己写剪贴板，客户等的那几秒切去微信，窗口没了焦点就写不进去。
  // 现在页面只交留言，主进程拼好、现取报告、自己写剪贴板；格式是定死的，页面给不了别的内容。
  describe('feedback message copy', () => {
    const message = {
      type: 'idea',
      description: '  点「打开」后终端闪一下就关了 ',
      contact: ' wx-test ',
      identity: '账号 test-user · 星芒AI管理工具 0.2.24 · Windows',
      lastFailure: '最近一次出错：14:37 打开 Codex：网络超时',
      attachReport: true,
    }

    it('builds the message in the main process and copies it with a freshly captured report', async () => {
      const { runtimeLog } = register()
      runtimeLog.captureFeedbackReport.mockResolvedValueOnce({ text: 'fresh report\n', entries: 3 })
      const owner = trustedEvent()
      await expect(electronMocks.handlers.get('runtime-logs:copy-feedback')!(owner, message)).resolves.toEqual({ entries: 3 })
      expect(electronMocks.writeText).toHaveBeenCalledExactlyOnceWith([
        '留言反馈 · 功能建议',
        '点「打开」后终端闪一下就关了',
        '联系方式：wx-test',
        '账号 test-user · 星芒AI管理工具 0.2.24 · Windows',
        '最近一次出错：14:37 打开 Codex：网络超时',
        '',
        'fresh report\n',
      ].join('\n'))
      expect(runtimeLog.captureFeedbackReport).toHaveBeenCalledOnce()
    })

    it('copies only what the customer wrote when the report is not attached', async () => {
      const { runtimeLog } = register()
      await expect(electronMocks.handlers.get('runtime-logs:copy-feedback')!(trustedEvent(), {
        type: 'bug', description: '想要深色图标', contact: '  ', attachReport: false,
      })).resolves.toEqual({ entries: 0 })
      expect(electronMocks.writeText).toHaveBeenCalledExactlyOnceWith('留言反馈 · 遇到问题\n想要深色图标')
      expect(runtimeLog.captureFeedbackReport).not.toHaveBeenCalled()
      expect(runtimeLog.feedbackReport).not.toHaveBeenCalled()
    })

    it('still copies what the customer wrote and logs why when the report cannot be made', async () => {
      const { runtimeLog } = register()
      runtimeLog.captureFeedbackReport.mockRejectedValueOnce(new Error('日志读取失败'))
      await expect(electronMocks.handlers.get('runtime-logs:copy-feedback')!(trustedEvent(), message)).resolves.toEqual({ entries: 0, reportMissing: true })
      const copied = electronMocks.writeText.mock.calls.at(-1)?.[0]
      expect(copied).toMatch(/^留言反馈 · 功能建议\n点「打开」后终端闪一下就关了\n/)
      expect(copied).toMatch(/\n反馈报告：本次未能生成$/)
      expect(runtimeLog.log).toHaveBeenCalledWith('error', 'ipc', 'runtime-logs:preview-feedback', 'runtime-logs:preview-feedback失败：日志读取失败', expect.anything())
    })

    it('masks a key pasted into the description before it reaches the clipboard', async () => {
      register()
      await electronMocks.handlers.get('runtime-logs:copy-feedback')!(trustedEvent(), {
        type: 'other', description: '我的 key 是 sk-abcdefghijklmnopqrstuvwxyz0123456789', attachReport: false,
      })
      expect(electronMocks.writeText.mock.calls.at(-1)?.[0]).not.toContain('sk-abcdefghijklmnopqrstuvwxyz0123456789')
    })

    it('refuses anything but the fixed message shape without touching the clipboard or the logs', async () => {
      const { runtimeLog } = register()
      const copy = electronMocks.handlers.get('runtime-logs:copy-feedback')!
      const refused: unknown[] = [
        // A free-form first line: the type must be one of the three values, never a label.
        { ...message, type: '遇到问题' },
        { ...message, type: 'constructor' },
        // Extra fields could smuggle another format onto the clipboard.
        { ...message, text: 'anything at all' },
        { ...message, report: 'forged report' },
        { type: 'bug', description: '打不开' },
        { ...message, attachReport: 'yes' },
        { ...message, description: '   ' },
        { ...message, description: undefined },
        { ...message, description: 'x'.repeat(200_001) },
        { ...message, description: 'a\0b' },
        { ...message, contact: 7 },
        { ...message, identity: 'x'.repeat(4_097) },
        { ...message, lastFailure: ['line'] },
      ]
      for (const request of refused) {
        await expect(copy(trustedEvent(), request)).rejects.toThrow('反馈留言格式错误')
      }
      expect(electronMocks.writeText).not.toHaveBeenCalled()
      expect(runtimeLog.captureFeedbackReport).not.toHaveBeenCalled()
      expect(runtimeLog.feedbackReport).not.toHaveBeenCalled()
    })

    it('keeps refusing a message from a page that is not the app', () => {
      register()
      expect(() => electronMocks.handlers.get('runtime-logs:copy-feedback')!(trustedEvent('https://attacker.example/'), message)).toThrow('非应用页面')
      expect(electronMocks.writeText).not.toHaveBeenCalled()
    })
  })

  it('pastes into a chat for the signed-in account with only a checked count from the page', async () => {
    const accountService = accountServiceStub()
    vi.mocked(accountService.getSessionState).mockReturnValue({
      authenticated: true,
      account: { userId: 7 },
    } as never)
    const chatAttachments = {
      pick: vi.fn(async () => []),
      paste: vi.fn(async () => []),
      readDataUri: vi.fn(async () => ''),
    }
    register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, { chatAttachments } as never)
    const paste = electronMocks.handlers.get('chat:paste-image')!

    for (const remaining of [undefined, '3', 1.5, Number.NaN, { count: 3 }]) {
      expect(() => paste(trustedEvent(), remaining)).toThrow('聊天图片数量格式错误')
    }
    expect(chatAttachments.paste).not.toHaveBeenCalled()

    await expect(paste(trustedEvent(), 3)).resolves.toEqual([])
    expect(chatAttachments.paste).toHaveBeenCalledExactlyOnceWith(7, 3)
  })

  it('binds chat requests and cancellation to the trusted sender without exposing credentials', async () => {
    const accountService = accountServiceStub()
    vi.mocked(accountService.getSessionState).mockReturnValue({
      authenticated: true,
      account: { userId: 7 },
    } as never)
    const chatCredentials = {
      listGroups: vi.fn(async () => [{ name: 'codex-pro', description: 'Codex', ratio: 1 }]),
      prepareGroup: vi.fn(async () => ({
        group: 'codex-pro', models: ['gpt-5.6-sol'], keyCreated: false,
      })),
      resolveCredential: vi.fn(),
    }
    const chatService = {
      start: vi.fn(() => ({ requestId: 'request-1', accepted: true as const })),
      cancel: vi.fn(() => false),
      cancelSender: vi.fn(() => 0),
      cancelUser: vi.fn(() => 0),
      cancelAll: vi.fn(() => 0),
      activeCount: vi.fn(() => 0),
      whenIdle: vi.fn(async () => undefined),
      dispose: vi.fn(),
    }
    const imageService = {
      generate: vi.fn(async () => []),
      edit: vi.fn(async () => []),
      retryDownload: vi.fn(async () => []),
      cancel: vi.fn(() => ({ canceled: true, mayStillComplete: true })),
      cancelSender: vi.fn(() => 0),
      cancelUser: vi.fn(() => 0),
      cancelAll: vi.fn(() => 0),
    }
    const { dispose } = register(
      serviceStub(),
      'C:\\app-data\\logs',
      undefined,
      accountService,
      undefined,
      undefined,
      { chatCredentials, chatService, imageService } as never,
    )
    const start = electronMocks.handlers.get('chat:start')!
    const input = {
      requestId: 'request-1',
      group: 'codex-pro',
      model: 'gpt-5.6-sol',
      messages: [{ role: 'user', content: 'hello' }],
    }

    expect(() => start(trustedEvent('https://attacker.example/', 9), input))
      .toThrow('已拒绝来自非应用页面的操作请求')
    expect(chatService.start).not.toHaveBeenCalled()

    const ownerEvent = trustedEvent(undefined, 17)
    expect(start(ownerEvent, input)).toEqual({ requestId: 'request-1', accepted: true })
    expect(chatService.start).toHaveBeenCalledWith(expect.objectContaining({ senderId: 17, ...input, expectedUserId: 7 }))
    expect(JSON.stringify(await start(trustedEvent(undefined, 18), input))).not.toMatch(/apiKey|Authorization|Bearer|sk-secret/i)

    const generateImage = electronMocks.handlers.get('chat:generate-image')!
    await expect(generateImage(trustedEvent(undefined, 17), {
      requestId: 'image-1', group: '生图分组', model: 'gpt-image-2', prompt: '海浪', imageResolution: '4K',
    })).resolves.toEqual([])
    expect(imageService.generate).toHaveBeenCalledWith(17, {
      requestId: 'image-1', group: '生图分组', model: 'gpt-image-2', prompt: '海浪', imageResolution: '4K', expectedUserId: 7,
    })
    expect(() => generateImage(trustedEvent(undefined, 17), {
      requestId: 'image-bad', group: '生图分组', model: 'gpt-image-2', prompt: '海浪', imageResolution: '8K',
    })).toThrow('生图清晰度格式错误')

    // Exactly what the chat page sends: all seven fields, quality left undefined
    // for models without a quality picker, and a multi-line prompt.
    imageService.generate.mockClear()
    await expect(generateImage(trustedEvent(undefined, 17), {
      requestId: 'image-2', group: '生图分组', model: 'gpt-image-2', prompt: '海浪\n\t远处有船',
      size: '1024x1024', quality: undefined, imageResolution: '1K',
    })).resolves.toEqual([])
    expect(imageService.generate).toHaveBeenCalledWith(17, {
      requestId: 'image-2', group: '生图分组', model: 'gpt-image-2', prompt: '海浪\n\t远处有船',
      size: '1024x1024', imageResolution: '1K', expectedUserId: 7,
    })

    // The chat page now holds the canvas standard: a field it never sends, such
    // as a smuggled account id, is refused instead of silently dropped.
    imageService.generate.mockClear()
    const base = { requestId: 'image-3', group: '生图分组', model: 'gpt-image-2', prompt: '海浪' }
    for (const [input, message] of [
      [{ ...base, expectedUserId: 99 }, '生图请求格式错误'],
      [{ ...base, projectId: 'p' }, '生图请求格式错误'],
      [{ ...base, model: 'gpt-image-2\n' }, '生图模型格式错误'],
      [{ ...base, model: 'm'.repeat(129) }, '生图模型格式错误'],
      [{ ...base, size: 'x'.repeat(33) }, '生图尺寸格式错误'],
      [{ ...base, prompt: '海浪\x1B[31m' }, '生图提示词格式错误'],
      [{ ...base, quality: ['high'] }, '生图画质格式错误'],
      [{ ...base, imageResolution: ['4K'] }, '生图清晰度格式错误'],
    ] as const) {
      expect(() => generateImage(trustedEvent(undefined, 17), input)).toThrow(message)
    }
    expect(imageService.generate).not.toHaveBeenCalled()

    // Reference images turn the request into an edit. They are only opaque ids
    // the main process issued; the image service reads them through readOwned
    // for the signed-in account, so no path or foreign asset can come in here.
    const reference = 'r'.repeat(43)
    await expect(generateImage(trustedEvent(undefined, 17), { ...base, sourceAssetIds: [reference, 's'.repeat(43)] })).resolves.toEqual([])
    expect(imageService.edit).toHaveBeenCalledWith(17, { ...base, sourceAssetIds: [reference, 's'.repeat(43)], expectedUserId: 7 })
    expect(imageService.generate).not.toHaveBeenCalled()
    imageService.edit.mockClear()
    for (const sourceAssetIds of [[], [reference, reference], ['../../etc/passwd'], ['C:\\Users\\a.png'], [42], Array.from({ length: 5 }, (_, index) => String(index).repeat(43)), reference]) {
      expect(() => generateImage(trustedEvent(undefined, 17), { ...base, sourceAssetIds })).toThrow('生图参考图格式错误')
    }
    expect(imageService.edit).not.toHaveBeenCalled()

    // 重新下载 names only the request: the link stays in the main process and
    // is looked up for the account signed in now, never one the page names.
    const retryDownload = electronMocks.handlers.get('chat:retry-image-download')!
    await expect(retryDownload(trustedEvent(undefined, 17), 'image-1')).resolves.toEqual([])
    expect(imageService.retryDownload).toHaveBeenCalledWith(7, 'image-1')
    expect(() => retryDownload(trustedEvent('https://attacker.example/', 9), 'image-1')).toThrow('已拒绝来自非应用页面的操作请求')
    for (const requestId of ['', 42, { requestId: 'image-1' }, 'x'.repeat(161)]) {
      expect(() => retryDownload(trustedEvent(undefined, 17), requestId)).toThrow('生图请求标识')
    }
    expect(imageService.retryDownload).toHaveBeenCalledOnce()

    const cancel = electronMocks.handlers.get('chat:cancel')!
    expect(cancel(trustedEvent(undefined, 22), 'request-1')).toEqual({
      canceled: true,
      mayStillComplete: true,
    })
    expect(chatService.cancel).toHaveBeenCalledWith(22, 'request-1', 7)
    expect(imageService.cancel).toHaveBeenCalledWith(22, 'request-1', 7)
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: false, account: null })
    expect(() => start(ownerEvent, input)).toThrow('请先登录账号')
    expect(cancel(ownerEvent, 'request-1')).toEqual({ canceled: false, mayStillComplete: false })
    expect(chatService.cancel).toHaveBeenCalledOnce()
    expect(imageService.cancel).toHaveBeenCalledOnce()

    const destroyed = vi.mocked(ownerEvent.sender.once).mock.calls.find(([event]) => event === 'destroyed')?.[1]
    expect(destroyed).toBeTypeOf('function')
    ;(destroyed as () => void)()
    expect(chatService.cancelSender).toHaveBeenCalledWith(17)
    expect(imageService.cancelSender).toHaveBeenCalledWith(17)

    dispose()
  })

  it('validates chat history requests, forwards them to the file store and keeps their content out of the log', async () => {
    const chatHistory = {
      read: vi.fn(async () => ({ index: '{"secret":"chat body"}', conversations: [{ key: 'a', content: 'chat body' }] })),
      write: vi.fn(async () => undefined),
      idle: vi.fn(async () => undefined),
    }
    const { runtimeLog, dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub(), undefined, undefined, {}, { chatHistory })
    const read = electronMocks.handlers.get('chat-history:read')!
    const write = electronMocks.handlers.get('chat-history:write')!
    const input = { scope: 'xm-account:7', index: 'chat body index', keys: ['a'], put: [{ key: 'a', content: 'chat body' }] }

    expect(() => write(trustedEvent('https://attacker.example/', 9), input)).toThrow('已拒绝来自非应用页面的操作请求')
    expect(() => write(trustedEvent(), { ...input, keys: ['../a'], put: [] })).toThrow('聊天对话标识无效')
    expect(() => read(trustedEvent(), 7)).toThrow('聊天记录归属无效')
    expect(chatHistory.write).not.toHaveBeenCalled()
    expect(chatHistory.read).not.toHaveBeenCalled()

    await expect(write(trustedEvent(), input)).resolves.toBeUndefined()
    expect(chatHistory.write).toHaveBeenCalledWith(input)
    await expect(read(trustedEvent(), 'xm-account:7')).resolves.toMatchObject({ conversations: [{ key: 'a' }] })
    expect(chatHistory.read).toHaveBeenCalledWith('xm-account:7')
    expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain('chat body')
    dispose()
  })

  it('validates video draft requests, forwards them to the file store and keeps their content out of the log', async () => {
    const videoStudioProjects = {
      read: vi.fn(async () => ({ index: '{"version":1}', projects: [{ key: 'a', content: 'storyboard body' }] })),
      write: vi.fn(async () => undefined),
      idle: vi.fn(async () => undefined),
    }
    const { runtimeLog, dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub(), undefined, undefined, {}, { videoStudioProjects })
    const read = electronMocks.handlers.get('video-studio:read-projects')!
    const write = electronMocks.handlers.get('video-studio:write-projects')!
    const input = { scope: 'xm-account:7', put: [{ key: 'a', content: 'storyboard body' }], remove: ['b'] }

    expect(() => write(trustedEvent('https://attacker.example/', 9), input)).toThrow('已拒绝来自非应用页面的操作请求')
    expect(() => write(trustedEvent(), { ...input, put: [{ key: '../a', content: 'x' }] })).toThrow('视频草稿写入列表无效')
    expect(() => write(trustedEvent(), { ...input, remove: ['a'] })).toThrow('视频草稿写入和删除列表冲突')
    expect(() => read(trustedEvent(), 7)).toThrow('视频草稿归属无效')
    expect(videoStudioProjects.write).not.toHaveBeenCalled()
    expect(videoStudioProjects.read).not.toHaveBeenCalled()

    // Like the chat record, it is not tied to the live session: the old account's last save lands while a switch is under way.
    await expect(write(trustedEvent(), input)).resolves.toBeUndefined()
    expect(videoStudioProjects.write).toHaveBeenCalledWith(input)
    await expect(read(trustedEvent(), 'xm-account:7')).resolves.toMatchObject({ projects: [{ key: 'a' }] })
    expect(videoStudioProjects.read).toHaveBeenCalledWith('xm-account:7')
    expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain('storyboard body')
    dispose()

    const bare = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub())
    expect(() => electronMocks.handlers.get('video-studio:read-projects')!(trustedEvent(), 'xm-account:7')).toThrow('视频草稿存储未就绪')
    expect(() => electronMocks.handlers.get('video-studio:write-projects')!(trustedEvent(), input)).toThrow('视频草稿存储未就绪')
    bare.dispose()
  })

  it('hands the chat page answer to a quit that asked for one, and only from the app itself', () => {
    const chatHistoryFlush = { acknowledge: vi.fn() }
    const { dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub(), undefined, undefined, {}, { chatHistoryFlush })
    const flushed = electronMocks.handlers.get('chat-history:flushed')!

    expect(() => flushed(trustedEvent('https://attacker.example/', 9), 'request-1')).toThrow('已拒绝来自非应用页面的操作请求')
    expect(() => flushed(trustedEvent(), 7)).toThrow()
    expect(() => flushed(trustedEvent(), 'x'.repeat(161))).toThrow()
    expect(chatHistoryFlush.acknowledge).not.toHaveBeenCalled()

    expect(flushed(trustedEvent(), 'request-1')).toBeUndefined()
    expect(chatHistoryFlush.acknowledge).toHaveBeenCalledWith('request-1')
    dispose()
  })

  it('accepts the chat page answer without anything waiting for it', () => {
    const { dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub())
    expect(electronMocks.handlers.get('chat-history:flushed')!(trustedEvent(), 'request-1')).toBeUndefined()
    dispose()
  })

  describe('video channels', () => {
    const clipId = 'C'.repeat(43)
    const imageId = 'I'.repeat(43)
    const storedClip = {
      assetId: clipId, localUrl: `xingmang-asset://video/${clipId}`, mimeType: 'video/mp4' as const,
      fileName: `xingmang-${clipId}.mp4`, taskId: 'task_1', width: 720, height: 1280, durationSeconds: 6,
    }
    const clip = { assetId: clipId, thumbnailUrl: assetThumbnailUrl(clipId, 'video'), width: 720, height: 1280, durationSeconds: 6 }

    function signedIn(userId: number | null = 7) {
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue((userId === null
        ? { authenticated: false }
        : { authenticated: true, account: { userId } }) as never)
      return accountService
    }

    function videoServiceStub() {
      return {
        generate: vi.fn(async (_senderId: number, _input: unknown, progress?: AiOperationProgressObserver) => {
          await progress?.onStage('processing')
          await progress?.onProgress?.({ value: 41.6, health: 'delayed' })
          await progress?.onStage('downloading')
          return storedClip
        }),
        resumeRequest: vi.fn(async (_senderId: number, _userId: number, _requestId: string, progress?: AiOperationProgressObserver) => {
          await progress?.onStage('processing')
          return storedClip
        }),
        cancel: vi.fn(() => ({ canceled: true, mayStillComplete: true })),
        cancelSender: vi.fn(() => 0),
        cancelUser: vi.fn(() => 0),
        cancelAll: vi.fn(() => 0),
      }
    }

    it('forwards the original video request and its retry flag without resubmitting on a recovery error', async () => {
      const videoService = videoServiceStub()
      const { dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, signedIn(), undefined, undefined, {}, { videoService })
      const generate = electronMocks.handlers.get('video:generate')!
      const input = { requestId: 'previous', group: '视频分组', model: 'grok-video', prompt: '海浪', seconds: '6', recoveryRetry: true }
      const review = '这笔作品待核对，已保留原记录。请勿重新提交，以免重复扣费。'
      videoService.generate.mockRejectedValueOnce(new Error(review))
      await expect(generate(trustedEvent(undefined, 17), { ...input, recoveryRetry: 1 })).rejects.toThrow('视频重试标记格式错误')
      await expect(generate(trustedEvent(undefined, 17), input)).rejects.toThrow(review)
      expect(videoService.generate).toHaveBeenCalledExactlyOnceWith(17, { ...input, expectedUserId: 7 }, expect.any(Object))
      dispose()
    })

    it('generates a clip for the signed-in account, forwards progress to the asking window and hands back no paths', async () => {
      const accountService = signedIn()
      const videoService = videoServiceStub()
      const { dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, {}, { videoService })
      const generate = electronMocks.handlers.get('video:generate')!
      const input = { requestId: 'video-1', group: '视频分组', model: 'grok-video', prompt: '海浪', seconds: '6', imageAssetIds: [imageId] }

      expect(() => generate(trustedEvent('https://attacker.example/', 9), input)).toThrow('已拒绝来自非应用页面的操作请求')
      await expect(generate(trustedEvent(undefined, 17), { ...input, projectId: 'p' })).rejects.toThrow('视频请求包含未知字段')
      expect(videoService.generate).not.toHaveBeenCalled()

      // The page wrote this shot's request id to localStorage just before calling; it reaches disk before the paid
      // request leaves, so a crash or power cut right after submitting cannot lose the order that was paid for.
      const flushStorageData = vi.fn()
      const event = { ...trustedEvent(undefined, 17), sender: { ...trustedEvent(undefined, 17).sender, session: { flushStorageData } } }
      await expect(generate(event, input)).resolves.toEqual(clip)
      expect(videoService.generate).toHaveBeenCalledWith(17, { ...input, expectedUserId: 7 }, expect.any(Object))
      expect(flushStorageData).toHaveBeenCalledTimes(1)
      expect(flushStorageData.mock.invocationCallOrder[0]).toBeLessThan(videoService.generate.mock.invocationCallOrder[0])
      expect(event.sender.send.mock.calls).toEqual([
        ['video:progress', { requestId: 'video-1', stage: 'processing' }],
        ['video:progress', { requestId: 'video-1', stage: 'processing', value: 42, delayed: true }],
        ['video:progress', { requestId: 'video-1', stage: 'downloading' }],
      ])

      // The request id now lives in the storyboard file the main process writes: the save the page sent just before
      // has to land before the paid request leaves, for the same reason.
      let landed = false
      const videoStudioProjects = { read: vi.fn(), write: vi.fn(), idle: vi.fn(async () => { await Promise.resolve(); landed = true }) }
      const waiting = videoServiceStub()
      const landedAtSubmit: boolean[] = []
      waiting.generate.mockImplementation(async () => { landedAtSubmit.push(landed); return storedClip })
      const third = register(serviceStub(), 'C:\\app-data\\logs', undefined, signedIn(), undefined, undefined, {}, { videoService: waiting, videoStudioProjects })
      await expect(electronMocks.handlers.get('video:generate')!(trustedEvent(undefined, 17), input)).resolves.toEqual(clip)
      expect(landedAtSubmit).toEqual([true])
      third.dispose()
      register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, {}, { videoService })

      const cancel = electronMocks.handlers.get('video:cancel')!
      expect(cancel(trustedEvent(undefined, 17), 'video-1')).toEqual({ canceled: true, mayStillComplete: true })
      expect(videoService.cancel).toHaveBeenCalledWith(17, 'video-1', 7)

      const destroyed = vi.mocked(event.sender.once).mock.calls.find(([name]) => name === 'destroyed')?.[1]
      ;(destroyed as () => void)()
      expect(videoService.cancelSender).toHaveBeenCalledWith(17)
      dispose()
      expect(videoService.cancelAll).toHaveBeenCalled()

      const signedOut = videoServiceStub()
      const second = register(serviceStub(), 'C:\\app-data\\logs', undefined, signedIn(null), undefined, undefined, {}, { videoService: signedOut })
      await expect(electronMocks.handlers.get('video:generate')!(trustedEvent(), input)).rejects.toThrow('请先登录账号')
      expect(signedOut.generate).not.toHaveBeenCalled()
      expect(electronMocks.handlers.get('video:cancel')!(trustedEvent(), 'video-1')).toEqual({ canceled: false, mayStillComplete: false })
      expect(signedOut.cancel).not.toHaveBeenCalled()
      second.dispose()
    })

    it('tells the page to keep a submission the main process could not write down, then gets that copy onto disk', async () => {
      const videoService = videoServiceStub()
      videoService.generate.mockImplementationOnce(async (_senderId: number, _input: unknown, progress?: AiVideoProgressObserver) => {
        progress?.onSubmissionUnrecorded?.()
        await progress?.onStage('downloading')
        return storedClip
      })
      const { dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, signedIn(), undefined, undefined, {}, { videoService })
      const flushStorageData = vi.fn()
      const base = trustedEvent(undefined, 17)
      const event = { ...base, sender: { ...base.sender, session: { flushStorageData } } }
      await expect(electronMocks.handlers.get('video:generate')!(event, {
        requestId: 'shot-unrecorded', group: '视频分组', model: 'grok-video', prompt: '海浪', seconds: '6',
      })).resolves.toEqual(clip)
      expect(event.sender.send.mock.calls).toEqual([
        ['video:progress', { requestId: 'shot-unrecorded', stage: 'processing', unrecorded: true }],
        ['video:progress', { requestId: 'shot-unrecorded', stage: 'downloading' }],
      ])
      // Once before the request went out (the page's request id), and once more shortly after the page wrote this down:
      // the main process holds no copy of its own, so a crash in Chromium's few seconds of write delay would lose both.
      expect(flushStorageData).toHaveBeenCalledTimes(1)
      await vi.waitFor(() => expect(flushStorageData).toHaveBeenCalledTimes(2), { timeout: 5_000 })
      dispose()
    })

    it('refuses a new storyboard or clip while video studio is switched off but still collects one already paid for', async () => {
      const videoService = videoServiceStub()
      const chatService = { completeOnce: vi.fn(async () => '{}'), dispose: vi.fn() }
      const remoteFeatures = createRemoteFeatureGate()
      remoteFeatures.update(['video-studio'])
      const { dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, signedIn(), undefined, undefined, { chatService } as never, { videoService, remoteFeatures })

      await expect(electronMocks.handlers.get('video-studio:plan')!(trustedEvent(), {
        requestId: 'plan-1', group: '文字分组', model: 'gpt-6-astra', idea: '一只橘猫回家', shotCount: 1, secondsPerShot: 6, aspect: '9:16', captions: true,
      })).rejects.toThrow(/^视频剪辑已暂时停用，修复后将自动恢复。$/)
      await expect(electronMocks.handlers.get('video:generate')!(trustedEvent(), {
        requestId: 'video-1', group: '视频分组', model: 'grok-video', prompt: '海浪', seconds: '6', imageAssetIds: [imageId],
      })).rejects.toThrow(/^视频剪辑已暂时停用/)
      expect(chatService.completeOnce).not.toHaveBeenCalled()
      expect(videoService.generate).not.toHaveBeenCalled()
      await expect(electronMocks.handlers.get('video:resume')!(trustedEvent(), 'shot-1')).resolves.toEqual(clip)
      dispose()
    })

    it('stops a storyboard and a clip before the video studio switch has been checked', async () => {
      let finishCheck!: () => void
      const checking = new Promise<void>((resolve) => { finishCheck = resolve })
      const remoteFeatures = { assertOn: vi.fn(() => checking) }
      const videoService = videoServiceStub()
      videoService.cancel.mockReturnValue({ canceled: false, mayStillComplete: false })
      const chatService = { completeOnce: vi.fn(async () => '{}'), dispose: vi.fn() }
      const { dispose } = register(serviceStub(), undefined, undefined, signedIn(), undefined, undefined, { chatService } as never, { videoService, remoteFeatures })
      const event = trustedEvent()
      const cancel = electronMocks.handlers.get('video:cancel')!
      const plan = electronMocks.handlers.get('video-studio:plan')!(event, {
        requestId: 'plan-1', group: '文字分组', model: 'gpt-6-astra', idea: '一只橘猫回家', shotCount: 1, secondsPerShot: 6, aspect: '9:16', captions: true,
      })
      const video = electronMocks.handlers.get('video:generate')!(event, {
        requestId: 'video-1', group: '视频分组', model: 'grok-video', prompt: '海浪', seconds: '6',
      })
      expect(remoteFeatures.assertOn).toHaveBeenCalledTimes(2)
      const stops = ['plan-1', 'video-1'].map((id) => cancel(event, id))
      finishCheck()
      await Promise.all([
        expect(plan).rejects.toThrow('已停止生成分镜'),
        expect(video).rejects.toThrow('已取消视频请求'),
      ])
      expect(stops).toEqual(Array(2).fill({ canceled: true, mayStillComplete: false }))
      expect(chatService.completeOnce).not.toHaveBeenCalled()
      expect(videoService.generate).not.toHaveBeenCalled()
      expect(videoService.cancel).not.toHaveBeenCalled()
      dispose()
    })

    it.each(['stop', 'close'])('does not submit a clip after %s while its storyboard is being saved', async (action) => {
      let saved!: () => void
      const saving = new Promise<void>((resolve) => { saved = resolve })
      const videoStudioProjects = { read: vi.fn(), write: vi.fn(), idle: vi.fn(async () => {}).mockReturnValueOnce(saving) }
      const videoService = videoServiceStub()
      videoService.cancel.mockReturnValue({ canceled: false, mayStillComplete: false })
      const account = signedIn()
      const { dispose } = register(serviceStub(), undefined, undefined, account, undefined, undefined, {}, { videoService, videoStudioProjects })
      const generate = electronMocks.handlers.get('video:generate')!
      const cancel = electronMocks.handlers.get('video:cancel')!
      const input = { requestId: 'video-1', group: '视频分组', model: 'grok-video', prompt: '海浪', seconds: '6' }
      const event = trustedEvent(undefined, 17)
      const video = generate(event, input)
      await vi.waitFor(() => expect(videoStudioProjects.idle).toHaveBeenCalledOnce())
      if (action === 'stop') {
        expect(cancel(trustedEvent(undefined, 18), input.requestId)).toEqual({ canceled: false, mayStillComplete: false })
        vi.mocked(account.getSessionState).mockReturnValue(signedIn(8).getSessionState())
        expect(cancel(event, input.requestId)).toEqual({ canceled: false, mayStillComplete: false })
        vi.mocked(account.getSessionState).mockReturnValue(signedIn(7).getSessionState())
        expect(cancel(event, input.requestId)).toEqual({ canceled: true, mayStillComplete: false })
      } else {
        const destroyed = event.sender.once.mock.calls.find(([name]) => name === 'destroyed')?.[1]
        ;(destroyed as () => void)()
      }
      await expect(video).rejects.toThrow('已取消视频请求')
      saved()
      expect(videoService.generate).not.toHaveBeenCalled()
      if (action === 'stop') await expect(generate(event, input)).resolves.toEqual(clip)
      dispose()
    })

    describe('video session isolation', () => {
      const sid = '123e4567-e89b-42d3-a456-426614174000'
      const origin = new URL(resolveRelaySite(undefined).accountBaseUrl!).origin
      const storyboard = { title: '回家', shots: [{ prompt: '橘猫在雨里', caption: '下雨了' }] }
      const stoppedClip = { status: 'rejected', reason: { message: '已取消视频请求' } }
      const stoppedPlan = { status: 'rejected', reason: { message: '已停止生成分镜' } }
      const stoppedRequests = [stoppedClip, stoppedPlan, stoppedClip]
      const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

      function deferred() {
        let resolve!: () => void
        const promise = new Promise<void>((done) => { resolve = done })
        return { promise, resolve }
      }

      function setup(options: Pick<Parameters<typeof registerIpcHandlers>[0], 'accountWork' | 'videoStudioRequests'> = {}) {
        const account = signedIn()
        const initial = account.getSessionState()
        let revision = 0
        const changeSession = (userId: number | null) => {
          // 回到 A 时连公开资料的对象都不变，只有本次登录的版本号能区分。
          vi.mocked(account.getSessionState).mockReturnValue(userId === 7 ? initial : signedIn(userId).getSessionState())
          vi.mocked(account.getSessionRevision).mockReturnValue(++revision)
        }
        vi.mocked(account.logout).mockImplementation(() => changeSession(null))
        vi.mocked(account.switchSession).mockImplementation(async ({ userId }) => {
          changeSession(userId)
          return true
        })
        const savedAccounts = { list: vi.fn(), getSession: vi.fn(async () => ({ userId: 8, cookies: [] })), remove: vi.fn() }
        const chatService = {
          completeOnce: vi.fn(async () => JSON.stringify(storyboard)),
          cancelUser: vi.fn(), cancelAll: vi.fn(), dispose: vi.fn(),
        }
        const videoService = videoServiceStub()
        const assertOn = vi.fn(async () => {})
        const idle = vi.fn(async () => {})
        const { dispose } = register(serviceStub(), undefined, undefined, account, undefined, undefined, {
          savedAccounts, chatService: chatService as never, videoService,
        }, { ...options, remoteFeatures: { assertOn }, videoStudioProjects: { read: vi.fn(), write: vi.fn(), idle } })
        const event = trustedEvent()
        const invoke = (channel: string, ...args: unknown[]) => electronMocks.handlers.get(channel)!(event, ...args)
        const plan = () => invoke('video-studio:plan', {
          requestId: 'plan', group: '文字分组', model: 'gpt-6-astra', idea: '橘猫回家', shotCount: 1, secondsPerShot: 6, aspect: '9:16', captions: true,
        })
        const generate = (requestId: string) => invoke('video:generate', { requestId, group: '视频分组', model: 'grok-video', prompt: '海浪', seconds: '6' })
        const revoke = (current: boolean) => {
          vi.mocked(account.revokeLoginSession).mockImplementationOnce(async () => {
            if (current) changeSession(null)
            return { revokedSid: sid, current }
          })
          return invoke('account:revoke-login-session', sid)
        }
        const holdRequests = async () => {
          // 一段已经在等草稿落盘，另两单仍在等远端开关。两个等待都不依赖计时器。
          const saving = deferred()
          const checking = deferred()
          idle.mockReturnValueOnce(saving.promise)
          const first = generate('saving')
          await nextTurn()
          expect(idle).toHaveBeenCalledOnce()
          assertOn.mockReturnValueOnce(checking.promise).mockReturnValueOnce(checking.promise)
          const pending = Promise.allSettled([first, plan(), generate('checking')])
          expect(assertOn).toHaveBeenCalledTimes(3)
          return { pending, release() { saving.resolve(); checking.resolve() } }
        }
        return { invoke, changeSession, revoke, holdRequests, assertOn, plan, generate, chatService, videoService, dispose }
      }

      it.each(['switch-saved', 'logout', 'revoke-current'])('frees pending requests on %s before either wait finishes', async (action) => {
        const h = setup()
        const old = await h.holdRequests()
        if (action === 'switch-saved') await h.invoke('account:switch-saved', savedAccountId(origin, 8))
        else if (action === 'logout') await h.invoke('account:logout')
        else await h.revoke(true)
        const stopped = await Promise.race([old.pending, nextTurn()])
        if (action !== 'switch-saved') h.changeSession(7)

        // 新登录复用同一窗口的请求号，旧等待晚到也不能删掉新请求或补交旧单。
        const replacement = deferred()
        h.assertOn.mockReturnValue(replacement.promise)
        const fresh = Promise.allSettled([h.generate('saving'), h.plan(), h.generate('checking')])
        old.release()
        await nextTurn()
        expect(stopped).toMatchObject(stoppedRequests)
        expect(h.chatService.completeOnce).not.toHaveBeenCalled()
        expect(h.videoService.generate).not.toHaveBeenCalled()
        expect(h.invoke('video:cancel', 'saving')).toEqual({ canceled: true, mayStillComplete: false })
        expect(h.videoService.cancel).not.toHaveBeenCalled()
        replacement.resolve()
        await expect(fresh).resolves.toMatchObject([
          stoppedClip, { status: 'fulfilled', value: storyboard }, { status: 'fulfilled', value: clip },
        ])
        const expectedUserId = action === 'switch-saved' ? 8 : 7
        expect(h.chatService.completeOnce).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ expectedUserId }))
        expect(h.videoService.generate).toHaveBeenCalledExactlyOnceWith(101, expect.objectContaining({ requestId: 'checking', expectedUserId }), expect.any(Object))
        h.dispose()
      })

      it('drains the account work gate during quiesce without waiting for the feature check or project save', async () => {
        const accountWork = createAccountWorkGate({ revision: () => 0, assertReady: () => undefined })
        const videoStudioRequests = createVideoStudioRequests()
        const h = setup({ accountWork, videoStudioRequests })
        const old = await h.holdRequests()
        const idle = () => Promise.race([accountWork.whenIdle().then(() => true), nextTurn()])
        expect(await idle()).toBeUndefined()
        // 主进程先让旧账号的工作结束，才真正换账号。这里故意不推进登录版本号。
        videoStudioRequests.cancelPending()
        expect(await idle()).toBe(true)
        await expect(old.pending).resolves.toMatchObject(stoppedRequests)
        old.release()
        await nextTurn()
        expect(h.chatService.completeOnce).not.toHaveBeenCalled()
        expect(h.videoService.generate).not.toHaveBeenCalled()
        h.dispose()
      })

      it.each(['A-B-A', 'same-account reauthentication'])('blocks a silent revision change before handoff: %s', async (action) => {
        const h = setup()
        const old = await h.holdRequests()
        h.changeSession(action === 'A-B-A' ? 8 : null)
        h.changeSession(7)
        old.release()
        await expect(old.pending).resolves.toMatchObject(stoppedRequests)
        expect(h.chatService.completeOnce).not.toHaveBeenCalled()
        expect(h.videoService.generate).not.toHaveBeenCalled()
        h.dispose()
      })

      it('keeps pending requests when another login is revoked', async () => {
        const h = setup()
        const work = await h.holdRequests()
        await h.revoke(false)
        work.release()
        await expect(work.pending).resolves.toMatchObject([
          { status: 'fulfilled', value: clip }, { status: 'fulfilled', value: storyboard }, { status: 'fulfilled', value: clip },
        ])
        h.dispose()
      })

      it('does not pay for a storyboard retry after the login changed during the first answer', async () => {
        const h = setup()
        h.chatService.completeOnce.mockImplementationOnce(async () => {
          h.changeSession(7)
          return '无法解析'
        })
        await expect(h.plan()).rejects.toThrow('已停止生成分镜')
        expect(h.chatService.completeOnce).toHaveBeenCalledOnce()
        h.dispose()
      })

      it('leaves a submitted clip to the service when switching accounts', async () => {
        const h = setup()
        const canceled = new Error('视频服务已停止等待')
        const submitting = deferred()
        h.videoService.generate.mockImplementationOnce(async () => { await submitting.promise; throw canceled })
        const submitted = h.generate('submitted')
        await nextTurn()
        expect(h.videoService.generate).toHaveBeenCalledOnce()
        await h.invoke('account:switch-saved', savedAccountId(origin, 8))
        expect(h.videoService.cancelUser).toHaveBeenCalledExactlyOnceWith(7)
        expect(h.videoService.cancel).not.toHaveBeenCalled()
        expect(h.videoService.cancelAll).not.toHaveBeenCalled()
        submitting.resolve()
        await expect(submitted).rejects.toBe(canceled)
        h.dispose()
      })
    })

    it('rejects a duplicate clip and keeps service cancellation authoritative after handoff', async () => {
      let saved!: () => void
      const saving = new Promise<void>((resolve) => { saved = resolve })
      const videoStudioProjects = { read: vi.fn(), write: vi.fn(), idle: vi.fn(async () => {}).mockReturnValueOnce(saving) }
      const videoService = videoServiceStub()
      const { dispose } = register(serviceStub(), undefined, undefined, signedIn(), undefined, undefined, {}, { videoService, videoStudioProjects })
      const generate = electronMocks.handlers.get('video:generate')!
      const cancel = electronMocks.handlers.get('video:cancel')!
      const event = trustedEvent(undefined, 17)
      const input = { requestId: 'video-1', group: '视频分组', model: 'grok-video', prompt: '海浪', seconds: '6' }
      const video = generate(event, input)
      await expect(generate(event, input)).rejects.toThrow('该视频请求正在处理中')
      videoService.generate.mockImplementationOnce(async () => {
        await expect(generate(event, input)).rejects.toThrow('该视频请求正在处理中')
        expect(cancel(event, input.requestId)).toEqual({ canceled: true, mayStillComplete: true })
        return storedClip
      })
      saved()
      await expect(video).resolves.toEqual(clip)
      expect(videoService.generate).toHaveBeenCalledOnce()
      expect(videoService.cancel).toHaveBeenCalledWith(17, input.requestId, 7)
      dispose()
    })

    it('picks a clip back up by request id for the signed-in account and the asking window only', async () => {
      const videoService = videoServiceStub()
      const { runtimeLog, dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, signedIn(), undefined, undefined, {}, { videoService })
      const resume = electronMocks.handlers.get('video:resume')!

      expect(() => resume(trustedEvent('https://attacker.example/', 9), 'shot-1')).toThrow('已拒绝来自非应用页面的操作请求')
      await expect(resume(trustedEvent(undefined, 17), 'bad\u0000id')).rejects.toThrow('视频请求标识格式错误')
      await expect(resume(trustedEvent(undefined, 17), 'x'.repeat(161))).rejects.toThrow('视频请求标识格式错误')
      expect(videoService.resumeRequest).not.toHaveBeenCalled()

      const event = trustedEvent(undefined, 17)
      await expect(resume(event, ' shot-1 ')).resolves.toEqual(clip)
      expect(videoService.resumeRequest).toHaveBeenCalledWith(17, 7, 'shot-1', expect.any(Object))
      expect(event.sender.send.mock.calls).toEqual([['video:progress', { requestId: 'shot-1', stage: 'processing' }]])
      // Closing the window stops the wait the same way it stops a fresh request.
      const destroyed = vi.mocked(event.sender.once).mock.calls.find(([name]) => name === 'destroyed')?.[1]
      ;(destroyed as () => void)()
      expect(videoService.cancelSender).toHaveBeenCalledWith(17)

      videoService.resumeRequest.mockResolvedValueOnce(null as never)
      await expect(resume(trustedEvent(undefined, 17), 'never-sent')).resolves.toBeNull()
      expect(JSON.stringify(runtimeLog.log.mock.calls)).toContain('没有要接回的视频片段')
      dispose()

      const signedOut = videoServiceStub()
      const second = register(serviceStub(), 'C:\\app-data\\logs', undefined, signedIn(null), undefined, undefined, {}, { videoService: signedOut })
      await expect(electronMocks.handlers.get('video:resume')!(trustedEvent(), 'shot-1')).rejects.toThrow('请先登录账号')
      expect(signedOut.resumeRequest).not.toHaveBeenCalled()
      second.dispose()
    })

    it('writes a storyboard with the chosen text model and asks once more only when the answer is unreadable', async () => {
      const answer = JSON.stringify({ title: '回家', shots: [{ prompt: '橘猫在雨里', caption: '下雨了' }] })
      const chatService = {
        completeOnce: vi.fn<(input: { signal?: AbortSignal }) => Promise<string>>()
          .mockResolvedValueOnce('我先想想')
          .mockResolvedValueOnce(answer),
        dispose: vi.fn(),
      }
      const accountService = signedIn()
      const { dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, { chatService } as never)
      const planHandler = electronMocks.handlers.get('video-studio:plan')!
      const input = { requestId: 'plan-1', group: '文字分组', model: 'gpt-6-astra', idea: '一只橘猫回家', shotCount: 1, secondsPerShot: 6, aspect: '9:16', captions: true }

      await expect(planHandler(trustedEvent(), { ...input, shotCount: 20 })).rejects.toThrow('镜头数要在 1 到 12 个之间')
      await expect(planHandler(trustedEvent(), input)).resolves.toEqual({ title: '回家', shots: [{ prompt: '橘猫在雨里', caption: '下雨了' }] })
      expect(chatService.completeOnce).toHaveBeenCalledTimes(2)
      expect(chatService.completeOnce).toHaveBeenCalledWith({
        expectedUserId: 7,
        group: '文字分组',
        model: 'gpt-6-astra',
        messages: [{ role: 'system', content: expect.stringContaining('shots 正好 1 个') }, { role: 'user', content: '一只橘猫回家' }],
        parameters: { temperature: 0.7 },
        signal: expect.any(AbortSignal),
      })

      // A failed request is not asked again: that would only pay twice for the same failure.
      chatService.completeOnce.mockReset().mockRejectedValueOnce(new Error('当前余额不足'))
      await expect(planHandler(trustedEvent(), input)).rejects.toThrow('当前余额不足')
      expect(chatService.completeOnce).toHaveBeenCalledOnce()

      // An answer cut off at the output cap would be cut off again: no second paid request, and say what to change.
      chatService.completeOnce.mockReset().mockRejectedValueOnce(new AiAnswerCutOffError('length'))
      await expect(planHandler(trustedEvent(), input)).rejects.toThrow(videoStudioPlanTooLongMessage)
      expect(chatService.completeOnce).toHaveBeenCalledOnce()
      chatService.completeOnce.mockReset().mockRejectedValueOnce(new AiAnswerCutOffError('filtered'))
      await expect(planHandler(trustedEvent(), input)).rejects.toThrow(aiAnswerCutOffMessages.filtered)
      expect(chatService.completeOnce).toHaveBeenCalledOnce()

      chatService.completeOnce.mockReset().mockImplementation(({ signal }) => new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('已取消')), { once: true })
      }))
      const pending = planHandler(trustedEvent(undefined, 31), input)
      await vi.waitFor(() => expect(chatService.completeOnce).toHaveBeenCalledOnce())
      const cancel = electronMocks.handlers.get('video:cancel')!
      expect(cancel(trustedEvent(undefined, 32), 'plan-1')).toEqual({ canceled: false, mayStillComplete: false })
      vi.mocked(accountService.getSessionState).mockReturnValue(signedIn(8).getSessionState())
      const otherAccount = cancel(trustedEvent(undefined, 31), 'plan-1')
      vi.mocked(accountService.getSessionState).mockReturnValue(signedIn(7).getSessionState())
      const owner = cancel(trustedEvent(undefined, 31), 'plan-1')
      await expect(pending).rejects.toThrow('已停止生成分镜')
      expect(otherAccount).toEqual({ canceled: false, mayStillComplete: false })
      expect(owner).toEqual({ canceled: true, mayStillComplete: false })
      dispose()
    })

    it('reads, stores, opens and saves works by id for the signed-in account only, keeping paths out of the renderer and the log', async () => {
      const filePath = '/home/someone/Documents/XingmangAI/user-7/2026-10-25/xingmang-clip.mp4'
      const videoAssets = {
        readOwned: vi.fn(async () => ({ asset: storedClip, bytes: Buffer.from('ftyp-bytes') })),
        storeComposed: vi.fn(async () => ({ ...storedClip, taskId: undefined })),
        resolveOwnedFilePath: vi.fn(async () => filePath),
        saveAs: vi.fn(async (_userId: number, _assetId: string, authorize?: () => void | Promise<void>) => {
          await authorize?.()
          return true
        }),
      }
      electronMocks.openPath.mockResolvedValue('')
      const { runtimeLog, dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, signedIn(), undefined, undefined, {}, { videoAssets })

      await expect(electronMocks.handlers.get('video:read-clip')!(trustedEvent(), '../../secret')).rejects.toThrow('视频编号格式错误')
      expect(videoAssets.readOwned).not.toHaveBeenCalled()
      await expect(electronMocks.handlers.get('video:read-clip')!(trustedEvent(), clipId)).resolves.toEqual(Buffer.from('ftyp-bytes'))
      expect(videoAssets.readOwned).toHaveBeenCalledWith(7, clipId)

      const film = new Uint8Array([0, 0, 0, 16, 102, 116, 121, 112])
      await expect(electronMocks.handlers.get('video-studio:store-export')!(trustedEvent(), film)).resolves.toEqual(clip)
      expect(videoAssets.storeComposed).toHaveBeenCalledWith(7, Buffer.from(film))
      await expect(electronMocks.handlers.get('video-studio:store-export')!(trustedEvent(), 'not bytes')).rejects.toThrow('成片内容格式错误')

      await expect(electronMocks.handlers.get('video:open')!(trustedEvent(), clipId)).resolves.toBeUndefined()
      expect(videoAssets.resolveOwnedFilePath).toHaveBeenCalledWith(7, clipId)
      expect(electronMocks.openPath).toHaveBeenCalledWith(filePath)

      await expect(electronMocks.handlers.get('video:save-as')!(trustedEvent(), clipId)).resolves.toEqual({ saved: true })
      expect(videoAssets.saveAs).toHaveBeenCalledWith(7, clipId, expect.any(Function), undefined)
      // The film title only becomes the dialog's default file name, washed clean of anything that reads as a path.
      await expect(electronMocks.handlers.get('video:save-as')!(trustedEvent(), clipId, '..\\回家的猫/第 1 集')).resolves.toEqual({ saved: true })
      expect(videoAssets.saveAs).toHaveBeenLastCalledWith(7, clipId, expect.any(Function), '回家的猫 第 1 集.mp4')
      await expect(electronMocks.handlers.get('video:save-as')!(trustedEvent(), clipId, { path: 'C:\\Windows' })).rejects.toThrow('另存的文件名格式错误')
      expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain('XingmangAI')
      dispose()
    })

    it('lists the library for the signed-in account only, and only from a well-formed request', async () => {
      const page = { items: [{ assetId: clipId, mediaType: 'video' as const, createdAt: '2026-11-20T04:00:00.000Z', fileName: 'xingmang-clip.mp4' }], offset: 0, limit: 24, total: 1, hasMore: false, counts: { image: 0, video: 1, film: 1 } }
      const mediaAssets = { listOwnedLibrary: vi.fn(async () => page) }
      const accountService = signedIn()
      const { dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, {}, { mediaAssets })
      const list = electronMocks.handlers.get('library:list')!

      expect(() => list(trustedEvent('https://attacker.example/'), {})).toThrow('已拒绝来自非应用页面的操作请求')
      // The renderer names no account and no path: anything beyond the known fields is refused before the store is asked.
      for (const input of [undefined, { userId: 8 }, { kind: 'trash' }, { filmAssetIds: ['../../secret'] }, { limit: 500 }]) {
        expect(() => list(trustedEvent(), input)).toThrow('作品库请求格式错误')
      }
      expect(mediaAssets.listOwnedLibrary).not.toHaveBeenCalled()

      await expect(list(trustedEvent(), { kind: 'film', search: '橘猫', filmAssetIds: [clipId], matchedAssetIds: [clipId] })).resolves.toEqual(page)
      expect(mediaAssets.listOwnedLibrary).toHaveBeenCalledWith(7, { kind: 'film', search: '橘猫', filmAssetIds: [clipId], matchedAssetIds: [clipId] })

      vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: false } as never)
      expect(() => list(trustedEvent(), {})).toThrow('请先登录账号')
      expect(mediaAssets.listOwnedLibrary).toHaveBeenCalledOnce()
      dispose()

      // A registration without the library says so instead of failing somewhere deeper.
      const bare = register(serviceStub(), 'C:\\app-data\\logs', undefined, signedIn())
      expect(() => electronMocks.handlers.get('library:list')!(trustedEvent(), {})).toThrow('作品库未就绪')
      bare.dispose()
    })

    it('lists the library across canvas projects through the same channel when the project folders are wired in', async () => {
      const projectId = '11111111-1111-4111-8111-111111111111'
      const page = { items: [{ assetId: imageId, mediaType: 'image' as const, createdAt: '2026-11-20T04:00:00.000Z', fileName: 'xingmang-picture.png', canvas: { projectId, projectName: '双十一主图' } }], offset: 0, limit: 24, total: 1, hasMore: false, counts: { image: 1, video: 0, film: 0 } }
      const mediaAssets = { listOwnedLibrary: vi.fn(async () => { throw new Error('the account library alone must not answer') }) }
      const accountAssets = { listLibrary: vi.fn(async () => page), holderOf: vi.fn() }
      const { dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, signedIn(), undefined, undefined, {}, { mediaAssets, accountAssets })
      const list = electronMocks.handlers.get('library:list')!

      await expect(list(trustedEvent(), {})).resolves.toEqual(page)
      expect(accountAssets.listLibrary).toHaveBeenLastCalledWith(7, {})
      await expect(list(trustedEvent(), { canvasProjectId: projectId, kind: 'image', limit: 60 })).resolves.toEqual(page)
      expect(accountAssets.listLibrary).toHaveBeenLastCalledWith(7, { canvasProjectId: projectId, kind: 'image', limit: 60 })
      // The project is named by id only; a folder, a path or an account never comes from the page.
      for (const input of [{ canvasProjectId: '../../etc/passwd' }, { canvasProjectId: projectId, userId: 8 }, { workspace: 'C:\\Users' }]) {
        expect(() => list(trustedEvent(), input)).toThrow('作品库请求格式错误')
      }
      expect(() => list(trustedEvent('https://attacker.example/'), { canvasProjectId: projectId })).toThrow('已拒绝来自非应用页面的操作请求')
      expect(accountAssets.listLibrary).toHaveBeenCalledTimes(2)
      expect(mediaAssets.listOwnedLibrary).not.toHaveBeenCalled()
      dispose()

      // Without the project folders one project cannot be listed, and the account library still can.
      const alone = { listOwnedLibrary: vi.fn(async () => page) }
      const plain = register(serviceStub(), 'C:\\app-data\\logs', undefined, signedIn(), undefined, undefined, {}, { mediaAssets: alone })
      expect(() => electronMocks.handlers.get('library:list')!(trustedEvent(), { canvasProjectId: projectId })).toThrow('作品库未就绪')
      await expect(electronMocks.handlers.get('library:list')!(trustedEvent(), {})).resolves.toEqual(page)
      plain.dispose()
    })

    it('opens, saves and reads a canvas project\'s video from the folder that holds it, and still stores films in the account library', async () => {
      const projectPath = '/home/someone/projects/poster/assets/user-7/2026-11-20/xingmang-clip.mp4'
      const refused = async () => { throw new Error('the account library must not be asked for a project file') }
      const videoAssets = { readOwned: vi.fn(refused), resolveOwnedFilePath: vi.fn(refused), saveAs: vi.fn(refused), storeComposed: vi.fn(async () => ({ ...storedClip, taskId: undefined })) }
      const folder = {
        images: { copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(), readOwned: vi.fn() },
        videos: {
          readOwned: vi.fn(async () => ({ asset: storedClip, bytes: Buffer.from('project-bytes') })),
          resolveOwnedFilePath: vi.fn(async () => projectPath),
          saveAs: vi.fn(async (_userId: number, _assetId: string, authorize?: () => void | Promise<void>) => {
            await authorize?.()
            return true
          }),
        },
      }
      const accountAssets = { listLibrary: vi.fn(), holderOf: vi.fn(async () => folder) }
      electronMocks.openPath.mockResolvedValue('')
      const accountService = signedIn()
      const { runtimeLog, dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, {}, { videoAssets, accountAssets })

      await expect(electronMocks.handlers.get('video:read-clip')!(trustedEvent(), clipId)).resolves.toEqual(Buffer.from('project-bytes'))
      expect(accountAssets.holderOf).toHaveBeenLastCalledWith(7, 'video', clipId)
      expect(folder.videos.readOwned).toHaveBeenCalledWith(7, clipId)
      await expect(electronMocks.handlers.get('video:open')!(trustedEvent(), clipId)).resolves.toBeUndefined()
      expect(folder.videos.resolveOwnedFilePath).toHaveBeenCalledWith(7, clipId)
      expect(electronMocks.openPath).toHaveBeenLastCalledWith(projectPath)
      await expect(electronMocks.handlers.get('video:save-as')!(trustedEvent(), clipId, '回家的猫')).resolves.toEqual({ saved: true })
      expect(folder.videos.saveAs).toHaveBeenLastCalledWith(7, clipId, expect.any(Function), '回家的猫.mp4')
      // The id is checked before any folder is looked at, and the path stays out of the log.
      await expect(electronMocks.handlers.get('video:read-clip')!(trustedEvent(), '../../secret')).rejects.toThrow('视频编号格式错误')
      await expect(electronMocks.handlers.get('video:open')!(trustedEvent(), '../../secret')).rejects.toThrow('视频编号格式错误')
      expect(accountAssets.holderOf).toHaveBeenCalledTimes(3)
      expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain('projects/poster')

      // A film the editor makes is written to the account library, never into a project folder.
      const film = new Uint8Array([0, 0, 0, 16, 102, 116, 121, 112])
      await expect(electronMocks.handlers.get('video-studio:store-export')!(trustedEvent(), film)).resolves.toEqual(clip)
      expect(videoAssets.storeComposed).toHaveBeenCalledWith(7, Buffer.from(film))
      expect(accountAssets.holderOf).toHaveBeenCalledTimes(3)

      vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: false } as never)
      await expect(electronMocks.handlers.get('video:open')!(trustedEvent(), clipId)).rejects.toThrow('请先登录账号')
      expect(accountAssets.holderOf).toHaveBeenCalledTimes(3)
      dispose()
    })

    it('copies, saves and offers the menu of a canvas project\'s picture from the folder that holds it', async () => {
      const refused = async () => { throw new Error('the account library must not be asked for a project file') }
      const aiAssets = { copy: vi.fn(refused), saveAs: vi.fn(refused), contextMenu: vi.fn(refused) }
      const folder = {
        images: { copy: vi.fn(async () => undefined), saveAs: vi.fn(async () => true), contextMenu: vi.fn(async (_userId: number, _assetId: string, _authorize: () => void) => undefined), readOwned: vi.fn() },
        videos: { readOwned: vi.fn(), resolveOwnedFilePath: vi.fn(), saveAs: vi.fn() },
      }
      const accountAssets = { listLibrary: vi.fn(), holderOf: vi.fn(async () => folder) }
      const accountService = signedIn()
      const { dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, { aiAssets: aiAssets as never }, { accountAssets })

      await expect(electronMocks.handlers.get('chat:copy-asset')!(trustedEvent(), imageId)).resolves.toBeUndefined()
      expect(accountAssets.holderOf).toHaveBeenLastCalledWith(7, 'image', imageId)
      expect(folder.images.copy).toHaveBeenCalledWith(7, imageId)
      await expect(electronMocks.handlers.get('chat:save-asset')!(trustedEvent(), imageId)).resolves.toEqual({ saved: true })
      expect(folder.images.saveAs).toHaveBeenCalledWith(7, imageId)
      await expect(electronMocks.handlers.get('chat:asset-menu')!(trustedEvent(), imageId)).resolves.toBeUndefined()
      expect(folder.images.contextMenu).toHaveBeenCalledWith(7, imageId, expect.any(Function))
      // The menu the user opened is void once the account changed underneath it.
      const stillSameAccount = folder.images.contextMenu.mock.calls[0]![2]
      expect(() => stillSameAccount()).not.toThrow()
      vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 8 } } as never)
      expect(() => stillSameAccount()).toThrow('账号已切换，请重新打开图片菜单')
      vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: false } as never)
      await expect(electronMocks.handlers.get('chat:save-asset')!(trustedEvent(), imageId)).rejects.toThrow('请先登录账号')
      expect(accountAssets.holderOf).toHaveBeenCalledTimes(3)
      expect(aiAssets.saveAs).not.toHaveBeenCalled()
      dispose()

      // Without the project folders the account library answers, as before.
      const own = { copy: vi.fn(async () => undefined), saveAs: vi.fn(async () => true), contextMenu: vi.fn(async () => undefined) }
      const plain = register(serviceStub(), 'C:\\app-data\\logs', undefined, signedIn(), undefined, undefined, { aiAssets: own as never })
      await expect(electronMocks.handlers.get('chat:save-asset')!(trustedEvent(), imageId)).resolves.toEqual({ saved: true })
      expect(own.saveAs).toHaveBeenCalledWith(7, imageId)
      plain.dispose()
    })

    it.each(['window', 'account', 'revision'] as const)('discards an upscale after a %s change even when a late worker replies', async (change) => {
      const accountService = signedIn()
      let revision = 1
      const accountWork = createAccountWorkGate({ assertReady: () => undefined, revision: () => revision })
      const event = trustedEvent()
      const aiAssets = {
        readOwned: vi.fn(async () => ({ bytes: Buffer.from('original'), asset: { width: 4, height: 3 } })),
        storeLocalBytes: vi.fn(),
      }
      let signal: AbortSignal | undefined
      const imageUpscale = {
        upscale: vi.fn(async (request: { signal?: AbortSignal }) => {
          signal = request.signal
          if (change === 'window') {
            const listener = event.sender.once.mock.calls.find(([name]) => name === 'destroyed')?.[1]
            listener?.()
          } else if (change === 'account') {
            accountWork.abortQueued()
          } else {
            revision += 1
          }
          return { png: Buffer.from('late'), width: 8, height: 6 }
        }),
      }
      const { dispose } = register(serviceStub(), undefined, undefined, accountService, undefined, undefined,
        { accountWork, aiAssets: aiAssets as never }, { imageUpscale })
      try {
        const upscale = electronMocks.handlers.get('chat:upscale-asset')!
        await expect(upscale(event, { assetId: imageId, scale: 2 })).rejects.toThrow(change === 'window' ? '窗口已关闭' : '账号刚刚切换')
        if (change !== 'revision') expect(signal?.aborted).toBe(true)
        expect(aiAssets.storeLocalBytes).not.toHaveBeenCalled()
        expect(event.sender.removeListener).toHaveBeenCalledWith('destroyed', expect.any(Function))
        await accountWork.whenIdle()
      } finally {
        dispose()
      }
    })

    it('upscales a picture from the folder that holds it into a new work and leaves the original alone', async () => {
      const original = { assetId: imageId, mimeType: 'image/png' as const, width: 320, height: 200, localUrl: 'xingmang-asset://original', fileName: 'original.png' }
      const stored = { assetId: 'U'.repeat(43), mimeType: 'image/png' as const, width: 1280, height: 800, localUrl: 'xingmang-asset://upscaled', fileName: 'upscaled.png' }
      const folder = {
        images: { copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(), readOwned: vi.fn(async () => ({ asset: original, bytes: Buffer.from('original-bytes') })) },
        videos: { readOwned: vi.fn(), resolveOwnedFilePath: vi.fn(), saveAs: vi.fn() },
      }
      const accountAssets = { listLibrary: vi.fn(), holderOf: vi.fn(async () => folder) }
      const aiAssets = { readOwned: vi.fn(async () => { throw new Error('the folder that holds the picture answers, not the library') }), storeLocalBytes: vi.fn(async () => stored) }
      const imageUpscale = { upscale: vi.fn(async () => ({ png: Buffer.from('upscaled-png'), width: 1280, height: 800 })) }
      const mediaAssets = { listOwnedLibrary: vi.fn(), setSource: vi.fn(async () => undefined) }
      const accountService = signedIn()
      const { runtimeLog, dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, { aiAssets: aiAssets as never }, { accountAssets, imageUpscale, mediaAssets: mediaAssets as never })
      const upscale = electronMocks.handlers.get('chat:upscale-asset')!

      await expect(upscale(trustedEvent(), { assetId: imageId, scale: 4, prompt: '一只猫' })).resolves.toEqual(stored)
      expect(accountAssets.holderOf).toHaveBeenCalledWith(7, 'image', imageId)
      expect(imageUpscale.upscale).toHaveBeenCalledWith({ bytes: Buffer.from('original-bytes'), width: 320, height: 200, scale: 4, signal: expect.any(AbortSignal) })
      expect(aiAssets.storeLocalBytes).toHaveBeenCalledWith(7, Buffer.from('upscaled-png'))
      expect(mediaAssets.setSource).toHaveBeenCalledWith(7, stored.assetId, 'generated', '一只猫')

      // The copy is already saved; a description that fails to stick only gets logged.
      mediaAssets.setSource.mockRejectedValueOnce(new Error('disk busy'))
      await expect(upscale(trustedEvent(), { assetId: imageId, scale: 2, prompt: '一只猫' })).resolves.toEqual(stored)
      expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'ai-chat', 'image-upscale.source.persist-failed', '清晰版已保存，但描述没记上', { reason: 'disk busy' })

      aiAssets.storeLocalBytes.mockRejectedValueOnce(new Error('ENOSPC'))
      await expect(upscale(trustedEvent(), { assetId: imageId, scale: 2 })).rejects.toThrow('清晰版保存失败，请检查磁盘空间后重试。')
      await expect(upscale(trustedEvent(), { assetId: '../secret.png', scale: 2 })).rejects.toThrow('变清晰图片格式错误')
      await expect(upscale(trustedEvent(), { assetId: imageId, scale: 3 })).rejects.toThrow('放大倍数格式错误')
      vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: false } as never)
      await expect(upscale(trustedEvent(), { assetId: imageId, scale: 2 })).rejects.toThrow('请先登录账号')
      expect(imageUpscale.upscale).toHaveBeenCalledTimes(3)
      expect(aiAssets.readOwned).not.toHaveBeenCalled()
      dispose()

      const unavailable = register(serviceStub(), 'C:\\app-data\\logs', undefined, signedIn(), undefined, undefined, { aiAssets: aiAssets as never })
      await expect(electronMocks.handlers.get('chat:upscale-asset')!(trustedEvent(), { assetId: imageId, scale: 2 })).rejects.toThrow('图片变清晰服务未就绪')
      unavailable.dispose()
    })

    it('stores a song picked in the system dialog for the signed-in account and hands back only its id, name and length', async () => {
      const songId = 'S'.repeat(43)
      const songPath = '/home/someone/Music/夏天的风\u0007 (live).mp3'
      const song: AiStoredAudioAsset = { assetId: songId, localUrl: `xingmang-asset://audio/${songId}`, mimeType: 'audio/mpeg', fileName: 'xingmang-song.mp3', durationSeconds: 183.4 }
      const audioAssets = {
        storeLocalFile: vi.fn(async (_userId: number, _sourcePath: string) => song),
        readOwned: vi.fn(async (_userId: number, _assetId: string) => ({ asset: song, bytes: Buffer.from('ID3-bytes') })),
      }
      const { runtimeLog, dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, signedIn(), undefined, undefined, {}, { audioAssets })
      const pick = electronMocks.handlers.get('video-studio:pick-music')!
      const read = electronMocks.handlers.get('video-studio:read-music')!

      electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
      await expect(pick(trustedEvent())).resolves.toBeNull()
      expect(audioAssets.storeLocalFile).not.toHaveBeenCalled()
      expect(electronMocks.showOpenDialog).toHaveBeenCalledWith(expect.objectContaining({
        title: '从电脑里选一首歌当背景音乐',
        properties: ['openFile'],
        filters: [{ name: '音乐', extensions: ['mp3', 'm4a', 'wav', 'ogg'] }],
      }))

      electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [songPath] })
      await expect(pick(trustedEvent())).resolves.toEqual({ assetId: songId, name: '夏天的风 (live)', durationSeconds: 183.4 })
      expect(audioAssets.storeLocalFile).toHaveBeenCalledWith(7, songPath)

      // Whatever the store says about a file it will not take, the page shows the one sentence it can act on;
      // only a full or locked disk keeps its own words.
      audioAssets.storeLocalFile.mockRejectedValueOnce(new Error('不支持的音频格式'))
      electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [songPath] })
      await expect(pick(trustedEvent())).rejects.toThrow('该歌曲无法读取，请更换配乐后重试（支持 MP3、M4A、WAV、OGG）')
      audioAssets.storeLocalFile.mockRejectedValueOnce(new Error('作品未能存入保存位置，请稍后重试；如持续失败，请联系客服'))
      electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [songPath] })
      await expect(pick(trustedEvent())).rejects.toThrow('作品未能存入保存位置，请稍后重试；如持续失败，请联系客服')

      await expect(read(trustedEvent(), '../../secret')).rejects.toThrow('音频编号格式错误')
      expect(audioAssets.readOwned).not.toHaveBeenCalled()
      await expect(read(trustedEvent(), songId)).resolves.toEqual(Buffer.from('ID3-bytes'))
      expect(audioAssets.readOwned).toHaveBeenCalledWith(7, songId)
      expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain('Music')
      dispose()

      const signedOut = { storeLocalFile: vi.fn(async (_userId: number, _sourcePath: string) => song), readOwned: vi.fn(async (_userId: number, _assetId: string) => ({ asset: song, bytes: Buffer.alloc(0) })) }
      const second = register(serviceStub(), 'C:\\app-data\\logs', undefined, signedIn(null), undefined, undefined, {}, { audioAssets: signedOut })
      await expect(electronMocks.handlers.get('video-studio:pick-music')!(trustedEvent())).rejects.toThrow('请先登录账号')
      await expect(electronMocks.handlers.get('video-studio:read-music')!(trustedEvent(), songId)).rejects.toThrow('请先登录账号')
      expect(signedOut.storeLocalFile).not.toHaveBeenCalled()
      expect(signedOut.readOwned).not.toHaveBeenCalled()
      second.dispose()
    })

    it('names a picked song after its file, without the extension, control characters or runaway length', () => {
      expect(videoStudioMusicName(path.join(os.tmpdir(), 'Music', '晴天.MP3'))).toBe('晴天')
      expect(videoStudioMusicName('/music/a.b.c.ogg')).toBe('a.b.c')
      expect(videoStudioMusicName('/music/ \t tab\nsong .wav')).toBe('tab song')
      expect(videoStudioMusicName('/music/.m4a')).toBe('.m4a')
      expect(videoStudioMusicName('/music/\u0007.mp3')).toBe('.mp3')
      expect(videoStudioMusicName(`/music/${'歌'.repeat(200)}.mp3`)).toBe('歌'.repeat(80))
    })

    it('caps paid clip submissions per window the way the canvas does, without holding up another window', async () => {
      const videoService = videoServiceStub()
      const finish: Array<() => void> = []
      videoService.generate.mockImplementation(() => new Promise<typeof storedClip>((resolve) => { finish.push(() => resolve(storedClip)) }))
      const { dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, signedIn(), undefined, undefined, {}, { videoService })
      const generate = electronMocks.handlers.get('video:generate')!
      const input = (requestId: string) => ({ requestId, group: '视频分组', model: 'grok-video', prompt: '海浪', seconds: '6' })
      const event = trustedEvent(undefined, 17)

      const running = Array.from({ length: 20 }, (_, index) => generate(event, input(`video-${index}`)))
      await vi.waitFor(() => expect(videoService.generate).toHaveBeenCalledTimes(20))
      await expect(generate(event, input('video-20'))).rejects.toThrow('当前生成任务过多，请等待已有任务完成')
      expect(videoService.generate).toHaveBeenCalledTimes(20)

      const elsewhere = generate(trustedEvent(undefined, 18), input('video-elsewhere'))
      await vi.waitFor(() => expect(videoService.generate).toHaveBeenCalledTimes(21))

      for (const resolve of finish.splice(0)) resolve()
      await expect(Promise.all([...running, elsewhere])).resolves.toHaveLength(21)
      const again = generate(event, input('video-again'))
      await vi.waitFor(() => expect(videoService.generate).toHaveBeenCalledTimes(22))
      for (const resolve of finish.splice(0)) resolve()
      await expect(again).resolves.toEqual(clip)
      dispose()
    })

    it('moves whole clips in and out one at a time per window and turns a flood away instead of holding every copy', async () => {
      const reads: Array<() => void> = []
      const videoAssets = {
        readOwned: vi.fn(() => new Promise<{ asset: typeof storedClip, bytes: Buffer }>((resolve) => {
          reads.push(() => resolve({ asset: storedClip, bytes: Buffer.from('ftyp-bytes') }))
        })),
        storeComposed: vi.fn(async () => ({ ...storedClip, taskId: undefined })),
        resolveOwnedFilePath: vi.fn(async () => '/unused'),
        saveAs: vi.fn(async () => true),
      }
      const { dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, signedIn(), undefined, undefined, {}, { videoAssets })
      const readClip = electronMocks.handlers.get('video:read-clip')!
      const storeExport = electronMocks.handlers.get('video-studio:store-export')!
      const event = trustedEvent(undefined, 17)

      const first = readClip(event, clipId)
      const second = readClip(event, clipId)
      await vi.waitFor(() => expect(videoAssets.readOwned).toHaveBeenCalledOnce())
      const elsewhere = readClip(trustedEvent(undefined, 18), clipId)
      await vi.waitFor(() => expect(videoAssets.readOwned).toHaveBeenCalledTimes(2))

      reads[0]!()
      await expect(first).resolves.toEqual(Buffer.from('ftyp-bytes'))
      await vi.waitFor(() => expect(videoAssets.readOwned).toHaveBeenCalledTimes(3))

      const queued = Array.from({ length: 12 }, () => readClip(event, clipId))
      await expect(readClip(event, clipId)).rejects.toThrow('操作队列已满，请稍后重试')
      await expect(storeExport(event, new Uint8Array([0, 0, 0, 16, 102, 116, 121, 112]))).rejects.toThrow('操作队列已满，请稍后重试')
      expect(videoAssets.readOwned).toHaveBeenCalledTimes(3)
      expect(videoAssets.storeComposed).not.toHaveBeenCalled()

      // Closing the window drops everything still waiting in its line.
      const destroyed = vi.mocked(event.sender.once).mock.calls.find(([name]) => name === 'destroyed')?.[1]
      ;(destroyed as () => void)()
      await expect(second).rejects.toThrow('操作队列已关闭')
      await expect(Promise.allSettled(queued)).resolves.toEqual(queued.map(() => expect.objectContaining({ status: 'rejected' })))
      expect(videoAssets.readOwned).toHaveBeenCalledTimes(3)

      reads[1]!()
      await expect(elsewhere).resolves.toEqual(Buffer.from('ftyp-bytes'))
      reads[2]!()
      dispose()
    })
  })

  it('exports portable settings with the renderer conversations and nothing account-bound', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-transfer-ipc-'))
    try {
      const service = serviceStub()
      vi.mocked(service.readStoredConfig).mockReturnValue({ ...stubStoredConfig, workspace: 'D:\\secret-project', officialProviders: ['codex'], theme: 'dark' })
      const { runtimeLog, dispose } = register(service, 'C:\\app-data\\logs', undefined, accountServiceStub(), undefined, undefined, {}, { downloadsDirectory: () => directory })
      const exportData = electronMocks.handlers.get('data-transfer:export')!
      await expect(exportData(trustedEvent(), { conversations: 'nope' })).rejects.toThrow('导出的聊天对话格式无效')
      expect(electronMocks.showSaveDialog).not.toHaveBeenCalled()

      electronMocks.showSaveDialog.mockResolvedValueOnce({ canceled: true })
      await expect(exportData(trustedEvent(), { conversations: [] })).resolves.toBeNull()

      const outputPath = path.join(directory, 'moving.json')
      electronMocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: outputPath })
      await expect(exportData(trustedEvent(), { conversations: [{ id: 'c1', title: 'chat body' }] })).resolves.toEqual({ outputPath, conversations: 1, videoProjects: 0 })
      expect(electronMocks.showSaveDialog.mock.calls[1][0].defaultPath.startsWith(directory)).toBe(true)
      const written = fs.readFileSync(outputPath, 'utf8')
      expect(JSON.parse(written)).toMatchObject({ format: 'xingmang-data-transfer', version: 1, settings: { theme: 'dark' }, conversations: [{ id: 'c1' }] })
      expect(written).not.toContain('secret-project')
      expect(written).not.toContain('officialProviders')
      expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain('chat body')
      dispose()
    } finally { fs.rmSync(directory, { recursive: true, force: true }) }
  })

  it('reads an import file without writing anything and splits the settings to ask about', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-transfer-ipc-'))
    try {
      const service = serviceStub()
      vi.mocked(service.readStoredConfig).mockReturnValue({ ...stubStoredConfig, theme: 'dark' })
      const { dispose } = register(service)
      const importData = electronMocks.handlers.get('data-transfer:import')!
      electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
      await expect(importData(trustedEvent())).resolves.toBeNull()

      const bad = path.join(directory, 'bad.json')
      fs.writeFileSync(bad, '{"format":"something-else"}')
      electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [bad] })
      await expect(importData(trustedEvent())).rejects.toThrow('并非由星芒导出')

      const good = path.join(directory, 'good.json')
      fs.writeFileSync(good, JSON.stringify({ format: 'xingmang-data-transfer', version: 1, settings: { theme: 'light', desktopNotifications: false }, conversations: [{ id: 'c1' }], phrases: ['回答尽量简短'] }))
      electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [good] })
      await expect(importData(trustedEvent())).resolves.toEqual({
        conversations: [{ id: 'c1' }],
        phrases: ['回答尽量简短'],
        settings: { version: 2, desktopNotifications: false },
        conflictingSettings: { version: 2, theme: 'light' },
        conflictLabels: ['主题'],
      })
      expect(service.updateStoredConfig).not.toHaveBeenCalled()
      dispose()
    } finally { fs.rmSync(directory, { recursive: true, force: true }) }
  })

  it('says the import file is busy rather than broken when it cannot be read right now', async () => {
    // X-7：文件正被别的程序占着、没权限读，以前也说「并非由星芒导出，或者已经损坏」。
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-transfer-ipc-'))
    const busy = Object.assign(new Error('EBUSY: resource busy or locked, open'), { code: 'EBUSY' })
    const open = vi.spyOn(fs.promises, 'open')
    try {
      const { dispose } = register(serviceStub())
      const importData = electronMocks.handlers.get('data-transfer:import')!
      const file = path.join(directory, 'moving.json')
      fs.writeFileSync(file, JSON.stringify({ format: 'xingmang-data-transfer', version: 1, settings: {}, conversations: [] }))
      electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [file] })
      open.mockRejectedValueOnce(busy)
      const failure = await Promise.resolve(importData(trustedEvent())).then(() => null, (error: unknown) => error)
      expect(failure).toBeInstanceOf(Error)
      expect((failure as Error).message).toBe('该文件暂时无法读取，可能已被其他程序打开。请关闭相关程序后再次点击「导入」。')
      expect((failure as Error).cause).toBe(busy)

      // 记事本存过的（开头带 BOM）照常导进来。
      fs.writeFileSync(file, `\uFEFF${JSON.stringify({ format: 'xingmang-data-transfer', version: 1, settings: {}, conversations: [{ id: 'c1' }] })}`)
      electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [file] })
      await expect(importData(trustedEvent())).resolves.toMatchObject({ conversations: [{ id: 'c1' }] })
      dispose()
    } finally {
      open.mockRestore()
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it('carries the usage-stats switch across computers without ever turning it on unasked', async () => {
    // X-3：「匿名使用统计」在系统界面设置那份文件里，以前「迁移到新电脑」不带它。
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-transfer-ipc-'))
    try {
      let here: boolean | null = false
      let readFails = false
      const { dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub(), undefined, undefined, {}, {
        downloadsDirectory: () => directory,
        readAnonymousUsagePreference: () => {
          if (readFails) throw new Error('系统界面设置无法读取，原文件已保留。')
          return here
        },
      })
      const exportData = electronMocks.handlers.get('data-transfer:export')!
      const importData = electronMocks.handlers.get('data-transfer:import')!
      const exported = path.join(directory, 'off.json')
      electronMocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: exported })
      await exportData(trustedEvent(), { conversations: [] })
      expect(JSON.parse(fs.readFileSync(exported, 'utf8')).settings.anonymousUsage).toBe(false)

      // 新电脑还是新装的「开」：直接关，不问。
      here = true
      electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [exported] })
      await expect(importData(trustedEvent())).resolves.toMatchObject({ anonymousUsage: false, conflictLabels: [] })

      // 这台关过、文件里是开：只进询问框。
      const turnedOn = path.join(directory, 'on.json')
      fs.writeFileSync(turnedOn, JSON.stringify({ format: 'xingmang-data-transfer', version: 1, settings: { anonymousUsage: true }, conversations: [] }))
      here = false
      electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [turnedOn] })
      const asked = await importData(trustedEvent())
      expect(asked).toMatchObject({ conflictingAnonymousUsage: true, conflictLabels: ['匿名使用统计'] })
      expect(asked).not.toHaveProperty('anonymousUsage')

      // 这台读不出来：导出不写这一项，导入不碰它。
      readFails = true
      const unreadable = path.join(directory, 'unreadable.json')
      electronMocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: unreadable })
      await exportData(trustedEvent(), { conversations: [] })
      expect(JSON.parse(fs.readFileSync(unreadable, 'utf8')).settings).not.toHaveProperty('anonymousUsage')
      electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [exported] })
      const untouched = await importData(trustedEvent())
      expect(untouched).not.toHaveProperty('anonymousUsage')
      expect(untouched).not.toHaveProperty('conflictingAnonymousUsage')
      dispose()
    } finally { fs.rmSync(directory, { recursive: true, force: true }) }
  })

  it('carries the standing instructions across computers and asks before replacing ones written here', async () => {
    // 第三轮复查第 7 条：「给 AI 的长期嘱咐」以前「迁移到新电脑」不带它。
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-transfer-ipc-'))
    try {
      const service = serviceStub()
      const { dispose } = register(service, 'C:\\app-data\\logs', undefined, accountServiceStub(), undefined, undefined, {}, { downloadsDirectory: () => directory })
      const exportData = electronMocks.handlers.get('data-transfer:export')!
      const importData = electronMocks.handlers.get('data-transfer:import')!
      const exported = path.join(directory, 'instructions.json')
      vi.mocked(service.readStoredConfig).mockReturnValue({ ...stubStoredConfig, standingInstructions: '回答请尽量简洁。' })
      electronMocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: exported })
      await exportData(trustedEvent(), { conversations: [] })
      expect(JSON.parse(fs.readFileSync(exported, 'utf8')).settings.standingInstructions).toBe('回答请尽量简洁。')

      // 新电脑上没写过：直接换，不问。
      vi.mocked(service.readStoredConfig).mockReturnValue({ ...stubStoredConfig })
      electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [exported] })
      await expect(importData(trustedEvent())).resolves.toMatchObject({ standingInstructions: '回答请尽量简洁。', conflictLabels: [] })

      // 写过另一段：只进询问框。
      vi.mocked(service.readStoredConfig).mockReturnValue({ ...stubStoredConfig, standingInstructions: '用中文回答。' })
      electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [exported] })
      const asked = await importData(trustedEvent())
      expect(asked).toMatchObject({ conflictingStandingInstructions: '回答请尽量简洁。', conflictLabels: ['给 AI 的长期嘱咐'] })
      expect(asked).not.toHaveProperty('standingInstructions')
      dispose()
    } finally { fs.rmSync(directory, { recursive: true, force: true }) }
  })

  describe('works in the data transfer', () => {
    const summary = { images: 96, videos: 30, audios: 2, bytes: 3_400_000_000 }
    function signedInAccount(userId = 7) {
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({
        authenticated: true,
        account: { userId, username: 'alice', group: null, role: null, quota: null, usedQuota: null },
      })
      return accountService
    }
    function worksTransferStub() {
      return {
        summarize: vi.fn(async () => summary),
        exportTo: vi.fn(async (_userId: number, options: { parentDirectory: string; folderName: string; dataContent: (works: typeof summary) => string }) => {
          const folderPath = path.join(options.parentDirectory, options.folderName)
          fs.mkdirSync(folderPath)
          const dataFilePath = path.join(folderPath, '星芒聊天记录与设置.json')
          fs.writeFileSync(dataFilePath, options.dataContent(summary))
          return { folderPath, dataFilePath, works: 128, skipped: 2 }
        }),
        importFrom: vi.fn(async () => ({ status: 'done' as const, added: 1, existing: 0, failed: 0, metadataFailed: true })),
      }
    }

    it('counts the works of the signed-in account only', async () => {
      const worksTransfer = worksTransferStub()
      const { dispose } = register(serviceStub(), undefined, undefined, signedInAccount(), undefined, undefined, {}, { worksTransfer })
      await expect(electronMocks.handlers.get('data-transfer:inspect-works')!(trustedEvent())).resolves.toEqual(summary)
      expect(worksTransfer.summarize).toHaveBeenCalledExactlyOnceWith(7)
      dispose()
      register(serviceStub(), undefined, undefined, accountServiceStub(), undefined, undefined, {}, { worksTransfer })
      await expect(electronMocks.handlers.get('data-transfer:inspect-works')!(trustedEvent())).resolves.toBeNull()
      expect(worksTransfer.summarize).toHaveBeenCalledTimes(1)
    })

    it('exports with works into a folder the user picks, under a name it chooses itself', async () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-transfer-works-ipc-'))
      try {
        const worksTransfer = worksTransferStub()
        const { runtimeLog, dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, signedInAccount(), undefined, undefined, {}, { downloadsDirectory: () => directory, worksTransfer })
        const exportData = electronMocks.handlers.get('data-transfer:export')!
        await expect(exportData(trustedEvent(), { conversations: [], includeWorks: 'yes' })).rejects.toThrow('导出请求格式无效')

        electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
        await expect(exportData(trustedEvent(), { conversations: [], includeWorks: true })).resolves.toBeNull()
        expect(worksTransfer.exportTo).not.toHaveBeenCalled()

        electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [directory] })
        const video = { key: 'film-1', content: '{"version":1}' }
        const result = await exportData(trustedEvent(), { conversations: [{ id: 'c1' }], videoProjects: [video], includeWorks: true }) as { outputPath: string; works: { folderName: string } }
        expect(result).toEqual({
          outputPath: expect.stringMatching(/星芒聊天记录与设置\.json$/),
          conversations: 1,
          videoProjects: 1,
          works: { folderName: expect.stringMatching(/^星芒数据导出-\d{4}-\d{2}-\d{2}$/), count: 128 },
        })
        expect(electronMocks.showOpenDialog.mock.calls.at(-1)?.[0]).toMatchObject({ title: '选择导出位置', buttonLabel: '保存到此处', defaultPath: directory, properties: ['openDirectory', 'createDirectory'] })
        expect(electronMocks.showSaveDialog).not.toHaveBeenCalled()
        expect(worksTransfer.exportTo).toHaveBeenCalledExactlyOnceWith(7, expect.objectContaining({ parentDirectory: directory, folderName: result.works.folderName }))
        expect(JSON.parse(fs.readFileSync(result.outputPath, 'utf8'))).toMatchObject({ conversations: [{ id: 'c1' }], videoProjects: [video], works: { folder: '作品', ...summary } })
        expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'data-transfer', 'works.export.skipped', expect.any(String), { skipped: 2 })
        dispose()
      } finally { fs.rmSync(directory, { recursive: true, force: true }) }
    })

    it('asks to sign in before exporting works and picks no folder', async () => {
      register(serviceStub(), undefined, undefined, accountServiceStub(), undefined, undefined, {}, { worksTransfer: worksTransferStub() })
      await expect(electronMocks.handlers.get('data-transfer:export')!(trustedEvent(), { conversations: [], includeWorks: true })).rejects.toThrow('请先登录账号')
      expect(electronMocks.showOpenDialog).not.toHaveBeenCalled()
    })

    it('expires unused works previews after ten minutes and releases replaced, consumed and disposed timers', async () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-transfer-expiry-'))
      const worksTransfer = worksTransferStub()
      const { dispose } = register(serviceStub(), undefined, undefined, signedInAccount(), undefined, undefined, {}, { worksTransfer })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        const file = path.join(directory, '星芒聊天记录与设置.json')
        fs.writeFileSync(file, JSON.stringify({ format: 'xingmang-data-transfer', version: 1, settings: {}, conversations: [], works: { folder: '作品', ...summary } }))
        fs.mkdirSync(path.join(directory, '作品'))
        fs.writeFileSync(path.join(directory, '作品', 'xingmang-works.json'), JSON.stringify({ format: 'xingmang-works', version: 1, files: [], metadata: [] }))
        electronMocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
        const preview = () => electronMocks.handlers.get('data-transfer:import')!(trustedEvent()) as Promise<{ works: { token: string } }>
        const importWorks = electronMocks.handlers.get('data-transfer:import-works')!

        const first = await preview()
        vi.advanceTimersByTime(10 * 60_000)
        await expect(importWorks(trustedEvent(), first.works.token)).rejects.toThrow('请再次点击「导入」。')
        expect(worksTransfer.importFrom).not.toHaveBeenCalled()
        await preview()
        vi.advanceTimersByTime(60_000)
        const replacement = await preview()
        expect(vi.getTimerCount()).toBe(1)
        vi.advanceTimersByTime(9 * 60_000)
        await importWorks(trustedEvent(), replacement.works.token)
        expect(worksTransfer.importFrom).toHaveBeenCalledTimes(1)
        expect(vi.getTimerCount()).toBe(0)
        await preview()
        dispose()
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        vi.useRealTimers()
        fs.rmSync(directory, { recursive: true, force: true })
      }
    })

    it('imports the works beside the chosen file only with the token of that import, once', async () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-transfer-works-ipc-'))
      try {
        const id = 'a'.repeat(43)
        const file = path.join(directory, '星芒聊天记录与设置.json')
        fs.writeFileSync(file, JSON.stringify({ format: 'xingmang-data-transfer', version: 1, settings: {}, conversations: [], works: { folder: '作品', ...summary } }))
        const worksTransfer = worksTransferStub()
        const { runtimeLog, dispose } = register(serviceStub(), undefined, undefined, signedInAccount(), undefined, undefined, {}, { worksTransfer })
        const importData = electronMocks.handlers.get('data-transfer:import')!
        const importWorks = electronMocks.handlers.get('data-transfer:import-works')!

        // 文件里说带了作品，旁边却没有「作品」文件夹：报给渲染层，不去别处找。
        electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [file] })
        await expect(importData(trustedEvent())).resolves.toMatchObject({ works: { ...summary, state: 'missing' } })
        await expect(importWorks(trustedEvent(), 'any-token')).rejects.toThrow('请再次点击「导入」。')

        fs.mkdirSync(path.join(directory, '作品'))
        fs.writeFileSync(path.join(directory, '作品', 'xingmang-works.json'), JSON.stringify({ format: 'xingmang-works', version: 1, files: [{ path: `2026-11-20/xingmang-${id}.png`, bytes: 10 }], metadata: [] }))
        electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [file] })
        const preview = await importData(trustedEvent()) as { works: { state: string; token: string } }
        expect(preview.works).toEqual({ images: 1, videos: 0, audios: 0, bytes: 10, state: 'ready', token: expect.any(String) })
        expect(JSON.stringify(preview)).not.toContain(directory)

        await expect(importWorks(trustedEvent(), 'not-the-token')).rejects.toThrow('请再次点击「导入」。')
        await expect(importWorks(trustedEvent(), { path: directory })).rejects.toThrow('请再次点击「导入」。')
        await expect(importWorks(trustedEvent(), preview.works.token)).resolves.toEqual({ status: 'done', added: 1, existing: 0, failed: 0 })
        expect(worksTransfer.importFrom).toHaveBeenCalledExactlyOnceWith(7, path.join(directory, '作品'), expect.objectContaining({ files: [expect.objectContaining({ assetId: id })] }), undefined)
        expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'data-transfer', 'works.import.metadata-failed', expect.any(String))
        await expect(importWorks(trustedEvent(), preview.works.token)).rejects.toThrow('请再次点击「导入」。')
        expect(worksTransfer.importFrom).toHaveBeenCalledTimes(1)
        dispose()
      } finally { fs.rmSync(directory, { recursive: true, force: true }) }
    })

    it('brings the canvas projects beside the chosen file under the same token, and says how many came', async () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-transfer-canvas-ipc-'))
      try {
        const projectId = '33333333-3333-4333-8333-333333333333'
        const times = { createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-02T00:00:00.000Z', lastOpenedAt: '2026-11-03T00:00:00.000Z' }
        const file = path.join(directory, '星芒聊天记录与设置.json')
        fs.writeFileSync(file, JSON.stringify({ format: 'xingmang-data-transfer', version: 1, settings: {}, conversations: [], works: { folder: '作品', ...summary, canvasProjects: 2 } }))
        fs.mkdirSync(path.join(directory, '作品'))
        fs.writeFileSync(path.join(directory, '作品', 'xingmang-works.json'), JSON.stringify({ format: 'xingmang-works', version: 1, files: [], metadata: [] }))
        const worksTransfer = worksTransferStub()
        const { runtimeLog, dispose } = register(serviceStub(), undefined, undefined, signedInAccount(), undefined, undefined, {}, { worksTransfer })
        const importData = electronMocks.handlers.get('data-transfer:import')!
        const importWorks = electronMocks.handlers.get('data-transfer:import-works')!

        // 「画布项目」文件夹没跟着复制过来：作品照常导，项目报没找到。
        electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [file] })
        const withoutProjects = await importData(trustedEvent()) as { works: { token: string }; canvasProjects: unknown }
        expect(withoutProjects.canvasProjects).toEqual({ count: 2, state: 'missing' })
        await importWorks(trustedEvent(), withoutProjects.works.token)
        expect(worksTransfer.importFrom).toHaveBeenLastCalledWith(7, path.join(directory, '作品'), expect.anything(), undefined)

        fs.mkdirSync(path.join(directory, '画布项目'))
        fs.writeFileSync(path.join(directory, '画布项目', 'xingmang-canvas-projects.json'), JSON.stringify({
          format: 'xingmang-canvas-projects', version: 1, projects: [{ id: projectId, ...times, files: [], fromWorks: [], metadata: [] }],
        }))
        electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [file] })
        const preview = await importData(trustedEvent()) as { works: { token: string }; canvasProjects: unknown }
        expect(preview.canvasProjects).toEqual({ count: 1, state: 'ready' })
        expect(JSON.stringify(preview)).not.toContain(directory)
        const counts = { added: 0, existing: 0, full: 1, failed: 0 }
        worksTransfer.importFrom.mockResolvedValueOnce({ status: 'done', added: 0, existing: 0, failed: 0, canvasProjects: counts } as never)
        await expect(importWorks(trustedEvent(), preview.works.token)).resolves.toEqual({ status: 'done', added: 0, existing: 0, failed: 0, canvasProjects: counts })
        expect(worksTransfer.importFrom).toHaveBeenLastCalledWith(7, path.join(directory, '作品'), expect.anything(), {
          folder: path.join(directory, '画布项目'),
          manifest: { projects: [expect.objectContaining({ id: projectId })] },
        })
        expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'data-transfer', 'works.import.canvas-projects', expect.any(String), counts)

        // The works folder is the one the projects take their works back from: without it neither can come.
        fs.rmSync(path.join(directory, '作品'), { recursive: true, force: true })
        electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [file] })
        await expect(importData(trustedEvent())).resolves.toMatchObject({ works: { state: 'missing' }, canvasProjects: { count: 2, state: 'missing' } })
        dispose()
      } finally { fs.rmSync(directory, { recursive: true, force: true }) }
    })
  })

  it('saves one conversation as text where the user picks', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-transfer-ipc-'))
    try {
      const { dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub(), undefined, undefined, {}, { downloadsDirectory: () => directory })
      const exportText = electronMocks.handlers.get('chat-history:export-text')!
      const outputPath = path.join(directory, 'chat.txt')
      electronMocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: outputPath })
      await expect(exportText(trustedEvent(), { title: '../周报', text: '我：你好' })).resolves.toEqual({ outputPath })
      expect(electronMocks.showSaveDialog.mock.calls[0][0].defaultPath).toBe(path.join(directory, '.. 周报.txt'))
      expect(fs.readFileSync(outputPath, 'utf8')).toBe('我：你好')
      dispose()
    } finally { fs.rmSync(directory, { recursive: true, force: true }) }
  })

  it('suggests the Downloads folder, not the desktop, for both chat exports', async () => {
    // D16：Windows「受控文件夹访问」默认保护桌面、不保护「下载」。系统给不出「下载」时退到主目录下的 Downloads。
    const { dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub(), undefined, undefined, {}, {
      downloadsDirectory: () => { throw new Error('no downloads folder') },
    })
    electronMocks.showSaveDialog.mockResolvedValue({ canceled: true })
    await expect(electronMocks.handlers.get('chat-history:export-text')!(trustedEvent(), { title: '周报', text: '我：你好' })).resolves.toBeNull()
    await expect(electronMocks.handlers.get('data-transfer:export')!(trustedEvent(), { conversations: [] })).resolves.toBeNull()
    const downloads = path.join(os.homedir(), 'Downloads')
    expect(electronMocks.showSaveDialog.mock.calls.map(([options]) => path.dirname(options.defaultPath))).toEqual([downloads, downloads])
    dispose()
  })

  it('cancels both text and image requests before logging out', async () => {
    const accountService = accountServiceStub()
    vi.mocked(accountService.logout).mockResolvedValue(undefined)
    const chatService = { cancelAll: vi.fn(() => 2), dispose: vi.fn() }
    const imageService = { cancelAll: vi.fn(() => 1) }
    const { paymentWindow } = register(
      serviceStub(),
      'C:\\app-data\\logs',
      undefined,
      accountService,
      undefined,
      undefined,
      { chatService, imageService } as never,
    )

    await expect(electronMocks.handlers.get('account:logout')!(trustedEvent())).resolves.toBeUndefined()
    expect(chatService.cancelAll).toHaveBeenCalledOnce()
    expect(imageService.cancelAll).toHaveBeenCalledOnce()
    expect(paymentWindow.destroy).toHaveBeenCalledOnce()
    expect(accountService.logout).toHaveBeenCalledOnce()
  })

  it('installs the bundled 星芒AI skill on key sync without returning the image key', async () => {
    const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ai-skill-ipc-'))
    const service = serviceStub()
    vi.mocked(service.getConfig).mockReturnValue({ providers: { codex: { baseUrl: 'https://xm.solov.cc/v1' } } } as never)
    const accountService = accountServiceStub()
    vi.mocked(accountService.getSessionState).mockReturnValue({
      authenticated: true,
      account: { userId: 9 },
    } as never)
    vi.mocked(accountService.listUsableGroups).mockResolvedValue([
      { name: '图片模型-中转/订阅', description: '', ratio: 1 },
    ])
    vi.mocked(accountService.provisionCliKey).mockImplementation(async (input) => ({
      id: 7,
      name: input?.name ?? 'key',
      key: 'sk-ipc-must-not-return-this-secret-key',
    }))
    vi.mocked(service.fetchAvailableModels).mockResolvedValue(['gpt-image-2', 'gpt-image-2.5-flare'])
    const cached = providerIds.map((provider, index) => ({
      id: index + 1,
      provider,
      group: managedCliKeyProfiles[provider].group,
      name: managedCliKeyProfiles[provider].keyName,
      key: `sk-cached-${provider}-not-for-ipc`,
    }))
    register(
      service,
      'C:\\app-data\\logs',
      undefined,
      accountService,
      undefined,
      {
        read: vi.fn(async () => cached),
        save: vi.fn(),
        remove: vi.fn(),
        captureRevision: vi.fn(() => 1),
      },
      {
        xingmangAiSkill: {
          bundledRoot: resolveXingmangAiBundledSkillRoot(path.resolve(__dirname, '..')),
          userHome,
        },
      },
    )

    try {
      const summary = await electronMocks.handlers.get('account:sync-managed-cli-keys')!(trustedEvent())
      expect(JSON.stringify(summary)).not.toContain('sk-ipc-must-not-return-this-secret-key')
      const configPath = path.join(userHome, '.agents', 'skills', 'images', 'config.json')
      expect(fs.readFileSync(configPath, 'utf8')).toContain('sk-ipc-must-not-return-this-secret-key')
      // The image tool draws with the newest OpenAI model the account's own key can list.
      expect(service.fetchAvailableModels).toHaveBeenCalledWith('sk-ipc-must-not-return-this-secret-key')
      expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).model).toBe('gpt-image-2.5-flare')
    } finally {
      fs.rmSync(userHome, { recursive: true, force: true })
    }
  })

  // 0.2.24 深查 R1：开机同步画图技能时，把这台电脑加密缓存里已经知道明文的几把交给签发那一步认，
  // 认出来就不再取明文（取明文跟登录共用按出口 IP 的限流），写进去的两把也记回同一份缓存。
  it('lets the image Skill reuse plaintexts from the encrypted key cache of the active site', async () => {
    const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ai-skill-ipc-'))
    const service = serviceStub()
    vi.mocked(service.getConfig).mockReturnValue({ providers: { codex: { baseUrl: 'https://xm.solov.cc/v1' } } } as never)
    const accountService = Object.assign(accountServiceStub(), { getActiveSiteId: vi.fn(() => 'solov' as const) })
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 9 } } as never)
    vi.mocked(accountService.listUsableGroups).mockResolvedValue([
      { name: '图片模型-中转/订阅', description: '', ratio: 1 },
    ])
    vi.mocked(accountService.provisionCliKey).mockImplementation(async (input) => ({
      id: input?.name === XINGMANG_AI_SKILL_KEY_NAME ? 42 : 2,
      name: input?.name ?? 'key',
      key: input?.name === XINGMANG_AI_SKILL_KEY_NAME ? 'sk-ipc-skill-image-key-123456' : 'sk-cached-codex-not-for-ipc',
    }))
    const cached = providerIds.map((provider, index) => ({
      id: index + 1,
      provider,
      group: managedCliKeyProfiles[provider].group,
      name: managedCliKeyProfiles[provider].keyName,
      key: `sk-cached-${provider}-not-for-ipc`,
    }))
    const saveSkillKeys = vi.fn(async () => undefined)
    register(service, 'C:\\app-data\\logs', undefined, accountService, undefined, {
      read: vi.fn(async () => cached),
      save: vi.fn(),
      remove: vi.fn(),
      captureRevision: vi.fn(() => 1),
      getSiteId: () => 'solov',
      readSkillKeys: vi.fn(async () => undefined),
      saveSkillKeys,
    }, {
      xingmangAiSkill: { bundledRoot: resolveXingmangAiBundledSkillRoot(path.resolve(__dirname, '..')), userHome },
    })

    try {
      const summary = await electronMocks.handlers.get('account:sync-managed-cli-keys')!(trustedEvent())
      expect(JSON.stringify(summary)).not.toContain('not-for-ipc')
      expect(JSON.stringify(summary)).not.toContain('sk-ipc-skill-image-key-123456')
      const knownKeys = cached.map(({ id, key }) => ({ id, key }))
      expect(accountService.provisionCliKey).toHaveBeenCalledWith(expect.objectContaining({ name: managedCliKeyProfiles.codex.keyName, knownKeys }))
      expect(accountService.provisionCliKey).toHaveBeenCalledWith(expect.objectContaining({ name: XINGMANG_AI_SKILL_KEY_NAME, knownKeys }))
      expect(saveSkillKeys).toHaveBeenCalledWith(9, expect.objectContaining({
        image: expect.objectContaining({ id: 42, key: 'sk-ipc-skill-image-key-123456' }),
      }))
    } finally {
      fs.rmSync(userHome, { recursive: true, force: true })
    }
  })

  // 画图技能签 Codex Key 跟工具那一轮走同一层包装：读不到撤销后待补的额度记录就不签，不能绕过去另签一把不限额的。
  it('does not let the image Skill issue a Codex key the tool round would hold back', async () => {
    const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ai-skill-ipc-'))
    const service = serviceStub()
    vi.mocked(service.getConfig).mockReturnValue({ providers: { codex: { baseUrl: 'https://xm.solov.cc/v1' } } } as never)
    const accountService = accountServiceStub()
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 9 } } as never)
    vi.mocked(accountService.listUsableGroups).mockResolvedValue([
      { name: '图片模型-中转/订阅', description: '', ratio: 1 },
    ])
    vi.mocked(accountService.provisionCliKey).mockImplementation(async (input) => ({
      id: 7, name: input?.name ?? 'key', key: 'sk-ipc-fixture-only-skill-key',
    }))
    vi.mocked(service.fetchAvailableModels).mockResolvedValue(['gpt-image-2'])
    const cached = providerIds.map((provider, index) => ({
      id: index + 1,
      provider,
      group: managedCliKeyProfiles[provider].group,
      name: managedCliKeyProfiles[provider].keyName,
      key: `sk-cached-${provider}-not-for-ipc`,
    }))
    register(service, 'C:\\app-data\\logs', undefined, accountService, undefined, {
      read: vi.fn(async () => cached), save: vi.fn(), remove: vi.fn(), captureRevision: vi.fn(() => 1),
    }, {
      xingmangAiSkill: { bundledRoot: resolveXingmangAiBundledSkillRoot(path.resolve(__dirname, '..')), userHome },
    }, {
      keyReplacements: {
        get: vi.fn(async () => { throw new Error('密钥换新记录读取失败') }),
        set: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
        reset: vi.fn(async () => undefined),
      },
    })

    try {
      await electronMocks.handlers.get('account:sync-managed-cli-keys')!(trustedEvent())
      expect(accountService.provisionCliKey).not.toHaveBeenCalledWith(expect.objectContaining({ name: managedCliKeyProfiles.codex.keyName }))
      expect(accountService.provisionCliKey).toHaveBeenCalledWith(expect.objectContaining({ name: XINGMANG_AI_SKILL_KEY_NAME }))
    } finally {
      fs.rmSync(userHome, { recursive: true, force: true })
    }
  })

  it('hands a plain-language notice to the renderer when the image tool could not be registered', async () => {
    const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ai-skill-ipc-'))
    const service = serviceStub()
    vi.mocked(service.getConfig).mockReturnValue({ providers: { codex: { baseUrl: 'https://xm.solov.cc/v1' } } } as never)
    const accountService = accountServiceStub()
    vi.mocked(accountService.getSessionState).mockReturnValue({
      authenticated: true,
      account: { userId: 9 },
    } as never)
    vi.mocked(accountService.listUsableGroups).mockResolvedValue([
      { name: '图片模型-中转/订阅', description: '', ratio: 1 },
    ])
    vi.mocked(accountService.provisionCliKey).mockImplementation(async (input) => ({
      id: 7,
      name: input?.name ?? 'key',
      key: 'sk-ipc-image-key-1234567890',
    }))
    const syncImageMcp = vi.fn(async () => [XINGMANG_IMAGE_MCP_NO_NODE_WARNING])
    const { runtimeLog } = register(
      service,
      'C:\\app-data\\logs',
      undefined,
      accountService,
      undefined,
      {
        read: vi.fn(async () => []),
        save: vi.fn(),
        remove: vi.fn(),
        captureRevision: vi.fn(() => 1),
      },
      {
        xingmangAiSkill: {
          bundledRoot: resolveXingmangAiBundledSkillRoot(path.resolve(__dirname, '..')),
          userHome,
          syncImageMcp,
        },
      },
    )

    try {
      const summary = await electronMocks.handlers.get('account:sync-managed-cli-keys')!(trustedEvent()) as { imageMcpWarning?: string; imageMcpNeedsNode?: boolean; imageSkillWarning?: string }
      expect(summary.imageMcpWarning).toContain('运行环境')
      expect(summary.imageMcpWarning).not.toContain('Node.js')
      // The renderer only knows why from this flag, and drops the line while Node.js reads optional.
      expect(summary.imageMcpNeedsNode).toBe(true)
      expect(summary.imageSkillWarning).toBeUndefined()
      expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'account', 'xingmang-ai-skill.sync', `images 工具未登记：${XINGMANG_IMAGE_MCP_NO_NODE_WARNING}`)
    } finally {
      fs.rmSync(userHome, { recursive: true, force: true })
    }
  })

  it('names the tools the image tool was just registered in so the home page can say to reopen them', async () => {
    const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ai-skill-ipc-'))
    const service = serviceStub()
    vi.mocked(service.getConfig).mockReturnValue({ providers: { codex: { baseUrl: 'https://xm.solov.cc/v1' } } } as never)
    const accountService = accountServiceStub()
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 9 } } as never)
    vi.mocked(accountService.listUsableGroups).mockResolvedValue([
      { name: '图片模型-中转/订阅', description: '', ratio: 1 },
    ])
    vi.mocked(accountService.provisionCliKey).mockImplementation(async (input) => ({
      id: 7, name: input?.name ?? 'key', key: 'sk-ipc-image-key-1234567890',
    }))
    // The first sync writes the entries; after that they are already there.
    const syncImageMcp = vi.fn(async () => ({ warnings: [] as string[], registered: [] as Array<'codex' | 'claude'> }))
    syncImageMcp.mockResolvedValueOnce({ warnings: [], registered: ['codex', 'claude'] })
    register(service, 'C:\\app-data\\logs', undefined, accountService, undefined, {
      read: vi.fn(async () => []), save: vi.fn(), remove: vi.fn(), captureRevision: vi.fn(() => 1),
    }, {
      xingmangAiSkill: { bundledRoot: resolveXingmangAiBundledSkillRoot(path.resolve(__dirname, '..')), userHome, syncImageMcp },
    })

    try {
      const sync = electronMocks.handlers.get('account:sync-managed-cli-keys')!
      const first = await sync(trustedEvent()) as { imageToolInstalled?: string[]; imageMcpWarning?: string }
      // Tool ids only: no path, no key, nothing from the customer's config files.
      expect(first.imageToolInstalled).toEqual(['claude', 'codex'])
      expect(first.imageMcpWarning).toBeUndefined()
      // Registered already: the next sync has nothing new to say.
      const second = await sync(trustedEvent()) as { imageToolInstalled?: string[] }
      expect('imageToolInstalled' in second).toBe(false)
    } finally {
      fs.rmSync(userHome, { recursive: true, force: true })
    }
  })

  it('logs a picture skill it left alone because the user changed it', async () => {
    const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ai-skill-ipc-'))
    const directory = path.join(userHome, '.agents', 'skills', 'images')
    fs.mkdirSync(directory, { recursive: true })
    // The manifest marks the folder as installed by this app; the SKILL.md in it is not one it ever shipped.
    fs.writeFileSync(path.join(directory, '.xingmang-managed.json'), '{"version":1,"files":{}}\n')
    fs.writeFileSync(path.join(directory, 'SKILL.md'), '---\nname: images\n---\n我改过\n')
    const service = serviceStub()
    vi.mocked(service.getConfig).mockReturnValue({ providers: { codex: { baseUrl: 'https://xm.solov.cc/v1' } } } as never)
    const accountService = accountServiceStub()
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 9 } } as never)
    vi.mocked(accountService.listUsableGroups).mockResolvedValue([
      { name: '图片模型-中转/订阅', description: '', ratio: 1 },
    ])
    vi.mocked(accountService.provisionCliKey).mockImplementation(async (input) => ({
      id: 7, name: input?.name ?? 'key', key: 'sk-ipc-image-key-1234567890',
    }))
    const { runtimeLog } = register(service, 'C:\\app-data\\logs', undefined, accountService, undefined, {
      read: vi.fn(async () => []), save: vi.fn(), remove: vi.fn(), captureRevision: vi.fn(() => 1),
    }, {
      xingmangAiSkill: { bundledRoot: resolveXingmangAiBundledSkillRoot(path.resolve(__dirname, '..')), userHome },
    })

    try {
      const summary = await electronMocks.handlers.get('account:sync-managed-cli-keys')!(trustedEvent()) as { imageSkillWarning?: string; imageSkillStale?: string }
      // Kept on purpose, so it is no reason to tell the customer the sync went wrong.
      expect(summary.imageSkillWarning).toBeUndefined()
      // The home page gets a mark instead: no path, no file name, nothing the customer wrote.
      expect(summary.imageSkillStale).toMatch(/^[0-9a-f]{32}$/)
      expect(fs.readFileSync(path.join(directory, 'SKILL.md'), 'utf8')).toBe('---\nname: images\n---\n我改过\n')
      expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'account', 'xingmang-ai-skill.stale',
        '画图技能没有更新到这一版：~/.agents/skills/images 里有改过的文件（SKILL.md），留着没动')
    } finally {
      fs.rmSync(userHome, { recursive: true, force: true })
    }
  })

  it('replaces the edited picture skill only when the customer asks, keeps their copy, and stops reporting it', async () => {
    const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ai-skill-ipc-'))
    const bundledRoot = resolveXingmangAiBundledSkillRoot(path.resolve(__dirname, '..'))
    const directory = path.join(userHome, '.agents', 'skills', 'images')
    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(path.join(directory, '.xingmang-managed.json'), '{"version":1,"files":{}}\n')
    const edited = '---\nname: images\n---\n我改过\n'
    fs.writeFileSync(path.join(directory, 'SKILL.md'), edited)
    const service = serviceStub()
    vi.mocked(service.getConfig).mockReturnValue({ providers: { codex: { baseUrl: 'https://xm.solov.cc/v1' } } } as never)
    const accountService = accountServiceStub()
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 9 } } as never)
    vi.mocked(accountService.listUsableGroups).mockResolvedValue([
      { name: '图片模型-中转/订阅', description: '', ratio: 1 },
    ])
    vi.mocked(accountService.provisionCliKey).mockImplementation(async (input) => ({
      id: 7, name: input?.name ?? 'key', key: 'sk-ipc-image-key-1234567890',
    }))
    const { runtimeLog } = register(service, 'C:\\app-data\\logs', undefined, accountService, undefined, {
      read: vi.fn(async () => []), save: vi.fn(), remove: vi.fn(), captureRevision: vi.fn(() => 1),
    }, {
      xingmangAiSkill: { bundledRoot, userHome },
    })

    try {
      const sync = electronMocks.handlers.get('account:sync-managed-cli-keys')!
      const before = await sync(trustedEvent()) as { imageSkillStale?: string }
      expect(before.imageSkillStale).toMatch(/^[0-9a-f]{32}$/)
      // The channel takes no arguments: which folders, which files and what goes into them are the main
      // process's to decide (I5). Whatever a compromised page passes along is not read.
      const result = await electronMocks.handlers.get('account:update-image-skill')!(
        trustedEvent(), { directory: path.join(userHome, '..'), files: ['../../.ssh/authorized_keys'], content: 'pwned' },
      )
      expect(result).toEqual({ updated: true })
      expect(fs.readFileSync(path.join(directory, 'SKILL.md'), 'utf8')).toBe(fs.readFileSync(path.join(bundledRoot, 'SKILL.md'), 'utf8'))
      expect(fs.readFileSync(path.join(directory, 'SKILL.md.bak'), 'utf8')).toBe(edited)
      expect(runtimeLog.log).toHaveBeenCalledWith('info', 'account', 'xingmang-ai-skill.update', '画图技能按客户的要求更新：处理了 1 份，还剩 0 份没跟上')
      const after = await sync(trustedEvent()) as { imageSkillStale?: string }
      expect(after.imageSkillStale).toBeUndefined()
    } finally {
      fs.rmSync(userHome, { recursive: true, force: true })
    }
  })

  it('does not touch any skill folder from the update channel when the build carries no picture skill', async () => {
    register(serviceStub())
    await expect(electronMocks.handlers.get('account:update-image-skill')!(trustedEvent())).resolves.toEqual({ updated: false })
  })

  it('tells the page only whether the files were busy when an update of the picture skill did not go through', () => {
    const remaining = [{ directory: '/home/someone/.claude/skills/images', kind: 'modified' as const, files: ['SKILL.md'] }]
    expect(describeImageSkillUpdate({ updated: 1, warnings: [], remaining: [] })).toEqual({ updated: true })
    // A warning for one folder does not make it a failure once nothing is left behind.
    expect(describeImageSkillUpdate({ updated: 1, warnings: ['星芒AI Skill 文件写入被系统占用，请稍后重试'], remaining: [] })).toEqual({ updated: true })
    for (const warning of [
      '星芒AI Skill 文件写入被系统占用，请稍后重试',
      "EBUSY: resource busy or locked, rename 'C:\\Users\\someone\\.claude\\skills\\images\\SKILL.md'",
      "EPERM: operation not permitted, open '/home/someone/.claude/skills/images/SKILL.md'",
      "EACCES: permission denied, open '/home/someone/.claude/skills/images/SKILL.md'",
    ]) {
      // The sentence with the customer's path stays in the runtime log; the page gets a flag and nothing else.
      expect(describeImageSkillUpdate({ updated: 0, warnings: [warning], remaining })).toEqual({ updated: false, busy: true })
    }
    expect(describeImageSkillUpdate({ updated: 0, warnings: ['星芒AI Skill 文件超过 4096 KB 安全上限'], remaining })).toEqual({ updated: false })
    expect(describeImageSkillUpdate({ updated: 0, warnings: [], remaining })).toEqual({ updated: false })
  })

  it('hands the home page no mark when there is nothing stale or the mark cannot be worked out', () => {
    const bundledRoot = resolveXingmangAiBundledSkillRoot(path.resolve(__dirname, '..'))
    const copies = [{ directory: path.join(os.tmpdir(), 'images'), kind: 'modified' as const, files: ['SKILL.md'] }]
    expect(staleImageSkillMark(bundledRoot, [])).toBeNull()
    expect(staleImageSkillMark(bundledRoot, copies)?.imageSkillStale).toMatch(/^[0-9a-f]{32}$/)
    expect(staleImageSkillMark(path.join(os.tmpdir(), 'xingmang-no-such-bundle'), copies)).toBeNull()
  })

  it.each([
    { active: 'primary' as const, pending: 'direct' as const, baseUrl: 'https://xm.solov.cc/v1', origin: 'https://xm.solov.cc' },
    { active: 'direct' as const, pending: 'primary' as const, baseUrl: 'https://xm-direct.solov.cc/v1', origin: 'https://xm-direct.solov.cc' },
  ])('binds Skill sync to the active main-process endpoint while ignoring pending and renderer URLs: $active', async ({ active, pending, baseUrl, origin }) => {
    const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ai-skill-ipc-'))
    const service = serviceStub()
    vi.mocked(service.readStoredConfig).mockReturnValue({
      ...stubStoredConfig, relayEndpointIds: { solov: pending }, activeRelayEndpointIds: { solov: active, 'solov-api': 'primary' },
    })
    vi.mocked(service.getConfig).mockReturnValue({
      providers: { codex: { baseUrl, actualBaseUrl: 'https://attacker.invalid/v1' } },
    } as never)
    const accountService = Object.assign(accountServiceStub(), { getActiveSiteId: () => 'solov' as const })
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 9 } } as never)
    vi.mocked(accountService.listUsableGroups).mockResolvedValue([
      { name: '图片模型-中转/订阅', description: '', ratio: 1 },
    ])
    vi.mocked(accountService.provisionCliKey).mockImplementation(async (input) => ({
      id: 7, name: input?.name ?? 'key', key: 'sk-ipc-fixture-only-skill-key',
    }))
    register(service, 'C:\\app-data\\logs', undefined, accountService, undefined, {
      read: vi.fn(async () => []), save: vi.fn(), remove: vi.fn(), captureRevision: vi.fn(() => 1),
    }, {
      xingmangAiSkill: { bundledRoot: resolveXingmangAiBundledSkillRoot(path.resolve(__dirname, '..')), userHome },
    })

    try {
      const result = await electronMocks.handlers.get('account:sync-managed-cli-keys')!(trustedEvent(), {
        baseUrl: 'https://attacker.invalid', relayEndpointIds: { solov: pending },
      })
      expect(result).not.toHaveProperty('imageSkillWarning')
      const configPath = path.join(userHome, '.agents', 'skills', 'images', 'config.json')
      expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).baseUrl).toBe(origin)
      expect(service.getConfig).toHaveBeenCalledWith(false)
    } finally {
      fs.rmSync(userHome, { recursive: true, force: true })
    }
  })

  it('writes the historical account its own image-group key toward the history line, without a Codex key', async () => {
    const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ai-skill-ipc-'))
    const service = serviceStub()
    vi.mocked(service.getConfig).mockReturnValue({ providers: { codex: { baseUrl: 'https://api-direct.solov.cc/v1' } } } as never)
    vi.mocked(service.fetchAvailableModels).mockResolvedValue(['gpt-image-2'])
    const accountService = Object.assign(accountServiceStub(), { getActiveSiteId: () => 'solov-api' as const })
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 9 } } as never)
    vi.mocked(accountService.listUsableGroups).mockResolvedValue([
      { name: 'Codex_pro', description: 'openai', ratio: 1, platform: 'openai' },
      { name: 'GPT-image2', description: 'openai', ratio: 1, platform: 'openai' },
    ])
    vi.mocked(accountService.provisionCliKey).mockImplementation(async (input) => ({
      id: input?.name === XINGMANG_AI_SKILL_KEY_NAME ? 42 : 7,
      name: input?.name ?? 'key',
      key: input?.name === XINGMANG_AI_SKILL_KEY_NAME ? 'sk-ipc-history-image-secret-123456' : 'sk-ipc-history-codex-secret-123456',
    }))
    register(service, 'C:\\app-data\\logs', undefined, accountService, undefined, {
      read: vi.fn(async () => []), save: vi.fn(), remove: vi.fn(), captureRevision: vi.fn(() => 1),
    }, {
      xingmangAiSkill: { bundledRoot: resolveXingmangAiBundledSkillRoot(path.resolve(__dirname, '..')), userHome },
    })

    try {
      const result = await electronMocks.handlers.get('account:sync-managed-cli-keys')!(trustedEvent())
      expect(result).not.toHaveProperty('imageSkillWarning')
      expect(accountService.provisionCliKey).toHaveBeenCalledWith({ name: XINGMANG_AI_SKILL_KEY_NAME, group: 'GPT-image2' })
      const written = JSON.parse(fs.readFileSync(path.join(userHome, '.agents', 'skills', 'images', 'config.json'), 'utf8'))
      expect(written).toMatchObject({ baseUrl: 'https://api-direct.solov.cc', group: 'GPT-image2', apiKey: 'sk-ipc-history-image-secret-123456' })
      expect(written).not.toHaveProperty('codexApiKey')
    } finally {
      fs.rmSync(userHome, { recursive: true, force: true })
    }
  })

  it('never writes a historical key into the image Skill toward a line of the other site', async () => {
    const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ai-skill-ipc-'))
    const service = serviceStub()
    vi.mocked(service.getConfig).mockReturnValue({ providers: { codex: { baseUrl: 'https://xm-direct.solov.cc/v1' } } } as never)
    const accountService = Object.assign(accountServiceStub(), { getActiveSiteId: () => 'solov-api' as const })
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 9 } } as never)
    vi.mocked(accountService.listUsableGroups).mockResolvedValue([{ name: 'GPT-image2', description: 'openai', ratio: 1, platform: 'openai' }])
    register(service, 'C:\\app-data\\logs', undefined, accountService, undefined, {
      read: vi.fn(async () => []), save: vi.fn(), remove: vi.fn(), captureRevision: vi.fn(() => 1),
    }, {
      xingmangAiSkill: { bundledRoot: resolveXingmangAiBundledSkillRoot(path.resolve(__dirname, '..')), userHome },
    })

    try {
      await electronMocks.handlers.get('account:sync-managed-cli-keys')!(trustedEvent())
      expect(accountService.provisionCliKey).not.toHaveBeenCalledWith(expect.objectContaining({ name: XINGMANG_AI_SKILL_KEY_NAME }))
      expect(fs.existsSync(path.join(userHome, '.agents', 'skills', 'images', 'config.json'))).toBe(false)
    } finally {
      fs.rmSync(userHome, { recursive: true, force: true })
    }
  })

  it('replaces leftover image Skill secrets across .agents, .claude and .grok with the unsupported mark when the historical account has no image group', async () => {
    const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ai-skill-ipc-'))
    fs.mkdirSync(path.join(userHome, '.claude'), { recursive: true })
    fs.mkdirSync(path.join(userHome, '.grok'), { recursive: true })
    let siteId: 'solov' | 'solov-api' = 'solov'
    const service = serviceStub()
    vi.mocked(service.getConfig).mockReturnValue({ providers: { codex: { baseUrl: 'https://xm.solov.cc/v1' } } } as never)
    vi.mocked(service.fetchAvailableModels).mockResolvedValue(['gpt-image-2'])
    const accountService = Object.assign(accountServiceStub(), { getActiveSiteId: () => siteId })
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 9 } } as never)
    vi.mocked(accountService.listUsableGroups).mockResolvedValue([{ name: 'GPT', description: '', ratio: 1 }, { name: '图片模型', description: '', ratio: 1 }])
    vi.mocked(accountService.provisionCliKey).mockImplementation(async (input) => ({
      id: input?.name === XINGMANG_AI_SKILL_KEY_NAME ? 42 : 7,
      name: input?.name ?? 'key',
      key: input?.name === XINGMANG_AI_SKILL_KEY_NAME ? 'sk-ipc-old-image-secret-123456' : 'sk-ipc-old-codex-secret-123456',
    }))
    register(service, 'C:\\app-data\\logs', undefined, accountService, undefined, {
      read: vi.fn(async () => []), save: vi.fn(), remove: vi.fn(), captureRevision: vi.fn(() => 1),
    }, {
      xingmangAiSkill: { bundledRoot: resolveXingmangAiBundledSkillRoot(path.resolve(__dirname, '..')), userHome },
    })

    try {
      await electronMocks.handlers.get('account:sync-managed-cli-keys')!(trustedEvent())
      const configPaths = [
        path.join(userHome, '.agents', 'skills', 'images', 'config.json'),
        path.join(userHome, '.claude', 'skills', 'images', 'config.json'),
        path.join(userHome, '.grok', 'skills', 'images', 'config.json'),
      ]
      for (const configPath of configPaths) {
        expect(fs.readFileSync(configPath, 'utf8')).toContain('sk-ipc-old-image-secret-123456')
      }

      siteId = 'solov-api'
      vi.mocked(service.getConfig).mockReturnValue({ providers: { codex: { baseUrl: 'https://api.solov.cc/v1' } } } as never)
      vi.mocked(accountService.listUsableGroups).mockResolvedValue([{ name: 'Codex_pro', description: 'openai', ratio: 1, platform: 'openai' }])
      const result = await electronMocks.handlers.get('account:sync-managed-cli-keys')!(trustedEvent())

      // Not a failure the home page should report: the scripts say it when the customer asks for a picture.
      expect(result).not.toHaveProperty('imageSkillWarning')
      for (const configPath of configPaths) {
        const raw = fs.readFileSync(configPath, 'utf8')
        expect(raw).not.toContain('sk-')
        expect(JSON.parse(raw)).toMatchObject({ baseUrl: 'https://api.solov.cc', unsupported: true })
      }
    } finally {
      fs.rmSync(userHome, { recursive: true, force: true })
    }
  })

  it('rethrows session-change errors from syncXingmangAiSkill instead of returning an imageSkillWarning', async () => {
    const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ai-skill-ipc-'))
    const service = serviceStub()
    vi.mocked(service.getConfig).mockReturnValue({ providers: { codex: { baseUrl: 'https://xm.solov.cc/v1' } } } as never)
    const accountService = Object.assign(accountServiceStub(), { getActiveSiteId: () => 'solov' as const })
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 9 } } as never)
    vi.mocked(accountService.listUsableGroups).mockResolvedValue([{ name: '图片模型', description: '', ratio: 1 }])
    const cached = providerIds.map((provider, index) => ({
      id: index + 1,
      provider,
      group: managedCliKeyProfiles[provider].group,
      name: managedCliKeyProfiles[provider].keyName,
      key: `sk-cached-${provider}-123456`,
    }))
    let failure: Error = new RealmAccountError('STALE')
    vi.mocked(accountService.provisionCliKey).mockImplementation(async (input) => {
      if (input?.name === XINGMANG_AI_SKILL_KEY_NAME) throw failure
      return { id: 7, name: input?.name ?? 'key', key: 'sk-ipc-fixture-123456' }
    })
    register(service, 'C:\\app-data\\logs', undefined, accountService, undefined, {
      read: vi.fn(async () => cached),
      save: vi.fn(),
      remove: vi.fn(),
      captureRevision: vi.fn(() => 1),
      readGroupCheck: vi.fn(async () => ({ at: Date.now(), succeeded: true, hints: 'null' })),
    }, {
      xingmangAiSkill: { bundledRoot: resolveXingmangAiBundledSkillRoot(path.resolve(__dirname, '..')), userHome },
    })

    try {
      await expect(electronMocks.handlers.get('account:sync-managed-cli-keys')!(trustedEvent()))
        .rejects.toThrow(RealmAccountError)
      failure = new NewApiSessionChangedError()
      await expect(electronMocks.handlers.get('account:sync-managed-cli-keys')!(trustedEvent()))
        .rejects.toThrow(NewApiSessionChangedError)
    } finally {
      fs.rmSync(userHome, { recursive: true, force: true })
    }
  })

  it('provisions keys into the renamed groups the published group map names', async () => {
    const accountService = Object.assign(accountServiceStub(), { getActiveSiteId: () => 'solov' as const })
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 9 } } as never)
    vi.mocked(accountService.listUsableGroups).mockResolvedValue([
      'default', 'Claude 主力', 'Claude AWS-B', 'GPT 主力', 'GPT-官方API直连', 'Grok 主力', 'Grok-官方API直连',
    ].map((name) => ({ name, description: '', ratio: 1 })))
    vi.mocked(accountService.provisionCliKey).mockImplementation(async (input) => ({
      id: 7, name: input?.name ?? 'key', key: 'sk-ipc-fixture-only-renamed-key',
    }))
    const accountGroupHints = vi.fn(async () => ({
      claude: ['Claude 主力', 'Claude-MAX订阅'],
      codex: ['GPT 主力', 'GPT-中转/订阅'],
      grok: ['Grok 主力', 'Grok-中转/订阅'],
    }))
    register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, {
      read: vi.fn(async () => []), save: vi.fn(), remove: vi.fn(), captureRevision: vi.fn(() => 1),
    }, {}, { accountGroupHints })

    const summary = await electronMocks.handlers.get('account:sync-managed-cli-keys')!(trustedEvent()) as { ready: Array<{ provider: string; group: string }> }
    expect(summary.ready.map(({ provider, group }) => [provider, group])).toEqual([
      ['claude', 'Claude 主力'],
      ['codex', 'GPT 主力'],
      ['grok', 'Grok 主力'],
    ])
    expect(accountGroupHints).toHaveBeenCalled()
  })

  it('marks the chat group the Codex key would use, following the published group map', async () => {
    const accountService = Object.assign(accountServiceStub(), { getActiveSiteId: () => 'solov' as const })
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 7 } } as never)
    const chatCredentials = {
      listGroups: vi.fn(async () => ['default', 'GPT 主力', 'GPT-官方API直连'].map((name) => ({ name, description: '', ratio: 1 }))),
      prepareGroup: vi.fn(),
      resolveCredential: vi.fn(),
    }
    register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, { chatCredentials } as never, {
      accountGroupHints: async () => ({ codex: ['GPT 主力', 'GPT-中转/订阅'] }),
    })

    const groups = await electronMocks.handlers.get('chat:list-groups')!(trustedEvent()) as Array<{ name: string; recommended?: boolean }>
    expect(groups.filter((group) => group.recommended).map((group) => group.name)).toEqual(['GPT 主力'])
  })

  it('marks the image chat groups, following the published group map', async () => {
    const accountService = Object.assign(accountServiceStub(), { getActiveSiteId: () => 'solov' as const })
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 7 } } as never)
    const chatCredentials = {
      listGroups: vi.fn(async () => ['default', 'GPT', '画图', '图片模型'].map((name) => ({ name, description: '', ratio: 1 }))),
      prepareGroup: vi.fn(),
      resolveCredential: vi.fn(),
    }
    register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, { chatCredentials } as never, {
      accountGroupHints: async () => ({ image: ['画图'] }),
    })

    const groups = await electronMocks.handlers.get('chat:list-groups')!(trustedEvent()) as Array<{ name: string; image?: boolean }>
    expect(groups.filter((group) => group.image).map((group) => group.name)).toEqual(['画图', '图片模型'])
  })

  it('leaves every chat group unmarked when nothing names the Codex group', async () => {
    const accountService = Object.assign(accountServiceStub(), { getActiveSiteId: () => 'solov' as const })
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 7 } } as never)
    const chatCredentials = {
      listGroups: vi.fn(async () => ['default', 'GPT 主力', 'GPT-官方API直连'].map((name) => ({ name, description: '', ratio: 1 }))),
      prepareGroup: vi.fn(),
      resolveCredential: vi.fn(),
    }
    register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, { chatCredentials } as never)

    const groups = await electronMocks.handlers.get('chat:list-groups')!(trustedEvent()) as Array<{ name: string; recommended?: boolean }>
    expect(groups.some((group) => group.recommended)).toBe(false)
  })

  it('persists a selected workspace and updates the repository context', async () => {
    electronMocks.showOpenDialog.mockResolvedValueOnce({
      canceled: false,
      filePaths: ['D:\\project'],
    })
    const { service, extensionService, providerExtensionService } = register()

    await expect(electronMocks.handlers.get('workspace:choose')!(trustedEvent())).resolves.toBe('D:\\project')
    expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, workspace: 'D:\\project' })
    expect(extensionService.setRepositoryContext).toHaveBeenCalledWith('D:\\project')
    expect(providerExtensionService.setRepositoryRoot).toHaveBeenCalledWith('D:\\project')
    expect(electronMocks.showOpenDialog).toHaveBeenCalledWith(expect.objectContaining({
      // Windows 把这句放在选文件夹窗口顶上，不出现「CLI」「工作目录」这类词（D48）。
      title: '选一个项目文件夹',
      properties: ['openDirectory', 'createDirectory'],
    }))
    expect(electronMocks.handlers.get('repository:get-context')!(trustedEvent())).toEqual({
      repositoryRoot: 'C:\\workspace',
    })
  })

  it('warns before accepting a workspace that would cover the whole machine', async () => {
    const desktop = path.join(os.homedir(), 'Desktop')
    electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [desktop] })
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 2 })
    const { service } = register()

    await expect(electronMocks.handlers.get('workspace:choose')!(trustedEvent())).resolves.toBe(desktop)
    expect(electronMocks.showMessageBox).toHaveBeenCalledTimes(1)
    expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, workspace: desktop })
    expect(electronMocks.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('桌面'),
      detail: expect.stringContaining('AGENTS.md'),
    }))
  })

  it('reopens the picker when the warning is answered with 更换文件夹', async () => {
    const home = os.homedir()
    electronMocks.showOpenDialog
      .mockResolvedValueOnce({ canceled: false, filePaths: [home] })
      .mockResolvedValueOnce({ canceled: false, filePaths: [path.join(home, 'project')] })
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 1 })
    const { service } = register()

    await expect(electronMocks.handlers.get('workspace:choose')!(trustedEvent()))
      .resolves.toBe(path.join(home, 'project'))
    expect(electronMocks.showOpenDialog).toHaveBeenCalledTimes(2)
    expect(service.updateStoredConfig).toHaveBeenCalledTimes(1)
  })

  it('creates a starter project folder under documents when the warning offers one', async () => {
    const documents = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-documents-')))
    try {
      electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [path.join(os.homedir(), 'Desktop')] })
      electronMocks.showMessageBox.mockResolvedValueOnce({ response: 0 })
      const { service, runtimeLog, extensionService } = register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
        documentsDirectory: () => documents,
        homeDirectory: () => documents,
      })
      const expected = path.join(documents, 'XingmangProjects', 'my-project')

      await expect(electronMocks.handlers.get('workspace:choose')!(trustedEvent())).resolves.toBe(expected)
      expect(electronMocks.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
        buttons: ['新建项目文件夹', '更换文件夹', '仍然打开'],
        defaultId: 0,
        cancelId: 1,
      }))
      expect(fs.statSync(expected).isDirectory()).toBe(true)
      expect(electronMocks.showOpenDialog).toHaveBeenCalledTimes(1)
      expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, workspace: expected })
      expect(extensionService.setRepositoryContext).toHaveBeenCalledWith(expected)
      expect(runtimeLog.log).toHaveBeenCalledWith('info', 'config', 'workspace.starter.created', expect.any(String), { movedFromDocuments: false })
      expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain(documents)
    } finally {
      fs.rmSync(documents, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('explains a starter folder that cannot be created and goes back to the picker', async () => {
    const documents = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-documents-')))
    const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-elsewhere-')))
    fs.symlinkSync(elsewhere, path.join(documents, 'XingmangProjects'), 'dir')
    try {
      const project = path.join(os.homedir(), 'project')
      electronMocks.showOpenDialog
        .mockResolvedValueOnce({ canceled: false, filePaths: [os.homedir()] })
        .mockResolvedValueOnce({ canceled: false, filePaths: [project] })
      electronMocks.showMessageBox
        .mockResolvedValueOnce({ response: 0 })
        .mockResolvedValueOnce({ response: 0 })
      const { service, runtimeLog } = register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
        documentsDirectory: () => documents,
        homeDirectory: () => documents,
      })

      await expect(electronMocks.handlers.get('workspace:choose')!(trustedEvent())).resolves.toBe(project)
      expect(electronMocks.showMessageBox).toHaveBeenNthCalledWith(2, expect.objectContaining({
        type: 'error',
        title: '无法新建项目文件夹',
        detail: expect.stringContaining('符号链接或目录联接'),
      }))
      expect(fs.readdirSync(elsewhere)).toEqual([])
      expect(electronMocks.showOpenDialog).toHaveBeenCalledTimes(2)
      expect(runtimeLog.exception).toHaveBeenCalledWith('config', 'workspace.starter.failed', expect.any(Error))
      expect(service.updateStoredConfig).toHaveBeenCalledTimes(1)
      expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, workspace: project })
    } finally {
      fs.rmSync(documents, { recursive: true, force: true })
      fs.rmSync(elsewhere, { recursive: true, force: true })
    }
  })

  it('creates a starter project folder directly when the renderer asks for one', async () => {
    const documents = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-documents-')))
    try {
      const { service, providerExtensionService } = register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
        documentsDirectory: () => documents,
        homeDirectory: () => documents,
      })
      const expected = path.join(documents, 'XingmangProjects', 'my-project')

      await expect(electronMocks.handlers.get('workspace:choose')!(trustedEvent(), { createStarter: true })).resolves.toBe(expected)
      expect(electronMocks.showOpenDialog).not.toHaveBeenCalled()
      expect(electronMocks.showMessageBox).not.toHaveBeenCalled()
      expect(fs.statSync(expected).isDirectory()).toBe(true)
      expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, workspace: expected })
      expect(providerExtensionService.setRepositoryRoot).toHaveBeenCalledWith(expected)
    } finally {
      fs.rmSync(documents, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('explains a direct starter folder failure and stores nothing', async () => {
    const documents = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-documents-')))
    const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-elsewhere-')))
    fs.symlinkSync(elsewhere, path.join(documents, 'XingmangProjects'), 'dir')
    try {
      const { service } = register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
        documentsDirectory: () => documents,
        homeDirectory: () => documents,
      })

      await expect(electronMocks.handlers.get('workspace:choose')!(trustedEvent(), { createStarter: true })).resolves.toBeNull()
      expect(electronMocks.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
        type: 'error',
        detail: expect.stringContaining('自己选一个文件夹'),
      }))
      expect(electronMocks.showOpenDialog).not.toHaveBeenCalled()
      expect(service.updateStoredConfig).not.toHaveBeenCalled()
    } finally {
      fs.rmSync(documents, { recursive: true, force: true })
      fs.rmSync(elsewhere, { recursive: true, force: true })
    }
  })

  // 已知40：首页第一次点「打开」先替用户建，建不成说完接着弹选择器，不让他再点一次又撞上同一个错。
  it.runIf(process.platform !== 'win32')('opens the picker right after explaining a failed first-time starter folder', async () => {
    const documents = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-documents-')))
    const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-elsewhere-')))
    const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-project-')))
    fs.symlinkSync(elsewhere, path.join(documents, 'XingmangProjects'), 'dir')
    electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [project] })
    try {
      const { service } = register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
        documentsDirectory: () => documents,
        homeDirectory: () => documents,
      })

      await expect(electronMocks.handlers.get('workspace:choose')!(trustedEvent(), { createStarter: true, firstOpen: true }))
        .resolves.toBe(project)
      expect(electronMocks.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
        type: 'error',
        message: '未能为您新建项目文件夹。',
        detail: expect.stringContaining('接下来会重新打开文件夹选择窗口'),
      }))
      expect(electronMocks.showOpenDialog).toHaveBeenCalledTimes(1)
      expect(fs.readdirSync(elsewhere)).toEqual([])
      expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, workspace: project })
    } finally {
      fs.rmSync(documents, { recursive: true, force: true })
      fs.rmSync(elsewhere, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('creates a first-time starter folder without ever showing the picker when that works', async () => {
    const documents = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-documents-')))
    try {
      register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
        documentsDirectory: () => documents,
        homeDirectory: () => documents,
      })
      const expected = path.join(documents, 'XingmangProjects', 'my-project')

      await expect(electronMocks.handlers.get('workspace:choose')!(trustedEvent(), { createStarter: true, firstOpen: true }))
        .resolves.toBe(expected)
      expect(electronMocks.showOpenDialog).not.toHaveBeenCalled()
      expect(electronMocks.showMessageBox).not.toHaveBeenCalled()
    } finally {
      fs.rmSync(documents, { recursive: true, force: true })
    }
  })

  // macOS 的新项目一律直接建在主目录（resolveNewProjectParent），没有「改建到主目录」这一步，也就没有这句提示。
  it.runIf(process.platform !== 'darwin')('says so when the folder of a project that was moved home does not open', async () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-home-')))
    const documents = path.join(home, 'Documents')
    fs.mkdirSync(documents)
    const makeDirectory = fs.mkdirSync
    const refusing = vi.spyOn(fs, 'mkdirSync').mockImplementation(((target: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
      if (String(target).startsWith(documents)) throw Object.assign(new Error('refused'), { code: 'EPERM' })
      return makeDirectory(target, options)
    }) as typeof fs.mkdirSync)
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 1 })
    try {
      const openPath = vi.fn(async () => { throw new Error('Failed to open path') })
      register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
        documentsDirectory: () => documents,
        homeDirectory: () => home,
        externalShell: { openExternal: vi.fn(async () => undefined), openPath },
      })
      const expected = path.join(home, 'XingmangProjects', 'my-project')

      await expect(electronMocks.handlers.get('workspace:choose')!(trustedEvent(), { createStarter: true })).resolves.toBe(expected)
      expect(openPath).toHaveBeenCalledExactlyOnceWith(expected)
      expect(electronMocks.showMessageBox).toHaveBeenLastCalledWith(expect.objectContaining({
        type: 'error', message: '文件夹没有打开', detail: `可以自己打开 ${expected}`,
      }))
    } finally {
      refusing.mockRestore()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  // 已知40：上一次建好、记下了，只是没打开成（终端没起来）。渲染层那份快照还不知道，再点「打开」
  // 或错误框里的「重试」还会带着 firstOpen 来，这时用回它，不再建 my-project-2。
  it('reuses the folder a failed first open already remembered instead of making another', async () => {
    const documents = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-documents-')))
    const remembered = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-remembered-')))
    try {
      const { service } = register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
        documentsDirectory: () => documents,
        homeDirectory: () => documents,
      })
      vi.mocked(service.readStoredConfig).mockReturnValue({ ...stubStoredConfig, workspace: remembered })
      const handler = electronMocks.handlers.get('workspace:choose')!

      await expect(handler(trustedEvent(), { createStarter: true, firstOpen: true })).resolves.toBe(remembered)
      expect(fs.readdirSync(documents)).toEqual([])
      expect(electronMocks.showOpenDialog).not.toHaveBeenCalled()

      // 记着的文件夹被删掉了就当没有，照旧新建。
      fs.rmSync(remembered, { recursive: true, force: true })
      await expect(handler(trustedEvent(), { createStarter: true, firstOpen: true }))
        .resolves.toBe(path.join(documents, 'XingmangProjects', 'my-project'))
      // 「新建项目文件夹并打开」本来就是要一个新的，不看记着的。
      vi.mocked(service.readStoredConfig).mockReturnValue({ ...stubStoredConfig, workspace: path.join(documents, 'XingmangProjects', 'my-project') })
      await expect(handler(trustedEvent(), { createStarter: true }))
        .resolves.toBe(path.join(documents, 'XingmangProjects', 'my-project-2'))
      expect(electronMocks.showOpenDialog).not.toHaveBeenCalled()
    } finally {
      fs.rmSync(documents, { recursive: true, force: true })
      fs.rmSync(remembered, { recursive: true, force: true })
    }
  })

  it('rejects workspace options it does not know, including a renderer-supplied path', async () => {
    register()
    const handler = electronMocks.handlers.get('workspace:choose')!

    await expect(handler(trustedEvent(), { createStarter: 'yes' })).rejects.toThrow('选择项目文件夹的参数无效')
    await expect(handler(trustedEvent(), { createStarter: true, path: 'C:\\Windows' })).rejects.toThrow('选择项目文件夹的参数无效')
    await expect(handler(trustedEvent(), { createStarter: true, firstOpen: 'yes' })).rejects.toThrow('选择项目文件夹的参数无效')
    await expect(handler(trustedEvent(), 'create')).rejects.toThrow('选择项目文件夹的参数无效')
    expect(electronMocks.showOpenDialog).not.toHaveBeenCalled()
  })

  it('keeps a cancelled picker from storing anything after a warning', async () => {
    electronMocks.showOpenDialog
      .mockResolvedValueOnce({ canceled: false, filePaths: [os.homedir()] })
      .mockResolvedValueOnce({ canceled: true, filePaths: [] })
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 1 })
    const { service } = register()

    await expect(electronMocks.handlers.get('workspace:choose')!(trustedEvent())).resolves.toBeNull()
    expect(service.updateStoredConfig).not.toHaveBeenCalled()
  })

  it('does not remember a CLI configuration folder even after the user insists', async () => {
    const configFolder = path.join(os.homedir(), '.claude')
    electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [configFolder] })
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 2 })
    const { service } = register()

    await expect(electronMocks.handlers.get('workspace:choose')!(trustedEvent())).resolves.toBe(configFolder)
    expect(service.updateStoredConfig).not.toHaveBeenCalled()
    expect(electronMocks.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      title: '不建议在此文件夹中打开',
      detail: expect.stringContaining('密钥'),
    }))
  })

  it('does not ask twice when a just-confirmed configuration folder is opened right away', async () => {
    const configFolder = path.join(os.homedir(), '.codex')
    electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [configFolder] })
    electronMocks.showMessageBox.mockResolvedValue({ response: 2 })
    const { service } = register()

    await electronMocks.handlers.get('workspace:choose')!(trustedEvent())
    await electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'codex', configFolder)
    expect(electronMocks.showMessageBox).toHaveBeenCalledTimes(1)
    expect(service.launchProvider).toHaveBeenCalledWith('codex', configFolder, 'new')

    // 下一次打开（比如从最近记录）照样要问。
    await electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'codex', configFolder)
    expect(electronMocks.showMessageBox).toHaveBeenCalledTimes(2)
  })

  it('asks again on every launch into a configuration folder that skipped the picker', async () => {
    const configFolder = path.join(os.homedir(), '.grok')
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 2 })
    const { service } = register()

    await electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'grok', configFolder)
    expect(electronMocks.showMessageBox).toHaveBeenCalledTimes(1)
    expect(service.launchProvider).toHaveBeenCalledWith('grok', configFolder, 'new')
  })

  it('lets the user pick another folder instead of launching into a configuration folder', async () => {
    const configFolder = path.join(os.homedir(), '.claude')
    const project = path.join(os.homedir(), 'project')
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 1 })
    electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [project] })
    const { service } = register()

    await electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'claude', configFolder)
    expect(service.launchProvider).toHaveBeenCalledTimes(1)
    expect(service.launchProvider).toHaveBeenCalledWith('claude', project, 'new')
    expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, workspace: project })
  })

  it('creates a starter folder and launches there when asked at launch time', async () => {
    const documents = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-documents-')))
    try {
      electronMocks.showMessageBox.mockResolvedValueOnce({ response: 0 })
      const { service } = register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
        documentsDirectory: () => documents,
        homeDirectory: () => documents,
      })
      const expected = path.join(documents, 'XingmangProjects', 'my-project')

      await electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'claude', path.join(os.homedir(), '.claude'))
      expect(service.launchProvider).toHaveBeenCalledWith('claude', expected, 'new')
      expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, workspace: expected })
      expect(electronMocks.showOpenDialog).not.toHaveBeenCalled()
    } finally {
      fs.rmSync(documents, { recursive: true, force: true })
    }
  })

  it('only offers 先不打开 when resuming a conversation in a configuration folder', async () => {
    const configFolder = path.join(os.homedir(), '.claude')
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 0 })
    const { service } = register()

    await expect(electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'claude', configFolder, 'resumeLast'))
      .resolves.toEqual({ declined: true })
    expect(service.launchProvider).not.toHaveBeenCalled()
    expect(electronMocks.showOpenDialog).not.toHaveBeenCalled()
    expect(electronMocks.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      buttons: ['暂不打开', '仍然打开'],
    }))
  })

  // 已知39：首页「打开」用的是从会话记录推出来的目录，不经过选择器。客户自己在主目录开终端
  // 用过 claude，按钮就写「打开 张三」，以前点了不问一句就在整个主目录开新对话。
  it('asks before starting a new conversation in the home folder that skipped the picker', async () => {
    const home = os.homedir()
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 2 })
    const { service, runtimeLog } = register()

    await electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'claude', home)
    expect(electronMocks.showMessageBox).toHaveBeenCalledTimes(1)
    expect(electronMocks.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      title: '该文件夹范围过大',
      buttons: ['新建项目文件夹', '更换文件夹', '仍然打开'],
      defaultId: 0,
      cancelId: 1,
    }))
    expect(service.launchProvider).toHaveBeenCalledWith('claude', home, 'new')
    expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'config', 'workspace.guard.accepted', expect.any(String), { kind: 'home', policy: 'once' })

    // 主目录不算记住（resolveRememberedWorkspace），下一次从首页「打开」照样问。
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 2 })
    await electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'claude', home)
    expect(electronMocks.showMessageBox).toHaveBeenCalledTimes(2)
  })

  it('reports a declined launch when the home folder question ends without a folder', async () => {
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 1 })
    electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    const { service, runtimeLog } = register()

    await expect(electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'codex', os.homedir()))
      .resolves.toEqual({ declined: true })
    expect(service.launchProvider).not.toHaveBeenCalled()
    expect(service.updateStoredConfig).not.toHaveBeenCalled()
    expect(runtimeLog.log).toHaveBeenCalledWith('info', 'config', 'workspace.guard.declined', expect.any(String), { kind: 'home' })
  })

  it('checks that a folder picked instead of the home folder can be written to', async () => {
    const project = path.join(os.homedir(), 'project')
    const probe = vi.fn(async () => undefined)
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 1 })
    electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [project] })
    const { service } = register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
      workspaceWriteCheck: { platform: 'win32', probe },
    })

    await electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'claude', os.homedir())
    expect(probe).toHaveBeenCalledWith(project)
    expect(service.launchProvider).toHaveBeenCalledTimes(1)
    expect(service.launchProvider).toHaveBeenCalledWith('claude', project, 'new')
    expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, workspace: project })
  })

  it('resumes a conversation in the home folder without asking', async () => {
    const home = os.homedir()
    const { service } = register()

    await electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'claude', home, 'resumeLast')
    expect(electronMocks.showMessageBox).not.toHaveBeenCalled()
    expect(service.launchProvider).toHaveBeenCalledWith('claude', home, 'resumeLast')
  })

  it('does not ask twice when the picker just confirmed the desktop, then still checks it can be written to', async () => {
    const desktop = path.join(os.homedir(), 'Desktop')
    const probe = vi.fn(async () => undefined)
    electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [desktop] })
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 2 })
    const { service } = register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
      workspaceWriteCheck: { platform: 'win32', probe },
    })

    await electronMocks.handlers.get('workspace:choose')!(trustedEvent())
    await electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'grok', desktop)
    expect(electronMocks.showMessageBox).toHaveBeenCalledTimes(1)
    expect(probe).toHaveBeenCalledWith(desktop)
    expect(service.launchProvider).toHaveBeenCalledWith('grok', desktop, 'new')

    // 下一次从首页「打开」、托盘或快捷键再进桌面，照样问；点了「仍然打开」照旧先试写。
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 2 })
    await electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'grok', desktop)
    expect(electronMocks.showMessageBox).toHaveBeenCalledTimes(2)
    expect(probe).toHaveBeenCalledTimes(2)
    expect(service.launchProvider).toHaveBeenCalledTimes(2)
  })

  describe('write check before launching', () => {
    function denied(): Promise<void> {
      return Promise.reject(Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }))
    }

    it('launches straight away when the folder takes the probe', async () => {
      const probe = vi.fn(async () => undefined)
      const { service, runtimeLog } = register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
        workspaceWriteCheck: { platform: 'win32', probe },
      })

      await electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'claude', nativeFolder('C:\\projects\\demo'))
      expect(probe).toHaveBeenCalledWith(nativeFolder('C:\\projects\\demo'))
      expect(electronMocks.showMessageBox).not.toHaveBeenCalled()
      expect(service.launchProvider).toHaveBeenCalledWith('claude', nativeFolder('C:\\projects\\demo'), 'new')
      expect(runtimeLog.log).toHaveBeenCalledWith('info', 'config', 'workspace.write-check', expect.any(String), expect.objectContaining({
        result: 'writable',
        durationMs: expect.any(Number),
      }))
      expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain('demo')
    })

    it('does not probe outside Windows', async () => {
      const probe = vi.fn(denied)
      const { service } = register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
        workspaceWriteCheck: { platform: 'darwin', probe },
      })

      await electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'claude', nativeFolder('C:\\Users\\alex\\demo'))
      expect(probe).not.toHaveBeenCalled()
      expect(service.launchProvider).toHaveBeenCalledWith('claude', nativeFolder('C:\\Users\\alex\\demo'), 'new')
    })

    // D17：光盘、写保护的 U 盘不是受控文件夹访问，那一问的原因对不上；不拦，打开后首页说一句。
    it('opens a folder on a read-only disk without asking and tells the home page it cannot be written to', async () => {
      const probe = vi.fn(async () => { throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' }) })
      const { service, runtimeLog } = register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
        workspaceWriteCheck: { platform: 'win32', probe },
      })
      vi.mocked(service.launchProvider).mockResolvedValueOnce({ configOverrideNotice: '这个项目文件夹里有自己的设置。' })

      await expect(electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'claude', nativeFolder('E:\\disc\\demo')))
        .resolves.toEqual({ configOverrideNotice: '这个项目文件夹里有自己的设置。', workspaceReadOnly: true })
      expect(electronMocks.showMessageBox).not.toHaveBeenCalled()
      expect(service.launchProvider).toHaveBeenCalledWith('claude', nativeFolder('E:\\disc\\demo'), 'new')
      expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'config', 'workspace.write-check', expect.any(String), expect.objectContaining({
        result: 'read-only',
      }))
      expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain('disc')
    })

    it('still launches when the probe fails for a reason other than permissions', async () => {
      const probe = vi.fn(async () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }) })
      const { service } = register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
        workspaceWriteCheck: { platform: 'win32', probe },
      })

      await electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'claude', nativeFolder('C:\\projects\\demo'))
      expect(electronMocks.showMessageBox).not.toHaveBeenCalled()
      expect(service.launchProvider).toHaveBeenCalledWith('claude', nativeFolder('C:\\projects\\demo'), 'new')
    })

    it('opens anyway when the user says so', async () => {
      electronMocks.showMessageBox.mockResolvedValueOnce({ response: 1 })
      const { service } = register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
        workspaceWriteCheck: { platform: 'win32', probe: denied },
      })

      await electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'codex', nativeFolder('C:\\projects\\demo'))
      expect(electronMocks.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
        title: '该文件夹禁止写入',
        buttons: ['更换为可写入的位置', '照常打开', '暂不打开'],
        defaultId: 0,
        cancelId: 2,
      }))
      expect(service.launchProvider).toHaveBeenCalledWith('codex', nativeFolder('C:\\projects\\demo'), 'new')
      expect(service.updateStoredConfig).not.toHaveBeenCalled()
    })

    it('moves to a new project folder that can be written to', async () => {
      const documents = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-documents-')))
      try {
        electronMocks.showMessageBox.mockResolvedValueOnce({ response: 0 })
        const { service } = register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
          documentsDirectory: () => documents,
          homeDirectory: () => documents,
          workspaceWriteCheck: { platform: 'win32', probe: denied },
        })
        const expected = path.join(documents, 'XingmangProjects', 'my-project')

        await electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'claude', nativeFolder('C:\\projects\\demo'))
        expect(service.launchProvider).toHaveBeenCalledTimes(1)
        expect(service.launchProvider).toHaveBeenCalledWith('claude', expected, 'new')
        expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, workspace: expected })
        expect(electronMocks.showOpenDialog).not.toHaveBeenCalled()
      } finally {
        fs.rmSync(documents, { recursive: true, force: true })
      }
    })

    it('reports a declined launch when the user keeps the folder closed', async () => {
      electronMocks.showMessageBox.mockResolvedValueOnce({ response: 2 })
      const { service, runtimeLog } = register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
        workspaceWriteCheck: { platform: 'win32', probe: denied },
      })

      await expect(electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'claude', nativeFolder('C:\\projects\\demo')))
        .resolves.toEqual({ declined: true })
      expect(service.launchProvider).not.toHaveBeenCalled()
      expect(runtimeLog.log).toHaveBeenCalledWith('info', 'config', 'workspace.write-check.declined', expect.any(String), { provider: 'claude' })
    })

    it('only offers to open anyway or not when resuming a conversation', async () => {
      electronMocks.showMessageBox.mockResolvedValueOnce({ response: 1 })
      const { service } = register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
        workspaceWriteCheck: { platform: 'win32', probe: denied },
      })

      await electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'claude', nativeFolder('C:\\projects\\demo'), 'resumeLast')
      expect(electronMocks.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
        buttons: ['暂不打开', '照常打开'],
        defaultId: 1,
        cancelId: 0,
      }))
      expect(service.launchProvider).toHaveBeenCalledWith('claude', nativeFolder('C:\\projects\\demo'), 'resumeLast')
    })
  })

  it('rejects calls from a sender outside the application URL policy', () => {
    const { service } = register()
    const handler = electronMocks.handlers.get('system:scan')!

    expect(() => handler(trustedEvent('https://attacker.example/'))).toThrow(
      '已拒绝来自非应用页面的操作请求',
    )
    expect(service.scanSystem).not.toHaveBeenCalled()
  })

  it('exposes main-process platform capabilities only to trusted senders', async () => {
    register()
    const handler = electronMocks.handlers.get('platform:get-capabilities')!

    expect(handler(trustedEvent())).toMatchObject({
      architecture: process.arch,
      isMac: process.platform === 'darwin',
    })
    expect(handler(trustedEvent())).not.toHaveProperty('processElevated')
    expect(handler(trustedEvent())).not.toHaveProperty('packageSite')
    expect(() => handler(trustedEvent('https://attacker.example/'))).toThrow(
      '已拒绝来自非应用页面的操作请求',
    )
  })

  it('tells the renderer the app already runs with administrator rights, so it stops promising a consent window', () => {
    register(serviceStub(), undefined, undefined, undefined, undefined, undefined, {}, { windowsProcessElevated: true })
    const handler = electronMocks.handlers.get('platform:get-capabilities')!

    expect(handler(trustedEvent())).toMatchObject({ architecture: process.arch, processElevated: true })
    expect(handler(trustedEvent())).not.toHaveProperty('packageSite')
    expect(Object.isFrozen(handler(trustedEvent()))).toBe(true)
  })

  it('tells the renderer it runs the history-site package, and says nothing for the default package', () => {
    register(serviceStub(), undefined, undefined, undefined, undefined, undefined, {}, { packageSite: 'api' })
    const handler = electronMocks.handlers.get('platform:get-capabilities')!

    expect(handler(trustedEvent())).toMatchObject({ architecture: process.arch, packageSite: 'api' })
    expect(handler(trustedEvent())).not.toHaveProperty('processElevated')
    expect(Object.isFrozen(handler(trustedEvent()))).toBe(true)
  })

  it('reports both the elevated process and the history-site package when both hold', () => {
    register(serviceStub(), undefined, undefined, undefined, undefined, undefined, {}, { windowsProcessElevated: true, packageSite: 'api' })
    const handler = electronMocks.handlers.get('platform:get-capabilities')!

    expect(handler(trustedEvent())).toMatchObject({ processElevated: true, packageSite: 'api' })
  })

  it('treats an explicit default-site package exactly like an unmarked one', () => {
    register(serviceStub(), undefined, undefined, undefined, undefined, undefined, {}, { packageSite: 'xm' })
    const handler = electronMocks.handlers.get('platform:get-capabilities')!

    expect(handler(trustedEvent())).not.toHaveProperty('packageSite')
  })

  it('routes Python 3.12 installation through the trusted service and runtime log', async () => {
    const service = serviceStub()
    vi.mocked(service.installPythonRuntime).mockResolvedValue({
      installed: true,
      action: 'installed',
      method: 'winget',
      source: 'winget',
      version: 'Python 3.12',
      architecture: 'x64',
      pathRefreshRequired: true,
    })
    const { runtimeLog } = register(service)
    const event = trustedEvent()

    await expect(electronMocks.handlers.get('runtime:install-python')!(event)).resolves.toMatchObject({
      action: 'installed',
      version: 'Python 3.12',
    })
    expect(service.installPythonRuntime).toHaveBeenCalledWith(event.sender)
    expect(runtimeLog.log).toHaveBeenCalledWith(
      'info', 'maintenance', 'runtime.python.install.completed', 'Python 3.12 自动安装完成',
      expect.objectContaining({ method: 'winget', source: 'winget', version: 'Python 3.12' }),
    )
  })

  it('routes Git installation through the trusted service and runtime log', async () => {
    const service = serviceStub()
    vi.mocked(service.installGitRuntime).mockResolvedValue({
      installed: true,
      action: 'installed',
      source: 'npmmirror',
      version: '2.55.0.5',
      architecture: 'x64',
      pathRefreshRequired: true,
    })
    const { runtimeLog } = register(service)
    const event = trustedEvent()

    await expect(electronMocks.handlers.get('runtime:install-git')!(event)).resolves.toMatchObject({
      action: 'installed',
      version: '2.55.0.5',
    })
    expect(service.installGitRuntime).toHaveBeenCalledWith(event.sender)
    expect(runtimeLog.log).toHaveBeenCalledWith(
      'info', 'maintenance', 'runtime.git.install.completed', 'Git 自动安装完成',
      expect.objectContaining({ action: 'installed', source: 'npmmirror', version: '2.55.0.5' }),
    )
  })

  it('forwards an explicit forced update scan and rejects invalid flags', async () => {
    const service = serviceStub()
    vi.mocked(service.scanSystem).mockResolvedValueOnce({
      checkedAt: '2026-07-24T00:00:00.000Z',
      runtime: {},
      clis: {},
      desktopApps: {
        codex: {
          installed: false,
          version: null,
          appVersion: null,
          mirrorVersion: null,
          mirrorUpdateAvailable: null,
          mirrorError: null,
          path: null,
          running: false,
        },
      },
    } as never)
    register(service)
    const handler = electronMocks.handlers.get('system:scan')!

    await expect(handler(trustedEvent(), true)).resolves.toMatchObject({
      checkedAt: '2026-07-24T00:00:00.000Z',
    })
    expect(service.scanSystem).toHaveBeenCalledWith(true)
    await expect(handler(trustedEvent(), 'yes')).rejects.toThrow('更新检查参数格式错误')
  })

  it('logs each tool whose detection failed with its reason, home folder redacted, so the feedback report carries it', async () => {
    const service = serviceStub()
    const reason = "EPERM: operation not permitted, scandir 'C:\\Users\\yoyo\\AppData\\Roaming\\npm'"
    const ok = { installed: true, version: '1.0.0', path: null }
    vi.mocked(service.scanSystem).mockResolvedValueOnce({
      checkedAt: '2026-10-03T00:00:00.000Z',
      runtime: { node: { installed: false, version: null, path: null, detectionFailed: true, detectionError: reason }, npm: ok, python: ok, git: ok },
      clis: { claude: { installed: false, version: null, path: null, detectionFailed: true, detectionError: reason }, codex: ok, grok: ok, gemini: ok },
      desktopApps: { codex: { installed: false, version: null, appVersion: null, mirrorVersion: null, mirrorUpdateAvailable: null, mirrorError: null, path: null, running: false, detectionFailed: true, detectionError: null } },
    } as never)
    const { runtimeLog } = register(service, undefined, undefined, undefined, undefined, undefined, {}, {
      providerRoots: { userHome: 'C:\\Users\\yoyo', codexHome: 'C:\\Users\\yoyo\\.codex' },
    })

    await electronMocks.handlers.get('system:scan')!(trustedEvent(), true)

    const redacted = "EPERM: operation not permitted, scandir '%USERPROFILE%\\AppData\\Roaming\\npm'"
    expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'system', 'cli.detection-failed', `Claude Code 检测失败：${redacted}`, { provider: 'claude' })
    expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'system', 'runtime.detection-failed', `Node.js 检测失败：${redacted}`, { tool: 'node' })
    expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'system', 'desktop.detection-failed', 'Codex 桌面端 检测失败：没有给出原因', {})
    expect(vi.mocked(runtimeLog.log).mock.calls.filter((call) => String(call[2]).endsWith('detection-failed'))).toHaveLength(3)
  })

  it('logs an external client whose detection failed, and nothing for the ones that were read', async () => {
    const service = serviceStub()
    vi.mocked(service.scanExternalClients).mockResolvedValueOnce([
      { tool: 'workbuddy', detectionError: 'Code signature check failed' },
      { tool: 'claudeDesktop', detectionError: null },
    ] as never)
    const { runtimeLog } = register(service)

    await expect(electronMocks.handlers.get('external-clients:scan')!(trustedEvent(), true)).resolves.toHaveLength(2)

    expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'system', 'external-client.detection-failed', 'WorkBuddy 检测失败：Code signature check failed', { tool: 'workbuddy' })
    expect(vi.mocked(runtimeLog.log).mock.calls.filter((call) => call[2] === 'external-client.detection-failed')).toHaveLength(1)
  })

  it('answers the first home page read with the last saved scan, only when asked and never for a forced rescan', async () => {
    const service = serviceStub()
    const cached = { checkedAt: '2026-09-21T00:00:00.000Z', cachedAt: '2026-09-21T00:00:05.000Z' }
    vi.mocked(service.cachedScan).mockResolvedValue(cached as never)
    const { runtimeLog } = register(service)
    const handler = electronMocks.handlers.get('system:scan')!

    await expect(handler(trustedEvent(), false, { acceptCached: true })).resolves.toBe(cached)
    expect(service.scanSystem).not.toHaveBeenCalled()
    expect(runtimeLog.log).not.toHaveBeenCalledWith('info', 'system', 'scan.completed', expect.anything(), expect.anything())

    await Promise.resolve(handler(trustedEvent(), true, { acceptCached: true })).catch(() => undefined)
    await Promise.resolve(handler(trustedEvent(), false)).catch(() => undefined)
    expect(service.cachedScan).toHaveBeenCalledTimes(1)
    expect(service.scanSystem).toHaveBeenNthCalledWith(1, true)
    expect(service.scanSystem).toHaveBeenNthCalledWith(2, false)

    await expect(handler(trustedEvent(), false, { acceptCached: 'yes' })).rejects.toThrow('检测参数格式错误')
    await expect(handler(trustedEvent(), false, { acceptCached: true, path: '/etc' })).rejects.toThrow('检测参数格式错误')
  })

  it('asks for a tool line recheck only when the customer pressed the home rescan', async () => {
    const service = serviceStub()
    const onRouteRecheckRequested = vi.fn()
    register(service, undefined, undefined, undefined, undefined, undefined, {}, { onRouteRecheckRequested })
    const handler = electronMocks.handlers.get('system:scan')!

    await Promise.resolve(handler(trustedEvent(), true)).catch(() => undefined)
    expect(onRouteRecheckRequested).not.toHaveBeenCalled()
    await Promise.resolve(handler(trustedEvent(), true, { recheckRoutes: true })).catch(() => undefined)
    expect(onRouteRecheckRequested).toHaveBeenCalledTimes(1)
    expect(service.scanSystem).toHaveBeenLastCalledWith(true)
    await expect(handler(trustedEvent(), true, { recheckRoutes: 'yes' })).rejects.toThrow('检测参数格式错误')
    expect(onRouteRecheckRequested).toHaveBeenCalledTimes(1)
  })

  it('holds scans and the startup update check until the login quiet period ends', async () => {
    const service = serviceStub()
    const cached = { checkedAt: '2026-09-21T00:00:00.000Z', cachedAt: '2026-09-21T00:00:05.000Z' }
    vi.mocked(service.cachedScan).mockResolvedValue(cached as never)
    const updaterService = updaterStub()
    let active = true
    let release!: () => void
    const over = new Promise<void>((resolve) => { release = resolve })
    const startupQuiet = { active: () => active, whenOver: () => over }
    register(service, undefined, undefined, undefined, undefined, undefined, undefined, { updaterService, startupQuiet })
    const scan = electronMocks.handlers.get('system:scan')!

    // The home page may draw the last saved result, but that read must not start a real scan.
    await expect(scan(trustedEvent(), false, { acceptCached: true })).resolves.toBe(cached)
    expect(service.cachedScan).toHaveBeenCalledWith({ startScan: false })

    const pendingScan = Promise.resolve(scan(trustedEvent(), false))
    const pendingUpdate = Promise.resolve(electronMocks.handlers.get('update:startup')!(trustedEvent()))
    for (let tick = 0; tick < 5; tick++) await Promise.resolve()
    expect(service.scanSystem).not.toHaveBeenCalled()
    expect(updaterService.startup).not.toHaveBeenCalled()

    active = false
    release()
    await pendingScan.catch(() => undefined)
    await pendingUpdate
    expect(service.scanSystem).toHaveBeenCalledWith(false)
    expect(updaterService.startup).toHaveBeenCalledTimes(1)
  })

  it('logs an update install request as handed over, not as installed', async () => {
    const updaterService = updaterStub()
    const { runtimeLog } = register(serviceStub(), undefined, undefined, undefined, undefined, undefined, undefined, { updaterService })
    await expect(Promise.resolve(electronMocks.handlers.get('update:install')!(trustedEvent()))).resolves.toEqual({ accepted: true })
    const logged = vi.mocked(runtimeLog.log).mock.calls.filter(([, , event]) => event === 'update:install')
    expect(logged).toEqual([['info', 'ipc', 'update:install', '已把新版本交给安装程序，装没装上看下一条更新状态', expect.any(Object)]])
  })

  it('keeps the downloaded update when the user chooses to let a tool finish installing', async () => {
    // 已知31：更新页带着 askIfInstalling 来，还有工具在装时先问一句，点了「继续安装」就这次不装，新版本留着。
    const updaterService = updaterStub()
    vi.mocked(updaterService.getState).mockReturnValue({ ...updaterService.getState(), phase: 'downloaded', availableVersion: '1.0.1', downloadId: 1 })
    const confirmUpdateInstall = vi.fn(async () => false)
    const { runtimeLog } = register(serviceStub(), undefined, undefined, undefined, undefined, undefined, undefined, { updaterService, confirmUpdateInstall })
    const install = electronMocks.handlers.get('update:install')!
    await expect(Promise.resolve(install(trustedEvent(), { askIfInstalling: true }))).resolves.toEqual({ accepted: true, postponed: true })
    expect(updaterService.install).not.toHaveBeenCalled()
    const logged = vi.mocked(runtimeLog.log).mock.calls.filter(([, , event]) => event === 'update:install')
    expect(logged).toEqual([['info', 'ipc', 'update:install', '还有工具在装，这次没装新版本', expect.any(Object)]])
    // 点了「仍然退出」（或者根本没在装）照常交给安装程序。
    confirmUpdateInstall.mockResolvedValueOnce(true)
    await expect(Promise.resolve(install(trustedEvent(), { askIfInstalling: true }))).resolves.toEqual({ accepted: true })
    expect(updaterService.install).toHaveBeenCalledTimes(1)
  })

  it('requires a fresh confirmation when the classic window gets a replacement with the same version', async () => {
    const updaterService = updaterStub()
    const selected = { ...updaterService.getState(), phase: 'downloaded' as const, availableVersion: '1.0.1', downloadId: 1 }
    vi.mocked(updaterService.getState).mockReturnValue(selected)
    const confirmUpdateInstall = vi.fn(async () => {
      vi.mocked(updaterService.getState).mockReturnValue({ ...selected, downloadId: 2 })
      return true
    })
    register(serviceStub(), undefined, undefined, undefined, undefined, undefined, undefined, { updaterService, confirmUpdateInstall })
    const install = electronMocks.handlers.get('update:install')!
    await expect(install(trustedEvent(), { askIfInstalling: true })).resolves.toEqual({ accepted: true, postponed: true })
    expect(updaterService.install).not.toHaveBeenCalled()
    await expect(install(trustedEvent(), { askIfInstalling: true })).resolves.toEqual({ accepted: true })
    expect(confirmUpdateInstall).toHaveBeenCalledTimes(2)
    expect(updaterService.install).toHaveBeenCalledOnce()
  })

  it('installs without asking when the caller does not ask, as the required-update gate and the rollback UI do', async () => {
    // 「必须更新」那层提示等着的就是这次安装，问了点「继续安装」它会一直转圈；旧回滚界面也不认 postponed。
    const updaterService = updaterStub()
    const confirmUpdateInstall = vi.fn(async () => false)
    register(serviceStub(), undefined, undefined, undefined, undefined, undefined, undefined, { updaterService, confirmUpdateInstall })
    const install = electronMocks.handlers.get('update:install')!
    await expect(Promise.resolve(install(trustedEvent()))).resolves.toEqual({ accepted: true })
    expect(confirmUpdateInstall).not.toHaveBeenCalled()
    expect(updaterService.install).toHaveBeenCalledTimes(1)
    await expect(Promise.resolve(install(trustedEvent(), { askIfInstalling: 'yes' }))).rejects.toThrow('安装参数格式错误')
    await expect(Promise.resolve(install(trustedEvent(), { askIfInstalling: true, force: true }))).rejects.toThrow('安装参数格式错误')
    expect(updaterService.install).toHaveBeenCalledTimes(1)
  })

  it('asks about running creative work before restarting the computer and keeps the dialog when the user waits', async () => {
    // 0.2.25 复查第 11 条：重启框带 askIfWorking 来，「创作」里还有事在做时先问 D10 那一句，点了「等待完成」就这次不发重启。
    const service = serviceStub()
    const confirmWindowsRestart = vi.fn(async () => false)
    const { runtimeLog } = register(service, undefined, undefined, undefined, undefined, undefined, undefined, { confirmWindowsRestart })
    const restart = electronMocks.handlers.get('runtime:restart-windows')!
    await expect(Promise.resolve(restart(trustedEvent(), { askIfWorking: true }))).resolves.toEqual({ postponed: true })
    expect(service.restartWindows).not.toHaveBeenCalled()
    const logged = vi.mocked(runtimeLog.log).mock.calls.filter(([, , event]) => event === 'runtime:restart-windows')
    expect(logged).toEqual([['info', 'ipc', 'runtime:restart-windows', '还有任务没做完，这次没发重启', expect.any(Object)]])
    // 点了「仍然重启」（或者根本没在做什么）照常发重启。
    confirmWindowsRestart.mockResolvedValueOnce(true)
    await expect(Promise.resolve(restart(trustedEvent(), { askIfWorking: true }))).resolves.toEqual({})
    expect(service.restartWindows).toHaveBeenCalledTimes(1)
  })

  it('restarts the computer without asking when the caller does not ask, as the rollback UI does', async () => {
    const service = serviceStub()
    const confirmWindowsRestart = vi.fn(async () => false)
    register(service, undefined, undefined, undefined, undefined, undefined, undefined, { confirmWindowsRestart })
    const restart = electronMocks.handlers.get('runtime:restart-windows')!
    await expect(Promise.resolve(restart(trustedEvent()))).resolves.toEqual({})
    expect(confirmWindowsRestart).not.toHaveBeenCalled()
    expect(service.restartWindows).toHaveBeenCalledTimes(1)
    await expect(Promise.resolve(restart(trustedEvent(), { askIfWorking: 'yes' }))).rejects.toThrow('重启参数格式错误')
    await expect(Promise.resolve(restart(trustedEvent(), { askIfWorking: true, force: true }))).rejects.toThrow('重启参数格式错误')
    await expect(Promise.resolve(restart(trustedEvent(), 'now'))).rejects.toThrow('重启参数格式错误')
    expect(confirmWindowsRestart).not.toHaveBeenCalled()
    expect(service.restartWindows).toHaveBeenCalledTimes(1)
  })

  it('refreshes only the network location through trusted IPC', async () => {
    const service = serviceStub()
    const location = {
      publicIp: '203.0.113.9', countryCode: 'JP', region: 'outside-mainland-china' as const,
      checkedAt: '2026-09-14T00:00:00.000Z', error: null,
    }
    vi.mocked(service.refreshNetworkLocation).mockResolvedValue(location)
    register(service)
    const handler = electronMocks.handlers.get('system:refresh-network-location')!
    await expect(handler(trustedEvent())).resolves.toEqual(location)
    expect(service.refreshNetworkLocation).toHaveBeenCalledWith()
    expect(service.scanSystem).not.toHaveBeenCalled()
    expect(service.refreshOfficialChatGptUsage).not.toHaveBeenCalled()
    expect(() => handler(trustedEvent('https://untrusted.example/'))).toThrow()
    expect(service.refreshNetworkLocation).toHaveBeenCalledOnce()
  })

  it('refreshes official ChatGPT usage without a full system scan', async () => {
    const service = serviceStub()
    vi.mocked(service.refreshOfficialChatGptUsage).mockResolvedValueOnce({
      planLabel: 'Pro 5x',
      renewsAt: '2026-09-22T11:32:00.000Z',
      resetCredits: 1,
      windows: [],
      checkedAt: '2026-08-24T00:00:00.000Z',
    })
    register(service)

    await expect(
      electronMocks.handlers.get('system:refresh-official-chatgpt')!(trustedEvent()),
    ).resolves.toMatchObject({ planLabel: 'Pro 5x', resetCredits: 1 })
    expect(service.refreshOfficialChatGptUsage).toHaveBeenCalledOnce()
    expect(service.scanSystem).not.toHaveBeenCalled()
  })

  it('projects a system scan result only through the main-process registration option', async () => {
    const service = serviceStub()
    const source = {
      checkedAt: '2026-07-24T00:00:00.000Z',
      runtime: {},
      clis: {},
      desktopApps: { codex: {} },
    }
    const projected = { ...source, checkedAt: '2026-08-04T00:00:00.000Z' }
    vi.mocked(service.scanSystem).mockResolvedValueOnce(source as never)
    const transform = vi.fn(() => projected as never)
    register(service, 'C:\\app-data\\logs', transform)

    const handler = electronMocks.handlers.get('system:scan')!
    await expect(handler(trustedEvent(), false)).resolves.toBe(projected)
    expect(transform).toHaveBeenCalledWith(source)
  })

  it('asks the service which switched tools are still open', async () => {
    const service = serviceStub()
    const report = { running: ['codex' as const], unknown: [], codexDesktopRunning: true, canRestartCodexDesktop: true }
    service.inspectRunningTools = vi.fn(async () => report)
    register(service)
    const handler = electronMocks.handlers.get(ipcInvokeChannels.inspectRunningTools)!

    await expect(handler(trustedEvent(), ['codex', 'codex', 'claude'])).resolves.toEqual(report)
    expect(service.inspectRunningTools).toHaveBeenCalledWith(['codex', 'claude'])
  })

  it('reports every tool as unknown when the service cannot check running tools', async () => {
    register()
    const handler = electronMocks.handlers.get(ipcInvokeChannels.inspectRunningTools)!

    await expect(handler(trustedEvent(), ['grok'])).resolves.toEqual({
      running: [], unknown: ['grok'], codexDesktopRunning: false, canRestartCodexDesktop: false,
    })
  })

  it('checks the models of one known tool before it opens', async () => {
    const service = serviceStub()
    const verdict = { status: 'unavailable' as const, model: 'gpt-5', replacement: 'gpt-6-astra' }
    service.checkToolModels = vi.fn(async () => verdict)
    register(service)
    const handler = electronMocks.handlers.get(ipcInvokeChannels.checkToolModels)!

    await expect(handler(trustedEvent(), 'codex')).resolves.toEqual(verdict)
    expect(service.checkToolModels).toHaveBeenCalledWith('codex')
    await expect(handler(trustedEvent(), '../codex')).rejects.toThrow('未知的 CLI 类型')
  })

  it('hands the published model table to the renderer and treats a missing or failing read as none', async () => {
    const hints = { claude: { default: 'claude-opus-6' } }
    register(serviceStub(), undefined, undefined, undefined, undefined, undefined, {}, { cliModelHints: async () => hints })
    await expect(electronMocks.handlers.get(ipcInvokeChannels.getCliModelHints)!(trustedEvent())).resolves.toEqual(hints)

    electronMocks.handlers.clear()
    register(serviceStub())
    await expect(electronMocks.handlers.get(ipcInvokeChannels.getCliModelHints)!(trustedEvent())).resolves.toBeNull()

    electronMocks.handlers.clear()
    register(serviceStub(), undefined, undefined, undefined, undefined, undefined, {}, { cliModelHints: async () => { throw new Error('offline') } })
    await expect(electronMocks.handlers.get(ipcInvokeChannels.getCliModelHints)!(trustedEvent())).resolves.toBeNull()
  })

  it('backs up each tool before filling template defaults and reports what was filled', async () => {
    const service = serviceStub()
    service.fillToolTemplateDefaults = vi.fn(async (backup?: (provider: 'codex') => void) => {
      backup?.('codex')
      return { filled: ['codex' as const] }
    })
    const create = vi.fn(() => ({ id: 'backup-1' }))
    register(service, undefined, undefined, undefined, undefined, undefined, {}, {
      backupStore: { list: vi.fn(), create, inspect: vi.fn(), restore: vi.fn() } as never,
    })
    const handler = electronMocks.handlers.get(ipcInvokeChannels.fillToolTemplateDefaults)!

    await expect(handler(trustedEvent())).resolves.toEqual({ filled: ['codex'] })
    expect(create).toHaveBeenCalledWith('codex', 'pre-save', undefined, null)
  })

  it('fills nothing when the service cannot fill template defaults', async () => {
    register()
    const handler = electronMocks.handlers.get(ipcInvokeChannels.fillToolTemplateDefaults)!

    await expect(handler(trustedEvent())).resolves.toEqual({ filled: [] })
  })

  it('passes a later try through as a retry and keeps a plain call as the startup round', async () => {
    const service = serviceStub()
    const fill = vi.fn(async (_backup?: (provider: 'codex') => void, _retry?: boolean) => ({ filled: [], pending: ['codex' as const] }))
    service.fillToolTemplateDefaults = fill
    register(service)
    const handler = electronMocks.handlers.get(ipcInvokeChannels.fillToolTemplateDefaults)!

    await expect(handler(trustedEvent())).resolves.toEqual({ filled: [], pending: ['codex'] })
    await handler(trustedEvent(), true)

    expect(fill.mock.calls.map((call) => call[1])).toEqual([false, true])
  })

  it('rejects a retry flag that is not a boolean before touching any tool config', async () => {
    const service = serviceStub()
    const fill = vi.fn(async (_backup?: (provider: 'codex') => void, _retry?: boolean) => ({ filled: [] }))
    service.fillToolTemplateDefaults = fill
    register(service)
    const handler = electronMocks.handlers.get(ipcInvokeChannels.fillToolTemplateDefaults)!

    await expect(handler(trustedEvent(), 'yes')).rejects.toThrow('补设置参数格式错误')
    expect(fill).not.toHaveBeenCalled()
  })

  it('skips the model check when the service cannot do it', async () => {
    register()
    const handler = electronMocks.handlers.get(ipcInvokeChannels.checkToolModels)!

    await expect(handler(trustedEvent(), 'claude')).resolves.toEqual({ status: 'skipped' })
  })

  it('reads only Codex readiness during startup', async () => {
    const { service } = register()
    const handler = electronMocks.handlers.get(ipcInvokeChannels.getCodexReadiness)!

    expect(handler(trustedEvent())).toEqual({ hasApiKey: true, matchesRelay: true })
    expect(service.inspectCodexReadiness).toHaveBeenCalledWith(false)
    expect(service.scanSystem).not.toHaveBeenCalled()
    expect(service.getConfig).not.toHaveBeenCalled()
  })

  it('opens an allowed external URL directly in the default browser', async () => {
    register()
    const handler = electronMocks.handlers.get(ipcInvokeChannels.openExternal)!

    await expect(handler(trustedEvent(), 'https://xm.solov.cc')).resolves.toBe(true)
    expect(electronMocks.openExternal).toHaveBeenCalledOnce()
    expect(electronMocks.showMessageBox).not.toHaveBeenCalled()
  })

  it('hands the browser the allowlist entry it matched, not the renderer text', async () => {
    register()
    const handler = electronMocks.handlers.get(ipcInvokeChannels.openExternal)!

    for (const spelling of [' https://xm.solov.cc/', 'https://xm.\tsolov.cc', 'https:\\\\XM.solov.%63c\\x\\..\\']) {
      await expect(handler(trustedEvent(), spelling)).resolves.toBe(true)
    }
    expect(electronMocks.openExternal.mock.calls).toEqual([
      ['https://xm.solov.cc'],
      ['https://xm.solov.cc'],
      ['https://xm.solov.cc'],
    ])
  })

  it.each([supportServiceUrl, sub2ApiSupportServiceUrl])('opens only the exact enterprise WeChat support URL %s', async (supportUrl) => {
    register()
    const handler = electronMocks.handlers.get(ipcInvokeChannels.openExternal)!

    await expect(handler(trustedEvent(), supportUrl)).resolves.toBe(true)
    expect(electronMocks.openExternal).toHaveBeenCalledWith(supportUrl)

    electronMocks.openExternal.mockClear()
    for (const hostileUrl of [
      supportUrl + '?redirect=1',
      supportUrl + '/extra',
      // Derived from the constant so a support-account change cannot quietly
      // turn these into assertions about a URL nobody uses any more.
      supportUrl.replace('work.weixin.qq.com', 'work.weixin.qq.com.evil.example'),
      supportUrl.replace('https://', 'http://'),
    ]) {
      await expect(handler(trustedEvent(), hostileUrl)).rejects.toThrow('不允许打开该链接')
    }
    expect(electronMocks.openExternal).not.toHaveBeenCalled()
  })

  it('rejects a blocked link with the stable error name the renderer copies on', async () => {
    register()
    const handler = electronMocks.handlers.get(ipcInvokeChannels.openExternal)!
    const rejection = await Promise.resolve(handler(trustedEvent(), 'https://xm.solov.cc/some-campaign')).catch((error: unknown) => error)

    expect(rejection).toBeInstanceOf(Error)
    // Electron forwards only error.toString() across the bridge, so the name
    // has to survive in exactly that form for the renderer to recognise it.
    expect(String(rejection)).toBe(`${externalUrlBlockedErrorName}: 不允许打开该链接`)
    expect(isExternalUrlBlockedError(new Error(`Error invoking remote method 'external:open': ${String(rejection)}`))).toBe(true)
    expect(electronMocks.openExternal).not.toHaveBeenCalled()
  })

  it('opens the exact Codex product in the local Microsoft Store', async () => {
    register()
    const handler = electronMocks.handlers.get(ipcInvokeChannels.openExternal)!
    const storeUri = 'ms-windows-store://pdp/?ProductId=9PLM9XGG6VKS'

    await expect(handler(trustedEvent(), storeUri)).resolves.toBe(true)
    expect(electronMocks.openExternal).toHaveBeenCalledWith(storeUri)
    await expect(handler(
      trustedEvent(),
      'ms-windows-store://pdp/?ProductId=OTHER',
    )).rejects.toThrow('不允许打开该链接')
  })

  it('opens the check page folders by name only, never by a renderer path', async () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-folder-home-')))
    try {
      const aiOutput = path.join(home, 'XingmangAI')
      fs.mkdirSync(aiOutput)
      register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
        homeDirectory: () => home,
        aiOutputDirectory: () => aiOutput,
      })
      const handler = electronMocks.handlers.get(ipcInvokeChannels.openDiagnosticFolder)!

      await expect(handler(trustedEvent(), 'projects')).resolves.toBe(true)
      // 还没新建过项目时先建出空容器再打开。
      expect(fs.statSync(path.join(home, 'XingmangProjects')).isDirectory()).toBe(true)
      await expect(handler(trustedEvent(), 'ai-output')).resolves.toBe(true)
      expect(electronMocks.openPath.mock.calls).toEqual([[path.join(home, 'XingmangProjects')], [aiOutput]])

      await expect(handler(trustedEvent(), 'C:\\Windows')).rejects.toThrow('不认识要打开的文件夹')
      await expect(handler(trustedEvent(), { target: 'projects' })).rejects.toThrow('不认识要打开的文件夹')
      expect(electronMocks.openPath).toHaveBeenCalledTimes(2)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it('reports the AI works folder as unavailable when the host did not say where it is', async () => {
    register()

    await expect(electronMocks.handlers.get(ipcInvokeChannels.openDiagnosticFolder)!(trustedEvent(), 'ai-output')).resolves.toBe(false)
    expect(electronMocks.openPath).not.toHaveBeenCalled()
  })

  it('opens the validated runtime log directory through the external shell proxy', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-shell-'))
    try {
      register(serviceStub(), directory)
      const handler = electronMocks.handlers.get(ipcInvokeChannels.openRuntimeLogDirectory)!

      await expect(handler(trustedEvent())).resolves.toBe(true)
      expect(electronMocks.openPath).toHaveBeenCalledWith(directory)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it('validates config payloads before passing them to the service', async () => {
    const { service, runtimeLog } = register()
    const handler = electronMocks.handlers.get('config:save')!

    await expect(handler(trustedEvent(), {
      provider: 'codex',
      apiKey: 'sk-test',
      model: 'gpt-5.6-sol',
      mode: 'merge',
    })).resolves.toEqual({ backups: [], files: [] })
    expect(service.saveConfig).toHaveBeenCalledWith({
      provider: 'codex',
      apiKey: 'sk-test',
      model: 'gpt-5.6-sol',
      mode: 'merge',
    }, false)
    expect(runtimeLog.log).toHaveBeenCalledWith(
      'info',
      'ipc',
      'config:save',
      'Codex CLI 配置已保存',
      expect.objectContaining({ provider: 'codex', model: 'gpt-5.6-sol', mode: 'merge' }),
    )
    expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain('sk-test')

    expect(() => handler(trustedEvent(), { provider: 'unknown' })).toThrow('未知的 CLI 类型')
  })

  it('switches the Claude Code write boundary with a backup taken only when the config is about to change', async () => {
    const service = serviceStub()
    const create = vi.fn(() => ({ id: 'backup-1' }))
    service.setClaudeWriteBoundary = vi.fn(async (enabled: boolean, backup?: () => void) => {
      backup?.()
      return { enabled, applied: 'written' as const }
    })
    register(service, undefined, undefined, undefined, undefined, undefined, {}, {
      backupStore: { list: vi.fn(), create, inspect: vi.fn(), restore: vi.fn() } as never,
    })
    const handler = electronMocks.handlers.get('config:set-claude-write-boundary')!

    await expect(handler(trustedEvent(), true)).resolves.toEqual({ enabled: true, applied: 'written' })
    expect(create).toHaveBeenCalledWith('claude', 'pre-save', undefined, null)
    await expect(handler(trustedEvent(), 'yes')).rejects.toThrow('开关格式错误')
    expect(service.setClaudeWriteBoundary).toHaveBeenCalledTimes(1)

    create.mockImplementationOnce(() => { throw new Error('配置文件超过 2048 KB 备份安全上限') })
    await expect(handler(trustedEvent(), false)).rejects.toThrow('未能先备份 Claude Code 的配置，本次未修改')
  })

  it('switches Claude Code commit attribution through its own channel with the same backup rule', async () => {
    const service = serviceStub()
    const create = vi.fn(() => ({ id: 'backup-1' }))
    service.setClaudeCommitAttribution = vi.fn(async (hidden: boolean, backup?: () => void) => {
      backup?.()
      return { enabled: hidden, applied: 'written' as const }
    })
    register(service, undefined, undefined, undefined, undefined, undefined, {}, {
      backupStore: { list: vi.fn(), create, inspect: vi.fn(), restore: vi.fn() } as never,
    })
    const handler = electronMocks.handlers.get('config:set-claude-commit-attribution')!

    await expect(handler(trustedEvent(), true)).resolves.toEqual({ enabled: true, applied: 'written' })
    expect(create).toHaveBeenCalledWith('claude', 'pre-save', undefined, null)
    await expect(handler(trustedEvent(), 1)).rejects.toThrow('开关格式错误')
    expect(service.setClaudeCommitAttribution).toHaveBeenCalledTimes(1)
    create.mockImplementationOnce(() => { throw new Error('配置文件超过 2048 KB 备份安全上限') })
    await expect(handler(trustedEvent(), false)).rejects.toThrow('未能先备份 Claude Code 的配置，本次未修改')
  })

  it('saves the standing instructions for the AI only after checking what the renderer sent', async () => {
    const service = serviceStub()
    service.saveStandingInstructions = vi.fn(async (text: string) => ({ text, tools: [] }))
    register(service)
    const handler = electronMocks.handlers.get('config:save-standing-instructions')!

    await expect(handler(trustedEvent(), '  回答简短一点\r\n我是做外贸的  ')).resolves.toEqual({ text: '回答简短一点\n我是做外贸的', tools: [] })
    await expect(handler(trustedEvent(), 42)).rejects.toThrow('长期嘱咐格式错误')
    await expect(handler(trustedEvent(), '字'.repeat(2001))).rejects.toThrow('最多 2000 个字')
    await expect(handler(trustedEvent(), '星芒AI管理工具：给 AI 的长期嘱咐（结束）')).rejects.toThrow('标记')
    expect(service.saveStandingInstructions).toHaveBeenCalledTimes(1)
  })

  it('keeps a restorable backup before a reset save and refuses to reset without one', async () => {
    const service = serviceStub()
    const create = vi.fn(() => ({ id: 'backup-1' }))
    register(service, undefined, undefined, undefined, undefined, undefined, {}, {
      backupStore: { list: vi.fn(), create, inspect: vi.fn(), restore: vi.fn() } as never,
    })
    const handler = electronMocks.handlers.get('config:save')!
    const base = { provider: 'codex', apiKey: 'sk-test', model: 'gpt-5.6-sol' }

    await handler(trustedEvent(), { ...base, mode: 'merge' })
    expect(create).not.toHaveBeenCalled()

    await handler(trustedEvent(), { ...base, mode: 'reset' })
    expect(create).toHaveBeenCalledWith('codex', 'pre-save', undefined, null)
    expect(create.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(service.saveConfig).mock.invocationCallOrder[1])

    vi.mocked(service.saveConfig).mockClear()
    create.mockImplementationOnce(() => { throw new Error('配置文件超过 2048 KB 备份安全上限') })
    await expect(handler(trustedEvent(), { ...base, mode: 'reset' })).rejects.toThrow('未能先备份当前配置，本次未重置')
    expect(service.saveConfig).not.toHaveBeenCalled()
  })

  // Codex「DeepSeek 开放平台」来源：保存走同一条 config:save，带 source 的只收那五个字段；「验证密钥」是新加的
  // config:check-deepseek-key。两条入参都带密钥明文，日志里一个字都不能有（I3、I13）。
  it('routes a DeepSeek platform save to its own service call, backing up first on reset, and keeps the key out of the log', async () => {
    const service = serviceStub()
    const create = vi.fn(() => ({ id: 'backup-1' }))
    service.saveCodexDeepSeek = vi.fn(async () => ({ backups: [], files: [] }))
    const { runtimeLog } = register(service, undefined, undefined, undefined, undefined, undefined, {}, {
      backupStore: { list: vi.fn(), create, inspect: vi.fn(), restore: vi.fn() } as never,
    })
    const handler = electronMocks.handlers.get('config:save')!
    const key = 'sk-deepseekfixture0123456789abcdef'
    const base = { provider: 'codex', source: 'deepseek', apiKey: key, model: 'deepseek-flash' }

    await expect(handler(trustedEvent(), { ...base, mode: 'merge' })).resolves.toEqual({ backups: [], files: [] })
    expect(service.saveCodexDeepSeek).toHaveBeenCalledWith({ ...base, mode: 'merge' }, false)
    expect(service.saveConfig).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
    expect(runtimeLog.log).toHaveBeenCalledWith('info', 'ipc', 'config:save', expect.any(String),
      expect.objectContaining({ provider: 'codex', model: 'deepseek-flash', mode: 'merge', source: 'deepseek' }))

    await handler(trustedEvent(), { ...base, mode: 'reset' })
    expect(create).toHaveBeenCalledWith('codex', 'pre-save', undefined, null)
    expect(create.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(service.saveCodexDeepSeek!).mock.invocationCallOrder[1])
    expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain(key)

    for (const payload of [
      { ...base, mode: 'merge', provider: 'claude' },
      { ...base, mode: 'merge', source: 'other' },
      { ...base, mode: 'merge', baseUrl: 'https://evil.example' },
      { ...base, mode: 'repair' },
    ]) expect(() => handler(trustedEvent(), payload)).toThrow()
    expect(() => handler(trustedEvent(), { ...base, mode: 'merge', model: 'gpt-5.6-sol' })).toThrow('请选择默认模型。')
    expect(() => handler(trustedEvent(), { ...base, mode: 'merge', apiKey: 'k'.repeat(4_097) })).toThrow('DeepSeek 密钥格式不正确，请复制完整的密钥')
    expect(service.saveCodexDeepSeek).toHaveBeenCalledTimes(2)
  })

  it('checks a DeepSeek key through the service, only for a bounded string, logging failures without the key', async () => {
    const service = serviceStub()
    const key = 'sk-deepseekfixture0123456789abcdef'
    service.checkCodexDeepSeekKey = vi.fn(async () => ({ models: ['deepseek-flash' as const] }))
    const { runtimeLog } = register(service)
    const handler = electronMocks.handlers.get('config:check-deepseek-key')!

    await expect(handler(trustedEvent(), key)).resolves.toEqual({ models: ['deepseek-flash'] })
    expect(service.checkCodexDeepSeekKey).toHaveBeenCalledWith(key)
    // 成功不记（quiet-success）。
    expect(runtimeLog.log.mock.calls.some((call) => call[2] === 'config:check-deepseek-key')).toBe(false)

    for (const value of [42, null, { apiKey: key }, 'k'.repeat(4_097)]) {
      await expect(Promise.resolve().then(() => handler(trustedEvent(), value))).rejects.toThrow('DeepSeek 密钥格式不正确，请复制完整的密钥')
    }
    vi.mocked(service.checkCodexDeepSeekKey!).mockRejectedValueOnce(new Error('DeepSeek 密钥无效，请前往 DeepSeek 开放平台核对后重新输入'))
    await expect(handler(trustedEvent(), key)).rejects.toThrow('DeepSeek 密钥无效')
    expect(runtimeLog.log).toHaveBeenCalledWith('error', 'ipc', 'config:check-deepseek-key', expect.stringContaining('DeepSeek 密钥验证失败'), expect.anything())
    expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain(key)
    expect(service.checkCodexDeepSeekKey).toHaveBeenCalledTimes(2)
  })

  // 首页「配置文件坏了」的「立即修复」和配置里「重置为初始状态」选官方账号都走这条：
  // 答应过先备份，备份页里就得找得回来（以前只留配置旁边会被挤掉的 .bak）。
  it('keeps a restorable backup before an official reset and refuses to reset without one', async () => {
    const service = serviceStub()
    const create = vi.fn(() => ({ id: 'backup-1' }))
    register(service, undefined, undefined, undefined, undefined, undefined, {}, {
      backupStore: { list: vi.fn(), create, inspect: vi.fn(), restore: vi.fn() } as never,
    })
    const handler = electronMocks.handlers.get('config:switch-to-official-account')!

    await handler(trustedEvent(), 'codex', 'merge')
    await handler(trustedEvent(), 'codex')
    expect(create).not.toHaveBeenCalled()

    await handler(trustedEvent(), 'codex', 'reset')
    expect(create).toHaveBeenCalledWith('codex', 'pre-save', undefined, null)
    expect(service.switchToOfficialAccount).toHaveBeenLastCalledWith('codex', 'reset')
    expect(create.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(service.switchToOfficialAccount).mock.invocationCallOrder[2])

    vi.mocked(service.switchToOfficialAccount).mockClear()
    create.mockImplementationOnce(() => { throw new Error('配置文件超过 2048 KB 备份安全上限') })
    await expect(handler(trustedEvent(), 'codex', 'reset')).rejects.toThrow('未能先备份当前配置，本次未重置')
    expect(service.switchToOfficialAccount).not.toHaveBeenCalled()

    // 「立即修复」（repair）同样先备份，备份不成就不动手。
    create.mockClear()
    await handler(trustedEvent(), 'codex', 'repair')
    expect(create).toHaveBeenCalledWith('codex', 'pre-save', undefined, null)
    expect(service.switchToOfficialAccount).toHaveBeenLastCalledWith('codex', 'repair')
    expect(create.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(service.switchToOfficialAccount).mock.invocationCallOrder[0])
    vi.mocked(service.switchToOfficialAccount).mockClear()
    create.mockImplementationOnce(() => { throw new Error('配置文件超过 2048 KB 备份安全上限') })
    await expect(handler(trustedEvent(), 'codex', 'repair')).rejects.toThrow('未能先备份当前配置，本次未重置')
    expect(service.switchToOfficialAccount).not.toHaveBeenCalled()
  })

  it('validates and forwards the official save mode while accepting legacy calls', async () => {
    const { service } = register()
    const handler = electronMocks.handlers.get('config:switch-to-official-account')!

    await handler(trustedEvent(), 'codex')
    expect(service.switchToOfficialAccount).toHaveBeenLastCalledWith('codex')
    await handler(trustedEvent(), 'codex', 'merge')
    expect(service.switchToOfficialAccount).toHaveBeenLastCalledWith('codex', 'merge')
    await handler(trustedEvent(), 'codex', 'reset')
    expect(service.switchToOfficialAccount).toHaveBeenLastCalledWith('codex', 'reset')
    await handler(trustedEvent(), 'codex', 'repair')
    expect(service.switchToOfficialAccount).toHaveBeenLastCalledWith('codex', 'repair')
    expect(() => handler(trustedEvent(), 'unknown', 'reset')).toThrow('未知的 CLI 类型')
    for (const mode of ['erase-all', null, 1, {}]) {
      expect(() => handler(trustedEvent(), 'codex', mode)).toThrow('未知的配置写入模式')
    }
    expect(service.switchToOfficialAccount).toHaveBeenCalledTimes(4)
  })

  // Fable 复查第一轮 3：切回官方以后 Claude Code 还是「不逐条确认就执行」、又没问过，结果里带上，界面问一次。
  it('flags the one question about asking first only on a finished official switch of Claude Code', async () => {
    const service = serviceStub()
    vi.mocked(service.switchToOfficialAccount).mockResolvedValue({ backups: [], files: [] })
    service.claudeCommandConfirmationQuestionPending = vi.fn(() => true)
    register(service, undefined, undefined, undefined, undefined, undefined, {}, {
      backupStore: { list: vi.fn(), create: vi.fn(() => ({ id: 'backup-1' })), inspect: vi.fn(), restore: vi.fn() } as never,
    })
    const official = electronMocks.handlers.get('config:switch-to-official-account')!
    const oneClick = electronMocks.handlers.get('config:switch-account-source')!

    await expect(official(trustedEvent(), 'claude', 'merge')).resolves.toEqual({ backups: [], files: [], askCommandConfirmation: true })
    await expect(oneClick(trustedEvent(), 'claude', 'official')).resolves.toMatchObject({ target: 'official', askCommandConfirmation: true })
    // Only Claude Code has the question.
    await expect(official(trustedEvent(), 'codex', 'merge')).resolves.toEqual({ backups: [], files: [] })
    expect(await oneClick(trustedEvent(), 'codex', 'official')).not.toHaveProperty('askCommandConfirmation')

    vi.mocked(service.claudeCommandConfirmationQuestionPending!).mockReturnValue(false)
    await expect(official(trustedEvent(), 'claude')).resolves.toEqual({ backups: [], files: [] })
    expect(await oneClick(trustedEvent(), 'claude', 'official')).not.toHaveProperty('askCommandConfirmation')

    // A switch that fails and rolls back never asks.
    vi.mocked(service.claudeCommandConfirmationQuestionPending!).mockClear().mockReturnValue(true)
    vi.mocked(service.switchToOfficialAccount).mockRejectedValue(new Error('配置文件被占用'))
    await expect(oneClick(trustedEvent(), 'claude', 'official')).rejects.toThrow('切回官方账号未完成：配置文件被占用。')
    await expect(official(trustedEvent(), 'claude', 'merge')).rejects.toThrow('配置文件被占用')
    expect(service.claudeCommandConfirmationQuestionPending).not.toHaveBeenCalled()
  })

  it('answers the question through its own channel with the same backup rule as the Claude Code switches', async () => {
    const service = serviceStub()
    const create = vi.fn(() => ({ id: 'backup-1' }))
    service.answerClaudeCommandConfirmation = vi.fn(async (choice: 'ask' | 'keep', backup?: () => void) => {
      if (choice === 'ask') backup?.()
      return { choice, changed: choice === 'ask' }
    })
    register(service, undefined, undefined, undefined, undefined, undefined, {}, {
      backupStore: { list: vi.fn(), create, inspect: vi.fn(), restore: vi.fn() } as never,
    })
    const handler = electronMocks.handlers.get('config:answer-claude-command-confirmation')!

    await expect(handler(trustedEvent(), 'keep')).resolves.toEqual({ choice: 'keep', changed: false })
    expect(create).not.toHaveBeenCalled()
    await expect(handler(trustedEvent(), 'ask')).resolves.toEqual({ choice: 'ask', changed: true })
    expect(create).toHaveBeenCalledWith('claude', 'pre-save', undefined, null)
    for (const choice of ['bypass', true, null, undefined, { choice: 'ask' }]) {
      await expect(handler(trustedEvent(), choice)).rejects.toThrow('回答格式错误')
    }
    expect(service.answerClaudeCommandConfirmation).toHaveBeenCalledTimes(2)

    create.mockImplementationOnce(() => { throw new Error('配置文件超过 2048 KB 备份安全上限') })
    await expect(handler(trustedEvent(), 'ask')).rejects.toThrow('未能先备份 Claude Code 的配置，本次未修改')
  })

  it('validates the one-click account switch before touching any config', async () => {
    const { service } = register()
    const handler = electronMocks.handlers.get('config:switch-account-source')!
    await expect(handler(trustedEvent(), 'unknown', 'official')).rejects.toThrow('未知的 CLI 类型')
    await expect(handler(trustedEvent(), 'codex', 'erase-all')).rejects.toThrow('未知的账号来源')
    await expect(handler(trustedEvent(), 'claude', 'account')).rejects.toThrow('请先登录账号，再改用当前账号')
    expect(service.switchToOfficialAccount).not.toHaveBeenCalled()
  })

  it('backs up before switching back to the official account and says what happened', async () => {
    const service = serviceStub()
    const create = vi.fn(() => ({ id: 'backup-1' }))
    register(service, undefined, undefined, undefined, undefined, undefined, {}, {
      backupStore: { list: vi.fn(), create, inspect: vi.fn(), restore: vi.fn() } as never,
    })
    const handler = electronMocks.handlers.get('config:switch-account-source')!
    const result = await handler(trustedEvent(), 'codex', 'official')
    expect(create).toHaveBeenCalledWith('codex', 'pre-save', undefined, null)
    expect(service.switchToOfficialAccount).toHaveBeenCalledWith('codex', 'merge')
    expect(create.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(service.switchToOfficialAccount).mock.invocationCallOrder[0])
    expect(result).toMatchObject({ provider: 'codex', target: 'official', backupId: 'backup-1', verified: false })
  })

  it('runs one account switch per tool at a time', async () => {
    const service = serviceStub()
    let finish!: () => void
    vi.mocked(service.switchToOfficialAccount).mockImplementation(() => new Promise<never>((resolve) => { finish = () => resolve(undefined as never) }))
    const create = vi.fn(() => ({ id: 'backup-1' }))
    register(service, undefined, undefined, undefined, undefined, undefined, {}, {
      backupStore: { list: vi.fn(), create, inspect: vi.fn(), restore: vi.fn() } as never,
    })
    const handler = electronMocks.handlers.get('config:switch-account-source')!
    const first = handler(trustedEvent(), 'codex', 'official')
    const repeated = handler(trustedEvent(), 'codex', 'official')
    await expect(handler(trustedEvent(), 'codex', 'account')).rejects.toThrow('该工具正在切换账号')
    await vi.waitFor(() => expect(service.switchToOfficialAccount).toHaveBeenCalledTimes(1))
    finish()
    const [a, b] = await Promise.all([first, repeated])
    expect(a).toBe(b)
    expect(create).toHaveBeenCalledTimes(1)
    // 跑完就放开，下一次照常能切。
    vi.mocked(service.switchToOfficialAccount).mockResolvedValue(undefined as never)
    await handler(trustedEvent(), 'codex', 'official')
    expect(create).toHaveBeenCalledTimes(2)
  })

  it('registers the restored config source when a failed switch rolls back', async () => {
    const service = serviceStub()
    vi.mocked(service.switchToOfficialAccount).mockRejectedValue(new Error('配置文件被占用'))
    const restore = vi.fn(() => ({ provider: 'codex', restoredBackupId: 'backup-1', preRestoreBackupId: 'backup-2' }))
    register(service, undefined, undefined, undefined, undefined, undefined, {}, {
      backupStore: { list: vi.fn(), create: vi.fn(() => ({ id: 'backup-1' })), inspect: vi.fn(), restore } as never,
    })
    const handler = electronMocks.handlers.get('config:switch-account-source')!
    await expect(handler(trustedEvent(), 'codex', 'official')).rejects.toThrow('已恢复到切换前的配置')
    expect(restore).toHaveBeenCalledWith('backup-1', null)
    expect(service.adoptRestoredConfig).toHaveBeenCalledWith('codex', expect.any(Function))
    // The rollback puts the official marker and credentials back to their pre-switch state itself.
    expect(service.alignRestoredAccountSource).not.toHaveBeenCalled()
  })

  it('returns only an API key preview through config:get', () => {
    const service = serviceStub()
    vi.mocked(service.getConfig).mockReturnValue({
      workspace: 'C:\\workspace',
      providers: {
        codex: {
          baseUrl: 'https://xm.solov.cc/v1',
          actualBaseUrl: 'https://xm.solov.cc/v1',
          exists: true,
          hasApiKey: true,
          matchesRelay: true,
          apiKeyPreview: 'sk-te••••••••wxyz',
          model: 'gpt-5.6-sol',
          dataDirectory: 'C:\\Users\\tester\\.codex',
          dataDirectoryExists: true,
          files: [],
          updatedAt: null,
        },
      },
    } as never)
    register(service)

    const result = electronMocks.handlers.get('config:get')!(trustedEvent())
    const serialized = JSON.stringify(result)
    expect(serialized).toContain('apiKeyPreview')
    expect(serialized).not.toContain('sk-known-secret-value')
    expect(serialized).not.toMatch(/"apiKey"\s*:/)
  })

  describe('current-account configuration lookup', () => {
    const cached = [{ provider: 'codex' as const, id: 38, group: managedCliKeyProfiles.codex.group,
      name: 'cached-codex', key: 'sk-current-cache-only-secret' }]
    const markers = [{ siteId: 'solov', provider: 'codex' }] as const
    function setup(signedIn = true, options: { withoutCache?: boolean; preview?: boolean } = {}) {
      const account = Object.assign(accountServiceStub(), { getActiveSiteId: vi.fn<() => 'solov' | 'solov-api'>(() => 'solov') })
      const session = { authenticated: signedIn, account: signedIn ? {
        userId: 36, username: 'fixture-user', group: null, role: 1, quota: 0, usedQuota: 0,
      } : null, siteId: 'solov' as const }
      vi.mocked(account.getSessionState).mockReturnValue(session)
      const cache = { read: vi.fn(async () => cached), save: vi.fn(), remove: vi.fn() }
      const service = serviceStub()
      const migrate = vi.fn<NonNullable<SystemService['migrateLegacyManualSourceMarkers']>>(async () => undefined)
      service.migrateLegacyManualSourceMarkers = migrate
      const { runtimeLog } = register(service, undefined, undefined, account, undefined, options.withoutCache ? undefined : cache,
        {}, { previewOnboarding: options.preview === true })
      const invoke = (...args: [] | [unknown]) => electronMocks.handlers.get('config:get')!(trustedEvent(), ...args)
      return { account, session, cache, service, runtimeLog, invoke, migrate }
    }

    it('stops before repairing hooks if the account changes during a cache read', async () => {
      const f = setup()
      const repair = vi.fn(async () => [])
      f.service.autoRepairStaleCliHooks = repair
      f.cache.read.mockImplementationOnce(async () => {
        f.account.getActiveSiteId.mockReturnValue('solov-api')
        return cached
      })
      await expect(f.invoke()).rejects.toThrow('账号会话已变更')
      expect(repair).not.toHaveBeenCalled()
      expect(f.service.getConfig).not.toHaveBeenCalled()
    })

    it('finishes legacy manual-source migration before looking up cached keys or returning config', async () => {
      const f = setup()
      await f.invoke(markers)
      expect(f.migrate).toHaveBeenCalledExactlyOnceWith(markers)
      expect(f.migrate).toHaveBeenCalledBefore(f.cache.read)
      expect(f.cache.read).toHaveBeenCalledBefore(vi.mocked(f.service.getConfig))
      expect(f.service.revealApiKey).not.toHaveBeenCalled()
      expect(f.account.provisionCliKey).not.toHaveBeenCalled()
      expect(f.cache.save).not.toHaveBeenCalled()
    })

    it('can import manual-source evidence without a managed key cache', async () => {
      const f = setup(true, { withoutCache: true })
      await f.invoke(markers)
      expect(f.migrate).toHaveBeenCalledExactlyOnceWith(markers)
      expect(f.migrate).toHaveBeenCalledBefore(vi.mocked(f.service.getConfig))
      expect(f.service.getConfig).toHaveBeenCalledExactlyOnceWith(false)
      expect(f.account.provisionCliKey).not.toHaveBeenCalled()
    })

    it('keeps the original config readable on a migration failure without leaking local details', async () => {
      const f = setup()
      f.migrate.mockRejectedValueOnce(new Error('private-migration-details'))
      await expect(f.invoke(markers)).resolves.toMatchObject({ providers: {} })
      expect(f.service.getConfig).toHaveBeenCalledExactlyOnceWith(false, cached)
      expect(f.account.provisionCliKey).not.toHaveBeenCalled()
      expect(JSON.stringify(f.runtimeLog.log.mock.calls)).not.toContain('private-migration-details')
    })

    it('rejects malformed manual-source evidence before any migration or key lookup', () => {
      const f = setup()
      for (const input of [null, { manual: true }, [{ ...markers[0], source: 'account' }], [{ ...markers[0], provider: 'gemini' }]]) {
        expect(() => f.invoke(input)).toThrow('来源标记')
      }
      expect(f.migrate).not.toHaveBeenCalled()
      expect(f.cache.read).not.toHaveBeenCalled()
      expect(f.service.getConfig).not.toHaveBeenCalled()
    })

    it('ignores missing and empty marker lists on ordinary config reads', async () => {
      const f = setup()
      await f.invoke()
      await f.invoke([])
      expect(f.migrate).not.toHaveBeenCalled()
    })

    it.each(['preview', 'signed-out'] as const)('never migrates manual markers for a %s request', async (mode) => {
      const f = setup(mode !== 'signed-out', { preview: mode === 'preview' })
      await f.invoke(markers)
      expect(f.migrate).not.toHaveBeenCalled()
      expect(f.cache.read).not.toHaveBeenCalled()
      expect(f.service.getConfig).toHaveBeenCalledExactlyOnceWith(mode === 'preview')
    })

    it('abandons the display read before the cache lookup when the session changes during migration', async () => {
      const f = setup()
      f.migrate.mockImplementation(async () => { vi.mocked(f.account.getSessionRevision!).mockReturnValue(2) })
      await expect(f.invoke(markers)).rejects.toThrow('账号会话已变更')
      expect(f.cache.read).not.toHaveBeenCalled()
      expect(f.service.getConfig).not.toHaveBeenCalled()
    })

    it('reads the current account cache once and keeps raw keys inside the main process', async () => {
      const f = setup()
      const result = await f.invoke()
      expect(f.cache.read).toHaveBeenCalledExactlyOnceWith(36)
      expect(f.service.getConfig).toHaveBeenCalledExactlyOnceWith(false, cached)
      expect(f.service.revealApiKey).not.toHaveBeenCalled()
      expect(f.account.provisionCliKey).not.toHaveBeenCalled()
      expect(f.account.listKeys).not.toHaveBeenCalled()
      expect(f.cache.save).not.toHaveBeenCalled()
      expect(JSON.stringify([result, f.runtimeLog.log.mock.calls])).not.toContain(cached[0].key)
      expect(() => electronMocks.handlers.get('config:get')!(trustedEvent('https://evil.invalid'))).toThrow('非应用页面')
      expect(f.cache.read).toHaveBeenCalledOnce()
    })

    it('does not look up any saved account while signed out', async () => {
      const f = setup(false)
      await f.invoke()
      expect(f.cache.read).not.toHaveBeenCalled()
      expect(f.service.getConfig).toHaveBeenCalledExactlyOnceWith(false)
    })

    it('keeps configuration readable if the encrypted cache is missing or unreadable without provisioning', async () => {
      const f = setup()
      f.cache.read.mockRejectedValue(new Error('private-keychain-details'))
      await expect(f.invoke()).resolves.toEqual({ workspace: 'C:\\workspace', providers: {} })
      expect(f.service.getConfig).toHaveBeenCalledExactlyOnceWith(false, [])
      expect(f.account.provisionCliKey).not.toHaveBeenCalled()
      expect(JSON.stringify(f.runtimeLog.log.mock.calls)).not.toContain('private-keychain-details')
    })

    it.each(['different-user', 'same-id-different-site', 'logout', 'switch-away-and-back', 'failed-read-then-switch'] as const)(
      'rejects stale account evidence after %s during the cache read', async (change) => {
        const f = setup()
        let release!: () => void
        f.cache.read.mockImplementation(async () => {
          await new Promise<void>((resolve) => { release = resolve })
          if (change === 'failed-read-then-switch') throw new Error('private-cache-error')
          return cached
        })
        const pending = expect(f.invoke()).rejects.toThrow('账号会话已变更')
        if (change === 'different-user') vi.mocked(f.account.getSessionState).mockReturnValue({ ...f.session, account: { ...f.session.account!, userId: 160 } })
        if (change === 'same-id-different-site') f.account.getActiveSiteId.mockReturnValue('solov-api')
        if (change === 'logout') vi.mocked(f.account.getSessionState).mockReturnValue({ authenticated: false, account: null })
        if (change === 'switch-away-and-back' || change === 'failed-read-then-switch') vi.mocked(f.account.getSessionRevision!).mockReturnValue(2)
        release()
        await pending
        expect(f.service.getConfig).not.toHaveBeenCalled()
        expect(f.cache.save).not.toHaveBeenCalled()
      },
    )
  })

  it('returns the actual current key group separately from the automatic group without any secret', async () => {
    const secret = 'sk-configured-chat-secret-wxyz'
    const account = Object.assign(accountServiceStub(), {
      getActiveSiteId: () => 'solov-api' as const,
      identifyKey: vi.fn(async () => ({ id: 42, name: 'existing-chat-key', group: 'custom-current-group' })),
    })
    vi.mocked(account.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 7 } } as never)
    const service = serviceStub()
    vi.mocked(service.revealApiKey).mockReturnValue(secret)
    vi.mocked(service.getConfig).mockReturnValue({ providers: { claude: { hasApiKey: true, matchesRelay: true,
      apiKeyPreview: 'sk-co••••••••wxyz' } } } as never)
    const { runtimeLog } = register(service, undefined, undefined, account)
    const handler = electronMocks.handlers.get('account:get-key-options')!
    const result = await handler(trustedEvent(), 'claude')
    expect(result).toEqual({ current: { preview: 'sk-co••••••••wxyz', keyId: 42, name: 'existing-chat-key', group: 'custom-current-group' },
      automatic: { name: 'xingmang-desktop-claude', group: 'Claude-MAX(不限客户端)' } })
    expect(account.identifyKey).toHaveBeenCalledWith(secret)
    expect(JSON.stringify(result)).not.toContain(secret)
    expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain(secret)
    expect(() => handler(trustedEvent('https://evil.invalid'), 'claude')).toThrow('非应用页面')
    expect(() => handler(trustedEvent(), '../claude')).toThrow('未知的 CLI')
  })

  it('waits for vault startup restore before a concurrent bootstrap config read', async () => {
    let ready!: () => void
    let busy = true
    const restored = new Promise<void>((resolve) => { ready = resolve })
    const accountWork = createAccountWorkGate({ revision: () => 0, assertReady: () => { if (busy) throw new Error('switching') } })
    const service = serviceStub()
    register(service, undefined, undefined, undefined, undefined, undefined, {
      realmAccounts: { stalledAccount: () => null } as never, accountWork, accountSessionReady: restored,
    })
    const result = electronMocks.handlers.get('config:get')!(trustedEvent())
    await Promise.resolve()
    expect(service.getConfig).not.toHaveBeenCalled()
    busy = false
    ready()
    await expect(result).resolves.toMatchObject({ providers: {} })
  })

  it('fixes stale reminder settings before reading a signed-in account\'s config, and still reads when that fails', async () => {
    const accountService = accountServiceStub()
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 7 } } as never)
    const managedCliKeys: NonNullable<Parameters<typeof registerIpcHandlers>[0]['managedCliKeys']> = {
      read: vi.fn(async () => []), save: vi.fn(async () => undefined), remove: vi.fn(async () => undefined),
    }
    const order: string[] = []
    const service = serviceStub()
    const autoRepairStaleCliHooks = vi.fn(async () => { order.push('repair'); return ['codex' as const] })
    Object.assign(service, { autoRepairStaleCliHooks })
    vi.mocked(service.getConfig).mockImplementation(() => { order.push('read'); return { providers: {} } as never })
    register(service, undefined, undefined, accountService, undefined, managedCliKeys)
    await electronMocks.handlers.get('config:get')!(trustedEvent())
    expect(order).toEqual(['repair', 'read'])

    autoRepairStaleCliHooks.mockRejectedValueOnce(new Error('disk full'))
    await expect(electronMocks.handlers.get('config:get')!(trustedEvent())).resolves.toEqual({ providers: {} })
  })

  it('passes the Mac uninstall request through with a per-tool backup and rejects anything else', async () => {
    const create = vi.fn((provider: string) => {
      if (provider === 'codex') throw new Error('没有配置')
      return { id: `backup-${provider}` }
    })
    const uninstallApp = vi.fn(async (_request: unknown, backup: () => Promise<void>) => {
      await backup()
      return { trashed: true, leftovers: [] }
    })
    register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
      backupStore: { list: vi.fn(), create, inspect: vi.fn(), restore: vi.fn() } as never,
      uninstallApp,
    })
    const handler = electronMocks.handlers.get('window:uninstall-app')!
    await expect(handler(trustedEvent(), { clearLoginRecords: true })).resolves.toEqual({ trashed: true, leftovers: [] })
    expect(uninstallApp.mock.calls[0][0]).toEqual({ clearLoginRecords: true, removeManagedTools: false })
    // 一家没配过不耽误其余几家的备份。
    expect(create.mock.calls.map((call) => call[0])).toEqual([...providerIds])
    await expect(handler(trustedEvent(), { clearLoginRecords: 'yes' })).rejects.toThrow('卸载选项格式错误')
    await expect(handler(trustedEvent(), null)).rejects.toThrow('卸载选项格式错误')
    expect(parseAppUninstallRequest({})).toEqual({ clearLoginRecords: false, removeManagedTools: false })
    expect(uninstallApp).toHaveBeenCalledTimes(1)
  })

  it('refuses the in-app uninstall where the host does not offer one', async () => {
    register()
    const handler = electronMocks.handlers.get('window:uninstall-app')!
    await expect(handler(trustedEvent(), { clearLoginRecords: false, removeManagedTools: false })).rejects.toThrow('请在本机使用系统自带的方式卸载星芒')
  })

  it('passes the startup check\'s scan-reuse request through to diagnostics and rejects anything else', async () => {
    const run = vi.fn(async () => ({}) as never)
    register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
      diagnosticsService: { run, checkConnection: vi.fn(), checkExternalConnection: vi.fn(), exportLatest: vi.fn() },
    })
    const handler = electronMocks.handlers.get('diagnostics:run')!
    await handler(trustedEvent(), { reuseRecentScan: true })
    await handler(trustedEvent())
    expect(run.mock.calls).toEqual([[{ reuseRecentScan: true }], [{}]])
    expect(() => handler(trustedEvent(), { reuseRecentScan: 'yes' })).toThrow('诊断参数格式错误')
    expect(() => handler(trustedEvent(), { reuseRecentScan: true, force: true })).toThrow('诊断参数格式错误')
    expect(() => handler(trustedEvent(), 'reuse')).toThrow('诊断参数格式错误')
    expect(parseDiagnosticsRunOptions({ reuseRecentScan: false })).toEqual({})
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('checks the connection of the clients still managed and refuses the retired OpenCode', async () => {
    const checkExternalConnection = vi.fn(async () => ({}) as never)
    register(undefined, undefined, undefined, undefined, undefined, undefined, {}, {
      diagnosticsService: { run: vi.fn(), checkConnection: vi.fn(), checkExternalConnection, exportLatest: vi.fn() },
    })
    const handler = electronMocks.handlers.get('diagnostics:check-external-connection')!
    await handler(trustedEvent(), 'workbuddy')
    await handler(trustedEvent(), 'claudeDesktop')
    for (const tool of ['opencode', 'codex', undefined, {}]) expect(() => handler(trustedEvent(), tool)).toThrow('未知的外部客户端类型')
    expect(checkExternalConnection.mock.calls).toEqual([['workbuddy'], ['claudeDesktop']])
  })

  it('only lets the update download skip the disk check when asked in exactly that shape', () => {
    expect(parseUpdateDownloadOptions(undefined)).toEqual({})
    expect(parseUpdateDownloadOptions({ ignoreDiskSpace: true })).toEqual({ ignoreDiskSpace: true })
    expect(parseUpdateDownloadOptions({ ignoreDiskSpace: false })).toEqual({})
    expect(() => parseUpdateDownloadOptions({ ignoreDiskSpace: 'yes' })).toThrow('下载参数格式错误')
    expect(() => parseUpdateDownloadOptions({ ignoreDiskSpace: true, url: 'https://example.invalid' })).toThrow('下载参数格式错误')
    expect(() => parseUpdateDownloadOptions('force')).toThrow('下载参数格式错误')
  })

  it('passes a confirmed Node.js replacement through and rejects anything else', async () => {
    const service = serviceStub()
    const installNodeRuntime = vi.fn(async () => ({ installed: true }) as never)
    service.installNodeRuntime = installNodeRuntime
    register(service)
    const handler = electronMocks.handlers.get('runtime:install-node')!
    await handler(trustedEvent())
    await handler(trustedEvent(), { reason: 'certificate' })
    expect(installNodeRuntime.mock.calls.map((call: unknown[]) => call[1])).toEqual([{}, { reason: 'certificate' }])
    await expect(handler(trustedEvent(), { reason: 'always' })).rejects.toThrow('安装 Node.js 的参数无效')
    await expect(handler(trustedEvent(), { reason: 'certificate', force: true })).rejects.toThrow('安装 Node.js 的参数无效')
    await expect(handler(trustedEvent(), 'certificate')).rejects.toThrow('安装 Node.js 的参数无效')
    expect(parseNodeRuntimeInstallRequest({})).toEqual({})
    expect(installNodeRuntime).toHaveBeenCalledTimes(2)
  })

  describe('bootstrap reads under the startup account gate', () => {
    function startupFixture() {
      let finishRestore!: () => void
      const restored = new Promise<void>((resolve) => { finishRestore = resolve })
      let releaseSplash!: () => void
      const released = new Promise<void>((resolve) => { releaseSplash = resolve })
      let settled = false
      void restored.then(() => { settled = true })
      const accountStartupGate = {
        released: Promise.race([released, restored]),
        pending: () => !settled,
        releasedEarly: () => true,
        restoringAccount: () => settled ? null : { siteId: 'solov-api' as const, userId: 42 },
      }
      let busy = true
      let stalled: { siteId: 'solov-api'; userId: number } | null = null
      const accountWork = createAccountWorkGate({ revision: () => 0, assertReady: () => { if (busy) throw new Error('switching') } })
      const service = serviceStub()
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: false, account: null })
      register(service, undefined, undefined, accountService, undefined, undefined,
        { realmAccounts: { stalledAccount: () => stalled } as never, accountWork, accountSessionReady: restored }, { accountStartupGate })
      return {
        service, accountService, releaseSplash,
        finishRestore: () => { busy = false; finishRestore() },
        stall: () => { stalled = { siteId: 'solov-api', userId: 42 } },
      }
    }

    it('answers the session as restoring once the splash budget runs out, naming the account being restored', async () => {
      const f = startupFixture()
      const pending = electronMocks.handlers.get('account:get-session')!(trustedEvent())
      await Promise.resolve()
      f.releaseSplash()
      await expect(pending).resolves.toEqual({ authenticated: false, account: null, restoring: { account: { siteId: 'solov-api', userId: 42 } } })
    })

    it('reads config outside the busy account gate and marks its ownership as pending instead of judging it', async () => {
      const f = startupFixture()
      const pending = electronMocks.handlers.get('config:get')!(trustedEvent())
      await Promise.resolve()
      expect(f.service.getConfig).not.toHaveBeenCalled()
      f.releaseSplash()
      await expect(pending).resolves.toMatchObject({ ownershipPending: true })
      // 没有账号可比：不带缓存 Key 读，来源判定只可能落到 unknown，不会是「被改过」。
      expect(f.service.getConfig).toHaveBeenCalledWith(false)
    })

    it('keeps manual markers pending while account restoration is unresolved', async () => {
      const f = startupFixture()
      const migrate = vi.fn(async () => undefined)
      f.service.migrateLegacyManualSourceMarkers = migrate
      vi.mocked(f.accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 42 } } as never)
      const pending = electronMocks.handlers.get('config:get')!(trustedEvent(), [{ siteId: 'solov-api', provider: 'codex' }])
      f.releaseSplash()
      await expect(pending).resolves.toMatchObject({ ownershipPending: true })
      expect(migrate).not.toHaveBeenCalled()
      expect(f.service.getConfig).toHaveBeenCalledExactlyOnceWith(false)
    })

    it('keeps waiting for the restore when it settles before the budget, with no pending mark', async () => {
      const f = startupFixture()
      const session = electronMocks.handlers.get('account:get-session')!(trustedEvent())
      const config = electronMocks.handlers.get('config:get')!(trustedEvent())
      f.finishRestore()
      await expect(session).resolves.toEqual({ authenticated: false, account: null })
      const read = await config
      expect(read).not.toHaveProperty('ownershipPending')
    })

    it('reads the settled state normally after the restore finishes', async () => {
      const f = startupFixture()
      f.releaseSplash()
      f.finishRestore()
      await new Promise((resolve) => setTimeout(resolve, 0))
      await expect(electronMocks.handlers.get('account:get-session')!(trustedEvent())).resolves.toEqual({ authenticated: false, account: null })
      await expect(electronMocks.handlers.get('config:get')!(trustedEvent())).resolves.not.toHaveProperty('ownershipPending')
    })

    it('keeps ownership pending while an unreachable login waits for its retry', async () => {
      const f = startupFixture()
      f.stall()
      f.finishRestore()
      await new Promise((resolve) => setTimeout(resolve, 0))
      await expect(electronMocks.handlers.get('config:get')!(trustedEvent())).resolves.toMatchObject({ ownershipPending: true })
      expect(f.service.getConfig).toHaveBeenCalledWith(false)
    })
  })

  it('tells the key setup who is signed in, and says nothing while that is being decided', () => {
    let stalled: { siteId: 'solov-api'; userId: number } | null = null
    let switching = false
    const service = serviceStub()
    const bind = vi.fn<(ports: { account(): { scope: string } | null; person(): string | null | undefined } | null) => void>()
    Object.assign(service, { accountToolSetup: { bind, accountChanged: vi.fn() } })
    const accountService = accountServiceStub()
    let revision = 1
    let session: ReturnType<NewApiClientService['getSessionState']> = { authenticated: false, account: null }
    vi.mocked(accountService.getSessionState).mockImplementation(() => session)
    accountService.getSessionRevision = () => revision
    register(service, undefined, undefined, accountService, undefined, undefined, undefined, {
      realmAccounts: {
        stalledAccount: () => stalled, getSiteId: () => 'solov-api', getSessionRevision: () => revision,
        assertReady: () => { if (switching) throw new Error('switching') },
      } as never,
    })
    const ports = bind.mock.calls[0][0]!
    expect([ports.account(), ports.person()]).toEqual([null, null])
    stalled = { siteId: 'solov-api', userId: 42 }
    const waiting = ports.person()
    expect(waiting).toEqual(expect.any(String))
    expect(ports.account()).toBeNull()
    stalled = null
    session = { authenticated: true, account: { userId: 42 } } as never
    expect(ports.person()).toBe(waiting)
    const before = ports.account()?.scope
    revision = 2
    expect(ports.account()?.scope).not.toBe(before)
    expect(ports.person()).toBe(waiting)
    switching = true
    expect([ports.account(), ports.person()]).toEqual([null, undefined])
  })

  it('leaves a platform-free login undecided for main-process automatic discovery', async () => {
    const login = vi.fn(async () => ({ account: { userId: 7 }, siteId: 'solov-api' }))
    register(undefined, undefined, undefined, undefined, undefined, undefined, { realmAccounts: { login } as never })
    const handler = electronMocks.handlers.get('account:login')!
    await handler(trustedEvent(), { username: 'user@example.test', password: 'fixture-password' })
    expect(login).toHaveBeenCalledWith(expect.objectContaining({ username: 'user@example.test', siteId: undefined }))
    await handler(trustedEvent(), { username: 'registered-user', password: 'fixture-password', siteId: 'solov' })
    expect(login).toHaveBeenLastCalledWith(expect.objectContaining({ siteId: 'solov' }))
  })

  // 受限网络的排查成本几乎全在日志上：只写一句「登录失败」，客服看不出是 DNS、
  // 证书还是门户认证。归得出原因就单列一个字段，归不出来不要硬塞。
  it('records why a login failed on a restricted network in the runtime log', async () => {
    const login = vi.fn(async () => { throw new Error('net::ERR_NAME_NOT_RESOLVED') })
    const { runtimeLog } = register(undefined, undefined, undefined, undefined, undefined, undefined, { realmAccounts: { login } as never })
    const handler = electronMocks.handlers.get('account:login')!
    await expect(handler(trustedEvent(), { username: 'user@example.test', password: 'fixture-password' })).rejects.toThrow()
    expect(runtimeLog.log).toHaveBeenCalledWith('error', 'ipc', 'account:login', expect.stringContaining('失败'),
      expect.objectContaining({ networkFailure: 'dns' }))
    expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain('fixture-password')
  })

  it('does not label a failure it cannot attribute to the network', async () => {
    const login = vi.fn(async () => { throw new Error('账号或密码错误，请检查后重试') })
    const { runtimeLog } = register(undefined, undefined, undefined, undefined, undefined, undefined, { realmAccounts: { login } as never })
    const handler = electronMocks.handlers.get('account:login')!
    await expect(handler(trustedEvent(), { username: 'user@example.test', password: 'fixture-password' })).rejects.toThrow()
    const failure = runtimeLog.log.mock.calls.find((call) => call[0] === 'error' && call[2] === 'account:login')
    expect(failure?.[4]).not.toHaveProperty('networkFailure')
  })

  it('hands a two-factor code to the account service and keeps it out of the runtime log', async () => {
    const completeTwoFactorLogin = vi.fn(async () => ({ account: { userId: 7 }, siteId: 'solov' }))
    const { runtimeLog } = register(undefined, undefined, undefined, undefined, undefined, undefined, { realmAccounts: { completeTwoFactorLogin } as never })
    const handler = electronMocks.handlers.get('account:submit-two-factor-code')!
    await expect(handler(trustedEvent(), ' 123456 ')).resolves.toMatchObject({ account: { userId: 7 } })
    expect(completeTwoFactorLogin).toHaveBeenCalledWith('123456')
    await expect(handler(trustedEvent(), '')).rejects.toThrow('验证码格式错误')
    await expect(handler(trustedEvent(), 'x'.repeat(65))).rejects.toThrow('验证码格式错误')
    await expect(handler(trustedEvent(), { code: '123456' })).rejects.toThrow('验证码格式错误')
    expect(completeTwoFactorLogin).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain('123456')
  })

  // 三线路 7b：客户说登不上时，日志要记得出这一次走的哪条线路、服务器回了什么、服务端拿什么去查。
  it('records the line, status and request id of a failed login', async () => {
    const rejection = new Error('账号或密码错误，请检查后重试')
    noteRequestDiagnostics(rejection, { line: 'direct', status: 200, requestId: 'req-login-1' })
    const login = vi.fn(async () => { throw rejection })
    const { runtimeLog } = register(undefined, undefined, undefined, undefined, undefined, undefined, { realmAccounts: { login } as never })
    await expect(electronMocks.handlers.get('account:login')!(trustedEvent(), { username: 'user@example.test', password: 'fixture-password' }))
      .rejects.toThrow()
    expect(runtimeLog.log).toHaveBeenCalledWith('error', 'ipc', 'account:login', expect.stringContaining('失败'),
      expect.objectContaining({ request: { line: 'direct', status: 200, requestId: 'req-login-1' } }))
    expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain('fixture-password')
  })

  it('records the line a login and a second step went through when they succeed, never the code itself', async () => {
    const signedIn = { account: { userId: 7 }, siteId: 'solov' }
    noteRequestDiagnostics(signedIn, { line: 'primary', status: 200, requestId: 'req-login-2' })
    const login = vi.fn(async () => signedIn)
    const completeTwoFactorLogin = vi.fn(async () => signedIn)
    const { runtimeLog } = register(undefined, undefined, undefined, undefined, undefined, undefined, {
      realmAccounts: { login, completeTwoFactorLogin } as never,
    })
    await electronMocks.handlers.get('account:login')!(trustedEvent(), { username: 'user@example.test', password: 'fixture-password' })
    await electronMocks.handlers.get('account:submit-two-factor-code')!(trustedEvent(), '654321')
    for (const channel of ['account:login', 'account:submit-two-factor-code']) {
      expect(runtimeLog.log).toHaveBeenCalledWith('info', 'ipc', channel, expect.stringContaining('完成'),
        expect.objectContaining({ request: { line: 'primary', status: 200, requestId: 'req-login-2' } }))
    }
    const logged = JSON.stringify(runtimeLog.log.mock.calls)
    expect(logged).not.toContain('654321')
    expect(logged).not.toContain('fixture-password')
  })

  it('reads remembered credentials only from the last successful identity without exposing its backend', async () => {
    const wrong = { read: vi.fn(async () => ({ identifier: 'unrelated@example.test', password: 'wrong-secret' })), save: vi.fn(), clear: vi.fn() }
    const right = { read: vi.fn(async () => ({ identifier: 'USER@example.test', password: 'right-secret' })), save: vi.fn(), clear: vi.fn() }
    register(undefined, undefined, undefined, undefined, undefined, undefined, {
      realmAccounts: { latestLoginHint: async () => ({ identifier: 'user@example.test', realmId: 'api-account' }) } as never,
      accountCredentialsForSite: (site) => site === 'solov-api' ? right : wrong,
    })
    const read = electronMocks.handlers.get('account:get-remembered-login')!
    await expect(read(trustedEvent())).resolves.toEqual({ identifier: 'USER@example.test', password: 'right-secret' })
    expect(wrong.read).not.toHaveBeenCalled()
    right.read.mockResolvedValue({ identifier: 'another@example.test', password: 'do-not-prefill' })
    await expect(read(trustedEvent())).resolves.toBeNull()
  })

  it('never sends a saved key from another site to the current model endpoint', async () => {
    const service = serviceStub()
    vi.mocked(service.getConfig).mockReturnValue({ providers: { codex: { matchesRelay: false } } } as never)
    register(service, undefined, undefined, undefined, undefined, undefined, { realmAccounts: {} as never })
    await expect(electronMocks.handlers.get('models:list-configured')!(trustedEvent(), 'codex')).rejects.toThrow('其他账号')
    expect(service.revealApiKey).not.toHaveBeenCalled()
    expect(service.fetchAvailableModels).not.toHaveBeenCalled()
  })

  it('preserves fractional Sub2API dollar limits and rejects a zero finite limit', async () => {
    const account = Object.assign(accountServiceStub(), { getActiveSiteId: () => 'solov-api' as const })
    register(undefined, undefined, undefined, account)
    const input = { name: 'small-limit', group: 'Codex_pro', remainQuota: 0.25, unlimitedQuota: false, expiredTime: -1 }
    const create = electronMocks.handlers.get('account:create-key')!
    await create(trustedEvent(), input)
    expect(account.createKey).toHaveBeenCalledWith(input)
    expect(() => create(trustedEvent(), { ...input, remainQuota: 0 })).toThrow('额度格式错误')
  })

  it('routes external-client lifecycle operations through their dedicated service methods', async () => {
    const service = serviceStub()
    const event = trustedEvent()
    register(service)
    await expect(electronMocks.handlers.get('external-clients:scan')!(event)).resolves.toEqual([])
    for (const tool of ['workbuddy', 'claudeDesktop']) {
      await electronMocks.handlers.get('external-clients:install')!(event, tool)
      await electronMocks.handlers.get('external-clients:launch')!(event, tool)
      expect(service.installExternalClient).toHaveBeenLastCalledWith(tool, event.sender)
      expect(service.launchExternalClient).toHaveBeenLastCalledWith(tool, event.sender)
      // 拒绝取消时那句原因要原样交给界面，按钮才不会像是坏了。
      expect(electronMocks.handlers.get('external-clients:cancel-install')!(event, tool)).toEqual({
        cancelled: false, reason: '正在安装 Claude Desktop，此步骤中断将留下未安装完成的程序，请等待安装结束。',
      })
      expect(service.cancelExternalClientInstall).toHaveBeenLastCalledWith(tool)
    }
    expect(service.scanExternalClients).toHaveBeenCalledOnce()
    expect(service.configureExternalTool).not.toHaveBeenCalled()
    expect(service.installCli).not.toHaveBeenCalled()
  })

  it('switches only Claude Desktop between its official login and the current account', async () => {
    const service = serviceStub()
    register(service)
    const handler = electronMocks.handlers.get('external-clients:switch-source')!
    await expect(handler(trustedEvent(), 'claudeDesktop', 'official')).resolves.toMatchObject({ tool: 'claudeDesktop', target: 'official', outcome: 'switched' })
    expect(service.switchExternalClientSource).toHaveBeenLastCalledWith('claudeDesktop', 'official', expect.any(Function))
    // WorkBuddy、OpenCode 没有官方账号这一说；路径、对象一律当成不认识的客户端。
    for (const tool of ['workbuddy', 'opencode', 'claude', undefined, {}, 'C:\\untrusted.exe']) {
      expect(() => handler(trustedEvent(), tool, 'official')).toThrow('未知的外部客户端类型')
    }
    for (const target of [undefined, 'manual', {}, ['official']]) {
      expect(() => handler(trustedEvent(), 'claudeDesktop', target)).toThrow('未知的账号来源')
    }
    // 没登录时改用当前账号没有可认的账号，主进程不读不写。
    expect(() => handler(trustedEvent(), 'claudeDesktop', 'account')).toThrow('请先登录账号，再改用当前账号')
    expect(() => electronMocks.handlers.get('external-clients:switch-source')!(trustedEvent('https://untrusted.example/'), 'claudeDesktop', 'official')).toThrow('已拒绝')
    expect(service.switchExternalClientSource).toHaveBeenCalledOnce()
  })

  it('passes only a well-formed Mac update request on to the desktop installs', async () => {
    const service = serviceStub()
    register(service)
    const event = trustedEvent()
    const request = { update: true, closeRunning: true }
    await electronMocks.handlers.get('external-clients:install')!(event, 'claudeDesktop', request)
    expect(service.installExternalClient).toHaveBeenLastCalledWith('claudeDesktop', event.sender, request)
    await electronMocks.handlers.get('desktop:install-codex')!(event, { update: true, closeRunning: false })
    expect(service.installCodexDesktop).toHaveBeenLastCalledWith(event.sender, { update: true, closeRunning: false })
    const malformed = [null, 'update', ['update'], {}, { update: false, closeRunning: true }, { update: true }, { update: true, closeRunning: 'yes' }, { update: true, closeRunning: true, path: '/Applications/Other.app' }]
    for (const input of malformed) {
      expect(() => electronMocks.handlers.get('external-clients:install')!(event, 'claudeDesktop', input)).toThrow('更新参数格式错误')
      expect(() => electronMocks.handlers.get('desktop:install-codex')!(event, input)).toThrow('更新参数格式错误')
    }
    expect(service.installExternalClient).toHaveBeenCalledOnce()
    expect(service.installCodexDesktop).toHaveBeenCalledOnce()
  })

  it('opens the App Management settings only where the host knows how', async () => {
    register()
    await expect(electronMocks.handlers.get('desktop:open-app-management-settings')!(trustedEvent())).resolves.toBe(false)
    const openAppManagementSettings = vi.fn(async () => true)
    register(undefined, undefined, undefined, undefined, undefined, undefined, {}, { openAppManagementSettings })
    await expect(electronMocks.handlers.get('desktop:open-app-management-settings')!(trustedEvent())).resolves.toBe(true)
    expect(openAppManagementSettings).toHaveBeenCalledOnce()
    expect(() => electronMocks.handlers.get('desktop:open-app-management-settings')!(trustedEvent('https://untrusted.example/'))).toThrow('已拒绝')
  })

  it('rejects paths, objects and unknown IDs before installing or launching an external client', () => {
    const service = serviceStub()
    register(service)
    // OpenCode 2026-12-06 下架（yoyo「整个下架」）：同 Gemini CLI，名字认得也一律拒掉，不交给服务。
    for (const channel of ['external-clients:install', 'external-clients:cancel-install', 'external-clients:launch']) {
      for (const input of [undefined, null, {}, ['opencode'], 'codex', 'C:\\untrusted.exe', 'opencode --shell', 'opencode']) {
        expect(() => electronMocks.handlers.get(channel)!(trustedEvent(), input)).toThrow('未知的外部客户端类型')
      }
    }
    expect(service.installExternalClient).not.toHaveBeenCalled()
    expect(service.cancelExternalClientInstall).not.toHaveBeenCalled()
    expect(service.launchExternalClient).not.toHaveBeenCalled()
  })

  it.each(['external-clients:scan', 'external-clients:install', 'external-clients:cancel-install', 'external-clients:launch'])('rejects an untrusted sender for %s', (channel) => {
    const service = serviceStub()
    register(service)
    expect(() => electronMocks.handlers.get(channel)!(trustedEvent('https://untrusted.example/'), 'opencode')).toThrow('已拒绝')
    expect(service.scanExternalClients).not.toHaveBeenCalled()
    expect(service.installExternalClient).not.toHaveBeenCalled()
    expect(service.cancelExternalClientInstall).not.toHaveBeenCalled()
    expect(service.launchExternalClient).not.toHaveBeenCalled()
  })

  it('waits for account restoration before reading external-client configuration status', async () => {
    let finishRestore!: () => void
    let busy = true
    const restored = new Promise<void>((resolve) => { finishRestore = resolve })
    const accountWork = createAccountWorkGate({ revision: () => 0, assertReady: () => { if (busy) throw new Error('switching') } })
    const service = serviceStub()
    register(service, undefined, undefined, undefined, undefined, undefined, { realmAccounts: {} as never, accountWork, accountSessionReady: restored })
    const result = electronMocks.handlers.get('external-clients:scan')!(trustedEvent())
    await Promise.resolve()
    expect(service.scanExternalClients).not.toHaveBeenCalled()
    busy = false
    finishRestore()
    await expect(result).resolves.toEqual([])
  })

  // #1085：装着 Claude Code 时点了 Codex 的「打开」，它在安装队列里排着。换账号、退出不该陪它等到超时。
  it('hands the CLI and Codex Desktop launches queued account work instead of holding an account change while they wait', async () => {
    const accountWork = createAccountWorkGate({ revision: () => 0, assertReady: () => undefined })
    const service = serviceStub()
    const handedOver: QueuedAccountWork[] = []
    vi.mocked(service.launchProvider).mockImplementation((_provider, _workspace, _mode, _resume, work) => {
      if (work) handedOver.push(work)
      return new Promise(() => undefined)
    })
    vi.mocked(service.launchCodexDesktop).mockImplementation((_mode, _target, launchOptions) => {
      if (launchOptions?.accountWork) handedOver.push(launchOptions.accountWork)
      return new Promise(() => undefined)
    })
    register(service, undefined, undefined, undefined, undefined, undefined, { realmAccounts: {} as never, accountWork, accountSessionReady: Promise.resolve() })

    void electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'codex', path.join(os.homedir(), 'project'))
    void electronMocks.handlers.get('desktop:launch-codex')!(trustedEvent(), 'open')
    for (let tick = 0; tick < 5; tick++) await Promise.resolve()
    expect(handedOver).toHaveLength(2)
    // 两个「打开」都还没回来，换账号照样不等它们。
    await accountWork.whenIdle()
    accountWork.abortQueued()
    expect(handedOver.map((work) => work.signal.aborted)).toEqual([true, true])
  })

  // N5：上一个账号点的「打开」，在查续聊记录、打开前试写、问文件夹这些等待期间换了账号，不能按新账号的配置打开。
  describe('launch keeps the account it was clicked under', () => {
    function pending<T>() {
      let resolve!: (value: T) => void
      const promise = new Promise<T>((settle) => { resolve = settle })
      return { promise, resolve }
    }
    // 跟真的启动服务一样：轮到它时由 run 核对点的时候那个账号，叫停了的不进队列。
    function launchThroughQueue(service: SystemService): string[] {
      const launched: string[] = []
      vi.mocked(service.launchProvider).mockImplementation(async (provider, _workspace, _mode, _resume, work) => {
        if (work?.signal.aborted) throw work.signal.reason
        async function launch() {
          launched.push(provider)
          return {}
        }
        return work ? work.run(launch) : launch()
      })
      return launched
    }

    it('does not open under the account switched to while the folder write check was running', async () => {
      let revision = 0
      const accountWork = createAccountWorkGate({ revision: () => revision, assertReady: () => undefined })
      const probing = pending<undefined>()
      const probe = vi.fn(() => probing.promise)
      const service = serviceStub()
      const launched = launchThroughQueue(service)
      register(service, undefined, undefined, undefined, undefined, undefined, { accountWork }, {
        workspaceWriteCheck: { platform: 'win32', probe },
      })

      const result = electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'claude', nativeFolder('C:\\projects\\demo'))
      await vi.waitFor(() => expect(probe).toHaveBeenCalled())
      revision = 1
      probing.resolve(undefined)

      await expect(result).rejects.toThrow('账号刚刚切换，请重试')
      expect(service.launchProvider).not.toHaveBeenCalled()
      expect(launched).toEqual([])
      expect(electronMocks.showMessageBox).not.toHaveBeenCalled()
    })

    // 换账号一开始就叫停还没轮到的「打开」（quiesce → abortQueued）；点下去就记下的这一次也在里面，
    // 不靠前后两个账号的编号对不对得上。
    it('does not resume a conversation once an account change has started during the record lookup', async () => {
      const accountWork = createAccountWorkGate({ revision: () => 0, assertReady: () => undefined })
      const lookup = pending<{ workspace: string; sessionId: string | null }>()
      const service = serviceStub()
      const launched = launchThroughQueue(service)
      const { providerSessionsService } = register(service, undefined, undefined, undefined, undefined, undefined, { accountWork })
      providerSessionsService.resolveResumeTarget.mockReturnValueOnce(lookup.promise)

      const result = electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'codex', nativeFolder('C:\\projects\\demo'), 'resumeLast', 'codex:0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b')
      accountWork.abortQueued()
      lookup.resolve({ workspace: nativeFolder('C:\\projects\\demo'), sessionId: '0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b' })

      await expect(result).rejects.toThrow('账号刚刚切换，请重试')
      expect(service.launchProvider).not.toHaveBeenCalled()
      expect(launched).toEqual([])
    })

    it('lets the queue refuse a launch whose folder question was answered after the account changed', async () => {
      let revision = 0
      const accountWork = createAccountWorkGate({ revision: () => revision, assertReady: () => undefined })
      const answer = pending<{ response: number }>()
      electronMocks.showMessageBox.mockReturnValueOnce(answer.promise)
      const service = serviceStub()
      const launched = launchThroughQueue(service)
      register(service, undefined, undefined, undefined, undefined, undefined, { accountWork })

      const result = electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'grok', path.join(os.homedir(), 'Desktop'))
      await vi.waitFor(() => expect(electronMocks.showMessageBox).toHaveBeenCalled())
      revision = 1
      answer.resolve({ response: 2 })

      await expect(result).rejects.toThrow('账号刚刚切换，请重试')
      expect(launched).toEqual([])
    })

    it('keeps the Codex Desktop click on its account while the status file is still being read at startup', async () => {
      let revision = 0
      const accountWork = createAccountWorkGate({ revision: () => revision, assertReady: () => undefined })
      const statusRead = pending<undefined>()
      const remoteFeatures = createRemoteFeatureGate({ settled: () => statusRead.promise })
      const service = serviceStub()
      const launched: string[] = []
      vi.mocked(service.launchCodexDesktop).mockImplementation(async (_mode, _target, launchOptions) => {
        async function launch() {
          launched.push('codexDesktop')
          return {} as never
        }
        return launchOptions?.accountWork ? launchOptions.accountWork.run(launch) : launch()
      })
      register(service, undefined, undefined, undefined, undefined, undefined, { accountWork }, { remoteFeatures })

      const result = electronMocks.handlers.get('desktop:launch-codex')!(trustedEvent(), 'open')
      revision = 1
      statusRead.resolve(undefined)

      await expect(result).rejects.toThrow('账号刚刚切换，请重试')
      expect(launched).toEqual([])
    })

    it('still opens when the account stays the same, and gives the click record back however the request ends', async () => {
      const accountWork = createAccountWorkGate({ revision: () => 0, assertReady: () => undefined })
      const taken = vi.spyOn(accountWork, 'queue')
      const service = serviceStub()
      const launched = launchThroughQueue(service)
      register(service, undefined, undefined, undefined, undefined, undefined, { accountWork }, {
        workspaceWriteCheck: { platform: 'win32', probe: async () => undefined },
      })
      const launch = electronMocks.handlers.get('cli:launch')!

      await expect(launch(trustedEvent(), 'claude', nativeFolder('C:\\projects\\demo'))).resolves.toEqual({})
      expect(launched).toEqual(['claude'])
      // 主目录那一问点了「更换文件夹」，选择器里又取消：没打开。
      electronMocks.showMessageBox.mockResolvedValueOnce({ response: 1 })
      electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
      await expect(launch(trustedEvent(), 'codex', os.homedir())).resolves.toEqual({ declined: true })
      vi.mocked(service.launchProvider).mockRejectedValueOnce(new Error('终端没起来'))
      await expect(launch(trustedEvent(), 'grok', nativeFolder('C:\\projects\\demo'))).rejects.toThrow('终端没起来')

      // 三次都已经结束，之后再换账号叫停的名单里没有它们，不会一直挂着。
      accountWork.abortQueued()
      expect(taken.mock.results.map((entry) => (entry.value as QueuedAccountWork).signal.aborted)).toEqual([false, false, false])
    })
  })

  // 已知13：开机先摆上次落盘的客户端结果。那一读只读文件，不盘点、不记检测失败，也不陪账号恢复等。
  it('answers the startup read of the last saved client rows without scanning or waiting for the account, and logs it as that read', async () => {
    const restored = new Promise<void>(() => undefined)
    const accountWork = createAccountWorkGate({ revision: () => 0, assertReady: () => { throw new Error('switching') } })
    const service = serviceStub()
    const cached = [{ tool: 'workbuddy', detectionError: 'Code signature check failed', cachedAt: '2026-10-05T10:00:00.000Z' }]
    vi.mocked(service.cachedExternalClients).mockResolvedValue(cached as never)
    const { runtimeLog } = register(service, undefined, undefined, undefined, undefined, undefined, { realmAccounts: {} as never, accountWork, accountSessionReady: restored })
    const handler = electronMocks.handlers.get('external-clients:scan')!

    await expect(handler(trustedEvent(), false, { cachedOnly: true })).resolves.toBe(cached)
    expect(service.scanExternalClients).not.toHaveBeenCalled()
    expect(vi.mocked(runtimeLog.log).mock.calls.filter((call) => call[2] === 'external-client.detection-failed')).toEqual([])
    // Nothing was detected, so the feedback report must not read 「外部客户端检测完成」 here.
    expect(vi.mocked(runtimeLog.log).mock.calls.filter((call) => call[2] === 'external-clients:scan')).toEqual([
      ['info', 'ipc', 'external-clients:scan', '已先显示上次的客户端检测结果，共 1 项', expect.any(Object)],
    ])
    vi.mocked(service.cachedExternalClients).mockResolvedValueOnce([])
    await expect(handler(trustedEvent(), false, { cachedOnly: true })).resolves.toEqual([])
    expect(vi.mocked(runtimeLog.log).mock.calls.filter((call) => call[2] === 'external-clients:scan').at(-1)?.[3]).toBe('没有可先显示的上次客户端检测结果')
    // A real scan still waits for the account to be restored.
    void Promise.resolve(handler(trustedEvent(), false)).catch(() => undefined)
    void Promise.resolve(handler(trustedEvent(), false, { cachedOnly: false })).catch(() => undefined)
    for (let tick = 0; tick < 5; tick++) await Promise.resolve()
    expect(service.scanExternalClients).not.toHaveBeenCalled()
    expect(service.cachedExternalClients).toHaveBeenCalledTimes(2)
  })

  it('rejects malformed client scan options', async () => {
    const service = serviceStub()
    register(service)
    const handler = electronMocks.handlers.get('external-clients:scan')!
    for (const input of ['cachedOnly', { cachedOnly: 'yes' }, { cachedOnly: true, path: '/etc' }, [true], { only: 'claudeDesktop' }, { only: 'WorkBuddy' }, { only: 1 }, { only: 'workbuddy', cachedOnly: true }]) {
      await expect(Promise.resolve().then(() => handler(trustedEvent(), false, input)), JSON.stringify(input)).rejects.toThrow('客户端检测参数格式错误')
    }
    expect(service.scanExternalClients).not.toHaveBeenCalled()
    expect(service.scanExternalClient).not.toHaveBeenCalled()
    expect(service.cachedExternalClients).not.toHaveBeenCalled()
    expect(parseExternalClientScanOptions(undefined)).toEqual({})
    expect(parseExternalClientScanOptions({ cachedOnly: false })).toEqual({})
    expect(parseExternalClientScanOptions({ cachedOnly: true })).toEqual({ cachedOnly: true })
    expect(parseExternalClientScanOptions({ only: 'workbuddy' })).toEqual({ only: 'workbuddy' })
    expect(parseExternalClientScanOptions({ cachedOnly: false, only: 'workbuddy' })).toEqual({ only: 'workbuddy' })
  })

  // 回到星芒窗口时只看 WorkBuddy 一家（yoyo 2026-11-18「改」）：不起整轮检测，检测失败照常记，日志不说成整轮检测完了。
  it('looks at WorkBuddy alone on request and logs it as that', async () => {
    const service = serviceStub()
    const status = { tool: 'workbuddy', installed: true, detectionError: null }
    vi.mocked(service.scanExternalClient).mockResolvedValueOnce(status as never)
    const { runtimeLog } = register(service)
    const handler = electronMocks.handlers.get('external-clients:scan')!
    await expect(handler(trustedEvent(), true, { only: 'workbuddy' })).resolves.toEqual([status])
    expect(service.scanExternalClient).toHaveBeenCalledExactlyOnceWith('workbuddy')
    expect(service.scanExternalClients).not.toHaveBeenCalled()
    expect(vi.mocked(runtimeLog.log).mock.calls.filter((call) => call[2] === 'external-clients:scan').map((call) => call[3])).toEqual(['回到窗口时单独看了一眼 WorkBuddy：已装好'])
    vi.mocked(service.scanExternalClient).mockResolvedValueOnce({ tool: 'workbuddy', installed: false, detectionError: 'Code signature check failed' } as never)
    await handler(trustedEvent(), false, { only: 'workbuddy' })
    expect(vi.mocked(runtimeLog.log).mock.calls.filter((call) => call[2] === 'external-client.detection-failed')).toHaveLength(1)
    expect(vi.mocked(runtimeLog.log).mock.calls.filter((call) => call[2] === 'external-clients:scan').at(-1)?.[3]).toBe('回到窗口时单独看了一眼 WorkBuddy：还没装')
  })

  it('resolves external-client keys in the main process and never accepts a renderer URL', async () => {
    const service = serviceStub()
    const safeResult = { tool: 'workbuddy' as const, model: 'fixture-model', path: 'fixture-config', files: ['fixture-config'], backups: [], outcome: 'configured' as const, message: 'saved', restartRequired: true, connectionVerified: false, connection: null }
    vi.mocked(service.getConfig).mockReturnValue({ providers: { codex: { hasApiKey: true, matchesRelay: true } } } as never)
    vi.mocked(service.configureExternalTool).mockResolvedValue(safeResult)
    const { runtimeLog } = register(service)
    const handler = electronMocks.handlers.get('config:configure-external-tool')!
    const result = await handler(trustedEvent(), 'workbuddy', { credential: { kind: 'configured', provider: 'codex' }, model: 'fixture-model', protocol: 'responses', baseUrl: 'https://attacker.invalid', apiKey: 'sk-injected' })
    expect(result).toEqual(safeResult)
    // 来源也交下去记着：Claude Code 换 Key 时，客户自己填的那把不跟着换（#1113）。
    expect(service.configureExternalTool).toHaveBeenCalledWith('workbuddy', { apiKey: 'sk-known-secret-value', model: 'fixture-model', protocol: 'responses' }, expect.any(Function), 'configured')
    expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain('sk-known-secret-value')
    expect(JSON.stringify(result)).not.toContain('sk-known-secret-value')
    expect(() => handler(trustedEvent('https://untrusted.example/'), 'workbuddy', {})).toThrow('已拒绝')
    expect(service.configureExternalTool).toHaveBeenCalledOnce()
  })

  it('passes the automatic connection after install or login down so the main process can recheck it before writing', async () => {
    const service = serviceStub()
    const safeResult = { tool: 'workbuddy' as const, model: 'fixture-model', path: 'fixture-config', files: ['fixture-config'], backups: [], outcome: 'configured' as const, message: 'saved', restartRequired: false, connectionVerified: true, connection: null }
    vi.mocked(service.getConfig).mockReturnValue({ providers: { codex: { hasApiKey: true, matchesRelay: true } } } as never)
    vi.mocked(service.configureExternalTool).mockResolvedValue(safeResult)
    register(service)
    const handler = electronMocks.handlers.get('config:configure-external-tool')!
    await handler(trustedEvent(), 'workbuddy', { credential: { kind: 'configured', provider: 'codex' }, model: 'fixture-model', automatic: true })
    expect(service.configureExternalTool).toHaveBeenCalledWith('workbuddy', { apiKey: 'sk-known-secret-value', model: 'fixture-model', protocol: undefined }, expect.any(Function), 'configured', { automatic: true })
    // 只认 true：别的值一律当参数不对，什么都不写。
    for (const automatic of [false, 'yes', 1]) {
      await expect(handler(trustedEvent(), 'workbuddy', { credential: { kind: 'configured', provider: 'codex' }, model: 'fixture-model', automatic })).rejects.toThrow('客户端配置参数无效')
    }
    expect(service.configureExternalTool).toHaveBeenCalledOnce()
  })

  it('rejects invalid external-client requests before revealing credentials or writing', async () => {
    const service = serviceStub()
    register(service)
    const handler = electronMocks.handlers.get('config:configure-external-tool')!
    for (const input of [null, {}, { credential: { kind: 'account', keyId: -1 }, model: 'fixture' },
      { credential: { kind: 'manual', apiKey: 'sk-private\nsecret' }, model: 'fixture' },
      { credential: { kind: 'configured', provider: 'unknown' }, model: 'fixture' },
      { credential: { kind: 'manual', apiKey: 'sk-fixture' }, model: 'fixture', protocol: 'shell' }]) {
      await expect(handler(trustedEvent(), 'workbuddy', input)).rejects.toThrow()
    }
    await expect(handler(trustedEvent(), 'unknown', {})).rejects.toThrow('未知')
    // 已下架的 OpenCode 同样不认：不取密钥、不写它的配置。
    await expect(handler(trustedEvent(), 'opencode', { credential: { kind: 'configured', provider: 'codex' }, model: 'fixture' })).rejects.toThrow('未知的外部客户端类型')
    expect(service.revealApiKey).not.toHaveBeenCalled()
    expect(service.configureExternalTool).not.toHaveBeenCalled()
  })

  it('writes a pasted external-client key without the spaces and zero-width characters it carried', async () => {
    const service = serviceStub()
    const safeResult = { tool: 'workbuddy' as const, model: 'fixture-model', path: 'fixture-config', files: ['fixture-config'], backups: [], outcome: 'configured' as const, message: 'saved', restartRequired: true, connectionVerified: false, connection: null }
    vi.mocked(service.configureExternalTool).mockResolvedValue(safeResult)
    register(service)
    const handler = electronMocks.handlers.get('config:configure-external-tool')!
    // J7：以前只去首尾空白，夹着的零宽空格、折行留下的空格原样写进客户端配置。
    await expect(handler(trustedEvent(), 'workbuddy', { credential: { kind: 'manual', apiKey: '\u200Bsk-fixture 0123\u200D456789' }, model: 'fixture-model' })).resolves.toEqual(safeResult)
    expect(service.configureExternalTool).toHaveBeenCalledWith('workbuddy', { apiKey: 'sk-fixture0123456789', model: 'fixture-model', protocol: undefined }, expect.any(Function), 'manual')
    await expect(handler(trustedEvent(), 'workbuddy', { credential: { kind: 'manual', apiKey: '\u200B\u2060' }, model: 'fixture-model' })).rejects.toThrow('访问密钥格式无效')
    expect(service.configureExternalTool).toHaveBeenCalledOnce()
  })

  it('turns away a masked external-client key with a hint instead of writing it', async () => {
    const service = serviceStub()
    register(service)
    const handler = electronMocks.handlers.get('config:configure-external-tool')!
    // J7：从「密钥」页选中复制的是打码的那串，以前原样写进客户端，用的时候服务端回 401「无效的令牌」。
    for (const apiKey of ['sk-AbCd**********WxYz', '\u200Bsk-AbCd••••••••WxYz']) {
      await expect(handler(trustedEvent(), 'workbuddy', { credential: { kind: 'manual', apiKey }, model: 'fixture-model' }))
        .rejects.toThrow('这是打码后的密钥，请到「密钥」页点复制按钮，复制完整的那串')
    }
    expect(service.configureExternalTool).not.toHaveBeenCalled()
  })

  it('does not reuse an external-client key belonging to a different relay', async () => {
    const service = serviceStub()
    vi.mocked(service.getConfig).mockReturnValue({ providers: { codex: { hasApiKey: true, matchesRelay: false } } } as never)
    register(service)
    await expect(electronMocks.handlers.get('config:configure-external-tool')!(trustedEvent(), 'workbuddy', { credential: { kind: 'configured', provider: 'codex' }, model: 'fixture' })).rejects.toThrow('重新选择密钥来源')
    expect(service.revealApiKey).not.toHaveBeenCalled()
    expect(service.configureExternalTool).not.toHaveBeenCalled()
  })

  it('rejects external-client account keys if the account changes while resolving the secret', async () => {
    const service = serviceStub()
    let revision = 1
    const account = Object.assign(accountServiceStub(), { getSessionRevision: () => revision })
    vi.mocked(account.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 17 } } as never)
    vi.mocked(account.revealKey).mockImplementation(async () => { revision++; return 'sk-old-account' })
    register(service, undefined, undefined, account)
    await expect(electronMocks.handlers.get('config:configure-external-tool')!(trustedEvent(), 'workbuddy', { credential: { kind: 'account', keyId: 202 }, model: 'fixture' })).rejects.toThrow('账号已变化')
    expect(service.configureExternalTool).not.toHaveBeenCalled()
  })

  it('reveals the API key only through the dedicated trusted channel', () => {
    const service = serviceStub()
    register(service)

    const handler = electronMocks.handlers.get('config:reveal-api-key')!
    expect(handler(trustedEvent(), 'codex')).toBe('sk-known-secret-value')
    expect(service.revealApiKey).toHaveBeenCalledWith('codex', false)
    expect(() => handler(trustedEvent(), 'unknown')).toThrow('未知的 CLI 类型')
  })

  it('lists models for an existing CLI config without returning its API key to the renderer', async () => {
    const service = serviceStub()
    vi.mocked(service.fetchAvailableModels).mockResolvedValue(['gpt-5.6-sol', 'gpt-5.6-terra'])
    const { runtimeLog } = register(service)
    const handler = electronMocks.handlers.get('models:list-configured')!

    await expect(handler(trustedEvent(), 'codex')).resolves.toEqual(['gpt-5.6-sol', 'gpt-5.6-terra'])
    expect(service.revealApiKey).toHaveBeenCalledWith('codex', false)
    expect(service.fetchAvailableModels).toHaveBeenCalledWith('sk-known-secret-value')
    expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain('sk-known-secret-value')
    expect(() => handler(trustedEvent(), 'unknown')).toThrow('未知的 CLI 类型')
  })

  it('does not query models when an existing CLI config has no saved API key', () => {
    const service = serviceStub()
    vi.mocked(service.revealApiKey).mockReturnValue('')
    register(service)
    const handler = electronMocks.handlers.get('models:list-configured')!

    expect(() => handler(trustedEvent(), 'grok')).toThrow('未读取到已保存的密钥')
    expect(service.fetchAvailableModels).not.toHaveBeenCalled()
  })

  it('suppresses successful Codex Desktop polling but records a concrete failure', async () => {
    const service = serviceStub()
    vi.mocked(service.inspectCodexDesktop).mockResolvedValueOnce({
      installed: true,
      version: '26.715.8383.0',
      appVersion: '26.715.8000',
      mirrorVersion: '26.721.3996.0',
      mirrorUpdateAvailable: true,
      mirrorError: null,
      path: 'OpenAI.Codex_abc!App',
      installDirectory: null,
      running: true,
    })
    const { runtimeLog } = register(service)
    const handler = electronMocks.handlers.get('desktop:codex-status')!

    await expect(handler(trustedEvent())).resolves.toMatchObject({ running: true })
    expect(runtimeLog.log).not.toHaveBeenCalledWith(
      expect.anything(),
      'ipc',
      'desktop:codex-status',
      expect.anything(),
      expect.anything(),
    )

    vi.mocked(service.inspectCodexDesktop).mockRejectedValueOnce(new Error('无法读取 Codex 进程'))
    await expect(handler(trustedEvent())).rejects.toThrow('无法读取 Codex 进程')
    expect(runtimeLog.log).toHaveBeenCalledWith(
      'error',
      'ipc',
      'desktop:codex-status',
      'Codex 桌面端运行状态检测失败：无法读取 Codex 进程',
      expect.objectContaining({ error: expect.any(Error) }),
    )
  })

  it('passes the requesting renderer to Codex Desktop installation', async () => {
    const service = serviceStub()
    vi.mocked(service.installCodexDesktop).mockResolvedValueOnce({
      action: 'updated',
      previousVersion: '26.715.8383.0',
      installedVersion: '26.724.1000.0',
    } as never)
    register(service)
    const event = trustedEvent()

    await expect(electronMocks.handlers.get('desktop:install-codex')!(event)).resolves.toMatchObject({
      action: 'updated',
      previousVersion: '26.715.8383.0',
      installedVersion: '26.724.1000.0',
    })
    expect(service.installCodexDesktop).toHaveBeenCalledWith(event.sender)
  })

  it('surfaces degraded extension reads as warnings', async () => {
    const { providerExtensionService, runtimeLog } = register()
    providerExtensionService.list.mockResolvedValueOnce({
      provider: 'claude',
      checkedAt: '2026-07-24T00:00:00.000Z',
      capabilities: {
        mcp: { list: true, reason: null },
        skill: { list: true, reason: null },
        plugin: { list: false, reason: 'Plugins 列表读取失败' },
      },
      items: [],
      warnings: ['Claude Code Plugins 列表读取失败'],
    })

    await expect(electronMocks.handlers.get('extensions:list')!(trustedEvent(), 'claude')).resolves.toMatchObject({
      provider: 'claude',
    })
    expect(runtimeLog.log).toHaveBeenCalledWith(
      'warn',
      'extensions',
      'list.degraded',
      expect.stringContaining('Claude Code Plugins 列表读取失败'),
      expect.objectContaining({ provider: 'claude' }),
    )
  })

  it('refuses the retired Gemini CLI on every channel that acts on one tool', async () => {
    const service = serviceStub()
    register(service)
    async function refusal(channel: string, ...args: unknown[]): Promise<string> {
      try {
        await electronMocks.handlers.get(channel)!(trustedEvent(), ...args)
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
      return 'accepted'
    }

    for (const channel of [
      'config:reveal-api-key', 'config:open-directory', 'config:repair-cli-hooks', 'tools:check-models',
      'cli:install', 'cli:cancel-install', 'cli:uninstall', 'cli:clean-uninstall-leftovers', 'cli:check-update',
      'models:list-configured', 'diagnostics:check-connection',
    ]) {
      expect(await refusal(channel, 'gemini'), channel).toBe('未知的 CLI 类型')
    }
    expect(await refusal('extensions:list', 'gemini')).toBe('未知的 AI 工具')
    expect(await refusal('cli:launch', 'gemini', os.homedir())).toBe('未知的 CLI 类型')
    expect(await refusal(ipcInvokeChannels.inspectRunningTools, ['gemini'])).toBe('未知的 CLI 类型')
    expect(await refusal('backups:create', 'gemini')).toBe('未知的配置类型')
    expect(service.installCli).not.toHaveBeenCalled()
    expect(service.launchProvider).not.toHaveBeenCalled()
    expect(service.revealApiKey).not.toHaveBeenCalled()
  })

  it('refuses the installs and launches the status file switched off before the service hears of them', async () => {
    const service = serviceStub()
    const remoteFeatures = createRemoteFeatureGate()
    remoteFeatures.update(['install:codex', 'launch:codex', 'install:codexDesktop', 'launch:codexDesktop', 'install:claudeDesktop', 'launch:workbuddy'])
    register(service, undefined, undefined, undefined, undefined, undefined, {}, { remoteFeatures })
    const event = trustedEvent()
    // 状态文件已经读过：开着的照原来同步往下走，关着的当场抛；同步、异步两种处理器都按被拒算。

    await expect(async () => electronMocks.handlers.get('cli:install')!(event, 'codex')).rejects.toThrow(/^Codex CLI 的安装和更新已暂时停用，修复后将自动恢复。$/)
    await expect(async () => electronMocks.handlers.get('cli:uninstall')!(event, 'codex', { reinstall: true })).rejects.toThrow(/^Codex CLI 的安装和更新已暂时停用/)
    await expect(async () => electronMocks.handlers.get('cli:launch')!(event, 'codex', os.homedir())).rejects.toThrow(/^暂时无法从星芒打开 Codex CLI，修复后将自动恢复。$/)
    await expect(async () => electronMocks.handlers.get('desktop:install-codex')!(event)).rejects.toThrow(/^Codex 桌面端的安装和更新已暂时停用/)
    await expect(async () => electronMocks.handlers.get('desktop:launch-codex')!(event, 'open')).rejects.toThrow(/^暂时无法从星芒打开 Codex 桌面端，/)
    await expect(async () => electronMocks.handlers.get('external-clients:install')!(event, 'claudeDesktop')).rejects.toThrow(/^Claude Desktop 的安装和更新已暂时停用/)
    await expect(async () => electronMocks.handlers.get('external-clients:launch')!(event, 'workbuddy')).rejects.toThrow(/^暂时无法从星芒打开 WorkBuddy，/)
    expect(service.installCli).not.toHaveBeenCalled()
    expect(service.uninstallCli).not.toHaveBeenCalled()
    expect(service.launchProvider).not.toHaveBeenCalled()
    expect(service.installCodexDesktop).not.toHaveBeenCalled()
    expect(service.launchCodexDesktop).not.toHaveBeenCalled()
    expect(service.installExternalClient).not.toHaveBeenCalled()
    expect(service.launchExternalClient).not.toHaveBeenCalled()

    // 别的工具照常，放开以后照常。
    await electronMocks.handlers.get('cli:install')!(event, 'claude')
    await electronMocks.handlers.get('external-clients:launch')!(event, 'claudeDesktop')
    remoteFeatures.update([])
    await electronMocks.handlers.get('cli:install')!(event, 'codex')
    expect(vi.mocked(service.installCli).mock.calls.map(([provider]) => provider)).toEqual(['claude', 'codex'])
    expect(service.launchExternalClient).toHaveBeenCalledWith('claudeDesktop', event.sender)
  })

  it('refuses installs for a signed-out or empty account before the service hears of them, and logs which one', async () => {
    const service = serviceStub()
    let gate: InstallAccountGate | null = 'login'
    const installAccountCheck = { assertCanInstall: vi.fn(async () => { if (gate) throw new InstallAccountGateError(gate) }) }
    const { runtimeLog } = register(service, undefined, undefined, undefined, undefined, undefined, {}, { installAccountCheck })
    const event = trustedEvent()

    await expect(async () => electronMocks.handlers.get('cli:install')!(event, 'codex')).rejects.toThrow(/^请先登录账号，登录后即可安装。$/)
    await expect(async () => electronMocks.handlers.get('desktop:install-codex')!(event)).rejects.toThrow(/^请先登录账号，登录后即可安装。$/)
    gate = 'recharge'
    await expect(async () => electronMocks.handlers.get('external-clients:install')!(event, 'claudeDesktop')).rejects.toThrow(/^当前账号余额为 \$0，充值后即可安装。$/)
    // 「改用星芒安装」先卸后装：装不了就连卸也不做。
    await expect(async () => electronMocks.handlers.get('cli:uninstall')!(event, 'claude', { reinstall: true })).rejects.toThrow(/^当前账号余额为 \$0/)
    expect(service.installCli).not.toHaveBeenCalled()
    expect(service.uninstallCli).not.toHaveBeenCalled()
    expect(service.installCodexDesktop).not.toHaveBeenCalled()
    expect(service.installExternalClient).not.toHaveBeenCalled()
    expect(runtimeLog.log).toHaveBeenCalledWith('info', 'maintenance', 'install.account-gate.refused', expect.any(String), { target: 'codex', gate: 'login' })
    expect(runtimeLog.log).toHaveBeenCalledWith('info', 'maintenance', 'install.account-gate.refused', expect.any(String), { target: 'claudeDesktop', gate: 'recharge' })

    // 卸载不拦；有余额（或一时读不到）照常装。
    vi.mocked(service.uninstallCli).mockResolvedValueOnce({ outcome: 'uninstalled', previousVersion: '2.1.276' })
    await electronMocks.handlers.get('cli:uninstall')!(event, 'claude')
    expect(service.uninstallCli).toHaveBeenCalledTimes(1)
    gate = null
    await electronMocks.handlers.get('cli:install')!(event, 'codex')
    await electronMocks.handlers.get('desktop:install-codex')!(event)
    expect(service.installCli).toHaveBeenCalledWith('codex', event.sender, undefined)
    expect(service.installCodexDesktop).toHaveBeenCalledTimes(1)
  })

  it('records failed maintenance calls without logging their arguments', async () => {
    const service = serviceStub()
    vi.mocked(service.installCli).mockRejectedValueOnce(new Error('无法启动命令：npm'))
    const { runtimeLog } = register(service)
    const handler = electronMocks.handlers.get('cli:install')!

    await expect(handler(trustedEvent(), 'grok')).rejects.toThrow('无法启动命令：npm')
    expect(runtimeLog.exception).toHaveBeenCalledWith(
      'maintenance',
      'cli.install.failed',
      expect.any(Error),
      { provider: 'grok' },
    )
    expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain('apiKey')
  })

  it('tells the usage counter how each operation ended, with nothing but an install target as argument', async () => {
    const observeOperation = vi.fn()
    const service = serviceStub()
    vi.mocked(service.installCli).mockRejectedValueOnce(new Error('npm ERR! code ECONNRESET'))
    const login = vi.fn(async () => { throw new Error('用户名或密码错误') })
    register(service, undefined, undefined, undefined, undefined, undefined, { realmAccounts: { login } as never }, { observeOperation })
    const install = electronMocks.handlers.get('cli:install')!

    await expect(install(trustedEvent(), 'claude', '2.1.310')).rejects.toThrow('ECONNRESET')
    expect(observeOperation).toHaveBeenLastCalledWith({ channel: 'cli:install', args: ['claude'], durationMs: expect.any(Number), failed: true, error: expect.any(Error) })
    await install(trustedEvent(), 'claude')
    expect(observeOperation).toHaveBeenLastCalledWith({ channel: 'cli:install', args: ['claude'], durationMs: expect.any(Number), failed: false })

    await expect(electronMocks.handlers.get('account:login')!(trustedEvent(), { username: 'user@example.test', password: 'fixture-password' })).rejects.toThrow()
    expect(observeOperation).toHaveBeenLastCalledWith(expect.objectContaining({ channel: 'account:login', args: [], failed: true }))
    expect(JSON.stringify(observeOperation.mock.calls)).not.toMatch(/fixture-password|user@example/)
  })

  it('finishes an operation normally when the usage counter throws', async () => {
    const service = serviceStub()
    register(service, undefined, undefined, undefined, undefined, undefined, {}, { observeOperation: () => { throw new Error('counter broke') } })
    await electronMocks.handlers.get('cli:install')!(trustedEvent(), 'claude')
    expect(service.installCli).toHaveBeenCalledWith('claude', expect.anything(), undefined)
  })

  it('passes an explicit CLI version through and rejects anything but an exact one', async () => {
    const service = serviceStub()
    register(service)
    const handler = electronMocks.handlers.get('cli:install')!

    await handler(trustedEvent(), 'claude', '2.1.277')
    expect(service.installCli).toHaveBeenCalledWith('claude', expect.anything(), '2.1.277')

    await handler(trustedEvent(), 'claude')
    expect(service.installCli).toHaveBeenLastCalledWith('claude', expect.anything(), undefined)

    for (const rejected of ['latest', '^2.1.277', '2.1', 'next', '', '2.1.277; rm -rf /', '2.1.277+meta;calc', '2.1.277\n']) {
      await expect(handler(trustedEvent(), 'claude', rejected)).rejects.toThrow('CLI 版本号格式错误')
    }
  })

  it('accepts an exact CLI update target containing build metadata', async () => {
    const service = serviceStub()
    register(service)
    await electronMocks.handlers.get('cli:install')!(trustedEvent(), 'codex', '0.158.0-beta.1+build.2')
    expect(service.installCli).toHaveBeenCalledWith('codex', expect.anything(), '0.158.0-beta.1+build.2')
  })

  it('checks and uninstalls only the requested CLI', async () => {
    const service = serviceStub()
    vi.mocked(service.inspectCliUpdate).mockResolvedValueOnce({
      installed: true,
      version: 'grok 0.2.111',
      path: 'C:\\Users\\tester\\.grok\\bin\\grok.exe',
      installDirectory: 'C:\\Users\\tester\\.grok\\bin',
      latestVersion: null,
      updateAvailable: false,
      updateCheck: 'failed',
      updateState: 'unknown',
      updateError: '连接 xAI 更新服务超时，请检查代理或网络后重试',
      uninstall: { available: true, reason: null, manualCommand: null },
    })
    vi.mocked(service.uninstallCli).mockResolvedValueOnce({
      outcome: 'uninstalled',
      previousVersion: 'grok 0.2.111',
    })
    register(service)

    await expect(electronMocks.handlers.get('cli:check-update')!(trustedEvent(), 'grok')).resolves.toMatchObject({
      installed: true,
      updateCheck: 'failed',
    })
    expect(service.inspectCliUpdate).toHaveBeenCalledWith('grok', true)
    expect(service.scanSystem).not.toHaveBeenCalled()

    await expect(electronMocks.handlers.get('cli:uninstall')!(trustedEvent(), 'grok')).resolves.toEqual({
      outcome: 'uninstalled',
      previousVersion: 'grok 0.2.111',
    })
    expect(service.uninstallCli).toHaveBeenCalledWith('grok', {})
    await expect(electronMocks.handlers.get('cli:uninstall')!(trustedEvent(), 'unknown')).rejects.toThrow('未知的 CLI 类型')
  })

  it('passes the reinstall request of an uninstall through and rejects any other shape', async () => {
    const service = serviceStub()
    vi.mocked(service.uninstallCli).mockResolvedValue({ outcome: 'uninstalled', previousVersion: '2.1.276' })
    register(service)
    const handler = electronMocks.handlers.get('cli:uninstall')!

    await handler(trustedEvent(), 'claude', { reinstall: true })
    expect(service.uninstallCli).toHaveBeenLastCalledWith('claude', { reinstall: true })
    await handler(trustedEvent(), 'claude', { reinstall: false })
    expect(service.uninstallCli).toHaveBeenLastCalledWith('claude', {})
    await expect(handler(trustedEvent(), 'claude', { reinstall: 'yes' })).rejects.toThrow('卸载参数格式错误')
    await expect(handler(trustedEvent(), 'claude', { reinstall: true, path: '/tmp' })).rejects.toThrow('卸载参数格式错误')
    await expect(handler(trustedEvent(), 'claude', 'reinstall')).rejects.toThrow('卸载参数格式错误')
    expect(service.uninstallCli).toHaveBeenCalledTimes(2)
  })

  it('cleans uninstall leftovers by tool name only, ignoring any path the renderer adds', async () => {
    const service = serviceStub()
    vi.mocked(service.cleanUninstallLeftovers).mockResolvedValueOnce({ remaining: 1 }).mockResolvedValueOnce({ remaining: 0 })
    const { runtimeLog } = register(service)
    const handler = electronMocks.handlers.get('cli:clean-uninstall-leftovers')!

    await expect(handler(trustedEvent(), 'claude', 'C:\\Windows\\System32\\drivers\\etc\\hosts')).resolves.toEqual({ remaining: 1 })
    expect(service.cleanUninstallLeftovers).toHaveBeenLastCalledWith('claude')
    expect(runtimeLog.log).toHaveBeenCalledWith('info', 'ipc', 'cli:clean-uninstall-leftovers',
      'Claude Code 卸载残留还剩 1 个文件没删掉', expect.objectContaining({ provider: 'Claude Code' }))
    await expect(handler(trustedEvent(), 'grok')).resolves.toEqual({ remaining: 0 })
    expect(runtimeLog.log).toHaveBeenCalledWith('info', 'ipc', 'cli:clean-uninstall-leftovers',
      'Grok CLI 卸载残留已清理', expect.anything())

    expect(() => handler(trustedEvent(), '/Users/alex/.grok/bin/grok-1.0.46')).toThrow('未知的 CLI 类型')
    expect(() => handler(trustedEvent(), { provider: 'claude' })).toThrow('未知的 CLI 类型')
    expect(service.cleanUninstallLeftovers).toHaveBeenCalledTimes(2)
  })

  it('exposes sanitized runtime logs and copies the feedback report', async () => {
    const { runtimeLog } = register()

    await expect(electronMocks.handlers.get('runtime-logs:list')!(trustedEvent(), 500)).resolves.toMatchObject({
      total: 0,
      entries: [],
    })
    await expect(electronMocks.handlers.get('runtime-logs:copy-feedback')!(trustedEvent())).resolves.toEqual({ entries: 0 })
    expect(runtimeLog.feedbackReport).toHaveBeenCalledOnce()
    expect(electronMocks.writeText).toHaveBeenCalledWith('sanitized report\n')
  })

  // 设置客服反馈复查第 2 条：反馈页「复制这一条」原样复制列表里的那一条，个人文件夹要在列表这条路上就换掉。
  it('hides the home folder in the runtime log entries it lists', async () => {
    const { runtimeLog } = register()
    const project = path.join(os.homedir(), 'project')
    const entry = { id: '1-1', timestamp: '2026-11-26T00:00:00.000Z', level: 'error', source: 'system', event: 'workspace.failed', message: `打不开 ${project}`, detail: { cwd: project, nested: [project], code: 5 } }
    runtimeLog.snapshot.mockResolvedValueOnce({ ...(await runtimeLog.snapshot()), total: 1, entries: [entry] } as never)

    const listed = await electronMocks.handlers.get('runtime-logs:list')!(trustedEvent(), 500) as { total: number; entries: { message: string; detail: { cwd: string; nested: string[]; code: number } }[] }
    expect(listed.total).toBe(1)
    expect(JSON.stringify(listed.entries)).not.toContain(JSON.stringify(os.homedir()).slice(1, -1))
    expect(listed.entries[0].message).toMatch(/^打不开 (?:%USERPROFILE%|~)[\\/]project$/)
    expect(listed.entries[0].detail.code).toBe(5)
    expect(runtimeLog.snapshot).toHaveBeenLastCalledWith(500)
  })

  // 0.2.24 性能深查 R4：开机界面每次都把深浅色发一遍。先换窗口颜色再记；记不进去（C 盘满、杀毒锁住
  // 文件）只记一条日志，标题栏和页面照样换上，不再弹「系统外观没有同步」。
  it('applies window:set-theme before saving it, and keeps the applied theme when the save fails', async () => {
    const service = serviceStub()
    const order: string[] = []
    const setWindowTheme = vi.fn(() => { order.push('apply') })
    vi.mocked(service.updateStoredConfig).mockImplementation(async (update) => {
      order.push('save')
      return mergeAppSettings(stubStoredConfig, update)
    })
    const { dispose, runtimeLog } = register(service, undefined, undefined, undefined, undefined, undefined, {}, { setWindowTheme })
    try {
      const handler = electronMocks.handlers.get('window:set-theme')!
      const event = trustedEvent()
      await expect(handler(event, 'dark')).resolves.toBeUndefined()
      expect(order).toEqual(['apply', 'save'])
      expect(setWindowTheme).toHaveBeenCalledWith(event.sender, 'dark')
      expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, theme: 'dark' })

      vi.mocked(service.updateStoredConfig).mockRejectedValueOnce(new Error('ENOSPC: no space left on device'))
      await expect(handler(event, 'light')).resolves.toBeUndefined()
      expect(setWindowTheme).toHaveBeenLastCalledWith(event.sender, 'light')
      expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'window', 'window.theme.save-failed', expect.any(String), {
        theme: 'light',
        reason: 'ENOSPC: no space left on device',
      })

      await expect(handler(event, 'sepia')).rejects.toThrow('未知的主题')
      expect(setWindowTheme).toHaveBeenCalledTimes(2)
    } finally {
      dispose()
    }
  })

  it('delegates canvas:open to the injected openCanvasWindow callback, and rejects untrusted senders the same as every other channel', async () => {
    const openCanvasWindow = vi.fn(async () => undefined)
    const dispose = registerIpcHandlers({
      systemService: serviceStub(),
      accountService: accountServiceStub(),
      paymentWindow: paymentWindowStub(),
      sessionsService: { list: vi.fn(), detail: vi.fn(), exportMarkdown: vi.fn(), archive: vi.fn(), restore: vi.fn() } as never,
      providerSessionsService: { list: vi.fn(), detail: vi.fn(), exportMarkdown: vi.fn() } as never,
      backupStore: { list: vi.fn(), create: vi.fn(), inspect: vi.fn(), restore: vi.fn() } as never,
      diagnosticsService: { run: vi.fn(), checkConnection: vi.fn(), checkExternalConnection: vi.fn(), exportLatest: vi.fn() },
      runtimeLog: { log: vi.fn(), exception: vi.fn(), snapshot: vi.fn(), feedbackReport: vi.fn(), clear: vi.fn(), directory: 'C:\\app-data\\logs' } as never,
      extensionService: {} as never,
      providerExtensionService: {} as never,
      urlPolicy: { rendererRoot: 'C:\\app\\dist', devServerUrl: 'http://localhost:5173' },
      previewOnboarding: false,
      externalUrlAllowlist: [],
      updaterService: updaterStub(),
      broadcastUpdate: vi.fn(),
      setWindowMode: vi.fn(),
      setWindowTheme: vi.fn(),
      openCanvasWindow,
    })
    try {
      const handler = electronMocks.handlers.get('canvas:open')!

      await expect(handler(trustedEvent())).resolves.toBeUndefined()
      expect(openCanvasWindow).toHaveBeenCalledTimes(1)
      expect(() => handler(trustedEvent('https://attacker.example/'))).toThrow('已拒绝来自非应用页面的操作请求')

      // Registrations that predate the project list say so instead of failing somewhere deeper.
      expect(() => electronMocks.handlers.get('canvas:list-projects')!(trustedEvent())).toThrow('画布项目读取失败')
      expect(() => electronMocks.handlers.get('canvas:open-project')!(trustedEvent(), 'p')).toThrow('画布项目暂时无法打开')
    } finally {
      dispose()
    }
  })

  it('adds a picture to a canvas project for the signed-in account only, and only from a well-formed request', async () => {
    const assetId = 'a'.repeat(43)
    const projectId = '11111111-1111-4111-8111-111111111111'
    const added = { projectId, projectName: '双十一主图', created: false }
    const addImageToCanvasProject = vi.fn(async () => added)
    const accountService = accountServiceStub()
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 7 } } as never)
    const { dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, {}, { addImageToCanvasProject })
    try {
      const add = electronMocks.handlers.get('canvas:add-project-image')!
      expect(() => add(trustedEvent('https://attacker.example/'), { assetId, projectId })).toThrow('已拒绝来自非应用页面的操作请求')
      // The page names one picture and one target by id. An account, a path or a second picture is refused before anything is read.
      for (const input of [undefined, { assetId }, { assetId, projectId, userId: 8 }, { assetId, projectId, filePath: 'C:\\Users\\a.png' }, { assetId: '../../a.png', projectId }, { assetId, projectId: '../x' }, { assetId, projectId, newProjectName: '海报' }]) {
        expect(() => add(trustedEvent(), input)).toThrow('添加到画布的请求格式错误')
      }
      expect(addImageToCanvasProject).not.toHaveBeenCalled()

      await expect(add(trustedEvent(), { assetId, projectId })).resolves.toEqual(added)
      expect(addImageToCanvasProject).toHaveBeenLastCalledWith(7, { assetId, projectId })
      await expect(add(trustedEvent(), { assetId, newProjectName: ' 一只橘猫 ' })).resolves.toEqual(added)
      expect(addImageToCanvasProject).toHaveBeenLastCalledWith(7, { assetId, newProjectName: '一只橘猫' })

      vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: false } as never)
      expect(() => add(trustedEvent(), { assetId, projectId })).toThrow('请先登录账号')
      expect(addImageToCanvasProject).toHaveBeenCalledTimes(2)
    } finally {
      dispose()
    }

    // A registration without it says so in words the page can show.
    const bare = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub())
    try {
      expect(() => electronMocks.handlers.get('canvas:add-project-image')!(trustedEvent(), { assetId, projectId })).toThrow('暂时无法添加到画布，请稍后重试。')
    } finally {
      bare.dispose()
    }
  })

  it('adds an owned image, video, or audio to a canvas project only from the trusted app page with validated inputs', async () => {
    const assetId = 'a'.repeat(43)
    const projectId = '11111111-1111-4111-8111-111111111111'
    const added = { projectId, projectName: '剪辑素材库', created: false, assetId, mediaType: 'video' as const }
    const addMediaToCanvasProject = vi.fn(async () => added)
    const accountService = accountServiceStub()
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 7 } } as never)
    const { dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, {}, { addMediaToCanvasProject })
    try {
      const add = electronMocks.handlers.get('canvas:add-project-media')!
      expect(() => add(trustedEvent('https://attacker.example/'), { mediaType: 'video', assetId, projectId })).toThrow('已拒绝来自非应用页面的操作请求')
      for (const input of [
        undefined,
        { assetId, projectId },
        { mediaType: 'pdf', assetId, projectId },
        { mediaType: 'video', assetId, projectId, filePath: 'C:\\a.mp4' },
        { mediaType: 'audio', assetId, projectId, userId: 8 },
        { mediaType: 'video', assetId, projectId, newProjectName: '冲突' },
      ]) {
        expect(() => add(trustedEvent(), input)).toThrow('添加到画布的请求格式错误')
      }
      expect(addMediaToCanvasProject).not.toHaveBeenCalled()

      await expect(add(trustedEvent(), { mediaType: 'video', assetId, projectId })).resolves.toEqual(added)
      expect(addMediaToCanvasProject).toHaveBeenLastCalledWith(7, { mediaType: 'video', assetId, projectId })
      await expect(add(trustedEvent(), { mediaType: 'audio', assetId, newProjectName: ' 配乐项目 ' })).resolves.toEqual(added)
      expect(addMediaToCanvasProject).toHaveBeenLastCalledWith(7, { mediaType: 'audio', assetId, newProjectName: '配乐项目' })

      vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: false } as never)
      expect(() => add(trustedEvent(), { mediaType: 'video', assetId, projectId })).toThrow('请先登录账号')
      expect(addMediaToCanvasProject).toHaveBeenCalledTimes(2)
    } finally {
      dispose()
    }

    const bare = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub())
    try {
      expect(() => electronMocks.handlers.get('canvas:add-project-media')!(trustedEvent(), { mediaType: 'video', assetId, projectId })).toThrow('暂时无法添加到画布，请稍后重试。')
    } finally {
      bare.dispose()
    }
  })

  it('registers all 6 streaming media IPC handlers behind sender trust checks and broadcasts asset change on finish', async () => {
    const clipId = 'c'.repeat(43)
    const musicId = 'm'.repeat(43)
    const finishedId = 'f'.repeat(43)
    const notifyAiAssetsChanged = vi.fn()
    const writeChunk = vi.fn(async (position: number, bytes: Buffer) => ({ writtenBytes: bytes.byteLength, totalBytes: position + bytes.byteLength }))
    const finish = vi.fn(async () => ({ assetId: finishedId, localUrl: `xingmang-asset://video/${finishedId}`, mimeType: 'video/mp4' as const, fileName: 'out.mp4', width: 1280, height: 720, durationSeconds: 5 }))
    const abort = vi.fn(async () => undefined)
    const videoAssets = {
      readOwned: vi.fn(),
      storeComposed: vi.fn(),
      resolveOwnedFilePath: vi.fn(),
      saveAs: vi.fn(),
      readOwnedRange: vi.fn(async () => ({ asset: { mimeType: 'video/mp4' as const }, totalBytes: 100, bytes: Buffer.from('abcd') })),
      beginComposedWrite: vi.fn(async () => ({ assetId: finishedId, maximumBytes: 512 * 1024 * 1024, maximumChunkBytes: 4 * 1024 * 1024, writeChunk, finish, abort })),
    }
    const audioAssets = {
      storeLocalFile: vi.fn(),
      readOwned: vi.fn(),
      readOwnedRange: vi.fn(async () => ({ asset: { mimeType: 'audio/mpeg' as const }, totalBytes: 50, bytes: Buffer.from('xy') })),
    }
    const accountService = accountServiceStub()
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 7 } } as never)
    const { dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, {}, {
      videoAssets,
      audioAssets,
      notifyAiAssetsChanged,
    })
    try {
      const readClipRange = electronMocks.handlers.get('video:read-clip-range')!
      const readMusicRange = electronMocks.handlers.get('video-studio:read-music-range')!
      const beginExport = electronMocks.handlers.get('video-studio:begin-export')!
      const writeExportChunk = electronMocks.handlers.get('video-studio:write-export-chunk')!
      const finishExport = electronMocks.handlers.get('video-studio:finish-export')!
      const abortExport = electronMocks.handlers.get('video-studio:abort-export')!

      for (const handler of [readClipRange, readMusicRange, beginExport, writeExportChunk, finishExport, abortExport]) {
        expect(() => handler(trustedEvent('https://attacker.example/'))).toThrow('已拒绝来自非应用页面的操作请求')
      }

      const event = trustedEvent()
      await expect(readClipRange(event, { assetId: clipId, start: 0, end: 4 })).resolves.toMatchObject({ totalBytes: 100, mimeType: 'video/mp4' })
      await expect(readMusicRange(event, { assetId: musicId, start: 0, end: 2 })).resolves.toMatchObject({ totalBytes: 50, mimeType: 'audio/mpeg' })

      const started = await beginExport(event) as { sessionId: string }
      await expect(writeExportChunk(event, { sessionId: started.sessionId, position: 0, bytes: new Uint8Array([1, 2, 3]) })).resolves.toEqual({ writtenBytes: 3, totalBytes: 3 })
      await expect(finishExport(event, started.sessionId)).resolves.toMatchObject({ assetId: finishedId, width: 1280, height: 720, durationSeconds: 5 })
      expect(notifyAiAssetsChanged).toHaveBeenCalledWith({ mediaType: 'video', reason: 'created', assetId: finishedId })

      const second = await beginExport(event) as { sessionId: string }
      await expect(abortExport(event, second.sessionId)).resolves.toEqual({ aborted: true })
      expect(abort).toHaveBeenCalledTimes(1)
    } finally {
      dispose()
    }
  })

  it('opens a v1 video-studio project losslessly in canvas only from the trusted app page with validated inputs', async () => {
    const project = { version: 1, title: '咖啡馆', settings: { aspect: '16:9' }, shots: [] }
    const opened = { projectId: '11111111-1111-4111-8111-111111111111', projectName: '咖啡馆', opened: true, shotCount: 0 }
    const openVideoProjectInCanvas = vi.fn(async () => opened)
    const accountService = accountServiceStub()
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 7 } } as never)
    const { dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, {}, { openVideoProjectInCanvas })
    try {
      const open = electronMocks.handlers.get('canvas:open-video-project')!
      expect(() => open(trustedEvent('https://attacker.example/'), { projectKey: 'p1', name: '咖啡馆', project })).toThrow('已拒绝来自非应用页面的操作请求')
      for (const bad of [undefined, { projectKey: '../bad', name: '咖啡馆', project }, { projectKey: 'p1', name: '  ', project }, { projectKey: 'p1', name: '咖啡馆', project, filePath: 'C:\\a' }]) {
        expect(() => open(trustedEvent(), bad)).toThrow('打开视频工程的请求格式错误')
      }
      expect(openVideoProjectInCanvas).not.toHaveBeenCalled()

      await expect(open(trustedEvent(), { projectKey: 'p1', name: ' 咖啡馆 ', project })).resolves.toEqual(opened)
      expect(openVideoProjectInCanvas).toHaveBeenCalledWith(7, expect.objectContaining({ projectKey: 'p1', name: '咖啡馆' }))

      vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: false } as never)
      expect(() => open(trustedEvent(), { projectKey: 'p1', name: '咖啡馆', project })).toThrow('请先登录账号')
      expect(openVideoProjectInCanvas).toHaveBeenCalledTimes(1)
    } finally {
      dispose()
    }

    const bare = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub())
    try {
      expect(() => electronMocks.handlers.get('canvas:open-video-project')!(trustedEvent(), { projectKey: 'p1', name: '咖啡馆', project })).toThrow('暂时无法在创作工坊中打开该视频工程，请稍后重试。')
    } finally {
      bare.dispose()
    }
  })

  it('makes a blank canvas project for the signed-in account only, taking nothing from the page', async () => {
    const created = { projectId: '11111111-1111-4111-8111-111111111111', projectName: '未命名画布 11 月 27 日 14:30' }
    const createCanvasProject = vi.fn(async () => created)
    const accountService = accountServiceStub()
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 7 } } as never)
    const { dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, {}, { createCanvasProject })
    try {
      const make = electronMocks.handlers.get('canvas:create-project')!
      expect(() => make(trustedEvent('https://attacker.example/'))).toThrow('已拒绝来自非应用页面的操作请求')
      expect(createCanvasProject).not.toHaveBeenCalled()

      await expect(make(trustedEvent())).resolves.toEqual(created)
      // Whatever the page sends along is ignored: the name and the folder are the main process's own.
      await expect(make(trustedEvent(), { name: '../../x', directory: 'C:\\Windows' })).resolves.toEqual(created)
      expect(createCanvasProject.mock.calls).toEqual([[7], [7]])

      vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: false } as never)
      expect(() => make(trustedEvent())).toThrow('请先登录账号')
      expect(createCanvasProject).toHaveBeenCalledTimes(2)
    } finally {
      dispose()
    }

    // A registration without it says so in words the page can show.
    const bare = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub())
    try {
      expect(() => electronMocks.handlers.get('canvas:create-project')!(trustedEvent())).toThrow('暂时无法新建画布项目，请稍后重试。')
    } finally {
      bare.dispose()
    }
  })

  it('hands the canvas project list and the open request straight to the canvas controller', async () => {
    const projects = [{ id: '11111111-1111-4111-8111-111111111111', name: '双十一主图', updatedAt: 1_700_000_000_000 }]
    const listCanvasProjects = vi.fn(async () => projects)
    const openCanvasProject = vi.fn(async () => true)
    const { dispose } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub(), undefined, undefined, {}, { listCanvasProjects, openCanvasProject })
    try {
      const list = electronMocks.handlers.get('canvas:list-projects')!
      const open = electronMocks.handlers.get('canvas:open-project')!
      expect(() => list(trustedEvent('https://attacker.example/'))).toThrow('已拒绝来自非应用页面的操作请求')
      expect(() => open(trustedEvent('https://attacker.example/'), projects[0].id)).toThrow('已拒绝来自非应用页面的操作请求')
      expect(listCanvasProjects).not.toHaveBeenCalled()
      expect(openCanvasProject).not.toHaveBeenCalled()

      await expect(list(trustedEvent())).resolves.toEqual(projects)
      // The id goes on untouched: the controller checks it against this account's projects before using it.
      await expect(open(trustedEvent(), '../not-an-id')).resolves.toBe(true)
      expect(openCanvasProject).toHaveBeenCalledWith('../not-an-id')
    } finally {
      dispose()
    }
  })

  it('round-trips the remembered login through the injected credential store, strips the version field, and validates the set payload', async () => {
    const stored = { version: 1 as const, identifier: 'boss@qq.com', password: 'hunter2!' }
    const accountCredentials = {
      read: vi.fn(async () => stored),
      save: vi.fn(async () => undefined),
      clear: vi.fn(async () => undefined),
    }
    const { dispose } = register(undefined, undefined, undefined, undefined, accountCredentials)
    try {
      const get = electronMocks.handlers.get('account:get-remembered-login')!
      // The persisted record's version field must not cross IPC (I3-style
      // exact-DTO discipline on a channel that already carries a secret).
      await expect(get(trustedEvent())).resolves.toEqual({ identifier: 'boss@qq.com', password: 'hunter2!' })

      const set = electronMocks.handlers.get('account:set-remembered-login')!
      await expect(set(trustedEvent(), { identifier: ' boss@qq.com ', password: 'hunter2!' })).resolves.toBeUndefined()
      expect(accountCredentials.save).toHaveBeenCalledWith('boss@qq.com', 'hunter2!')
      await expect(set(trustedEvent(), null)).resolves.toBeUndefined()
      expect(accountCredentials.clear).toHaveBeenCalledTimes(1)
      await expect(set(trustedEvent(), { identifier: '', password: 'x' })).rejects.toThrow()
      await expect(set(trustedEvent(), { identifier: 'a', password: '' })).rejects.toThrow('密码格式错误')
    } finally {
      dispose()
    }
  })

  it('degrades the remembered login to null and drops writes when no credential store is injected', async () => {
    const { dispose } = register()
    try {
      await expect(electronMocks.handlers.get('account:get-remembered-login')!(trustedEvent())).resolves.toBeNull()
      await expect(
        electronMocks.handlers.get('account:set-remembered-login')!(trustedEvent(), { identifier: 'a', password: 'b' }),
      ).resolves.toBeUndefined()
    } finally {
      dispose()
    }
  })

  it('awaits accountSessionReady before reading session state, so a slow startup restore is never missed by the first query', async () => {
    let resolveReady: () => void = () => {}
    const accountSessionReady = new Promise<void>((resolve) => { resolveReady = resolve })
    const accountService = accountServiceStub()
    const restoredAccount = {
      userId: 7,
      username: 'restored-user',
      group: null,
      role: null,
      quota: null,
      usedQuota: null,
    }
    // Starts out reporting signed-out, as the shared client does before
    // main.ts's startup restoreActive() (realm-account-service.ts) has mutated its
    // in-memory session. Only flips to signed-in once resolveReady() below
    // fires, standing in for that restore having finished -- if the handler
    // ever regressed to reading getSessionState() *before* awaiting
    // accountSessionReady, it would observe the stale signed-out value
    // captured at call time instead and this assertion would fail.
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: false, account: null })
    const dispose = registerIpcHandlers({
      systemService: serviceStub(),
      accountService,
      paymentWindow: paymentWindowStub(),
      accountSessionReady,
      sessionsService: { list: vi.fn(), detail: vi.fn(), exportMarkdown: vi.fn(), archive: vi.fn(), restore: vi.fn() } as never,
      providerSessionsService: { list: vi.fn(), detail: vi.fn(), exportMarkdown: vi.fn() } as never,
      backupStore: { list: vi.fn(), create: vi.fn(), inspect: vi.fn(), restore: vi.fn() } as never,
      diagnosticsService: { run: vi.fn(), checkConnection: vi.fn(), checkExternalConnection: vi.fn(), exportLatest: vi.fn() },
      runtimeLog: { log: vi.fn(), exception: vi.fn(), snapshot: vi.fn(), feedbackReport: vi.fn(), clear: vi.fn(), directory: 'C:\\app-data\\logs' } as never,
      extensionService: {} as never,
      providerExtensionService: {} as never,
      urlPolicy: { rendererRoot: 'C:\\app\\dist', devServerUrl: 'http://localhost:5173' },
      previewOnboarding: false,
      externalUrlAllowlist: [],
      updaterService: updaterStub(),
      broadcastUpdate: vi.fn(),
      setWindowMode: vi.fn(),
      setWindowTheme: vi.fn(),
      openCanvasWindow: vi.fn(async () => undefined),
    })
    try {
      const handler = electronMocks.handlers.get('account:get-session')!
      const pending = handler(trustedEvent())

      vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: restoredAccount })
      resolveReady()

      await expect(pending).resolves.toEqual({ authenticated: true, account: restoredAccount })
    } finally {
      dispose()
    }
  })

  it('never blocks on a stray accountSessionReady rejection', async () => {
    const accountService = accountServiceStub()
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: false, account: null })
    const dispose = registerIpcHandlers({
      systemService: serviceStub(),
      accountService,
      paymentWindow: paymentWindowStub(),
      accountSessionReady: Promise.reject(new Error('restore blew up')),
      sessionsService: { list: vi.fn(), detail: vi.fn(), exportMarkdown: vi.fn(), archive: vi.fn(), restore: vi.fn() } as never,
      providerSessionsService: { list: vi.fn(), detail: vi.fn(), exportMarkdown: vi.fn() } as never,
      backupStore: { list: vi.fn(), create: vi.fn(), inspect: vi.fn(), restore: vi.fn() } as never,
      diagnosticsService: { run: vi.fn(), checkConnection: vi.fn(), checkExternalConnection: vi.fn(), exportLatest: vi.fn() },
      runtimeLog: { log: vi.fn(), exception: vi.fn(), snapshot: vi.fn(), feedbackReport: vi.fn(), clear: vi.fn(), directory: 'C:\\app-data\\logs' } as never,
      extensionService: {} as never,
      providerExtensionService: {} as never,
      urlPolicy: { rendererRoot: 'C:\\app\\dist', devServerUrl: 'http://localhost:5173' },
      previewOnboarding: false,
      externalUrlAllowlist: [],
      updaterService: updaterStub(),
      broadcastUpdate: vi.fn(),
      setWindowMode: vi.fn(),
      setWindowTheme: vi.fn(),
      openCanvasWindow: vi.fn(async () => undefined),
    })
    try {
      const handler = electronMocks.handlers.get('account:get-session')!
      await expect(handler(trustedEvent())).resolves.toEqual({ authenticated: false, account: null })
    } finally {
      dispose()
    }
  })
})

// The hand-written parse/validation helpers (requiredString, optionalString,
// stringArray and the parse* functions, now in electron/ipc/parsers/) are
// exercised here the same way real IPC callers reach them, so these tests
// also pin which parser each channel runs: through the registered handlers,
// asserting on the Chinese error text (I5 - all IPC input is hostile and must
// be validated) and on what gets forwarded to the mocked service layer.
describe('hand-written parse validators in ipc.ts (issue #15)', () => {
  describe('requiredString (e.g. backups:inspect id, mcp:remove name)', () => {
    it('trims and forwards a valid string', () => {
      const { extensionService } = register()
      const handler = electronMocks.handlers.get('mcp:remove')!

      expect(() => handler(trustedEvent(), '  my-server  ')).not.toThrow()
      expect(extensionService.removeMcpServer).toHaveBeenCalledWith('my-server')
    })

    it('rejects non-string values', () => {
      register()
      const handler = electronMocks.handlers.get('mcp:remove')!

      for (const bad of [42, true, null, undefined, {}, []]) {
        expect(() => handler(trustedEvent(), bad)).toThrow('MCP 名称格式错误')
      }
    })

    it('rejects an empty or whitespace-only string', () => {
      register()
      const handler = electronMocks.handlers.get('mcp:remove')!

      expect(() => handler(trustedEvent(), '')).toThrow('MCP 名称格式错误')
      expect(() => handler(trustedEvent(), '   ')).toThrow('MCP 名称格式错误')
    })

    it('rejects a string containing a null byte', () => {
      register()
      const handler = electronMocks.handlers.get('mcp:remove')!

      expect(() => handler(trustedEvent(), 'server\0name')).toThrow('MCP 名称格式错误')
    })

    it('enforces the caller-specified maximum length at the exact boundary', () => {
      register()
      const handler = electronMocks.handlers.get('mcp:remove')!

      expect(() => handler(trustedEvent(), 'a'.repeat(128))).not.toThrow()
      expect(() => handler(trustedEvent(), 'a'.repeat(129))).toThrow('MCP 名称格式错误')
    })

    it('embeds the field-specific label so different fields report different text', () => {
      register()

      expect(() => electronMocks.handlers.get('backups:inspect')!(trustedEvent(), '')).toThrow('备份 ID格式错误')
      expect(() => electronMocks.handlers.get('mcp:remove')!(trustedEvent(), '')).toThrow('MCP 名称格式错误')
    })

    it('validates the MCP name before cancelling a waiting login', () => {
      const { extensionService } = register()
      extensionService.cancelMcpLogin.mockReturnValue(true)
      const handler = electronMocks.handlers.get('mcp:cancel-login')!

      expect(handler(trustedEvent(), ' remote-server ')).toBe(true)
      expect(extensionService.cancelMcpLogin).toHaveBeenCalledWith('remote-server')
      for (const bad of [42, null, '', 'server\0name', 'a'.repeat(129)]) {
        expect(() => handler(trustedEvent(), bad)).toThrow('MCP 名称格式错误')
      }
      expect(extensionService.cancelMcpLogin).toHaveBeenCalledTimes(1)
    })
  })

  describe('optionalString (marketplaces:upgrade name)', () => {
    it('treats undefined as absent', () => {
      const { extensionService } = register()
      const handler = electronMocks.handlers.get('marketplaces:upgrade')!

      expect(() => handler(trustedEvent(), undefined)).not.toThrow()
      expect(extensionService.upgradeMarketplace).toHaveBeenCalledWith(undefined)
    })

    it('treats an empty string as absent, but rejects a whitespace-only string', () => {
      const { extensionService } = register()
      const handler = electronMocks.handlers.get('marketplaces:upgrade')!

      expect(() => handler(trustedEvent(), '')).not.toThrow()
      expect(extensionService.upgradeMarketplace).toHaveBeenCalledWith(undefined)
      expect(() => handler(trustedEvent(), '   ')).toThrow('市场名称格式错误')
    })

    it('trims and forwards a valid string', () => {
      const { extensionService } = register()
      const handler = electronMocks.handlers.get('marketplaces:upgrade')!

      expect(() => handler(trustedEvent(), '  official  ')).not.toThrow()
      expect(extensionService.upgradeMarketplace).toHaveBeenCalledWith('official')
    })

    it('rejects a non-string, non-undefined value', () => {
      register()
      const handler = electronMocks.handlers.get('marketplaces:upgrade')!

      expect(() => handler(trustedEvent(), 42)).toThrow('市场名称格式错误')
      expect(() => handler(trustedEvent(), null)).toThrow('市场名称格式错误')
    })

    it('rejects a value exceeding the configured maximum length', () => {
      register()
      const handler = electronMocks.handlers.get('marketplaces:upgrade')!

      expect(() => handler(trustedEvent(), 'a'.repeat(257))).toThrow('市场名称格式错误')
    })
  })

  describe('array arguments (mcp:add args, marketplaces:add sparse)', () => {
    it('defaults to an empty array when the field is omitted', () => {
      const { extensionService } = register()
      const handler = electronMocks.handlers.get('mcp:add')!

      expect(() => handler(trustedEvent(), { type: 'stdio', name: 'srv', command: 'node' })).not.toThrow()
      expect(extensionService.addMcpServer).toHaveBeenCalledWith(expect.objectContaining({ args: [] }))
    })

    it('rejects a non-array value, including null', () => {
      register()
      const handler = electronMocks.handlers.get('mcp:add')!

      for (const bad of ['not-an-array', 42, {}, null]) {
        expect(() => handler(trustedEvent(), {
          type: 'stdio', name: 'srv', command: 'node', args: bad,
        })).toThrow('MCP 参数格式错误')
      }
    })

    it('rejects an array exceeding the maximum item count at the exact boundary', () => {
      register()
      const handler = electronMocks.handlers.get('mcp:add')!
      const atLimit = Array.from({ length: 128 }, (_, i) => `arg${i}`)
      const overLimit = Array.from({ length: 129 }, (_, i) => `arg${i}`)

      expect(() => handler(trustedEvent(), { type: 'stdio', name: 'srv', command: 'node', args: atLimit })).not.toThrow()
      expect(() => handler(trustedEvent(), { type: 'stdio', name: 'srv', command: 'node', args: overLimit })).toThrow('MCP 参数格式错误')
    })

    it('rejects an array containing a non-string entry', () => {
      register()
      const handler = electronMocks.handlers.get('mcp:add')!

      expect(() => handler(trustedEvent(), {
        type: 'stdio', name: 'srv', command: 'node', args: ['ok', 42],
      })).toThrow('MCP 参数格式错误')
    })

    it('accepts a valid array of strings unchanged', () => {
      const { extensionService } = register()
      const handler = electronMocks.handlers.get('mcp:add')!

      expect(() => handler(trustedEvent(), {
        type: 'stdio', name: 'srv', command: 'node', args: ['--flag', 'value'],
      })).not.toThrow()
      expect(extensionService.addMcpServer).toHaveBeenCalledWith(expect.objectContaining({ args: ['--flag', 'value'] }))
    })
  })

  describe('parseSettingsUpdate (settings:save)', () => {
    it('accepts the restart hint switch and rejects anything but a boolean', async () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('settings:save')!
      await handler(trustedEvent(), { version: 2, toolRouteRestartHints: false })
      expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, toolRouteRestartHints: false })
      vi.mocked(service.updateStoredConfig).mockClear()
      await expect(handler(trustedEvent(), { version: 2, toolRouteRestartHints: 'off' })).rejects.toThrow('换线路提醒设置')
      expect(service.updateStoredConfig).not.toHaveBeenCalled()
    })

    it.each([
      { solov: 'primary' as const },
      { solov: 'direct' as const },
      { solov: 'auto' as const },
      { 'solov-api': 'primary' as const },
      { 'solov-api': 'direct' as const },
      { solov: 'auto' as const, 'solov-api': 'auto' as const },
    ])('accepts a registered endpoint selection: %j', async (relayEndpointIds) => {
      const { service } = register()
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), { version: 2, relayEndpointIds }))
        .resolves.toMatchObject({ relayEndpointIds })
      expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, relayEndpointIds })
    })

    it.each([
      null,
      [],
      'https://xm-direct.solov.cc',
      { unknown: 'primary' },
      { solov: 'https://other.example/v1' },
      { solov: 'DIRECT' },
      { solov: 'Auto' },
      { 'solov-api': 'backup' },
      { sub2api: 'auto' },
    ])('rejects unsupported endpoint settings before persistence: %j', async (relayEndpointIds) => {
      const { service } = register()
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), { version: 2, relayEndpointIds })).rejects.toThrow(/连接线路/)
      expect(service.updateStoredConfig).not.toHaveBeenCalled()
    })

    it('preserves the other site and the active startup lines when saving a pending choice', async () => {
      const service = serviceStub()
      const active: NonNullable<AppSettings['activeRelayEndpointIds']> = { solov: 'primary', 'solov-api': 'primary' }
      const stored: AppSettings = { ...stubStoredConfig, relayEndpointIds: { 'solov-api': 'primary' }, activeRelayEndpointIds: active }
      vi.mocked(service.readStoredConfig).mockReturnValue(stored)
      vi.mocked(service.updateStoredConfig).mockImplementation(async (update) => ({
        ...mergeAppSettings(stored, update), activeRelayEndpointIds: active,
      }))
      register(service)
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), { version: 2, relayEndpointIds: { solov: 'direct' } }))
        .resolves.toMatchObject({
          relayEndpointIds: { solov: 'direct', 'solov-api': 'primary' }, activeRelayEndpointIds: active,
        })
      expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, relayEndpointIds: { solov: 'direct' } })
    })

    it('drops the live route lines a renderer echoes back instead of persisting them', async () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), {
        version: 2, theme: 'light',
        relayRouteLines: { solov: { line: 'direct', settled: true }, 'solov-api': { line: 'primary', settled: false } },
      })).resolves.toBeDefined()
      expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, theme: 'light' })
    })

    it('accepts an unchanged legacy runtime snapshot echo without persisting it', async () => {
      const service = serviceStub()
      const active: NonNullable<AppSettings['activeRelayEndpointIds']> = { solov: 'direct', 'solov-api': 'primary' }
      const stored: AppSettings = { ...stubStoredConfig, activeRelayEndpointIds: active }
      vi.mocked(service.readStoredConfig).mockReturnValue(stored)
      vi.mocked(service.updateStoredConfig).mockImplementation(async (update) => ({
        ...mergeAppSettings(stored, update), activeRelayEndpointIds: active,
      }))
      register(service)
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), {
        ...stored, theme: 'light', activeRelayEndpointIds: { 'solov-api': 'primary', solov: 'direct' },
      })).resolves.toMatchObject({ theme: 'light', activeRelayEndpointIds: active })
      expect(service.updateStoredConfig).toHaveBeenCalledWith({
        version: 2, workspace: stored.workspace, theme: 'light',
        checkUpdatesOnStartup: true, runDiagnosticsOnStartup: false,
      })
    })

    it.each([
      null,
      [],
      'https://xm-direct.solov.cc',
      { solov: 'direct', 'solov-api': 'primary' },
      { solov: 'primary' },
      { solov: 'primary', unknown: 'primary' },
      { solov: 'https://other.example/v1', 'solov-api': 'primary' },
      { solov: 'primary', 'solov-api': 'direct' },
    ])('rejects a changed or malformed runtime endpoint snapshot: %j', async (activeRelayEndpointIds) => {
      const service = serviceStub()
      vi.mocked(service.readStoredConfig).mockReturnValue({
        ...stubStoredConfig, activeRelayEndpointIds: { solov: 'primary', 'solov-api': 'primary' },
      })
      register(service)
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), { version: 2, activeRelayEndpointIds })).rejects.toThrow('当前连接线路只读')
      expect(service.updateStoredConfig).not.toHaveBeenCalled()
    })

    it('rejects a runtime endpoint echo when the service has no matching snapshot', async () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), {
        version: 2, activeRelayEndpointIds: { solov: 'primary', 'solov-api': 'primary' },
      })).rejects.toThrow('当前连接线路只读')
      expect(service.updateStoredConfig).not.toHaveBeenCalled()
    })

    it('persists appearance updates without replacing unrelated settings', async () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('settings:save')!
      const patch = { version: 2, uiSkin: 'mist', reducedMotion: true, largeText: true, uiScale: '90', closeBehavior: 'tray' }
      await expect(handler(trustedEvent(), patch)).resolves.toMatchObject({
        workspace: nativeFolder('C:\\workspace'), uiSkin: 'mist', reducedMotion: true, largeText: true, uiScale: '90', closeBehavior: 'tray',
      })
      expect(service.updateStoredConfig).toHaveBeenCalledWith(patch)
    })

    it.each([
      { uiSkin: ['mist'] }, { uiSkin: 'unknown' }, { uiScale: 90 }, { uiScale: '500' },
      { closeBehavior: 'hide-anywhere' }, { reducedMotion: 'true' }, { largeText: 1 },
      { windowState: { bounds: { x: 0, y: 0, width: -1, height: 600 }, maximized: false } },
    ])('rejects malformed appearance and window updates before persistence: %j', async (fields) => {
      const { service } = register()
      const handler = electronMocks.handlers.get('settings:save')!
      await expect(handler(trustedEvent(), { version: 2, ...fields })).rejects.toThrow()
      expect(service.updateStoredConfig).not.toHaveBeenCalled()
    })

    it('carries the crash reporting notice marker and rejects a non-boolean one', async () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('settings:save')!

      await handler(trustedEvent(), { version: 2, crashReportingNoticeShown: true, crashReporting: false })
      expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, crashReportingNoticeShown: true, crashReporting: false })
      vi.mocked(service.updateStoredConfig).mockClear()
      await expect(handler(trustedEvent(), { version: 2, crashReportingNoticeShown: 'yes' })).rejects.toThrow('错误报告告知记录')
      expect(service.updateStoredConfig).not.toHaveBeenCalled()
    })

    it('carries the usage stats notice marker and rejects a non-boolean one', async () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('settings:save')!

      await handler(trustedEvent(), { version: 2, usageStatsNoticeShown: true })
      expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, usageStatsNoticeShown: true })
      vi.mocked(service.updateStoredConfig).mockClear()
      await expect(handler(trustedEvent(), { version: 2, usageStatsNoticeShown: 1 })).rejects.toThrow('使用统计告知记录')
      expect(service.updateStoredConfig).not.toHaveBeenCalled()
    })

    it('carries the crash-reporting preference through in both directions', async () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), { version: 2, crashReporting: false }))
        .resolves.toMatchObject({ crashReporting: false })
      expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, crashReporting: false })
      await expect(handler(trustedEvent(), { version: 2, crashReporting: true }))
        .resolves.not.toHaveProperty('crashReporting')
    })

    it('rejects a crash-reporting value that is not a boolean', async () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), { version: 2, crashReporting: 'off' })).rejects.toThrow()
      expect(service.updateStoredConfig).not.toHaveBeenCalled()
    })

    it('accepts a fully valid settings payload and trims the workspace', async () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), {
        version: 2,
        workspace: `  ${nativeFolder('D:\\workspace')}  `,
        theme: 'light',
        checkUpdatesOnStartup: true,
        runDiagnosticsOnStartup: false,
      })).resolves.toEqual({
        version: 2,
        workspace: nativeFolder('D:\\workspace'),
        theme: 'light',
        uiSkin: 'mist',
        checkUpdatesOnStartup: true,
        runDiagnosticsOnStartup: false,
      })
      expect(service.updateStoredConfig).toHaveBeenCalledWith(expect.objectContaining({ workspace: nativeFolder('D:\\workspace') }))
    })

    // 存下一个相对路径，下次不带目录打开时就拿它去用了，「这个文件夹不建议打开」那一问认不出来。
    it('rejects a workspace that is not a full path before persisting anything', async () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('settings:save')!

      for (const workspace of ['.', 'projects', '~/projects']) {
        await expect(handler(trustedEvent(), { version: 2, workspace, theme: 'light' })).rejects.toThrow('项目文件夹路径格式错误')
      }
      expect(service.updateStoredConfig).not.toHaveBeenCalled()
    })

    // 设置页「更换」选到存密钥的文件夹、点了「仍然打开」：选择器那边不记，这里也不能照存。
    it('keeps the stored folder instead of remembering one that asks every time, like the picker does', async () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('settings:save')!

      for (const folder of ['.claude', '.codex']) {
        await expect(handler(trustedEvent(), { version: 2, workspace: path.join(os.homedir(), folder), theme: 'light' }))
          .resolves.toMatchObject({ workspace: stubStoredConfig.workspace, theme: 'light' })
      }
      expect(service.updateStoredConfig).toHaveBeenCalledTimes(2)
      expect(service.updateStoredConfig).toHaveBeenNthCalledWith(1, { version: 2, theme: 'light' })
      expect(service.updateStoredConfig).toHaveBeenNthCalledWith(2, { version: 2, theme: 'light' })
    })

    it('still remembers a folder that only asks once, like the picker does', async () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('settings:save')!
      const desktop = path.join(os.homedir(), 'Desktop')

      await expect(handler(trustedEvent(), { version: 2, workspace: desktop })).resolves.toMatchObject({ workspace: desktop })
      expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, workspace: desktop })
    })

    // 0.2.25 总单 Q1：设置页「更换」只能说「是设置页换的」，是哪一刻由主进程记。
    it('stamps a folder the settings page chose with the host clock, never the renderer\'s', async () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('settings:save')!
      const desktop = path.join(os.homedir(), 'Desktop')
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
      try {
        await expect(handler(trustedEvent(), { version: 2, workspace: desktop, workspaceChosen: true, workspaceChosenAt: 42 }))
          .resolves.toMatchObject({ workspace: desktop, workspaceChosenAt: 1_700_000_000_000 })
        expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, workspace: desktop, workspaceChosenAt: 1_700_000_000_000 })
      } finally {
        now.mockRestore()
      }
    })

    it('does not stamp a folder save that did not come from the settings page choice', async () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('settings:save')!
      const desktop = path.join(os.homedir(), 'Desktop')

      // The frozen legacy renderer echoes the whole record, workspace and stored time included.
      await handler(trustedEvent(), { version: 2, workspace: desktop, workspaceChosenAt: 42, theme: 'light' })
      expect(service.updateStoredConfig).toHaveBeenLastCalledWith({ version: 2, workspace: desktop, theme: 'light' })
      // The marker alone, without a folder, means nothing.
      await handler(trustedEvent(), { version: 2, workspaceChosen: true, theme: 'light' })
      expect(service.updateStoredConfig).toHaveBeenLastCalledWith({ version: 2, theme: 'light' })
      await handler(trustedEvent(), { version: 2, workspace: desktop, workspaceChosen: false })
      expect(service.updateStoredConfig).toHaveBeenLastCalledWith({ version: 2, workspace: desktop })
      await expect(handler(trustedEvent(), { version: 2, workspace: desktop, workspaceChosen: 'yes' })).rejects.toThrow('项目文件夹设置')
    })

    it('does not stamp a chosen folder that is not remembered, like the picker does', async () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), { version: 2, workspace: path.join(os.homedir(), '.codex'), workspaceChosen: true }))
        .resolves.toMatchObject({ workspace: stubStoredConfig.workspace })
      expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2 })
    })

    it('accepts a narrow single-field update and merges it over the stored record (①栏11)', async () => {
      // Regression for the stale-whole-record race: the sidebar "更多" toggle
      // now sends ONLY its own field, so an in-flight full save can no longer
      // be reverted by it (and vice versa) regardless of landing order.
      const { service } = register()
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), {
        version: 2,
        sidebarMoreExpanded: true,
      })).resolves.toEqual({
        version: 2,
        workspace: nativeFolder('C:\\workspace'),
        theme: 'dark',
        uiSkin: 'mist',
        checkUpdatesOnStartup: true,
        runDiagnosticsOnStartup: false,
        sidebarMoreExpanded: true,
      })
      expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, sidebarMoreExpanded: true })
    })

    it('keeps the stored relaySiteId when an update does not mention it', async () => {
      const service = serviceStub()
      vi.mocked(service.updateStoredConfig).mockImplementation(async (update) =>
        mergeAppSettings({ ...stubStoredConfig, relaySiteId: 'solov-api' }, update))
      register(service)
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), {
        version: 2,
        theme: 'light',
      })).resolves.toEqual(expect.objectContaining({ relaySiteId: 'solov-api', theme: 'light' }))
      expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, theme: 'light' })
    })

    it('forwards mirrorPolicy auto as the explicit clear marker (absent must mean keep)', async () => {
      const service = serviceStub()
      vi.mocked(service.updateStoredConfig).mockImplementation(async (update) =>
        mergeAppSettings({ ...stubStoredConfig, mirrorPolicy: 'official-first' }, update))
      register(service)
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), {
        version: 2,
        mirrorPolicy: 'auto',
      })).resolves.not.toHaveProperty('mirrorPolicy')
      expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, mirrorPolicy: 'auto' })
    })

    it('round-trips a known relaySiteId through settings:save (persisted and echoed back)', async () => {
      // Regression: parseSettings used to rebuild the object without
      // relaySiteId, so the renderer's own save silently reset the site
      // choice to the default -- the app-settings round-trip tests never
      // caught it because they bypass this IPC hop entirely.
      const { service } = register()
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), {
        version: 2,
        workspace: nativeFolder('D:\\workspace'),
        theme: 'light',
        checkUpdatesOnStartup: true,
        runDiagnosticsOnStartup: false,
        relaySiteId: 'solov',
      })).resolves.toEqual(expect.objectContaining({ relaySiteId: 'solov' }))
      expect(service.updateStoredConfig).toHaveBeenCalledWith(expect.objectContaining({ relaySiteId: 'solov' }))
    })

    it('round-trips the non-default relaySiteId through settings:save too, not just the default solov site', async () => {
      // W3b: relay-sites.ts grew a second entry (731db23); this pins that
      // parseSettingsUpdate/updateStoredConfig accept it end to end through the
      // same real IPC handler as the 'solov' regression test above, not just
      // the one entry that happened to also be the registry's default id.
      // Retargeted from the retired 'sub2api' alias to the api site in D-10.
      const { service } = register()
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), {
        version: 2,
        workspace: nativeFolder('D:\\workspace'),
        theme: 'light',
        checkUpdatesOnStartup: true,
        runDiagnosticsOnStartup: false,
        relaySiteId: 'solov-api',
      })).resolves.toEqual(expect.objectContaining({ relaySiteId: 'solov-api' }))
      expect(service.updateStoredConfig).toHaveBeenCalledWith(expect.objectContaining({ relaySiteId: 'solov-api' }))
    })

    it('drops an unknown relaySiteId instead of failing the whole save', async () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('settings:save')!

      const saved = await handler(trustedEvent(), {
        version: 2,
        workspace: nativeFolder('D:\\workspace'),
        theme: 'light',
        checkUpdatesOnStartup: true,
        runDiagnosticsOnStartup: false,
        relaySiteId: 'not-a-real-site',
      }) as Record<string, unknown>
      expect(saved.relaySiteId).toBeUndefined()
      expect(service.updateStoredConfig).toHaveBeenCalledWith(expect.not.objectContaining({ relaySiteId: expect.anything() }))
    })

    it('round-trips a pinned mirrorPolicy and degrades unknown values to keep-the-stored-policy (2.4)', async () => {
      // The stub merges against a base that already pins 'official-first' so
      // this test documents the real keep-persisted degrade contract: an
      // unknown policy string is dropped from the update (never forwarded)
      // and the stored pin therefore survives in the echoed record -- it is
      // NOT reset to auto the way the old whole-record parser did.
      const service = serviceStub()
      vi.mocked(service.updateStoredConfig).mockImplementation(async (update) =>
        mergeAppSettings({ ...stubStoredConfig, mirrorPolicy: 'official-first' }, update))
      register(service)
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), {
        version: 2,
        workspace: nativeFolder('D:\\workspace'),
        theme: 'light',
        checkUpdatesOnStartup: true,
        runDiagnosticsOnStartup: false,
        mirrorPolicy: 'official-first',
      })).resolves.toEqual(expect.objectContaining({ mirrorPolicy: 'official-first' }))
      expect(service.updateStoredConfig).toHaveBeenCalledWith(expect.objectContaining({ mirrorPolicy: 'official-first' }))

      await expect(handler(trustedEvent(), {
        version: 2,
        workspace: nativeFolder('D:\\workspace'),
        theme: 'light',
        checkUpdatesOnStartup: true,
        runDiagnosticsOnStartup: false,
        mirrorPolicy: 'fastest-first',
      })).resolves.toEqual(expect.objectContaining({ mirrorPolicy: 'official-first' }))
      expect(service.updateStoredConfig).toHaveBeenLastCalledWith(expect.not.objectContaining({ mirrorPolicy: expect.anything() }))
    })

    it('rejects a non-record payload', async () => {
      register()
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), null)).rejects.toThrow('设置格式错误')
      await expect(handler(trustedEvent(), 'settings')).rejects.toThrow('设置格式错误')
      await expect(handler(trustedEvent(), [])).rejects.toThrow('设置格式错误')
    })

    it('rejects a version other than 2', async () => {
      register()
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), {
        version: 1,
        workspace: nativeFolder('D:\\workspace'),
        theme: 'light',
        checkUpdatesOnStartup: true,
        runDiagnosticsOnStartup: false,
      })).rejects.toThrow('设置格式错误')
    })

    it('rejects an invalid theme', async () => {
      register()
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), {
        version: 2,
        workspace: nativeFolder('D:\\workspace'),
        theme: 'blue',
        checkUpdatesOnStartup: true,
        runDiagnosticsOnStartup: false,
      })).rejects.toThrow('主题格式错误')
    })

    it('rejects non-boolean checkUpdatesOnStartup/runDiagnosticsOnStartup flags', async () => {
      register()
      const handler = electronMocks.handlers.get('settings:save')!
      const base = { version: 2, workspace: nativeFolder('D:\\workspace'), theme: 'dark' as const }

      await expect(handler(trustedEvent(), {
        ...base, checkUpdatesOnStartup: 'yes', runDiagnosticsOnStartup: false,
      })).rejects.toThrow('设置格式错误')
      await expect(handler(trustedEvent(), {
        ...base, checkUpdatesOnStartup: true, runDiagnosticsOnStartup: 1,
      })).rejects.toThrow('设置格式错误')
    })

    it('rejects an invalid workspace', async () => {
      register()
      const handler = electronMocks.handlers.get('settings:save')!
      const base = { version: 2, theme: 'dark' as const, checkUpdatesOnStartup: true, runDiagnosticsOnStartup: false }

      await expect(handler(trustedEvent(), { ...base, workspace: '' })).rejects.toThrow('项目文件夹路径格式错误')
      await expect(handler(trustedEvent(), { ...base, workspace: 'x'.repeat(32_768) })).rejects.toThrow('项目文件夹路径格式错误')
      await expect(handler(trustedEvent(), { ...base, workspace: 42 })).rejects.toThrow('项目文件夹路径格式错误')
    })

    it('ignores unknown extra fields without forwarding them', async () => {
      register()
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), {
        version: 2,
        workspace: nativeFolder('D:\\workspace'),
        theme: 'dark',
        checkUpdatesOnStartup: true,
        runDiagnosticsOnStartup: false,
        unexpectedField: 'should be ignored',
      })).resolves.not.toHaveProperty('unexpectedField')
    })

    it('omits sidebarMoreExpanded when absent, preserving pre-#67 behavior', async () => {
      register()
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), {
        version: 2,
        workspace: nativeFolder('D:\\workspace'),
        theme: 'dark',
        checkUpdatesOnStartup: true,
        runDiagnosticsOnStartup: false,
      })).resolves.not.toHaveProperty('sidebarMoreExpanded')
    })

    it('accepts and forwards an explicit sidebarMoreExpanded flag', async () => {
      register()
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), {
        version: 2,
        workspace: nativeFolder('D:\\workspace'),
        theme: 'dark',
        checkUpdatesOnStartup: true,
        runDiagnosticsOnStartup: false,
        sidebarMoreExpanded: true,
      })).resolves.toMatchObject({ sidebarMoreExpanded: true })
    })

    it('drops an explicit sidebarMoreExpanded: false back to the omitted default', async () => {
      register()
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), {
        version: 2,
        workspace: nativeFolder('D:\\workspace'),
        theme: 'dark',
        checkUpdatesOnStartup: true,
        runDiagnosticsOnStartup: false,
        sidebarMoreExpanded: false,
      })).resolves.not.toHaveProperty('sidebarMoreExpanded')
    })

    it('rejects a non-boolean sidebarMoreExpanded', async () => {
      register()
      const handler = electronMocks.handlers.get('settings:save')!

      await expect(handler(trustedEvent(), {
        version: 2,
        workspace: nativeFolder('D:\\workspace'),
        theme: 'dark',
        checkUpdatesOnStartup: true,
        runDiagnosticsOnStartup: false,
        sidebarMoreExpanded: 'yes',
      })).rejects.toThrow('侧边栏展开状态格式错误')
    })
  })

  describe('parseMcpInput (mcp:add)', () => {
    it('accepts a valid stdio definition, trimming the name and env key', () => {
      const { extensionService } = register()
      const handler = electronMocks.handlers.get('mcp:add')!

      expect(() => handler(trustedEvent(), {
        type: 'stdio',
        name: '  My Server  ',
        command: 'node',
        args: ['server.js', '--flag'],
        env: { '  FOO  ': 'bar value' },
      })).not.toThrow()
      expect(extensionService.addMcpServer).toHaveBeenCalledWith({
        type: 'stdio',
        name: 'My Server',
        command: 'node',
        args: ['server.js', '--flag'],
        env: { FOO: 'bar value' },
      })
    })

    it('accepts a valid http definition with optional fields omitted', () => {
      const { extensionService } = register()
      const handler = electronMocks.handlers.get('mcp:add')!

      expect(() => handler(trustedEvent(), { type: 'http', name: 'Remote', url: 'https://example.com/mcp' })).not.toThrow()
      expect(extensionService.addMcpServer).toHaveBeenCalledWith({
        type: 'http',
        name: 'Remote',
        url: 'https://example.com/mcp',
        bearerTokenEnvVar: undefined,
        oauthClientId: undefined,
        oauthResource: undefined,
      })
    })

    it('rejects a non-record payload', () => {
      register()
      const handler = electronMocks.handlers.get('mcp:add')!

      expect(() => handler(trustedEvent(), 'not-an-object')).toThrow('MCP 配置格式错误')
      expect(() => handler(trustedEvent(), null)).toThrow('MCP 配置格式错误')
    })

    it('rejects a missing or invalid name before the type is even checked', () => {
      register()
      const handler = electronMocks.handlers.get('mcp:add')!

      expect(() => handler(trustedEvent(), { type: 'http', url: 'https://example.com' })).toThrow('MCP 名称格式错误')
      expect(() => handler(trustedEvent(), { type: 'http', name: '', url: 'https://example.com' })).toThrow('MCP 名称格式错误')
    })

    it('rejects an unrecognized type', () => {
      register()
      const handler = electronMocks.handlers.get('mcp:add')!

      expect(() => handler(trustedEvent(), { type: 'websocket', name: 'srv' })).toThrow('MCP 类型错误')
      expect(() => handler(trustedEvent(), { name: 'srv' })).toThrow('MCP 类型错误')
    })

    it('rejects a stdio env value that is not a record', () => {
      register()
      const handler = electronMocks.handlers.get('mcp:add')!

      expect(() => handler(trustedEvent(), {
        type: 'stdio', name: 'srv', command: 'node', env: 'not-an-object',
      })).toThrow('MCP 环境变量格式错误')
      expect(() => handler(trustedEvent(), {
        type: 'stdio', name: 'srv', command: 'node', env: null,
      })).toThrow('MCP 环境变量格式错误')
    })

    it('rejects a stdio env entry that is not a string or exceeds the length limit', () => {
      register()
      const handler = electronMocks.handlers.get('mcp:add')!

      expect(() => handler(trustedEvent(), {
        type: 'stdio', name: 'srv', command: 'node', env: { FOO: 42 },
      })).toThrow('MCP 环境变量格式错误')
      expect(() => handler(trustedEvent(), {
        type: 'stdio', name: 'srv', command: 'node', env: { FOO: 'x'.repeat(4_097) },
      })).toThrow('MCP 环境变量格式错误')
    })

    it('accepts a stdio env with exactly 128 entries at the boundary', () => {
      const { extensionService } = register()
      const handler = electronMocks.handlers.get('mcp:add')!
      const env = Object.fromEntries(Array.from({ length: 128 }, (_, i) => [`VAR_${i}`, 'value']))

      expect(() => handler(trustedEvent(), {
        type: 'stdio', name: 'srv', command: 'node', env,
      })).not.toThrow()
      expect(extensionService.addMcpServer).toHaveBeenCalledWith(expect.objectContaining({
        env: expect.objectContaining({ VAR_0: 'value', VAR_127: 'value' }),
      }))
    })

    it('rejects a stdio env with more than 128 entries', () => {
      register()
      const handler = electronMocks.handlers.get('mcp:add')!
      const env = Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`VAR_${i}`, 'value']))

      expect(() => handler(trustedEvent(), {
        type: 'stdio', name: 'srv', command: 'node', env,
      })).toThrow('MCP 环境变量数量过多')
    })

    it('rejects a stdio env key that is invalid', () => {
      register()
      const handler = electronMocks.handlers.get('mcp:add')!

      expect(() => handler(trustedEvent(), {
        type: 'stdio', name: 'srv', command: 'node', env: { '': 'value' },
      })).toThrow('环境变量名格式错误')
    })

    it('rejects a missing or invalid stdio command', () => {
      register()
      const handler = electronMocks.handlers.get('mcp:add')!

      expect(() => handler(trustedEvent(), { type: 'stdio', name: 'srv' })).toThrow('MCP 命令格式错误')
      expect(() => handler(trustedEvent(), { type: 'stdio', name: 'srv', command: '   ' })).toThrow('MCP 命令格式错误')
    })

    it('rejects a missing or invalid http url', () => {
      register()
      const handler = electronMocks.handlers.get('mcp:add')!

      expect(() => handler(trustedEvent(), { type: 'http', name: 'srv' })).toThrow('MCP 地址格式错误')
    })

    it('rejects an oversized bearerTokenEnvVar', () => {
      register()
      const handler = electronMocks.handlers.get('mcp:add')!

      expect(() => handler(trustedEvent(), {
        type: 'http',
        name: 'srv',
        url: 'https://example.com',
        bearerTokenEnvVar: 'x'.repeat(129),
      })).toThrow('Bearer Token 环境变量名格式错误')
    })

    it('treats an empty optional oauthClientId as absent rather than rejecting it', () => {
      const { extensionService } = register()
      const handler = electronMocks.handlers.get('mcp:add')!

      expect(() => handler(trustedEvent(), {
        type: 'http',
        name: 'srv',
        url: 'https://example.com',
        oauthClientId: '',
      })).not.toThrow()
      expect(extensionService.addMcpServer).toHaveBeenCalledWith(expect.objectContaining({ oauthClientId: undefined }))
    })
  })

  describe('parseMarketplaceInput (marketplaces:add)', () => {
    it('accepts a valid marketplace payload', () => {
      const { extensionService } = register()
      const handler = electronMocks.handlers.get('marketplaces:add')!

      expect(() => handler(trustedEvent(), {
        source: 'github:acme/repo',
        ref: 'main',
        sparse: ['plugins/a', 'plugins/b'],
      })).not.toThrow()
      expect(extensionService.addMarketplace).toHaveBeenCalledWith({
        source: 'github:acme/repo',
        ref: 'main',
        sparse: ['plugins/a', 'plugins/b'],
      })
    })

    it('defaults ref and sparse when omitted', () => {
      const { extensionService } = register()
      const handler = electronMocks.handlers.get('marketplaces:add')!

      expect(() => handler(trustedEvent(), { source: 'github:acme/repo' })).not.toThrow()
      expect(extensionService.addMarketplace).toHaveBeenCalledWith({
        source: 'github:acme/repo',
        ref: undefined,
        sparse: [],
      })
    })

    it('rejects a non-record payload', () => {
      register()
      const handler = electronMocks.handlers.get('marketplaces:add')!

      expect(() => handler(trustedEvent(), 'source-only')).toThrow('市场配置格式错误')
      expect(() => handler(trustedEvent(), ['github:acme/repo'])).toThrow('市场配置格式错误')
    })

    it('rejects a missing or invalid source', () => {
      register()
      const handler = electronMocks.handlers.get('marketplaces:add')!

      expect(() => handler(trustedEvent(), {})).toThrow('市场来源格式错误')
      expect(() => handler(trustedEvent(), { source: 123 })).toThrow('市场来源格式错误')
    })

    it('rejects an oversized ref', () => {
      register()
      const handler = electronMocks.handlers.get('marketplaces:add')!

      expect(() => handler(trustedEvent(), { source: 'github:acme/repo', ref: 'x'.repeat(257) })).toThrow('Git Ref格式错误')
    })

    it('rejects a sparse value that is not an array', () => {
      register()
      const handler = electronMocks.handlers.get('marketplaces:add')!

      expect(() => handler(trustedEvent(), { source: 'github:acme/repo', sparse: 'plugins/a' })).toThrow('Sparse 路径格式错误')
    })

    it('rejects a sparse array exceeding the item limit', () => {
      register()
      const handler = electronMocks.handlers.get('marketplaces:add')!
      const overLimit = Array.from({ length: 129 }, (_, i) => `path/${i}`)

      expect(() => handler(trustedEvent(), { source: 'github:acme/repo', sparse: overLimit })).toThrow('Sparse 路径格式错误')
    })

    it('rejects a sparse array containing a non-string entry', () => {
      register()
      const handler = electronMocks.handlers.get('marketplaces:add')!

      expect(() => handler(trustedEvent(), { source: 'github:acme/repo', sparse: ['ok', null] })).toThrow('Sparse 路径格式错误')
    })
  })

  describe('parseSkillInput (skills:import)', () => {
    it('accepts a valid sourcePath without a scope', () => {
      const { extensionService } = register()
      const handler = electronMocks.handlers.get('skills:import')!

      expect(() => handler(trustedEvent(), { sourcePath: 'C:\\skills\\my-skill' })).not.toThrow()
      expect(extensionService.importSkill).toHaveBeenCalledWith({ sourcePath: 'C:\\skills\\my-skill', scope: undefined })
    })

    it('accepts valid scope values', () => {
      const { extensionService } = register()
      const handler = electronMocks.handlers.get('skills:import')!

      expect(() => handler(trustedEvent(), { sourcePath: 'C:\\skills\\a', scope: 'user' })).not.toThrow()
      expect(() => handler(trustedEvent(), { sourcePath: 'C:\\skills\\b', scope: 'repo' })).not.toThrow()
      expect(extensionService.importSkill).toHaveBeenNthCalledWith(1, { sourcePath: 'C:\\skills\\a', scope: 'user' })
      expect(extensionService.importSkill).toHaveBeenNthCalledWith(2, { sourcePath: 'C:\\skills\\b', scope: 'repo' })
    })

    it('rejects a non-record payload', () => {
      register()
      const handler = electronMocks.handlers.get('skills:import')!

      expect(() => handler(trustedEvent(), 'C:\\skills\\a')).toThrow('Skill 导入格式错误')
    })

    it('rejects an invalid scope value', () => {
      register()
      const handler = electronMocks.handlers.get('skills:import')!

      expect(() => handler(trustedEvent(), { sourcePath: 'C:\\skills\\a', scope: 'global' })).toThrow('Skill 范围格式错误')
    })

    it('rejects a missing or invalid sourcePath', () => {
      register()
      const handler = electronMocks.handlers.get('skills:import')!

      expect(() => handler(trustedEvent(), {})).toThrow('Skill 路径格式错误')
      expect(() => handler(trustedEvent(), { sourcePath: '' })).toThrow('Skill 路径格式错误')
    })

    it('rejects an oversized sourcePath', () => {
      register()
      const handler = electronMocks.handlers.get('skills:import')!

      expect(() => handler(trustedEvent(), { sourcePath: 'C:\\'.padEnd(32_768, 'a') })).toThrow('Skill 路径格式错误')
    })
  })

  describe('skills:discard-archives', () => {
    it('removes the unpacked copies in the folder main chose and ignores whatever the renderer sends', async () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-skill-archives-ipc-'))
      try {
        const unpacked = path.join(directory, '0b5f7c8e-1d2a-4c3b-9e8f-7a6b5c4d3e2f')
        fs.mkdirSync(path.join(unpacked, 'pdf-helper'), { recursive: true })
        fs.writeFileSync(path.join(unpacked, 'pdf-helper', 'SKILL.md'), '---\nname: pdf-helper\n---\n')
        fs.writeFileSync(path.join(directory, 'keep.txt'), 'not ours')
        register(serviceStub(), undefined, undefined, undefined, undefined, undefined, {}, { skillArchiveDirectory: directory })

        await electronMocks.handlers.get('skills:discard-archives')!(trustedEvent(), '../../', os.homedir())

        expect(fs.readdirSync(directory)).toEqual(['keep.txt'])
      } finally { fs.rmSync(directory, { recursive: true, force: true }) }
    })

    it('does nothing when archive import has no folder to unpack into', async () => {
      register()

      await expect(electronMocks.handlers.get('skills:discard-archives')!(trustedEvent())).resolves.toBeUndefined()
    })
  })

  // 同类对比 备选 5：「也装到别的工具」。界面只给名字，连接原样由主进程读出来，再走跟手填添加同一条路。
  describe('extensions:copy-mcp', () => {
    it('hands the connection read in the main process to Codex through the same add path, secrets included', async () => {
      const { extensionService, providerExtensionService } = register()
      providerExtensionService.readUserMcpConnection.mockResolvedValue({ type: 'stdio', command: 'npx', args: ['-y', '@acme/mcp'], env: { ACME_TOKEN: 'secret' } })
      const handler = electronMocks.handlers.get('extensions:copy-mcp')!

      await expect(handler(trustedEvent(), { from: 'claude', to: 'codex', name: 'acme' })).resolves.toBeUndefined()
      expect(providerExtensionService.readUserMcpConnection).toHaveBeenCalledWith('claude', 'acme')
      expect(extensionService.addMcpServer).toHaveBeenCalledWith({ type: 'stdio', name: 'acme', command: 'npx', args: ['-y', '@acme/mcp'], env: { ACME_TOKEN: 'secret' } })
      expect(providerExtensionService.mutate).not.toHaveBeenCalled()
    })

    it('installs into the global layer of Claude Code or Grok through the native add command', async () => {
      const { providerExtensionService } = register()
      providerExtensionService.readUserMcpConnection.mockResolvedValue({ type: 'http', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer secret' } })
      const handler = electronMocks.handlers.get('extensions:copy-mcp')!

      await handler(trustedEvent(), { from: 'codex', to: 'grok', name: 'remote' })
      expect(providerExtensionService.mutate).toHaveBeenCalledWith({
        provider: 'grok', kind: 'mcp', action: 'install', id: 'remote', source: undefined, scope: 'user',
        mcp: { type: 'http', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer secret' } },
      })
    })

    it('refuses an unknown tool, the same tool on both ends and a missing name before reading anything', async () => {
      const { providerExtensionService } = register()
      const handler = electronMocks.handlers.get('extensions:copy-mcp')!

      await expect(handler(trustedEvent(), { from: 'claude', to: 'gemini', name: 'acme' })).rejects.toThrow('外接工具格式错误')
      await expect(handler(trustedEvent(), { from: 'claude', to: 'claude', name: 'acme' })).rejects.toThrow('外接工具格式错误')
      await expect(handler(trustedEvent(), { from: 'claude', to: 'codex' })).rejects.toThrow('MCP 名称')
      expect(providerExtensionService.readUserMcpConnection).not.toHaveBeenCalled()
    })
  })

  describe('parseProviderExtensionMutation (extensions:mutate)', () => {
    it('accepts a minimal valid mutation without an mcp payload', () => {
      const { providerExtensionService } = register()
      const handler = electronMocks.handlers.get('extensions:mutate')!

      expect(() => handler(trustedEvent(), { provider: 'claude', kind: 'skill', action: 'enable' })).not.toThrow()
      expect(providerExtensionService.mutate).toHaveBeenCalledWith({
        provider: 'claude',
        kind: 'skill',
        action: 'enable',
        id: undefined,
        source: undefined,
        scope: undefined,
        mcp: undefined,
      })
    })

    it('accepts optional id, source and scope', () => {
      const { providerExtensionService } = register()
      const handler = electronMocks.handlers.get('extensions:mutate')!

      expect(() => handler(trustedEvent(), {
        provider: 'codex',
        kind: 'plugin',
        action: 'update',
        id: 'plugin-id',
        source: 'marketplace/plugin',
        scope: 'project',
      })).not.toThrow()
      expect(providerExtensionService.mutate).toHaveBeenCalledWith(expect.objectContaining({
        id: 'plugin-id',
        source: 'marketplace/plugin',
        scope: 'project',
      }))
    })

    it('passes trust through only as a literal true', () => {
      const { providerExtensionService } = register()
      const handler = electronMocks.handlers.get('extensions:mutate')!

      handler(trustedEvent(), { provider: 'grok', kind: 'plugin', action: 'install', source: 'owner/repo', trust: true })
      expect(providerExtensionService.mutate).toHaveBeenLastCalledWith(expect.objectContaining({ trust: true }))

      handler(trustedEvent(), { provider: 'grok', kind: 'plugin', action: 'install', source: 'owner/repo', trust: false })
      expect(providerExtensionService.mutate).toHaveBeenLastCalledWith(expect.not.objectContaining({ trust: expect.anything() }))
    })

    it.each(['true', 1, null, {}])('rejects a non-boolean trust value %j', (trust) => {
      register()
      const handler = electronMocks.handlers.get('extensions:mutate')!

      expect(() => handler(trustedEvent(), {
        provider: 'grok', kind: 'plugin', action: 'install', source: 'owner/repo', trust,
      })).toThrow('扩展操作格式错误')
    })

    it('rejects a non-record payload or an unknown provider', () => {
      register()
      const handler = electronMocks.handlers.get('extensions:mutate')!

      expect(() => handler(trustedEvent(), 'claude')).toThrow('扩展操作格式错误')
      expect(() => handler(trustedEvent(), { provider: 'unknown-cli', kind: 'mcp', action: 'install' })).toThrow('扩展操作格式错误')
    })

    it('rejects an invalid kind', () => {
      register()
      const handler = electronMocks.handlers.get('extensions:mutate')!

      expect(() => handler(trustedEvent(), { provider: 'claude', kind: 'theme', action: 'install' })).toThrow('扩展类型错误')
    })

    it('rejects an invalid action', () => {
      register()
      const handler = electronMocks.handlers.get('extensions:mutate')!

      expect(() => handler(trustedEvent(), { provider: 'claude', kind: 'mcp', action: 'delete' })).toThrow('扩展操作类型错误')
    })

    it('rejects an invalid scope', () => {
      register()
      const handler = electronMocks.handlers.get('extensions:mutate')!

      expect(() => handler(trustedEvent(), {
        provider: 'claude', kind: 'mcp', action: 'install', scope: 'global',
      })).toThrow('扩展范围错误')
    })

    it('accepts a valid http mcp sub-payload', () => {
      const { providerExtensionService } = register()
      const handler = electronMocks.handlers.get('extensions:mutate')!

      expect(() => handler(trustedEvent(), {
        provider: 'codex',
        kind: 'mcp',
        action: 'install',
        mcp: { type: 'http', url: 'https://example.com/mcp' },
      })).not.toThrow()
      expect(providerExtensionService.mutate).toHaveBeenCalledWith(expect.objectContaining({
        mcp: { type: 'http', url: 'https://example.com/mcp' },
      }))
    })

    it('accepts a valid stdio mcp sub-payload', () => {
      const { providerExtensionService } = register()
      const handler = electronMocks.handlers.get('extensions:mutate')!

      expect(() => handler(trustedEvent(), {
        provider: 'codex',
        kind: 'mcp',
        action: 'install',
        mcp: { type: 'stdio', command: 'python', args: ['-m', 'server'], env: { KEY: 'value' } },
      })).not.toThrow()
      expect(providerExtensionService.mutate).toHaveBeenCalledWith(expect.objectContaining({
        mcp: { type: 'stdio', command: 'python', args: ['-m', 'server'], env: { KEY: 'value' } },
      }))
    })

    it('rejects a non-record mcp sub-payload', () => {
      register()
      const handler = electronMocks.handlers.get('extensions:mutate')!

      expect(() => handler(trustedEvent(), {
        provider: 'claude', kind: 'mcp', action: 'install', mcp: 'stdio',
      })).toThrow('MCP 安装配置格式错误')
    })

    it('rejects an unknown mcp type', () => {
      register()
      const handler = electronMocks.handlers.get('extensions:mutate')!

      expect(() => handler(trustedEvent(), {
        provider: 'claude', kind: 'mcp', action: 'install', mcp: { type: 'websocket' },
      })).toThrow('MCP 安装配置类型错误')
    })

    it('rejects an invalid mcp.url for the http sub-type', () => {
      register()
      const handler = electronMocks.handlers.get('extensions:mutate')!

      expect(() => handler(trustedEvent(), {
        provider: 'claude', kind: 'mcp', action: 'install', mcp: { type: 'http' },
      })).toThrow('MCP 地址格式错误')
    })

    it('rejects an invalid mcp.command for the stdio sub-type', () => {
      register()
      const handler = electronMocks.handlers.get('extensions:mutate')!

      expect(() => handler(trustedEvent(), {
        provider: 'claude', kind: 'mcp', action: 'install', mcp: { type: 'stdio' },
      })).toThrow('MCP 命令格式错误')
    })

    it('rejects an oversized id', () => {
      register()
      const handler = electronMocks.handlers.get('extensions:mutate')!

      expect(() => handler(trustedEvent(), {
        provider: 'claude', kind: 'mcp', action: 'install', id: 'x'.repeat(513),
      })).toThrow('扩展 ID格式错误')
    })

    it('forwards normalized primitive strings even when kind/action/scope arrive boxed', () => {
      const { providerExtensionService } = register()
      const handler = electronMocks.handlers.get('extensions:mutate')!

      expect(() => handler(trustedEvent(), {
        provider: 'claude',
        kind: new String('mcp'),
        action: new String('install'),
        scope: new String('user'),
      })).not.toThrow()

      const forwarded = providerExtensionService.mutate.mock.calls[0][0]
      expect(forwarded.kind).toBe('mcp')
      expect(forwarded.action).toBe('install')
      expect(forwarded.scope).toBe('user')
    })

    it('accepts an mcp env sub-payload with exactly 128 entries at the boundary', () => {
      const { providerExtensionService } = register()
      const handler = electronMocks.handlers.get('extensions:mutate')!
      const env = Object.fromEntries(Array.from({ length: 128 }, (_, i) => [`VAR_${i}`, 'value']))

      expect(() => handler(trustedEvent(), {
        provider: 'claude', kind: 'mcp', action: 'install', mcp: { type: 'stdio', command: 'python', env },
      })).not.toThrow()
      expect(providerExtensionService.mutate).toHaveBeenCalledWith(expect.objectContaining({
        mcp: expect.objectContaining({
          env: expect.objectContaining({ VAR_0: 'value', VAR_127: 'value' }),
        }),
      }))
    })

    it('rejects an mcp env sub-payload with more than 128 entries', () => {
      register()
      const handler = electronMocks.handlers.get('extensions:mutate')!
      const env = Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`VAR_${i}`, 'value']))

      expect(() => handler(trustedEvent(), {
        provider: 'claude', kind: 'mcp', action: 'install', mcp: { type: 'stdio', command: 'python', env },
      })).toThrow('MCP 环境变量数量过多')
    })
  })

  describe('parseConfigSavePayload (config:save) additional edge cases', () => {
    it('rejects a null, array, or non-object payload', () => {
      register()
      const handler = electronMocks.handlers.get('config:save')!

      expect(() => handler(trustedEvent(), null)).toThrow('配置请求格式错误')
      expect(() => handler(trustedEvent(), [])).toThrow('配置请求格式错误')
      expect(() => handler(trustedEvent(), 'codex')).toThrow('配置请求格式错误')
    })

    it('enforces the apiKey length limit at the exact boundary', async () => {
      register()
      const handler = electronMocks.handlers.get('config:save')!
      const base = { provider: 'codex', model: 'gpt-5.6-sol', mode: 'merge' as const }

      await expect(handler(trustedEvent(), { ...base, apiKey: 'k'.repeat(4_096) })).resolves.toBeDefined()
      expect(() => handler(trustedEvent(), { ...base, apiKey: 'k'.repeat(4_097) })).toThrow('密钥格式不对，请重新复制完整的密钥')
    })

    it('rejects an oversized model', () => {
      register()
      const handler = electronMocks.handlers.get('config:save')!

      expect(() => handler(trustedEvent(), {
        provider: 'codex', apiKey: 'sk-test', model: 'm'.repeat(257), mode: 'merge',
      })).toThrow('模型格式错误')
    })

    it('rejects an invalid save mode', () => {
      register()
      const handler = electronMocks.handlers.get('config:save')!

      expect(() => handler(trustedEvent(), {
        provider: 'codex', apiKey: 'sk-test', model: 'gpt-5.6-sol', mode: 'overwrite',
      })).toThrow('配置保存方式错误')
    })

    it('ignores unknown extra fields without forwarding them', async () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('config:save')!

      await expect(handler(trustedEvent(), {
        provider: 'codex',
        apiKey: 'sk-test',
        model: 'gpt-5.6-sol',
        mode: 'merge',
        extraField: 'ignored',
      })).resolves.toEqual({ backups: [], files: [] })
      expect(service.saveConfig).toHaveBeenCalledWith({
        provider: 'codex',
        apiKey: 'sk-test',
        model: 'gpt-5.6-sol',
        mode: 'merge',
      }, false)
    })

    it('saves a pasted key without the spaces and zero-width characters it carried', async () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('config:save')!
      const base = { provider: 'codex', model: 'gpt-5.6-sol', mode: 'merge' as const }

      // J7：折成两行粘进来的空格、飞书复制带的零宽空格，以前原样存进工具，服务端回 401。
      await handler(trustedEvent(), { ...base, apiKey: '\u200Bsk-test 0123\u200D456789\uFEFF ' })
      expect(service.saveConfig).toHaveBeenLastCalledWith({ ...base, apiKey: 'sk-test0123456789' }, false)
    })

    it('keeps whitespace-only as the reuse sentinel but never turns invisible-only input into it', async () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('config:save')!
      const base = { provider: 'codex', model: 'gpt-5.6-sol', mode: 'merge' as const }

      await handler(trustedEvent(), { ...base, apiKey: ' \u3000 ' })
      expect(service.saveConfig).toHaveBeenLastCalledWith({ ...base, apiKey: '' }, false)
      expect(() => handler(trustedEvent(), { ...base, apiKey: '\u200B\u200D' })).toThrow('密钥格式不对，请重新复制完整的密钥')
      expect(service.saveConfig).toHaveBeenCalledOnce()
    })

    it('turns away a masked key with a hint instead of saving it', () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('config:save')!
      const base = { provider: 'codex', model: 'gpt-5.6-sol', mode: 'merge' as const }

      // J7：打码的那串正好 sk- 开头、21 位，以前一路放行到服务端才回 401。旧界面不查格式，也靠这里挡。
      expect(() => handler(trustedEvent(), { ...base, apiKey: 'sk-AbCd**********WxYz' }))
        .toThrow('这是打码后的密钥，请到「密钥」页点复制按钮，复制完整的那串')
      expect(() => handler(trustedEvent(), { ...base, apiKey: ' sk-AbCd••••••••WxYz\u200B' }))
        .toThrow('这是打码后的密钥，请到「密钥」页点复制按钮，复制完整的那串')
      expect(service.saveConfig).not.toHaveBeenCalled()
    })
  })

  describe('models:list (a key the customer typed)', () => {
    it('still rejects a pasted key with an embedded control character', async () => {
      const { service } = register()
      vi.mocked(service.fetchAvailableModels).mockRejectedValue(new Error('密钥格式不对，请重新复制完整的密钥'))
      const handler = electronMocks.handlers.get('models:list')!

      // 去空白只去非控制字符；夹在中间的换行照旧整串交给 fetchAvailableModels 拒掉，不替它放宽。
      await expect(handler(trustedEvent(), 'sk-test\n0123456789')).rejects.toThrow('密钥格式不对，请重新复制完整的密钥')
      expect(service.fetchAvailableModels).toHaveBeenCalledWith('sk-test\n0123456789')
    })

    it('lists models for a pasted key without the spaces and zero-width characters it carried', async () => {
      const { service } = register()
      vi.mocked(service.fetchAvailableModels).mockResolvedValue(['gpt-5.6-sol'])
      const handler = electronMocks.handlers.get('models:list')!

      // J7：零宽空格进了请求头，Node 直接抛英文 ByteString 报错。
      await expect(handler(trustedEvent(), ' sk-test 0123\u200B456789\u2060')).resolves.toEqual(['gpt-5.6-sol'])
      expect(service.fetchAvailableModels).toHaveBeenCalledWith('sk-test0123456789')
    })

    it('does not ask the relay about a masked key and says what was copied instead', () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('models:list')!

      // J7：以前拿打码的那串去问，客户看到「服务返回 401：无效的令牌」，以为密钥坏了。
      for (const masked of ['sk-AbCd**********WxYz', '••••••••', 'sk-AbCd●●●●WxYz', 'sk-AbCd＊＊＊＊WxYz']) {
        expect(() => handler(trustedEvent(), masked)).toThrow('这是打码后的密钥，请到「密钥」页点复制按钮，复制完整的那串')
      }
      expect(service.fetchAvailableModels).not.toHaveBeenCalled()
    })
  })

  describe('parseWorkspace (cli:launch second argument)', () => {
    it('uses the trimmed workspace when a valid string is provided', () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('cli:launch')!

      expect(() => handler(trustedEvent(), 'claude', `  ${nativeFolder('D:\\projects\\demo')}  `)).not.toThrow()
      expect(service.launchProvider).toHaveBeenCalledWith('claude', nativeFolder('D:\\projects\\demo'), 'new')
    })

    it('falls back to the stored workspace when omitted', () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('cli:launch')!

      expect(() => handler(trustedEvent(), 'claude', undefined)).not.toThrow()
      expect(service.launchProvider).toHaveBeenCalledWith('claude', nativeFolder('C:\\workspace'), 'new')
    })

    it('falls back to the stored workspace for a blank or whitespace-only value', () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('cli:launch')!

      expect(() => handler(trustedEvent(), 'claude', '   ')).not.toThrow()
      expect(service.launchProvider).toHaveBeenCalledWith('claude', nativeFolder('C:\\workspace'), 'new')
    })

    // 带了却不是字符串，只会是界面出了 bug 或被人动过：报错，不悄悄换成记住的目录。
    it('rejects a non-string value instead of quietly using the stored workspace', () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('cli:launch')!

      for (const bad of [12345, null, ['C:\\workspace'], { path: 'C:\\workspace' }]) {
        expect(() => handler(trustedEvent(), 'claude', bad)).toThrow('项目文件夹路径格式错误')
      }
      expect(service.launchProvider).not.toHaveBeenCalled()
    })

    // 相对路径按主进程自己的当前目录算，「这个文件夹不建议打开」那一问认不出它在哪儿，就不问了。
    it('rejects a relative folder or one with a NUL byte before anything asks or launches', () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('cli:launch')!

      for (const bad of ['.', '..', 'foo', `${nativeFolder('C:\\projects')}\0demo`]) {
        expect(() => handler(trustedEvent(), 'claude', bad)).toThrow('项目文件夹路径格式错误')
      }
      expect(electronMocks.showMessageBox).not.toHaveBeenCalled()
      expect(service.launchProvider).not.toHaveBeenCalled()
    })

    it('rejects a stored workspace that is not a full path when no folder is sent', () => {
      const service = serviceStub()
      vi.mocked(service.readStoredConfig).mockReturnValue({ ...stubStoredConfig, workspace: '.' })
      register(service)
      const handler = electronMocks.handlers.get('cli:launch')!

      expect(() => handler(trustedEvent(), 'claude', undefined)).toThrow('项目文件夹路径格式错误')
      expect(() => handler(trustedEvent(), 'claude', '   ')).toThrow('项目文件夹路径格式错误')
      expect(service.launchProvider).not.toHaveBeenCalled()
    })

    it('rejects a workspace string exceeding the maximum length', () => {
      register()
      const handler = electronMocks.handlers.get('cli:launch')!

      expect(() => handler(trustedEvent(), 'claude', 'x'.repeat(32_768))).toThrow('项目文件夹路径格式错误')
    })
  })

  describe('parseCliLaunchMode (cli:launch third argument)', () => {
    it('passes resumeLast through so the main process can map it to fixed arguments', () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('cli:launch')!

      expect(() => handler(trustedEvent(), 'codex', nativeFolder('C:\\projects\\demo'), 'resumeLast')).not.toThrow()
      expect(service.launchProvider).toHaveBeenCalledWith('codex', nativeFolder('C:\\projects\\demo'), 'resumeLast')
    })

    // 渲染层永远不许自己拼续接参数:任何不在这两个值里的输入都必须当场拒绝,
    // 而不是被当成模式名透传下去(I5)。
    it('rejects anything other than the two known modes', () => {
      register()
      const handler = electronMocks.handlers.get('cli:launch')!

      expect(() => handler(trustedEvent(), 'claude', nativeFolder('C:\\workspace'), '--dangerously-skip-permissions'))
        .toThrow('CLI 启动方式错误')
      expect(() => handler(trustedEvent(), 'claude', nativeFolder('C:\\workspace'), ['--continue']))
        .toThrow('CLI 启动方式错误')
    })
  })

  // Codex 的 resume --last 还按连接名过滤,切过账号就接不上;按记录 id 接。
  describe('Codex resume by record id (cli:launch fourth argument)', () => {
    it('resumes by the bare id once the record is found in the same folder', async () => {
      const { service, providerSessionsService } = register()
      providerSessionsService.resolveResumeTarget.mockResolvedValueOnce({ workspace: nativeFolder('C:\\projects\\demo'), sessionId: '0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b' })

      await electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'codex', nativeFolder('C:\\projects\\demo'), 'resumeLast', 'codex:0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b')

      expect(providerSessionsService.resolveResumeTarget).toHaveBeenCalledWith('codex:0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b')
      expect(service.launchProvider).toHaveBeenCalledWith('codex', nativeFolder('C:\\projects\\demo'), 'resumeLast', '0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b')
    })

    // #2375 R8：以前核对不上就退回按目录接最近一条，接上的不是点的那条。
    it('opens nothing instead of the latest one in the folder when the record is gone or elsewhere', async () => {
      const { service, providerSessionsService } = register()
      const handler = electronMocks.handlers.get('cli:launch')!
      providerSessionsService.resolveResumeTarget.mockRejectedValueOnce(new Error('未找到这条记录'))
      await expect(handler(trustedEvent(), 'codex', nativeFolder('C:\\projects\\demo'), 'resumeLast', 'codex:0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b'))
        .rejects.toThrow('未能找到所选对话，请重新加载后重试。')

      providerSessionsService.resolveResumeTarget.mockResolvedValueOnce({ workspace: nativeFolder('C:\\projects\\other'), sessionId: '0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b' })
      await expect(handler(trustedEvent(), 'codex', nativeFolder('C:\\projects\\demo'), 'resumeLast', 'codex:0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b'))
        .rejects.toThrow('未能找到所选对话，请重新加载后重试。')
      expect(service.launchProvider).not.toHaveBeenCalled()
    })

    it('rejects a record id for another tool, a new conversation or a malformed id', () => {
      const { service, providerSessionsService } = register()
      const handler = electronMocks.handlers.get('cli:launch')!

      expect(() => handler(trustedEvent(), 'claude', nativeFolder('C:\\w'), 'resumeLast', 'codex:0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b')).toThrow('CLI 启动方式错误')
      expect(() => handler(trustedEvent(), 'codex', nativeFolder('C:\\w'), 'new', 'codex:0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b')).toThrow('CLI 启动方式错误')
      for (const bad of ['0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b', 'codex:--last', 'codex:0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b --yolo', 'claude:0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b', ['codex:0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b']]) {
        expect(() => handler(trustedEvent(), 'codex', nativeFolder('C:\\w'), 'resumeLast', bad)).toThrow('会话 ID 格式错误')
      }
      expect(providerSessionsService.resolveResumeTarget).not.toHaveBeenCalled()
      expect(service.launchProvider).not.toHaveBeenCalled()
    })
  })

  // 0.2.25 S1：记录页上 Claude Code、Grok CLI 的每一条也都能接，编号从主进程自己读出的记录里取。
  describe('Claude Code and Grok CLI resume by record id (cli:launch fourth argument)', () => {
    const claudeRecord = `claude:${'0123456789abcdef'.repeat(4)}`
    const grokRecord = `grok:${'fedcba9876543210'.repeat(4)}`

    it('resumes by the id read from the record once it is found in the same folder', async () => {
      const { service, providerSessionsService } = register()
      const handler = electronMocks.handlers.get('cli:launch')!
      providerSessionsService.resolveResumeTarget.mockResolvedValueOnce({ workspace: nativeFolder('C:\\projects\\demo'), sessionId: '6b1f3c2a-0d4e-4f5a-9b8c-7d6e5f4a3b2c' })
      await handler(trustedEvent(), 'claude', nativeFolder('C:\\projects\\demo'), 'resumeLast', claudeRecord)
      expect(providerSessionsService.resolveResumeTarget).toHaveBeenLastCalledWith(claudeRecord)
      expect(service.launchProvider).toHaveBeenLastCalledWith('claude', nativeFolder('C:\\projects\\demo'), 'resumeLast', '6b1f3c2a-0d4e-4f5a-9b8c-7d6e5f4a3b2c')

      providerSessionsService.resolveResumeTarget.mockResolvedValueOnce({ workspace: nativeFolder('C:\\projects\\demo'), sessionId: '0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b' })
      await handler(trustedEvent(), 'grok', nativeFolder('C:\\projects\\demo'), 'resumeLast', grokRecord)
      expect(providerSessionsService.resolveResumeTarget).toHaveBeenLastCalledWith(grokRecord)
      expect(service.launchProvider).toHaveBeenLastCalledWith('grok', nativeFolder('C:\\projects\\demo'), 'resumeLast', '0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b')
    })

    // #2375 R8：读记录的报错（里面可能有本机路径）不交给界面，换成同一句。
    it('opens nothing instead of the latest one in the folder when the record is gone, elsewhere or has no usable id', async () => {
      const { service, providerSessionsService } = register()
      const handler = electronMocks.handlers.get('cli:launch')!
      providerSessionsService.resolveResumeTarget.mockRejectedValueOnce(new Error('未找到 claude 会话：C:\\Users\\demo\\.claude'))
      await expect(handler(trustedEvent(), 'claude', nativeFolder('C:\\projects\\demo'), 'resumeLast', claudeRecord))
        .rejects.toThrow(/^未能找到所选对话，请重新加载后重试。$/)

      providerSessionsService.resolveResumeTarget.mockResolvedValueOnce({ workspace: nativeFolder('C:\\projects\\other'), sessionId: '6b1f3c2a-0d4e-4f5a-9b8c-7d6e5f4a3b2c' })
      await expect(handler(trustedEvent(), 'claude', nativeFolder('C:\\projects\\demo'), 'resumeLast', claudeRecord))
        .rejects.toThrow('未能找到所选对话，请重新加载后重试。')

      providerSessionsService.resolveResumeTarget.mockResolvedValueOnce({ workspace: nativeFolder('C:\\projects\\demo'), sessionId: null })
      await expect(handler(trustedEvent(), 'grok', nativeFolder('C:\\projects\\demo'), 'resumeLast', grokRecord))
        .rejects.toThrow('未能找到所选对话，请重新加载后重试。')

      providerSessionsService.resolveResumeTarget.mockResolvedValueOnce({ workspace: '', sessionId: '0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b' })
      await expect(handler(trustedEvent(), 'grok', nativeFolder('C:\\projects\\demo'), 'resumeLast', grokRecord))
        .rejects.toThrow('未能找到所选对话，请重新加载后重试。')
      expect(service.launchProvider).not.toHaveBeenCalled()
    })

    it('rejects a record of another tool or a record id that is not the record hash', () => {
      const { service, providerSessionsService } = register()
      const handler = electronMocks.handlers.get('cli:launch')!

      expect(() => handler(trustedEvent(), 'grok', nativeFolder('C:\\w'), 'resumeLast', claudeRecord)).toThrow('CLI 启动方式错误')
      expect(() => handler(trustedEvent(), 'claude', nativeFolder('C:\\w'), 'new', claudeRecord)).toThrow('CLI 启动方式错误')
      for (const bad of ['claude:6b1f3c2a-0d4e-4f5a-9b8c-7d6e5f4a3b2c', `${claudeRecord} --dangerously-skip-permissions`, 'claude:../../etc/passwd', claudeRecord.toUpperCase()]) {
        expect(() => handler(trustedEvent(), 'claude', nativeFolder('C:\\w'), 'resumeLast', bad)).toThrow('会话 ID 格式错误')
      }
      expect(providerSessionsService.resolveResumeTarget).not.toHaveBeenCalled()
      expect(service.launchProvider).not.toHaveBeenCalled()
    })
  })

  describe('parseDesktopLaunchMode (desktop:launch-codex)', () => {
    it('accepts "open" and "restart"', () => {
      const { service } = register()
      const handler = electronMocks.handlers.get('desktop:launch-codex')!
      const event = trustedEvent()

      expect(() => handler(event, 'open')).not.toThrow()
      expect(() => handler(event, 'restart')).not.toThrow()
      expect(service.launchCodexDesktop).toHaveBeenNthCalledWith(1, 'open', event.sender)
      expect(service.launchCodexDesktop).toHaveBeenNthCalledWith(2, 'restart', event.sender)
    })

    it('rejects any other value', () => {
      register()
      const handler = electronMocks.handlers.get('desktop:launch-codex')!

      for (const bad of ['Open', 'close', 1, null, undefined, {}]) {
        expect(() => handler(trustedEvent(), bad)).toThrow('Codex 桌面端启动方式错误')
      }
    })
  })

  describe('Codex Desktop locale handlers', () => {
    it('reads locale status through the main service', async () => {
      const { service } = register()
      const expected = {
        installed: true,
        version: '26.810.7004.0',
        running: false,
        configPath: 'C:\\Users\\tester\\.codex\\config.toml',
        configuredLocale: 'zh-CN',
        effectiveLocale: 'zh-CN',
        chineseResources: {
          available: true,
          frontendChunk: true,
          menuLocale: true,
          pakLocale: true,
          resourceRoot: 'C:\\Program Files\\WindowsApps\\Codex',
        },
        needsRestart: false,
        error: null,
      }
      vi.mocked(service.inspectCodexDesktopLocale).mockResolvedValueOnce(expected)

      await expect(electronMocks.handlers.get('desktop:codex-locale-status')!(trustedEvent()))
        .resolves.toEqual(expected)
      expect(service.inspectCodexDesktopLocale).toHaveBeenCalledOnce()
    })

    it('validates locale values before passing them to the main service', () => {
      const { service } = register()
      const event = trustedEvent()
      expect(() => electronMocks.handlers.get('desktop:set-codex-locale')!(event, 'zh-CN')).not.toThrow()
      expect(service.setCodexDesktopLocale).toHaveBeenCalledWith('zh-CN', event.sender)
      for (const value of ['ZH-CN', 'en-US', null, 1, undefined]) {
        expect(() => electronMocks.handlers.get('desktop:set-codex-locale')!(event, value)).toThrow('语言选项')
      }
    })
  })

  describe('Codex Desktop workspace permission handlers', () => {
    it('returns permission diagnostics without exposing config contents', async () => {
      const { service } = register()
      const expected = {
        configPath: 'C:\\Users\\tester\\.codex\\config.toml',
        workspace: 'C:\\workspace',
        configExists: true,
        trustLevel: 'untrusted',
        approvalPolicy: 'unless-trusted',
        permissionProfile: null,
        sandboxMode: 'workspace-write',
        control: 'restricted',
        error: null,
      } as const
      vi.mocked(service.inspectCodexWorkspacePermissions).mockReturnValueOnce(expected)

      expect(electronMocks.handlers.get('desktop:codex-permissions-status')!(trustedEvent()))
        .toEqual(expected)
      expect(service.inspectCodexWorkspacePermissions).toHaveBeenCalledOnce()
    })

    it('passes the renderer sender to the explicit trust operation', async () => {
      const { service } = register()
      vi.mocked(service.trustCodexWorkspace).mockResolvedValueOnce({
        backups: [],
        files: [],
        changed: true,
        restarted: false,
        status: {
          configPath: 'C:\\Users\\tester\\.codex\\config.toml',
          workspace: 'C:\\workspace',
          configExists: true,
          trustLevel: 'trusted',
          approvalPolicy: 'on-request',
          permissionProfile: null,
          sandboxMode: 'workspace-write',
          control: 'available',
          error: null,
        },
      })
      const event = trustedEvent()
      await expect(electronMocks.handlers.get('desktop:trust-workspace')!(event)).resolves.toMatchObject({
        changed: true,
        status: { trustLevel: 'trusted' },
      })
      expect(service.trustCodexWorkspace).toHaveBeenCalledWith(event.sender)
    })
  })

  describe('parseSessionId (sessions:archive/restore)', () => {
    const validId = 'a1b2c3d4-e5f6-47a8-89ab-cdef01234567'

    it('accepts a well-formed 36-character UUID', () => {
      const { sessionsService } = register()
      const handler = electronMocks.handlers.get('sessions:archive')!

      expect(() => handler(trustedEvent(), validId)).not.toThrow()
      expect(sessionsService.archive).toHaveBeenCalledWith(validId)
    })

    it('accepts uppercase hex characters', () => {
      const { sessionsService } = register()
      const handler = electronMocks.handlers.get('sessions:archive')!
      const upper = validId.toUpperCase()

      expect(() => handler(trustedEvent(), upper)).not.toThrow()
      expect(sessionsService.archive).toHaveBeenCalledWith(upper)
    })

    it('rejects non-string values', () => {
      register()
      const handler = electronMocks.handlers.get('sessions:archive')!

      for (const bad of [42, null, undefined, {}, []]) {
        expect(() => handler(trustedEvent(), bad)).toThrow('会话 ID 格式错误')
      }
    })

    it('rejects values with the wrong length', () => {
      register()
      const handler = electronMocks.handlers.get('sessions:archive')!

      expect(() => handler(trustedEvent(), validId.slice(0, 35))).toThrow('会话 ID 格式错误')
      expect(() => handler(trustedEvent(), `${validId}0`)).toThrow('会话 ID 格式错误')
    })

    it('rejects relative path traversal payloads', () => {
      register()
      const handler = electronMocks.handlers.get('sessions:archive')!

      expect(() => handler(trustedEvent(), '../../../../../../etc/passwd')).toThrow('会话 ID 格式错误')
      expect(() => handler(trustedEvent(), '..%2f..%2f..%2fetc%2fpasswd')).toThrow('会话 ID 格式错误')
    })

    it('rejects backslash-based traversal payloads', () => {
      register()
      const handler = electronMocks.handlers.get('sessions:archive')!

      expect(() => handler(trustedEvent(), '..\\..\\..\\windows\\system32')).toThrow('会话 ID 格式错误')
    })

    it('rejects absolute path payloads', () => {
      register()
      const handler = electronMocks.handlers.get('sessions:archive')!

      expect(() => handler(trustedEvent(), '/etc/passwd')).toThrow('会话 ID 格式错误')
      expect(() => handler(trustedEvent(), 'C:\\Windows\\System32\\config')).toThrow('会话 ID 格式错误')
    })

    it('rejects a payload containing a null byte', () => {
      register()
      const handler = electronMocks.handlers.get('sessions:archive')!

      expect(() => handler(trustedEvent(), `${'a'.repeat(35)}\0`)).toThrow('会话 ID 格式错误')
    })

    it('does not enforce UUID hyphen positions, but still excludes traversal characters', () => {
      // Documents the actual (looser than RFC 4122) contract: any 36 characters
      // drawn from [0-9a-f-] pass, because this regex's job is blocking path
      // traversal characters, not validating UUID shape (see AGENTS.md I5).
      const { sessionsService } = register()
      const handler = electronMocks.handlers.get('sessions:restore')!
      const allHyphens = '-'.repeat(36)

      expect(() => handler(trustedEvent(), allHyphens)).not.toThrow()
      expect(sessionsService.restore).toHaveBeenCalledWith(allHyphens)
    })

    it('applies the same rejection to sessions:archive and sessions:restore', () => {
      register()
      const badId = 'not-a-valid-session-id'

      expect(() => electronMocks.handlers.get('sessions:archive')!(trustedEvent(), badId)).toThrow('会话 ID 格式错误')
      expect(() => electronMocks.handlers.get('sessions:restore')!(trustedEvent(), badId)).toThrow('会话 ID 格式错误')
    })
  })

  describe('sessions:archive and sessions:restore (R-3)', () => {
    const validId = 'a1b2c3d4-e5f6-47a8-89ab-cdef01234567'

    it('drops the reusable session listing only after the archive has landed', async () => {
      const { sessionsService, providerSessionsService } = register()
      let finish: (value: unknown) => void = () => undefined
      sessionsService.archive.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))

      const pending = electronMocks.handlers.get('sessions:archive')!(trustedEvent(), validId)
      await Promise.resolve()
      expect(providerSessionsService.invalidateListCache).not.toHaveBeenCalled()
      finish({ sessionId: validId })

      await expect(pending).resolves.toEqual({ sessionId: validId })
      expect(providerSessionsService.invalidateListCache).toHaveBeenCalledTimes(1)
    })

    it('drops the reusable session listing even when a restore fails halfway', async () => {
      const { sessionsService, providerSessionsService } = register()
      sessionsService.restore.mockRejectedValueOnce(new Error('恢复失败'))

      await expect(electronMocks.handlers.get('sessions:restore')!(trustedEvent(), validId)).rejects.toThrow('恢复失败')
      expect(providerSessionsService.invalidateListCache).toHaveBeenCalledTimes(1)
    })

    it('leaves the listing alone when the session id is rejected up front', () => {
      const { providerSessionsService } = register()

      expect(() => electronMocks.handlers.get('sessions:archive')!(trustedEvent(), '../x')).toThrow('会话 ID 格式错误')
      expect(providerSessionsService.invalidateListCache).not.toHaveBeenCalled()
    })
  })

  describe('parseProviderSessionListQuery (provider-sessions:list)', () => {
    it('defaults to an empty query when the argument is undefined', () => {
      const { providerSessionsService } = register()
      const handler = electronMocks.handlers.get('provider-sessions:list')!

      expect(() => handler(trustedEvent(), undefined)).not.toThrow()
      expect(providerSessionsService.list).toHaveBeenCalledWith({})
    })

    it('rejects a null, array, or non-object query', () => {
      register()
      const handler = electronMocks.handlers.get('provider-sessions:list')!

      expect(() => handler(trustedEvent(), null)).toThrow('会话查询格式错误')
      expect(() => handler(trustedEvent(), [])).toThrow('会话查询格式错误')
    })

    it('rejects an unknown provider', () => {
      register()
      const handler = electronMocks.handlers.get('provider-sessions:list')!

      expect(() => handler(trustedEvent(), { provider: 'chatgpt' })).toThrow('会话工具类型错误')
    })

    it('accepts "all" and every listed provider id', () => {
      const { providerSessionsService } = register()
      const handler = electronMocks.handlers.get('provider-sessions:list')!

      for (const provider of ['all', ...listedProviderSessionProviders] as const) {
        expect(() => handler(trustedEvent(), { provider })).not.toThrow()
        expect(providerSessionsService.list).toHaveBeenCalledWith(expect.objectContaining({ provider }))
      }
    })

    it('no longer lists the retired Gemini CLI on its own', () => {
      const { providerSessionsService } = register()
      const handler = electronMocks.handlers.get('provider-sessions:list')!

      expect(providerSessionProviders).toContain('gemini')
      expect(() => handler(trustedEvent(), { provider: 'gemini' })).toThrow('会话工具类型错误')
      expect(providerSessionsService.list).not.toHaveBeenCalled()
    })

    it('rejects a search string exceeding the maximum length', () => {
      register()
      const handler = electronMocks.handlers.get('provider-sessions:list')!

      expect(() => handler(trustedEvent(), { search: 'y'.repeat(257) })).toThrow('会话搜索内容过长')
    })

    it('rejects a non-string search value with a distinct type error', () => {
      register()
      const handler = electronMocks.handlers.get('provider-sessions:list')!

      for (const bad of [42, true, null, {}, []]) {
        expect(() => handler(trustedEvent(), { search: bad })).toThrow('会话搜索内容格式错误')
      }
    })

    it('rejects invalid page/pageSize values', () => {
      register()
      const handler = electronMocks.handlers.get('provider-sessions:list')!

      expect(() => handler(trustedEvent(), { page: -1 })).toThrow('页码格式错误')
      expect(() => handler(trustedEvent(), { pageSize: 0.5 })).toThrow('分页大小格式错误')
    })
  })

  describe('parseRendererError (runtime-logs:renderer-error)', () => {
    it('accepts a message-only payload', () => {
      const { runtimeLog } = register()
      const handler = electronMocks.handlers.get('runtime-logs:renderer-error')!

      expect(() => handler(trustedEvent(), { message: 'Boom' })).not.toThrow()
      expect(runtimeLog.log).toHaveBeenCalledWith('error', 'renderer', 'renderer.error', 'Boom', {
        context: null,
        stack: null,
      })
    })

    it('accepts an optional stack and context alongside the message', () => {
      const { runtimeLog } = register()
      const handler = electronMocks.handlers.get('runtime-logs:renderer-error')!

      expect(() => handler(trustedEvent(), {
        message: 'Boom',
        stack: 'at foo()',
        context: 'renderer-crash',
      })).not.toThrow()
      expect(runtimeLog.log).toHaveBeenCalledWith('error', 'renderer', 'renderer.error', 'Boom', {
        context: 'renderer-crash',
        stack: 'at foo()',
      })
    })

    it('rejects a non-record payload', () => {
      register()
      const handler = electronMocks.handlers.get('runtime-logs:renderer-error')!

      expect(() => handler(trustedEvent(), 'Boom')).toThrow('渲染进程错误格式无效')
      expect(() => handler(trustedEvent(), null)).toThrow('渲染进程错误格式无效')
    })

    it('rejects a missing or invalid message', () => {
      register()
      const handler = electronMocks.handlers.get('runtime-logs:renderer-error')!

      expect(() => handler(trustedEvent(), {})).toThrow('错误消息格式错误')
      expect(() => handler(trustedEvent(), { message: '' })).toThrow('错误消息格式错误')
      expect(() => handler(trustedEvent(), { message: 42 })).toThrow('错误消息格式错误')
    })

    it('rejects an oversized stack', () => {
      register()
      const handler = electronMocks.handlers.get('runtime-logs:renderer-error')!

      expect(() => handler(trustedEvent(), { message: 'Boom', stack: 'x'.repeat(16_385) })).toThrow('错误堆栈格式错误')
    })

    it('rejects an oversized context', () => {
      register()
      const handler = electronMocks.handlers.get('runtime-logs:renderer-error')!

      expect(() => handler(trustedEvent(), { message: 'Boom', context: 'x'.repeat(257) })).toThrow('错误上下文格式错误')
    })

    it('forwards the validated payload to the host, never the raw ipc value', () => {
      const onRendererError = vi.fn()
      register(undefined, undefined, undefined, undefined, undefined, undefined, { onRendererError })
      const handler = electronMocks.handlers.get('runtime-logs:renderer-error')!

      handler(trustedEvent(), { message: '  Boom  ', stack: 'at foo()', context: 'v2', extra: 'ignored' })
      expect(onRendererError).toHaveBeenCalledWith({ message: 'Boom', stack: 'at foo()', context: 'v2' })
    })

    it('records info and warn entries at their own level without reporting a crash', () => {
      const onRendererError = vi.fn()
      const { runtimeLog } = register(undefined, undefined, undefined, undefined, undefined, undefined, { onRendererError })
      const handler = electronMocks.handlers.get('runtime-logs:renderer-error')!

      handler(trustedEvent(), { message: 'Key 自动配置结果', context: 'account-bootstrap', level: 'info' })
      handler(trustedEvent(), { message: '启动检查未完成', context: 'startup-check', level: 'warn' })

      expect(runtimeLog.log).toHaveBeenCalledWith('info', 'renderer', 'renderer.info', 'Key 自动配置结果', {
        context: 'account-bootstrap',
        stack: null,
      })
      expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'renderer', 'renderer.warn', '启动检查未完成', {
        context: 'startup-check',
        stack: null,
      })
      expect(onRendererError).not.toHaveBeenCalled()
    })

    it('still reports a crash when the level is spelled out as error', () => {
      const onRendererError = vi.fn()
      register(undefined, undefined, undefined, undefined, undefined, undefined, { onRendererError })
      const handler = electronMocks.handlers.get('runtime-logs:renderer-error')!

      handler(trustedEvent(), { message: 'Boom', level: 'error' })
      expect(onRendererError).toHaveBeenCalledWith({ message: 'Boom', stack: undefined, context: undefined })
    })

    it('rejects a level outside the three known values', () => {
      const onRendererError = vi.fn()
      register(undefined, undefined, undefined, undefined, undefined, undefined, { onRendererError })
      const handler = electronMocks.handlers.get('runtime-logs:renderer-error')!

      expect(() => handler(trustedEvent(), { message: 'Boom', level: 'debug' })).toThrow('日志级别无效')
      expect(() => handler(trustedEvent(), { message: 'Boom', level: 'ERROR' })).toThrow('日志级别无效')
      expect(() => handler(trustedEvent(), { message: 'Boom', level: 1 })).toThrow('日志级别无效')
      expect(onRendererError).not.toHaveBeenCalled()
    })

    it('does not call the host when the payload was rejected', () => {
      const onRendererError = vi.fn()
      register(undefined, undefined, undefined, undefined, undefined, undefined, { onRendererError })
      const handler = electronMocks.handlers.get('runtime-logs:renderer-error')!

      expect(() => handler(trustedEvent(), { message: '' })).toThrow('错误消息格式错误')
      expect(onRendererError).not.toHaveBeenCalled()
    })
  })

  describe('parseAccountRegisterInput (account:register)', () => {
    it('parses a valid registration payload and forwards it to the account service', async () => {
      const { accountService } = register()
      const handler = electronMocks.handlers.get('account:register')!

      await expect(handler(trustedEvent(), {
        username: '  new-user  ',
        email: '  new-user@example.com  ',
        password: 'correct horse battery staple',
        verificationCode: '123456',
      })).resolves.toBeUndefined()

      expect(accountService.register).toHaveBeenCalledWith({
        email: 'new-user@example.com',
        password: 'correct horse battery staple',
        verificationCode: '123456',
        username: 'new-user',
        affCode: undefined,
      })
    })

    it('normalizes the emailed verification code the way the register form does (表单 F8)', async () => {
      const { accountService } = register()
      const handler = electronMocks.handlers.get('account:register')!

      await handler(trustedEvent(), {
        username: 'new-user',
        email: 'new-user@example.com',
        password: 'correct horse battery staple',
        verificationCode: ' ３ＦＡ​9C1　',
      })

      expect(accountService.register).toHaveBeenCalledWith(expect.objectContaining({ verificationCode: '3fa9c1' }))
    })

    it('forwards an explicit affiliate code instead of defaulting it', async () => {
      const { accountService } = register()
      const handler = electronMocks.handlers.get('account:register')!

      await handler(trustedEvent(), {
        username: 'custom-handle',
        email: 'new-user@example.com',
        password: 'correct horse battery staple',
        verificationCode: '123456',
        affCode: 'promo-1',
      })

      expect(accountService.register).toHaveBeenCalledWith({
        email: 'new-user@example.com',
        password: 'correct horse battery staple',
        verificationCode: '123456',
        username: 'custom-handle',
        affCode: 'promo-1',
      })
    })

    it('rejects a non-record payload', () => {
      register()
      const handler = electronMocks.handlers.get('account:register')!

      expect(() => handler(trustedEvent(), 'nope')).toThrow('注册信息格式错误')
      expect(() => handler(trustedEvent(), null)).toThrow('注册信息格式错误')
    })

    it('rejects a missing or blank email', () => {
      register()
      const handler = electronMocks.handlers.get('account:register')!

      expect(() => handler(trustedEvent(), { username: 'user', password: 'x'.repeat(10), verificationCode: '1' })).toThrow('邮箱地址格式错误')
      expect(() => handler(trustedEvent(), { username: 'user', email: '  ', password: 'x'.repeat(10), verificationCode: '1' })).toThrow('邮箱地址格式错误')
    })

    it('rejects a missing or blank username -- no longer silently defaulted to the email', () => {
      register()
      const handler = electronMocks.handlers.get('account:register')!

      expect(() => handler(trustedEvent(), { email: 'a@b.com', password: 'x'.repeat(10), verificationCode: '1' })).toThrow('用户名格式错误')
      expect(() => handler(trustedEvent(), { username: '  ', email: 'a@b.com', password: 'x'.repeat(10), verificationCode: '1' })).toThrow('用户名格式错误')
    })

    it('rejects a missing, empty, or oversized password without trimming it', () => {
      register()
      const handler = electronMocks.handlers.get('account:register')!

      expect(() => handler(trustedEvent(), { username: 'user', email: 'a@b.com', verificationCode: '1' })).toThrow('密码格式错误')
      expect(() => handler(trustedEvent(), { username: 'user', email: 'a@b.com', password: '', verificationCode: '1' })).toThrow('密码格式错误')
      expect(() => handler(trustedEvent(), { username: 'user', email: 'a@b.com', password: 'x'.repeat(257), verificationCode: '1' })).toThrow('密码格式错误')
    })

    it('allows a missing or blank verification code when the server has disabled email verification', async () => {
      register()
      const handler = electronMocks.handlers.get('account:register')!

      await expect(handler(trustedEvent(), { username: 'user', email: 'a@b.com', password: 'x'.repeat(10) })).resolves.toBeUndefined()
      await expect(handler(trustedEvent(), { username: 'user', email: 'a@b.com', password: 'x'.repeat(10), verificationCode: '' })).resolves.toBeUndefined()
    })

    it('never reaches the account service -- and never the real production client -- when validation fails', () => {
      const { accountService } = register()
      const handler = electronMocks.handlers.get('account:register')!

      expect(() => handler(trustedEvent(), { email: 'a@b.com' })).toThrow()
      expect(accountService.register).not.toHaveBeenCalled()
    })
  })

  describe('parseAccountEmailInput (account:send-verification-code)', () => {
    it('trims a valid email and forwards it to the account service', async () => {
      const { accountService } = register()
      const handler = electronMocks.handlers.get('account:send-verification-code')!

      await expect(handler(trustedEvent(), '  new-user@example.com  ')).resolves.toBeUndefined()

      expect(accountService.sendEmailVerification).toHaveBeenCalledWith('new-user@example.com')
    })

    it('rejects a missing, blank, or non-string email', () => {
      register()
      const handler = electronMocks.handlers.get('account:send-verification-code')!

      expect(() => handler(trustedEvent(), undefined)).toThrow('邮箱地址格式错误')
      expect(() => handler(trustedEvent(), '   ')).toThrow('邮箱地址格式错误')
      expect(() => handler(trustedEvent(), 42)).toThrow('邮箱地址格式错误')
    })

    it('rejects a non-empty value that is not a well-formed email address', () => {
      register()
      const handler = electronMocks.handlers.get('account:send-verification-code')!

      expect(() => handler(trustedEvent(), 'not-an-email')).toThrow('请输入正确的邮箱地址')
      expect(() => handler(trustedEvent(), 'missing-domain@')).toThrow('请输入正确的邮箱地址')
      expect(() => handler(trustedEvent(), '@missing-local.com')).toThrow('请输入正确的邮箱地址')
    })

    it('never reaches the account service -- and never the real production client -- when validation fails', () => {
      const { accountService } = register()
      const handler = electronMocks.handlers.get('account:send-verification-code')!

      expect(() => handler(trustedEvent(), 'not-an-email')).toThrow()
      expect(accountService.sendEmailVerification).not.toHaveBeenCalled()
    })
  })

  describe('parseAccountEmailInput (account:send-reset-code)', () => {
    it('routes explicit recovery to its source and rejects unsupported historical account recovery', async () => {
      const primary = { capabilities: { supportsPasswordReset: true }, sendPasswordResetEmail: vi.fn(async () => undefined), resetPassword: vi.fn(async () => ({ newPassword: 'test-generated' })) }
      const historical = { capabilities: { supportsPasswordReset: false }, sendPasswordResetEmail: vi.fn(), resetPassword: vi.fn() }
      const getPublicClient = vi.fn((siteId: string) => siteId === 'solov' ? primary : historical)
      const { accountService } = register(undefined, undefined, undefined, undefined, undefined, undefined, {
        realmAccounts: { getSiteId: () => 'solov-api', getPublicClient } as never,
      })
      const send = electronMocks.handlers.get('account:send-reset-code')!
      const reset = electronMocks.handlers.get('account:reset-password')!
      await expect(send(trustedEvent(), 'same@example.test', 'solov')).resolves.toBeUndefined()
      await expect(reset(trustedEvent(), { email: 'same@example.test', token: 'test-code' }, 'solov')).resolves.toEqual({ newPassword: 'test-generated' })
      expect(primary.sendPasswordResetEmail).toHaveBeenCalledExactlyOnceWith('same@example.test')
      expect(primary.resetPassword).toHaveBeenCalledExactlyOnceWith({ email: 'same@example.test', token: 'test-code' })
      for (const siteId of ['solov-api', undefined]) {
        expect(() => send(trustedEvent(), 'same@example.test', siteId)).toThrow('所选账号暂不支持')
        expect(() => reset(trustedEvent(), { email: 'same@example.test', token: 'test-code' }, siteId)).toThrow('所选账号暂不支持')
      }
      expect(primary.sendPasswordResetEmail).toHaveBeenCalledTimes(1)
      expect(primary.resetPassword).toHaveBeenCalledTimes(1)
      expect(historical.sendPasswordResetEmail).not.toHaveBeenCalled()
      expect(historical.resetPassword).not.toHaveBeenCalled()
      expect(accountService.sendPasswordResetEmail).not.toHaveBeenCalled()
      expect(accountService.resetPassword).not.toHaveBeenCalled()
    })
    it('rejects invalid sources and unsupported sources without the multi-account service', () => {
      const { accountService } = register()
      const send = electronMocks.handlers.get('account:send-reset-code')!
      const reset = electronMocks.handlers.get('account:reset-password')!
      for (const siteId of ['solov-api', 'invalid', null, {}]) {
        expect(() => send(trustedEvent(), 'same@example.test', siteId)).toThrow()
        expect(() => reset(trustedEvent(), { email: 'same@example.test', token: 'test-code' }, siteId)).toThrow()
      }
      expect(accountService.sendPasswordResetEmail).not.toHaveBeenCalled()
      expect(accountService.resetPassword).not.toHaveBeenCalled()
    })
    it('trims a valid email and forwards it to the account service', async () => {
      const { accountService } = register()
      const handler = electronMocks.handlers.get('account:send-reset-code')!

      await expect(handler(trustedEvent(), '  new-user@example.com  ')).resolves.toBeUndefined()

      expect(accountService.sendPasswordResetEmail).toHaveBeenCalledWith('new-user@example.com')
    })

    it('rejects a missing, blank, or non-string email', () => {
      register()
      const handler = electronMocks.handlers.get('account:send-reset-code')!

      expect(() => handler(trustedEvent(), undefined)).toThrow('邮箱地址格式错误')
      expect(() => handler(trustedEvent(), '   ')).toThrow('邮箱地址格式错误')
      expect(() => handler(trustedEvent(), 42)).toThrow('邮箱地址格式错误')
    })

    it('rejects a non-empty value that is not a well-formed email address', () => {
      register()
      const handler = electronMocks.handlers.get('account:send-reset-code')!

      expect(() => handler(trustedEvent(), 'not-an-email')).toThrow('请输入正确的邮箱地址')
    })

    it('never reaches the account service -- and never the real production client -- when validation fails', () => {
      const { accountService } = register()
      const handler = electronMocks.handlers.get('account:send-reset-code')!

      expect(() => handler(trustedEvent(), 'not-an-email')).toThrow()
      expect(accountService.sendPasswordResetEmail).not.toHaveBeenCalled()
    })
  })

  describe('parseAccountPasswordResetInput (account:reset-password)', () => {
    it('parses a valid reset payload and forwards it to the account service', async () => {
      const { accountService } = register()
      vi.mocked(accountService.resetPassword).mockResolvedValue({ newPassword: 'freshly-generated-1' })
      const handler = electronMocks.handlers.get('account:reset-password')!

      await expect(handler(trustedEvent(), {
        email: '  new-user@example.com  ',
        token: '  abc123token  ',
      })).resolves.toEqual({ newPassword: 'freshly-generated-1' })

      expect(accountService.resetPassword).toHaveBeenCalledWith({
        email: 'new-user@example.com',
        token: 'abc123token',
      })
    })

    it('rejects a non-record payload', () => {
      register()
      const handler = electronMocks.handlers.get('account:reset-password')!

      expect(() => handler(trustedEvent(), 'nope')).toThrow('重置密码信息格式错误')
      expect(() => handler(trustedEvent(), null)).toThrow('重置密码信息格式错误')
    })

    it('rejects a missing or malformed email using the same rule as account:send-reset-code', () => {
      register()
      const handler = electronMocks.handlers.get('account:reset-password')!

      expect(() => handler(trustedEvent(), { token: 'abc123' })).toThrow('邮箱地址格式错误')
      expect(() => handler(trustedEvent(), { email: 'not-an-email', token: 'abc123' })).toThrow('请输入正确的邮箱地址')
    })

    it('rejects a missing or blank token', () => {
      register()
      const handler = electronMocks.handlers.get('account:reset-password')!

      expect(() => handler(trustedEvent(), { email: 'a@b.com' })).toThrow('重置码格式错误')
      expect(() => handler(trustedEvent(), { email: 'a@b.com', token: '   ' })).toThrow('重置码格式错误')
    })

    it('rejects an oversized token', () => {
      register()
      const handler = electronMocks.handlers.get('account:reset-password')!

      expect(() => handler(trustedEvent(), { email: 'a@b.com', token: 'x'.repeat(257) })).toThrow('重置码格式错误')
    })

    it('never reaches the account service -- and never the real production client -- when validation fails', () => {
      const { accountService } = register()
      const handler = electronMocks.handlers.get('account:reset-password')!

      expect(() => handler(trustedEvent(), { email: 'not-an-email', token: 'abc' })).toThrow()
      expect(accountService.resetPassword).not.toHaveBeenCalled()
    })

    it('forgets the remembered password of the account that was just reset', async () => {
      const store = {
        read: vi.fn(async () => ({ version: 1 as const, identifier: 'New-User@Example.com', password: 'forgotten-1' })),
        save: vi.fn(async () => undefined),
        clear: vi.fn(async () => undefined),
      }
      register(undefined, undefined, undefined, undefined, store)
      const handler = electronMocks.handlers.get('account:reset-password')!
      await expect(handler(trustedEvent(), { email: 'new-user@example.com', token: 'abc123token' }))
        .resolves.toEqual({ newPassword: 'stub-generated-password' })
      expect(store.clear).toHaveBeenCalledTimes(1)
      expect(store.save).not.toHaveBeenCalled()
    })

    it('forgets a username-keyed remembered login only when the hints say it is the same account', async () => {
      const store = {
        read: vi.fn(async () => ({ version: 1 as const, identifier: 'alice', password: 'forgotten-1' })),
        save: vi.fn(async () => undefined),
        clear: vi.fn(async () => undefined),
      }
      const owners: Record<string, { realmId: string, userId: string }> = {
        'alice@example.com': { realmId: 'xm-account', userId: '7' },
        alice: { realmId: 'xm-account', userId: '7' },
        bob: { realmId: 'xm-account', userId: '8' },
      }
      const primary = { resetPassword: vi.fn(async () => ({ newPassword: 'test-generated' })) }
      register(undefined, undefined, undefined, undefined, undefined, undefined, {
        realmAccounts: { getSiteId: () => 'solov', getPublicClient: () => primary, loginHintOwner: async (id: string) => owners[id] ?? null } as never,
        accountCredentialsForSite: () => store,
      })
      const handler = electronMocks.handlers.get('account:reset-password')!
      await handler(trustedEvent(), { email: 'alice@example.com', token: 'abc' }, 'solov')
      expect(store.clear).toHaveBeenCalledTimes(1)
      store.read.mockResolvedValue({ version: 1, identifier: 'bob', password: 'still-good' })
      await handler(trustedEvent(), { email: 'alice@example.com', token: 'abc' }, 'solov')
      await handler(trustedEvent(), { email: 'carol@example.com', token: 'abc' }, 'solov')
      expect(store.clear).toHaveBeenCalledTimes(1)
    })

    it('keeps the remembered login when the reset fails', async () => {
      const { accountService } = register(undefined, undefined, undefined, undefined, {
        read: async () => ({ version: 1, identifier: 'a@b.com', password: 'x' }),
        save: vi.fn(async () => undefined),
        clear: vi.fn(async () => undefined),
      })
      vi.mocked(accountService.resetPassword).mockRejectedValue(new Error('重置链接已失效'))
      await expect(electronMocks.handlers.get('account:reset-password')!(trustedEvent(), { email: 'a@b.com', token: 'abc' }))
        .rejects.toThrow('重置链接已失效')
    })
  })

  describe('account:get-profile', () => {
    it('takes no arguments and returns the account service result as-is', async () => {
      const { accountService } = register()
      const profile = {
        userId: 42,
        username: 'tester',
        displayName: null,
        email: 'tester@example.com',
        group: 'default',
        quota: 1_000_000,
        usedQuota: 250_000,
        requestCount: 12,
        affCode: 'ABC123',
        affCount: 3,
        affQuota: 25_000,
        affHistoryQuota: 75_000,
      }
      vi.mocked(accountService.getProfile).mockResolvedValue(profile)
      const handler = electronMocks.handlers.get('account:get-profile')!

      await expect(handler(trustedEvent())).resolves.toEqual(profile)
      expect(accountService.getProfile).toHaveBeenCalledWith()
    })
  })

  describe('parseAccountUsageQuery (account:get-usage)', () => {
    it('forwards Sub2API calendar dates, timezone, IDs and billing source across IPC', async () => {
      const { accountService } = register()
      vi.mocked(accountService.getUsage).mockResolvedValue({ page: 1, pageSize: 10, total: 0, records: [], stats: { quota: 0, rpm: null, tpm: null } })
      const handler = electronMocks.handlers.get('account:get-usage')!
      const query = { startDate: '2026-09-08', endDate: '2026-09-08', timezone: 'Asia/Shanghai', apiKeyId: 4, groupId: 5, billingType: 0 }
      await handler(trustedEvent(), query)
      expect(accountService.getUsage).toHaveBeenCalledWith(query)
    })

    it('rejects invalid or mixed calendar filters before reaching a backend', () => {
      const { accountService } = register()
      const handler = electronMocks.handlers.get('account:get-usage')!
      for (const query of [{ startDate: '2026-02-30' }, { timezone: 'invalid/zone' }, { apiKeyId: 0 }, { groupId: '5' },
        { billingType: 2 }, { startDate: '2026-09-08', startTimestamp: 1 }, { startDate: '2026-09-10', endDate: '2026-09-08' }]) {
        expect(() => handler(trustedEvent(), query)).toThrow()
      }
      expect(accountService.getUsage).not.toHaveBeenCalled()
    })

    it('parses a valid page/pageSize query and forwards it to the account service', async () => {
      const { accountService } = register()
      const page = { page: 2, pageSize: 20, total: 45, records: [], stats: { quota: 0, rpm: 0, tpm: 0 } }
      vi.mocked(accountService.getUsage).mockResolvedValue(page)
      const handler = electronMocks.handlers.get('account:get-usage')!

      await expect(handler(trustedEvent(), { page: 2, pageSize: 20 })).resolves.toEqual(page)
      expect(accountService.getUsage).toHaveBeenCalledWith({ page: 2, pageSize: 20 })
    })

    it('validates and forwards the complete usage filter set', async () => {
      const { accountService } = register()
      const page = { page: 1, pageSize: 50, total: 0, records: [], stats: { quota: 0, rpm: 0, tpm: 0 } }
      vi.mocked(accountService.getUsage).mockResolvedValue(page)
      const handler = electronMocks.handlers.get('account:get-usage')!
      const query = {
        page: 1, pageSize: 50, type: 2, startTimestamp: 1_700_000_000, endTimestamp: 1_700_086_400,
        modelName: ' gpt-5 ', tokenName: ' codex ', group: ' codex-pro ',
        requestId: ' req-1 ', upstreamRequestId: ' up-1 ',
      }

      await handler(trustedEvent(), query)

      expect(accountService.getUsage).toHaveBeenCalledWith({
        ...query, modelName: 'gpt-5', tokenName: 'codex', group: 'codex-pro', requestId: 'req-1', upstreamRequestId: 'up-1',
      })
    })

    it('forwards a totals-only request, drops a false one and refuses anything but a boolean', async () => {
      const { accountService } = register()
      vi.mocked(accountService.getUsage).mockResolvedValue({ page: 1, pageSize: 0, total: 0, records: [], stats: { quota: 0, rpm: 0, tpm: 0 } })
      const handler = electronMocks.handlers.get('account:get-usage')!

      await handler(trustedEvent(), { type: 2, statsOnly: true })
      expect(vi.mocked(accountService.getUsage).mock.calls[0][0]).toMatchObject({ type: 2, statsOnly: true })
      // 历史账号那边见到不认识的字段就整个拒掉，false 不往下传。
      await handler(trustedEvent(), { statsOnly: false })
      expect(vi.mocked(accountService.getUsage).mock.calls[1][0]?.statsOnly).toBeUndefined()
      expect(() => handler(trustedEvent(), { statsOnly: 'yes' })).toThrow('用量查询参数格式错误')
      expect(accountService.getUsage).toHaveBeenCalledTimes(2)
    })

    it('defaults to an empty query object when no input is given', async () => {
      const { accountService } = register()
      vi.mocked(accountService.getUsage).mockResolvedValue({ page: 1, pageSize: 10, total: 0, records: [], stats: { quota: 0, rpm: 0, tpm: 0 } })
      const handler = electronMocks.handlers.get('account:get-usage')!

      await handler(trustedEvent(), undefined)

      expect(accountService.getUsage).toHaveBeenCalledWith({})
    })

    it('rejects a non-record payload', () => {
      register()
      const handler = electronMocks.handlers.get('account:get-usage')!

      expect(() => handler(trustedEvent(), 'nope')).toThrow('用量查询参数格式错误')
      expect(() => handler(trustedEvent(), null)).toThrow('用量查询参数格式错误')
    })

    it('rejects a non-integer or out-of-range page', () => {
      register()
      const handler = electronMocks.handlers.get('account:get-usage')!

      expect(() => handler(trustedEvent(), { page: 0 })).toThrow('页码格式错误')
      expect(() => handler(trustedEvent(), { page: 1.5 })).toThrow('页码格式错误')
      expect(() => handler(trustedEvent(), { page: 'x' })).toThrow('页码格式错误')
    })

    it('rejects a page size outside 1..100 -- new-api clamps to 100 server-side (common/page_info.go)', () => {
      register()
      const handler = electronMocks.handlers.get('account:get-usage')!

      expect(() => handler(trustedEvent(), { pageSize: 101 })).toThrow('分页大小格式错误')
      expect(() => handler(trustedEvent(), { pageSize: 0 })).toThrow('分页大小格式错误')
    })

    it('rejects unknown fields, invalid types, reversed time ranges and unbounded text', () => {
      const { accountService } = register()
      const handler = electronMocks.handlers.get('account:get-usage')!

      expect(() => handler(trustedEvent(), { surprise: true })).toThrow('未知字段')
      expect(() => handler(trustedEvent(), { type: 8 })).toThrow('日志类型格式错误')
      expect(() => handler(trustedEvent(), { startTimestamp: 20, endTimestamp: 10 })).toThrow('开始时间不能晚于结束时间')
      expect(() => handler(trustedEvent(), { modelName: 'x'.repeat(129) })).toThrow('模型名称不能超过 128 个字符')
      expect(accountService.getUsage).not.toHaveBeenCalled()
    })

    it('never reaches the account service -- and never the real production client -- when validation fails', () => {
      const { accountService } = register()
      const handler = electronMocks.handlers.get('account:get-usage')!

      expect(() => handler(trustedEvent(), { pageSize: 999 })).toThrow()
      expect(accountService.getUsage).not.toHaveBeenCalled()
    })
  })

  describe('parseAccountDashboardQuery (account:get-dashboard)', () => {
    it('forwards a valid time range', async () => {
      const { accountService } = register()
      const data = {
        startTimestamp: 1_700_000_000,
        endTimestamp: 1_700_086_400,
        buckets: [],
        models: [],
        quota: 0,
        count: 0,
        tokens: 0,
        discardedCount: 0,
      }
      vi.mocked(accountService.getDashboard).mockResolvedValue(data)
      const handler = electronMocks.handlers.get('account:get-dashboard')!
      await expect(handler(trustedEvent(), {
        startTimestamp: data.startTimestamp, endTimestamp: data.endTimestamp,
      })).resolves.toEqual(data)
      expect(accountService.getDashboard).toHaveBeenCalledWith({
        startTimestamp: data.startTimestamp, endTimestamp: data.endTimestamp,
      })
    })

    it('rejects malformed, reversed, oversized and unknown ranges', () => {
      const { accountService } = register()
      const handler = electronMocks.handlers.get('account:get-dashboard')!
      expect(() => handler(trustedEvent(), undefined)).toThrow('格式错误')
      expect(() => handler(trustedEvent(), { startTimestamp: 20, endTimestamp: 10 })).toThrow('开始时间不能晚于结束时间')
      expect(() => handler(trustedEvent(), { startTimestamp: 1, endTimestamp: 2_592_002 })).toThrow('不能超过 30 天')
      expect(() => handler(trustedEvent(), { startTimestamp: 1, endTimestamp: 2, userId: 9 })).toThrow('未知字段')
      expect(accountService.getDashboard).not.toHaveBeenCalled()
    })

    // 11-18 D11: the home week-spend loader reads the session, then queries the
    // dashboard in separate calls. A switch in between used to return the new
    // account's spend, which the renderer then filed under the old account.
    it('refuses a query made for an account that is no longer the current one', () => {
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 8 } as never })
      register(undefined, undefined, undefined, accountService)
      const handler = electronMocks.handlers.get('account:get-dashboard')!
      const range = { startTimestamp: 1_700_000_000, endTimestamp: 1_700_086_400 }
      expect(() => handler(trustedEvent(), range, 'xm-account:7')).toThrow('账号刚刚切换，请重试')
      // Same user id on the other site is a different account.
      expect(() => handler(trustedEvent(), range, 'api-account:8')).toThrow('账号刚刚切换，请重试')
      expect(() => handler(trustedEvent(), range, 'xm-account:guest')).toThrow('账号刚刚切换，请重试')
      expect(accountService.getDashboard).not.toHaveBeenCalled()
    })

    it('checks the expected account in the same tick that starts the request', async () => {
      const accountService = accountServiceStub()
      let userId = 7
      vi.mocked(accountService.getSessionState).mockImplementation(() => ({ authenticated: true, account: { userId } as never }))
      vi.mocked(accountService.getDashboard).mockImplementation(async () => {
        // The request is already bound to account 7 by the time anything else runs.
        userId = 8
        return { startTimestamp: 1, endTimestamp: 2, buckets: [], models: [], quota: 100, count: 1, tokens: 1, discardedCount: 0 }
      })
      register(undefined, undefined, undefined, accountService)
      const handler = electronMocks.handlers.get('account:get-dashboard')!
      const pending = handler(trustedEvent(), { startTimestamp: 1, endTimestamp: 2 }, 'xm-account:7')
      expect(accountService.getDashboard).toHaveBeenCalledTimes(1)
      await expect(pending).resolves.toMatchObject({ quota: 100 })
      expect(() => handler(trustedEvent(), { startTimestamp: 1, endTimestamp: 2 }, 'xm-account:7')).toThrow('账号刚刚切换')
      expect(accountService.getDashboard).toHaveBeenCalledTimes(1)
    })

    it('tells the two account sites apart by the active site', async () => {
      const accountService = { ...accountServiceStub(), getActiveSiteId: vi.fn(() => 'solov-api' as const) }
      vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 7 } as never })
      vi.mocked(accountService.getDashboard).mockResolvedValue({ startTimestamp: 1, endTimestamp: 2, buckets: [], models: [], quota: 0, count: 0, tokens: 0, discardedCount: 0 })
      register(undefined, undefined, undefined, accountService)
      const handler = electronMocks.handlers.get('account:get-dashboard')!
      expect(() => handler(trustedEvent(), { startTimestamp: 1, endTimestamp: 2 }, 'xm-account:7')).toThrow('账号刚刚切换')
      await expect(handler(trustedEvent(), { startTimestamp: 1, endTimestamp: 2 }, 'api-account:7')).resolves.toMatchObject({ quota: 0 })
    })

    it('rejects a malformed expected account before calling the service', () => {
      const { accountService } = register()
      const handler = electronMocks.handlers.get('account:get-dashboard')!
      const range = { startTimestamp: 1, endTimestamp: 2 }
      for (const scope of [7, '', 'xm-account:', 'xm-account:0', 'other:7', 'xm-account:7 ', 'xm-account:../7', null]) {
        expect(() => handler(trustedEvent(), range, scope)).toThrow('数据看板查询的账号格式错误')
      }
      expect(accountService.getDashboard).not.toHaveBeenCalled()
    })
  })

  describe('parseAccountTaskQuery (account:get-tasks)', () => {
    it('trims and forwards the complete task filter set', async () => {
      const { accountService } = register()
      const page = { page: 2, pageSize: 20, total: 1, tasks: [] }
      vi.mocked(accountService.getTasks).mockResolvedValue(page)
      const handler = electronMocks.handlers.get('account:get-tasks')!

      await expect(handler(trustedEvent(), {
        page: 2, pageSize: 20, platform: ' openai ', taskId: ' task_1 ',
        status: 'IN_PROGRESS', action: ' video ',
        startTimestamp: 1_700_000_000, endTimestamp: 1_700_086_400,
      })).resolves.toEqual(page)
      expect(accountService.getTasks).toHaveBeenCalledWith({
        page: 2, pageSize: 20, platform: 'openai', taskId: 'task_1',
        status: 'IN_PROGRESS', action: 'video',
        startTimestamp: 1_700_000_000, endTimestamp: 1_700_086_400,
      })
    })

    it('rejects unknown fields, invalid statuses and reversed time ranges before calling the service', () => {
      const { accountService } = register()
      const handler = electronMocks.handlers.get('account:get-tasks')!
      expect(() => handler(trustedEvent(), { channelId: 9 })).toThrow('未知字段')
      expect(() => handler(trustedEvent(), { status: 'done' })).toThrow('任务状态格式错误')
      expect(() => handler(trustedEvent(), { startTimestamp: 20, endTimestamp: 10 })).toThrow('开始时间不能晚于结束时间')
      expect(() => handler(trustedEvent(), { taskId: 'x'.repeat(257) })).toThrow('任务 ID不能超过 256 个字符')
      expect(accountService.getTasks).not.toHaveBeenCalled()
    })
  })

  describe('parseAccountKeysQuery (account:list-keys)', () => {
    it('parses a valid page/pageSize query and forwards it to the account service', async () => {
      const { accountService } = register()
      const page = { page: 2, pageSize: 20, total: 45, keys: [] }
      vi.mocked(accountService.listKeys).mockResolvedValue(page)
      const handler = electronMocks.handlers.get('account:list-keys')!

      await expect(handler(trustedEvent(), { page: 2, pageSize: 20 })).resolves.toEqual(page)
      expect(accountService.listKeys).toHaveBeenCalledWith({ page: 2, pageSize: 20 })
    })

    it('defaults to an empty query object when no input is given', async () => {
      const { accountService } = register()
      vi.mocked(accountService.listKeys).mockResolvedValue({ page: 1, pageSize: 10, total: 0, keys: [] })
      const handler = electronMocks.handlers.get('account:list-keys')!

      await handler(trustedEvent(), undefined)

      expect(accountService.listKeys).toHaveBeenCalledWith({})
    })

    it('rejects a non-record payload', () => {
      register()
      const handler = electronMocks.handlers.get('account:list-keys')!

      expect(() => handler(trustedEvent(), 'nope')).toThrow('密钥查询参数格式错误')
      expect(() => handler(trustedEvent(), null)).toThrow('密钥查询参数格式错误')
    })

    it('rejects a non-integer or out-of-range page', () => {
      register()
      const handler = electronMocks.handlers.get('account:list-keys')!

      expect(() => handler(trustedEvent(), { page: 0 })).toThrow('页码格式错误')
      expect(() => handler(trustedEvent(), { page: 1.5 })).toThrow('页码格式错误')
    })

    it('rejects a page size outside 1..100 -- new-api clamps to 100 server-side (common/page_info.go)', () => {
      register()
      const handler = electronMocks.handlers.get('account:list-keys')!

      expect(() => handler(trustedEvent(), { pageSize: 101 })).toThrow('分页大小格式错误')
      expect(() => handler(trustedEvent(), { pageSize: 0 })).toThrow('分页大小格式错误')
    })

    it('searches every page in the main process when a keyword is given and never sends it to the backend', async () => {
      const { accountService } = register()
      const key = (id: number, name: string) => ({ id, name, maskedKey: 'sk-****', group: 'default', status: 1, remainQuota: 0, unlimitedQuota: true, usedQuota: 0, createdAt: '', expiredAt: null, accessedAt: null })
      vi.mocked(accountService.listKeys).mockImplementation(async (query) => query?.page === 1
        ? { page: 1, pageSize: 100, total: 101, keys: Array.from({ length: 100 }, (_, index) => key(index + 1, `key-${index + 1}`)) }
        : { page: 2, pageSize: 100, total: 101, keys: [key(101, 'Wanted Key')] })
      const handler = electronMocks.handlers.get('account:list-keys')!

      const result = await handler(trustedEvent(), { page: 1, pageSize: 20, keyword: '  wanted ' }) as AccountKeysPage
      expect(result.total).toBe(1)
      expect(result.keys.map((entry) => entry.id)).toEqual([101])
      expect(vi.mocked(accountService.listKeys).mock.calls).toEqual([[{ page: 1, pageSize: 100 }], [{ page: 2, pageSize: 100 }]])
    })

    it('rejects a keyword that is not a short string', () => {
      register()
      const handler = electronMocks.handlers.get('account:list-keys')!

      expect(() => handler(trustedEvent(), { keyword: 1 })).toThrow('搜索词格式错误')
      expect(() => handler(trustedEvent(), { keyword: 'x'.repeat(65) })).toThrow('搜索词不能超过 64 个字符')
    })

    it('never reaches the account service -- and never the real production client -- when validation fails', () => {
      const { accountService } = register()
      const handler = electronMocks.handlers.get('account:list-keys')!

      expect(() => handler(trustedEvent(), { pageSize: 999 })).toThrow()
      expect(accountService.listKeys).not.toHaveBeenCalled()
    })
  })

  describe('diagnostics:probe-codex-responses', () => {
    it('requires explicit billing acknowledgement and never accepts a URL or Key', async () => {
      const probeCodexResponses = vi.fn(async (_expectedAccountScope: string) => ({
        ok: true, layer: 'network' as const, verificationLevel: 'responses-tool-json' as const,
        summary: 'm 能正常调用工具', nextStep: '无需处理',
        endpoint: 'https://fixture.invalid/v1/responses', model: 'm', detail: null,
        status: 200, durationMs: 5, checkedAt: '2026-09-28T00:00:00.000Z',
      }))
      register(serviceStub(), undefined, undefined, undefined, undefined, undefined, {}, {
        diagnosticsService: {
          run: vi.fn(), checkConnection: vi.fn(), checkExternalConnection: vi.fn(),
          probeCodexResponses, exportLatest: vi.fn(),
        },
      })
      const handler = electronMocks.handlers.get('diagnostics:probe-codex-responses')!
      expect(() => handler(trustedEvent(), false)).toThrow('请先勾选确认')
      expect(() => handler(trustedEvent(), { key: 'sk-hostile', url: 'https://elsewhere.invalid' })).toThrow('请先勾选确认')
      expect(() => handler(trustedEvent(), true, 'bad-scope')).toThrow('账号信息不对')
      expect(probeCodexResponses).not.toHaveBeenCalled()
      await expect(handler(trustedEvent(), true, 'xm-account:17')).resolves.toMatchObject({
        ok: true, verificationLevel: 'responses-tool-json',
      })
      expect(probeCodexResponses).toHaveBeenCalledExactlyOnceWith('xm-account:17')
    })
  })

  describe('diagnostics:fix and diagnostics:open-folder', () => {
    // 两个认名字的函数到点的时候才加载（开机不拉整套检查），没认出来的照样在动手之前就挡下。
    it('turns away a name it does not know before doing anything', async () => {
      const fix = vi.fn(async (kind: DiagnosticFixKind) => ({ kind, fixed: 1, machineRemaining: false }))
      register(serviceStub(), undefined, undefined, undefined, undefined, undefined, {}, {
        diagnosticsService: {
          run: vi.fn(), checkConnection: vi.fn(), checkExternalConnection: vi.fn(), exportLatest: vi.fn(), fix,
        },
      })
      const fixHandler = electronMocks.handlers.get('diagnostics:fix')!
      for (const value of ['../../etc', 'set-aside-codex-dotenv ', null, { kind: 'clear-user-overrides' }]) {
        await expect(fixHandler(trustedEvent(), value)).rejects.toThrow('不认识要处理的是哪一项')
      }
      expect(fix).not.toHaveBeenCalled()
      await expect(fixHandler(trustedEvent(), 'clear-user-overrides')).resolves.toEqual({ kind: 'clear-user-overrides', fixed: 1, machineRemaining: false })
      expect(fix).toHaveBeenCalledExactlyOnceWith('clear-user-overrides')

      const folderHandler = electronMocks.handlers.get('diagnostics:open-folder')!
      for (const value of ['C:\\Windows', 'logs', null]) {
        await expect(folderHandler(trustedEvent(), value)).rejects.toThrow('不认识要打开的文件夹')
      }
      expect(electronMocks.openPath).not.toHaveBeenCalled()
    })
  })

  describe('diagnostics:closed-proxy-hint', () => {
    // 开机那张失效代理提示：渲染层什么都不传，主进程只交回一个端口。
    it('hands back only what the main process found, whatever the renderer sends', async () => {
      const closedProxyHint = vi.fn(async () => ({ port: 7890 }))
      register(serviceStub(), undefined, undefined, undefined, undefined, undefined, {}, {
        diagnosticsService: {
          run: vi.fn(), checkConnection: vi.fn(), checkExternalConnection: vi.fn(), exportLatest: vi.fn(), closedProxyHint,
        },
      })
      const handler = electronMocks.handlers.get('diagnostics:closed-proxy-hint')!
      await expect(handler(trustedEvent(), { HTTPS_PROXY: 'http://127.0.0.1:1' })).resolves.toEqual({ port: 7890 })
      expect(closedProxyHint).toHaveBeenCalledExactlyOnceWith()
    })
  })

  describe('storage:inspect and storage:clean', () => {
    // 「星芒占用空间」那张卡只能说是哪一行、清哪一样，给不了路径（I5）。
    it('turns away anything but a known row or target before measuring or deleting', async () => {
      const storageUsage = {
        inspect: vi.fn(async () => ({ bytes: 1024 })),
        clean: vi.fn(async () => ({ freedBytes: 2048, kept: 0 })),
      }
      register(serviceStub(), undefined, undefined, undefined, undefined, undefined, {}, { storageUsage })
      const inspect = electronMocks.handlers.get('storage:inspect')!
      const clean = electronMocks.handlers.get('storage:clean')!
      for (const value of ['../../Windows', 'C:\\Users', 'chat', null, { part: 'works' }]) {
        await expect(inspect(trustedEvent(), value)).rejects.toThrow('不认识要算的是哪一样')
      }
      // 作品、聊天记录、日志只列大小，不给删。
      for (const value of ['works', 'chat-history', 'logs', '../backups', null]) {
        await expect(clean(trustedEvent(), value)).rejects.toThrow('不认识要清理的是哪一样')
      }
      expect(storageUsage.inspect).not.toHaveBeenCalled()
      expect(storageUsage.clean).not.toHaveBeenCalled()

      await expect(inspect(trustedEvent(), 'works')).resolves.toEqual({ bytes: 1024 })
      await expect(clean(trustedEvent(), 'thumbnails')).resolves.toEqual({ freedBytes: 2048, kept: 0 })
      expect(storageUsage.clean).toHaveBeenCalledExactlyOnceWith('thumbnails')
    })

    it('says this version cannot do it yet when the host gave no service', async () => {
      register(serviceStub())
      await expect(electronMocks.handlers.get('storage:inspect')!(trustedEvent(), 'logs')).rejects.toThrow('当前版本暂不支持计算占用空间')
    })
  })

  describe('diagnostics:check-connection on a rejected managed key', () => {
    const rejected = {
      ok: false, layer: 'credential' as const, provider: 'claude' as const, siteId: 'solov',
      summary: '密钥被拒绝（HTTP 401），可能已被吊销或属于其他账号', nextStep: '请先重新登录，再在首页重新写入密钥',
      endpoint: 'https://example.test/v1/messages', model: 'm', detail: '无效的令牌',
      status: 401, durationMs: 12, checkedAt: '2026-09-22T00:00:00.000Z',
    }
    const cached = [{ id: 21, provider: 'claude' as const, group: 'g', name: 'xingmang-desktop-claude', key: 'sk-claude-capped-0000' }]
    const accountKey = (overrides: Record<string, unknown>) => ({
      id: 21, name: 'xingmang-desktop-claude', maskedKey: 'sk-****', group: 'g', status: 1, remainQuota: 100,
      unlimitedQuota: false, usedQuota: 0, createdAt: '2026-09-01T00:00:00.000Z', expiredAt: null, accessedAt: null, ...overrides,
    })
    function setup(key: Record<string, unknown> | null, configuredKey = 'sk-claude-capped-0000') {
      const service = serviceStub()
      vi.mocked(service.revealApiKey).mockReturnValue(configuredKey)
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({
        authenticated: true,
        account: { userId: 7, username: 'alice', group: null, role: null, quota: null, usedQuota: null },
      })
      vi.mocked(accountService.listKeys).mockResolvedValue({ page: 1, pageSize: 100, total: key ? 1 : 0, keys: key ? [accountKey(key)] : [] })
      const managedCliKeys = { read: vi.fn(async () => cached), save: vi.fn(), remove: vi.fn() }
      const diagnosticsService = { run: vi.fn(), checkConnection: vi.fn(async () => rejected), checkExternalConnection: vi.fn(), exportLatest: vi.fn() }
      register(service, undefined, undefined, accountService, undefined, managedCliKeys, {}, { diagnosticsService })
      return electronMocks.handlers.get('diagnostics:check-connection')!
    }

    it('says the tool\'s cap is used up instead of offering a key rewrite', async () => {
      for (const key of [{ status: 4, remainQuota: 0 }, { status: 1, remainQuota: 0 }]) {
        const result = await setup(key)(trustedEvent(), 'claude') as typeof rejected
        expect(result.layer).toBe('quota')
        expect(result.summary).toContain('Claude Code 的额度已用完')
        expect(result.nextStep).not.toContain('重新写入')
        expect(result.endpoint).toBe(rejected.endpoint)
      }
    })

    it('keeps the credential verdict for an unlimited, still-funded, missing, or no-longer-configured key', async () => {
      for (const handler of [
        setup({ unlimitedQuota: true, remainQuota: 0 }),
        setup({ remainQuota: 100 }),
        setup(null),
        setup({ status: 4, remainQuota: 0 }, 'sk-user-typed-other-key'),
      ]) {
        await expect(handler(trustedEvent(), 'claude')).resolves.toEqual(rejected)
      }
    })
  })

  describe('account:list-keys in-use marking', () => {
    const row = (id: number) => ({
      id, name: `key-${id}`, maskedKey: 'sk-****abcd', group: 'default', status: 1, remainQuota: 0,
      unlimitedQuota: true, usedQuota: 0, createdAt: '2026-09-01T00:00:00.000Z', expiredAt: null, accessedAt: null,
    })
    const cached = [
      { id: 11, provider: 'claude' as const, group: 'g', name: 'xingmang-desktop-claude', key: 'sk-claude-in-use-000' },
      { id: 12, provider: 'codex' as const, group: 'g', name: 'xingmang-desktop-codex', key: 'sk-codex-replaced-000' },
    ]
    function signedIn(userId = 7) {
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({
        authenticated: true,
        account: { userId, username: 'alice', group: null, role: null, quota: null, usedQuota: null },
      })
      vi.mocked(accountService.listKeys).mockResolvedValue({ page: 1, pageSize: 20, total: 3, keys: [row(11), row(12), row(13)] })
      return accountService
    }
    function configured(service: ReturnType<typeof serviceStub>, keys: Partial<Record<string, string>>) {
      vi.mocked(service.revealApiKey).mockImplementation((provider) => keys[provider] ?? '')
    }

    it('marks only keys this app issued for a tool whose config still holds exactly that key', async () => {
      const service = serviceStub()
      configured(service, { claude: 'sk-claude-in-use-000', codex: 'sk-user-picked-other' })
      const managedCliKeys = { read: vi.fn(async () => cached), save: vi.fn(), remove: vi.fn() }
      register(service, undefined, undefined, signedIn(), undefined, managedCliKeys)
      const result = await electronMocks.handlers.get('account:list-keys')!(trustedEvent(), {}) as AccountKeysPage
      expect(managedCliKeys.read).toHaveBeenCalledWith(7)
      expect(result.keys.map((key) => key.managedProvider)).toEqual(['claude', undefined, undefined])
      expect(result.keys[1]).not.toHaveProperty('managedProvider')
      // Only the provider id crosses IPC; neither the cached nor the configured secret does (I3).
      expect(JSON.stringify(result)).not.toMatch(/sk-claude-in-use|sk-codex-replaced|sk-user-picked/)
    })

    it('never marks the key the retired Gemini CLI still holds', async () => {
      const service = serviceStub()
      configured(service, { claude: 'sk-claude-in-use-000', gemini: 'sk-gemini-left-behind-000' })
      const withGemini = [...cached, { id: 13, provider: 'gemini' as const, group: 'g', name: 'xingmang-desktop-gemini', key: 'sk-gemini-left-behind-000' }]
      const managedCliKeys = { read: vi.fn(async () => withGemini), save: vi.fn(), remove: vi.fn() }
      register(service, undefined, undefined, signedIn(), undefined, managedCliKeys)
      const result = await electronMocks.handlers.get('account:list-keys')!(trustedEvent(), {}) as AccountKeysPage
      expect(result.keys.map((key) => key.managedProvider)).toEqual(['claude', undefined, undefined])
      expect(vi.mocked(service.revealApiKey).mock.calls.map(([provider]) => provider)).not.toContain('gemini')
    })

    it('returns the unmarked list when the cache, a config, or the session cannot be trusted', async () => {
      const service = serviceStub()
      vi.mocked(service.revealApiKey).mockImplementation(() => { throw new Error('config unreadable') })
      const managedCliKeys = { read: vi.fn(async () => cached), save: vi.fn(), remove: vi.fn() }
      const accountService = signedIn()
      register(service, undefined, undefined, accountService, undefined, managedCliKeys)
      const handler = electronMocks.handlers.get('account:list-keys')!
      const plain = { page: 1, pageSize: 20, total: 3, keys: [row(11), row(12), row(13)] }
      await expect(handler(trustedEvent(), {})).resolves.toEqual(plain)
      configured(service, { claude: 'sk-claude-in-use-000' })
      managedCliKeys.read.mockRejectedValueOnce(new Error('cache corrupt'))
      await expect(handler(trustedEvent(), {})).resolves.toEqual(plain)
      managedCliKeys.read.mockImplementationOnce(async () => {
        vi.mocked(accountService.getSessionState).mockReturnValue({
          authenticated: true,
          account: { userId: 8, username: 'bob', group: null, role: null, quota: null, usedQuota: null },
        })
        return cached
      })
      await expect(handler(trustedEvent(), {})).resolves.toEqual(plain)
    })

    it('does not read the key cache when signed out', async () => {
      const managedCliKeys = { read: vi.fn(async () => cached), save: vi.fn(), remove: vi.fn() }
      const { accountService } = register(undefined, undefined, undefined, undefined, undefined, managedCliKeys)
      vi.mocked(accountService.listKeys).mockResolvedValue({ page: 1, pageSize: 20, total: 0, keys: [] })
      await electronMocks.handlers.get('account:list-keys')!(trustedEvent(), {})
      expect(managedCliKeys.read).not.toHaveBeenCalled()
    })
  })

  describe('parseAccountRevokeKeyId (account:revoke-key)', () => {
    it('parses a valid id and forwards it to the account service', async () => {
      const { accountService } = register()
      vi.mocked(accountService.revokeKey).mockResolvedValue(undefined)
      const handler = electronMocks.handlers.get('account:revoke-key')!

      await expect(handler(trustedEvent(), 42)).resolves.toBeUndefined()
      expect(accountService.revokeKey).toHaveBeenCalledWith(42)
    })

    it('invalidates only the initiating account cache when the session switches during revoke', async () => {
      const accountService = accountServiceStub()
      const accountA = {
        userId: 101,
        username: 'account-a',
        group: 'default',
        role: 1,
        quota: 1_000,
        usedQuota: 0,
      }
      const accountB = { ...accountA, userId: 202, username: 'account-b' }
      let currentAccount = accountA
      vi.mocked(accountService.getSessionState).mockImplementation(() => ({
        authenticated: true,
        account: currentAccount,
      }))
      let finishRevoke: () => void = () => {}
      vi.mocked(accountService.revokeKey).mockReturnValue(new Promise<void>((resolve) => {
        finishRevoke = resolve
      }))
      const managedCliKeys: NonNullable<Parameters<typeof registerIpcHandlers>[0]['managedCliKeys']> = {
        read: vi.fn(async () => []),
        save: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
      }
      const chatKeyStore = { removeByKeyId: vi.fn(async () => undefined) }
      register(
        serviceStub(),
        'C:\\app-data\\logs',
        undefined,
        accountService,
        undefined,
        managedCliKeys,
        { chatKeyStore },
      )
      const handler = electronMocks.handlers.get('account:revoke-key')!

      const pending = handler(trustedEvent(), 42)
      // The managed-key cache is read first, to learn whether a replacement must inherit limits.
      await vi.waitFor(() => expect(accountService.revokeKey).toHaveBeenCalledWith(42))
      currentAccount = accountB
      finishRevoke()
      await expect(pending).resolves.toBeUndefined()

      expect(managedCliKeys.remove).toHaveBeenCalledOnce()
      expect(managedCliKeys.remove).toHaveBeenCalledWith(101, 42)
      expect(managedCliKeys.remove).not.toHaveBeenCalledWith(202, 42)
      expect(chatKeyStore.removeByKeyId).toHaveBeenCalledOnce()
      expect(chatKeyStore.removeByKeyId).toHaveBeenCalledWith(101, 42)
      expect(chatKeyStore.removeByKeyId).not.toHaveBeenCalledWith(202, 42)
      expect(accountService.getSessionState).toHaveBeenCalledOnce()
    })

    it('keeps a successful remote revoke successful when one local cache cannot be cleared', async () => {
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({
        authenticated: true,
        account: {
          userId: 42,
          username: 'tester',
          group: 'default',
          role: 1,
          quota: 1_000,
          usedQuota: 0,
        },
      })
      vi.mocked(accountService.revokeKey).mockResolvedValue(undefined)
      const managedCliKeys: NonNullable<Parameters<typeof registerIpcHandlers>[0]['managedCliKeys']> = {
        read: vi.fn(async () => []),
        save: vi.fn(async () => undefined),
        remove: vi.fn(async () => { throw new Error('托管缓存损坏') }),
      }
      const chatKeyStore = { removeByKeyId: vi.fn(async () => undefined) }
      const { runtimeLog } = register(
        serviceStub(),
        'C:\\app-data\\logs',
        undefined,
        accountService,
        undefined,
        managedCliKeys,
        { chatKeyStore },
      )

      await expect(electronMocks.handlers.get('account:revoke-key')!(trustedEvent(), 42))
        .resolves.toBeUndefined()
      expect(chatKeyStore.removeByKeyId).toHaveBeenCalledWith(42, 42)
      expect(runtimeLog.exception).toHaveBeenCalledWith(
        'account',
        'key-cache-invalidation-failed',
        expect.any(Error),
        { userId: 42, keyId: 42, cache: 'managed-cli' },
      )
    })

    it('deletes the old app-issued key of a deleted group once the replacement is written, and clears both caches', async () => {
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({
        authenticated: true,
        account: { userId: 42, username: 'tester', group: 'default', role: 1, quota: 1_000, usedQuota: 0 },
      })
      vi.mocked(accountService.revokeKey).mockResolvedValue(undefined)
      // 站上删了 GPT，开了 GPT-Plus。
      vi.mocked(accountService.listUsableGroups).mockResolvedValue([{ name: 'GPT-Plus', description: '', ratio: 1 }])
      vi.mocked(accountService.listKeys).mockResolvedValue({ page: 1, pageSize: 100, total: 1, keys: [{
        id: 7, name: managedCliKeyProfiles.codex.keyName, maskedKey: 'sk-***', group: managedCliKeyProfiles.codex.group, status: 1,
        remainQuota: 0, unlimitedQuota: true, usedQuota: 0, createdAt: '2026-09-01T00:00:00.000Z', expiredAt: null, accessedAt: null,
      }] })
      vi.mocked(accountService.provisionCliKey).mockImplementation(async (input) => ({
        id: 99, name: input?.name ?? 'managed-key', key: `sk-new-${input?.group}`,
      }))
      const service = serviceStub()
      vi.mocked(service.fetchAvailableModels).mockResolvedValue(['gpt-6-astra'])
      const codex = managedCliKeyProfiles.codex
      const managedCliKeys: NonNullable<Parameters<typeof registerIpcHandlers>[0]['managedCliKeys']> = {
        read: vi.fn(async () => [{ id: 7, provider: 'codex' as const, group: codex.group, name: codex.keyName, key: 'sk-old' }]),
        save: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
      }
      const chatKeyStore = { removeByKeyId: vi.fn(async () => undefined) }
      const { runtimeLog } = register(service, 'C:\\app-data\\logs', undefined, accountService, undefined, managedCliKeys, { chatKeyStore })

      await expect(electronMocks.handlers.get('account:configure-managed-clis')!(
        trustedEvent(),
        { providers: ['codex'], preferredModels: {}, mode: 'merge' },
      )).resolves.toEqual({ configured: ['codex'], failed: [] })

      expect(service.saveConfig).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'codex', apiKey: 'sk-new-GPT-Plus' }), false, expect.any(Function), expect.any(Object),
      )
      expect(accountService.revokeKey).toHaveBeenCalledWith(7)
      expect(vi.mocked(service.saveConfig).mock.invocationCallOrder[0])
        .toBeLessThan(vi.mocked(accountService.revokeKey).mock.invocationCallOrder[0])
      expect(managedCliKeys.remove).toHaveBeenCalledWith(42, 7)
      expect(chatKeyStore.removeByKeyId).toHaveBeenCalledWith(42, 7)
      expect(runtimeLog.log).toHaveBeenCalledWith('info', 'account', 'managed-cli.old-key-revoked', expect.any(String), { keyId: 7 })
    })

    describe('replacing a limited key a tool is using', () => {
      const account = { userId: 42, username: 'tester', group: 'default', role: 1, quota: 1_000, usedQuota: 0 }
      const codex = managedCliKeyProfiles.codex
      const accountKey = (overrides: Partial<AccountKeysPage['keys'][number]>): AccountKeysPage['keys'][number] => ({
        id: 7,
        name: codex.keyName,
        maskedKey: 'sk-abcd****wxyz',
        group: codex.group,
        status: 1,
        remainQuota: 5_000,
        unlimitedQuota: false,
        usedQuota: 1_000,
        createdAt: '2026-09-01T00:00:00.000Z',
        expiredAt: '2099-01-01T00:00:00.000Z',
        accessedAt: null,
        ...overrides,
      })
      function setup(
        key: AccountKeysPage['keys'][number] | Error,
        keyReplacements?: ManagedKeyReplacementStore,
        cached = true,
        extraOptions: Partial<Parameters<typeof registerIpcHandlers>[0]> = {},
        accountService = accountServiceStub(),
      ) {
        const service = serviceStub()
        vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account })
        vi.mocked(accountService.revokeKey).mockResolvedValue(undefined)
        if (key instanceof Error) vi.mocked(accountService.listKeys).mockRejectedValue(key)
        else vi.mocked(accountService.listKeys).mockResolvedValue({ page: 1, pageSize: 100, total: 1, keys: [key] })
        vi.mocked(accountService.provisionCliKey).mockImplementation(async (input) => ({
          id: 99,
          name: input?.name ?? 'managed-key',
          key: `sk-new-${input?.name}`,
        }))
        vi.mocked(service.fetchAvailableModels).mockResolvedValue(['gpt-5.6-sol'])
        const managedCliKeys: NonNullable<Parameters<typeof registerIpcHandlers>[0]['managedCliKeys']> = {
          read: vi.fn(async () => []),
          save: vi.fn(async () => undefined),
          remove: vi.fn(async () => undefined),
        }
        if (cached) {
          vi.mocked(managedCliKeys.read).mockResolvedValueOnce([
            { id: 7, provider: 'codex', group: codex.group, name: codex.keyName, key: 'sk-old' },
          ])
        }
        register(service, 'C:\\app-data\\logs', undefined, accountService, undefined, managedCliKeys, {}, {
          ...extraOptions,
          ...(keyReplacements ? { keyReplacements } : {}),
        })
        return { accountService, service, managedCliKeys }
      }
      const configureCodex = () => electronMocks.handlers.get('account:configure-managed-clis')!(
        trustedEvent(),
        { providers: ['codex'], preferredModels: {}, intent: 'explicit', mode: 'merge' },
      )

      function sourceSwitchOptions(): Partial<Parameters<typeof registerIpcHandlers>[0]> {
        return {
          backupStore: {
            create: vi.fn(() => ({ id: 'before-source-switch' })),
            restore: vi.fn(() => ({ provider: 'codex', restoredBackupId: 'before-source-switch', preRestoreBackupId: 'before-restore' })),
          } as never,
          diagnosticsService: {
            run: vi.fn(),
            exportLatest: vi.fn(),
            checkExternalConnection: vi.fn(),
            checkConnection: vi.fn(async (): Promise<ConnectionCheckResult> => ({
              provider: 'codex', siteId: 'solov', ok: true, layer: 'network',
              summary: '模型清单检查通过', nextStep: '', endpoint: null, model: 'gpt-5.6-sol',
              detail: null, status: 200, durationMs: 1, checkedAt: '2026-09-28T00:00:00.000Z',
            })),
          },
        }
      }

      const switchCodexToAccount = () => electronMocks.handlers.get('config:switch-account-source')!(
        trustedEvent(), 'codex', 'account',
      )

      it.runIf(process.platform === 'win32').each([
        ['config.toml', 'official'], ['auth.json', 'account'],
      ] as const)('rejects read-only %s in the configured Codex home before switching to %s', async (name, target) => {
        const userHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-switch-preflight-')))
        const codexHome = path.join(userHome, 'custom-codex')
        const file = path.join(codexHome, name)
        try {
          fs.mkdirSync(codexHome)
          fs.writeFileSync(file, name === 'auth.json' ? '{}' : 'model = "custom"')
          fs.chmodSync(file, 0o444)
          const options = { ...sourceSwitchOptions(), providerRoots: { userHome, codexHome } }
          const { service, accountService } = setup(accountKey({}), undefined, true, options)
          const handler = electronMocks.handlers.get('config:switch-account-source')!

          await expect(handler(trustedEvent(), 'codex', target)).rejects.toThrow(/该文件已被设为只读.*原配置未改动.*取消只读/)
          expect(options.backupStore!.create).not.toHaveBeenCalled()
          expect(options.backupStore!.restore).not.toHaveBeenCalled()
          expect(service.saveConfig).not.toHaveBeenCalled()
          expect(service.switchToOfficialAccount).not.toHaveBeenCalled()
          expect(accountService.provisionCliKey).not.toHaveBeenCalled()

          fs.chmodSync(file, 0o600)
          await expect(handler(trustedEvent(), 'codex', target)).resolves.toMatchObject({ target })
          expect(options.backupStore!.create).toHaveBeenCalledOnce()
        } finally {
          if (fs.existsSync(file)) fs.chmodSync(file, 0o600)
          fs.rmSync(userHome, { recursive: true, force: true })
        }
      })

      it('blocks an admin-owned directory only when the tool cannot replace files in it', async () => {
        const userHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-switch-owner-')))
        const codexHome = path.join(userHome, 'custom-codex')
        const blocker = vi.spyOn(configFilesContext, 'resolveConfigWriteBlocker').mockReturnValue('adminOwned')
        const access = vi.spyOn(fs, 'accessSync')
        try {
          fs.mkdirSync(codexHome)
          const options = { ...sourceSwitchOptions(), providerRoots: { userHome, codexHome } }
          setup(accountKey({}), undefined, true, options)
          access.mockImplementationOnce(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) })
          await expect(switchCodexToAccount()).rejects.toThrow(/管理员所有.*原配置未改动.*写入权限/)
          expect(options.backupStore!.create).not.toHaveBeenCalled()
          expect(access).toHaveBeenCalledWith(codexHome, fs.constants.W_OK | fs.constants.X_OK)

          await expect(switchCodexToAccount()).resolves.toMatchObject({ target: 'account' })
          expect(options.backupStore!.create).toHaveBeenCalledOnce()
        } finally {
          access.mockRestore()
          blocker.mockRestore()
          fs.rmSync(userHome, { recursive: true, force: true })
        }
      })

      it.each(['fetchAvailableModels', 'saveConfig'] as const)(
        'treats a service outage in %s as untouched only before entering the writer', async (step) => {
          const options = sourceSwitchOptions()
          const { service } = setup(accountKey({}), undefined, true, options)
          service.restoreOfficialCredentials = vi.fn(async () => undefined)
          service.setOfficialSourcePreference = vi.fn(async () => undefined)
          vi.mocked(service[step]).mockRejectedValueOnce(new RealmAccountError('UNAVAILABLE'))
          const saving = step === 'saveConfig'

          await expect(switchCodexToAccount()).rejects.toThrow(saving ? '已恢复到切换前的配置' : '原配置未改动')
          expect(service.saveConfig).toHaveBeenCalledTimes(saving ? 1 : 0)
          expect(options.backupStore!.restore).toHaveBeenCalledTimes(saving ? 1 : 0)
          expect(service.restoreOfficialCredentials).toHaveBeenCalledTimes(saving ? 1 : 0)
          expect(service.setOfficialSourcePreference).toHaveBeenCalledTimes(saving ? 1 : 0)
        },
      )

      it('does not restore over the original files when model selection failed before saving', async () => {
        const options = sourceSwitchOptions()
        const { service } = setup(accountKey({}), undefined, true, options)
        vi.mocked(service.fetchAvailableModels).mockResolvedValue([])
        await expect(switchCodexToAccount()).rejects.toThrow(/原配置未改动/)
        expect(service.saveConfig).not.toHaveBeenCalled()
        expect(options.backupStore!.restore).not.toHaveBeenCalled()
      })

      it('inherits revoked key limits when switching the tool to the current account', async () => {
        const { accountService, service } = setup(accountKey({}), undefined, true, sourceSwitchOptions())
        await electronMocks.handlers.get('account:revoke-key')!(trustedEvent(), 7)

        await expect(switchCodexToAccount()).resolves.toMatchObject({ target: 'account', verified: true })

        expect(accountService.provisionCliKey).toHaveBeenCalledWith({
          name: codex.keyName, group: codex.group, remainQuota: 5_000, unlimitedQuota: false,
          expiredTime: Math.floor(Date.parse('2099-01-01T00:00:00.000Z') / 1000), fresh: true,
        })
        expect(service.saveConfig).toHaveBeenCalledWith(
          expect.objectContaining({ provider: 'codex' }), false, expect.any(Function),
          { source: 'account', automatic: false },
        )
      })

      // 来源没确认时配置窗口里只有「改用当前账号」：工具读不了的配置照原文件改只会报错，改走「立即修复」那一种：
      // 读不了的那份重建，Codex 只坏了 auth.json 时 config.toml 里客户自己的设置照留（X-1）。
      it('repairs a config the tool cannot read when switching it to the current account', async () => {
        for (const [current, mode] of [
          [{ configBroken: true }, 'repair'],
          [{ codexAuthBroken: true }, 'repair'],
          [{ configBroken: false, codexAuthBroken: false }, 'merge'],
        ] as const) {
          electronMocks.handlers.clear()
          const { service } = setup(accountKey({}), undefined, true, sourceSwitchOptions())
          vi.mocked(service.getConfig).mockReturnValue({ workspace: 'C:\\workspace', providers: { codex: current } } as never)

          await expect(switchCodexToAccount()).resolves.toMatchObject({ target: 'account', verified: true })

          expect(service.saveConfig).toHaveBeenCalledWith(
            expect.objectContaining({ provider: 'codex', mode }), false, expect.any(Function),
            { source: 'account', automatic: false },
          )
        }
      })

      it.each([
        ['codex', { codexAuthBroken: true }],
        ['claude', { configBroken: true }],
        ['grok', { grokModelIncomplete: true }],
      ] as const)('backs up before repairing %s for an explicit switch to official', async (provider, config) => {
        const options = sourceSwitchOptions()
        const { service } = setup(accountKey({}), undefined, false, options)
        vi.mocked(service.getConfig).mockReturnValue({ workspace: '', providers: { [provider]: config } } as never)
        await electronMocks.handlers.get('config:switch-account-source')!(trustedEvent(), provider, 'official')
        expect(service.switchToOfficialAccount).toHaveBeenCalledWith(provider, 'repair')
        expect(vi.mocked(options.backupStore!.create).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(service.switchToOfficialAccount).mock.invocationCallOrder[0])
      })

      it.each(['account', 'official'] as const)('chooses repair only for a broken Grok config when switching to %s', async (target) => {
        for (const [current, mode] of [[{ configBroken: true }, 'repair'], [{}, 'merge']] as const) {
          electronMocks.handlers.clear()
          const options = sourceSwitchOptions()
          const { service } = setup(accountKey({}), undefined, false, options)
          vi.mocked(service.fetchAvailableModels).mockResolvedValue(['grok-4.6'])
          vi.mocked(service.getConfig).mockReturnValue({ workspace: '', providers: { grok: current } } as never)

          await expect(electronMocks.handlers.get('config:switch-account-source')!(trustedEvent(), 'grok', target)).resolves.toMatchObject({ target })

          const write = target === 'account' ? service.saveConfig : service.switchToOfficialAccount
          expect(vi.mocked(options.backupStore!.create).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(write).mock.invocationCallOrder[0])
          if (target === 'official') expect(service.switchToOfficialAccount).toHaveBeenCalledWith('grok', mode)
          else expect(service.saveConfig).toHaveBeenCalledWith(
            expect.objectContaining({ provider: 'grok', mode }), false, expect.any(Function), { source: 'account', automatic: false },
          )
        }
      })

      // 0.2.24 深查「反复切换」N5：以前这里一个型号都不带，切回过官方再改用当前账号就回到默认型号。
      it('carries the model the customer chose into the account source switch', async () => {
        for (const [current, remembered, expected] of [
          [{ matchesRelay: false, model: 'gpt-5.5' }, 'gpt-5.4-mini', 'gpt-5.4-mini'],
          [{ matchesRelay: true, model: 'gpt-5.4-mini' }, 'gpt-5.6-sol', 'gpt-5.4-mini'],
          // Nothing to go by: the default, as before.
          [{ matchesRelay: false, model: '' }, null, DEFAULT_CODEX_MODEL],
        ] as const) {
          electronMocks.handlers.clear()
          const { service } = setup(accountKey({}), undefined, true, sourceSwitchOptions())
          vi.mocked(service.fetchAvailableModels).mockResolvedValue(['gpt-5.4-mini', 'gpt-5.6-sol', DEFAULT_CODEX_MODEL])
          vi.mocked(service.getConfig).mockReturnValue({ workspace: 'C:\\workspace', providers: { codex: current } } as never)
          const relayModelBeforeOfficial = vi.fn(() => remembered)
          service.relayModelBeforeOfficial = relayModelBeforeOfficial

          await expect(switchCodexToAccount()).resolves.toMatchObject({ target: 'account' })

          expect(service.saveConfig).toHaveBeenCalledWith(
            expect.objectContaining({ provider: 'codex', model: expected }), false, expect.any(Function),
            { source: 'account', automatic: false },
          )
          // A config already on the account site speaks for itself.
          expect(relayModelBeforeOfficial).toHaveBeenCalledTimes(current.matchesRelay ? 0 : 1)
        }
      })

      it('does not lift a used-up key cap through the account source switch', async () => {
        const { accountService, service } = setup(accountKey({ remainQuota: 0, status: 4 }), undefined, true, sourceSwitchOptions())
        await electronMocks.handlers.get('account:revoke-key')!(trustedEvent(), 7)

        await expect(switchCodexToAccount()).rejects.toThrow(managedKeyQuotaExhaustedMessage)

        expect(accountService.provisionCliKey).toHaveBeenCalledWith(expect.objectContaining({
          name: codex.keyName, remainQuota: 1, unlimitedQuota: false, fresh: true,
        }))
        expect(service.saveConfig).not.toHaveBeenCalled()
      })

      it('does not silently replace an expired key through the account source switch', async () => {
        const { accountService, service } = setup(accountKey({ expiredAt: '2020-01-01T00:00:00.000Z' }), undefined, true, sourceSwitchOptions())
        await electronMocks.handlers.get('account:revoke-key')!(trustedEvent(), 7)

        await expect(switchCodexToAccount()).rejects.toThrow(inheritedKeyExpiredMessage)

        expect(accountService.provisionCliKey).not.toHaveBeenCalledWith(expect.objectContaining({ name: codex.keyName }))
        expect(service.saveConfig).not.toHaveBeenCalled()
      })

      // KEY-04（yoyo 2026-12-14「到期确认改」）：以前第一次停下就把记下的额度设置删了，再点一次「重新更换」、
      // 首页「重新同步」或开机那一轮同步，都会悄悄签一把不限额、不设有效期的。
      it('keeps stopping at an expired key until the customer confirms, however often it is retried', async () => {
        const { accountService, service } = setup(accountKey({ expiredAt: '2020-01-01T00:00:00.000Z' }))
        await electronMocks.handlers.get('account:revoke-key')!(trustedEvent(), 7)

        for (let attempt = 0; attempt < 2; attempt += 1) {
          await expect(configureCodex()).resolves.toEqual({
            configured: [], failed: [expect.objectContaining({ provider: 'codex', message: inheritedKeyExpiredMessage })],
          })
        }
        await expect(electronMocks.handlers.get('account:sync-managed-cli-keys')!(trustedEvent()))
          .resolves.toMatchObject({ failed: [expect.objectContaining({ provider: 'codex', message: inheritedKeyExpiredMessage })] })

        expect(accountService.provisionCliKey).not.toHaveBeenCalledWith(expect.objectContaining({ name: codex.keyName }))
        expect(service.saveConfig).not.toHaveBeenCalled()
      })

      it('replaces an expired key once confirmed, keeping its cap and dropping only the expiry', async () => {
        const { accountService, service } = setup(accountKey({ expiredAt: '2020-01-01T00:00:00.000Z' }))
        await electronMocks.handlers.get('account:revoke-key')!(trustedEvent(), 7)
        await expect(configureCodex()).resolves.toMatchObject({ configured: [] })

        await expect(electronMocks.handlers.get('account:configure-managed-clis')!(trustedEvent(), {
          providers: ['codex'], preferredModels: {}, intent: 'explicit', mode: 'merge', confirmExpiredReplacement: true,
        })).resolves.toEqual({ configured: ['codex'], failed: [] })

        expect(accountService.provisionCliKey).toHaveBeenCalledWith({
          name: codex.keyName, group: codex.group, remainQuota: 5_000, unlimitedQuota: false, expiredTime: -1, fresh: true,
        })
        expect(service.saveConfig).toHaveBeenCalledWith(
          expect.objectContaining({ provider: 'codex', apiKey: `sk-new-${codex.keyName}` }), false, expect.any(Function), expect.any(Object),
        )
        // 换好了：记下的那份删掉，之后照常签，不再停。
        vi.mocked(accountService.provisionCliKey).mockClear()
        await expect(configureCodex()).resolves.toEqual({ configured: ['codex'], failed: [] })
        expect(accountService.provisionCliKey).toHaveBeenCalledWith({ name: codex.keyName, group: codex.group })
      })

      // KEY-04：一次确认只换点名的工具。另一把到期的要一直等，登录同步也不能顺手帮它确认。
      async function twoExpiredTools(siteId: 'solov' | 'solov-api') {
        const replacements = createMemoryManagedKeyReplacementStore()
        const expired = { remainQuota: siteId === 'solov' ? 5000 : 1.25, unlimitedQuota: false, expiredAt: '2020-01-01T00:00:00.000Z' }
        const other = { ...expired, remainQuota: 17 }
        await replacements.set(`${siteId}:42:codex`, expired)
        await replacements.set(`${siteId}:42:claude`, other)
        const profiles = resolveManagedCliKeyProfiles(siteId)
        const accountService = Object.assign(accountServiceStub(), { getActiveSiteId: vi.fn(() => siteId) })
        const { service, managedCliKeys } = setup(accountKey({}), replacements, false, {}, accountService)
        vi.mocked(accountService.listUsableGroups).mockResolvedValue(Object.values(profiles).map(({ group }) => ({ name: group, description: '', ratio: 1 })))
        vi.mocked(accountService.getSubscriptionSelf).mockResolvedValue({ billingPreference: null, activeSubscriptions: [], allSubscriptions: [] })
        vi.mocked(service.fetchAvailableModels).mockResolvedValue([DEFAULT_CODEX_MODEL, 'claude-opus-5-5'])
        let cached: StoredManagedCliKey[] = []
        managedCliKeys.getSiteId = accountService.getActiveSiteId
        vi.mocked(managedCliKeys.read).mockImplementation(async () => [...cached])
        vi.mocked(managedCliKeys.save).mockImplementation(async (_id, keys) => { cached = [...keys] })
        const confirm = (provider: 'codex' | 'claude') => electronMocks.handlers.get('account:configure-managed-clis')!(trustedEvent(), {
          providers: [provider], preferredModels: {}, intent: 'explicit', mode: 'merge', confirmExpiredReplacement: true,
        })
        return { confirm, accountService, service, managedCliKeys, replacements, expired, other, profiles }
      }

      it.each(['solov', 'solov-api'] as const)('honours only the named expiry confirmation on %s and leaves the other tool waiting', async (siteId) => {
        const { confirm, accountService, service, replacements, expired, other, profiles } = await twoExpiredTools(siteId)
        const otherSite = siteId === 'solov' ? 'solov-api' : 'solov'
        await replacements.set(`${otherSite}:42:codex`, other)
        await replacements.set(`${siteId}:43:codex`, other)

        await expect(confirm('codex')).resolves.toEqual({ configured: ['codex'], failed: [] })

        expect(accountService.provisionCliKey).toHaveBeenCalledExactlyOnceWith({
          name: profiles.codex.keyName, group: profiles.codex.group, remainQuota: expired.remainQuota, unlimitedQuota: false, expiredTime: -1, fresh: true,
        })
        expect(service.saveConfig).toHaveBeenCalledTimes(1)
        expect(await replacements.get(`${siteId}:42:codex`)).toBeNull()
        expect(await replacements.get(`${otherSite}:42:codex`)).toEqual(other)
        expect(await replacements.get(`${siteId}:43:codex`)).toEqual(other)
        await expect(electronMocks.handlers.get('account:sync-managed-cli-keys')!(trustedEvent())).resolves.toMatchObject({
          failed: [expect.objectContaining({ provider: 'claude', message: inheritedKeyExpiredMessage })],
        })
        expect(await replacements.get(`${siteId}:42:claude`)).toEqual(other)
        expect(accountService.provisionCliKey).not.toHaveBeenCalledWith(expect.objectContaining({ name: profiles.claude.keyName }))
        expect(accountService.provisionCliKey).toHaveBeenCalledWith({ name: profiles.grok.keyName, group: profiles.grok.group })
        await expect(confirm('claude')).resolves.toEqual({ configured: ['claude'], failed: [] })
        expect(accountService.provisionCliKey).toHaveBeenCalledWith(expect.objectContaining({
          name: profiles.claude.keyName, remainQuota: other.remainQuota, expiredTime: -1, fresh: true,
        }))
        expect(await replacements.get(`${siteId}:42:claude`)).toBeNull()
      })

      it('separates concurrent confirmations and preserves unrelated cache entries even if their groups moved', async () => {
        const { confirm, accountService, managedCliKeys, profiles } = await twoExpiredTools('solov')
        const untouched: StoredManagedCliKey[] = [
          { provider: 'grok', id: 3, group: 'Grok-Old', name: profiles.grok.keyName, key: 'sk-grok-old' },
          { provider: 'gemini', id: 4, group: 'Gemini-Old', name: profiles.gemini.keyName, key: 'sk-gemini-old' },
        ]
        await managedCliKeys.save(42, untouched)
        vi.mocked(managedCliKeys.save).mockClear()
        await expect(Promise.all([confirm('codex'), confirm('claude')])).resolves.toEqual([
          { configured: ['codex'], failed: [] }, { configured: ['claude'], failed: [] },
        ])
        expect(vi.mocked(accountService.provisionCliKey).mock.calls.map(([input]) => input?.name)).toEqual([profiles.codex.keyName, profiles.claude.keyName])
        expect(managedCliKeys.save).toHaveBeenCalledTimes(2)
        expect(await managedCliKeys.read(42)).toEqual([
          expect.objectContaining({ provider: 'claude', key: `sk-new-${profiles.claude.keyName}` }),
          expect.objectContaining({ provider: 'codex', key: `sk-new-${profiles.codex.keyName}` }),
          ...untouched,
        ])
      })

      it('does not apply a confirmation to another site with the same user id while the saved limits are being read', async () => {
        const { confirm, accountService, service, replacements, expired } = await twoExpiredTools('solov')
        const read = replacements.get
        vi.spyOn(replacements, 'get').mockImplementation(async (slot) => {
          const limit = await read(slot)
          if (slot === 'solov:42:codex') accountService.getActiveSiteId.mockReturnValue('solov-api')
          return limit
        })

        await expect(confirm('codex')).rejects.toThrow('账号已切换')
        expect(accountService.provisionCliKey).not.toHaveBeenCalled()
        expect(service.saveConfig).not.toHaveBeenCalled()
        expect(await read('solov:42:codex')).toEqual(expired)
      })

      it('stops a picked tool before issuing when the site changes while reading replacement limits', async () => {
        const { accountService, service, replacements } = await twoExpiredTools('solov')
        await replacements.remove('solov:42:codex')
        vi.spyOn(replacements, 'get').mockImplementationOnce(async () => {
          accountService.getActiveSiteId.mockReturnValue('solov-api')
          return null
        })
        await expect(electronMocks.handlers.get('account:configure-managed-clis')!(trustedEvent(), {
          providers: ['codex'], preferredModels: {}, intent: 'explicit',
        })).rejects.toThrow('账号已切换')
        expect(accountService.provisionCliKey).not.toHaveBeenCalled()
        expect(service.saveConfig).not.toHaveBeenCalled()
      })

      it('keeps a concurrent plain retry separate but shares the same confirmed issuance on a double click', async () => {
        const { confirm, accountService, profiles, replacements, other } = await twoExpiredTools('solov')
        await expect(Promise.all([configureCodex(), confirm('codex'), confirm('codex')])).resolves.toEqual([
          { configured: [], failed: [{ provider: 'codex', message: inheritedKeyExpiredMessage }] },
          { configured: ['codex'], failed: [] },
          { configured: ['codex'], failed: [] },
        ])
        const issues = vi.mocked(accountService.provisionCliKey).mock.calls.filter(([input]) => input?.name === profiles.codex.keyName)
        expect(issues).toHaveLength(1)
        expect(issues[0][0]).toMatchObject({ remainQuota: 5000, expiredTime: -1, fresh: true })
        expect(await replacements.get('solov:42:claude')).toEqual(other)
      })

      it.each([false, true])('reuses the confirmed capped key after a model check failed (cleanup failed: %s)', async (cleanupFailed) => {
        const { confirm, accountService, service, replacements, expired, other } = await twoExpiredTools('solov')
        if (cleanupFailed) vi.spyOn(replacements, 'remove').mockRejectedValueOnce(new Error('未能保存换新记录'))
        vi.mocked(service.fetchAvailableModels).mockRejectedValueOnce(new Error('模型查询失败，服务返回 401'))

        await expect(confirm('codex')).resolves.toMatchObject({ configured: [], failed: [{ provider: 'codex' }] })
        expect(await replacements.get('solov:42:codex')).toEqual(cleanupFailed ? expired : null)
        await expect(confirm('codex')).resolves.toEqual({ configured: ['codex'], failed: [] })
        expect(accountService.provisionCliKey).toHaveBeenCalledTimes(1)
        expect(await replacements.get('solov:42:codex')).toBeNull()
        expect(await replacements.get('solov:42:claude')).toEqual(other)
        expect(service.saveConfig).toHaveBeenCalledWith(
          expect.objectContaining({ provider: 'codex', apiKey: `sk-new-${codex.keyName}` }), false, expect.any(Function), expect.any(Object),
        )
      })

      it.each([false, true])('never reuses a pre-revocation cache entry in place of the confirmed key (cleanup failed: %s)', async (cleanupFailed) => {
        const { confirm, accountService, service, managedCliKeys, replacements } = await twoExpiredTools('solov')
        if (cleanupFailed) vi.spyOn(replacements, 'remove').mockRejectedValueOnce(new Error('未能保存换新记录'))
        const old: StoredManagedCliKey = { id: 7, provider: 'codex', group: codex.group, name: codex.keyName, key: 'sk-old' }
        await managedCliKeys.save(42, [old])
        vi.mocked(service.fetchAvailableModels).mockRejectedValueOnce(new Error('查询失败'))
        await expect(confirm('codex')).resolves.toMatchObject({ configured: [] })
        expect(service.fetchAvailableModels).toHaveBeenCalledWith(`sk-new-${codex.keyName}`, { bypassCache: true })
        await managedCliKeys.save(42, [old])

        await expect(confirm('codex')).resolves.toMatchObject({ configured: [], failed: [{ provider: 'codex' }] })
        expect(accountService.provisionCliKey).toHaveBeenCalledTimes(1)
        expect(service.fetchAvailableModels).toHaveBeenCalledTimes(1)
        expect(service.saveConfig).not.toHaveBeenCalled()
      })

      it('does not reuse an earlier confirmation when the pending cap has changed', async () => {
        const { confirm, accountService, service, replacements, expired } = await twoExpiredTools('solov')
        vi.spyOn(replacements, 'remove').mockRejectedValueOnce(new Error('未能保存换新记录'))
        vi.mocked(service.fetchAvailableModels).mockRejectedValueOnce(new Error('查询失败'))
        await expect(confirm('codex')).resolves.toMatchObject({ configured: [] })
        await replacements.set('solov:42:codex', { ...expired, remainQuota: 24 })

        await expect(confirm('codex')).resolves.toEqual({ configured: ['codex'], failed: [] })
        expect(accountService.provisionCliKey).toHaveBeenLastCalledWith(expect.objectContaining({ remainQuota: 24, fresh: true }))
      })

      it('does not issue a default key for a stale confirmation or reset other limits on a read error', async () => {
        const { confirm, accountService, replacements, other, service } = await twoExpiredTools('solov')
        await replacements.remove('solov:42:codex')
        await expect(confirm('codex')).resolves.toMatchObject({ configured: [], failed: [{ provider: 'codex' }] })
        vi.spyOn(replacements, 'get').mockRejectedValueOnce(new Error('读取失败'))
        await expect(confirm('codex')).resolves.toMatchObject({ configured: [], failed: [{ provider: 'codex' }] })
        expect(await replacements.get('solov:42:claude')).toEqual(other)
        expect(accountService.provisionCliKey).not.toHaveBeenCalled()
        expect(service.saveConfig).not.toHaveBeenCalled()
      })

      it('keeps even an expiry-only record if the confirmed replacement fails', async () => {
        const { confirm, accountService, replacements, expired, other } = await twoExpiredTools('solov')
        const expiryOnly = { ...expired, unlimitedQuota: true, remainQuota: 0 }
        await replacements.set('solov:42:codex', expiryOnly)
        vi.mocked(accountService.provisionCliKey).mockRejectedValue(new Error('签发失败'))

        await expect(confirm('codex')).resolves.toEqual({ configured: [], failed: [{ provider: 'codex', message: '签发失败' }] })
        expect(await replacements.get('solov:42:codex')).toEqual(expiryOnly)
        expect(await replacements.get('solov:42:claude')).toEqual(other)
      })

      it('accepts the expiry confirmation only for one explicitly named tool in merge mode', async () => {
        setup(accountKey({}))
        const configure = electronMocks.handlers.get('account:configure-managed-clis')!
        for (const input of [
          { providers: ['codex'], preferredModels: {}, confirmExpiredReplacement: true },
          { providers: ['codex'], preferredModels: {}, intent: 'automatic', confirmExpiredReplacement: true },
          { providers: ['codex'], preferredModels: {}, intent: 'explicit', mode: 'reset', confirmExpiredReplacement: true },
          { providers: ['codex'], preferredModels: {}, intent: 'explicit', confirmExpiredReplacement: 'yes' },
          { providers: ['codex', 'claude'], preferredModels: {}, intent: 'explicit', confirmExpiredReplacement: true },
        ]) {
          expect(() => configure(trustedEvent(), input)).toThrow()
        }
      })

      it('keeps pending key limits across a restart before switching account source', async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-key-source-switch-'))
        const filePath = path.join(directory, 'managed-key-replacements.json')
        try {
          setup(accountKey({}), createManagedKeyReplacementStore({ filePath }))
          await electronMocks.handlers.get('account:revoke-key')!(trustedEvent(), 7)
          electronMocks.handlers.clear()
          const { accountService } = setup(accountKey({}), createManagedKeyReplacementStore({ filePath }), false, sourceSwitchOptions())

          await expect(switchCodexToAccount()).resolves.toMatchObject({ verified: true })

          expect(accountService.provisionCliKey).toHaveBeenCalledWith(expect.objectContaining({
            name: codex.keyName, remainQuota: 5_000, unlimitedQuota: false, fresh: true,
          }))
          expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).toEqual({ version: 1, entries: {} })
        } finally {
          fs.rmSync(directory, { recursive: true, force: true })
        }
      })

      it('does not discard unreadable limits when the user only switches account source', async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-key-source-switch-'))
        const filePath = path.join(directory, 'managed-key-replacements.json')
        try {
          fs.writeFileSync(filePath, '{ invalid limits')
          const { accountService, service } = setup(accountKey({}), createManagedKeyReplacementStore({ filePath }), false, sourceSwitchOptions())

          await expect(switchCodexToAccount()).rejects.toThrow('未能读取该工具原有的额度设置')

          expect(accountService.provisionCliKey).not.toHaveBeenCalled()
          expect(service.saveConfig).not.toHaveBeenCalled()
          expect(fs.readFileSync(filePath, 'utf8')).toBe('{ invalid limits')
        } finally {
          fs.rmSync(directory, { recursive: true, force: true })
        }
      })

      it('gives the replacement the revoked key\'s remaining cap and expiry instead of an unlimited key', async () => {
        const { accountService } = setup(accountKey({}))

        await expect(electronMocks.handlers.get('account:revoke-key')!(trustedEvent(), 7)).resolves.toBeUndefined()
        await expect(configureCodex()).resolves.toEqual({ configured: ['codex'], failed: [] })

        expect(accountService.provisionCliKey).toHaveBeenCalledWith(expect.objectContaining({
          name: codex.keyName,
          remainQuota: 5_000,
          unlimitedQuota: false,
          expiredTime: Math.floor(Date.parse('2099-01-01T00:00:00.000Z') / 1000),
          fresh: true,
        }))
        // Only the one replacement inherits; the next issue for this tool is ordinary again.
        vi.mocked(accountService.provisionCliKey).mockClear()
        await configureCodex()
        expect(accountService.provisionCliKey).toHaveBeenCalledWith(expect.not.objectContaining({ fresh: true }))
      })

      it('keeps a used-up cap used up: a minimal-cap replacement the user can raise, and says so', async () => {
        const { accountService } = setup(accountKey({ remainQuota: 0, status: 4 }))

        await electronMocks.handlers.get('account:revoke-key')!(trustedEvent(), 7)
        const outcome = await configureCodex()

        expect(outcome).toEqual({ configured: [], failed: [{ provider: 'codex', message: managedKeyQuotaExhaustedMessage }] })
        expect(accountService.provisionCliKey).toHaveBeenCalledWith(expect.objectContaining({
          name: codex.keyName, remainQuota: 1, unlimitedQuota: false, fresh: true,
        }))
        expect(accountService.provisionCliKey).not.toHaveBeenCalledWith(expect.objectContaining({ name: codex.keyName, unlimitedQuota: true }))
      })

      it('still copies the limits after the app restarts between revoking and replacing', async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-key-replacements-'))
        const filePath = path.join(directory, 'managed-key-replacements.json')
        try {
          setup(accountKey({}), createManagedKeyReplacementStore({ filePath }))
          await electronMocks.handlers.get('account:revoke-key')!(trustedEvent(), 7)
          expect(fs.readFileSync(filePath, 'utf8')).not.toContain('sk-')

          electronMocks.handlers.clear()
          const { accountService } = setup(accountKey({}), createManagedKeyReplacementStore({ filePath }), false)
          await expect(configureCodex()).resolves.toEqual({ configured: ['codex'], failed: [] })

          expect(accountService.provisionCliKey).toHaveBeenCalledWith(expect.objectContaining({
            name: codex.keyName, remainQuota: 5_000, unlimitedQuota: false, fresh: true,
          }))
          expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).toEqual({ version: 1, entries: {} })
        } finally {
          fs.rmSync(directory, { recursive: true, force: true })
        }
      })

      it('stops automatic issuing when the saved limits cannot be read, until the user asks explicitly', async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-key-replacements-'))
        const filePath = path.join(directory, 'managed-key-replacements.json')
        try {
          fs.writeFileSync(filePath, '{ not json')
          const { accountService } = setup(accountKey({}), createManagedKeyReplacementStore({ filePath }), false)
          const configure = (intent: 'automatic' | 'explicit') => electronMocks.handlers.get('account:configure-managed-clis')!(
            trustedEvent(),
            { providers: ['codex'], preferredModels: {}, intent, mode: 'merge' },
          )

          const automatic = await configure('automatic') as { failed: Array<{ provider: string; message: string }> }
          expect(automatic.failed).toContainEqual({ provider: 'codex', message: expect.stringContaining('未能读取该工具原有的额度设置') })
          expect(accountService.provisionCliKey).not.toHaveBeenCalled()

          await expect(configure('explicit')).resolves.toEqual({ configured: ['codex'], failed: [] })
          expect(accountService.provisionCliKey).toHaveBeenCalledWith(expect.not.objectContaining({ fresh: true }))
        } finally {
          fs.rmSync(directory, { recursive: true, force: true })
        }
      })

      it('refuses to revoke a limited key while the saved limits of other tools cannot be read', async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-key-replacements-'))
        const filePath = path.join(directory, 'managed-key-replacements.json')
        try {
          fs.writeFileSync(filePath, '{ not json')
          const { accountService } = setup(accountKey({}), createManagedKeyReplacementStore({ filePath }))

          await expect(electronMocks.handlers.get('account:revoke-key')!(trustedEvent(), 7))
            .rejects.toThrow(managedKeyReplacementUnreadableRevokeMessage)
          expect(accountService.revokeKey).not.toHaveBeenCalled()
          expect(fs.readFileSync(filePath, 'utf8')).toBe('{ not json')
        } finally {
          fs.rmSync(directory, { recursive: true, force: true })
        }
      })

      it('replaces an unlimited, never-expiring key the ordinary way', async () => {
        const { accountService } = setup(accountKey({ unlimitedQuota: true, remainQuota: 0, expiredAt: null }))

        await electronMocks.handlers.get('account:revoke-key')!(trustedEvent(), 7)
        await configureCodex()

        expect(accountService.provisionCliKey).toHaveBeenCalledWith({ name: codex.keyName, group: expect.any(String) })
      })

      it('finds a limited key that sits past the first five pages and still copies its cap', async () => {
        const { accountService } = setup(accountKey({}))
        const others = Array.from({ length: 600 }, (_, index) => accountKey({ id: 1_000 + index, name: `other-${index}` }))
        const all = [...others.slice(0, 550), accountKey({}), ...others.slice(550)]
        vi.mocked(accountService.listKeys).mockImplementation(async (query = {}) => {
          const page = query.page ?? 1
          const pageSize = query.pageSize ?? 100
          return { page, pageSize, total: all.length, keys: all.slice((page - 1) * pageSize, page * pageSize) }
        })

        await expect(electronMocks.handlers.get('account:revoke-key')!(trustedEvent(), 7)).resolves.toBeUndefined()
        await expect(configureCodex()).resolves.toEqual({ configured: ['codex'], failed: [] })

        expect(accountService.provisionCliKey).toHaveBeenCalledWith(expect.objectContaining({
          name: codex.keyName, remainQuota: 5_000, unlimitedQuota: false, fresh: true,
        }))
      })

      it('does not revoke a key the tool is using when the key list does not contain it', async () => {
        const { accountService } = setup(accountKey({ id: 8, name: 'someone-else' }))

        await expect(electronMocks.handlers.get('account:revoke-key')!(trustedEvent(), 7))
          .rejects.toThrow('账号的密钥列表中未找到该密钥，暂未撤销')
        expect(accountService.revokeKey).not.toHaveBeenCalled()
      })

      it('does not revoke a limited key when the tool key cache cannot be read', async () => {
        const { accountService, managedCliKeys } = setup(accountKey({}), undefined, false)
        vi.mocked(managedCliKeys.read).mockRejectedValueOnce(new Error('cache unreadable'))

        await expect(electronMocks.handlers.get('account:revoke-key')!(trustedEvent(), 7))
          .rejects.toThrow('未能读取本机记录的工具密钥')
        expect(accountService.revokeKey).not.toHaveBeenCalled()
      })

      it('still revokes an unlimited, never-expiring key when the tool key cache cannot be read', async () => {
        const { accountService, managedCliKeys } = setup(accountKey({ unlimitedQuota: true, remainQuota: 0, expiredAt: null }), undefined, false)
        vi.mocked(managedCliKeys.read).mockRejectedValueOnce(new Error('cache unreadable'))

        await expect(electronMocks.handlers.get('account:revoke-key')!(trustedEvent(), 7)).resolves.toBeUndefined()
        expect(accountService.revokeKey).toHaveBeenCalledWith(7)
      })

      it('keeps the saved limits when revoking errors but the key is gone from the list', async () => {
        const { accountService } = setup(accountKey({}))
        vi.mocked(accountService.revokeKey).mockRejectedValueOnce(new Error('response lost'))
        vi.mocked(accountService.listKeys)
          .mockResolvedValueOnce({ page: 1, pageSize: 100, total: 1, keys: [accountKey({})] })
          .mockResolvedValue({ page: 1, pageSize: 100, total: 0, keys: [] })

        await expect(electronMocks.handlers.get('account:revoke-key')!(trustedEvent(), 7)).rejects.toThrow('response lost')
        await configureCodex()

        expect(accountService.provisionCliKey).toHaveBeenCalledWith(expect.objectContaining({
          name: codex.keyName, remainQuota: 5_000, unlimitedQuota: false, fresh: true,
        }))
      })

      it('keeps the saved limits when revoking errors and the key list cannot be read either', async () => {
        const { accountService } = setup(accountKey({}))
        vi.mocked(accountService.revokeKey).mockRejectedValueOnce(new Error('response lost'))
        vi.mocked(accountService.listKeys)
          .mockResolvedValueOnce({ page: 1, pageSize: 100, total: 1, keys: [accountKey({})] })
          .mockRejectedValueOnce(new Error('network down'))

        await expect(electronMocks.handlers.get('account:revoke-key')!(trustedEvent(), 7)).rejects.toThrow('response lost')
        await configureCodex()

        expect(accountService.provisionCliKey).toHaveBeenCalledWith(expect.objectContaining({
          name: codex.keyName, unlimitedQuota: false, fresh: true,
        }))
      })

      it('drops the saved limits when revoking errors and the key is plainly still there', async () => {
        const { accountService } = setup(accountKey({}))
        vi.mocked(accountService.revokeKey).mockRejectedValueOnce(new Error('server said no'))

        await expect(electronMocks.handlers.get('account:revoke-key')!(trustedEvent(), 7)).rejects.toThrow('server said no')
        await configureCodex()

        expect(accountService.provisionCliKey).toHaveBeenCalledWith(expect.not.objectContaining({ fresh: true }))
      })

      it('does not revoke when the key\'s limits cannot be read first', async () => {
        const { accountService } = setup(new Error('network down'))

        await expect(electronMocks.handlers.get('account:revoke-key')!(trustedEvent(), 7))
          .rejects.toThrow('未能获取该密钥的额度设置，暂未撤销')
        expect(accountService.revokeKey).not.toHaveBeenCalled()
      })
    })

    it('rejects a non-number, non-integer, zero, or negative id -- id lands directly in a URL path segment (I5)', async () => {
      register()
      const handler = electronMocks.handlers.get('account:revoke-key')!

      await expect(handler(trustedEvent(), 'nope')).rejects.toThrow('密钥 ID 格式错误')
      await expect(handler(trustedEvent(), 1.5)).rejects.toThrow('密钥 ID 格式错误')
      await expect(handler(trustedEvent(), 0)).rejects.toThrow('密钥 ID 格式错误')
      await expect(handler(trustedEvent(), -1)).rejects.toThrow('密钥 ID 格式错误')
      await expect(handler(trustedEvent(), null)).rejects.toThrow('密钥 ID 格式错误')
      await expect(handler(trustedEvent(), undefined)).rejects.toThrow('密钥 ID 格式错误')
    })

    it('never reaches the account service -- and never the real production client -- when validation fails', async () => {
      const { accountService } = register()
      const handler = electronMocks.handlers.get('account:revoke-key')!

      await expect(handler(trustedEvent(), -5)).rejects.toThrow()
      expect(accountService.revokeKey).not.toHaveBeenCalled()
    })
  })

  describe('account:enable-key', () => {
    it('forwards a valid id to the account service and leaves the cached tool keys alone', async () => {
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({
        authenticated: true,
        account: { userId: 101, username: 'yoyo', group: 'default', role: 1, quota: 1_000, usedQuota: 0 },
      })
      const managedCliKeys: NonNullable<Parameters<typeof registerIpcHandlers>[0]['managedCliKeys']> = {
        read: vi.fn(async () => []),
        save: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
      }
      const chatKeyStore = { removeByKeyId: vi.fn(async () => undefined) }
      register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, managedCliKeys, { chatKeyStore })

      await expect(electronMocks.handlers.get('account:enable-key')!(trustedEvent(), 42)).resolves.toBeUndefined()

      expect(accountService.enableKey).toHaveBeenCalledWith(42)
      // Enabling changes neither the secret, the name nor the group, so the tool
      // that holds this key still matches its cached entry.
      expect(managedCliKeys.remove).not.toHaveBeenCalled()
      expect(chatKeyStore.removeByKeyId).not.toHaveBeenCalled()
    })

    it('passes the account service refusal through unchanged', async () => {
      const { accountService } = register()
      vi.mocked(accountService.enableKey).mockRejectedValue(new Error('这把密钥已经过了到期时间'))

      await expect(electronMocks.handlers.get('account:enable-key')!(trustedEvent(), 7)).rejects.toThrow('这把密钥已经过了到期时间')
    })

    it('says so when the signed-in account backend cannot enable keys', async () => {
      const accountService: NewApiClientService = { ...accountServiceStub(), enableKey: undefined } as unknown as NewApiClientService
      register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService)

      await expect(electronMocks.handlers.get('account:enable-key')!(trustedEvent(), 7)).rejects.toThrow('当前账号暂不支持在此启用密钥')
    })

    it('rejects a malformed id before reaching the account service -- it lands in a URL path segment (I5)', async () => {
      const { accountService } = register()
      const handler = electronMocks.handlers.get('account:enable-key')!

      for (const id of ['7', 1.5, 0, -1, null, undefined, Number.MAX_SAFE_INTEGER + 1]) {
        await expect(handler(trustedEvent(), id)).rejects.toThrow('密钥 ID 格式错误')
      }
      expect(accountService.enableKey).not.toHaveBeenCalled()
    })
  })

  describe('parseAccountKeyUpdateInput (account:update-key)', () => {
    it('invalidates only the initiating account cache when the session switches during update', async () => {
      const accountService = accountServiceStub()
      const accountA = {
        userId: 101,
        username: 'account-a',
        group: 'default',
        role: 1,
        quota: 1_000,
        usedQuota: 0,
      }
      const accountB = { ...accountA, userId: 202, username: 'account-b' }
      let currentAccount = accountA
      vi.mocked(accountService.getSessionState).mockImplementation(() => ({
        authenticated: true,
        account: currentAccount,
      }))
      let finishUpdate: () => void = () => {}
      vi.mocked(accountService.updateKey).mockReturnValue(new Promise<void>((resolve) => {
        finishUpdate = resolve
      }))
      const managedCliKeys: NonNullable<Parameters<typeof registerIpcHandlers>[0]['managedCliKeys']> = {
        read: vi.fn(async () => []),
        save: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
      }
      const chatKeyStore = { removeByKeyId: vi.fn(async () => undefined) }
      register(
        serviceStub(),
        'C:\\app-data\\logs',
        undefined,
        accountService,
        undefined,
        managedCliKeys,
        { chatKeyStore },
      )
      const handler = electronMocks.handlers.get('account:update-key')!
      const input = {
        id: 42,
        name: 'managed-codex-key',
        group: 'codex-pro',
        remainQuota: 1_000,
        unlimitedQuota: false,
        expiredTime: -1,
      }

      const pending = handler(trustedEvent(), input)
      expect(accountService.updateKey).toHaveBeenCalledWith(input)
      currentAccount = accountB
      finishUpdate()
      await expect(pending).resolves.toBeUndefined()

      expect(managedCliKeys.remove).toHaveBeenCalledOnce()
      expect(managedCliKeys.remove).toHaveBeenCalledWith(101, 42)
      expect(managedCliKeys.remove).not.toHaveBeenCalledWith(202, 42)
      expect(chatKeyStore.removeByKeyId).toHaveBeenCalledOnce()
      expect(chatKeyStore.removeByKeyId).toHaveBeenCalledWith(101, 42)
      expect(chatKeyStore.removeByKeyId).not.toHaveBeenCalledWith(202, 42)
      expect(accountService.getSessionState).toHaveBeenCalledOnce()
    })

    // KEY-02：只改额度、到期时间时工具用的还是这一把，本机工具密钥记录里那条不能清，不然密钥页的「在用」标记就没了。
    it.each([
      ['keeps the tool key record when only the limits change', 'managed-codex-key', 'codex-pro', false],
      ['drops the tool key record when the group changes', 'managed-codex-key', 'codex-max', true],
      ['drops the tool key record when the name changes', 'renamed-key', 'codex-pro', true],
    ] as const)('%s', async (_name, name, group, dropped) => {
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({
        authenticated: true,
        account: { userId: 42, username: 'tester', group: 'default', role: 1, quota: 1_000, usedQuota: 0 },
      })
      vi.mocked(accountService.updateKey).mockResolvedValue(undefined)
      const managedCliKeys: NonNullable<Parameters<typeof registerIpcHandlers>[0]['managedCliKeys']> = {
        read: vi.fn(async () => [{ id: 7, provider: 'codex' as const, group: 'codex-pro', name: 'managed-codex-key', key: 'sk-cached-secret' }]),
        save: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
      }
      const chatKeyStore = { removeByKeyId: vi.fn(async () => undefined) }
      register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, managedCliKeys, { chatKeyStore })

      await expect(electronMocks.handlers.get('account:update-key')!(trustedEvent(), {
        id: 7, name, group, remainQuota: 500, unlimitedQuota: false, expiredTime: -1,
      })).resolves.toBeUndefined()

      if (dropped) expect(managedCliKeys.remove).toHaveBeenCalledWith(42, 7)
      else expect(managedCliKeys.remove).not.toHaveBeenCalled()
      expect(chatKeyStore.removeByKeyId).toHaveBeenCalledWith(42, 7)
    })

    it('keeps a successful remote update successful when one local cache cannot be cleared', async () => {
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({
        authenticated: true,
        account: {
          userId: 42,
          username: 'tester',
          group: 'default',
          role: 1,
          quota: 1_000,
          usedQuota: 0,
        },
      })
      vi.mocked(accountService.updateKey).mockResolvedValue(undefined)
      const managedCliKeys: NonNullable<Parameters<typeof registerIpcHandlers>[0]['managedCliKeys']> = {
        read: vi.fn(async () => []),
        save: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
      }
      const chatKeyStore = {
        removeByKeyId: vi.fn(async () => { throw new Error('AI聊天缓存损坏') }),
      }
      const { runtimeLog } = register(
        serviceStub(),
        'C:\\app-data\\logs',
        undefined,
        accountService,
        undefined,
        managedCliKeys,
        { chatKeyStore },
      )
      const input = {
        id: 42,
        name: 'managed-codex-key',
        group: 'codex-pro',
        remainQuota: 1_000,
        unlimitedQuota: false,
        expiredTime: -1,
      }

      await expect(electronMocks.handlers.get('account:update-key')!(trustedEvent(), input))
        .resolves.toBeUndefined()
      expect(managedCliKeys.remove).toHaveBeenCalledWith(42, 42)
      expect(runtimeLog.exception).toHaveBeenCalledWith(
        'account',
        'key-cache-invalidation-failed',
        expect.any(Error),
        { userId: 42, keyId: 42, cache: 'ai-chat' },
      )
    })
  })

  describe('account billing, subscription, profile, and login-session IPC', () => {
    it('forwards read operations and normalized order pagination without reshaping DTOs', async () => {
      const accountService = accountServiceStub()
      const topupInfo = {
        onlineTopupEnabled: true,
        stripeTopupEnabled: false,
        creemTopupEnabled: false,
        waffoPancakeTopupEnabled: false,
        redemptionEnabled: true,
        paymentComplianceConfirmed: true,
        paymentComplianceTermsVersion: '2026-08',
        paymentMethods: [{
          name: '支付宝',
          type: 'alipay',
          provider: 'epay' as const,
          color: '#1677ff',
          icon: null,
          minTopup: 10,
        }],
        minTopup: 10,
        amountOptions: [10, 20],
        discounts: { 20: 0.9 },
        topupLink: null,
      }
      const orders = { page: 2, pageSize: 25, total: 0, orders: [] }
      const plans = [{
        id: 3,
        title: '月度套餐',
        subtitle: '',
        priceAmount: 19.9,
        currency: 'CNY',
        durationUnit: 'month' as const,
        durationValue: 1,
        customSeconds: 0,
        allowBalancePay: true,
        allowWalletOverflow: false,
        maxPurchasePerUser: 0,
        totalAmount: 1_000_000,
        upgradeGroup: '',
        downgradeGroup: '',
        quotaResetPeriod: 'monthly' as const,
        quotaResetCustomSeconds: 0,
        stripePriceId: null,
        creemProductId: null,
        waffoPancakeProductId: null,
      }]
      const subscriptionSelf = {
        billingPreference: 'subscription_first' as const, activeSubscriptions: [], allSubscriptions: [],
      }
      const sessions = [{
        sid: '123e4567-e89b-42d3-a456-426614174000',
        current: true,
        loginMethod: 'password',
        ip: '127.0.0.1',
        userAgent: 'Desktop',
        createdAt: '2026-08-01T00:00:00.000Z',
        lastActiveAt: '2026-08-01T00:01:00.000Z',
        expiresAt: '2026-09-01T00:00:00.000Z',
      }]
      vi.mocked(accountService.getTopupInfo).mockResolvedValue(topupInfo)
      vi.mocked(accountService.listTopupOrders).mockResolvedValue(orders)
      vi.mocked(accountService.listSubscriptionPlans).mockResolvedValue(plans)
      vi.mocked(accountService.getSubscriptionSelf).mockResolvedValue(subscriptionSelf)
      vi.mocked(accountService.listLoginSessions).mockResolvedValue(sessions)
      register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService)

      await expect(electronMocks.handlers.get('account:get-topup-info')!(trustedEvent()))
        .resolves.toEqual(topupInfo)
      await expect(electronMocks.handlers.get('account:list-topup-orders')!(trustedEvent(), {
        page: 2, pageSize: 25, keyword: ' trade-7 ',
      })).resolves.toEqual(orders)
      await expect(electronMocks.handlers.get('account:list-subscription-plans')!(trustedEvent()))
        .resolves.toEqual(plans)
      await expect(electronMocks.handlers.get('account:get-subscription-self')!(trustedEvent()))
        .resolves.toEqual(subscriptionSelf)
      await expect(electronMocks.handlers.get('account:list-login-sessions')!(trustedEvent()))
        .resolves.toEqual(sessions)

      expect(accountService.listTopupOrders).toHaveBeenCalledWith({
        page: 2, pageSize: 25, keyword: 'trade-7',
      })
      expect(accountService.listSubscriptionPlans).toHaveBeenCalledWith()
      expect(accountService.getSubscriptionSelf).toHaveBeenCalledWith()
      expect(accountService.listLoginSessions).toHaveBeenCalledWith()
    })

    it('forwards validated mutation DTOs and returns only service-level results', async () => {
      const accountService = accountServiceStub()
      const paymentForm = {
        action: 'https://pay.example.com/submit',
        allowedOrigin: 'https://pay.example.com',
        method: 'POST' as const,
        fields: [{ name: 'sign', value: 'signed' }],
        tradeNo: 'trade-9',
      }
      vi.mocked(accountService.quoteTopupAmount).mockResolvedValue({ amount: 10, payableAmount: 8.8 })
      vi.mocked(accountService.createTopupPayment).mockResolvedValue(paymentForm)
      vi.mocked(accountService.redeemTopupCode).mockResolvedValue({ quotaAdded: 500_000 })
      vi.mocked(accountService.transferAffiliateQuota).mockResolvedValue(undefined)
      vi.mocked(accountService.updateSubscriptionPreference).mockResolvedValue('wallet_first')
      vi.mocked(accountService.createSubscriptionPayment).mockResolvedValue({
        kind: 'url',
        url: 'https://checkout.example.com/session#token=opaque',
        tradeNo: 'subscription-trade-1',
        expiresAt: '2026-08-15T12:30:00.000Z',
      })
      vi.mocked(accountService.purchaseSubscriptionWithBalance).mockResolvedValue({ purchased: true })
      vi.mocked(accountService.updateDisplayName).mockResolvedValue({ updated: true })
      vi.mocked(accountService.revokeOtherLoginSessions).mockResolvedValue({ revokedCount: 3 })
      const parentWindow = { id: 'main-window' }
      electronMocks.browserWindowFromWebContents.mockReturnValue(parentWindow)
      const { paymentWindow } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService)

      await expect(electronMocks.handlers.get('account:quote-topup')!(trustedEvent(), { amount: 10 }))
        .resolves.toEqual({ amount: 10, payableAmount: 8.8 })
      await expect(electronMocks.handlers.get('account:create-topup-payment')!(trustedEvent(), {
        amount: 20, paymentMethod: ' alipay ',
      })).resolves.toEqual({ opened: true, tradeNo: 'trade-9' })
      expect(electronMocks.handlers.get('account:close-payment-window')!(trustedEvent()))
        .toBeUndefined()
      await expect(electronMocks.handlers.get('account:redeem-topup-code')!(trustedEvent(), ' CODE-123 '))
        .resolves.toEqual({ quotaAdded: 500_000 })
      await expect(electronMocks.handlers.get('account:transfer-affiliate-quota')!(trustedEvent(), {
        quota: 100_000,
      })).resolves.toBeUndefined()
      await expect(electronMocks.handlers.get('account:update-subscription-preference')!(
        trustedEvent(),
        'wallet_first',
      )).resolves.toBe('wallet_first')
      await expect(electronMocks.handlers.get('account:create-subscription-payment')!(trustedEvent(), {
        planId: 3, provider: 'stripe',
      })).resolves.toEqual({
        opened: true,
        tradeNo: 'subscription-trade-1',
        expiresAt: '2026-08-15T12:30:00.000Z',
      })
      await expect(electronMocks.handlers.get('account:purchase-subscription-balance')!(trustedEvent(), 3))
        .resolves.toEqual({ purchased: true })
      await expect(electronMocks.handlers.get('account:update-display-name')!(trustedEvent(), {
        displayName: ' 新昵称 ',
      })).resolves.toEqual({ updated: true })
      await expect(electronMocks.handlers.get('account:revoke-other-login-sessions')!(trustedEvent()))
        .resolves.toEqual({ revokedCount: 3 })

      expect(accountService.quoteTopupAmount).toHaveBeenCalledWith({ amount: 10 })
      expect(accountService.createTopupPayment).toHaveBeenCalledWith({ amount: 20, paymentMethod: 'alipay' })
      expect(paymentWindow.open).toHaveBeenCalledWith(paymentForm, parentWindow)
      expect(paymentWindow.close).toHaveBeenCalledOnce()
      expect(accountService.redeemTopupCode).toHaveBeenCalledWith('CODE-123')
      expect(accountService.transferAffiliateQuota).toHaveBeenCalledWith({ quota: 100_000 })
      expect(accountService.updateSubscriptionPreference).toHaveBeenCalledWith('wallet_first')
      expect(accountService.createSubscriptionPayment).toHaveBeenCalledWith({ planId: 3, provider: 'stripe' })
      expect(paymentWindow.openUrl).toHaveBeenCalledWith(
        'https://checkout.example.com/session#token=opaque',
        parentWindow,
        'subscription-trade-1',
      )
      expect(accountService.purchaseSubscriptionWithBalance).toHaveBeenCalledWith(3)
      expect(accountService.updateDisplayName).toHaveBeenCalledWith({ displayName: '新昵称' })
      expect(accountService.revokeOtherLoginSessions).toHaveBeenCalledWith()
    })

    it.each([
      ['account:create-topup-payment', { amount: 20, paymentMethod: 'alipay' }],
      ['account:create-subscription-payment', { planId: 3, provider: 'stripe' }],
    ] as const)('blocks %s if the account changed after loading payment methods', async (channel, input) => {
      const accountService = accountServiceStub()
      const hiddenPaymentMethods = async () => {
        vi.mocked(accountService.getSessionRevision!).mockReturnValue(1)
        return []
      }
      const { paymentWindow } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, {}, { hiddenPaymentMethods })

      await expect(electronMocks.handlers.get(channel)!(trustedEvent(), input)).rejects.toThrow('账号刚刚切换，请重试')
      expect(accountService.createTopupPayment).not.toHaveBeenCalled()
      expect(accountService.createSubscriptionPayment).not.toHaveBeenCalled()
      expect(paymentWindow.open).not.toHaveBeenCalled()
      expect(paymentWindow.openUrl).not.toHaveBeenCalled()
    })

    it.each([
      ['account:create-topup-payment', { amount: 20, paymentMethod: 'alipay' }],
      ['account:create-subscription-payment', { planId: 3, provider: 'epay', paymentMethod: 'alipay' }],
    ] as const)('discards the %s receipt if the account changed while opening the window', async (channel, input) => {
      const accountService = accountServiceStub()
      const form = {
        action: 'https://pay.example.com/submit', allowedOrigin: 'https://pay.example.com', method: 'POST' as const,
        fields: [{ name: 'sign', value: 'signed' }], tradeNo: 'previous',
      }
      vi.mocked(accountService.createTopupPayment).mockResolvedValue(form)
      vi.mocked(accountService.createSubscriptionPayment).mockResolvedValue({ kind: 'form', form, tradeNo: form.tradeNo, expiresAt: null })
      const { paymentWindow } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService)
      paymentWindow.open.mockImplementationOnce(async () => {
        vi.mocked(accountService.getSessionRevision!).mockReturnValue(1)
        return undefined
      })

      await expect(electronMocks.handlers.get(channel)!(trustedEvent(), input)).rejects.toThrow('账号刚刚切换，请重试')
      expect(paymentWindow.open).toHaveBeenCalledOnce()
    })

    // 外部审查五-新3：充值那条早就核对下单期间换没换账号，订阅那条漏了。服务器回来的是上一个账号的订单，
    // 这时弹付款页，客户会替上一个账号付钱。
    it.each([
      ['account:create-topup-payment', { amount: 20, paymentMethod: 'alipay' }],
      ['account:create-subscription-payment', { planId: 3, provider: 'stripe' }],
    ] as const)('does not open the %s checkout once the account changed while the order was being created', async (channel, input) => {
      const accountService = accountServiceStub()
      let revision = 0
      vi.mocked(accountService.getSessionRevision!).mockImplementation(() => revision)
      vi.mocked(accountService.createTopupPayment).mockImplementation(async () => {
        revision = 1
        return {
          action: 'https://pay.example.com/submit',
          allowedOrigin: 'https://pay.example.com',
          method: 'POST',
          fields: [{ name: 'sign', value: 'signed' }],
          tradeNo: 'trade-previous',
        }
      })
      vi.mocked(accountService.createSubscriptionPayment).mockImplementation(async () => {
        revision = 1
        return { kind: 'url', url: 'https://checkout.example.com/session', tradeNo: 'subscription-previous', expiresAt: null }
      })
      const { paymentWindow } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService)

      await expect(electronMocks.handlers.get(channel)!(trustedEvent(), input)).rejects.toThrow('账号刚刚切换，请重试')
      expect(paymentWindow.open).not.toHaveBeenCalled()
      expect(paymentWindow.openUrl).not.toHaveBeenCalled()
    })

    it('asks about a changed form amount once before opening the same classic top-up order', async () => {
      const accountService = accountServiceStub()
      const parent = { isDestroyed: () => false }
      electronMocks.browserWindowFromWebContents.mockReturnValue(parent)
      const { paymentWindow } = register(serviceStub(), undefined, undefined, accountService)
      const form = {
        action: 'https://pay.example.test/submit', allowedOrigin: 'https://pay.example.test', method: 'POST' as const,
        tradeNo: 'order-1', fields: [{ name: 'money', value: '19.98' }, { name: 'sign', value: 'form-only' }],
      }
      vi.mocked(accountService.createTopupPayment).mockResolvedValue(form)
      electronMocks.showMessageBox.mockImplementationOnce(async () => {
        expect(paymentWindow.open).not.toHaveBeenCalled()
        return { response: 1 }
      })
      const input = { amount: 20, paymentMethod: 'alipay', shownPayable: 20 }
      const receipt = await electronMocks.handlers.get('account:create-topup-payment')!(trustedEvent(), input)
      expect(electronMocks.showMessageBox).toHaveBeenCalledExactlyOnceWith(parent, expect.objectContaining({
        detail: expect.stringMatching(/¥20\.00.*¥19\.98/s),
        defaultId: 0, cancelId: 0, buttons: ['暂不支付', '打开支付窗口'],
      }))
      expect(accountService.createTopupPayment).toHaveBeenCalledExactlyOnceWith({ amount: 20, paymentMethod: 'alipay' })
      expect(paymentWindow.open).toHaveBeenCalledExactlyOnceWith(form, parent)
      expect(receipt).toEqual({ opened: true, tradeNo: 'order-1', confirmedPayableText: '¥19.98' })
      expect(JSON.stringify([receipt, electronMocks.showMessageBox.mock.calls])).not.toMatch(/form-only|pay\.example\.test/)
    })

    it.each([
      { amount: 21, currency: 'CNY', text: '¥21.00' },
      { amount: 20, currency: 'USD', text: '$20.00' },
      { amount: null, currency: null, text: '未提供' },
    ])('leaves the classic payment window closed when the customer declines a changed or missing price ($text)', async ({ amount, currency, text }) => {
      const accountService = accountServiceStub()
      electronMocks.browserWindowFromWebContents.mockReturnValue({ isDestroyed: () => false })
      const { paymentWindow } = register(serviceStub(), undefined, undefined, accountService)
      vi.mocked(accountService.createTopupPayment).mockResolvedValue({
        kind: 'url', url: 'https://pay.example.test/only-in-main', tradeNo: 'order-2', expiresAt: null,
        ...(amount !== null && currency ? { payable: { amount, currency } } : {}),
      })
      const payment = electronMocks.handlers.get('account:create-topup-payment')!
      const result = await payment(trustedEvent(), { amount: 20, paymentMethod: 'alipay', shownPayable: 20 })
      expect(result).toEqual({ opened: false, tradeNo: null })
      expect(electronMocks.showMessageBox).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
        detail: expect.stringContaining(text),
      }))
      expect(JSON.stringify(electronMocks.showMessageBox.mock.calls)).not.toContain('only-in-main')
      expect(accountService.createTopupPayment).toHaveBeenCalledOnce()
      expect(paymentWindow.openUrl).not.toHaveBeenCalled()
    })

    it('never opens a classic top-up for a switched account or a closed window after confirmation', async () => {
      const accountService = accountServiceStub()
      let closed = false
      electronMocks.browserWindowFromWebContents.mockReturnValue({ isDestroyed: () => closed })
      const { paymentWindow } = register(serviceStub(), undefined, undefined, accountService)
      vi.mocked(accountService.createTopupPayment).mockResolvedValue({
        kind: 'url', url: 'https://pay.example.test/order', tradeNo: 'order-3', expiresAt: null,
        payable: { amount: 21, currency: 'CNY' },
      })
      const payment = electronMocks.handlers.get('account:create-topup-payment')!
      const input = { amount: 20, paymentMethod: 'alipay', shownPayable: 20 }
      electronMocks.showMessageBox.mockImplementationOnce(async () => {
        vi.mocked(accountService.getSessionRevision!).mockReturnValue(2)
        return { response: 1 }
      })
      await expect(payment(trustedEvent(), input)).rejects.toThrow('账号刚刚切换')
      electronMocks.showMessageBox.mockImplementationOnce(async () => {
        closed = true
        return { response: 1 }
      })
      await expect(payment(trustedEvent(), input)).resolves.toEqual({ opened: false, tradeNo: null })
      expect(paymentWindow.openUrl).not.toHaveBeenCalled()
    })

    it.each(['wxpay', 'stripe'])('confirms a historical classic QR order for %s without exposing the code', async (paymentMethod) => {
      const { accountService, paymentWindow } = register()
      const historical: RelayBackendClient = accountService
      historical.getActiveSiteId = () => 'solov-api'
      const parent = { isDestroyed: () => false }
      electronMocks.browserWindowFromWebContents.mockReturnValue(parent)
      const openQrCode = vi.fn()
      Object.assign(paymentWindow, { openQrCode })
      const qr = { code: 'weixin://checkout/qr-only', tradeNo: 'qr-order', amount: 15, currency: 'USD', expiresAt: null }
      vi.mocked(historical.createTopupPayment).mockResolvedValue({ kind: 'qrcode', ...qr })
      electronMocks.showMessageBox.mockResolvedValueOnce({ response: 1 })
      const result = await electronMocks.handlers.get('account:create-topup-payment')!(trustedEvent(), {
        amount: 15, paymentMethod, shownPayable: 15,
      })
      expect(result).toEqual({ opened: true, tradeNo: qr.tradeNo, confirmedPayableText: '$15.00' })
      expect(electronMocks.showMessageBox).toHaveBeenCalledOnce()
      expect(openQrCode).toHaveBeenCalledExactlyOnceWith(qr, parent)
      expect(JSON.stringify([result, electronMocks.showMessageBox.mock.calls])).not.toContain('qr-only')
    })

    it('does not open a classic order that expired while the price was being confirmed', async () => {
      const { accountService, paymentWindow } = register()
      electronMocks.browserWindowFromWebContents.mockReturnValue({ isDestroyed: () => false })
      const now = Date.now()
      vi.mocked(accountService.createTopupPayment).mockResolvedValue({
        kind: 'url', url: 'https://pay.example.test/order', tradeNo: 'expires-soon',
        expiresAt: new Date(now + 60_000).toISOString(), payable: { amount: 16, currency: 'CNY' },
      })
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
      try {
        electronMocks.showMessageBox.mockImplementationOnce(async () => {
          clock.mockReturnValue(now + 60_001)
          return { response: 1 }
        })
        await expect(electronMocks.handlers.get('account:create-topup-payment')!(trustedEvent(), {
          amount: 15, paymentMethod: 'alipay', shownPayable: 15,
        })).rejects.toThrow('订单已过期')
        expect(paymentWindow.openUrl).not.toHaveBeenCalled()
      } finally {
        clock.mockRestore()
      }
    })

    it('does not place another classic top-up while the first request is in flight', async () => {
      const { accountService, paymentWindow } = register()
      vi.mocked(accountService.createTopupPayment).mockResolvedValue({
        kind: 'url', url: 'https://pay.example.test/order', tradeNo: 'order-4', expiresAt: null,
        payable: { amount: 20, currency: 'CNY' },
      })
      const payment = electronMocks.handlers.get('account:create-topup-payment')!
      const input = { amount: 20, paymentMethod: 'alipay' }
      const results = await Promise.allSettled([payment(trustedEvent(), input), payment(trustedEvent(), input)])
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
      expect(accountService.createTopupPayment).toHaveBeenCalledOnce()
      expect(paymentWindow.openUrl).toHaveBeenCalledOnce()
    })

    it('rejects an unidentified or invalid changed classic order and fails closed if the price prompt fails', async () => {
      const { accountService, paymentWindow } = register()
      electronMocks.browserWindowFromWebContents.mockReturnValue({ isDestroyed: () => false })
      const order = {
        kind: 'url' as const, url: 'https://pay.example.test/order', tradeNo: 'order-6', expiresAt: null,
        payable: { amount: 21, currency: 'CNY' },
      }
      vi.mocked(accountService.createTopupPayment)
        .mockResolvedValueOnce({ ...order, tradeNo: null })
        .mockResolvedValueOnce({ ...order, payable: { amount: 21, currency: 'untrusted string' } })
        .mockResolvedValueOnce(order)
      const pay = () => electronMocks.handlers.get('account:create-topup-payment')!(trustedEvent(), {
        amount: 20, paymentMethod: 'alipay', shownPayable: 20,
      })
      await expect(pay()).rejects.toThrow('请先到「我的订单」核对')
      await expect(pay()).rejects.toThrow('支付通道暂时异常')
      expect(electronMocks.showMessageBox).not.toHaveBeenCalled()
      electronMocks.showMessageBox.mockRejectedValueOnce(new Error('sensitive OS error'))
      await expect(pay()).rejects.toThrow('支付通道暂时异常')
      expect(paymentWindow.openUrl).not.toHaveBeenCalled()
    })

    it.each([20, null])('opens a classic order without another prompt for a matching or undisplayed quote (%s)', async (shownPayable) => {
      const { accountService, paymentWindow } = register()
      vi.mocked(accountService.createTopupPayment).mockResolvedValue({
        kind: 'url', url: 'https://pay.example.test/order', tradeNo: 'order-5', expiresAt: null,
        payable: { amount: shownPayable ?? 21, currency: 'CNY' },
      })
      const payment = electronMocks.handlers.get('account:create-topup-payment')!
      await expect(payment(trustedEvent(), { amount: 20, paymentMethod: 'alipay', shownPayable }))
        .resolves.toEqual({ opened: true, tradeNo: 'order-5' })
      expect(electronMocks.showMessageBox).not.toHaveBeenCalled()
      expect(paymentWindow.openUrl).toHaveBeenCalledOnce()
    })

    it('closes the payment window from the recharge page like its own close button, keeping the order confirmation alive', async () => {
      const { paymentWindow } = register()

      expect(electronMocks.handlers.get('account:close-payment-window')!(trustedEvent())).toBeUndefined()

      // destroy() also stops the background confirmation of a paid order; it is
      // reserved for account switches, logout and shutdown.
      expect(paymentWindow.close).toHaveBeenCalledOnce()
      expect(paymentWindow.destroy).not.toHaveBeenCalled()
    })

    it('opens the invoice window for the signed-in account only, never for a site or account the renderer names', async () => {
      const accountService = accountServiceStub()
      const invoicePortalWindow = { open: vi.fn(async () => undefined) }
      register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, {}, { invoicePortalWindow })
      const openInvoicePortal = electronMocks.handlers.get('account:open-invoice-portal')!

      await expect(openInvoicePortal(trustedEvent())).rejects.toThrow('开票中心打开失败，请稍后重试；如仍无法打开，请联系客服。')
      expect(invoicePortalWindow.open).not.toHaveBeenCalled()

      vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 42 } } as never)
      accountService.getActiveSiteId = vi.fn(() => 'solov-api' as const)
      // Anything the renderer passes is ignored: the main process picks the portal and the login.
      await expect(openInvoicePortal(trustedEvent(), { siteId: 'solov', userId: 1 })).resolves.toBeUndefined()
      expect(invoicePortalWindow.open).toHaveBeenCalledWith({ siteId: 'solov-api', userId: 42 })
    })

    it('downloads announcement images for the signed-in account site only, never a site the renderer names', async () => {
      const accountService = accountServiceStub()
      const announcementImages = { read: vi.fn(async () => 'data:image/png;base64,AAAA') }
      register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, {}, { announcementImages })
      const readImage = electronMocks.handlers.get('account:get-notice-image')!

      await expect(readImage(trustedEvent(), 'https://xm.solov.cc/qr.png')).resolves.toBe('data:image/png;base64,AAAA')
      expect(announcementImages.read).toHaveBeenLastCalledWith('solov', 'https://xm.solov.cc/qr.png')

      accountService.getActiveSiteId = vi.fn(() => 'solov-api' as const)
      // A second argument from the renderer is ignored: the main process picks the site.
      await readImage(trustedEvent(), 'https://api.solov.cc/qr.png', 'solov')
      expect(announcementImages.read).toHaveBeenLastCalledWith('solov-api', 'https://api.solov.cc/qr.png')
    })

    it('fails the announcement image read when this host cannot download them', async () => {
      register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub())

      await expect(electronMocks.handlers.get('account:get-notice-image')!(trustedEvent(), 'https://xm.solov.cc/qr.png'))
        .rejects.toThrow('公告图片暂时无法显示，请更新或重启软件')
    })

    it('says the approved line when this host has no invoice window', async () => {
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 42 } } as never)
      register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService)

      await expect(electronMocks.handlers.get('account:open-invoice-portal')!(trustedEvent()))
        .rejects.toThrow('开票中心打开失败，请稍后重试；如仍无法打开，请联系客服。')
    })

    it('validates the backend payment form before opening the window or returning its trade number', async () => {
      const accountService = accountServiceStub()
      const { paymentWindow } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService)
      vi.mocked(accountService.createTopupPayment).mockResolvedValue({
        action: 'https://attacker.example/submit',
        allowedOrigin: 'https://attacker.example/not-an-origin',
        method: 'POST',
        fields: [{ name: 'sign', value: 'signed' }],
        tradeNo: 'attacker-trade',
      })

      // 客户只看到一句能照着做的话，校验原话挂在 cause 上进运行日志（#1100 第5条）。
      const failure = await Promise.resolve(electronMocks.handlers.get('account:create-topup-payment')!(trustedEvent(), {
        amount: 10,
        paymentMethod: 'alipay',
      })).catch((error: unknown) => error)
      expect(failure).toMatchObject({
        message: '支付通道暂时异常，未产生扣款，请联系客服。',
        cause: { message: '支付来源与支付地址不匹配' },
      })
      expect(paymentWindow.open).not.toHaveBeenCalled()
    })

    it('keeps the window closed for a Stripe top-up whose order is unknown', async () => {
      const accountService = accountServiceStub()
      const { paymentWindow } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService)
      vi.mocked(accountService.createTopupPayment).mockResolvedValue({
        kind: 'url', url: 'https://checkout.stripe.com/c/pay/cs_test', tradeNo: null, expiresAt: null,
      })
      await expect(electronMocks.handlers.get('account:create-topup-payment')!(trustedEvent(), {
        amount: 10, paymentMethod: 'stripe',
      })).rejects.toThrow('请先到「我的订单」核对这笔充值')
      expect(paymentWindow.openUrl).not.toHaveBeenCalled()
      expect(paymentWindow.open).not.toHaveBeenCalled()
    })

    it.each([
      ['opens the order it can name', {}, {}, true],
      ['stops at another new row that names no channel', { payment_method: '', payment_provider: '' }, {}, false],
      ['stops at another new row whose channel is blank', { payment_method: '\t', payment_provider: 'unknown' }, {}, false],
      ['stops at another page', {}, { page: 2 }, false],
      ['stops when a record changed its number', { id: 7 }, {}, false],
    ])('runs a Stripe top-up through the real client and %s', async (_name, rowChange, pageChange, opens) => {
      const row = (id: number) => ({
        id, user_id: 42, amount: 10, money: 10, trade_no: `ref_${String(id).padStart(40, '0')}`, payment_method: 'stripe',
        payment_provider: 'stripe', create_time: 1_700_000_000, complete_time: 0, status: 'pending',
      })
      const reply = (data: unknown) => new Response(JSON.stringify({ success: true, message: 'success', data }), {
        headers: { 'content-type': 'application/json' },
      })
      const orders = (items: unknown[], change: object = {}) => reply({ page: 1, page_size: 100, total: items.length, items, ...change })
      const answers = [
        reply({ access_token: 'token', access_expires_at: '2099-01-01T00:00:00.000Z', user: { id: 42, username: 'tester', group: 'default', role: 1 } }),
        orders([row(7)]), reply({ pay_link: 'https://checkout.stripe.com/c/pay/cs_test_1' }),
        // 分不清渠道的那一行旁边另有一笔对得上的，不能因为有它就打开付款页。
        orders([
          ...('payment_method' in rowChange ? [row(9)] : []), { ...row(8), ...rowChange },
          ...('id' in rowChange ? [] : [row(7)]),
        ], pageChange),
      ]
      const client = createNewApiClient({ baseUrl: 'https://account.example.test', fetchImpl: async () => answers.shift()! })
      await client.login({ username: 'tester', password: 'correct horse battery staple' })
      const accountService = { ...accountServiceStub(), createTopupPayment: client.createTopupPayment }
      const { paymentWindow } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService)
      const paying = electronMocks.handlers.get('account:create-topup-payment')!(trustedEvent(), { amount: 10, paymentMethod: 'stripe' })
      if (opens) await expect(paying).resolves.toMatchObject({ opened: true, tradeNo: row(8).trade_no })
      else await expect(paying).rejects.toThrow('请先到「我的订单」核对这笔充值')
      expect(answers).toEqual([])
      expect(paymentWindow.openUrl).toHaveBeenCalledTimes(opens ? 1 : 0)
    })

    it.each([
      { tradeNo: 'x'.repeat(256), expiresAt: null, reason: '支付订单号格式异常' },
      { tradeNo: null, expiresAt: 'bad-date', reason: '支付到期时间格式异常' },
    ])('rejects invalid subscription metadata before opening the window ($reason)', async ({ tradeNo, expiresAt, reason }) => {
      const accountService = accountServiceStub()
      const { paymentWindow } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService)
      vi.mocked(accountService.createSubscriptionPayment).mockResolvedValue({
        kind: 'url', url: 'https://checkout.example.com/session', tradeNo, expiresAt,
      })
      await expect(electronMocks.handlers.get('account:create-subscription-payment')!(trustedEvent(), {
        planId: 3, provider: 'stripe',
      })).rejects.toMatchObject({
        message: '支付通道暂时异常，未产生扣款，请联系客服。',
        cause: { message: reason },
      })
      expect(paymentWindow.openUrl).not.toHaveBeenCalled()
    })

    it('rejects a credential-bearing subscription URL before calling even a stub payment window', async () => {
      const accountService = accountServiceStub()
      const { paymentWindow } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService)
      vi.mocked(accountService.createSubscriptionPayment).mockResolvedValue({
        kind: 'url', url: 'https://user:pass@checkout.example.com/session', tradeNo: null, expiresAt: null,
      })

      await expect(electronMocks.handlers.get('account:create-subscription-payment')!(trustedEvent(), {
        planId: 3, provider: 'stripe',
      })).rejects.toThrow(/^支付通道暂时异常，未产生扣款，请联系客服。$/)
      expect(paymentWindow.openUrl).not.toHaveBeenCalled()
    })

    it.each([null, 'x'.repeat(255)])('keeps a nullable or maximum-length subscription order number intact (case %#)', async (tradeNo) => {
      const accountService = accountServiceStub()
      const { paymentWindow } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService)
      vi.mocked(accountService.createSubscriptionPayment).mockResolvedValue({
        kind: 'url', url: 'https://checkout.example.com/session', tradeNo, expiresAt: null,
      })
      await expect(electronMocks.handlers.get('account:create-subscription-payment')!(trustedEvent(), {
        planId: 3, provider: 'stripe',
      })).resolves.toEqual({ opened: true, tradeNo, expiresAt: null })
      expect(paymentWindow.openUrl).toHaveBeenCalledTimes(1)
    })

    it('words a rejected subscription checkout the same way but leaves other payment failures as they are', async () => {
      const accountService = accountServiceStub()
      const { paymentWindow } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService)
      vi.mocked(accountService.createSubscriptionPayment).mockResolvedValue({
        kind: 'url', url: 'https://checkout.example.com/session', tradeNo: 'subscription-trade-1', expiresAt: null,
      })
      vi.mocked(paymentWindow.openUrl).mockRejectedValueOnce(new PaymentCheckoutRejected('支付地址必须是不含账号密码和片段的 HTTPS 地址'))
      await expect(electronMocks.handlers.get('account:create-subscription-payment')!(trustedEvent(), {
        planId: 3, provider: 'stripe',
      })).rejects.toThrow(/^支付通道暂时异常，未产生扣款，请联系客服。$/)

      // 网络打不开支付页、账号中途变了，各有各的下一步，不能一起吞成「联系客服」。
      vi.mocked(paymentWindow.openUrl).mockRejectedValueOnce(new Error('支付页面打开失败，请稍后重试。本次未产生扣款，「我的订单」中新增的订单无需处理。'))
      await expect(electronMocks.handlers.get('account:create-subscription-payment')!(trustedEvent(), {
        planId: 3, provider: 'stripe',
      })).rejects.toThrow(/^支付页面打开失败，请稍后重试。本次未产生扣款，「我的订单」中新增的订单无需处理。$/)
    })

    it('hides switched-off payment methods from the recharge page and refuses them if the page still shows one', async () => {
      const accountService = accountServiceStub()
      const hiddenPaymentMethods = vi.fn(async () => ['alipay', 'stripe'])
      const { paymentWindow } = register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, {}, { hiddenPaymentMethods })
      vi.mocked(accountService.getTopupInfo).mockResolvedValue({
        onlineTopupEnabled: true, stripeTopupEnabled: true, creemTopupEnabled: false, waffoPancakeTopupEnabled: false,
        redemptionEnabled: true, paymentComplianceConfirmed: true, paymentComplianceTermsVersion: null,
        paymentMethods: [
          { name: '支付宝', type: 'AliPay', provider: 'epay', color: null, icon: null, minTopup: 0 },
          { name: '微信', type: 'wxpay', provider: 'epay', color: null, icon: null, minTopup: 0 },
        ],
        minTopup: 1, amountOptions: [10], discounts: {}, topupLink: null,
      })

      await expect(electronMocks.handlers.get('account:get-topup-info')!(trustedEvent())).resolves.toMatchObject({
        paymentMethods: [{ name: '微信', type: 'wxpay' }],
      })
      // 页面是开关打开之前读的，还摆着支付宝：点下去在这里拦住，不走进那条坏掉的路。
      await expect(electronMocks.handlers.get('account:create-topup-payment')!(trustedEvent(), {
        amount: 10, paymentMethod: 'alipay',
      })).rejects.toThrow(/^该付款方式已暂停使用，请更换其他付款方式。$/)
      await expect(electronMocks.handlers.get('account:create-subscription-payment')!(trustedEvent(), {
        planId: 3, provider: 'stripe',
      })).rejects.toThrow(/^该付款方式已暂停使用，请更换其他付款方式。$/)
      expect(accountService.createTopupPayment).not.toHaveBeenCalled()
      expect(accountService.createSubscriptionPayment).not.toHaveBeenCalled()
      expect(paymentWindow.open).not.toHaveBeenCalled()
      expect(paymentWindow.openUrl).not.toHaveBeenCalled()

      // 状态文件读不到只是不藏，充值照常。
      hiddenPaymentMethods.mockRejectedValue(new Error('status file unreadable'))
      vi.mocked(accountService.createTopupPayment).mockResolvedValue({
        action: 'https://pay.example.com/submit', allowedOrigin: 'https://pay.example.com', method: 'POST', fields: [{ name: 'sign', value: 'signed' }], tradeNo: 'trade-3',
      })
      await expect(electronMocks.handlers.get('account:get-topup-info')!(trustedEvent())).resolves.toMatchObject({
        paymentMethods: [{ type: 'AliPay' }, { type: 'wxpay' }],
      })
      await expect(electronMocks.handlers.get('account:create-topup-payment')!(trustedEvent(), {
        amount: 10, paymentMethod: 'alipay',
      })).resolves.toEqual({ opened: true, tradeNo: 'trade-3' })
    })

    it('rejects malformed subscription payment inputs before dispatch', async () => {
      const accountService = accountServiceStub()
      const { paymentWindow } = register(serviceStub(), 'C:\app-data\logs', undefined, accountService)

      expect(() => electronMocks.handlers.get('account:update-subscription-preference')!(
        trustedEvent(),
        'subscription',
      )).toThrow('扣费顺序')
      expect(() => electronMocks.handlers.get('account:create-subscription-payment')!(trustedEvent(), {
        planId: 3, provider: 'epay',
      })).toThrow('支付方式不能为空')
      expect(() => electronMocks.handlers.get('account:create-subscription-payment')!(trustedEvent(), {
        planId: 3, provider: 'stripe', paymentMethod: 'alipay',
      })).toThrow('不接受支付方式参数')
      expect(() => electronMocks.handlers.get('account:create-subscription-payment')!(trustedEvent(), {
        planId: 3, provider: 'stripe', unexpected: true,
      })).toThrow('未知字段')

      expect(accountService.updateSubscriptionPreference).not.toHaveBeenCalled()
      expect(accountService.createSubscriptionPayment).not.toHaveBeenCalled()
      expect(paymentWindow.open).not.toHaveBeenCalled()
      expect(paymentWindow.openUrl).not.toHaveBeenCalled()
    })

    it('passes a historical account rebate with cents unrounded but keeps Xingmang on whole units', async () => {
      // 余额 F4：历史账号的返利按美元记、常带小数，后台只收全额；星芒账号照旧只收整数额度。
      const historical = Object.assign(accountServiceStub(), { getActiveSiteId: vi.fn<() => 'solov' | 'solov-api'>(() => 'solov-api') })
      vi.mocked(historical.transferAffiliateQuota).mockResolvedValue(undefined)
      register(serviceStub(), 'C:\\app-data\\logs', undefined, historical)
      const transfer = electronMocks.handlers.get('account:transfer-affiliate-quota')!
      await expect(transfer(trustedEvent(), { quota: 3.456 })).resolves.toBeUndefined()
      expect(historical.transferAffiliateQuota).toHaveBeenCalledWith({ quota: 3.456 })
      for (const quota of [0, -0.5, Number.NaN, Number.POSITIVE_INFINITY, '3.456']) {
        expect(() => transfer(trustedEvent(), { quota })).toThrow('邀请额度格式错误')
      }
      expect(historical.transferAffiliateQuota).toHaveBeenCalledOnce()

      historical.getActiveSiteId.mockReturnValue('solov')
      expect(() => transfer(trustedEvent(), { quota: 3.456 })).toThrow('邀请额度格式错误')
      expect(historical.transferAffiliateQuota).toHaveBeenCalledOnce()
    })

    it('rejects hostile billing and profile inputs before they reach the service', () => {
      const { accountService } = register()
      const quote = electronMocks.handlers.get('account:quote-topup')!
      const payment = electronMocks.handlers.get('account:create-topup-payment')!
      const orders = electronMocks.handlers.get('account:list-topup-orders')!
      const redeem = electronMocks.handlers.get('account:redeem-topup-code')!
      const transfer = electronMocks.handlers.get('account:transfer-affiliate-quota')!
      const purchase = electronMocks.handlers.get('account:purchase-subscription-balance')!
      const updateDisplayName = electronMocks.handlers.get('account:update-display-name')!

      for (const amount of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '10']) {
        expect(() => quote(trustedEvent(), { amount })).toThrow('充值数量格式错误')
      }
      for (const paymentMethod of ['', ' '.repeat(3), 'x'.repeat(65), 42]) {
        expect(() => payment(trustedEvent(), { amount: 10, paymentMethod })).toThrow('支付方式格式错误')
      }
      expect(() => payment(trustedEvent(), {
        amount: 10,
        paymentMethod: 'alipay',
        fields: [{ name: 'sign', value: 'renderer-controlled' }],
      })).toThrow('充值支付信息包含未知字段')
      for (const query of [
        null,
        { page: 0 },
        { page: 1.5 },
        { page: 1_000_001 },
        { pageSize: 0 },
        { pageSize: 101 },
        { keyword: 'x'.repeat(129) },
      ]) {
        expect(() => orders(trustedEvent(), query)).toThrow()
      }
      for (const code of ['', ' '.repeat(3), 'x'.repeat(257), 42]) {
        expect(() => redeem(trustedEvent(), code)).toThrow('兑换码格式错误')
      }
      for (const quota of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '100']) {
        expect(() => transfer(trustedEvent(), { quota })).toThrow('邀请额度格式错误')
      }
      for (const planId of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '3']) {
        expect(() => purchase(trustedEvent(), planId)).toThrow('订阅方案 ID格式错误')
      }
      for (const displayName of [42, 'x'.repeat(21)]) {
        expect(() => updateDisplayName(trustedEvent(), { displayName })).toThrow('显示名称格式错误')
      }

      expect(accountService.quoteTopupAmount).not.toHaveBeenCalled()
      expect(accountService.createTopupPayment).not.toHaveBeenCalled()
      expect(accountService.listTopupOrders).not.toHaveBeenCalled()
      expect(accountService.redeemTopupCode).not.toHaveBeenCalled()
      expect(accountService.transferAffiliateQuota).not.toHaveBeenCalled()
      expect(accountService.purchaseSubscriptionWithBalance).not.toHaveBeenCalled()
      expect(accountService.updateDisplayName).not.toHaveBeenCalled()
    })

    it('rejects an untrusted payment sender before creating a server payment form', () => {
      const { accountService, paymentWindow } = register()
      const payment = electronMocks.handlers.get('account:create-topup-payment')!

      expect(() => payment(trustedEvent('https://attacker.example/'), {
        amount: 10,
        paymentMethod: 'alipay',
      })).toThrow('已拒绝来自非应用页面的操作请求')
      expect(accountService.createTopupPayment).not.toHaveBeenCalled()
      expect(paymentWindow.open).not.toHaveBeenCalled()
    })

    it('validates session IDs, cancels active AI/video work, and clears image Skill secrets after revoking the current session', async () => {
      const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-revoke-session-'))
      const sid = '123e4567-e89b-42d3-a456-426614174000'
      const accountService = accountServiceStub()
      vi.mocked(accountService.revokeLoginSession).mockResolvedValue({ revokedSid: sid, current: true })
      const chatService = { cancelAll: vi.fn(() => 2), dispose: vi.fn() }
      const imageService = { cancelAll: vi.fn(() => 1) }
      const videoService = { generate: vi.fn(), resumeRequest: vi.fn(), cancel: vi.fn(), cancelSender: vi.fn(), cancelUser: vi.fn(), cancelAll: vi.fn(() => 1) }
      for (const root of [['.agents', 'skills'], ['.claude', 'skills'], ['.grok', 'skills']] as const) {
        const directory = path.join(userHome, ...root, 'images')
        fs.mkdirSync(directory, { recursive: true })
        fs.writeFileSync(path.join(directory, '.xingmang-managed.json'), '{"version":1,"files":{}}\n', 'utf8')
        fs.writeFileSync(path.join(directory, 'SKILL.md'), '---\nname: images\n---\n', 'utf8')
        fs.writeFileSync(path.join(directory, 'config.json'), JSON.stringify({
          baseUrl: 'https://xm.solov.cc',
          group: '图片模型',
          apiKey: 'sk-revoke-current-image-secret-123456',
          codexGroup: 'GPT',
          codexApiKey: 'sk-revoke-current-codex-secret-123456',
        }, null, 2), 'utf8')
      }
      const { paymentWindow } = register(
        serviceStub(),
        'C:\\app-data\\logs',
        undefined,
        accountService,
        undefined,
        undefined,
        {
          chatService: chatService as never,
          imageService: imageService as never,
          videoService,
          xingmangAiSkill: { bundledRoot: resolveXingmangAiBundledSkillRoot(path.resolve(__dirname, '..')), userHome },
        },
      )
      const handler = electronMocks.handlers.get('account:revoke-login-session')!

      try {
        await expect(handler(trustedEvent(), sid)).resolves.toEqual({ revokedSid: sid, current: true })
        expect(accountService.revokeLoginSession).toHaveBeenCalledWith(sid)
        expect(chatService.cancelAll).toHaveBeenCalledOnce()
        expect(imageService.cancelAll).toHaveBeenCalledOnce()
        expect(videoService.cancelAll).toHaveBeenCalledOnce()
        expect(paymentWindow.destroy).toHaveBeenCalledOnce()
        for (const root of [['.agents', 'skills'], ['.claude', 'skills'], ['.grok', 'skills']] as const) {
          const raw = fs.readFileSync(path.join(userHome, ...root, 'images', 'config.json'), 'utf8')
          expect(raw).not.toContain('sk-')
        }

        for (const value of ['', '../current', 'not-a-uuid', 'x'.repeat(65), 42]) {
          await expect(handler(trustedEvent(), value)).rejects.toThrow()
        }
        expect(accountService.revokeLoginSession).toHaveBeenCalledTimes(1)
      } finally {
        fs.rmSync(userHome, { recursive: true, force: true })
      }
    })

    it('does not cancel active AI/video work or clear image Skill secrets when revoking a non-current session', async () => {
      const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-revoke-other-'))
      const sid = '123e4567-e89b-42d3-a456-426614174000'
      const accountService = accountServiceStub()
      vi.mocked(accountService.revokeLoginSession).mockResolvedValue({ revokedSid: sid, current: false })
      const chatService = { cancelAll: vi.fn(() => 0), dispose: vi.fn() }
      const imageService = { cancelAll: vi.fn(() => 0) }
      const videoService = { generate: vi.fn(), resumeRequest: vi.fn(), cancel: vi.fn(), cancelSender: vi.fn(), cancelUser: vi.fn(), cancelAll: vi.fn(() => 0) }
      const skillDirectory = path.join(userHome, '.agents', 'skills', 'images')
      fs.mkdirSync(skillDirectory, { recursive: true })
      fs.writeFileSync(path.join(skillDirectory, '.xingmang-managed.json'), '{"version":1,"files":{}}\n', 'utf8')
      fs.writeFileSync(path.join(skillDirectory, 'SKILL.md'), '---\nname: images\n---\n', 'utf8')
      fs.writeFileSync(path.join(skillDirectory, 'config.json'), JSON.stringify({
        baseUrl: 'https://xm.solov.cc',
        group: '图片模型',
        apiKey: 'sk-keep-current-image-secret-123456',
      }, null, 2), 'utf8')
      const { paymentWindow } = register(
        serviceStub(),
        'C:\\app-data\\logs',
        undefined,
        accountService,
        undefined,
        undefined,
        {
          chatService: chatService as never,
          imageService: imageService as never,
          videoService,
          xingmangAiSkill: { bundledRoot: resolveXingmangAiBundledSkillRoot(path.resolve(__dirname, '..')), userHome },
        },
      )

      try {
        await expect(electronMocks.handlers.get('account:revoke-login-session')!(trustedEvent(), sid))
          .resolves.toEqual({ revokedSid: sid, current: false })
        expect(chatService.cancelAll).not.toHaveBeenCalled()
        expect(imageService.cancelAll).not.toHaveBeenCalled()
        expect(videoService.cancelAll).not.toHaveBeenCalled()
        expect(paymentWindow.destroy).not.toHaveBeenCalled()
        expect(fs.readFileSync(path.join(skillDirectory, 'config.json'), 'utf8')).toContain('sk-keep-current-image-secret-123456')
      } finally {
        fs.rmSync(userHome, { recursive: true, force: true })
      }
    })

    async function switchedSkillFixture(siteId: 'solov' | 'solov-api', run: (fixture: {
      switchAccount: (failure?: 'rejected' | 'wrong-target') => Promise<unknown>
      write: (provider: 'codex' | 'claude') => Promise<unknown>
      config: () => Record<string, unknown>
      accountService: NewApiClientService
      service: SystemService
      cache: NonNullable<Parameters<typeof registerIpcHandlers>[0]['managedCliKeys']>
      syncImageMcp: ReturnType<typeof vi.fn>
      setUser: (userId: number) => void
      userHome: string
    }) => Promise<void>) {
      const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-switch-picked-skill-'))
      try {
        const directory = path.join(userHome, '.agents', 'skills', 'images')
        fs.mkdirSync(directory, { recursive: true })
        fs.writeFileSync(path.join(directory, '.xingmang-managed.json'), '{"version":1,"files":{}}\n')
        fs.writeFileSync(path.join(directory, 'SKILL.md'), '---\nname: images\n---\n')
        const file = path.join(directory, 'config.json')
        fs.writeFileSync(file, JSON.stringify({ baseUrl: 'https://xm.solov.cc', group: '图片模型', apiKey: 'sk-previous-account' }))
        const origin = siteId === 'solov' ? 'https://xm.solov.cc' : 'https://api.solov.cc'
        const imageGroup = siteId === 'solov' ? '图片模型' : 'GPT-image2'
        const accountService = accountServiceStub()
        const service = serviceStub()
        const setUser = (userId: number) => {
          vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, siteId, account: { userId } } as never)
        }
        setUser(8)
        vi.mocked(accountService.listUsableGroups).mockResolvedValue([{ name: imageGroup, description: '', ratio: 1 }])
        vi.mocked(accountService.getSubscriptionSelf).mockResolvedValue({ billingPreference: null, activeSubscriptions: [], allSubscriptions: [] })
        vi.mocked(accountService.provisionCliKey).mockImplementation(async (input) => ({ id: 23, name: input?.name ?? 'tool', key: 'sk-target-tool' }))
        vi.mocked(service.revealApiKey).mockReturnValue('sk-target-tool')
        vi.mocked(service.fetchAvailableModels).mockResolvedValue(['claude-opus-5-5', DEFAULT_CODEX_MODEL])
        vi.mocked(service.getConfig).mockReturnValue({ providers: { codex: { baseUrl: `${origin}/v1` } } } as never)
        const realmAccounts = {
          switchSavedAccount: vi.fn(async () => {
            setUser(9)
            return accountService.getSessionState()
          }),
          getSiteId: () => siteId,
        }
        let stored: StoredManagedCliKey[] = []
        const cache = {
          getSiteId: () => siteId,
          read: vi.fn(async () => stored),
          save: vi.fn(async (_userId: number, keys: readonly StoredManagedCliKey[]) => { stored = [...keys] }),
          remove: vi.fn(),
          readSkillKeys: vi.fn(async (userId: number) => userId === 9 ? {
            image: { id: 72, group: imageGroup, name: XINGMANG_AI_SKILL_KEY_NAME, key: 'sk-target-image' },
            codex: { id: 73, group: 'GPT', name: managedCliKeyProfiles.codex.keyName, key: 'sk-target-skill-codex' },
          } : undefined),
        }
        const syncImageMcp = vi.fn(async () => [])
        register(service, 'C:\\app-data\\logs', undefined, accountService, undefined, cache, {
          realmAccounts: realmAccounts as never,
          xingmangAiSkill: { bundledRoot: path.join(userHome, 'must-not-install'), userHome, syncImageMcp },
        })
        await run({
          switchAccount: async (failure) => {
            if (failure === 'rejected') realmAccounts.switchSavedAccount.mockRejectedValueOnce(new Error('切换失败'))
            return electronMocks.handlers.get('account:switch-saved')!(trustedEvent(), savedAccountId(origin, failure === 'wrong-target' ? 10 : 9))
          },
          write: async (provider) => electronMocks.handlers.get('account:configure-managed-clis')!(trustedEvent(), {
            providers: [provider], preferredModels: {}, intent: 'explicit',
          }),
          config: () => JSON.parse(fs.readFileSync(file, 'utf8')),
          service, accountService, cache, syncImageMcp, setUser, userHome,
        })
      } finally {
        fs.rmSync(userHome, { recursive: true, force: true })
      }
    }

    it.each(['solov', 'solov-api'] as const)('restores only an installed image Skill from the switched account cache after a picked tool succeeds on %s', async (siteId) => {
      await switchedSkillFixture(siteId, async ({ switchAccount, config, write, accountService, cache, service, syncImageMcp, userHome }) => {
        await switchAccount()
        expect(config()).not.toHaveProperty('apiKey')
        expect(cache.readSkillKeys).not.toHaveBeenCalled()
        expect(accountService.provisionCliKey).not.toHaveBeenCalled()
        await expect(write('claude')).resolves.toEqual({ configured: ['claude'], failed: [] })
        expect(config()).toMatchObject({ apiKey: 'sk-target-image', baseUrl: siteId === 'solov' ? 'https://xm.solov.cc' : 'https://api.solov.cc' })
        if (siteId === 'solov-api') expect(config()).not.toHaveProperty('codexApiKey')
        else expect(config()).toHaveProperty('codexApiKey', 'sk-target-skill-codex')
        expect(cache.readSkillKeys).toHaveBeenCalledWith(9)
        expect(accountService.provisionCliKey).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: managedCliKeyProfiles.claude.keyName }))
        expect(service.saveConfig).toHaveBeenCalledTimes(1)
        expect(syncImageMcp).not.toHaveBeenCalled()
        expect(fs.readdirSync(userHome)).toEqual(['.agents'])
      })
    })

    it('preserves the current skill on a failed switch and never restores for a different target', async () => {
      await switchedSkillFixture('solov', async ({ switchAccount, config, write, accountService, cache }) => {
        await expect(switchAccount('rejected')).rejects.toThrow('切换失败')
        expect(config()).toHaveProperty('apiKey', 'sk-previous-account')
        expect(accountService.provisionCliKey).not.toHaveBeenCalled()
        await switchAccount('wrong-target')
        await write('claude')
        expect(cache.readSkillKeys).not.toHaveBeenCalled()
        expect(config()).not.toHaveProperty('apiKey')
      })
    })

    it.each(['foreign-route', 'no-managed-install', 'new-session'] as const)('skips the switched skill without the original owner and destination: %s', async (condition) => {
      await switchedSkillFixture('solov-api', async ({ switchAccount, config, write, service, cache, accountService, userHome }) => {
        await switchAccount()
        if (condition === 'foreign-route') {
          vi.mocked(service.getConfig).mockReturnValue({ providers: { codex: { baseUrl: 'https://xm.solov.cc/v1' } } } as never)
        } else if (condition === 'new-session') {
          vi.mocked(accountService.getSessionRevision).mockReturnValue(1)
        } else {
          fs.unlinkSync(path.join(userHome, '.agents', 'skills', 'images', '.xingmang-managed.json'))
        }
        await write('claude')
        expect(cache.readSkillKeys).not.toHaveBeenCalled()
        expect(config()).not.toHaveProperty('apiKey')
      })
    })

    it('does not issue skill keys without cached credentials and reuses a later explicitly configured Codex key', async () => {
      await switchedSkillFixture('solov', async ({ switchAccount, config, write, accountService, cache }) => {
        vi.mocked(cache.readSkillKeys!).mockResolvedValue(undefined)
        await switchAccount()
        await write('claude')
        expect(config()).not.toHaveProperty('apiKey')
        expect(config()).not.toHaveProperty('codexApiKey')
        expect(accountService.provisionCliKey).toHaveBeenCalledTimes(1)
        await write('codex')
        expect(config()).toHaveProperty('codexApiKey', 'sk-target-tool')
        expect(accountService.provisionCliKey).toHaveBeenCalledTimes(2)
      })
    })

    it('does not restore a skill after a failed tool write or when the account changes during the cache read', async () => {
      await switchedSkillFixture('solov', async ({ switchAccount, config, write, service, cache, setUser }) => {
        await switchAccount()
        vi.mocked(service.saveConfig).mockRejectedValueOnce(new Error('配置写入失败'))
        await expect(write('claude')).resolves.toMatchObject({ configured: [] })
        expect(cache.readSkillKeys).not.toHaveBeenCalled()
        const read = cache.readSkillKeys!
        cache.readSkillKeys = async (userId) => {
          const result = await read(userId)
          setUser(10)
          return result
        }
        await write('claude')
        expect(read).toHaveBeenCalledWith(9)
        expect(config()).not.toHaveProperty('apiKey')
        expect(config()).not.toHaveProperty('codexApiKey')
      })
    })

    it('clears previous account image Skill secrets immediately when switching saved accounts', async () => {
      const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-switch-saved-skill-'))
      const skillDirectory = path.join(userHome, '.agents', 'skills', 'images')
      fs.mkdirSync(skillDirectory, { recursive: true })
      fs.writeFileSync(path.join(skillDirectory, '.xingmang-managed.json'), '{"version":1,"files":{}}\n', 'utf8')
      fs.writeFileSync(path.join(skillDirectory, 'SKILL.md'), '---\nname: images\n---\n', 'utf8')
      fs.writeFileSync(path.join(skillDirectory, 'config.json'), JSON.stringify({
        baseUrl: 'https://xm.solov.cc',
        group: '图片模型',
        apiKey: 'sk-user-a-image-secret-123456',
        codexGroup: 'GPT',
        codexApiKey: 'sk-user-a-codex-secret-123456',
      }, null, 2), 'utf8')
      let sessionState = { authenticated: true, siteId: 'solov' as 'solov' | 'solov-api', account: { userId: 9 } }
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockImplementation(() => sessionState as never)
      const targetId = savedAccountId('https://api.solov.cc', 9)
      const realmAccounts = {
        switchSavedAccount: vi.fn(async () => {
          sessionState = { authenticated: true, siteId: 'solov-api', account: { userId: 9 } }
          return sessionState as never
        }),
        getSiteId: () => sessionState.siteId,
      }
      register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, {
        realmAccounts: realmAccounts as never,
        xingmangAiSkill: { bundledRoot: resolveXingmangAiBundledSkillRoot(path.resolve(__dirname, '..')), userHome },
      })

      try {
        await electronMocks.handlers.get('account:switch-saved')!(trustedEvent(), targetId)
        expect(fs.readFileSync(path.join(skillDirectory, 'config.json'), 'utf8')).not.toContain('sk-')
      } finally {
        fs.rmSync(userHome, { recursive: true, force: true })
      }
    })

    // 历史账号也能在 AI 工具里画图（#2364）以后，它的技能密钥是这个账号自己的：改密码没改成、人还登着，
    // 不该把三个工具里的画图密钥清掉（清了没人再补，要等重启或重新登录）。
    it('keeps a history account\'s own image Skill secret when its password change fails', async () => {
      const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-history-password-skill-'))
      const skillDirectory = path.join(userHome, '.agents', 'skills', 'images')
      fs.mkdirSync(skillDirectory, { recursive: true })
      fs.writeFileSync(path.join(skillDirectory, '.xingmang-managed.json'), '{"version":1,"files":{}}\n', 'utf8')
      fs.writeFileSync(path.join(skillDirectory, 'SKILL.md'), '---\nname: images\n---\n', 'utf8')
      fs.writeFileSync(path.join(skillDirectory, 'config.json'), JSON.stringify({
        baseUrl: 'https://api.solov.cc',
        group: 'GPT-image2',
        apiKey: 'sk-history-image-secret-123456',
      }, null, 2), 'utf8')
      const sessionState = { authenticated: true, siteId: 'solov-api' as const, account: { userId: 9 } }
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockImplementation(() => sessionState as never)
      accountService.getActiveSiteId = () => 'solov-api'
      vi.mocked(accountService.changePassword).mockRejectedValue(new Error('原密码错误'))
      register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, {
        xingmangAiSkill: { bundledRoot: resolveXingmangAiBundledSkillRoot(path.resolve(__dirname, '..')), userHome },
      })

      try {
        await expect(electronMocks.handlers.get('account:change-password')!(trustedEvent(), { originalPassword: 'old-password-1', newPassword: 'new-password-2' }))
          .rejects.toThrow('原密码错误')
        expect(fs.readFileSync(path.join(skillDirectory, 'config.json'), 'utf8')).toContain('sk-history-image-secret-123456')
      } finally {
        fs.rmSync(userHome, { recursive: true, force: true })
      }
    })
  })

  describe('parseAccountChangePasswordInput (account:change-password)', () => {
    it('parses a valid change-password payload and forwards it to the account service', async () => {
      const { accountService } = register()
      vi.mocked(accountService.changePassword).mockResolvedValue({ changed: true })
      const handler = electronMocks.handlers.get('account:change-password')!

      await expect(handler(trustedEvent(), {
        originalPassword: 'current-password-1',
        newPassword: 'new-password-2',
      })).resolves.toEqual({ changed: true })

      expect(accountService.changePassword).toHaveBeenCalledWith({
        originalPassword: 'current-password-1',
        newPassword: 'new-password-2',
      }, expect.any(Function))
    })

    it('rejects a non-record payload', () => {
      register()
      const handler = electronMocks.handlers.get('account:change-password')!

      expect(() => handler(trustedEvent(), 'nope')).toThrow('修改密码信息格式错误')
      expect(() => handler(trustedEvent(), null)).toThrow('修改密码信息格式错误')
    })

    it('rejects a missing or empty original password', () => {
      register()
      const handler = electronMocks.handlers.get('account:change-password')!

      expect(() => handler(trustedEvent(), { newPassword: 'new-password-2' })).toThrow('原密码格式错误')
      expect(() => handler(trustedEvent(), { originalPassword: '', newPassword: 'new-password-2' }))
        .toThrow('原密码格式错误')
    })

    it('rejects a new password shorter than 8 or longer than 20 characters', () => {
      register()
      const handler = electronMocks.handlers.get('account:change-password')!

      expect(() => handler(trustedEvent(), { originalPassword: 'old-password-1', newPassword: 'short1' }))
        .toThrow('新密码长度需为 8 到 20 位')
      expect(() => handler(trustedEvent(), { originalPassword: 'old-password-1', newPassword: 'a'.repeat(21) }))
        .toThrow('新密码长度需为 8 到 20 位')
    })

    it('does not trim either password field -- both must be forwarded exactly as typed', async () => {
      const { accountService } = register()
      vi.mocked(accountService.changePassword).mockResolvedValue({ changed: true })
      const handler = electronMocks.handlers.get('account:change-password')!

      await handler(trustedEvent(), { originalPassword: ' old-password-1 ', newPassword: ' new-password-2 ' })

      expect(accountService.changePassword).toHaveBeenCalledWith({
        originalPassword: ' old-password-1 ',
        newPassword: ' new-password-2 ',
      }, expect.any(Function))
    })

    it('never reaches the account service -- and never the real production client -- when validation fails', () => {
      const { accountService } = register()
      const handler = electronMocks.handlers.get('account:change-password')!

      expect(() => handler(trustedEvent(), { originalPassword: 'old-password-1', newPassword: 'short' })).toThrow()
      expect(accountService.changePassword).not.toHaveBeenCalled()
    })

    function rememberedStore(identifier: string, password = 'old-password-1') {
      return {
        read: vi.fn(async () => ({ version: 1 as const, identifier, password })),
        save: vi.fn(async () => undefined),
        clear: vi.fn(async () => undefined),
      }
    }
    function signedInAs(accountService: ReturnType<typeof accountServiceStub>, username: string, userId = 7) {
      vi.mocked(accountService.getSessionState).mockReturnValue({
        authenticated: true,
        account: { userId, username, group: null, role: null, quota: null, usedQuota: null },
      })
      vi.mocked(accountService.changePassword).mockResolvedValue({ changed: true })
    }
    const change = { originalPassword: 'old-password-1', newPassword: 'new-password-2' }

    it('replaces the remembered password when it was remembered under this account\'s username', async () => {
      const accountService = accountServiceStub()
      signedInAs(accountService, 'Alice')
      const store = rememberedStore('Alice')
      register(undefined, undefined, undefined, accountService, store)
      await expect(electronMocks.handlers.get('account:change-password')!(trustedEvent(), change)).resolves.toEqual({ changed: true })
      expect(store.save).toHaveBeenCalledExactlyOnceWith('Alice', 'new-password-2')
      expect(store.clear).not.toHaveBeenCalled()
    })

    it('replaces it for an email identifier only when the login hints tie that email to this account', async () => {
      const accountService = accountServiceStub()
      signedInAs(accountService, 'alice', 7)
      const store = rememberedStore('Alice@Example.TEST')
      const loginHintOwner = vi.fn(async (identifier: string) => (
        identifier === 'alice@example.test' ? { realmId: 'xm-account', userId: '7' } : null
      ))
      register(undefined, undefined, undefined, accountService, undefined, undefined, {
        realmAccounts: { getSiteId: () => 'solov', loginHintOwner } as never,
        accountCredentialsForSite: () => store,
      })
      await electronMocks.handlers.get('account:change-password')!(trustedEvent(), change)
      expect(loginHintOwner).toHaveBeenCalledWith('alice@example.test')
      expect(store.save).toHaveBeenCalledExactlyOnceWith('Alice@Example.TEST', 'new-password-2')
    })

    it('leaves another account\'s remembered login untouched', async () => {
      const accountService = accountServiceStub()
      signedInAs(accountService, 'alice', 7)
      const other = rememberedStore('bob@example.test')
      const sameUserOtherRealm = rememberedStore('alice@example.test')
      register(undefined, undefined, undefined, accountService, undefined, undefined, {
        realmAccounts: {
          getSiteId: () => 'solov',
          loginHintOwner: async (identifier: string) => (
            identifier === 'bob@example.test' ? { realmId: 'xm-account', userId: '8' } : { realmId: 'api-account', userId: '7' }
          ),
        } as never,
        accountCredentialsForSite: () => other,
      })
      const handler = electronMocks.handlers.get('account:change-password')!
      await handler(trustedEvent(), change)
      other.read.mockImplementation(sameUserOtherRealm.read)
      await handler(trustedEvent(), change)
      expect(other.save).not.toHaveBeenCalled()
      expect(other.clear).not.toHaveBeenCalled()
    })

    it('never turns a successful change into an error when the remembered login cannot be updated', async () => {
      const accountService = accountServiceStub()
      signedInAs(accountService, 'Alice')
      const store = rememberedStore('Alice')
      store.save.mockRejectedValue(new Error('disk busy'))
      const { runtimeLog } = register(undefined, undefined, undefined, accountService, store)
      await expect(electronMocks.handlers.get('account:change-password')!(trustedEvent(), change)).resolves.toEqual({ changed: true })
      // A remembered password that could not be refreshed is dropped rather
      // than left to prefill a password that no longer works.
      expect(store.clear).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain('new-password-2')
      expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain('old-password-1')
    })

    it('does not touch the remembered login when the change fails', async () => {
      const accountService = accountServiceStub()
      signedInAs(accountService, 'Alice')
      vi.mocked(accountService.changePassword).mockRejectedValue(new Error('原密码错误'))
      const store = rememberedStore('Alice')
      register(undefined, undefined, undefined, accountService, store)
      await expect(electronMocks.handlers.get('account:change-password')!(trustedEvent(), change)).rejects.toThrow('原密码错误')
      expect(store.read).not.toHaveBeenCalled()
      expect(store.save).not.toHaveBeenCalled()
    })

    // N6: the change went out, then the call failed. Where the change stood
    // decides what 记住密码 keeps.
    function failingAfter(accountService: ReturnType<typeof accountServiceStub>, outcomes: NewApiPasswordChangeOutcome[], error: Error) {
      vi.mocked(accountService.changePassword).mockImplementation(async (_input, onOutcome) => {
        for (const outcome of outcomes) onOutcome?.(outcome)
        throw error
      })
    }

    it('drops this account\'s remembered password when the change went out and no answer came back', async () => {
      const accountService = accountServiceStub()
      signedInAs(accountService, 'Alice')
      const lost = new Error('连接账号服务超时，请检查网络后重试。')
      noteRequestDiagnostics(lost, { line: 'direct', status: 504, cfRay: 'test-ray' })
      failingAfter(accountService, ['unconfirmed'], lost)
      const store = rememberedStore('Alice')
      const { runtimeLog } = register(undefined, undefined, undefined, accountService, store)

      const failure = await Promise.resolve(electronMocks.handlers.get('account:change-password')!(trustedEvent(), change))
        .then(() => null, (error: unknown) => error)

      // Says what is known instead of "check the network and retry", keeping
      // the original failure -- and so its route and status -- for the log.
      expect(failure).toBeInstanceOf(Error)
      expect((failure as Error).message).toBe(passwordChangeUnconfirmedMessage)
      expect((failure as Error).cause).toBe(lost)
      expect(requestDiagnosticsOf(failure)).toEqual({ line: 'direct', status: 504, cfRay: 'test-ray' })
      expect(store.clear).toHaveBeenCalledTimes(1)
      expect(store.save).not.toHaveBeenCalled()
      expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain('new-password-2')
      expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain('old-password-1')
    })

    it('remembers the new password when the server stored it but the call still failed afterwards', async () => {
      const accountService = accountServiceStub()
      signedInAs(accountService, 'Alice')
      failingAfter(accountService, ['unconfirmed', 'changed'], new Error('账号刚刚切换，请重试'))
      const store = rememberedStore('Alice')
      register(undefined, undefined, undefined, accountService, store)

      await expect(electronMocks.handlers.get('account:change-password')!(trustedEvent(), change)).rejects.toThrow('账号刚刚切换')

      expect(store.save).toHaveBeenCalledExactlyOnceWith('Alice', 'new-password-2')
      expect(store.clear).not.toHaveBeenCalled()
    })

    it('keeps the remembered password when the server refused the change', async () => {
      const accountService = accountServiceStub()
      signedInAs(accountService, 'Alice')
      failingAfter(accountService, ['unconfirmed', 'refused'], new Error('原密码错误'))
      const store = rememberedStore('Alice')
      register(undefined, undefined, undefined, accountService, store)

      await expect(electronMocks.handlers.get('account:change-password')!(trustedEvent(), change)).rejects.toThrow('原密码错误')

      expect(store.save).not.toHaveBeenCalled()
      expect(store.clear).not.toHaveBeenCalled()
    })

    it('leaves another account\'s remembered login alone when the change is unconfirmed', async () => {
      const accountService = accountServiceStub()
      signedInAs(accountService, 'alice', 7)
      failingAfter(accountService, ['unconfirmed'], new Error('连接账号服务超时，请检查网络后重试。'))
      const other = rememberedStore('bob@example.test')
      register(undefined, undefined, undefined, accountService, undefined, undefined, {
        realmAccounts: {
          getSiteId: () => 'solov',
          loginHintOwner: async () => ({ realmId: 'xm-account', userId: '8' }),
        } as never,
        accountCredentialsForSite: () => other,
      })

      await expect(electronMocks.handlers.get('account:change-password')!(trustedEvent(), change)).rejects.toThrow(passwordChangeUnconfirmedMessage)

      expect(other.clear).not.toHaveBeenCalled()
      expect(other.save).not.toHaveBeenCalled()
    })
  })

  describe('parseLegalDocumentKind (account:get-legal-document)', () => {
    it('forwards both supported document kinds and returns the service DTO', async () => {
      const { accountService } = register()
      vi.mocked(accountService.getLegalDocument).mockImplementation(async (kind) => ({
        kind,
        markdown: `# ${kind}`,
        fetchedAt: '2026-08-11T00:00:00.000Z',
      }))
      const handler = electronMocks.handlers.get('account:get-legal-document')!

      await expect(handler(trustedEvent(), 'user-agreement')).resolves.toMatchObject({
        kind: 'user-agreement',
      })
      await expect(handler(trustedEvent(), 'privacy-policy')).resolves.toMatchObject({
        kind: 'privacy-policy',
      })
      expect(vi.mocked(accountService.getLegalDocument).mock.calls).toEqual([
        ['user-agreement'],
        ['privacy-policy'],
      ])
    })

    it('rejects every unsupported value before reaching the account service', () => {
      const { accountService } = register()
      const handler = electronMocks.handlers.get('account:get-legal-document')!

      for (const value of [undefined, null, '', 'terms', 42, {}]) {
        expect(() => handler(trustedEvent(), value)).toThrow('法律文档类型格式错误')
      }
      expect(accountService.getLegalDocument).not.toHaveBeenCalled()
    })
  })

  describe('account:list-groups', () => {
    it('returns the usable group metadata without reshaping it in IPC', async () => {
      const { accountService } = register()
      const groups = [
        { name: 'default', description: '默认分组', ratio: 1 },
        { name: 'codex-pro', description: 'Codex Pro', ratio: '1.5' },
      ]
      vi.mocked(accountService.listUsableGroups).mockResolvedValue(groups)
      const handler = electronMocks.handlers.get('account:list-groups')!

      await expect(handler(trustedEvent())).resolves.toEqual(groups)
      expect(accountService.listUsableGroups).toHaveBeenCalledWith()
    })
  })

  describe('account:get-price-list', () => {
    it('turns the account price list into rows at each group ratio, and answers null where the backend has none', async () => {
      const { accountService } = register()
      vi.mocked(accountService.getModelPricing!).mockResolvedValue({
        models: [{ model: 'gpt-test', quotaType: 0, modelPrice: 0, expressionPriced: false, modelRatio: 1.25, completionRatio: 8, groups: ['GPT'] }],
        groupRatios: { GPT: 0.5 },
      })
      const handler = electronMocks.handlers.get('account:get-price-list')!
      await expect(handler(trustedEvent())).resolves.toEqual({ rows: [{ model: 'gpt-test', group: 'GPT', kind: 'token', input: 1.25, output: 10 }] })

      const legacy = register()
      Reflect.deleteProperty(legacy.accountService, 'getModelPricing')
      await expect(electronMocks.handlers.get('account:get-price-list')!(trustedEvent())).resolves.toBeNull()
    })
  })

  describe('account:copy-reset-password', () => {
    it('writes the new password to the clipboard verbatim, without logging it or requiring a session', async () => {
      const { runtimeLog } = register()
      const password = ' Xm-reset-Secret9 '
      await expect(electronMocks.handlers.get('account:copy-reset-password')!(trustedEvent(), password)).resolves.toBeUndefined()
      expect(electronMocks.writeText).toHaveBeenCalledWith(password)
      expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain('Xm-reset-Secret9')
    })

    it('rejects anything that is not a short non-empty string', async () => {
      register()
      const handler = electronMocks.handlers.get('account:copy-reset-password')!
      for (const value of ['', 'a'.repeat(257), 'a\0b', 42, undefined]) {
        await expect(handler(trustedEvent(), value)).rejects.toThrow('新密码格式错误')
      }
      expect(electronMocks.writeText).not.toHaveBeenCalled()
    })
  })

  describe('account:copy-key', () => {
    it('uses the encrypted managed-key cache for both copy and reveal without contacting the server', async () => {
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({
        authenticated: true,
        account: {
          userId: 42,
          username: 'tester',
          group: 'default',
          role: 1,
          quota: 1_000,
          usedQuota: 0,
        },
      })
      const plaintextKey = 'sk-managed-cache-secret'
      const managedCliKeys: NonNullable<Parameters<typeof registerIpcHandlers>[0]['managedCliKeys']> = {
        read: vi.fn(async () => [{
          id: 77,
          provider: 'codex' as const,
          group: 'codex-pro',
          name: 'xingmang-desktop-codex',
          key: plaintextKey,
        }]),
        save: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
      }
      const { runtimeLog } = register(
        serviceStub(),
        'C:\\app-data\\logs',
        undefined,
        accountService,
        undefined,
        managedCliKeys,
      )

      await expect(electronMocks.handlers.get('account:copy-key')!(trustedEvent(), 77)).resolves.toBeUndefined()
      await expect(electronMocks.handlers.get('account:reveal-key')!(trustedEvent(), 77)).resolves.toBe(plaintextKey)

      expect(managedCliKeys.read).toHaveBeenCalledTimes(2)
      expect(managedCliKeys.read).toHaveBeenNthCalledWith(1, 42)
      expect(managedCliKeys.read).toHaveBeenNthCalledWith(2, 42)
      expect(accountService.revealKey).not.toHaveBeenCalled()
      expect(electronMocks.writeText).toHaveBeenCalledWith(plaintextKey)
      expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain(plaintextKey)
    })

    it('writes the revealed secret directly to the system clipboard and returns nothing to the renderer', async () => {
      const { accountService, runtimeLog } = register()
      const plaintextKey = 'sk-ipc-copy-secret'
      vi.mocked(accountService.revealKey).mockResolvedValue(plaintextKey)
      const handler = electronMocks.handlers.get('account:copy-key')!

      const result = await handler(trustedEvent(), 42)

      expect(result).toBeUndefined()
      expect(accountService.revealKey).toHaveBeenCalledWith(42)
      expect(electronMocks.writeText).toHaveBeenCalledWith(plaintextKey)
      expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain(plaintextKey)
    })

    it('clears the copied key from the clipboard after sixty seconds unless the user copied something else', async () => {
      vi.useFakeTimers()
      try {
        const { accountService } = register()
        const plaintextKey = 'sk-ipc-auto-clear'
        vi.mocked(accountService.revealKey).mockResolvedValue(plaintextKey)
        electronMocks.readText.mockResolvedValue(plaintextKey)
        await electronMocks.handlers.get('account:copy-key')!(trustedEvent(), 42)

        await vi.advanceTimersByTimeAsync(59_999)
        expect(electronMocks.clearClipboard).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        expect(electronMocks.clearClipboard).toHaveBeenCalledTimes(1)

        electronMocks.clearClipboard.mockClear()
        await electronMocks.handlers.get('account:copy-key')!(trustedEvent(), 42)
        electronMocks.readText.mockResolvedValue('something the user copied')
        await vi.advanceTimersByTimeAsync(60_000)
        expect(electronMocks.clearClipboard).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })

    // 复制完不到 60 秒就退出星芒：撤通道时要把还没到点的那段也擦掉，不能让密钥一直留在系统剪贴板里。
    // 擦剪贴板是 ipc.ts 撤通道时的一项收尾，漏接、删掉编译器都不管（#1333）。
    it('wipes a copied key from the clipboard when the handlers are disposed before the sixty seconds are up', async () => {
      vi.useFakeTimers()
      try {
        const { accountService, dispose } = register()
        const plaintextKey = 'sk-ipc-dispose-clear'
        vi.mocked(accountService.revealKey).mockResolvedValue(plaintextKey)
        electronMocks.readText.mockResolvedValue(plaintextKey)
        await electronMocks.handlers.get('account:copy-key')!(trustedEvent(), 42)
        expect(electronMocks.clearClipboard).not.toHaveBeenCalled()

        dispose()
        // Reading the clipboard back is asynchronous since Electron 44; the
        // check-and-clear lands once that read resolves.
        await vi.advanceTimersByTimeAsync(0)
        expect(electronMocks.clearClipboard).toHaveBeenCalledTimes(1)
        // The pending wipe is cancelled rather than left to fire after quit.
        await vi.advanceTimersByTimeAsync(60_000)
        expect(electronMocks.clearClipboard).toHaveBeenCalledTimes(1)
      } finally {
        vi.useRealTimers()
      }
    })

    it('falls back to the server for an ordinary key that is absent from the managed cache', async () => {
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({
        authenticated: true,
        account: {
          userId: 42,
          username: 'tester',
          group: 'default',
          role: 1,
          quota: 1_000,
          usedQuota: 0,
        },
      })
      const plaintextKey = 'sk-server-fallback-secret'
      vi.mocked(accountService.revealKey).mockResolvedValue(plaintextKey)
      const managedCliKeys: NonNullable<Parameters<typeof registerIpcHandlers>[0]['managedCliKeys']> = {
        read: vi.fn(async () => []),
        save: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
      }
      register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, managedCliKeys)

      await expect(electronMocks.handlers.get('account:reveal-key')!(trustedEvent(), 88)).resolves.toBe(plaintextKey)

      expect(managedCliKeys.read).toHaveBeenCalledWith(42)
      expect(accountService.revealKey).toHaveBeenCalledWith(88)
      expect(electronMocks.writeText).not.toHaveBeenCalled()
    })

    it('discards a server fallback secret when the account switches before reveal completes', async () => {
      const accountService = accountServiceStub()
      const accountA = {
        userId: 101,
        username: 'account-a',
        group: 'default',
        role: 1,
        quota: 1_000,
        usedQuota: 0,
      }
      const accountB = { ...accountA, userId: 202, username: 'account-b' }
      let currentAccount = accountA
      vi.mocked(accountService.getSessionState).mockImplementation(() => ({
        authenticated: true,
        account: currentAccount,
      }))
      const plaintextKey = 'sk-must-be-discarded'
      let finishReveal: () => void = () => {}
      vi.mocked(accountService.revealKey).mockReturnValue(new Promise<string>((resolve) => {
        finishReveal = () => resolve(plaintextKey)
      }))
      const managedCliKeys: NonNullable<Parameters<typeof registerIpcHandlers>[0]['managedCliKeys']> = {
        read: vi.fn(async () => []),
        save: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
      }
      const { runtimeLog } = register(
        serviceStub(),
        'C:\\app-data\\logs',
        undefined,
        accountService,
        undefined,
        managedCliKeys,
      )
      const handler = electronMocks.handlers.get('account:reveal-key')!

      const pending = handler(trustedEvent(), 88)
      await vi.waitFor(() => expect(accountService.revealKey).toHaveBeenCalledWith(88))
      currentAccount = accountB
      finishReveal()

      await expect(pending).rejects.toThrow('账号会话已变更')
      expect(electronMocks.writeText).not.toHaveBeenCalled()
      expect(JSON.stringify([
        runtimeLog.log.mock.calls,
        runtimeLog.exception.mock.calls,
      ])).not.toContain(plaintextKey)
    })

    it('propagates encrypted-cache failures and never silently falls back to the server', async () => {
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({
        authenticated: true,
        account: {
          userId: 42,
          username: 'tester',
          group: 'default',
          role: 1,
          quota: 1_000,
          usedQuota: 0,
        },
      })
      const managedCliKeys: NonNullable<Parameters<typeof registerIpcHandlers>[0]['managedCliKeys']> = {
        read: vi.fn(async () => { throw new Error('本地托管密钥配置已损坏或无法解密') }),
        save: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
      }
      register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, managedCliKeys)

      await expect(electronMocks.handlers.get('account:reveal-key')!(trustedEvent(), 77))
        .rejects.toThrow('本地托管密钥配置已损坏或无法解密')
      await expect(electronMocks.handlers.get('account:copy-key')!(trustedEvent(), 77))
        .rejects.toThrow('本地托管密钥配置已损坏或无法解密')

      expect(accountService.revealKey).not.toHaveBeenCalled()
      expect(electronMocks.writeText).not.toHaveBeenCalled()
    })

    it('rejects an invalid id before revealing or copying a secret', async () => {
      const { accountService } = register()
      const handler = electronMocks.handlers.get('account:copy-key')!

      for (const value of ['42', 0, -1, 1.5, null, undefined]) {
        await expect(handler(trustedEvent(), value)).rejects.toThrow('密钥 ID 格式错误')
      }
      expect(accountService.revealKey).not.toHaveBeenCalled()
      expect(electronMocks.writeText).not.toHaveBeenCalled()
    })

    it('rejects an invalid reveal id before reading cache or contacting the server', async () => {
      const accountService = accountServiceStub()
      const managedCliKeys: NonNullable<Parameters<typeof registerIpcHandlers>[0]['managedCliKeys']> = {
        read: vi.fn(async () => []),
        save: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
      }
      register(serviceStub(), 'C:\\app-data\\logs', undefined, accountService, undefined, managedCliKeys)
      const handler = electronMocks.handlers.get('account:reveal-key')!

      await expect(handler(trustedEvent(), '77')).rejects.toThrow('密钥 ID 格式错误')
      expect(managedCliKeys.read).not.toHaveBeenCalled()
      expect(accountService.revealKey).not.toHaveBeenCalled()
    })

    it('lists models for a selected account key without returning its secret', async () => {
      const service = serviceStub()
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({
        authenticated: true,
        account: {
          userId: 42,
          username: 'tester',
          group: 'default',
          role: 1,
          quota: 1_000,
          usedQuota: 0,
        },
      })
      const plaintextKey = 'sk-selected-account-key'
      vi.mocked(accountService.revealKey).mockResolvedValue(plaintextKey)
      vi.mocked(service.fetchAvailableModels).mockResolvedValue(['gpt-5.6-sol', 'gpt-5.6-terra'])
      const { runtimeLog } = register(service, 'C:\\app-data\\logs', undefined, accountService)
      const handler = electronMocks.handlers.get('account:list-key-models')!

      await expect(handler(trustedEvent(), 88)).resolves.toEqual(['gpt-5.6-sol', 'gpt-5.6-terra'])
      expect(accountService.revealKey).toHaveBeenCalledWith(88)
      expect(service.fetchAvailableModels).toHaveBeenCalledWith(plaintextKey)
      expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain(plaintextKey)
    })

    it('validates and saves a selected account key entirely in the main process', async () => {
      const service = serviceStub()
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({
        authenticated: true,
        account: {
          userId: 42,
          username: 'tester',
          group: 'default',
          role: 1,
          quota: 1_000,
          usedQuota: 0,
        },
      })
      const plaintextKey = 'sk-selected-account-key'
      vi.mocked(accountService.revealKey).mockResolvedValue(plaintextKey)
      vi.mocked(service.fetchAvailableModels).mockResolvedValue(['gpt-5.6-sol'])
      const { runtimeLog } = register(service, 'C:\\app-data\\logs', undefined, accountService)
      const handler = electronMocks.handlers.get('account:configure-cli-with-key')!

      await expect(handler(trustedEvent(), {
        provider: 'codex',
        keyId: 88,
        model: 'gpt-5.6-sol',
        mode: 'merge',
      })).resolves.toEqual({ backups: [], files: [] })
      expect(service.saveConfig).toHaveBeenCalledWith({
        provider: 'codex',
        apiKey: plaintextKey,
        model: 'gpt-5.6-sol',
        mode: 'merge',
      }, false, expect.any(Function), { source: 'account', automatic: false })
      expect(JSON.stringify(runtimeLog.log.mock.calls)).not.toContain(plaintextKey)
    })

    it('keeps a restorable backup before an account-key reset and refuses to reset without one', async () => {
      const service = serviceStub()
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({
        authenticated: true,
        account: { userId: 42, username: 'tester', group: 'default', role: 1, quota: 1_000, usedQuota: 0 },
      })
      vi.mocked(accountService.revealKey).mockResolvedValue('sk-selected-account-key')
      vi.mocked(service.fetchAvailableModels).mockResolvedValue(['gpt-5.6-sol'])
      const create = vi.fn(() => ({ id: 'backup-1' }))
      register(service, 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, {}, {
        backupStore: { list: vi.fn(), create, inspect: vi.fn(), restore: vi.fn() } as never,
      })
      const handler = electronMocks.handlers.get('account:configure-cli-with-key')!
      const input = { provider: 'codex', keyId: 88, model: 'gpt-5.6-sol' }

      await handler(trustedEvent(), { ...input, mode: 'merge' })
      expect(create).not.toHaveBeenCalled()

      await handler(trustedEvent(), { ...input, mode: 'reset' })
      expect(create).toHaveBeenCalledWith('codex', 'pre-save', undefined, null)
      expect(create.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(service.saveConfig).mock.invocationCallOrder[1])

      vi.mocked(service.saveConfig).mockClear()
      create.mockImplementationOnce(() => { throw new Error('配置文件超过 2048 KB 备份安全上限') })
      await expect(handler(trustedEvent(), { ...input, mode: 'reset' })).rejects.toThrow('未能先备份当前配置，本次未重置')
      expect(service.saveConfig).not.toHaveBeenCalled()
    })

    // KEY-03：「写进工具」要先取明文、再查型号，中间客户把这把撤销了，以前照样写进去。
    it('refuses to write or list a key that was revoked while the request was still running', async () => {
      const service = serviceStub()
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({
        authenticated: true,
        account: { userId: 42, username: 'tester', group: 'default', role: 1, quota: 1_000, usedQuota: 0 },
      })
      vi.mocked(accountService.revealKey).mockResolvedValue('sk-selected-account-key')
      vi.mocked(accountService.revokeKey).mockResolvedValue(undefined)
      register(service, 'C:\\app-data\\logs', undefined, accountService)
      const revoke = electronMocks.handlers.get('account:revoke-key')!
      for (const channel of ['account:configure-cli-with-key', 'account:list-key-models'] as const) {
        const keyId = channel === 'account:list-key-models' ? 89 : 88
        vi.mocked(service.fetchAvailableModels).mockImplementationOnce(async () => {
          await revoke(trustedEvent(), keyId)
          return ['gpt-5.6-sol']
        })
        const input = channel === 'account:list-key-models' ? keyId : { provider: 'codex', keyId, model: 'gpt-5.6-sol', mode: 'merge' }
        await expect(electronMocks.handlers.get(channel)!(trustedEvent(), input)).rejects.toThrow(revokedAccountKeyMessage)
        // 之后再拿它来，取明文那一步就停下。
        await expect(electronMocks.handlers.get('account:reveal-key')!(trustedEvent(), keyId)).rejects.toThrow(revokedAccountKeyMessage)
      }
      expect(service.saveConfig).not.toHaveBeenCalled()
      expect(accountService.revealKey).toHaveBeenCalledTimes(2)
      // 别的 Key 照常。
      vi.mocked(service.fetchAvailableModels).mockResolvedValue(['gpt-5.6-sol'])
      await expect(electronMocks.handlers.get('account:configure-cli-with-key')!(trustedEvent(), {
        provider: 'codex', keyId: 90, model: 'gpt-5.6-sol', mode: 'merge',
      })).resolves.toEqual({ backups: [], files: [] })
    })

    it('rejects stale or malformed account-key CLI configuration before writing', async () => {
      const service = serviceStub()
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({
        authenticated: true,
        account: {
          userId: 42,
          username: 'tester',
          group: 'default',
          role: 1,
          quota: 1_000,
          usedQuota: 0,
        },
      })
      vi.mocked(accountService.revealKey).mockResolvedValue('sk-selected-account-key')
      vi.mocked(service.fetchAvailableModels).mockResolvedValue(['gpt-5.6-terra'])
      register(service, 'C:\\app-data\\logs', undefined, accountService)
      const handler = electronMocks.handlers.get('account:configure-cli-with-key')!

      await expect(handler(trustedEvent(), {
        provider: 'codex', keyId: 88, model: 'gpt-5.6-sol', mode: 'merge',
      })).rejects.toThrow('所选密钥当前不支持该模型')
      for (const input of [
        { provider: 'unknown', keyId: 88, model: 'm', mode: 'merge' },
        { provider: 'codex', keyId: '88', model: 'm', mode: 'merge' },
        { provider: 'codex', keyId: 88, model: '', mode: 'merge' },
        { provider: 'codex', keyId: 88, model: 'm', mode: 'replace' },
      ]) {
        await expect(handler(trustedEvent(), input)).rejects.toThrow()
      }
      expect(service.saveConfig).not.toHaveBeenCalled()
    })
  })

  describe('parseManagedCliConfigurationInput (account:configure-managed-clis)', () => {
    it.each([undefined, 'merge', 'reset'] as const)('accepts a unique provider list with %s mode and trims a valid preferred model', async (mode) => {
      const service = serviceStub()
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({
        authenticated: true,
        account: {
          userId: 42,
          username: 'tester',
          group: 'default',
          role: 1,
          quota: 1_000,
          usedQuota: 0,
        },
      })
      vi.mocked(accountService.provisionCliKey).mockImplementation(async (input) => ({
        id: 1,
        name: input?.name ?? 'managed-key',
        key: `sk-internal-${input?.group ?? 'default'}`,
      }))
      vi.mocked(service.fetchAvailableModels).mockResolvedValue(['gpt-5.6-sol'])
      register(service, 'C:\\app-data\\logs', undefined, accountService)
      const handler = electronMocks.handlers.get('account:configure-managed-clis')!

      const result = await handler(trustedEvent(), {
        providers: ['codex'],
        preferredModels: { codex: '  gpt-5.6-sol  ', gemini: undefined },
        ...(mode === undefined ? {} : { mode }),
      })

      expect(result).toEqual({ configured: ['codex'], failed: [] })
      expect(service.saveConfig).toHaveBeenCalledWith({
        provider: 'codex',
        apiKey: 'sk-internal-GPT',
        model: 'gpt-5.6-sol',
        mode: mode ?? 'merge',
      }, false, expect.any(Function), { source: 'account', automatic: true })
      expect(JSON.stringify(result)).not.toContain('sk-internal-')
    })

    it('picks the default model from the published model table', async () => {
      const service = serviceStub()
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({
        authenticated: true,
        account: { userId: 42, username: 'tester', group: 'default', role: 1, quota: 1_000, usedQuota: 0 },
      })
      vi.mocked(accountService.provisionCliKey).mockImplementation(async (input) => ({
        id: 1,
        name: input?.name ?? 'managed-key',
        key: `sk-internal-${input?.group ?? 'default'}`,
      }))
      vi.mocked(service.fetchAvailableModels).mockResolvedValue(['gpt-6-astra', 'gpt-7'])
      const cliModelHints = vi.fn(async () => ({ codex: { default: 'gpt-7' } }))
      register(service, 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, {}, { cliModelHints })

      await electronMocks.handlers.get('account:configure-managed-clis')!(trustedEvent(), { providers: ['codex'], preferredModels: {} })

      expect(cliModelHints).toHaveBeenCalled()
      expect(service.saveConfig).toHaveBeenCalledWith(expect.objectContaining({ provider: 'codex', model: 'gpt-7' }), false, expect.any(Function), { source: 'account', automatic: true })
    })

    it('keeps a restorable backup before a managed-key reset and refuses to reset without one', async () => {
      const service = serviceStub()
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({
        authenticated: true,
        account: { userId: 42, username: 'tester', group: 'default', role: 1, quota: 1_000, usedQuota: 0 },
      })
      vi.mocked(accountService.provisionCliKey).mockImplementation(async (input) => ({
        id: 1,
        name: input?.name ?? 'managed-key',
        key: `sk-internal-${input?.group ?? 'default'}`,
      }))
      vi.mocked(service.fetchAvailableModels).mockResolvedValue(['gpt-5.6-sol'])
      const create = vi.fn(() => ({ id: 'backup-1' }))
      register(service, 'C:\\app-data\\logs', undefined, accountService, undefined, undefined, {}, {
        backupStore: { list: vi.fn(), create, inspect: vi.fn(), restore: vi.fn() } as never,
      })
      const handler = electronMocks.handlers.get('account:configure-managed-clis')!
      const input = { providers: ['codex'], preferredModels: {}, intent: 'explicit' }

      await handler(trustedEvent(), { ...input, mode: 'merge' })
      expect(create).not.toHaveBeenCalled()

      await expect(handler(trustedEvent(), { ...input, mode: 'reset' })).resolves.toEqual({ configured: ['codex'], failed: [] })
      expect(create).toHaveBeenCalledWith('codex', 'pre-save', undefined, null)
      expect(create.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(service.saveConfig).mock.invocationCallOrder[1])

      vi.mocked(service.saveConfig).mockClear()
      vi.mocked(accountService.provisionCliKey).mockClear()
      create.mockImplementationOnce(() => { throw new Error('配置文件超过 2048 KB 备份安全上限') })
      await expect(handler(trustedEvent(), { ...input, mode: 'reset' })).rejects.toThrow('未能先备份当前配置，本次未重置')
      expect(accountService.provisionCliKey).not.toHaveBeenCalled()
      expect(service.saveConfig).not.toHaveBeenCalled()

      // 首页「立即修复」（repair）也是先备份再写，模式原样交给保存。
      create.mockClear()
      await expect(handler(trustedEvent(), { ...input, mode: 'repair' })).resolves.toEqual({ configured: ['codex'], failed: [] })
      expect(create).toHaveBeenCalledWith('codex', 'pre-save', undefined, null)
      expect(service.saveConfig).toHaveBeenCalledWith(expect.objectContaining({ provider: 'codex', mode: 'repair' }), false, expect.any(Function), { source: 'account', automatic: false })
      expect(create.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(service.saveConfig).mock.invocationCallOrder[0])
      vi.mocked(service.saveConfig).mockClear()
      create.mockImplementationOnce(() => { throw new Error('配置文件超过 2048 KB 备份安全上限') })
      await expect(handler(trustedEvent(), { ...input, mode: 'repair' })).rejects.toThrow('未能先备份当前配置，本次未重置')
      expect(service.saveConfig).not.toHaveBeenCalled()
    })

    // 写 Key 没配上是当结果交回界面的，以前一个字都不进日志（0.2.18 真机 19 号第 6 条）。
    it('logs each tool whose key did not get configured, with the request that failed and no home path', async () => {
      const service = serviceStub()
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({
        authenticated: true,
        account: { userId: 42, username: 'tester', group: 'default', role: 1, quota: 1_000, usedQuota: 0 },
      })
      const keyRejected = new Error('令牌分组已被禁用')
      noteRequestDiagnostics(keyRejected, { line: 'direct', status: 200, requestId: 'req-key-1' })
      vi.mocked(accountService.provisionCliKey).mockImplementation(async (input) => {
        if (input?.name === managedCliKeyProfiles.codex.keyName) throw keyRejected
        return { id: 1, name: input?.name ?? 'managed-key', key: `sk-internal-${input?.name ?? 'default'}` }
      })
      const modelsRejected = new Error('模型查询失败，服务返回 403')
      noteRequestDiagnostics(modelsRejected, { line: 'primary', status: 403, cfRay: '8f1a2b3c4d5e6f70-LAX' })
      vi.mocked(service.fetchAvailableModels).mockImplementation(async (key) => {
        if (key.endsWith(managedCliKeyProfiles.claude.keyName)) throw modelsRejected
        return ['grok-4.6']
      })
      vi.mocked(service.saveConfig).mockRejectedValue(new Error(`写入 ${path.join(os.homedir(), '.grok', 'config.toml')} 失败`))
      const { runtimeLog } = register(service, 'C:\\app-data\\logs', undefined, accountService)

      const result = await electronMocks.handlers.get('account:configure-managed-clis')!(trustedEvent(), {
        providers: ['codex', 'claude', 'grok'],
        preferredModels: {},
      })

      expect(result).toMatchObject({ configured: [], failed: [{ provider: 'codex' }, { provider: 'claude' }, { provider: 'grok' }] })
      const failures = runtimeLog.log.mock.calls.filter((call) => call[2] === 'managed-cli.key-failed')
      expect(failures).toEqual([
        ['warn', 'account', 'managed-cli.key-failed', 'Codex CLI 的 Key 没配上：令牌分组已被禁用',
          { provider: 'codex', request: { line: 'direct', status: 200, requestId: 'req-key-1' } }],
        ['warn', 'account', 'managed-cli.key-failed', 'Claude Code 的 Key 没配上：模型查询失败，服务返回 403',
          { provider: 'claude', request: { line: 'primary', status: 403, cfRay: '8f1a2b3c4d5e6f70-LAX' } }],
        ['warn', 'account', 'managed-cli.key-failed', expect.stringContaining('Grok CLI 的 Key 没配上：写入 '), { provider: 'grok' }],
      ])
      const logged = JSON.stringify(runtimeLog.log.mock.calls)
      expect(logged).not.toContain(JSON.stringify(os.homedir()).slice(1, -1))
      expect(logged).not.toContain('sk-internal-')
      // 结果照旧只有给界面的那几项，诊断不跟着跨进程。
      expect(Object.keys((result as { failed: object[] }).failed[0])).toEqual(['provider', 'message'])
    })

    it('rejects unknown save modes before provisioning or writing config', () => {
      const service = serviceStub()
      const accountService = accountServiceStub()
      register(service, 'C:\\app-data\\logs', undefined, accountService)
      const handler = electronMocks.handlers.get('account:configure-managed-clis')!
      for (const mode of ['erase-all', null, 1, {}]) {
        expect(() => handler(trustedEvent(), { providers: ['codex'], preferredModels: {}, mode }))
          .toThrow('未知的配置写入模式')
      }
      expect(accountService.provisionCliKey).not.toHaveBeenCalled()
      expect(service.saveConfig).not.toHaveBeenCalled()
    })

    it('rejects duplicate providers before provisioning or writing config', () => {
      const service = serviceStub()
      const accountService = accountServiceStub()
      register(service, 'C:\\app-data\\logs', undefined, accountService)
      const handler = electronMocks.handlers.get('account:configure-managed-clis')!

      expect(() => handler(trustedEvent(), {
        providers: ['codex', 'codex'],
        preferredModels: {},
      })).toThrow('CLI 配置目标不能重复')
      expect(accountService.provisionCliKey).not.toHaveBeenCalled()
      expect(service.fetchAvailableModels).not.toHaveBeenCalled()
      expect(service.saveConfig).not.toHaveBeenCalled()
    })

    // #1159：换线路这一轮只交工具名，Key 留在主进程，空 Key 交给 saveConfig 沿用配置里那把。
    it('keeps the configured key for the tools named in keepKeys and writes the managed key for the rest', async () => {
      const service = serviceStub()
      const accountService = accountServiceStub()
      vi.mocked(accountService.getSessionState).mockReturnValue({
        authenticated: true,
        account: { userId: 42, username: 'tester', group: 'default', role: 1, quota: 1_000, usedQuota: 0 },
      })
      vi.mocked(accountService.provisionCliKey).mockImplementation(async (input) => ({
        id: 1,
        name: input?.name ?? 'managed-key',
        key: `sk-internal-${input?.group ?? 'default'}`,
      }))
      vi.mocked(service.fetchAvailableModels).mockResolvedValue(['gpt-5.6-sol'])
      register(service, 'C:\\app-data\\logs', undefined, accountService)

      const result = await electronMocks.handlers.get('account:configure-managed-clis')!(trustedEvent(), {
        providers: ['claude', 'codex'],
        preferredModels: { claude: 'kept-model', codex: 'gpt-5.6-sol' },
        keepKeys: ['claude'],
      })

      expect(result).toEqual({ configured: ['claude', 'codex'], failed: [] })
      expect(vi.mocked(service.saveConfig).mock.calls.map(([payload, , , ownership]) => [payload, ownership])).toEqual([
        [{ provider: 'claude', apiKey: '', model: 'kept-model', mode: 'merge' }, { source: 'account', automatic: true }],
        [{ provider: 'codex', apiKey: 'sk-internal-GPT', model: 'gpt-5.6-sol', mode: 'merge' }, { source: 'account', automatic: true }],
      ])
    })

    it('rejects keepKeys that are malformed, repeated, outside the round, or paired with an explicit rewrite', () => {
      const service = serviceStub()
      const accountService = accountServiceStub()
      register(service, 'C:\\app-data\\logs', undefined, accountService)
      const handler = electronMocks.handlers.get('account:configure-managed-clis')!
      const input = { providers: ['claude'], preferredModels: { claude: 'kept-model' } }

      for (const keepKeys of ['claude', null, {}]) {
        expect(() => handler(trustedEvent(), { ...input, keepKeys })).toThrow('CLI 配置目标格式错误')
      }
      for (const keepKeys of [['codex'], ['gemini'], ['unknown']]) {
        expect(() => handler(trustedEvent(), { ...input, keepKeys })).toThrow('沿用现有密钥的工具不在这次的配置目标里')
      }
      expect(() => handler(trustedEvent(), { ...input, keepKeys: ['claude', 'claude'] })).toThrow('CLI 配置目标不能重复')
      expect(() => handler(trustedEvent(), { ...input, intent: 'explicit', keepKeys: ['claude'] })).toThrow('CLI 配置意图无效')
      expect(accountService.provisionCliKey).not.toHaveBeenCalled()
      expect(service.saveConfig).not.toHaveBeenCalled()
    })

    it('rejects malformed, unknown, blank, non-string, or oversized preferred models', () => {
      const service = serviceStub()
      const accountService = accountServiceStub()
      register(service, 'C:\\app-data\\logs', undefined, accountService)
      const handler = electronMocks.handlers.get('account:configure-managed-clis')!

      expect(() => handler(trustedEvent(), { providers: ['codex'], preferredModels: [] }))
        .toThrow('CLI 首选模型格式错误')
      expect(() => handler(trustedEvent(), { providers: ['codex'], preferredModels: { unknown: 'model' } }))
        .toThrow('CLI 首选模型包含未知类型')
      for (const model of ['', '   ', 42, 'x'.repeat(513)]) {
        expect(() => handler(trustedEvent(), { providers: ['codex'], preferredModels: { codex: model } }))
          .toThrow('CLI 首选模型格式错误')
      }
      expect(accountService.provisionCliKey).not.toHaveBeenCalled()
      expect(service.fetchAvailableModels).not.toHaveBeenCalled()
      expect(service.saveConfig).not.toHaveBeenCalled()
    })
  })
})

describe('provider-sessions:open-directory', () => {
  const temporary: string[] = []

  function workspace(): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-session-dir-'))
    temporary.push(directory)
    return directory
  }

  afterEach(() => {
    while (temporary.length) fs.rmSync(temporary.pop()!, { recursive: true, force: true })
  })

  it('opens the folder the record was made in', async () => {
    const directory = workspace()
    const { providerSessionsService } = register()
    providerSessionsService.resolveWorkspace.mockResolvedValue(directory)

    await expect(electronMocks.handlers.get('provider-sessions:open-directory')!(trustedEvent(), 'claude:1'))
      .resolves.toBe(true)

    expect(providerSessionsService.resolveWorkspace.mock.calls).toEqual([['claude:1']])
    expect(electronMocks.openPath.mock.calls).toEqual([[path.resolve(directory)]])
  })

  it('never hands the shell a path that is not a folder', async () => {
    const directory = workspace()
    const file = path.join(directory, 'payload.exe')
    fs.writeFileSync(file, '')
    const { providerSessionsService } = register()
    providerSessionsService.resolveWorkspace.mockResolvedValue(file)

    await expect(electronMocks.handlers.get('provider-sessions:open-directory')!(trustedEvent(), 'claude:1'))
      .rejects.toThrow('不是文件夹')

    expect(electronMocks.openPath).not.toHaveBeenCalled()
  })

  it('says the folder is gone instead of surfacing a raw error', async () => {
    const directory = workspace()
    const { providerSessionsService } = register()
    providerSessionsService.resolveWorkspace.mockResolvedValue(path.join(directory, 'moved-away'))

    await expect(electronMocks.handlers.get('provider-sessions:open-directory')!(trustedEvent(), 'claude:1'))
      .rejects.toThrow('已不存在')

    expect(electronMocks.openPath).not.toHaveBeenCalled()
  })

  it('refuses a malformed session id before touching the disk', async () => {
    const { providerSessionsService } = register()

    for (const value of ['', 42, null]) {
      await expect(electronMocks.handlers.get('provider-sessions:open-directory')!(trustedEvent(), value))
        .rejects.toThrow('会话 ID')
    }
    expect(providerSessionsService.resolveWorkspace).not.toHaveBeenCalled()
    expect(electronMocks.openPath).not.toHaveBeenCalled()
  })
})

describe('provider-sessions:export', () => {
  it('names the save dialog 导出对话, the same words as the button that opened it', async () => {
    register()
    electronMocks.showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: '' })

    await expect(electronMocks.handlers.get('provider-sessions:export')!(trustedEvent(), 'claude:1')).resolves.toBeNull()

    expect(electronMocks.showSaveDialog).toHaveBeenCalledWith(expect.objectContaining({ title: '导出对话' }))
  })
})

describe('exports:reveal-file', () => {
  const temporary: string[] = []

  function exportedFile(name = 'session.md'): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-reveal-'))
    temporary.push(directory)
    const file = path.join(directory, name)
    fs.writeFileSync(file, '# exported\n')
    return file
  }

  async function exportSession(providerSessionsService: ReturnType<typeof register>['providerSessionsService'], outputPath: string) {
    electronMocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: path.dirname(outputPath) })
    providerSessionsService.exportMarkdown.mockResolvedValueOnce({ id: 'claude:1', provider: 'claude', outputPath, messages: 2, truncated: false })
    await electronMocks.handlers.get('provider-sessions:export')!(trustedEvent(), 'claude:1')
  }

  afterEach(() => {
    while (temporary.length) fs.rmSync(temporary.pop()!, { recursive: true, force: true })
  })

  it('selects the file an export just wrote, as the export reported it', async () => {
    const file = exportedFile()
    const revealInFolder = vi.fn()
    const { providerSessionsService } = register(serviceStub(), undefined, undefined, undefined, undefined, undefined, {}, { revealInFolder })
    // The dialog picked a folder; the service chose the file name inside it.
    await exportSession(providerSessionsService, file)

    await expect(electronMocks.handlers.get('exports:reveal-file')!(trustedEvent(), file)).resolves.toBe(true)
    expect(revealInFolder.mock.calls).toEqual([[path.resolve(file)]])
  })

  it('remembers diagnostics and feedback exports too', async () => {
    const revealInFolder = vi.fn()
    register(serviceStub(), undefined, undefined, undefined, undefined, undefined, {}, { revealInFolder })
    const feedback = path.join(path.dirname(exportedFile()), 'feedback.txt')
    electronMocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: feedback })
    await electronMocks.handlers.get('runtime-logs:export-feedback')!(trustedEvent())

    await expect(electronMocks.handlers.get('exports:reveal-file')!(trustedEvent(), feedback)).resolves.toBe(true)
    expect(revealInFolder.mock.calls).toEqual([[path.resolve(feedback)]])
  })

  it('refuses any path this process did not just export, even one that exists', async () => {
    const stranger = exportedFile('payload.exe')
    const revealInFolder = vi.fn()
    register(serviceStub(), undefined, undefined, undefined, undefined, undefined, {}, { revealInFolder })

    await expect(electronMocks.handlers.get('exports:reveal-file')!(trustedEvent(), stranger))
      .rejects.toThrow('只能定位本次打开软件后导出的文件')
    expect(revealInFolder).not.toHaveBeenCalled()
  })

  it('says the file moved instead of revealing whatever is there now', async () => {
    const file = exportedFile()
    const revealInFolder = vi.fn()
    const { providerSessionsService } = register(serviceStub(), undefined, undefined, undefined, undefined, undefined, {}, { revealInFolder })
    await exportSession(providerSessionsService, file)
    fs.rmSync(file)

    await expect(electronMocks.handlers.get('exports:reveal-file')!(trustedEvent(), file))
      .rejects.toThrow('已不在原位置')
    // Replaced by a folder of the same name: not the file we wrote.
    fs.mkdirSync(file)
    await expect(electronMocks.handlers.get('exports:reveal-file')!(trustedEvent(), file))
      .rejects.toThrow('已不是导出的文件')
    expect(revealInFolder).not.toHaveBeenCalled()
  })

  it('does not remember a cancelled export', async () => {
    const file = exportedFile()
    const revealInFolder = vi.fn()
    register(serviceStub(), undefined, undefined, undefined, undefined, undefined, {}, { revealInFolder })
    electronMocks.showSaveDialog.mockResolvedValueOnce({ canceled: true })
    await expect(electronMocks.handlers.get('runtime-logs:export-feedback')!(trustedEvent())).resolves.toBeNull()

    await expect(electronMocks.handlers.get('exports:reveal-file')!(trustedEvent(), file))
      .rejects.toThrow('只能定位本次打开软件后导出的文件')
    expect(revealInFolder).not.toHaveBeenCalled()
  })

  it('refuses a malformed path before touching the disk', async () => {
    const revealInFolder = vi.fn()
    register(serviceStub(), undefined, undefined, undefined, undefined, undefined, {}, { revealInFolder })

    for (const value of ['', 42, null, 'x'.repeat(4_097)]) {
      await expect(electronMocks.handlers.get('exports:reveal-file')!(trustedEvent(), value))
        .rejects.toThrow('导出文件路径')
    }
    expect(revealInFolder).not.toHaveBeenCalled()
  })
})

describe('text export save dialogs', () => {
  it('names the file type in Chinese for every report saved as text', async () => {
    register(serviceStub(), undefined, undefined, undefined, undefined, undefined, {}, { downloadsDirectory: () => os.tmpdir() })
    electronMocks.showSaveDialog.mockResolvedValue({ canceled: true })

    await expect(electronMocks.handlers.get('diagnostics:export')!(trustedEvent())).resolves.toBeNull()
    await expect(electronMocks.handlers.get('runtime-logs:export-feedback')!(trustedEvent())).resolves.toBeNull()
    await expect(electronMocks.handlers.get('chat-history:export-text')!(trustedEvent(), { title: '周报', text: '我：你好' })).resolves.toBeNull()

    // Windows 保存窗口底下的「保存类型」显示的就是这个名字；诊断报告和反馈报告以前写的是英文 Text。
    const textFilter = [{ name: '文本文件', extensions: ['txt'] }]
    expect(electronMocks.showSaveDialog.mock.calls.map(([options]) => options.filters)).toEqual([textFilter, textFilter, textFilter])
  })
})

describe('runtime-logs:preview-feedback size budget', () => {
  it('asks the log store to fit the report instead of failing on size', async () => {
    const { runtimeLog } = register()
    await electronMocks.handlers.get('runtime-logs:preview-feedback')!(trustedEvent())
    expect(runtimeLog.captureFeedbackReport.mock.calls).toEqual([[600, 2_000_000]])
  })

  it('still refuses an oversized report and points at the log folder instead of a missing action', async () => {
    const { runtimeLog } = register()
    runtimeLog.captureFeedbackReport.mockResolvedValueOnce({ text: 'x'.repeat(2_000_001), entries: 1 })
    const failure = electronMocks.handlers.get('runtime-logs:preview-feedback')!(trustedEvent())
    await expect(failure).rejects.toThrow('打开日志文件夹')
    await expect(failure).rejects.not.toThrow('减少日志')
  })
})

// AGENTS.md I3 登记了能让明文跨 IPC 的那几条专用通道，并写明它们全都在日志静默名单里。
// 以前只有文档这么说，谁在 I3 再登记一条却没放进静默名单、或者把其中一条挪出静默名单，没有测试会红
// （#1069 第 6 条）。这一段把同一份名单钉在三处：文档的登记、契约里的通道、成功时不进运行日志。
// 连 I3 都没登记的新明文通道这里认不出来：哪条通道带明文，代码里没有一份权威的分类可比。
describe('plaintext IPC channels registered under AGENTS.md I3', () => {
  const plaintextChannels = [
    'account:copy-reset-password',
    'account:get-remembered-login',
    'account:reset-password',
    'account:reveal-key',
    'account:set-remembered-login',
    'config:check-deepseek-key',
    'config:reveal-api-key',
  ]

  it('matches the exception list written under I3 in AGENTS.md', () => {
    const agents = fs.readFileSync(path.join(__dirname, '..', 'AGENTS.md'), 'utf8')
    const section = agents.slice(agents.indexOf('**I3.'), agents.indexOf('**I4.'))
    const exceptions = section.split('\n').find((line) => line.startsWith('*已登记的例外*'))
    expect(exceptions, 'AGENTS.md 的 I3 里找不到「已登记的例外」那一段').toBeDefined()
    const registered = [...new Set([...exceptions!.matchAll(/`([a-z-]+:[a-z-]+)`/g)].map((match) => match[1]))].sort()
    expect(registered).toEqual(plaintextChannels)
  })

  it('are all channels of the invoke contract', () => {
    expect(Object.values(ipcInvokeChannels)).toEqual(expect.arrayContaining(plaintextChannels))
  })

  it('never writes a success line or the plaintext itself to the runtime log', async () => {
    const secrets = {
      apiKey: 'sk-i3-config-reveal-secret',
      accountKey: 'sk-i3-account-reveal-secret',
      resetPassword: 'i3-reset-generated-secret',
      copiedPassword: 'i3-copied-reset-secret',
      rememberedPassword: 'i3-remembered-secret',
      typedPassword: 'i3-typed-remember-secret',
      deepSeekKey: 'sk-i3deepseekchecksecret0123456789',
    }
    const service = serviceStub()
    vi.mocked(service.revealApiKey).mockReturnValue(secrets.apiKey)
    service.checkCodexDeepSeekKey = vi.fn(async () => ({ models: ['deepseek-flash' as const] }))
    const accountService = accountServiceStub()
    vi.mocked(accountService.revealKey).mockResolvedValue(secrets.accountKey)
    vi.mocked(accountService.resetPassword).mockResolvedValue({ newPassword: secrets.resetPassword })
    const accountCredentials = {
      read: vi.fn(async () => ({ version: 1 as const, identifier: 'boss@example.test', password: secrets.rememberedPassword })),
      save: vi.fn(async () => undefined),
      clear: vi.fn(async () => undefined),
    }
    const { runtimeLog, dispose } = register(service, undefined, undefined, accountService, accountCredentials)
    const invoke = (channel: string, ...args: unknown[]) => electronMocks.handlers.get(channel)!(trustedEvent(), ...args)
    try {
      // 每条都要真走到成功那一步，静默名单才算被测到；名单变了这张表也得跟着补。
      const successes: Record<string, () => Promise<void>> = {
        'config:reveal-api-key': async () => {
          expect(await invoke('config:reveal-api-key', 'codex')).toBe(secrets.apiKey)
        },
        'account:reveal-key': async () => {
          expect(await invoke('account:reveal-key', 42)).toBe(secrets.accountKey)
        },
        'account:reset-password': async () => {
          expect(await invoke('account:reset-password', { email: 'boss@example.test', token: 'reset-code' }))
            .toEqual({ newPassword: secrets.resetPassword })
        },
        'account:copy-reset-password': async () => {
          await invoke('account:copy-reset-password', secrets.copiedPassword)
          expect(electronMocks.writeText).toHaveBeenCalledWith(secrets.copiedPassword)
        },
        'account:get-remembered-login': async () => {
          expect(await invoke('account:get-remembered-login'))
            .toEqual({ identifier: 'boss@example.test', password: secrets.rememberedPassword })
        },
        'account:set-remembered-login': async () => {
          await invoke('account:set-remembered-login', { identifier: 'boss@example.test', password: secrets.typedPassword })
          expect(accountCredentials.save).toHaveBeenCalledWith('boss@example.test', secrets.typedPassword)
        },
        'config:check-deepseek-key': async () => {
          expect(await invoke('config:check-deepseek-key', secrets.deepSeekKey)).toEqual({ models: ['deepseek-flash'] })
          expect(service.checkCodexDeepSeekKey).toHaveBeenCalledWith(secrets.deepSeekKey)
        },
      }
      expect(Object.keys(successes).sort()).toEqual(plaintextChannels)
      for (const channel of plaintextChannels) await successes[channel]()

      const loggedEvents = runtimeLog.log.mock.calls.map((call) => call[2])
      for (const channel of plaintextChannels) expect(loggedEvents).not.toContain(channel)
      const logged = JSON.stringify([runtimeLog.log.mock.calls, runtimeLog.exception.mock.calls])
      for (const secret of Object.values(secrets)) expect(logged).not.toContain(secret)
    } finally {
      dispose()
    }
  })
})

// 每条通道在日志里记什么、要不要等账号，现在都照 ipc-channel-policy.ts 那张表办（#1071 第 1 条）。表的键由编译器
// 对着契约钉住；这几条钉的是 ipc.ts 真照表办事，下面那条钉的是表里最容易被顺手抄错的一种。
describe('IPC channel log and account policies', () => {
  it('hands a secret-input channel no input when it logs the success', async () => {
    // A backup code can spell a tool id. If the input reached the log formatters, the success line would
    // name that tool, so this proves the input is withheld rather than merely ignored by each formatter.
    const completeTwoFactorLogin = vi.fn(async () => ({ account: { userId: 7 }, siteId: 'solov' }))
    const { runtimeLog } = register(undefined, undefined, undefined, undefined, undefined, undefined, { realmAccounts: { completeTwoFactorLogin } as never })
    await electronMocks.handlers.get('account:submit-two-factor-code')!(trustedEvent(), 'codex')
    expect(completeTwoFactorLogin).toHaveBeenCalledWith('codex')
    const success = runtimeLog.log.mock.calls.filter((call) => call[2] === 'account:submit-two-factor-code')
    expect(success).toEqual([['info', 'ipc', 'account:submit-two-factor-code', '星芒账号两步验证登录完成', expect.any(Object)]])
    expect(success[0][4]).not.toHaveProperty('provider')
  })

  it('keeps a silent channel out of the log even when it fails, while a quiet-success channel still logs its failure', () => {
    const service = serviceStub()
    vi.mocked(service.revealApiKey).mockImplementation(() => { throw new Error('读不到配置') })
    const { runtimeLog } = register(service)
    expect(() => electronMocks.handlers.get('chat:prepare-group')!(trustedEvent(), '分组')).toThrow('AI聊天服务未就绪')
    expect(() => electronMocks.handlers.get('config:reveal-api-key')!(trustedEvent(), 'codex')).toThrow('读不到配置')
    const lines = runtimeLog.log.mock.calls.map((call) => [call[0], call[2], call[3]])
    expect(lines.filter((line) => line[1] === 'chat:prepare-group')).toEqual([])
    expect(lines.filter((line) => line[1] === 'config:reveal-api-key')).toEqual([['error', 'config:reveal-api-key', 'API Key 明文读取失败：读不到配置']])
  })

  it('lets the two calls that may end the session finish after the account moves, and discards any other account call', async () => {
    let revision = 0
    const accountWork = createAccountWorkGate({ revision: () => revision, assertReady: () => undefined })
    const accountService = accountServiceStub()
    const sid = '123e4567-e89b-42d3-a456-426614174000'
    vi.mocked(accountService.changePassword).mockImplementation(async () => { revision += 1; return { changed: true } })
    vi.mocked(accountService.revokeLoginSession).mockImplementation(async () => { revision += 1; return { revokedSid: sid, current: false } })
    vi.mocked(accountService.revokeOtherLoginSessions).mockImplementation(async () => { revision += 1; return { revokedCount: 1 } })
    register(serviceStub(), undefined, undefined, accountService, undefined, undefined, { accountWork })
    const invoke = (channel: string, ...args: unknown[]) => electronMocks.handlers.get(channel)!(trustedEvent(), ...args)

    await expect(invoke('account:change-password', { originalPassword: 'current-password-1', newPassword: 'new-password-2' }))
      .resolves.toEqual({ changed: true })
    await expect(invoke('account:revoke-login-session', sid)).resolves.toEqual({ revokedSid: sid, current: false })
    await expect(invoke('account:revoke-other-login-sessions')).rejects.toThrow('账号刚刚切换，请重试')
  })

  // 以前 account:、chat:、config:、models: 开头的通道默认都等账号，只有本身就在管登录的这些除外。改成每条通道
  // 自己表态以后，照抄邻居一行写成 none 也编译得过；这份名单让那种改动当场变红，要放行就得在这里点名。
  it('keeps every account, chat, config and models channel waiting for the account except the ones that manage the session', () => {
    const unscoped = Object.entries(ipcChannelPolicies)
      .filter(([channel, policy]) => /^(?:account|chat|config|models):/.test(channel) && policy.account === 'none')
      .map(([channel]) => channel)
      .sort()
    expect(unscoped).toEqual([
      'account:copy-reset-password',
      'account:get-legal-document',
      'account:get-remembered-login',
      'account:get-session',
      'account:get-status',
      'account:list-saved',
      'account:login',
      'account:logout',
      'account:register',
      'account:remove-saved',
      'account:reset-password',
      'account:send-reset-code',
      'account:send-verification-code',
      'account:set-remembered-login',
      'account:submit-two-factor-code',
      'account:switch-saved',
    ])
  })

  // 上面那份只管四个前缀。前缀以外的通道大多跟账号无关，下面这几条是例外：换账号时它们会拿着旧账号的配置
  // 去开工具、开画布、切外部客户端，所以要等账号、跑完账号变了就作废。照抄邻居一行写成 none 也编译得过
  // （external-clients:launch 下面紧挨着的 install 就是 none），这份名单让那种改动当场变红（#1333）。
  it('keeps the channels outside those prefixes that act on the current account waiting for it', () => {
    const scoped = Object.entries(ipcChannelPolicies)
      .filter(([channel, policy]) => !/^(?:account|chat|config|models):/.test(channel) && policy.account !== 'none')
      .map(([channel]) => channel)
      .sort()
    expect(scoped).toEqual([
      // Antigravity：设置是不是当前账号这条线路的；打开前按点的时候那个账号签密钥、写设置。
      'antigravity:inspect',
      'antigravity:open-cli',
      'antigravity:open-desktop',
      // 改用当前账号要按当前账号签密钥、写设置。
      'antigravity:switch-source',
      // 「添加到画布」：图片和项目都按当前账号认，抄进的是当前账号的项目。
      'canvas:add-project-image',
      // 「添加到画布」（多模态）：图片、视频、音频和项目都按当前账号认，仅主窗口单向调用。
      'canvas:add-project-media',
      // 「新建画布」：建在当前账号名下。
      'canvas:create-project',
      // 「创作」左边那一列里的画布项目：列的是当前账号的，打开时编号也在当前账号的项目里认。
      'canvas:list-projects',
      'canvas:open',
      'canvas:open-project',
      'canvas:open-video-project',
      'cli:launch',
      // 「迁移到新电脑」带作品：量的、导入的都是当前账号作品库里的作品。
      'data-transfer:import-works',
      'data-transfer:inspect-works',
      'desktop:launch-codex',
      'external-clients:launch',
      'external-clients:scan',
      'external-clients:switch-source',
      // 「创作 › 作品库」：列的是当前账号做过的图片和视频。
      'library:list',
      'tools:check-models',
      // 出视频、分镜和作品库：凭据和作品都按当前账号找。
      'video-studio:begin-export',
      'video-studio:finish-export',
      'video-studio:pick-music',
      'video-studio:plan',
      'video-studio:read-music',
      'video-studio:read-music-range',
      'video-studio:store-export',
      'video-studio:write-export-chunk',
      'video:cancel',
      'video:generate',
      'video:open',
      'video:read-clip',
      'video:read-clip-range',
      'video:resume',
      'video:save-as',
    ])
  })

  // 日志收紧过的通道护着 I3、I13：入参或结果里有明文密钥、密码、整段对话。照抄邻居一行改回 normal，或者把
  // silent 写成 quiet-success，都编译得过；两种特殊的等账号法也一样。这里照今天的表逐条点名，收紧、放宽、
  // 新加都要在这里改，放宽的那一下就摆在审查的人眼前（#1333）。
  it('names every channel whose log or account handling departs from the default', () => {
    const departures: Record<string, string[]> = {}
    for (const [channel, policy] of Object.entries(ipcChannelPolicies)) {
      if (policy.log !== 'normal') (departures[`log: ${policy.log}`] ??= []).push(channel)
      if (policy.account === 'scoped-queued' || policy.account === 'scoped-may-end-session') {
        (departures[`account: ${policy.account}`] ??= []).push(channel)
      }
    }
    for (const channels of Object.values(departures)) channels.sort()
    expect(departures).toEqual({
      'log: quiet-success': [
        'account:change-password',
        'account:configure-cli-with-key',
        'account:configure-managed-clis',
        'account:copy-key',
        'account:copy-reset-password',
        'account:get-balance',
        'account:get-dashboard',
        'account:get-key-options',
        'account:get-legal-document',
        'account:get-notice-image',
        'account:get-price-list',
        'account:get-profile',
        'account:get-remembered-login',
        'account:get-session',
        'account:get-status',
        'account:get-tasks',
        'account:get-usage',
        'account:list-groups',
        'account:list-key-models',
        'account:list-keys',
        'account:reset-password',
        'account:reveal-key',
        'account:set-remembered-login',
        'account:sync-managed-cli-keys',
        'antigravity:inspect',
        'canvas:list-projects',
        'chat-history:flushed',
        'chat-history:read',
        'chat-history:write',
        'chat:asset-menu',
        'chat:cancel',
        'chat:copy-asset',
        'chat:list-groups',
        'chat:paste-image',
        'chat:pick-images',
        'chat:pick-text-files',
        'chat:save-asset',
        'codex-remote:get-state',
        'codex-remote:list-conversations',
        'codex-remote:start-pairing',
        'codex-remote:weixin-login-poll',
        'codex-remote:weixin-login-start',
        'config:check-deepseek-key',
        'config:get',
        'config:reveal-api-key',
        'desktop:codex-locale-status',
        'desktop:codex-permissions-status',
        'desktop:codex-status',
        'diagnostics:closed-proxy-hint',
        'library:list',
        'repository:get-context',
        'runtime-logs:list',
        'runtime-logs:renderer-error',
        'settings:get',
        'setup:codex-status',
        'startup:codex-readiness',
        'storage:inspect',
        'system:refresh-network-location',
        'system:scan',
        'update:get-state',
        'update:startup',
        'video-studio:read-music',
        'video-studio:read-music-range',
        'video-studio:read-projects',
        'video-studio:write-export-chunk',
        'video-studio:write-projects',
        'video:cancel',
        'video:read-clip',
        'video:read-clip-range',
        'window:report-activity',
        'window:set-mode',
        'window:set-theme',
        'workbench:get-state',
        'workbench:ping',
      ],
      'log: polling': [
        'account:get-notice',
        'account:get-subscription-self',
        'account:sync-local-notice-reads',
      ],
      'log: secret-input': [
        'account:submit-two-factor-code',
        'codex-remote:save-feishu-credentials',
        'config:save-standing-instructions',
      ],
      'log: silent': [
        'chat:generate-image',
        'chat:prepare-group',
        'chat:start',
      ],
      'account: scoped-queued': [
        'antigravity:open-cli',
        'antigravity:open-desktop',
        'cli:launch',
        'desktop:launch-codex',
      ],
      'account: scoped-may-end-session': [
        'account:change-password',
        'account:revoke-login-session',
      ],
    })
  })
})

describe('config:open-directory', () => {
  const temporary: string[] = []

  function roots() {
    const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-config-dir-'))
    temporary.push(userHome)
    return { userHome, codexHome: path.join(userHome, 'elsewhere-codex') }
  }

  afterEach(() => {
    while (temporary.length) fs.rmSync(temporary.pop()!, { recursive: true, force: true })
  })

  it('opens the folder itself, never a file inside it', async () => {
    const providerRoots = roots()
    const directory = path.join(providerRoots.userHome, '.claude')
    fs.mkdirSync(directory)
    fs.writeFileSync(path.join(directory, 'settings.json'), '{}')
    register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub(), undefined, undefined, {}, { providerRoots })

    await expect(electronMocks.handlers.get('config:open-directory')!(trustedEvent(), 'claude')).resolves.toBe(true)

    expect(electronMocks.openPath.mock.calls).toEqual([[directory]])
  })

  it('follows CODEX_HOME rather than assuming ~/.codex', async () => {
    const providerRoots = roots()
    fs.mkdirSync(providerRoots.codexHome)
    register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub(), undefined, undefined, {}, { providerRoots })

    await electronMocks.handlers.get('config:open-directory')!(trustedEvent(), 'codex')

    expect(electronMocks.openPath.mock.calls).toEqual([[providerRoots.codexHome]])
  })

  it('refuses an unknown provider and opens nothing', async () => {
    const providerRoots = roots()
    register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub(), undefined, undefined, {}, { providerRoots })

    for (const value of ['../../etc', 'claude\0', 42, null]) {
      await expect(electronMocks.handlers.get('config:open-directory')!(trustedEvent(), value)).rejects.toThrow('未知的 CLI 类型')
    }
    expect(electronMocks.openPath).not.toHaveBeenCalled()
  })

  it('says the folder has not been written yet instead of creating one', async () => {
    const providerRoots = roots()
    register(serviceStub(), 'C:\\app-data\\logs', undefined, accountServiceStub(), undefined, undefined, {}, { providerRoots })

    await expect(electronMocks.handlers.get('config:open-directory')!(trustedEvent(), 'grok')).rejects.toThrow('尚未生成')

    expect(electronMocks.openPath).not.toHaveBeenCalled()
    expect(fs.existsSync(path.join(providerRoots.userHome, '.grok'))).toBe(false)
  })
})

describe('backup handlers and account key ownership', () => {
  const account = { userId: 101, username: 'account-a', group: 'default', role: 1, quota: 1_000, usedQuota: 0 }
  function backupStoreStub() {
    return {
      list: vi.fn((_context: unknown) => []),
      create: vi.fn(),
      inspect: vi.fn(),
      restore: vi.fn(() => ({ provider: 'codex' as const, restoredBackupId: 'b1', preRestoreBackupId: 'b0', restoredFiles: [], removedFiles: [] })),
      delete: vi.fn(),
    }
  }
  function signedIn(keys: string[]) {
    const accountService = accountServiceStub()
    let current: typeof account | null = account
    vi.mocked(accountService.getSessionState).mockImplementation(() => ({ authenticated: current !== null, account: current }))
    const managedCliKeys: NonNullable<Parameters<typeof registerIpcHandlers>[0]['managedCliKeys']> = {
      read: vi.fn(async () => keys.map((key, index) => ({ id: index + 1, provider: 'codex' as const, group: 'codex', name: 'Codex', key }))),
      save: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    }
    return { accountService, managedCliKeys, switchTo: (next: typeof account | null) => { current = next } }
  }

  it('lists backups without account context when signed out', async () => {
    const backupStore = backupStoreStub()
    register(serviceStub(), undefined, undefined, undefined, undefined, undefined, {}, { backupStore: backupStore as never })
    await electronMocks.handlers.get('backups:list')!(trustedEvent())
    expect(backupStore.list).toHaveBeenCalledWith(null)
  })

  it('leaves old Gemini CLI backups out of the list', async () => {
    const backupStore = backupStoreStub()
    backupStore.list.mockImplementation(() => [{ id: 'g1', provider: 'gemini' }, { id: 'c1', provider: 'codex' }] as never)
    register(serviceStub(), undefined, undefined, undefined, undefined, undefined, {}, { backupStore: backupStore as never })
    await expect(electronMocks.handlers.get('backups:list')!(trustedEvent())).resolves.toEqual([{ id: 'c1', provider: 'codex' }])
  })

  it('passes the account name and key digests, never the key, to the backup store', async () => {
    const backupStore = backupStoreStub()
    const { accountService, managedCliKeys } = signedIn(['sk-managed-codex'])
    register(serviceStub(), undefined, undefined, accountService, undefined, managedCliKeys, {}, { backupStore: backupStore as never })
    await electronMocks.handlers.get('backups:list')!(trustedEvent())
    const context = backupStore.list.mock.calls[0][0] as { accountName: string, keyDigests: Set<string> }
    expect(context.accountName).toBe('account-a')
    expect(context.keyDigests.size).toBe(1)
    expect(JSON.stringify([...context.keyDigests])).not.toContain('sk-managed-codex')
  })

  it('adopts the restored config and recognizes only the current account keys', async () => {
    const backupStore = backupStoreStub()
    const service = serviceStub()
    const { accountService, managedCliKeys } = signedIn(['sk-managed-codex'])
    register(service, undefined, undefined, accountService, undefined, managedCliKeys, {}, { backupStore: backupStore as never })
    await expect(electronMocks.handlers.get('backups:restore')!(trustedEvent(), 'b1')).resolves.toMatchObject({ provider: 'codex' })
    expect(backupStore.restore).toHaveBeenCalledWith('b1', expect.objectContaining({ accountName: 'account-a' }))
    const [provider, isAccountKey, adoptOptions] = vi.mocked(service.adoptRestoredConfig).mock.calls[0]
    expect(provider).toBe('codex')
    expect(isAccountKey('sk-managed-codex')).toBe(true)
    expect(isAccountKey('sk-someone-else')).toBe(false)
    // Only a backup the user picked here may turn the skill off it restores into theirs.
    expect(adoptOptions).toEqual({ fromBackupsPage: true })
    // The official marker follows the restored config only after its source is recorded,
    // so the Codex skill record is settled before the marker flips.
    expect(service.alignRestoredAccountSource).toHaveBeenCalledWith('codex')
    expect(vi.mocked(service.alignRestoredAccountSource).mock.invocationCallOrder[0])
      .toBeGreaterThan(vi.mocked(service.adoptRestoredConfig).mock.invocationCallOrder[0])
  })

  it('stops trusting the key cache when the account changes during a restore', async () => {
    const backupStore = backupStoreStub()
    const service = serviceStub()
    const { accountService, managedCliKeys, switchTo } = signedIn(['sk-managed-codex'])
    backupStore.restore.mockImplementation(() => {
      switchTo({ ...account, userId: 202, username: 'account-b' })
      return { provider: 'codex', restoredBackupId: 'b1', preRestoreBackupId: 'b0', restoredFiles: [], removedFiles: [] }
    })
    register(service, undefined, undefined, accountService, undefined, managedCliKeys, {}, { backupStore: backupStore as never })
    await electronMocks.handlers.get('backups:restore')!(trustedEvent(), 'b1')
    const [, isAccountKey] = vi.mocked(service.adoptRestoredConfig).mock.calls[0]
    expect(isAccountKey('sk-managed-codex')).toBe(false)
  })

  it('still reports a completed restore when recording its source fails', async () => {
    const backupStore = backupStoreStub()
    const service = serviceStub()
    vi.mocked(service.adoptRestoredConfig).mockRejectedValue(new Error('disk full'))
    const { runtimeLog } = register(service, undefined, undefined, undefined, undefined, undefined, {}, { backupStore: backupStore as never })
    await expect(electronMocks.handlers.get('backups:restore')!(trustedEvent(), 'b1')).resolves.toMatchObject({ restoredBackupId: 'b1' })
    expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'ipc', 'backups:restore', expect.stringContaining('没能登记'), expect.objectContaining({ provider: 'codex' }))
    expect(service.alignRestoredAccountSource).toHaveBeenCalledWith('codex')
  })

  it('still reports a completed restore when the official marker cannot follow it', async () => {
    const backupStore = backupStoreStub()
    const service = serviceStub()
    vi.mocked(service.alignRestoredAccountSource).mockRejectedValue(new Error('Claude Code 原登录留下的官方密钥未能移开，现在打开将提示无效令牌。请关闭 Claude Code 后再次点击「改用当前账号」；如仍失败，请联系客服（错误码 EPERM）。'))
    const { runtimeLog } = register(service, undefined, undefined, undefined, undefined, undefined, {}, { backupStore: backupStore as never })
    await expect(electronMocks.handlers.get('backups:restore')!(trustedEvent(), 'b1')).resolves.toMatchObject({ restoredBackupId: 'b1' })
    expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'ipc', 'backups:restore', expect.stringContaining('没能跟着对齐'), expect.objectContaining({
      provider: 'codex', reason: expect.stringContaining('官方密钥未能移开'),
    }))
  })

  it('rejects a malformed restore id before touching any file', () => {
    const backupStore = backupStoreStub()
    register(serviceStub(), undefined, undefined, undefined, undefined, undefined, {}, { backupStore: backupStore as never })
    expect(() => electronMocks.handlers.get('backups:restore')!(trustedEvent(), '')).toThrow('备份 ID格式错误')
    expect(backupStore.restore).not.toHaveBeenCalled()
  })

  it('restores through restoreConfigBackup only, from the backups page and from a failed switch alike', async () => {
    const backupStore = backupStoreStub()
    const service = serviceStub()
    const calls: Array<{ fromBackupsPage?: boolean; alignAccountSource?: boolean }> = []
    service.restoreConfigBackup = vi.fn(async (input) => {
      calls.push({ fromBackupsPage: input.fromBackupsPage, alignAccountSource: input.alignAccountSource })
      const restored = await input.restore()
      expect(input.isAccountKey('sk-managed-codex')).toBe(true)
      return restored
    })
    vi.mocked(service.switchToOfficialAccount).mockRejectedValueOnce(new Error('写入失败'))
    backupStore.create.mockReturnValue({ id: 'b-switch' })
    const { accountService, managedCliKeys } = signedIn(['sk-managed-codex'])
    register(service, undefined, undefined, accountService, undefined, managedCliKeys, {}, { backupStore: backupStore as never })

    await expect(electronMocks.handlers.get('backups:restore')!(trustedEvent(), 'b1')).resolves.toMatchObject({ provider: 'codex' })
    await expect(electronMocks.handlers.get('config:switch-account-source')!(trustedEvent(), 'codex', 'official'))
      .rejects.toThrow('已恢复到切换前的配置')

    expect(calls).toEqual([
      { fromBackupsPage: true, alignAccountSource: true },
      { fromBackupsPage: undefined, alignAccountSource: undefined },
    ])
    // Neither handler records the source or flips the marker on its own, outside the queued restore.
    expect(service.adoptRestoredConfig).not.toHaveBeenCalled()
    expect(service.alignRestoredAccountSource).not.toHaveBeenCalled()
  })
})

describe('parseRunningToolsProviders', () => {
  it('accepts known tools and drops repeats', () => {
    expect(parseRunningToolsProviders(['claude', 'grok', 'claude'])).toEqual(['claude', 'grok'])
    expect(parseRunningToolsProviders([])).toEqual([])
  })

  it.each([
    ['a non-array', 'claude'],
    ['an unknown tool', ['claude', '../codex']],
    ['a non-string entry', [1]],
    ['an oversized list', [...providerIds, 'claude']],
  ])('rejects %s', (_label, value) => {
    expect(() => parseRunningToolsProviders(value)).toThrow()
  })
})

describe('Antigravity channels', () => {
  function antigravityStub() {
    const stub: AntigravityService = {
      inspectForWorkbench: vi.fn(async () => { throw new Error('classic IPC must not use workbench probes') }),
      installForWorkbench: vi.fn(async () => { throw new Error('classic IPC must not install through the workbench') }),
      dispose: vi.fn(),
      inspect: vi.fn(async () => ({ supported: true, cliInstalled: false, desktopInstalled: true, configured: false })),
      install: vi.fn(async () => ({ status: { supported: true, cliInstalled: true, desktopInstalled: false, configured: true } })),
      configure: vi.fn(async () => ({ supported: true, cliInstalled: true, desktopInstalled: false, configured: true })),
      switchSource: vi.fn(async () => ({ status: { supported: true, cliInstalled: true, desktopInstalled: true, configured: false, official: true as const }, message: '已切回官方账号。' })),
      openDesktop: vi.fn(async () => ({ opened: true })),
      openCli: vi.fn(async () => undefined),
      bindFollowKey: vi.fn(),
      follow: vi.fn(async () => undefined),
    }
    return stub
  }

  function withAntigravity(antigravity = antigravityStub()) {
    const service = serviceStub()
    service.antigravity = antigravity
    return { service, antigravity }
  }

  function installReport() {
    const { parseInstallDetails } = createRequire(__filename)('../scripts/update-feed-stats.cjs') as {
      parseInstallDetails(query: string): { label: string; count: number }[]
    }
    let counters: UsageStatsCounters = {}
    return {
      observeOperation(operation: UsageOperation) {
        const event = usageEventForOperation(operation)
        if (event) counters = addUsageEvent(counters, event)
      },
      details() {
        const report = buildUsageStatsPath('20261228', {
          appVersion: '0.2.27', os: 'w11', arch: 'x64', account: 'xm', route: null,
          autoUpdate: true, update: { state: 'current' }, tools: { clis: {}, gemini: null, desktops: {} },
        }, counters)
        expect(report).not.toBeNull()
        return parseInstallDetails(report!.split('?')[1] ?? '')
      },
    }
  }

  it.each([
    ['disabled', /已暂时停用/],
    ['login', /请先登录账号/],
    ['recharge', /当前账号余额/],
  ] as const)('keeps %s refusals out of the daily Antigravity install report', async (gate, message) => {
    const { service, antigravity } = withAntigravity()
    const remoteFeatures = createRemoteFeatureGate()
    if (gate === 'disabled') remoteFeatures.update(['install:antigravityCli', 'install:antigravityDesktop'])
    const installAccountCheck = { assertCanInstall: vi.fn(async () => {
      if (gate !== 'disabled') throw new InstallAccountGateError(gate)
    }) }
    const report = installReport()
    register(service, undefined, undefined, undefined, undefined, undefined, {}, {
      remoteFeatures, installAccountCheck, observeOperation: report.observeOperation,
    })
    const install = electronMocks.handlers.get('antigravity:install')!
    for (const target of ['cli', 'desktop']) {
      await expect(async () => install(trustedEvent(), target)).rejects.toThrow(message)
    }
    expect(installAccountCheck.assertCanInstall).toHaveBeenCalledTimes(gate === 'disabled' ? 0 : 2)
    expect(antigravity.install).not.toHaveBeenCalled()
    expect(report.details()).toEqual([])
  })

  it('keeps successful Antigravity installs out of the daily failure report', async () => {
    const { service, antigravity } = withAntigravity()
    const report = installReport()
    register(service, undefined, undefined, undefined, undefined, undefined, {}, { observeOperation: report.observeOperation })
    const install = electronMocks.handlers.get('antigravity:install')!
    await install(trustedEvent(), 'cli')
    await install(trustedEvent(), 'desktop')
    expect(antigravity.install).toHaveBeenCalledTimes(2)
    expect(report.details()).toEqual([])
  })

  it('counts each failed Antigravity task once and excludes rejected and cancelled tasks', async () => {
    let blocked = true
    const fail = vi.fn(async () => { throw new Error('ENOSPC') })
    const { service } = withAntigravity(createAntigravityService({
      platform: 'win32', architecture: 'x64', env: {}, userHome: nativeFolder('C:\\test'), executionMode: 'same-user',
      enqueue: async (_key, task) => {
        if (blocked) throw new Error('queue closed')
        return task()
      },
      serializeSettingsWrite: (write) => write(),
      gatewayBaseUrl: () => 'https://example.invalid',
      terminalEnvironment: (env) => env,
      fetch: vi.fn(async () => { throw new Error('unexpected request') }),
      installCli: fail, installDesktopWindows: fail,
    }))
    const report = installReport()
    register(service, undefined, undefined, undefined, undefined, undefined, {}, { observeOperation: report.observeOperation })
    const install = electronMocks.handlers.get('antigravity:install')!
    for (const target of ['cli', 'desktop']) {
      await expect(install(trustedEvent(), target)).rejects.toThrow('queue closed')
    }
    expect(fail).not.toHaveBeenCalled()
    expect.soft(report.details()).toEqual([])
    blocked = false
    for (const target of ['cli', 'desktop']) {
      fail.mockRejectedValueOnce(new InstallCancelledError())
      await expect(install(trustedEvent(), target)).rejects.toThrow('安装已取消')
    }
    expect(fail).toHaveBeenCalledTimes(2)
    expect.soft(report.details()).toEqual([])
    for (const target of ['cli', 'desktop']) {
      await Promise.all([1, 2].map(() => expect(install(trustedEvent(), target)).rejects.toThrow('ENOSPC')))
    }
    expect(fail).toHaveBeenCalledTimes(4)
    expect(report.details()).toEqual([
      { label: 'Antigravity 桌面端 · 安装 · 磁盘空间不足', count: 1 },
      { label: 'Antigravity · 安装 · 磁盘空间不足', count: 1 },
    ])
  })

  it('accepts only the two install targets', () => {
    expect(parseAntigravityTarget('cli')).toBe('cli')
    expect(parseAntigravityTarget('desktop')).toBe('desktop')
    for (const input of [undefined, null, {}, ['cli'], 'CLI', 'gemini', 'C:\\agy.exe', 'cli --shell']) {
      expect(() => parseAntigravityTarget(input)).toThrow('未知的 Antigravity 安装项')
    }
  })

  it('refuses an unknown target before the service hears of it', () => {
    const { service, antigravity } = withAntigravity()
    register(service)
    expect(() => electronMocks.handlers.get('antigravity:install')!(trustedEvent(), 'gemini')).toThrow('未知的 Antigravity 安装项')
    expect(antigravity.install).not.toHaveBeenCalled()
  })

  it.each(['antigravity:inspect', 'antigravity:install', 'antigravity:open-desktop', 'antigravity:open-cli', 'antigravity:switch-source'])('rejects an untrusted sender for %s', (channel) => {
    const { service, antigravity } = withAntigravity()
    register(service)
    expect(() => electronMocks.handlers.get(channel)!(trustedEvent('https://untrusted.example/'), 'cli')).toThrow('已拒绝')
    expect(antigravity.inspect).not.toHaveBeenCalled()
    expect(antigravity.install).not.toHaveBeenCalled()
    expect(antigravity.openDesktop).not.toHaveBeenCalled()
    expect(antigravity.openCli).not.toHaveBeenCalled()
    expect(antigravity.switchSource).not.toHaveBeenCalled()
  })

  it('accepts only the two account sources for the switch', () => {
    expect(parseAntigravitySourceTarget('account')).toBe('account')
    expect(parseAntigravitySourceTarget('official')).toBe('official')
    for (const input of [undefined, null, {}, ['official'], 'OFFICIAL', 'manual', 'desktop', 'official --force']) {
      expect(() => parseAntigravitySourceTarget(input)).toThrow('未知的账号来源')
    }
  })

  it('switches back to the official account without a signed-in account, and never signs a key for it', async () => {
    const { service, antigravity } = withAntigravity()
    const accountService = accountServiceStub()
    register(service, undefined, undefined, accountService)
    await expect(electronMocks.handlers.get('antigravity:switch-source')!(trustedEvent(), 'official')).resolves.toMatchObject({ status: { official: true } })
    expect(antigravity.switchSource).toHaveBeenCalledWith('official', expect.any(Function))
    expect(accountService.provisionCliKey).not.toHaveBeenCalled()
  })

  it('asks for sign-in before switching to the current account, and refuses an unknown source before the service hears of it', async () => {
    const { service, antigravity } = withAntigravity()
    const accountService = accountServiceStub()
    register(service, undefined, undefined, accountService)
    await expect(async () => electronMocks.handlers.get('antigravity:switch-source')!(trustedEvent(), 'account')).rejects.toThrow('请先登录账号，再改用当前账号')
    await expect(async () => electronMocks.handlers.get('antigravity:switch-source')!(trustedEvent(), 'manual')).rejects.toThrow('未知的账号来源')
    expect(antigravity.switchSource).not.toHaveBeenCalled()
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: true, account: { userId: 7 } } as never)
    await electronMocks.handlers.get('antigravity:switch-source')!(trustedEvent(), 'account')
    expect(antigravity.switchSource).toHaveBeenCalledWith('account', expect.any(Function))
  })

  it('says so when the service has no Antigravity cluster', async () => {
    register(serviceStub())
    await expect(async () => electronMocks.handlers.get('antigravity:inspect')!(trustedEvent())).rejects.toThrow('当前版本不支持 Antigravity')
  })

  it('sends install progress only to the window that asked, and stops once it is gone', async () => {
    const { service, antigravity } = withAntigravity()
    let report: ((progress: { target: 'cli', phase: 'downloading', percent: number }) => void) | undefined
    vi.mocked(antigravity.install).mockImplementation(async (_target, _resolveKey, onProgress) => {
      report = onProgress
      return { status: { supported: true, cliInstalled: true, desktopInstalled: false, configured: true } }
    })
    register(service)
    const event = trustedEvent()
    await electronMocks.handlers.get('antigravity:install')!(event, 'cli')
    expect(antigravity.install).toHaveBeenCalledWith('cli', expect.any(Function), expect.any(Function))
    report?.({ target: 'cli', phase: 'downloading', percent: 40 })
    expect(event.sender.send).toHaveBeenCalledWith('antigravity:install-progress', { target: 'cli', phase: 'downloading', percent: 40 })
    event.sender.isDestroyed = () => true
    report?.({ target: 'cli', phase: 'downloading', percent: 80 })
    expect(event.sender.send).toHaveBeenCalledTimes(1)
  })

  it('asks for sign-in before signing a key', async () => {
    const { service, antigravity } = withAntigravity()
    let resolver: AntigravityKeyResolver | undefined
    vi.mocked(antigravity.openDesktop).mockImplementation(async (resolveKey) => {
      resolver = resolveKey
      return { opened: true }
    })
    const accountService = accountServiceStub()
    register(service, undefined, undefined, accountService)
    await electronMocks.handlers.get('antigravity:open-desktop')!(trustedEvent())
    await expect(resolver?.()).rejects.toThrow('请先登录账号，再设置 Antigravity')
    expect(accountService.provisionCliKey).not.toHaveBeenCalled()
  })

  it('hands the follow-up after an account or line change a key resolver that asks for sign-in, and takes it back on dispose', async () => {
    const { service, antigravity } = withAntigravity()
    const accountService = accountServiceStub()
    const { dispose } = register(service, undefined, undefined, accountService)
    expect(antigravity.bindFollowKey).toHaveBeenCalledTimes(1)
    const resolver = vi.mocked(antigravity.bindFollowKey).mock.calls[0][0]
    await expect(resolver?.()).rejects.toThrow('请先登录账号，再设置 Antigravity')
    expect(accountService.provisionCliKey).not.toHaveBeenCalled()
    dispose()
    expect(antigravity.bindFollowKey).toHaveBeenLastCalledWith(null)
  })

  it('opens agy in the chosen folder, or the remembered one, and refuses a folder that is not a string', async () => {
    const { service, antigravity } = withAntigravity()
    register(service)
    const folder = path.join(os.homedir(), 'project')
    await electronMocks.handlers.get('antigravity:open-cli')!(trustedEvent(), folder)
    expect(antigravity.openCli).toHaveBeenLastCalledWith(folder, expect.any(Function), undefined)
    await electronMocks.handlers.get('antigravity:open-cli')!(trustedEvent())
    expect(antigravity.openCli).toHaveBeenLastCalledWith(service.readStoredConfig().workspace, expect.any(Function), undefined)
    expect(() => electronMocks.handlers.get('antigravity:open-cli')!(trustedEvent(), { path: folder })).toThrow('项目文件夹路径格式错误')
    expect(antigravity.openCli).toHaveBeenCalledTimes(2)
  })

  // #2375 B05：Antigravity 命令行以前不问这一句，主目录、桌面这一类照开。
  it('asks before opening agy in the home folder, like the other command line tools', async () => {
    const { service, antigravity } = withAntigravity()
    const { runtimeLog } = register(service)
    const home = os.homedir()
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 2 })
    await electronMocks.handlers.get('antigravity:open-cli')!(trustedEvent(), home)
    expect(electronMocks.showMessageBox).toHaveBeenCalledTimes(1)
    expect(electronMocks.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      title: '该文件夹范围过大',
      buttons: ['新建项目文件夹', '更换文件夹', '仍然打开'],
    }))
    expect(antigravity.openCli).toHaveBeenLastCalledWith(home, expect.any(Function), undefined)
    expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'config', 'workspace.guard.accepted', expect.any(String), { kind: 'home', policy: 'once' })

    // Asked again the next time, and a project folder is opened without asking.
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 2 })
    await electronMocks.handlers.get('antigravity:open-cli')!(trustedEvent(), home)
    await electronMocks.handlers.get('antigravity:open-cli')!(trustedEvent(), path.join(home, 'project'))
    expect(electronMocks.showMessageBox).toHaveBeenCalledTimes(2)
    expect(antigravity.openCli).toHaveBeenCalledTimes(3)
  })

  it('does not open agy when the home folder question ends without a folder, and opens the one picked instead', async () => {
    const { service, antigravity } = withAntigravity()
    const { runtimeLog } = register(service)
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 1 })
    electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    await expect(electronMocks.handlers.get('antigravity:open-cli')!(trustedEvent(), os.homedir())).resolves.toBeUndefined()
    expect(antigravity.openCli).not.toHaveBeenCalled()
    expect(runtimeLog.log).toHaveBeenCalledWith('info', 'config', 'workspace.guard.declined', expect.any(String), { kind: 'home' })

    const project = path.join(os.homedir(), 'project')
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 1 })
    electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [project] })
    await electronMocks.handlers.get('antigravity:open-cli')!(trustedEvent(), os.homedir())
    expect(antigravity.openCli).toHaveBeenCalledWith(project, expect.any(Function), undefined)
    expect(service.updateStoredConfig).toHaveBeenCalledWith({ version: 2, workspace: project })
  })

  it('does not ask twice for the folder the picker just confirmed for agy', async () => {
    const { service, antigravity } = withAntigravity()
    register(service)
    const desktop = path.join(os.homedir(), 'Desktop')
    electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [desktop] })
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 2 })
    await electronMocks.handlers.get('workspace:choose')!(trustedEvent())
    await electronMocks.handlers.get('antigravity:open-cli')!(trustedEvent(), desktop)
    expect(electronMocks.showMessageBox).toHaveBeenCalledTimes(1)
    expect(antigravity.openCli).toHaveBeenCalledWith(desktop, expect.any(Function), undefined)
    // The confirmation was used up by agy: another tool opened there right after still asks.
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 2 })
    await electronMocks.handlers.get('cli:launch')!(trustedEvent(), 'claude', desktop)
    expect(electronMocks.showMessageBox).toHaveBeenCalledTimes(2)
  })

  it('hands both opens queued account work instead of holding an account change while they wait', async () => {
    const accountWork = createAccountWorkGate({ revision: () => 0, assertReady: () => undefined })
    const { service, antigravity } = withAntigravity()
    const handedOver: Array<QueuedAccountWork | undefined> = []
    vi.mocked(antigravity.openDesktop).mockImplementation((_resolveKey, work) => {
      handedOver.push(work)
      return new Promise(() => undefined)
    })
    vi.mocked(antigravity.openCli).mockImplementation((_workspace, _resolveKey, work) => {
      handedOver.push(work)
      return new Promise(() => undefined)
    })
    register(service, undefined, undefined, undefined, undefined, undefined, { realmAccounts: {} as never, accountWork, accountSessionReady: Promise.resolve() })
    void electronMocks.handlers.get('antigravity:open-desktop')!(trustedEvent())
    void electronMocks.handlers.get('antigravity:open-cli')!(trustedEvent(), path.join(os.homedir(), 'project'))
    for (let tick = 0; tick < 5; tick++) await Promise.resolve()
    expect(handedOver).toHaveLength(2)
    expect(handedOver.every((work) => work !== undefined && typeof work.run === 'function')).toBe(true)
  })

  it('refuses the installs and opens the status file switched off before the service hears of them', async () => {
    const { service, antigravity } = withAntigravity()
    const remoteFeatures = createRemoteFeatureGate()
    remoteFeatures.update(['install:antigravityCli', 'install:antigravityDesktop', 'launch:antigravityCli', 'launch:antigravityDesktop'])
    register(service, undefined, undefined, undefined, undefined, undefined, {}, { remoteFeatures })
    const event = trustedEvent()
    await expect(async () => electronMocks.handlers.get('antigravity:install')!(event, 'cli')).rejects.toThrow(/^Antigravity 命令行的安装和更新已暂时停用，修复后将自动恢复。$/)
    await expect(async () => electronMocks.handlers.get('antigravity:install')!(event, 'desktop')).rejects.toThrow(/^Antigravity 的安装和更新已暂时停用/)
    await expect(async () => electronMocks.handlers.get('antigravity:open-desktop')!(event)).rejects.toThrow(/^暂时无法从星芒打开 Antigravity，/)
    await expect(async () => electronMocks.handlers.get('antigravity:open-cli')!(event, os.homedir())).rejects.toThrow(/^暂时无法从星芒打开 Antigravity 命令行，/)
    expect(antigravity.install).not.toHaveBeenCalled()
    expect(antigravity.openDesktop).not.toHaveBeenCalled()
    expect(antigravity.openCli).not.toHaveBeenCalled()
  })

  it('refuses the installs for a signed-out account but still opens what is installed', async () => {
    const { service, antigravity } = withAntigravity()
    const installAccountCheck = { assertCanInstall: vi.fn(async () => { throw new InstallAccountGateError('login') }) }
    register(service, undefined, undefined, undefined, undefined, undefined, {}, { installAccountCheck })
    const event = trustedEvent()
    await expect(async () => electronMocks.handlers.get('antigravity:install')!(event, 'cli')).rejects.toThrow(/^请先登录账号，登录后即可安装。$/)
    await expect(async () => electronMocks.handlers.get('antigravity:install')!(event, 'desktop')).rejects.toThrow(/^请先登录账号/)
    expect(antigravity.install).not.toHaveBeenCalled()
    expect(installAccountCheck.assertCanInstall).toHaveBeenCalledTimes(2)
  })

  it('routes workbench state, retry, and ping through orcaWorkbenchHost even before login', async () => {
    const snapshot = {
      contractVersion: 1 as const,
      phase: 'unauthenticated' as const,
      lease: null,
      tenantScopeLabel: null,
      helper: null,
      bundlePresent: true,
      reason: null,
      updatedAt: 1,
    }
    const pingResult = {
      ok: false,
      phase: 'unauthenticated' as const,
      pid: null,
      latencyMs: null,
      uptimeMs: null,
      decloudActive: true,
      blockedCloudAttempts: null,
      dbOpen: null,
      message: '工作台尚未连接就绪',
    }
    const orcaWorkbenchHost = {
      bundlePath: 'C:\\app\\dist-orca\\main\\xm-workbench.js',
      getState: vi.fn(() => snapshot),
      subscribe: vi.fn(() => () => undefined),
      syncAccount: vi.fn(),
      syncRemoteFeatureEnabled: vi.fn(),
      quiesce: vi.fn(),
      suspendForQuit: vi.fn(),
      resumeAfterAbortedQuit: vi.fn(),
      retryMount: vi.fn(async () => snapshot),
      ping: vi.fn(async () => pingResult),
      getLastDisposedHelperBlockedCloudAttempts: vi.fn(() => null),
      getLastDisposedHelperEvidence: vi.fn(() => null),
      dispose: vi.fn(),
    }
    const accountService = accountServiceStub()
    vi.mocked(accountService.getSessionState).mockReturnValue({ authenticated: false, account: null })
    register(serviceStub(), undefined, undefined, accountService, undefined, undefined, {}, { orcaWorkbenchHost })
    const event = trustedEvent()
    expect(electronMocks.handlers.get('workbench:get-state')!(event)).toEqual(snapshot)
    await expect(electronMocks.handlers.get('workbench:retry-mount')!(event)).resolves.toEqual(snapshot)
    await expect(electronMocks.handlers.get('workbench:ping')!(event)).resolves.toEqual(pingResult)
    expect(orcaWorkbenchHost.getState).toHaveBeenCalledOnce()
    expect(orcaWorkbenchHost.retryMount).toHaveBeenCalledOnce()
    expect(orcaWorkbenchHost.ping).toHaveBeenCalledOnce()
  })
})
