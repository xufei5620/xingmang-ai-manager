import { useCallback, useEffect, useRef, useState } from 'react'

export interface PendingAction {
  pending: boolean
  run(action: () => void | Promise<void>): void
}

/**
 * 上一下还没有结果时，再点不算。按钮用 aria-disabled 而不是 disabled：
 * disabled 会让键盘的光标丢掉，按回车的人就不知道自己在哪了。
 */
export function usePendingAction(): PendingAction {
  const [pending, setPending] = useState(false)
  const busy = useRef(false)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const run = useCallback((action: () => void | Promise<void>) => {
    if (busy.current) return
    const result = action()
    if (!(result instanceof Promise)) return
    busy.current = true
    setPending(true)
    const finish = () => {
      busy.current = false
      if (mounted.current) setPending(false)
    }
    // 没做成的原因由安装状态、发送状态自己显示，这里只负责把按钮放开。
    result.then(finish, finish)
  }, [])

  return { pending, run }
}
