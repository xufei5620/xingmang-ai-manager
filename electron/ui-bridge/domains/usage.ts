import type { UsageBillingKind, UsageDaySpan, UsageDomainService, UsageOutcome, UsageRecordsQuery, UsageSourceId } from '../core/usage-contract'
import { fail, requireEnumValue, requirePlainObject, requireSafeIntInRange, requireSingleLineId } from '../validators'
import { defineUiDomain } from './define'

const sourceIds: ReadonlySet<UsageSourceId> = new Set(['codex', 'claude-code', 'grok', 'deepseek', 'antigravity', 'canvas', 'chat', 'external-app', 'unknown'])
const billingKinds: ReadonlySet<UsageBillingKind> = new Set(['balance', 'subscription', 'free', 'unknown'])
const outcomes: ReadonlySet<UsageOutcome> = new Set(['completed', 'failed', 'refunded'])
const filterKeys = ['span', 'sourceId', 'model', 'billing', 'outcome', 'search', 'conversationId']
const label = '用量查询'

function readDay(value: unknown): string {
  const day = requireSingleLineId(value, '日期', 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : fail('日期格式不正确')
}
function readSpan(value: unknown): UsageDaySpan {
  const { from, to } = requirePlainObject(value, ['from', 'to'], '日期范围')
  return { from: readDay(from), to: readDay(to) }
}
function readText(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length > 256) return fail(`${name}格式不正确`)
  return value
}
function readFilter(input: Record<string, unknown>): Omit<UsageRecordsQuery, 'page' | 'pageSize'> {
  const { span, sourceId, model, billing, outcome, search, conversationId } = input
  return {
    span: readSpan(span),
    ...(sourceId === undefined ? {} : { sourceId: requireEnumValue(sourceId, sourceIds, '来源') }),
    ...(model === undefined ? {} : { model: readText(model, '模型') }),
    ...(billing === undefined ? {} : { billing: requireEnumValue(billing, billingKinds, '扣费方式') }),
    ...(outcome === undefined ? {} : { outcome: requireEnumValue(outcome, outcomes, '结果') }),
    ...(search === undefined ? {} : { search: readText(search, '搜索内容') }),
    ...(conversationId === undefined ? {} : { conversationId: readText(conversationId, '对话') }),
  }
}
function readRecordsQuery(value: unknown): UsageRecordsQuery {
  const input = requirePlainObject(value, [...filterKeys, 'page', 'pageSize'], label)
  return {
    ...readFilter(input),
    page: requireSafeIntInRange(input.page, '页码', 1, 1_000_000),
    pageSize: requireSafeIntInRange(input.pageSize, '每页条数', 1, 100),
  }
}

export const usageDomain = defineUiDomain<UsageDomainService>()({
  id: 'usage',
  events: 'account',
  methods: {
    getOverview: {
      log: 'quiet-success',
      input: (value) => ({ span: readSpan(requirePlainObject(value, ['span'], label).span) }),
    },
    listRequests: { log: 'quiet-success', input: readRecordsQuery },
    listConversations: { log: 'quiet-success', input: readRecordsQuery },
    exportRecords: { log: 'normal', input: (value) => readFilter(requirePlainObject(value, filterKeys, label)) },
  },
})
