import path from 'node:path'
import { onAppSettingsWritten, readProblemReportingBatch } from '../app-settings'
import { crashReportDsn, parseProblemReport, shouldReportCrashes } from '../crash-report'
import { createReportBudget, type ReportBudget } from '../crash-reporter'
import { buildProblemCode, problemPlans } from '../problem-reports/codes'
import { postProblemReport } from '../problem-reports/sender'
import { createProblemStore, type DeliveryOutcome } from '../problem-reports/store'
import type { ProblemIdentity, ProblemReport } from '../problem-reports/types'
import { shouldSendUsageStats, usageStatsDay, type UsageStatsEvent } from '../usage-stats'

interface PackageMetadata {
  version: string
  xingmangProblemReports?: boolean
  xingmangLocalBuild?: boolean
  xingmangTestingBuild?: boolean
}

interface ProblemHost {
  directory: string
  readBatch(): string | null
  crashReportingEnabled?(): boolean
  budget?: ReportBudget
  fetchImpl(url: string, init: RequestInit): Promise<Response>
  fetchDirect?(url: string, init: RequestInit): Promise<Response>
  now(): Date
  onWarning?(reason: 'settings' | 'queue' | 'send' | 'clear'): void
}

interface ProblemOptions extends ProblemHost {
  metadata: PackageMetadata
  platform: string
  env: NodeJS.ProcessEnv
  dsn: string
}

interface ReservedCounts {
  pathName: string
  signal: AbortSignal
  current(): boolean
  settle(outcome: DeliveryOutcome): Promise<void>
}

type Finding = Pick<ProblemReport, 'code' | 'checks' | 'changes'>

export interface ProblemReports {
  start(): void
  record(event: UsageStatsEvent | Finding): void
  retry(): void
  prepareCounts(pathName: string): Promise<ReservedCounts | null>
  discard(): Promise<void>
  stop(): void
  idle(): Promise<void>
}

export function createPackagedProblemReports(host: ProblemHost): ProblemReports | undefined {
  // main's readBatch additionally requires app.isPackaged. No dev or test
  // session may turn this on via a preference or a version number alone.
  if (!process.versions.electron) return
  const metadata: PackageMetadata = require('../../package.json')
  return createProblemReports({ ...host, metadata, platform: process.platform, env: process.env, dsn: crashReportDsn })
}

function identityFor(event: UsageStatsEvent): ProblemIdentity | null {
  if (event.kind === 'install') {
    if (!event.detail || event.target === 'opencode') return null
    return { kind: event.toolUpdate ? 'toolUpdate' : 'install', target: event.target, step: event.detail.step, reason: event.detail.reason }
  }
  if (event.kind === 'update') return { kind: 'appUpdate', target: 'app', reason: 'unknown' }
  switch (event.hang) {
    case 'unexpectedExit': return { kind: 'exit', target: 'app', reason: 'crash' }
    case 'stall':
    case 'unresponsive': return { kind: 'hang', target: 'app', reason: 'hang' }
    case 'paymentFailed':
    case 'paymentSlow': return { kind: 'payment', target: 'app', reason: 'unknown' }
  }
}

// 这里只取已有的操作结果。没有现场证据的检查记 na，不再探测，也不把大类猜成具体原因。
function findingFor(event: UsageStatsEvent): Finding | null {
  const identity = identityFor(event)
  if (!identity) return null
  const code = buildProblemCode(identity)
  if (!code) return null
  const checks = Object.fromEntries(problemPlans[identity.kind].checks.map((name) =>
    [name, name === 'exit' || (name === 'update' && identity.kind === 'appUpdate') ? 'bad' : 'na']))
  return { code, checks, changes: [] }
}

export function createProblemReports(options: ProblemOptions): ProblemReports | undefined {
  const { directory, metadata, env, now, platform } = options
  const os = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : platform === 'linux' ? 'linux' : null
  const policy = { packaged: metadata.xingmangProblemReports === true, localBuild: metadata.xingmangLocalBuild !== false, env }
  if (!os || metadata.xingmangTestingBuild !== false || !shouldReportCrashes(policy)
    || !shouldSendUsageStats({ ...policy, preference: undefined })) return

  const settings = path.join(directory, 'settings.json')
  const budget = options.budget ?? createReportBudget()
  let stopped = false
  let clearing: Promise<void> | undefined
  let needsClear = false
  let active = false
  let consent = new AbortController()
  let detach: (() => void) | undefined
  let writes = Promise.resolve()
  let sending = Promise.resolve()
  const store = createProblemStore({ directory, now, readBatch })

  function readBatch(): string | null {
    if (needsClear) return null
    try {
      const batch = options.readBatch()
      if (!batch || options.crashReportingEnabled?.() === false) return null
      return readProblemReportingBatch(settings, batch)
    } catch {
      options.onWarning?.('settings')
      return null
    }
  }

  function capture() {
    const batch = readBatch()
    if (!batch || stopped) return null
    active = true
    const { signal } = consent
    return { signal, current: () => !stopped && !signal.aborted && readBatch() === batch }
  }

  // Network operations never hold the disk lock or delay the next save.
  async function drain(scope: NonNullable<ReturnType<typeof capture>>) {
    while (budget.available() && scope.current()) {
      let settle: ((outcome: DeliveryOutcome) => Promise<void>) | undefined
      const outcome = await postProblemReport(async () => {
        const slot = await store.reserveDetail().catch(() => {
          options.onWarning?.('queue')
          return null
        })
        settle = slot?.settle
        return slot?.report ?? null
      }, { ...options, ...scope, budget })
      if (!settle) return
      await settle(outcome)
      if (outcome !== 'sent') {
        if (scope.current()) options.onWarning?.('send')
        return
      }
    }
  }

  function retry() {
    if (needsClear && !stopped) {
      void discard()
      return
    }
    const scope = capture()
    if (!scope) return
    sending = sending.then(() => drain(scope)).catch(() => { options.onWarning?.('queue') })
  }

  function record(event: UsageStatsEvent | Finding) {
    if (stopped) return
    try {
      const scope = capture()
      if (!scope) return
      const finding = 'kind' in event ? findingFor(event) : event
      if (!finding) return
      const at = now()
      const times = 'kind' in event && event.kind === 'hang' && event.hang === 'unexpectedExit' ? event.exitTimes : undefined
      const days = times ? new Set(times.filter(time => Number.isSafeInteger(time) && time > 0 && time <= at.getTime())
        .map(time => usageStatsDay(new Date(time)))) : [usageStatsDay(at)]
      for (const day of days) {
        const report = parseProblemReport({
          schema: 1, day, version: metadata.version, os, count: 1,
          code: finding.code, checks: finding.checks, changes: finding.changes,
        })
        if (!report) continue
        writes = writes.then(async () => {
          if (scope.current() && await store.record(report) && scope.current()) retry()
        }).catch(() => { options.onWarning?.('queue') })
      }
    } catch {
      options.onWarning?.('queue')
    }
  }

  async function prepareCounts(pathName: string): Promise<ReservedCounts | null> {
    const scope = capture()
    if (!scope) return null
    await writes
    if (!scope.current()) return null
    const counts = await store.reserveCounts(pathName)
    return counts ? { ...scope, ...counts } : null
  }

  function discard() {
    if (clearing) return clearing
    // The anonymous batch may stay the same when only crash reporting
    // changes. Do not reopen a queue whose removal could not be confirmed.
    needsClear = true
    active = false
    const revoked = consent
    consent = new AbortController()
    revoked.abort()
    clearing = writes.then(async () => {
      await store.clear()
      needsClear = false
    }).catch(() => { options.onWarning?.('clear') }).finally(() => { clearing = undefined })
    writes = clearing
    return writes
  }

  return {
    record, retry, prepareCounts, discard,
    start() {
      if (detach || stopped) return
      detach = onAppSettingsWritten(settings, () => {
        if (active && !readBatch()) void discard()
      })
      if (readBatch()) retry()
      else void discard()
    },
    stop() {
      stopped = true
      detach?.()
      consent.abort()
    },
    async idle() {
      await writes
      await sending
    },
  }
}
