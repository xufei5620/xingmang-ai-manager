import path from 'node:path'
import { createPackagedProblemReports, type ProblemReports } from './bootstrap/problem-reports'
import { readBoundedResponseText } from './bounded-response'
import { observeAppxDeployments } from './codex-desktop-appx'
import type { ReportBudget } from './crash-reporter'
import { isProxyConnectionFailure } from './network-failure'
import { definitelyUnsent } from './problem-reports/sender'
import {
  ensureSafeDataDirectory,
  readSafeUtf8File,
  removeSafeDataFile,
  writeAtomicSafeUtf8File,
} from './safe-local-data'
import {
  addUsageEvent,
  buildUsageStatsPath,
  emptyUsageStatsState,
  isMainProcessStall,
  parseUsageCounters,
  parseUsageStatsState,
  serializeUsageStatsState,
  usageMaxAttemptsPerDay,
  usageStatsDay,
  usageStatsOrigins,
  withoutExpiredCounters,
  type UsageCounterEvent,
  type UsageStatsEvent,
  type UsageStatsSnapshot,
  type UsageStatsState,
} from './usage-stats'

export interface UsageStatsReporterOptions {
  /** 本机计数文件，放在星芒自己的数据目录。 */
  filePath: string
  /** 从同一份设置读出已开启的批次号。关闭、读失败或无法确认批次都返回 null。 */
  readBatch(): string | null
  /** 与明细共用本地队列；次数只搭当天这一次请求。 */
  problems?: ProblemReports
  budget?: ReportBudget
  crashReportingEnabled?(): boolean
  /** 除计数以外的那些（版本、系统、装了哪些工具……）。只读手上现成的，不起新检测。 */
  collect(): Promise<UsageStatsSnapshot>
  /** 只访问现有的统计和错误报告地址。 */
  fetchImpl(url: string, init: RequestInit): Promise<Response>
  /** 仅系统代理没在听时，备用地址用现成的直连会话。 */
  fetchDirect?(url: string, init: RequestInit): Promise<Response>
  now?(): Date
  /** 发送失败只记在本机日志，不重试到底、也不告诉客户。 */
  onSendFailure?(error: unknown): void
  /** 本机这边出的错（读写计数文件、收集现状），同样只记日志。 */
  onLocalFailure?(error: unknown): void
  /** 打开后等多久发第一次：不跟开机检测抢。 */
  initialDelayMs?: number
  /** 之后每隔多久看一次是不是换了一天。 */
  intervalMs?: number
  /** 没发成的话多久后再试。 */
  retryDelayMs?: number
  timeoutMs?: number
}

export type UsageStatsRunResult = 'sent' | 'skipped' | 'failed' | 'disabled'

export interface UsageStatsReporter {
  record(event: UsageStatsEvent): void
  start(): void
  /** 退出时调：停掉定时，之后记的一律不算。 */
  stop(): void
  /** 跑一次「今天发了没有，没发就发」。定时器调它，测试也直接调。 */
  runOnce(): Promise<UsageStatsRunResult>
  /** 关掉开关后中止本轮，清掉计数，但保留日期和重试限制。 */
  discard(): Promise<void>
  /** 已排队的读写都做完时兑现；测试用。 */
  idle(): Promise<void>
}

const storeLabel = '匿名使用统计记录'
// 整份最多几十个计数加几个日期，一两 KB；上限只防这个位置被换成别的大文件。
const maxStoreBytes = 16 * 1024
const maxResponseBytes = 16 * 1024
const defaultInitialDelayMs = 3 * 60 * 1000
const defaultIntervalMs = 6 * 60 * 60 * 1000
const defaultRetryDelayMs = 30 * 60 * 1000
const defaultTimeoutMs = 10_000
const redirectStatuses = new Set([301, 302, 303, 307, 308])

/**
 * Whether one GET reached the place where it is counted. The primary origin
 * is Cloudflare itself, which logs every request it answers, so any response
 * there counts -- even the expected 404, since nothing is stored under
 * stats/. A 5xx from the forward does not confirm receipt. We cannot infer
 * it was never sent, either. A redirect is never followed: it would
 * hand the record to a host neither origin named.
 */
async function deliverOnce(
  origin: string,
  pathName: string,
  fetchImpl: UsageStatsReporterOptions['fetchImpl'],
  timeoutMs: number,
  primary: boolean,
  consent: AbortSignal,
): Promise<boolean> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  timeout.unref?.()
  try {
    const response = await fetchImpl(`${origin}${pathName}`, {
      method: 'GET',
      redirect: 'manual',
      // The default session's cookie jar holds the account's refresh cookie
      // (I3); this request has no business carrying it anywhere.
      credentials: 'omit',
      cache: 'no-store',
      signal: AbortSignal.any([controller.signal, consent]),
    })
    if (redirectStatuses.has(response.status)) return false
    if (response.url && !sameOrigin(response.url, origin)) return false
    // Drain a bounded amount so the connection can close; the body is never used.
    await readBoundedResponseText(response, maxResponseBytes, '匿名使用统计').catch(() => '')
    return primary || response.status < 500
  } finally {
    clearTimeout(timeout)
  }
}

function sameOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin
  } catch {
    return false
  }
}

async function deliver(
  pathName: string,
  options: UsageStatsReporterOptions,
  consent: AbortSignal,
  current: () => boolean,
): Promise<'sent' | 'unsent' | 'unknown'> {
  let fetchImpl = options.fetchImpl
  for (const [index, origin] of usageStatsOrigins.entries()) {
    if (!current()) return 'unsent'
    try {
      const sent = await deliverOnce(origin, pathName, fetchImpl, options.timeoutMs ?? defaultTimeoutMs, index === 0, consent)
      return sent ? 'sent' : 'unknown'
    } catch (error) {
      if (!consent.aborted) options.onSendFailure?.(error)
      if (isProxyConnectionFailure(error)) fetchImpl = options.fetchDirect ?? fetchImpl
      else if (!definitelyUnsent(error)) return 'unknown'
    }
  }
  return 'unsent'
}

function withoutCounters(state: UsageStatsState): UsageStatsState {
  const clean = { ...emptyUsageStatsState(), lastSentDay: state.lastSentDay }
  if (state.attemptDay && state.attemptDay !== state.lastSentDay) {
    clean.attemptDay = state.attemptDay
    clean.attempts = state.attempts
  }
  return clean
}

function forBatch(state: UsageStatsState, batch: string, at: number): UsageStatsState {
  return state.usageBatch === batch ? withoutExpiredCounters(state, at) : withoutCounters(state)
}

function mergeCounters(state: UsageStatsState, additions: UsageStatsState): UsageStatsState {
  const { usageBatch, countersSince } = additions
  if (!usageBatch || countersSince === null) return state
  const sameBatch = state.usageBatch === usageBatch
  // The detail cap keeps the first combinations seen, just like addUsageEvent.
  const counters = sameBatch ? { ...state.counters } : {}
  for (const [key, count] of Object.entries(additions.counters)) counters[key] = (counters[key] ?? 0) + count
  return {
    ...state, usageBatch, counters: parseUsageCounters(counters),
    countersSince: sameBatch && state.countersSince !== null ? Math.min(state.countersSince, countersSince) : countersSince,
  }
}

function due(state: UsageStatsState, day: string): boolean {
  // UTC dates sort chronologically. A clock rollback must not reopen a day
  // already covered by a later reservation, including across New Year.
  if (state.lastSentDay && state.lastSentDay >= day) return false
  return !state.attemptDay || state.attemptDay < day ||
    (state.attemptDay === day && state.attempts < usageMaxAttemptsPerDay)
}

export function createUsageStatsReporter(options: UsageStatsReporterOptions): UsageStatsReporter {
  if (!path.isAbsolute(options.filePath)) throw new Error('匿名使用统计记录必须使用绝对路径。')
  const now = options.now ?? (() => new Date())
  const problems = options.problems ?? createPackagedProblemReports({
    directory: path.dirname(options.filePath), readBatch: options.readBatch, fetchImpl: options.fetchImpl, fetchDirect: options.fetchDirect, now,
    budget: options.budget, crashReportingEnabled: options.crashReportingEnabled,
    onWarning: (reason) => options.onLocalFailure?.(new Error('问题报告处理失败：' + reason)),
  })
  let cached: UsageStatsState | null = null
  let pending: UsageStatsState | null = null
  // Abort in-flight requests immediately. The persisted batch covers restarts.
  let consent = new AbortController()
  let checking = false
  let queue: Promise<unknown> = Promise.resolve()
  let timer: NodeJS.Timeout | null = null
  let running = false
  let stopObservingAppx: (() => void) | undefined
  let stopped = false

  function serial<T>(task: () => Promise<T>): Promise<T> {
    const result = queue.then(task)
    queue = result.catch(() => undefined)
    return result
  }

  async function load(): Promise<UsageStatsState> {
    if (cached) return cached
    // A temporary read error must not erase the date of a previous delivery.
    const content = await readSafeUtf8File(options.filePath, storeLabel, maxStoreBytes)
    cached = content === null ? emptyUsageStatsState() : parseUsageStatsState(content)
    return cached
  }

  async function persist(next: UsageStatsState): Promise<void> {
    ensureSafeDataDirectory(path.dirname(options.filePath), storeLabel)
    await writeAtomicSafeUtf8File(options.filePath, serializeUsageStatsState(next), storeLabel)
    cached = next
  }

  // Even a first read can fail while the old file is locked. Keep bounded
  // counts, never raw events, and wait for the previous date before writing.
  async function flush(): Promise<UsageStatsState> {
    const state = await load()
    if (!pending?.usageBatch) return state
    const batch = pending.usageBatch
    if (batch !== options.readBatch()) {
      pending = null
      return state
    }
    const at = now().getTime()
    const next = mergeCounters(forBatch(state, batch, at), withoutExpiredCounters(pending, at))
    await persist(next)
    pending = null
    return next
  }

  // Clearing the file is only housekeeping. The preference write already
  // revoked its counters, even if the process never reached this function.
  async function clearCounters(): Promise<void> {
    pending = null
    const state = await load()
    cached = withoutCounters(state)
    if (cached.lastSentDay || cached.attemptDay) await persist(cached)
    else await removeSafeDataFile(options.filePath, storeLabel)
  }

  function discard(): Promise<void> {
    const previous = consent
    consent = new AbortController()
    previous.abort()
    const clearing = serial(clearCounters).catch((error: unknown) => { options.onLocalFailure?.(error) })
    return Promise.all([clearing, problems?.discard()]).then(() => undefined)
  }

  function record(event: UsageCounterEvent): void {
    if (stopped) return
    const batch = options.readBatch()
    if (!batch) return
    if (event.kind !== 'appx') problems?.record(event)
    const { signal } = consent
    void serial(async () => {
      if (signal.aborted) return
      const at = now().getTime()
      const state = pending ? forBatch(pending, batch, at) : emptyUsageStatsState()
      pending = { ...state, usageBatch: batch, counters: addUsageEvent(state.counters, event), countersSince: state.countersSince ?? at }
      await flush()
    }).catch((error: unknown) => { options.onLocalFailure?.(error) })
  }

  async function runOnce(): Promise<UsageStatsRunResult> {
    const batch = options.readBatch()
    if (!batch) {
      await discard()
      return 'disabled'
    }
    if (checking) return 'skipped'
    checking = true
    try {
      problems?.retry()
      return await sendIfDue(consent.signal, batch)
    } catch (error) {
      options.onLocalFailure?.(error)
      return 'failed'
    } finally {
      checking = false
    }
  }

  async function sendIfDue(signal: AbortSignal, batch: string): Promise<UsageStatsRunResult> {
    const current = () => !signal.aborted && options.readBatch() === batch
    const day = usageStatsDay(now())
    const initial = await serial(flush)
    if (!current()) return 'disabled'
    if (!due(initial, day)) return 'skipped'
    const snapshot = await options.collect()
    if (!current()) return 'disabled'
    const prepared = await serial(async () => {
      const stored = await flush()
      if (!current() || usageStatsDay(now()) !== day || !due(stored, day)) return null
      const state = forBatch(stored, batch, now().getTime())
      const pathName = buildUsageStatsPath(day, snapshot, state.counters)
      if (!pathName) return null
      const attempts = (state.attemptDay === day ? state.attempts : 0) + 1
      // Commit the date AND consume exactly this snapshot before dispatch.
      // A crash or unreadable response needs no completion write. Events
      // arriving during fetch start a fresh set of counters for tomorrow.
      await persist({ ...emptyUsageStatsState(), lastSentDay: day, attemptDay: day, attempts })
      return { pathName, state, attempts }
    })
    if (!prepared) return current() ? 'skipped' : 'disabled'
    // A queue failure must not suppress the existing daily report. Once
    // reserved, however, the optional counts follow their own consent too,
    // including on the second route and while a response is in flight.
    const counts = await problems?.prepareCounts(prepared.pathName).catch(() => {
      options.onLocalFailure?.(new Error('问题计数暂时无法读取。'))
      return null
    })
    const deliverySignal = counts ? AbortSignal.any([signal, counts.signal]) : signal
    const outcome = await deliver(counts?.pathName ?? prepared.pathName, options, deliverySignal,
      () => current() && usageStatsDay(now()) === day && (!counts || counts.current()))
    await counts?.settle(outcome).catch(() => { options.onLocalFailure?.(new Error('问题计数回执保存失败。')) })
    if (outcome === 'unsent') {
      await serial(async () => {
        const state = await load()
        const next = current() ? mergeCounters(prepared.state, state) : state
        await persist({ ...next, lastSentDay: prepared.state.lastSentDay, attemptDay: day, attempts: prepared.attempts })
      })
    }
    if (!current()) return 'disabled'
    return outcome === 'sent' ? 'sent' : 'failed'
  }

  function schedule(delayMs: number): void {
    if (!running) return
    timer = setTimeout(() => {
      timer = null
      void runOnce()
        .then((result) => schedule(result === 'failed' ? options.retryDelayMs ?? defaultRetryDelayMs : options.intervalMs ?? defaultIntervalMs))
        .catch((error: unknown) => {
          options.onLocalFailure?.(error)
          schedule(options.intervalMs ?? defaultIntervalMs)
        })
    }, delayMs)
    timer.unref?.()
  }

  return {
    record,
    runOnce,
    discard,
    start() {
      if (running || stopped) return
      running = true
      stopObservingAppx = observeAppxDeployments((target, outcome) => record({ kind: 'appx', target, outcome }))
      problems?.start()
      const batch = options.readBatch()
      if (!batch) void discard()
      else void serial(async () => {
        const state = await flush()
        if (state.countersSince !== null && state.usageBatch !== batch && options.readBatch() === batch) await clearCounters()
      }).catch((error: unknown) => { options.onLocalFailure?.(error) })
      schedule(options.initialDelayMs ?? defaultInitialDelayMs)
    },
    stop() {
      running = false
      stopped = true
      stopObservingAppx?.()
      stopObservingAppx = undefined
      problems?.stop()
      if (timer) clearTimeout(timer)
      timer = null
    },
    idle() {
      return Promise.all([queue, problems?.idle()]).then(() => undefined, () => undefined)
    },
  }
}

export interface MainStallMonitorOptions {
  onStall(): void
  intervalMs?: number
  /** 单调时钟（performance.now）；测试里换成假的。 */
  clock?: () => number
}

export interface MainStallMonitor {
  /** 星芒的窗口到了前台：开始量。 */
  resume(): void
  /** 没有星芒的窗口在前台：停下，不在后台空转。 */
  pause(): void
  stop(): void
}

/**
 * 主进程卡住时界面整个不动（Windows 上窗口消息也是主进程在处理），可 Electron 不会为这个报
 * 「没响应」——报的那个是渲染层。所以拿一个每秒一次的计时器量它晚到了多久（isMainProcessStall）。
 */
export function createMainStallMonitor(options: MainStallMonitorOptions): MainStallMonitor {
  const intervalMs = options.intervalMs ?? 1_000
  const clock = options.clock ?? (() => performance.now())
  let timer: NodeJS.Timeout | null = null
  let last = 0
  let stopped = false

  function pause(): void {
    if (timer) clearInterval(timer)
    timer = null
  }

  return {
    resume() {
      if (stopped || timer) return
      last = clock()
      timer = setInterval(() => {
        const current = clock()
        const elapsed = current - last
        last = current
        if (isMainProcessStall(intervalMs, elapsed)) options.onStall()
      }, intervalMs)
      timer.unref?.()
    },
    pause,
    stop() {
      stopped = true
      pause()
    },
  }
}
