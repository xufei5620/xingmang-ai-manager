import { useEffect, useRef, useState } from 'react'
import type { StorageDomainService, StorageSnapshot } from '../../../../core/storage-contract'
import type { ToastMessage } from '../../../ui/Toast'
import type { UiDomainApi } from '../../bridge'

/** 登录后要告诉客户一声的事。正常在用就什么都不说。 */
export function describeStorageNotice({ state, createdByDefault, displayLocation, earlierFolder }: StorageSnapshot): ToastMessage | null {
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
  /** 设置开着时先不弹；关掉以后只说还没解决的那一件。 */
  quiet: boolean
  showToast(message: ToastMessage): void
  onOpen(): void
}

/** 同一件事一次登录只提一次：硬盘找不到时后台会反复再找，同一个人的登录也会续期，都不能跟着反复弹。换了人由外面重新挂。 */
export function StorageNotice({ storage, quiet, showToast, onOpen }: StorageNoticeProps) {
  const [pending, setPending] = useState<{ state: StorageSnapshot['state']; notice: ToastMessage; signal: AbortSignal }>()
  const told = useRef(new Set<string>())

  useEffect(() => {
    let current = true
    let updated = false
    let active: { state: StorageSnapshot['state']; controller: AbortController } | undefined
    function receive(snapshot: StorageSnapshot): void {
      if (!current || active?.state === snapshot.state) return
      // 硬盘接回来了，排在其他按钮后面的“未找到”也要收走。
      active?.controller.abort()
      active = undefined
      const notice = describeStorageNotice(snapshot)
      if (!notice || told.current.has(snapshot.state)) return setPending(undefined)
      active = { state: snapshot.state, controller: new AbortController() }
      setPending({ state: snapshot.state, notice, signal: active.controller.signal })
    }
    const unsubscribe = storage.subscribe((event) => {
      if (event.type !== 'storage-changed') return
      updated = true
      receive(event.snapshot)
    })
    void storage.getState().then((result) => { if (result.ok && !updated) receive(result.data) }).catch(() => undefined)
    return () => {
      current = false
      unsubscribe()
      active?.controller.abort()
    }
  }, [storage])

  useEffect(() => {
    if (quiet || !pending || pending.signal.aborted || told.current.has(pending.state)) return
    told.current.add(pending.state)
    showToast({ ...pending.notice, signal: pending.signal, onAction: onOpen })
  }, [pending, quiet, showToast, onOpen])

  return null
}
