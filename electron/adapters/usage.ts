import type { NewApiAccountDashboardData, NewApiAccountUsageQuery, NewApiAccountUsageRecord } from '../new-api-client'
import type { RelayBackendClient } from '../relay-backend'
import { createBillingScope, parseBilling, rejectBilling, type BillingLease } from './billing-scope'
import { DocumentSaveError, type DocumentSaver } from './save-document'
import { buildUsageCsv, resolveUsageSource, toLocalDay, toUsageRow, usageLogTypes, type UsageBilling, type UsageOutcome, type UsageOwner, type UsageRow, type UsageSource } from './usage-records'

const messages = {
  UNAUTHENTICATED: '请先登录。',
  ACCOUNT_SWITCHED: '账号已切换，请重新查看。',
  INVALID_INPUT: '请重新选择日期和筛选条件。',
  UNSUPPORTED: '当前账号暂不支持查看这项用量。',
  RATE_LIMITED: '查看得太频繁，请稍后再试。',
  SAVE_FAILED: '文件没能保存，请换个位置再试。',
  NETWORK_ERROR: '网络连接失败，请检查网络后重试。',
  SERVER_ERROR: '暂时读不到用量，请稍后重试。',
}
type Code = keyof typeof messages
type Result<T> = { ok: true; data: T } | { ok: false; error: { code: Code; customerMessage: string; retryable: boolean } }

interface Span { from: string; to: string }
interface Filter {
  span: Span
  sourceId?: UsageSource
  model?: string
  billing?: UsageBilling['kind']
  outcome?: UsageOutcome
  search?: string
  conversationId?: string
}
interface RecordsQuery extends Filter { page: number; pageSize: number }

interface NumberedRecord { record: NewApiAccountUsageRecord; position: number }

interface Scan {
  rows: readonly UsageRow[]
  coveredFrom: string | null
}

type UsageClient = Pick<RelayBackendClient, 'getActiveSiteId' | 'getSessionState' | 'getSessionRevision' | 'getBalance' | 'getUsage' | 'getDashboard' | 'listKeys'>
type UsageEvent = { type: 'account-scope-reset'; sessionRevision: number; lease: BillingLease | null }

export interface UsageAdapterOptions {
  client: UsageClient
  assertReady(): void
  save: DocumentSaver
  now?(): number
}

/** 站点一页最多给一百条。 */
const serverPageSize = 100
/** 一段时间最多读这么多条，多了只留最近的：记录多的客户一个月有几万条，全读完站点会拦。 */
const maxRowsPerKind = 5_000
const parallelReads = 4
const scanLifetimeMs = 30_000
const maxScans = 4
/** 站点数记录条数时数到这么多就停，再多也只说这么多。 */
const serverCountLimit = 10_000
const dashboardChunkSeconds = 30 * 86_400
const maxKeysRead = 20

const sourceIds: ReadonlySet<string> = new Set<UsageSource>(['codex', 'claude-code', 'grok', 'deepseek', 'antigravity', 'canvas', 'chat', 'external-app', 'unknown'])
const billingKinds: ReadonlySet<string> = new Set<UsageBilling['kind']>(['balance', 'subscription', 'free', 'unknown'])
const outcomes: ReadonlySet<string> = new Set<UsageOutcome>(['completed', 'failed', 'refunded'])

function localMidnight(day: string): Date {
  const [year = 0, month = 1, date = 1] = day.split('-').map(Number)
  return new Date(year, month - 1, date)
}
function readDay(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || toLocalDay(localMidnight(value)) !== value) throw new TypeError('day')
  return value
}
function readObject(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('object')
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new TypeError('field')
  return value as Record<string, unknown>
}
function readSpan(value: unknown): Span {
  const { from, to } = readObject(value, ['from', 'to'])
  const span = { from: readDay(from), to: readDay(to) }
  if (span.from > span.to) throw new TypeError('span')
  return span
}
function readText(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > 256) throw new TypeError('text')
  return value.trim() || undefined
}
function readChoice<T extends string>(value: unknown, choices: ReadonlySet<string>): T | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !choices.has(value)) throw new TypeError('choice')
  return value as T
}
const filterFields = ['span', 'sourceId', 'model', 'billing', 'outcome', 'search', 'conversationId']
function readFilter(input: unknown, extra: readonly string[] = []): Filter {
  const value = readObject(input, [...filterFields, ...extra])
  return {
    span: readSpan(value.span),
    sourceId: readChoice<UsageSource>(value.sourceId, sourceIds),
    model: readText(value.model),
    billing: readChoice<UsageBilling['kind']>(value.billing, billingKinds),
    outcome: readChoice<UsageOutcome>(value.outcome, outcomes),
    search: readText(value.search)?.toLowerCase(),
    conversationId: readText(value.conversationId),
  }
}
function readInteger(value: unknown, maximum: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > maximum) throw new TypeError('integer')
  return value
}
function readRecordsQuery(input: unknown): RecordsQuery {
  const filter = readFilter(input, ['page', 'pageSize'])
  const { page, pageSize } = input as Record<string, unknown>
  return { ...filter, page: readInteger(page, 1_000_000), pageSize: readInteger(pageSize, 100) }
}

function matches(row: UsageRow, { sourceId, model, billing, outcome, search, conversationId }: Filter): boolean {
  return (sourceId === undefined || row.sourceId === sourceId)
    && (model === undefined || row.model === model)
    // 退款单独成一类，不混在“未扣费”里。
    && (billing === undefined || (row.billing.kind === billing && !(billing === 'free' && row.outcome === 'refunded')))
    && (outcome === undefined || row.outcome === outcome)
    && (search === undefined || row.requestId?.toLowerCase().includes(search) === true)
    && conversationId === undefined
}

/** 站点换线路重试时，同一个请求每失败一次就记一条。客户只发了一次：后来成了的只列成的那条，都没成的只列最后一条。 */
function dropRetries(rows: readonly UsageRow[]): UsageRow[] {
  const listed = new Set(rows.filter(({ outcome }) => outcome === 'completed').map(({ requestId }) => requestId))
  return rows.filter(({ outcome, requestId, amount }) => {
    if (outcome !== 'failed' || requestId === null || amount !== 0) return true
    if (listed.has(requestId)) return false
    listed.add(requestId)
    return true
  })
}

/** 从最早那条往回数第几条：以后再来新记录，这个数也不变。 */
function countFromOldest(records: readonly NewApiAccountUsageRecord[], older: number): NumberedRecord[] {
  return records.map((record, index) => ({ record, position: older + records.length - 1 - index }))
}

function sum(rows: readonly { amount: number }[]): number {
  return rows.reduce((total, { amount }) => total + amount, 0)
}
function addTo<Key>(totals: Map<Key, number>, key: Key, amount: number) {
  totals.set(key, (totals.get(key) ?? 0) + amount)
}
function dayOf({ occurredAt }: UsageRow): string {
  return toLocalDay(new Date(occurredAt))
}
function sumByDay(rows: readonly UsageRow[]) {
  const totals = new Map<string, number>()
  for (const row of rows) addTo(totals, dayOf(row), row.amount)
  return [...totals].map(([day, amount]) => ({ day, amount }))
}
function toSourceAmounts(totals: ReadonlyMap<UsageSource, number>) {
  return [...totals].map(([sourceId, amount]) => ({ sourceId, amount }))
}

function summarizeRows(rows: readonly UsageRow[], { from, to }: Span) {
  const sources = new Map<UsageSource, number>()
  const models = new Map<string, Map<UsageSource, number>>()
  const hourly = from === to ? Array.from({ length: 24 }, () => 0) : null
  for (const row of rows) {
    addTo(sources, row.sourceId, row.amount)
    const users = models.get(row.model) ?? new Map<UsageSource, number>()
    addTo(users, row.sourceId, row.amount)
    models.set(row.model, users)
    if (hourly) {
      const hour = new Date(row.occurredAt).getHours()
      hourly[hour] = (hourly[hour] ?? 0) + row.amount
    }
  }
  return {
    totalAmount: sum(rows),
    daily: sumByDay(rows),
    hourly,
    bySource: toSourceAmounts(sources),
    // 同一个模型几处都在用时，标用得最多的那一处。
    byModel: [...models].map(([model, users]) => ({
      model,
      sourceId: [...users].reduce((most, next) => next[1] > most[1] ? next : most)[0],
      amount: [...users.values()].reduce((total, amount) => total + amount, 0),
    })),
  }
}

/** 用量明细，只读。数字全用站点返回的，这里只分类、相加，不自己估价。 */
export function createUsageAdapter({ client, assertReady, save, now = Date.now }: UsageAdapterOptions) {
  // 读用量可能要翻几十页，不算账号工作：换账号不该等它，每一页读之前和读完都核对账号。
  const scope = createBillingScope(client, assertReady, { run: (operation) => operation() })
  const scans = new Map<string, { at: number; result: Promise<Scan> }>()
  const quotaUnits = new Map<string, Promise<number>>()
  const earliestDays = new Map<string, Promise<string | null>>()

  function accountKey({ siteId, userId, sessionRevision }: BillingLease): string {
    return JSON.stringify([siteId, userId, sessionRevision])
  }
  async function read<T>(lease: BillingLease, work: () => Promise<T>): Promise<T> {
    scope.check(lease)
    const value = await work()
    scope.check(lease)
    return value
  }
  /** 同一件事只问一次；没问成的不留着。 */
  function remember<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
    const known = cache.get(key)
    if (known) return known
    const pending = load()
    cache.set(key, pending)
    pending.catch(() => { if (cache.get(key) === pending) cache.delete(key) })
    return pending
  }

  function owner({ siteId }: BillingLease): UsageOwner {
    return { siteId, username: client.getSessionState().account?.username ?? '' }
  }
  function quotaPerUnit(lease: BillingLease): Promise<number> {
    return remember(quotaUnits, accountKey(lease), async () => {
      const { quotaPerUnit: unit } = await read(lease, () => client.getBalance())
      if (!Number.isFinite(unit) || unit <= 0) throw new Error('账号服务没有返回金额换算比例')
      return unit
    })
  }
  function spanSeconds({ from, to }: Span) {
    const end = localMidnight(to)
    end.setDate(end.getDate() + 1)
    return { startTimestamp: Math.floor(localMidnight(from).getTime() / 1000), endTimestamp: Math.min(Math.floor(end.getTime() / 1000) - 1, Math.floor(now() / 1000)) }
  }
  function spanQuery(lease: BillingLease, span: Span): NewApiAccountUsageQuery {
    return lease.siteId === 'xm'
      ? { ...spanSeconds(span), recordsOnly: true }
      : { startDate: span.from, endDate: span.to, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }
  }

  /** 从新到旧读，读满上限就停。中途换了账号，剩下的页不再问。 */
  async function readPages(lease: BillingLease, query: NewApiAccountUsageQuery) {
    const readPage = (page: number) => read(lease, () => client.getUsage({ ...query, page, pageSize: serverPageSize }))
    const first = await readPage(1)
    const pageCount = Math.ceil(Math.min(first.total, maxRowsPerKind) / serverPageSize)
    const pages = [first]
    let next = 2
    async function work() {
      while (next <= pageCount) {
        const page = next++
        pages[page - 1] = await readPage(page)
      }
    }
    await Promise.all(Array.from({ length: Math.min(parallelReads, pageCount - 1) }, work))
    return pages
  }

  /**
   * 星芒站给的编号只是这次查询里的第几条，每一类都从 1 数起，不能拿来认记录。读到一半又来了新记录，后面几页还会往后错一位，
   * 有的列两次，有的漏掉。所以不止一页的，先看最新那条是几点，再读它前一秒为止的：那以前不会再多出来，编号也就不变了。
   */
  async function readNewest(lease: BillingLease, query: NewApiAccountUsageQuery): Promise<{ records: NumberedRecord[]; truncated: boolean }> {
    if (lease.siteId !== 'xm') {
      const pages = await readPages(lease, query)
      return { records: pages.flatMap(({ records }) => records.map((record) => ({ record, position: record.id }))), truncated: pages[0]!.total > maxRowsPerKind }
    }
    const { total, records: latest } = await read(lease, () => client.getUsage({ ...query, page: 1, pageSize: serverPageSize }))
    if (total < serverPageSize && latest.length < serverPageSize) return { records: countFromOldest(latest, 0), truncated: false }
    const seconds = latest.map(({ createdAt }) => Math.floor(Date.parse(createdAt) / 1000)).filter(Number.isFinite)
    if (seconds.length === 0) throw new Error('账号服务返回的用量时间不对')
    const newest = Math.max(...seconds)
    // 整页都是同一秒的，前一秒为止会漏掉这一秒里翻页以后的，就读到这一秒为止。
    const isOneSecond = seconds.every((second) => second === newest)
    const head = isOneSecond ? [] : latest.filter(({ createdAt }) => Math.floor(Date.parse(createdAt) / 1000) === newest)
    const settled = { ...query, endTimestamp: isOneSecond ? newest : newest - 1 }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const pages = await readPages(lease, settled)
      const settledTotal = pages[0]!.total
      // 总数还在变，说明有记录晚到，可能漏了一条。再读一遍，还不行就当没读到，不给客户看少算的数。
      if (pages.some((page) => page.total !== settledTotal)) continue
      const settledRecords = pages.flatMap(({ records }) => records.map((record) => ({ record, position: settledTotal - record.id })))
      return { records: [...countFromOldest(head, settledTotal), ...settledRecords].slice(0, maxRowsPerKind), truncated: head.length + settledTotal > maxRowsPerKind }
    }
    throw new Error('读用量的时候记录一直在变')
  }

  async function scan(lease: BillingLease, span: Span): Promise<Scan> {
    const unit = await quotaPerUnit(lease)
    const query = spanQuery(lease, span)
    const kinds = lease.siteId === 'xm' ? Object.values(usageLogTypes).map((type) => ({ ...query, type })) : [query]
    const parts = await Promise.all(kinds.map((kind) => readNewest(lease, kind)))
    const who = owner(lease)
    // 哪一类没读完，就从它读到的最早那一刻算起；更早的别的几类也不列，免得只剩出错和退款。
    const oldestRead = parts.filter(({ truncated }) => truncated).map(({ records }) => records.at(-1)?.record.createdAt ?? '')
    const coveredFrom = oldestRead.length ? oldestRead.reduce((latest, at) => at > latest ? at : latest) : null
    const rows = new Map<string, { row: UsageRow; position: number }>()
    for (const { record, position } of parts.flatMap(({ records }) => records)) {
      const row = toUsageRow(record, who, unit)
      if (!row || (coveredFrom !== null && row.occurredAt < coveredFrom)) continue
      const recordId = `${record.type}-${position}`
      rows.set(recordId, { row: { ...row, recordId }, position })
    }
    const sorted = [...rows.values()]
      .sort((left, right) => right.row.occurredAt.localeCompare(left.row.occurredAt) || right.position - left.position)
      .map(({ row }) => row)
    return {
      rows: dropRetries(sorted),
      coveredFrom,
    }
  }
  /** 概览、翻页、换筛选用的是同一段时间的同一份，半分钟内不重新读。 */
  function getScan(lease: BillingLease, span: Span): Promise<Scan> {
    const key = `${accountKey(lease)}${span.from}${span.to}`
    const known = scans.get(key)
    if (known && now() - known.at < scanLifetimeMs) return known.result
    const entry = { at: now(), result: scan(lease, span) }
    scans.delete(key)
    scans.set(key, entry)
    for (const oldest of scans.keys()) {
      if (scans.size <= maxScans) break
      scans.delete(oldest)
    }
    entry.result.catch(() => { if (scans.get(key) === entry) scans.delete(key) })
    return entry.result
  }

  function getEarliestDay(lease: BillingLease): Promise<string | null> {
    return remember(earliestDays, accountKey(lease), async () => {
      // 只有失败或退款的账号也算用过，三种都要问；不带种类去问会把充值那些记录也算进来。
      const queries: NewApiAccountUsageQuery[] = lease.siteId === 'xm'
        ? Object.values(usageLogTypes).map((type) => ({ type, recordsOnly: true }))
        : [spanQuery(lease, { from: '2020-01-01', to: toLocalDay(new Date(now())) })]
      const times = (await Promise.all(queries.map((query) => readOldestTime(lease, query)))).filter((at) => at !== null)
      return times.length ? toLocalDay(new Date(Math.min(...times))) : null
    })
  }
  async function readOldestTime(lease: BillingLease, query: NewApiAccountUsageQuery): Promise<number | null> {
    const { total } = await read(lease, () => client.getUsage({ ...query, page: 1, pageSize: 1 }))
    if (total === 0) return null
    const { records: [oldest] } = await read(lease, () => client.getUsage({ ...query, page: total, pageSize: 1 }))
    const at = Date.parse(oldest?.createdAt ?? '')
    if (!Number.isFinite(at)) throw new Error('账号服务返回的用量时间不对')
    if (total < serverCountLimit) return at
    // 条数到顶时翻到的不是最早那条，至少让客户能选到九十天前。
    const recent = new Date(now())
    recent.setDate(recent.getDate() - 89)
    return Math.min(at, recent.getTime())
  }

  /**
   * 一段里的行数超过客户端肯收的上限，多出来的会被丢掉，加起来就少算。对半拆开再问，直到收得全；
   * 统计按整点记，所以只在整点拆，拆到一小时还收不全就当没读到，不报偏少的数。
   */
  async function readWholeDashboard(lease: BillingLease, startTimestamp: number, endTimestamp: number): Promise<NewApiAccountDashboardData[]> {
    const data = await read(lease, () => client.getDashboard({ startTimestamp, endTimestamp, hourly: true }))
    if (!data.discardedCount) return [data]
    const middle = Math.floor((startTimestamp + endTimestamp + 1) / 2 / 3_600) * 3_600
    if (middle <= startTimestamp || endTimestamp - startTimestamp < 3_600) throw new Error('账号服务返回的用量统计不完整')
    return [...await readWholeDashboard(lease, startTimestamp, middle - 1), ...await readWholeDashboard(lease, middle, endTimestamp)]
  }

  /** 记录多到列不全时，总数改问站点自己的统计，不拿列出来的那部分当全部。 */
  async function summarizeFromServer(lease: BillingLease, span: Span) {
    const unit = await quotaPerUnit(lease)
    const { startTimestamp, endTimestamp } = spanSeconds(span)
    const days = new Map<string, number>()
    const models = new Map<string, number>()
    const hourly = span.from === span.to ? Array.from({ length: 24 }, () => 0) : null
    for (let start = startTimestamp; start <= endTimestamp; start += dashboardChunkSeconds) {
      for (const { buckets, models: totals } of await readWholeDashboard(lease, start, Math.min(start + dashboardChunkSeconds - 1, endTimestamp))) {
        for (const { timestamp, quota } of buckets) {
          const at = new Date(timestamp * 1000)
          addTo(days, toLocalDay(at), quota / unit)
          if (hourly) hourly[at.getHours()] = (hourly[at.getHours()] ?? 0) + quota / unit
        }
        for (const { model, quota } of totals) addTo(models, model, quota / unit)
      }
    }
    const totalAmount = [...days.values()].reduce((total, amount) => total + amount, 0)
    const sources = new Map<UsageSource, number>()
    const { keys } = await read(lease, () => client.listKeys({ page: 1, pageSize: 100 }))
    const used = keys.filter(({ usedQuota }) => usedQuota > 0).sort((left, right) => right.usedQuota - left.usedQuota).slice(0, maxKeysRead)
    const who = owner(lease)
    for (const { name, group } of new Map(used.map((key) => [key.name, key])).values()) {
      const { stats } = await read(lease, () => client.getUsage({ startTimestamp, endTimestamp, tokenName: name, type: usageLogTypes.completed, statsOnly: true }))
      if (stats.quota > 0) addTo(sources, resolveUsageSource(name, group, who), stats.quota / unit)
    }
    // 密钥删掉以后花过的钱还在账上，归不到哪一家，照实写成未知来源。
    const rest = totalAmount - [...sources.values()].reduce((total, amount) => total + amount, 0)
    if (rest > .005) addTo(sources, 'unknown', rest)
    return {
      totalAmount,
      daily: [...days].map(([day, amount]) => ({ day, amount })),
      hourly,
      bySource: toSourceAmounts(sources),
      byModel: [...models].map(([model, amount]) => ({ model, sourceId: modelSource(model), amount })),
    }
  }

  async function run<T>(read: (lease: BillingLease) => Promise<T>): Promise<Result<T>> {
    let failure: unknown
    const result = await scope.run(async (lease) => {
      try { return await read(lease) } catch (error) { failure = error; throw error }
    }, true)
    if (result.ok) return result
    const mapped = failure instanceof DocumentSaveError && result.error.code === 'SERVER_ERROR' ? 'SAVE_FAILED' : result.error.code
    const code: Code = mapped in messages ? mapped as Code : 'SERVER_ERROR'
    return { ok: false, error: { code, customerMessage: messages[code], retryable: code === 'NETWORK_ERROR' || code === 'SERVER_ERROR' } }
  }

  const service = {
    getOverview: (query: unknown) => run(async (lease) => {
      const span = parseBilling(() => readSpan(readObject(query, ['span']).span))
      const [earliestDay, { rows, coveredFrom }] = await Promise.all([getEarliestDay(lease), getScan(lease, span)])
      const fromServer = coveredFrom !== null && lease.siteId === 'xm'
      return {
        capabilities: { siteId: lease.siteId, currency: 'USD' as const, supportsConversations: false },
        earliestDay: earliestDay ?? (rows.length ? dayOf(rows[rows.length - 1]!) : null),
        ...(fromServer ? await summarizeFromServer(lease, span) : summarizeRows(rows, span)),
        coveredFrom: fromServer ? null : coveredFrom,
      }
    }),
    listRequests: (query: unknown) => run(async (lease) => {
      const filter = parseBilling(() => readRecordsQuery(query))
      const { rows: all, coveredFrom } = await getScan(lease, filter.span)
      const rows = all.filter((row) => matches(row, filter))
      const start = (filter.page - 1) * filter.pageSize
      const requests = rows.slice(start, start + filter.pageSize)
      const days = new Set(requests.map(dayOf))
      return {
        page: filter.page,
        pageSize: filter.pageSize,
        total: rows.length,
        totalAmount: sum(rows),
        conversationCount: null,
        requestCount: rows.length,
        imageCount: rows.reduce((total, { imageCount }) => total + (imageCount ?? 0), 0),
        dayTotals: sumByDay(rows).filter(({ day }) => days.has(day)),
        coveredFrom,
        requests,
      }
    }),
    /** 对话服务记下每一轮的请求编号以前，只能按请求列。 */
    listConversations: () => run<never>(async () => rejectBilling('UNSUPPORTED')),
    exportRecords: (query: unknown) => run(async (lease) => {
      const filter = parseBilling(() => readFilter(query))
      const { rows: all } = await getScan(lease, filter.span)
      const rows = all.filter((row) => matches(row, filter))
      const { from, to } = filter.span
      const fileName = await save({
        defaultName: `用量明细 ${from === to ? from : `${from} 至 ${to}`}`,
        extension: 'csv',
        typeLabel: '用量明细',
        content: Buffer.from(buildUsageCsv(rows), 'utf8'),
      }, () => scope.check(lease))
      return fileName === null
        ? { saved: false as const, reason: 'canceled' as const }
        : { saved: true as const, fileName, rowCount: rows.length }
    }),
    subscribe(listener: (event: UsageEvent) => void) {
      return scope.subscribe((event) => { if (event.type === 'account-scope-reset') listener(event) })
    },
  }

  function forget() {
    scans.clear()
    quotaUnits.clear()
    earliestDays.clear()
  }
  return {
    service,
    /** 换账号、登录、退出时由宿主调。 */
    resetForAccountSwitch() { forget(); scope.reset() },
    dispose() { forget(); scope.dispose() },
  }
}

/** 只用来给模型配图标，不拿来算哪一家花了多少。 */
function modelSource(model: string): UsageSource {
  if (/^claude/i.test(model)) return 'claude-code'
  if (/image|banana|seedream|video|sora|veo|kling|seedance/i.test(model)) return 'canvas'
  if (/^(?:gpt|codex|o\d)/i.test(model)) return 'codex'
  if (/^grok/i.test(model)) return 'grok'
  if (/^deepseek/i.test(model)) return 'deepseek'
  if (/^gemini/i.test(model)) return 'antigravity'
  return 'unknown'
}
