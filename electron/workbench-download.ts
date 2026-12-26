import { raceAbort, requestWithAbort } from './bounded-response'

type Preflight = (signal?: AbortSignal | null) => Promise<void>

/** 下载器会把普通错误当作断线。授权失败要停下整个尝试，连并行的测速和下一次换源一起停。 */
export function createWorkbenchDownloadGuard(
  parent: AbortSignal | undefined,
  check: () => void | Promise<void>,
  current?: () => void,
) {
  const denied = new AbortController()
  const signal = parent ? AbortSignal.any([parent, denied.signal]) : denied.signal
  function assertCurrent() {
    signal.throwIfAborted()
    try {
      current?.()
    } catch (error) {
      denied.abort(error)
      throw error
    }
    signal.throwIfAborted()
  }
  async function beforeDownload() {
    assertCurrent()
    try {
      await raceAbort(Promise.resolve(check()), signal)
    } catch (error) {
      denied.abort(error)
      throw error
    }
    assertCurrent()
  }
  return { signal, beforeDownload, assertCurrent }
}

// 桶的余额判断、取签和续签早于真正的 fetch，必须使用这次安装自己的检查，不能串给其他下载。
const preflights = new WeakMap<typeof fetch, Preflight>()

export function workbenchBucketPreflight(fetcher: typeof fetch): Preflight | undefined {
  return preflights.get(fetcher)
}

/** 每次重试、跳转和测速都复核。保留原请求的下载超时，账号/窗口失效时也能单独停止。 */
export function guardedWorkbenchFetch(
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  beforeRequest?: () => void | Promise<void>,
  assertCurrent?: () => void,
): typeof fetch {
  if (!beforeRequest && !assertCurrent) return fetchImpl
  function combined(request?: AbortSignal | null) {
    return request && request !== signal ? AbortSignal.any([signal, request]) : signal
  }
  async function check(active: AbortSignal) {
    active.throwIfAborted()
    assertCurrent?.()
    if (beforeRequest) await raceAbort(Promise.resolve(beforeRequest()), active)
    active.throwIfAborted()
    assertCurrent?.()
  }
  const guarded: typeof fetch = async (input, init) => {
    const active = combined(init?.signal ?? (input instanceof Request ? input.signal : undefined))
    await check(active)
    return requestWithAbort(active, () => {
      assertCurrent?.()
      return fetchImpl(input, { ...init, signal: active })
    })
  }
  preflights.set(guarded, request => check(combined(request)))
  return guarded
}
