import { requestWithAbort } from '../bounded-response'
import { buildProblemReportEnvelope, parseCrashReportDsn, type CrashReportEndpoint } from '../crash-report'
import { createReportBudget, readReportResponse, type ReportBudget } from '../crash-reporter'
import { isProxyConnectionFailure } from '../network-failure'
import type { DeliveryOutcome } from './store'
import type { ProblemReport } from './types'

interface ProblemTransport {
  dsn: string
  budget?: ReportBudget
  now(): Date
  signal: AbortSignal
  fetchImpl(url: string, init: RequestInit): Promise<Response>
  fetchDirect?(url: string, init: RequestInit): Promise<Response>
  current?(): boolean
}

// Only failures known to precede transmission allow another route or a
// retry. A timeout, reset, cancellation or generic fetch error may arrive
// after the server has already counted this machine.
export function definitelyUnsent(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const cause = error.cause ?? error
  if (cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string') {
    return /^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ENETDOWN|UND_ERR_CONNECT_TIMEOUT)$/.test(cause.code)
  }
  return /^net::ERR_(NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|CONNECTION_REFUSED|ADDRESS_UNREACHABLE)$/.test(error.message)
}

/** 普通崩溃报告只管发出去。这里需要真正的回执，不能把一个 5xx 当作送达。 */
export async function postProblemReport(
  report: ProblemReport | (() => Promise<ProblemReport | null>),
  options: ProblemTransport,
): Promise<DeliveryOutcome> {
  if (options.signal.aborted) return 'unsent'
  const endpoint = parseCrashReportDsn(options.dsn, 'xingmang-ai-manager')
  if (!endpoint) return 'unsent'
  const budget = options.budget ?? createReportBudget()
  return budget.send(
    () => !options.signal.aborted && options.current?.() !== false,
    {
      async prepare() {
        const detail = typeof report === 'function' ? await report() : report
        const body = detail && buildProblemReportEnvelope(detail, options.now())
        return body ? canContinue => postDetail(endpoint, body, options, canContinue) : null
      },
    },
  ).catch(error => definitelyUnsent(error) || isProxyConnectionFailure(error) ? 'unsent' : 'unknown')
}

async function postDetail(
  endpoint: CrashReportEndpoint,
  body: string,
  options: ProblemTransport,
  canContinue: () => boolean,
): Promise<DeliveryOutcome | 'stop'> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 8_000)
  timeout.unref?.()
  try {
    const signal = AbortSignal.any([options.signal, controller.signal])
    const init: RequestInit = {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-sentry-envelope' },
      credentials: 'omit', redirect: 'manual', cache: 'no-store', body,
      signal,
    }
    let response: Response
    try {
      response = await requestWithAbort(signal, () => options.fetchImpl(endpoint.envelopeUrl, init))
    } catch (error) {
      if (!isProxyConnectionFailure(error)) throw error
      const direct = options.fetchDirect
      if (!direct || signal.aborted || !canContinue()) return 'unsent'
      response = await requestWithAbort(signal, () => direct(endpoint.envelopeUrl, init))
    }
    return await readReportResponse(response, endpoint.origin, signal)
  } finally {
    clearTimeout(timeout)
  }
}
