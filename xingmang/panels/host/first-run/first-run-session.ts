import { useEffect, useState } from 'react'
import type { FirstRunDomainEvent, FirstRunDomainService, FirstRunSnapshot } from '../../../core/first-run-contract'
import type { UiDomainApi } from '../bridge'

declare module '../bridge' {
  interface UiDomainApis { readonly firstRun: UiDomainApi<FirstRunDomainService> }
}

/** 一条事件并进首页手里的那一份。换了账号就整份丢掉，等重新读。 */
export function applyFirstRunEvent(snapshot: FirstRunSnapshot, event: FirstRunDomainEvent): FirstRunSnapshot | null {
  switch (event.type) {
    case 'install-state-changed':
      return { ...snapshot, installState: event.installState }
    case 'other-installs-changed':
      return { ...snapshot, otherInstalls: event.otherInstalls }
    case 'pending-send-changed':
      return { ...snapshot, pendingSend: event.pendingSend }
    case 'default-tool-changed':
      return { ...snapshot, defaultTool: event.defaultTool }
    case 'upgrade-notice-changed':
      return { ...snapshot, upgradeNotice: event.upgradeNotice }
    case 'account-scope-reset':
      return null
  }
}

/** 先订阅再读，读的这段时间里来的事件补在读到的那份上，不会漏掉「装好了」。读不到就给 null，首页照常能用。 */
export function watchFirstRun(
  firstRun: Pick<UiDomainApi<FirstRunDomainService>, 'getState' | 'subscribe'>,
  onChange: (snapshot: FirstRunSnapshot | null) => void,
): () => void {
  let active = true
  let snapshot: FirstRunSnapshot | null = null
  /** 正在读的时候来的事件先记着，读完补上；没在读时是 null。 */
  let early: FirstRunDomainEvent[] | null = null

  function update(next: FirstRunSnapshot | null): void {
    snapshot = next
    onChange(next)
  }

  function read(): void {
    const missed: FirstRunDomainEvent[] = []
    early = missed
    void firstRun.getState().then((result) => {
      if (!active) return
      early = null
      update(result.ok
        ? missed.reduce<FirstRunSnapshot | null>((current, event) => current && applyFirstRunEvent(current, event), result.data)
        : null)
    }, () => {
      if (!active) return
      early = null
      update(null)
    })
  }

  const unsubscribe = firstRun.subscribe((event) => {
    if (!active) return
    if (early) early.push(event)
    else if (snapshot && event.type !== 'account-scope-reset') update(applyFirstRunEvent(snapshot, event))
    else {
      // 换了账号，或者上一次没读到：手里的不作数，重新读一次。
      if (snapshot) update(null)
      read()
    }
  })
  read()
  return () => {
    active = false
    unsubscribe()
  }
}

/** 首页用的那一份。`firstRun` 没接通时传 undefined，一直是 null。 */
export function useFirstRunSnapshot(firstRun: UiDomainApi<FirstRunDomainService> | undefined): FirstRunSnapshot | null {
  const [snapshot, setSnapshot] = useState<FirstRunSnapshot | null>(null)
  useEffect(() => {
    setSnapshot(null)
    return firstRun && watchFirstRun(firstRun, setSnapshot)
  }, [firstRun])
  return snapshot
}
