import { useContext, useEffect, useReducer } from 'react'
import type { AnnouncementsDomainService, AnnouncementsSnapshot } from '../../../core/announcements-contract'
import type { UiDomainApi } from '../bridge'
import { advancePopupQueue, emptyPopupQueue } from './popup-queue'
import { AnnouncementsPaused, useAnnouncementDialog } from './use-announcement-reader'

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
export function AnnouncementPopup(options: AnnouncementPopupProps) {
  const { announcements } = options
  const paused = useContext(AnnouncementsPaused)
  const [{ currentId }, advance] = useReducer(advancePopupQueue, emptyPopupQueue)

  useEffect(() => {
    // 打开就会记已读。更新提示解除后再取最新列表，已在读的那一条由阅读器保留。
    if (paused) return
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
  }, [announcements, paused])

  return useAnnouncementDialog(options, currentId, () => {
    if (currentId) advance({ type: 'finished', id: currentId })
  }, true).dialog
}
