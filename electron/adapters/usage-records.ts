import { buildAccountKeyName, currentAccountGroupName } from '../catalog'
import type { NewApiAccountUsageRecord } from '../new-api-client'
import type { BillingSite } from './billing-scope'

export type UsageSource = 'codex' | 'claude-code' | 'grok' | 'deepseek' | 'antigravity' | 'canvas' | 'chat' | 'external-app' | 'unknown'
export type UsageBilling = { kind: 'balance' } | { kind: 'subscription'; planTitle: string | null } | { kind: 'free' } | { kind: 'unknown' }
export type UsageOutcome = 'completed' | 'failed' | 'refunded'

export interface UsageRow {
  requestId: string | null
  recordId: string
  occurredAt: string
  sourceId: UsageSource
  origin: 'external-app' | 'unmatched'
  conversationId: null
  conversationTitle: null
  keyName: string | null
  model: string
  billing: UsageBilling
  outcome: UsageOutcome
  amount: number
  inputTokens: number | null
  outputTokens: number | null
  cachedTokens: number | null
  imageCount: number | null
  firstResponseMs: number | null
  durationMs: number | null
  reasoningEffort: string | null
}

export interface UsageOwner {
  siteId: BillingSite
  username: string
}

/** 账号站日志里算用量的三种：调用、调用出错、退款。充值、登录这些不列。 */
export const usageLogTypes = { completed: 2, failed: 5, refunded: 6 } as const

const toolKeyPrefix = 'xingmang-desktop-'
const toolSources: Readonly<Record<string, UsageSource>> = { claude: 'claude-code', codex: 'codex', grok: 'grok', gemini: 'antigravity' }

function sourceOfGroup(group: string): UsageSource {
  const name = currentAccountGroupName(group).toLowerCase()
  if (name.startsWith('claude')) return 'claude-code'
  if (name.startsWith('gpt') || name.startsWith('codex')) return 'codex'
  if (name.startsWith('grok')) return 'grok'
  if (name.startsWith('deepseek')) return 'deepseek'
  if (name.startsWith('gemini')) return 'antigravity'
  return 'unknown'
}

/**
 * 站点只记了是哪把密钥花的。星芒签的密钥名字有固定写法，照名字认；别的名字是客户自己建的，
 * 用在哪里只有客户知道，不按模型或分组猜。
 */
export function resolveUsageSource(tokenName: string, group: string, { username }: Pick<UsageOwner, 'username'>): UsageSource {
  if (!tokenName) return 'unknown'
  if (tokenName.startsWith(toolKeyPrefix)) {
    const tool = tokenName.slice(toolKeyPrefix.length)
    return toolSources[tool.split('-', 1)[0] ?? ''] ?? 'unknown'
  }
  const signedForGroup = (suffix?: string) => group !== '' && tokenName === buildAccountKeyName(username, group, suffix)
  if (signedForGroup('对话') || /^xingmang-chat(?:-|$)/.test(tokenName)) {
    // 画布和对话共用这一把，画图、做视频的分组只有画布在用。
    return /图片|生图|视频/.test(group) ? 'canvas' : 'chat'
  }
  return signedForGroup() ? sourceOfGroup(group) : 'external-app'
}

function resolveOutcome(type: number): UsageOutcome | null {
  switch (type) {
    case usageLogTypes.completed: return 'completed'
    case usageLogTypes.failed: return 'failed'
    case usageLogTypes.refunded: return 'refunded'
    default: return null
  }
}

/** 照站点写的扣费来源；没写就是查不到，不许猜成余额或订阅。 */
export function resolveUsageBilling(record: NewApiAccountUsageRecord, siteId: BillingSite): UsageBilling {
  const { billingType, subscriptionPlanTitle, costs } = record.details
  const charged = siteId === 'api' ? costs?.actual ?? costs?.total ?? null : record.quota
  if (charged === 0) return { kind: 'free' }
  if (billingType === 'balance') return { kind: 'balance' }
  if (billingType === 'subscription') return { kind: 'subscription', planTitle: subscriptionPlanTitle?.trim() || null }
  // 退款没写从哪扣的不算查不到：这一条本来就没扣款。
  return { kind: record.type === usageLogTypes.refunded ? 'free' : 'unknown' }
}

function positive(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

export function toUsageRow(record: NewApiAccountUsageRecord, owner: UsageOwner, quotaPerUnit: number): UsageRow | null {
  const outcome = resolveOutcome(record.type)
  if (!outcome || !Number.isFinite(Date.parse(record.createdAt))) return null
  const sourceId = resolveUsageSource(record.tokenName, record.group, owner)
  const isApiKey = sourceId === 'external-app'
  const hasText = record.promptTokens + record.completionTokens > 0
  const amount = Math.abs(record.quota) / quotaPerUnit
  return {
    requestId: record.requestId || null,
    recordId: String(record.id),
    occurredAt: record.createdAt,
    sourceId,
    origin: isApiKey ? 'external-app' : 'unmatched',
    conversationId: null,
    conversationTitle: null,
    keyName: isApiKey ? record.tokenName : null,
    model: record.modelName.trim() || '未知模型',
    billing: resolveUsageBilling(record, owner.siteId),
    outcome,
    amount: outcome === 'refunded' && amount > 0 ? -amount : amount,
    inputTokens: hasText ? record.promptTokens : null,
    outputTokens: hasText ? record.completionTokens : null,
    cachedTokens: hasText ? record.details.cacheTokens : null,
    imageCount: positive(record.details.imageCount),
    firstResponseMs: positive(record.details.firstResponseTimeMs),
    durationMs: positive(record.useTimeSeconds * 1000),
    reasoningEffort: record.details.reasoningEffort || null,
  }
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** 客户电脑时区的那一天。 */
export function toLocalDay(at: Date): string {
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`
}

const sourceLabels: Readonly<Record<UsageSource, string>> = {
  codex: 'Codex', 'claude-code': 'Claude Code', grok: 'Grok', deepseek: 'DeepSeek', antigravity: 'Antigravity',
  canvas: '无限画布', chat: 'AI 对话', 'external-app': 'API Key', unknown: '其他',
}
const outcomeLabels: Readonly<Record<UsageOutcome, string>> = { completed: '成功', failed: '失败', refunded: '退款' }

/** 退回来的那一条没写从哪扣时也归在 free 里，写“未扣费”会跟金额对不上。跟页面 usage-view.ts 的写法一致。 */
function describeBilling(billing: UsageBilling, outcome: UsageOutcome): string {
  switch (billing.kind) {
    case 'balance': return 'API'
    case 'subscription': return billing.planTitle ? `订阅 · ${billing.planTitle}` : '订阅套餐'
    case 'free': return outcome === 'refunded' ? '退款' : '未扣费'
    case 'unknown': return '不确定'
  }
}

/** 密钥名字、模型名是别人能起的，以等号这类开头的格子会被表格软件当公式算，前面垫一个单引号。 */
function toCell(value: string | number | null): string {
  if (value === null) return ''
  if (typeof value === 'number') return String(value)
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

const columns = ['时间', '来源', '密钥名称', '模型', '输入 tokens', '输出 tokens', '缓存 tokens', '图片张数', '扣费方式', '结果', '金额（美元）', '请求编号']

export function buildUsageCsv(rows: readonly UsageRow[]): string {
  const lines = rows.map((row) => {
    const at = new Date(row.occurredAt)
    return [
      `${toLocalDay(at)} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`,
      sourceLabels[row.sourceId], row.keyName, row.model, row.inputTokens, row.outputTokens, row.cachedTokens,
      row.imageCount, describeBilling(row.billing, row.outcome), outcomeLabels[row.outcome], Number(row.amount.toFixed(6)), row.requestId,
    ].map(toCell).join(',')
  })
  // 开头的标记让 Excel 按 UTF-8 打开，不然中文是乱码。
  return `\uFEFF${[columns.join(','), ...lines].join('\r\n')}\r\n`
}
