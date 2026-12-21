import { ipcEventChannels, ipcInvokeChannels, type XingmangApi } from '../../electron/ipc-contract'

// Keep this explicit. The desktop preload has far more authority than the embedded panel.
export const commands = [
  'getPlatformCapabilities', 'getAccountSession', 'getAccountStatus', 'getLegalDocument',
  'loginAccount', 'submitTwoFactorCode', 'logoutAccount', 'sendVerificationCode', 'registerAccount',
  'getAccountBalance', 'getAccountUsage', 'getAccountTopupInfo', 'quoteAccountTopupAmount',
  'createAccountTopupPayment', 'getAccountTopupOrders',
  'scanSystem', 'getConfig', 'getSettings', 'syncManagedCliKeys', 'configureManagedCliKeys',
  'getAccountKeys', 'getAccountUsableGroups', 'getAccountKeyOptions', 'listConfiguredModels',
  'listAccountKeyModels', 'configureExternalTool',
  'installNodeRuntime', 'installCli', 'cancelCliInstall',
  'getCodexDesktopStatus', 'checkCodexDesktopUpdate', 'installCodexDesktop',
  'cancelCodexDesktopInstall', 'launchCodexDesktop', 'scanExternalClients',
  'installExternalClient', 'cancelExternalClientInstall', 'launchExternalClient',
  'inspectAntigravity', 'installAntigravity', 'openAntigravityDesktop', 'switchAntigravitySource',
] as const satisfies readonly (keyof typeof ipcInvokeChannels)[]

export const signals = [
  'onAccountSessionChanged', 'onAccountPaymentWindowTerminal',
  'onNodeRuntimeInstallProgress', 'onInstallProgress',
  'onCodexDesktopInstallProgress', 'onCodexDesktopLaunchProgress',
  'onExternalClientInstallProgress', 'onExternalClientLaunchProgress', 'onExternalClientsChanged',
  'onAntigravityInstallProgress', 'onAntigravitySettingsFollowed',
] as const satisfies readonly (keyof typeof ipcEventChannels)[]

export type PanelApi = Pick<XingmangApi, Exclude<typeof commands[number], 'switchAntigravitySource'> | typeof signals[number]> & {
  // The panel only configures an empty, isolated profile, never a native account switch.
  switchAntigravitySource(target: 'account'): ReturnType<XingmangApi['switchAntigravitySource']>
}
export type Versions = Readonly<Partial<Record<'codex' | 'claude', string | null>>>
export interface PanelBridge {
  api: PanelApi
  readVersions(): Promise<Versions>
  setup?: import('./setup').SetupBridge
}

export const layoutChannel = 'xm-workbench:present'
// The workbench gets no account details, credentials or ability to set this state.
export const accessChannel = 'xm-workbench:access'
export type WorkbenchAccess = 'locked' | 'ready' | 'failed'
export const versionsChannel = 'xm-tools:package-versions'
export const allowedChannels = new Set<string>(commands.map((key) => ipcInvokeChannels[key]))
export { ipcInvokeChannels, ipcEventChannels }
