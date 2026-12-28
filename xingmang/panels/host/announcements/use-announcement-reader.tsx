import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { AnnouncementDetail, AnnouncementsDomainService, AnnouncementsSnapshot } from '../../../core/announcements-contract'
import { AnnouncementDialog } from '../../app/AnnouncementDialog'
import defaultPicture from '../../assets/announcements/release-1.0.webp'
import type { UiDomainApi } from '../bridge'
import { useLatestRequest, type LatestRequest } from '../latest-request'
import { buildAnnouncementView, type AnnouncementView } from './announcement-view'

type AnnouncementsApi = UiDomainApi<AnnouncementsDomainService>

export const withdrawnNotice = '这条公告已经撤下'

/** 只有真读到了列表、里面没有这一条才算撤下。断网时列表照旧，读过了也还在列表里，都不算。 */
export function isWithdrawn(snapshot: AnnouncementsSnapshot, id: string): boolean {
  return snapshot.loaded && !snapshot.items.some((item) => item.id === id)
}

/** 正在打开、正在看的这一条被站点撤下时说一声。没有在看的给 null，不去听。 */
export function useWithdrawal(announcements: Pick<AnnouncementsApi, 'subscribe'>, id: string | null, onWithdrawn: () => void): void {
  const latest = useRef(onWithdrawn)
  useEffect(() => { latest.current = onWithdrawn })
  useEffect(
    () => id === null ? undefined : announcements.subscribe(({ snapshot }) => { if (isWithdrawn(snapshot, id)) latest.current() }),
    [announcements, id],
  )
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

/** 窗口顶上那一行和消息里的公告，点开看全文都走这里。打开时主进程就记成看过。 */
export function useAnnouncementReader({ announcements, canRecharge, onRecharge, onNotify }: AnnouncementReaderOptions): AnnouncementReader {
  /** 点开了还没读到正文时 `view` 是 null。 */
  const [reading, setReading] = useState<{ readonly id: string; readonly view: AnnouncementView | null } | null>(null)
  const latest = useLatestRequest()

  function close(): void {
    latest.invalidate()
    setReading(null)
  }

  useWithdrawal(announcements, reading?.id ?? null, () => {
    close()
    onNotify(withdrawnNotice)
  })

  const view = reading?.view
  return {
    dialog: view ? (
      <AnnouncementDialog
        announcement={view.dialog}
        onClose={close}
        onAccept={() => {
          close()
          if (view.opensRecharge) onRecharge()
        }}
      />
    ) : null,
    read(id) {
      setReading({ id, view: null })
      readAnnouncement(
        announcements,
        latest,
        id,
        (content) => setReading({ id, view: buildAnnouncementView(content, defaultPicture, canRecharge) }),
        (text) => {
          setReading(null)
          onNotify(text)
        },
      )
    },
    close,
  }
}
