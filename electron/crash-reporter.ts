import { discardResponseBody, readBoundedResponseText, requestWithAbort } from './bounded-response'
import {
  buildCrashReportEnvelope,
  buildCrashReportEvent,
  crashReportSignature,
  parseCrashReportDsn,
  type CrashReportEndpoint,
  type CrashReportEnvironment,
  type CrashReportEvent,
  type CrashReportInput,
} from './crash-report'
import { classifyNetworkFailure, isProxyConnectionFailure } from './network-failure'

export interface CrashReporterOptions {
  dsn: string
  runtime: CrashReportEnvironment
  /** Re-read on every report so turning the switch off takes effect at once. */
  isEnabled: () => boolean
  /** Narrower than `typeof fetch` on purpose: this module only ever posts to
   *  one absolute https URL, so the host can hand over net.fetch without any
   *  Request/URL overload juggling. */
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>
  clientName: string
  now?: () => Date
  /** Send failures are recorded locally; they are never retried or surfaced. */
  onSendFailure?: (error: unknown) => void
  budget?: ReportBudget
  maxEventsPerSession?: number
  timeoutMs?: number
}

export interface CrashReporter {
  /** False when the DSN is unusable; the switch is consulted per report. */
  readonly configured: boolean
  report(input: CrashReportInput): void
  /** Resolves once every queued send has settled. Used by tests and shutdown. */
  flush(): Promise<void>
}

const DEFAULT_MAX_EVENTS = 20
const DEFAULT_TIMEOUT_MS = 8_000
const MAX_RESPONSE_BYTES = 16 * 1024
const redirectStatuses = new Set([301, 302, 303, 307, 308])

type ReportOutcome = 'sent' | 'unsent' | 'unknown'
type ReportAttempt = (canContinue: () => boolean) => Promise<ReportOutcome | 'stop'>
interface QueuedReport {
  prepare(): Promise<ReportAttempt | null>
}

export interface ReportBudget {
  available(): boolean
  send(current: () => boolean, report: ReportAttempt | QueuedReport, priority?: 'fatal'): Promise<ReportOutcome>
}

// Only failures known to precede transmission allow another route or a
// refund. A reset, cancellation or generic timeout may follow delivery.
export function definitelyUnsent(error: unknown): boolean {
  if (isProxyConnectionFailure(error)) return true
  if (!(error instanceof Error)) return false
  const cause = error.cause ?? error
  if (cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string') {
    return /^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ENETDOWN|UND_ERR_CONNECT_TIMEOUT)$/.test(cause.code)
  }
  return /^net::ERR_(NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|CONNECTION_REFUSED|ADDRESS_UNREACHABLE)$/.test(error.message)
}

// Both reporters use the same ingest project. Reserve a durable detail only
// at the head of the queue and charge once, immediately before dispatch.
export function createReportBudget(maxEvents = DEFAULT_MAX_EVENTS): ReportBudget {
  let remaining = maxEvents
  // An earlier request may still return a slot after a fatal refusal.
  let halted = false
  let queue: Promise<void> | undefined
  let fatal: Promise<void> | undefined
  function available() { return !halted && remaining > 0 }
  return {
    available,
    send(current, report, priority) {
      // Only the first fatal main-process exception has a three-second exit
      // deadline. Let an already received refusal settle, but don't wait for
      // an eight-second request. All ordinary work waits for this result too.
      const urgent = priority === 'fatal' && !fatal
      const ready = urgent && queue ? new Promise<void>(resolve => setImmediate(resolve)) : queue ?? Promise.resolve()
      let charged = false
      const result = ready.then(async (): Promise<ReportOutcome> => {
        const previousFatal = fatal
        if (!urgent && previousFatal) await previousFatal
        // A fatal send that overtook disk I/O or a failed proxy may stop
        // reporting. Defer this detail instead of racing it on another route.
        const canContinue = () => !halted && previousFatal === fatal && current()
        let attempt: ReportAttempt | null
        if (typeof report === 'function') attempt = report
        else {
          if (!available() || !current()) return 'unsent'
          attempt = await report.prepare()
        }
        if (!attempt || !available() || !canContinue()) return 'unsent'
        remaining -= 1
        charged = true
        const outcome = await attempt(canContinue)
        if (outcome === 'unsent') remaining += 1
        if (outcome !== 'stop') return outcome
        halted = true
        return 'unknown'
      }).catch(error => {
        // Electron can reject a manual redirect without exposing a Response.
        if (classifyNetworkFailure(error) === 'intercepted') halted = true
        if (charged && definitelyUnsent(error)) remaining += 1
        throw error
      })
      const settled = result.then(() => undefined, () => undefined)
      if (urgent) fatal = settled
      else queue = settled
      return result
    },
  }
}

function shouldStopReporting(response: Response, origin: string): boolean {
  if (response.status === 429 || response.status === 413) return true
  if (response.redirected || response.type === 'opaqueredirect' || redirectStatuses.has(response.status)) return true
  try {
    return !!response.url && new URL(response.url).origin !== origin
  } catch {
    return true
  }
}

export async function readReportResponse(response: Response, origin: string, signal: AbortSignal): Promise<'stop' | 'sent' | 'unknown'> {
  if (shouldStopReporting(response, origin)) {
    discardResponseBody(response.body)
    return 'stop'
  }
  // Only the status is a receipt. Bound draining the body as well, since a
  // stalled stream would otherwise block both reporters for the whole session.
  await readBoundedResponseText(response, MAX_RESPONSE_BYTES, '问题报告', { guard: { signal } }).catch(() => '')
  return response.ok ? 'sent' : 'unknown'
}

export function inactiveCrashReporter(): CrashReporter {
  return { configured: false, report: () => undefined, flush: () => Promise.resolve() }
}

async function postEnvelope(
  endpoint: CrashReportEndpoint,
  body: string,
  options: CrashReporterOptions,
): Promise<'sent' | 'stop' | 'unknown'> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  timeout.unref?.()
  try {
    const response = await requestWithAbort(controller.signal, () => options.fetchImpl(endpoint.envelopeUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-sentry-envelope' },
      body,
      // The ingest endpoint never sets cookies we want, and the Electron
      // session jar holds the account's own refresh cookie (I3).
      credentials: 'omit',
      // A redirect would carry the stack trace to a host the DSN never named.
      redirect: 'manual',
      signal: controller.signal,
    }))
    return await readReportResponse(response, endpoint.origin, controller.signal)
  } finally {
    clearTimeout(timeout)
  }
}

export function createCrashReporter(options: CrashReporterOptions): CrashReporter {
  const endpoint = parseCrashReportDsn(options.dsn, options.clientName)
  if (!endpoint) return inactiveCrashReporter()

  const now = options.now ?? (() => new Date())
  const maxEvents = options.maxEventsPerSession ?? DEFAULT_MAX_EVENTS
  const budget = options.budget ?? createReportBudget(maxEvents)
  const seen = new Set<string>()
  let lastCrash = Promise.resolve()

  return {
    configured: true,
    report(input: CrashReportInput): void {
      if (seen.size >= maxEvents || !budget.available() || !options.isEnabled()) return
      let event: CrashReportEvent
      let signature: string
      try {
        event = buildCrashReportEvent(input, options.runtime, now())
        signature = crashReportSignature(event)
        if (seen.has(signature)) return
      } catch (error) {
        options.onSendFailure?.(error)
        return
      }
      seen.add(signature)
      let dispatched = false
      const priority = input.source === 'main' && input.level === 'fatal' ? 'fatal' : undefined
      const sent = budget.send(options.isEnabled, {
        async prepare() {
          // Recheck queued data with the current privacy context before charging the shared budget.
          const body = buildCrashReportEnvelope(event, now())
          return () => {
            dispatched = true
            return postEnvelope(endpoint, body, options)
          }
        },
      }, priority).then(outcome => {
        if (outcome === 'unsent') seen.delete(signature)
      }, error => {
        if (!dispatched || definitelyUnsent(error)) seen.delete(signature)
        options.onSendFailure?.(error)
      })
      lastCrash = Promise.all([lastCrash, sent]).then(() => undefined)
    },
    flush(): Promise<void> {
      return lastCrash.then(() => undefined, () => undefined)
    },
  }
}
