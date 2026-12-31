import { isDeepStrictEqual } from 'node:util'
import type { NewApiAccountDashboardData, NewApiAccountUsagePage, NewApiAccountUsageQuery, NewApiAccountUsageRecord } from '../new-api-client'
import { createPendingActions } from '../pending-actions'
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
interface LocalRange extends Span { timezone: string; startTimestamp: number; endTimestamp: number }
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

interface UsagePart { records: NewApiAccountUsageRecord[]; truncated: boolean }

interface Scan {
  rows: readonly UsageRow[]
  coveredFrom: string | null
  observedQuota: ReadonlyMap<string, number>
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
const hourSeconds = 3_600
const dashboardChunkSeconds = 30 * 86_400
const maxKeysRead = 20
const maxBoundaryModels = 20

const sourceIds: ReadonlySet<string> = new Set<UsageSource>(['codex', 'claude-code', 'grok', 'deepseek', 'antigravity', 'canvas', 'chat', 'external-app', 'unknown'])
const billingKinds: ReadonlySet<string> = new Set<UsageBilling['kind']>(['balance', 'subscription', 'free', 'unknown'])
const outcomes: ReadonlySet<string> = new Set<UsageOutcome>(['completed', 'failed', 'refunded'])

function localMidnight(day: string): Date {
  const [year = 0, month = 1, date = 1] = day.split('-').map(Number)
  return new Date(year, month - 1, date)
}
// 同一个日历日期在两个时区是不同的查询。缓存和请求共用这一次算出的边界。
function localRange({ from, to }: Span): LocalRange {
  const end = localMidnight(to)
  end.setDate(end.getDate() + 1)
  return {
    from, to, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    startTimestamp: Math.floor(localMidnight(from).getTime() / 1000),
    endTimestamp: Math.floor(end.getTime() / 1000) - 1,
  }
}
function checkRange(range: LocalRange) {
  if (!isDeepStrictEqual(range, localRange(range))) throw new Error('本地时间范围已变化，请重新查询。')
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

/** 星芒站每次查询都从 1 编号，总数也会封顶。按写入顺序从旧到新数同一秒的同号记录，换日期或刷新后仍能展开原来那笔。 */
function xmRecordId(record: NewApiAccountUsageRecord, occurrences: Map<string, number>, uncertainScan?: number): string {
  const key = JSON.stringify([record.type, record.requestId, record.createdAt])
  const number = (occurrences.get(key) ?? 0) + 1
  occurrences.set(key, number)
  return uncertainScan === undefined ? `${key}-${number}` : `${key}-${number}@${uncertainScan}`
}

function isCompletePage(page: NewApiAccountUsagePage, index: number, total: number, type: number | undefined): boolean {
  if (!Number.isSafeInteger(total) || total < 0 || page.total !== total || page.page !== index + 1) return false
  if (page.records.some((record) => record.type !== type || !Number.isFinite(Date.parse(record.createdAt)))) return false
  // 计数后又来了一笔，但连第一页都没装满，新旧记录都在。反过来，少于应有的条数绝不能当成读齐。
  if (index === 0 && page.records.length < serverPageSize) return page.records.length >= total
  return page.records.length === Math.min(serverPageSize, total - index * serverPageSize)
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
// 看板按 UTC 整点分段，概览还会按本地整点（多日时只按午夜）切开同一段。
function quotaSegment(at: Date, hourly: boolean): string {
  return `${Math.floor(at.getTime() / (hourSeconds * 1000))}:${hourly ? at.getHours() : at.getDate()}`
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
  const exportOnce = createPendingActions()
  const scans = new Map<string, { at: number; result: Promise<Scan> }>()
  let scanSequence = 0
  const quotaUnits = new Map<string, Promise<number>>()
  const oldestTimes = new Map<string, Promise<number | null>>()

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
  function spanQuery(lease: BillingLease, { from, to, timezone, startTimestamp, endTimestamp }: LocalRange): NewApiAccountUsageQuery {
    return lease.siteId === 'xm'
      ? { startTimestamp, endTimestamp, recordsOnly: true }
      : { startDate: from, endDate: to, timezone }
  }

  function readPage(lease: BillingLease, query: NewApiAccountUsageQuery, page = 1) {
    return read(lease, () => client.getUsage({ ...query, page, pageSize: serverPageSize }))
  }

  /** 从新到旧读，读满上限就停。中途换了账号，剩下的页不再问。 */
  async function readPages(lease: BillingLease, query: NewApiAccountUsageQuery, first: NewApiAccountUsagePage, limit: number) {
    const pageCount = Math.ceil(Math.min(first.total, limit) / serverPageSize)
    const pages = [first]
    if (pageCount <= 1) return pages
    let next = 2
    async function work() {
      while (next <= pageCount) {
        const page = next++
        pages[page - 1] = await readPage(lease, query, page)
      }
    }
    await Promise.all(Array.from({ length: Math.min(parallelReads, pageCount - 1) }, work))
    return pages
  }

  // 写入顺序和时间相差很远时，补读范围本身也可能达到站点的计数上限。按秒二分找出第 limit 笔
  // 所在的那一秒：更晚的全取，同一秒的按站点顺序取到够为止。比较的 limit 最多 5,000，计数封顶不影响判断。
  async function readXmBySecond(lease: BillingLease, query: NewApiAccountUsageQuery, limit: number, low: number, high: number): Promise<NewApiAccountUsageRecord[] | null> {
    let later: NewApiAccountUsagePage | undefined
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      const page = await readPage(lease, { ...query, startTimestamp: middle })
      if (!isCompletePage(page, 0, page.total, query.type)) return null
      if (Math.max(page.total, page.records.length) >= limit) low = middle
      else {
        high = middle - 1
        later = page
      }
    }
    const newer = later ? (await readXmRange(lease, { ...query, startTimestamp: low + 1 }, limit, later))?.records : []
    if (!newer || newer.length >= limit) return null
    const same = await readXmRange(lease, { ...query, startTimestamp: low, endTimestamp: low }, limit - newer.length)
    if (!same || newer.length + same.records.length !== limit) return null
    return [...newer, ...same.records]
  }

  // 站点按写入顺序翻页，末页以外也可能有时间更晚的记录。只查比入选末笔更新的那段。
  // 已读过的在这段里仍排在最前面，直接从第一笔没读过的位置往后补。同秒时先写的排在后面，不会挤进来。
  async function keepNewestXmRows(lease: BillingLease, query: NewApiAccountUsageQuery, records: NewApiAccountUsageRecord[], limit: number) {
    const boundary = records[limit - 1]!.createdAt
    const startTimestamp = Math.floor(Date.parse(boundary) / 1000) + 1
    if (query.endTimestamp === undefined || startTimestamp > query.endTimestamp) return records
    const seen = records.findIndex((record) => record.createdAt === boundary)
    const newer = { ...query, startTimestamp }
    const index = Math.floor(seen / serverPageSize)
    const first = await readPage(lease, newer, index + 1)
    if (first.total < seen || !isCompletePage(first, index, first.total, query.type)) return null
    if (first.total >= limit && first.total - seen > serverPageSize) return readXmBySecond(lease, query, limit, startTimestamp, query.endTimestamp)
    const missing = first.records.slice(seen % serverPageSize)
    for (let i = index + 1; i * serverPageSize < first.total; i += 1) {
      const page = await readPage(lease, newer, i + 1)
      if (!isCompletePage(page, i, first.total, query.type)) return null
      missing.push(...page.records)
    }
    if (!missing.length) return records
    return [...records, ...missing].sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  }

  async function readXmRange(lease: BillingLease, query: NewApiAccountUsageQuery, limit: number, initial?: NewApiAccountUsagePage, seen = { total: 0 }) {
    const first = initial ?? await readPage(lease, query)
    // 同一段重查时，哪怕上一次缺行或只在回查时见过更大的总数，也不能把更旧的一页当成齐了。
    const available = Math.max(first.total, first.records.length)
    if (available < seen.total) return null
    seen.total = available
    if (!isCompletePage(first, 0, first.total, query.type)) return null
    const pages = await readPages(lease, query, first, limit)
    for (const page of pages) seen.total = Math.max(seen.total, page.total)
    if (pages.some((page, index) => index > 0 && !isCompletePage(page, index, first.total, query.type))) return null
    const records = pages.flatMap((page) => page.records)
    const total = Math.max(first.total, records.length)
    records.sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    const newest = limit > 0 && total > records.length ? await keepNewestXmRows(lease, query, records, limit) : records
    if (!newest) return null
    // 站点先计数再取页。两步之间写入会把旧记录挤到下一页，哪怕每页总数都一样。刚好一整页也要回头核对。
    if (first.records.length === serverPageSize) {
      const check = await readPage(lease, query)
      seen.total = Math.max(seen.total, check.total, check.records.length)
      if (check.total !== first.total || !isDeepStrictEqual(check.records, first.records)) return null
    }
    return { records: newest.slice(0, limit), truncated: total > limit, total }
  }

  async function readNewest(lease: BillingLease, query: NewApiAccountUsageQuery): Promise<UsagePart> {
    const first = await readPage(lease, query)
    if (lease.siteId !== 'xm') {
      const pages = await readPages(lease, query, first, maxRowsPerKind)
      return { records: pages.flatMap((page) => page.records), truncated: first.total > maxRowsPerKind }
    }
    // 站点先记时间再写入，第一页不一定收齐了最新那一秒。按站点的时间把最近一分钟单独读，避免新用量让旧页反复失效。
    const newest = Math.max(...first.records.map((record) => Date.parse(record.createdAt)))
    const cut = Math.floor(newest / 1000) - 60
    const split = first.records.length === serverPageSize && Number.isFinite(cut) && cut >= (query.startTimestamp ?? 0)
    const unsplit = { total: 0 }
    let seenRecent = first.records.filter((record) => Date.parse(record.createdAt) / 1000 > cut).length
    let seenOlder = first.records.length - seenRecent
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (!split) {
        const part = await readXmRange(lease, query, maxRowsPerKind, attempt === 0 ? first : undefined, unsplit)
        if (part) return part
        continue
      }
      // 两段各自页数正确也可能拿到更早的快照。已经见过的记录只会增加，分段和合计都不能变少。
      const recent = await readXmRange(lease, { ...query, startTimestamp: cut + 1 }, maxRowsPerKind)
      if (!recent || recent.total < seenRecent) continue
      if (recent.truncated) return recent
      seenRecent = recent.total
      const older = await readXmRange(lease, { ...query, endTimestamp: cut }, maxRowsPerKind - recent.records.length)
      if (!older || older.total < seenOlder) continue
      seenOlder = older.total
      if (recent.total + older.total < first.total) continue
      return { records: [...recent.records, ...older.records], truncated: older.truncated }
    }
    throw new Error('读用量的时候记录一直在变')
  }

  async function scan(lease: BillingLease, span: LocalRange): Promise<Scan> {
    const unit = await quotaPerUnit(lease)
    const query = spanQuery(lease, span)
    const kinds = lease.siteId === 'xm' ? Object.values(usageLogTypes).map((type) => ({ ...query, type })) : [query]
    const parts = await Promise.all(kinds.map((kind) => readNewest(lease, kind)))
    checkRange(span)
    const who = owner(lease)
    // 哪一类没读完，就从它读到的最早那一刻算起；更早的别的几类也不列，免得只剩出错和退款。
    const oldestRead = parts.filter(({ truncated }) => truncated).map(({ records }) => records.at(-1)?.createdAt ?? '')
    const coveredFrom = oldestRead.length ? oldestRead.reduce((latest, at) => at > latest ? at : latest) : null
    const rows = new Map<string, { row: UsageRow; position: number }>()
    const observedQuota = new Map<string, number>()
    const scanId = ++scanSequence
    for (const { records, truncated } of parts) {
      const occurrences = new Map<string, number>()
      // 末秒可能只读到一部分。没有请求号时，刷新后的第一笔未必还是原来那笔，只允许在同一份清单里定位。
      const boundary = truncated ? records.at(-1)?.createdAt : undefined
      const ordered = lease.siteId === 'xm' ? records.slice().reverse() : records
      for (const [index, record] of ordered.entries()) {
        // 截断前读到的成功明细也要对账。用站点原始单位比较，避免换算后的浮点误差。
        if (coveredFrom !== null && lease.siteId === 'xm' && record.type === usageLogTypes.completed) {
          addTo(observedQuota, quotaSegment(new Date(record.createdAt), span.from === span.to), record.quota)
        }
        const row = toUsageRow(record, who, unit)
        if (!row || (coveredFrom !== null && row.occurredAt < coveredFrom)) continue
        const uncertain = !record.requestId && record.createdAt === boundary
        const recordId = lease.siteId === 'xm' ? xmRecordId(record, occurrences, uncertain ? scanId : undefined) : `${record.type}-${record.id}`
        rows.set(recordId, { row: { ...row, recordId }, position: lease.siteId === 'xm' ? index : record.id })
      }
    }
    const sorted = [...rows.values()]
      .sort((left, right) => right.row.occurredAt.localeCompare(left.row.occurredAt) || right.position - left.position)
      .map(({ row }) => row)
    return {
      rows: dropRetries(sorted),
      coveredFrom,
      observedQuota,
    }
  }
  /** 概览、翻页、换筛选用的是同一段时间的同一份，半分钟内不重新读。 */
  function getScan(lease: BillingLease, span: LocalRange): Promise<Scan> {
    const key = JSON.stringify([accountKey(lease), span])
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

  function getOldestTime(lease: BillingLease, timezone: string): Promise<number | null> {
    // 只缓存时间戳，避免读取途中切换时区，把另一个时区的日期写进缓存。
    const key = lease.siteId === 'xm' ? accountKey(lease) : JSON.stringify([accountKey(lease), timezone])
    return remember(oldestTimes, key, async () => {
      // 只有失败或退款的账号也算用过，三种都要问；不带种类去问会把充值那些记录也算进来。
      const queries: NewApiAccountUsageQuery[] = lease.siteId === 'xm'
        ? Object.values(usageLogTypes).map((type) => ({ type, recordsOnly: true }))
        : [{ startDate: '2020-01-01', endDate: toLocalDay(new Date(now())), timezone }]
      const times = (await Promise.all(queries.map((query) => readOldestTime(lease, query)))).filter((at) => at !== null)
      return times.length ? Math.min(...times) : null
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

  async function rangeQuota(lease: BillingLease, startTimestamp: number, endTimestamp: number, modelName?: string) {
    const { stats } = await read(lease, () => client.getUsage({
      type: usageLogTypes.completed, statsOnly: true, startTimestamp, endTimestamp, modelName,
    }))
    if (!Number.isFinite(stats.quota) || stats.quota < 0) throw new Error('用量统计无效')
    return stats.quota
  }

  /** 记录多到列不全时，总数改问站点自己的统计，不拿列出来的那部分当全部。 */
  async function summarizeFromServer(lease: BillingLease, span: LocalRange, observedQuota: ReadonlyMap<string, number>) {
    const unit = await quotaPerUnit(lease)
    // 与明细用同一段完整的本地日期。电脑时钟慢时，截到当前秒会漏掉站点已记入的整点用量。
    const { startTimestamp, endTimestamp } = span
    const days = new Map<string, number>()
    const models = new Map<string, number>()
    const hourly = span.from === span.to ? Array.from({ length: 24 }, () => 0) : null
    const outstanding = new Map(observedQuota)

    function addUsage(at: Date, quota: number) {
      const segment = quotaSegment(at, hourly !== null)
      if (outstanding.has(segment)) addTo(outstanding, segment, -quota)
      addTo(days, toLocalDay(at), quota / unit)
      if (hourly) hourly[at.getHours()] = (hourly[at.getHours()] ?? 0) + quota / unit
    }

    // 看板只有 UTC 整点。首尾不足一小时的部分按明细重算，模型占比也不能从整小时按比例猜。
    async function addPartialHour(start: number, end: number) {
      const query = { type: usageLogTypes.completed, recordsOnly: true, startTimestamp: start, endTimestamp: end }
      const first = await readPage(lease, query)
      if (!isCompletePage(first, 0, first.total, query.type)) throw new Error('跨日用量明细不完整')
      if (first.records.length < serverPageSize) {
        for (const record of first.records) {
          addUsage(new Date(record.createdAt), record.quota)
          addTo(models, record.modelName.trim().slice(0, 128) || '未知模型', record.quota / unit)
        }
        return
      }
      // 高峰时半小时也可能超过明细上限。整点看板只用来找模型名，逐个查实际区间并与同一区间的合计对账。
      const [hour] = await readWholeDashboard(lease, Math.floor(start / hourSeconds) * hourSeconds, end)
      if (!hour || hour.models.length > maxBoundaryModels) throw new Error('无法核对跨日用量')
      const total = await rangeQuota(lease, start, end)
      // 最早一段可能已在最近五千条以外，补读的这一页也是合计的下限。
      if (total < first.records.reduce((sum, record) => sum + record.quota, 0)) throw new Error('用量统计与明细不一致')
      let checked = 0
      for (const { model } of hour.models) {
        const quota = await rangeQuota(lease, start, end, model)
        checked += quota
        if (quota) addTo(models, model, quota / unit)
      }
      if (checked !== total) throw new Error('跨日用量合计不一致')
      addUsage(new Date(start * 1000), total)
    }

    const firstHour = Math.ceil(startTimestamp / hourSeconds) * hourSeconds
    const afterHours = Math.floor((endTimestamp + 1) / hourSeconds) * hourSeconds
    if (startTimestamp < firstHour) await addPartialHour(startTimestamp, firstHour - 1)
    for (let start = firstHour; start < afterHours; start += dashboardChunkSeconds) {
      for (const { buckets } of await readWholeDashboard(lease, start, Math.min(start + dashboardChunkSeconds - 1, endTimestamp))) {
        for (const { timestamp, quota, models: breakdown } of buckets) {
          if (timestamp >= afterHours) continue
          for (const [model, metric] of Object.entries(breakdown)) addTo(models, model, metric.quota / unit)
          const at = new Date(timestamp * 1000)
          // 同一整小时在所选范围内，但可能横跨两个本地日期或两个小时格。只补查分界线前的实际用量。
          if (quota > 0 && at.getMinutes() !== 0 && (hourly || at.getHours() === 23)) {
            const boundary = timestamp + (60 - at.getMinutes()) * 60
            const before = await rangeQuota(lease, timestamp, boundary - 1)
            if (before > quota) throw new Error('用量统计与明细不一致')
            if (before) addUsage(at, before)
            if (quota > before) addUsage(new Date(boundary * 1000), quota - before)
          } else {
            addUsage(at, quota)
          }
        }
      }
    }
    if (afterHours <= endTimestamp) await addPartialHour(afterHours, endTimestamp)
    if ([...outstanding.values()].some((quota) => quota > 0)) throw new Error('用量统计与明细不一致')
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

  async function saveRecords(lease: BillingLease, filter: Filter) {
    const range = localRange(filter.span)
    function canSave() {
      scope.check(lease)
      checkRange(range)
    }
    const { rows: all } = await getScan(lease, range)
    canSave()
    const rows = all.filter((row) => matches(row, filter))
    const { from, to } = filter.span
    const fileName = await save({
      defaultName: `用量明细 ${from === to ? from : `${from} 至 ${to}`}`,
      extension: 'csv',
      typeLabel: '用量明细',
      content: Buffer.from(buildUsageCsv(rows), 'utf8'),
    }, canSave)
    return fileName === null
      ? { saved: false as const, reason: 'canceled' as const }
      : { saved: true as const, fileName, rowCount: rows.length }
  }

  const service = {
    getOverview: (query: unknown) => run(async (lease) => {
      const span = localRange(parseBilling(() => readSpan(readObject(query, ['span']).span)))
      // 日历只能选到今天。主进程也要守住上限，避免向未来逐月请求站点统计。
      if (lease.siteId === 'xm' && span.to > toLocalDay(new Date(now()))) rejectBilling('INVALID_INPUT')
      const [oldest, { rows, coveredFrom, observedQuota }] = await Promise.all([getOldestTime(lease, span.timezone), getScan(lease, span)])
      const fromServer = coveredFrom !== null && lease.siteId === 'xm'
      const totals = fromServer ? await summarizeFromServer(lease, span, observedQuota) : summarizeRows(rows, span)
      checkRange(span)
      return {
        capabilities: { siteId: lease.siteId, currency: 'USD' as const, supportsConversations: false },
        earliestDay: oldest !== null ? toLocalDay(new Date(oldest)) : (rows.length ? dayOf(rows[rows.length - 1]!) : null),
        ...totals,
        coveredFrom: fromServer ? null : coveredFrom,
      }
    }),
    listRequests: (query: unknown) => run(async (lease) => {
      const filter = parseBilling(() => readRecordsQuery(query))
      const range = localRange(filter.span)
      const { rows: all, coveredFrom } = await getScan(lease, range)
      checkRange(range)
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
    async exportRecords(query: unknown) {
      const result = await run(async (lease) => {
        const filter = parseBilling(() => readFilter(query))
        return exportOnce(accountKey(lease), () => saveRecords(lease, filter), () => null)
      })
      if (!result.ok) return result
      if (result.data === null) {
        return { ok: false as const, error: { code: 'RATE_LIMITED' as const, customerMessage: '正在导出用量明细，请稍等。', retryable: false } }
      }
      return { ok: true as const, data: result.data }
    },
    subscribe(listener: (event: UsageEvent) => void) {
      return scope.subscribe((event) => { if (event.type === 'account-scope-reset') listener(event) })
    },
  }

  function forget() {
    scans.clear()
    quotaUnits.clear()
    oldestTimes.clear()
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
