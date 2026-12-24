import { staleAccountMessage } from '../../../electron/account-work-gate'
import { isRecord } from '../../../electron/input-guards'
import type { AccountSessionState } from '../../../electron/ipc-contract'
import { accountScope } from '../../../src/renderer-v2/account-context'
import { pageSize, type UsageDays } from '../panel/wallet/state'
import { hasWorkbenchAccess } from './access'
import type { OrcaRealm } from './realm'
import { readUsageLedger, type UsageLedger, type UsageLedgerRow, type UsageTool } from './usage-ledger'

type Tool = Exclude<UsageTool, 'other'>
type TokenCounts = Record<Tool, number>

export interface MeterReader {
  meter(refresh: boolean): Promise<{ balance: number | null; tokens: TokenCounts | null; partial: boolean; at: number }>
  usage(params: unknown): Promise<{
    at: number
    partial: boolean
    total: number
    page: number
    pageSize: number
    rows: Array<Omit<UsageLedgerRow, 'quota'> & { cost: number | null }>
  }>
  invalidate(): void
  dispose(): void
}

interface UsageParams {
  tool: Tool | 'overview'
  days: UsageDays
  page: number
  refresh: boolean
}

interface Billing {
  amount: number | null
  unit: number | null
}

interface Cached<T> {
  started: number
  promise: Promise<T | null>
  finished?: number
  failed?: boolean
}

interface DayCache {
  owner: string
  midnight: number
  balance?: Cached<Billing>
  ledgers: Map<UsageDays, Cached<UsageLedger>>
}

const cacheMs = 60_000
const balanceRefreshMs = 1_000
const ledgerRefreshMs = 5_000
const invalidParams = '用量查询参数无效。'

function parseParams(value: unknown): UsageParams {
  if (!isRecord(value) || Reflect.ownKeys(value).length !== 4
    || !['tool', 'days', 'page', 'refresh'].every((key) => Object.hasOwn(value, key))) throw new Error(invalidParams)
  const { tool, days, page, refresh } = value
  if ((tool !== 'overview' && tool !== 'claude' && tool !== 'codex' && tool !== 'antigravity' && tool !== 'grok')
    || (days !== 1 && days !== 7 && days !== 30)
    || typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 || page > 1_000_000
    || typeof refresh !== 'boolean') throw new Error(invalidParams)
  return { tool, days, page, refresh }
}

function midnight(at: number): number {
  const day = new Date(at)
  return day.setHours(0, 0, 0, 0)
}

// The footer and every tool tab share one in-flight read per period. The
// throttle starts at completion, so a slow server cannot cause back-to-back scans.
function reuse<T>(previous: Cached<T> | undefined, refresh: boolean, minimumMs: number, load: () => Promise<T>): Cached<T> {
  if (previous) {
    if (previous.finished === undefined) return previous
    const age = Date.now() - previous.finished
    if (age >= 0 && age < (refresh || previous.failed ? minimumMs : cacheMs)) return previous
  }
  const entry: Cached<T> = {
    started: Date.now(),
    promise: Promise.resolve().then(load).catch(() => null).then((value) => {
      entry.finished = Date.now()
      entry.failed = value === null
      return value
    }),
  }
  return entry
}

function totals(ledger: UsageLedger | null): TokenCounts | null {
  if (!ledger) return null
  const result: TokenCounts = { claude: 0, codex: 0, antigravity: 0, grok: 0 }
  for (const row of ledger.rows) {
    if (row.failed || row.tool === 'other') continue
    const value = result[row.tool] + row.input + row.output
    if (!Number.isSafeInteger(value)) return null
    result[row.tool] = value
  }
  return result
}

function detail(row: UsageLedgerRow, unit: number | null) {
  const { tool, time, model, input, output, cache, failed } = row
  const cost = unit === null ? null : row.quota / unit
  return { tool, time, model, input, output, cache, cost: Number.isFinite(cost) ? cost : null, failed }
}

export function createMeter(realm: OrcaRealm, changed: () => void): MeterReader {
  const service = realm.accountService
  let closed = false
  let cache: DayCache | undefined

  function identity(session: AccountSessionState = service.getSessionState()): string | null {
    if (!hasWorkbenchAccess(session) || !session.account || !Number.isSafeInteger(session.account.userId) || session.account.userId < 1) return null
    // The realm advances this for a login/logout/switch, including A → B → A,
    // while a silent renewal for the same login retains it.
    const revision = service.getSessionRevision?.()
    if (revision === undefined || !Number.isSafeInteger(revision) || revision < 0) return null
    return accountScope(session) + ':' + revision
  }

  let notified = identity()
  function invalidate() {
    if (closed) return
    const next = identity()
    if (notified === next) return
    notified = next
    if (cache?.owner !== next) cache = undefined
    changed()
  }

  async function read<T>(days: UsageDays, refresh: boolean, render: (balance: Billing | null, ledger: UsageLedger | null, at: number) => T): Promise<T> {
    if (closed) throw new Error('工作台已关闭。')
    const initial = identity()
    try {
      await realm.accountSessionReady
      realm.realmAccounts.assertReady()
    } catch {
      throw new Error('账号尚未准备好，请稍后重试。')
    }
    if (closed) throw new Error('工作台已关闭。')
    const session = service.getSessionState()
    const owner = identity(session)
    if (!owner) throw new Error('请先登录星芒账号。')
    if (initial !== null && initial !== owner) throw new Error(staleAccountMessage)
    const at = Date.now()
    const day = midnight(at)
    if (cache?.owner !== owner || cache.midnight !== day) cache = { owner, midnight: day, ledgers: new Map() }
    const batch = cache
    function current() {
      return !closed && batch === cache && identity() === owner && midnight(Date.now()) === day
    }

    // RealmAccountService checks readiness and revision on each read. These
    // read-only requests must not hold accountWork.whenIdle() across a scan.
    batch.balance = reuse(batch.balance, refresh, balanceRefreshMs, async () => {
      if (!current()) throw new Error(staleAccountMessage)
      const { displayAmount, quotaPerUnit } = await service.getBalance()
      return {
        amount: Number.isFinite(displayAmount) ? displayAmount : null,
        unit: Number.isFinite(quotaPerUnit) && quotaPerUnit > 0 ? quotaPerUnit : null,
      }
    })
    const entries = reuse(batch.ledgers.get(days), refresh, ledgerRefreshMs, () => readUsageLedger({
      session, days, now: new Date(at), current,
      getUsage: (query) => service.getUsage(query),
      maxPages: days === 1 ? undefined : 20,
    }))
    batch.ledgers.set(days, entries)
    const balanceRead = batch.balance
    const [balance, ledger] = await Promise.all([balanceRead.promise, entries.promise])
    if (!current()) throw new Error(staleAccountMessage)
    return render(balance, ledger, ledger?.at ?? balanceRead.started)
  }

  return {
    async meter(refresh) {
      if (typeof refresh !== 'boolean') throw new Error(invalidParams)
      return read(1, refresh, (billing, ledger, at) => {
        const balance = billing?.amount ?? null
        const tokens = totals(ledger)
        return { balance, tokens, partial: balance === null || tokens === null || !!ledger?.partial, at }
      })
    },
    async usage(params) {
      const { tool, days, page, refresh } = parseParams(params)
      return read(days, refresh, (billing, ledger, at) => {
        if (!ledger) throw new Error('用量读取失败，请重试。')
        const unit = billing?.unit ?? null
        const rows = ledger.rows.filter((row) => tool === 'overview' || row.tool === tool)
          .sort((left, right) => right.time - left.time)
        const offset = (page - 1) * pageSize
        return {
          at, partial: ledger.partial || unit === null, total: rows.length, page, pageSize,
          rows: rows.slice(offset, offset + pageSize).map((row) => detail(row, unit)),
        }
      })
    },
    invalidate,
    dispose() {
      closed = true
      cache = undefined
    },
  }
}
