import type {
  AccountSiteId, AppConfigSummary, AppSettingsV2, InstallProgress, PlatformCapabilities, SystemSnapshot,
} from '../../../../electron/ipc-contract'
import type { LocalCli, PanelAntigravityStatus, PanelSystemSnapshot } from '../../local-cli'
import type { ActiveProviderId } from '../../../../electron/catalog'
import { installationQueueWaitingMessage } from '../../../../electron/installation-queue-copy'
import { installProgressLabel } from '../../../../src/renderer-v2/features/tools/install-stage-text'
import { cliNeedsNodeRuntime, planCliInstall } from '../../../../src/renderer-v2/features/tools/runtime-readiness'
import { selectedCliAction } from '../connect'
import { cliSource } from '../connect/policy'
import { desktopNotice, type Notice } from '../desktop/model'
import { percentOf } from '../desktop/operations'

export type CliId = ActiveProviderId | 'antigravity'

export interface CliRow {
  localCli?: LocalCli
  pending?: boolean
  installed?: boolean
  configured?: boolean
  version?: string | null
  canInstall?: boolean
  canConnect?: boolean
  needsNode?: boolean
  preserveConfig?: boolean
  configUnknown?: boolean
  codexDesktopStatus?: 'ready' | 'connect' | 'preserved' | 'blocked'
  detail?: string
  progress?: { label: string; percent?: number; cancellable?: boolean }
  cancelling?: boolean
  notice?: Notice
  error?: string
}

function inspectConfiguration(
  id: ActiveProviderId, site: AccountSiteId, system: SystemSnapshot, config?: AppConfigSummary, settings?: AppSettingsV2,
) {
  const current = config?.providers?.[id]
  if (!config || settings?.version !== 2 || !current?.configurationOwnership
    || typeof current.exists !== 'boolean' || typeof current.hasApiKey !== 'boolean'
    || typeof current.actualBaseUrl !== 'string' || typeof current.model !== 'string') return
  try {
    const source = cliSource(config, settings, site, id)
    if (source === 'uncertain') return
    const preserved = source === 'preserve' || current.configurationKeyReplaced === true
      || (source === 'account' && !current.model.trim() && !current.configurationAccountMatched)
    const inventory = { config, settings, system }
    return {
      preserved,
      cli: system.clis?.[id]?.installed ? selectedCliAction(inventory, site, id) : undefined,
      desktop: id === 'codex' && system.desktopApps?.codex?.installed ? selectedCliAction(inventory, site, 'codexDesktop') : undefined,
    }
  } catch {
    // 线路迁移还会检查其他工具的配置。任何一份残缺都不能抹掉本次安装扫描的结果。
    return undefined
  }
}

export function cliProbe(
  id: ActiveProviderId, platform: PlatformCapabilities, site: AccountSiteId,
  system: PanelSystemSnapshot, config?: AppConfigSummary, settings?: AppSettingsV2,
): CliRow {
  const profile = inspectConfiguration(id, site, system, config, settings)
  // 两个 Codex 共用配置，但任何一方都可能单独装好或检测失败。
  const shared: CliRow = profile ? { preserveConfig: profile.preserved } : { configUnknown: true, preserveConfig: true }
  const desktop = system.desktopApps?.codex
  if (id === 'codex' && system.cachedAt === undefined && desktop?.installed === true
    && !desktop.detectionFailed && !desktop.detectionError && !desktop.unrecognizedInstall) {
    const action = profile?.desktop
    shared.codexDesktopStatus = !action ? 'blocked' : typeof action === 'string' ? 'connect' : action.connected.length ? 'ready'
      : profile.preserved ? 'preserved' : 'blocked'
  }
  const status = system.clis?.[id]
  if (status?.localCli && system.cachedAt === undefined) shared.localCli = status.localCli
  if (system.cachedAt !== undefined || typeof status?.installed !== 'boolean' || status.retired
    || status.detectionFailed || status.detectionError || status.unrecognizedInstall) {
    return { ...shared, error: '无法确认命令行工具的安装状态，请重新检测。' }
  }
  const { installed, version } = status
  if (installed) {
    const action = profile?.cli
    return {
      ...shared, installed, canInstall: false, canConnect: typeof action === 'string',
      configured: action && typeof action !== 'string' && action.connected.length > 0,
      detail: !action ? '已安装，暂时无法确认配置，请重新检测。' : typeof action === 'string' ? undefined : action.warnings[0],
      version: version && /^v?\d+(?:\.\d+){0,3}(?:[-+][\w.-]+)?$/i.test(version) ? version : null,
    }
  }
  if (platform.cliInstall[id] !== 'managed') return { ...shared, installed, canInstall: false, detail: '本机需自行安装。' }
  const needsNode = cliNeedsNodeRuntime(platform, id)
  const { runtime } = system
  if (needsNode && [runtime?.node, runtime?.npm].some((tool) =>
    typeof tool?.installed !== 'boolean' || tool.detectionFailed || tool.detectionError)) {
    return { ...shared, installed, error: '无法确认 Node.js 运行环境，请重新检测。' }
  }
  const plan = planCliInstall({ runtime, needsNode, nodeInstall: platform.nodeRuntimeInstall })
  return {
    ...shared, installed, canInstall: !plan.blocked, needsNode: plan.prepare.includes('node'),
    detail: plan.blocked ? '请先准备 Node.js 运行环境。'
      : !profile ? '暂时无法确认配置，仅安装工具。'
      : profile.preserved ? '仅安装工具，保留原有账号或自定义设置。' : undefined,
  }
}

export function antigravityCliProbe(status: PanelAntigravityStatus): CliRow {
  if (status.supported !== true) return { canInstall: false, detail: '此设备暂不支持 Antigravity。' }
  if (typeof status.cliInstalled !== 'boolean') return { error: '未能确认 Antigravity 的命令行工具，请重新检测。' }
  const installed = status.cliInstalled
  const configured = installed && !status.official && status.configured === true
  const canConnect = installed && !status.official && !configured && status.localCli?.canConfigure === true
  return {
    ...(status.localCli ? { localCli: status.localCli, version: status.localCli.version } : {}),
    installed, configured, canInstall: !installed, canConnect, preserveConfig: status.official === true,
    detail: status.official ? '保留 Google 账号登录。'
      : installed && !configured && !canConnect ? '已安装，尚未确认当前账号的连接设置。' : undefined,
  }
}

export function cliProgress(event: InstallProgress): CliRow['progress'] {
  if (event.state === 'success' || event.state === 'error') return { label: '正在确认安装结果' }
  if (event.stage === 'raw-output') return
  const text = event.stage ? installProgressLabel(event) : event.message === installationQueueWaitingMessage ? event.message : ''
  return { label: desktopNotice(text, '正在安装').text, percent: percentOf(event.percent ?? null), cancellable: true }
}
