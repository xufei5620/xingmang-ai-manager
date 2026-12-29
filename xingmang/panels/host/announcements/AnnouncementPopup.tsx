import { useEffect, useReducer, useState } from 'react'
import type { AnnouncementsDomainService, AnnouncementsSnapshot } from '../../../core/announcements-contract'
import { AnnouncementDialog } from '../../app/AnnouncementDialog'
import defaultPicture from '../../assets/announcements/release-1.0.webp'
import type { UiDomainApi } from '../bridge'
import { buildAnnouncementView, type AnnouncementView } from './announcement-view'
import { advancePopupQueue, emptyPopupQueue } from './popup-queue'
import { useWithdrawal, withdrawnNotice } from './use-announcement-reader'

declare module '../bridge' {
  interface UiDomainApis { readonly announcements: UiDomainApi<AnnouncementsDomainService> }
}

export interface AnnouncementPopupProps {
  readonly announcements: UiDomainApi<AnnouncementsDomainService>
  readonly canRecharge: boolean
  onRecharge(): void
  onNotify(text: string): void
}

/** 主进程说该弹哪一条就弹哪一条；打开时主进程就记成读过，所以关掉以后、下次打开都不会再弹。 */
export function AnnouncementPopup({ announcements, canRecharge, onRecharge, onNotify }: AnnouncementPopupProps) {
  const [{ currentId }, advance] = useReducer(advancePopupQueue, emptyPopupQueue)
  const [view, setView] = useState<AnnouncementView | null>(null)

  useEffect(() => {
    let current = true
    function follow(snapshot: AnnouncementsSnapshot): void {
      if (current) advance({ type: 'announced', popupId: snapshot.popupId })
    }
    const unsubscribe = announcements.subscribe((event) => follow(event.snapshot))
    void announcements.getSnapshot().then((result) => { if (result.ok) follow(result.data) }).catch(() => undefined)
    return () => {
      current = false
      unsubscribe()
    }
  }, [announcements])

  useEffect(() => {
    if (!currentId) return undefined
    const id = currentId
    let current = true
    void announcements.open({ id }).then((result) => {
      if (!current) return
      if (result.ok) setView(buildAnnouncementView(result.data, defaultPicture, canRecharge))
      else advance({ type: 'finished', id })
    }).catch(() => { if (current) advance({ type: 'finished', id }) })
    return () => { current = false }
    // 弹出来以后「充值」入口开没开变了也不重开这一条。
  }, [announcements, currentId])

  function close(): void {
    setView(null)
    if (currentId) advance({ type: 'finished', id: currentId })
  }

  useWithdrawal(announcements, currentId, () => {
    // 还没弹出来的就当没有过；正看着的突然收起来，得说一声为什么。
    if (view) onNotify(withdrawnNotice)
    close()
  })

  if (!view) return null

  return (
    <AnnouncementDialog
      announcement={view.dialog}
      onClose={close}
      onAccept={() => {
        close()
        if (view.opensRecharge) onRecharge()
      }}
    />
  )
}
