import path from 'node:path'
import { resolveWorkbenchCliCredential, type ManagedCliKeyStoreLike } from '../account-cli-provisioner'
import { accountSourcePreferredModel } from '../account-source-switch'
import type { AccountWorkGate } from '../account-work-gate'
import type { ActiveProviderId } from '../catalog'
import type { NativeConfigSummary } from '../config-files'
import { relaySiteExactEndpointIdForBaseUrl, type RelayEndpointRoutingSnapshot } from '../relay-sites'
import type { SystemService } from '../system-service'
import { ToolConfigOwnershipStore } from '../tool-config-ownership'
import { createWorkbenchCliAccess, workbenchCliBackups, type WorkbenchCliAccessOptions } from '../workbench-cli-access'
import { createWorkbenchRestoreStore } from '../workbench-restore-store'

type PreviousConfig = Pick<NativeConfigSummary, 'matchesRelay' | 'actualBaseUrl' | 'model'>

export interface OrcaCliAccessHost extends Pick<WorkbenchCliAccessOptions,
  'currentLease' | 'providerRoots' | 'env' | 'showMessageBox'> {
  managerDataDirectory: string
  automaticProvisioning: Parameters<typeof resolveWorkbenchCliCredential>[0]
  managedCliKeys: ManagedCliKeyStoreLike
  accountWork: Pick<AccountWorkGate, 'run'>
  toolRouting: Pick<RelayEndpointRoutingSnapshot, 'selection'>
  service: Pick<SystemService, 'serializeToolConfigWrite' | 'fetchAvailableModels' | 'relayModelBeforeOfficial'> & {
    getConfig(preview: false): { providers: Partial<Record<ActiveProviderId, PreviousConfig>> }
  }
}

function stale(): never {
  throw new Error('账号或线路已变化，请重新确认。')
}

function existingRoute(siteId: 'solov' | 'solov-api', provider: ActiveProviderId, current?: PreviousConfig) {
  return current?.matchesRelay
    ? relaySiteExactEndpointIdForBaseUrl(siteId, provider, current.actualBaseUrl)
    : 'other'
}

/** Instantiate once for the host. The workbench never receives an account service,
 * a credential or the ability to supply its own config destination. */
export function createOrcaCliAccess(host: OrcaCliAccessHost) {
  const { accountWork, automaticProvisioning: account, managedCliKeys: keys, service } = host
  const directory = path.join(host.managerDataDirectory, 'workbench-cli')
  return createWorkbenchCliAccess({
    providerRoots: () => host.providerRoots(),
    env: () => host.env?.() ?? process.env,
    showMessageBox: options => host.showMessageBox(options),
    backups: workbenchCliBackups(path.join(directory, 'backups')),
    ownership: new ToolConfigOwnershipStore(path.join(host.managerDataDirectory, 'tool-config-ownership')),
    restorePoints: createWorkbenchRestoreStore(path.join(directory, 'undo')),
    currentLease() {
      return accountWork.run(() => {
        const lease = host.currentLease()
        if (!lease || !service.serializeToolConfigWrite) return null
        const site = lease.siteId === 'xm' ? 'solov' : 'solov-api'
        const session = account.getSessionState()
        return session.authenticated && session.account?.userId === lease.userId
          && account.getSessionRevision?.() === lease.sessionRevision
          && account.getActiveSiteId?.() === site && keys.getSiteId?.() === site ? lease : null
      })
    },
    serializeConfigWrite(operation) {
      if (!service.serializeToolConfigWrite) return stale()
      // Never hold the account gate while waiting behind unrelated writes or
      // while the customer is deciding on a path in the confirmation dialog.
      return service.serializeToolConfigWrite(() => accountWork.run(operation))
    },
    assertConnectReady(owner, provider, assertCurrent) {
      const siteId = owner.siteId === 'xm' ? 'solov' : 'solov-api'
      // An unsettled application default is not an instruction to migrate a CLI.
      if (host.toolRouting.selection(siteId) !== undefined) return
      const previous = existingRoute(siteId, provider, service.getConfig(false).providers[provider])
      if (previous === 'primary' || previous === 'direct') return
      if (siteId !== 'solov-api' || !assertCurrent) return stale()
      return waitForApiRoute(host.toolRouting, assertCurrent)
    },
    credential(owner, provider) {
      return accountWork.run(async () => {
        const siteId = owner.siteId === 'xm' ? 'solov' : 'solov-api'
        const current = service.getConfig(false).providers[provider]
        const previous = existingRoute(siteId, provider, current)
        const select = () => host.toolRouting.selection(siteId) ?? previous
        const endpointId = select()
        if (endpointId !== 'primary' && endpointId !== 'direct') return stale()
        const preferred = accountSourcePreferredModel(previous === 'other' ? undefined : current,
          () => service.relayModelBeforeOfficial?.(provider))
        const { apiKey, model } = await resolveWorkbenchCliCredential(account, service, provider, preferred, keys, {
          siteId, userId: owner.userId, revision: owner.sessionRevision,
        })
        function assertRoute() {
          if (select() !== endpointId) stale()
        }
        assertRoute()
        return { apiKey, model, endpointId, assertRoute }
      })
    },
  })
}

/** Wait outside both gates. No filesystem reads, credentials or routing changes while polling. */
async function waitForApiRoute(routing: OrcaCliAccessHost['toolRouting'], assertCurrent: () => void): Promise<void> {
  const deadline = performance.now() + 10_000
  while (true) {
    assertCurrent()
    if (routing.selection('solov-api') !== undefined) return
    const remaining = deadline - performance.now()
    if (remaining <= 0) throw new Error('线路还没检查完，请检查网络后再试')
    await new Promise<void>(resolve => setTimeout(resolve, Math.min(200, remaining)))
  }
}
