import { createContext, useContext, useEffect, useRef, useState, type ReactElement } from 'react'
import type { AnnouncementDetail, AnnouncementsDomainService, AnnouncementsSnapshot, AnnouncementSummary } from '../../../core/announcements-contract'
import { AnnouncementDialog } from '../../app/AnnouncementDialog'
import defaultPicture from '../../assets/announcements/release-1.0.webp'
import type { UiDomainApi } from '../bridge'
import { useLatestRequest, type LatestRequest } from '../latest-request'
import { buildAnnouncementView, hasAnnouncementEnded } from './announcement-view'
import { useAnnouncementTime } from './use-announcement-time'

type AnnouncementsApi = UiDomainApi<AnnouncementsDomainService>

/** 顶栏、消息页和自动公告的正文都可能在必须更新之后才回来。 */
export const AnnouncementsPaused = createContext(false)

const withdrawnNotice = '这条公告已经撤下'
const updatedNotice = '这条公告已更新，请重新打开'

/** 只有真读到了列表、里面没有这一条才算撤下。断网时列表照旧，读过了也还在列表里，都不算。 */
export function isWithdrawn(snapshot: AnnouncementsSnapshot, id: string): boolean {
  return snapshot.loaded && !snapshot.items.some((item) => item.id === id)
}

/** 已读和免打扰不改正文。自然到期后主进程把活动改回普通公告，原文还能看。 */
function hasChanged(item: AnnouncementSummary, newest: AnnouncementSummary): boolean {
  if (item.title !== newest.title || item.preview !== newest.preview || item.publishedAt !== newest.publishedAt) return true
  const now = Date.now()
  if (hasAnnouncementEnded(item, now) && hasAnnouncementEnded(newest, now)) return false
  return item.kind !== newest.kind || item.ended !== newest.ended || item.endsAt !== newest.endsAt
}

/** 带图的公告读得慢，后点的先到时不能再被它盖掉。 */
export function readAnnouncement(
  api: Pick<AnnouncementsApi, 'open'>,
  latest: LatestRequest,
  id: string,
  onContent: (content: AnnouncementDetail) => void,
  onError: (customerMessage: string) => void,
): void {
  const current = latest.begin()
  void api.open({ id })
    .then((result) => {
      if (!current()) return
      if (result.ok) onContent(result.data)
      else onError(result.error.customerMessage)
    })
    .catch(() => { if (current()) onError('公告未能打开，请重试') })
}

export interface AnnouncementReaderOptions {
  readonly announcements: AnnouncementsApi
  readonly canRecharge: boolean
  onRecharge(): void
  onNotify(text: string): void
}

export interface AnnouncementReader {
  readonly dialog: ReactElement | null
  read(id: string): void
  /** 客户关掉了，或者去做别的了：还在路上的正文也不再弹出来。 */
  close(): void
}

/** 顶部栏、消息和自动弹窗共用。先听列表再打开，配图在路上时也能收到撤下和更正。 */
export function useAnnouncementDialog(
  { announcements, canRecharge, onRecharge, onNotify }: AnnouncementReaderOptions,
  id: string | null,
  finish: () => void,
  automatic = false,
) {
  const [detail, setDetail] = useState<AnnouncementDetail | null>(null)
  const paused = useContext(AnnouncementsPaused)
  const latest = useLatestRequest()

  function close(): void {
    latest.invalidate()
    setDetail(null)
    finish()
  }

  // 回调随页面更新，不能因此反复打开公告、重复记已读。
  const actions = useRef({ close, onNotify })
  useEffect(() => { actions.current = { close, onNotify } })
  useEffect(() => {
    if (!id) return
    let newest: AnnouncementSummary | undefined
    let opened: AnnouncementSummary | undefined
    function stop(message: string, notify: boolean) {
      actions.current.close()
      if (notify) actions.current.onNotify(message)
    }
    function discardOldContent() {
      if (!opened || !newest || !hasChanged(opened, newest)) return false
      stop(updatedNotice, true)
      return true
    }
    const unsubscribe = announcements.subscribe(({ snapshot }) => {
      if (!snapshot.loaded) return
      if (isWithdrawn(snapshot, id)) {
        stop(withdrawnNotice, !automatic || !!opened)
        return
      }
      newest = snapshot.items.find((item) => item.id === id)
      discardOldContent()
    })
    readAnnouncement(announcements, latest, id, (content) => {
      opened = content.announcement
      if (!discardOldContent()) setDetail(content)
    }, (message) => stop(message, !automatic))
    return () => {
      latest.invalidate()
      unsubscribe()
    }
  }, [announcements, id, latest, automatic])

  const current = detail?.announcement.id === id ? detail : null
  const stillReading = latest.capture()
  const now = useAnnouncementTime(current?.announcement.endsAt)
  const view = current && buildAnnouncementView(current, defaultPicture, canRecharge, now)
  return {
    dialog: view && !paused ? (
      <AnnouncementDialog
        announcement={view.dialog}
        onClose={close}
        onAccept={() => {
          // 更正事件已经作废了这一版，旧按钮可能还没从画面上撤掉。
          if (!stillReading()) return
          close()
          // 刚唤醒时，点击可能比截止计时器先到。
          if (view.opensRecharge && !hasAnnouncementEnded(current.announcement, Date.now())) onRecharge()
        }}
      />
    ) : null,
    close,
  }
}

export function useAnnouncementReader(options: AnnouncementReaderOptions): AnnouncementReader {
  const [id, setId] = useState<string | null>(null)
  const dialog = useAnnouncementDialog(options, id, () => setId(null))
  return { ...dialog, read: setId }
}
