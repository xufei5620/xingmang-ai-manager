import path from 'node:path'
import type { BrowserWindow } from 'electron'
import type { AccountWorkGate } from '../account-work-gate'
import { createBillingAdapter, type BillingAdapterOptions } from '../adapters/billing'
import { createBillingPaymentStore } from '../adapters/billing-payment-store'
import type { InvoicePortalWindowController } from '../invoice-portal-window'
import type { UiScaleShortcut } from '../ipc-contract'
import { resolveActiveUiMode, type PackageUi, type PackageUiMetadata } from '../package-ui'
import type { NativeChatHoldUntil, NativeChatService } from '../native-chat/service'
import { createNativeChatIndexStore } from '../native-chat/service-index'
import { createPaymentOrderProgressReader } from '../payment-status-reader'
import type { PaymentWindowController, PaymentWindowTerminalEvent } from '../payment-window'
import { RealmAccountError } from '../realm-account'
import type { RelayBackendClient } from '../relay-backend'
import type { RuntimeLogStore } from '../runtime-log'
import type { ApplicationUrlPolicy } from '../security'
import {
  registerUiBridgeHandlers,
  type UiBridgeMainWindow,
} from '../ui-bridge/register'
import type {
  AccountDomainService,
  BillingDomainService,
  ChatBridgeService,
  ChatDomainService,
  UiDomainError,
  UiPlatformId,
  UiResult,
  UiThemeChoice,
  UiWindowLinkTarget,
  UiWindowActivity,
  UiRequestedPage,
  UiWindowEvent,
  UiRecoveryService,
  UiWindowService,
  UiWindowState,
} from '../ui-bridge/contract'
import { createChatProjects } from './chat-projects'
import { createChatReadStore } from './chat-read-store'
import { createChatStatus } from './chat-status'
import { createUiAccountHost, type UiAccountHostOptions } from './ui-account'
import { createUiDomainsHost } from './ui-domains/host'
import type { QuitReason } from '../window-lifecycle'
import type { UiDomainActiveWork, UiDomainHostParts } from './ui-domains/types'
import { clearUiTrialPreference, readUiTrialPreferenceSync, writeUiTrialPreference } from '../ui-trial-preference'

export interface ResolveUiShellSelectionInput {
  readonly isPackaged: boolean
  readonly metadata: PackageUiMetadata
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly userDataDirectory: string
  readonly appRootDirectory: string
  readonly mainDirectory: string
}

export interface UiTraySwitchTarget {
  readonly targetUi: PackageUi
  readonly label: string
}

export interface UiShellSelection {
  readonly packagedUi: PackageUi
  readonly trialSwitchAllowed: boolean
  readonly activeUi: PackageUi
  readonly rendererRoot: string
  readonly preloadPath: string
  readonly customWindowButtons: boolean
  readonly trayUiSwitch: UiTraySwitchTarget | null
}

export type UiWindowEventName =
  | 'focus'
  | 'blur'
  | 'show'
  | 'hide'
  | 'minimize'
  | 'restore'
  | 'maximize'
  | 'unmaximize'
  | 'enter-full-screen'
  | 'leave-full-screen'
  | 'closed'

export interface UiWindowTarget extends UiBridgeMainWindow {
  isVisible(): boolean
  isMinimized(): boolean
  isMaximized(): boolean
  isFullScreen?(): boolean
  isFocused(): boolean
  minimize(): void
  maximize(): void
  unmaximize(): void
  close(): void
  on(event: UiWindowEventName, listener: () => void): unknown
  removeListener(event: UiWindowEventName, listener: () => void): unknown
}

export type UiBillingClient = BillingAdapterOptions['client'] & Pick<RelayBackendClient, 'getTopupOrderStatus' | 'getTopupOrderProgress' | 'getUsage' | 'getDashboard' | 'listKeys'> & {
  getSessionRevision?(): number
}

export type UiAccountBalanceSnapshot = Parameters<NonNullable<BillingAdapterOptions['onBalanceRead']>>[1]

/** 原生对话服务里宿主要叫的那几样（native-chat/service.ts）。 */
export interface UiChatHost {
  readonly service: ChatDomainService & Pick<NativeChatService, 'listDrafts'>
  getActiveTurnCount(): number
  /** 新消息先不收，确定没发出去；在回复的照常。accountSwitched 会放开；给 `released` 的只有叫返回的那个才放开。 */
  holdNewTurns(until?: NativeChatHoldUntil): () => void
  /** 停掉在回复的，等它们停稳。停着的时候所有请求都拒绝，直到 accountSwitched。 */
  quiesce(): Promise<void>
  accountSwitched(): Promise<void>
  /** 断过一次网，又连上了。 */
  onOnline(): void
  /** 站点刚答过话（余额读到了）。名单不缺什么就什么也不做。 */
  onSiteAnswered(): void
  dispose(): Promise<void>
}

export interface UiServicesHostOptions {
  readonly uiShell: UiShellSelection
  readonly userDataDirectory: string
  readonly urlPolicy: ApplicationUrlPolicy
  readonly runtimeLog: Pick<RuntimeLogStore, 'log' | 'exception'>
  readonly mainWindow: () => BrowserWindow | UiWindowTarget | null
  readonly isRendererReleased?: () => boolean
  readonly readTheme: () => 'light' | 'dark'
  readonly platform: NodeJS.Platform
  readonly accountClient: UiBillingClient
  readonly assertReady: () => void
  readonly accountWork: Pick<AccountWorkGate, 'run'>
  readonly accountSessionReady: Promise<void>
  readonly paymentWindow: BillingAdapterOptions['paymentWindow'] & Pick<PaymentWindowController, 'close' | 'isOpen'>
  readonly invoicePortalWindow?: Pick<InvoicePortalWindowController, 'open'>
  readonly hiddenPaymentMethods?: () => Promise<readonly string[]>
  readonly onAccountBalance: (balance: UiAccountBalanceSnapshot) => void
  readonly onAccountSubscription?: BillingAdapterOptions['onSubscriptionRead']
  readonly onRendererActivity: (activity: UiWindowActivity) => void
  readonly relaunchApp: () => Promise<boolean>
  /** 上次的登录在等网络时马上再试一次；没有在等的不做。 */
  readonly retrySignIn: () => Promise<boolean>
  /** 不给就照旧回「暂时不可用」。 */
  readonly account?: UiAccountHostOptions
  readonly chat?: UiChatHost
  readonly readThemeChoice?: () => UiThemeChoice
  readonly saveThemeChoice?: (choice: UiThemeChoice) => Promise<void>
  /** 网址由主进程自己定，过外链白名单再打开；打不开就抛。 */
  readonly openLink?: (target: UiWindowLinkTarget) => Promise<void>
  /** 整个界面画不出来时用的那几样（ui-recovery.ts）。 */
  readonly recovery?: UiRecoveryService
  readonly billingAdapterFactory?: (options: BillingAdapterOptions) => ReturnType<typeof createBillingAdapter>
  readonly registerBridge?: typeof registerUiBridgeHandlers
  /** 各领域公用的环境（ui-domains/types.ts）。不给就一个领域都不接。 */
  readonly domains?: Omit<UiDomainHostParts, 'accountClient' | 'billing' | 'resolveConversationWorkspace'>
  readonly createDomains?: typeof createUiDomainsHost
}

export interface UiServicesHost {
  readonly billingService: BillingDomainService | null
  readonly windowService: UiWindowService | null
  attachWindow(window: BrowserWindow | UiWindowTarget): void
  onThemeChanged(theme: 'light' | 'dark'): void
  /** 托盘、系统通知点了要打开某一页。界面没在时由调用的一方等它回来再发。 */
  requestPage(page: UiRequestedPage, source?: 'notification'): void
  requestUiScale(shortcut: UiScaleShortcut): void
  notificationAccountMismatch(): void
  onOnline(): void
  /** 换了线路要重开工具、Codex 的对话太大：可能有新的话要告诉客户。 */
  onToolNotice(): void
  onResumed(): void
  onAccountUsageChanged(event: { readonly scope: string }): void
  onQuiesceBeforePaymentSuspend(): void
  /** 换账号前等对话和各领域停下；各领域最多 10 秒。 */
  domainsQuiesced(): Promise<void>
  onAccountChanged(): void
  onTransitionSettledBeforePaymentResume(): void
  onPaymentTerminal(event: PaymentWindowTerminalEvent): void
  onRendererReleased(): void
  switchTrialUi(): Promise<boolean>
  /** 各领域还有什么在做，退出、重启之前告诉客户。 */
  activeWork(): readonly UiDomainActiveWork[]
  prepareToQuit(reason?: QuitReason): Promise<void>
  /** 说好要退、又没退成（例如安装器没起来）：停掉的对话放开，各领域接着干活。 */
  resumeAfterAbortedQuit(): void
  dispose(): void
}

function mapPlatformId(platform: NodeJS.Platform): UiPlatformId {
  if (platform === 'darwin') return 'macos'
  if (platform === 'linux') return 'linux'
  return 'windows'
}

function unsupportedError(): UiDomainError<'UNSUPPORTED'> {
  return {
    code: 'UNSUPPORTED',
    customerMessage: '该能力正在接入 1.0 主界面，暂时不可用',
    retryable: false,
    actionHint: 'none',
  }
}

function unsupportedResult<T>(): Promise<UiResult<T, 'UNSUPPORTED'>> {
  return Promise.resolve({ ok: false, error: unsupportedError() })
}

function unavailableWindowResult<T>(message: string): Promise<UiResult<T, 'UNAVAILABLE'>> {
  return Promise.resolve({
    ok: false,
    error: {
      code: 'UNAVAILABLE',
      customerMessage: message,
      retryable: true,
      actionHint: 'retry',
    },
  })
}

function noOpUnsubscribe(): void {}

/**
 * 解析当前启动应加载的渲染根目录、预加载脚本及托盘试用切换项（M1-26a）。
 */
export function resolveUiShellSelection(input: ResolveUiShellSelectionInput): UiShellSelection {
  const trialPreference = readUiTrialPreferenceSync(input.userDataDirectory)
  const mode = resolveActiveUiMode({
    isPackaged: input.isPackaged,
    metadata: input.metadata,
    env: input.env,
    trialPreference,
  })
  const activeUi = mode.activeUi
  return {
    packagedUi: mode.packagedUi,
    trialSwitchAllowed: mode.trialSwitchAllowed,
    activeUi,
    rendererRoot: activeUi === '1.0'
      ? path.join(input.appRootDirectory, 'dist-panels')
      : path.join(input.appRootDirectory, 'dist'),
    preloadPath: activeUi === '1.0'
      ? path.join(input.mainDirectory, 'ui-bridge', 'preload.js')
      : path.join(input.mainDirectory, 'preload.js'),
    customWindowButtons: activeUi === '1.0',
    trayUiSwitch: mode.trialSwitchAllowed
      ? {
          targetUi: activeUi === '1.0' ? 'classic' : '1.0',
          label: activeUi === '1.0' ? '切回经典界面' : '切回 1.0 新界面',
        }
      : null,
  }
}

/**
 * 1.0 阶段尚未接入真实宿主账号服务的占位实现：全部方法严格返回 UNSUPPORTED，不返回示例数据。
 */
export function createUnsupportedAccountService(): AccountDomainService {
  return {
    getCapabilities: () => unsupportedResult(),
    getSession: () => unsupportedResult(),
    login: () => unsupportedResult(),
    submitTwoFactorCode: () => unsupportedResult(),
    reauthenticate: () => unsupportedResult(),
    getRememberedLogin: () => unsupportedResult(),
    clearRememberedLogin: () => unsupportedResult(),
    copyResetTemporaryPassword: () => unsupportedResult(),
    cancelTwoFactorLogin: () => unsupportedResult(),
    sendRegistrationCode: () => unsupportedResult(),
    register: () => unsupportedResult(),
    sendPasswordResetCode: () => unsupportedResult(),
    resetPassword: () => unsupportedResult(),
    listSavedAccounts: () => unsupportedResult(),
    switchSavedAccount: () => unsupportedResult(),
    removeSavedAccount: () => unsupportedResult(),
    logout: () => unsupportedResult(),
    getProfile: () => unsupportedResult(),
    updateDisplayName: () => unsupportedResult(),
    changePassword: () => unsupportedResult(),
    listLoginDevices: () => unsupportedResult(),
    revokeLoginDevice: () => unsupportedResult(),
    revokeOtherLoginDevices: () => unsupportedResult(),
    subscribe: () => noOpUnsubscribe,
  }
}

/**
 * 1.0 阶段尚未接入真实宿主对话服务的占位实现：全部方法严格返回 UNSUPPORTED，不返回示例数据。
 */
export function createUnsupportedChatService(): ChatBridgeService {
  return {
    listProviders: () => unsupportedResult(),
    getDefaultProvider: () => unsupportedResult(),
    setDefaultProvider: () => unsupportedResult(),
    getProviderOptions: () => unsupportedResult(),
    getDefaults: () => unsupportedResult(),
    updateDefaults: () => unsupportedResult(),
    selectAttachments: () => unsupportedResult(),
    removeAttachment: () => unsupportedResult(),
    selectProjectFolder: () => unsupportedResult(),
    openProjectFolder: () => unsupportedResult(),
    getProjectFolderStatus: () => unsupportedResult(),
    getToolColumnPreferences: () => unsupportedResult(),
    updateToolColumnPreferences: () => unsupportedResult(),
    listDrafts: () => unsupportedResult(),
    saveDraft: () => unsupportedResult(),
    listConversations: () => unsupportedResult(),
    listProjects: () => unsupportedResult(),
    getConversationStatus: () => unsupportedResult(),
    markConversationRead: () => unsupportedResult(),
    updateProject: () => unsupportedResult(),
    reselectProjectFolder: () => unsupportedResult(),
    getConversation: () => unsupportedResult(),
    getFileChangeDiff: () => unsupportedResult(),
    openFileChangeInSystemApp: () => unsupportedResult(),
    revealFileChangeInFolder: () => unsupportedResult(),
    createConversation: () => unsupportedResult(),
    updateConversationOptions: () => unsupportedResult(),
    sendMessage: () => unsupportedResult(),
    stopTurn: () => unsupportedResult(),
    updateConversation: () => unsupportedResult(),
    removeConversation: () => unsupportedResult(),
    exportConversation: () => unsupportedResult(),
    resetConversationRecords: () => unsupportedResult(),
    respondInteractiveRequest: () => unsupportedResult(),
    openInNativeApp: () => unsupportedResult(),
    forkConversationToCli: () => unsupportedResult(),
    compactContext: () => unsupportedResult(),
    getVoiceInputState: () => unsupportedResult(),
    downloadVoiceModel: () => unsupportedResult(),
    cancelVoiceModelDownload: () => unsupportedResult(),
    openSystemMicrophoneSettings: () => unsupportedResult(),
    startVoiceInput: () => unsupportedResult(),
    stopVoiceInput: () => unsupportedResult(),
    subscribe: () => noOpUnsubscribe,
  }
}

function createUnavailableRecoveryService(): UiRecoveryService {
  const unavailable = <T>() => unavailableWindowResult<T>('主窗口当前不可用')
  return {
    reportFailure: unavailable,
    getInfo: unavailable,
    reload: unavailable,
    exportReport: unavailable,
    openReportFolder: unavailable,
    returnToClassic: unavailable,
  }
}

/**
 * 在主进程启动时按激活界面装配 1.0 隔离桥与账单宿主生命周期；经典模式下保持零注册、零副作用。
 */
export function createUiServicesHost(options: UiServicesHostOptions): UiServicesHost {
  const { uiShell } = options

  async function restoreTrialPreference(previous: PackageUi | null): Promise<void> {
    if (previous === null) {
      await clearUiTrialPreference(options.userDataDirectory)
      return
    }
    await writeUiTrialPreference(options.userDataDirectory, previous)
  }

  // 重开之前会问「还在回复」，框开着时再点托盘那一行，跟着头一次走。各写各的，
  // 后一次读到的「旧选择」就是头一次刚写进去的新选择，点了「等待完成」也还原不回去。
  let switchingTrialUi: Promise<boolean> | null = null
  function switchTrialUi(): Promise<boolean> {
    switchingTrialUi ??= runTrialUiSwitch().finally(() => { switchingTrialUi = null })
    return switchingTrialUi
  }

  async function runTrialUiSwitch(): Promise<boolean> {
    if (!uiShell.trayUiSwitch) return false
    const previous = readUiTrialPreferenceSync(options.userDataDirectory)
    await writeUiTrialPreference(options.userDataDirectory, uiShell.trayUiSwitch.targetUi)
    let relaunched = false
    try {
      relaunched = await options.relaunchApp()
    } catch (error) {
      await restoreTrialPreference(previous).catch(() => undefined)
      throw error
    }
    if (!relaunched) {
      await restoreTrialPreference(previous)
      return false
    }
    return true
  }

  if (uiShell.activeUi !== '1.0') {
    return {
      billingService: null,
      windowService: null,
      attachWindow: noOpUnsubscribe,
      onThemeChanged: noOpUnsubscribe,
      requestPage: noOpUnsubscribe,
      requestUiScale: noOpUnsubscribe,
      notificationAccountMismatch: noOpUnsubscribe,
      onOnline: noOpUnsubscribe,
      onToolNotice: noOpUnsubscribe,
      onResumed: noOpUnsubscribe,
      onAccountUsageChanged: noOpUnsubscribe,
      onQuiesceBeforePaymentSuspend: noOpUnsubscribe,
      onAccountChanged: noOpUnsubscribe,
      onTransitionSettledBeforePaymentResume: noOpUnsubscribe,
      onPaymentTerminal: noOpUnsubscribe,
      onRendererReleased: noOpUnsubscribe,
      domainsQuiesced: () => Promise.resolve(),
      activeWork: () => [],
      prepareToQuit: () => Promise.resolve(),
      resumeAfterAbortedQuit: noOpUnsubscribe,
      switchTrialUi,
      dispose: noOpUnsubscribe,
    }
  }

  let disposed = false
  let currentTheme: 'light' | 'dark' = options.readTheme()
  let detachWindowListeners: (() => void) | null = null
  const windowListeners = new Set<(event: UiWindowEvent) => void>()

  function readWindow(): BrowserWindow | UiWindowTarget | null {
    const target = options.mainWindow()
    if (!target || target.isDestroyed()) return null
    return target as UiWindowTarget
  }

  function isWindowTarget(target: BrowserWindow | UiWindowTarget | null): target is UiWindowTarget {
    return target !== null && !target.isDestroyed()
  }

  function currentWindowState(): UiWindowState {
    const target = options.mainWindow()
    const fullScreen = isWindowTarget(target) ? target.isFullScreen?.() : undefined
    return {
      platform: mapPlatformId(options.platform),
      ...(fullScreen !== undefined && { fullScreen }),
      maximized: isWindowTarget(target) && typeof (target as UiWindowTarget).isMaximized === 'function'
        ? (target as UiWindowTarget).isMaximized()
        : false,
      theme: currentTheme,
      themeChoice: options.readThemeChoice?.() ?? currentTheme,
    }
  }

  function computeForeground(): boolean {
    const target = options.mainWindow()
    if (!isWindowTarget(target) || options.isRendererReleased?.()) return false
    const candidate = target as UiWindowTarget
    if (typeof candidate.isMinimized === 'function' && candidate.isMinimized()) return false
    if (typeof candidate.isVisible === 'function' && !candidate.isVisible()) return false
    return typeof candidate.isFocused === 'function' ? candidate.isFocused() : false
  }

  function emitWindowState(): void {
    emitWindowEvent({ type: 'state-changed', state: currentWindowState() })
  }

  function emitWindowEvent(event: UiWindowEvent): void {
    if (disposed) return
    for (const listener of windowListeners) {
      try {
        listener(event)
      } catch {
        // 订阅方回调异常不影响其余窗口事件投递。
      }
    }
  }

  const makeBillingAdapter = options.billingAdapterFactory ?? createBillingAdapter
  const billingAdapter = makeBillingAdapter({
    client: options.accountClient,
    assertReady: options.assertReady,
    accountWork: options.accountWork,
    paymentWindow: options.paymentWindow,
    invoicePortalWindow: options.invoicePortalWindow,
    hiddenPaymentMethods: options.hiddenPaymentMethods,
    parent: () => {
      const target = readWindow()
      return target ? (target as BrowserWindow) : undefined
    },
    onBalanceRead: (_lease, balance) => {
      chat?.onSiteAnswered()
      options.onAccountBalance(balance)
    },
    onSubscriptionRead: options.onAccountSubscription,
    payments: {
      store: createBillingPaymentStore(path.join(options.userDataDirectory, 'billing-payments')),
      readStatus: async (tradeNo) => {
        const read = createPaymentOrderProgressReader({
          client: options.accountClient,
          assertReady: options.assertReady,
          getSiteId: () => options.accountClient.getActiveSiteId?.() === 'solov-api' ? 'solov-api' : 'solov',
        }, tradeNo)
        if (!read) throw new RealmAccountError('SIGNED_OUT')
        return read()
      },
      onStoreError: (error) => options.runtimeLog.exception('main', 'billing-payments.store-failed', error),
    },
  })

  const windowService: UiWindowService = {
    async getState() {
      const target = options.mainWindow()
      if (disposed || !isWindowTarget(target)) return unavailableWindowResult('主窗口当前不可用')
      return { ok: true, data: currentWindowState() }
    },
    async minimize() {
      const target = options.mainWindow()
      if (disposed || !isWindowTarget(target)) return unavailableWindowResult('主窗口当前不可用')
      ;(target as UiWindowTarget).minimize()
      return { ok: true, data: { minimized: true } }
    },
    async retrySignIn() {
      if (disposed) return unavailableWindowResult('暂时无法重新连接，请稍后再试')
      try {
        return { ok: true, data: { signedIn: await options.retrySignIn() } }
      } catch (error) {
        options.runtimeLog.exception('window', 'ui-bridge.retry-sign-in.failed', error)
        return unavailableWindowResult('暂时无法重新连接，请稍后再试')
      }
    },
    async restartApp() {
      if (disposed) return unavailableWindowResult('星芒暂时无法重新打开，请完全退出后再打开')
      try {
        return { ok: true, data: { restarting: await options.relaunchApp() } }
      } catch (error) {
        options.runtimeLog.exception('window', 'ui-bridge.restart-failed', error)
        return unavailableWindowResult('星芒暂时无法重新打开，请完全退出后再打开')
      }
    },
    async toggleMaximize() {
      const target = options.mainWindow()
      if (disposed || !isWindowTarget(target)) return unavailableWindowResult('主窗口当前不可用')
      const win = target as UiWindowTarget
      if (win.isMaximized()) win.unmaximize()
      else win.maximize()
      return { ok: true, data: { maximized: win.isMaximized() } }
    },
    async close() {
      const target = options.mainWindow()
      if (disposed || !isWindowTarget(target)) return unavailableWindowResult('主窗口当前不可用')
      ;(target as UiWindowTarget).close()
      return { ok: true, data: { closed: true } }
    },
    async setThemeChoice({ choice }) {
      if (disposed || !options.saveThemeChoice) return unavailableWindowResult('外观设置暂时无法保存')
      try {
        await options.saveThemeChoice(choice)
      } catch (error) {
        options.runtimeLog.exception('window', 'ui-bridge.theme.save-failed', error)
        return unavailableWindowResult('外观设置未能保存，请重试')
      }
      // 从深色换成「跟随系统」、系统也正好是深色时，实际颜色没变，系统不会通知，这里自己报一次。
      emitWindowState()
      return { ok: true, data: { saved: true } }
    },
    async openLink({ target }) {
      if (disposed || !options.openLink) return unavailableWindowResult('网页暂时无法打开')
      try {
        await options.openLink(target)
      } catch (error) {
        options.runtimeLog.exception('window', 'ui-bridge.link.open-failed', error, { target })
        return unavailableWindowResult('网页未能打开，请检查默认浏览器')
      }
      return { ok: true, data: { opened: true } }
    },
    async reportReady(activity) {
      const target = options.mainWindow()
      if (disposed || !isWindowTarget(target)) return unavailableWindowResult('主窗口当前不可用')
      options.onRendererActivity(activity)
      return { ok: true, data: { recorded: true } }
    },
    subscribe(listener) {
      if (disposed) return noOpUnsubscribe
      windowListeners.add(listener)
      return () => {
        windowListeners.delete(listener)
      }
    },
  }

  const account = options.account ? createUiAccountHost({ ...options.account, activeWork: () => activeWork('account-change') }) : null
  const chat = options.chat ?? null
  function activeWork(reason?: 'account-change'): readonly UiDomainActiveWork[] {
    const replying = chat?.getActiveTurnCount() ?? 0
    return [...(replying > 0 ? [{ label: '对话', count: replying, mayCost: true }] : []), ...(domains?.activeWork(reason) ?? [])]
  }

  // Only the main window's public index belongs in the sidebar. Its store
  // shares the native chat read/write queue and never loads tool histories.
  const index = chat && options.domains ? createNativeChatIndexStore(options.userDataDirectory) : null
  const projects = index && options.domains
    ? createChatProjects(index, options.domains.readAccountLease, {
        dataDirectory: options.userDataDirectory, nativeChat: options.domains.nativeChat,
      })
    : null
  const status = index && chat && options.domains
    ? createChatStatus({
        index, service: chat.service, currentLease: options.domains.readAccountLease,
        onCatalog: snapshot => domains?.onHomeProviders(snapshot),
        reads: createChatReadStore(options.userDataDirectory), dataDirectory: options.userDataDirectory,
        platform: options.platform, system: options.domains.systemService,
      })
    : null

  const registerBridge = options.registerBridge ?? registerUiBridgeHandlers
  const unregisterBridge = registerBridge({
    mainWindow: options.mainWindow,
    isRendererReleased: options.isRendererReleased,
    urlPolicy: options.urlPolicy,
    runtimeLog: options.runtimeLog,
    accountWork: options.accountWork,
    accountSessionReady: options.accountSessionReady,
    getSessionRevision: () => options.accountClient.getSessionRevision?.() ?? 0,
    account: account?.service ?? createUnsupportedAccountService(),
    billing: billingAdapter.service,
    chat: chat ? {
      ...chat.service,
      listDrafts: () => chat.service.listDrafts(projects?.resolveDraftFolder),
      createConversation: input => 'projectId' in input
        ? projects?.createConversation(input) ?? unsupportedResult()
        : chat.service.createConversation(input),
      openProjectFolder: input => input.projectId !== undefined
        ? projects?.openProjectFolder(input) ?? unsupportedResult()
        : chat.service.openProjectFolder(input),
      getProjectFolderStatus: projects?.getProjectFolderStatus ?? (() => unsupportedResult()),
      forkConversationToCli: input => input.replacementId !== undefined
        ? projects?.forkProjectConversation({ conversationId: input.conversationId, replacementId: input.replacementId }) ?? unsupportedResult()
        : chat.service.forkConversationToCli(input),
      getToolColumnPreferences: projects?.getToolColumnPreferences ?? (() => unsupportedResult()),
      updateToolColumnPreferences: projects?.updateToolColumnPreferences ?? (() => unsupportedResult()),
      listProjects: projects?.listProjects ?? (() => unsupportedResult()),
      ...(status?.methods ?? {
        getConversationStatus: () => unsupportedResult(),
        markConversationRead: () => unsupportedResult(),
      }),
      updateProject: projects?.updateProject ?? (() => unsupportedResult()),
      reselectProjectFolder: projects?.reselectProjectFolder ?? (() => unsupportedResult()),
    } : createUnsupportedChatService(),
    windowService,
    recovery: options.recovery ?? createUnavailableRecoveryService(),
  })

  const domains = options.domains
    ? (options.createDomains ?? createUiDomainsHost)({
        ...options.domains,
        resolveConversationWorkspace: projects?.resolveConversationWorkspace,
        accountClient: options.accountClient,
        billing: billingAdapter,
        urlPolicy: options.urlPolicy,
        isRendererReleased: options.isRendererReleased,
      })
    : null

  // 账单宿主接入要求 1：启动恢复完成后同步一次前后台状态并开启余额刷新节拍。
  void options.accountSessionReady.then(() => {
    if (disposed) return
    // 没有保存过账号、或者恢复时登录已失效，账号服务不一定再报变化；补一次，界面才不会停在「正在恢复」。
    account?.onSessionChanged()
    // 对话服务刚建好时什么都拒绝，要告诉它现在是谁。恢复登录可能比这里先做完，不能只等下一次变化。
    if (!chatPaused) settleChat(true)
    billingAdapter.setForeground(computeForeground())
    billingAdapter.startBalanceRefresh()
  })

  // 换账号时先 quiesce，换完、没换成都要叫一次 accountSwitched 放开。登录过期不走那一段，
  // 只报账号变化，所以也看一眼当前是谁：站、人、登录代次有一样变了就叫。静默续期代次不变，不会打断回复。
  let chatPaused = false
  let chatPausing: object | null = null
  /** 准备退出时挡着新消息的那一下。这段时间里登录续上了也不放开，不然发出去的马上又被停掉。 */
  let releaseQuitHold: (() => void) | null = null
  let chatOwner = readChatOwner()
  let chatStopped: Promise<void> = Promise.resolve()
  /** 最近一次放开做完没有。没有人登录时只是停着，停完也算。 */
  let chatReleased: Promise<void> = Promise.resolve()
  let switchingAccount = false

  function readChatOwner(): string {
    const state = options.accountClient.getSessionState()
    return JSON.stringify([
      options.accountClient.getActiveSiteId?.() ?? null,
      state.authenticated ? state.account?.userId ?? null : null,
      options.accountClient.getSessionRevision?.() ?? 0,
    ])
  }

  function settleChat(always = false): void {
    if (!chat) return
    const owner = readChatOwner()
    if (!always && !chatPaused && owner === chatOwner) return
    chatPaused = false
    chatPausing = null
    chatOwner = owner
    projects?.settle()
    status?.settle()
    // 登录过期、退出以后没有人：只停着，不说换了人。同一个人回来能接着聊，换成别人时对话服务自己会清。
    if (options.accountClient.getSessionState().account == null || !options.accountClient.getSessionState().authenticated) {
      chatStopped = chat.quiesce().catch((error) => {
        options.runtimeLog.exception('ipc', 'ui-chat.quiesce.failed', error)
      })
      chatReleased = chatStopped
      return
    }
    chatReleased = chat.accountSwitched().catch((error) => {
      options.runtimeLog.exception('ipc', 'ui-chat.account-switched.failed', error)
    })
  }

  function pauseChat(): void {
    if (!chat) return
    projects?.pause()
    status?.pause()
    chatPaused = true
    chatStopped = chat.quiesce().catch((error) => {
      options.runtimeLog.exception('ipc', 'ui-chat.quiesce.failed', error)
    })
  }

  /**
   * 换账号时对话排在各领域后面停：手机遥控、自动任务收尾要叫自己开的对话停下，对话服务先停的话，它们就停不成了。
   * 等的时候换账号可能已经收场、对话也放开了，那就不能再停，不然一直停着。
   */
  function pauseChatAfterDomains(): void {
    if (!domains) return pauseChat()
    if (!chat) return
    projects?.pause()
    status?.pause()
    chatPaused = true
    // 等各领域停下的这段时间里新消息不收，不然刚发出去就被停掉，钱照扣。收场时 accountSwitched 会放开。
    chat.holdNewTurns()
    const pausing = {}
    chatPausing = pausing
    chatStopped = domains.quiesced().then(() => {
      if (!chatPaused || chatPausing !== pausing) return undefined
      return chat.quiesce()
    }).catch((error) => {
      options.runtimeLog.exception('ipc', 'ui-chat.quiesce.failed', error)
    })
  }

  function attachWindow(window: BrowserWindow | UiWindowTarget): void {
    if (disposed) return
    detachWindowListeners?.()
    const target = window as UiWindowTarget
    const onForeground = () => {
      if (!disposed) billingAdapter.setForeground(computeForeground())
    }
    const onBackground = () => {
      if (!disposed) billingAdapter.setForeground(false)
    }
    const onClosed = () => {
      if (!disposed) billingAdapter.setForeground(false)
      detachWindowListeners?.()
    }

    target.on('focus', onForeground)
    target.on('show', onForeground)
    target.on('restore', onForeground)
    target.on('blur', onBackground)
    target.on('hide', onBackground)
    target.on('minimize', onBackground)
    target.on('maximize', emitWindowState)
    target.on('unmaximize', emitWindowState)
    target.on('enter-full-screen', emitWindowState)
    target.on('leave-full-screen', emitWindowState)
    target.on('closed', onClosed)

    detachWindowListeners = () => {
      target.removeListener('focus', onForeground)
      target.removeListener('show', onForeground)
      target.removeListener('restore', onForeground)
      target.removeListener('blur', onBackground)
      target.removeListener('hide', onBackground)
      target.removeListener('minimize', onBackground)
      target.removeListener('maximize', emitWindowState)
      target.removeListener('unmaximize', emitWindowState)
      target.removeListener('enter-full-screen', emitWindowState)
      target.removeListener('leave-full-screen', emitWindowState)
      target.removeListener('closed', onClosed)
      detachWindowListeners = null
    }
  }

  return {
    billingService: billingAdapter.service,
    windowService,
    attachWindow,
    onThemeChanged(theme) {
      if (disposed || currentTheme === theme) return
      currentTheme = theme
      emitWindowState()
    },
    requestPage(page, source) {
      emitWindowEvent({ type: 'page-requested', page, ...(source && { source }) })
    },
    requestUiScale(shortcut) {
      emitWindowEvent({ type: 'scale-requested', shortcut })
    },
    notificationAccountMismatch() {
      emitWindowEvent({ type: 'notification-account-mismatch' })
    },
    onResumed() {
      domains?.onResumed()
    },
    onOnline() {
      if (disposed) return
      void options.retrySignIn().catch((error: unknown) => options.runtimeLog.exception('window', 'ui-bridge.retry-sign-in.failed', error))
      billingAdapter.onOnline()
      chat?.onOnline()
      domains?.onOnline()
    },
    onToolNotice() {
      domains?.onToolNotice()
    },
    onAccountUsageChanged(event) {
      if (!disposed) billingAdapter.onAccountUsageChanged(event)
    },
    onQuiesceBeforePaymentSuspend() {
      if (disposed) return
      switchingAccount = true
      billingAdapter.suspendPayment()
      domains?.beginQuiesce()
      pauseChatAfterDomains()
    },
    async domainsQuiesced() {
      await Promise.all([chatStopped, domains?.quiesced()])
      await status?.drain()
    },
    activeWork,
    async prepareToQuit(reason = 'quit') {
      // 在停对话之前取一份。等停稳了再看，就分不出客户点的停止和退出时的停止了。
      const remembered = !disposed && !releaseQuitHold ? status?.rememberForQuit().catch(error => {
        options.runtimeLog.exception('ipc', 'ui-chat.remember-for-quit.failed', error)
      }) : undefined
      if (!disposed) {
        releaseQuitHold ??= chat?.holdNewTurns('released') ?? null
        pauseChat()
      }
      await Promise.all([remembered, chatStopped, domains?.prepareToQuit({ reason, chatStopped: chat ? chatStopped : undefined })])
      await status?.drain()
    },
    resumeAfterAbortedQuit() {
      releaseQuitHold?.()
      releaseQuitHold = null
      if (disposed) return
      // 正赶上换账号的，对话由换完的那一下放开；这时放开，会在换到一半时收新消息。
      if (chatPaused && !switchingAccount) settleChat()
      domains?.resumeAfterAbortedQuit(() => chatReleased)
    },
    onAccountChanged() {
      if (disposed) return
      // 界面先知道是谁，后面余额、对话、各领域的消息才对得上。
      account?.onSessionChanged()
      billingAdapter.onSessionChanged()
      if (!chatPaused) settleChat()
      domains?.onAccountChanged()
    },
    onTransitionSettledBeforePaymentResume() {
      if (disposed) return
      account?.onSessionChanged()
      switchingAccount = false
      billingAdapter.resumePayment()
      settleChat()
      domains?.onTransitionSettled()
    },
    onPaymentTerminal(event) {
      if (!disposed) billingAdapter.onPaymentTerminal(event)
    },
    onRendererReleased() {
      if (disposed) return
      billingAdapter.setForeground(false)
      domains?.onRendererReleased()
    },
    switchTrialUi,
    dispose() {
      if (disposed) return
      disposed = true
      unregisterBridge()
      domains?.dispose()
      detachWindowListeners?.()
      windowListeners.clear()
      account?.dispose()
      projects?.close()
      status?.close()
      void chat?.dispose().catch(() => undefined)
      billingAdapter.dispose()
    },
  }
}
