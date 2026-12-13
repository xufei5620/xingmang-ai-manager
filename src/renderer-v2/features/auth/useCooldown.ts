import { useEffect, useState } from 'react'
import { remainingCooldown } from './state'

export function useCooldown() {
  const [deadline, setDeadline] = useState(0)
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    if (!deadline) return
    let timer: number | undefined
    function update() {
      window.clearTimeout(timer)
      if (document.visibilityState === 'hidden') return
      const now = Date.now()
      const remaining = remainingCooldown(deadline, now)
      setSeconds(remaining)
      if (!remaining) { setDeadline(0); return }
      // 只在下一次显示的秒数变化时刷新。托盘恢复后按原截止时间算，不延长等待。
      timer = window.setTimeout(update, deadline - now - (remaining - 1) * 1000)
    }
    update()
    document.addEventListener('visibilitychange', update)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', update)
    }
  }, [deadline])
  return { seconds, start: () => { setSeconds(60); setDeadline(Date.now() + 60_000) } }
}
