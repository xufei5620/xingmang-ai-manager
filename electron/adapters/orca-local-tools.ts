import type { AntigravityService } from '../antigravity-service'
import type { ManagedCliKeyStore } from '../managed-cli-key-store'
import type { RelaySite } from '../relay-sites'
import type { LocalWorkbenchDesktopOptions } from '../workbench-desktop-inspection'
import { localDesktopInspection, type LocalOrcaInspection } from './orca-tool-inspection'
import { createOrcaToolInstaller, type OrcaToolInstallHost } from './orca-tool-install'
import { createLocalOrcaToolInventory, type LocalOrcaInventoryHost } from './orca-tool-inventory'

type LocalPaths = Pick<LocalWorkbenchDesktopOptions, 'platform' | 'architecture' | 'userHome' | 'managerDataDirectory' | 'env'>
type LocalService = Pick<LocalOrcaInspection, 'getConfig' | 'inspectOfficialLogin'> &
  Pick<OrcaToolInstallHost['service'], 'workbenchInstall'> & {
    antigravity?: Pick<AntigravityService, 'inspectForWorkbench' | 'installForWorkbench'>
  }

export interface OrcaLocalToolsOptions extends Pick<OrcaToolInstallHost, 'currentLease' | 'remoteFeatures' | 'installAccountCheck'> {
  service: LocalService
  desktop: LocalPaths
  activeRelaySite(): Pick<RelaySite, 'id'> & Pick<LocalWorkbenchDesktopOptions, 'providerBaseUrls'>
  managedCliKeys(): Pick<ManagedCliKeyStore, 'getSiteId' | 'read'> | undefined
  inspectHarness: LocalOrcaInspection['inspectHarness']
}

/** 主进程内组装。登录、刷新与安装复查只借用已有的账号缓存，不调用登录时的密钥签发或配置修复。 */
export function createOrcaLocalTools<Id extends string>(host: LocalOrcaInventoryHost<Id>, options: OrcaLocalToolsOptions) {
  const { service } = options
  function account() {
    const lease = options.currentLease()
    if (!lease) return null
    const site = options.activeRelaySite()
    const expected = lease.siteId === 'xm' ? 'solov' : 'solov-api'
    if (site.id !== expected) return null
    const store = options.managedCliKeys()
    if (store && store.getSiteId() !== expected) return null
    return { lease, site, store }
  }

  const currentLease = () => account()?.lease ?? null
  const inventory = createLocalOrcaToolInventory(host, {
    currentLease,
    async readCachedKeys() {
      const current = account()
      return current?.store ? current.store.read(current.lease.userId) : []
    },
    getConfig: (preview, keys) => service.getConfig(preview, keys),
    inspectOfficialLogin: id => service.inspectOfficialLogin?.(id) ?? null,
    async inspectLocalCli(id) {
      if (!service.workbenchInstall) throw new Error('本机命令行检测暂不可用。')
      return service.workbenchInstall.installed(id)
    },
    async inspectDesktops(evidence) {
      const current = account()
      if (!current) throw new Error('登录状态已变化，请重新检测工具。')
      return localDesktopInspection({ ...options.desktop, providerBaseUrls: current.site.providerBaseUrls })(evidence)
    },
    async inspectAntigravity(options) {
      if (!service.antigravity) throw new Error('Antigravity 检测暂不可用。')
      return service.antigravity.inspectForWorkbench(options)
    },
    inspectHarness: () => options.inspectHarness(),
  })

  const install = createOrcaToolInstaller({
    currentLease,
    inspect: inventory.inspectForInstall,
    inspectTerminalForInstall: inventory.inspectTerminalForInstall,
    service,
    remoteFeatures: options.remoteFeatures,
    installAccountCheck: options.installAccountCheck,
  })
  return { inspect: inventory.inspect, refresh: inventory.refresh, install }
}
