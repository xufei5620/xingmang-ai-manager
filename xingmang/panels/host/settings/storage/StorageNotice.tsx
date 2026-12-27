import { useEffect, useRef } from 'react'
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
  /** 设置已经开着时客户正看着那一段，不再弹。 */
  quiet: boolean
  showToast(message: ToastMessage): void
  onOpen(): void
}

/** 同一件事一次登录只提一次：硬盘找不到时后台会反复再找，同一个人的登录也会续期，都不能跟着反复弹。换了人由外面重新挂。 */
export function StorageNotice({ storage, quiet, showToast, onOpen }: StorageNoticeProps) {
  const latest = useRef({ quiet, showToast, onOpen })
  const told = useRef(new Set<string>())
  useEffect(() => { latest.current = { quiet, showToast, onOpen } })

  useEffect(() => {
    let current = true
    function tell(snapshot: StorageSnapshot): void {
      const notice = describeStorageNotice(snapshot)
      if (!current || !notice || told.current.has(snapshot.state)) return
      told.current.add(snapshot.state)
      if (!latest.current.quiet) latest.current.showToast({ ...notice, onAction: () => latest.current.onOpen() })
    }
    const unsubscribe = storage.subscribe((event) => { if (event.type === 'storage-changed') tell(event.snapshot) })
    void storage.getState().then((result) => { if (result.ok) tell(result.data) }).catch(() => undefined)
    return () => {
      current = false
      unsubscribe()
    }
  }, [storage])

  return null
}
