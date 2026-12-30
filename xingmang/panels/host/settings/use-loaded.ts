import { useCallback, useEffect, useRef, useState } from 'react'
import type { UiActionHint, UiResult } from '../../../core/index'
import { readResult } from '../../pages/shared/read-result'
import { useLatestRequest } from '../latest-request'

export type Loaded<T> =
  | { readonly status: 'loading' }
  | { readonly status: 'failed'; readonly message: string; readonly actionHint?: UiActionHint }
  | { readonly status: 'ready'; readonly value: T }

const unexpectedMessage = '暂时读不到，请稍后重试。'

export type ReadReason = 'initial' | 'refresh' | 'retry' | 'online'

interface LoadOptions {
  readonly enabled?: boolean
  /** 密钥接口把断网也报作 UNAVAILABLE，其他页面不能因此重试本机错误。 */
  readonly retryOnReconnect?: boolean | 'access'
  readonly timeout?: 'whole' | 'per-page'
  /** 有旧数据的后台重读开始、结束时告诉页面，只为写「正在核对」和挡连点。 */
  readonly onRefreshingChange?: (refreshing: boolean) => void
}

/** 接口约定失败也是返回值；真抛了，按没读到算，不让页面一直转。 */
export async function settle<T, TCode extends string>(call: () => Promise<UiResult<T, TCode>>): Promise<UiResult<T, TCode | 'UNEXPECTED'>> {
  try {
    return await call()
  } catch {
    return { ok: false, error: { code: 'UNEXPECTED', customerMessage: unexpectedMessage, retryable: true } }
  }
}

/**
 * 读一份数据。`load` 变了就重新读，旧的那次晚回来也不算（AGENTS.md T6）。
 * `refresh` 是后台重读：读到之前照旧显示原来的，读不到另给 `refreshFailure`，不换掉原来的数据。`retry` 从转圈开始。
 * `onRefreshingChange` 只跟随最新一次后台查询，超时也算结束。
 * 手动补读用 `refresh('if-idle')`，正在读就等这次。到账、兑换等写入后的核对仍用 `refresh()`，必须拿到写入后的结果。
 * `refreshAfterWrite` 先把已确认写入的部分更新到当前值，再后台核对，避免慢查询或失败让旧操作重新可用。
 * 只有可安全重读的远端查询才开启 retryOnReconnect，且仅重试允许重试的网络错误。
 * retry 返回是否开始了新读取，供同页关联查询去重。换人用 reset，到账推送用 replace，两者都作废旧请求。
 * 分页查询自己对每次请求调用 readResult，不能再给所有页合计限时。翻页前用 current 检查是否仍需读取。
 */
export function useLoaded<T, TCode extends string>(
  load: (current: () => boolean, reason: ReadReason) => Promise<UiResult<T, TCode>>,
  { enabled = true, retryOnReconnect = false, timeout = 'whole', onRefreshingChange }: LoadOptions = {},
) {
  const [data, setData] = useState<Loaded<T>>({ status: 'loading' })
  const [refreshFailure, setRefreshFailure] = useState<string>()
  const latest = useLatestRequest()
  const reconnect = useRef<'idle' | 'reading' | 'reconnected' | 'retrying' | 'failed'>('idle')
  const read = useCallback(async function read(reason: ReadReason): Promise<T | null> {
    if (!enabled) return null
    const quiet = reason === 'refresh' || reason === 'online'
    const current = latest.begin()
    onRefreshingChange?.(quiet)
    reconnect.current = reason === 'online' ? 'retrying' : 'reading'
    // 后台重读开始时旧数据还没有核实，不能提前撤掉上一次的失败提示。
    if (!quiet) {
      setRefreshFailure(undefined)
      setData({ status: 'loading' })
    }
    const reconnected = () => reconnect.current === 'reconnected'
    const query = () => load(current, reason)
    const result = await (timeout === 'per-page' ? settle(query) : readResult(query))
    if (!current()) return null
    const networkFailure = retryOnReconnect && !result.ok && result.error.retryable
      && (result.error.code === 'NETWORK_ERROR' || (retryOnReconnect === 'access' && result.error.code === 'UNAVAILABLE'))
    // 联网通知可能比上一次的失败先到。等结果确定再补读，避免两个请求并发。
    if (networkFailure && reconnected()) return read('online')
    reconnect.current = networkFailure ? 'failed' : 'idle'
    onRefreshingChange?.(false)
    if (result.ok) {
      setRefreshFailure(undefined)
      setData({ status: 'ready', value: result.data })
      return result.data
    }
    if (quiet) setRefreshFailure(result.error.customerMessage)
    setData((shown) => (quiet && shown.status === 'ready' ? shown : { status: 'failed', message: result.error.customerMessage, actionHint: result.error.actionHint }))
    return null
  }, [enabled, latest, load, retryOnReconnect, timeout, onRefreshingChange])
  useEffect(() => {
    if (!enabled) {
      reconnect.current = 'idle'
      setRefreshFailure(undefined)
      setData({ status: 'loading' })
      return
    }
    // 补读时重复收到 online 不算又连了一次。确实再断开，才等下一次 online。
    function offline() {
      if (reconnect.current === 'retrying' || reconnect.current === 'reconnected') reconnect.current = 'reading'
    }
    function online() {
      if (reconnect.current === 'failed') void read('online')
      else if (reconnect.current === 'reading') reconnect.current = 'reconnected'
    }
    void read('initial')
    if (!retryOnReconnect) return latest.invalidate
    window.addEventListener('offline', offline)
    window.addEventListener('online', online)
    return () => {
      window.removeEventListener('offline', offline)
      window.removeEventListener('online', online)
      latest.invalidate()
    }
  }, [enabled, latest, read, retryOnReconnect])
  const canRetry = useCallback(() => enabled && (reconnect.current === 'idle' || reconnect.current === 'failed'), [enabled])
  const refresh = useCallback((mode?: 'if-idle') => {
    if (mode === 'if-idle' && !canRetry()) return Promise.resolve(null)
    return read('refresh')
  }, [canRetry, read])
  const replace = useCallback((value: T) => {
    latest.invalidate()
    reconnect.current = 'idle'
    onRefreshingChange?.(false)
    setRefreshFailure(undefined)
    setData({ status: 'ready', value })
  }, [latest, onRefreshingChange])
  const refreshAfterWrite = useCallback((update: (value: T) => T) => {
    setData((shown) => shown.status === 'ready' ? { status: 'ready', value: update(shown.value) } : shown)
    void read('refresh')
  }, [read])
  const reset = useCallback(() => { void read('initial') }, [read])
  const retry = useCallback(() => {
    if (!canRetry()) return false
    void read('retry')
    return true
  }, [canRetry, read])
  return { data, refreshFailure, refresh, replace, refreshAfterWrite, retry, reset }
}
