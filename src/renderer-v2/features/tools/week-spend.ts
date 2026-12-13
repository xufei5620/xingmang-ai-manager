import { useSyncExternalStore } from 'react'
import type { AccountDashboardData, XingmangApi } from '../../../../electron/ipc-contract'
import { accountScope, accountSupports } from '../../account-context'
import { createLatestRequest } from '../../latest-request'
import { usageCost } from '../account/usage'
import { localSpendDays, spendSegmentQuery } from '../account/account-center'
import { usageRangeStart, usageSegments, type UsageRange } from '../account/usage'

/**
 * 首页余额卡「近 7 天花费」的七根小柱子（v4 批 04）。一根是本机时区的一个自然日，最后一根是今天到现在。
 * 看板接口查 24 小时以内按小时分桶、超过就按 UTC 的天分桶：一次查七天，北京时间的「一天」会被
 * 切在下午四点。所以按本机的天一天查一次，只要每次查回来的合计。过完的天不会再变，记下来
 * 不再查，之后每次刷新只查今天这一根。记的那几天也存在本机（按账号分开），重开软件同样只查
 * 今天：以前每次开机都要对后台发七个请求（性能体检第 9 条）。
 */
export interface WeekSpendDay {
  /** 本机这一天 0 点（毫秒）。 */
  start: number
  /** 查到哪一刻为止（毫秒）：过完的天是下一天 0 点的前一秒，今天是现在。 */
  end: number
}

export function weekSpendDays(now: Date): WeekSpendDay[] {
  const days = localSpendDays(now)
  return days.map(({ start, end }, index) => ({ start, end: index === days.length - 1 ? end : end - 1000 }))
}

const weekdayNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/** 柱子下面那个字：「周四」，最后一根写「今天」。 */
export function weekSpendLabel(start: number, today: boolean): string {
  return today ? '今天' : weekdayNames[new Date(start).getDay()]
}

/** 指到柱子上的那句：「10月8日 周四：$1.20」。 */
export function weekSpendHint(start: number, usd: number): string {
  const date = new Date(start)
  return `${date.getMonth() + 1}月${date.getDate()}日 ${weekdayNames[date.getDay()]}：${usageCost(usd)}`
}

export interface WeekSpend {
  /** 哪个账号查的：换账号那一帧不能把上一个账号的柱子摆出来。 */
  scope: string
  calendar?: string
  days: Array<WeekSpendDay & { quota: number }>
}

/**
 * 两次查回来的柱子画出来一样：同一个账号、同样几天、每天花的一样。今天那一根的 end 每次查都是「现在」，
 * 不算在内。一样就留着手上那一份，首页不用跟着余额刷新重画（R8）。
 */
export function sameWeekSpend(a: WeekSpend | null, b: WeekSpend | null): boolean {
  if (a === b) return true
  if (!a || !b || a.scope !== b.scope || a.calendar !== b.calendar || a.days.length !== b.days.length) return false
  return a.days.every((day, index) => day.start === b.days[index].start && day.quota === b.days[index].quota)
}

/** 和余额卡上的用量同一个有效期：一分钟内回首页不再问后台。 */
export const weekSpendTtlMs = 60_000

/**
 * 过完的天要再过这么久才记下来不再问。后台的看板数据先攒在内存里，隔几分钟才落一次库
 * （new-api 的 DataExportInterval 默认 5 分钟），零点刚过就去问昨天，最后那几分钟可能还没算进去；
 * 记下来以后就再也不问了，所以宁可多等一会儿。
 */
export const weekSpendSettleMs = 60 * 60_000

export interface WeekSpendStorage { getItem: (key: string) => string | null; setItem: (key: string, value: string) => void }

export function weekSpendKey(scope: string): string { return `xingmang-ui-v2:week-spend:${encodeURIComponent(scope)}` }

/** 旧数据没记线路和时区，不能证明是同一段本地自然日。升级后重新核对一次。 */
const weekSpendStorageVersion = 3

export function getWeekSpendStorage(): WeekSpendStorage | null {
  try { return typeof window === 'undefined' ? null : window.localStorage } catch { return null }
}

/**
 * 读回本机记着的、这个账号过完的那几天：那天 0 点（毫秒）→ 当天花了多少（额度单位）。
 * 读回来的一律当坏数据校验一遍：用户或别的程序改过 localStorage，最多是多问几次后台，
 * 不能让首页画出离谱的柱子。
 */
export function readSettledWeekSpend(storage: WeekSpendStorage | null, scope: string, line = ''): Map<number, number> {
  const settled = new Map<number, number>()
  if (!storage) return settled
  try {
    const raw = storage.getItem(weekSpendKey(scope))
    if (!raw || raw.length > 1024) return settled
    const value = JSON.parse(raw) as unknown
    if (!value || typeof value !== 'object') return settled
    const entry = value as Record<string, unknown>
    if (entry.version !== weekSpendStorageVersion || entry.owner !== scope || entry.line !== line || entry.zone !== zoneName() || !Array.isArray(entry.days)) return settled
    for (const day of entry.days.slice(0, 7)) {
      if (!Array.isArray(day) || day.length !== 2) continue
      const [start, quota] = day as unknown[]
      if (typeof start !== 'number' || !Number.isSafeInteger(start) || start <= 0) continue
      if (typeof quota !== 'number' || !Number.isFinite(quota) || quota < 0) continue
      settled.set(start, quota)
    }
  } catch { /* 读不出就当没记过，照旧问后台。 */ }
  return settled
}

export function writeSettledWeekSpend(storage: WeekSpendStorage | null, scope: string, settled: ReadonlyMap<number, number>, line = ''): void {
  if (!storage) return
  const days = [...settled].sort((left, right) => left[0] - right[0])
  try { storage.setItem(weekSpendKey(scope), JSON.stringify({ version: weekSpendStorageVersion, owner: scope, line, zone: zoneName(), days })) } catch { /* 存不进去下次开机就多问几天，不值得打断用户。 */ }
}

type DashboardBridge = Pick<XingmangApi, 'getAccountSession' | 'getAccountDashboard'>
type Interval = { startTimestamp: number; endTimestamp: number }
type Period = UsageRange | 'summary'

/** 每个窗口只有一条队列。换账号、点刷新也不能让还没回来的旧读和新读加起来超过两条。 */
function dashboardQueue() {
  const waiting: Array<() => void> = []
  let running = 0
  return async (run: () => Promise<AccountDashboardData>) => {
    if (running < 2) running++
    else await new Promise<void>(resolve => waiting.push(resolve))
    try { return await run() }
    finally {
      const next = waiting.shift()
      if (next) next()
      else running--
    }
  }
}

function zoneName(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone
}

function calendar(now: Date): string {
  return [zoneName(), now.getTimezoneOffset(), new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()].join('/')
}

export function createWeekSpendLoader(
  bridge: DashboardBridge,
  now: () => Date = () => new Date(),
  storage: WeekSpendStorage | null = getWeekSpendStorage(),
) {
  const schedule = dashboardQueue()
  const generation = createLatestRequest()
  const listeners = new Set<() => void>()
  let revision = 0
  let owner: string | null | undefined
  let line = ''
  let priority: { wait: Promise<void>; chart: boolean } | null = null
  let ready = () => {}
  let settled: { key: string; values: Map<number, number> } | null = null
  const pending = new Map<string, Promise<AccountDashboardData>>()
  let week: { key: string; at: Date; reads: typeof pending; value?: WeekSpend } | null = null

  function invalidate() {
    generation.invalidate()
    pending.clear()
    week = null
  }

  // 先让余额、订阅和同步密钥发出。配置开始、同步报错或等足 1.2 秒就放行，扫盘再慢也不挡住图表。
  function setSession(scope: string | null, route: string, defer = false) {
    ready()
    invalidate()
    owner = scope
    line = route
    if (scope && defer) {
      const wait = new Promise<void>(resolve => {
        const timer = setTimeout(release, 1200)
        function release() {
          clearTimeout(timer)
          priority = null
          ready = () => {}
          resolve()
        }
        ready = release
      })
      priority = { wait, chart: false }
    }
    revision++
    listeners.forEach(listener => listener())
  }

  async function afterLogin(kind: 'chart' | 'totals' = 'chart') {
    const current = generation.capture()
    const gate = priority
    if (gate) {
      if (kind === 'chart') gate.chart = true
      await gate.wait
      // 两份合计只在冷启动和图表一起排队时让出一个任务。让两路逐日查询先发，
      // 不等图表的网络结果，不延后余额、订阅或配置。让出后重新核对账号和线路。
      // 一次性消息不受窗口计时器节流影响，暂停计时也能读到合计。
      if (kind === 'totals' && gate.chart && current()) {
        await new Promise<void>(resolve => {
          const { port1, port2 } = new MessageChannel()
          port1.onmessage = () => {
            port1.close()
            port2.close()
            resolve()
          }
          port2.postMessage(null)
        })
      }
    }
    function check(scope?: string) {
      if (!current() || owner === null || (scope && owner !== undefined && owner !== scope)) throw new Error('账号刚刚切换，请重试')
    }
    check()
    return check
  }

  // 七天内的三个入口取同一份一分钟快照。别的统计只合并完全相同的在途请求。
  async function open(expected: string | undefined, period: Period) {
    const check = await afterLogin()
    const session = await bridge.getAccountSession()
    check()
    const scope = accountScope(session)
    if (!session.authenticated || !session.account || (expected !== undefined && expected !== scope)
      || (owner !== undefined && scope !== owner)) throw new Error('账号刚刚切换，请重试')
    const trends = accountSupports(session, 'supportsDashboardTrends')
    if (!accountSupports(session, 'supportsDashboard') || (period === 'summary' ? trends : !trends)) throw new Error('该账号无法获取每日花费')

    const asked = now()
    const date = calendar(asked)
    const key = [scope, line, date].join('|')
    if (period === '7' && (!week || week.key !== key || asked < week.at || asked.getTime() - week.at.getTime() >= weekSpendTtlMs)) {
      week = { key, at: asked, reads: new Map() }
    }
    const snapshot = period === '7' ? week : null
    const at = snapshot?.at ?? asked
    const reads = snapshot?.reads ?? pending
    function ensure() {
      check()
      if ((snapshot && snapshot !== week) || date !== calendar(now())) throw new Error('统计时间已变化，请刷新')
    }
    function query(interval: Interval) {
      const id = [key, period, interval.startTimestamp, interval.endTimestamp].join('|')
      const existing = reads.get(id)
      if (existing) return existing
      const result = schedule(async () => {
        ensure()
        // 主进程在真正发请求前再核对一次站点和用户，并拒绝换号期间回来的结果（D11）。
        const data = await bridge.getAccountDashboard(interval, scope)
        ensure()
        if (!Number.isFinite(data.quota) || data.quota < 0) throw new Error('该时段的花费暂时无法获取')
        return data
      })
      reads.set(id, result)
      function forget() { if (reads.get(id) === result) reads.delete(id) }
      void result.then(data => { if (!snapshot || data.coverage === 'all-time-summary') forget() }, forget)
      return result
    }
    return { scope, at, ensure, query, snapshot }
  }

  async function loadWeek(expected: string | undefined, full: boolean) {
    const { scope, at, ensure, query, snapshot } = await open(expected, '7')
    ensure()
    const days = weekSpendDays(at)
    if (!full && snapshot?.value) return { now: at, parts: [], value: snapshot.value }
    const key = [scope, line, zoneName()].join('|')
    if (settled?.key !== key) settled = { key, values: readSettledWeekSpend(storage, scope, line) }
    const known = settled.values
    for (const start of known.keys()) {
      if (start < days[0].start || start >= days[days.length - 1].start) known.delete(start)
    }
    // 本机只记过了结算期的额度。用量账单还要次数、Token 和各模型合计，缺哪几天就只补那几天。
    const parts: AccountDashboardData[] = []
    const quotas = await Promise.all(days.map(async (day, index) => {
      const today = index === days.length - 1
      const past = !today && at.getTime() >= day.end + 1000 + weekSpendSettleMs
      const quota = known.get(day.start)
      if (!full && past && quota !== undefined) return quota
      const data = await query({ startTimestamp: Math.floor(day.start / 1000), endTimestamp: Math.floor(day.end / 1000) })
      ensure()
      if (past && data.coverage !== 'all-time-summary' && data.quota !== known.get(day.start)) {
        known.set(day.start, data.quota)
        writeSettledWeekSpend(storage, scope, known, line)
      }
      parts[index] = data
      return data.quota
    }))
    ensure()
    if (parts.some(part => part.coverage === 'all-time-summary')) {
      return { now: at, parts, value: null }
    }
    const value = { scope, calendar: calendar(at), days: days.map((day, index) => ({ ...day, quota: quotas[index] })) }
    if (snapshot) snapshot.value = value
    return { now: at, parts, value }
  }

  async function readDashboard(scope: string, period: Period) {
    if (period === '7') return loadWeek(scope, true)
    const { at, ensure, query } = await open(scope, period)
    const endTimestamp = Math.floor(at.getTime() / 1000)
    const intervals = period === '30'
      ? usageSegments(period, at).map((part, index, all) => spendSegmentQuery(part, index === all.length - 1))
      : [{ startTimestamp: period === '1' ? usageRangeStart(period, at) : endTimestamp - 7 * 86_400, endTimestamp }]
    const parts = await Promise.all(intervals.map(query))
    ensure()
    return { now: at, parts }
  }

  return {
    setSession, afterLogin, invalidate, readDashboard,
    release: () => ready(),
    sameCalendar: (value: WeekSpend) => value.calendar === calendar(now()),
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    revision: () => revision,
    async read(scope?: string): Promise<WeekSpend> {
      const { value } = await loadWeek(scope, false)
      if (!value) throw new Error('该账号无法获取每日花费')
      return value
    },
    peek(scope: string): WeekSpend | null {
      return week?.key === [scope, line, calendar(now())].join('|') ? week.value ?? null : null
    },
  }
}

const windows = new WeakMap<DashboardBridge, ReturnType<typeof createWeekSpendLoader>>()

/** 整个渲染窗口共用同一份，独立页面夹具和别的窗口互不影响。 */
export function weekSpendFor(bridge: DashboardBridge) {
  let reader = windows.get(bridge)
  if (!reader) {
    reader = createWeekSpendLoader(bridge)
    windows.set(bridge, reader)
  }
  return reader
}

const noDashboard = { subscribe: () => () => {}, revision: () => 0 }

/** 账号、线路、离线状态变化时重读。静态渲染只提供快照，不必创建宿主订阅。 */
export function useWeekSpendRevision(reader?: ReturnType<typeof createWeekSpendLoader>) {
  const { subscribe, revision } = reader ?? noDashboard
  return useSyncExternalStore(subscribe, revision, revision)
}
