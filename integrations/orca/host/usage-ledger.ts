import { staleAccountMessage } from '../../../electron/account-work-gate'
import { buildAccountKeyName, providerIds, resolveManagedCliKeyProfiles, type ProviderId } from '../../../electron/catalog'
import { isCliModelName } from '../../../electron/cli-model-defaults'
import type { AccountSessionState, AccountUsagePage, AccountUsageQuery, AccountUsageRecord } from '../../../electron/ipc-contract'
import { isManagedCliGroupName, resolveManagedCliGroup } from '../../../electron/managed-cli-groups'
import { redactSecretShapes } from '../../../electron/redaction-patterns'
import { accountSiteId, type AccountSiteId } from '../../../src/renderer-v2/account-context'
import { buildUsageQuery, type UsageDays } from '../panel/wallet/state'

export type UsageTool = 'claude' | 'codex' | 'antigravity' | 'grok' | 'other'

export interface UsageLedgerRow {
  tool: UsageTool
  time: number
  model: string
  input: number
  output: number
  /** Cache reads are shown separately. Depending on the model they may already be in the input count. */
  cache: number
  /** Raw billing units for this account. Convert using the matching balance's quotaPerUnit. */
  quota: number
  failed: boolean
}

export interface UsageLedger {
  at: number
  partial: boolean
  /** Unique logs examined, including non-usage events such as top-ups. */
  scanned: number
  total: number
  rows: UsageLedgerRow[]
}

interface UsageLedgerInput {
  session: AccountSessionState
  getUsage: (query: AccountUsageQuery) => Promise<AccountUsagePage>
  days: UsageDays
  current: () => boolean
  now?: Date
  maxPages?: number
}

const pageSize = 100
const defaultPages = 5
const maximumPages = 20

// Antigravity signs through profiles.gemini in resolveAntigravityManagedKeyInTurn.
// A model can run in several tools. A name selected by the user, or an ambiguous
// group alone, never establishes which tool generated a request.
function createAttribution(site: AccountSiteId, username: string) {
  const profiles = resolveManagedCliKeyProfiles(site)
  const groups = new Map<string, ProviderId | undefined>()
  return (row: AccountUsageRecord): UsageTool => {
    const { group, tokenName } = row
    const fixed = providerIds.find((id) => tokenName === profiles[id].keyName)
    const validGroup = isManagedCliGroupName(group)
    if (!fixed && (site === 'solov-api' || !validGroup || !tokenName || tokenName !== buildAccountKeyName(username, group))) {
      return 'other'
    }
    if (validGroup && !groups.has(group)) {
      const matches = providerIds.filter((id) => resolveManagedCliGroup(id, [{ name: group }], site).source !== 'fallback')
      groups.set(group, matches.length === 1 ? matches[0] : undefined)
    }
    const inferred = groups.get(group)
    if (fixed && inferred && fixed !== inferred) return 'other'
    const provider = fixed ?? inferred
    return provider === 'gemini' ? 'antigravity' : provider ?? 'other'
  }
}

// Model IDs are untrusted and may contain user-provided strings. Never truncate
// an unsafe value into an apparently safe one or copy the original log object.
const modelPattern = /^(?:(?:openai|anthropic|google|xai)\/)?(?:gpt|chatgpt|o\d+|codex|claude|gemini|grok|deepseek|glm|qwen|kimi|minimax|llama|mistral|doubao|imagen|veo|sora|dall-e)(?:[._-][a-z0-9]{1,18})*$/i
const sensitiveModel = /(?:sk[-_]|xai-|gh[pousr]_|github_pat_|glpat-|AIza|eyJ|bearer|token|secret|password|api[-_]?key|\d{10})/i

function displayModel(row: AccountUsageRecord, username: string): string {
  const model = row.modelName
  if (typeof model !== 'string' || model.length > 96 || !isCliModelName(model)
    || model === username || model === row.tokenName
    || !modelPattern.test(model) || sensitiveModel.test(model)
    || redactSecretShapes(model) !== model) return '未知型号'
  return model
}

function count(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

export async function readUsageLedger(input: UsageLedgerInput): Promise<UsageLedger> {
  const { session, current, days, maxPages = defaultPages } = input
  if (!session.authenticated || !session.account || session.restoring) throw new Error('请先登录星芒账号。')
  if (session.capabilities?.supportsUsage === false) throw new Error('当前账号不支持查看用量。')
  const at = input.now?.getTime() ?? Date.now()
  if (!Number.isFinite(at) || ![1, 7, 30].includes(days)) throw new Error('请选择有效的用量日期。')
  const now = new Date(at)
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1).getTime()
  const site = accountSiteId(session)
  const username = session.account.username
  const classify = createAttribution(site, username)
  const query = {
    ...buildUsageQuery(session, days, 1, now), pageSize,
    ...(site === 'solov' ? { recordsOnly: true } : {}),
  }
  const limit = Number.isSafeInteger(maxPages) ? Math.max(1, Math.min(maximumPages, maxPages)) : defaultPages
  const ids = new Set<number>()
  let previousEvents = new Set<string>()
  const rows: UsageLedgerRow[] = []
  let partial = false
  let total = 0
  function assertCurrent(): void {
    if (!current()) throw new Error(staleAccountMessage)
  }
  function tokens(value: number): number {
    if (count(value)) return value
    partial = true
    return 0
  }
  for (let page = 1; page <= limit; page++) {
    assertCurrent()
    let response: AccountUsagePage
    try {
      response = await input.getUsage({ ...query, page })
    } catch {
      assertCurrent()
      if (page === 1) throw new Error('用量读取失败，请重试。')
      partial = true
      break
    }
    assertCurrent()
    if (!response || response.page !== page || !count(response.total) || !Array.isArray(response.records)) {
      if (page === 1) throw new Error('用量读取失败，请重试。')
      partial = true
      break
    }
    if (page === 1) total = response.total
    if (response.total !== total || response.records.length > pageSize) partial = true
    const before = ids.size
    const events = new Set<string>()
    for (const row of response.records.slice(0, pageSize)) {
      if (!row || !count(row.id) || row.id === 0 || ids.has(row.id)) {
        partial = true
        continue
      }
      // If new entries shift page offsets, the same event may have a different
      // display ID. A request ID alone is insufficient: it may have several bills.
      if (typeof row.requestId === 'string' && row.requestId && row.requestId.length <= 512
        && typeof row.modelName === 'string' && row.modelName.length <= 128 && (row.type === 2 || row.type === 5)) {
        const event = JSON.stringify([row.requestId, row.type, row.createdAt, row.modelName,
          row.promptTokens, row.completionTokens, row.details?.cacheTokens, row.quota])
        events.add(event)
        if (response.total !== total && previousEvents.has(event)) continue
      }
      ids.add(row.id)
      if (row.type !== 2 && row.type !== 5) continue
      const time = Date.parse(row.createdAt)
      if (!Number.isFinite(time) || time < start || time > at) {
        partial = true
        continue
      }
      const validQuota = Number.isFinite(row.quota) && row.quota >= 0 && row.quota <= Number.MAX_SAFE_INTEGER
      if (!validQuota) partial = true
      rows.push({
        tool: classify(row), time, model: displayModel(row, username),
        input: tokens(row.promptTokens), output: tokens(row.completionTokens), cache: tokens(row.details?.cacheTokens),
        quota: validQuota ? row.quota : 0, failed: row.type === 5,
      })
    }
    previousEvents = events
    if (ids.size >= total || ids.size === before) break
  }
  assertCurrent()
  return { at, partial: partial || ids.size !== total, scanned: ids.size, total, rows }
}
