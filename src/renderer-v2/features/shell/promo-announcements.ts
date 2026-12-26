import { activePromos, activeRechargePromos, beijingCalendar, beijingDayNumber, beijingOffsetMinutes, isRechargePromoTitle, localDayKey, maximumScannedLength, nextPromoReminder, promoShortName, resolvePromoEndsAt, resolvePromoKind, stripSiteAddresses, type PromoAnnouncement, type PromoKind, type PromoReminder, type PromoSource } from '../../../../electron/announcement-promos'
import { readLocalPreference, writeLocalPreference } from '../app/preferences'
import { buildTopupBonus } from '../account/topup-bonus'

// 认活动、找截止时间、该不该提醒跟主进程共用一份（1.0 的活动提醒在主进程里判断），这里照旧转出。
export { activePromos, activeRechargePromos, isRechargePromoTitle, localDayKey, nextPromoReminder, promoShortName, resolvePromoEndsAt, resolvePromoKind, stripSiteAddresses }
export type { PromoAnnouncement, PromoKind, PromoReminder, PromoSource }

function pad(value: number): string { return String(value).padStart(2, '0') }

interface DeadlineWording { date: string; clock: string; days: number; zone: string }

/** 这台电脑在那一刻的钟比 UTC 快几分钟（北京是 480）。 */
function localOffsetMinutesAt(at: number): number { return -new Date(at).getTimezoneOffset() }

// 截止的日子、钟点、还剩几天都照北京日历写。本机钟跟北京一样（香港、新加坡这类同一个钟的也算）
// 就不提时区，字跟原来一样；不一样的在钟点或日子后面补「（北京时间）」，客户才知道这不是自己的钟。
function deadlineWording(endsAt: number, now: number, localOffsetMinutes: number): DeadlineWording {
  const end = beijingCalendar(endsAt)
  return {
    date: `${end.getUTCMonth() + 1}月${end.getUTCDate()}日`,
    clock: `${pad(end.getUTCHours())}:${pad(end.getUTCMinutes())}`,
    days: beijingDayNumber(endsAt) - beijingDayNumber(now),
    zone: localOffsetMinutes === beijingOffsetMinutes ? '' : '（北京时间）',
  }
}

/**
 * 「10月7日 23:59 结束，还剩 3 天」；电脑不是北京时间时写「10月7日 23:59（北京时间）结束，还剩 3 天」。
 * 没写结束时间的不说具体时刻，免得把估的当成承诺。
 */
export function formatPromoDeadline(promo: Pick<PromoAnnouncement, 'endsAt' | 'endsExplicitly'>, now: number, localOffsetMinutes = localOffsetMinutesAt(promo.endsAt)): string | null {
  if (!promo.endsExplicitly) return null
  const { date, clock, days, zone } = deadlineWording(promo.endsAt, now, localOffsetMinutes)
  const ends = `${clock}${zone || ' '}结束`
  if (days <= 0) return `今天 ${ends}`
  if (days === 1) return `明天 ${ends}`
  return `${date} ${ends}，还剩 ${days} 天`
}

/**
 * 活动条上的短截止：「10月8日截止，还剩 8 天」；电脑不是北京时间时写「10月8日（北京时间）截止，还剩 8 天」。
 * 没写截止时间的不显示，免得把估的当成承诺。
 */
export function formatPromoShortDeadline(promo: Pick<PromoAnnouncement, 'endsAt' | 'endsExplicitly'>, now: number, withRemaining: boolean, localOffsetMinutes = localOffsetMinutesAt(promo.endsAt)): string | null {
  if (!promo.endsExplicitly) return null
  const { date, clock, days, zone } = deadlineWording(promo.endsAt, now, localOffsetMinutes)
  if (days <= 0) return `今天 ${clock}${zone || ' '}截止`
  if (days === 1) return `明天 ${clock}${zone || ' '}截止`
  const deadline = `${date}${zone}截止`
  return withRemaining ? `${deadline}，还剩 ${days} 天` : deadline
}

function plainPromoLine(line: string): string {
  return line
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)/, '')
    .replace(/(```|~~~|`|\*\*|__|~~)/g, '')
}

const maximumPreviewLines = 3
const maximumPreviewLineLength = 80

/**
 * 没读到充值优惠时卡片的小字：正文前三行，保留原来的换行，去掉格式和网址。
 * 超出的行或太长的行用「…」收尾，全文靠「活动详情」看。
 */
export function promoPreviewLines(text: string): string[] {
  const source = text.slice(0, maximumScannedLength)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
  const lines = source.split(/\r?\n/).map((line) => stripSiteAddresses(plainPromoLine(line))).filter(Boolean)
  const shown = lines.slice(0, maximumPreviewLines).map((line) => {
    const characters = [...line]
    return characters.length > maximumPreviewLineLength ? `${characters.slice(0, maximumPreviewLineLength).join('')}…` : line
  })
  if (lines.length > maximumPreviewLines && shown.length && !shown[shown.length - 1].endsWith('…')) shown[shown.length - 1] += '…'
  return shown
}

export interface PromoTier { amount: number; pay: number; percent: number }
const maximumPromoTiers = 8

/** 按账号的充值优惠设置列出有赠送的档位（和充值页同一份数字），从小到大。没有赠送的档位不列。 */
export function buildPromoTiers(amountOptions: number[] | undefined, discounts: Record<string, number> | undefined): PromoTier[] {
  if (!amountOptions?.length || !discounts) return []
  const tiers: PromoTier[] = []
  for (const amount of [...new Set(amountOptions)].sort((left, right) => left - right)) {
    const bonus = buildTopupBonus(amount, discounts)
    if (!bonus) continue
    tiers.push({ amount, pay: Math.round((amount - bonus.bonus) * 100) / 100, percent: bonus.percent })
  }
  return tiers.slice(0, maximumPromoTiers)
}

function barHiddenKey(scope: string): string { return `xingmang-v2-promo-bar-hidden:${scope}` }

/** 活动条点过 × 的那天；只管当天，第二天自动回来。 */
export function readPromoBarHiddenDay(scope: string): string | null {
  const stored = readLocalPreference(barHiddenKey(scope))
  return stored && /^\d{8}$/.test(stored) ? stored : null
}
export function rememberPromoBarHiddenDay(scope: string, day: string): string {
  writeLocalPreference(barHiddenKey(scope), day)
  return day
}

function acknowledgedKey(scope: string): string { return `xingmang-v2-promo-acknowledged:${scope}` }
function snoozedKey(scope: string): string { return `xingmang-v2-promo-snoozed:${scope}` }
function remindedKey(scope: string): string { return `xingmang-v2-promo-reminded:${scope}` }
const promoIdPattern = /^[A-Za-z0-9_-]{1,160}$/
const maximumRememberedPromos = 50

function readDayMap(key: string): Record<string, string> {
  const stored = readLocalPreference(key)
  if (!stored || stored.length > 20_000) return {}
  try {
    const value: unknown = JSON.parse(stored)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    const result: Record<string, string> = {}
    for (const [id, day] of Object.entries(value)) if (promoIdPattern.test(id) && typeof day === 'string' && /^\d{8}$/.test(day)) result[id] = day
    return result
  } catch { return {} }
}

function writeDayMap(key: string, id: string, day: string): Record<string, string> {
  const next = { ...readDayMap(key), [id]: day }
  const trimmed = Object.fromEntries(Object.entries(next).slice(-maximumRememberedPromos))
  writeLocalPreference(key, JSON.stringify(trimmed))
  return trimmed
}

/** 点过「这个活动不再提醒」（原来叫「知道了」）的活动：卡片收起、不再每天提醒，活动条和铃铛红点留到活动结束。 */
export function readAcknowledgedPromos(scope: string): string[] {
  const stored = readLocalPreference(acknowledgedKey(scope))
  if (!stored || stored.length > 20_000) return []
  try {
    const value: unknown = JSON.parse(stored)
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && promoIdPattern.test(id)).slice(-maximumRememberedPromos) : []
  } catch { return [] }
}

export function rememberAcknowledgedPromo(scope: string, id: string): string[] {
  const next = [...readAcknowledgedPromos(scope).filter((value) => value !== id), id].slice(-maximumRememberedPromos)
  writeLocalPreference(acknowledgedKey(scope), JSON.stringify(next))
  return next
}

/** 点过「今天不再提醒」的日子；换一天卡片和提醒就回来。 */
export function readSnoozedPromos(scope: string): Record<string, string> { return readDayMap(snoozedKey(scope)) }
export function rememberSnoozedPromo(scope: string, id: string, day: string): Record<string, string> { return writeDayMap(snoozedKey(scope), id, day) }

/** 每个活动每天最多提醒一次，记的是最后提醒的那天。 */
export function readRemindedPromos(scope: string): Record<string, string> { return readDayMap(remindedKey(scope)) }
export function rememberRemindedPromo(scope: string, id: string, day: string): Record<string, string> { return writeDayMap(remindedKey(scope), id, day) }

/** 首页该挂哪一张活动卡片：最新的、没点「知道了」、今天没点「今天不再提醒」的那个。 */
export function visiblePromo(promos: PromoAnnouncement[], acknowledged: string[], snoozed: Record<string, string>, today: string): PromoAnnouncement | null {
  return promos.find((promo) => !acknowledged.includes(promo.id) && snoozed[promo.id] !== today) ?? null
}

