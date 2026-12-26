import type { AnnouncementEntry } from './announcement-content'
import { mergeAnnouncementIds, setPromoDay, type AnnouncementRecord } from './announcement-record-store'
import { activePromos, localDayKey, nextPromoReminder } from './announcement-promos'
import { timelineFreshWindowMs } from './announcement-timeline'

export type AnnouncementReminderKind = 'announcement' | 'promo' | 'promo-daily'

export interface AnnouncementReminder {
  readonly kind: AnnouncementReminderKind
  readonly ids: readonly string[]
}

export function isAnnouncementRead(entry: AnnouncementEntry, record: Pick<AnnouncementRecord, 'read'>): boolean {
  return entry.server?.read === true || record.read.includes(entry.id)
}

/**
 * 第一次在这个账号上读到公告（升级到 1.0、换电脑、新登录）：眼前这些都算提醒过，7 天以前的直接算读过。
 * 旧版界面的提醒记录在它自己的存储里，这里读不到，说不准哪几条弹过，所以一条都不补弹；
 * 近几天的仍然标着未读，客户在消息里看得到。进行中的活动可能早就被客户选过「不再提醒」，也不再每天提。
 */
export function rememberExistingAnnouncements(
  record: AnnouncementRecord,
  entries: readonly AnnouncementEntry[],
  now: number,
): AnnouncementRecord {
  let next = record
  function remember(existing: readonly AnnouncementEntry[]): void {
    const old = existing.filter(({ publishedAt }) => publishedAt !== null && now - Date.parse(publishedAt) > timelineFreshWindowMs)
    next = {
      ...next,
      reminded: mergeAnnouncementIds(next.reminded, existing.map(({ id }) => id)),
      read: mergeAnnouncementIds(next.read, old.filter(({ server }) => !server).map(({ id }) => id)),
      promoMuted: mergeAnnouncementIds(next.promoMuted, activePromos(toPromoSources(existing), now).map(({ id }) => id)),
    }
  }
  const timeline = entries.filter((entry) => entry.timeline)
  const others = entries.filter((entry) => !entry.timeline)
  if (!record.timelineKnown && timeline.length > 0) {
    remember(timeline)
    next = { ...next, timelineKnown: true }
  }
  if (!record.noticeKnown && others.length > 0) {
    remember(others)
    next = { ...next, noticeKnown: true }
  }
  return next
}

export function toPromoSources(entries: readonly AnnouncementEntry[]) {
  return entries.map(({ id, title, text, timeline }) => ({ id, title, text, ...(timeline ? { timeline } : {}) }))
}

/** 还没读、没提醒过、又是近 7 天的；老式系统公告没有时间，只看提醒过没有。 */
export function resolveUnremindedAnnouncements(
  entries: readonly AnnouncementEntry[],
  record: AnnouncementRecord,
  now: number,
): AnnouncementEntry[] {
  return entries.filter((entry) => !isAnnouncementRead(entry, record) && !record.reminded.includes(entry.id)
    && (entry.publishedAt === null || now - Date.parse(entry.publishedAt) <= timelineFreshWindowMs))
}

/**
 * 这一轮要发哪几条系统通知，以及发之前先记下来的样子。窗口在前台时不发：界面自己会弹那一条，
 * 弹了就走「打开」记成读过；没弹成的，等窗口到了后台再发。
 */
export function planAnnouncementReminders(
  entries: readonly AnnouncementEntry[],
  record: AnnouncementRecord,
  now: number,
  foreground: boolean,
): { readonly reminders: readonly AnnouncementReminder[]; readonly record: AnnouncementRecord } {
  if (foreground) return { reminders: [], record }
  const reminders: AnnouncementReminder[] = []
  const today = localDayKey(now)
  const promos = activePromos(toPromoSources(entries), now).filter(({ kind }) => kind === 'recharge')
  let next = record
  const fresh = resolveUnremindedAnnouncements(entries, record, now).filter(({ id }) => !promos.some((promo) => promo.id === id))
  if (fresh.length > 0) {
    const ids = fresh.map(({ id }) => id)
    reminders.push({ kind: 'announcement', ids })
    next = { ...next, reminded: mergeAnnouncementIds(next.reminded, ids) }
  }
  const reminder = nextPromoReminder({
    promos,
    acknowledged: [...record.promoMuted],
    snoozed: record.promoSnoozed,
    reminded: record.promoDays,
    // 提醒过、读过的都不算新活动，只会每天提一次。
    readIds: entries.filter((entry) => isAnnouncementRead(entry, record) || record.reminded.includes(entry.id)).map(({ id }) => id),
    today,
    foreground,
  })
  if (reminder) {
    reminders.push({ kind: reminder.kind === 'arrival' ? 'promo' : 'promo-daily', ids: [reminder.promo.id] })
    next = {
      ...next,
      reminded: mergeAnnouncementIds(next.reminded, [reminder.promo.id]),
      promoDays: setPromoDay(next.promoDays, reminder.promo.id, today),
    }
  }
  return { reminders, record: next }
}
