import { useCallback, useState, useSyncExternalStore } from 'react'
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
export function useSignInRetry(service: Pick<UiWindowService, 'retrySignIn'> | null, notify: (text: string) => void): SignInRetry {
  const online = useSyncExternalStore(subscribe, () => navigator.onLine, () => true)
  const [retrying, setRetrying] = useState(false)
  const retry = useCallback(() => {
    if (!service || retrying) return
    setRetrying(true)
    void service.retrySignIn()
      .then((result) => {
        if (!result.ok) notify(result.error.customerMessage)
        else if (!result.data.signedIn) notify('仍无法连接，请检查网络后重试')
      })
      .catch(() => notify('仍无法连接，请检查网络后重试'))
      .finally(() => setRetrying(false))
  }, [service, retrying, notify])
  return { title: online ? '暂时无法连接' : '网络已断开', retrying, retry }
}
