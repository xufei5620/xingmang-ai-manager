import path from 'node:path'
import type { BrowserWindow } from 'electron'
import type { AccountWorkGate } from '../account-work-gate'
import { createBillingAdapter, type BillingAdapterOptions } from '../adapters/billing'
import { createBillingPaymentStore } from '../adapters/billing-payment-store'
import type { InvoicePortalWindowController } from '../invoice-portal-window'
import { resolveActiveUiMode, type PackageUi, type PackageUiMetadata } from '../package-ui'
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
  ChatDomainService,
  UiDomainError,
  UiPlatformId,
  UiResult,
  UiWindowActivity,
  UiWindowEvent,
  UiWindowService,
  UiWindowState,
} from '../ui-bridge/contract'
import { createUiDomainsHost } from './ui-domains/host'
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
  | 'closed'

export interface UiWindowTarget extends UiBridgeMainWindow {
  isVisible(): boolean
  isMinimized(): boolean
  isMaximized(): boolean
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
  readonly onRendererActivity: (activity: UiWindowActivity) => void
  readonly relaunchApp: () => Promise<boolean>
  readonly billingAdapterFactory?: (options: BillingAdapterOptions) => ReturnType<typeof createBillingAdapter>
  readonly registerBridge?: typeof registerUiBridgeHandlers
  /** 各领域公用的环境（ui-domains/types.ts）。不给就一个领域都不接。 */
  readonly domains?: Omit<UiDomainHostParts, 'accountClient' | 'billing'>
  readonly createDomains?: typeof createUiDomainsHost
}

export interface UiServicesHost {
  readonly billingService: BillingDomainService | null
  readonly windowService: UiWindowService | null
  attachWindow(window: BrowserWindow | UiWindowTarget): void
  onThemeChanged(theme: 'light' | 'dark'): void
  onOnline(): void
  onResumed(): void
  onAccountUsageChanged(event: { readonly scope: string }): void
  onQuiesceBeforePaymentSuspend(): void
  /** 换账号前等各领域停下，最多 10 秒。 */
  domainsQuiesced(): Promise<void>
  onAccountChanged(): void
  onTransitionSettledBeforePaymentResume(): void
  onPaymentTerminal(event: PaymentWindowTerminalEvent): void
  onRendererReleased(): void
  switchTrialUi(): Promise<boolean>
  /** 各领域还有什么在做，退出、重启之前告诉客户。 */
  activeWork(): readonly UiDomainActiveWork[]
  prepareToQuit(): Promise<void>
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
export function createUnsupportedChatService(): ChatDomainService {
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
    listConversations: () => unsupportedResult(),
    getConversation: () => unsupportedResult(),
    getFileChangeDiff: () => unsupportedResult(),
    openFileChangeInSystemApp: () => unsupportedResult(),
    revealFileChangeInFolder: () => unsupportedResult(),
    createConversation: () => unsupportedResult(),
    updateConversationOptions: () => unsupportedResult(),
    sendMessage: () => unsupportedResult(),
    stopTurn: () => unsupportedResult(),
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

  async function switchTrialUi(): Promise<boolean> {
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
      onOnline: noOpUnsubscribe,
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
    return {
      platform: mapPlatformId(options.platform),
      maximized: isWindowTarget(target) && typeof (target as UiWindowTarget).isMaximized === 'function'
        ? (target as UiWindowTarget).isMaximized()
        : false,
      theme: currentTheme,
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
    if (disposed) return
    const event: UiWindowEvent = { type: 'state-changed', state: currentWindowState() }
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
      options.onAccountBalance(balance)
    },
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

  const registerBridge = options.registerBridge ?? registerUiBridgeHandlers
  const unregisterBridge = registerBridge({
    mainWindow: options.mainWindow,
    isRendererReleased: options.isRendererReleased,
    urlPolicy: options.urlPolicy,
    runtimeLog: options.runtimeLog,
    accountWork: options.accountWork,
    accountSessionReady: options.accountSessionReady,
    getSessionRevision: () => options.accountClient.getSessionRevision?.() ?? 0,
    account: createUnsupportedAccountService(),
    billing: billingAdapter.service,
    chat: createUnsupportedChatService(),
    windowService,
  })

  const domains = options.domains
    ? (options.createDomains ?? createUiDomainsHost)({
        ...options.domains,
        accountClient: options.accountClient,
        billing: billingAdapter,
        urlPolicy: options.urlPolicy,
        isRendererReleased: options.isRendererReleased,
      })
    : null

  // 账单宿主接入要求 1：启动恢复完成后同步一次前后台状态并开启余额刷新节拍。
  void options.accountSessionReady.then(() => {
    if (disposed) return
    billingAdapter.setForeground(computeForeground())
    billingAdapter.startBalanceRefresh()
  })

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
    const onMaximizeState = () => {
      emitWindowState()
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
    target.on('maximize', onMaximizeState)
    target.on('unmaximize', onMaximizeState)
    target.on('closed', onClosed)

    detachWindowListeners = () => {
      target.removeListener('focus', onForeground)
      target.removeListener('show', onForeground)
      target.removeListener('restore', onForeground)
      target.removeListener('blur', onBackground)
      target.removeListener('hide', onBackground)
      target.removeListener('minimize', onBackground)
      target.removeListener('maximize', onMaximizeState)
      target.removeListener('unmaximize', onMaximizeState)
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
    onResumed() {
      domains?.onResumed()
    },
    onOnline() {
      if (disposed) return
      billingAdapter.onOnline()
      domains?.onOnline()
    },
    onAccountUsageChanged(event) {
      if (!disposed) billingAdapter.onAccountUsageChanged(event)
    },
    onQuiesceBeforePaymentSuspend() {
      if (disposed) return
      billingAdapter.suspendPayment()
      domains?.beginQuiesce()
    },
    domainsQuiesced: () => domains?.quiesced() ?? Promise.resolve(),
    activeWork: () => domains?.activeWork() ?? [],
    prepareToQuit: () => domains?.prepareToQuit() ?? Promise.resolve(),
    onAccountChanged() {
      if (disposed) return
      billingAdapter.onSessionChanged()
      domains?.onAccountChanged()
    },
    onTransitionSettledBeforePaymentResume() {
      if (disposed) return
      billingAdapter.resumePayment()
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
      billingAdapter.dispose()
    },
  }
}
