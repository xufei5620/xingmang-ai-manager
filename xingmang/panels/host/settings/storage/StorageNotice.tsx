import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { StorageDomainService, StorageSnapshot } from '../../../../core/storage-contract'
import type { ToastMessage } from '../../../ui/Toast'
import type { UiDomainApi } from '../../bridge'

function recoveredCount({ state, recoveredWorks = 0 }: StorageSnapshot): number {
  return state === 'ready' && Number.isSafeInteger(recoveredWorks) && recoveredWorks > 0 ? recoveredWorks : 0
}

/** 登录后要告诉客户一声的事。正常在用就什么都不说。 */
export function describeStorageNotice(snapshot: StorageSnapshot): ToastMessage | null {
  const { state, createdByDefault, displayLocation, earlierFolder } = snapshot
  const recovered = recoveredCount(snapshot)
  if (recovered) return { text: `找回了 ${recovered} 件以前的作品`, actionLabel: '查看' }
  switch (state) {
    case 'ready': return createdByDefault && displayLocation ? { text: `作品将保存在 ${displayLocation}`, actionLabel: '更换' } : null
    case 'check-failed': return { text: '素材文件夹检查失败', actionLabel: '查看' }
    case 'missing': return earlierFolder ? { text: '找到以前的素材文件夹', actionLabel: '查看' } : { text: '尚未设置素材文件夹', actionLabel: '设置' }
    case 'unavailable': return { text: '未找到素材文件夹，请检查硬盘是否接好', actionLabel: '查看' }
    case 'move-paused': return { text: '上次更换素材文件夹未完成', actionLabel: '查看' }
    default: return null
  }
}

interface StorageNoticeProps {
  storage: UiDomainApi<StorageDomainService>
  sessionRevision: number | null
  /** 设置开着时文件夹的事先不弹，关掉以后只说还没解决的那一件。找回作品要到应用中心看，照样告诉客户。 */
  quiet: boolean
  showToast(message: ToastMessage): void
  onOpen(): void
  onRecovered?(): void
}

interface FolderNotice {
  readonly state: StorageSnapshot['state']
  readonly message: ToastMessage
  readonly signal: AbortSignal
}

/** 同一件事一次登录只提一次：硬盘找不到时后台会反复再找，同一个人的登录也会续期，都不能跟着反复弹。换了人由外面重新挂。 */
export function StorageNotice(props: StorageNoticeProps) {
  const { storage, sessionRevision, quiet, showToast } = props
  const [folder, setFolder] = useState<FolderNotice>()
  const latest = useRef(props)
  const told = useRef(new Set<string>())
  useLayoutEffect(() => { latest.current = props })

  useLayoutEffect(() => {
    let current = true
    // 主程序每次续上登录都从零开始数；文件夹的提示则跟着账号。
    let reported = 0
    let pushed = false
    let active: { readonly state?: StorageSnapshot['state']; readonly said: boolean; readonly controller: AbortController } | undefined
    /** 上一件已经过去了，还排在别的按钮后面的也要收走。 */
    function begin(said: boolean, state?: StorageSnapshot['state']): AbortSignal {
      active?.controller.abort()
      active = { state, said, controller: new AbortController() }
      return active.controller.signal
    }
    function tell(value: StorageSnapshot): void {
      if (!current) return
      // 文件夹跟着这次登录的接口；新找回的件数只在主程序统计它的那次登录有效。
      if (value.recoveredWorks !== undefined && value.sessionRevision !== sessionRevision) return
      const snapshot = latest.current.onRecovered ? value : { ...value, recoveredWorks: 0 }
      const recovered = recoveredCount(snapshot)
      const message = describeStorageNotice(snapshot)
      // 两次都是 ready：先建好文件夹，再找回作品。后到的旧快照不能把「查看」换回「更换」。
      if (recovered) {
        if (recovered <= reported || !message) return
        reported = recovered
        told.current.add(snapshot.state)
        const signal = begin(true)
        setFolder(undefined)
        latest.current.showToast({ ...message, signal, onAction() { if (!signal.aborted) latest.current.onRecovered?.() } })
        return
      }
      if (reported > 0 && snapshot.state === 'ready') return
      // 刚登录时先报一次“在用”，还不知道放在哪儿；随后补上位置的那次才有话要说，不能当成重复的。
      if (active?.state === snapshot.state && (active.said || !message)) return
      const signal = begin(message !== null, snapshot.state)
      setFolder(message && !told.current.has(snapshot.state) ? { state: snapshot.state, message, signal } : undefined)
    }
    const unsubscribe = storage.subscribe((event) => {
      if (event.type !== 'storage-changed' || event.sessionRevision !== sessionRevision) return
      pushed = true
      tell(event.snapshot)
    })
    void storage.getState().then((result) => { if (!pushed && result.ok) tell(result.data) }).catch(() => undefined)
    return () => {
      current = false
      active?.controller.abort()
      unsubscribe()
    }
  }, [storage, sessionRevision])

  useEffect(() => {
    if (quiet || !folder || folder.signal.aborted || told.current.has(folder.state)) return
    told.current.add(folder.state)
    const { message, signal } = folder
    showToast({ ...message, signal, onAction() { if (!signal.aborted) latest.current.onOpen() } })
  }, [folder, quiet, showToast])

  return null
}
