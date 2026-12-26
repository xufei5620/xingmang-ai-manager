import { useEffect, useRef, useState } from 'react'
import type { InstallView } from './types'

const readyNoticeMilliseconds = 2600

/** “已就绪”只在眼看着它装好时出现一会儿。打开软件时本来就装好的，不用专门说一遍。 */
export function useInstallNotice(view: InstallView | undefined): InstallView | undefined {
  const previous = useRef(view?.status)
  const [celebrating, setCelebrating] = useState(false)
  const status = view?.status

  useEffect(() => {
    const before = previous.current
    previous.current = status
    if (status !== 'ready' || before === undefined || before === 'ready') {
      setCelebrating(false)
      return
    }
    setCelebrating(true)
    const timer = window.setTimeout(() => setCelebrating(false), readyNoticeMilliseconds)
    return () => window.clearTimeout(timer)
  }, [status])

  return status === 'ready' && !celebrating ? undefined : view
}
