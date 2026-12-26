import { createContext, useContext, useEffect, useState } from 'react'
import { formatDuration } from './format'

/** 截图比对时要停在固定的一刻，平时就是电脑的时间。 */
export const ClockContext = createContext<() => number>(Date.now)

/** 每秒走一下的用时。只有它自己重画，不带着整段对话一起画。 */
export function Elapsed({ since }: { since: string }) {
  const now = useContext(ClockContext)
  const [, tick] = useState(0)
  useEffect(() => {
    const timer = window.setInterval(() => tick((count) => count + 1), 1000)
    return () => window.clearInterval(timer)
  }, [])
  return formatDuration(now() - Date.parse(since))
}
