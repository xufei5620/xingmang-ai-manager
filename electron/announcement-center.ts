import {
  buildAnnouncementEntries,
  buildAnnouncementPreview,
  buildAnnouncementSections,
  findAnnouncementImage,
  type AnnouncementEntry,
  type AnnouncementTextSection,
} from './announcement-content'
import { activePromos, localDayKey, resolvePromoKind } from './announcement-promos'
import {
  emptyAnnouncementRecord,
  mergeAnnouncementIds,
  setPromoDay,
  type AnnouncementRecord,
  type AnnouncementRecordStore,
} from './announcement-record-store'
import {
  isAnnouncementRead,
  planAnnouncementReminders,
  rememberExistingAnnouncements,
  resolveUnremindedAnnouncements,
  toPromoSources,
  type AnnouncementReminder,
} from './announcement-reminders'
import type { RelayNotice, RelayNoticeReadMode } from './relay-backend'

/**
 * 一个账号的公告：读、记已读、决定要不要提醒。界面缩到托盘会关掉，所以这些都在主进程里做，
 * 界面只拿现成的列表。换账号时整个丢掉重建，不会把上一个人的记到新账号上。
 */
export interface AnnouncementOwner {
  readonly siteId: string
  readonly userId: number
}

export interface AnnouncementCenterItem {
  readonly id: string
  readonly kind: 'announcement' | 'recharge' | 'invite'
  readonly title: string
  readonly preview: string
  readonly publishedAt: string | null
  readonly endsAt: string | null
  readonly ended?: true
  readonly unread: boolean
  readonly muted: boolean
}

export interface AnnouncementCenterSnapshot {
  readonly loaded: boolean
  readonly items: readonly AnnouncementCenterItem[]
  readonly unreadCount: number
  readonly popupId: string | null
}

export interface AnnouncementCenterDetail {
  readonly announcement: AnnouncementCenterItem
  readonly sections: readonly AnnouncementTextSection[]
  readonly image: { readonly url: string; readonly title: string } | null
}

export interface AnnouncementCenterOptions {
  readonly owner: AnnouncementOwner
  readonly store: AnnouncementRecordStore
  readonly readNotice: (mode?: RelayNoticeReadMode) => Promise<RelayNotice | null>
  /** 跟经典界面共用的那份已读记录：退回旧版时读过的还算读过。只有星芒账号有。 */
  readonly syncClassicReads?: (ids: readonly string[]) => Promise<readonly string[]>
  /** 站点那边记着已读的，读了告诉它。 */
  readonly markServerRead?: (noticeId: string, entryId: string) => Promise<void>
  readonly readImage?: (url: string) => Promise<string>
  /** 返回通知有没有交给系统；关着通知时是 false，那几条留着在界面里弹。 */
  readonly notify: (reminder: AnnouncementReminder) => boolean
  readonly isForeground: () => boolean
  /** 还是这个账号。异步回来以后不是了，什么都不写、不发。 */
  readonly isCurrent: () => boolean
  readonly onChanged: (snapshot: AnnouncementCenterSnapshot) => void
  readonly onError: (step: string, error: unknown) => void
  readonly now?: () => number
}

export interface AnnouncementCenter {
  snapshot(): AnnouncementCenterSnapshot
  /** 读不到时抛错；手上的旧内容照旧。 */
  refresh(mode?: RelayNoticeReadMode): Promise<void>
  /** 没有这一条、等配图的时候被站点撤下了，都给 null。 */
  open(id: string): Promise<AnnouncementCenterDetail | null>
  /** 只标还在的、没读过的。 */
  markRead(ids: readonly string[]): Promise<void>
  markAllRead(): Promise<void>
  /** 没有这一条，或者它不是还没结束的活动，给 false。 */
  setPromoReminder(id: string, choice: 'today' | 'never'): Promise<boolean>
}

const classicReadIdPattern = /^(?:newapi|legacy)-[a-f0-9]{64}$/

export function createAnnouncementCenter(options: AnnouncementCenterOptions): AnnouncementCenter {
  const now = options.now ?? Date.now
  let entries: readonly AnnouncementEntry[] = []
  let loaded = false
  let record: AnnouncementRecord | null = null
  /** 记录文件坏了：照样能看、能标已读，只是记在内存里，也不发提醒。 */
  let recordBroken = false
  /** 系统通知关着、没发出去的：这次打开期间改在界面里弹。 */
  const undelivered = new Set<string>()
  let queue: Promise<unknown> = Promise.resolve()
  let lastPublished = ''

  // 读公告、记已读都要「读记录、改、写回」，一件一件来，不然后写的会盖掉先写的。
  function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = queue.then(operation)
    queue = result.catch(() => undefined)
    return result
  }

  function toItem(entry: AnnouncementEntry, current: AnnouncementRecord, at: number): AnnouncementCenterItem {
    const promo = activePromos(toPromoSources([entry]), at)[0]
    // 旧式系统公告从来不算活动，也就说不上结束。
    const ended = !promo && entry.timeline !== undefined && resolvePromoKind(entry.title) !== null
    return {
      id: entry.id,
      kind: promo?.kind ?? 'announcement',
      title: entry.title,
      preview: buildAnnouncementPreview(entry.text),
      publishedAt: entry.publishedAt,
      endsAt: promo?.endsExplicitly ? new Date(promo.endsAt).toISOString() : null,
      ...(ended ? { ended } : {}),
      unread: !isAnnouncementRead(entry, current),
      muted: current.promoMuted.includes(entry.id),
    }
  }

  function snapshot(): AnnouncementCenterSnapshot {
    const current = record ?? emptyAnnouncementRecord
    const at = now()
    const items = entries.map((entry) => toItem(entry, current, at))
    const candidates = recordBroken ? [] : [
      ...resolveUnremindedAnnouncements(entries, current, at),
      ...entries.filter((entry) => undelivered.has(entry.id) && !isAnnouncementRead(entry, current)),
    ]
    return {
      loaded,
      items,
      unreadCount: items.filter(({ unread }) => unread).length,
      popupId: candidates[0]?.id ?? null,
    }
  }

  function publish(): void {
    const next = snapshot()
    const serialized = JSON.stringify(next)
    if (serialized === lastPublished) return
    lastPublished = serialized
    options.onChanged(next)
  }

  async function loadRecord(): Promise<AnnouncementRecord> {
    if (record) return record
    let next = emptyAnnouncementRecord
    try {
      next = await options.store.read(options.owner)
    } catch (error) {
      recordBroken = true
      options.onError('record-read', error)
    }
    return next
  }

  async function syncClassicReads(ids: readonly string[]): Promise<readonly string[]> {
    if (!options.syncClassicReads) return []
    try {
      return await options.syncClassicReads(ids.filter((id) => classicReadIdPattern.test(id)))
    } catch (error) {
      options.onError('classic-reads', error)
      return []
    }
  }

  /** 先写文件再改内存；写不下来就抛错，不会一边说读过了、下次打开又变成没读。 */
  async function saveRecord(next: AnnouncementRecord): Promise<void> {
    if (!recordBroken) await options.store.write(options.owner, next)
    record = next
  }

  async function applyNotice(notice: RelayNotice | null): Promise<void> {
    const previous = await loadRecord()
    // 只取这次还在的那几条，不然经典界面的旧编号会把这里的新记录挤掉。
    const incoming = buildAnnouncementEntries(notice)
    const classic = (await syncClassicReads([])).filter((id) => incoming.some((entry) => entry.id === id))
    if (!options.isCurrent()) return
    const at = now()
    const merged: AnnouncementRecord = { ...previous, read: mergeAnnouncementIds(previous.read, classic) }
    const known = rememberExistingAnnouncements(merged, incoming, at)
    const plan = recordBroken
      ? { reminders: [], record: known }
      : planAnnouncementReminders(incoming, known, at, options.isForeground())
    try {
      if (JSON.stringify(plan.record) !== JSON.stringify(previous)) await saveRecord(plan.record)
      else record = plan.record
    } catch (error) {
      // 记不下来就不提醒，免得每次读都弹同一条；列表照样给客户看。
      recordBroken = true
      record = plan.record
      options.onError('record-write', error)
    }
    entries = incoming
    loaded = true
    if (!recordBroken && options.isCurrent()) {
      for (const reminder of plan.reminders) {
        if (!options.notify(reminder)) for (const id of reminder.ids) undelivered.add(id)
      }
    }
    publish()
  }

  async function markRead(targets: readonly AnnouncementEntry[]): Promise<void> {
    const current = await loadRecord()
    if (!options.isCurrent()) return
    const ids = targets.map(({ id }) => id)
    const at = now()
    const promoDays = activePromos(toPromoSources(targets), at)
      .reduce((days, { id }) => setPromoDay(days, id, localDayKey(at)), current.promoDays)
    await saveRecord({
      ...current,
      read: mergeAnnouncementIds(current.read, ids),
      reminded: mergeAnnouncementIds(current.reminded, ids),
      // 今天亲手看过这个活动，今天就不再提它。
      promoDays,
    })
    publish()
    await syncClassicReads(ids)
    // 不等网络：客户点开就该看到正文。
    void reportServerReads(targets)
  }

  function markUnread(isChosen: (entry: AnnouncementEntry) => boolean): Promise<void> {
    return serialize(async () => {
      const current = record ?? emptyAnnouncementRecord
      const unread = entries.filter((entry) => isChosen(entry) && !isAnnouncementRead(entry, current))
      if (unread.length > 0) await markRead(unread)
    })
  }

  /** 站点那边没记上不要紧：这台电脑已经记下了，换台电脑再显示未读而已。 */
  async function reportServerReads(targets: readonly AnnouncementEntry[]): Promise<void> {
    for (const { id, server } of targets) {
      if (!server || server.read || !options.markServerRead || !options.isCurrent()) continue
      await options.markServerRead(server.noticeId, id).catch((error: unknown) => options.onError('server-read', error))
    }
  }

  return {
    snapshot,
    refresh(mode) {
      return serialize(async () => {
        const notice = await options.readNotice(mode)
        if (options.isCurrent()) await applyNotice(notice)
      })
    },
    async open(id) {
      const entry = entries.find((candidate) => candidate.id === id)
      if (!entry) return null
      const image = findAnnouncementImage(entry.text)
      const [url] = await Promise.all([
        image && options.readImage ? options.readImage(image.url).catch(() => null) : null,
        // 没记上不挡客户看正文。
        serialize(() => markRead([entry])).catch((error: unknown) => options.onError('mark-read', error)),
      ])
      // 站点可以沿用编号改活动。断网时 entries 不变，刷新成功则只给新正文，不能配上旧海报。
      const current = entries.find((candidate) => candidate.id === id)
      if (!current) return null
      const unchanged = current.title === entry.title && current.text === entry.text && current.publishedAt === entry.publishedAt
      return {
        announcement: toItem(current, record ?? emptyAnnouncementRecord, now()),
        sections: buildAnnouncementSections(current.text),
        image: unchanged && image && url ? { url, title: image.title } : null,
      }
    },
    markRead: (ids) => markUnread((entry) => ids.includes(entry.id)),
    markAllRead: () => markUnread(() => true),
    setPromoReminder(id, choice) {
      return serialize(async () => {
        const entry = entries.find((candidate) => candidate.id === id)
        const at = now()
        if (!entry || activePromos(toPromoSources([entry]), at).length === 0) return false
        const current = await loadRecord()
        await saveRecord(choice === 'never'
          ? { ...current, promoMuted: mergeAnnouncementIds(current.promoMuted, [id]) }
          : { ...current, promoSnoozed: setPromoDay(current.promoSnoozed, id, localDayKey(at)) })
        publish()
        return true
      })
    },
  }
}
