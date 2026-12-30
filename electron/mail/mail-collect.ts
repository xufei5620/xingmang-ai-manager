import { createHash } from 'node:crypto'
import { MailConnectionError, MAX_TEXT_BYTES, openMailSession, type MailHeader, type OpenMailSocket, type ReadOnlyMailSession } from './imap-session'
import { localDay } from './mail-dates'
import { CLOCK_MARGIN_MS } from './mail-history'
import type { StoredFilteredMail, StoredMail, StoredMailbox, StoredSender } from './mail-records'
import { classifyMail, detectImpersonation, findBlockReason, type MailRuleSettings } from './mail-rules'
import { toFilteredMail } from './mail-run'
import { cleanHtmlText, cleanPlainText, detectForeignLanguage, maskLinks, MAX_MAIL_TEXT } from './mail-text'
import { parseMailHeader, trimToLength, tryDecodeMailPart, type MailSender } from './mime-decode'
import { mailLoginNames, mailProviders, resolveMailHost } from './providers'

/** 每个邮箱一次最多读这么多封新信，再多的记个数。 */
export const MAX_NEW_MAILS = 50
const MAX_RUN_BYTES = 48 * 1024 * 1024
/** 标题一次要这么多封，跟着就下载正文。一口气全要的话，网络慢时时间全花在标题上。 */
const HEADER_BATCH = 10
const DAY_MS = 86_400_000
/** 汇报留七天，今天算一天。再往回就认不出哪些已经整理过，会重列、重扣一次费。 */
const MAX_MISSED_DAYS = 6
const MAX_SUBJECT = 300

export type MailboxAccess = Pick<StoredMailbox, 'mailboxId' | 'providerId' | 'address' | 'credential' | 'missedSince'>

export interface MailConnection {
  readonly signal: AbortSignal
  readonly openSocket?: OpenMailSocket
  readonly budget?: { remainingBytes: number }
}

export function createRunBudget(): { remainingBytes: number } {
  return { remainingBytes: MAX_RUN_BYTES }
}

export function openMailbox({ providerId, address, credential }: MailboxAccess, connection: MailConnection): Promise<ReadOnlyMailSession> {
  const host = resolveMailHost(providerId, address)
  if (host === null) throw new Error('邮箱地址与邮箱不符')
  return openMailSession({ host, loginNames: mailLoginNames(providerId, address), credential, needsClientId: mailProviders[providerId].needsClientId, ...connection })
}

/**
 * 同一个地址每次连接都是同一个编号：设置读不懂、重新连接以后，以前整理过的信还认得出来，不会再列一遍、再扣一次费。
 * 掺了账号，两个账号连同一个邮箱也对不上。
 */
export function createMailboxId(ownerKey: string, address: string): string {
  return createHash('sha256').update(`mailbox\n${ownerKey}\n${address}`).digest('hex').slice(0, 32)
}

export function createMailId(mailboxId: string, uidValidity: string, uid: number): string {
  return createHash('sha256').update(`${mailboxId}\n${uidValidity}\n${uid}`).digest('hex').slice(0, 32)
}

/**
 * 平时看最近 24 小时。往西换时区，两次当地早八点最多隔 50 小时，从上次接着看；停了好几天的不往回补。
 * 整理过、只是这个邮箱没连上或者没收完的，从没收到的那时接着看，不然中间那段的信哪一天的汇报里都没有。
 */
export function resolveWindowStart(now: Date, { receivedUntil, missedSince }: Pick<StoredMailbox, 'receivedUntil' | 'missedSince'>): Date {
  const usual = now.getTime() - DAY_MS
  const previous = receivedUntil === null ? Number.NaN : Date.parse(receivedUntil)
  const start = previous < usual && previous >= usual - CLOCK_MARGIN_MS ? previous : usual
  const earliest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - MAX_MISSED_DAYS).getTime()
  return new Date(missedSince === undefined ? start : Math.min(start, Math.max(Date.parse(missedSince), earliest)))
}

/** 这次没连上，或者没收完：记下从什么时候起的信还没收到。以前收到过的那段不算，连着几天的以第一次为准。 */
export function resolveMissedSince(now: Date, mailbox: Pick<StoredMailbox, 'receivedUntil' | 'missedSince'>): string {
  const start = resolveWindowStart(now, mailbox).toISOString()
  return mailbox.missedSince ?? (mailbox.receivedUntil !== null && mailbox.receivedUntil > start ? mailbox.receivedUntil : start)
}

/** 解码、去掉网页标签以后的全文，还没过滤，也没裁。只在内存里过一下，不写盘、不进日志。 */
export interface ReceivedMail {
  readonly mailId: string
  readonly sender: MailSender
  readonly receivedAt: Date
  readonly subject: string
  readonly fullText: string
  /** 另一种格式里读过、没用上的那一份。只拿来过滤。 */
  readonly alsoRead?: string
  /** 太大，没有下载全：后面还有什么不知道。 */
  readonly truncated: boolean
  readonly linkCount: number
}

export interface MailboxCollection {
  /** 时间范围内、以前已经整理过的，没有重新下载。 */
  readonly knownIds: readonly string[]
  /** 本次还没收到的总数，含待核对收信日期的。 */
  readonly skipped: number
  readonly undated?: number
}

/** 连接断了仍要报错，但已经逐封核对完的信和还欠的数量不能一起丢掉。 */
export class InterruptedCollection extends MailConnectionError {
  constructor(readonly partial: MailboxCollection) {
    super('unreachable')
  }
}

export interface CollectMailboxOptions extends MailConnection {
  readonly mailbox: MailboxAccess
  readonly since: Date
  /** 电脑刚开机、日期还没校准时，不能把此后几年的信都算作刚收到的。 */
  readonly until?: Date
  readonly isKnown: (mailId: string) => boolean
  /** 本轮独立的副本。即使取信超时，也要知道下次该让哪封先试。 */
  readonly retryQueue?: Set<string>
  /** 前几天的汇报里已经有了：往回翻时又看到，不下载，也不再列一遍。 */
  readonly isPast?: (mailId: string, receivedAt: Date) => boolean
  readonly onMail: (mail: ReceivedMail) => void
  /** 时间用完了：已经下载好的留着，剩下的算到 `skipped`。一封都没下载好的算没连上。 */
  readonly timeUp?: AbortSignal
}

/** 初次取最新的。补收时先让最早会过期的信轮到，另一半按上次尝试的先后重试，空位互补。 */
function chooseMail(fresh: ReadonlyMap<string, number>, retryQueue: Set<string>, catchingUp: boolean): number[] {
  const retries: number[] = []
  for (const id of retryQueue) {
    const uid = fresh.get(id)
    if (uid === undefined) retryQueue.delete(id)
    else retries.push(uid)
  }
  const untried: number[] = []
  for (const [id, uid] of fresh) if (!retryQueue.has(id)) untried.push(uid)
  if (catchingUp) untried.reverse()
  const first = untried.slice(0, Math.max(MAX_NEW_MAILS / 2, MAX_NEW_MAILS - retries.length))
  return [...first, ...retries.slice(0, MAX_NEW_MAILS - first.length)]
}

interface MailText {
  readonly text: string
  readonly linkCount: number
  readonly truncated: boolean
  /** 两种格式都读过，没有用的那一份。只拿来过滤，不给客户看，也不发。 */
  readonly alsoRead?: string
}

/** “请用网页版查看”“点击查看通知”里的字都不算内容，剩下的才说明这一份写了多少。 */
const promptWords = /您的|邮件|邮箱|客户端|软件|浏览器|网页|格式|版本?|支持|不|无法|显示|阅读|使用|点击|点此|此处|这里|链接|查看|打开|浏览|通知|详情|全文|完整|内容|正文|正常|[请在用的来以这该此封]|\b(?:html|view|open|click|here|see|read|this|the|an?|e?-?mail|message|content|in|on|of|to|is|it|your|you|web|browser|client|program|reader|viewer|cannot|can|not|does|do|only|available|display(?:ed)?|support(?:ed|s)?|enabled?|please|use|with|that|version|format|online)\b|[\s\p{P}\p{S}]/giu

function countContent(text: string): number {
  return text.replace(promptWords, '').length
}

/** 同一封信的两种格式，留写了内容的那一份。都写了就用网页那份。 */
function chooseVersion(plain: MailText, page: MailText): MailText {
  const [kept, dropped] = countContent(plain.text) > countContent(page.text) ? [plain, page] : [page, plain]
  return dropped.text === kept.text ? kept : { ...kept, alsoRead: dropped.text }
}

async function readText(session: ReadOnlyMailSession, { uid, parts, incompleteStructure }: MailHeader): Promise<MailText | null> {
  const alternatives = parts[0]?.alternative !== undefined && parts[0].alternative === parts[1]?.alternative
  const texts = new Set<string>()
  let held: { readonly kind: MailHeader['parts'][number]['kind']; readonly version: MailText } | undefined
  let remaining = MAX_TEXT_BYTES
  let linkCount = 0
  let truncated = false
  let missing = incompleteStructure === true
  for (const part of parts) {
    if (remaining === 0) {
      missing = true
      break
    }
    const body = await session.fetchText(uid, part, remaining)
    const decoded = body && tryDecodeMailPart(body.bytes, part, body.truncated)
    if (!body || decoded === null) {
      missing = true
      continue
    }
    const cleaned = part.kind === 'html' ? cleanHtmlText(decoded) : cleanPlainText(decoded)
    if (!cleaned.text) {
      // 混合邮件有时只够取一种版本。其余版本还没试过，不能据此说这一段是空的。
      if (body.truncated || /\ufffd|&#(?:x0*fffd|0*65533);/i.test(decoded) || (!alternatives && part.alternative !== undefined)) missing = true
      continue
    }
    if (alternatives) {
      const version: MailText = { ...cleaned, truncated: body.truncated }
      if (held) return held.kind === 'plain' ? chooseVersion(held.version, version) : chooseVersion(version, held.version)
      // 太短的或提到网页版的，可能只是一句查看提示。先留着，再看另一种格式，拿不到时还能用。
      const mayBePrompt = cleaned.text.length < 80 || /\bhtml\b|网页(?:版|格式)/i.test(cleaned.text)
      if (!mayBePrompt || part === parts[1]) return version
      held = { kind: part.kind, version }
    }
    // 不管取的是哪种格式、哪一段，一封信共用一个读取额度。
    remaining -= body.bytes.length
    truncated ||= body.truncated
    if (!texts.has(cleaned.text)) {
      texts.add(cleaned.text)
      linkCount += cleaned.linkCount
    }
  }
  if (texts.size) return { text: [...texts].join('\n\n'), linkCount, truncated: truncated || missing }
  // 备用那份也空时，不能用它证明没拿到的正文是空的。只有附件的信照旧收下。
  return missing ? null : { text: '', linkCount: 0, truncated: false }
}

export async function collectMailbox(options: CollectMailboxOptions): Promise<MailboxCollection> {
  const { mailbox, since, isKnown, isPast, onMail, signal, timeUp } = options
  const session = await openMailbox(mailbox, { ...options, signal: timeUp ? AbortSignal.any([signal, timeUp]) : signal })
  try {
    // SINCE 只看日期，还是服务器那边的日期，先多要一天，再按收到的时间细分。
    const uids = await session.searchSince(new Date(since.getTime() - DAY_MS))
    const dates = uids.length > 0 ? await session.fetchDates(uids) : new Map<number, Date>()
    // 搜索多要了一天，缺日期的可能在范围外。只记数量，下次拿到日期再决定要不要收。
    let undated = 0
    for (const uid of uids) {
      if (!dates.has(uid) && !isKnown(createMailId(mailbox.mailboxId, session.uidValidity, uid))) undated += 1
    }
    const until = options.until?.getTime() ?? Number.POSITIVE_INFINITY
    const recent = [...dates].filter(([, date]) => date > since && date.getTime() <= until).sort((left, right) => right[1].getTime() - left[1].getTime() || right[0] - left[0])
    const knownIds: string[] = []
    const fresh = new Map<string, number>()
    for (const [uid, receivedAt] of recent) {
      const mailId = createMailId(mailbox.mailboxId, session.uidValidity, uid)
      if (isPast?.(mailId, receivedAt)) continue
      if (isKnown(mailId)) knownIds.push(mailId)
      else fresh.set(mailId, uid)
    }
    const retryQueue = options.retryQueue ?? new Set<string>()
    const wanted = chooseMail(fresh, retryQueue, mailbox.missedSince !== undefined)
    function markAttempt(uid: number): string {
      const mailId = createMailId(mailbox.mailboxId, session.uidValidity, uid)
      retryQueue.delete(mailId)
      retryQueue.add(mailId)
      return mailId
    }
    let downloaded = 0
    function counts(): MailboxCollection {
      return { knownIds, skipped: fresh.size - downloaded + undated, ...(undated ? { undated } : {}) }
    }
    try {
      for (let start = 0; start < wanted.length; start += HEADER_BATCH) {
        const batch = wanted.slice(start, start + HEADER_BATCH)
        const headers = await session.fetchHeaders(batch).catch((error: unknown) => {
          for (const uid of batch) markAttempt(uid)
          throw error
        })
        // 信头是整批拿的，正文却要逐封取。前一封超时时，后面还没试的不能跟着排到队尾。
        const byUid = new Map(headers.map((header) => [header.uid, header]))
        for (const uid of batch) {
          const mailId = markAttempt(uid)
          const header = byUid.get(uid)
          const receivedAt = dates.get(uid)
          if (!header || !receivedAt) continue
          const { sender, subject } = parseMailHeader(header.header)
          const title = maskLinks(subject)
          const body = await readText(session, header)
          if (!body) continue
          const { text, linkCount, truncated, alsoRead } = body
          onMail({ mailId, sender, receivedAt, subject: title.text, fullText: text, ...(alsoRead ? { alsoRead } : {}), truncated: truncated || header.truncated, linkCount: linkCount + title.count })
          retryQueue.delete(mailId)
          downloaded += 1
        }
      }
    } catch (error) {
      if (signal.aborted || !(error instanceof MailConnectionError) || error.failure !== 'unreachable') throw error
      if (downloaded === 0 || !timeUp?.aborted) throw new InterruptedCollection(counts())
    }
    return counts()
  } finally {
    session.close()
  }
}

/** 标题和正文都先拿全文过滤，再裁：账单的字样、客户加的关键词常在最后一段。没下载全的不敢说查过。 */
export function screenMail(mailbox: MailboxAccess, mail: ReceivedMail, rules: MailRuleSettings, isImportant: (address: string) => boolean): StoredMail | StoredFilteredMail {
  const { mailId, sender, subject, fullText } = mail
  // 没用上的那一份也读过了，里面碰到要过滤的，整封都不发。
  const readText = mail.alsoRead ? `${fullText}\n\n${mail.alsoRead}` : fullText
  const matched = classifyMail(subject, readText, sender)
  const reason = findBlockReason({ subject, text: readText, sender, matched }, rules)
  if (reason) return toFilteredMail({ mailId, mailboxId: mailbox.mailboxId }, reason, rules)
  const text = trimToLength(fullText, MAX_MAIL_TEXT).trimEnd()
  return {
    mailId, mailboxId: mailbox.mailboxId, providerId: mailbox.providerId,
    senderName: sender.name, senderAddress: sender.address, receivedAt: mail.receivedAt.toISOString(), subject: trimToLength(subject, MAX_SUBJECT), text,
    truncated: mail.truncated || fullText.length > MAX_MAIL_TEXT || subject.length > MAX_SUBJECT, ...(mail.truncated ? { isPartial: true as const } : {}), linkCount: mail.linkCount,
    matched, checkedKeywords: mail.truncated ? [] : rules.blockedKeywords, foreignLanguage: detectForeignLanguage(`${subject}\n${fullText}`), impersonation: detectImpersonation(sender, subject, fullText),
    state: 'waiting', conclusion: null, done: false, bucketOverride: null, important: isImportant(sender.address), drafts: [], translation: null, pendingRequests: [],
  }
}

const SENDER_DAYS = 30
const MAX_SENDER_MAILS = 2_000
const MAX_SENDERS = 500

/** 最近 30 天来了几封。没有新信的日子也要按今天算，不能等下一次数的时候才减掉。 */
export function readSenderCount({ days }: Pick<StoredSender, 'days'>, now: Date): number {
  const first = localDay(now) - SENDER_DAYS + 1
  return days.reduce((total, [day, count]) => day >= first ? total + count : total, 0)
}

/** 把新到的加进去，满 30 天的去掉，一封都不剩的人也去掉。 */
export function countSenders(senders: readonly StoredSender[], mails: readonly { readonly address: string; readonly name: string; readonly receivedAt: Date }[], now: Date): readonly StoredSender[] {
  const first = localDay(now) - SENDER_DAYS + 1
  const counted = new Map(senders.map(({ address, name, days }) => [address, { name, days: new Map(days) }] as const))
  for (const { address, name, receivedAt } of mails) {
    if (!address.includes('@')) continue
    const sender = counted.get(address) ?? { name, days: new Map<number, number>() }
    const day = localDay(receivedAt)
    sender.days.set(day, (sender.days.get(day) ?? 0) + 1)
    counted.set(address, sender)
  }
  return [...counted]
    .map(([address, { name, days }]) => ({ address, name, days: [...days].filter(([day]) => day >= first) }))
    .filter(({ days }) => days.length > 0)
    .sort((left, right) => readSenderCount(right, now) - readSenderCount(left, now))
    .slice(0, MAX_SENDERS)
}

/** 只读发件人那一栏，数一数谁常来信，给客户挑“不发给 AI”的人用。 */
export async function collectFrequentSenders(session: ReadOnlyMailSession, now: Date): Promise<readonly StoredSender[]> {
  const uids = (await session.searchSince(new Date(now.getTime() - SENDER_DAYS * DAY_MS))).slice(0, MAX_SENDER_MAILS)
  const mails = uids.length > 0 ? await session.fetchSenders(uids) : []
  return countSenders([], mails.map(({ header, receivedAt }) => ({ ...parseMailHeader(header).sender, receivedAt: receivedAt ?? now })), now)
}
