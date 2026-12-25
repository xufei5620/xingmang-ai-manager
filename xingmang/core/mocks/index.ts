import type { AppCenterDomainService } from '../app-center-contract'
import type { BillingDomainService } from '../billing-contract'
import type { ChatConversationSummary, ChatDomainService } from '../chat-contract'
import type { OrchestrationDomainService } from '../orchestration-contract'
import type { TaskRollbackDomainService } from '../task-rollback-contract'
import { uiErr, uiOk, type UiAccountLease, type UiClock, type UiPlatformId, type UiResult, type UiSiteId } from '../common'
import { createMockAppCenterService, type MockAppCenterController } from './app-center-mock'
import { createMockBillingService } from './billing-mock'
import { createMockChatService, type MockChatScenarioId } from './chat-mock'
import { createMockOrchestrationService, type MockOrchestrationController } from './orchestration-mock'
import { createMockTaskRollbackService, type MockTaskRollbackController } from './task-rollback-mock'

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
  readonly appCenter: AppCenterDomainService
  readonly orchestration: OrchestrationDomainService
  readonly taskRollback: TaskRollbackDomainService
  readonly mockAppCenter: MockAppCenterController
  readonly mockOrchestration: MockOrchestrationController
  readonly mockTaskRollback: MockTaskRollbackController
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
    getFundsStatus: () => billingController.getFundsStatus(),
  })
  const orchestrationController = createMockOrchestrationService({
    getLease: () => lease,
    getSiteId: () => siteId,
    getPlatform: () => platform,
    getSessionRevision: () => revision,
    isOwnDeepSeekCredentialConfigured: stateReader.isOwnDeepSeekCredentialConfigured,
    hasAvailableFunds: () => billingController.hasAvailableFunds(),
    now: () => nowClock(),
  })
  async function listAllChatConversations(): Promise<UiResult<readonly ChatConversationSummary[], string>> {
    const startRev = revision
    const items: ChatConversationSummary[] = []
    let cursor: string | undefined
    for (let pageIndex = 0; pageIndex < 1000; pageIndex += 1) {
      if (revision !== startRev) {
        return uiErr('ACCOUNT_SWITCHED', '账号已切换，已终止过期会话列表读取。')
      }
      const pageRes = await chatController.service.listConversations({ limit: 100, cursor })
      if (revision !== startRev) {
        return uiErr('ACCOUNT_SWITCHED', '账号已切换，已终止过期会话列表读取。')
      }
      if (!pageRes.ok) {
        return pageRes
      }
      items.push(...pageRes.data.items)
      if (!pageRes.data.hasMore || !pageRes.data.nextCursor) {
        break
      }
      cursor = pageRes.data.nextCursor
    }
    return uiOk(items)
  }

  const appCenterController = createMockAppCenterService({
    getLease: () => lease,
    getSessionRevision: () => revision,
    getPlatform: () => platform,
    now: () => nowClock(),
    listChatConversations: () => chatController.service.listConversations(),
    listAllChatConversations: () => listAllChatConversations(),
    getChatConversation: (conversationId) => chatController.service.getConversation({ conversationId }),
    listOrchestrationRuns: () => orchestrationController.listRunsSnapshot(),
  })

  const taskRollbackController = createMockTaskRollbackService({
    getLease: () => lease,
    getSiteId: () => siteId,
    getSessionRevision: () => revision,
    now: () => nowClock(),
  })

  let accountTransitionSeq = 0
  let stateTransitionSeq = 0

  function runAccountScopeTransition(targetLease: UiAccountLease | null, previousRevision: number): void {
    const myAccountSeq = ++accountTransitionSeq
    const targetRevision = revision
    chatController.resetStateForAccountSwitch(previousRevision)
    billingController.resetStateForAccountSwitch()
    orchestrationController.resetStateForAccountSwitch(previousRevision)
    appCenterController.resetStateForAccountSwitch(previousRevision)
    taskRollbackController.resetStateForAccountSwitch(previousRevision)
    chatController.broadcastAccountReset(targetLease, targetRevision)
    if (accountTransitionSeq === myAccountSeq && revision === targetRevision) {
      billingController.broadcastAccountReset(targetLease, targetRevision)
    }
    if (accountTransitionSeq === myAccountSeq && revision === targetRevision) {
      orchestrationController.broadcastAccountReset(targetLease, targetRevision)
    }
    if (accountTransitionSeq === myAccountSeq && revision === targetRevision) {
      appCenterController.broadcastAccountReset(targetLease, targetRevision)
    }
    if (accountTransitionSeq === myAccountSeq && revision === targetRevision) {
      taskRollbackController.broadcastAccountReset(targetLease, targetRevision)
    }
  }

  function runStateChangeTransition(): void {
    const myStateSeq = ++stateTransitionSeq
    const targetRevision = revision
    const targetLease = lease
    chatController.resetStateForStateChange()
    billingController.resetStateForStateChange()
    if (stateTransitionSeq === myStateSeq && revision === targetRevision) {
      chatController.broadcastProvidersChanged(targetLease, targetRevision)
    }
  }

  return {
    chat: chatController.service,
    billing: billingController.service,
    appCenter: appCenterController.service,
    orchestration: orchestrationController.service,
    taskRollback: taskRollbackController.service,
    mockAppCenter: appCenterController,
    mockOrchestration: orchestrationController,
    mockTaskRollback: taskRollbackController,
    getScenario: () => scenario,
    setScenario(next) {
      const wasAuthenticated = lease !== null
      scenario = next
      siteDeepSeekOverride = null
      if (next === 'unauthenticated') {
        const prevRev = revision
        revision += 1
        lease = null
        runAccountScopeTransition(null, prevRev)
        return
      }
      if (!wasAuthenticated) {
        const prevRev = revision
        revision += 1
        lease = { siteId, userId: defaultUserId, sessionRevision: revision }
        runAccountScopeTransition(lease, prevRev)
        return
      }
      runStateChangeTransition()
    },
    getSiteId: () => siteId,
    setSiteId(next) {
      const changed = siteId !== next
      siteId = next
      siteDeepSeekOverride = null
      if (changed) {
        const prevRev = revision
        revision += 1
        if (lease) {
          lease = { siteId: next, userId: lease.userId, sessionRevision: revision }
        }
        runAccountScopeTransition(lease, prevRev)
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
      const prevRev = revision
      if (nextLease === null) {
        revision += 1
        lease = null
        scenario = 'unauthenticated'
        runAccountScopeTransition(null, prevRev)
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
      runAccountScopeTransition(lease, prevRev)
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

export {
  createMockAppCenterService,
  createMockBillingService,
  createMockChatService,
  createMockOrchestrationService,
  createMockTaskRollbackService,
}
export type { MockAppCenterController, MockAppCenterStateReader } from './app-center-mock'
export type { MockBillingController, MockBillingFundsStatus, MockBillingStateReader } from './billing-mock'
export type { MockChatController, MockChatScenarioId, MockChatStateReader } from './chat-mock'
export type { MockOrchestrationController, MockOrchestrationStateReader, MockSessionInterruptionConfig } from './orchestration-mock'
export type { MockTaskRollbackController, MockTaskRollbackStateReader } from './task-rollback-mock'
