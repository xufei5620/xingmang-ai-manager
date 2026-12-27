import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { UiWindowService } from './bridge'

export interface SignInRetry {
  /** 是电脑没有网络，还是有网络但连不上。 */
  readonly title: string
  readonly retrying: boolean
  retry(): void
}

function subscribe(listener: () => void): () => void {
  window.addEventListener('online', listener)
  window.addEventListener('offline', listener)
  return () => {
    window.removeEventListener('online', listener)
    window.removeEventListener('offline', listener)
  }
}

/** 上次的登录没连上时用的「重试」。网络恢复后主进程自己会再试，这里不另外发。 */
export function useSignInRetry(service: Pick<UiWindowService, 'retrySignIn'> | null, waiting: boolean, notify: (text: string) => void): SignInRetry {
  const online = useSyncExternalStore(subscribe, () => navigator.onLine, () => true)
  const [retrying, setRetrying] = useState(false)
  // 试的时候发现登录已经失效，会直接换到登录页，那就不是网络的事了。
  const stillWaiting = useRef(waiting)
  useEffect(() => { stillWaiting.current = waiting })
  const retry = useCallback(() => {
    function reportOffline() {
      if (stillWaiting.current) notify('仍无法连接，请检查网络后重试')
    }
    if (!service || retrying) return
    setRetrying(true)
    void service.retrySignIn()
      .then((result) => {
        if (!result.ok) notify(result.error.customerMessage)
        else if (!result.data.signedIn) reportOffline()
      })
      .catch(reportOffline)
      .finally(() => setRetrying(false))
  }, [service, retrying, notify])
  return { title: online ? '暂时无法连接' : '网络已断开', retrying, retry }
}
