import { useCallback, useRef } from 'react'
import { useResource } from '../../business-common'

// 仅合并同一账号面板、同一查询正在进行的读。面板按站点和账号重挂，查询参数由
// load 的依赖区分。完成即释放，写入后明确废弃旧读，下单复核和交易本身不经过这里。
export function useAccountRead<T>(load: () => Promise<T>) {
  const pending = useRef<{ load: typeof load; promise: Promise<T> } | null>(null)
  const read = useCallback(() => {
    if (pending.current?.load === load) return pending.current.promise
    const promise = Promise.resolve().then(load).finally(() => {
      if (pending.current?.promise === promise) pending.current = null
    })
    pending.current = { load, promise }
    return promise
  }, [load])
  const resource = useResource(read)
  const refresh = useCallback(() => {
    pending.current = null
    return resource.reload()
  }, [resource.reload])
  function replace(value: Parameters<typeof resource.replace>[0]) {
    pending.current = null
    resource.replace(value)
  }
  return { ...resource, refresh, replace }
}
