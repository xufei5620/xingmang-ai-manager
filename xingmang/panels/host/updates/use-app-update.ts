import { useEffect, useRef, useState } from 'react'
import type { UiUpdateSnapshot, UpdatesDomainService } from '../../../core/updates-contract'
import type { UiDomainApi } from '../bridge'

export interface AppUpdate {
  /** 必须更新的弹窗和侧栏共用一次读取、同一个订阅。离开前的确认答完还要核对这一份。 */
  readonly snapshot: UiUpdateSnapshot | null
  isCurrent(): boolean
  /** 还没读到时是 null，版本号先不写。 */
  readonly currentVersion: string | null
  /** 下好了、等着重启的那一版。`note` 是重启前要先告诉客户的一句。 */
  readonly ready: { readonly version: string; readonly note: string | null } | null
  /** 只装客户点的那一版。中间还要问别的话，答完时可能已经换了一版。 */
  install(version: string): void
}

interface AppUpdateOptions {
  notify(text: string): void
  /** 在外面点了“重启更新”却没装上：那一行跟着没了，得把客户带到写着原因的那一页去。 */
  onInstallFailed(): void
}

export function readReadyUpdate(snapshot: UiUpdateSnapshot | null): AppUpdate['ready'] {
  return snapshot?.state.status === 'ready' ? { version: snapshot.state.version, note: snapshot.installNote } : null
}

/**
 * 点了“重启更新”以后又来了一份状态，这次重启算怎么样了。
 * 本地的安装包没了要重新下载，主进程报的是下载失败，对客户来说一样是没装上；
 * 离开过“已下载”以后再失败的，是后台自己在下，不关这次点击的事。
 */
export function readInstallOutcome(version: string, { state }: UiUpdateSnapshot): 'waiting' | 'failed' | 'over' {
  if (state.status === 'ready' && state.version === version) return 'waiting'
  return state.status === 'failed' && state.version === version ? 'failed' : 'over'
}

/** 客户答应的是 `version`，这时下好的已经不是它了，就告诉客户，不替客户改装别的。还是它给 null。 */
export function describeChangedUpdate(version: string, snapshot: UiUpdateSnapshot | null, retry = false): string | null {
  const state = snapshot?.state
  if (state?.status === 'ready') return state.version === version ? null : `更新已换成 ${state.version}，请重新点击“重启更新”`
  if (state?.status === 'outdated') return state.blockedMessage ?? '此版本低于最低版本要求，请重新检查更新。'
  if (state?.status === 'failed' && state.failedStep === 'install' && !state.manualInstallOnly) {
    if (state.version !== version) return `更新已换成 ${state.version}，请重新点击“重新安装”`
    if (retry) return null
  }
  if (state && 'version' in state && state.version && state.version !== version) return `更新已换成 ${state.version}，请在版本更新页核对后再操作`
  return `${version} 已不能安装，当前版本可继续使用`
}

/** 左侧栏的“重启更新”和右下角的版本号用同一份。没接通给 null。 */
export function useAppUpdate(updates: UiDomainApi<UpdatesDomainService> | null, options: AppUpdateOptions): AppUpdate {
  const [received, setReceived] = useState<{ source: typeof updates; snapshot: UiUpdateSnapshot } | null>(null)
  /** 最近一次听到的。问话要等客户答，答完时画面上那一份可能已经旧了。 */
  const heardLast = useRef<UiUpdateSnapshot | null>(null)
  /** 从左侧栏点了“重启更新”、还没有结果的那一版。 */
  const asked = useRef<string | null>(null)
  const latest = useRef(options)
  useEffect(() => { latest.current = options })

  useEffect(() => {
    if (!updates) return undefined
    let current = true
    let heard = false
    function follow(next: UiUpdateSnapshot): void {
      heardLast.current = next
      setReceived({ source: updates, snapshot: next })
      if (asked.current === null) return
      const outcome = readInstallOutcome(asked.current, next)
      if (outcome === 'waiting') return
      asked.current = null
      if (outcome === 'failed') latest.current.onInstallFailed()
    }
    const unsubscribe = updates.subscribe((event) => {
      heard = true
      if (!current) return
      if (event.installChangedFrom) {
        asked.current = null
        latest.current.notify(describeChangedUpdate(event.installChangedFrom, event.snapshot, true) ?? '安装包已更换，请核对后重新点击安装')
      }
      follow(event.snapshot)
    })
    // 读的时候变过的以听到的为准。读不到就不写版本号，设置里的“版本更新”会说清为什么。
    void updates.getState().then((result) => {
      if (!current || heard) return
      if (result.ok) follow(result.data)
      else setReceived(null)
    }).catch(() => {
      if (current && !heard) setReceived(null)
    })
    return () => {
      current = false
      heardLast.current = null
      unsubscribe()
    }
  }, [updates])

  function install(version: string): void {
    if (!updates) return
    const changed = describeChangedUpdate(version, heardLast.current)
    if (changed) return latest.current.notify(changed)
    asked.current = version
    function refuse(text: string): void {
      asked.current = null
      latest.current.notify(text)
    }
    void updates.install({ version })
      .then((result) => { if (!result.ok) refuse(result.error.customerMessage) })
      .catch(() => refuse('暂时无法重启更新，请稍后再试'))
  }

  // 登录过期时更新服务也会换一份。回读期间保留原来的遮挡，不能短暂露出重新登录框，
  // 也不能用上一个接口的状态安装。新接口明确读失败时才解除旧提示。
  const known = updates && received?.source === updates ? received.snapshot : null
  return {
    snapshot: known ?? (updates && received?.snapshot.required ? received.snapshot : null),
    isCurrent: () => known !== null && heardLast.current === known,
    currentVersion: known?.currentVersion ?? null,
    ready: readReadyUpdate(known),
    install,
  }
}
