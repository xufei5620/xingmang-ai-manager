import { useEffect, useRef, useState } from 'react'
import type { UiUpdateSnapshot, UpdatesDomainService } from '../../../core/updates-contract'
import type { UiDomainApi } from '../bridge'

export interface AppUpdate {
  /** 还没读到时是 null，版本号先不写。 */
  readonly currentVersion: string | null
  /** 下好了、等着重启的那一版。`note` 是重启前要先告诉客户的一句。 */
  readonly ready: { readonly version: string; readonly note: string | null } | null
  install(): void
}

interface AppUpdateOptions {
  notify(text: string): void
  /** 在外面点了“重启更新”却没装上：那一行跟着没了，得把客户带到写着原因的那一页去。 */
  onInstallFailed(): void
}

export function readReadyUpdate(snapshot: UiUpdateSnapshot | null): AppUpdate['ready'] {
  return snapshot?.state.status === 'ready' ? { version: snapshot.state.version, note: snapshot.installNote } : null
}

export function isInstallFailure({ state }: UiUpdateSnapshot): boolean {
  return state.status === 'failed' && state.failedStep === 'install'
}

/** 左侧栏的“重启更新”和右下角的版本号用同一份。没接通给 null。 */
export function useAppUpdate(updates: UiDomainApi<UpdatesDomainService> | null, options: AppUpdateOptions): AppUpdate {
  const [snapshot, setSnapshot] = useState<UiUpdateSnapshot | null>(null)
  const asked = useRef(false)
  const latest = useRef(options)
  useEffect(() => { latest.current = options })

  useEffect(() => {
    if (!updates) return undefined
    let current = true
    let heard = false
    function follow(next: UiUpdateSnapshot): void {
      setSnapshot(next)
      if (!asked.current || !isInstallFailure(next)) return
      asked.current = false
      latest.current.onInstallFailed()
    }
    const unsubscribe = updates.subscribe((event) => {
      heard = true
      if (current) follow(event.snapshot)
    })
    // 读的时候变过的以听到的为准。读不到就不写版本号，设置里的“版本更新”会说清为什么。
    void updates.getState().then((result) => { if (current && !heard && result.ok) follow(result.data) }).catch(() => undefined)
    return () => {
      current = false
      unsubscribe()
    }
  }, [updates])

  function install(): void {
    if (!updates) return
    asked.current = true
    void updates.install()
      .then((result) => { if (!result.ok) latest.current.notify(result.error.customerMessage) })
      .catch(() => latest.current.notify('暂时无法重启更新，请稍后再试'))
  }

  const known = updates ? snapshot : null
  return { currentVersion: known?.currentVersion ?? null, ready: readReadyUpdate(known), install }
}
