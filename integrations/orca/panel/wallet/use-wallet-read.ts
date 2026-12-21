import { useCallback, useEffect, useState } from 'react'
import { useLatestRequest } from '../../../../src/renderer-v2/latest-request'

interface ReadResult<T> {
  read: () => Promise<T>
  value?: T
  failed?: boolean
}

// 查询条件换了，连下一轮 effect 执行前都不能把旧金额、旧页或旧订单显示到新条件下。
export function useWalletRead<T>(read: () => Promise<T>) {
  const latest = useLatestRequest()
  const [result, setResult] = useState<ReadResult<T>>()
  const reload = useCallback(() => {
    const current = latest.begin()
    setResult(undefined)
    void Promise.resolve().then(async () => {
      if (!current()) return
      try {
        const value = await read()
        if (current()) setResult({ read, value })
      } catch {
        if (current()) setResult({ read, failed: true })
      }
    })
  }, [latest, read])
  useEffect(() => {
    reload()
    return latest.invalidate
  }, [latest, reload])
  const active = result?.read === read ? result : undefined
  return { data: active?.value, loading: !active, failed: Boolean(active?.failed), reload }
}
