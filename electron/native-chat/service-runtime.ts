import { lowBalanceDollars } from '../balance-alerts'
import type { ProviderId } from '../catalog'
import { chatKeyDisplayTail, ChatKeyQuotaExhaustedError, type ChatCredentialCoordinator } from '../chat-credential-coordinator'
import { bundledDeepSeekCodexModelCatalogSource, readBundledCodexModelCatalog, resolveOfferedDeepSeekModel } from '../codex-model-catalog'
import type { CodexhostHost } from '../codexhost-host'
import { deepSeekCodexModels } from '../deepseek-platform'
import { isManagedCliGroupName } from '../managed-cli-groups'
import { requireRelaySite, type RelayEndpointRoutingSnapshot } from '../relay-sites'
import { resolveCliCommand } from '../tool-installation'
import { nativeCliSingleLinkMessage } from '../trusted-native-cli'
import type { WindowsCliExecutionMode } from '../windows-elevation'
import type { NativeChatAttachmentResolver } from './attachments'
import { createClaudeNativeChatAdapter, type ClaudeSessionPreferences, type ClaudeToolKnowledge, type ClaudeToolMemory } from './claude'
import { createCodexNativeChatAdapter } from './codex'
import { createDeepSeekNativeChatAdapter, type DeepSeekModelDefinition } from './deepseek'
import type { UiAccountLease } from '../ui-bridge/core/common'
import type { NativeChatRuntime, NativeChatRuntimeFactory } from './service-model'
import { assertRuntimeLease, DeepSeekGroupChoiceRequired, runtimeError, safeAccountError } from './service-runtime-errors'
import { deepSeekGroupFingerprint, type NativeChatAccountModels } from './service-runtime-groups'
import { NativeChatAdapterError, type NativeChatProviderAdapter, type NativeChatQuotaContext, type NativeChatTiming } from './types'

export { createNativeChatAccountModels } from './service-runtime-groups'

export interface NativeChatRuntimeDependencies extends NativeChatAccountModels {
  currentLease(): UiAccountLease | null
  latestBalance?(): { quota: number; quotaPerUnit: number; readAt: number } | null
  routes: Pick<RelayEndpointRoutingSnapshot, 'lines'>
  coordinator: Pick<ChatCredentialCoordinator, 'resolveCredential'>
  codexhostHost: CodexhostHost
  userDataPath: string
  bundledDeepSeekCodexModelCatalogPath?: string
  isPackaged?: boolean
  windowsExecutionMode?: WindowsCliExecutionMode
  /**
   * Keeps the records of Codex away from those of the customer. What the
   * customer has told Codex never to ask about again does not count there.
   */
  codexHome?: (lease: UiAccountLease) => string
  resolveAttachment?: (
    lease: UiAccountLease, conversationId: string, attachment: Parameters<NativeChatAttachmentResolver>[0],
  ) => ReturnType<NativeChatAttachmentResolver>
  fetchImpl?: typeof fetch
  claudeTools?: ClaudeToolMemory<ClaudeToolKnowledge>
  /** What the customer set for Claude Code. Codex reads it from its own folder. */
  readClaudePreferences?: () => ClaudeSessionPreferences
  onTiming?: (timing: NativeChatTiming) => void
}

interface Turn {
  requestId: string
  modelId: string
  controller: AbortController
  apiKey?: string
}

function deepSeekCapabilities(catalogPath?: string): DeepSeekModelDefinition[] {
  let entries: Record<string, unknown>[] = []
  if (catalogPath) {
    try {
      entries = readBundledCodexModelCatalog(catalogPath, bundledDeepSeekCodexModelCatalogSource.sha256).models
    } catch {
      // A missing or mismatched bundle cannot establish effort or context limits.
    }
  }
  return deepSeekCodexModels.map((id) => {
    const entry = entries.find((item) => item.slug === id)
    const levels = Array.isArray(entry?.supported_reasoning_levels)
      ? entry.supported_reasoning_levels.flatMap((level) => typeof level?.effort === 'string' ? [level.effort] : []) : []
    const context = entry?.context_window
    const defaultLevel = entry?.default_reasoning_level
    return {
      id,
      supportsImages: Array.isArray(entry?.input_modalities) ? entry.input_modalities.includes('image') : id === 'deepseek-flash',
      ...(typeof context === 'number' && Number.isSafeInteger(context) && context > 0 ? { contextWindowTokens: context } : {}),
      ...(levels.length ? { reasoningEfforts: Object.fromEntries(levels.map((level) => [level, level])) } : {}),
      ...(typeof defaultLevel === 'string' && levels.includes(defaultLevel) ? { defaultReasoningEffort: defaultLevel } : {}),
    }
  })
}

/** Whose DeepSeek folders these are. Opening and reading back must agree. */
export function deepSeekAccount(lease: UiAccountLease) {
  return {
    source: 'xingmang-account' as const,
    owner: { realmId: lease.siteId === 'xm' ? 'xm-account' as const : 'api-account' as const, userId: String(lease.userId) },
  }
}

const toolNames: Partial<Record<ProviderId, string>> = { codex: 'Codex', claude: 'Claude Code' }

async function resolveTool(...args: Parameters<typeof resolveCliCommand>): ReturnType<typeof resolveCliCommand> {
  try {
    return await resolveCliCommand(...args)
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message.startsWith('未检测到')) throw runtimeError('TOOL_NOT_INSTALLED')
    // A copy the customer installed with their own npm is hard linked, and an elevated app
    // refuses to run that. Waiting does not help; our own installation of the tool does.
    if (message === nativeCliSingleLinkMessage) {
      throw new NativeChatAdapterError('PROVIDER_UNAVAILABLE', message, {
        customerMessage: `请在星芒里重新安装 ${toolNames[args[0]] ?? '这个工具'}。`, retryable: false, actionHint: 'install-tool',
      })
    }
    throw error
  }
}

export function createNativeChatRuntimeFactory(deps: NativeChatRuntimeDependencies): NativeChatRuntimeFactory {
  let deepSeekModels: DeepSeekModelDefinition[] | undefined
  return ({ providerId, lease: owner, conversationId, deepSeekResume, isCurrent, workspaceNotice, unfinishedAnswer, askBeforeEveryWrite, resolveAttachment: resolveOwn }) => {
    const lease = Object.freeze({ siteId: owner.siteId, userId: owner.userId, sessionRevision: owner.sessionRevision })
    const siteId = lease.siteId === 'xm' ? 'solov' : 'solov-api'
    let active: Turn | null = null
    let forwarded = false
    let lastRequestBytes = 0

    function revoke(turn: Turn): void {
      if (active !== turn) return
      active = null
      turn.apiKey = undefined
      turn.controller.abort()
    }

    function endTurn(requestId: string): void {
      if (active?.requestId === requestId) revoke(active)
    }

    function assertCurrent(): void {
      assertRuntimeLease(deps.currentLease, lease)
      try {
        if (isCurrent()) return
      } catch {
        // Disposed conversation owners may no longer have a readable lease.
      }
      throw runtimeError('ACCOUNT_SWITCHED')
    }

    function current(): boolean {
      try { assertCurrent(); return true } catch { return false }
    }

    function getQuotaContext(): NativeChatQuotaContext {
      if (!current()) return { siteId: lease.siteId }
      const site = { siteId: lease.siteId, keyTail: active?.apiKey && chatKeyDisplayTail(active.apiKey) }
      const balance = deps.latestBalance?.()
      if (!balance || !Number.isFinite(balance.quota) || !Number.isFinite(balance.quotaPerUnit) || balance.quotaPerUnit <= 0) return site
      // A tiny remainder can genuinely fail prepayment. Only contradict a
      // refusal with a recent reading outside the app's low-balance range.
      const age = Date.now() - balance.readAt
      if (!(age >= 0 && age < 60_000)) return site
      return { ...site, hasBalance: balance.quota / balance.quotaPerUnit >= lowBalanceDollars }
    }

    function assertTurn(turn: Turn): void {
      // An old lookup may resolve after a stop and a new turn, even with the
      // same request id. It must neither publish a key nor revoke the new turn.
      if (turn !== active) throw runtimeError('TURN_NOT_RUNNING')
      assertCurrent()
    }

    async function beginTurn({ requestId, modelId, deepSeekGroupHash, requireSingleDeepSeekGroup }: Parameters<NativeChatRuntime['beginTurn']>[0]) {
      assertCurrent()
      if (!conversationId) throw runtimeError('CONVERSATION_NOT_FOUND')
      if (active) throw runtimeError('TURN_ALREADY_RUNNING')
      if (!requestId.trim()) throw runtimeError('INVALID_INPUT')
      if (!modelId?.trim()) throw runtimeError('MODEL_UNAVAILABLE')
      const turn: Turn = { requestId, modelId, controller: new AbortController() }
      active = turn
      try {
        const group = await deps.resolveGroup({ lease, providerId, modelId, deepSeekGroupHash, requireSingleDeepSeekGroup })
        assertTurn(turn)
        if (!isManagedCliGroupName(group)) throw runtimeError('MODEL_UNAVAILABLE')
        // A single eligible group today need not be the one that paid for this conversation.
        // Refuse a change before resolving credentials, even if only the Flash spelling changed.
        const binding = providerId === 'dsh'
          ? { deepSeekGroupHash: deepSeekGroupFingerprint(group) } : undefined
        if (deepSeekGroupHash !== undefined && binding?.deepSeekGroupHash !== deepSeekGroupHash) throw runtimeError('MODEL_UNAVAILABLE')
        const credential = await deps.coordinator.resolveCredential(group)
        assertTurn(turn)
        if (credential.userId !== lease.userId) throw runtimeError('ACCOUNT_SWITCHED')
        if (credential.group !== group || typeof credential.apiKey !== 'string' || !/^[\x21-\x7e]+$/.test(credential.apiKey)) {
          throw runtimeError('TOOL_NOT_CONFIGURED')
        }
        if (!Array.isArray(credential.models) || !credential.models.includes(modelId)) throw runtimeError('MODEL_UNAVAILABLE')
        turn.apiKey = credential.apiKey
        return binding
      } catch (error) {
        try {
          assertTurn(turn)
          if (error instanceof DeepSeekGroupChoiceRequired) throw error
          const context = getQuotaContext()
          throw safeAccountError(error, error instanceof ChatKeyQuotaExhaustedError ? { ...context, keyTail: error.keyTail } : context)
        } finally {
          revoke(turn)
        }
      }
    }

    function getSensitiveValues(): readonly string[] {
      return active?.apiKey ? [active.apiKey] : []
    }

    function authorized(turn = active) {
      if (!turn || turn !== active || !turn.apiKey) throw runtimeError('TURN_NOT_RUNNING')
      try {
        assertCurrent()
        const line = deps.routes.lines()[siteId].line
        const site = requireRelaySite(siteId, line)
        const baseUrl = site.providerBaseUrls[providerId === 'claude' ? 'claude' : 'codex']
        return { turn, baseUrl, apiKey: turn.apiKey }
      } catch (error) {
        revoke(turn)
        throw safeAccountError(error, getQuotaContext())
      }
    }

    // Claude can still be reading the inbound body when the account changes.
    // Check again at the final HTTP boundary, and abort the stream on stop.
    function guardedFetch(expected?: Turn): typeof fetch {
      return async (url, init) => {
        // Claude also permits GET /v1/models outside its turn gate. An active
        // send must not lend its credential to a concurrent capability probe.
        if (init?.method !== 'POST') throw runtimeError('BACKEND_GUARD_BLOCKED')
        const { turn, baseUrl, apiKey } = authorized(expected)
        const target = new URL(typeof url === 'string' || url instanceof URL ? url : url.url)
        if (target.origin !== new URL(baseUrl).origin || target.username || target.password
          || new Headers(init.headers).get('authorization') !== 'Bearer ' + apiKey
          || (init.redirect !== 'error' && init.redirect !== 'manual')) {
          throw runtimeError('BACKEND_GUARD_BLOCKED')
        }
        const signal = init.signal ? AbortSignal.any([init.signal, turn.controller.signal]) : turn.controller.signal
        signal.throwIfAborted()
        forwarded = true
        lastRequestBytes = typeof init.body === 'string' ? Buffer.byteLength(init.body) : init.body instanceof Uint8Array ? init.body.byteLength : 0
        return (deps.fetchImpl ?? globalThis.fetch)(url, { ...init, signal })
      }
    }

    async function resolveUpstream() {
      const { turn, baseUrl, apiKey } = authorized()
      return { baseUrl, apiKey, fetchImpl: guardedFetch(turn) }
    }

    const resolveAttachment: NativeChatAttachmentResolver = async (attachment) => {
      if (!conversationId || !(resolveOwn || deps.resolveAttachment)) return null
      const { turn } = authorized()
      const result = await (resolveOwn ? resolveOwn(attachment) : deps.resolveAttachment?.(lease, conversationId, attachment))
      assertTurn(turn)
      return result ?? null
    }

    function createAdapter(): NativeChatProviderAdapter {
      switch (providerId) {
        case 'codex':
          return createCodexNativeChatAdapter({
            getQuotaContext, workspaceNotice, unfinishedAnswer,
            resolveUpstream, getSensitiveValues, resolveAttachment, isPackaged: deps.isPackaged, askBeforeEveryWrite,
            ...(deps.codexHome ? { env: { ...process.env, CODEX_HOME: deps.codexHome(lease) } } : {}),
            windowsExecutionMode: deps.windowsExecutionMode,
            resolveCommand: () => resolveTool('codex', process.env, deps.windowsExecutionMode),
            onTiming: (step, milliseconds) => deps.onTiming?.({ providerId, step, milliseconds }),
          })
        case 'claude':
          return createClaudeNativeChatAdapter({
            getQuotaContext, workspaceNotice,
            windowsExecutionMode: deps.windowsExecutionMode, resolveAttachment, fetchImpl: guardedFetch(),
            resolveCommand: resolveTool, toolMemory: deps.claudeTools, readPreferences: deps.readClaudePreferences,
            onTiming: (step, milliseconds) => deps.onTiming?.({ providerId, step, milliseconds }),
            resolveCredentials: async () => {
              const { baseUrl, apiKey } = authorized()
              return { baseUrl, apiKey }
            },
          })
        case 'dsh':
          return createDeepSeekNativeChatAdapter({
            getQuotaContext, workspaceNotice,
            codexhostHost: deps.codexhostHost, resolveAttachment, getSensitiveValues,
            resolveRuntime: async ({ purpose }) => {
              assertCurrent()
              const offered = await deps.listAccountModels(lease, 'dsh', deepSeekResume)
              assertCurrent()
              deepSeekModels ??= deepSeekCapabilities(deps.bundledDeepSeekCodexModelCatalogPath)
              const models = deepSeekModels.flatMap((model) => {
                const id = resolveOfferedDeepSeekModel(model.id, offered)
                return id ? [{ ...model, id }] : []
              })
              if (purpose === 'session' && !models.length) throw runtimeError('MODEL_UNAVAILABLE')
              return {
                providerId: 'xingmang-deepseek', models,
                harnessAccount: {
                  userDataPath: deps.userDataPath, isCurrent: current, ...deepSeekAccount(lease),
                },
              }
            },
            resolveUpstream: async ({ purpose, modelId }) => {
              if (purpose !== 'request' || modelId !== authorized().turn.modelId) throw runtimeError('MODEL_UNAVAILABLE')
              return resolveUpstream()
            },
          })
      }
    }

    const native = createAdapter()
    const adapter: NativeChatProviderAdapter = {
      ...native,
      async sendMessage(input) {
        const { turn } = authorized()
        if (input.requestId !== turn.requestId || input.modelId !== turn.modelId) throw runtimeError('TURN_MISMATCH')
        return native.sendMessage(input)
      },
      stopTurn(input) {
        if (active && (!input.requestId || input.requestId === active.requestId)) revoke(active)
        return native.stopTurn(input)
      },
      close(input) {
        if (active) revoke(active)
        return native.close(input)
      },
      forceTerminate(input) {
        if (active) revoke(active)
        return native.forceTerminate(input)
      },
    }
    return { adapter, beginTurn, endTurn, hasForwarded: () => forwarded, lastRequestBytes: () => lastRequestBytes, getSensitiveValues }
  }
}
