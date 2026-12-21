import type {
  AccountSessionState,
  DesktopAppStatus,
  ExternalClientStatus,
  PlatformCapabilities,
  XingmangApi,
} from '../../../electron/ipc-contract'
import type { PanelApi } from '../contract'
import { buildBalance, buildOrders, buildQuote, buildTopupInfo, buildUsage, displayUnits } from './fixture-wallet'

export type PreviewApi = Pick<XingmangApi, keyof PanelApi>

async function getPlatformCapabilities(): Promise<PlatformCapabilities> {
  return {
    platform: 'windows', architecture: 'x64', isMac: false, acceleration: false,
    nodeRuntimeInstall: 'managed', pythonRuntimeInstall: 'managed',
    cliInstall: { claude: 'managed', codex: 'managed', gemini: 'managed', grok: 'managed' },
    codexDesktop: { install: 'managed', launch: true, uninstall: true, windowsStore: true },
  }
}

async function getCodexDesktopStatus(): Promise<DesktopAppStatus> {
  return {
    installed: true, running: false, version: '26.1201.100.0', appVersion: '26.1201.100',
    installDirectory: null, path: null, detectionError: null,
    latestVersion: '26.1210.200', mirrorVersion: '26.1210.200', mirrorError: null,
    updateSource: 'windows-appx', updateState: 'available', updateCheck: 'checked',
    updateAvailable: true, mirrorUpdateAvailable: true, updateError: null,
  }
}

function missingClient(tool: 'workbuddy' | 'claudeDesktop'): ExternalClientStatus {
  return {
    tool, installed: false, running: false, version: null, path: null, installDirectory: null,
    installSupported: tool === 'claudeDesktop', launchSupported: false, detectionError: null,
    installHint: tool === 'workbuddy' ? '需自行安装 WorkBuddy。' : null,
    configured: false, model: null, configurationSource: 'missing', configurationError: null, pristine: true,
  }
}

// These functions deliberately take no arguments. Never inspect, log, or persist form input.
async function rejectAuth(): Promise<never> {
  throw new Error('离线演示不支持登录、注册或验证账号。')
}

async function rejectConfiguration(): Promise<never> {
  throw new Error('离线演示无法读取或更改本机配置和账号密钥。')
}

async function rejectDesktopAction(): Promise<never> {
  throw new Error('离线演示无法安装、更新或打开本机应用。')
}

function staticSubscription(): () => void {
  return () => {}
}

export function createPreviewApi(): PreviewApi {
  const now = Math.floor(Date.now() / 1000) * 1000
  const listeners = new Set<(state: AccountSessionState) => void>()
  let signedIn = true

  function session(): AccountSessionState {
    if (!signedIn) return { authenticated: false, account: null }
    const { quota, usedQuota } = buildBalance()
    return {
      authenticated: true, siteId: 'solov', realmId: 'xm-account',
      account: { userId: 10001, username: '体验账号', group: 'default', role: 1, quota, usedQuota },
    }
  }

  function requireAccount() {
    if (!signedIn) throw new Error('已退出体验账号，请重新进入离线演示。')
  }

  return {
    getPlatformCapabilities,
    async getAccountSession() { return session() },
    async logoutAccount() {
      if (!signedIn) return
      signedIn = false
      for (const listener of listeners) listener(session())
    },
    onAccountSessionChanged(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    async getAccountStatus(siteId = 'solov') {
      return {
        ...displayUnits, systemName: '星芒 AI（离线演示）', version: 'preview', setupComplete: true,
        registerEnabled: siteId === 'solov', passwordRegisterEnabled: siteId === 'solov',
        emailVerificationEnabled: siteId === 'solov', turnstileCheckEnabled: false,
      }
    },
    async getLegalDocument(kind) {
      const title = kind === 'user-agreement' ? '用户协议' : '隐私政策'
      const markdown = '## ' + title + '（离线演示）\n\n此处仅展示阅读界面的样式。正式条款请在正式版中查看。'
      return { kind, markdown, fetchedAt: new Date(now).toISOString() }
    },
    loginAccount: rejectAuth,
    registerAccount: rejectAuth,
    submitTwoFactorCode: rejectAuth,
    sendVerificationCode: rejectAuth,

    async getAccountBalance() {
      requireAccount()
      return buildBalance()
    },
    async getAccountUsage(query) {
      requireAccount()
      return buildUsage(now, query)
    },
    async getAccountTopupInfo() {
      requireAccount()
      return buildTopupInfo()
    },
    async quoteAccountTopupAmount({ amount }) {
      requireAccount()
      return buildQuote(amount)
    },
    async getAccountTopupOrders(query) {
      requireAccount()
      return buildOrders(now, query)
    },
    async createAccountTopupPayment() { throw new Error('离线演示无法下单，也不会扣款。') },
    onAccountPaymentWindowTerminal: staticSubscription,

    scanSystem: rejectConfiguration,
    getConfig: rejectConfiguration,
    getSettings: rejectConfiguration,
    syncManagedCliKeys: rejectConfiguration,
    configureManagedCliKeys: rejectConfiguration,
    getAccountKeys: rejectConfiguration,
    getAccountUsableGroups: rejectConfiguration,
    getAccountKeyOptions: rejectConfiguration,
    listConfiguredModels: rejectConfiguration,
    listAccountKeyModels: rejectConfiguration,
    configureExternalTool: rejectConfiguration,

    installNodeRuntime: rejectDesktopAction,
    onNodeRuntimeInstallProgress: staticSubscription,
    installCli: rejectDesktopAction,
    cancelCliInstall: rejectDesktopAction,
    onInstallProgress: staticSubscription,
    getCodexDesktopStatus,
    checkCodexDesktopUpdate: getCodexDesktopStatus,
    installCodexDesktop: rejectDesktopAction,
    cancelCodexDesktopInstall: rejectDesktopAction,
    launchCodexDesktop: rejectDesktopAction,
    onCodexDesktopInstallProgress: staticSubscription,
    onCodexDesktopLaunchProgress: staticSubscription,
    async scanExternalClients(_force, options) {
      if (options?.cachedOnly) return []
      const buddy = missingClient('workbuddy')
      return options?.only === 'workbuddy' ? [buddy] : [buddy, missingClient('claudeDesktop')]
    },
    installExternalClient: rejectDesktopAction,
    cancelExternalClientInstall: rejectDesktopAction,
    launchExternalClient: rejectDesktopAction,
    onExternalClientInstallProgress: staticSubscription,
    onExternalClientLaunchProgress: staticSubscription,
    onExternalClientsChanged: staticSubscription,
    async inspectAntigravity() {
      return { supported: true, cliInstalled: false, desktopInstalled: true, configured: signedIn }
    },
    installAntigravity: rejectDesktopAction,
    switchAntigravitySource: rejectConfiguration,
    openAntigravityDesktop: rejectDesktopAction,
    onAntigravityInstallProgress: staticSubscription,
    onAntigravitySettingsFollowed: staticSubscription,
  }
}
