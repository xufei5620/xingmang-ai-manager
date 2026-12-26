// @renderer-importable: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).
import { timelineFreshWindowMs, type TimelineMeta } from './announcement-timeline'

// 账号服务的公告只有「正文、附加说明、发布时间、类型」四样，没有「活动类型」「结束时间」
// 「按钮链接」。先用约定顶上：标题里带「充值」、又带「送 / 赠 / 优惠 / 活动」这类字的才是
// 充值活动；「充值通道维护」「充值到账延迟说明」这种只是提到充值的通知不算，不然出事的时候
// 首页反而挂一张促销卡、弹「有新的充值活动」。正文或附加说明里写「截止：10月7日」
//「即日起至10月7日」「10月7日前」「10月1日-7日」之类就当结束时间；没写的按发布后 7 天算。
// 没有发布时间的旧式系统公告永远不会变成活动卡片，后台里没清掉的旧公告不会跟着变显眼。
// 标题带「邀请」的（邀请有礼）也算活动：不单独挂大卡片，但和充值活动一起进顶部活动条，
// 截止时间同样从文字里找，没写按发布后 7 天。
// 公告里写的日期、钟点都是北京时间（时间数字格式 N-5）：原来按本机时区拼，国外或时区设错的电脑上
// 卡片比真实截止晚十几个小时才收掉，客户照着去充值，赠送已经没了。

export interface PromoSource { id: string; title: string; text: string; timeline?: TimelineMeta }
export type PromoKind = 'recharge' | 'invite'
export interface PromoAnnouncement { id: string; kind?: PromoKind; title: string; text: string; publishedAt: number; endsAt: number; endsExplicitly: boolean }

const dayMs = 24 * 60 * 60 * 1000
// 年份省略时，约定写的日期不会比发布时间早太多；早于发布时间一个月以上就当成明年。
const yearRolloverSlackMs = 31 * dayMs
// 写错的年份（比如 2062）会让卡片挂很多年。活动最长按 120 天算，超出就当没写。
const maximumPromoSpanMs = 120 * dayMs
export const maximumScannedLength = 4_000
// 北京时间是 UTC+8，没有夏令时。「北京日历」上的年月日时分 = 时刻加 8 小时后按 UTC 读。
export const beijingOffsetMinutes = 8 * 60
export const beijingOffsetMs = beijingOffsetMinutes * 60 * 1000

// 标题里有这些字的是在说服务出了状况或规则变了，就算同时带「活动」「优惠」也不挂活动卡片：
//「充值活动暂停」「充值优惠调整」挂成促销卡只会让客户以为还能领。
const notPromoTitleWords = ['维护', '暂停', '停止', '故障', '异常', '延迟', '关闭', '下线', '取消', '调整', '变更', '已结束', '提前结束']
// 活动标题总会说清给什么好处；只有「充值」「邀请」两个字的（「充值说明」「邀请码使用说明」）是普通公告。
const promoTitleWords = ['活动', '送', '赠', '优惠', '折', '礼', '返', '福利', '特惠', '奖励', '红包', '限时', '双倍', '翻倍', '加码']

function isPromoTitle(compact: string): boolean {
  if (notPromoTitleWords.some((word) => compact.includes(word))) return false
  return promoTitleWords.some((word) => compact.includes(word))
}

export function isRechargePromoTitle(title: string): boolean {
  return resolvePromoKind(title) === 'recharge'
}

/** 标题带「充值」的活动是充值活动，否则带「邀请」的活动是邀请活动；只是提到充值、邀请的普通公告不是活动。 */
export function resolvePromoKind(title: string): PromoKind | null {
  const compact = title.replace(/\s+/g, '')
  if (!isPromoTitle(compact)) return null
  if (compact.includes('充值')) return 'recharge'
  return compact.includes('邀请') ? 'invite' : null
}

const datePattern = String.raw`(?:(\d{4})\s*[-/.年]\s*)?(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*[日号]?(?:\s*(\d{1,2})\s*[:：点]\s*(\d{2})?)?`
// 「即日起至」「有效期至」里的「至」不是「截至」，引导词要单列，不然整句认不出、按 7 天猜。
const deadlinePattern = new RegExp(String.raw`(?:截止|截至|结束|到期|有效期|即日起)[^\d\n]{0,8}` + datePattern)
const rangeSeparator = String.raw`[^\d\n]{0,3}?(?:-|~|～|—|–|至|到)\s*`
const rangePattern = new RegExp(datePattern + rangeSeparator + datePattern)
// 「10月1日-7日」：后半段省了月份，借前半段的。后半段必须带「日 / 号」，免得把「-7折」当成日期。
const dayOnlyPattern = String.raw`(\d{1,2})\s*[日号](?:\s*(\d{1,2})\s*[:：点]\s*(\d{2})?)?`
const sameMonthRangePattern = new RegExp(String.raw`(?:(\d{4})\s*[-/.年]\s*)?(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*[日号]?` + rangeSeparator + dayOnlyPattern)
// 「有效期：10月1日-10月7日」：引导词后面跟的是区间时，结束的是后一个日期。
const rangeTailPattern = new RegExp('^' + rangeSeparator + datePattern)
const dayOnlyTailPattern = new RegExp('^' + rangeSeparator + dayOnlyPattern)
// 日期写在前、截止的字写在后：「10月7日前充值」「10月7日 20:00 之前」「10月7日截止」「10月7日止」。
const trailingDeadlinePattern = new RegExp(datePattern + String.raw`\s*(?:之前|以前|前|截止|截至|结束|止)`)

function plain(text: string): string {
  return text.slice(0, maximumScannedLength).replace(/<[^>]+>/g, ' ').replace(/\*\*|__|`/g, '')
}

export function beijingCalendar(at: number): Date { return new Date(at + beijingOffsetMs) }

export function beijingDayNumber(at: number): number { return Math.floor((at + beijingOffsetMs) / dayMs) }

function toBeijingEnd(parts: Array<string | undefined>, publishedAt: number): number | null {
  const [yearText, monthText, dayText, hourText, minuteText] = parts
  const month = Number(monthText)
  const day = Number(dayText)
  if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(day) || day < 1 || day > 31) return null
  const hasTime = hourText !== undefined
  const hour = hasTime ? Number(hourText) : 23
  const minute = hasTime ? Number(minuteText ?? '0') : 59
  if (hour > 23 || minute > 59) return null
  const second = hasTime ? 0 : 59
  function build(year: number): number | null {
    const value = Date.UTC(year, month - 1, day, hour, minute, second) - beijingOffsetMs
    const calendar = beijingCalendar(value)
    return calendar.getUTCMonth() === month - 1 && calendar.getUTCDate() === day ? value : null
  }
  if (yearText) return build(Number(yearText))
  const publishedYear = beijingCalendar(publishedAt).getUTCFullYear()
  const sameYear = build(publishedYear)
  if (sameYear === null) return build(publishedYear + 1)
  return sameYear < publishedAt - yearRolloverSlackMs ? build(publishedYear + 1) : sameYear
}

// 引导词在前的截止优先，其次是区间的后一个日期，最后才是「X 日前 / X 日截止」：「10月1日-10月7日，10月10日前到账」
// 里的 10月10日不是活动结束。
function resolveDeadlineParts(source: string): Array<string | undefined> | null {
  const deadline = deadlinePattern.exec(source)
  if (deadline) {
    const rest = source.slice(deadline.index + deadline[0].length)
    const tail = rangeTailPattern.exec(rest)
    if (tail) return tail.slice(1, 6)
    const dayTail = dayOnlyTailPattern.exec(rest)
    if (dayTail && Number(dayTail[1]) > Number(deadline[3])) return [deadline[1], deadline[2], dayTail[1], dayTail[2], dayTail[3]]
    return deadline.slice(1, 6)
  }
  const range = rangePattern.exec(source)
  if (range) return range.slice(6, 11)
  const sameMonth = sameMonthRangePattern.exec(source)
  if (sameMonth && Number(sameMonth[4]) > Number(sameMonth[3])) return [sameMonth[1], sameMonth[2], sameMonth[4], sameMonth[5], sameMonth[6]]
  const trailing = trailingDeadlinePattern.exec(source)
  return trailing ? trailing.slice(1, 6) : null
}

/** 从正文和附加说明里找活动结束时间，按北京时间，不管这台电脑设的哪个时区；只写日期的算到当天 23:59:59。找不到返回 null。 */
export function resolvePromoEndsAt(text: string, publishedAt: number): number | null {
  const parts = resolveDeadlineParts(plain(text))
  if (!parts) return null
  const endsAt = toBeijingEnd(parts, publishedAt)
  if (endsAt === null || endsAt <= publishedAt || endsAt - publishedAt > maximumPromoSpanMs) return null
  return endsAt
}

/** 还没结束的活动（充值、邀请），最新发布的在前。 */
export function activePromos(entries: PromoSource[] | undefined, now: number): PromoAnnouncement[] {
  if (!entries) return []
  const promos: PromoAnnouncement[] = []
  for (const entry of entries) {
    const kind = entry.timeline ? resolvePromoKind(entry.title) : null
    if (!entry.timeline || !kind) continue
    const publishedAt = Date.parse(entry.timeline.publishedAt)
    if (!Number.isFinite(publishedAt)) continue
    const explicit = resolvePromoEndsAt(`${entry.title}\n${entry.text}\n${entry.timeline.extra}`, publishedAt)
    const endsAt = explicit ?? publishedAt + timelineFreshWindowMs
    if (now >= endsAt) continue
    promos.push({ id: entry.id, kind, title: entry.title, text: entry.text, publishedAt, endsAt, endsExplicitly: explicit !== null })
  }
  return promos.sort((left, right) => right.publishedAt - left.publishedAt)
}

/** 还没结束的充值活动，最新发布的在前。大卡片、每日提醒只跟它走。 */
export function activeRechargePromos(entries: PromoSource[] | undefined, now: number): PromoAnnouncement[] {
  return activePromos(entries, now).filter((promo) => promo.kind === 'recharge')
}

function pad(value: number): string { return String(value).padStart(2, '0') }

/** 本机日历上的「今天」，每天第一次提醒按它算。 */
export function localDayKey(now: number): string {
  const date = new Date(now)
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
}

// 网址、域名（带不带 http 都算）。公告正文里常写站点地址，界面上不显示站点名。
// 带 http 的整段都去掉；不带的只认常见后缀，免得把「Node.js」这类字当成网址。
const siteAddressPattern = /https?:\/\/[^\s，。；、）)]+|(?:www\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|cn|cc|net|org|io|ai|top|xyz|me|co|app|dev|vip|site|online|shop|tech|info|link|cloud|pro|fun|club|icu)(?![a-z0-9-])(?::\d{1,5})?(?:\/[^\s，。；、）)]*)?/gi

/** 去掉文字里的网址和域名，再收拾掉它两边留下的连接符。 */
export function stripSiteAddresses(text: string): string {
  return text.replace(siteAddressPattern, ' ')
    .replace(/(^|\s)[·•|｜,，:：\-—]+(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[·•|｜,，:：\-—\s]+|[·•|｜\-—\s]+$/g, '')
}

/** 活动条上的短名字：标题里「｜」后面那段（「国庆礼遇 · 中秋同庆｜充值满赠」→「充值满赠」），没有就用整个标题。 */
export function promoShortName(title: string): string {
  const clean = stripSiteAddresses(title)
  const parts = clean.split(/[｜|]/).map((part) => part.trim()).filter(Boolean)
  return parts[parts.length - 1] ?? clean
}

export interface PromoReminder { kind: 'arrival' | 'daily'; promo: PromoAnnouncement; notify: boolean }

/**
 * 这一次该不该提醒、要不要发系统通知。新活动第一次出现发「活动开始」，不管窗口在不在前台；
 * 之后每天第一次读到还在进行的活动算一次每日提醒：窗口没在前台（比如开机收在托盘）才发通知，
 * 在前台时首页卡片自己就是提醒，只记下「今天提醒过」。点过「知道了」或今天点过「今天不再提醒」的都跳过。
 * 读过这条公告的不算新活动，不再发「活动开始」。
 */
export function nextPromoReminder(input: {
  promos: PromoAnnouncement[]
  acknowledged: string[]
  snoozed: Record<string, string>
  reminded: Record<string, string>
  readIds: string[]
  today: string
  foreground: boolean
}): PromoReminder | null {
  for (const promo of input.promos) {
    if (input.acknowledged.includes(promo.id) || input.snoozed[promo.id] === input.today || input.reminded[promo.id] === input.today) continue
    if (input.reminded[promo.id] === undefined && !input.readIds.includes(promo.id)) return { kind: 'arrival', promo, notify: true }
    return { kind: 'daily', promo, notify: !input.foreground }
  }
  return null
}
