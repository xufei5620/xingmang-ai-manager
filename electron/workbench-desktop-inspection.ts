import path from 'node:path'
import { createClaudeDesktopConfigService } from './claude-desktop-config'
import { inspectClaudeDesktopStoreVirtualization } from './claude-desktop-manifest'
import { resolveClaudeDesktopPaths } from './claude-desktop-paths'
import { assertClaudeDesktopUnmanaged } from './claude-desktop-policy'
import { inspectCodexDesktopPackage } from './codex-desktop-service'
import type { CodexDesktopCatalogProbe } from './codex-model-catalog'
import { codexDesktopCatalogProbeFromMacosApp, codexDesktopCatalogProbeFromPackage } from './config-save-service'
import type { ActiveExternalToolId, ExternalClientConnectionStatus, ExternalClientRuntimeStatus } from './external-client-contract'
import { ExternalClientOwnershipStore } from './external-client-ownership'
import { workBuddyConfiguredByEnvironment } from './external-client-route-service'
import { createExternalClientRuntime } from './external-client-runtime'
import { combineWorkBuddyInspections, inspectExternalToolConnection, type WorkBuddyEdition } from './external-tool-config'
import { inspectMacosCodexApp } from './macos-codex-app'
import { platformCapabilitiesFor } from './platform-capabilities'
import type { RelaySite } from './relay-sites'
import {
  workbenchCliConfiguration,
  type WorkbenchCliConfiguration,
  type WorkbenchOfficialCredentials,
  type WorkbenchToolConfiguration,
  type WorkbenchToolInstallation,
  type WorkbenchToolState,
} from './workbench-tool-state'

type ExternalInstallation = Pick<ExternalClientRuntimeStatus, 'tool' | 'installed' | 'path' | 'detectionError' | 'workBuddyEditions'>

export interface WorkbenchDesktopInspectionDependencies {
  readonly platform: NodeJS.Platform
  readonly architecture: NodeJS.Architecture
  inspectExternalInstallation(tool: ActiveExternalToolId): Promise<ExternalInstallation>
  inspectClaudeConnection(installationPath: string): Promise<ExternalClientConnectionStatus>
  inspectWorkBuddyConnection(edition: WorkBuddyEdition): ExternalClientConnectionStatus | null
  inspectCodexInstallation(): Promise<CodexDesktopCatalogProbe>
  /** 从当前租约下已有的配置摘要取 providers.codex，不走会修复钩子的 config:get。 */
  readCodexConfiguration(): WorkbenchCliConfiguration | Promise<WorkbenchCliConfiguration>
  inspectCodexOfficialCredentials(): boolean | null
}

export type WorkbenchDesktopInspection = Readonly<Record<ActiveExternalToolId | 'codexDesktop', WorkbenchToolState>>

export interface LocalWorkbenchDesktopOptions extends Pick<WorkbenchDesktopInspectionDependencies,
  'platform' | 'architecture' | 'readCodexConfiguration' | 'inspectCodexOfficialCredentials'> {
  readonly userHome: string
  readonly managerDataDirectory: string
  readonly env: NodeJS.ProcessEnv
  /** 与 SystemServiceOptions.getExternalClientAccountId 相同的站点及账号归属标识。 */
  readonly owner: string | null
  readonly providerBaseUrls: Pick<RelaySite['providerBaseUrls'], 'claude' | 'codex'>
}

/** 由主进程按本次账号租约创建。只给检测入口，不接更新清单、线路跟随或组件补齐。 */
export function createLocalWorkbenchDesktopProbes(options: LocalWorkbenchDesktopOptions): WorkbenchDesktopInspectionDependencies {
  const { platform, architecture, userHome, managerDataDirectory, env, owner, providerBaseUrls } = options
  const runtime = createExternalClientRuntime({
    platform, architecture, userHome, env,
    resolveWingetExecutable: async () => ({ executable: null, reason: null }),
  })
  const ownership = new ExternalClientOwnershipStore(path.join(managerDataDirectory, 'external-client-ownership'))
  return {
    platform, architecture,
    inspectExternalInstallation: (tool) => runtime.scanOne(tool, { requireKnownInstallation: true }),
    async inspectClaudeConnection(installationPath) {
      const storeVirtualization = env.CLAUDE_USER_DATA_DIR ? undefined
        : await inspectClaudeDesktopStoreVirtualization({ platform, installationPath })
      const roots = resolveClaudeDesktopPaths({ platform, userHome, env, installationPath, storeVirtualization })
      const config = createClaudeDesktopConfigService({
        ...roots, dataDirectory: managerDataDirectory, assertUnmanaged: () => assertClaudeDesktopUnmanaged({ platform, userHome }),
      })
      return config.inspectConnection(providerBaseUrls.claude, ownership.matches.bind(ownership, 'claudeDesktop', owner, providerBaseUrls.claude))
    },
    inspectWorkBuddyConnection(edition) {
      if ((platform !== 'win32' && platform !== 'darwin') || workBuddyConfiguredByEnvironment(env)) return null
      return inspectExternalToolConnection('workbuddy', platform, { userHome, workBuddyEditions: [edition] },
        providerBaseUrls.codex, ownership.matches.bind(ownership, 'workbuddy', owner, providerBaseUrls.codex))
    },
    async inspectCodexInstallation() {
      if (platform === 'win32') return codexDesktopCatalogProbeFromPackage(await inspectCodexDesktopPackage())
      if (platform === 'darwin') return codexDesktopCatalogProbeFromMacosApp(await inspectMacosCodexApp({ homeDirectory: userHome, architecture }))
      return { installed: null, version: null }
    },
    readCodexConfiguration: options.readCodexConfiguration,
    inspectCodexOfficialCredentials: options.inspectCodexOfficialCredentials,
  }
}

function state(installation: WorkbenchToolInstallation, configuration: WorkbenchToolConfiguration = 'unknown',
  officialCredentials: WorkbenchOfficialCredentials = 'unknown'): WorkbenchToolState {
  return { installation, configuration, officialCredentials }
}

function externalConfiguration(tool: ActiveExternalToolId, status: ExternalClientConnectionStatus): WorkbenchToolConfiguration {
  if (status.configurationError || status.configurationSource === 'unknown') return 'unknown'
  if (tool === 'claudeDesktop' && status.officialAccount) return 'official'
  if (status.configurationSource === 'xingmang') return status.configured && status.configurationReady !== false ? 'xingmang' : 'unknown'
  return status.configurationSource === 'other' ? 'custom' : 'missing'
}

async function inspectExternal(tool: ActiveExternalToolId, deps: WorkbenchDesktopInspectionDependencies): Promise<WorkbenchToolState> {
  let app: ExternalInstallation
  try { app = await deps.inspectExternalInstallation(tool) } catch { return state('failed') }
  if (app.tool !== tool || app.detectionError !== null) return state('failed')
  if (!app.installed) return state('not-detected')
  try {
    if (tool === 'claudeDesktop') {
      if (!app.path) return state('installed')
      return state('installed', externalConfiguration(tool, await deps.inspectClaudeConnection(app.path)))
    }
    // 每一版都有自己的 models.json。不能用国内版的归属替海外版背书，也不能从残留文件推断安装。
    if (!app.workBuddyEditions?.length) return state('installed')
    const results: ExternalClientConnectionStatus[] = []
    for (const edition of app.workBuddyEditions) {
      const result = deps.inspectWorkBuddyConnection(edition)
      if (!result || result.configured !== (result.configurationSource === 'xingmang')
        || externalConfiguration(tool, result) === 'unknown') return state('installed')
      results.push(result)
    }
    return state('installed', externalConfiguration(tool, combineWorkBuddyInspections(results)))
  } catch { return state('installed') }
}

async function inspectCodex(deps: WorkbenchDesktopInspectionDependencies): Promise<WorkbenchToolState> {
  let app: CodexDesktopCatalogProbe
  try { app = await deps.inspectCodexInstallation() } catch { return state('failed') }
  if (app.installed !== true) return state(app.installed === false ? 'not-detected' : 'failed')
  let configuration: WorkbenchToolConfiguration = 'unknown'
  let credentials: WorkbenchOfficialCredentials = 'unknown'
  try {
    const config = await deps.readCodexConfiguration()
    // auth.json 已知损坏时，凭据检查返回的 false 也无法证明没有凭据。
    if (config.codexAuthBroken) return state('installed')
    configuration = workbenchCliConfiguration('codex', config)
  } catch { /* 配置不可读，凭据仍可独立核对。 */ }
  try {
    const present = deps.inspectCodexOfficialCredentials()
    credentials = present === true ? 'present' : present === false ? 'absent' : 'unknown'
  } catch { /* 凭据不可读不影响已确认的安装和配置。 */ }
  return state('installed', configuration, credentials)
}

export async function inspectWorkbenchDesktops(deps: WorkbenchDesktopInspectionDependencies): Promise<WorkbenchDesktopInspection> {
  const { platform, architecture } = platformCapabilitiesFor(deps.platform, deps.architecture)
  if (platform === 'linux' || (architecture !== 'x64' && architecture !== 'arm64')) {
    return { claudeDesktop: state('unsupported'), codexDesktop: state('unsupported'), workbuddy: state('unsupported') }
  }
  const [claudeDesktop, codexDesktop, workbuddy] = await Promise.all([
    inspectExternal('claudeDesktop', deps), inspectCodex(deps), inspectExternal('workbuddy', deps),
  ])
  return { claudeDesktop, codexDesktop, workbuddy }
}
