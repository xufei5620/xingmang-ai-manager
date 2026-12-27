import { useCallback, useEffect, useState } from 'react'
import type { UiActionHint, UiResult } from '../../../core/index'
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
 * `refresh` 是后台重读：读到之前照旧显示原来的，读不到也不拿失败盖掉它。`retry` 从转圈开始。
 */
export function useLoaded<T, TCode extends string>(load: () => Promise<UiResult<T, TCode>>): { readonly data: Loaded<T>; refresh(): void; retry(): void } {
  const [data, setData] = useState<Loaded<T>>({ status: 'loading' })
  const latest = useLatestRequest()
  const read = useCallback((quiet: boolean) => {
    const current = latest.begin()
    if (!quiet) setData({ status: 'loading' })
    void settle(load).then((result) => {
      if (!current()) return
      if (result.ok) setData({ status: 'ready', value: result.data })
      else setData((shown) => (quiet && shown.status === 'ready' ? shown : { status: 'failed', message: result.error.customerMessage, actionHint: result.error.actionHint }))
    })
  }, [latest, load])
  useEffect(() => {
    read(false)
    return latest.invalidate
  }, [latest, read])
  const refresh = useCallback(() => read(true), [read])
  const retry = useCallback(() => read(false), [read])
  return { data, refresh, retry }
}
