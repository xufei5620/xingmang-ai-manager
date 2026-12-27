import { uiErr, uiOk, type UiResult } from '../common'
import type {
  UsageConversation,
  UsageDailyAmount,
  UsageDomainEvent,
  UsageDomainService,
  UsageErrorCode,
  UsageRecordsQuery,
  UsageRequest,
} from '../usage-contract'
import type { MockBillingStateReader } from './billing-mock'

export interface MockUsageOptions {
  /** 缺省 false：对话服务还没记请求编号，只能按请求列。 */
  readonly supportsConversations?: boolean
}

export interface MockUsageController {
  readonly service: UsageDomainService
  resetForAccountSwitch(): void
}

type UsageFilter = Omit<UsageRecordsQuery, 'page' | 'pageSize'>

function fail<T>(code: UsageErrorCode, message: string): UiResult<T, UsageErrorCode> {
  return uiErr(code, message)
}

const plain: Omit<UsageRequest, 'recordId' | 'occurredAt' | 'amount'> = {
  requestId: null,
  sourceId: 'codex',
  origin: 'conversation',
  conversationId: 'mock-conversation-1',
  conversationTitle: '陶艺课预约',
  keyName: null,
  model: 'gpt-6.2-sol',
  billing: { kind: 'balance' },
  outcome: 'completed',
  inputTokens: 1_200,
  outputTokens: 300,
  cachedTokens: 800,
  imageCount: null,
  firstResponseMs: 600,
  durationMs: 3_800,
  reasoningEffort: 'high',
}

/** 每一种扣费来源、归属和结果各有一条。时间不带时区，换到哪台电脑上都是同一天。 */
const sampleRequests: ReadonlyArray<UsageRequest> = [
  { ...plain, recordId: '7', requestId: 'mock-request-7', occurredAt: '2026-12-23T19:46:17', amount: .5 },
  { ...plain, recordId: '6', requestId: 'mock-request-6', occurredAt: '2026-12-23T19:44:32', amount: .25, billing: { kind: 'subscription', planTitle: '示例套餐' } },
  { ...plain, recordId: '5', occurredAt: '2026-12-22T10:00:00', amount: 1, sourceId: 'canvas', origin: 'unmatched', conversationId: null, conversationTitle: null, model: 'gpt-image-2', billing: { kind: 'unknown' }, inputTokens: null, outputTokens: null, cachedTokens: null, imageCount: 2, firstResponseMs: null, reasoningEffort: null },
  { ...plain, recordId: '4', occurredAt: '2026-12-22T09:00:00', amount: -.5, sourceId: 'canvas', origin: 'unmatched', conversationId: null, conversationTitle: null, model: 'gpt-image-2', outcome: 'refunded', inputTokens: null, outputTokens: null, cachedTokens: null, imageCount: 1, firstResponseMs: null, reasoningEffort: null },
  { ...plain, recordId: '3', occurredAt: '2026-12-21T09:00:00', amount: 0, billing: { kind: 'free' }, outcome: 'failed', inputTokens: null, outputTokens: null, cachedTokens: null },
  { ...plain, recordId: '2', requestId: 'mock-request-2', occurredAt: '2026-12-20T08:00:00', amount: .25, sourceId: 'external-app', origin: 'external-app', conversationId: null, conversationTitle: null, keyName: '网站后台' },
  { ...plain, recordId: '1', occurredAt: '2026-12-01T08:00:00', amount: .75, sourceId: 'claude-code', origin: 'other-device', conversationId: null, conversationTitle: null, model: 'claude-sonnet-5.6', billing: { kind: 'subscription', planTitle: null } },
]

function dayOf({ occurredAt }: UsageRequest): string {
  return occurredAt.slice(0, 10)
}

function sum(requests: ReadonlyArray<UsageRequest>): number {
  return requests.reduce((total, { amount }) => total + amount, 0)
}

function groupBy(requests: ReadonlyArray<UsageRequest>, keyOf: (request: UsageRequest) => string): ReadonlyArray<readonly [string, ReadonlyArray<UsageRequest>]> {
  const groups = new Map<string, UsageRequest[]>()
  for (const request of requests) groups.set(keyOf(request), [...groups.get(keyOf(request)) ?? [], request])
  return [...groups]
}

function sumByDay(requests: ReadonlyArray<UsageRequest>): UsageDailyAmount[] {
  return groupBy(requests, dayOf).map(([day, group]) => ({ day, amount: sum(group) }))
}

function groupId({ conversationId, origin, keyName }: UsageRequest): string {
  return conversationId ?? `${origin}:${keyName ?? ''}`
}

function addKnown(values: ReadonlyArray<number | null>): number | null {
  const known = values.filter((value) => value !== null)
  return known.length === 0 ? null : known.reduce((total, value) => total + value, 0)
}

function toConversation([conversationId, requests]: readonly [string, ReadonlyArray<UsageRequest>]): UsageConversation {
  const latest = requests[0] ?? sampleRequests[0]!
  return {
    conversationId,
    origin: latest.origin,
    title: latest.conversationTitle,
    keyName: latest.keyName,
    lastUsedAt: latest.occurredAt,
    sourceId: latest.sourceId,
    models: [...new Set(requests.map(({ model }) => model))],
    billing: requests.map(({ billing }) => billing).filter((billing, index, all) => all.findIndex((other) => JSON.stringify(other) === JSON.stringify(billing)) === index),
    outcome: latest.outcome,
    amount: sum(requests),
    requestCount: requests.length,
    inputTokens: addKnown(requests.map(({ inputTokens }) => inputTokens)),
    outputTokens: addKnown(requests.map(({ outputTokens }) => outputTokens)),
    cachedTokens: addKnown(requests.map(({ cachedTokens }) => cachedTokens)),
    imageCount: addKnown(requests.map(({ imageCount }) => imageCount)),
    durationMs: addKnown(requests.map(({ durationMs }) => durationMs)),
    canOpen: latest.origin === 'conversation',
  }
}

export function createMockUsageController(state: MockBillingStateReader, { supportsConversations = false }: MockUsageOptions = {}): MockUsageController {
  const listeners = new Set<(event: UsageDomainEvent) => void>()

  async function run<T>(work: () => UiResult<T, UsageErrorCode>): Promise<UiResult<T, UsageErrorCode>> {
    if (!state.getLease()) return fail('UNAUTHENTICATED', '请先登录')
    const revision = state.getSessionRevision()
    await Promise.resolve()
    return revision === state.getSessionRevision() ? work() : fail('ACCOUNT_SWITCHED', '账号已切换，请重新操作')
  }

  function select({ span, sourceId, model, billing, outcome, search = '', conversationId }: UsageFilter): ReadonlyArray<UsageRequest> {
    return sampleRequests.filter((request) => dayOf(request) >= span.from && dayOf(request) <= span.to
      && (sourceId === undefined || request.sourceId === sourceId)
      && (model === undefined || request.model === model)
      && (billing === undefined || request.billing.kind === billing)
      && (outcome === undefined || request.outcome === outcome)
      && (conversationId === undefined || groupId(request) === conversationId)
      && (search === '' || [request.conversationTitle, request.requestId].some((text) => text?.includes(search))))
  }

  function describePage<Row extends { readonly amount: number }>(query: UsageRecordsQuery, requests: ReadonlyArray<UsageRequest>, rows: ReadonlyArray<Row>) {
    const start = (query.page - 1) * query.pageSize
    return {
      rows: rows.slice(start, start + query.pageSize),
      base: {
        page: query.page,
        pageSize: query.pageSize,
        total: rows.length,
        totalAmount: sum(requests),
        conversationCount: supportsConversations ? groupBy(requests, groupId).length : null,
        requestCount: requests.length,
        imageCount: requests.reduce((total, { imageCount }) => total + (imageCount ?? 0), 0),
        dayTotals: sumByDay(requests),
        coveredFrom: null,
      },
    }
  }

  const service: UsageDomainService = {
    getOverview: ({ span }) => run(() => {
      const requests = select({ span })
      return uiOk({
        capabilities: { siteId: state.getSiteId(), currency: 'USD', supportsConversations },
        earliestDay: '2026-12-01',
        totalAmount: sum(requests),
        daily: sumByDay(requests),
        hourly: span.from === span.to ? Array.from({ length: 24 }, (_, hour) => sum(requests.filter(({ occurredAt }) => Number(occurredAt.slice(11, 13)) === hour))) : null,
        bySource: groupBy(requests, ({ sourceId }) => sourceId).map(([, group]) => ({ sourceId: group[0]!.sourceId, amount: sum(group) })),
        byModel: groupBy(requests, ({ model }) => model).map(([model, group]) => ({ model, sourceId: group[0]!.sourceId, amount: sum(group) })),
        coveredFrom: null,
      })
    }),
    listRequests: (query) => run(() => {
      const requests = select(query)
      const { base, rows } = describePage(query, requests, requests)
      return uiOk({ ...base, requests: rows })
    }),
    listConversations: (query) => run(() => {
      if (!supportsConversations) return fail('UNSUPPORTED', '暂时只能按请求查看')
      const requests = select(query)
      const { base, rows } = describePage(query, requests, groupBy(requests, groupId).map(toConversation))
      return uiOk({ ...base, conversations: rows })
    }),
    exportRecords: (query) => run(() => uiOk({ saved: true, fileName: '用量明细.csv', rowCount: select(query).length })),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }

  return {
    service,
    resetForAccountSwitch() {
      for (const listener of listeners) listener({ type: 'account-scope-reset', sessionRevision: state.getSessionRevision(), lease: state.getLease() })
    },
  }
}
