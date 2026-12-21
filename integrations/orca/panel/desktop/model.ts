import type {
  AccountSessionState,
  AntigravityStatus,
  DesktopAppStatus,
  ExternalClientStatus,
  PlatformCapabilities,
  XingmangApi,
} from '../../../../electron/ipc-contract'
import { isChineseSentence } from '../../../../electron/chinese-sentence'
import { codexDesktopKnownIssueNotice, resolveCodexDesktopKnownIssue } from '../../../../electron/codex-desktop-known-issues'
import { maskEmailAddresses, redactSecretPatterns } from '../../../../electron/redaction-patterns'
import { matchAccountErrorMessage } from '../../../../src/renderer-v2/features/auth/account-errors'
import { installAccountGateNotice, installAccountGateOf } from '../../../../src/renderer-v2/features/tools/install-gate'
import { stripIpcErrorPrefix } from '../../../../src/renderer-v2/ipc-error-prefix'
import { homeToolOrder } from '../../../../src/renderer-v2/registry/tools'

export type DesktopApi = Pick<XingmangApi,
  | 'getCodexDesktopStatus' | 'checkCodexDesktopUpdate' | 'installCodexDesktop'
  | 'cancelCodexDesktopInstall' | 'launchCodexDesktop'
  | 'onCodexDesktopInstallProgress' | 'onCodexDesktopLaunchProgress'
  | 'scanExternalClients' | 'installExternalClient' | 'cancelExternalClientInstall'
  | 'launchExternalClient' | 'onExternalClientInstallProgress' | 'onExternalClientLaunchProgress'
  | 'onExternalClientsChanged'
  | 'inspectAntigravity' | 'installAntigravity' | 'openAntigravityDesktop'
  | 'onAntigravityInstallProgress' | 'onAntigravitySettingsFollowed'
>

export type DesktopId = 'codexDesktop' | 'claudeDesktop' | 'antigravity' | 'workbuddy'

export interface DesktopPanelProps {
  api: DesktopApi
  session: AccountSessionState
  capabilities: PlatformCapabilities
  onConnected(id: DesktopId): Promise<void>
  onRecharge(): void
  versions: Readonly<Partial<Record<'codex' | 'claude', string | null>>>
}

export interface Notice {
  text: string
  error?: boolean
  recharge?: boolean
}

export interface UpdateOffer {
  target: string | null
}

export interface Device {
  installed: boolean
  configured?: boolean
  preserveConfig?: boolean
  version?: string | null
  running?: boolean
  canOpen?: boolean
  canConnect?: boolean
  canInstall?: boolean
  update?: UpdateOffer
  detail?: string
  warning?: string
}

export interface Probe {
  device?: Device
  pending?: boolean
  error?: string
  hidden?: boolean
}

export function visibleTools(platform: PlatformCapabilities): DesktopId[] {
  if (platform.platform === 'linux') return []
  return homeToolOrder.filter((id): id is DesktopId => {
    if (id === 'codexDesktop') return platform.codexDesktop.launch
    if (id === 'antigravity') return platform.architecture === 'x64' || platform.architecture === 'arm64'
    return id === 'claudeDesktop' || id === 'workbuddy'
  })
}

// business-common 还会加载旧的全局样式。这里只用不依赖界面样式的脱敏、文案和安装门槛模块。
export function desktopNotice(cause: unknown, fallback: string): Notice {
  const raw = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : ''
  const gate = installAccountGateOf(raw)
  if (gate) return { text: installAccountGateNotice(gate), recharge: gate === 'recharge', error: true }
  const message = stripIpcErrorPrefix(raw).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  const known = matchAccountErrorMessage(message)
  if (known) return { text: known, error: true }
  // 包含绝对路径、命令或网址的系统输出不直接上屏，用户名可能带空格。
  if (message.length > 500 || /[a-z]:[\\/]|\\\\|\/(?:Users|home)\/|https?:\/\/|powershell(?:\.exe)?\s/i.test(message)
      || !isChineseSentence(message)) return { text: fallback, error: true }
  return { text: maskEmailAddresses(redactSecretPatterns(message)), error: true }
}

export function codexProbe(status: DesktopAppStatus, platform: PlatformCapabilities): Probe {
  if (status.detectionFailed || status.detectionError) {
    return { error: desktopNotice(status.detectionError, '未能确认 Codex 的安装状态，请重新检测。').text }
  }
  const managed = platform.codexDesktop.install === 'managed'
  if (!status.installed && (status.running || status.runningUnknown)) return { error: '无法确认 Codex 是否已退出，请重新检测。' }
  if (!status.installed) return { device: { installed: false, canInstall: managed,
    detail: managed ? undefined : '本机需自行安装' } }
  // 与原版 codexDesktopUpdateKind 一致。官网清单可能领先于本机真正能下载到的版本。
  const available = managed && status.updateState === 'available' && status.mirrorUpdateAvailable === true
  const known = resolveCodexDesktopKnownIssue([status.version, status.appVersion])
  const failed = status.updateCheck === 'failed' || Boolean(status.mirrorError)
  const latest = platform.isMac ? status.latestVersion : status.mirrorVersion
  return { device: {
    installed: true,
    version: status.appVersion ?? status.version,
    running: status.runningUnknown ? undefined : status.running,
    canOpen: platform.codexDesktop.launch,
    canConnect: status.running === false && !status.runningUnknown,
    update: available && !failed && (latest || !platform.isMac) ? { target: latest || null } : undefined,
    warning: known ? codexDesktopKnownIssueNotice(known) : failed ? '暂时无法检查更新，可稍后重新检测。' : undefined,
  } }
}

export function clientProbe(id: 'claudeDesktop' | 'workbuddy', clients: ExternalClientStatus[], platform: PlatformCapabilities): Probe {
  const status = clients.find((client) => client.tool === id)
  if (!status || status.cachedAt !== undefined || status.detectionError) {
    return { error: desktopNotice(status?.detectionError, '未能确认安装状态，请重新检测。').text }
  }
  const claude = id === 'claudeDesktop'
  if (!status.installed) {
    const canInstall = claude && status.installSupported
    return { device: { installed: false, canInstall,
      detail: canInstall ? undefined : '自行安装后重新检测' } }
  }
  const ready = status.officialAccount || status.configured || status.configurationReady
  const detail = status.officialAccount ? '使用 Claude 账号'
    : status.ccSwitchProfile ? '使用 CC Switch 设置'
    : status.configured ? '已配置当前账号'
    : status.configurationSource === 'other' ? '使用已有设置' : undefined
  const warning = status.configurationError ? desktopNotice(status.configurationError, '暂时无法读取连接设置。').text
    : status.keyPending || status.routePending ? '退出应用后重新检测，以使用最新连接设置。' : undefined
  return { device: {
    installed: true, version: status.version, running: status.running,
    ...(claude && status.configured && !status.officialAccount && !warning && !status.ccSwitchProfile ? { configured: true } : {}),
    ...(status.officialAccount || status.ccSwitchProfile || status.configurationSource === 'other' ? { preserveConfig: true } : {}),
    canOpen: status.launchSupported,
    canConnect: claude && !ready && !status.running && !status.configurationError && !status.ccSwitchProfile
      && !status.routePending && !status.keyPending
      && status.configurationSource === 'missing' && status.pristine === true,
    update: claude && platform.isMac && status.installSupported && status.updateAvailable === true && status.latestVersion
      ? { target: status.latestVersion } : undefined,
    detail: warning ? undefined : detail,
    warning,
  } }
}

export function antigravityProbe(status: AntigravityStatus, session: AccountSessionState): Probe {
  if (!status.supported) return { hidden: true }
  if (!status.desktopInstalled) return { device: { installed: false, canInstall: true } }
  const signedIn = Boolean(session.authenticated && session.account)
  return { device: {
    installed: true,
    canOpen: Boolean(status.official || signedIn),
    ...(status.official ? { preserveConfig: true } : status.configured && signedIn ? { configured: true } : {}),
    detail: status.official ? '使用 Google 账号' : !signedIn ? '登录后可打开'
      : status.configured ? '已配置当前账号' : '打开时连接当前账号',
  } }
}
