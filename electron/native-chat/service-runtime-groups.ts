import { createHash } from 'node:crypto'
import { isCliModelName, isNonInteractiveCliModel } from '../cli-model-defaults'
import { deepSeekCatalogId, resolveOfferedDeepSeekModel } from '../codex-model-catalog'
import { deepSeekCodexModels } from '../deepseek-platform'
import {
  activeSubscriptionGroupNames, isManagedCliGroupName, loadAccountGroupHints, normalizeGroupNames,
  resolveManagedCliGroup, type AccountGroupHints, type ManagedCliGroupAccountService,
} from '../managed-cli-groups'
import type { RelayBackendClient } from '../relay-backend'
import { redactSecretPatterns } from '../redaction-patterns'
import type { UiAccountLease } from '../ui-bridge/core/common'
import type { DeepSeekResume, ServiceProviderId } from './service-model'
import { assertRuntimeLease, DeepSeekGroupChoiceRequired, runtimeError, safeAccountError } from './service-runtime-errors'
import type { NativeChatTurnOrigin } from './service-turns'

export type ChooseDeepSeekGroup = (input: {
  readonly groups: readonly string[]
  readonly modelId: string
  readonly signal: AbortSignal
  readonly origin: NativeChatTurnOrigin
}) => Promise<string | null>

interface Offer {
  readonly id: string
  readonly group: string
}

export function deepSeekGroupFingerprint(group: string): string {
  return createHash('sha256').update(group).digest('hex')
}

export interface NativeChatAccountModels {
  listAccountModels(lease: UiAccountLease, providerId: ServiceProviderId, resume?: DeepSeekResume): Promise<readonly string[]>
  selectDeepSeekGroup?(input: {
    lease: UiAccountLease
    modelId: string
    origin: NativeChatTurnOrigin
    signal: AbortSignal
  }): Promise<Required<DeepSeekResume> | null>
  resolveGroup(input: {
    lease: UiAccountLease
    providerId: ServiceProviderId
    modelId: string | null
    deepSeekGroupHash?: string
    requireSingleDeepSeekGroup?: boolean
  }): Promise<string | null>
}

interface AccountModelDependencies {
  currentLease(): UiAccountLease | null
  accountService: ManagedCliGroupAccountService & Pick<RelayBackendClient, 'listGroupModels'>
  getAccountGroupHints?: () => Promise<AccountGroupHints | null>
  chooseDeepSeekGroup?: ChooseDeepSeekGroup
  /** Switched off from the status file: treated as if the account had no DeepSeek at all. */
  isDeepSeekOff?: () => Promise<boolean>
}

// Never call coordinator.prepareGroup here. Without a read-only endpoint it
// obtains a real key. Catalog reads (including failed probes) must not do so.
export function createNativeChatAccountModels(deps: AccountModelDependencies): NativeChatAccountModels {
  const { accountService, chooseDeepSeekGroup } = deps

  async function read(
    owner: UiAccountLease, providerId: ServiceProviderId, resume?: DeepSeekResume, requireSingleDeepSeekGroup = false,
  ): Promise<Map<string, readonly Offer[]>> {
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
    const result = new Map<string, readonly Offer[]>()
    try {
      check()
      if (providerId === 'dsh' && await deps.isDeepSeekOff?.()) return result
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
        for (const id of await readModels(group)) result.set(id, [{ id, group }])
        check()
        return result
      }

      // DSH has no managed CLI group. Bind a model only where the account
      // really offers it. Multiple possible charges must never be guessed.
      // Count each group once per model, even if it lists both Flash names.
      // Resolve the payer before choosing the spelling sent to that group.
      const offered = new Map<string, Offer[]>()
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
        if (chooseDeepSeekGroup && resume && deepSeekCatalogId(resume.modelId) === id) {
          // More groups may have appeared since the only offer was read.
          // That offer cannot stand in for a choice the customer never made.
          if ((requireSingleDeepSeekGroup || resume.requireSingleDeepSeekGroup) && matches.length > 1) {
            throw new DeepSeekGroupChoiceRequired()
          }
          // The preferred spelling only represents this model in the picker.
          // Each group retains its own spelling for the eventual request.
          const available = resume.deepSeekGroupHash
            ? matches.filter(item => deepSeekGroupFingerprint(item.group) === resume.deepSeekGroupHash) : matches
          const display = resolveOfferedDeepSeekModel(id, available.map(item => item.id))
          if (display) result.set(display, available)
          continue
        }
        // A subscription today does not identify the payer of an older conversation.
        if (requireSingleDeepSeekGroup && matches.length !== 1) continue
        const covered = matches.filter(({ group }) => subscribed.includes(group))
        const candidates = covered.length ? covered : matches
        if (candidates.length === 1) result.set(candidates[0].id, candidates)
      }
      return result
    } catch (error) {
      check()
      if (error instanceof DeepSeekGroupChoiceRequired) throw error
      throw safeAccountError(error)
    }
  }

  const selectDeepSeekGroup: NativeChatAccountModels['selectDeepSeekGroup'] = chooseDeepSeekGroup && (async input => {
    const { lease, modelId, origin, signal } = input
    const offered = await read(lease, 'dsh', { modelId })
    const display = resolveOfferedDeepSeekModel(modelId, [...offered.keys()])
    if (!display) throw runtimeError('MODEL_UNAVAILABLE')
    const choices = offered.get(display)
    if (!choices?.length) throw runtimeError('MODEL_UNAVAILABLE')
    if (signal.aborted) throw runtimeError('TURN_NOT_RUNNING')
    let selected: Offer | undefined = choices[0]
    if (choices.length > 1) {
      const groups = Object.freeze(choices.map(item => item.group).sort())
      if (groups.some(name => redactSecretPatterns(name) !== name)) return null
      let chosen: string | null
      try { chosen = await chooseDeepSeekGroup({ groups, modelId: display, origin, signal }) } catch { return null }
      assertRuntimeLease(deps.currentLease, lease)
      if (signal.aborted) throw runtimeError('TURN_NOT_RUNNING')
      selected = choices.find(item => item.group === chosen)
    }
    // Never authorize directly from the UI answer. The runtime re-reads the
    // account and verifies both the fingerprint and the actual wire ID.
    return selected ? {
      modelId: selected.id, deepSeekGroupHash: deepSeekGroupFingerprint(selected.group), requireSingleDeepSeekGroup: choices.length === 1,
    } : null
  })

  return {
    selectDeepSeekGroup,
    listAccountModels: async (lease, providerId, resume) => [...(await read(lease, providerId, resume)).keys()],
    async resolveGroup({ lease, providerId, modelId, deepSeekGroupHash, requireSingleDeepSeekGroup }) {
      if (!modelId) return null
      const resume = deepSeekGroupHash ? { modelId, deepSeekGroupHash } : undefined
      const candidates = (await read(lease, providerId, resume, requireSingleDeepSeekGroup)).get(modelId)
      return candidates?.length === 1 ? candidates[0].group : null
    },
  }
}
