import { discardResponseBody, readBoundedResponseText, requestWithAbort } from './bounded-response'
import {
  buildCrashReportEnvelope,
  buildCrashReportEvent,
  crashReportSignature,
  parseCrashReportDsn,
  type CrashReportEndpoint,
  type CrashReportEnvironment,
  type CrashReportInput,
} from './crash-report'
import { classifyNetworkFailure } from './network-failure'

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

export interface ReportBudget {
  available(): boolean
  send(current: () => boolean, attempt: () => Promise<ReportOutcome | 'stop'>): Promise<ReportOutcome>
}

// Both reporters use the same ingest project. Serialize attempts so a refusal
// also covers work already queued by the other reporter. Charge only once,
// immediately before dispatch, even if the proxy needs a direct fallback.
export function createReportBudget(maxEvents = DEFAULT_MAX_EVENTS): ReportBudget {
  let remaining = maxEvents
  let queue = Promise.resolve()
  function available() { return remaining > 0 }
  return {
    available,
    send(current, attempt) {
      const result = queue.then(async (): Promise<ReportOutcome> => {
        if (!available() || !current()) return 'unsent'
        remaining -= 1
        const outcome = await attempt()
        if (outcome !== 'stop') return outcome
        remaining = 0
        return 'unknown'
      }).catch(error => {
        // Electron can reject a manual redirect without exposing a Response.
        if (classifyNetworkFailure(error) === 'intercepted') remaining = 0
        throw error
      })
      queue = result.then(() => undefined, () => undefined)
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
      let body: string
      let signature: string
      try {
        const event = buildCrashReportEvent(input, options.runtime, now())
        signature = crashReportSignature(event)
        if (seen.has(signature)) return
        body = buildCrashReportEnvelope(event, now())
      } catch (error) {
        options.onSendFailure?.(error)
        return
      }
      seen.add(signature)
      lastCrash = budget.send(options.isEnabled, () => postEnvelope(endpoint, body, options))
        .then(() => undefined, error => options.onSendFailure?.(error))
    },
    flush(): Promise<void> {
      return lastCrash.then(() => undefined, () => undefined)
    },
  }
}
