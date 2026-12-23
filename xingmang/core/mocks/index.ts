import type { BillingDomainService } from '../billing-contract'
import type { ChatDomainService } from '../chat-contract'
import type { UiAccountLease, UiPlatformId, UiSiteId } from '../common'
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
  switchAccount(nextLease: UiAccountLease | null): void
}

/**
 * 创建 M1-01 界面联调用假后端，完整覆盖未登录、零余额、无订阅、未购订、默认项失效、未安装工具、上下文未知、等待确认与失败边界及就绪基线。
 */
export function createMockUiBackend(options?: MockUiBackendOptions): MockUiBackend {
  let scenario: MockUiScenarioId = options?.scenario ?? 'ready'
  let siteId: UiSiteId = options?.siteId ?? 'xm'
  let platform: UiPlatformId = options?.platform ?? 'windows'
  let revision = 1
  let lease: UiAccountLease | null =
    scenario === 'unauthenticated'
      ? null
      : { siteId, userId: options?.userId ?? 10001, sessionRevision: revision }

  const stateReader = {
    getScenario: () => scenario,
    getLease: () => lease,
    getSiteId: () => siteId,
    getPlatform: () => platform,
  }

  const chatController = createMockChatService(stateReader)
  const billingController = createMockBillingService(stateReader)

  return {
    chat: chatController.service,
    billing: billingController.service,
    getScenario: () => scenario,
    setScenario(next) {
      scenario = next
      if (next === 'unauthenticated') {
        lease = null
      } else if (!lease) {
        revision += 1
        lease = { siteId, userId: options?.userId ?? 10001, sessionRevision: revision }
      }
      chatController.resetForStateChange()
      billingController.resetForStateChange()
    },
    getSiteId: () => siteId,
    setSiteId(next) {
      siteId = next
      if (lease && lease.siteId !== next) {
        revision += 1
        lease = { siteId: next, userId: lease.userId, sessionRevision: revision }
        chatController.emitAccountReset(lease)
        billingController.emitAccountReset(lease)
      } else {
        chatController.resetForStateChange()
        billingController.resetForStateChange()
      }
    },
    getPlatform: () => platform,
    setPlatform(next) {
      platform = next
      chatController.resetForStateChange()
    },
    getLease: () => lease,
    switchAccount(nextLease) {
      lease = nextLease
      if (nextLease) {
        siteId = nextLease.siteId
        scenario = scenario === 'unauthenticated' ? 'ready' : scenario
      } else {
        scenario = 'unauthenticated'
      }
      chatController.emitAccountReset(lease)
      billingController.emitAccountReset(lease)
    },
  }
}

export { createMockBillingService, createMockChatService }
export type { MockBillingController, MockBillingStateReader } from './billing-mock'
export type { MockChatController, MockChatScenarioId, MockChatStateReader } from './chat-mock'
