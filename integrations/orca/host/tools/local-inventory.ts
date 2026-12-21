import os from 'node:os'
import path from 'node:path'
import { readAntigravityConfigBlocks } from '../../../../electron/antigravity-config-file'
import { activeProviderIds, type ActiveProviderId } from '../../../../electron/catalog'
import type { AntigravityStatus, SystemSnapshot } from '../../../../electron/ipc-contract'
import { assertNoReparseComponents } from '../../../../electron/safe-local-data'
import type { LocalCli, LocalLogin, PanelAntigravityStatus, PanelCliStatus, PanelSystemSnapshot } from '../../local-cli'
import { inspectLocalLogin } from './local-login'
import { detectLocalPrograms } from './local-programs'

type Tool = ActiveProviderId | 'antigravity'
type Programs = Awaited<ReturnType<typeof detectLocalPrograms>>
interface LocalOptions {
  home: string
  workbenchHome: string
  programs?: typeof detectLocalPrograms
  login?: (home: string, tool: Tool) => Promise<LocalLogin>
  emptyGateway?: (workbenchHome: string) => Promise<boolean>
}

export interface LocalInventory {
  system(snapshot: SystemSnapshot): Promise<PanelSystemSnapshot>
  antigravity(status: AntigravityStatus): Promise<PanelAntigravityStatus>
}

interface DevelopmentPaths {
  home: string
  processHome: string
  dataDir: string
  workbenchHome: string
}

// The real launcher puts an isolated profile below this OS user's local app data.
// Never infer a readable profile from renderer input or inherit an arbitrary HOME.
export function matchDevelopmentHome({ home, processHome, dataDir, workbenchHome }: DevelopmentPaths): boolean {
  if (![home, processHome, dataDir, workbenchHome].every((dir) => path.isAbsolute(dir))) return false
  const base = path.join(home, 'AppData', 'Local', 'Xingmang-Orca-Dev', 'profile', 'xingmang-services')
  const site = path.basename(dataDir)
  return (site === 'xm' || site === 'api') && path.relative(path.join(base, site), dataDir) === ''
    && path.relative(path.join(dataDir, 'tool-home'), workbenchHome) === '' && path.relative(workbenchHome, processHome) === ''
}

export function developmentInventory(dataDir: string, workbenchHome: string): LocalInventory | undefined {
  if (process.platform !== 'win32') return
  try {
    const home = os.userInfo().homedir
    if (!/^[a-z]:[\\/]/i.test(home) || !matchDevelopmentHome({ home, dataDir, workbenchHome, processHome: os.homedir() })) return
    assertNoReparseComponents(workbenchHome, '工作台工具目录')
    return createLocalInventory({ home, workbenchHome })
  } catch {
    // An unverified launch falls back to the ordinary isolated inventory.
    return
  }
}

async function gatewayIsEmpty(workbenchHome: string) {
  return !Object.keys(await readAntigravityConfigBlocks({ homeDirectory: workbenchHome })).length
}

export function createLocalInventory({
  home, workbenchHome, programs = detectLocalPrograms, login = inspectLocalLogin, emptyGateway = gatewayIsEmpty,
}: LocalOptions): LocalInventory {
  // Share overlapping reads, never cache a previous decision across a fresh preflight.
  let pending: Promise<Programs> | undefined
  function discover() {
    pending ??= programs(home).catch((): Programs => ({})).finally(() => { pending = undefined })
    return pending
  }
  async function profile(tool: Tool, found: Programs, includeDesktop = false): Promise<LocalCli | undefined> {
    const item = found[tool]
    if (!item && !includeDesktop) return
    const mode = await login(home, tool).catch((): LocalLogin => 'unknown')
    return { found: !!item, login: mode, ...(item?.version ? { version: item.version } : {}) }
  }
  return {
    async system(snapshot) {
      if (snapshot.cachedAt !== undefined) return snapshot
      const found = await discover()
      const clis = { ...snapshot.clis }
      await Promise.all(activeProviderIds.map(async (id) => {
        const original = snapshot.clis[id]
        if (!original || original.retired) return
        const localCli = await profile(id, found, id === 'codex' && snapshot.desktopApps?.codex?.installed)
        if (!localCli) return
        const status: PanelCliStatus = { ...original, localCli }
        // Only the panel gets this merged inventory. Installation/cleanup services
        // retain their private PATH, cache, configuration roots and file ownership.
        if (localCli.found && original.installed === false && !original.detectionFailed
          && !original.detectionError && !original.unrecognizedInstall) {
          status.installed = true
          status.version = localCli.version ?? null
          status.installSource = 'path'
          status.uninstall = { available: false, reason: '本机已有安装', manualCommand: null }
        }
        clis[id] = status
      }))
      return { ...snapshot, clis }
    },
    async antigravity(status) {
      if (!status.supported) return status
      const localCli = await profile('antigravity', await discover())
      if (!localCli) return status
      localCli.canConfigure = !status.configured && !status.official && await emptyGateway(workbenchHome).catch(() => false)
      return { ...status, cliInstalled: true, localCli }
    },
  }
}
