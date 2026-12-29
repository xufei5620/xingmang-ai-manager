import { useCallback, useEffect, useRef, useState } from 'react'
import type { UiActionHint, UiResult } from '../../../core/index'
import { readResult } from '../../pages/shared/read-result'
import { useLatestRequest } from '../latest-request'

export type Loaded<T> =
  | { readonly status: 'loading' }
  | { readonly status: 'failed'; readonly message: string; readonly actionHint?: UiActionHint }
  | { readonly status: 'ready'; readonly value: T }

const unexpectedMessage = '暂时读不到，请稍后重试。'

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
 * `refreshAfterWrite` 先把已确认写入的部分更新到当前值，再后台核对，避免慢查询或失败让旧操作重新可用。
 * 只有可安全重读的远端查询才开启 retryOnReconnect，且仅重试允许重试的网络错误。
 * 分页查询自己对每次请求调用 readResult，不能再给所有页合计限时。翻页前用 current 检查是否仍需读取。
 */
export function useLoaded<T, TCode extends string>(
  load: (current: () => boolean) => Promise<UiResult<T, TCode>>,
  { retryOnReconnect = false, timeout = 'whole', onRefreshingChange }: {
    readonly retryOnReconnect?: boolean
    readonly timeout?: 'whole' | 'per-page'
    readonly onRefreshingChange?: (refreshing: boolean) => void
  } = {},
): { readonly data: Loaded<T>; readonly refreshFailure?: string; refresh(): void; refreshAfterWrite(update: (value: T) => T): void; retry(): void } {
  const [data, setData] = useState<Loaded<T>>({ status: 'loading' })
  const [refreshFailure, setRefreshFailure] = useState<string>()
  const latest = useLatestRequest()
  const reconnect = useRef<'idle' | 'reading' | 'reconnected' | 'failed'>('idle')
  const read = useCallback(function read(quiet: boolean, afterReconnect = false) {
    const current = latest.begin()
    onRefreshingChange?.(quiet)
    reconnect.current = retryOnReconnect && !afterReconnect ? 'reading' : 'idle'
    // 后台重读开始时旧数据还没有核实，不能提前撤掉上一次的失败提示。
    if (!quiet) {
      setRefreshFailure(undefined)
      setData({ status: 'loading' })
    }
    const query = () => load(current)
    const response = timeout === 'per-page' ? settle(query) : readResult(query)
    void response.then((result) => {
      if (!current()) return
      const networkFailure = retryOnReconnect && !result.ok && result.error.code === 'NETWORK_ERROR' && result.error.retryable
      // 联网通知可能比上一次的失败先到。等结果确定再补读，避免两个请求并发。
      if (networkFailure && reconnect.current === 'reconnected') {
        read(quiet, true)
        return
      }
      reconnect.current = networkFailure ? 'failed' : 'idle'
      onRefreshingChange?.(false)
      if (result.ok) {
        setRefreshFailure(undefined)
        setData({ status: 'ready', value: result.data })
      } else {
        if (quiet) setRefreshFailure(result.error.customerMessage)
        setData((shown) => (quiet && shown.status === 'ready' ? shown : { status: 'failed', message: result.error.customerMessage, actionHint: result.error.actionHint }))
      }
    })
  }, [latest, load, retryOnReconnect, timeout, onRefreshingChange])
  useEffect(() => {
    function online() {
      if (reconnect.current === 'failed') read(true, true)
      else if (reconnect.current === 'reading') reconnect.current = 'reconnected'
    }
    read(false)
    if (!retryOnReconnect) return latest.invalidate
    window.addEventListener('online', online)
    return () => {
      window.removeEventListener('online', online)
      latest.invalidate()
    }
  }, [latest, read, retryOnReconnect])
  const refresh = useCallback(() => read(true), [read])
  const refreshAfterWrite = useCallback((update: (value: T) => T) => {
    setData((shown) => shown.status === 'ready' ? { status: 'ready', value: update(shown.value) } : shown)
    read(true)
  }, [read])
  const retry = useCallback(() => read(false), [read])
  return { data, refreshFailure, refresh, refreshAfterWrite, retry }
}
