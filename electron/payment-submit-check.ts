import { AsyncLocalStorage } from 'node:async_hooks'
import { relayEndpointForUrl } from './relay-sites'

interface SubmitCheck {
  target: URL
  check?: () => void
  refused?: { error: unknown }
}

// Keep the callback local to this one POST, across proxy preparation and line changes.
// It must never become part of the request options, headers or body.
const pending = new AsyncLocalStorage<SubmitCheck>()

export async function withPaymentSubmitCheck<T>(target: URL, check: () => void, send: () => Promise<T>): Promise<T> {
  const scope: SubmitCheck = { target, check }
  try {
    return await pending.run(scope, send)
  } catch (error) {
    // 历史站会把请求里抛出的错误统一换成网络故障。发送前拦下的，仍用业务原来的拒绝原因。
    if (scope.refused) throw scope.refused.error
    throw error
  } finally {
    scope.check = undefined
    scope.refused = undefined
  }
}

export function checkPaymentSubmit(method: string, url: string): void {
  const scope = pending.getStore()
  if (!scope?.check || method !== 'POST') return
  const actual = new URL(url)
  if (actual.pathname !== scope.target.pathname || actual.search !== scope.target.search) return
  if (actual.origin !== scope.target.origin) {
    const site = relayEndpointForUrl(scope.target.href)
    if (!site || relayEndpointForUrl(url)?.siteId !== site.siteId) return
  }
  try {
    scope.check()
  } catch (error) {
    scope.refused = { error }
    throw new Error('付款前复核未通过')
  }
}
