import { useEffect, useState, type ReactElement } from 'react'
import type { AnnouncementDetail } from '../../../core/announcements-contract'
import type { MessageCenterSnapshot, MessagesDomainService, MessageTarget } from '../../../core/messages-contract'
import { AnnouncementDialog } from '../../app/AnnouncementDialog'
import type { SidebarPageId } from '../../app/features'
import defaultPicture from '../../assets/announcements/release-1.0.webp'
import type { ToastMessage } from '../../ui/Toast'
import { buildAnnouncementView, type AnnouncementView } from '../announcements/announcement-view'
import type { UiDomainApi, UiDomainApis } from '../bridge'
import { useLatestRequest, type LatestRequest } from '../latest-request'
import { diagnosisRequest, groupRequest, settingsRequest } from '../page-request'
import { teamworkEntryPrefix } from '../pages/teamwork/to-teamwork'

declare module '../bridge' {
  interface UiDomainApis { readonly messages: UiDomainApi<MessagesDomainService> }
}

type MessagesApi = UiDomainApis['messages']

/** 先听着再去读，读的时候变过的以听到的为准，旧的不会盖住新的。 */
export function watchMessages(api: Pick<MessagesApi, 'getSnapshot' | 'subscribe'>, onSnapshot: (snapshot: MessageCenterSnapshot) => void, onError: () => void): () => void {
  let current = true
  let heard = false
  const unsubscribe = api.subscribe((event) => {
    if (!current || event.type !== 'changed') return
    heard = true
    onSnapshot(event.snapshot)
  })
  void api.getSnapshot()
    .then((result) => {
      if (!current || heard) return
      if (result.ok) onSnapshot(result.data)
      else onError()
    })
    .catch(() => { if (current && !heard) onError() })
  return () => {
    current = false
    unsubscribe()
  }
}

export interface MessagesView {
  readonly snapshot: MessageCenterSnapshot | null
  readonly failed: boolean
  reload(): void
}

/** 铃铛和消息中心用同一份。换了人马上归零，同一个人续期不闪。 */
export function useMessages(api: MessagesApi | null, owner: string | null): MessagesView {
  const [known, setKnown] = useState<{ owner: string | null; snapshot: MessageCenterSnapshot | null; failed: boolean }>({ owner, snapshot: null, failed: false })
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!api) return undefined
    return watchMessages(
      api,
      (snapshot) => setKnown({ owner, snapshot, failed: false }),
      () => setKnown((previous) => ({ owner, snapshot: previous.owner === owner ? previous.snapshot : null, failed: true })),
    )
  }, [api, owner, attempt])
  const mine = api !== null && known.owner === owner
  return {
    snapshot: mine ? known.snapshot : null,
    failed: mine && known.failed,
    reload() {
      setKnown({ owner, snapshot: null, failed: false })
      setAttempt((count) => count + 1)
    },
  }
}

/**
 * 客户点了桌面通知，去看是哪一条。界面收起来以后点的，加载好了一接上就去取，不等通知再来说一遍。
 * 没取到就停在原来那一页，窗口已经出来了。
 */
export function watchRequestedMessage(api: Pick<MessagesApi, 'takeRequested' | 'subscribe'>, onRequested: (target: MessageTarget) => void): () => void {
  let current = true
  function take(): void {
    void api.takeRequested()
      .then((result) => { if (current && result.ok && result.data.target) onRequested(result.data.target) })
      .catch(() => undefined)
  }
  const unsubscribe = api.subscribe((event) => { if (event.type === 'open-requested') take() })
  take()
  return () => {
    current = false
    unsubscribe()
  }
}

/** 带图的公告读得慢，后点的先到时不能再被它盖掉。 */
export function readAnnouncement(
  api: Pick<UiDomainApis['announcements'], 'open'>,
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

export interface MessageRoutes {
  navigate(id: SidebarPageId): void
  openConversation?(id: string): void
}

export function openMessageTarget(target: Exclude<MessageTarget, { kind: 'announcement' }>, { navigate, openConversation }: MessageRoutes): void {
  if (target.kind === 'page') return navigate(target.page)
  if (target.kind === 'group-chat') {
    groupRequest.ask(target.groupId)
    return navigate('group-chat')
  }
  if (target.kind === 'diagnosis') {
    diagnosisRequest.ask(true)
    return navigate('help')
  }
  if (target.kind === 'settings') {
    settingsRequest.ask(target.section)
    return navigate('settings')
  }
  if (!openConversation) return navigate('history')
  openConversation(target.kind === 'teamwork' ? `${teamworkEntryPrefix}${target.conversationId}` : target.conversationId)
}

export interface MessageActionsOptions extends MessageRoutes {
  readonly domains: Pick<UiDomainApis, 'messages' | 'announcements'>
  readonly snapshot: MessageCenterSnapshot | null
  readonly canRecharge: boolean
  showToast(message: ToastMessage): void
}

export interface MessageActions {
  /** 正在看的公告。 */
  readonly reading: ReactElement | null
  open(id: string): void
  readAll(): void
}

export function useMessageActions({ domains, snapshot, canRecharge, showToast, navigate, openConversation }: MessageActionsOptions): MessageActions {
  const [view, setView] = useState<AnnouncementView | null>(null)
  const latest = useLatestRequest()

  function closeAnnouncement(): void {
    latest.invalidate()
    setView(null)
  }

  return {
    reading: view && (
      <AnnouncementDialog
        announcement={view.dialog}
        onClose={closeAnnouncement}
        onAccept={() => {
          closeAnnouncement()
          if (view.opensRecharge) navigate('recharge')
        }}
      />
    ),
    open(id) {
      const target = snapshot?.items.find((item) => item.id === id)?.target
      if (!target) return
      // 点了别的，还在读的公告就不用再弹出来。
      latest.invalidate()
      // 打开公告时主进程就记成读过了。
      if (target.kind === 'announcement') {
        return readAnnouncement(domains.announcements, latest, target.announcementId, (content) => setView(buildAnnouncementView(content, defaultPicture, canRecharge)), (text) => showToast({ text }))
      }
      // 没记上不挡客户去看，下次还显示未读而已。
      void domains.messages.markRead({ id }).catch(() => undefined)
      openMessageTarget(target, { navigate, openConversation })
    },
    readAll() {
      void domains.messages.markAllRead()
        .then((result) => { if (!result.ok) showToast({ text: result.error.customerMessage }) })
        .catch(() => showToast({ text: '没有保存成功，请稍后再试' }))
    },
  }
}
