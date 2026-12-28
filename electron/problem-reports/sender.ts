import { readBoundedResponseText } from '../bounded-response'
import { buildProblemReportEnvelope, parseCrashReportDsn } from '../crash-report'
import { isProxyConnectionFailure } from '../network-failure'
import type { DeliveryOutcome } from './store'
import type { ProblemReport } from './types'

interface ProblemTransport {
  dsn: string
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
export async function postProblemReport(report: ProblemReport, options: ProblemTransport): Promise<DeliveryOutcome> {
  const body = buildProblemReportEnvelope(report, options.now())
  if (!body || options.signal.aborted || options.current?.() === false) return 'unsent'
  const endpoint = parseCrashReportDsn(options.dsn, 'xingmang-ai-manager')
  if (!endpoint) return 'unsent'
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 8_000)
  timeout.unref?.()
  try {
    const init: RequestInit = {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-sentry-envelope' },
      credentials: 'omit', redirect: 'manual', cache: 'no-store', body,
      signal: AbortSignal.any([options.signal, controller.signal]),
    }
    let response: Response
    try {
      response = await options.fetchImpl(endpoint.envelopeUrl, init)
    } catch (error) {
      if (!isProxyConnectionFailure(error)) throw error
      if (!options.fetchDirect || init.signal?.aborted || options.current?.() === false) return 'unsent'
      response = await options.fetchDirect(endpoint.envelopeUrl, init)
    }
    if (response.redirected || (response.url && new URL(response.url).origin !== endpoint.origin)) return 'unknown'
    await readBoundedResponseText(response, 16 * 1024, '问题报告').catch(() => '')
    return response.ok ? 'sent' : 'unknown'
  } catch (error) {
    return definitelyUnsent(error) || isProxyConnectionFailure(error) ? 'unsent' : 'unknown'
  } finally {
    clearTimeout(timeout)
  }
}
