import { isCliModelName, isNonInteractiveCliModel } from '../cli-model-defaults'
import { resolveOfferedDeepSeekModel } from '../codex-model-catalog'
import { deepSeekCodexModels } from '../deepseek-platform'
import {
  activeSubscriptionGroupNames, isManagedCliGroupName, loadAccountGroupHints, normalizeGroupNames,
  resolveManagedCliGroup, type AccountGroupHints, type ManagedCliGroupAccountService,
} from '../managed-cli-groups'
import type { RelayBackendClient } from '../relay-backend'
import type { UiAccountLease } from '../ui-bridge/core/common'
import type { ServiceProviderId } from './service-model'
import { assertRuntimeLease, runtimeError, safeAccountError } from './service-runtime-errors'

export interface NativeChatAccountModels {
  listAccountModels(lease: UiAccountLease, providerId: ServiceProviderId): Promise<readonly string[]>
  resolveGroup(input: {
    lease: UiAccountLease
    providerId: ServiceProviderId
    modelId: string | null
  }): Promise<string | null>
}

interface AccountModelDependencies {
  currentLease(): UiAccountLease | null
  accountService: ManagedCliGroupAccountService & Pick<RelayBackendClient, 'listGroupModels'>
  getAccountGroupHints?: () => Promise<AccountGroupHints | null>
}

// Never call coordinator.prepareGroup here. Without a read-only endpoint it
// obtains a real key. Catalog reads (including failed probes) must not do so.
export function createNativeChatAccountModels(deps: AccountModelDependencies): NativeChatAccountModels {
  const { accountService } = deps

  async function read(owner: UiAccountLease, providerId: ServiceProviderId): Promise<Map<string, string>> {
    const lease = { siteId: owner.siteId, userId: owner.userId, sessionRevision: owner.sessionRevision }
    const siteId = lease.siteId === 'xm' ? 'solov' : 'solov-api'
    const check = () => {
      assertRuntimeLease(deps.currentLease, lease)
      try {
        if (accountService.getActiveSiteId?.() === siteId) return
      } catch {
        // No readable active backend means the old binding is no longer valid.
      }
      throw runtimeError('ACCOUNT_SWITCHED')
    }
    const result = new Map<string, string>()
    try {
      check()
      const listModels = accountService.listGroupModels?.bind(accountService)
      if (!accountService.listUsableGroups || !listModels) return result
      if (siteId === 'solov-api' && !accountService.getSubscriptionSelf) return result
      const readModels = async (group: string) => {
        check()
        const models = await listModels(group)
        check()
        if (!Array.isArray(models) || models.some((id) => typeof id !== 'string')) throw runtimeError('PROVIDER_RESPONSE_FAILED')
        return models.filter((id) => isCliModelName(id) && !isNonInteractiveCliModel(id))
      }
      const [listed, subscribed, hints] = await Promise.all([
        accountService.listUsableGroups(),
        siteId === 'solov-api' && accountService.getSubscriptionSelf
          ? accountService.getSubscriptionSelf().then((value) => activeSubscriptionGroupNames(value)) : Array<string>(),
        loadAccountGroupHints({ getActiveSiteId: () => siteId, getAccountGroupHints: deps.getAccountGroupHints }),
      ])
      check()
      const groups = listed.filter((entry) => isManagedCliGroupName(entry.name))
      const names = normalizeGroupNames(groups)
      if (providerId !== 'dsh') {
        const { group, source } = resolveManagedCliGroup(providerId, groups, siteId, subscribed, hints)
        if (source === 'fallback' || !names.includes(group)) return result
        for (const id of await readModels(group)) result.set(id, group)
        check()
        return result
      }

      // DSH has no managed CLI group. Bind a model only where the account
      // really offers it. Multiple possible charges must never be guessed.
      // Count each group once per model, even if it lists both Flash names.
      // Resolve the payer before choosing the spelling sent to that group.
      const offered = new Map<string, { group: string; id: string }[]>()
      const pending = names.values()
      async function readGroups(): Promise<void> {
        for (const group of pending) {
          const models = await readModels(group)
          for (const model of deepSeekCodexModels) {
            const id = resolveOfferedDeepSeekModel(model, models)
            if (id) offered.set(model, [...(offered.get(model) ?? []), { group, id }])
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, names.length) }, readGroups))
      check()
      for (const id of deepSeekCodexModels) {
        const matches = offered.get(id) ?? []
        const covered = matches.filter(({ group }) => subscribed.includes(group))
        const candidates = covered.length ? covered : matches
        if (candidates.length === 1) result.set(candidates[0].id, candidates[0].group)
      }
      return result
    } catch (error) {
      check()
      throw safeAccountError(error)
    }
  }

  return {
    listAccountModels: async (lease, providerId) => [...(await read(lease, providerId)).keys()],
    resolveGroup: async ({ lease, providerId, modelId }) => modelId ? (await read(lease, providerId)).get(modelId) ?? null : null,
  }
}
