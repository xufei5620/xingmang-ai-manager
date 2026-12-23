import type { BillingDomainService } from '../billing-contract'
import type { ChatDomainService } from '../chat-contract'
import type { UiAccountLease, UiClock, UiPlatformId, UiSiteId } from '../common'
import { createMockBillingService } from './billing-mock'
import { createMockChatService, type MockChatScenarioId } from './chat-mock'

export const MOCK_UI_SCENARIOS = [
  'ready',
  'unauthenticated',
  'zero-balance',
  'no-subscription',
  'unsubscribed',
  'stale-defaults',
  'tool-not-installed',
  'no-deepseek',
  'context-unknown',
  'awaiting-answer',
  'failure',
] as const

export type MockUiScenarioId = MockChatScenarioId

export interface MockUiBackendOptions {
  readonly scenario?: MockUiScenarioId
  readonly siteId?: UiSiteId
  readonly platform?: UiPlatformId
  readonly userId?: number
  readonly now?: UiClock
  readonly turnStepDelayMs?: number
}

export interface MockUiBackend {
  readonly chat: ChatDomainService
  readonly billing: BillingDomainService
  getScenario(): MockUiScenarioId
  setScenario(next: MockUiScenarioId): void
  getSiteId(): UiSiteId
  setSiteId(next: UiSiteId): void
  getPlatform(): UiPlatformId
  setPlatform(next: UiPlatformId): void
  getLease(): UiAccountLease | null
  getSessionRevision(): number
  switchAccount(nextLease: UiAccountLease | null): void
  setRemovedProviders(providerIds: readonly string[]): void
  setOwnDeepSeekCredentialConfigured(configured: boolean): void
  setSiteDeepSeekAvailable(available: boolean | null): void
  setProviderSkillSupport(providerId: string, supported: boolean): void
  flushTurns(): Promise<void>
}

/**
 * 创建 M1-01 界面联调用假后端，完整覆盖未登录、零余额、无订阅、未购订、默认项失效、未安装工具、上下文未知、等待确认与失败边界及就绪基线。
 */
export function createMockUiBackend(options?: MockUiBackendOptions): MockUiBackend {
  let scenario: MockUiScenarioId = options?.scenario ?? 'ready'
  let siteId: UiSiteId = options?.siteId ?? 'xm'
  let platform: UiPlatformId = options?.platform ?? 'windows'
  let removedProviders: readonly string[] = []
  let revision = 1
  const ownDeepSeekCredentials = new Map<string, boolean>()
  const unsupportedSkillProviders = new Set<string>()
  let siteDeepSeekOverride: boolean | null = null
  const defaultUserId = options?.userId ?? 10001
  const nowClock: UiClock = options?.now ?? (() => new Date())
  const stepDelayMs = Math.max(0, options?.turnStepDelayMs ?? 20)

  let lease: UiAccountLease | null =
    scenario === 'unauthenticated'
      ? null
      : { siteId, userId: defaultUserId, sessionRevision: revision }

  function accountSlot(targetLease: UiAccountLease | null): string | null {
    return targetLease ? `${targetLease.siteId}:${targetLease.userId}` : null
  }

  const stateReader = {
    getScenario: () => scenario,
    getLease: () => lease,
    getSiteId: () => siteId,
    getPlatform: () => platform,
    getSessionRevision: () => revision,
    getRemovedProviders: () => removedProviders,
    getUnsupportedSkillProviders: () => [...unsupportedSkillProviders],
    isOwnDeepSeekCredentialConfigured: (targetLease: UiAccountLease | null) => {
      const slot = accountSlot(targetLease)
      return slot ? Boolean(ownDeepSeekCredentials.get(slot)) : false
    },
    isSiteDeepSeekAvailable: () => (siteDeepSeekOverride !== null ? siteDeepSeekOverride : scenario !== 'no-deepseek'),
    now: () => nowClock(),
    getTurnStepDelayMs: () => stepDelayMs,
  }

  const billingController = createMockBillingService(stateReader)
  const chatController = createMockChatService({
    ...stateReader,
    hasAvailableFunds: () => billingController.hasAvailableFunds(),
  })

  return {
    chat: chatController.service,
    billing: billingController.service,
    getScenario: () => scenario,
    setScenario(next) {
      const wasAuthenticated = lease !== null
      scenario = next
      siteDeepSeekOverride = null
      if (next === 'unauthenticated') {
        revision += 1
        lease = null
        chatController.emitAccountReset(null)
        billingController.emitAccountReset(null)
        return
      }
      if (!wasAuthenticated) {
        revision += 1
        lease = { siteId, userId: defaultUserId, sessionRevision: revision }
        chatController.emitAccountReset(lease)
        billingController.emitAccountReset(lease)
        return
      }
      chatController.resetForStateChange()
      billingController.resetForStateChange()
    },
    getSiteId: () => siteId,
    setSiteId(next) {
      const changed = siteId !== next
      siteId = next
      siteDeepSeekOverride = null
      if (changed) {
        revision += 1
        if (lease) {
          lease = { siteId: next, userId: lease.userId, sessionRevision: revision }
        }
        chatController.emitAccountReset(lease)
        billingController.emitAccountReset(lease)
      }
    },
    getPlatform: () => platform,
    setPlatform(next) {
      platform = next
      chatController.refreshCatalog()
    },
    getLease: () => lease,
    getSessionRevision: () => revision,
    switchAccount(nextLease) {
      if (nextLease === null) {
        revision += 1
        lease = null
        scenario = 'unauthenticated'
        chatController.emitAccountReset(null)
        billingController.emitAccountReset(null)
        return
      }
      revision = Math.max(revision + 1, nextLease.sessionRevision)
      siteId = nextLease.siteId
      lease = {
        siteId: nextLease.siteId,
        userId: nextLease.userId,
        sessionRevision: revision,
      }
      if (scenario === 'unauthenticated') {
        scenario = 'ready'
      }
      chatController.emitAccountReset(lease)
      billingController.emitAccountReset(lease)
    },
    setRemovedProviders(providerIds) {
      removedProviders = [...providerIds]
      chatController.refreshCatalogWithDefault()
    },
    setOwnDeepSeekCredentialConfigured(configured) {
      const slot = accountSlot(lease)
      if (slot) {
        ownDeepSeekCredentials.set(slot, configured)
      }
      chatController.refreshCatalogWithDefault()
    },
    setSiteDeepSeekAvailable(available) {
      siteDeepSeekOverride = available
      chatController.refreshCatalogWithDefault()
    },
    setProviderSkillSupport(providerId, supported) {
      if (supported) {
        unsupportedSkillProviders.delete(providerId)
      } else {
        unsupportedSkillProviders.add(providerId)
      }
      chatController.refreshCatalog()
    },
    async flushTurns() {
      await chatController.flushTurns()
    },
  }
}

export { createMockBillingService, createMockChatService }
export type { MockBillingController, MockBillingStateReader } from './billing-mock'
export type { MockChatController, MockChatScenarioId, MockChatStateReader } from './chat-mock'
