import { useEffect, useState } from 'react'
import type { AnnouncementsDomainService, AnnouncementsSnapshot, AnnouncementSummary } from '../../../core/announcements-contract'
import { AnnouncementDialog } from '../../app/AnnouncementDialog'
import { TopBarNews } from '../../app/TopBar'
import defaultPicture from '../../assets/announcements/release-1.0.webp'
import type { UiDomainApi } from '../bridge'
import { useLatestRequest } from '../latest-request'
import { readAnnouncement } from '../messages/use-messages'
import { buildAnnouncementView, type AnnouncementView } from './announcement-view'

/** 第一次登录时以前的公告全算没看过，过了一个月的就不摆出来了，消息里照样看得到。 */
const oldAfter = 30 * 24 * 60 * 60 * 1000

/**
 * 只看最新的那一条：没看过、也不是正要弹出来的，才放到窗口顶上。
 * 不拿更早的来补，免得关掉一条又冒出一条。
 */
export function pickBarAnnouncement(snapshot: AnnouncementsSnapshot | null, closedId: string | null, now: number): AnnouncementSummary | null {
  const newest = snapshot?.items[0]
  if (!newest?.unread || newest.id === snapshot?.popupId || newest.id === closedId) return null
  return newest.publishedAt !== null && now - Date.parse(newest.publishedAt) > oldAfter ? null : newest
}

export interface BarAnnouncementProps {
  readonly announcements: UiDomainApi<AnnouncementsDomainService>
  readonly canRecharge: boolean
  onRecharge(): void
  onNotify(text: string): void
}

/** 窗口顶上那一行公告，点开看全文。打开、关掉都算看过，下次打开星芒不再摆出来。 */
export function BarAnnouncement({ announcements, canRecharge, onRecharge, onNotify }: BarAnnouncementProps) {
  const [snapshot, setSnapshot] = useState<AnnouncementsSnapshot | null>(null)
  const [closedId, setClosedId] = useState<string | null>(null)
  const [view, setView] = useState<AnnouncementView | null>(null)
  const [now] = useState(Date.now)
  const latest = useLatestRequest()

  useEffect(() => {
    let current = true
    let heard = false
    const unsubscribe = announcements.subscribe((event) => {
      heard = true
      if (current) setSnapshot(event.snapshot)
    })
    // 读的时候变过的以听到的为准，旧的不会盖住新的。读不到就空着，不为它打扰客户。
    void announcements.getSnapshot().then((result) => { if (current && !heard && result.ok) setSnapshot(result.data) }).catch(() => undefined)
    return () => {
      current = false
      unsubscribe()
    }
  }, [announcements])

  const announcement = pickBarAnnouncement(snapshot, closedId, now)

  function dismiss(id: string): void {
    setClosedId(id)
    // 主进程只有“打开一条”会单独把它记成看过。没记上也不要紧，这次不再出现，下次再提一次。
    void announcements.open({ id }).catch(() => undefined)
  }

  function close(): void {
    latest.invalidate()
    setView(null)
  }

  return (
    <>
      {announcement && (
        <TopBarNews
          title={announcement.title}
          onOpen={() => readAnnouncement(announcements, latest, announcement.id, (content) => setView(buildAnnouncementView(content, defaultPicture, canRecharge)), onNotify)}
          onClose={() => dismiss(announcement.id)}
        />
      )}
      {view && (
        <AnnouncementDialog
          announcement={view.dialog}
          onClose={close}
          onAccept={() => {
            close()
            if (view.opensRecharge) onRecharge()
          }}
        />
      )}
    </>
  )
}
