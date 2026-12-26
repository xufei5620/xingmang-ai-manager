import { useEffect, useState } from 'react'
import type { AnnouncementsDomainService, AnnouncementsSnapshot } from '../../../core/announcements-contract'
import { AnnouncementDialog } from '../../app/AnnouncementDialog'
import defaultPicture from '../../assets/announcements/release-1.0.webp'
import type { UiDomainApi } from '../bridge'
import { buildAnnouncementView, type AnnouncementView } from './announcement-view'

declare module '../bridge' {
  interface UiDomainApis { readonly announcements: UiDomainApi<AnnouncementsDomainService> }
}

export interface AnnouncementPopupProps {
  readonly announcements: UiDomainApi<AnnouncementsDomainService>
  readonly canRecharge: boolean
  onRecharge(): void
}

/** 主进程说该弹哪一条就弹哪一条；打开时主进程就记成读过，所以关掉以后、下次打开都不会再弹。 */
export function AnnouncementPopup({ announcements, canRecharge, onRecharge }: AnnouncementPopupProps) {
  const [popupId, setPopupId] = useState<string | null>(null)
  const [view, setView] = useState<AnnouncementView | null>(null)

  useEffect(() => {
    let current = true
    function follow(snapshot: AnnouncementsSnapshot): void {
      // 打开以后主进程会说「没有要弹的了」，眼前这一条留给客户自己关。
      if (current && snapshot.popupId) setPopupId(snapshot.popupId)
    }
    const unsubscribe = announcements.subscribe((event) => follow(event.snapshot))
    void announcements.getSnapshot().then((result) => { if (result.ok) follow(result.data) }).catch(() => undefined)
    return () => {
      current = false
      unsubscribe()
    }
  }, [announcements])

  useEffect(() => {
    if (!popupId) return undefined
    let current = true
    void announcements.open({ id: popupId }).then((result) => {
      if (current && result.ok) setView(buildAnnouncementView(result.data, defaultPicture, canRecharge))
    }).catch(() => undefined)
    return () => { current = false }
    // 弹出来以后「充值」入口开没开变了也不重开这一条。
  }, [announcements, popupId])

  if (!view) return null

  function close(): void {
    setView(null)
    setPopupId(null)
  }

  return (
    <AnnouncementDialog
      announcement={view.dialog}
      onClose={close}
      onAccept={() => {
        close()
        if (view?.opensRecharge) onRecharge()
      }}
    />
  )
}
