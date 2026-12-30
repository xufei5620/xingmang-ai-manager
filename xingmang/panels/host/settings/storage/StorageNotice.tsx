import { useLayoutEffect, useRef } from 'react'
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
  /** 设置已经开着时不再提示文件夹。找回作品要到应用中心看，仍然告诉客户。 */
  quiet: boolean
  showToast(message: ToastMessage): void
  onOpen(): void
  onRecovered?(): void
}

/** 同一件事一次登录只提一次：硬盘找不到时后台会反复再找，同一个人的登录也会续期，都不能跟着反复弹。换了人由外面重新挂。 */
export function StorageNotice(props: StorageNoticeProps) {
  const { storage, sessionRevision } = props
  const latest = useRef(props)
  const told = useRef(new Set<string>())
  useLayoutEffect(() => { latest.current = props })

  useLayoutEffect(() => {
    const lifetime = new AbortController()
    const { signal } = lifetime
    // 主程序每次续上登录都从零开始数；文件夹的提示则跟着账号。
    let reported = 0
    let pushed = false
    function tell(value: StorageSnapshot): void {
      if (signal.aborted) return
      // 文件夹跟着这次登录的接口；新找回的件数只在主程序统计它的那次登录有效。
      if (value.recoveredWorks !== undefined && value.sessionRevision !== sessionRevision) return
      const snapshot = latest.current.onRecovered ? value : { ...value, recoveredWorks: 0 }
      const notice = describeStorageNotice(snapshot)
      if (!notice) return
      // 两次都是 ready：先建好文件夹，再找回作品。后到的旧快照不能把「查看」换回「更换」。
      const recovered = recoveredCount(snapshot)
      if (recovered) {
        if (recovered <= reported) return
        reported = recovered
      } else if (told.current.has(snapshot.state)) return
      told.current.add(snapshot.state)
      if (!recovered && latest.current.quiet) return
      latest.current.showToast({
        ...notice, signal,
        onAction() {
          if (signal.aborted) return
          if (recovered) latest.current.onRecovered?.()
          else latest.current.onOpen()
        },
      })
    }
    const unsubscribe = storage.subscribe((event) => {
      if (event.type !== 'storage-changed' || event.sessionRevision !== sessionRevision) return
      pushed = true
      tell(event.snapshot)
    })
    void storage.getState().then((result) => { if (!pushed && result.ok) tell(result.data) }).catch(() => undefined)
    return () => {
      lifetime.abort()
      unsubscribe()
    }
  }, [storage, sessionRevision])

  return null
}
