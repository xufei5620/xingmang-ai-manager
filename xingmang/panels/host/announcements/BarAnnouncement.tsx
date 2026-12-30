import { useEffect, useRef, useState, type RefObject } from 'react'
import type { AnnouncementsSnapshot, AnnouncementSummary } from '../../../core/announcements-contract'
import { TopBarNews } from '../../app/TopBar'
import { hasAnnouncementEnded } from './announcement-view'
import { useAnnouncementReader, type AnnouncementReaderOptions } from './use-announcement-reader'
import { useAnnouncementTime } from './use-announcement-time'

/** 第一次登录时以前的公告全算没看过，过了一个月的就不摆出来了，消息里照样看得到。 */
const oldAfter = 30 * 24 * 60 * 60 * 1000

/**
 * 只看最新的那一条：没看过、没结束、也不是正要弹出来的，才放到窗口顶上。
 * 不拿更早的来补，免得关掉一条又冒出一条。
 */
export function pickBarAnnouncement(snapshot: AnnouncementsSnapshot | null, closedId: string | null, now: number): AnnouncementSummary | null {
  const newest = snapshot?.items[0]
  if (!newest?.unread || hasAnnouncementEnded(newest, now) || newest.id === snapshot?.popupId || newest.id === closedId) return null
  return newest.publishedAt !== null && now - Date.parse(newest.publishedAt) > oldAfter ? null : newest
}

export interface BarAnnouncementProps extends AnnouncementReaderOptions {
  /** 看完公告，顶上那一行已经没了，键盘的焦点落到它旁边的铃铛上。 */
  readonly returnFocus: RefObject<HTMLElement | null>
}

/** 窗口顶上那一行公告，点开看全文。打开、关掉都算看过，下次打开星芒不再摆出来。 */
export function BarAnnouncement({ returnFocus, ...options }: BarAnnouncementProps) {
  const { announcements } = options
  const [snapshot, setSnapshot] = useState<AnnouncementsSnapshot | null>(null)
  const [closedId, setClosedId] = useState<string | null>(null)
  const newest = snapshot?.items[0]
  const now = useAnnouncementTime(newest?.unread && newest.id !== closedId ? newest.endsAt : null)
  const reader = useAnnouncementReader(options)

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

  const reading = reader.dialog !== null
  const wasReading = useRef(false)
  useEffect(() => {
    // 去充值时焦点已经在打开的设置里，不抢。
    if (wasReading.current && !reading && document.activeElement === document.body) returnFocus.current?.focus()
    wasReading.current = reading
  }, [reading, returnFocus])

  const announcement = pickBarAnnouncement(snapshot, closedId, now)

  function dismiss(id: string): void {
    setClosedId(id)
    // 点开以后正文还没到就点了叉：不等它了，到了也不弹。
    reader.close()
    // 主进程只有“打开一条”会单独把它记成看过。没记上也不要紧，这次不再出现，下次再提一次。
    void announcements.open({ id }).catch(() => undefined)
  }

  return (
    <>
      {announcement && <TopBarNews title={announcement.title} onOpen={() => reader.read(announcement.id)} onClose={() => dismiss(announcement.id)} />}
      {reader.dialog}
    </>
  )
}
