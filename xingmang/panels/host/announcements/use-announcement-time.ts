import { useEffect, useReducer } from 'react'

/** 不等下一轮联网。休眠、改系统时间都可能让原定的计时器晚到。 */
export function useAnnouncementTime(endsAt: string | null | undefined): number {
  const [, refresh] = useReducer((value: number) => value + 1, 0)
  const now = Date.now()
  const deadline = endsAt ? Date.parse(endsAt) : NaN
  const pending = deadline > now
  useEffect(() => {
    if (!pending) return
    let timer: number
    function check() {
      window.clearTimeout(timer)
      const remaining = deadline - Date.now()
      // 长活动也不超过浏览器计时上限。还没到点只校时，不重画。
      if (remaining > 0) timer = window.setTimeout(check, Math.min(remaining, 60_000))
      else refresh()
    }
    check()
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [deadline, pending])
  return now
}
